/**
 * 会话 API。
 *
 * F0-02②：从 server/index.ts 原样迁出，行为零改动。
 * 含会话 CRUD、最近目录（A63/A131）、工作区文件面板（A77/A86）、
 * CDP 端点查询（P3）。`parseJsonColumn` 与 `FS_STATUS` 只被本分区使用，
 * 随分区迁出；`defaultModel` 的取值口径（SDK_DEFAULT_MODEL）改为直接 import，
 * 与 index.ts 的同一常量同源。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Express } from 'express';
import { v4 as uuidv4 } from 'uuid';
import * as db from '../db.js';
import { getOrCreateProject, getSessionProject } from '../db.js';
import { viewOf as trashView } from '../trash.js';
import { projectIdForCwd } from '../project-ownership.js';
import { registry } from '../agents/registry.js';
import { agentAcceptsModel, findDef } from '../agents/definitions.js';
import { getEngineService } from '../engine/index.js';
import { createPort } from '../engine/port-factory.js';
import type { PermissionMode } from '../agents/types.js';
import { runHub } from '../run-hub.js';
import * as groupReview from '../group-review.js';
import { resolveModelForAgent, SDK_DEFAULT_MODEL } from '../model-routing.js';
import { AUTO_SESSION_TITLE } from '../../shared/session-title.js';
import { PERMISSION_MODE_LABEL } from '../../shared/scenarios.js';
import { validateDirectory } from '../workspaceDir.js';
import { AcpAdapter } from '../agents/adapters/acp.js';
import { parseModelRouteValue } from '../../shared/model-route.js';
import { parseQuoteColumn, parseQuotesColumn } from '../../shared/quote.js';
import { dismissedCount, dismiss, restoreAllDismissed } from '../dismissed-dirs.js';
import { dataDirPath } from '../paths.js';
import { FS_ERROR_TEXT, listDir, readFileInside, type FsErrorCode } from '../fs.js';
import { nullableBoolToSql, parseNullableBool } from '../group-preferences.js';
import {
  discardSessionWorktree,
  ensureSessionWorktree,
  getSessionWorktreeStatus,
  isGitWorkTree,
  mergeSessionWorktree,
  resolveSessionEffectiveCwd,
  WorktreeError,
} from '../worktree.js';
import { buildTerminalLaunchSpec } from '../agents/terminal-launch.js';
// M2：预算判据（纯函数）。路由与闸门共用同一份，避免两套实现漂移。
import { parseOrchestrationBudget } from '../../shared/orchestration-budget.js';
import { normalizeAdditionalDirectories } from '../../shared/acp-session-admin.js';

/** 见 index.ts 迁出前的注释：坏 JSON 列退化成 null，不让一条坏消息拖垮整个会话。 */
function parseJsonColumn(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * 群头像字段校验（2026-12-05）。只认 undefined（这次没带）/ null、''（清回默认）
 * / 短字符串（预设 id 或 /api/avatars/<file> URL）。非法值 400，不静默纠正 ——
 * 否则前端以为写成功了，刷新后又变回默认，正是这次要修的假绿。
 */
function parseAvatarField(raw: unknown, field: string): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: `${field} 必须是字符串或 null` };
  if (raw.length > 512) return { ok: false, error: `${field} 过长` };
  if (field === 'groupAvatarImage' && raw && !raw.startsWith('/api/avatars/')) {
    return { ok: false, error: 'groupAvatarImage 必须是 /api/avatars/ 下的地址' };
  }
  return { ok: true, value: raw };
}

/** 群自主编排的角色 / 执行方式 / 失败判定策略。非法值一律 400，不静默纠正。 */
const ORCH_ROLES = new Set(['controller', 'executor', 'tester', 'reviewer', 'custom']);
const ORCH_EXECUTIONS = new Set(['sequential', 'parallel', 'custom']);
const ORCH_FAILURE_POLICIES = new Set(['manual', 'auto', 'off']);

type OrchestrationParse =
  | { ok: true; value: db.GroupOrchestrationInput; agentIds: string[] }
  | { ok: false; error: string };

/** 把库里的行还原成路由/前端共用的 camelCase 形状（坏 JSON 退化成空数组）。 */
export function orchConfigFromDb(config: {
  members: db.DbGroupOrchestrationMember[];
  stages: db.DbGroupOrchestrationStage[];
}) {
  return {
    members: config.members.map(m => ({
      id: m.id,
      agentId: m.agent_id,
      role: m.role,
      model: m.model ?? '',
      rolePrompt: m.role_prompt ?? '',
    })),
    stages: config.stages.map(s => ({
      id: s.id,
      name: s.name,
      execution: s.execution,
      memberIds: (() => {
        const raw = parseJsonColumn(s.member_ids);
        return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
      })(),
      onFailTarget: s.on_fail_target ?? '',
      maxRetries: s.max_retries,
      failurePolicy: s.failure_policy,
      checklist: s.checklist ?? '',
      // M2 custom：自定义成员顺序。NULL = 按 memberIds 原序
      order: (() => {
        const raw = parseJsonColumn(s.member_order);
        return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
      })(),
    })),
  };
}

/**
 * 校验一份完整的编排配置。
 *
 * 为什么要整份校验而不是逐字段 Trust：槽位 id 被阶段引用、退回目标指向更早的
 * 阶段，这两条约束单看每个字段都合法，合起来才可能是一张坏图。坏图写进库，
 * 二期接上真实引擎时会在运行时炸，而且界面上完全看不出来。
 */
function parseOrchestrationConfig(raw: unknown): OrchestrationParse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: '编排配置必须是对象' };
  const body = raw as Record<string, unknown>;
  if (!Array.isArray(body.members)) return { ok: false, error: 'members 必须是数组' };
  if (!Array.isArray(body.stages)) return { ok: false, error: 'stages 必须是数组' };
  if (body.members.length < 1 || body.members.length > 32) return { ok: false, error: '成员槽位数必须在 1～32 之间' };
  if (body.stages.length < 1 || body.stages.length > 32) return { ok: false, error: '阶段数必须在 1～32 之间' };

  const members: db.GroupOrchestrationInput['members'] = [];
  const memberIds = new Set<string>();
  let controllers = 0;
  for (const [i, item] of body.members.entries()) {
    if (!item || typeof item !== 'object') return { ok: false, error: `第 ${i + 1} 个成员格式错误` };
    const m = item as Record<string, unknown>;
    const id = typeof m.id === 'string' ? m.id.trim() : '';
    const agentId = typeof m.agentId === 'string' ? m.agentId.trim() : '';
    if (!id || id.length > 64 || memberIds.has(id)) return { ok: false, error: `第 ${i + 1} 个成员槽位 id 非法或重复` };
    if (!agentId || agentId.length > 64) return { ok: false, error: `第 ${i + 1} 个成员的 Agent 非法` };
    const role = typeof m.role === 'string' ? m.role : '';
    if (!ORCH_ROLES.has(role)) return { ok: false, error: `第 ${i + 1} 个成员的角色非法：${role}` };
    if (role === 'controller') controllers += 1;
    const model = m.model == null ? '' : String(m.model).trim();
    if (model.length > 128) return { ok: false, error: `第 ${i + 1} 个成员的模型名过长` };
    // WorkBuddy 走 SDK 的 session.setModel()，没有 --model 但确实能切；其余按
    // buildArgs 的实测口径判定（见 agentAcceptsModel 的注释）。
    if (model && agentId !== 'workbuddy' && !agentAcceptsModel(agentId)) {
      return { ok: false, error: `${agentId} 不接受本应用指定模型，请选「跟随 Agent 默认」` };
    }
    const rolePrompt = m.rolePrompt == null ? '' : String(m.rolePrompt);
    if (rolePrompt.length > 500) return { ok: false, error: `第 ${i + 1} 个成员职责说明过长（最多 500 字）` };
    memberIds.add(id);
    members.push({ id, agentId, role, model, rolePrompt });
  }
  if (controllers > 1) return { ok: false, error: '主控最多只能有一位' };

  const stages: db.GroupOrchestrationInput['stages'] = [];
  const stageIds = new Set<string>();
  for (const [i, item] of body.stages.entries()) {
    if (!item || typeof item !== 'object') return { ok: false, error: `第 ${i + 1} 个阶段格式错误` };
    const s = item as Record<string, unknown>;
    const id = typeof s.id === 'string' ? s.id.trim() : '';
    const name = typeof s.name === 'string' ? s.name.trim() : '';
    if (!id || id.length > 64 || stageIds.has(id)) return { ok: false, error: `第 ${i + 1} 个阶段 id 非法或重复` };
    if (!name || name.length > 80) return { ok: false, error: `第 ${i + 1} 个阶段名称非法（最多 80 字）` };
    const execution = typeof s.execution === 'string' ? s.execution : '';
    if (!ORCH_EXECUTIONS.has(execution)) return { ok: false, error: `阶段「${name}」的执行方式非法` };
    if (!Array.isArray(s.memberIds) || s.memberIds.length < 1) {
      return { ok: false, error: `阶段「${name}」至少要选一位参与成员` };
    }
    const picked = new Set<string>();
    for (const mid of s.memberIds) {
      if (typeof mid !== 'string' || !memberIds.has(mid) || picked.has(mid)) {
        return { ok: false, error: `阶段「${name}」引用了不存在或重复的成员槽位` };
      }
      picked.add(mid);
    }
    const onFailTarget = typeof s.onFailTarget === 'string' ? s.onFailTarget : '';
    // 退回目标必须指向更早的阶段：允许环会把一轮执行变成死循环。
    if (onFailTarget && !stageIds.has(onFailTarget)) {
      return { ok: false, error: `阶段「${name}」的退回目标必须是一个更早的阶段` };
    }
    const maxRetries = Number(s.maxRetries);
    if (!Number.isInteger(maxRetries) || maxRetries < 1 || maxRetries > 5) {
      return { ok: false, error: `阶段「${name}」的重试次数必须在 1～5 之间` };
    }
    const failurePolicy = typeof s.failurePolicy === 'string' ? s.failurePolicy : '';
    if (!ORCH_FAILURE_POLICIES.has(failurePolicy)) {
      return { ok: false, error: `阶段「${name}」的失败判定策略非法` };
    }
    /**
     * 二期：检查点补充。缺省 = 没写；写了就必须真的进入执行 prompt ——
     * 这条链路是二期第 ④ 项的主体，校验只管形状，注入在 pipeline.ts。
     * 非字符串 400 不静默纠正（数字会被 String() 偷偷变成"123"）。
     */
    const rawChecklist = s.checklist;
    if (rawChecklist != null && typeof rawChecklist !== 'string') {
      return { ok: false, error: `阶段「${name}」的检查点补充必须是字符串` };
    }
    const checklist = (typeof rawChecklist === 'string' ? rawChecklist : '').trim();
    if (checklist.length > 1000) {
      return { ok: false, error: `阶段「${name}」的检查点补充过长（最多 1000 字）` };
    }
    /**
     * M2 custom：自定义成员顺序。
     *
     * 必须是 `memberIds` 的**一个排列**（不重不漏）—— 允许「只列一部分」会让
     * 没列出的成员被静默跳过，而界面上仍显示「阶段通过」；允许重复则同一个人
     * 被跑两次、预算按两次算。两种都不报错的错，只能在这里挡死。
     */
    let order: string[] = [];
    if (execution === 'custom') {
      const rawOrder = s.order;
      if (!Array.isArray(rawOrder)) {
        return { ok: false, error: `阶段「${name}」选了自定义顺序，但没给 order 数组` };
      }
      if (rawOrder.some(v => typeof v !== 'string')) {
        return { ok: false, error: `阶段「${name}」的自定义顺序里有非字符串项` };
      }
      order = rawOrder as string[];
      if (new Set(order).size !== order.length) {
        return { ok: false, error: `阶段「${name}」的自定义顺序里有重复成员` };
      }
      if (order.length !== picked.size || order.some(id => !picked.has(id))) {
        return { ok: false, error: `阶段「${name}」的自定义顺序必须恰好包含所有参与成员` };
      }
    }
    stageIds.add(id);
    stages.push({ id, name, execution, memberIds: [...picked], onFailTarget, maxRetries, failurePolicy, checklist, order });
  }

  const agentIds = [...new Set(members.map(m => m.agentId))];
  return { ok: true, value: { members, stages }, agentIds };
}

/**
 * A109：打开/新建会话时预热常驻 CLI 进程。
 *
 * 为什么值得单独做：冷启动实测 14.7s（spawn + V8 编译 24MB + 进程启动），
 * 全部压在「问第一句」那一刻 —— 而用户抱怨的「响应慢」恰恰集中在这。
 * 预热把这段与「用户正在打字」重叠起来，首条消息只付模型推理。
 *
 * 三条约束：
 * 1. **只对一对一会话做**。群聊会同时起多个 Agent，替用户决定「先热哪一个」
 *    收益不确定，还会白占内存（每个 ≈24MB）。
 * 2. **fire-and-forget**：不 await、不影响响应，失败在适配器里已静默。
 * 3. **配置只用会话行里的值**（cwd / model / systemPrompt / resumeToken）——
 *    与 /api/chat 的取值口径一致，否则首条消息会判成「结构性不符」而重建，
 *    等于白热。
 */
function prewarmForSession(session: {
  id: string;
  kind?: string | null;
  agent_id?: string | null;
  cwd?: string | null;
  model?: string | null;
  system_prompt?: string | null;
  sdk_session_id?: string | null;
  permission_mode?: string | null;
}): void {
  try {
    if ((session.kind ?? 'direct') !== 'direct') return;
    if (!session.agent_id) return;
    /**
     * v2 接管的通道**不许**再走 v1 预热（2026-12-09 真机验收抓到的锁冲突）。
     *
     * 两套实现会 resume **同一个** SDK 会话 id：v1 的池化预热先
     * `unstable_v2_resumeSession()` 把 `@tencent-ai/agent-sdk` 的进程内会话锁
     * 拿在手里，v2 端口再 resume 同一个 id 就直接抛
     * `Session <id> is already in use` —— 而且这把锁是模块级 Set，进程不重启
     * 不会释放，于是这个会话**后续每一条消息都失败**。
     *
     * 判据与 `/api/chat` 选端口完全同源（同一个 createPort），不另立一套。
     */
    const def = findDef(session.agent_id);
    if (getEngineService() && def && createPort(def)) return;
    registry.prewarm(session.agent_id, {
      sessionId: session.id,
      // 预热不发送任何内容，prompt 只是结构占位
      prompt: '',
      systemPrompt: session.system_prompt ?? undefined,
      cwd: session.cwd || process.cwd(),
      // 与 /api/chat 一致：记忆作用域不回落，只认会话自己绑的目录
      memoryCwd: session.cwd || undefined,
      model: session.model ?? undefined,
      resumeToken: session.sdk_session_id,
      // 权限模式用会话自己存的那档：claude 的 prewarm 会把权限档冻结进
      // spare，这里若固定写 'default'，非默认档的会话就永远命中不了预热。
      permissionMode: (session.permission_mode as PermissionMode | null) || 'default',
      allowedTools: [],
    });
  } catch {
    /* 预热纯属优化，任何异常都不该影响请求 */
  }
}

/**
 * A123：权限档位的合法值。判据直接取共享表，不在这里再抄一份枚举 ——
 * 前端加一档（或改名）时后端会跟着变，不会出现「前端能选、后端判非法」。
 */
const PERMISSION_MODES = Object.keys(PERMISSION_MODE_LABEL);

/**
 * 校验请求体里的权限档位。
 *
 * 非法值一律 **400，不静默纠正成 default**（与 A119 的 project_tasks.status 同一条规矩）：
 * 静默纠正会把「前端写错了枚举」变成「用户的设置莫名没生效」，
 * 而那正是这一档曾经的状态 —— 芯片显示全放行、发出去的是 default。
 *
 * 返回 `undefined` = 这一项不动；返回 `null` = 清空（回到「没选过」）。
 */
function permissionModeOf(raw: unknown): { error?: string; value?: string | null } {
  if (raw === undefined) return {};
  if (raw === null || raw === '') return { value: null };
  if (typeof raw !== 'string' || !PERMISSION_MODES.includes(raw)) {
    return { error: `权限模式不合法：${JSON.stringify(raw)}（可选：${PERMISSION_MODES.join(' | ')}）` };
  }
  return { value: raw };
}

/**
 * B4：额外工作目录的请求体校验。
 *
 * 与 `permissionModeOf` 同构：返回 `undefined` = 这一项不动（PATCH 用），
 * 返回 `value` = 要写入的 JSON 串（`null` = 清空）。
 *
 * 两步校验，顺序不能反：
 *   1. 形状（绝对路径 / 上限 / 去重）交给 `normalizeAdditionalDirectories`，
 *      那是与前端、闸门共用的一份判据；
 *   2. 存在性用 `validateDirectory` —— 只对**确定不存在**的说不（与 A63 的
 *      cwd 同一把尺子：查不明白的放过，别把网络盘误判成不存在）。
 */
function additionalDirectoriesOf(raw: unknown): { error?: string; value?: string | null } {
  if (raw === undefined) return {};
  const parsed = normalizeAdditionalDirectories(raw);
  if (!parsed.ok) return { error: parsed.error };
  for (const dir of parsed.value) {
    if (validateDirectory(dir) === 'not-found') {
      return { error: `额外工作目录不存在：${dir}` };
    }
  }
  return { value: parsed.value.length ? JSON.stringify(parsed.value) : null };
}


export function registerSessionRoutes(app: Express): void {
  // 获取所有会话（包含消息数量）
  app.get("/api/sessions", (_req, res) => {
    try {
      const sessions = db.getAllSessions();
      // 一次 GROUP BY 取全部计数：以前对每个会话全量拉一遍消息（N+1 全表扫），
      // 会话一多列表接口就跟着聊天记录大小线性变慢。
      const counts = db.getMessageCountsBySession();
      const sessionsWithMessages = sessions.map(session => ({
        ...session,
        messageCount: counts.get(session.id) ?? 0,
      }));
      res.json({ sessions: sessionsWithMessages });
    } catch (error: any) {
      console.error("[Sessions] Error:", error);
      res.status(500).json({ error: error?.message || "获取会话失败" });
    }
  });

  // 获取单个会话及其消息（分页：默认最新 50 条，?before=<msgId>&limit=50 往前翻）
  app.get("/api/sessions/:sessionId", async (req, res) => {
    try {
      const { sessionId } = req.params;
      const session = db.getSession(sessionId);

      if (!session) {
        return res.status(404).json({ error: "会话不存在" });
      }

      const before = typeof req.query.before === 'string' && req.query.before ? req.query.before : undefined;
      const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : NaN;
      const page = db.getMessagesPage(sessionId, {
        before,
        limit: Number.isFinite(limitRaw) ? limitRaw : undefined,
      });
      const messages = page.messages;

      // 解析 tool_calls / images / blocks 的 JSON。
      // 坏值（历史遗留、手改过库）不能让整个会话打不开，所以逐条兜住。
      const parsedMessages = messages.map(msg => ({
        ...msg,
        tool_calls: parseJsonColumn(msg.tool_calls),
        images: parseJsonColumn(msg.images),
        // 有序块序列（E2）。老消息为 NULL，前端会退回旧字段还原
        blocks: parseJsonColumn(msg.blocks),
        // 真引用（多次引用 2026-12-31）：quotes 为权威数组；quote 保留首条兼容旧前端。
        // 老消息只有 quote 单条时归一成单元素数组，前端无需分叉。
        quote: parseQuoteColumn(msg.quote),
        quotes: parseQuotesColumn(msg.quotes) ?? (() => {
          const legacy = parseQuoteColumn(msg.quote);
          return legacy ? [legacy] : null;
        })(),
        // 结构化附件清单（2026-12-31）：MessageAttachment[]；老消息为 NULL
        attachments: parseJsonColumn(msg.attachments),
      }));

      // A98：顺带返回所属项目。前端据此在会话头部显示「当前项目」，
      // 也据此知道「这个会话有没有项目记忆」。取不到就是没绑目录，正常。
      //
      // A100：`dangling` —— 上一轮没有产出回复。
      //
      // 为什么必须在这里算、而且要后端算：
      //   · 运行态（runHub）只活在内存里，进程一重启就没了。用户重开应用后，
      //     那条「发出去了但没有回答」的用户消息还留在库里，界面上却什么都不说，
      //     用户会以为是消息丢了或者自己没发出去。
      //   · 前端算不了：它不知道**别的窗口/别的标签页**是不是正在跑这一轮。
      //     只凭「最后一条是 user」就报中断，会在正常执行中误报。
      //
      // 判定只有一条：最后一条消息是 user，且这个会话当前没有活跃 run。
      // 于是「正常等待回复」不会被误判（有活跃 run），「应用被关掉」必然命中。
      //
      // 措辞上刻意说「没有产出回复」而不是「被中断」：用户手动中止、进程崩溃、
      // 应用被强关，在这里留下的痕迹完全一样，硬要区分就是在编。
      const lastMessage = db.getLatestMessage(sessionId);
      const hasActiveRun = runHub.activeRuns().some(r => r.sessionId === sessionId);
      const dangling =
        !hasActiveRun && lastMessage?.role === "user"
          ? { messageId: lastMessage.id, at: lastMessage.created_at }
          : null;

      const cwdIsGit = session.cwd ? await isGitWorkTree(session.cwd) : false;

      res.json({
        session,
        project: getSessionProject(sessionId) ?? null,
        messages: parsedMessages,
        // 分页元信息：老客户端忽略这两个字段时行为与以前一致（只是只看到最新一页）
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
        dangling,
        cwdIsGit,
      });

      // 响应先发出去，再在后台把进程热起来（顺序不能反：预热要几秒）
      prewarmForSession(session);
    } catch (error: any) {
      console.error("[Session] Error:", error);
      res.status(500).json({ error: error?.message || "获取会话失败" });
    }
  });

  // 创建新会话
  /**
   * 群聊任务面板的快照（C4 期三）。
   *
   * 只读：返回这一会话的 group_tasks 台账 + 每个成员的 group_workspaces
   * 槽位。前端任务面板据此画「负责人 / 状态 / 工作区 / 待审查变更数」。
   *
   * 为什么单独一个端点而不是塞进 GET /api/sessions/:id：
   *   · 任务台账只在群聊有意义，单聊拉一次是白付；
   *   · 面板要跟随 run 结束刷新，独立端点能单独重取，不用整会话重载。
   *
   * changes_json 在这里解析成数组，前端不必再 parse 一次坏值（历史遗留
   * 手改库的坏 JSON 会让整个面板崩掉）。
   */
  app.get("/api/sessions/:sessionId/group-tasks", (req, res) => {
    try {
      const { sessionId } = req.params;
      const session = db.getSession(sessionId);
      if (!session) return res.status(404).json({ error: "会话不存在" });

      const tasks = db.listGroupTasks(sessionId).map(task => ({
        ...task,
        member_ids: parseJsonColumn(task.member_ids) ?? [],
      }));
      const workspaces = db.listGroupWorkspaces(sessionId).map(slot => ({
        ...slot,
        changes: parseJsonColumn(slot.changes_json) ?? [],
      }));

      res.json({ tasks, workspaces });
    } catch (error: any) {
      console.error("[GroupTasks] Error:", error);
      res.status(500).json({ error: error?.message || "获取任务快照失败" });
    }
  });

  /**
   * 待审查变更快照（C4 期四）。
   *
   * 返回每个隔离槽位的改动文件、冲突判定、可采纳性。冲突是**整体审查问题**：
   * 被两个以上成员改到的文件列在 conflictFiles 里，对应槽位 adoptable=false
   * ——UI 不许对它们单独给「采纳」按钮假装安全。
   */
  app.get("/api/group-workspaces/:sessionId/review", async (req, res) => {
    try {
      const { sessionId } = req.params;
      if (!db.getSession(sessionId)) return res.status(404).json({ error: "会话不存在" });
      const snapshot = await groupReview.buildReviewSnapshot(sessionId);
      res.json(snapshot);
    } catch (error: any) {
      console.error("[GroupReview] Error:", error);
      res.status(500).json({ error: error?.message || "获取待审查快照失败" });
    }
  });

  /**
   * M2 review：记录一次评审打分（多评审员取最高）。
   *
   * 只收「一个评审员的一个分数」，整份明细由服务端合并 —— 同一 reviewerId
   * 再次打分是覆盖，不是追加（评审员改主意时不该在面板上同时留着两个分）。
   * 分数校验在 `groupReview.submitReviewScore` 里做，非法值 400 不静默纠正。
   */
  app.post("/api/group-workspaces/:sessionId/review-score", (req, res) => {
    try {
      const { sessionId } = req.params;
      const { slotKey, reviewerId, reviewerName, score, note } = req.body ?? {};
      if (!db.getSession(sessionId)) return res.status(404).json({ error: "会话不存在" });
      if (typeof slotKey !== "string" || !slotKey) {
        return res.status(400).json({ error: "缺少 slotKey" });
      }
      const result = groupReview.submitReviewScore(sessionId, slotKey, {
        reviewerId: typeof reviewerId === "string" ? reviewerId : "",
        reviewerName: typeof reviewerName === "string" ? reviewerName : undefined,
        score: typeof score === "number" ? score : Number(score),
        note: typeof note === "string" ? note : undefined,
      });
      if (!result.ok) return res.status(400).json({ error: result.error });
      res.json(result);
    } catch (error: any) {
      console.error("[GroupReview] Score error:", error);
      res.status(500).json({ error: error?.message || "记录评分失败" });
    }
  });

  /**
   * 决策一个槽位：adopt / keep / discard。
   *
   * discard 必须带 `confirm: true`——删槽位是不可逆操作（虽然磁盘目录保留），
   * 没有二次确认就不执行。这是完成标准 3 的服务端一半（UI 那半在期四面板）。
   */
  app.post("/api/group-workspaces/:sessionId/decide", async (req, res) => {
    try {
      const { sessionId } = req.params;
      const { agentId, slotKey: rawSlotKey, action, confirm } = req.body ?? {};
      if (!db.getSession(sessionId)) return res.status(404).json({ error: "会话不存在" });
      /**
       * 定位槽位：`slotKey`（槽位 id，编排路径）优先，退回 `agentId`（期四的
       * 老请求形状，非编排路径上两者恰好相等）。
       *
       * 两个都收不是宽容，是两种真实路径：编排路径下同一 Agent 可能有两个槽位，
       * 只说 agentId 定位不到唯一一行；而非编排路径（老数据、非编排群）根本
       * 没有槽位 id。缺了任何一个字段就 400，不猜。
       */
      const slotKey =
        typeof rawSlotKey === 'string' && rawSlotKey.trim()
          ? rawSlotKey.trim()
          : typeof agentId === 'string' && agentId.trim()
            ? agentId.trim()
            : '';
      if (!slotKey) {
        return res.status(400).json({ error: "缺 slotKey 或 agentId" });
      }
      if (!groupReview.isReviewAction(action)) {
        return res.status(400).json({ error: `action 只能是 adopt / keep / discard，收到 ${JSON.stringify(action)}` });
      }
      if (action === 'discard' && confirm !== true) {
        return res.status(400).json({ error: "丢弃需要二次确认（confirm: true）", needConfirm: true });
      }
      const result = await groupReview.applyDecision(sessionId, slotKey, action);
      if (!result.ok && result.error) {
        return res.status(409).json(result);
      }
      res.json(result);
    } catch (error: any) {
      console.error("[GroupReview] Decide error:", error);
      res.status(500).json({ error: error?.message || "决策失败" });
    }
  });

  app.post("/api/sessions", async (req, res) => {
    try {
      const {
        model,
        title = AUTO_SESSION_TITLE,
        agentId = null,
        kind = "direct",
        agentIds = null,
        orchestration = null,
        // P4：工作目录 + 场景绑定（均可选）
        cwd = null,
        // A62：思考强度档位（可选）。只在该模型真有档位表时才由前端下发，
        // 后端不校验合法性（见 SendContext.reasoningEffort 的说明）。
        reasoningEffort = null,
        scenarioId = null,
        systemPrompt = null,
        // A123：会话级权限模式（可选）。新建时就选了要一起落库，
        // 否则「新建页选了全放行、第一条消息却按 default 弹窗问人」。
        permissionMode = null,
        // C4 期一：群聊隔离与汇合偏好。null = 没设过（隔离自动 / 汇合默认暂停）
        groupWorktree = null,
        autoMerge = null,
        // R-13：群聊并行隔离时是否把主区 .env* 复制进成员检出（默认关）
        groupEnvHydrate = null,
        // B4：额外工作目录（可选）。只有 ACP 通道有原生落点，但落库与通道无关
        // —— 用户先设好、之后换 Agent 也不该丢。
        extraDirs = null,
      } = req.body;
      const modeCheck = permissionModeOf(permissionMode);
      if (modeCheck.error) return res.status(400).json({ error: modeCheck.error });
      const extraCheck = additionalDirectoriesOf(extraDirs);
      if (extraCheck.error) return res.status(400).json({ error: extraCheck.error });
      const wtCheck = parseNullableBool(groupWorktree, 'groupWorktree');
      if (!wtCheck.ok) return res.status(400).json({ error: wtCheck.error });
      const amCheck = parseNullableBool(autoMerge, 'autoMerge');
      if (!amCheck.ok) return res.status(400).json({ error: amCheck.error });
      // R-13：只认布尔，非法值 400 不静默纠正
      if (groupEnvHydrate !== undefined && groupEnvHydrate !== null && typeof groupEnvHydrate !== 'boolean') {
        return res.status(400).json({ error: 'groupEnvHydrate 只能是布尔值' });
      }
      const now = new Date().toISOString();

      // A63：与 PATCH /api/sessions/:id 同一把尺子 —— 确定不存在的目录不落库。
      if (typeof cwd === 'string' && cwd && validateDirectory(cwd) === 'not-found') {
        return res.status(400).json({ error: `工作目录不存在：${cwd}` });
      }

      // 群聊没有单一 Agent，模型按发起时的选择原样落库（成员各自的模型在调用时解析）
      const sessionModel = kind === 'group'
        ? (model || SDK_DEFAULT_MODEL)
        : (resolveModelForAgent(agentId ?? '', model) ?? '');

      // 群聊成员统一以 JSON 字符串落库；传进来的可能是数组，也可能已经是字符串
      const agentIdsJson = Array.isArray(agentIds)
        ? JSON.stringify(agentIds.filter((v: unknown) => typeof v === 'string'))
        : (typeof agentIds === 'string' ? agentIds : null);

      // A98：按工作目录关联项目。同一个目录的多个会话共用一个项目，
      // 记忆也随之共用 —— 这正是「项目记忆」这个概念的落点。
      // 没指定目录的会话（纯问答）保持不绑定：它不属于任何项目，
      // 硬塞一个「进程当前目录」会让它的记忆错误地共享到一个假项目里。
      const project = typeof cwd === 'string' && cwd ? getOrCreateProject(cwd) : undefined;

      const session = db.createSession({
        id: uuidv4(),
        title,
        model: sessionModel,
        // 群聊没有单一归属 Agent，agent_id 留空，成员看 agent_ids
        agent_id: kind === 'group' ? null : agentId,
        // 新建时还没有 SDK 侧会话 id，第一次调用返回 init 事件后才回填
        sdk_session_id: null,
        kind: kind === 'group' ? 'group' : 'direct',
        agent_ids: kind === 'group' ? agentIdsJson : null,
        orchestration: kind === 'group' ? orchestration : null,
        // P4：工作目录与场景绑定随会话一起落库，刷新后仍在
        cwd: typeof cwd === 'string' && cwd ? cwd : null,
        reasoning_effort: typeof reasoningEffort === 'string' && reasoningEffort ? reasoningEffort : null,
        scenario_id: typeof scenarioId === 'string' && scenarioId ? scenarioId : null,
        system_prompt: typeof systemPrompt === 'string' && systemPrompt ? systemPrompt : null,
        // A123：新建时就选了档位要随会话落库（`permissionModeOf` 已校验过合法性）
        permission_mode: modeCheck.value ?? null,
        project_id: project?.id ?? null,
        group_worktree: nullableBoolToSql(wtCheck.value) ?? null,
        auto_merge: nullableBoolToSql(amCheck.value) ?? null,
        group_env_hydrate: typeof groupEnvHydrate === 'boolean' ? (groupEnvHydrate ? 1 : 0) : null,
        extra_dirs: extraCheck.value ?? null,
        created_at: now,
        updated_at: now
      });

      const cwdIsGit = session.cwd ? await isGitWorkTree(session.cwd) : false;
      res.json({ session, cwdIsGit });

      // 新建会话通常紧接着就要发第一条消息 —— 提前把进程热起来（A109）
      prewarmForSession(session);
    } catch (error: any) {
      console.error("[Create Session] Error:", error);
      res.status(500).json({ error: error?.message || "创建会话失败" });
    }
  });

  /**
   * A63：校验工作目录（cwd）是不是一个真能进去的目录。
   *
   * 实现在 `server/workspaceDir.ts`（拆开是为了让验证脚本能单测它 ——
   * import 本文件会连带启动服务）。三种结局的语义见那里的注释：
   * 只对**确定不存在**的值说不，查不明白的放过。
   */

  /**
   * 群自主编排配置（一期：配置 + 预览）。
   *
   * 整份读写，不提供逐行 patch：槽位与阶段互相引用，逐行更新必然出现坏中间态。
   * 读取侧老群返回空数组 —— 「没配过」不是错误，界面据此显示「尚未编排」。
   */
  /**
   * M2：编排预算解析已挪到 `shared/orchestration-budget.ts` —— 闸门要直接
   * import 同一份判据跑边界断言（0 / 负数 / 非整数 token 都必须报错）。
   */

  /**
   * M2：编排台账（只读）。
   *
   * 返回逐棒明细 + 累计消耗 —— 预算熔断的判据就是后者，界面显示同一个数，
   * 用户才不会看到「明明还有余额却被停了」。
   */
  app.get("/api/sessions/:sessionId/orchestration-ledger", (req, res) => {
    try {
      const raw = Number(req.query.limit);
      const limit = Number.isFinite(raw) ? Math.max(1, Math.min(1000, raw)) : 200;
      const sessionId = req.params.sessionId;
      res.json({
        entries: db.listOrchestrationLedger(sessionId, limit),
        spend: db.getOrchestrationSpend(sessionId),
        budget: db.getOrchestrationBudget(sessionId),
      });
    } catch (error: any) {
      console.error('[Orchestration] Ledger read error:', error);
      res.status(500).json({ error: error?.message || '读取编排台账失败' });
    }
  });

  /**
   * M2 编排检查点（只读）：一棒一点，与台账逐行对得上。
   *
   * 不在这里删点：回滚点是审计材料，删了就再也回答不了「那一棒改了什么」。
   */
  app.get("/api/sessions/:sessionId/orchestration-checkpoints", (req, res) => {
    try {
      const raw = Number(req.query.limit);
      const limit = Number.isFinite(raw) ? Math.max(1, Math.min(1000, raw)) : 200;
      const sessionId = req.params.sessionId;
      if (!db.getSession(sessionId)) return res.status(404).json({ error: "会话不存在" });
      res.json({ entries: db.listOrchestrationCheckpoints(sessionId, limit) });
    } catch (error: any) {
      console.error('[Orchestration] Checkpoint read error:', error);
      res.status(500).json({ error: error?.message || '读取编排检查点失败' });
    }
  });

  /**
   * M2 编排检查点回滚。
   *
   * 必须 `confirm: true`：恢复会覆盖工作区文件（虽然不删台账、不动对话），
   * 和 discard 一样是不可逆的现场改动，不允许一次误点就执行。
   */
  app.post("/api/sessions/:sessionId/orchestration-checkpoints/:checkpointId/rollback", async (req, res) => {
    try {
      const { sessionId, checkpointId } = req.params;
      if (!db.getSession(sessionId)) return res.status(404).json({ error: "会话不存在" });
      if ((req.body ?? {}).confirm !== true) {
        return res.status(400).json({ error: '请确认后再回滚', needConfirm: true });
      }
      const { restoreOrchestrationCheckpoint } = await import('../orchestration-checkpoints.js');
      const result = await restoreOrchestrationCheckpoint(sessionId, checkpointId);
      if (!result.ok) return res.status(400).json({ error: result.reason });
      res.json(result);
    } catch (error: any) {
      console.error('[Orchestration] Checkpoint rollback error:', error);
      res.status(500).json({ error: error?.message || '回滚编排检查点失败' });
    }
  });

  app.get("/api/sessions/:sessionId/orchestration-config", (req, res) => {
    try {
      const sessionId = req.params.sessionId;
      res.json({
        ...orchConfigFromDb(db.getGroupOrchestration(sessionId)),
        // M2：预算与配置一起读 —— 前端只发一次请求就能把「图 + 上限」画全。
        budget: db.getOrchestrationBudget(sessionId),
      });
    } catch (error: any) {
      console.error('[Orchestration] Read error:', error);
      res.status(500).json({ error: error?.message || '读取编排配置失败' });
    }
  });

  app.put("/api/sessions/:sessionId/orchestration-config", (req, res) => {
    try {
      const parsed = parseOrchestrationConfig(req.body);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      /* M2：预算先校验、再落库。非法值 400 且**不写任何东西** ——
         半份配置写进去，用户会以为上限生效了。 */
      const budget = parseOrchestrationBudget(req.body?.budget);
      if (!budget.ok) return res.status(400).json({ error: budget.error });
      const sessionId = req.params.sessionId;
      let session = db.getSession(sessionId);
      let created = false;
      if (!session) {
        /**
         * 二期⑤：新建群「直接进编排」的服务端一半。
         *
         * 从通讯录建出来的是本地空壳群（isLocal），后端要等首条消息才落库 ——
         * 在那之前 PUT 配置必然 404，于是「配好编排再发第一条消息」根本不可达，
         * 新群的第一条消息只能走固定模式。
         *
         * 配置本身已经通过了整份校验（槽位引用、退回目标、主控唯一），给这个
         * 会话 id 落一行群壳是安全的：kind='group'、agent_ids 用配置里的成员，
         * 首条消息到达时 /api/group-chat 会直接复用这一行。标题允许请求体带
         * （前端建群时算好的那份），没带就落默认值 —— 让库里的行和界面上的
         * 本地会话长得一样，刷新后不会突然改名。
         */
        const rawTitle = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
        const title = (rawTitle || '未命名群聊').slice(0, 60);
        const now = new Date().toISOString();
        session = db.createSession({
          id: sessionId,
          title,
          model: '',
          agent_id: null,
          sdk_session_id: null,
          kind: 'group',
          agent_ids: JSON.stringify(parsed.agentIds),
          orchestration: 'dispatch',
          cwd: null,
          reasoning_effort: null,
          scenario_id: null,
          system_prompt: null,
          created_at: now,
          updated_at: now,
        });
        created = true;
      }
      if (session.kind !== 'group') return res.status(400).json({ error: '只有群聊才有编排配置' });
      db.replaceGroupOrchestration(sessionId, parsed.value);
      // M2：预算与配置同一次请求落库；两项都为空 = 清掉上限（不是「保持原值」）
      db.saveOrchestrationBudget(sessionId, budget.value);
      // 同步 sessions.agent_ids：成员栏、群头像拼贴、发消息的成员池都读这一列，
      // 只写新表会让界面出现「编排里有这个人、群里却没有」的分裂。
      db.updateSession(sessionId, { agent_ids: JSON.stringify(parsed.agentIds) });
      res.json({
        ...orchConfigFromDb(db.getGroupOrchestration(sessionId)),
        budget: db.getOrchestrationBudget(sessionId),
        agentIds: parsed.agentIds,
        // 告诉调用方「这次是给空壳群落的行」——前端据此知道首次配置已生效
        ...(created ? { createdSession: true } : {}),
      });
    } catch (error: any) {
      console.error('[Orchestration] Save error:', error);
      res.status(500).json({ error: error?.message || '保存编排配置失败' });
    }
  });

  app.delete("/api/sessions/:sessionId/orchestration-config", (req, res) => {
    try {
      db.clearGroupOrchestration(req.params.sessionId);
      res.json({ success: true });
    } catch (error: any) {
      console.error('[Orchestration] Clear error:', error);
      res.status(500).json({ error: error?.message || '清除编排配置失败' });
    }
  });

  // 更新会话
  app.patch("/api/sessions/:sessionId", async (req, res) => {
    try {
      const { sessionId } = req.params;
      const { title, model, orchestration, agentIds, cwd, reasoningEffort, scenarioId, systemPrompt, pinned, agentId, permissionMode, groupWorktree, autoMerge, groupEnvHydrate, groupAvatar, groupAvatarImage, extraDirs } = req.body;
      // A123：权限档位。非法值 400，不静默纠正 —— 见 permissionModeOf 的说明
      const modeCheck = permissionModeOf(permissionMode);
      if (modeCheck.error) return res.status(400).json({ error: modeCheck.error });
      // B4：额外工作目录。同样 400 不静默纠正（`undefined` = 这次不动）
      const extraCheck = additionalDirectoriesOf(extraDirs);
      if (extraCheck.error) return res.status(400).json({ error: extraCheck.error });
      const wtCheck = parseNullableBool(groupWorktree, 'groupWorktree');
      if (!wtCheck.ok) return res.status(400).json({ error: wtCheck.error });
      const amCheck = parseNullableBool(autoMerge, 'autoMerge');
      if (!amCheck.ok) return res.status(400).json({ error: amCheck.error });
      // R-13：.env 注入授权只认布尔；非法值 400 不静默纠正
      if (groupEnvHydrate !== undefined && typeof groupEnvHydrate !== 'boolean') {
        return res.status(400).json({ error: 'groupEnvHydrate 只能是布尔值' });
      }
      const avatarCheck = parseAvatarField(groupAvatar, 'groupAvatar');
      if (!avatarCheck.ok) return res.status(400).json({ error: avatarCheck.error });
      const avatarImageCheck = parseAvatarField(groupAvatarImage, 'groupAvatarImage');
      if (!avatarImageCheck.ok) return res.status(400).json({ error: avatarImageCheck.error });

      const updates: Parameters<typeof db.updateSession>[1] = { title, model };
      /**
       * A119：空会话换 Agent。
       *
       * 前端只在一个场景下用它：通讯录「发消息」建出来的空壳会话（或清空过
       * 记录、消息数归零的会话）落在新建页，用户改主意点了另一张 Agent 卡片。
       *
       * 这里**不检查消息数** —— 「能不能换」是产品策略，由前端按「会话是否
       * 为空」决定；后端只负责如实执行。真要在这里拦，就得为一个本可以
       * 单向收敛的规则在两层各写一遍，将来只会漂移。
       * 群聊也不会走到这里：前端的新建页对群聊根本不渲染（成员由 agentIds
       * 管，改 agent_id 不改变任何实际行为，只会留下一条对不上的记录）。
       */
      if (typeof agentId === 'string' && agentId) updates.agent_id = agentId;
      // 群聊头部可以随时改编排模式与成员，这里一并支持
      if (typeof orchestration === 'string') updates.orchestration = orchestration;
      if (Array.isArray(agentIds)) {
        updates.agent_ids = JSON.stringify(
          agentIds.filter((v: unknown): v is string => typeof v === 'string')
        );
      }
      // P4：工作目录与场景绑定可随时改（空串表示清除 → 存 null）
      // A63：非空值先过目录校验，确定不存在的直接 400 —— 不把坏值写进库，
      // 也不等用户发消息时才在 spawn ENOENT 里发现。
      if (typeof cwd === 'string') {
        if (cwd && validateDirectory(cwd) === 'not-found') {
          return res.status(400).json({ error: `工作目录不存在：${cwd}` });
        }
        updates.cwd = cwd || null;
        // A98：换目录 = 换项目。清空目录则解绑（null）。
        // 这里同步更新而不是留给读取时现算，是因为「会话属于哪个项目」
        // 会被列表分组直接用到，每次现算会让分组查询退化成 N 次查找。
        // A220：与新建 / 首条消息落库走同一个推导函数，别在这里抄第二份判据。
        updates.project_id = projectIdForCwd(cwd);
      }
      // A62：思考强度同理。null = 清空档位、回到 CLI 自己的默认
      if (typeof reasoningEffort === 'string') updates.reasoning_effort = reasoningEffort || null;
      if (typeof scenarioId === 'string') updates.scenario_id = scenarioId || null;
      if (typeof systemPrompt === 'string') updates.system_prompt = systemPrompt || null;
      // A123：`undefined` = 这次没带这一项（不动）；`null` = 清空回「没选过」。
      // 用 `in req.body` 而不是真值判断，否则清空档位会被当成「没改」。
      if ('permissionMode' in req.body) updates.permission_mode = modeCheck.value ?? null;
      // C4 期一：与权限档同构 —— undefined 不动、null 清回默认、布尔明确设置。
      if ('groupWorktree' in req.body) updates.group_worktree = nullableBoolToSql(wtCheck.value) ?? null;
      if ('autoMerge' in req.body) updates.auto_merge = nullableBoolToSql(amCheck.value) ?? null;
      // R-13：`undefined` 不动；布尔明确设置。消费方在群聊建检出时读会话值。
      if ('groupEnvHydrate' in req.body && typeof groupEnvHydrate === 'boolean') {
        updates.group_env_hydrate = groupEnvHydrate ? 1 : 0;
      }
      // 群头像：undefined 不动、null / '' 清回默认。校验同上，非法值 400。
      if ('groupAvatar' in req.body) updates.group_avatar = avatarCheck.value;
      if ('groupAvatarImage' in req.body) updates.group_avatar_image = avatarImageCheck.value;
      // B4：额外工作目录。`undefined` = 不动、`null`（或空数组）= 清空。
      // 用 `in req.body` 而不是真值判断，否则「清空」会被当成「没改」。
      if ('extraDirs' in req.body) updates.extra_dirs = extraCheck.value ?? null;
      // 置顶开关（消息列表右键菜单）。只认布尔，避免 "false" 字符串被当成真
      if (typeof pinned === 'boolean') updates.pinned = pinned ? 1 : 0;

      /**
       * 群成员从「成员栏 / 群设置」改了 agentIds 时，同步修剪编排配置。
       * 不这么做会出现两份事实：编排里还有这个人、群里已经没这个人了；
       * 二期接上引擎后会对着不存在的成员派活。
       * 只删不再属于群的槽位和因此空掉的阶段，不擅自重排或改名。
       */
      if (Array.isArray(agentIds)) {
        const cfg = db.getGroupOrchestration(sessionId);
        if (cfg.members.length > 0) {
          const keep = new Set(
            agentIds.filter((v: unknown): v is string => typeof v === 'string')
          );
          const current = orchConfigFromDb(cfg);
          const keptMembers = current.members.filter(m => keep.has(m.agentId));
          const keptIds = new Set(keptMembers.map(m => m.id));
          const keptStages = current.stages
            .map(s => ({ ...s, memberIds: s.memberIds.filter(id => keptIds.has(id)) }))
            .filter(s => s.memberIds.length > 0);
          db.replaceGroupOrchestration(sessionId, { members: keptMembers, stages: keptStages });
        }
      }

      const success = db.updateSession(sessionId, updates);

      if (!success) {
        return res.status(404).json({ error: "会话不存在" });
      }

      if (typeof cwd === 'string') {
        const cwdIsGit = cwd ? await isGitWorkTree(cwd) : false;
        return res.json({ success: true, cwdIsGit });
      }
      res.json({ success: true });
    } catch (error: any) {
      console.error("[Update Session] Error:", error);
      res.status(500).json({ error: error?.message || "更新会话失败" });
    }
  });

  /**
   * A63：最近用过的目录（工作区面板的「最近目录」）。
   *
   * 数据源就是 sessions.cwd 本身（见 db.getRecentDirectories 的口径注释）：
   * 用过才算，不另建表、不记「选过没用过」的幽灵条目。目录被所有会话放弃后
   * 自然从列表消失 —— 两份数据不可能各说各话。
   *
   * 这个端点**不校验目录是否还存在**：一个曾经用过、现在被删掉的目录出现在
   * 最近列表里是有信息量的（用户大概想找回它），点了再由前端的校验给反馈。
   */
  /**
   * 切换会话模型：ACP 走真正的 `session/set_config_option` 下发，其它 Agent 只落库。
   *
   * 为什么单独一条路由而不塞进 PATCH /api/sessions/:id：
   * PATCH 是「本地选择」——写完 localStorage 与 DB 就结束。ACP 的切换有
   * **服务端副作用**，可能失败、可能回包不确认。把两件失败语义完全不同的事
   * 塞进同一个口子，前端就分不清「存好了」和「Agent 真的换了」。
   *
   * `localOnly: true` 是给前端的明确信号：这个 Agent 没有服务端切换通道，
   * 照老路记本地即可 —— 前端不需要知道什么是 ACP、也不需要猜 Agent 类型。
   *
   * ACP 但正式会话还没建立时返回 `pending: true`：用户选择会落库并由适配器
   * 记下，下一次 send 建好原生会话后补发。前端据此显示「待生效」，不会把
   * 没下发的选择误报成已切换。
   */
  app.post("/api/sessions/:sessionId/model-option", async (req, res) => {
    try {
      const { sessionId } = req.params;
      const { modelId } = req.body ?? {};
      if (typeof modelId !== 'string' || !modelId.trim()) {
        return res.status(400).json({ error: 'modelId 必填' });
      }
      const session = db.getSession(sessionId);
      if (!session) return res.status(404).json({ error: "会话不存在" });

      const route = parseModelRouteValue(modelId);
      if (!route) return res.status(400).json({ error: `无法识别的模型：${modelId}` });

      const provider = session.agent_id ? registry.getProvider(session.agent_id) : undefined;
      const acp = provider instanceof AcpAdapter ? provider : null;
      const switchConfig = acp?.modelSwitchConfig ?? null;

      // 没有服务端通道：照旧落库，明确告诉前端这是本地选择。
      if (!acp || !switchConfig) {
        db.updateSession(sessionId, { model: modelId });
        return res.json({ ok: true, localOnly: true });
      }

      // 下发值交给适配器按「对方 configOptions 列出的取值」决定：DSH 是
      // ["provider","model"] 的 JSON 数组，Kimi 是斜杠串 provider/model（传
      // JSON 数组会被 Kimi 判为不在 config.toml 里直接 -32603）。这里不信任
      // 前端传来的 configId，只认适配器自己从 configOptions 发现的那个 ——
      // 配置 id 是会话级事实，不是全局常量。
      const value = acp.modelOptionValueFor(route);
      const result = await acp.setModelOption(sessionId, switchConfig.configId, value);

      // pending 时选择本身已经落在会话里，但还没有原生会话可供下发；前端会
      // 标成「待生效」，下一次真正建立 ACP 会话时由适配器补发。这里绝不
      // 报 applied —— 那条路会让人以为这一轮就已经用上新模型。
      db.updateSession(sessionId, { model: modelId });
      return res.json({
        ok: true,
        localOnly: false,
        ...(result === 'pending'
          ? {
              pending: true,
              message: '模型已记录，将在会话建立后自动生效',
            }
          : { pending: false }),
        configId: switchConfig.configId,
        value,
      });
    } catch (error: any) {
      // 切失败必须如实报：前端据此回滚选中值，绝不「失败也显示切好了」。
      console.error('[Session] 切换模型失败:', error);
      return res.status(500).json({ error: error?.message || '切换模型失败' });
    }
  });

  app.get("/api/recent-directories", (_req, res) => {
    try {
      const directories = db.getRecentDirectories();
      // 顺带带上已忽略几条：面板要用它决定「全部恢复」那一行出不出现。
      // 不另开一个端点，是为了让打开面板只发一次请求。
      res.json({ directories, dismissedCount: dismissedCount() });
    } catch (error: any) {
      console.error("[Recent Directories] Error:", error);
      res.status(500).json({ error: error?.message || "获取最近目录失败" });
    }
  });

  /**
   * A131：点 × 忽略一个最近目录。
   *
   * 落在服务端而不是 localStorage：打包态端口每次都不一样，localStorage 按源隔离，
   * 用户点完下次打开就全忘了（原因写在 `server/dismissed-dirs.ts` 文件头）。
   * 只改忽略清单，**不动任何会话的 cwd** —— 用户不想在快捷列表里看见它，
   * 不等于想把所有会话的工作目录清空。
   */
  app.post("/api/recent-directories/dismiss", (req, res) => {
    const { path: dir } = req.body ?? {};
    if (typeof dir !== "string" || !dir.trim()) {
      res.status(400).json({ error: "path 不能为空" });
      return;
    }
    res.json({ ok: true, dismissed: dismiss(dir) });
  });

  /**
   * 撤销全部忽略。
   *
   * 只做「全部恢复」不做单条恢复：列表里已经没有已忽略项的展示位，
   * 逐条找回要先把它们列出来，那是另一套 UI。清掉重来最诚实，也不会误恢复。
   */
  app.post("/api/recent-directories/restore", (_req, res) => {
    res.json({ ok: true, restored: restoreAllDismissed() });
  });

  /**
   * A77：工作区文件面板 —— 列出会话工作目录下的某一层。
   *
   * ## 为什么不接受「传一个绝对路径进来」
   *
   * 路径的根必须由**服务端**从 `session.cwd` 取，前端只能传相对路径。
   * 让前端传绝对路径，等于把「能看哪里」的决定权交给被约束方 —— 那正是
   * `shared/scenarios.ts` 里「谁约束谁」那条注释在防的事。
   *
   * ## 为什么没有 cwd 时是 409 而不是退回进程目录
   *
   * 退回 `process.cwd()` 会把应用自己的安装目录（打包态是 resources 里）
   * 当成用户的项目展示出来，看起来像「你的项目只有一堆 asar」。宁可明确
   * 说「这个会话还没绑工作目录」，也不给一个错误的根。
   */
  const FS_STATUS: Record<FsErrorCode, number> = {
    "no-root": 404,
    "not-found": 404,
    "not-dir": 400,
    escape: 403,
    denied: 403,
  };

  app.get("/api/fs/list", (req, res) => {
    try {
      const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : "";
      const rel = typeof req.query.path === "string" ? req.query.path : "";
      if (!sessionId) {
        return res.status(400).json({ error: "缺少 sessionId" });
      }

      const session = db.getSession(sessionId);
      if (!session) {
        return res.status(404).json({ error: "会话不存在" });
      }
      if (!session.cwd) {
        return res.status(409).json({
          error: "该会话未绑定工作目录",
          code: "no-cwd",
        });
      }

      const result = listDir(session.cwd, rel);
      if ("error" in result) {
        return res.status(FS_STATUS[result.error]).json({
          error: FS_ERROR_TEXT[result.error],
          code: result.error,
        });
      }

      res.json(result);
    } catch (error: any) {
      console.error("[Fs List] Error:", error);
      res.status(500).json({ error: error?.message || "读取目录失败" });
    }
  });

  /**
   * A86：工作区面板的**只读预览**。
   *
   * ## 为什么需要它
   *
   * A77 的取舍是「点文件 = 用系统程序打开」，理由是内嵌编辑器要 monaco +
   * 语言服务 + 保存链路。但用户的实际反馈是：面板叫「工作区」，点一个 md
   * 却跳出应用，观感就是假的。所以这里补的是**只读预览**，不是编辑器 ——
   * 没有保存、没有写回、没有冲突处理，写操作仍然只有 Agent 与外部编辑器两条路。
   *
   * ## 边界
   *
   * - containment 与 `/api/fs/list` 完全一致（`resolveInside`，realpath 后比对）；
   * - 文本上限 1 MB，超限返回 `too-large` 而不是截一半（截断的源码更误导）；
   * - 图片不塞进 JSON，走 `/api/fs/raw` 直出；
   * - 二进制（前 8 KB 有 NUL）返回 `binary`，界面提示改用系统程序打开。
   */
  app.get("/api/fs/read", (req, res) => {
    try {
      const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : "";
      const rel = typeof req.query.path === "string" ? req.query.path : "";
      if (!sessionId) {
        return res.status(400).json({ error: "缺少 sessionId" });
      }
      if (!rel) {
        return res.status(400).json({ error: "缺少 path" });
      }

      const session = db.getSession(sessionId);
      if (!session) {
        return res.status(404).json({ error: "会话不存在" });
      }
      if (!session.cwd) {
        return res.status(409).json({ error: "该会话未绑定工作目录", code: "no-cwd" });
      }

      const result = readFileInside(session.cwd, rel);
      if ("error" in result) {
        return res.status(FS_STATUS[result.error]).json({
          error: FS_ERROR_TEXT[result.error],
          code: result.error,
        });
      }

      // 图片只给 URL，正文由 /api/fs/raw 直出：base64 塞进 JSON 会让 1 MB 的图
      // 变成 1.4 MB 的字符串，还要在渲染进程里再解一遍。
      if (result.kind === "image") {
        const qs = new URLSearchParams({ sessionId, path: rel });
        return res.json({ ...result, url: `/api/fs/raw?${qs.toString()}` });
      }
      res.json(result);
    } catch (error: any) {
      console.error("[Fs Read] Error:", error);
      res.status(500).json({ error: error?.message || "读取文件失败" });
    }
  });

  /** A86：图片预览的原始字节。只放行图片 MIME，其余一律 415。 */
  app.get("/api/fs/raw", (req, res) => {
    try {
      const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : "";
      const rel = typeof req.query.path === "string" ? req.query.path : "";
      if (!sessionId || !rel) {
        return res.status(400).json({ error: "缺少 sessionId 或 path" });
      }

      const session = db.getSession(sessionId);
      if (!session) return res.status(404).json({ error: "会话不存在" });
      if (!session.cwd) return res.status(409).json({ error: "该会话未绑定工作目录", code: "no-cwd" });

      const result = readFileInside(session.cwd, rel);
      if ("error" in result) {
        return res.status(FS_STATUS[result.error]).json({
          error: FS_ERROR_TEXT[result.error],
          code: result.error,
        });
      }
      if (result.kind !== "image") {
        return res.status(415).json({ error: "只支持图片预览" });
      }

      // sendFile 会按扩展名给 Content-Type；路径已经过 realpath containment 校验
      res.setHeader("Cache-Control", "no-store");
      // SVG 是图片也是文档：直接在地址栏打开时里面的 <script> 会以**应用源**执行。
      // 这里用 CSP 把它按静态图对待（禁脚本、禁外链），预览用 <img> 时行为不变。
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
      res.sendFile(result.abs);
    } catch (error: any) {
      console.error("[Fs Raw] Error:", error);
      res.status(500).json({ error: error?.message || "读取图片失败" });
    }
  });

  /**
   * P3：人机同屏 —— 远程调试端点查询。
   *
   * ## 为什么走「读文件」而不是 import electron
   *
   * 这个服务在浏览器开发态跑在纯 Node 里（`npm run dev` 的 server），
   * import electron 会直接炸。而端点信息本来就必须落地成文件 —— Agent 是
   * 外部 CLI 子进程，看不见主进程的内存，只能从文件或环境变量里发现它。
   * 所以两边共用同一份 `data/cdp.json`，没有第二处真相。
   *
   * ## 为什么不返回 ws 端点给任意调用方
   *
   * 只绑回环 + 端口随机，已经把暴露面收得很小；但既然要开一个 HTTP 查询口，
   * 就把「够用」和「全部」分开：这里给 enabled / port / targetUrl，
   * 完整 ws 端点仍然只从 `data/cdp.json` 与 `OPC_CDP_TARGET` 环境变量取
   * —— 后两者是给 Agent 的，本来就要能驱动页面。
   */
  app.get("/api/browser/cdp", (_req, res) => {
    const file = path.join(dataDirPath, "cdp.json");
    let descriptor: Record<string, unknown> | null = null;
    try {
      descriptor = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      descriptor = null;
    }
    if (!descriptor) {
      return res.json({
        enabled: false,
        port: null,
        hasTarget: false,
        targetUrl: "",
        // 应用没跑在 Electron 里（浏览器开发态）或还没写过描述符
        reason: "descriptor-missing",
      });
    }
    res.json({
      enabled: descriptor.enabled === true,
      port: typeof descriptor.port === "number" ? descriptor.port : null,
      hasTarget: !!descriptor.target,
      targetUrl:
        typeof descriptor.target === "object" && descriptor.target
          ? String((descriptor.target as { url?: unknown }).url ?? "")
          : "",
    });
  });

  // 删除会话（迁出前它就是本分区的最后一条 —— 注册顺序保持与拆分前一致）
  app.delete("/api/sessions/:sessionId", (req, res) => {
    try {
      const { sessionId } = req.params;
      const { deleted, trashId } = db.deleteSessionWithTrashId(sessionId);

      if (!deleted) {
        return res.status(404).json({ error: "会话不存在" });
      }

      // B1：删除留了一份快照进回收站 —— 把 id 回给前端，界面才能给「撤销」，
      // 而不是让用户以为数据没了（回收站 30 天后才过期）。
      res.json({ success: true, restorable: !!trashId, trashId });
    } catch (error: any) {
      console.error("[Delete Session] Error:", error);
      res.status(500).json({ error: error?.message || "删除会话失败" });
    }
  });

  // ════════ B1：回收站（删除的后悔药，保留 30 天）════════
  // 只给「能恢复」这一个出口。刻意不做「永久删除」按钮：删都删了，
  // 多一个按钮只多一次误点机会；过期自然清理。
  app.get("/api/trash", (_req, res) => {
    try {
      const items = db.listTrash().map(t => {
        // 界面要的是「干净的标题 + 消息条数」两个字段（徽标与搜索都依赖它），
        // 存储层 label 的 `· N 条消息` 后缀在 trash.viewOf 里拆掉。
        const view = trashView(t);
        return {
          id: t.id,
          kind: t.kind,
          sessionId: t.session_id,
          label: view.title,
          messageCount: view.messageCount,
          deletedAt: t.deleted_at,
          expiresAt: t.expires_at,
        };
      });
      res.json({ items });
    } catch (error: any) {
      console.error("[Trash] List Error:", error);
      res.status(500).json({ error: "读取回收站失败" });
    }
  });

  app.post("/api/trash/:trashId/restore", (req, res) => {
    try {
      const result = db.restoreTrashItem(req.params.trashId);
      if (result === "ok") return res.json({ success: true });
      if (result === "ok-degraded") {
        // 旧版本快照缺编排图字段：会话/消息回来了，但群聊编排配置无法恢复。
        // 仍返回 200（数据确实救回来了），但带 degraded + 说明，界面必须提示。
        return res.json({
          success: true,
          degraded: true,
          warning: "会话已恢复，但该快照由旧版本创建，群聊编排配置、台账与隔离槽位无法恢复",
        });
      }
      if (result === "conflict") {
        // 409 而不是 500：这不是服务端故障，是「同名会话已经重新建了」的
        // 业务冲突，界面据此提示「已存在同 id 会话，无法覆盖」。
        return res.status(409).json({
          error: "该会话已被重新创建，恢复会覆盖新数据 —— 已取消",
          code: "trash_conflict",
        });
      }
      if (result === "expired") {
        // 410 Gone：它确实存在过，但保留期已过（30 天/OPC_TRASH_RETENTION_DAYS）。
        // 用 410 而不是 404，界面才能提示「已超过保留期」而不是含糊的「找不到」。
        return res.status(410).json({
          error: "这条记录已超过保留期，无法恢复",
          code: "trash_expired",
        });
      }
      // 404：数据本来就损坏或从未存在
      return res.status(404).json({ error: "回收站里没有这条记录" });
    } catch (error: any) {
      console.error("[Trash] Restore Error:", error);
      res.status(500).json({ error: "恢复失败" });
    }
  });

  // ── 单聊 Worktree 隔离 API（2026-12-30）──────────────────────────────────

  app.get("/api/sessions/:id/worktree", async (req, res) => {
    const session = db.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: "会话不存在" });
    const isRepo = session.cwd ? await isGitWorkTree(session.cwd) : false;
    if (!session.worktree_enabled || !session.worktree_dir || !session.worktree_branch) {
      return res.json({
        enabled: false,
        isRepo,
        status: session.worktree_status ?? null,
      });
    }
    const status = await getSessionWorktreeStatus({
      repoRoot: session.cwd || session.worktree_dir,
      dir: session.worktree_dir,
      branch: session.worktree_branch,
      baseSha: session.worktree_base_sha || '',
    });
    return res.json({
      enabled: true,
      isRepo,
      dir: session.worktree_dir,
      branch: session.worktree_branch,
      baseSha: session.worktree_base_sha ?? null,
      status: status.exists ? status.status : (session.worktree_status ?? 'detached'),
      exists: status.exists,
      changedFiles: status.changedFiles,
      aheadCommits: status.aheadCommits,
    });
  });

  app.post("/api/sessions/:id/worktree/enable", async (req, res) => {
    const session = db.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: "会话不存在" });
    if (!session.cwd) return res.status(400).json({ error: "会话未绑定工作目录" });
    if (runHub.activeRuns().some(r => r.sessionId === session.id)) {
      return res.status(409).json({ error: "当前会话正在回复中，请先停止后再开启隔离工作树" });
    }
    try {
      const wt = await ensureSessionWorktree(session.id, session.cwd);
      db.updateSession(session.id, {
        worktree_enabled: 1,
        worktree_dir: wt.dir,
        worktree_branch: wt.branch,
        worktree_base_sha: wt.baseSha,
        worktree_status: wt.status,
      });
      return res.json({ ok: true, worktree: wt });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return res.status(err instanceof WorktreeError ? 400 : 500).json({ error: msg });
    }
  });

  app.post("/api/sessions/:id/worktree/merge", async (req, res) => {
    const session = db.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: "会话不存在" });
    if (!session.worktree_enabled || !session.worktree_dir || !session.worktree_branch || !session.cwd) {
      return res.status(400).json({ error: "该会话未开启隔离工作树" });
    }
    if (runHub.activeRuns().some(r => r.sessionId === session.id)) {
      return res.status(409).json({ error: "当前会话正在回复中，请先停止后再汇合" });
    }
    const message = typeof req.body?.message === 'string' ? req.body.message : undefined;
    const outcome = await mergeSessionWorktree(
      {
        sessionId: session.id,
        repoRoot: session.cwd,
        dir: session.worktree_dir,
        branch: session.worktree_branch,
        baseSha: session.worktree_base_sha || '',
        status: (session.worktree_status as 'active' | 'merged' | 'conflict' | 'detached') || 'active',
      },
      message
    );
    if (outcome.kind === 'merged' || outcome.kind === 'clean') {
      db.updateSession(session.id, {
        worktree_enabled: 0,
        worktree_dir: null,
        worktree_branch: null,
        worktree_base_sha: null,
        worktree_status: 'merged',
      });
    } else if (outcome.kind === 'conflict') {
      db.updateSession(session.id, { worktree_status: 'conflict' });
    }
    return res.status(outcome.kind === 'failed' ? 500 : outcome.kind === 'conflict' ? 409 : 200).json(outcome);
  });

  app.post("/api/sessions/:id/worktree/discard", async (req, res) => {
    const session = db.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: "会话不存在" });
    if (!session.worktree_dir || !session.worktree_branch || !session.cwd) {
      return res.status(400).json({ error: "该会话没有可丢弃的隔离工作树" });
    }
    if (runHub.activeRuns().some(r => r.sessionId === session.id)) {
      return res.status(409).json({ error: "当前会话正在回复中，请先停止后再丢弃" });
    }
    const force = req.body?.force === true;
    const result = await discardSessionWorktree(
      {
        repoRoot: session.cwd,
        dir: session.worktree_dir,
        branch: session.worktree_branch,
        baseSha: session.worktree_base_sha || '',
      },
      { force }
    );
    if (!result.ok) {
      const code = result.reason === 'DIRTY' ? 409 : result.reason === 'NOT_FOUND' ? 404 : 400;
      return res.status(code).json(result);
    }
    db.updateSession(session.id, {
      worktree_enabled: 0,
      worktree_dir: null,
      worktree_branch: null,
      worktree_base_sha: null,
      worktree_status: null,
    });
    return res.json({ ok: true });
  });

  // ── Chat ↔ PTY 终端互通 API（2026-12-30）──────────────────────────────────

  app.get("/api/sessions/:id/terminal-launch", (req, res) => {
    const session = db.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: "会话不存在" });
    if (runHub.activeRuns().some(r => r.sessionId === session.id)) {
      return res.status(409).json({
        error: "当前会话正在回复中，请先停止后再在终端续接，避免同时写入同一会话",
      });
    }
    const { cwd: effectiveCwd } = resolveSessionEffectiveCwd(session);
    if (!effectiveCwd) {
      return res.status(400).json({ error: "当前会话未绑定工作目录" });
    }
    const agentId = session.agent_id || '';
    const def = findDef(agentId);
    if (!def) {
      return res.status(404).json({ error: `未知的 Agent：${agentId || '(空)'}` });
    }
    const spec = buildTerminalLaunchSpec(def, {
      cwd: effectiveCwd,
      resumeToken: session.sdk_session_id ?? null,
    });
    return res.json(spec);
  });
}
