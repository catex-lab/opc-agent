/**
 * 远程白名单命令 → 本地 OPC 能力翻译（方案 §6 / §8.1）。
 *
 * 与 `server/routes/mcp-exit.ts` 同一模式：
 *   - 只做「翻译」，不新写编排：建会话 / 发消息全部走既有本地 API
 *     （带 `x-opc-token` 走 127.0.0.1，和前端同一条门禁）；
 *   - 只读运行态（active runs / run replay / 停止）直接读同一进程的 `runHub`，
 *     不绕数据库；
 *   - 返回给远程端的只有精简结果（不含内部事件、本地路径、账号信息）；
 *   - 白名单之外一律 `unsupported`，不猜测、不转发。
 *
 * 批次边界（方案 §10）：批次 2 落地 `agents.list` / `runs.active` / `run.status` /
 * `chat.send` / `run.stop` / `ping`；`group.send` 与 `approval.respond` 是批次 3
 * 的内容，这里显式回 `unsupported`（含说明），不会静默放行。
 */
import {
  REMOTE_RELAY_PROTOCOL,
  relayPermissionForCommand,
  relayCommandAllowed,
  type RelayFrame,
  type RelayPermissions,
} from '../../shared/remote-relay.js';
import { OPC_TOKEN_HEADER } from '../../shared/harness-protocol.js';
import { applyRunEvent, type Block, type RunEvent, type TextBlock } from '../../shared/blocks.js';
import type { ActiveRun } from '../run-hub.js';

const DEFAULT_MAX_ANSWER_CHARS = 20_000;
const DEFAULT_MAX_MESSAGE_CHARS = 50_000;
const CHAT_START_TIMEOUT_MS = 20_000;
const MAX_PROGRESS_CHARS = 200;

export interface CommandContext {
  clientId?: string;
  clientName: string;
  clientType?: string;
  /** 本地名单里的权限（缺失时跳过本机二次校验，由中继侧负责） */
  permissions?: RelayPermissions | null;
}

export interface CommandAuditMeta {
  summary: string;
  agentId?: string;
  sessionId?: string;
  runId?: string;
}

export interface CommandOutcome {
  payload: Record<string, unknown>;
  audit: CommandAuditMeta;
}

export interface CommandExecutorDeps {
  /** 本地 API 基址（`http://127.0.0.1:<真实端口>`） */
  baseUrl: () => string;
  /** 本机 token（打包态有，dev/闸门可为空） */
  token?: () => string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  activeRuns?: () => ActiveRun[];
  replayRun?: (runId: string, after: number) => RunEvent[] | null;
  stopRun?: (runId: string) => boolean;
  /** cwd 授权判定：默认拒绝任何 cwd（由 service 注入真实校验） */
  isWorkspaceAllowed?: (cwd: string) => { ok: true } | { ok: false; error: string };
  maxAnswerChars?: number;
  maxMessageChars?: number;
}

function err(error: string, message: string, summary?: string): CommandOutcome {
  return {
    payload: { ok: false, error, message },
    audit: { summary: summary ?? `失败：${error}` },
  };
}

function ok(payload: Record<string, unknown>, audit: CommandAuditMeta): CommandOutcome {
  return { payload: { ok: true, ...payload }, audit };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export class RemoteCommandExecutor {
  private readonly deps: CommandExecutorDeps;
  private readonly now: () => number;
  private readonly maxAnswerChars: number;
  private readonly maxMessageChars: number;

  constructor(deps: CommandExecutorDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.maxAnswerChars = deps.maxAnswerChars ?? DEFAULT_MAX_ANSWER_CHARS;
    this.maxMessageChars = deps.maxMessageChars ?? DEFAULT_MAX_MESSAGE_CHARS;
  }

  private get fetchImpl(): typeof fetch {
    return this.deps.fetchImpl ?? fetch;
  }

  private async requestJson(pathname: string, init?: RequestInit): Promise<Response> {
    const token = this.deps.token?.() ?? '';
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(token ? { [OPC_TOKEN_HEADER]: token } : {}),
      ...((init?.headers as Record<string, string> | undefined) ?? {}),
    };
    return this.fetchImpl(`${this.deps.baseUrl()}${pathname}`, { ...init, headers });
  }

  /** 执行一条白名单命令（永不抛出：任何异常都收敛成 `internal_error` 响应帧） */
  async execute(frame: RelayFrame, ctx: CommandContext): Promise<CommandOutcome> {
    try {
      const need = relayPermissionForCommand(frame.type);
      if (!need) {
        return err('unsupported', `未知命令类型：${frame.type}`);
      }
      // 本机二次权限校验（中继侧已校验一次；名单里的权限是第二道闸）
      if (ctx.permissions && !relayCommandAllowed(ctx.permissions, frame.type)) {
        return err('forbidden_command', `当前远程端没有执行 ${frame.type} 所需的权限`);
      }
      switch (frame.type) {
        case 'ping':
          return ok(
            { protocolVersion: REMOTE_RELAY_PROTOCOL.version, ts: this.now() },
            { summary: '连通性探测' }
          );
        case 'agents.list':
          return await this.agentsList();
        case 'runs.active':
          return this.runsActive();
        case 'run.status':
          return this.runStatus(frame.payload);
        case 'chat.send':
          return await this.chatSend(frame.payload, ctx);
        case 'run.stop':
          return this.runStop(frame.payload);
        case 'group.send':
          return err('unsupported', 'group.send 尚未启用（按方案 §10 在批次 3 提供）');
        case 'approval.respond':
          return err('unsupported', 'approval.respond 尚未启用（按方案 §10 在批次 3 提供）');
        default:
          return err('unsupported', `不支持的命令：${frame.type}`);
      }
    } catch (e) {
      return err('internal_error', `本地执行失败：${(e as Error)?.message ?? String(e)}`);
    }
  }

  // ── 只读 ──────────────────────────────────────────────────────────────────
  private async agentsList(): Promise<CommandOutcome> {
    const res = await this.requestJson('/api/agents');
    if (!res.ok) {
      return err('internal_error', `读取名册失败（${res.status}）`);
    }
    const data = (await res.json().catch(() => null)) as { agents?: unknown } | null;
    const rawList = Array.isArray(data?.agents) ? data.agents : [];
    const busyIds = new Set(
      (this.deps.activeRuns?.() ?? []).map(r => r.agentId).filter((v): v is string => Boolean(v))
    );
    const agents = rawList
      .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === 'object')
      .filter(a => typeof a.id === 'string' && a.id.length > 0)
      .map(a => {
        const id = String(a.id);
        const name = typeof a.name === 'string' && a.name.trim() ? a.name : id;
        const status = a.status && typeof a.status === 'object' ? (a.status as Record<string, unknown>) : {};
        const availability = typeof status.availability === 'string' ? status.availability : 'unknown';
        // 只回「在线 / 忙碌 / 需登录 / 离线」四档：不回本地路径、账号、版本等细节
        const mapped = busyIds.has(id)
          ? 'busy'
          : availability === 'ready'
            ? 'online'
            : availability === 'needs-auth'
              ? 'needs_login'
              : 'offline';
        return { id, name, status: mapped };
      });
    return ok({ agents }, { summary: `返回 ${agents.length} 个 Agent` });
  }

  private runsActive(): CommandOutcome {
    const runs = (this.deps.activeRuns?.() ?? []).map(r => ({
      runId: r.runId,
      agentId: r.agentId ?? null,
      sessionId: r.sessionId ?? null,
      startedAt: r.startedAt,
    }));
    return ok({ runs }, { summary: `运行中 ${runs.length} 个` });
  }

  private runStatus(payload: Record<string, unknown>): CommandOutcome {
    const runId = str(payload.runId).trim();
    if (!runId) return err('invalid_payload', 'runId 不能为空');
    const events = this.deps.replayRun?.(runId, 0);
    if (!events) {
      return err('not_found', '没有这个运行的记录（可能已过期清理，或 runId 不正确）');
    }
    const blocks: Block[] = [];
    let status: 'running' | 'ok' | 'aborted' | 'error' = 'running';
    let sessionId = '';
    let agentId = '';
    let durationMs: number | undefined;
    let errorMessage = '';
    for (const ev of events) {
      applyRunEvent(blocks, ev);
      if (ev.type === 'run_start') {
        sessionId = ev.sessionId;
        agentId = ev.agentId;
      } else if (ev.type === 'run_end') {
        status = ev.status;
        if (typeof ev.durationMs === 'number') durationMs = ev.durationMs;
      } else if (ev.type === 'error' && ev.scope === 'run' && typeof ev.message === 'string') {
        errorMessage = ev.message;
      }
    }
    const textBlocks = blocks.filter((b): b is TextBlock => b.type === 'text' && Boolean(b.text));
    let answer = textBlocks.map(b => b.text).join('\n');
    const truncated = answer.length > this.maxAnswerChars;
    if (truncated) answer = answer.slice(0, this.maxAnswerChars);
    const toolCalls = blocks.filter(b => b.type === 'tool').length;
    const lastText = textBlocks.length ? textBlocks[textBlocks.length - 1].text : '';
    const lastLine = lastText.trim().split('\n').filter(Boolean).pop() ?? '';
    const progress = this.redactProgress(lastLine).slice(0, MAX_PROGRESS_CHARS);
    const out: Record<string, unknown> = {
      runId,
      status,
      finished: status !== 'running',
      sessionId: sessionId || null,
      agentId: agentId || null,
      answer,
      answerTruncated: truncated,
      toolCalls,
      progress,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(errorMessage ? { error: errorMessage.slice(0, 2000) } : {}),
    };
    return ok(out, {
      summary: `状态 ${status}`,
      ...(agentId ? { agentId } : {}),
      ...(sessionId ? { sessionId } : {}),
      runId,
    });
  }

  /** 进度摘要脱敏：只留一行文本、截断 200 字，抹掉常见本地路径前缀 */
  private redactProgress(text: string): string {
    return text
      .replace(/(?:[A-Za-z]:\\|\/(?:Users|home|root)\/)[^\s"'`]+/g, '[路径]')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // ── 派活 ──────────────────────────────────────────────────────────────────
  private async chatSend(payload: Record<string, unknown>, ctx: CommandContext): Promise<CommandOutcome> {
    const message = str(payload.message).trim();
    if (!message) return err('invalid_payload', 'message 不能为空');
    if (message.length > this.maxMessageChars) {
      return err('invalid_payload', `消息过长（上限 ${this.maxMessageChars} 字）`);
    }
    let sessionId = str(payload.sessionId).trim();
    const agentId = str(payload.agentId).trim();
    const cwd = str(payload.cwd).trim();
    if (!sessionId && !agentId) return err('invalid_payload', 'agentId 不能为空（续聊时需提供 sessionId）');

    // cwd 必须在用户已授权工作区内（方案 §4.4）；不传 cwd 不触发
    if (cwd) {
      const check = this.deps.isWorkspaceAllowed?.(cwd) ?? {
        ok: false as const,
        error: '未配置工作区校验，暂不接受 cwd 参数',
      };
      if (!check.ok) return err('invalid_payload', check.error);
    }

    let title = '';
    if (sessionId) {
      const found = await this.requestJson(`/api/sessions/${encodeURIComponent(sessionId)}`);
      if (!found.ok) {
        return err(found.status === 404 ? 'not_found' : 'internal_error', `会话不存在（${found.status}）`);
      }
    } else {
      const name = ctx.clientName || '远程端';
      title = `远程 · ${name}`.slice(0, 80);
      const created = await this.requestJson('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({
          title,
          agentId,
          kind: 'direct',
          ...(cwd ? { cwd } : {}),
        }),
      });
      const body = (await created.json().catch(() => null)) as
        | { session?: { id?: string }; error?: string }
        | null;
      if (!created.ok) {
        const msg = body?.error || `建会话失败（${created.status}）`;
        return err(created.status === 400 ? 'invalid_payload' : 'internal_error', msg.slice(0, 300));
      }
      sessionId = String(body?.session?.id ?? '');
      if (!sessionId) return err('internal_error', '建会话成功但没有拿到 sessionId');
    }

    const started = await this.startChat(sessionId, message, agentId, cwd);
    if (!started.ok) return err(started.error, started.message);
    return ok(
      {
        sessionId,
        runId: started.runId,
        agentId: started.agentId || agentId || null,
        ...(title ? { title } : {}),
        async: true,
      },
      {
        summary: `消息 ${message.length} 字`,
        ...(started.agentId || agentId ? { agentId: started.agentId || agentId } : {}),
        sessionId,
        runId: started.runId,
      }
    );
  }

  /**
   * POST /api/chat 并只读到首条 `run_start` 事件拿 runId。
   *
   * 为什么不把整条 SSE 读完：远程端是「发起 → 轮询 run.status」模型，读完会把
   * 远程端 HTTP 连接拖到任务结束；而 v2 的 run 与连接解耦（断开只退订，
   * 任务照常跑完），所以拿到 runId 就取消读取，任务继续跑。
   */
  private async startChat(
    sessionId: string,
    message: string,
    agentId: string,
    cwd: string
  ): Promise<{ ok: true; runId: string; agentId: string } | { ok: false; error: string; message: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CHAT_START_TIMEOUT_MS);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as unknown as { unref: () => void }).unref();
    }
    try {
      const res = await this.requestJson('/api/chat', {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({
          sessionId,
          message,
          ...(agentId ? { agentId } : {}),
          ...(cwd ? { cwd } : {}),
        }),
      });
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '');
        const msg = text.slice(0, 300) || `发起对话失败（${res.status}）`;
        return { ok: false, error: res.status === 400 ? 'invalid_payload' : 'internal_error', message: msg };
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let failure = '';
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
            let ev: Record<string, unknown>;
            try {
              ev = JSON.parse(line.slice(6)) as Record<string, unknown>;
            } catch {
              continue;
            }
            if (ev.type === 'run_start' && typeof ev.runId === 'string' && ev.runId) {
              // 拿到 runId 就退订；任务不随连接断开而中止
              await reader.cancel().catch(() => undefined);
              return {
                ok: true,
                runId: ev.runId,
                agentId: typeof ev.agentId === 'string' ? ev.agentId : '',
              };
            }
            if (ev.type === 'error' && typeof ev.message === 'string') failure = ev.message;
          }
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          /* ignore */
        }
      }
      return {
        ok: false,
        error: 'internal_error',
        message: failure ? failure.slice(0, 300) : '对话已开始但没有收到 run_start 事件',
      };
    } catch (e) {
      const aborted = (e as Error)?.name === 'AbortError';
      return {
        ok: false,
        error: 'internal_error',
        message: aborted ? '发起对话超时（20 秒内没有收到 run_start）' : `发起对话失败：${(e as Error)?.message ?? String(e)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private runStop(payload: Record<string, unknown>): CommandOutcome {
    const runId = str(payload.runId).trim();
    if (!runId) return err('invalid_payload', 'runId 不能为空');
    const stopped = this.deps.stopRun?.(runId) ?? false;
    if (!stopped) {
      return err('not_found', '该运行已结束或不存在，无需中止', '停止失败：已结束或不存在');
    }
    return ok({ runId }, { summary: '已请求停止', runId });
  }
}
