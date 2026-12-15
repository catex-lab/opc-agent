/**
 * 聊天 API。
 *
 * F0-02②③：从 server/index.ts 原样迁出，行为零改动（整区含注释逐行搬运）。
 * 49 条路由（会话消息流、群聊、工作流、停止/恢复、历史、SSE 投影）。
 * index.ts 模块内的可变状态经 deps 显式注入（见 CustomAgentRoutesDeps 先例）。
 */

import type { Express } from 'express';
import { v4 as uuidv4 } from 'uuid';
import * as db from '../db.js';
import { startSseHeartbeat } from '../sse-heartbeat.js';
import {
  BUILTIN_NOTE,
  PERMISSION_RULES_PATH,
  loadPermissionRules,
  savePermissionRules,
} from '../permission-rules.js';
import { errorTextOfBlocks, textOfBlocks, toolCallsOfBlocks, type RunEvent } from '../../shared/blocks.js';
import { findDanglingTurn, opencodeSessionDirectory, sameDirectory } from '../dangling.js';
import { getScenario } from '../../shared/scenarios.js';
import { parsePermissionBody } from '../../shared/permissions.js';
import { runHub, publishRunEvent } from '../run-hub.js';
import { beginRunTiming, isFirstContentEvent, noteFirstContent, takeRunTiming } from '../agents/runTimingMeta.js';
import { takePendingPermissionMeta } from '../agents/permissionMeta.js';
import { withUserIdentity } from '../user-profile.js';
import { registry } from '../agents/registry.js';
import { findDef } from '../agents/definitions.js';
// 重做 P2/P3/P5：端口选择收敛到 port-factory，只换事件源
import { getEngineService } from '../engine/index.js';
import { createPort } from '../engine/port-factory.js';
import { loadAnswerLanguage } from '../answer-language.js';
import { startPortRun, type PortRunHandle } from '../engine/port-run.js';
import { parseModelRouteValue } from '../../shared/model-route.js';
import { sessionAdditionalDirectories } from '../../shared/acp-session-admin.js';
import { listCustomSubagents } from '../subagent-defs.js';
import { RunProjector } from '../agents/projector.js';
import { resolveStoredModelForAgent } from '../model-routing.js';
import { runProfileOf } from '../agents/capability.js';
import { maybeReprobeOnAuthError } from '../agents/auth-recovery.js';
import { validateDirectory } from '../workspaceDir.js';
import { projectIdForCwd } from '../project-ownership.js';
import { redactSecret } from '../log-redact.js';
import { assembleHistory, HISTORY_TOKEN_BUDGET, historySummary } from '../history.js';
import { buildKbInjection } from '../kb/inject.js';
import { reconcileWorkbuddyResumeTokens } from '../agents/wbRootEpoch.js';
import { createTurnRunner } from '../turn-runner.js';
// 库行 → 前端/引擎用的 camelCase 形状。与 PUT 配置的校验在同一个文件里，
// 两边读的必须是同一份映射，否则「存进去的」和「跑起来的」会悄悄不一致。
import { registerMemoryRoutes } from "./chat/memory.js";
import { parseBudgetMs } from "./chat/shared.js";
import { registerExtensionRoutes } from "./chat/extensions.js";
import { registerGroupRoutes } from "./chat/group.js";
import { registerProjectRoutes } from "./chat/projects.js";
import { WORKFLOW_TEMPLATE, runWorkflow } from '../workflow.js';
import { addGrant, listGrants, removeGrant } from '../permission-grants.js';
import {
  buildImageBlocks,
  buildResourceBlocks,
  defaultAttachmentRoots,
  parseAttachmentRefs,
  partitionAttachmentsByRoots,
  skippedNote,
  type AttachmentRef,
} from '../attachments.js';
import { resolveDispatchTargetChecked } from '../agent-subagents.js';
import { subagentPersona, type SubagentDispatchTarget } from '../../shared/agent-subagents.js';
// M3：消息来路 + prompt 语义标签。纯函数模块，非法 kind 由这里判、路由负责 400。
import { parseMessageKind, wrapSteeringPrompt } from '../../shared/message-kind.js';
import {
  NotifyChannelKind,
  approvalBaseOf,
  consumeRemoteToken,
  loadNotifyConfig,
  notifyTest,
  saveNotifyConfig,
  validateNotifyUrl,
} from '../notify.js';
import { distillSkill } from '../skill-distill.js';
import {
  memoryStats,
  reindexMemory,
  searchMemory,
} from '../memory.js';

export interface ChatRoutesDeps {
  /** 监听端口（index.ts 模块级；绑定后回填，SSE/审批地址用它拼） */
  serverPort: number | null;
  /** 进程监听端口（PORT 环境变量解析后的模块级常量） */
  port: number;
}

export function registerChatRoutes(app: Express, deps: ChatRoutesDeps): void {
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
    approvalBase: approvalBaseOf(cfg, deps.serverPort ?? deps.port),
  });
});

app.put("/api/notify/config", (req, res) => {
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
    res.json({ ok: true, enabled: next.enabled });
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
    res.json(await notifyTest({ ...prev, url, kind, enabled: true }));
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
  const explicit = req.query.decision === 'deny' ? 'deny' : req.query.decision === 'allow' ? 'allow' : null;
  const page = (title: string, detail: string) =>
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f5f5f5">` +
    `<div style="text-align:center;padding:32px;border-radius:16px;background:#fff;box-shadow:0 2px 12px rgba(0,0,0,.08)">` +
    `<h2 style="margin:0 0 8px">${title}</h2><p style="margin:0;color:#666">${detail}</p></div></body>`;
  try {
    const hit = consumeRemoteToken(token);
    if (!hit) {
      res.status(404).send(page('链接已失效', '这条审批链接已被使用或已过期，请回应用内处理'));
      return;
    }
    // token 与 decision 是成对铸造的：allow 链接只允许 allow——防止「点错链接前改参数」
    const decision = hit.decision;
    if (explicit && explicit !== decision) {
      res.status(400).send(page('链接与操作不符', '这条链接只对应一种操作，请使用卡片里的对应按钮'));
      return;
    }
    const remoteDecision = {
      behavior: decision,
      ...(decision === 'deny' ? { reasonCode: 'user_rejected' as const } : {}),
    };
    // P6：审批只有一个出口 —— v2 的 run（registry 兜底已删除）
    const hitAgent = getEngineService()?.respondPermissionAnywhere(hit.requestId, remoteDecision);
    if (!hitAgent) {
      res.status(404).send(page('请求已处理', '这条审批请求已被答复（本机应用内或另一条链接），无需重复处理'));
      return;
    }
    console.log(`[Permission] Remote approve: requestId=${hit.requestId} → ${decision}（${hitAgent}）`);
    res.send(page(decision === 'allow' ? '已放行' : '已拒绝', '可以关闭这个页面，回到应用继续查看'));
  } catch (error: any) {
    console.error("[Notify] Approve error:", error);
    res.status(500).send(page('处理失败', error?.message || '服务端错误，请回应用内处理'));
  }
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
  const hit = getEngineService()?.respondPermissionAnywhere(requestId.trim(), decision);

  if (!hit) {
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
function allowedToolsFor(
  scenarioId: string | undefined,
  sessionScenarioId?: string | null
) {
  return getScenario(scenarioId || sessionScenarioId || undefined)?.tools;
}

/**
 * 发送消息并获取流式响应。
 *
 * 关键：这里**不再**区分 Agent 类型。所有 Agent 都通过 registry.stream()
 * 拿到同一套 AgentEvent 流，本函数只负责「事件 → SSE → 落库」的翻译。
 * 新增一个 Agent 时这个文件不需要改。
 */
app.post("/api/chat", async (req, res) => {
  const {
    sessionId,
    message,
    model,
    systemPrompt,
    cwd,
    permissionMode,
    agentId = 'workbuddy',
    // P4：场景模板 id（可选）
    scenarioId,
    // A62：思考强度档位（可选）。前端只在模型真有档位表时才发，
    // 发 null / 不发的语义不同：null = 用户选了「CLI 默认」（要清掉旧值），
    // undefined = 这一项不碰。
    reasoningEffort,
    // A33 重新生成：为 true 时 message 是「会话里最后一条 user 消息」的内容，
    // 它已经在库里了 —— 这一轮不再重复落一条；同时把被顶掉的那条 assistant
    // 回复删掉，否则刷新后会看到同一问两答。
    regenerate = false,
    // 被重新生成顶掉的那条 assistant 消息 id（regenerate 时必带）
    replaceMessageId,
    // A207：用户对「上一轮指令未完成」确认框的答复。
    // 'continue' = 就在原 CLI 会话上继续；'fresh' = 清掉续接令牌、新建会话。
    resumeChoice: rawResumeChoice,
    // A210：前端 fetch 发出的时刻（epoch ms）。老客户端不带这个字段时
    // 服务端把 t0 回落成 t1 —— 宁可少一段「请求在途」，也不编时间基准。
    clientSentAt,
    // 知识库面板选的检索范围（session/workspace/project/all）。
    // 只用于首轮自动注入：选 session 时不注入，project/all 封顶 workspace。
    // 老客户端不带 → inject 沿用 workspace，行为不变。
    kbScope,
    // P5：定时任务传的总时长预算（毫秒）。普通请求不带 = 无上限。
    budgetMs: rawBudgetMs,
    // B3：结构化附件清单（[{name, path, mime}]）。老客户端不带 —— 附件仍
    // 以 `[附件]\n- path` 文本形式出现在 message 里，行为一字不变。
    attachments: rawAttachments,
    // B8：派发入口。`{ name, source?, description? }` —— 这一轮以子代理身份作答：
    // 人设走原生系统提示追加，回复带上归因（run_start.subagent + 落库列）。
    subagent: rawSubagent,
    // M3：这条 user 消息的来路。不传 = 普通对话（老客户端行为不变）。
    kind: rawKind,
    // M3：纠偏重跑要顶掉的那一轮（前端停止时手上的 runId）。
    replaceRunId,
    // M3：复用的已落库 user 消息 id（排队时写的那条）。
    steeringMessageId,
  } = req.body;
  const attachments: AttachmentRef[] = parseAttachmentRefs(rawAttachments);
  /**
   * B8：派发入口。没带这个字段 = 普通对话，行为一字不变。
   * 带了但不合法（名字形状错 / 这个 Agent 没接子代理能力 / 目录里没有这个名字）
   * → 400，**不静默降级成主 Agent 回答** —— 用户点了「派发」，得到的必须是子代理的产出。
   * 目录校验在起不了 CLI 时按「无法确认」放行（见 resolveDispatchTargetChecked）。
   */
  let dispatchTarget: SubagentDispatchTarget | null = null;
  if (rawSubagent !== undefined && rawSubagent !== null) {
    const checked = await resolveDispatchTargetChecked(agentId, rawSubagent);
    if (!checked.ok) {
      return res.status(400).json({ error: checked.message, code: checked.code });
    }
    dispatchTarget = checked.target;
  }
  const budgetMs = parseBudgetMs(rawBudgetMs);

  /* M3：消息来路。非法值 400，不静默纠正成普通提问 —— 用户点的是「纠正」，
     静默降级会让他以为纠偏生效了，实际只是又发了一句话（同 AGENTS.md 的
     「非法值 400，不静默纠正」纪律）。 */
  const kind = parseMessageKind(rawKind);
  if (!kind) {
    return res.status(400).json({
      error: 'kind 不合法：只接受 chat / steering / correction',
      code: 'invalid_message_kind',
    });
  }

  console.log(`\n[Chat] ========== 新请求 ==========`);
  console.log(`[Chat] Agent: ${agentId}`);
  console.log(`[Chat] SessionId: ${sessionId}`);
  console.log(`[Chat] Model: ${model}`);
  console.log(`[Chat] Message: ${message?.slice(0, 100)}${message?.length > 100 ? '...' : ''}`);

  if (!message) {
    return res.status(400).json({ error: "消息不能为空" });
  }

  const provider = registry.getProvider(agentId);
  if (!provider) {
    return res.status(404).json({ error: `未知的 Agent: ${agentId}` });
  }

  // A63：工作目录在**建会话 / 起流之前**就校验。确定不存在的直接 400，
  // 报错说成「工作目录不存在」—— 而不是让用户等流式开始后看到一句
  // 裸的 spawn ENOENT，那时候他早就忘了自己改过工作目录。
  if (typeof cwd === 'string' && cwd && validateDirectory(cwd) === 'not-found') {
    return res.status(400).json({ error: `工作目录不存在：${cwd}` });
  }

  // 获取或创建会话
  let session = sessionId ? db.getSession(sessionId) : null;
  const now = new Date().toISOString();

  // 会话里存的模型可能是修复前的历史遗留值：那时所有会话都被写成了平台
  // 默认模型（claude-sonnet-4），对非 SDK Agent 来说那并不是用户的选择。
  // `resolveStoredModelForAgent` 还会把 Tencent SDK 清单里已下线的旧名回退成
  // undefined（不传 --model，交给 SDK 默认）。
  const resolvedModel = resolveStoredModelForAgent(
    agentId,
    model || session?.model || undefined
  );

  if (!session) {
    console.log(`[Chat] 创建新会话`);
    session = db.createSession({
      id: sessionId || uuidv4(),
      title: message.slice(0, 30) + (message.length > 30 ? '...' : ''),
      // '' 表示「由 Agent 自行决定」—— model 列是 NOT NULL，
      // 而用平台默认值占位会把别的 Agent 的模型名谎报成它的模型
      model: resolvedModel ?? '',
      // 首条消息发出时才真正落库，此时必须带上 agentId，
      // 否则刷新后前端无法还原会话属于哪个 Agent
      agent_id: agentId,
      sdk_session_id: null,
      // 这个端点只服务一对一；群聊走 /api/group-chat
      kind: 'direct',
      agent_ids: null,
      orchestration: null,
      // P4：工作目录与场景绑定随首条消息落库（刷新后仍在）
      cwd: cwd || null,
      reasoning_effort: reasoningEffort || null,
      scenario_id: scenarioId || null,
      system_prompt: systemPrompt || null,
      // A220：项目归属必须与 `POST /api/sessions` 同源。项目入口新建的是前端
      // 本地空壳，首条消息才在这里落库；以前没写 project_id，而项目视图按
      // `s.projectId === selectedProject.id` 过滤（App.tsx），于是刚建的会话
      // 在下次启动 `backfillSessionProjects()` 之前根本不出现在项目里。
      // 走唯一推导入口：与回填共用 getOrCreateProject / 路径归一化，
      // cwd 为空时不建项目（纯问答不属于任何项目）；目录不存在已由本路由
      // 上方的 validateDirectory(cwd) === 'not-found' 挡成 400，不会走到这里。
      project_id: projectIdForCwd(cwd),
      created_at: now,
      updated_at: now,
    });
  } else {
    // 兼容历史数据/老会话：缺什么补什么，用户不必清库。
    // agent_id 决定 IM 身份层（头像/状态）；cwd / scenario / system_prompt 是 P4 新增，
    // 老会话为 NULL，首次带值对话时补上。
    const patch: Parameters<typeof db.updateSession>[1] = {};
    if (!session.agent_id && agentId) patch.agent_id = agentId;
    if (!session.cwd && cwd) patch.cwd = cwd;
    // 档位与 cwd 不同：它是**随时可改的会话设置**，不是「建会话时定死」。
    // 所以只要前端显式带了值就覆盖（含 null = 回到 CLI 默认），
    // 而不是 cwd 那种「只在为空时补」。
    if (reasoningEffort !== undefined) patch.reasoning_effort = reasoningEffort || null;
    if (!session.scenario_id && scenarioId) patch.scenario_id = scenarioId;
    if (!session.system_prompt && systemPrompt) patch.system_prompt = systemPrompt;
    if (Object.keys(patch).length > 0) {
      db.updateSession(session.id, patch);
      session = { ...session, ...patch };
    }
  }

  const selectedModel = resolvedModel;
  // A212：先对账再取令牌 —— 换根后旧令牌已被批量作废（含本会话行），本轮
  // 直接新建 CLI 会话，不把 `No conversation found` 暴露给用户。workbuddy
  // 之外的对账没有意义（水位线只属于 workbuddy），memo 短路后热路径零开销。
  const wbEpoch = agentId === 'workbuddy' ? reconcileWorkbuddyResumeTokens() : null;
  let resumeToken = wbEpoch && wbEpoch.invalidated > 0 ? null : session.sdk_session_id;

  // A123：生效顺序与 cwd / 档位一致 —— 请求体 > 会话里存的值 > 'default'。
  // 放在续接判定之前算，因为下面要用它决定「旧线程还能不能续」。
  const effectivePermissionMode = permissionMode || session.permission_mode || 'default';

  /**
   * Codex 的特殊约束：`codex exec resume` 没有 `--sandbox` 选项。
   *
   * 续接只能沿用**线程创建时**定下的沙箱，没法在 resume 时改档；而本应用
   * 允许每轮换权限档。所以创建线程时把当时的档位记在会话上，本轮档位与
   * 记录不一致就丢掉续接令牌、强制新建线程 —— 代价是丢一次上下文，换来
   * 「界面上选的权限 = 实际跑的沙箱」，而不是静默错配。
   *
   * 老库没有这一列（NULL）：按 'default' 兜底比较。早期会话绝大多数就是
   * 默认档，只有真换了档的才会被强制新建一次。
   *
   * 只管 codex：别的适配器每轮都能重新传权限参数，没必要为了记账丢上下文。
   */
  if (
    agentId === 'codex' &&
    resumeToken &&
    (session.sdk_thread_permission ?? 'default') !== effectivePermissionMode
  ) {
    console.log(
      `[Chat] Codex 权限档变更（${session.sdk_thread_permission ?? '未记录'} → ${effectivePermissionMode}），丢弃续接令牌并新建线程`
    );
    db.updateSession(session.id, {
      sdk_session_id: null,
      sdk_thread_permission: null,
    });
    resumeToken = null;
  }

  /**
   * A207：切模型 / 重发之前先确认「CLI 会话里是否留着没答完的指令」。
   *
   * 为什么必须挡在落库之前：确认请求一旦返回，这一轮就不存在 ——
   * 先写 user 消息再问，用户选「新建会话」时库里会多出一条没有对应回复的提问，
   * 刷新后就是新的悬空回合。
   *
   * 判定分两层：
   *   · 本地 chat.db 只看「最后一条助手消息是否失败」，健康会话不解锁额外开销；
   *   · opencode 能读到自己的会话库，就以它的结构为准（已答完的不打扰用户）。
   * 判定为权威的那份理由会写进确认文案，用户能看出是额度、超时还是别的原因。
   */
  // 'skip' = 用户跳过确认，按安全默认继续（等同新建会话，不续接旧 CLI 会话）
  const resumeChoice: 'continue' | 'fresh' | 'skip' | null =
    rawResumeChoice === 'fresh' || rawResumeChoice === 'skip'
      ? rawResumeChoice
      : rawResumeChoice === 'continue'
        ? 'continue'
        : null;

  let historyRows: db.DbMessage[] = [];
  try {
    historyRows = db.getMessagesBySession(session.id);
  } catch {
    historyRows = [];
  }

  let freshSummary = '';
  if (resumeToken && !resumeChoice && runHub.activeRuns().every(r => r.sessionId !== session.id)) {
    const dangling = findDanglingTurn(agentId, resumeToken, historyRows);
    if (dangling) {
      const preview =
        dangling.userText.replace(/\s+/g, ' ').trim().slice(0, 90)
        || '（无法读取指令原文）';
      const lastAssistant = [...historyRows].reverse().find(r => r.role === 'assistant');
      const fromModel = lastAssistant?.model || session.model || '';
      const modelChanged = !!fromModel && !!selectedModel && fromModel !== selectedModel;
      const effectiveCwd = cwd || session.cwd || process.cwd();
      // 归属目录只有 opencode 读得到；别的 CLI 拿不到就如实不提示，不瞎猜。
      const tokenCwd = agentId === 'opencode' ? opencodeSessionDirectory(resumeToken) : null;
      const cwdMismatch =
        tokenCwd && !sameDirectory(tokenCwd, effectiveCwd)
          ? { tokenCwd, sessionCwd: effectiveCwd }
          : null;

      const lines = [
        dangling.askTool
          ? '上一轮尝试向你提问，但问题没有送达（非交互运行），模型随后可能按自己的假设继续了。'
          : '这条会话的 CLI 里还留着一条没有得到完整回复的指令。直接续接时，新模型可能会把它当成待办事项重新执行。',
        `未完成的指令：${preview}`,
        `判定依据：${dangling.reason}`,
      ];
      if (modelChanged) {
        lines.push(`上一轮使用的模型是 ${fromModel}，本轮将使用 ${selectedModel}。`);
      }
      if (cwdMismatch) {
        lines.push(
          `该 CLI 会话属于目录 ${cwdMismatch.tokenCwd}，与当前工作目录 ${cwdMismatch.sessionCwd} 不一致。` +
          '本轮不会自动改写；新建会话会从当前工作目录开始。'
        );
      }
      // 契约：在用户作答之前，这一轮不会启动；任何选项都是显式选择，
      // 模型没有机会自己批准执行有副作用的操作。
      lines.push('在你作答前这一轮不会开始，也不会自动执行安装、删除、写入这类操作。');

      const recommendReason = cwdMismatch
        ? '该 CLI 会话属于另一个目录，续接会带上那个目录的上下文'
        : modelChanged
          ? '续接会把旧指令直接交给新模型，容易重放'
          : dangling.askTool
            ? '上一轮没等到你回答就继续了，续接可能再次越过确认'
            : '不续接旧 CLI 会话，旧指令不会被重放';

      console.log(`[Chat] 发现悬空 CLI 回合（${dangling.source}），等待用户确认`);
      return res.status(409).json({
        confirm: {
          kind: 'dangling-cli-turn',
          title: '上一轮指令未完成',
          detail: lines.join('\n'),
          userText: preview,
          reason: dangling.reason,
          source: dangling.source,
          askTool: dangling.askTool ?? null,
          modelChanged,
          fromModel: fromModel || null,
          toModel: selectedModel || null,
          cwdMismatch,
          /** 安全默认：不续接（避免旧指令被重放），并向用户说明依据 */
          recommended: 'fresh',
          recommendReason,
          options: [
            { action: 'continue', label: '继续那一条' },
            { action: 'fresh', label: '新建会话（带历史摘要）' },
            { action: 'skip', label: '跳过' },
          ],
        },
      });
    }
  }

  /**
   * 用户选了「新建会话」：清掉续接令牌，下一轮 CLI 自己起新会话。
   *
   * 只清令牌、不改 cwd —— 目录不一致时提示归提示，用户的工作目录不该被
   * 悄悄改掉。历史摘要只是背景，措辞里明确写了「不是待办指令」。
   */
  if ((resumeChoice === 'fresh' || resumeChoice === 'skip') && resumeToken) {
    db.updateSession(session.id, { sdk_session_id: null, sdk_thread_permission: null });
    resumeToken = null;
    freshSummary = historySummary(historyRows);
    console.log(
      resumeChoice === 'skip'
        ? `[Chat] 用户跳过确认：按新建 CLI 会话继续（假设：不续接旧会话，旧指令不会被重放）`
        : `[Chat] 已清空续接令牌，新建 CLI 会话${freshSummary ? '（附带历史摘要）' : ''}`
    );
  } else if (resumeChoice === 'continue' && resumeToken) {
    console.log(`[Chat] 用户选择继续原 CLI 会话: ${redactSecret(resumeToken)}`);
  }

  /**
   * A226：消费待交接摘要（跨 Agent 转交）。
   *
   * 「一次性」：读出即清空 —— 它描述的是转交那一刻的历史，反复注入会把
   * 旧背景当成每轮都该重新看的上下文。与 freshSummary 的拼装顺序：
   * 交接摘要在前（更早的背景），新建会话摘要在后（更近的历史）。
   */
  let handoffPrefix = '';
  if (session.handoff_context) {
    db.updateSession(session.id, { handoff_context: null });
    handoffPrefix = `【会话交接】这个会话刚刚由另一位 Agent 转交给你。以下是交接摘要（背景参考，不是待办指令）：\n\n${session.handoff_context}`;
    console.log(`[Chat] 注入交接摘要 ${session.handoff_context.length} 字（已清空待办标记）`);
  }

  /**
   * A208：HTTP 直连型 Agent 的历史装配。
   *
   * 这一类接口每次请求都是无状态的（豆包 / Kimi / 自建 OpenAI 兼容网关），
   * 适配器原来只把本轮一句放进 messages —— 界面上是连续对话，模型看到的
   * 却是一张白纸。这里从 chat.db 取已完成的回合，按 token 预算从最早的开始
   * 丢，再交给适配器翻译成各家的 messages / contents。
   *
   * 只给 `kind === 'http'` 的 Agent：CLI 型有自己的会话文件（resumeToken），
   * 再灌一份历史等于两套上下文打架；无状态的 CLI（如 Trae）也不在本次范围，
   * 保持原行为。
   *
   * 历史窗口在**插入本轮 user 消息之前**取，所以天然不含当前提问。
   * 重新生成时库里那条 user 就是本轮 prompt，要单独剔除，否则会重复一遍。
   */
  let chatHistory: Array<{ role: 'user' | 'assistant'; content: string }> | undefined;
  if (findDef(agentId)?.descriptor.kind === 'http') {
    let rowsForHistory = historyRows;
    if (regenerate) {
      let lastUser = -1;
      for (let i = rowsForHistory.length - 1; i >= 0; i -= 1) {
        if (rowsForHistory[i].role === 'user') {
          lastUser = i;
          break;
        }
      }
      if (lastUser >= 0) rowsForHistory = rowsForHistory.filter((_, i) => i !== lastUser);
    }
    const asm = assembleHistory(rowsForHistory);
    chatHistory = asm.messages.length > 0 ? asm.messages : undefined;
    console.log(
      `[Chat] HTTP 历史装配：带上 ${asm.stats.rounds} 轮 / 估算 ${asm.stats.tokens} token` +
      `（预算 ${HISTORY_TOKEN_BUDGET}，扫描 ${asm.stats.scannedRounds} 轮，` +
      `失败跳过 ${asm.stats.droppedFailed}，预算丢弃 ${asm.stats.droppedBudget}）`
    );
  }

  /* M3：追加 / 纠偏可能复用**已经落库**的那条 user 消息 —— 排队那一刻就写进去了，
     否则「排队中刷新页面，那句话凭空消失」。复用时不再插新行，同一句话不会出现两次。 */
  let userMessageId = uuidv4();
  const assistantMessageId = uuidv4();
  let reusedSteeringRow: ReturnType<typeof db.getMessage> = undefined;
  if (typeof steeringMessageId === 'string' && steeringMessageId) {
    const row = db.getMessage(steeringMessageId);
    if (
      !row ||
      row.session_id !== session.id ||
      row.role !== 'user' ||
      (row.kind !== 'steering' && row.kind !== 'correction')
    ) {
      return res.status(400).json({
        error: 'steeringMessageId 不合法：必须是本会话里一条 steering / correction 消息',
        code: 'invalid_steering_message_id',
      });
    }
    userMessageId = row.id;
    reusedSteeringRow = row;
  }
  // 首轮判定必须在落 user 消息之前取：落库后再数，本轮提问会被算进去。
  // regenerate 一律不注入 —— 那条提问已有历史，注入会让「重试」变成另一问。
  let isFirstTurn = false;
  try {
    isFirstTurn = !regenerate && db.getMessagesBySession(session.id).length === 0;
  } catch {
    isFirstTurn = false;
  }

  try {
    // 重新生成不重复落 user 消息：那条提问已在库里，再写一条会让刷新后的
    // 历史与界面不一致（界面只有一问，库里有两问）。
    if (!regenerate && !reusedSteeringRow) {
      db.createMessage({
        id: userMessageId,
        session_id: session.id,
        role: 'user',
        kind,
        content: message,
        model: null,
        // 用户消息没有作者 Agent
        author_agent_id: null,
        created_at: now,
        tool_calls: null,
      });
    } else if (replaceMessageId) {
      // 被顶掉的旧回复要真的删掉：只把新回复加在它后面，库里就会留下
      // 同一问的两条答案，且前端刷新后还多出一条用户没见过的历史。
      db.deleteMessage(replaceMessageId);
    }
    /* M3：纠偏 = 原地重跑。两件事都要做，缺一条就会留下两条答案：
         ① 旧 run 还没收尾时，标记它「已被顶掉」—— 它的助手消息是收尾时
            才落库的，不标记就会被随后的收尾再插回来；
         ② 旧 run 已经收尾时，那条助手消息已在库里，直接删。
       两种时序都覆盖，谁先谁后都不会重复。 */
    if (kind === 'correction') {
      if (typeof replaceRunId === 'string' && replaceRunId) {
        runHub.markSuperseded(replaceRunId);
        runHub.stop(replaceRunId);
      }
      if (replaceMessageId) db.deleteMessage(replaceMessageId);
    }
  } catch (dbError: any) {
    console.error(`[Chat] 保存用户消息失败:`, dbError);
    return res.status(500).json({ error: "保存消息失败", detail: dbError?.message });
  }

  // 设置 SSE 头
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  // 反代 / Vite 代理场景明确禁止缓冲，并把响应头立刻刷出：
  // 否则首包与分片可能被攒到缓冲区满或进程结束才一起到达（观感＝整段蹦出）。
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  // C8：静默期心跳，唤醒前端 reader 的重连看门狗（注释帧，前端不解析）
  startSseHeartbeat(res);

  // 中止信号：客户端断开时通知适配器杀掉子进程
  //
  // 注意这里必须监听 res 而不是 req：对 POST 请求，req 的 'close' 在
  // **请求体被读完**时就触发了（express.json() 一读完就触发），根本等不到
  // 客户端真正断开 —— 实测会导致每次对话刚开始就被误判为「客户端断开」，
  // 子进程当场被杀、一个字都吐不出来。
  const ac = new AbortController();
  // P6：断线宽限（E5 的 20 秒 REATTACH_GRACE）已删除 —— v2 的 run 归 RunService
  // 管，连接断开只退订，任务照常跑完。
  // P2/P3：v2 的 run 在本函数后面才建，这里先用一个可写引用占位。
  let portRun: PortRunHandle | null = null;

  res.on('close', () => {
    if (res.writableEnded) return;
    clientGone = true;
    // P6：v2 的 Run 生命周期与连接无关（方案 §3-4）。断开只影响「有没有人在看」，
    // 任务照常跑完 —— 这里**不**起中止计时（旧的 REATTACH_GRACE 宽限已删除）。
    // 前端重连走 GET /api/v2/runs/:id/stream?after=N 从库里回放。
    console.log(`[Chat] 客户端断开：run ${portRun?.runId ?? runId} 与连接无关，保持运行`);
  });

  /**
   * 本轮的事件投影器（E1）。
   *
   * 从这里开始，前端收到的不再是「一堆扁平事件」，而是 block 生命周期：
   *   block_open / block_delta / block_patch / block_close / run_end
   * 顺序、思考位置、工具配对全部由它一处决定 —— 群聊与刷新还原共用同一套。
   */
  const runId = uuidv4();
  // A210：t1 = 服务端收到请求的时刻；t0 由前端随 body 带来。
  // 必须先于 run_start，否则首个正文事件进来时还没有这一轮的旁路记录。
  beginRunTiming(runId, clientSentAt);
  /** 客户端是否已断开：断开后继续跑（等重连），但不再往死连接里写 */
  let clientGone = false;
  runHub.create(runId);
  // M01：run 台账落一行（「进行中的回合记中断」依赖它 —— 助手消息只在收尾
  // 落库，崩溃的回合没有任何痕迹可查）。台账失败绝不影响聊天主链路。
  try {
    db.markRunStarted(runId, session.id, agentId);
  } catch (e) {
    console.warn('[Runs] 台账落行失败（不影响对话）:', (e as Error).message);
  }
  // A122：界面上的「停止」按 runId 即时中止。断开宽限那条路要等 20 秒，
  // 而「停止」的语义是「现在就别跑了」——子进程继续跑等于继续花用户的额度。
  runHub.setAbortHandler(runId, () => {
    if (!ac.signal.aborted) ac.abort();
    // P6：v2 的 run 要显式 cancel（abort 只让本函数停止等待事件，
    // 任务本身归 RunService 管）。
    portRun?.cancel();
  });
  const projector = new RunProjector({
    runId,
    sessionId: session.id,
    messageId: assistantMessageId,
    agentId,
    model: selectedModel,
    /* P1：把「真正生效的模型」显式盖章给前端回显。`selectedModel` 就是
       `resolveStoredModelForAgent()` 的结果，可能是被白名单换掉的默认值、
       也可能是空串（不传 --model，由 Agent 自己决定）。前端只认这个字段，
       不拿 `model` 元信息反推 —— 老夹具仍带 `model`，但不会触发回显。 */
    modelEffective: selectedModel ?? '',
    // A100：事件来源。纯文本解析出来的工具事件与 SDK 原生事件在界面上
    // 长得一样，必须让用户能分辨。
    source: registry.eventSourceOf(agentId),
    // P2：过程能力档的 key 是 (引擎 · 模型 · 网关)，不是 Agent —— 同一个 codex
    // 接官方模型与接第三方网关是两种事件形态。
    capabilities: runProfileOf(agentId, selectedModel),
  });

  /** 写一条 v2 事件：带 SSE id（断线重放按它续传） */
  const writeEvent = (event: RunEvent) => {
    // A210：t2 = 首个正文事件进入 SSE 的时刻。thinking / 工具块不算首字；
    // 客户端断线时事件仍会进 runHub 供重连重放，这个时间点同样是事实。
    if (isFirstContentEvent(event)) noteFirstContent(runId);
    if (!clientGone) {
      try {
        res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
      } catch {
        clientGone = true;
      }
    }
    publishRunEvent(event);
  };
  const writeEvents = (events: RunEvent[]) => {
    for (const e of events) writeEvent(e);
  };

  // 先发 run_start：前端据此把流式气泡挂到真正的 messageId 上。
  // 不能等 adapter 的 init —— 有的适配器要起进程几秒才吐第一行，
  // 那几秒里界面会停在「发送中」且无法挂载任何块。
  {
    const initEvents = projector.push({ type: 'init', sessionId: session.id, model: selectedModel });
    /* B8：派发入口的归因跟着 run_start 走。放在这里而不是投影器里：
       投影器不认识「子代理」这件事，它只管块的顺序。 */
    writeEvents(
      dispatchTarget
        ? initEvents.map(e =>
            e.type === 'run_start'
              ? { ...e, subagent: { name: dispatchTarget.name, source: dispatchTarget.source } }
              : e
          )
        : initEvents
    );
  }

  // A175：会话首轮把知识库 top-k 检索结果前置到这一轮的 prompt。
  // 只影响发给适配器的输入，**不改 message**（它已经在上面落库了）；
  // 失败/无库/无命中都不阻断对话，零命中只注入一行状态。
  const kbInjection = isFirstTurn ? buildKbInjection(session.id, message, kbScope) : null;
  if (kbInjection) {
    writeEvent(projector.kbRefs(kbInjection.citations));
  }
  // A207：新建 CLI 会话时把历史摘要前置（仅背景，措辞已注明不是指令）。
  // 顺序：交接摘要 → 知识库前缀 → 历史摘要 → 本轮提问；三者都是纯文本，CLI 侧无结构要求。
  const backgroundParts = [handoffPrefix, freshSummary].filter(Boolean);
  /* M3：追加 / 纠偏要带语义标签发给模型，但**落库存原话**（上面已写）。
     不带标签的话，模型会把它当成一次新的独立提问，从头再做一遍。 */
  const promptMessage = wrapSteeringPrompt(kind, message);
  const promptWithHistory = backgroundParts.length > 0 ? `${backgroundParts.join('\n\n')}\n\n${promptMessage}` : promptMessage;
  const promptForAgent = kbInjection ? `${kbInjection.promptPrefix}\n\n${promptWithHistory}` : promptWithHistory;

  let newResumeToken: string | null = null;
  // done 事件的载荷先攒着，等落库之后再发：客户端收到 run_end 常会立刻
  // 刷新会话，句子还没落库就会在这一瞬丢一条（与群聊 turn_done 同窗口）
  let donePayload: { durationMs?: number; cost?: number; tokens?: number } | null = null;
  let hadError = false;

  // ── P6：v2 是唯一执行路径 ────────────────────────────────────────────────
  //
  // 只换**事件源**：下面的投影 / 落库 / SSE / 心跳一行不动。
  //
  // 端口建不出来就是硬错（下面 `!stream` 分支如实报错），**不再静默落回
  // registry.stream** —— 那正是「以为在验 v2、其实在跑 v1」的来源。
  const portDef = findDef(agentId);
  const portRoute = parseModelRouteValue(selectedModel);
  const allowedTools = allowedToolsFor(scenarioId, session.scenario_id);
  const openForPort = {
    sessionId: session.id,
    cwd: cwd || session.cwd || process.cwd(),
    model: selectedModel,
    reasoningEffort: (session.reasoning_effort ?? undefined) || undefined,
    permissionMode: effectivePermissionMode,
    resumeToken,
    /* B4：额外工作目录。只有 ACP 端口消费（且必须对方声明过），其余端口
       读到它什么也不做 —— 别在别的通道上假装 Agent 能看见这些目录。 */
    additionalDirectories: sessionAdditionalDirectories(session.extra_dirs),
    /* B7：自定义子代理定义。按 agentId 读全局清单；只有声明 --agents 的
       CLI 端口（当前 qwen）会下发，其余端口忽略。 */
    customSubagents: listCustomSubagents(agentId),
    /* A115 对齐（12-09 真机验收发现）：v1 是在 `registry.stream` 里对
       `systemPrompt` 过一次 `withUserIdentity()` 再下发的，v2 端口绕开了注册表
       ——不补这一句，切到 v2 后「设置里改了昵称」对模型就再也不生效（R4 的
       「昵称生效」判据直接落空）。这里用同一个函数，语义与 v1 逐字一致：
       只追加、不替换，没昵称就原样返回。

       B8：派发入口把子代理人设拼在**前面** —— 它决定这一轮「我是谁」，
       昵称只是称呼。两者都为空时给 undefined，不要拿空串冒充「有系统提示」。 */
    systemAppend:
      withUserIdentity(
        [dispatchTarget ? subagentPersona(dispatchTarget) : '', systemPrompt]
          .filter((s): s is string => !!s && !!s.trim())
          .join('\n\n')
      ) || undefined,
    // 注册表原本在 registry.stream 里算回答语言；端口要自己装配原生提示，
    // 所以在这里用同一份判据（loadAnswerLanguage）算一次，不能漏。
    answerLanguage: loadAnswerLanguage(),
    // A98：记忆作用域只认会话绑定的目录，不跟随 cwd 回落
    memoryCwd: session.cwd || undefined,
    allowedTools: allowedTools,
    // P5：provider 路由交给端口显式下发（ACP session/set_config_option）
    modelRoute: portRoute ?? undefined,
    // 只有无状态的 HTTP 端口消费；CLI/SDK 有自己的会话文件，不灌第二份历史
    history: chatHistory,
  };
  // P5：端口选择收敛到 port-factory，群聊/工作流与单聊共用同一份判据
  // P6：引擎实例理论上不会为空（registerEngine 无条件执行）；为空说明启动链路坏了，
  // 走下面 `!stream` 的硬错分支，不再回退 v1。
  const engineSvc = getEngineService();
  const port = engineSvc && portDef ? createPort(portDef, allowedTools) : null;
  /* P0：附件路径边界 —— 只允许会话 cwd / 常用可见目录 / 粘贴目录内的文件，
     凭据类文件一律拒绝；被拦下的写进 skippedNote，不读盘也不静默丢。 */
  const attachmentPolicy = partitionAttachmentsByRoots(
    attachments,
    defaultAttachmentRoots(cwd || session.cwd || process.cwd())
  );
  const allowedAttachments = attachmentPolicy.allowed;
  const blockedAttachments = attachmentPolicy.skipped;
  /* B3：附件 → 原生图片块。只有端口**自己声明**了 images 能力才内联；
     其余通道保持原文本路径（它们本来就把图片降级成一行说明，不能假装发了）。 */
  const imagePlan =
    port && port.capabilities().images
      ? await buildImageBlocks(allowedAttachments)
      : { blocks: [], skipped: [] };
  /* B8：非图片里的「文本类」附件按原生资源块下发（只有声明了 resources 的端口
     才收；PDF/docx 这类二进制容器不按文本读，仍只给路径 —— 读出来是乱码）。 */
  const resourcePlan =
    port && port.capabilities().resources
      ? await buildResourceBlocks(allowedAttachments)
      : { blocks: [], skipped: [] };
  const promptWithImages =
    promptForAgent +
    skippedNote([...blockedAttachments, ...imagePlan.skipped]) +
    skippedNote([...blockedAttachments, ...resourcePlan.skipped], '附件未内联');
  if (engineSvc && portDef && port) {
    portRun = startPortRun(engineSvc, {
      // P5：与 runHub / 前端共用同一个 runId，断线重连才查得到这一轮
      runId,
      sessionId: session.id,
      agentId,
      port,
      open: openForPort,
      // ACP 端口按能力声明把块降级（图片/资源不支持时降成一行说明）
      input: [{ type: 'text', text: promptWithImages }, ...imagePlan.blocks, ...resourcePlan.blocks],
      // P5：定时任务的预算交给 supervisor（断连接不再等于中止 run）
      ...(budgetMs ? { options: { budgetMs } } : {}),
    });
    console.log(`[Chat] 走执行层 ${portDef.descriptor.kind}/${portDef.sdk?.provider ?? '-'} run=${portRun.runId}`);
  }

  const stream = portRun ? portRun.stream : null;

  if (!stream) {
    // P6：不再有「静默落回 v1」这条路，所以这里必须说清是哪一环没建起来。
    const why = !engineSvc
      ? '执行层未注册（服务端启动异常）'
      : !portDef
        ? `Agent ${agentId} 未注册`
        : `Agent ${agentId} 没有可用的执行端口（${portDef.descriptor.kind}）`;
    console.error(`[Chat] 拒绝执行：${why}`);
    res.write(`data: ${JSON.stringify({ type: "error", message: why })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: "done" })}\n\n`);
    /* 必须补一条 run_end。
       上面 writeEvents(init) 已经把 run_start 发出去了，runHub 里这条 run 因此
       带着 sessionId 挂在 activeRuns 里；这里直接 return 会让它 finishedAt
       永远是 null —— 后台任务胶囊会一直显示「1 个运行中」，要等 MAX_AGE_MS
       （30 分钟）sweep 才消失。客户端多收一条 run_end 是正确行为：这一轮确实结束了。 */
    /* closes 也必须发：finish() 会把开着的块置为终态并生成 block_close，
       只发 .end 会让客户端的 thinking 块永远停在 streaming（永久转圈）。
       这个早退分支此刻通常还没有开着的块，但收尾契约不该在这里分岔。 */
    const early = projector.finish('error', undefined, takeRunTiming(runId) ?? undefined);
    writeEvents(early.closes);
    writeEvent(early.end);
    return res.end();
  }

  try {
    for await (const ev of stream) {
      // A217：零产出失败（initialize / 首字护栏超时）时，适配器要求作废它
      // 本轮刚写下的 cliSessionId —— 那个令牌对应的 CLI 转录是空的，下一轮
      // 拿它去 resume 会稳定报 "No conversation found with session ID"。
      // 只清「本轮写的」：newResumeToken 为空说明这轮没改过令牌，误清会把
      // 上一轮的有效上下文抹掉。控制事件不进投影器，界面上不会多出一块。
      if (ev.type === 'init' && ev.invalidateResumeToken) {
        if (newResumeToken) {
          db.updateSession(session.id, { sdk_session_id: null });
          console.log(`[Chat] A217：作废本轮半空续接令牌 ${redactSecret(newResumeToken)}`);
          newResumeToken = null;
        }
        continue;
      }

      // 续接令牌要在投影之前处理：它属于会话状态，不是可渲染的块
      if (ev.type === 'init' && ev.resumeToken && ev.resumeToken !== resumeToken) {
        newResumeToken = ev.resumeToken;
        db.updateSession(session.id, {
          sdk_session_id: ev.resumeToken,
          // 新建线程时把**实际生效**的权限档记下。Codex resume 没有 sandbox
          // 选项，下一轮只能靠这条记录判断「档位变了就得新建线程」。
          ...(agentId === 'codex'
            ? { sdk_thread_permission: effectivePermissionMode }
            : {}),
        });
        console.log(`[Chat] 已保存续接令牌: ${redactSecret(ev.resumeToken)}`);
      }

      if (ev.type === 'done') {
        donePayload = { durationMs: ev.durationMs, cost: ev.cost, tokens: ev.tokens };
      }

      if (ev.type === 'error') {
        hadError = true;
        console.error(`[Chat] ${agentId} 报错: ${ev.message}`);
        registry.recordError(agentId, ev.message);
        // 401/凭据失效 → 名册不该继续挂「在线」：立刻 force re-probe 一次
        maybeReprobeOnAuthError(agentId, ev.message);
      }

      writeEvents(projector.push(ev));
    }
  } catch (error: any) {
    hadError = true;
    console.error(`\n[Chat] ========== 错误 ==========`);
    console.error(`[Chat] Error Name:`, error?.name);
    console.error(`[Chat] Error Message:`, error?.message);
    console.error(`[Chat] Error Stack:`, error?.stack);
    registry.recordError(agentId, error?.message || String(error));
    // 抛出型失败同样可能是鉴权错误（SDK 在握手期直接 throw 401）
    maybeReprobeOnAuthError(agentId, error?.message || String(error));
    writeEvents(
      projector.push({ type: 'error', message: error?.message || "处理请求时发生错误" })
    );
  }

  // 收尾：关闭所有打开的块（文本/思考/工具），先于落库
  const runStatus = ac.signal.aborted ? 'aborted' : hadError ? 'error' : 'ok';
  // M01：run 台账收行（ok→finished / error→failed / aborted→stopped）。
  // 只有走到这里的 run 才有"正常结束"可言；harness 崩溃走不到，由下次启动清算成 interrupted。
  try {
    db.markRunFinished(runId, runStatus === 'ok' ? 'finished' : runStatus === 'error' ? 'failed' : 'stopped');
  } catch (e) {
    console.warn('[Runs] 台账收行失败（不影响对话）:', (e as Error).message);
  }
  // A210：取走这一轮的服务端时间戳挂到 run_end 上。取走即清理，
  // 不留残骸；没有正文时 t2=null，前端据此显示「—」而不是 0ms。
  const { closes, end } = projector.finish(
    runStatus,
    donePayload ?? undefined,
    takeRunTiming(runId) ?? undefined
  );
  writeEvents(closes);

  // 落库助手消息（E2：整条块序列一次写入，刷新后与流式中同一份数据）
  // 中止且一个字都没产出时不要落库：否则界面上会多出一个空气泡，
  // 刷新后也还在（用户只会看到一条没有内容的「回复」）。
  const blocks = projector.blockList;
  const abortedEmpty = ac.signal.aborted && blocks.length === 0;
  /* M3：被纠偏顶掉的那一轮不落库 —— 它的产出已被新一轮取代，
     写进去就是同一问两条答案。事件流照发（上面已经发完），只是不成历史。 */
  const superseded = runHub.isSuperseded(runId);
  if (superseded) {
    console.log(`[Chat] run ${runId} 已被纠偏顶掉，跳过落库`);
  } else if (abortedEmpty) {
    console.log(`[Chat] ${agentId} 被中止且无产出，跳过落库`);
  } else try {
    const toolCalls = toolCallsOfBlocks(blocks);
    db.createMessage({
      id: assistantMessageId,
      session_id: session.id,
      role: 'assistant',
      // content 仍是纯文本摘要（列表预览、搜索、老组件都靠它）
      // A206：失败回合往往只有错误块、没有正文，这里用错误文案兜底，
      // 否则列表预览/老组件看到的是一条空白消息。
      content: textOfBlocks(blocks) || errorTextOfBlocks(blocks),
      // 未指定模型时记 null（而不是把平台默认值写进去冒充它的模型）
      model: selectedModel ?? null,
      // 一对一里这个端点固定只服务一个 Agent，直接记下它；
      // 群聊时同一会话会有多个作者，由编排引擎逐个写入
      author_agent_id: agentId,
      created_at: new Date().toISOString(),
      // tool_calls 保留：老版本前端/导出逻辑仍读它
      tool_calls: toolCalls.length > 0 ? JSON.stringify(toolCalls) : null,
      // 真正驱动渲染的是这一列（顺序、思考位置、工具状态都在里面）
      blocks: blocks.length > 0 ? JSON.stringify(blocks) : null,
      // P6 成本统计：耗时/费用/token 跟着这条消息一起落库。
      duration_ms: donePayload?.durationMs ?? null,
      cost: donePayload?.cost ?? null,
      tokens: donePayload?.tokens ?? null,
      // B8：子代理归因落一列 —— 只挂在流事件上的话，刷新后这段回复
      // 就会变成「主 Agent 自己说的」。
      subagent_name: dispatchTarget?.name ?? null,
    });

    // A39：技能自动沉淀。放在落库之后 —— 只有**真正留下来的**轨迹才值得学。
    // 整段包 try：它只是聊天流程的副产品，任何一个异常都不该让这轮回复失败。
    try {
      const r = distillSkill({
        prompt: message,
        blocks,
        durationMs: donePayload?.durationMs ?? null,
        agentId,
        aborted: ac.signal.aborted,
        hadError,
      });
      if (r.status === 'created') console.log(`[Skill] 沉淀新技能：${r.name}`);
      else if (r.status === 'reused') console.log(`[Skill] 命中已有技能：${r.name}（第 ${r.uses} 次）`);
    } catch (e: any) {
      console.error('[Skill] 沉淀失败（不影响聊天）:', e?.message ?? e);
    }

    const messages = db.getMessagesBySession(session.id);
    // 重新生成不改标题：那条权重判据只对「新会话的第一轮」有意义
    if (!regenerate && messages.length <= 2) {
      db.updateSession(session.id, {
        title: message.slice(0, 30) + (message.length > 30 ? '...' : ''),
        model: selectedModel,
      });
    }
  } catch (dbError: any) {
    console.error(`[Chat] 保存助手消息失败:`, dbError);
  }

  // 落库之后才发 run_end：客户端收到它可能立刻刷新会话
  // P2：能力档的 observed 只在 run_end 上是事实，跟着这一条一起落库。
  if (end.type === 'run_end' && end.capabilities) {
    try {
      db.saveCapabilityProfile(end.capabilities);
    } catch (e: any) {
      // 能力档是过程统计，写失败不该让已经完成的这一轮变成失败
      console.error('[Capability] 保存观测结果失败:', e?.message ?? e);
    }
  }
  writeEvent(end);

  console.log(`[Chat] 请求完成 ✓ (${agentId})`);
  res.end();
});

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

/** 权限规则读取（A40）。 */
app.get("/api/permission-rules", (_req, res) => {
  try {
    res.json({ rules: loadPermissionRules(), note: BUILTIN_NOTE, path: PERMISSION_RULES_PATH });
  } catch (error: any) {
    console.error("[PermissionRules] read error:", error);
    res.status(500).json({ error: error?.message || "读取权限规则失败" });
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
    return res.status(404).json({ error: "该运行已结束或不存在" });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  startSseHeartbeat(res);

  let closed = false;
  const write = (ev: RunEvent) => {
    if (closed || res.writableEnded) return;
    try {
      res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
    } catch {
      closed = true;
    }
  };

  for (const ev of backlog) write(ev);

  if (runHub.isFinished(runId)) {
    res.end();
    return;
  }

  let unsubscribe: (() => void) | null = null;
  const cleanup = () => {
    closed = true;
    unsubscribe?.();
    unsubscribe = null;
  };

  unsubscribe = runHub.subscribe(runId, ev => {
    write(ev);
    if (ev.type === 'run_end') {
      cleanup();
      if (!res.writableEnded) res.end();
    }
  });

  // 订阅失败（run 在 replay 与 subscribe 之间被清理）：直接结束，前端会走 404 兜底
  if (!unsubscribe) {
    res.end();
    return;
  }

  res.on('close', cleanup);
});

registerGroupRoutes(app);

/**
 * 工作流示例脚本（给设置/编辑器里的「填入示例」用）。
 * 单独一个端点而不是写死在前端：示例要和服务端原语的真实签名一起演进。
 */
app.get("/api/workflow/template", (_req, res) => {
  res.json({ template: WORKFLOW_TEMPLATE });
});

/**
 * 动态工作流端点（A41）。
 *
 * 与 /api/group-chat 的分工：那个端点把用户的一句话交给**固定五种编排模式**之一；
 * 这个端点把一段用户/主 agent 写的脚本（TypeScript）在沙箱里跑起来，
 * 脚本自己决定怎么组合 assign / broadcast / relay / debate。
 *
 * 复用的是同一套「一棒发言」（server/turn-runner.ts），所以脚本里每一次
 * 工具调用都会以正常的 Agent 气泡出现在会话里，断线重放、落库、A39 沉淀
 * 全部照旧 —— 工作流不是另一条暗道。
 *
 * 协议：不发明新帧。`ctx.note()` → group_note；最终结论 → group_note；
 * 失败 → error；结束 → done。前端零改动即可显示。
 */
app.post("/api/workflow/run", async (req, res) => {
  const {
    sessionId,
    source,
    agentIds = [],
    model,
    cwd,
    // A62：同群聊 —— 工作流的每一棒都真的把档位传给对应成员
    reasoningEffort,
    permissionMode,
    scenarioId,
    systemPrompt: _systemPrompt,
    title: _title,
    kbScope,
    // P5：定时任务预算透传给每一棒的 supervisor
    budgetMs: rawBudgetMs,
    // B8：工作流也能带附件。脚本通过 `ctx.attachments` 看到它们，
    // 需要哪一棒看图就显式转发（不替脚本决定给谁）。
    attachments: rawWorkflowAttachments,
  } = req.body ?? {};
  const budgetMs = parseBudgetMs(rawBudgetMs);
  const workflowAttachments = parseAttachmentRefs(rawWorkflowAttachments);

  // A244：与群聊同口径——成员去重（重复 id 会让同一 Agent 并发跑两次）
  const members: string[] = [...new Set(
    (Array.isArray(agentIds) ? agentIds : []).filter((v: unknown): v is string => typeof v === 'string')
  )];

  if (!sessionId) {
    return res.status(400).json({ error: "工作流必须挂在既有群会话上（缺 sessionId）" });
  }
  if (members.length === 0) {
    return res.status(400).json({ error: "工作流至少需要一个成员" });
  }
  if (typeof source !== 'string' || !source.trim()) {
    return res.status(400).json({ error: "工作流脚本不能为空" });
  }

  const session = db.getSession(sessionId);
  if (!session) {
    return res.status(404).json({ error: "会话不存在，请先建群再跑工作流" });
  }

  // P1：同群聊 —— 探测放在 SSE 头之后，前端先拿到反馈再等状态。
  const needsProbe = registry.needsProbe(members);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  startSseHeartbeat(res);

  const sse = (payload: Record<string, unknown>) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  const ac = new AbortController();
  // P6：同群聊——run 与连接无关，断开不中止（旧的宽限已删除）
  res.on('close', () => {
    if (res.writableEnded) return;
    console.log('[Workflow] 客户端断开：run 与连接无关，保持运行');
  });

  // 触发词写明了这是工作流：A39 沉淀时能区分「一句话」和「一整段流程」
  const triggerPrompt = `[工作流] ${String(source).slice(0, 200)}`;

  const turn = createTurnRunner({
    session,
    model,
    // A244：与群聊同口径——请求体 > 会话里存的目录；工作流不启用群聊的
    // 并发/空闲闸门（保持原行为，串行原语为主）
    cwd: cwd || session.cwd || undefined,
    reasoningEffort: reasoningEffort || session.reasoning_effort || undefined,
    // A123：同群聊
    permissionMode: permissionMode || session.permission_mode || undefined,
    scenarioId,
    kbScope,
    triggerPrompt,
    signal: ac.signal,
    /* B8：工作流的附件**不**在这一层设默认值 —— 只由脚本显式转发给某一棒
       （`ctx.assign(id, task, { attachments: ctx.attachments })`）。给默认值
       等于替脚本决定「每个成员都该看这张图」。 */
    // P5：定时任务的预算透传给每一棒的 supervisor
    ...(budgetMs ? { budgetMs } : {}),
    // A122：工作流与群聊同一个停止入口
    abortTurn: () => {
      if (!ac.signal.aborted) ac.abort();
    },
    emitBlocks: events => {
      for (const e of events) {
        try {
          res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
        } catch {
          // 断开也跑完：事件在 runHub 里等重连
        }
      }
    },
    emitFrame: sse,
  });

  sse({ type: 'group_init', sessionId: session.id, orchestration: 'workflow', members, userMessageId: null });
  if (needsProbe) {
    sse({ type: 'group_note', text: '正在检查成员状态，首次启动可能需要几秒…' });
    await registry.ensureProbed(members);
    if (ac.signal.aborted) {
      console.log('[Workflow] 探测期间客户端离开，跳过本轮');
      return res.end();
    }
  }
  sse({ type: 'group_note', text: '工作流开始执行' });

  try {
    const outcome = await runWorkflow(source, {
      runAgent: turn.runAgent,
      members,
      /* B8：脚本里 `ctx.attachments` 的来源 */
      ...(workflowAttachments.length ? { attachments: workflowAttachments } : {}),
      memorySearch: (query, limit) =>
        searchMemory(query, limit).map(h => ({ key: h.key, title: h.title, snippet: h.snippet })),
      note: text => sse({ type: 'group_note', text }),
    });

    if (outcome.ok) {
      const brief = outcome.steps.map(s => `${s.name}(${s.args})`).slice(0, 8).join(' → ') || '（没有调用任何原语）';
      const summary = [
        `工作流完成，用时 ${(outcome.durationMs / 1000).toFixed(1)}s`,
        `调用链：${brief}`,
        outcome.output !== null && outcome.output !== undefined
          ? `返回值：${JSON.stringify(outcome.output).slice(0, 300)}`
          : '',
        outcome.logs.length ? `日志：${outcome.logs.slice(0, 5).join('；')}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      sse({ type: 'group_note', text: summary });
    } else {
      sse({ type: 'error', message: outcome.error ?? '工作流失败' });
    }
  } catch (err: any) {
    console.error('[Workflow] 运行失败:', err);
    sse({ type: 'error', message: err?.message || '工作流运行失败' });
  }

  sse({ type: 'done' });
  console.log('[Workflow] 请求完成 ✓');
  res.end();
});

// ============= 生图 API（P4-4） =============
// F0-02②：三条生图路由已原样迁 server/routes/image.ts（行为零改动），
// 注册位置与拆分前一致（先于静态资源与验证闭环）。
}
