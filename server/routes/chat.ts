/**
 * 聊天 API。
 *
 * F0-02②③：从 server/index.ts 原样迁出，行为零改动（整区含注释逐行搬运）。
 * 49 条路由（会话消息流、群聊、工作流、停止/恢复、历史、SSE 投影）。
 * index.ts 模块内的可变状态经 deps 显式注入（见 CustomAgentRoutesDeps 先例）。
 */

import type { Express } from "express";
import { v4 as uuidv4 } from "uuid";
import * as db from "../db.js";
import { startSseHeartbeat } from "../sse-heartbeat.js";
import { createSseWriter } from "../sse-write.js";
import { BUILTIN_NOTE, PERMISSION_RULES_PATH, hasRulesBackup, lastRulesLoad, loadPermissionRules, restoreLastGoodRules, savePermissionRules } from "../permission-rules.js";
import { type RunEvent } from "../../shared/blocks.js";
import { parsePermissionBody } from "../../shared/permissions.js";
import { runHub } from "../run-hub.js";
import { takePendingPermissionMeta } from "../agents/permissionMeta.js";
import { registry } from "../agents/registry.js";
import { getEngineService } from "../engine/index.js";
import { seedBlocksReplay, subscribeLiveBlocks, terminalEndFrame } from "../engine/blocks-replay.js";
import { historySummary } from "../history.js";
import { registerMemoryRoutes } from "./chat/memory.js";
import { registerWorkflowRoutes } from "./chat/workflow.js";
import { registerDirectChatRoutes } from "./chat/direct.js";
import { registerExtensionRoutes } from "./chat/extensions.js";
import { registerGroupRoutes } from "./chat/group.js";
import { registerProjectRoutes } from "./chat/projects.js";
import { addGrant, listGrants, removeGrant } from "../permission-grants.js";
import { NotifyChannelKind, approvalBaseOf, loadNotifyConfig, notifyTest, saveNotifyConfig, validateNotifyUrl } from "../notify.js";
import { handleRemoteApprove, type RemoteApproveDecision } from "../remoteApprove.js";
import { ensureRemoteApproveListener, getRemoteApprovePort, stopRemoteApproveListener } from "../remoteApproveListener.js";
import { memoryStats, reindexMemory } from "../memory.js";

export interface ChatRoutesDeps {
  /** 监听端口（index.ts 模块级；绑定后回填，SSE/审批地址用它拼） */
  serverPort: number | null;
  /** 进程监听端口（PORT 环境变量解析后的模块级常量） */
  port: number;
}

export function registerChatRoutes(app: Express, _deps: ChatRoutesDeps): void {
// ============= 聊天 API =============



/**
 * 清空会话的聊天记录（P7 群设置「删除聊天记录」）。
 *
 * 与 DELETE /api/sessions/:id 的分工：那个是「退出群聊 / 删除会话」，
 * 整条记录连同成员、场景绑定一起消失；这个只删消息，会话还在 ——
 * 清完之后群里照样能说话，只是历史要从头开始。
 * 返回删掉几条，让前端能说清「已删除 N 条记录」而不是干巴巴一句成功。
 */
app.delete("/api/sessions/:sessionId/messages", (req, res) => {
  try {
    const { sessionId } = req.params;
    const session = db.getSession(sessionId);
    if (!session) {
      return res.status(404).json({ error: "会话不存在" });
    }
    const deleted = db.deleteMessagesBySession(sessionId);
    console.log(`[Sessions] 已清空 ${sessionId} 的聊天记录（${deleted} 条）`);
    res.json({ success: true, deleted });
  } catch (error: any) {
    console.error("[Clear Messages] Error:", error);
    res.status(500).json({ error: error?.message || "清空聊天记录失败" });
  }
});

/**
 * A33 分支：把「截至某条消息」的会话复制成一个新会话。
 *
 * 复制的是**会话元数据 + 截至该消息的全部消息**（含 blocks / tool_calls /
 * images / 成本统计），在新会话 id 下重新落一遍。`sdk_session_id` 不复制：
 * 各家 Agent 的会话令牌只在原进程里有效，带过去只会让新会话的第一个问题
 * 被拒。这是「另起一炉重开一局」，不是「接着原来的上下文说」。
 */
app.post("/api/sessions/:sessionId/branch", (req, res) => {
  try {
    const { sessionId } = req.params;
    const { messageId } = req.body ?? {};

    const session = db.getSession(sessionId);
    if (!session) {
      return res.status(404).json({ error: "会话不存在" });
    }

    const all = db.getMessagesBySession(sessionId);
    if (all.length === 0) {
      return res.status(400).json({ error: "空会话无法分支" });
    }

    // 截至该消息（含它自己）。找不到 messageId 时退化为整段历史 ——
    // 宁可按完整会话分支，也不返回 400 让用户白点一次。
    const cut = messageId ? all.findIndex(m => m.id === messageId) : -1;
    const copied = cut >= 0 ? all.slice(0, cut + 1) : all;

    const newId = uuidv4();
    const now = new Date().toISOString();
    db.createSession({
      id: newId,
      title: `${session.title}（分支）`,
      model: session.model,
      agent_id: session.agent_id,
      sdk_session_id: null,
      kind: session.kind,
      agent_ids: session.agent_ids,
      orchestration: session.orchestration,
      cwd: session.cwd,
      // A62：分支要把档位一起带走 —— 同一份上下文才叫分支，
      // 否则分支出来的会话静默回到 CLI 默认，用户以为设过
      reasoning_effort: session.reasoning_effort,
      scenario_id: session.scenario_id,
      system_prompt: session.system_prompt,
      pinned: 0,
      created_at: now,
      updated_at: now,
    });

    db.createMessages(
      copied.map(m => ({
        // 新 id：分支会话与原会话是两条独立的记录，
        // 复制 id 会在同表里撞主键
        id: uuidv4(),
        session_id: newId,
        role: m.role,
        content: m.content,
        model: m.model,
        author_agent_id: m.author_agent_id,
        created_at: m.created_at,
        tool_calls: m.tool_calls,
        images: m.images,
        blocks: m.blocks,
        duration_ms: m.duration_ms,
        cost: m.cost,
        tokens: m.tokens,
        quote: m.quote,
      }))
    );

    console.log(`[Sessions] 分支 ${sessionId} → ${newId}（含 ${copied.length} 条消息）`);
    res.json({ success: true, sessionId: newId, messageCount: copied.length });
  } catch (error: any) {
    console.error("[Branch Session] Error:", error);
    res.status(500).json({ error: error?.message || "分支会话失败" });
  }
});

// ════════ C4：会话检查点（创建 / 回滚）════════
// 创建：git 隐藏 ref 快照 + checkpoint 块追加到最后一条 assistant 消息。
// 回滚：文件恢复 + 分支新会话（sdk_session_id=null，旧上下文不续接）；
// 做不到的（非 git 目录 / ref 不存在）一律 400 明说原因，绝不假装成功。
app.post("/api/sessions/:sessionId/checkpoints", (req, res) => {
  try {
    const { sessionId } = req.params;
    const label = String((req.body ?? {}).label ?? '检查点').slice(0, 80);
    const session = db.getSession(sessionId);
    if (!session) return res.status(404).json({ error: '会话不存在' });
    const cwd = session.cwd;
    if (!cwd) return res.status(400).json({ error: '该会话没有绑定工作目录，无法创建检查点' });

    import('../checkpoints.js').then(async ({ createCheckpoint, appendCheckpointBlock, newCheckpointBlockId }) => {
      const snap = await createCheckpoint(sessionId, cwd, label);
      if (!snap.supported) return res.status(400).json({ error: snap.reason });
      const blockId = newCheckpointBlockId();
      const appended = appendCheckpointBlock(sessionId, {
        id: blockId,
        type: 'capability',
        kind: 'checkpoint',
        data: {
          id: blockId,
          ref: snap.ref,
          commit: snap.commit,
          label: snap.label ?? label,
          supported: true,
          createdAt: new Date().toISOString(),
        },
      });
      if (!appended.ok) return res.status(400).json({ error: appended.reason });
      res.json({ success: true, ref: snap.ref, commit: snap.commit, messageId: appended.messageId, blockId });
    }).catch((error: any) => {
      console.error('[Checkpoint] Error:', error);
      res.status(500).json({ error: error?.message || '创建检查点失败' });
    });
  } catch (error: any) {
    console.error('[Checkpoint] Error:', error);
    res.status(500).json({ error: error?.message || '创建检查点失败' });
  }
});

app.post("/api/sessions/:sessionId/rollback", (req, res) => {
  try {
    const { sessionId } = req.params;
    const body = (req.body ?? {}) as { ref?: string; messageId?: string };
    const ref = String(body.ref ?? '').trim();
    const messageId = body.messageId ? String(body.messageId) : undefined;
    const session = db.getSession(sessionId);
    if (!session) return res.status(404).json({ error: '会话不存在' });
    const cwd = session.cwd;
    if (!cwd) return res.status(400).json({ error: '该会话没有绑定工作目录，无法回滚' });
    if (!ref) return res.status(400).json({ error: '缺少 ref：不知道要回到哪个检查点' });

    import('../checkpoints.js').then(async ({ restoreFiles }) => {
      const restored = await restoreFiles(sessionId, cwd, ref);
      if (!restored.ok) return res.status(400).json({ error: restored.reason });

      // 文件已恢复；对话侧做「分支到检查点」——旧会话原样保留，
      // 新会话 sdk_session_id=null（分支端点既有语义），上下文不冒充续接。
      const all = db.getMessagesBySession(sessionId);
      const cut = messageId ? all.findIndex(m => m.id === messageId) : all.length - 1;
      const copied = cut >= 0 ? all.slice(0, cut + 1) : all;
      const newId = uuidv4();
      const now = new Date().toISOString();
      db.createSession({
        id: newId,
        title: `${session.title}（回滚分支）`,
        model: session.model,
        agent_id: session.agent_id,
        sdk_session_id: null,
        kind: session.kind,
        agent_ids: session.agent_ids,
        orchestration: session.orchestration,
        cwd: session.cwd,
        reasoning_effort: session.reasoning_effort,
        scenario_id: session.scenario_id,
        system_prompt: session.system_prompt,
        pinned: 0,
        created_at: now,
        updated_at: now,
      });
      if (copied.length > 0) {
        db.createMessages(copied.map(m => ({
          id: uuidv4(),
          session_id: newId,
          role: m.role,
          content: m.content,
          model: m.model,
          author_agent_id: m.author_agent_id,
          created_at: m.created_at,
          tool_calls: m.tool_calls,
          images: m.images,
          blocks: m.blocks,
          duration_ms: m.duration_ms,
          cost: m.cost,
          tokens: m.tokens,
        })));
      }
      res.json({
        success: true,
        forkedSessionId: newId,
        messageCount: copied.length,
        note: '新分支会话不会续接旧 Agent 上下文；原会话原样保留',
      });
    }).catch((error: any) => {
      console.error('[Rollback] Error:', error);
      res.status(500).json({ error: error?.message || '回滚失败' });
    });
  } catch (error: any) {
    console.error('[Rollback] Error:', error);
    res.status(500).json({ error: error?.message || '回滚失败' });
  }
});

// ════════ A226：跨 Agent 会话转交 ════════
// 单聊会话换人接力：历史摘要存进 handoff_context，下一轮 /api/chat 前置注入后清空。
// 为什么不立刻替用户发一条「接手确认」：转交是用户的决定，新 Agent 开口的第一句
// 应该留给真正的下一条指令——注入摘要只为它服务。
app.post("/api/sessions/:sessionId/handoff", (req, res) => {
  try {
    const { sessionId } = req.params;
    const targetAgentId = String((req.body ?? {}).targetAgentId ?? '').trim();
    if (!targetAgentId) return res.status(400).json({ error: '缺少 targetAgentId' });

    const session = db.getSession(sessionId);
    if (!session) return res.status(404).json({ error: '会话不存在' });
    if (session.kind === 'group') {
      return res.status(400).json({ error: '群聊由成员分工，没有「转交」——把新人拉进群即可' });
    }
    if (session.agent_id === targetAgentId) {
      return res.status(400).json({ error: '这个会话已经在和它对话了' });
    }
    const target = registry.get(targetAgentId);
    if (!target) return res.status(404).json({ error: `未知的 Agent: ${targetAgentId}` });

    // 摘要在切换**之前**取：消息还是那个对话的完整样子
    let rows: db.DbMessage[] = [];
    try {
      rows = db.getMessagesBySession(sessionId);
    } catch {
      rows = [];
    }
    const summary = historySummary(rows);
    db.updateSession(sessionId, {
      agent_id: targetAgentId,
      // 新 Agent 没有自己的 CLI 会话，清掉前任的续接令牌与档位记账
      sdk_session_id: null,
      sdk_thread_permission: null,
      handoff_context: summary || null,
    });

    console.log(
      `[Sessions] 转交 ${sessionId}: ${session.agent_id} → ${targetAgentId}` +
        `（携带摘要 ${summary.length} 字）`
    );
    res.json({
      ok: true,
      fromAgentId: session.agent_id,
      targetAgentId,
      targetName: target.name,
      carried: summary.length > 0,
    });
  } catch (error: any) {
    console.error("[Handoff] Error:", error);
    res.status(500).json({ error: error?.message || '转交失败' });
  }
});

// ════════ A228：远程审批 ════════
// 配置（设置页）+ 一次性审批链接（IM 卡片里的按钮就是这两个 GET）。

app.get("/api/notify/config", (_req, res) => {
  const cfg = loadNotifyConfig();
  // url 只回「有没有配」与尾段：完整 webhook 里嵌着机器人的密钥，前端不需要它
  res.json({
    kind: cfg.kind,
    enabled: cfg.enabled,
    externalBaseUrl: cfg.externalBaseUrl ?? null,
    hasUrl: !!cfg.url,
    urlTail: cfg.url ? cfg.url.replace(/[?&]([^=&]+)=([^&]*)/g, (_m, k) => `?${k}=***`) : null,
    approvalBase: approvalBaseOf(cfg, getRemoteApprovePort()),
  });
});

app.put("/api/notify/config", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prev = loadNotifyConfig();
    const kind = (['lark', 'wecom', 'dingtalk', 'generic'] as const).includes(body.kind as never)
      ? (body.kind as NotifyChannelKind)
      : prev.kind;
    // url 传 null / '' = 清空；不传 = 保持原值（编辑其他字段时不必重贴密钥 URL）
    let url = prev.url;
    if (body.url !== undefined) url = String(body.url ?? '').trim();
    const externalBaseUrl =
      body.externalBaseUrl !== undefined ? String(body.externalBaseUrl ?? '').trim() : prev.externalBaseUrl;
    if (url) {
      const err = validateNotifyUrl(url);
      if (err) return res.status(400).json({ error: err });
    }
    if (externalBaseUrl) {
      const err = validateNotifyUrl(externalBaseUrl);
      if (err) return res.status(400).json({ error: `外部可达地址不合法：${err}` });
    }
    const next = {
      url,
      kind,
      enabled: body.enabled === true && !!url,
      ...(externalBaseUrl ? { externalBaseUrl } : {}),
    };
    saveNotifyConfig(next);
    // 局域网审批小监听跟随配置启停：开启且没配反代基址 → 确保在跑；其余 → 停掉
    if (next.enabled && !next.externalBaseUrl) await ensureRemoteApproveListener();
    else await stopRemoteApproveListener();
    res.json({ ok: true, enabled: next.enabled, approvalBase: approvalBaseOf(next, getRemoteApprovePort()) });
  } catch (error: any) {
    console.error("[Notify] Save error:", error);
    res.status(500).json({ error: error?.message || '保存通知配置失败' });
  }
});

app.post("/api/notify/test", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prev = loadNotifyConfig();
    const url = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : prev.url;
    const kind = (['lark', 'wecom', 'dingtalk', 'generic'] as const).includes(body.kind as never)
      ? (body.kind as NotifyChannelKind)
      : prev.kind;
    if (!url) return res.status(400).json({ error: '先填写 webhook 地址' });
    const probe = { ...prev, url, kind, enabled: true };
    // 测试消息带真链接（点开显示「通道正常」）：没配反代基址时需要小监听在跑
    let remotePort = getRemoteApprovePort();
    if (!probe.externalBaseUrl && !remotePort) remotePort = await ensureRemoteApproveListener();
    res.json(await notifyTest(probe, remotePort));
  } catch (error: any) {
    console.error("[Notify] Test error:", error);
    res.status(500).json({ error: error?.message || '测试发送失败' });
  }
});

// 审批兑现。GET：IM 卡片里能点的只有链接；响应是一个极小的 HTML 结果页
// （手机浏览器打开要给人看一个结果，JSON 没有这个体验）。
app.get("/api/remote-approve/:token", (req, res) => {
  const token = String(req.params.token ?? '');
  // notify.ts 铸造的 allow / deny 链接都**不带** ?decision=，决策由 token 本身决定。
  // 旧代码缺省按 allow 解读，导致「拒绝」链接必然撞下面的成对校验 → 400，
  // 远程拒绝从未生效。现在：显式带了 decision 才参与成对校验，否则以 token 为准。
  const explicit: RemoteApproveDecision | null =
    req.query.decision === 'deny' ? 'deny' : req.query.decision === 'allow' ? 'allow' : null;
  // 兑现逻辑与局域网审批小监听共用一份（server/remoteApprove.ts）
  const out = handleRemoteApprove(token, explicit);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.status(out.status).send(out.html);
});

// 权限响应 API
// 权限请求可能来自任意 Agent（SDK 的 canUseTool、ACP 的 session/request_permission），
// 所以这里不绑定具体 Agent —— 直接问注册表谁能认领这个 requestId。
app.post("/api/permission-response", (req, res) => {
  const parsed = parsePermissionBody(req.body);
  if (!parsed.ok) {
    // 非法 behavior 静默改成 deny，用户会看到「我点了允许，它却拒了」，
    // 而日志里一切正常 —— 必须在边界上报错（与 A119/A123 的口径一致）
    return res.status(400).json({ error: parsed.error });
  }

  const { requestId } = req.body ?? {};
  if (typeof requestId !== 'string' || !requestId.trim()) {
    return res.status(400).json({ error: 'requestId 必须是非空字符串' });
  }

  const { decision } = parsed;
  console.log(
    `[Permission] Response: requestId=${requestId}, behavior=${decision.behavior}`
    + (decision.optionId ? `, option=${decision.optionId}` : '')
    + (decision.reasonCode ? `, reason=${decision.reasonCode}` : '')
  );

  // 「该 Agent 永久」（2026-11-12 变体 A）：与 allow 答复**同一个请求**里落库，
  // 避免前端分两次调用造成竞态（先答后存之间工具可能已经再次触发）。
  // 落库键取自服务端待答复元数据（permission_request 事件经过投影器时记下），
  // **不信前端传来的任何 agentId / toolName** —— 授权键的来源只能是事件流。
  let persisted = false;
  if (decision.behavior === 'allow' && parsed.persistAgent) {
    const meta = takePendingPermissionMeta(requestId.trim());
    if (meta) {
      persisted = addGrant(meta.agentId, meta.toolName);
      console.log(
        `[Permission] 持久授权落库: ${meta.agentId} · ${meta.toolName}（persisted=${persisted}）`
      );
    } else {
      // 元数据缺失（老事件路径 / 重复答复）：答复照常生效，但诚实说明没存
      console.warn(`[Permission] persistAgent 请求找不到待答复元数据: ${requestId}（未落库）`);
    }
  }

  // P6：审批只有一个出口 —— v2 的 run（registry 兜底已删除）
  const engine = getEngineService();
  const hit = engine?.respondPermissionAnywhere(requestId.trim(), decision);

  if (!hit) {
    // R-19：查审批台账，把「已因重启/收尾失效」和「已处理」与「从不存在」分开说
    const ledger = engine?.getPermissionRequest(requestId.trim());
    if (ledger?.status === 'interrupted') {
      return res.status(409).json({ error: '该审批已因应用重启失效，请重新发起任务' });
    }
    if (ledger && ledger.status !== 'pending') {
      return res.status(409).json({ error: '该审批已处理（可能已答复或已超时）' });
    }
    console.log(`[Permission] Request not found: ${requestId}`);
    return res.status(404).json({ error: "权限请求不存在或已超时" });
  }

  // 无论是否持久化，待答复元数据都已消费完毕，顺手清掉防泄漏
  takePendingPermissionMeta(requestId.trim());

  res.json({ success: true, agentId: hit, ...(persisted ? { persisted: true } : {}) });
});

// 持久授权管理（2026-11-12 变体 A）：设置→权限管理 的数据源。
// 只列 agentId+toolName 粒度的持久档；会话级授权在适配器内存里，
// 重启即失效，不在此列（设置页如实说明，不假装能列出）。
app.get("/api/permission-grants", (_req, res) => {
  res.json({ grants: listGrants() });
});

app.delete("/api/permission-grants", (req, res) => {
  // agentId + toolName：query 优先（撤销链接可收藏），JSON body 兜底
  const q = req.query as Record<string, unknown>;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const agentId = typeof q.agentId === 'string' && q.agentId.trim()
    ? q.agentId
    : typeof b.agentId === 'string' ? b.agentId : '';
  const toolName = typeof q.toolName === 'string' && q.toolName.trim()
    ? q.toolName
    : typeof b.toolName === 'string' ? b.toolName : '';
  if (!agentId.trim() || !toolName.trim()) {
    return res.status(400).json({ error: 'agentId 与 toolName 都不能为空' });
  }
  const removed = removeGrant(agentId, toolName);
  if (!removed) {
    return res.status(404).json({ error: '授权不存在（可能已撤销）' });
  }
  console.log(`[Permission] 持久授权已撤销: ${agentId.trim()} · ${toolName.trim()}`);
  res.json({ success: true });
});

/**
 * 由场景推导本轮的工具白名单（P4-5）。
 *
 * 为什么在**后端**推导，而不是让前端把 `allowedTools` 塞进请求体：
 * 白名单是约束，由被约束方自己声明就等于没有约束。前端只负责给出
 * `scenarioId`，真正的 `tools` 从前后端共享的场景定义里查（`shared/scenarios.ts`）。
 *
 * 优先级：本次请求带的 scenarioId > 会话里已绑定的 scenario_id。
 * 两者都没有 → 返回 undefined（不做限制，保持历史行为）。
 */
registerDirectChatRoutes(app);

/**
 * M3：运行中追加的指令「先落库、后执行」。
 *
 * 只写一条 user 消息（kind='steering'），**不起 run**。执行由前端在本轮结束后
 * 用 `/api/chat` + `steeringMessageId` 复用这条消息触发。
 *
 * 为什么先落库：如果只在内存里排队，用户在等待期间刷新页面，那句刚打的字
 * 就凭空消失了 —— 而输入框已经被清空，他没有任何线索知道它去了哪里。
 *
 * 为什么不在这里直接起 run：CLI 一个进程同时只跑一个 prompt，此刻正在跑
 * 的那一轮会被顶掉；而且「追加」的语义本来就是「这一轮做完再做它」。
 */
app.post("/api/steering", (req, res) => {
  const { sessionId, message } = req.body ?? {};
  if (typeof sessionId !== 'string' || !sessionId) {
    return res.status(400).json({ error: 'sessionId 必填' });
  }
  if (typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: '消息不能为空' });
  }
  const session = db.getSession(sessionId);
  if (!session) {
    return res.status(404).json({ error: '会话不存在' });
  }
  const id = uuidv4();
  try {
    db.createMessage({
      id,
      session_id: sessionId,
      role: 'user',
      kind: 'steering',
      content: message,
      model: null,
      author_agent_id: null,
      created_at: new Date().toISOString(),
      tool_calls: null,
    });
  } catch (e: any) {
    console.error('[Steering] 排队消息落库失败:', e?.message ?? e);
    return res.status(500).json({ error: '保存消息失败', detail: e?.message });
  }
  console.log(`[Steering] 已排队 ${id}（会话 ${sessionId}，${message.length} 字）`);
  return res.json({ id, sessionId });
});

/**
 * 后台任务：还在跑、但用户可能已经离开的那些 run（A36）。
 *
 * 只读、无副作用。前端每 5 秒拉一次，用它在消息列表底部显示
 * 「N 个后台任务运行中」——在此之前，切到别的会话之后，原来那轮
 * 是死是活界面上完全看不出来。
 *
 * 注意路由顺序：这条必须写在 `/api/runs/:runId/stream` **之前**也没关系
 * （路径段数不同，不会互相吞），但放在一起更便于对照阅读。
 */
registerMemoryRoutes(app);

registerExtensionRoutes(app);

registerProjectRoutes(app);

/** 手动重建索引（改坏了索引或外部动过 skills/ 时用）。 */
app.post("/api/memory/reindex", (_req, res) => {
  try {
    res.json({ ok: true, ...reindexMemory(), stats: memoryStats() });
  } catch (error: any) {
    console.error("[Memory] reindex error:", error);
    res.status(500).json({ error: error?.message || "重建索引失败" });
  }
});

/** 权限规则读取（A40）。R-11：明确区分「没有配置 / 加载成功 / 加载失败」。 */
app.get("/api/permission-rules", (_req, res) => {
  try {
    const rules = loadPermissionRules();
    const state = lastRulesLoad();
    res.json({
      rules,
      note: BUILTIN_NOTE,
      path: PERMISSION_RULES_PATH,
      loadStatus: state.status,
      ...(state.error ? { error: state.error } : {}),
      backupAvailable: hasRulesBackup(),
    });
  } catch (error: any) {
    console.error("[PermissionRules] read error:", error);
    res.status(500).json({ error: error?.message || "读取权限规则失败" });
  }
});

/** R-11：从最后一份有效配置恢复（损坏文件保留在磁盘，恢复走原子写覆盖）。 */
app.post("/api/permission-rules/restore", (_req, res) => {
  try {
    const rules = restoreLastGoodRules();
    if (!rules) {
      return res.status(400).json({ error: "没有可用的备份配置" });
    }
    res.json({ ok: true, rules });
  } catch (error: any) {
    console.error("[PermissionRules] restore error:", error);
    res.status(500).json({ error: error?.message || "恢复权限规则失败" });
  }
});

/** 权限规则保存。整份覆盖提交（规则量小，不必做增量）。 */
app.put("/api/permission-rules", (req, res) => {
  try {
    const rules = savePermissionRules(req.body?.rules ?? []);
    res.json({ ok: true, rules });
  } catch (error: any) {
    console.error("[PermissionRules] write error:", error);
    res.status(500).json({ error: error?.message || "保存权限规则失败" });
  }
});

/**
 * 还在跑的 run 清单。
 *
 * 两个查询参数，语义互斥：
 *   - `sessionId=`：只要**这个会话**的（V4 修复用）。刷新后前端要靠它找回
 *     自己这一轮，否则界面既没有正文也没有停止键 —— 而 `exclude=` 恰好
 *     把当前会话排除掉了，等于「自己的 run 永远查不到」。
 *   - `exclude=`：排除某个会话（后台任务胶囊用，提示**别的**会话在跑）。
 */
app.get("/api/runs/active", (req, res) => {
  const exclude = typeof req.query.exclude === "string" ? req.query.exclude : "";
  const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : "";
  let runs = runHub.activeRuns();
  if (sessionId) runs = runs.filter(r => r.sessionId === sessionId);
  else if (exclude) runs = runs.filter(r => r.sessionId !== exclude);
  res.json({ runs });
});

/**
 * 即时停止一个还在跑的 run（A122）。
 *
 * 为什么必须有这么一个接口，而不是让前端直接把 fetch 掐掉：
 * 断线后的子进程**故意**继续跑 20 秒（E5 的断线宽限，为了网络抖动时能接回来），
 * 而「点了停止」不是网络抖动 —— 让它等 20 秒等于用户的 Agent 还在改文件、还在烧额度。
 *
 * 语义：只对「还在跑且注册过中止动作」的 run 有效。已结束 / 不存在的 run 回 404，
 * 因为这里没有任何东西可停；不返回 200 假装成功，否则前端会以为停过了一次已结束的对话。
 */
app.post("/api/runs/:runId/stop", (req, res) => {
  const { runId } = req.params;
  const stopped = runHub.stop(runId);
  if (!stopped) {
    return res.status(404).json({ error: "该运行已结束或不存在，无需中止" });
  }
  console.log(`[Stop] 已中止 run ${runId}`);
  res.json({ ok: true, runId });
});

/**
 * 断线重放的流端点（E5）。
 *
 * 前端在流中断后带着 `after=<最后收到的 seq>` 重新连上来：
 *   - 缓冲里还有这段 → 补发缺的事件
 *   - 已经滚出缓冲 → 只发 snapshot（当前全部块，已覆盖到最新 seq）；再回放缓冲会重复正文
 *   - run 已过期/不存在 → 404，前端退回「重新拉一次会话」
 *
 * 与 POST 的区别：这里只读，不触发任何 Agent 调用，也不会因为断开而中止运行。
 */
app.get("/api/runs/:runId/stream", (req, res) => {
  const { runId } = req.params;
  const after = Number(req.query.after) || 0;

  const backlog = runHub.replay(runId, after);
  if (!backlog) {
    /* R-21 批 3：runHub 内存缓存滚出（30 分钟上限）或应用重启后，回落到
       run_events 的 DB 投影快照。前端协议零改动：发 snapshot 全量覆盖本地块，
       终态直接补 run_end，仍活着则接实时投影流。老数据/夹具无 v2 行仍回 404。 */
    const svc = getEngineService();
    const seed = svc ? seedBlocksReplay(svc, runId) : null;
    if (!svc || !seed) {
      return res.status(404).json({ error: "该运行已结束或不存在" });
    }
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    startSseHeartbeat(res);
    const writer = createSseWriter(res);
    const write = (ev: RunEvent) => writer.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);

    write(seed.snapshot);
    if (seed.terminal) {
      write(terminalEndFrame(seed));
      writer.end();
      return;
    }
    let unsubscribe: (() => void) | null = null;
    unsubscribe = subscribeLiveBlocks(svc, seed, ev => {
      write(ev);
      if (ev.type === 'run_end') {
        unsubscribe?.();
        unsubscribe = null;
        writer.end();
        return false;
      }
      return true;
    });
    res.on('close', () => {
      writer.close();
      unsubscribe?.();
      unsubscribe = null;
    });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  startSseHeartbeat(res);

  // R-07（2026-12-28）：SSE 写缓冲——res.write 返回 false 时排队等 drain，
  // 超限主动断开慢客户端；不引入 await，保持下面 replay → isFinished →
  // subscribe 的同步顺序（R-01 契约，verify-sse-backpressure 静态守卫）。
  const writer = createSseWriter(res);
  const write = (ev: RunEvent) => {
    writer.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
  };

  for (const ev of backlog) write(ev);

  if (runHub.isFinished(runId)) {
    // 先冲完队列（含慢客户端积压的 backlog）再结束连接
    writer.end();
    return;
  }

  let unsubscribe: (() => void) | null = null;
  const cleanup = () => {
    writer.close();
    unsubscribe?.();
    unsubscribe = null;
  };

  unsubscribe = runHub.subscribe(runId, ev => {
    write(ev);
    if (ev.type === 'run_end') {
      // 先退订，再让 writer 把队列（含这条 run_end）冲完并收尾连接；
      // 不能先 cleanup（会 close 丢弃队列里的 run_end，慢客户端就收不到收尾）
      unsubscribe?.();
      unsubscribe = null;
      writer.end();
    }
  });

  // 订阅失败（run 在 replay 与 subscribe 之间被清理）：直接结束，前端会走 404 兜底
  if (!unsubscribe) {
    writer.end();
    return;
  }

  res.on('close', cleanup);
});

registerGroupRoutes(app);

registerWorkflowRoutes(app);

// ============= 生图 API（P4-4） =============
// F0-02②：三条生图路由已原样迁 server/routes/image.ts（行为零改动），
// 注册位置与拆分前一致（先于静态资源与验证闭环）。
}
