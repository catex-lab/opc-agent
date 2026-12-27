/**
 * Agent 名册 API。
 *
 * F0-02②：从 server/index.ts 原样迁出，行为零改动。
 * 包含名册查询/探测、登录代管（P2）、真实健康度检测（P1 canary）。
 *
 * ⚠️ 注册顺序：本文件的 login-terminal 路由必须注册在「用户自建 Agent」
 * 分区的 `/api/agents/:agentId`（参数路由）之前 —— index.ts 的接线顺序
 * 与拆分前一致，别调换。
 */

import type { Express } from 'express';
import * as db from '../db.js';
import { isValidAgentId, registry } from '../agents/registry.js';
import { runHub } from '../run-hub.js';
import { COMING_SOON_AGENTS } from '../agents/comingSoon.js';
import { runCanary, scheduleAutoCanaries } from '../agents/canary.js';
import {
  cancelAuto,
  getLoginRawTail,
  getLoginState,
  resizeLogin,
  startLogin,
  stopLogin,
  subscribeLoginRaw,
  writeLogin,
} from '../agents/loginRunner.js';
import { startSseHeartbeat } from '../sse-heartbeat.js';
// 升级代管（2026-11-29 用户拍板）：与登录代管同构的可见终端管线
import {
  getUpgradeState,
  inferNpmPrefix,
  previewUpgrade,
  resolveUpgradePkg,
  setUpgradeExitHook,
  startUpgrade,
  stopUpgrade,
  stopAllUpgrades,
  verifyUpgradeOutcome,
} from '../agents/upgradeRunner.js';
import {
  clearUpgradeNotices,
  loadUpgradeNotices,
  markUpgradeNoticeRead,
  pushUpgradeNotice,
} from '../upgrade-notices.js';
import { hideBuiltinAgent, loadHiddenAgentIds, showBuiltinAgent } from '../agents/hiddenAgents.js';
import { fetchLatestVersionForPkg } from '../agents/versionCheck.js';
import type { CapabilityProfile } from '../../shared/capabilities.js';

/**
 * 给名册条目挂上「最近一次观测到的过程能力」（P2）。
 *
 * 为什么不并进 `registry.toInfo()`：那层不碰数据库（探测要能被纯单测驱动），
 * 而这份数据在 SQLite 里。放这里合并，注册表仍然只回答「声明了什么」。
 *
 * 导出而非文件内私有：「用户自建 Agent」分区的 `/api/agents/:agentId`
 * 详情路由也用同一份合并逻辑（index.ts 迁出前就是这个形状）。
 */
export function withObservedCapabilities<T extends { id: string }>(
  agents: T[]
): Array<T & { observedCapabilities?: CapabilityProfile }> {
  return agents.map(a => {
    try {
      const observed = db.latestCapabilityProfileFor(a.id);
      return observed ? { ...a, observedCapabilities: observed } : a;
    } catch {
      // 老库还没建这张表 / 读失败：不挂字段。界面按「未观察到」显示，
      // 比挂一个空对象冒充「观察到零项」更诚实。
      return a;
    }
  });
}

/**
 * A210「即将接入」占位清单：以**平级字段**下发，`agents` 数组原样不动。
 *
 * 为什么平级：所有 `agents.map/filter` 消费方（联系人、新建会话选择器、
 * 权限门）都不可能把占位条目当成可选 Agent。塞进 `agents` 数组就等于
 * 让它被后台探测、被选中发消息，还会被 `isInstallable()` 画出一个装不上的
 * 安装按钮 —— 比不展示更伤。
 *
 * 与已注册 Agent 同 id 的自动剔除：真接入时用同一个 id 进 `AGENT_DEFS`
 * 即可「转正」，不需要前端再改一行。
 */
function comingSoonList(): Array<(typeof COMING_SOON_AGENTS)[number]> {
  const registered = new Set(registry.list().map(a => a.id));
  return COMING_SOON_AGENTS.filter(a => !registered.has(a.id));
}

/**
 * 按「用户是否把它移出了列表」把名册分成两份。
 *
 * `agents` 是名册的正常消费方（通讯录、新建会话、群聊成员选择器）；
 * `hiddenAgents` 只给「获取 Agent」弹窗的「已从列表移除」分组用。
 * 两者都保留完整状态，恢复时不必等探测。
 */
function splitHidden<T extends { id: string }>(
  all: T[]
): { agents: T[]; hiddenAgents: T[] } {
  const hidden = new Set(loadHiddenAgentIds());
  if (hidden.size === 0) return { agents: all, hiddenAgents: [] };
  const agents: T[] = [];
  const hiddenAgents: T[] = [];
  for (const item of all) {
    if (hidden.has(item.id)) hiddenAgents.push(item);
    else agents.push(item);
  }
  return { agents, hiddenAgents };
}

/** 统一的名册响应体：可见条目 + 已移除条目（都带观测能力）+ 当前探测轮次进度 */
function rosterPayload(all: Array<{ id: string }>) {
  const { agents, hiddenAgents } = splitHidden(all);
  return {
    agents: withObservedCapabilities(agents),
    hiddenAgents: withObservedCapabilities(hiddenAgents),
    // P1：轮次进度（单项阶段 / 重试时刻 / 失败原因）。未跑过探测时为空快照。
    probeRound: registry.getProbeRound(),
  };
}

export function registerAgentRosterRoutes(app: Express): void {
  // ════════ P2：登录代管（可见终端 + 退出自动 canary 复检）════════
  // 路由必须注册在 /api/agents/:agentId 之前（既有规矩）。

  app.post("/api/agents/login-terminal/start", (req, res) => {
    try {
      const agentId = String((req.body ?? {}).agentId ?? '');
      if (!agentId) return res.status(400).json({ error: '缺少 agentId' });
      const result = startLogin(agentId);
      if ('error' in result) return res.status(400).json({ error: result.error });
      res.json({ ok: true, ...result });
    } catch (error: any) {
      console.error('[LoginRunner] Start error:', error);
      res.status(500).json({ error: error?.message || '启动登录失败' });
    }
  });

  app.get("/api/agents/login-terminal/state", (_req, res) => {
    res.json(getLoginState());
  });

  // xterm 实时终端流：先发「原始历史快照」再接「未剥 ANSI 的增量」。
  // 订阅先于快照发送（增量先暂存到 pending），保证快照与增量之间既不丢字节也不重放。
  app.get("/api/agents/login-terminal/stream", (_req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const stopHeartbeat = startSseHeartbeat(res);
    const send = (payload: unknown) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };
    let snapshotSent = false;
    const pending: string[] = [];
    const unsubscribe = subscribeLoginRaw(chunk => {
      if (!snapshotSent) pending.push(chunk);
      else send({ type: "data", data: chunk });
    });
    send({ type: "snapshot", data: getLoginRawTail(), state: getLoginState() });
    snapshotSent = true;
    for (const chunk of pending.splice(0)) send({ type: "data", data: chunk });

    res.on("close", () => {
      unsubscribe();
      stopHeartbeat();
    });
  });

  app.post("/api/agents/login-terminal/write", (req, res) => {
    const raw = (req.body ?? {}).data;
    if (typeof raw !== 'string') return res.status(400).json({ error: '缺少 data' });
    if (raw.length > 64 * 1024) return res.status(400).json({ error: '单次输入过长' });
    // raw=true：xterm 原样键流（方向键转义序列、回车 \r、Ctrl+C 等），绝不补 \r，
    // 否则方向键会变成「移动一下立刻误确认」。不带 raw 的旧调用保持原行式语义。
    const isRaw = (req.body ?? {}).raw === true;
    // writeLogin 默认视为用户接管（取消自动导航）；source='auto' 仅供内部/测试注入，
    // 不取消自动导航。自动导航自己发键直连 write hook，不经本路由。
    writeLogin(isRaw ? raw : raw.includes('\n') ? raw : raw + '\r');
    res.json({ ok: true });
  });

  // 用户显式「接管输入 / 停止自动导航」：只停发键，不杀登录进程。
  app.post("/api/agents/login-terminal/auto-cancel", (_req, res) => {
    cancelAuto();
    res.json({ ok: true });
  });

  app.post("/api/agents/login-terminal/resize", (req, res) => {
    const cols = Number((req.body ?? {}).cols);
    const rows = Number((req.body ?? {}).rows);
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 10 || cols > 500 || rows < 4 || rows > 200) {
      return res.status(400).json({ error: '非法终端尺寸' });
    }
    resizeLogin(cols, rows);
    res.json({ ok: true });
  });

  app.post("/api/agents/login-terminal/stop", (_req, res) => {
    stopLogin();
    res.json({ ok: true });
  });

  // ════════ 升级代管（2026-11-29 用户拍板；夜改静默并发 + 失败站内信）════════
  // 按 agentId 并发多会话：不同 Agent 可同时升级，同 Agent 重复点复用会话。
  // 退出码 0 → 重新探测 + 强制重查版本结论（结论以探测为准，不解析输出猜）；
  // 非 0 → 写一条站内信（左下角提醒），用户可能已离开详情页。
  // 路由同样必须注册在 /api/agents/:agentId 之前。
  setUpgradeExitHook((agentId, code, meta) => {
    // 用户主动中止：不算失败，不写「升级失败」站内信（旧实现会把 Ctrl+C 的
    // 非零退出码当失败报出来）。
    if (meta.cancelled) return;
    const name = registry.get(agentId)?.name ?? agentId;
    if (meta.timedOut) {
      pushUpgradeNotice({
        agentId,
        title: `${name} 升级超时`,
        body: '升级进程超过 10 分钟未完成，已中止。可稍后重试，或按官方渠道手动升级。',
      });
      return;
    }
    if (code !== 0) {
      pushUpgradeNotice({
        agentId,
        title: `${name} 升级失败`,
        body: `升级进程退出码 ${code ?? '未知'}。可回到详情页重新发起升级，或按官方渠道手动升级。`,
      });
      return;
    }
    void (async () => {
      await registry.probeSingle(agentId, { timeoutMs: 60_000 });
      await registry.refreshVersionCheck(agentId);
      // 退出码 0 ≠ 版本真的变了：核对重探后的版本，没变就明说（装到了别处）。
      const after = registry.get(agentId)?.status;
      const outcome = verifyUpgradeOutcome({
        targetVersion: meta.targetVersion,
        afterVersion: after?.version,
      });
      if (!outcome.ok) {
        pushUpgradeNotice({
          agentId,
          title: `${name} 升级后版本未变化`,
          body: `升级命令已执行，但 OPC 仍检测到 v${after?.version ?? '未知'}（目标 v${meta.targetVersion}）。实际使用：${after?.binaryPath ?? '未知位置'}；本次安装位置：${meta.prefix ?? '默认 npm 全局目录'}。可能装到了另一份安装。`,
        });
      }
    })().catch(() => {});
  });

  app.post("/api/agents/upgrade-terminal/start", (req, res) => {
    try {
      const agentId = String((req.body ?? {}).agentId ?? '');
      if (!isValidAgentId(agentId)) return res.status(400).json({ error: 'agentId 非法' });
      if (!registry.hasAgent(agentId)) return res.status(404).json({ error: 'Agent 不存在' });
      const installedVersion = registry.get(agentId)?.status?.version;
      const confirmToken = typeof (req.body ?? {}).confirmToken === 'string' ? (req.body as any).confirmToken : undefined;
      const result = startUpgrade(agentId, installedVersion, confirmToken);
      if ('error' in result) return res.status(400).json({ error: result.error });
      res.json({ ok: true, pty: result.pty, command: result.command });
    } catch (error: any) {
      console.error('[UpgradeRunner] Start error:', error);
      res.status(500).json({ error: error?.message || '启动升级失败' });
    }
  });

  app.get("/api/agents/upgrade-terminal/state", (req, res) => {
    const raw = String((req.query ?? {}).agentId ?? '');
    const agentId = isValidAgentId(raw) ? raw : undefined;
    res.json(getUpgradeState(agentId));
  });

  app.get("/api/agents/upgrade-terminal/preview", async (req, res) => {
    try {
      const agentId = String((req.query ?? {}).agentId ?? '');
      if (!isValidAgentId(agentId)) return res.status(400).json({ error: 'agentId 非法' });
      if (!registry.hasAgent(agentId)) return res.status(404).json({ error: 'Agent 不存在' });
      const installedVersion = registry.get(agentId)?.status?.version;
      // 安装前缀必须与 OPC 实际使用的二进制对齐：探测到 binaryPath 时反推
      // npm 全局前缀（推不出传 null 让守卫拒绝，不写默认目录）；没探测到
      // binaryPath 时传 undefined 沿用默认 npm 全局目录（老行为）。
      const usedPath = registry.get(agentId)?.status?.binaryPath;
      const prefix = usedPath ? inferNpmPrefix(usedPath) : undefined;
      // 先过守卫（无源 / vendor / 脚本安装）再联网解析确切目标版本
      const guard = resolveUpgradePkg(agentId, installedVersion);
      if ('error' in guard) return res.status(400).json({ error: guard.error });
      const latest = await fetchLatestVersionForPkg(guard.pkg);
      if ('error' in latest) {
        return res.status(502).json({ error: `无法确认目标版本（${latest.error}），请稍后重试` });
      }
      const preview = previewUpgrade(agentId, installedVersion, latest.version, prefix);
      if ('error' in preview) return res.status(400).json({ error: preview.error });
      // 一次性确认令牌 + 命令原文：start 必须原样带回令牌
      res.json({
        command: preview.command,
        targetVersion: preview.targetVersion,
        confirmToken: preview.confirmToken,
        expiresAt: preview.expiresAt,
        ...(usedPath ? { usedPath } : {}),
        ...(prefix ? { installPrefix: prefix } : {}),
      });
    } catch (error: any) {
      console.error('[UpgradeRunner] Preview error:', error);
      res.status(500).json({ error: error?.message || '取升级命令失败' });
    }
  });

  app.post("/api/agents/upgrade-terminal/stop", (req, res) => {
    const raw = String((req.body ?? {}).agentId ?? '');
    // 不传 agentId = 停全部（应用退出收口）；传了就只停那一个（并发隔离）
    const agentId = isValidAgentId(raw) ? raw : undefined;
    if (agentId) stopUpgrade(agentId);
    else stopAllUpgrades();
    res.json({ ok: true });
  });

  // ════════ 升级失败站内信（左下角通知入口）════════
  app.get("/api/agents/upgrade-notices", (_req, res) => {
    res.json({ notices: loadUpgradeNotices() });
  });

  app.post("/api/agents/upgrade-notices/read", (req, res) => {
    const raw = (req.body ?? {}).id;
    const id = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    res.json({ ok: markUpgradeNoticeRead(id) });
  });

  app.post("/api/agents/upgrade-notices/clear", (_req, res) => {
    clearUpgradeNotices();
    res.json({ ok: true });
  });

  // P1：手动「真实检测」。force = 不受 TTL 频控（用户点了按钮就要有动作）；
  // agentId 缺省 = 全部可检测的都测一遍。fire-and-forget：检测最长要等 SDK
  // 冷启动（2 分钟预算），挂住 HTTP 请求只会让前端转圈——结果由轮询收回。
  app.post("/api/agents/canary", (req, res) => {
    try {
      const target = typeof (req.body ?? {}).agentId === 'string' ? (req.body as any).agentId : null;
      const ids = target
        ? [target]
        : registry
            .list()
            .filter(a => a.status.availability !== 'not-installed' && a.status.availability !== 'unsupported')
            .map(a => a.id);
      if (target && !registry.hasAgent(target)) {
        return res.status(404).json({ error: `未知的 Agent: ${target}` });
      }
      for (const id of ids) void runCanary(id);
      res.json({ ok: true, started: ids.length });
    } catch (error: any) {
      console.error("[Canary] Start error:", error);
      res.status(500).json({ error: error?.message || '启动真实检测失败' });
    }
  });

  // 列出全部 Agent（含探测状态）。带 TTL 缓存，不会每次都重探。
  app.get("/api/agents", async (req, res) => {
    try {
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      if (force) {
        const payload = rosterPayload(await registry.probeAll(true));
        return res.json({ ...payload, comingSoon: comingSoonList() });
      }
      // 冷启动时缓存是空的，此时名册里全是 unknown（前端会显示成「未接入」）。
      // 这里把探测在后台启动起来，本次仍按当前缓存如实返回，由前端轮询补齐。
      registry.ensureProbedInBackground();
      // P1：名册打开 = 自动 canary 的触发点。TTL/频控/开关都在 canary 模块内，
      // fire-and-forget——本次响应如实返回当前状态，前端既有轮询收回结果。
      scheduleAutoCanaries(registry.list().map(a => a.id));
      const payload = rosterPayload(registry.list());
      res.json({ ...payload, comingSoon: comingSoonList() });
    } catch (error: any) {
      console.error("[Agents] Error:", error);
      res.status(500).json({ error: error?.message || "获取 Agent 列表失败" });
    }
  });

  // P1：取消探测（整轮 / 单项）。取消 = 代次失效：底层探测的迟到回包会被
  // 丢弃，条目落终态 cancelled（retryable），之后可手动重新探测。
  // 必须注册在 custom-agents 的 `/api/agents/:agentId` 参数路由之前。
  app.post("/api/agents/probe/cancel", (_req, res) => {
    try {
      const cancelled = registry.cancelAllProbes();
      res.json({ ok: true, cancelled, probeRound: registry.getProbeRound() });
    } catch (error: any) {
      console.error("[Agents] Cancel probes error:", error);
      res.status(500).json({ error: error?.message || "取消探测失败" });
    }
  });

  app.post("/api/agents/:agentId/probe/cancel", (req, res) => {
    try {
      const agentId = String(req.params.agentId ?? '');
      if (!isValidAgentId(agentId)) {
        return res.status(400).json({ error: 'agentId 非法' });
      }
      if (!registry.hasAgent(agentId)) {
        return res.status(404).json({ error: 'Agent 不存在' });
      }
      const cancelled = registry.cancelProbe(agentId);
      res.json({ ok: true, cancelled, probeRound: registry.getProbeRound() });
    } catch (error: any) {
      console.error("[Agents] Cancel probe error:", error);
      res.status(500).json({ error: error?.message || "取消探测失败" });
    }
  });

  // 主动触发全量探测（首次打开名册页时调用）
  app.post("/api/agents/probe", async (_req, res) => {
    try {
      const payload = rosterPayload(await registry.probeAll(true));
      res.json({ ...payload, comingSoon: comingSoonList() });
    } catch (error: any) {
      console.error("[Agents] Probe error:", error);
      res.status(500).json({ error: error?.message || "探测失败" });
    }
  });

  /**
   * 把内置 Agent 移出 / 放回列表。
   *
   * 只影响 `/api/agents` 的下发内容：定义、凭据、探测状态、既有会话全部不动。
   * 路由是 POST 三段路径，且本文件整体先于 custom-agents 的
   * `/api/agents/:agentId` 注册，不会被详情路由吞掉。
   */
  app.post("/api/agents/:agentId/hide", (req, res) => {
    try {
      const agentId = String(req.params.agentId ?? '');
      if (!isValidAgentId(agentId)) {
        return res.status(400).json({ error: 'agentId 非法' });
      }
      if (!registry.hasAgent(agentId)) {
        return res.status(404).json({ error: 'Agent 不存在' });
      }
      if (registry.get(agentId)?.custom) {
        return res.status(400).json({ error: '自建 Agent 请使用删除' });
      }
      if (!hideBuiltinAgent(agentId)) {
        return res.status(400).json({ error: '只能移除内置 Agent' });
      }
      res.json({ ok: true, id: agentId });
    } catch (error: any) {
      console.error('[Agents] Hide error:', error);
      res.status(500).json({ error: error?.message || '移除 Agent 失败' });
    }
  });

  app.post("/api/agents/:agentId/show", (req, res) => {
    try {
      const agentId = String(req.params.agentId ?? '');
      if (!isValidAgentId(agentId)) {
        return res.status(400).json({ error: 'agentId 非法' });
      }
      if (!registry.hasAgent(agentId)) {
        return res.status(404).json({ error: 'Agent 不存在' });
      }
      if (!showBuiltinAgent(agentId)) {
        return res.status(400).json({ error: '恢复 Agent 失败' });
      }
      res.json({ ok: true, id: agentId });
    } catch (error: any) {
      console.error('[Agents] Show error:', error);
      res.status(500).json({ error: error?.message || '恢复 Agent 失败' });
    }
  });

  /**
   * M5：重启某个 Agent 的常驻进程。
   *
   * 复用 `registry.replaceProvider()`：它先 `dispose()` 旧适配器（关掉该
   * Agent 缓存的 CLI 进程），再按同一份定义表重建，并清掉探测状态 ——
   * 与「改配置后重启」走同一条路，不另写一套 kill 逻辑。
   *
   * 有在跑的 run 时返回 409：静默杀掉会让那一轮变成半截（消息停在流式中间，
   * 服务端还以为有人在等授权）。让用户先停，比替他决定安全。
   */
  app.post('/api/agents/:agentId/restart', (req, res) => {
    try {
      const agentId = String(req.params.agentId);
      if (!isValidAgentId(agentId)) {
        return res.status(400).json({ error: 'Agent id 非法' });
      }
      const active = runHub.activeRuns().filter(r => r.agentId === agentId);
      if (active.length > 0) {
        return res.status(409).json({
          error: `该 Agent 还有 ${active.length} 个任务在跑，请先停止再重启`,
          activeRunIds: active.map(r => r.runId),
        });
      }
      if (!registry.replaceProvider(agentId)) {
        return res.status(404).json({ error: 'Agent 不存在' });
      }
      res.json({ ok: true, id: agentId });
    } catch (error: any) {
      console.error('[Agents] Restart error:', error);
      res.status(500).json({ error: error?.message || '重启失败' });
    }
  });
}
