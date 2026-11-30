/**
 * C6：localhost-only MCP 出口路由。
 *
 * 挂在既有 Express 进程上（默认已只监听 127.0.0.1），不新开端口、不 OAuth。
 * 鉴权复用 harness token；出口默认关，必须用户在设置页显式打开。
 * 工具的「做事」部分全部走现有 /api/sessions + /api/chat，不另写一套编排。
 */
import crypto from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { OPC_LOCAL_TOKEN_ENV, OPC_TOKEN_HEADER } from '../../shared/harness-protocol.js';
import { handleMcpExitRpc, type McpExitDelegateResult } from '../../shared/mcp-exit.js';
import { loadPrefs } from '../preferences.js';

const MAX_ANSWER_CHARS = 20_000;

/** 服务端自己调自己：token 必须带上，否则会被 /api 守卫当外部调用拒绝。 */
function localBase(): string {
  const port = Number(process.env.PORT ?? 3000);
  return `http://127.0.0.1:${port}`;
}

const requestJson = (url: string, init?: RequestInit) =>
  fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      [OPC_TOKEN_HEADER]: process.env[OPC_LOCAL_TOKEN_ENV] ?? '',
      ...(init?.headers ?? {}),
    },
  });

/**
 * 委派到现有聊天路由；返回给外部 agent 的是人话摘要 + sessionId，
 * 不把 SSE 原帧倒出去（里面可能带内部事件与路径）。
 */
async function delegate(name: string, args: Record<string, unknown>): Promise<McpExitDelegateResult> {
  const message = typeof args.message === 'string' ? args.message.trim() : '';
  if (!message) return { text: 'message 不能为空', isError: true };

  let sessionId = typeof args.sessionId === 'string' ? args.sessionId : '';
  const agentId = typeof args.agentId === 'string' ? args.agentId : '';
  const cwd = typeof args.cwd === 'string' ? args.cwd : '';

  if (name === 'delegate_task') {
    if (!agentId) return { text: 'agentId 不能为空', isError: true };
    const created = await requestJson(localBase() + '/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        title: `外部委派 · ${agentId}`,
        agentId,
        kind: 'direct',
        ...(cwd ? { cwd } : {}),
      }),
    });
    if (!created.ok) {
      return { text: `建会话失败（${created.status}）：${(await created.text()).slice(0, 400)}`, isError: true };
    }
    sessionId = String(((await created.json()) as any)?.session?.id ?? '');
    if (!sessionId) return { text: '建会话成功但没有拿到 sessionId', isError: true };
  } else if (name === 'opc_thread_send') {
    if (!sessionId) return { text: 'sessionId 不能为空（不会替你新建会话）', isError: true };
    const found = await requestJson(localBase() + `/api/sessions/${encodeURIComponent(sessionId)}`);
    if (!found.ok) return { text: `会话不存在（${found.status}）`, isError: true };
  } else {
    return { text: `未知工具：${name}`, isError: true };
  }

  const started = await requestJson(localBase() + '/api/chat', {
    method: 'POST',
    body: JSON.stringify({
      sessionId,
      message,
      ...(name === 'delegate_task' ? { agentId } : {}),
      ...(cwd ? { cwd } : {}),
    }),
  });
  if (!started.ok || !started.body) {
    return { text: `发起对话失败（${started.status}）：${(await started.text()).slice(0, 400)}`, isError: true };
  }

  const textById = new Map<string, string>();
  let answer = '';
  let failure = '';
  const reader = started.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const line = frame.split('\n').find(l => l.startsWith('data: '));
        if (!line) continue;
        let ev: any;
        try { ev = JSON.parse(line.slice(6)); } catch { continue; }
        if (ev.type === 'block_open' && ev.block?.type === 'text') {
          textById.set(String(ev.block.id), String(ev.block.text ?? ''));
          answer = [...textById.values()].join('\n');
        } else if (ev.type === 'block_delta') {
          const prev = textById.get(String(ev.blockId));
          if (prev !== undefined) {
            textById.set(String(ev.blockId), (prev + String(ev.delta ?? '')).slice(0, MAX_ANSWER_CHARS));
            answer = [...textById.values()].join('\n');
          }
        } else if (ev.type === 'error' && typeof ev.message === 'string') {
          failure = ev.message;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  return {
    text: JSON.stringify({
      sessionId,
      answer: answer.slice(0, MAX_ANSWER_CHARS),
      ...(failure ? { error: failure } : {}),
    }),
    isError: Boolean(failure),
  };
}

export function registerMcpExitRoutes(app: Express): void {
  app.post('/mcp', async (req: Request, res: Response) => {
    const expected = process.env[OPC_LOCAL_TOKEN_ENV];
    const got = req.header(OPC_TOKEN_HEADER);
    // 没有配置 token 时同样拒绝：宁可让本地外部 agent 显式配 token，
    // 也不要出现「dev 环境悄悄全放行」这种安全语义分叉。
    if (!expected || !got) {
      res.status(401).json({ error: 'unauthorized: 需要 x-opc-token' });
      return;
    }
    const a = crypto.createHash('sha256').update(got).digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    if (!crypto.timingSafeEqual(a, b)) {
      res.status(401).json({ error: 'unauthorized: token 不匹配' });
      return;
    }
    // 关闭时仍允许 initialize / ping / tools/list 被发现；真正做事的
    // tools/call 由纯协议层按 enabled 明确拒绝，不让外部 agent 猜「服务不存在」。
    const reply = await handleMcpExitRpc(req.body ?? null, {
      enabled: loadPrefs().mcpExitEnabled === true,
      delegate,
    });
    if (!reply) {
      // 通知帧没有 id：按 MCP 习惯回 202，不构造假响应。
      res.status(202).end();
      return;
    }
    res.json(reply);
  });
}
