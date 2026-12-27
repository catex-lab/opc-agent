/**
 * 模型清单（目录）状态与刷新。
 *
 * F0-02②：从 server/index.ts 原样迁出，行为零改动。两个依赖显式注入：
 * `cachedModelCount` 是 model-cache.ts 可变引用的转发（原因见 index.ts 注释），
 * `loadSdkModels` 是 index.ts 的模块内闭包（依赖 _setSdkCache / sdkRuntimeFor）。
 */

import type { Express } from 'express';
import { allAgentDefs, RETIRED_AGENT_IDS } from '../agents/definitions.js';
import { catalogCliAgentIds, getCatalogSummary, loadCatalog } from '../agents/modelCatalog.js';
import { invalidateAllModelCaches } from '../model-cache.js';
import type { AcpModelDiscoveryInfo } from '../agents/adapters/acp.js';

/**
 * 模型清单的行集合 = 当前接入的全部 Agent（内置 + 自建，排除下架）。
 *
 * 单一事实源是定义表：以后新增 / 接入一个 Agent，只需改 definitions.ts，
 * 设置页清单会自动多出一行，不需要在这里或前端维护任何名单。
 */
export function catalogAgentRoster(): Array<{
  id: string;
  name: string;
  source: 'cli' | 'sdk' | 'acp' | 'manual';
}> {
  const retired = new Set(RETIRED_AGENT_IDS);
  const cliIds = new Set(catalogCliAgentIds());
  return allAgentDefs()
    .filter(d => !retired.has(d.descriptor.id))
    .map(d => {
      const id = d.descriptor.id;
      const source =
        id === 'workbuddy' ? 'sdk'
          : d.descriptor.kind === 'acp' ? 'acp'
          : cliIds.has(id) ? 'cli'
          : 'manual';
      return { id, name: d.descriptor.name || id, source };
    });
}

export interface ModelCatalogRoutesDeps {
  /** 已缓存的 WorkBuddy（SDK）模型条数；0 表示「还没取过」，不是「没有模型」 */
  cachedModelCount: () => number;
  /** 强制重取 SDK 模型清单（index.ts 的 loadSdkModels） */
  loadSdkModels: (force?: boolean) => Promise<{ models: readonly unknown[]; defaultModel?: string }>;
  /** ACP 现场发现快照：只读内存，不允许在设置页打开时起进程 */
  acpModelDiscovery: () => Record<string, AcpModelDiscoveryInfo>;
  /** 挂了 ACP 适配器的 Agent id（只有点「刷新」才探测它们） */
  acpAgentIds: () => string[];
  /** 主动探测一个 ACP Agent 的模型清单（single-flight，失败不抛） */
  probeAcpModels: (agentId: string) => Promise<AcpModelDiscoveryInfo | null>;
}

export function registerModelCatalogRoutes(app: Express, deps: ModelCatalogRoutesDeps): void {
  /**
   * 当前模型清单的概况：每个 Agent 枚举到几条 + 上次枚举完成时间。
   *
   * **不触发任何 CLI 子进程**：只读内存里的目录状态。设置页一打开就跑一遍
   * `qodercli`（7.5s）是不可接受的 —— 想真刷新是用户点按钮的动作。
   */
  app.get("/api/model-catalog", async (_req, res) => {
    try {
      // 首次访问时把目录带起来（启动预热通常已经完成，这里几乎瞬时返回）
      await loadCatalog();
      res.json({
        ...getCatalogSummary(),
        // 设置页行数与接入 Agent 数严格一致（单一事实源 = 定义表）
        agents: catalogAgentRoster(),
        // WorkBuddy 走 SDK，不在 catalog 里。0 表示「还没取过」，不是「没有模型」
        workbuddyCount: deps.cachedModelCount(),
        // ACP 现场发现不是 CLI 目录的一部分；单独平级下发，绝不混进 counts。
        acpDiscovery: deps.acpModelDiscovery(),
      });
    } catch (error: any) {
      res.status(500).json({ error: error?.message || "读取模型清单失败" });
    }
  });

  /**
   * 刷新模型清单（用户主动点）。
   *
   * 两套缓存都要作废，否则会刷新一半：
   *   - `modelCatalog` 的目录（opencode / qoder / codex）→ `invalidateCatalog()`
   *   - `cachedModels`（WorkBuddy 的 SDK 清单）→ 置空后重新问 SDK
   *
   * 会真的跑三个 CLI + 建一次 SDK 会话，实测 10~15s。前端必须给 loading，
   * 别让用户以为点了没反应。
   */
  app.post("/api/model-catalog/refresh", async (_req, res) => {
    const startedAt = Date.now();
    try {
      invalidateAllModelCaches('POST /api/model-catalog/refresh 用户手动刷新');

      await loadCatalog(true);

      // WorkBuddy 单独重取：它不在 catalog 里。失败不影响另外三个的结果，
      // 如实回报错误，而不是把「没取到」显示成「0 个模型」。
      let workbuddy: { count: number; error?: string } = { count: 0 };
      try {
        const sdk = await deps.loadSdkModels(true);
        workbuddy = { count: sdk.models.length };
      } catch (e) {
        workbuddy = { count: 0, error: (e as Error)?.message || String(e) };
      }

      const summary = getCatalogSummary();
      const counts = Object.entries(summary.counts)
        .map(([id, n]) => `${id}=${n}`)
        .join(' ');

      /**
       * ACP 清单也一起刷新（2026-12-04 起）。
       *
       * 只在这里探测、不在 GET 里探测：GET 是「打开设置页」，探测要 spawn
       * 进程（临时会话），把打开页面变成起进程会让设置页卡住 —— 既有注释
       * 「想真刷新是用户点按钮的动作」这条边界保持不变。
       *
       * 失败不阻断刷新：ACP 探测是「顺带更好」，任何一个 Agent 探不到都
       * 只影响它自己那一行状态，不能让整次刷新 500。
       */
      const acpIds = deps.acpAgentIds();
      const acpProbe = await Promise.allSettled(
        acpIds.map(id => deps.probeAcpModels(id))
      );
      const acpErrors = acpProbe
        .map((r, i) => (r.status === 'rejected' ? `${acpIds[i]}: ${(r.reason as Error)?.message ?? r.reason}` : null))
        .filter((x): x is string => !!x);

      console.log(`[ModelCatalog] 用户手动刷新：${counts} workbuddy=${workbuddy.count} acp=${acpIds.length}，耗时 ${Date.now() - startedAt}ms`);

      res.json({
        ...summary,
        agents: catalogAgentRoster(),
        workbuddy,
        // 探测后的最新快照（含 auth_required / empty 等状态）
        acpDiscovery: deps.acpModelDiscovery(),
        ...(acpErrors.length > 0 ? { acpErrors } : {}),
        tookMs: Date.now() - startedAt,
      });
    } catch (error: any) {
      console.error("[ModelCatalog] 刷新失败:", error);
      res.status(500).json({ error: error?.message || "刷新模型清单失败" });
    }
  });
}
