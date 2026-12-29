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
 * `chat.send` / `run.stop` / `ping`；批次 3 补齐 `group.send`（POST /api/group-chat）
 * 与 `approval.respond`（与 A228 共用 respondPermissionAnywhere 同一出口）。
 */
import {
  REMOTE_RELAY_PROTOCOL,
  relayPermissionForCommand,
  relayCommandAllowed,
  type RelayFrame,
  type RelayPermissions,
} from '../../shared/remote-relay.js';
import type { PermissionDecision } from '../../shared/permissions.js';
import { OPC_TOKEN_HEADER } from '../../shared/harness-protocol.js';
import { applyRunEvent, type Block, type RunEvent, type TextBlock } from '../../shared/blocks.js';
import { getEngineService } from '../engine/index.js';
import type { ActiveRun } from '../run-hub.js';

const DEFAULT_MAX_ANSWER_CHARS = 20_000;
const DEFAULT_MAX_MESSAGE_CHARS = 50_000;
const CHAT_START_TIMEOUT_MS = 20_000;
const MAX_PROGRESS_CHARS = 200;
const GROUP_MODES = ['dispatch', 'broadcast', 'relay', 'debate', 'mention', 'leader'] as const;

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
  /** 审批答复出口：默认与 A228 共用 engine.respondPermissionAnywhere */
  respondPermission?: (requestId: string, decision: PermissionDecision) => string | null;
  /** 审批台账状态（区分「已处理」与「不存在」） */
  permissionRequestStatus?: (requestId: string) => string | null;
  maxAnswerChars?: number;
  maxMessageChars?: number;
}

/** 进度 / 审批输入摘要脱敏：抹掉常见本机路径前缀，压缩空白，按上限截断 */
export function redactRelayText(text: string, maxChars = MAX_PROGRESS_CHARS): string {
  return text
    .replace(/(?:[A-Za-z]:\\|\/(?:Users|home|root)\/)[^\s"'`]+/g, '[路径]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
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
          return await this.groupSend(frame.payload, ctx);
        case 'approval.respond':
          return this.approvalRespond(frame.payload);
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
    const progress = redactRelayText(lastLine, MAX_PROGRESS_CHARS);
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

    const started = await this.startChat(
      '/api/chat',
      {
        sessionId,
        message,
        ...(agentId ? { agentId } : {}),
        ...(cwd ? { cwd } : {}),
      },
      {
        stop: ev => ev.type === 'run_start' && typeof ev.runId === 'string' && ev.runId.length > 0,
        enough: events => events.some(e => e.type === 'run_start' && typeof e.runId === 'string'),
        failureHint: '对话已开始但没有收到 run_start 事件',
      }
    );
    if (!started.ok) return err(started.error, started.message);
    const runStart = started.events.find(e => e.type === 'run_start' && typeof e.runId === 'string');
    const runId = String(runStart?.runId ?? '');
    const runAgentId = typeof runStart?.agentId === 'string' ? runStart.agentId : '';
    return ok(
      {
        sessionId,
        runId,
        agentId: runAgentId || agentId || null,
        ...(title ? { title } : {}),
        async: true,
      },
      {
        summary: `消息 ${message.length} 字`,
        ...(runAgentId || agentId ? { agentId: runAgentId || agentId } : {}),
        sessionId,
        runId,
      }
    );
  }

  /**
   * 群聊派活（方案 §6 / §10 批次 3）：POST /api/group-chat，
   * 读到 `group_init` 拿 sessionId、首条 `run_start` 拿 runId 即退订。
   * 分派模式可能先跑路由阶段，20 秒内还没有 run_start 时就返回 runId=null，
   * 远程端仍可凭 sessionId 查 runs.active / 订阅 run.started 事件。
   */
  private async groupSend(payload: Record<string, unknown>, ctx: CommandContext): Promise<CommandOutcome> {
    const message = str(payload.message).trim();
    if (!message) return err('invalid_payload', 'message 不能为空');
    if (message.length > this.maxMessageChars) {
      return err('invalid_payload', `消息过长（上限 ${this.maxMessageChars} 字）`);
    }
    const rawMembers = Array.isArray(payload.memberIds)
      ? payload.memberIds
      : Array.isArray(payload.agentIds)
        ? payload.agentIds
        : [];
    const memberIds = [...new Set(rawMembers.filter((v): v is string => typeof v === 'string' && v.trim().length > 0))];
    if (memberIds.length === 0) return err('invalid_payload', 'memberIds 至少需要一个成员');
    const mode = str(payload.mode ?? payload.orchestration).trim() || 'dispatch';
    if (!(GROUP_MODES as readonly string[]).includes(mode)) {
      return err('invalid_payload', `不支持的群聊编排模式：${mode}`);
    }
    const cwd = str(payload.cwd).trim();
    if (cwd) {
      const check = this.deps.isWorkspaceAllowed?.(cwd) ?? {
        ok: false as const,
        error: '未配置工作区校验，暂不接受 cwd 参数',
      };
      if (!check.ok) return err('invalid_payload', check.error);
    }
    let sessionId = str(payload.sessionId).trim();
    let title = '';
    if (sessionId) {
      const found = await this.requestJson(`/api/sessions/${encodeURIComponent(sessionId)}`);
      if (!found.ok) {
        return err(found.status === 404 ? 'not_found' : 'internal_error', `会话不存在（${found.status}）`);
      }
      const body = (await found.json().catch(() => null)) as { session?: { kind?: string } } | null;
      const kind = body?.session?.kind ?? (body as unknown as { kind?: string } | null)?.kind;
      if (kind && kind !== 'group') return err('invalid_payload', '该会话不是群聊会话');
    } else {
      title = `远程 · ${ctx.clientName || '远程端'}`.slice(0, 80);
    }
    const started = await this.startChat(
      '/api/group-chat',
      {
        ...(sessionId ? { sessionId } : { title }),
        agentIds: memberIds,
        message,
        orchestration: mode,
        ...(cwd ? { cwd } : {}),
      },
      {
        stop: ev => ev.type === 'run_start' && typeof ev.runId === 'string' && ev.runId.length > 0,
        enough: events => events.some(e => e.type === 'group_init'),
        failureHint: '群聊已开始但没有收到 group_init 事件',
      }
    );
    if (!started.ok) return err(started.error, started.message);
    const init = started.events.find(e => e.type === 'group_init');
    const runStart = started.events.find(e => e.type === 'run_start' && typeof e.runId === 'string');
    const startedSessionId = typeof init?.sessionId === 'string' ? init.sessionId : sessionId;
    if (!startedSessionId) return err('internal_error', '群聊已开始但没有拿到 sessionId');
    const runId = typeof runStart?.runId === 'string' ? runStart.runId : null;
    const agentId = typeof runStart?.agentId === 'string' ? runStart.agentId : memberIds[0];
    return ok(
      {
        sessionId: startedSessionId,
        runId,
        agentId,
        mode,
        ...(title ? { title } : {}),
        async: true,
      },
      {
        summary: `群聊消息 ${message.length} 字`,
        agentId,
        sessionId: startedSessionId,
        ...(runId ? { runId } : {}),
      }
    );
  }

  /** 审批答复（方案 §6 / §10 批次 3）：与 A228 共用 respondPermissionAnywhere，先到先得 */
  private approvalRespond(payload: Record<string, unknown>): CommandOutcome {
    const requestId = str(payload.requestId).trim();
    if (!requestId) return err('invalid_payload', 'requestId 不能为空');
    let decision: PermissionDecision;
    if (payload.allow === true || payload.allow === false) {
      decision = { behavior: payload.allow ? 'allow' : 'deny', ...(payload.allow ? {} : { reasonCode: 'user_rejected' as const }) };
    } else {
      const raw = str(payload.decision).trim();
      if (raw !== 'allow' && raw !== 'deny') return err('invalid_payload', 'decision 只能是 allow 或 deny');
      decision = { behavior: raw, ...(raw === 'deny' ? { reasonCode: 'user_rejected' as const } : {}) };
    }
    const responder =
      this.deps.respondPermission ??
      ((id: string, d: PermissionDecision) => getEngineService()?.respondPermissionAnywhere(id, d) ?? null);
    const agentId = responder(requestId, decision);
    if (!agentId) {
      const status =
        this.deps.permissionRequestStatus ??
        ((id: string) => getEngineService()?.getPermissionRequest(id)?.status ?? null);
      const ledger = status(requestId);
      if (ledger && ledger !== 'pending') {
        return err(
          'already_processed',
          ledger === 'interrupted'
            ? '该审批已因应用重启失效，请重新发起任务'
            : '这条审批请求已被答复（本机应用内或另一条链接），无需重复处理',
          '审批重复答复'
        );
      }
      return err('not_found', '权限请求不存在或已超时', '审批请求不存在');
    }
    return ok(
      { requestId, decision: decision.behavior, agentId },
      { summary: `审批 ${decision.behavior}`, agentId }
    );
  }

  /**
   * POST 一条 SSE 并只读到 `stop` 命中的事件就取消读取（v2 run 与连接解耦，
   * 断开只退订，任务照常跑完）。`enough` 决定流正常结束 / 超时时是否仍算成功。
   */
  private async startChat(
    pathname: string,
    body: Record<string, unknown>,
    opts: {
      stop: (ev: Record<string, unknown>) => boolean;
      enough: (events: Array<Record<string, unknown>>) => boolean;
      failureHint: string;
    }
  ): Promise<
    | { ok: true; events: Array<Record<string, unknown>>; timedOut: boolean }
    | { ok: false; error: string; message: string }
  > {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CHAT_START_TIMEOUT_MS);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as unknown as { unref: () => void }).unref();
    }
    const events: Array<Record<string, unknown>> = [];
    try {
      const res = await this.requestJson(pathname, {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify(body),
      });
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '');
        const msg = text.slice(0, 300) || `发起请求失败（${res.status}）`;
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
            events.push(ev);
            if (ev.type === 'error' && typeof ev.message === 'string') failure = ev.message;
            if (opts.stop(ev)) {
              // 拿到需要的 id 就退订；任务不随连接断开而中止
              await reader.cancel().catch(() => undefined);
              return { ok: true, events, timedOut: false };
            }
          }
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          /* ignore */
        }
      }
      if (opts.enough(events)) return { ok: true, events, timedOut: false };
      return {
        ok: false,
        error: 'internal_error',
        message: failure ? failure.slice(0, 300) : opts.failureHint,
      };
    } catch (e) {
      const aborted = (e as Error)?.name === 'AbortError';
      if (aborted && opts.enough(events)) return { ok: true, events, timedOut: true };
      return {
        ok: false,
        error: 'internal_error',
        message: aborted
          ? `发起对话超时（20 秒内没有收到所需事件）`
          : `发起对话失败：${(e as Error)?.message ?? String(e)}`,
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
