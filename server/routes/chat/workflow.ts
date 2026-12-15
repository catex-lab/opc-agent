/**
 * 动态工作流 API（从 chat.ts 原样迁出，行为零改动）。
 */

import type { Express } from "express";
import * as db from "../../db.js";
import { startSseHeartbeat } from "../../sse-heartbeat.js";
import { registry } from "../../agents/registry.js";
import { createTurnRunner } from "../../turn-runner.js";
import { parseBudgetMs } from "./shared.js";
import { WORKFLOW_TEMPLATE, runWorkflow } from "../../workflow.js";
import { parseAttachmentRefs } from "../../attachments.js";
import { searchMemory } from "../../memory.js";

export function registerWorkflowRoutes(app: Express): void {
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
}
