/**
 * 重做 P3：CodexAppServerPort —— Codex 走 `codex app-server` 的新执行层端口。
 *
 * ## 为什么换到 app-server（而不是继续用 `@openai/codex-sdk`）
 *
 * 旧路（`agents/adapters/codex-sdk.ts`）是 SDK 包一层 `codex exec` 子进程：
 *   · 事件粒度粗 —— `ThreadEvent` 没有 token 级增量，正文要等整段
 *     `item.completed` 才出现（实测首正文 22.5 秒），界面上只能干等；
 *   · 没有审批面 —— `ThreadOptions` 里没有 `canUseTool`，只能把
 *     `approvalPolicy` 写死 `never`，权限完全交给沙箱；
 *   · 没有「追加系统提示」通道，回答语言只能拼进用户提示。
 *
 * `codex app-server` 是 Codex 自己的常驻 JSONL JSON-RPC 服务，以上三条全有：
 * `item/agentMessage/delta`（真增量）、`item/…/requestApproval`（逐次审批）、
 * `developerInstructions`（追加系统提示，与 `--append-system-prompt` 同一语义）。
 *
 * 协议不是猜的：`codex app-server generate-ts --out <dir>` 会生成全量
 * TypeScript 绑定，本文件的字段名与枚举全部来自那份生成物（0.172.0）。
 *
 * ## 三条铁律（与 AcpPort 同一套，见 engine/types.ts）
 *
 *   1. **零计时器**。本文件没有 setTimeout / setInterval。`request()` 永不超时：
 *      卡死由 RunSupervisor 的空闲窗口发现并 abort。旧的 5 分钟审批超时、
 *      首字护栏、`turnRecovery` 都不在这里出现。
 *   2. **生命周期与连接无关**。不订阅 HTTP 请求，没有断线宽限。
 *   3. **原生优先**。`ctx.systemAppend` 走 `developerInstructions` 追加到 Codex
 *      原生提示之后；绝不传 `baseInstructions`（那是整体替换）。
 *
 * ## 审批默认仍然关着（`approvalPolicy: 'never'`）
 *
 * 与 v1 行为对齐：Codex 的约束一直是沙箱（`codexSandboxFor`），不是逐次审批。
 * 贸然打开 `on-request` 会让每一轮对话都开始弹卡，属于改变安全语义。所以
 * `approvalPolicy` 是构造参数，默认 `never`，只有显式传 `on-request` 时
 * `capabilities().approval` 才报 `interactive` —— 能力声明必须与实际行为一致。
 *
 * ## 图片：如实报不支持
 *
 * 协议里图片只有 `{type:'image', url}` / `{type:'localImage', path}` 两种，
 * 没有 base64 通道。PromptBlock 给的是 data，要发就得先落盘 —— 端口不做
 * 文件副作用，所以 `images: false`，图片降级成一行说明（比丢块诚实）。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AgentEvent, PermissionDecision } from '../../agents/types.js';
import type { AgentDefinition } from '../../agents/definitions.js';
import { bundledBinary } from '../../agents/adapters/codex-sdk.js';
import { codexSandboxFor } from '../../agents/permissions.js';
import { killProcessTree } from '../../agents/probe.js';
import { sdkAccountEnvFor } from '../../sdk-accounts.js';
import { agentSpawnEnv, savedBaseUrlFor } from '../../agent-credentials.js';
import { codexBaseUrlConfigArgs, codexModelProviderConfigArgs } from '../../codex-launch.js';
import { channelProviderKeyForModel } from '../../model-channels.js';
import { normalizePermissionOptions, type PermissionOption } from '../../../shared/permissions.js';
import type { ScenarioTool } from '../../../shared/scenarios.js';
import {
  PortError,
  type AgentPort,
  type OpenContext,
  type PortCapabilities,
  type PortSession,
  type PromptBlock,
} from '../types.js';

// ── 线格式：换行分隔 JSON-RPC（无计时器）────────────────────────────────────

type Json = Record<string, unknown>;

interface WirePending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  method: string;
}

/**
 * app-server 的线格式与 ACP 略有差异，两处必须按实测处理：
 *   · 响应**不带** `jsonrpc` 字段（只有 id/result），所以判定条件是
 *     「有 id 且没有 method」，不能靠 `jsonrpc` 认；
 *   · 服务器 → 客户端的请求（审批）同样是「有 id 且有 method」，与通知
 *     （只有 method）靠 id 有无区分。
 */
class CodexWire {
  private nextId = 1;
  private readonly pending = new Map<number, WirePending>();
  private buf = '';
  private stderrBuf = '';
  private closed = false;

  onNotification: ((method: string, params: Json) => void) | null = null;
  onRequest: ((id: unknown, method: string, params: Json) => void) | null = null;
  onClose: ((code: number | null) => void) | null = null;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.feed(chunk));
    child.stderr?.on('data', (chunk: string) => {
      this.stderrBuf += chunk;
      if (this.stderrBuf.length > 4000) this.stderrBuf = this.stderrBuf.slice(-4000);
    });
    child.on('close', code => {
      this.closed = true;
      // 进程死了，在飞的请求必须立刻 reject：不 reject 的话 Supervisor 只能
      // 等空闲窗口到点，用户要多等十几分钟才看到「进程已退出」。
      const tail = this.stderrBuf.trim().split(/\r?\n/).slice(-6).join('\n');
      const err = new PortError(
        tail ? `Codex app-server 已退出（code=${code}）：\n${tail}` : `Codex app-server 已退出（code=${code}）`,
        false,
        'binary_broken'
      );
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
      this.onClose?.(code);
    });
  }

  /** 永不超时：卡死由 RunSupervisor 的空闲窗口负责发现。 */
  request(method: string, params: Json): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new PortError('Codex app-server 未运行', false, 'binary_broken'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  respond(id: unknown, result: unknown): void {
    if (!this.closed) this.write({ jsonrpc: '2.0', id, result });
  }

  respondError(id: unknown, code: number, message: string): void {
    if (!this.closed) this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private feed(chunk: string): void {
    this.buf += chunk;
    let idx: number;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg: Json;
      try {
        msg = JSON.parse(line) as Json;
      } catch {
        continue; // 非 JSON 行（个别实现会把日志混进 stdout）
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: Json): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const method = typeof msg.method === 'string' ? msg.method : null;
    if (hasId && !method) {
      const p = this.pending.get(msg.id as number);
      if (!p) return;
      this.pending.delete(msg.id as number);
      if (msg.error) {
        const e = msg.error as { message?: string; code?: number };
        p.reject(new PortError(`Codex 错误 ${e.code ?? ''}: ${e.message ?? '未知'}`, false));
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    if (hasId && method) {
      this.onRequest?.(msg.id, method, (msg.params ?? {}) as Json);
      return;
    }
    if (method) this.onNotification?.(method, (msg.params ?? {}) as Json);
  }

  private write(obj: unknown): void {
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
    } catch {
      /* 进程已死，忽略 */
    }
  }
}

// ── 审批档位 ────────────────────────────────────────────────────────────────

/**
 * Codex 的四档与 SDK 的 `PermissionOption` 一一对应：
 * `accept` / `acceptForSession` / `decline` / `cancel`。
 *
 * 刻意**不给** `acceptWithExecpolicyAmendment` 与 `applyNetworkPolicyAmendment`：
 * 那两个会把「本次允许」写成持久策略（改 execpolicy / 网络策略），属于用户
 * 没有明确要求过的副作用。
 */
const CODEX_PERMISSION_OPTIONS: readonly PermissionOption[] = [
  { id: 'reject_once', kind: 'reject_once', label: '拒绝' },
  {
    id: 'reject_always',
    kind: 'reject_always',
    label: '本会话始终拒绝',
    note: '本会话内不再询问这类操作；应用重启后失效',
  },
  { id: 'allow_once', kind: 'allow_once', label: '允许' },
  {
    id: 'allow_always',
    kind: 'allow_always',
    label: '本会话始终允许',
    note: '本会话内不再询问这类操作；应用重启后失效',
  },
];

function codexDecision(decision: PermissionDecision): string {
  if (decision.behavior === 'allow') {
    return decision.optionId === 'allow_always' ? 'acceptForSession' : 'accept';
  }
  return 'decline';
}

// ── 端口 ────────────────────────────────────────────────────────────────────

export interface CodexAppServerPortOptions {
  /** 场景工具白名单：不满足的审批请求直接拒绝，不打扰用户 */
  allowTools?: ScenarioTool[];
  /**
   * 审批策略。默认 `never` —— 与 v1 一致，靠沙箱约束。
   * 传 `on-request` 才会真的弹审批卡（`capabilities().approval` 随之变 interactive）。
   */
  approvalPolicy?: 'never' | 'on-request' | 'untrusted';
  /** 测试接缝：自定义子进程（闸门用假 app-server）。产品路径不传。 */
  spawnChild?: () => ChildProcessWithoutNullStreams;
  /** 覆盖可执行文件路径（自检/桩进程） */
  binPath?: string;
}

/** turn/completed 里我们真正用到的部分（其余原样忽略，不猜语义） */
interface TurnDone {
  status?: string;
  error?: { message?: string; codexErrorInfo?: unknown } | null;
  durationMs?: number | null;
  usage?: { input_tokens?: number; output_tokens?: number } | null;
}

export class CodexAppServerPort implements AgentPort {
  readonly agentId: string;
  private readonly allowTools: ScenarioTool[] | undefined;
  private readonly approvalPolicy: 'never' | 'on-request' | 'untrusted';
  private readonly spawnChild: (() => ChildProcessWithoutNullStreams) | undefined;
  private readonly binPath: string | undefined;

  private child: ChildProcessWithoutNullStreams | null = null;

  /** 子进程退出（测试断言「进程树清理干净」用；产品不 await 它） */
  exitPromise: Promise<void> = Promise.resolve();

  constructor(def: AgentDefinition, opts: CodexAppServerPortOptions = {}) {
    this.agentId = def.descriptor.id;
    this.allowTools = opts.allowTools;
    this.approvalPolicy = opts.approvalPolicy ?? 'never';
    this.spawnChild = opts.spawnChild;
    this.binPath = opts.binPath;
  }

  /**
   * 能力声明。全部来自协议实测：
   *   · `thread/resume` 存在 ⇒ loadSession
   *   · `developerInstructions` 存在 ⇒ appendSystemPrompt（追加语义）
   *   · `UserInput` 只有 url / path 两种图片来源，没有 base64 ⇒ images:false
   *   · 审批请求存在，但默认策略是 never ⇒ approval 跟着策略走
   */
  capabilities(): PortCapabilities {
    return {
      loadSession: true,
      images: false,
      resources: false,
      appendSystemPrompt: true,
      approval: this.approvalPolicy === 'never' ? 'none' : 'interactive',
      // app-server 的 thread/start 接受 config.mcp_servers，但 OPC 的知识库
      // 注入走的是提示词侧（与 Codex CLI 通道一致）；这里不宣称 MCP。
      mcp: false,
    };
  }

  async open(ctx: OpenContext): Promise<PortSession> {
    const child = this.spawnChild
      ? this.spawnChild()
      : this.spawnViaBinary(channelProviderKeyForModel(this.agentId, ctx.model), ctx.model);
    this.child = child;
    this.exitPromise = new Promise<void>(resolve => {
      child.once('exit', () => resolve());
    });
    const wire = new CodexWire(child);

    // 握手中止：Supervisor 判空闲到点会 abort。没有这条，abort 只让引擎不再等，
    // 卡住的进程会留在这儿（下次 open 又拉起一个，进程越堆越多）。
    const onHandshakeAbort = (): void => this.kill();
    if (ctx.signal) {
      if (ctx.signal.aborted) this.kill();
      else ctx.signal.addEventListener('abort', onHandshakeAbort, { once: true });
    }

    let threadId = '';
    try {
      // 握手：没有任何超时。挂死由 Supervisor 的空闲窗口发现（open 阶段同样计时）。
      await wire.request('initialize', {
        clientInfo: { name: 'opc-agent', version: '3' },
        capabilities: null,
      });

      const threadParams: Json = {
        cwd: ctx.cwd || process.cwd(),
        ...(ctx.model ? { model: ctx.model } : {}),
        approvalPolicy: this.approvalPolicy,
        // 系统追加走原生通道；绝不传 baseInstructions（那是整体替换）
        ...(ctx.systemAppend?.trim() ? { developerInstructions: ctx.systemAppend.trim() } : {}),
      };
      const sandbox = codexSandboxFor(ctx.permissionMode);
      if (sandbox) threadParams.sandbox = sandbox;

      if (ctx.resumeToken) {
        // 接回：优先 thread_id（协议注释明说「Prefer using thread_id」）。
        // 失败就退回新建线程 —— 宁可从零开始，也不假装接上了。
        try {
          const r = (await wire.request('thread/resume', {
            threadId: ctx.resumeToken,
            ...threadParams,
          })) as Json;
          const t = (r.thread ?? {}) as Json;
          threadId = String(t.id ?? '');
        } catch {
          threadId = '';
        }
      }
      if (!threadId) {
        const r = (await wire.request('thread/start', threadParams)) as Json;
        const t = (r.thread ?? {}) as Json;
        threadId = String(t.id ?? '');
        if (!threadId) throw new PortError('Codex thread/start 没有返回 thread.id', false);
      }
    } finally {
      // 握手结束就摘掉：这一轮的活性由 send() 里的 signal 监听接手
      ctx.signal?.removeEventListener('abort', onHandshakeAbort);
    }

    const port = this;
    const pendingPerms = new Map<string, { rpcId: unknown; toolName: string }>();
    let sink: ((ev: AgentEvent) => void) | null = null;
    let currentTurnId: string | null = null;
    let errorEmitted = false;
    /** 当前这一轮的事件队列：turn/completed 时由协议回调关闭它 */
    let activeQueue: EventQueue | null = null;
    /**
     * 已经通过增量通道送过内容的条目 id。
     *
     * 为什么必须记：`item/completed` 里带的是**整段**（aggregatedOutput /
     * reasoning 全文），而增量已经逐块发过。两条都发就是界面上同一段文字
     * 出现两次（实测假服务端一轮下来 tool_output 和 thinking 各两条）。
     * 只有「这一条从没发过增量」时才用 completed 里的整段兜底 —— 老版本
     * 服务端不发增量，那条路必须留着。
     */
    const deltaItems = new Set<string>();
    const startedAt = Date.now();

    /** 工具条目 → 事件（started 一次、completed 一次，语义与其它通道对齐） */
    const itemEvents = (item: Json, phase: 'started' | 'completed'): AgentEvent[] => {
      const type = String(item.type ?? '');
      const id = String(item.id ?? '');
      if (!id) return [];
      const out: AgentEvent[] = [];
      if (type === 'commandExecution') {
        if (phase === 'started') {
          out.push({
            type: 'tool',
            id,
            name: 'shell',
            input: { command: item.command, cwd: item.cwd },
          });
        } else {
          const text = String(item.aggregatedOutput ?? '');
          // 增量已经发过就不再补整段，否则界面上同一段输出出现两次
          if (text && !deltaItems.has(id)) out.push({ type: 'tool_output', toolId: id, content: text });
          out.push({
            type: 'tool_result',
            toolId: id,
            content: text,
            isError: typeof item.exitCode === 'number' && item.exitCode !== 0,
          });
        }
        return out;
      }
      if (type === 'fileChange') {
        if (phase === 'started') {
          out.push({ type: 'tool', id, name: 'apply_patch', input: { changes: item.changes } });
        } else {
          out.push({
            type: 'tool_result',
            toolId: id,
            content: String(item.status ?? ''),
            isError: item.status === 'failed',
          });
        }
        return out;
      }
      if (type === 'mcpToolCall') {
        const name = `${String(item.server ?? 'mcp')}.${String(item.tool ?? 'call')}`;
        if (phase === 'started') {
          out.push({ type: 'tool', id, name, input: item.arguments });
        } else {
          out.push({
            type: 'tool_result',
            toolId: id,
            content: JSON.stringify(item.result ?? item.error ?? ''),
            isError: Boolean(item.error),
          });
        }
        return out;
      }
      if (type === 'reasoning') {
        // 增量已经通过 item/reasoning/textDelta 实时发过；这里只在「没有增量」
        // 时才用整段兜底，否则同一段思考会出现两次。
        if (phase === 'completed' && !deltaItems.has(id)) {
          const summary = Array.isArray(item.summary) ? item.summary.join('\n') : '';
          const content = Array.isArray(item.content) ? item.content.join('\n') : '';
          const text = content || summary;
          if (text) out.push({ type: 'thinking', content: text, format: 'summary' });
        }
        return out;
      }
      if (type === 'plan' && phase === 'completed') {
        out.push({ type: 'capability', kind: 'plan', data: { text: String(item.text ?? '') } });
        return out;
      }
      return out;
    };

    wire.onNotification = (method, params) => {
      const evThread = typeof params.threadId === 'string' ? params.threadId : null;
      if (evThread && evThread !== threadId) return;
      if (!sink) return;

      switch (method) {
        case 'item/agentMessage/delta':
          if (typeof params.delta === 'string' && params.delta) {
            if (typeof params.itemId === 'string') deltaItems.add(params.itemId);
            sink({ type: 'text', content: params.delta });
          }
          return;
        case 'item/reasoning/summaryTextDelta':
          if (typeof params.delta === 'string' && params.delta) {
            if (typeof params.itemId === 'string') deltaItems.add(params.itemId);
            sink({ type: 'thinking', content: params.delta, format: 'summary' });
          }
          return;
        case 'item/reasoning/textDelta':
          if (typeof params.delta === 'string' && params.delta) {
            if (typeof params.itemId === 'string') deltaItems.add(params.itemId);
            sink({ type: 'thinking', content: params.delta });
          }
          return;
        case 'item/commandExecution/outputDelta':
          if (typeof params.delta === 'string' && params.delta) {
            if (typeof params.itemId === 'string') deltaItems.add(params.itemId);
            sink({ type: 'tool_output', toolId: String(params.itemId ?? ''), content: params.delta });
          }
          return;
        case 'item/started':
          for (const ev of itemEvents((params.item ?? {}) as Json, 'started')) sink?.(ev);
          return;
        case 'item/completed':
          for (const ev of itemEvents((params.item ?? {}) as Json, 'completed')) sink?.(ev);
          return;
        case 'turn/plan/updated':
          if (Array.isArray(params.plan)) {
            sink({
              type: 'capability',
              kind: 'plan',
              data: { steps: params.plan, explanation: params.explanation ?? null },
            });
          }
          return;
        case 'error': {
          // willRetry=true 是 Codex 自己在重试（例如限流），不是终态 —— 只记一条
          // 叙述，不把这一轮判死。终态错误由 turn/completed 的 status 决定。
          const err = (params.error ?? {}) as Json;
          const msg = String(err.message ?? 'Codex 报错');
          if (params.willRetry === true) {
            sink({ type: 'note', text: `Codex 正在重试：${msg}`, level: 'warn' });
            return;
          }
          errorEmitted = true;
          sink({ type: 'error', message: msg });
          return;
        }
        case 'turn/completed': {
          const turn = (params.turn ?? {}) as TurnDone;
          const status = String(turn.status ?? '');
          const usage = turn.usage ?? null;
          const tokens =
            usage && typeof usage.input_tokens === 'number'
              ? Number(usage.input_tokens) + Number(usage.output_tokens ?? 0)
              : undefined;
          if ((status === 'failed' || status === 'interrupted') && !errorEmitted) {
            const msg = turn.error?.message
              ? String(turn.error.message)
              : status === 'interrupted'
                ? '本轮被中断'
                : 'Codex 本轮失败';
            sink({ type: 'error', message: msg });
          } else if (!errorEmitted) {
            sink({
              type: 'done',
              durationMs: Date.now() - startedAt,
              ...(tokens ? { tokens } : {}),
            });
          }
          currentTurnId = null;
          sink = null;
          activeQueue?.close();
          return;
        }
        case 'warning':
        case 'configWarning':
        case 'deprecationNotice': {
          const msg = String((params as Json).message ?? '');
          if (msg) sink({ type: 'note', text: msg, level: 'warn' });
          return;
        }
        default:
          return;
      }
    };

    wire.onRequest = (id, method, params) => {
      // 只处理两种审批；其余（elicitation / dynamic tool / attestation）明确回错，
      // 不静默挂起 —— 静默挂起在 app-server 侧就是一个永久等不到答复的请求。
      const isCmd = method === 'item/commandExecution/requestApproval';
      const isFile = method === 'item/fileChange/requestApproval';
      if (!isCmd && !isFile) {
        wire.respondError(id, -32601, `未实现的方法：${method}`);
        return;
      }
      const toolName = isCmd ? 'shell' : 'apply_patch';
      const input: Record<string, unknown> = isCmd
        ? { command: params.command ?? null, cwd: params.cwd ?? null, reason: params.reason ?? null }
        : { changes: params.changes ?? null, reason: params.reason ?? null };

      // 场景白名单：不满足直接拒绝，不打扰用户。
      // `tools` 是「全部工具」这一档，命中它就等于不限制。
      const need: ScenarioTool = isCmd ? 'shell' : 'file';
      if (
        port.allowTools &&
        !port.allowTools.includes('tools') &&
        !port.allowTools.includes(need)
      ) {
        wire.respond(id, { decision: 'decline' });
        return;
      }

      if (!sink) {
        // 没有消费者就立刻拒绝，避免 app-server 侧永久挂起
        wire.respond(id, { decision: 'decline' });
        return;
      }
      const requestId = randomUUID();
      pendingPerms.set(requestId, { rpcId: id, toolName });
      sink({
        type: 'permission_request',
        requestId,
        toolUseId: typeof params.itemId === 'string' ? params.itemId : undefined,
        toolName,
        input,
        options: normalizePermissionOptions(CODEX_PERMISSION_OPTIONS),
      });
    };

    const session: PortSession = {
      async *send(input: PromptBlock[], signal: AbortSignal): AsyncIterable<AgentEvent> {
        const queue = new EventQueue();
        activeQueue = queue;
        sink = ev => queue.push(ev);
        errorEmitted = false;
        // 与其它端口同一份契约：先报 init（threadId 作为续接令牌）。
        // 上层靠它把令牌落进会话；Supervisor 靠它落进 runs.resume_token。
        queue.push({
          type: 'init',
          sessionId: ctx.sessionId,
          ...(ctx.model ? { model: ctx.model } : {}),
          resumeToken: threadId,
          source: 'native',
        });

        const onAbort = (): void => {
          // 协议级取消：turn/interrupt 让 Codex 自己停下并回 turn/completed。
          // 进程树兜底由 close()/ProcessHost 负责，这里不杀进程。
          if (currentTurnId) {
            void wire.request('turn/interrupt', { threadId, turnId: currentTurnId }).catch(() => {
              /* 进程可能已退出 */
            });
          }
          queue.push({ type: 'note', text: '已请求取消本轮', level: 'warn' });
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });

        try {
          const r = (await wire.request('turn/start', {
            threadId,
            input: port.toUserInput(input),
            ...(ctx.model ? { model: ctx.model } : {}),
            ...(ctx.reasoningEffort ? { effort: ctx.reasoningEffort } : {}),
          })) as Json;
          const turn = (r.turn ?? {}) as Json;
          currentTurnId = typeof turn.id === 'string' ? turn.id : null;
        } catch (err) {
          queue.push({ type: 'error', message: (err as Error).message });
          queue.close();
        }

        try {
          for await (const ev of queue) yield ev;
        } finally {
          signal.removeEventListener('abort', onAbort);
          sink = null;
          if (activeQueue === queue) activeQueue = null;
          // 没答完的审批：回 decline，避免 app-server 侧永久挂起
          for (const [, p] of pendingPerms) wire.respond(p.rpcId, { decision: 'decline' });
          pendingPerms.clear();
        }
      },

      respondPermission(requestId: string, decision: PermissionDecision): boolean {
        const pending = pendingPerms.get(requestId);
        if (!pending) return false;
        pendingPerms.delete(requestId);
        wire.respond(pending.rpcId, { decision: codexDecision(decision) });
        return true;
      },

      async cancel(): Promise<void> {
        if (!currentTurnId) return;
        try {
          await wire.request('turn/interrupt', { threadId, turnId: currentTurnId });
        } catch {
          /* 进程可能已退出 */
        }
        // 不在这里杀进程：cancel 是「这一轮别跑了」，进程留着还能跑下一轮。
      },

      resumeToken: () => threadId,

      async close(): Promise<void> {
        sink = null;
        activeQueue?.close();
        port.kill();
      },
    };

    return session;
  }

  /** 测试用：等子进程真的退出（产品路径不 await，避免 close 卡在等 exit 上） */
  waitForExit(): Promise<void> {
    return this.exitPromise;
  }

  private spawnViaBinary(
    providerKey?: string | null,
    model?: string | null
  ): ChildProcessWithoutNullStreams {
    const bin = this.binPath ?? bundledBinary();
    if (!bin) {
      throw new PortError('Codex 运行组件未就绪（找不到 codex 可执行文件）', false, 'not_installed');
    }
    const accountEnv = sdkAccountEnvFor(this.agentId);
    // 模型通道 / 设置页保存的 base_url 走启动参数（新版 Codex 只认 Responses 协议，
    // 且地址由配置键 openai_base_url 决定；旧的环境变量注入已失效）。
    // 只有本轮模型属于通道才给通道地址（否则自带模型会被指到通道地址）；
    // 本轮模型属于已写配置的通道时再补 `-c model_provider="opc-<id>"`：
    // config.toml 只写 provider 表、不写顶层键（见 channel-writers codex 分支注释）。
    const configArgs = [
      ...codexBaseUrlConfigArgs(savedBaseUrlFor(this.agentId, model)),
      ...codexModelProviderConfigArgs(providerKey),
    ];
    return spawn(bin, ['app-server', ...configArgs], {
      cwd: process.cwd(),
      // 统一走 agentChildEnv 出口：剔除本机 token / 别家 Key / CDP 等敏感变量，
      // 只注入该 Agent 自己的凭据、本轮模型所属通道变量与 SDK 账号变量。
      env: agentSpawnEnv(this.agentId, accountEnv, model),
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  private kill(): void {
    const child = this.child;
    if (!child || child.killed) return;
    const pid = child.pid;
    if (typeof pid === 'number') killProcessTree(pid);
    try {
      child.kill();
    } catch {
      /* 已经退出 */
    }
  }

  /**
   * PromptBlock → app-server 的 `UserInput`。**按实际能力降级**，不假装支持：
   * 图片没有 base64 通道（只有 url / path），资源没有对应类型。
   */
  private toUserInput(blocks: PromptBlock[]): unknown[] {
    const out: unknown[] = [];
    for (const b of blocks) {
      if (b.type === 'text') {
        out.push({ type: 'text', text: b.text, text_elements: [] });
      } else if (b.type === 'image') {
        out.push({
          type: 'text',
          text: '[图片已省略：Codex app-server 只接受 url / 本地路径，不接受内联图片数据]',
          text_elements: [],
        });
      } else {
        out.push({ type: 'text', text: `[资源已省略：${b.uri}]`, text_elements: [] });
      }
    }
    return out;
  }
}

/**
 * 极简事件队列：`send()` 是「协议回调推事件、迭代器拉事件」的桥。
 * 不用 AsyncQueue 是为了让 close 语义完全在这里（close 之后 push 一律丢弃）。
 */
class EventQueue implements AsyncIterable<AgentEvent> {
  private readonly items: AgentEvent[] = [];
  private waiter: (() => void) | null = null;
  private closed = false;

  push(ev: AgentEvent): void {
    if (this.closed) return;
    this.items.push(ev);
    this.wake();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.wake();
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    for (;;) {
      if (this.items.length) {
        yield this.items.shift()!;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>(resolve => {
        this.waiter = resolve;
      });
    }
  }
}
