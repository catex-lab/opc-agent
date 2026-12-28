/**
 * R-17 / R-18 / R-19：启动恢复对账的**单一收口**（第 4 轮-持久化与崩溃恢复）。
 *
 * 应用被强杀 / 断电 / 崩溃后重启，上一代进程留下的三类「半截状态」必须有人收口：
 *
 *   R-17  runs            v2 非终态的 Run → state/status = interrupted（诚实中断，不自动重跑）
 *   R-18  group_tasks     仍 running 的任务 → blocked
 *         group_workspaces 仍 active 的槽位 → 目录还在 = pending_review（回填改动清单，现场保留）
 *                                            目录没了 = abandoned（不删任何东西，只改台账）
 *   R-19  permission_requests 仍 pending 的审批 → interrupted（**绝不自动批准**）
 *
 * 三条底线：
 *   1. 不自动重跑 —— 崩溃现场的语义是「不确定」，自动续跑可能重复执行副作用；
 *   2. 不删现场 —— 槽位目录、分支、改动清单原样保留，由用户决定审查或丢弃；
 *   3. 不自动放行 —— 重启前挂着的审批一律失效，用户重新发起后重新审批。
 *
 * 每段各自 try/catch：一段失败只记错误、不阻断其它段，也不阻断启动（对账失败
 * 最多是「上一代状态没收干净」，不能变成「应用起不来」）。
 *
 * 本模块**不 import `../db.js` / `../worktree.js`**：引擎目录保持零副作用导入，
 * 闸门可以用 `:memory:` 库 + 注入的 `changedFiles`/`dirExists` 单独验证。
 */
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { RunStore } from './run-store.js';

export interface RecoveryDeps {
  /** 与主进程共用的同一个 DatabaseSync（不能另开连接） */
  db: DatabaseSync;
  store: RunStore;
  now?: Date;
  /**
   * 读槽位目录的改动清单（git status --porcelain）。
   * 返回 `null` = 读不到（保留原 changes_json，不把「读不到」伪装成「没改动」）。
   * 不传 = 不读，只把状态迁到 pending_review。
   */
  changedFiles?: (dir: string) => string[] | null;
  /** 槽位目录是否存在；默认 `existsSync`，闸门可注入 */
  dirExists?: (dir: string) => boolean;
}

export interface RecoveryReport {
  /** R-17：被标记为 interrupted 的 v2 run 数 */
  runs: number;
  /** R-18：从 running 收口为 blocked 的群聊任务数 */
  groupTasks: number;
  /** R-18：从 active 收口为 pending_review / abandoned 的槽位数 */
  groupWorkspaces: number;
  /** R-19：从 pending 置为 interrupted 的审批请求数 */
  pendingPermissions: number;
  /** R-19：顺手清理掉的过期审批记录数 */
  prunedPermissions: number;
  /** 各段失败信息（非空 ≠ 抛错：调用方决定告警方式） */
  errors: string[];
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 启动对账入口。**幂等**：第二次调用各计数均为 0（只动「非终态」行）。
 */
export function reconcileStartupState(deps: RecoveryDeps): RecoveryReport {
  const now = deps.now ?? new Date();
  const report: RecoveryReport = {
    runs: 0,
    groupTasks: 0,
    groupWorkspaces: 0,
    pendingPermissions: 0,
    prunedPermissions: 0,
    errors: [],
  };

  // ── R-17：遗留 Run → interrupted ──────────────────────────────────────
  try {
    report.runs = deps.store.reconcileInterruptedOnBoot(now);
  } catch (e) {
    report.errors.push(`R-17 ${errText(e)}`);
  }

  // ── R-18：群聊任务 / 隔离槽位对账 ─────────────────────────────────────
  try {
    const r = reconcileGroupState(
      deps.db,
      now,
      deps.changedFiles,
      deps.dirExists ?? existsSync
    );
    report.groupTasks = r.tasks;
    report.groupWorkspaces = r.workspaces;
    report.errors.push(...r.errors);
  } catch (e) {
    report.errors.push(`R-18 ${errText(e)}`);
  }

  // ── R-19：待审批请求失效（绝不自动批准）──────────────────────────────
  try {
    report.pendingPermissions = deps.store.interruptPendingPermissions(now);
  } catch (e) {
    report.errors.push(`R-19 ${errText(e)}`);
  }
  try {
    report.prunedPermissions = deps.store.prunePermissionRequests(now);
  } catch (e) {
    report.errors.push(`R-19 清理 ${errText(e)}`);
  }

  return report;
}

function reconcileGroupState(
  db: DatabaseSync,
  now: Date,
  changedFiles: ((dir: string) => string[] | null) | undefined,
  dirExists: (dir: string) => boolean
): { tasks: number; workspaces: number; errors: string[] } {
  const iso = now.toISOString();
  const errors: string[] = [];

  // 先收槽位，再收任务：槽位结果不依赖任务状态，但任务最终一律 blocked
  const active = db
    .prepare(`SELECT id, dir FROM group_workspaces WHERE status = 'active'`)
    .all() as unknown as Array<{ id: string; dir: string }>;
  const toReview = db.prepare(
    `UPDATE group_workspaces SET status = 'pending_review', changes_json = ?, updated_at = ?
      WHERE id = ? AND status = 'active'`
  );
  const toReviewKeepChanges = db.prepare(
    `UPDATE group_workspaces SET status = 'pending_review', updated_at = ?
      WHERE id = ? AND status = 'active'`
  );
  const toAbandon = db.prepare(
    `UPDATE group_workspaces SET status = 'abandoned', updated_at = ?
      WHERE id = ? AND status = 'active'`
  );

  let workspaces = 0;
  for (const row of active) {
    try {
      const dir = String(row.dir ?? '');
      if (dir && dirExists(dir)) {
        // 目录还在：进待审查（现场保留），尽量回填改动清单
        let files: string[] | null = null;
        try {
          files = changedFiles ? changedFiles(dir) : null;
        } catch {
          files = null;
        }
        const info = files
          ? toReview.run(JSON.stringify(files), iso, row.id)
          : toReviewKeepChanges.run(iso, row.id);
        workspaces += Number(info.changes ?? 0);
      } else {
        // 目录没了：只改台账为 abandoned，不删任何东西（本来也没有可删的）
        const info = toAbandon.run(iso, row.id);
        workspaces += Number(info.changes ?? 0);
      }
    } catch (e) {
      // 单槽失败不影响其它槽位：该行留在 active，下次启动对账重试
      errors.push(`R-18 槽位 ${row.id}: ${errText(e)}`);
    }
  }

  const running = db
    .prepare(`SELECT id FROM group_tasks WHERE status = 'running'`)
    .all() as unknown as Array<{ id: string }>;
  const blockTask = db.prepare(
    `UPDATE group_tasks SET status = 'blocked', updated_at = ? WHERE id = ? AND status = 'running'`
  );
  let tasks = 0;
  for (const t of running) {
    try {
      tasks += Number(blockTask.run(iso, t.id).changes ?? 0);
    } catch (e) {
      errors.push(`R-18 任务 ${t.id}: ${errText(e)}`);
    }
  }

  return { tasks, workspaces, errors };
}
