/**
 * Claude Code SDK 适配器（`@anthropic-ai/claude-agent-sdk`）。
 *
 * ## 为什么把它接成 kind='sdk'
 *
 * 之前 Claude 走的是 CLI 适配器的双向 control 协议（`--input-format stream-json`，
 * 见 `adapters/claude-control.ts`）：协议是我们按 CLI 的 schema 反推的，
 * `can_use_tool` 的信封、`toolUseID` 的落点都得自己拼。官方 SDK 直接给了
 * `canUseTool` 回调与结构化 `SDKMessage`，同一件事少一层手搓协议。
 *
 * 权限语义**不降级**：回调接的是两家 SDK 共用的 `sdkApproval`，
 * 场景白名单 / 高危门禁 / 「始终」记忆的顺序与 WorkBuddy 通道完全一致。
 *
 * ## 事件映射为什么复用 `mapClaudeCodeLine`
 *
 * SDK 的 `assistant` / `user` 消息与 CLI 的 stream-json 行是同一份 schema
 * （content blocks + tool_result），复用定义表里的映射器避免维护两份
 * 「块级」解析 —— 尤其是 `redacted_thinking` 与未知块旁路那几条，
 * 各写一份必然有一处忘记。
 *
 * ## 二进制来自哪里
 *
 * SDK 的 npm 包按平台分发（`claude-agent-sdk-win32-x64` 等），里面带完整
 * `claude` 可执行文件。**不要求用户另装 CLI**，与 Tencent SDK 需要本机 CLI
 * 的情况相反。`OPC_CLAUDE_SDK_BIN` 只用于验收脚本指向桩二进制。
 */

import fs from 'node:fs';
import { credentialLookupEnv } from '../../agent-credentials.js';
import { normalizeSessionCapabilities, type CapabilityDecl, type CapabilityInput } from '../../../shared/agent-capabilities.js';
import { injectionDeclFor } from '../../extensions/targets.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
// P5 修2：首内容等待说明的看门狗（shared with codex-sdk / workbuddy）
import { armWaitNote } from '../waitNote.js';
import type {
  CanUseTool,
  SDKMessage,
  Options as ClaudeOptions,
  WarmQuery,
} from '@anthropic-ai/claude-agent-sdk';
import { kbMcpServerSpec, KB_MCP_SERVER_NAME } from '../../kb/tool.js';
// 2026-12-03：上下文占用（used/size）—— 与 ACP 走同一个合成出口，
// 保证「最后一次请求的输入侧」这条口径全通道一致。
import { buildContextUsage, contextUsageEvent } from '../contextUsage.js';
import { getModelContextLimit } from '../modelCatalog.js';

/**
 * 惰性动态加载 SDK（2026-11-23 合规改造：用户自装）。
 *
 * `@anthropic-ai/claude-agent-sdk` 本体是专有许可（All rights reserved），
 * 已从安装包排除，由用户自行 `npm i -g` 安装。应用全程不碰副本，只在运行时
 * 用 locateClaudeSdk() 定位用户已装的那一份，按 **file:// 绝对路径** import。
 *
 * 为什么不用裸包名 import：ESM 的 import() 按 node_modules 解析，用户全局装的
 * 包不在 app.asar/node_modules 里，且 ESM 不认 NODE_PATH —— 必须给绝对路径。
 *
 * 这个包的 `exports` 只有 types + default，入口是 `sdk.mjs`（纯 ESM）。
 * 动态 import(fileURL) 在开发态与打包态都稳定（避开 CJS require(esm) 的坑）。
 */
type ClaudeSdkModule = typeof import('@anthropic-ai/claude-agent-sdk');
let sdkPromise: Promise<ClaudeSdkModule> | null = null;

/** SDK 本体未安装时抛这个，供上层转成清晰的中文引导（message 自带安装命令） */
export class ClaudeSdkMissingError extends Error {
  constructor() {
    super(`Claude SDK 本体未安装。请在终端运行：${CLAUDE_SDK_INSTALL_HINT}`);
    this.name = 'ClaudeSdkMissingError';
  }
}

export function loadSdk(): Promise<ClaudeSdkModule> {
  if (!sdkPromise) {
    const located = locateClaudeSdk();
    if (!located) {
      // 不缓存失败：用户装好 SDK 后无需重启，下一次 send 会重新探测。
      return Promise.reject(new ClaudeSdkMissingError());
    }
    sdkPromise = import(/* @vite-ignore */ located.url) as Promise<ClaudeSdkModule>;
    // import 失败（装了但版本不兼容）也不缓存，给用户重试机会
    sdkPromise.catch(() => { sdkPromise = null; });
  }
  return sdkPromise;
}
import { AsyncQueue, PendingReplies, linkAbort } from '../channel.js';
import { toUnpackedPath } from '../sdkRuntime.js';
import { resolveVendorComponentBinary } from '../vendorComponents.js';
import { locateClaudeSdk, CLAUDE_SDK_INSTALL_HINT } from '../claudeSdkLocator.js';
import { withMemoryContext } from '../../memory.js';
import { withAnswerLanguage } from '../../answer-language.js';
import { withExtensionsContext } from '../../extensions/inject.js';
import { SDK_PERMISSION_OPTIONS } from '../../../shared/permissions.js';
import { createCanUseToolBridge } from './sdkApproval.js';
import {
  createStreamTextState,
  createSubagentTrackState,
  isDuplicateWholeMessage,
  mapStreamTextEvent,
  streamBlockIndex,
  takeStreamedText,
  takeStreamedThinking,
  takeStreamedTotalText,
  stateFor,
  withParentToolId,
  type StreamTextState,
  type SubagentTrackState,
} from './streamText.js';
import { mapClaudeCodeLine } from '../definitions.js';
import {
  inspectClaudeCredentials,
  formatLocalMinute,
  type CredentialVerdict,
} from '../credentialStatus.js';
import { recoveryHintFor } from '../recovery.js';
import type {
  AgentDescriptor,
  AgentEvent,
  AgentProvider,
  AgentStatus,
  PermissionDecision,
  SendContext,
} from '../types.js';
import type { AgentDefinition } from '../definitions.js';

// 双形态解析基址：开发态是 tsx ESM，import.meta.url 可用；打包态被 esbuild
// 打成 CJS（paths.ts 里写过的约束），import.meta 在 CJS 输出里是空对象，
// 直接用会在进程启动时抛 ERR_INVALID_ARG_VALUE —— 安装包一打开就崩的元凶。
// 此时 Node 的 CJS 包装器提供 __filename（指向 dist-electron/main.cjs），
// 以它为基址 createRequire，node_modules 解析会向上走到 app.asar/node_modules。
// ESM 源码态没有 __filename，但 typeof 不抛异常；declare 只是类型层声明。
declare const __filename: string | undefined;
const require = createRequire(
  typeof __filename === 'string' ? __filename : import.meta.url,
);

/** 权限请求等待上限，与 WorkBuddy 通道保持同值 */
const PERMISSION_TIMEOUT = 5 * 60 * 1000;

/**
 * 预热（A-性能）：把「进程启动 + initialize 握手 + MCP 注册」提前到用户
 * 打开会话的时刻。
 *
 * ## 为什么值得
 *
 * 本机实测（`claude` 未登录也能走到 initialize 完成）：
 *   冷进程 init 10.2s（首次从磁盘读 ~几百 MB 的 CLI 包）
 *   温进程 init 3.3s
 *   `startup()` 预置一个 spare 只要 1.8~2.1s
 * 而 `query()` 每轮都新起一个进程 —— 也就是说「首条指令」和「每轮答复」
 * 都在为同一件事付钱。预热后 `WarmQuery.query(prompt)` 直接复用那个已
 * 完成握手的进程，首条消息只剩模型推理。
 *
 * ## 边界
 *
 * 1. **一个 spare 只服务一条消息**（SDK 的 `WarmQuery` 是一次性的）。
 *    所以这里只预热「打开会话后的第一条」，后续消息退回普通 `query()`，
 *    与改造前一致 —— 不引入常驻进程池，避免内存与孤儿进程风险。
 * 2. **宿主级选项在预热时就冻结**（cwd / model / resume / 权限档 /
 *    systemPrompt / MCP）。`warmKeyOf` 把这些全部编进键里；任何一项变了
 *    （例如用户改了模型、或记忆文件变了导致提示词指纹变）就丢弃 spare、
 *    走普通路径。**宁可不用，也不让预热把配置带歪。**
 * 3. 预热是纯优化：`startup()` 失败、超时、SDK 版本不认识该 API，
 *    一律静默回落到 `query()`。
 */
const CLAUDE_PREWARM_TIMEOUT = 60 * 1000;
/** spare 闲置多久后回收（用户打开会话却一直不发消息的情况） */
const CLAUDE_PREWARM_IDLE_MS = 5 * 60 * 1000;

interface ClaudeWarmEntry {
  key: string;
  /** 预热结果；null = 失败/超时/不支持，调用方直接走普通路径 */
  ready: Promise<WarmQuery | null>;
  /** 预热进程自己的中断器：claim 之后 send 的 abort 要能传到它 */
  controller: AbortController;
  /**
   * 审批桥的占位。预热时进程已经建好并冻结了 canUseTool，而真正的桥
   * （绑定本轮 queue）只能在 send 时才存在 —— 所以用一个可变引用转发，
   * 预热期（还没有 prompt）不会有任何审批请求进来。
   */
  bridge: { current: CanUseTool | null };
  stderrLines: string[];
  /** 闲置回收定时器 */
  idleTimer: ReturnType<typeof setTimeout> | null;
}


/**
 * 找 SDK 自带的 claude 可执行文件。
 *
 * 为什么不用 `require.resolve('@anthropic-ai/claude-agent-sdk-win32-x64/package.json')`：
 * 平台包的 `exports` 里没有 `./package.json`，resolve 会直接抛错；从 SDK 自身
 * 入口往上退一级再按目录扫描，不依赖平台包声明的入口字段。
 */
function bundledBinary(): string | null {
  const override = process.env.OPC_CLAUDE_SDK_BIN;
  if (override) {
    // 用户给的覆盖路径同样可能是 asar 内的：统一走 toUnpackedPath（见该函数注释）
    const p = toUnpackedPath(override);
    return fs.existsSync(p) ? p : null;
  }

  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  try {
    const sdkDir = path.dirname(require.resolve('@anthropic-ai/claude-agent-sdk'));
    const parent = path.dirname(sdkDir);
    for (const name of fs.readdirSync(parent)) {
      if (!name.startsWith('claude-agent-sdk-')) continue;
      const candidate = path.join(parent, name, exe);
      // 打包态：平台包被 smartUnpack 解到 app.asar.unpacked，而这里的路径仍是
      // app.asar 内的 —— existsSync 为 true 但 spawn 会 ENOENT，必须改写。
      if (fs.existsSync(candidate)) return toUnpackedPath(candidate);
    }
  } catch {
    // 打包态下 node_modules 布局可能变；往下走按需下载目录
  }
  // 瘦身批次 2：平台包不再随安装包分发，用户点「下载」后落在 <dataDir>/vendor/claude/
  return resolveVendorComponentBinary('claude');
}

/**
 * 凭据检测结论 → 名册状态。
 *
 * 注意：`.claude.json` 只是应用配置，**不再单独作为已登录证据**。
 * 真正的证据是 `.claude/.credentials.json` 里的 token，或 `.claude.json`
 * 里的 `oauthAccount`（两者都没有 → 未检测到登录凭据）。
 */
export function resolveClaudeCredential(
  verdict: CredentialVerdict
): Pick<AgentStatus, 'availability' | 'message' | 'probeState'> {
  switch (verdict.state) {
    case 'absent':
      return {
        availability: 'needs-auth',
        message: `未检测到 Anthropic 登录凭据。怎么恢复：${recoveryHintFor('claude')}`,
      };
    case 'unreadable':
      return {
        availability: 'needs-auth',
        message: `Anthropic 凭据文件无法解析（${verdict.reason}），请重新登录。怎么恢复：${recoveryHintFor('claude')}`,
        probeState: 'credential-invalid',
      };
    case 'expired-needs-login':
      return {
        availability: 'needs-auth',
        message: `Anthropic 登录态已过期（${formatLocalMinute(
          new Date(verdict.expiresAt).toISOString()
        )}），且没有可用的刷新令牌，需要重新登录。怎么恢复：${recoveryHintFor('claude')}`,
        probeState: 'credential-invalid',
      };
    case 'expired-refreshable':
      return {
        // 硬要求：有 refresh_token 不判不可用
        availability: 'ready',
        message: `已检测到 Anthropic 登录态，但已过期（${formatLocalMinute(
          new Date(verdict.expiresAt).toISOString()
        )}）；首次使用会尝试刷新（未校验）`,
      };
    case 'present':
      return {
        availability: 'ready',
        message: verdict.expiresAt
          ? `已检测到本机 Anthropic 凭据（未校验，有效期至 ${formatLocalMinute(
              new Date(verdict.expiresAt).toISOString()
            )}）`
          : '已检测到本机 Anthropic 凭据（未校验）',
      };
  }
}

/** 权限模式 → Claude SDK 的 `PermissionMode` */
function claudePermissionMode(ctx: SendContext): {
  permissionMode: 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';
  allowDangerouslySkipPermissions?: boolean;
} {
  switch (ctx.permissionMode) {
    case 'plan':
      return { permissionMode: 'plan' };
    case 'acceptEdits':
      return { permissionMode: 'acceptEdits' };
    case 'bypassPermissions':
      // SDK 要求 bypass 必须显式确认，否则直接拒绝启动；
      // 这里的「确认」不是绕过门禁：canUseTool 里高危检查仍在 bypass 之前
      return { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true };
    default:
      return { permissionMode: 'default' };
  }
}

export class ClaudeSdkAdapter implements AgentProvider {
  /** C1：只认 SDK 里真有实证的两项（MCP、子代理父子事件），其余不猜。 */
  getCapabilities() {
    const unknown: CapabilityDecl = {
      state: 'unknown',
      reason: 'Claude Agent SDK 未暴露该会话控制面，未核验',
      source: 'unverified',
    };
    const input: CapabilityInput = {
      steer: unknown,
      rollback: unknown,
      fork: unknown,
      subagent: {
        state: 'supported',
        reason: '工具事件已带 parentToolId 并投影父子层级',
        source: 'runtime',
      },
      plan: unknown,
      // 2026-12-03：回合结束时按「最后一次请求的输入侧 token」合成上下文占用。
      // 分母（窗口上限）来自模型目录，目录里没有就只发分子 —— 不猜。
      contextUsage: {
        state: 'supported',
        reason: '回合结束时按最后一次请求的输入侧 token 投影上下文占用（窗口上限取自模型目录，取不到则不显示百分比）',
        source: 'runtime',
      },
      mode: unknown,
      mcp: {
        state: 'supported',
        reason: 'SDK 选项已带 mcpServers（kb MCP 管线）',
        source: 'runtime',
      },
      injection: injectionDeclFor(this.descriptor.id),
    };
    return normalizeSessionCapabilities(input);
  }

  readonly descriptor: AgentDescriptor;
  private status: AgentStatus | null = null;
  private active = new Map<string, { abort: () => void }>();
  private replies = new PendingReplies<PermissionDecision>();
  /**
   * 「本会话始终允许 / 始终拒绝」的记忆。
   * 作用域与 WorkBuddy 通道一致：本会话 + 本次应用运行。
   */
  private approvalMemory = new Map<string, { allow: Set<string>; deny: Set<string> }>();
  /** 当前的预热 spare（只留一个：同时打开多个会话时以最后一次为准） */
  private warm: ClaudeWarmEntry | null = null;

  constructor(def: AgentDefinition) {
    this.descriptor = def.descriptor;
  }

  async probe(): Promise<AgentStatus> {
    const now = new Date().toISOString();

    // 2026-11-23 合规改造：SDK 本体为专有许可，已排除出安装包，由用户自装。
    // 先查本体再查 exe —— 两者缺一都(true)不可用，且必须如实报「未安装」，
    // 不能显示「已就绪」却在发消息时才抛错（假绿）。
    if (!locateClaudeSdk()) {
      this.status = {
        availability: 'not-installed',
        installed: false,
        message: `Claude SDK 本体未安装。请在终端运行：${CLAUDE_SDK_INSTALL_HINT}`,
        probedAt: now,
      };
      return this.status;
    }

    const binary = bundledBinary();
    if (!binary) {
      this.status = {
        availability: 'not-installed',
        installed: false,
        message: '运行组件未下载（约 320MB）。在 Agent 详情里下载后即可使用',
        probedAt: now,
      };
      return this.status;
    }

    const envView = credentialLookupEnv('claude');
    const envConfigured = Boolean(
      envView.ANTHROPIC_API_KEY || envView.CLAUDE_CODE_OAUTH_TOKEN
    );
    this.status = {
      ...(envConfigured
        ? {
            availability: 'ready' as const,
            message: '已通过环境变量配置凭据（未校验）',
            statusSummary: '已通过环境变量配置凭据',
            statusDetail: '未校验',
          }
        : resolveClaudeCredential(inspectClaudeCredentials())),
      installed: true,
      binaryPath: binary,
      probedAt: now,
    };
    return this.status;
  }

  /**
   * 用前校验：只读 `~/.claude` 下的凭据文件，不发网络请求。
   * 由注册表在「本会话第一次发消息」时调一次。
   */
  refreshCredential(): AgentStatus | null {
    if (!this.status?.installed) return null;
    const now = new Date().toISOString();
    const envView = credentialLookupEnv('claude');
    const envConfigured = Boolean(
      envView.ANTHROPIC_API_KEY || envView.CLAUDE_CODE_OAUTH_TOKEN
    );
    const resolved: Pick<AgentStatus, 'availability' | 'message' | 'probeState' | 'statusSummary' | 'statusDetail'> =
      envConfigured
        ? {
            availability: 'ready',
            message: '已通过环境变量配置凭据（未校验）',
            statusSummary: '已通过环境变量配置凭据',
            statusDetail: '未校验',
          }
        : resolveClaudeCredential(inspectClaudeCredentials());
    const next: AgentStatus = {
      ...this.status,
      availability: resolved.availability,
      message: resolved.message,
      statusSummary: resolved.statusSummary,
      statusDetail: resolved.statusDetail,
      probedAt: now,
    };
    if (resolved.probeState) next.probeState = resolved.probeState;
    else delete next.probeState;
    if (!envConfigured) {
      delete next.statusSummary;
      delete next.statusDetail;
    }
    if (resolved.availability === 'ready') delete next.lastError;
    this.status = next;
    return next;
  }

  async *send(ctx: SendContext): AsyncIterable<AgentEvent> {
    const queue = new AsyncQueue<AgentEvent>();
    const sessionId = ctx.sessionId;
    let aborted = false;
    const controller = new AbortController();
    /** 命中预热时指向 spare 自己的中断器（声明必须在 abort 之前：linkAbort 可能同步触发） */
    let warmController: AbortController | null = null;

    const abort = () => {
      aborted = true;
      this.replies.clear(sessionId);
      controller.abort();
      warmController?.abort();
      queue.close();
    };
    this.active.set(sessionId, { abort });
    const unlinkAbort = linkAbort(ctx.signal, abort);

    const canUseTool = createCanUseToolBridge({
      queue,
      replies: this.replies,
      memory: this.memoryFor(sessionId),
      ctx,
      sessionId,
      // 持久授权的键之一（2026-11-12）：一个适配器实例只对应一个 Agent
      agentId: this.descriptor.id,
      options: SDK_PERMISSION_OPTIONS,
      expiresInMs: PERMISSION_TIMEOUT,
    }) as unknown as CanUseTool;

    const started = Date.now();
    const binary = bundledBinary();
    const stderrLines: string[] = [];

    // 人设与记忆：用 preset 而不是替换 systemPrompt ——
    // 替换会把 Claude Code 自己的工具使用规范一起抹掉，模型行为会明显退化。
    // A167：技能清单叠在记忆之后（P3，只对 prompt 态 Agent 生效）。
    // A209：回答语言追加在最末；`append` 语义天然不覆盖 preset 自带的工具规范。
    const extraPrompt = withAnswerLanguage(
      withExtensionsContext(
        withMemoryContext(ctx.systemPrompt ?? '', ctx.memoryCwd),
        this.descriptor.id
      ),
      ctx.answerLanguage
    );
    const warmEntry = this.takeWarm(ctx, binary, extraPrompt);

    void (async () => {
      let tokens = 0;
      let cost: number | undefined;
      /**
       * 上下文占用只认**最后一次请求**的输入侧。
       *
       * `result.usage` 是整轮累计（这轮所有 API 调用的求和），拿它当占用会
       * 把 `cache_read_input_tokens` 按调用次数重复累加 —— 多轮工具调用时
       * 能虚高好几倍。逐条 `assistant` 消息带的才是那一次请求的真实输入量，
       * 所以这里只记「最后一条」。
       *
       * 子代理消息（`parent_tool_use_id` 非空）**不参与**：它有自己的上下文，
       * 混进来会让主会话的占用突然跳到另一个量级。
       */
      let lastPrompt = { input: 0, cacheCreate: 0, cacheRead: 0 };
      let claimed: ClaudeWarmEntry | null = null;
      // P5 修2：看门狗声明在 try 外（finally 也要够得着）
      const waitNote = armWaitNote(
        ev => queue.push(ev),
        `正在等待 ${this.descriptor.name} 首个响应（冷启动中）…`
      );
      try {
        const sdk = await loadSdk();
        let q: AsyncIterable<SDKMessage> | null = null;

        // 预热命中：进程已完成 initialize 与 MCP 握手，claim 后只剩推理。
        if (warmEntry) {
          const spare = await warmEntry.ready;
          if (spare) {
            warmEntry.bridge.current = canUseTool;
            warmController = warmEntry.controller;
            claimed = warmEntry;
            q = spare.query(ctx.prompt);
          }
        }

        if (!q) {
          q = sdk.query({
            prompt: ctx.prompt,
            options: this.claudeOptions(ctx, extraPrompt, binary, controller, canUseTool, data => {
              // 只留最后几行：CLI 的诊断经常带整段堆栈，全存会把日志撑爆
              stderrLines.push(data);
              if (stderrLines.length > 30) stderrLines.shift();
            }),
          });
        }

        const streamState = createStreamTextState();
        let doneSent = false;
        for await (const msg of q) {
          // P5 修2：首个内容事件到达 → 撤看门狗
          if (msg.type === 'assistant' || msg.type === 'stream_event') waitNote.markContent();
          // 上下文占用：只取主链最后一条 assistant 消息的**本次请求**输入量。
          // 见 lastPrompt 的注释 —— 这里刻意不看 result.usage（整轮累计）。
          if (msg.type === 'assistant' && !msg.parent_tool_use_id) {
            const u = (
              msg.message as
                | {
                    usage?: {
                      input_tokens?: number;
                      cache_creation_input_tokens?: number;
                      cache_read_input_tokens?: number;
                    };
                  }
                | undefined
            )?.usage;
            if (u) {
              lastPrompt = {
                input: Number(u.input_tokens ?? 0),
                cacheCreate: Number(u.cache_creation_input_tokens ?? 0),
                cacheRead: Number(u.cache_read_input_tokens ?? 0),
              };
            }
          }
          const mapped = mapClaudeSdkMessage(msg, ctx, queue, streamState);
          if (mapped === 'result') {
            const r = msg as {
              subtype?: string;
              is_error?: boolean;
              result?: string;
              duration_ms?: number;
              total_cost_usd?: number;
              usage?: { input_tokens?: number; output_tokens?: number };
            };
            if (r.subtype !== 'success' || r.is_error) {
              queue.push({
                type: 'error',
                message: String(r.result ?? 'Claude 执行失败'),
              });
            }
            tokens =
              Number(r.usage?.input_tokens ?? 0) + Number(r.usage?.output_tokens ?? 0);
            cost = typeof r.total_cost_usd === 'number' ? r.total_cost_usd : undefined;
            // 上下文占用必须在 done **之前**推：投影器收到 done 就封口本轮，
            // 之后再来的块会落进下一条消息（或直接丢掉）。
            const ctxUsage = buildContextUsage({
              inputTokens: lastPrompt.input,
              cacheCreationTokens: lastPrompt.cacheCreate,
              cacheReadTokens: lastPrompt.cacheRead,
              size: getModelContextLimit(this.descriptor.id, ctx.model || ''),
            });
            if (ctxUsage) queue.push(contextUsageEvent(ctxUsage));
            // P5 修1：result = 语义整轮结束（SDK 自己的 duration_ms 更准）——
            // done **在这里推**，不等迭代器排干（与 codex-sdk 同款修正）。
            doneSent = true;
            queue.push({
              type: 'done',
              durationMs:
                typeof r.duration_ms === 'number' ? r.duration_ms : Date.now() - started,
              ...(tokens > 0 ? { tokens } : {}),
              ...(cost != null ? { cost } : {}),
            });
            break;
          }
        }

        if (!aborted && !doneSent) {
          queue.push({
            type: 'done',
            durationMs: Date.now() - started,
            ...(tokens > 0 ? { tokens } : {}),
            ...(cost != null ? { cost } : {}),
          });
        }
      } catch (err) {
        if (!aborted) {
          const detail = (claimed?.stderrLines ?? stderrLines).join('').trim();
          queue.push({
            type: 'error',
            message: `${(err as Error)?.message || String(err)}${detail ? `（stderr: ${detail.slice(-500)}）` : ''}`,
          });
        }
      } finally {
        waitNote.dispose();
        queue.close();
      }
    })();

    try {
      for await (const ev of queue) yield ev;
    } catch (err) {
      yield { type: 'error', message: (err as Error).message || String(err) };
    } finally {
      unlinkAbort();
      this.replies.clear(sessionId);
      if (this.active.get(sessionId)?.abort === abort) this.active.delete(sessionId);
    }
  }

  /**
   * 预热：起一个已完成 initialize/MCP 握手的 spare，供下一条消息 claim。
   *
   * 由注册表在「打开会话 / 新建会话」时调用（见 `registry.prewarm`）。
   * 失败、超时、旧版 SDK 不认 `startup()` 都只是「没有 spare」，
   * 不影响任何一次真实发送。
   */
  prewarm(ctx: SendContext): void {
    try {
      const binary = bundledBinary();
      if (!binary) return;
      const extraPrompt = withAnswerLanguage(
        withExtensionsContext(
          withMemoryContext(ctx.systemPrompt ?? '', ctx.memoryCwd),
          this.descriptor.id
        ),
        ctx.answerLanguage
      );
      const key = this.warmKeyOf(ctx, binary, extraPrompt);
      if (this.warm?.key === key) return;
      this.closeWarm();

      const controller = new AbortController();
      const bridge: { current: CanUseTool | null } = { current: null };
      const stderrLines: string[] = [];
      const entry: ClaudeWarmEntry = {
        key,
        ready: Promise.resolve(null),
        controller,
        bridge,
        stderrLines,
        idleTimer: null,
      };

      /* canUseTool 在预热时就冻结进进程，但真正的审批桥依赖本轮 queue。
         用一个可变引用转发：预热期不会有任何审批请求（还没有 prompt）；
         claim 后 send 立刻把真正的桥写进来。 */
      const proxy = ((
        toolName: string,
        input: Record<string, unknown>,
        options: unknown
      ) => {
        const fn = bridge.current;
        if (!fn) {
          return Promise.resolve({
            behavior: 'deny' as const,
            message: '预热进程尚未绑定审批通道',
            interrupt: false,
          });
        }
        return (fn as (...a: unknown[]) => Promise<unknown>)(toolName, input, options);
      }) as unknown as CanUseTool;

      entry.ready = loadSdk()
        .then(sdk => {
          if (typeof sdk.startup !== 'function') return null;
          return sdk.startup({
            options: this.claudeOptions(ctx, extraPrompt, binary, controller, proxy, data => {
              stderrLines.push(data);
              if (stderrLines.length > 30) stderrLines.shift();
            }),
            initializeTimeoutMs: CLAUDE_PREWARM_TIMEOUT,
          });
        })
        .then(handle => {
          if (this.warm !== entry || !handle) {
            handle?.close();
            return null;
          }
          entry.idleTimer = setTimeout(() => {
            if (this.warm === entry) this.closeWarm();
          }, CLAUDE_PREWARM_IDLE_MS);
          entry.idleTimer.unref?.();
          return handle;
        })
        .catch(() => null);

      this.warm = entry;
    } catch {
      /* 预热纯优化：任何异常都不该冒到请求层 */
    }
  }

  /** 取走可用的 spare；配置键对不上就丢弃（宁可重起，也不让 spare 带旧配置跑） */
  private takeWarm(
    ctx: SendContext,
    binary: string | null,
    extraPrompt: string
  ): ClaudeWarmEntry | null {
    const entry = this.warm;
    if (!entry) return null;
    if (!binary || entry.key !== this.warmKeyOf(ctx, binary, extraPrompt)) {
      this.closeWarm();
      return null;
    }
    this.warm = null;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    return entry;
  }

  private closeWarm(): void {
    const entry = this.warm;
    this.warm = null;
    if (!entry) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    void entry.ready.then(handle => handle?.close()).catch(() => {
      /* 已经死掉的 spare：忽略 */
    });
  }

  /**
   * 预热键。必须覆盖 `claudeOptions` 在预热时就冻结的**所有**宿主级选项：
   * 少一项就可能让 spare 带着旧配置接客（例如换了模型却仍用旧进程）。
   */
  private warmKeyOf(ctx: SendContext, binary: string, extraPrompt: string): string {
    return [
      this.descriptor.id,
      binary,
      ctx.cwd || '',
      ctx.model || '',
      ctx.resumeToken || '',
      ctx.permissionMode || 'default',
      ctx.sessionId,
      createHash('sha1').update(extraPrompt).digest('hex').slice(0, 16),
    ].join('\u0001');
  }

  /** `query()` 与 `startup()` 共用的选项构造（两处必须完全一致，否则预热白做） */
  private claudeOptions(
    ctx: SendContext,
    extraPrompt: string,
    binary: string | null,
    abortController: AbortController,
    canUseTool: CanUseTool,
    stderr: (data: string) => void
  ): ClaudeOptions {
    return {
      cwd: ctx.cwd || process.cwd(),
      ...(ctx.model ? { model: ctx.model } : {}),
      ...(ctx.resumeToken ? { resume: ctx.resumeToken } : {}),
      ...claudePermissionMode(ctx),
      ...(binary ? { pathToClaudeCodeExecutable: binary } : {}),
      abortController,
      canUseTool,
      // P1：0.3.316 的 Options 已支持该字段；打开后才会收到 `stream_event`
      // （SDKPartialAssistantMessage），正文才能逐块而不是整条到达。
      includePartialMessages: true,
      // A176：知识库检索是只读能力，sessionId 由宿主塞进子进程环境；
      // 工具的权限放行在 sdkApproval 里按 mcp__kb__ 前缀单独处理。
      mcpServers: ctx.disableKbMcp
        ? {}
        : {
            [KB_MCP_SERVER_NAME]: kbMcpServerSpec(ctx.sessionId, this.descriptor.id),
          },
      systemPrompt: extraPrompt
        ? { type: 'preset', preset: 'claude_code', append: extraPrompt }
        : { type: 'preset', preset: 'claude_code' },
      stderr,
    };
  }

  abort(sessionId: string): void {
    this.active.get(sessionId)?.abort();
    this.active.delete(sessionId);
  }

  resolvePermission(requestId: string, decision: PermissionDecision): boolean {
    return this.replies.settle(requestId, decision);
  }

  dispose(): void {
    this.closeWarm();
    for (const entry of this.active.values()) entry.abort();
    this.active.clear();
    this.replies.clear();
    this.approvalMemory.clear();
  }

  private memoryFor(sessionId: string): { allow: Set<string>; deny: Set<string> } {
    let entry = this.approvalMemory.get(sessionId);
    if (!entry) {
      entry = { allow: new Set(), deny: new Set() };
      this.approvalMemory.set(sessionId, entry);
    }
    return entry;
  }
}

/**
 * Claude SDK 消息 → 统一事件。
 *
 * 返回 `'result'` 表示这轮结束（用量由调用方统一收尾，避免 done 发两次）。
 * `system/init` 之外的 system 子类型（status / compact_boundary / …）走
 * raw 旁路，与 WorkBuddy 通道的「不静默丢弃」保持一致。
 */
/**
 * 整条 assistant 消息到达时，把「增量已经推出去的部分」剪掉再交给块级映射。
 * 不剪的话，同一段正文会先按 delta 推一遍、再按整条消息推一遍，直接翻倍。
 * 空块直接丢弃，避免产生空 text/thinking 节点。
 */
function dedupeAssistant(message: Record<string, unknown>, stream: StreamTextState): Record<string, unknown> {
  const payload = message.message;
  if (!payload || typeof payload !== 'object') return message;
  const content = (payload as { content?: unknown }).content;
  if (typeof content === 'string') {
    return { ...message, message: { ...payload, content: takeStreamedTotalText(stream, content) } };
  }
  if (!Array.isArray(content)) return message;
  // 与 WorkBuddy 同源的问题：数组下标 ≠ 流里的 content block 下标。
  // 按「同种类块的第 n 个」换算后再查增量缓存（见 streamText.ts textOrder 注释）。
  let textOrdinal = 0;
  let thinkOrdinal = 0;
  const next = content
    .map((block, index) => {
      if (!block || typeof block !== 'object') return block;
      const item = block as Record<string, unknown>;
      if (item.type === 'text') {
        const at = streamBlockIndex(stream, 'text', textOrdinal, index);
        textOrdinal += 1;
        const text = takeStreamedText(stream, at, String(item.text ?? ''));
        return text ? { ...item, text } : null;
      }
      if (item.type === 'thinking') {
        const at = streamBlockIndex(stream, 'thinking', thinkOrdinal, index);
        thinkOrdinal += 1;
        const thinking = takeStreamedThinking(stream, at, String(item.thinking ?? ''));
        return thinking ? { ...item, thinking } : null;
      }
      return item;
    })
    .filter((block) => block !== null);
  return { ...message, message: { ...payload, content: next } };
}

/** C5：把一行原文压成可读文本；没有就留空，不编造子代理输入/输出。 */
function subagentLineText(v: unknown): string | undefined {
  if (typeof v === 'string' && v) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (v && typeof v === 'object') {
    try {
      const s = JSON.stringify(v);
      return s && s !== '{}' ? s : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * C5：Claude SDK 原生子代理事件 → 与 ACP 同款的 capability(subagent) 事件。
 *
 * 只做投影：Task/Agent 工具的 id 就是子代理 id；带 parent_tool_use_id 的
 * 工具是该子代理的子步骤；对应 tool_result 沿同一 id 更新状态与输出。
 * 这里不启动、不调度、不替 Agent 决定任何事 —— 自研编排是明确红线。
 */
export function subagentEventsForClaude(
  ev: AgentEvent,
  state: SubagentTrackState,
  parentToolId?: string
): AgentEvent[] {
  const e = ev as unknown as {
    type?: string; id?: string; name?: string; input?: Record<string, unknown>;
    toolId?: string; content?: unknown; isError?: boolean;
  };
  if (e.type === 'tool') {
    const id = typeof e.id === 'string' ? e.id : '';
    // 同一工具只画一行；重复事件（SDK 会重放）靠投影器的稳定 id 覆盖即可。
    if (!id || state.known.has(id)) return [];
    state.known.add(id);
    const input = e.input && typeof e.input === 'object' ? e.input : {};
    const launcher =
      e.name === 'Task' || e.name === 'Agent' ||
      typeof input.subagent_type === 'string' ||
      (typeof input.description === 'string' && typeof input.prompt === 'string');
    if (!parentToolId && !launcher) return [];
    const title = parentToolId
      ? String(e.name ?? '子工具')
      : [input.description, input.subagent_type, e.name].find(v => typeof v === 'string' && v) as string;
    if (!parentToolId) state.titles.set(id, title);
    const inputText = subagentLineText(input);
    return [{
      type: 'capability', kind: 'subagent',
      data: {
        id,
        ...(parentToolId ? { parentToolId } : {}),
        title,
        status: 'running',
        ...(inputText ? { input: inputText } : {}),
        source: 'claude-sdk',
      },
    }];
  }
  if (e.type === 'tool_result' && typeof e.toolId === 'string' && state.known.has(e.toolId)) {
    const output = subagentLineText(e.content);
    return [{
      type: 'capability', kind: 'subagent',
      data: {
        id: e.toolId,
        title: state.titles.get(e.toolId) ?? '子代理',
        status: e.isError ? 'failed' : 'completed',
        ...(output ? { output } : {}),
        source: 'claude-sdk',
      },
    }];
  }
  return [];
}

export function mapClaudeSdkMessage(
  msg: SDKMessage,
  ctx: SendContext,
  queue: AsyncQueue<AgentEvent>,
  stream: StreamTextState
): 'continue' | 'result' {
  const m = msg as unknown as {
    type?: string;
    subtype?: string;
    session_id?: string;
    model?: string;
    message?: unknown;
    event?: unknown;
    /** 子 Agent 的流带这个字段；它的增量不能和主回答共用一份去重缓存 */
    parent_tool_use_id?: string | null;
  };

  if (m.type === 'system' && m.subtype === 'init') {
    queue.push({
      type: 'init',
      sessionId: ctx.sessionId,
      model: m.model ?? ctx.model,
      resumeToken: m.session_id ?? null,
      source: 'native',
    });
    return 'continue';
  }

  if (m.type === 'result') return 'result';

  // P1：`includePartialMessages` 打开后，正文先以流事件到达。
  // 能识别的直接下发；不能识别的继续落到 raw 旁路。
  if (m.type === 'stream_event') {
    // R-20：子 Agent 流事件与主回答是两段独立正文，按 parent_tool_use_id
    // 取独立去重状态，不再整段跳过；message_start 只清对应那一份，互不翻倍。
    const subParent = typeof m.parent_tool_use_id === 'string' && m.parent_tool_use_id
      ? m.parent_tool_use_id
      : undefined;
    const events = mapStreamTextEvent(m, stateFor(stream, subParent), subParent);
    if (events) {
      for (const ev of events) queue.push(ev);
      return 'continue';
    }
  }

  if (m.type === 'assistant' || m.type === 'user') {
    // C5：本轮子代理状态跟着流式状态走，跨消息保留（一轮一条流）。
    const subTrack = (stream.subagents ??= createSubagentTrackState());
    const subParent = typeof m.parent_tool_use_id === 'string' && m.parent_tool_use_id
      ? m.parent_tool_use_id
      : undefined;
    // R-20：子流去重状态独立于主流（且不同 parent 之间也独立）
    const childState = stateFor(stream, subParent);
    const ord = { text: 0, thinking: 0 };
    const annotate = (ev: AgentEvent): AgentEvent | null => {
      if (!subParent) {
        return ev.type === 'text' && m.type === 'assistant' ? { ...ev, fullMessage: true } : ev;
      }
      if (ev.type === 'text' || ev.type === 'thinking') {
        const kind = ev.type;
        const at = streamBlockIndex(childState, kind, ord[kind]++, 0);
        // 子流增量已推过的部分不再由整条 assistant 重推一遍
        const rest =
          kind === 'text'
            ? takeStreamedText(childState, at, ev.content)
            : takeStreamedThinking(childState, at, ev.content);
        if (!rest) return null;
        const trimmed =
          kind === 'text' ? { ...ev, content: rest, fullMessage: true } : { ...ev, content: rest };
        return withParentToolId(trimmed, subParent);
      }
      // 子 Agent / 子任务：tool_use 等事件都归属父 Task 工具
      return withParentToolId(ev, subParent);
    };
    // 与 WorkBuddy 同一套整条签名去重：跨字符串/数组形状与 block index 变化。
    if (m.type === 'assistant' && !subParent) {
      const content = (m.message as { content?: unknown } | undefined)?.content;
      if (isDuplicateWholeMessage(stream, content)) return 'continue';
    }
    const payload = m.type === 'assistant' && !subParent ? dedupeAssistant(m, stream) : m;
    const events = mapClaudeCodeLine(payload);
    const list = Array.isArray(events) ? events : events ? [events] : [];
    for (const ev of list) {
      const annotated = annotate(ev);
      if (!annotated) continue;
      queue.push(annotated);
      // C5：同一条原生消息同时产出主事件与子代理投影；原事件一条不丢。
      for (const sub of subagentEventsForClaude(annotated, subTrack, subParent)) queue.push(sub);
    }
    return 'continue';
  }

  // 未映射的原生消息原样旁路（SDKMessage 有四十多种，逐个手写只会漏）
  queue.push({
    type: 'raw',
    channel: `sdk:${String(m.type ?? 'unknown')}${m.subtype ? `/${String(m.subtype)}` : ''}`,
    payload: msg,
  });
  return 'continue';
}

// 供验收脚本复用探测逻辑（与 sdk.ts 的 getLastAuthUrl 同属探测辅助）
export { bundledBinary };
