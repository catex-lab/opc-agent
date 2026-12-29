/**
 * 重做 P3：SDK 通道（WorkBuddy / Claude）的新执行层端口。
 *
 * ## 与旧适配器（`agents/adapters/sdk.ts` / `claude-sdk.ts`）的分工
 *
 * 旧适配器把「会话池 + 首字护栏 + 审批 5 分钟超时 + turnRecovery + 预热」
 * 和执行本身搅在一处。端口**只留翻译**：
 *   · 复用纯映射器 `mapSdkMessage` / `mapClaudeSdkMessage` / `createCanUseToolBridge`；
 *   · 复用原生提示装配（`withMemoryContext` → `withExtensionsContext` →
 *     `withAnswerLanguage` → `{append}` / `{preset, append}`）——只追加，不替换；
 *   · 不写任何 setTimeout / setInterval：活性只由 RunSupervisor 按空闲判断，
 *     审批期间暂停计时。审批桥传 `expiresInMs: 0`，UI 显示「无超时」。
 *
 * ## 会话形态差异
 *
 * WorkBuddy 的 `unstable_v2_*Session` 是**有状态会话**：open() 建会话，
 * send() 每轮 `send(prompt)` + `stream()`；resumeToken 就是 `sessionId`。
 * Claude 的 `query()` 是**按轮次调用**：options 里带 `resume`，新 session id
 * 从 `system/init` 消息里读；没有会话对象可复用，close() 只是断引用。
 *
 * ## 删除项（相对 v1）
 *
 * `FirstTokenGuard` / `firstTokenGuardStream` / `turnRecovery` 的 SDK 分支 /
 * `PERMISSION_TIMEOUT`（5 分钟）/ `PendingReplies` 的审批定时器。
 * 这些在 v1 路径上仍保留给 P5 之前的落回，但新端口一行都不用。
 */
// P6：首内容等待提示（只提示、不判死）。v2 不再按首字判死，模型迟迟不返回时
// 界面会长时间空白，这条灰条负责解释「还在等」。
import { armWaitNote } from '../../agents/waitNote.js';
import { sdkAccountEnvFor } from '../../sdk-accounts.js';
import { ENGINE_STARTUP_STALL_MS, FIRST_CONTENT_NOTE_MS } from '../../../shared/timing.js';
import type {
  CanUseTool,
  SdkSession,
} from '@tencent-ai/agent-sdk';
import { unstable_v2_createSession, unstable_v2_resumeSession } from '@tencent-ai/agent-sdk';
import type { AgentDefinition } from '../../agents/definitions.js';
import type { AgentEvent, PermissionDecision, SendContext } from '../../agents/types.js';
import { PendingReplies } from '../../agents/channel.js';
import { asAppendPrompt, mapSdkMessage, cliOverride, type TurnState } from '../../agents/adapters/sdk.js';
import { agentSdkEnv, agentSpawnEnv, officialSdkEndpointFor } from '../../agent-credentials.js';
import {
  mapClaudeSdkMessage,
  loadSdk as loadClaudeSdk,
} from '../../agents/adapters/claude-sdk.js';
import { createCanUseToolBridge } from '../../agents/adapters/sdkApproval.js';
import { createStreamTextState } from '../../agents/adapters/streamText.js';
import { withMemoryContext } from '../../memory.js';
import { withAnswerLanguage } from '../../answer-language.js';
import { withExtensionsContext } from '../../extensions/inject.js';
import { expandHome, resolveSdkRuntime, scrubChannelEndpointFromWorkbuddySettings } from '../../agents/sdkRuntime.js';
import { channelBaseUrlFor, isKnownChannelBaseUrl } from '../../model-channels.js';
import { applyWorkbuddyProfile } from '../../agents/wbProductProfile.js';
import { kbMcpServerSpec, KB_MCP_SERVER_NAME } from '../../kb/tool.js';
import { SDK_PERMISSION_OPTIONS, type PermissionOption } from '../../../shared/permissions.js';
import {
  PortError,
  type AgentPort,
  type OpenContext,
  type PortCapabilities,
  type PortSession,
  type PromptBlock,
} from '../types.js';

// ── 共用小件 ────────────────────────────────────────────────────────────────

/** 把 OpenContext 补成适配器纯函数需要的 SendContext（不引入任何计时） */
function sendCtx(ctx: OpenContext, prompt: string): SendContext {
  return {
    sessionId: ctx.sessionId,
    prompt,
    systemPrompt: ctx.systemAppend,
    cwd: ctx.cwd,
    memoryCwd: ctx.memoryCwd,
    model: ctx.model,
    reasoningEffort: ctx.reasoningEffort,
    resumeToken: ctx.resumeToken,
    permissionMode: ctx.permissionMode,
    allowedTools: ctx.allowedTools,
    answerLanguage: ctx.answerLanguage,
    signal: ctx.signal,
  };
}

function promptText(blocks: PromptBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === 'text') parts.push(b.text);
    else if (b.type === 'image') parts.push('[图片已省略：SDK 端口只接受文本提示块]');
    else parts.push(`[资源已省略：${b.uri}]`);
  }
  return parts.join('\n');
}

/** 极简事件队列：close 之后 push 一律丢弃 */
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

/** `createCanUseToolBridge` 只需要 push；给它一个最小结构，避免引入 AsyncQueue 的计时语义 */
const asSink = (q: EventQueue) => ({ push: (ev: AgentEvent) => q.push(ev) }) as never;

/** 每条 send 一套答复槽：0 = 不装定时器，答复只由前端 POST 或收尾兑现 */
function makeBridgeDeps(
  q: EventQueue,
  replies: PendingReplies<PermissionDecision>,
  ctx: SendContext,
  def: AgentDefinition,
  options: readonly PermissionOption[] = SDK_PERMISSION_OPTIONS
) {
  return {
    queue: asSink(q),
    replies,
    memory: { allow: new Set<string>(), deny: new Set<string>() },
    ctx,
    sessionId: ctx.sessionId,
    agentId: def.descriptor.id,
    options,
    expiresInMs: 0,
  };
}

// ── WorkBuddy / 腾讯 SDK ────────────────────────────────────────────────────

export interface WorkbuddyPortOptions {
  /** 测试接缝：替换 SDK 会话工厂（闸门用假会话，不发真实请求） */
  sessionFactory?: (options: Record<string, unknown>, resumeFrom: string | null) => SdkSession;
}

export class WorkbuddySdkPort implements AgentPort {
  readonly agentId: string;
  /**
   * 启动卡死看门狗（Supervisor 读这个字段）：WorkBuddy CLI 偶发在启动期卡死 ——
   * `[AuthRefresh] started` / `[PluginRuntime] refresh started (startup)` 之后再无完成日志
   * （认证刷新与产品配置刷新互相等待、全程无超时，2026-12-22 实测），整轮零事件直到
   * 15 分钟空闲窗口。正常启动 8–16 秒就有首个实质事件，所以 45 秒无实质事件就换新进程
   * 按原续接令牌重来（可重试错误，走 Supervisor 既有退避）。
   */
  readonly startupStallMs = ENGINE_STARTUP_STALL_MS;
  private readonly def: AgentDefinition;
  private readonly sessionFactory: NonNullable<WorkbuddyPortOptions['sessionFactory']>;

  constructor(def: AgentDefinition, opts: WorkbuddyPortOptions = {}) {
    this.agentId = def.descriptor.id;
    this.def = def;
    this.sessionFactory =
      opts.sessionFactory ??
      ((options, resumeFrom) =>
        resumeFrom
          ? unstable_v2_resumeSession(resumeFrom, options as never)
          : unstable_v2_createSession(options as never));
  }

  capabilities(): PortCapabilities {
    return {
      loadSession: true,
      images: false,
      resources: false,
      // P0-B1：`{ append }` 是原生追加通道
      appendSystemPrompt: true,
      approval: 'interactive',
      mcp: true,
    };
  }

  async open(ctx: OpenContext): Promise<PortSession> {
    // 答复槽属于**会话**，不属于某一轮：respondPermission 是 session 上的方法，
    // 放在 send() 里会让前端的答复永远找不到对象。
    const replies = new PendingReplies<PermissionDecision>();
    // 模型通道的 endpoint / Key 只在「本轮模型属于通道」时生效；自带模型回落登录配置。
    const wbSpec = applyWorkbuddyProfile(this.def.sdk, this.agentId);
    // 自带模型回落登录态前：清掉 WorkBuddy CLI 上次跑通道时写进 settings.json 的
    // 通道 enterpriseEndpoint（否则认证初始化按通道域读 token，官方登录态恢复被跳过）。
    if (!channelBaseUrlFor(this.agentId, ctx.model) && wbSpec?.configDir) {
      const removed = scrubChannelEndpointFromWorkbuddySettings(expandHome(wbSpec.configDir), isKnownChannelBaseUrl);
      if (removed) console.log(`[WorkBuddy] 已清理 settings.json 里残留的通道 enterpriseEndpoint（${removed}）`);
    }
    const runtime = resolveSdkRuntime(wbSpec, {
      // 自带模型绝不把「登录配置」里误存的通道地址当官方 endpoint 注入，
      // 否则 CLI initialize 会把它写回 settings.json 并切到 selfhosted 认证。
      endpointOverride: officialSdkEndpointFor(this.agentId, ctx.model),
    });
    const accountEnv = sdkAccountEnvFor(this.agentId);
    const options: Record<string, unknown> = {
      ...runtime,
      // 腾讯 SDK 会自己合并 process.env：传覆盖层（敏感变量置 undefined 抹掉 + 该 Agent 凭据）
      env: agentSdkEnv(this.agentId, { ...runtime.env, ...accountEnv }, ctx.model),
      cwd: ctx.cwd || process.cwd(),
      model: ctx.model,
      includePartialMessages: true,
      systemPrompt: asAppendPrompt(
        withAnswerLanguage(
          withExtensionsContext(withMemoryContext(ctx.systemAppend || '', ctx.memoryCwd), this.agentId),
          ctx.answerLanguage
        )
      ),
      permissionMode: ctx.permissionMode || 'default',
      mcpServers: {
        [KB_MCP_SERVER_NAME]: kbMcpServerSpec(ctx.sessionId, this.agentId),
      },
      // fail-closed：每轮 send 前会被本轮 canUseTool 覆盖
      canUseTool: (async () => ({ behavior: 'deny', message: '权限处理器未就绪' })) as CanUseTool,
      // 验证/CI 注入桩 CLI（OPC_CODEBUDDY_CLI → pathToCodebuddyCode）。
      // v1 适配器一直有这一行；v2 漏了它，闸门的 SDK 会话会回落到 SDK 内置
      // 真实 CLI（冷启动 30s+、走真网络），桩的确定性协议完全没参与 ——
      // A122 停止链路 7 条红全是这个错位的表象。生产环境该变量不存在，不注入。
      ...(cliOverride() ? { pathToCodebuddyCode: cliOverride() } : {}),
    };

    let session: SdkSession;
    let token = ctx.resumeToken || null;
    try {
      session = this.sessionFactory(options, token);
    } catch {
      // 续接构造失败就新建 —— 丢上下文也比不可用强
      token = null;
      session = this.sessionFactory(options, null);
    }

    const port = this;
    return {
      async *send(input: PromptBlock[], signal: AbortSignal): AsyncIterable<AgentEvent> {
        const q = new EventQueue();
        // P6：只提示、不判死。v2 的活性判断只归 Supervisor 的空闲窗口，
        // 但模型迟迟不返回时界面会长时间空白 —— 这条灰条负责解释「还在等」。
        const waitNote = armWaitNote(
          ev => q.push(ev),
          `${port.def.descriptor.name} 还没有返回任何内容，仍在等待（免费模型可能排队；最长等到 15 分钟空闲窗口）…`,
          FIRST_CONTENT_NOTE_MS
        );
        const local = sendCtx(ctx, promptText(input));
        const canUseTool = createCanUseToolBridge(
          makeBridgeDeps(q, replies, local, port.def)
        ) as CanUseTool;
        session.setCanUseTool(canUseTool);

        q.push({
          type: 'init',
          sessionId: ctx.sessionId,
          model: ctx.model,
          resumeToken: session.sessionId,
          source: 'native',
        });

        const onAbort = (): void => {
          void session
            .interrupt()
            .catch(() => {
              /* 会话可能已退出；失败时 supervisor 的 cancel()/close() 兜底 */
            });
          replies.clear(ctx.sessionId);
          q.push({ type: 'note', text: '已请求取消本轮', level: 'warn' });
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });

        const st: TurnState = { currentToolId: null, openTools: [], started: Date.now() };
        // 同 WorkBuddy：吞掉映射器重复的 init，但若拿到了新的续接令牌必须转发，
        // 否则首轮不会把 sessionId 落库、下一轮无法续接。
        const sink = (ev: AgentEvent): void => {
          if (ev.type === 'init') {
            if (ev.resumeToken && ev.resumeToken !== token) {
              token = ev.resumeToken;
              q.push({ type: 'init', sessionId: ctx.sessionId, resumeToken: ev.resumeToken });
            }
            return;
          }
          // P6：首个可渲染内容到达 → 撤掉等待提示（一次性）
          if (ev.type === 'text' || ev.type === 'thinking' || ev.type === 'tool') waitNote.markContent();
          q.push(ev);
        };
        const mappedSink = { push: sink } as never;
        let finished: 'result' | 'error' | null = null;
        void (async () => {
          try {
            await session.send(local.prompt);
            const iterator = (session.stream() as AsyncIterable<unknown>)[Symbol.asyncIterator]();
            for (;;) {
              if (signal.aborted) break;
              const step = await iterator.next();
              if (step.done) break;
              const m = step.value as Record<string, unknown>;
              const outcome = mapSdkMessage(m, local, mappedSink, st);
              if (outcome === 'result') {
                finished = 'result';
                break;
              }
              if (outcome === 'error') {
                finished = 'error';
                break;
              }
            }
            if (finished === null && !signal.aborted) {
              q.push({ type: 'error', message: 'SDK 会话提前结束，本轮未返回结果' });
            }
          } catch (err) {
            if (!signal.aborted) q.push({ type: 'error', message: (err as Error).message || String(err) });
          } finally {
            waitNote.dispose();
            replies.clear(ctx.sessionId);
            q.close();
          }
        })();

        try {
          for await (const ev of q) yield ev;
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      },

      respondPermission(requestId: string, decision: PermissionDecision): boolean {
        return replies.settle(requestId, decision);
      },

      async cancel(): Promise<void> {
        try {
          await session.interrupt();
        } catch {
          /* 会话可能已退出 */
        }
      },

      resumeToken: () => token ?? session.sessionId,

      async close(): Promise<void> {
        try {
          await session.close();
        } catch {
          /* 会话可能已退出 */
        }
      },
    };
  }
}

// ── Claude SDK ──────────────────────────────────────────────────────────────

export interface ClaudePortOptions {
  /** 测试接缝：替换 `sdk.query()`（闸门用假消息流） */
  queryFactory?: (options: Record<string, unknown>) => AsyncIterable<Record<string, unknown>>;
}

export class ClaudeSdkPort implements AgentPort {
  readonly agentId: string;
  private readonly def: AgentDefinition;
  private readonly queryFactory: NonNullable<ClaudePortOptions['queryFactory']>;

  constructor(def: AgentDefinition, opts: ClaudePortOptions = {}) {
    this.agentId = def.descriptor.id;
    this.def = def;
    this.queryFactory =
      opts.queryFactory ??
      (options => {
        // 动态 import 的解析规则与适配器完全一致（打包态不能静态 import）
        const sdk = loadClaudeSdk();
        return {
          async *[Symbol.asyncIterator]() {
            const mod = await sdk;
            const stream = mod.query(options as never) as AsyncIterable<Record<string, unknown>>;
            for await (const msg of stream) yield msg;
          },
        };
      });
  }

  capabilities(): PortCapabilities {
    return {
      loadSession: true,
      images: false,
      resources: false,
      // Claude 原生支持 `{ preset, append }`
      appendSystemPrompt: true,
      approval: 'interactive',
      mcp: true,
    };
  }

  async open(ctx: OpenContext): Promise<PortSession> {
    const port = this;
    let token: string | null = ctx.resumeToken || null;
    let closed = false;
    const replies = new PendingReplies<PermissionDecision>();
    /** 当前轮的控制器：cancel() 必须能停住正在跑的 query，光靠 signal 不够 */
    let currentAc: AbortController | null = null;

    return {
      async *send(input: PromptBlock[], signal: AbortSignal): AsyncIterable<AgentEvent> {
        if (closed) throw new PortError('Claude 端口已关闭', false);
        const q = new EventQueue();
        // P6：同 WorkBuddy —— 只提示、不判死。
        const waitNote = armWaitNote(
          ev => q.push(ev),
          `${port.def.descriptor.name} 还没有返回任何内容，仍在等待（最长等到 15 分钟空闲窗口）…`,
          FIRST_CONTENT_NOTE_MS
        );
        const local = sendCtx(ctx, promptText(input));
        const ac = new AbortController();
        currentAc = ac;
        const canUseTool = createCanUseToolBridge(
          makeBridgeDeps(q, replies, local, port.def)
        ) as CanUseTool;

        const extraPrompt = withAnswerLanguage(
          withExtensionsContext(withMemoryContext(ctx.systemAppend || '', ctx.memoryCwd), port.agentId),
          ctx.answerLanguage
        );
        const accountEnv = sdkAccountEnvFor(port.agentId);
        const options: Record<string, unknown> = {
          cwd: ctx.cwd || process.cwd(),
          prompt: local.prompt,
          // Claude SDK 的 options.env 是**整份替换**（不传才回落 {...process.env}）：
          // 必须传净化后的完整 env，否则本机 token 与别家 Key 会随宿主环境漏进 CLI。
          env: agentSpawnEnv(port.agentId, accountEnv, ctx.model),
          ...(ctx.model ? { model: ctx.model } : {}),
          ...(token ? { resume: token } : {}),
          abortController: ac,
          canUseTool,
          includePartialMessages: true,
          mcpServers: {
            [KB_MCP_SERVER_NAME]: kbMcpServerSpec(ctx.sessionId, port.agentId),
          },
          systemPrompt: extraPrompt
            ? { type: 'preset', preset: 'claude_code', append: extraPrompt }
            : { type: 'preset', preset: 'claude_code' },
        };

        q.push({
          type: 'init',
          sessionId: ctx.sessionId,
          model: ctx.model,
          resumeToken: token,
          source: 'native',
        });

        const onAbort = (): void => {
          ac.abort();
          replies.clear(ctx.sessionId);
          q.push({ type: 'note', text: '已请求取消本轮', level: 'warn' });
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });

        const stream = createStreamTextState();
        const started = Date.now();
        // 同 WorkBuddy：吞掉映射器重复的 init，但若拿到了新的续接令牌必须转发，
        // 否则首轮不会把 sessionId 落库、下一轮无法续接。
        const sink = (ev: AgentEvent): void => {
          if (ev.type === 'init') {
            if (ev.resumeToken && ev.resumeToken !== token) {
              token = ev.resumeToken;
              q.push({ type: 'init', sessionId: ctx.sessionId, resumeToken: ev.resumeToken });
            }
            return;
          }
          // P6：首个可渲染内容到达 → 撤掉等待提示（一次性）
          if (ev.type === 'text' || ev.type === 'thinking' || ev.type === 'tool') waitNote.markContent();
          q.push(ev);
        };
        const mappedSink = { push: sink } as never;
        let finished = false;
        void (async () => {
          try {
            for await (const msg of port.queryFactory(options)) {
              if (signal.aborted) break;
              const outcome = mapClaudeSdkMessage(msg as never, local, mappedSink, stream);
              if (outcome === 'result') {
                finished = true;
                break;
              }
            }
            // v1 的 claude-sdk.ts 是循环结束再补 done，映射器本身不发。
            // 漏掉这条，Supervisor 永远收不到终态（只能等空闲窗口），
            // 前端那句回答也会一直显示「正在处理」。
            if (finished && !signal.aborted) {
              q.push({ type: 'done', durationMs: Date.now() - started });
            }
          } catch (err) {
            if (!signal.aborted) q.push({ type: 'error', message: (err as Error).message || String(err) });
          } finally {
            waitNote.dispose();
            replies.clear(ctx.sessionId);
            q.close();
          }
        })();

        try {
          for await (const ev of q) yield ev;
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      },

      respondPermission(requestId: string, decision: PermissionDecision): boolean {
        return replies.settle(requestId, decision);
      },

      async cancel(): Promise<void> {
        // query() 的中断走 options.abortController；不 abort 就会留下孤儿 CLI 进程
        currentAc?.abort();
        replies.clear(ctx.sessionId);
      },

      resumeToken: () => token,

      async close(): Promise<void> {
        closed = true;
      },
    };
  }
}
