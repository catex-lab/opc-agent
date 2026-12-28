/**
 * 重做 P2：AcpPort —— ACP 通道（Hermes / DSH / 任何说 ACP 的 Agent）的新执行层端口。
 *
 * 与 `agents/adapters/acp.ts` 的关系：**只复用协议翻译与定位规则**，不复用它的
 * 连接层。三条硬差异（重做方案 §3）：
 *
 *   1. **零计时器**。整个文件没有 setTimeout / setInterval —— 这是闸门静态检查的
 *      对象。原来那套「90 秒请求超时 + 活动续期 + 30 分钟硬上限」全部删除：
 *      活性判断只在 RunSupervisor 一处（只按空闲、审批暂停、默认无总时长）。
 *      所以 `request()` 永不超时；卡死由 Supervisor 的空闲窗口发现并 abort。
 *   2. **生命周期与连接无关**。这里不订阅任何 HTTP 请求，也没有「断线宽限」。
 *      run 活多久只由 Supervisor 决定。
 *   3. **原生优先**。系统追加内容（人设/记忆/语言）在**建会话那一轮**拼进首轮
 *      提示，且只拼一次；接回已有会话（session/load）时不再重复注入 ——
 *      ACP 没有「追加系统提示」通道，重复拼就是每轮污染上下文。
 *
 * 续接：`resumeToken` 就是 ACP 的 sessionId，落库在 runs.resume_token。
 * Agent 在 initialize 里声明 `agentCapabilities.loadSession` 时才用
 * `session/load` 接回；没声明就退回 `session/new`（宁可从零开始，也不假装接上了）。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AgentEvent, PermissionDecision } from '../../agents/types.js';
import type { AgentDefinition } from '../../agents/definitions.js';
import { acpSpawnSpec, extractAcpModels, formatAcpError, mapUpdate, selectAcpOption, verifyAcpConfigOptionResult } from '../../agents/adapters/acp.js';
import { findAcpModeConfigOption, findAcpModelConfigOption, pickAcpModeValue, pickAcpModelOptionValue, type AcpConfigOptionLike } from '../../../shared/model-route.js';
import { flavorFor, type AcpFlavor, type Json } from '../../agents/adapters/acp-flavors.js';
import { decideAcpToolAccess } from '../../agents/toolPolicy.js';
import { hasAgentGrant } from '../../permission-grants.js';
import { kbMcpServerSpec, KB_MCP_SERVER_NAME } from '../../kb/tool.js';
import { killProcessTree } from '../../agents/probe.js';
import { modelRoutesForAgent } from '../../modelRoutes.js';
import { hasCredentialRef } from '../../credential-ref.js';
import {
  applyModelRoute,
  resolveModelRoute,
} from '../../model-route-resolution.js';
import { normalizePermissionOptions, type PermissionOption } from '../../../shared/permissions.js';
import { parseAcpSessionCapabilities, sessionAdditionalDirectories, type AcpSessionAdminCaps } from '../../../shared/acp-session-admin.js';
import type { ScenarioTool } from '../../../shared/scenarios.js';
import { PortError, type AgentPort, type OpenContext, type PortCapabilities, type PortSession, type PromptBlock } from '../types.js';

// ── 换行分隔 JSON-RPC 2.0（无计时器）────────────────────────────────────────

interface WirePending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  method: string;
}

class AcpWire {
  private nextId = 1;
  private readonly pending = new Map<number, WirePending>();
  private buf = '';
  private stderrBuf = '';
  private closed = false;

  onNotification: ((msg: Json) => void) | null = null;
  onRequest: ((msg: Json) => void) | null = null;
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
        tail ? `ACP 进程已退出（code=${code}）：\n${tail}` : `ACP 进程已退出（code=${code}）`,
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
    if (this.closed) return Promise.reject(new PortError('ACP 进程未运行', false, 'binary_broken'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Json): void {
    if (!this.closed) this.write({ jsonrpc: '2.0', method, params });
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
    if (typeof msg.id === 'number' && ('result' in msg || 'error' in msg)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        p.reject(new PortError(formatAcpError(msg.error), false));
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    if (msg.method && msg.id !== undefined) {
      this.onRequest?.(msg);
      return;
    }
    if (msg.method) this.onNotification?.(msg);
  }

  private write(obj: unknown): void {
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
    } catch {
      /* 进程已死，忽略 */
    }
  }
}

// ── 端口 ────────────────────────────────────────────────────────────────────

/** initialize 里我们真正用到的部分（其余原样忽略，不猜语义）。 */
interface AgentCaps {
  loadSession: boolean;
  image: boolean;
  embeddedContext: boolean;
  /**
   * B4：会话管理六项（list / resume / close / delete / fork /
   * additionalDirectories）。用 `shared/acp-session-admin.ts` 的同一份解析，
   * 不在这里另写一套判据 —— 能力面板与端口必须对同一份 initialize 说同样的话。
   */
  session: AcpSessionAdminCaps;
}

export interface AcpPortOptions {
  /** 覆盖 flavor（默认按 agentId 分派，与适配器同一张表） */
  flavor?: AcpFlavor;
  /** 场景工具白名单：不满足的权限请求直接拒绝，不打扰用户 */
  allowTools?: ScenarioTool[];
  /**
   * 测试接缝：自定义子进程（闸门用假 ACP 服务端）。
   * 产品路径不传，走 `acpSpawnSpec()` 的定位与启动规则。
   */
  spawnChild?: () => ChildProcessWithoutNullStreams;
}

export class AcpPort implements AgentPort {
  readonly agentId: string;
  private readonly def: AgentDefinition;
  private readonly flavor: AcpFlavor;
  private readonly allowTools: ScenarioTool[] | undefined;
  private readonly spawnChild: (() => ChildProcessWithoutNullStreams) | undefined;

  private child: ChildProcessWithoutNullStreams | null = null;
  private agentCaps: AgentCaps | null = null;
  /**
   * B3：ACP `mode` 配置项（kimi 实测 `{id:'mode', category:'mode'}`）。
   * 没有这一项的 Agent（hermes / DSH）保持 null，一个参数都不发 —— 与 v1
   * `adapters/acp.ts` 同一口径，两个端口不能对同一份协议有两种说法。
   */
  private modeConfig: AcpConfigOptionLike | null = null;
  /**
   * 会话 `model` 配置项（session/new / session/load 回来时记下）。
   * 各家 ACP 的 configOption 取值方言不同（DSH=JSON 数组、Kimi=斜杠串），
   * 下发模型路由前拿它反查「对方自己认的值」，见 pickAcpModelOptionValue。
   */
  private modelConfig: AcpConfigOptionLike | null = null;

  /** 子进程退出（测试断言「进程树清理干净」用；产品不 await 它） */
  exitPromise: Promise<void> = Promise.resolve();

  constructor(def: AgentDefinition, opts: AcpPortOptions = {}) {
    this.def = def;
    this.agentId = def.descriptor.id;
    this.flavor = opts.flavor ?? flavorFor(def.descriptor.id);
    this.allowTools = opts.allowTools;
    this.spawnChild = opts.spawnChild;
  }

  /**
   * 能力声明。**只报拿得到证据的**：initialize 之前一律 false，
   * 握手之后再按 agentCapabilities 的真实值回答。
   */
  capabilities(): PortCapabilities {
    return {
      loadSession: this.agentCaps?.loadSession ?? false,
      images: this.agentCaps?.image ?? false,
      resources: this.agentCaps?.embeddedContext ?? false,
      // ACP 协议没有「追加系统提示」通道，只能拼进首轮提示
      appendSystemPrompt: false,
      approval: 'interactive',
      mcp: true,
    };
  }

  async open(ctx: OpenContext): Promise<PortSession> {
    // ACP 进程的工作目录 = 会话 cwd（与 session/new 的 cwd 同一份）：
    // mimo-code 把进程启动目录当服务根目录，session/new 的 cwd 不在其内会回
    // `directory_not_allowed`（OPC 侧只看到 -32603 Internal error）；进程按会话目录
    // 启动后两边一致。其它 ACP 实现不依赖进程 cwd，按会话目录启动无副作用。
    const cwd = ctx.cwd || process.cwd();
    const child = this.spawnChild ? this.spawnChild() : this.spawnViaDefinition(cwd, ctx.model);
    this.child = child;
    this.exitPromise = new Promise<void>(resolve => {
      child.once('exit', () => resolve());
    });
    const wire = new AcpWire(child);

    // 握手中止：Supervisor 判空闲到点会 abort。没有这条，abort 只让引擎不再等，
    // 卡住的进程会留在这儿（下次 open 又拉起一个，进程越堆越多）。
    const onHandshakeAbort = (): void => this.kill();
    if (ctx.signal) {
      if (ctx.signal.aborted) this.kill();
      else ctx.signal.addEventListener('abort', onHandshakeAbort, { once: true });
    }
    let sessionId: string | null = null;
    let resumed = false;
    try {
      // 握手：没有任何超时。挂死由 Supervisor 的空闲窗口发现（open 阶段同样计时）。
      const init = (await wire.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'opc-agent', version: '2' },
      })) as Json;

      const caps = (init?.agentCapabilities ?? {}) as Json;
      const promptCaps = (caps.promptCapabilities ?? {}) as Json;
      /* B4：六项会话管理能力走共享解析。`session` 这一份同时被端口
         （决定发不发 additionalDirectories）和 HTTP 侧的能力面板使用。 */
      const sessionCaps = parseAcpSessionCapabilities(init);
      this.agentCaps = {
        loadSession: caps.loadSession === true,
        image: promptCaps.image === true,
        embeddedContext: promptCaps.embeddedContext === true,
        session: sessionCaps,
      };

      const mcpServers = this.mcpServersFor(ctx.sessionId);
      const extraDirs = this.additionalDirectoriesFor(ctx);
      /* ACP 现场发现的路由（configOptions）——v1 在 session/new 响应里抽这份
         事实供归属闸用；端口同样要收，否则用户选了现场发现的 provider 路由会
         被「不在台账」误拒。续接（session/load）与新建（session/new）都会带。 */
      const discoveredRoutes: import('../../../shared/model-route.js').ModelRoute[] = [];

      // 续接：只有 Agent 自己声明支持 loadSession 才试；失败退回新建会话
      // （宁可从零开始，也不假装接上了 —— 假装接上的后果是模型"失忆"却没人知道）。
      if (ctx.resumeToken && this.agentCaps.loadSession) {
        try {
          const loaded = (await wire.request('session/load', { sessionId: ctx.resumeToken, cwd, mcpServers, ...(extraDirs.length ? { additionalDirectories: extraDirs } : {}) })) as Json;
          /* session/load 的回包同样可能带 configOptions（Kimi 实测与 session/new
             同形）。接回会话时不走 session/new，不从这儿取就拿不到对方的模型取值
             方言，模型路由会退回通用编码而在 Kimi 上 -32603。 */
          const loadedOptions = (loaded?.configOptions ?? loaded?.configurationOptions) as
            | readonly AcpConfigOptionLike[]
            | null
            | undefined;
          this.modeConfig = findAcpModeConfigOption(loadedOptions) ?? this.modeConfig;
          this.modelConfig = findAcpModelConfigOption(loadedOptions) ?? this.modelConfig;
          /* 续接路径没有 session/new，路由的「归属」事实只能从 load 回包里取；
             不补这一句，接回会话后任何带 provider 的路由都会被归属闸判成
             「没有这条模型路由」而整轮失败。 */
          discoveredRoutes.push(...extractAcpModels(loaded, this.flavor).routes);
          sessionId = ctx.resumeToken;
          resumed = true;
        } catch {
          sessionId = null;
        }
      }
      if (!sessionId) {
        const created = (await wire.request('session/new', { cwd, mcpServers, ...(extraDirs.length ? { additionalDirectories: extraDirs } : {}) })) as Json;
        sessionId = String(created?.sessionId ?? '');
        if (!sessionId) throw new PortError('ACP session/new 没有返回 sessionId', false);
        discoveredRoutes.push(...extractAcpModels(created, this.flavor).routes);
        const createdOptions = (created?.configOptions ?? created?.configurationOptions) as
          | readonly AcpConfigOptionLike[]
          | null
          | undefined;
        /* B3：会话级 `mode` 配置项（kimi 实测）。记住它，本轮就能按
           permissionMode 下发；没有这一项的 Agent 保持 null。 */
        this.modeConfig = findAcpModeConfigOption(createdOptions) ?? this.modeConfig;
        /* 模型配置项也留着：下发模型路由前要按它列出的取值反查方言
           （DSH=JSON 数组、Kimi=斜杠串 provider/model）。 */
        this.modelConfig = findAcpModelConfigOption(createdOptions) ?? this.modelConfig;
      }

      /* B3：权限模式下发。只在值真的变了时发；失败直接抛 —— 权限档是安全
         承诺，静默降级等于给用户一个假的「只读」。 */
      const desiredMode = pickAcpModeValue(this.modeConfig, ctx.permissionMode);
      if (desiredMode) {
        const modeConfigId = String(this.modeConfig?.id ?? 'mode');
        if (String(this.modeConfig?.currentValue ?? '') !== desiredMode) {
          const modeResult = (await wire.request('session/set_config_option', {
            sessionId,
            configId: modeConfigId,
            value: desiredMode,
          })) as Json;
          const verdict = verifyAcpConfigOptionResult(modeResult, modeConfigId, desiredMode);
          if (verdict.error) throw new PortError(`切换权限模式失败：${verdict.error}`, false);
          this.modeConfig = { ...(this.modeConfig ?? {}), currentValue: desiredMode };
        }
      }

      // 带 provider 的模型路由：session/new 之后显式下发（DSH 实测认
      // session/set_config_option）。与 v1 acp.ts 同一套三道闸：归属、方言、
      // 凭据；任一不过就报错而非静默用默认模型回「成功」。裸模型名不进这里，
      // 继续交给 Agent 自己决定（Hermes 既有行为不变）。
      if (ctx.modelRoute?.providerId) {
        const resolved = resolveModelRoute(ctx.modelRoute, {
          agentId: this.agentId,
          availableRoutes: [
            ...discoveredRoutes,
            ...modelRoutesForAgent(this.agentId),
          ],
          supportedDialects: ['acp-config'],
          credentialAvailable: hasCredentialRef,
        });
        if (!resolved.ok) {
          throw new PortError(`模型路由未生效：${resolved.message}`, false);
        }
        const application = applyModelRoute(resolved.route, 'acp-config');
        if (application.dialect !== 'acp-config') {
          throw new PortError(`模型路由方言错误：${application.dialect}`, false);
        }
        /* 各家 configOption 的取值方言不同（DSH=JSON 数组、Kimi=斜杠串
           provider/model）：优先用 session/new 里对方自己列出的那个值，没列
           才回退通用编码。传错值 Kimi 会回 -32603「Model ... is not
           configured in config.toml」。 */
        const optionValue = pickAcpModelOptionValue(this.modelConfig, resolved.route);
        await wire.request(application.method, {
          sessionId,
          ...application.params,
          ...(optionValue ? { value: optionValue } : {}),
        });
      }

      /* 2026-12-24 CodeBuddy Code / MiniMax Code：这两家的 ACP model 选项值含冒号
         （`custom-local:<model>` / `m:<provider>:<model>:u`），`parseModelRouteValue`
         会把它解析成无 providerId 的裸模型名而进不了上面的 provider 分支。
         这里仅在这两家、且值精确出现在 `session/new` 列出的选项里时按原值下发
         （两家均已本机实测 set_config_option 后请求 model 变为目标模型）。 */
      if (
        !ctx.modelRoute?.providerId &&
        (this.agentId === 'codebuddy-code' || this.agentId === 'minimax-code') &&
        typeof ctx.model === 'string' &&
        ctx.model.trim()
      ) {
        const wanted = ctx.model.trim();
        if (String(this.modelConfig?.currentValue ?? '') !== wanted) {
          const optionValue = pickAcpModelOptionValue(this.modelConfig, { modelId: wanted, origin: 'user' });
          if (optionValue) {
            const modelConfigId = String(this.modelConfig?.id ?? 'model');
            await wire.request('session/set_config_option', {
              sessionId,
              configId: modelConfigId,
              value: optionValue,
            });
            this.modelConfig = { ...(this.modelConfig ?? {}), currentValue: optionValue };
          }
        }
      }
    } catch (err) {
      // 握手失败（含模型路由归属闸拒绝）：进程必须跟着收掉。
      // 只抛错不 kill 会留下孤儿进程——下一次 open 又拉起一个，越堆越多。
      this.kill();
      throw err;
    } finally {
      // 握手结束就摘掉：这一轮的活性由 send() 里的 signal 监听接手
      ctx.signal?.removeEventListener('abort', onHandshakeAbort);
    }

    const port = this;
    const pendingPerms = new Map<string, { rpcId: unknown; options: PermissionOption[] }>();
    let sink: ((ev: AgentEvent) => void) | null = null;
    let cancelled = false;
    let systemAppendInjected = resumed || !ctx.systemAppend?.trim();

    wire.onNotification = msg => {
      if (msg.method !== 'session/update') return;
      const update = (msg.params as Json)?.update as Json | undefined;
      if (!update) return;
      const mapped = mapUpdate(update, port.flavor);
      if (!mapped || !sink) return;
      if (Array.isArray(mapped)) mapped.forEach(ev => sink?.(ev));
      else sink(mapped);
    };

    wire.onRequest = msg => {
      const params = (msg.params ?? {}) as Json;
      if (msg.method !== 'session/request_permission') {
        // 我们声明了 fs / terminal 能力为 false；收到就明确回错，不静默挂起
        wire.respondError(msg.id, -32601, `未实现的方法：${String(msg.method)}`);
        return;
      }
      const toolCall = (params.toolCall ?? {}) as Json;
      const title = String(toolCall.title ?? toolCall.kind ?? 'tool');
      const options = normalizePermissionOptions(params.options);

      // 场景白名单：不满足直接拒绝，不打扰用户（与适配器同一条判据）
      const gate = decideAcpToolAccess(port.allowTools, toolCall.kind as string | undefined, title);
      if (!gate.allowed) {
        const reject = selectAcpOption(options, { behavior: 'deny' });
        wire.respond(
          msg.id,
          reject ? { outcome: { outcome: 'selected', optionId: reject.id } } : { outcome: { outcome: 'cancelled' } }
        );
        return;
      }

      // 「该 Agent 永久」：命中就按正常 allow 应答，不弹卡；没有 allow 档照旧弹
      if (hasAgentGrant(port.agentId, title)) {
        const autoAllow = selectAcpOption(options, { behavior: 'allow' });
        if (autoAllow) {
          wire.respond(msg.id, { outcome: { outcome: 'selected', optionId: autoAllow.id } });
          sink?.({ type: 'note', text: `权限：已授权范围自动放行（${port.agentId} · ${title}）`, level: 'info' });
          return;
        }
      }

      if (!sink) {
        // 没有消费者就立刻取消，避免 ACP 侧永久挂起
        wire.respond(msg.id, { outcome: { outcome: 'cancelled' } });
        return;
      }
      const requestId = randomUUID();
      pendingPerms.set(requestId, { rpcId: msg.id, options });
      sink({
        type: 'permission_request',
        requestId,
        toolUseId: toolCall.toolCallId as string | undefined,
        toolName: title,
        input: (toolCall.rawInput ?? {}) as Record<string, unknown>,
        ...(options.length ? { options } : {}),
      });
    };

    const session: PortSession = {
      async *send(input: PromptBlock[], signal: AbortSignal): AsyncIterable<AgentEvent> {
        const queue = new EventQueue();
        sink = ev => queue.push(ev);
        // 与适配器同一份契约：先报 init（带上 sessionId 作为续接令牌）。
        // 上层靠它把令牌落进会话；Supervisor 靠它把令牌落进 runs.resume_token。
        queue.push({
          type: 'init',
          sessionId: ctx.sessionId,
          ...(ctx.model ? { model: ctx.model } : {}),
          resumeToken: sessionId,
          source: 'native',
        });

        const onAbort = (): void => {
          cancelled = true;
          // 协议级取消；进程树兜底由 close()/ProcessHost 负责
          wire.notify('session/cancel', { sessionId });
          queue.push({ type: 'note', text: '已请求取消本轮', level: 'warn' });
          queue.close();
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });

        const blocks = port.toAcpBlocks(input);
        // 系统追加只注入一次（新建会话的第一轮）。接回会话时不再重复 ——
        // ACP 没有系统提示通道，重复拼就是每轮往上下文里灌同一段人设。
        if (!systemAppendInjected && ctx.systemAppend?.trim()) {
          blocks.unshift({ type: 'text', text: ctx.systemAppend.trim() });
          systemAppendInjected = true;
        }

        const startedAt = Date.now();
        // 永不超时：这一句可能跑几小时，停不停由 Supervisor 说了算
        wire
          .request('session/prompt', { sessionId, prompt: blocks })
          .then(res => {
            const usage = (res as Json)?.usage as Json | undefined;
            queue.push({
              type: 'done',
              durationMs: Date.now() - startedAt,
              tokens: typeof usage?.totalTokens === 'number' ? (usage.totalTokens as number) : undefined,
            });
            queue.close();
          })
          .catch(err => {
            queue.push({ type: 'error', message: (err as Error).message });
            queue.push({ type: 'done', durationMs: Date.now() - startedAt });
            queue.close();
          });

        try {
          for await (const ev of queue) yield ev;
        } finally {
          signal.removeEventListener('abort', onAbort);
          sink = null;
          // 没答完的审批：回 cancelled，避免 ACP 侧永久挂起
          for (const [, p] of pendingPerms) wire.respond(p.rpcId, { outcome: { outcome: 'cancelled' } });
          pendingPerms.clear();
        }
      },

      respondPermission(requestId: string, decision: PermissionDecision): boolean {
        const pending = pendingPerms.get(requestId);
        if (!pending) return false;
        pendingPerms.delete(requestId);
        const picked = selectAcpOption(pending.options, decision);
        wire.respond(
          pending.rpcId,
          picked
            ? { outcome: { outcome: 'selected', optionId: picked.id } }
            : { outcome: { outcome: 'cancelled' } }
        );
        return true;
      },

      async cancel(): Promise<void> {
        cancelled = true;
        wire.notify('session/cancel', { sessionId });
        // 不在这里杀进程：cancel 是「这一轮别跑了」，进程留着还能跑下一轮。
        // 真需要清进程时由 close() 或 ProcessHost 兜底。
        void cancelled;
      },

      resumeToken: () => sessionId,

      async close(): Promise<void> {
        sink = null;
        port.kill();
      },
    };

    return session;
  }

  /** 测试用：等子进程真的退出（产品路径不 await，避免 close 卡在等 exit 上） */
  waitForExit(): Promise<void> {
    return this.exitPromise;
  }

  private spawnViaDefinition(cwd: string, model?: string | null): ChildProcessWithoutNullStreams {
    const spec = acpSpawnSpec(this.def, model);
    return spawn(spec.command, spec.args, {
      cwd,
      env: spec.env,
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
   * B4：额外工作目录。
   *
   * 三道门，缺一不可：
   *   1. 对方必须声明 `sessionCapabilities.additionalDirectories` —— 协议
   *      明写未声明的 Agent 客户端 **MUST NOT** 发这个字段；
   *   2. 值要能解析（库里存的是 JSON 数组字符串，历史坏值退化成空）；
   *   3. cwd 本身不算「额外根」，重复项要剔掉（协议里有效根 = [cwd, ...extra]）。
   *
   * 返回空数组 = 一个字段都不发，而不是发一个空数组 —— 后者在个别实现上
   * 会把「没声明」和「声明了但清空」混成同一件事。
   */
  private additionalDirectoriesFor(ctx: OpenContext): string[] {
    if (!this.agentCaps?.session.additionalDirectories) return [];
    const cwd = (ctx.cwd || process.cwd()).replace(/[\\/]+$/, '').toLowerCase();
    return sessionAdditionalDirectories(ctx.additionalDirectories)
      .filter(dir => dir.replace(/[\\/]+$/, '').toLowerCase() !== cwd);
  }

  /** stdio MCP：知识库工具（env 必须是 [{name,value}] 数组） */
  private mcpServersFor(sessionId: string): unknown[] {
    const kbSpec = kbMcpServerSpec(sessionId, this.agentId);
    return [
      {
        name: KB_MCP_SERVER_NAME,
        command: kbSpec.command,
        args: kbSpec.args,
        env: Object.entries(kbSpec.env).map(([name, value]) => ({ name, value })),
      },
    ];
  }

  /**
   * PromptBlock → ACP 内容块。**按 Agent 声明的能力降级**，不假装支持：
   * 没声明 image 就把图片降级成一行说明（比丢块更诚实，也比整轮失败好）。
   */
  private toAcpBlocks(blocks: PromptBlock[]): unknown[] {
    const caps = this.capabilities();
    const out: unknown[] = [];
    for (const b of blocks) {
      if (b.type === 'text') {
        out.push({ type: 'text', text: b.text });
      } else if (b.type === 'image') {
        if (caps.images) out.push({ type: 'image', mimeType: b.mimeType, data: b.data });
        else out.push({ type: 'text', text: `[图片已省略：该 Agent 未声明 image 能力]` });
      } else {
        if (caps.resources) {
          out.push({
            type: 'resource',
            resource: { uri: b.uri, ...(b.mimeType ? { mimeType: b.mimeType } : {}), ...(b.text ? { text: b.text } : {}) },
          });
        } else {
          out.push({ type: 'text', text: `[资源已省略：${b.uri}]` });
        }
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
