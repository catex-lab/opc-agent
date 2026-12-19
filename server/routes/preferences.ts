/**
 * 界面偏好（A135）。
 *
 * F0-02②：从 server/index.ts 原样迁出，行为零改动。
 * 主题 / 透明度 / 两侧栏宽 / 工作区开关 / 光斑 / 默认模型。
 *
 * 前端**启动时不读这个接口** —— 它读的是 index.html 里内联的
 * `window.__OPC_PREFS__`（见 index.ts 的 sendIndexHtml）。留 GET 是为了
 * 闸门能直接对账「磁盘上到底是什么」，以及将来别处（比如移动端壳）
 * 需要一个正常接口。
 */

import type { Express } from 'express';
import { loadPrefs, savePrefs, validatePrefsPatch } from '../preferences.js';
import { toStartupProbePolicy } from '../../shared/startup-probe.js';
import { registry } from '../agents/registry.js';

export function registerPreferencesRoutes(app: Express): void {
  app.get("/api/preferences", (_req, res) => {
    try {
      res.json(loadPrefs());
    } catch (error: any) {
      console.error("[Preferences] Get error:", error);
      res.status(500).json({ error: error?.message || "读取界面偏好失败" });
    }
  });

  app.patch("/api/preferences", (req, res) => {
    // 校验失败一律 400 并回原文，**不夹紧、不忽略未知字段**：
    // 静默纠正会让「设了但没生效」这种问题只能靠肉眼发现。
    const result = validatePrefsPatch(req.body);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    try {
      const saved = savePrefs(result.patch);
      // 运行期改启动探测偏好后立刻同步 registry 的内存策略。
      //
      // 为什么必须同步：GET /api/agents 的冷启动兜底读的是 registry 里那份策略
      // （configureStartupProbe 原本只在启动块调一次）。用户在同一进程里关掉
      // 开关后，磁盘/注入都变成 false，但内存里还是启动时的 enabled=true ——
      // 于是再打开通讯录仍被兜底探测，表现就是「关了没用，还得重启」。
      // 手动重新探测 / 单 Agent 探测不读这个策略，照常可用。
      const touchesStartupProbe =
        result.patch.startupProbeEnabled !== undefined ||
        result.patch.startupProbeMode !== undefined ||
        result.patch.startupProbeAgentIds !== undefined;
      if (touchesStartupProbe) {
        registry.configureStartupProbe(toStartupProbePolicy(saved));
        console.log(
          `[Preferences] 启动探测策略已热更新：` +
            `enabled=${saved.startupProbeEnabled !== false} mode=${saved.startupProbeMode ?? 'all'}`
        );
      }
      res.json(saved);
    } catch (error: any) {
      console.error("[Preferences] Save error:", error);
      res.status(500).json({ error: error?.message || "保存界面偏好失败" });
    }
  });
}
