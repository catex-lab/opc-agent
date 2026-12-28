/**
 * Codex SDK 适配器（`@openai/codex-sdk`）。
 *
 * ## 换 SDK 换来什么
 *
 * 原来走 `codex exec --json` 子进程：argv 自己拼、stdin/stdout 自己解析、
 * 续接靠 `exec resume` 子命令。官方 SDK 把这些包成 `Codex.startThread()` /
 * `resumeThread()` + `runStreamed()`，事件是 TypeScript 联合类型
 * （`ThreadEvent`），不需要再从 stdout 里猜行。
 *
 * ## 事件映射为什么复用 `createCodexLineageMapper`
 *
 * SDK 的 `item.started / item.updated / item.completed` 与 CLI 的
 * `--json` 输出是同一份 schema（Trae 同族也共用它）。**文本是累积值**，
 * 必须靠那个带状态的映射器算增量；另写一份只会多一处漏掉 delta。
 *
 * ## 权限：没有交互式审批，只有沙箱
 *
 * `ThreadOptions` 里没有 `canUseTool` 这类回调，只有 `sandboxMode` /
 * `approvalPolicy`。所以：
 *   - 权限模式落到沙箱（与 CLI 通道的 `codexSandboxFor` 同一矩阵）；
 *   - `approvalPolicy` 固定 `never` —— headless 进程没人能应答审批，
 *     用 `on-request` 只会把一轮对话挂死；
 *   - **没有**「本会话始终允许」与逐次门禁回调，这一点不假装支持。
 *
 * A176：`@openai/codex-sdk` 没有 MCP 注入面（ThreadOptions 里没有
 * `mcpServers`），所以 Codex SDK **不接 `kb.search` 工具**，只享受首轮
 * 知识库自动注入。不要在 prompt 里宣称它能调用 kb.search。
 *
 * ## 二进制
 *
 * SDK 依赖 `@openai/codex`，后者按平台分发自带 `codex` 可执行文件；
 * 不需要用户另装 CLI。`OPC_CODEX_SDK_BIN` 只给验收脚本指向桩进程。
 */

import fs from 'node:fs';
import { agentSpawnEnv, credentialLookupEnv, savedBaseUrlFor } from '../../agent-credentials.js';
import { channelProviderKeyForModel } from '../../model-channels.js';
import { normalizeSessionCapabilities, type CapabilityDecl, type CapabilityInput } from '../../../shared/agent-capabilities.js';
import { injectionDeclFor } from '../../extensions/targets.js';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { ThreadEvent, ThreadOptions } from '@openai/codex-sdk';

/**
 * 惰性动态加载 SDK。
 *
 * 为什么不能静态 `import { Codex }`：这个包的 `exports` 只声明了 **import**
 * 条件，没有 require/default。开发态（tsx ESM）没事；打包态 esbuild 把外置
 * 依赖的静态导入降级成 `require()`，CJS 解析直接抛
 * ERR_PACKAGE_PATH_NOT_EXPORTED —— 进程**模块加载时**就崩，安装包打不开。
 * 动态 `import()` 走 import 条件（esbuild 对 node 目标原样保留 import()），
 * 两种形态都能解析；而且只有真正发消息才需要 SDK，顺带省启动耗时。
 */
type CodexSdkModule = typeof import('@openai/codex-sdk');
let sdkPromise: Promise<CodexSdkModule> | null = null;
function loadSdk(): Promise<CodexSdkModule> {
  sdkPromise ??= import('@openai/codex-sdk');
  return sdkPromise;
}
import { AsyncQueue, linkAbort } from '../channel.js';
import { toUnpackedPath } from '../sdkRuntime.js';
import { resolveVendorComponentBinary } from '../vendorComponents.js';
import { createCodexLineageMapper } from '../definitions.js';
import { codexSandboxFor } from '../permissions.js';
import {
  inspectCodexCredentials,
  formatLocalMinute,
  type CredentialVerdict,
} from '../credentialStatus.js';
import { recoveryHintFor } from '../recovery.js';
import { withAnswerLanguagePrefix } from '../../answer-language.js';
import type {
  AgentDescriptor,
  AgentEvent,
  AgentProvider,
  AgentStatus,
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

/**
 * 找 SDK 自带的 codex 可执行文件（平台包里的 vendor/<triple>/bin/codex）。
 *
 * 为什么不 `require.resolve('@openai/codex-sdk')`：那个包的 `exports` 只声明了
 * `"."` 的 **import** 条件，`createRequire` 解析会抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`
 * （实测 A157 第一版就红在这里）。但 `@openai/codex` 没有 exports 字段，
 * 它的 `package.json` 可以正常解析；从它所在的 `@openai` 目录扫同级平台包，
 * 与 SDK 自己的 `resolveCodexExecutable` 一样不依赖入口文件布局。
 */
function bundledBinary(): string | null {
  const override = process.env.OPC_CODEX_SDK_BIN;
  if (override) {
    // 用户给的覆盖路径同样可能是 asar 内的：统一走 toUnpackedPath（见该函数注释）
    const p = toUnpackedPath(override);
    return fs.existsSync(p) ? p : null;
  }

  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  try {
    const codexPkgJson = require.resolve('@openai/codex/package.json');
    const parent = path.dirname(path.dirname(codexPkgJson)); // node_modules/@openai
    for (const name of fs.readdirSync(parent)) {
      if (!name.startsWith('codex-')) continue;
      const vendor = path.join(parent, name, 'vendor');
      if (!fs.existsSync(vendor)) continue;
      for (const triple of fs.readdirSync(vendor)) {
        const candidate = path.join(vendor, triple, 'bin', exe);
        // 打包态：平台包被 smartUnpack 解到 app.asar.unpacked，路径必须改写，
        // 否则 existsSync 为 true 而 spawn ENOENT（实测见 toUnpackedPath 注释）
        if (fs.existsSync(candidate)) return toUnpackedPath(candidate);
      }
    }
  } catch {
    // 打包态布局不同就往下走按需下载目录，不猜 node_modules 里的路径
  }
  // 瘦身批次 2：平台包不再随安装包分发，用户点「下载」后落在 <dataDir>/vendor/codex/
  return resolveVendorComponentBinary('codex');
}

/**
 * 凭据检测结论 → 名册状态。
 *
 * 三条口径写死在这里，供 probe 与「用前校验」共用：
 *   - 过期但有 refresh_token：**仍是可用**，文案写「首次使用会尝试刷新」；
 *   - 过期且没有 refresh_token：`needs-auth`，文案写「需要重新登录」；
 *   - 文件在但读不懂：不假装已登录，也不直接判未登录 —— 让用户重新登录一次。
 */
export function resolveCodexCredential(
  verdict: CredentialVerdict
): Pick<AgentStatus, 'availability' | 'message' | 'probeState'> {
  switch (verdict.state) {
    case 'absent':
      return {
        availability: 'needs-auth',
        message: `未检测到 OpenAI 登录凭据。怎么恢复：${recoveryHintFor('codex')}`,
      };
    case 'unreadable':
      return {
        availability: 'needs-auth',
        message: `OpenAI 凭据文件无法解析（${verdict.reason}），请重新登录。怎么恢复：${recoveryHintFor('codex')}`,
        probeState: 'credential-invalid',
      };
    case 'expired-needs-login':
      return {
        availability: 'needs-auth',
        message: `OpenAI 登录态已过期（${formatLocalMinute(
          new Date(verdict.expiresAt).toISOString()
        )}），且没有可用的刷新令牌，需要重新登录。怎么恢复：${recoveryHintFor('codex')}`,
        probeState: 'credential-invalid',
      };
    case 'expired-refreshable':
      return {
        // 硬要求：有 refresh_token 就不判不可用，宁可显示「过期待刷新」
        availability: 'ready',
        message: `已检测到 OpenAI 登录态，但已过期（${formatLocalMinute(
          new Date(verdict.expiresAt).toISOString()
        )}）；首次使用会尝试刷新（未校验）`,
      };
    case 'present':
      return {
        availability: 'ready',
        message: verdict.expiresAt
          ? `已检测到 OpenAI 凭据（未校验，有效期至 ${formatLocalMinute(
              new Date(verdict.expiresAt).toISOString()
            )}）`
          : '已检测到 OpenAI 凭据（未校验）',
      };
  }
}

export class CodexSdkAdapter implements AgentProvider {
  /** C1：MCP 明确无接口；不因为「别的 SDK 有」就宣称 Codex 也有。 */
  getCapabilities() {
    const unknown: CapabilityDecl = {
      state: 'unknown',
      reason: 'Codex SDK 未暴露该会话控制面，未核验',
      source: 'unverified',
    };
    const input: CapabilityInput = {
      steer: unknown,
      rollback: unknown,
      fork: unknown,
      subagent: unknown,
      plan: unknown,
      // 2026-12-03：`turn.completed.usage` 是**整轮累计**（这轮每次 API 调用的求和），
      // 拿它当上下文占用会把 cache 命中按调用次数重复累加。SDK 的事件里没有
      // 「单次请求的输入侧计数」（`token_count.last_token_usage` 只在 CLI 的
      // JSONL 里出现，SDK 的 ThreadEvent 不转发），所以这里如实保持 unknown。
      contextUsage: {
        state: 'unknown',
        reason: '该 SDK 只回报整轮累计 usage，没有单次请求的输入侧计数，无法投影上下文占用',
        source: 'unverified',
      },
      mode: unknown,
      mcp: {
        state: 'unsupported',
        reason: '@openai/codex-sdk 的 ThreadOptions 没有 mcpServers 字段，不能宣称可用',
        source: 'runtime',
      },
      injection: injectionDeclFor(this.descriptor.id),
    };
    return normalizeSessionCapabilities(input);
  }

  readonly descriptor: AgentDescriptor;
  private status: AgentStatus | null = null;
  private active = new Map<string, { abort: () => void }>();

  constructor(def: AgentDefinition) {
    this.descriptor = def.descriptor;
  }

  async probe(): Promise<AgentStatus> {
    const now = new Date().toISOString();
    const binary = bundledBinary();
    if (!binary) {
      this.status = {
        availability: 'not-installed',
        installed: false,
        message: '运行组件未下载（约 479MB）。在 Agent 详情里下载后即可使用',
        probedAt: now,
      };
      return this.status;
    }
    this.status = {
      ...(credentialLookupEnv('codex').OPENAI_API_KEY
        ? {
            availability: 'ready' as const,
            message: '已通过环境变量配置凭据（未校验）',
            statusSummary: '已通过环境变量配置凭据',
            statusDetail: '未校验',
          }
        : resolveCodexCredential(inspectCodexCredentials())),
      installed: true,
      binaryPath: binary,
      probedAt: now,
    };
    return this.status;
  }

  /**
   * 用前校验：只读凭据文件，不发任何网络请求。
   *
   * 由注册表在「本会话第一次发消息」时调一次；过期且有 refresh_token 时
   * 只更新文案，不撤回可用状态。
   */
  refreshCredential(): AgentStatus | null {
    if (!this.status?.installed) return null;
    const now = new Date().toISOString();
    const envConfigured = Boolean(credentialLookupEnv('codex').OPENAI_API_KEY);
    const resolved: Pick<AgentStatus, 'availability' | 'message' | 'probeState' | 'statusSummary' | 'statusDetail'> =
      envConfigured
        ? {
            availability: 'ready',
            message: '已通过环境变量配置凭据（未校验）',
            statusSummary: '已通过环境变量配置凭据',
            statusDetail: '未校验',
          }
        : resolveCodexCredential(inspectCodexCredentials());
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
    // 绿点回来了就顺手清掉上一次的失败原因；仍失败则保留并补建议
    if (resolved.availability === 'ready') delete next.lastError;
    this.status = next;
    return next;
  }

  async *send(ctx: SendContext): AsyncIterable<AgentEvent> {
    const queue = new AsyncQueue<AgentEvent>();
    const sessionId = ctx.sessionId;
    let aborted = false;
    const controller = new AbortController();

    const abort = () => {
      aborted = true;
      controller.abort();
      queue.close();
    };
    this.active.set(sessionId, { abort });
    const unlinkAbort = linkAbort(ctx.signal, abort);

    const started = Date.now();
    // P5 修1：done 是否已随 turn.completed 推送（防双推）
    let doneSent = false;
    // 每轮新建映射器：累积文本的游标不能跨会话串味
    const mapper = createCodexLineageMapper('Codex');

    void (async () => {
      let tokens = 0;
      try {
        const { Codex } = await loadSdk();
        // 与 v2 app-server 端口同口径：净化后的 env（只带该 Agent 自己的凭据/通道变量）
        // + baseUrl 走 SDK 的 --config openai_base_url 覆盖。
        const rawEnv = agentSpawnEnv(this.descriptor.id, {}, ctx.model);
        const childEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawEnv)) {
          if (typeof v === 'string') childEnv[k] = v;
        }
        const baseUrl = savedBaseUrlFor(this.descriptor.id, ctx.model);
        // 模型通道：config.toml 只写 [model_providers.opc-<id>] 表，不再写顶层
        // model_provider/model（否则用户顶层键被表头吞掉，Codex 报 is ignored）。
        // 本轮选的是通道模型时用 --config 把 provider 指到受管表；普通模型不覆盖，
        // 沿用用户自己的 Codex 配置。
        const providerKey = channelProviderKeyForModel(this.descriptor.id, ctx.model);
        const codex = new Codex({
          ...bundledPathOption(),
          env: childEnv,
          ...(baseUrl ? { baseUrl } : {}),
          ...(providerKey ? { config: { model_provider: providerKey } } : {}),
        });
        // 续接时**不传** sandboxMode：`codex exec resume` 没有这个选项，
        // 传了只会让续接失败；沿用创建会话时的沙箱（与 CLI 通道一致）。
        const threadOptions: ThreadOptions = {
          workingDirectory: ctx.cwd || process.cwd(),
          // headless 没人能应答审批；沙箱才是真正的约束
          approvalPolicy: 'never',
          skipGitRepoCheck: true,
          ...(ctx.model ? { model: ctx.model } : {}),
          ...(ctx.reasoningEffort
            ? { modelReasoningEffort: ctx.reasoningEffort as ThreadOptions['modelReasoningEffort'] }
            : {}),
          ...(!ctx.resumeToken && codexSandboxFor(ctx.permissionMode)
            ? { sandboxMode: codexSandboxFor(ctx.permissionMode)! }
            : {}),
        };

        const thread = ctx.resumeToken
          ? codex.resumeThread(ctx.resumeToken, threadOptions)
          : codex.startThread(threadOptions);

        // A209：Codex SDK 的 ThreadOptions 没有系统提示面，只能像 CLI 一样
        // 把回答语言并入本轮 prompt（自动档原样返回，不加字节）。
        const { events } = await thread.runStreamed(
          withAnswerLanguagePrefix(ctx.prompt, ctx.answerLanguage),
          { signal: controller.signal }
        );

        for await (const event of events) {
          if (aborted) break;
          if (event.type === 'thread.started') {
            queue.push({
              type: 'init',
              sessionId: ctx.sessionId,
              model: ctx.model,
              resumeToken: event.thread_id,
              source: 'native',
            });
            continue;
          }
          /**
           * Codex 的 ThreadEvent 没有 token 级正文增量：`turn.started` 之后
           * 要等到整段 `item.completed` 才有正文（实测首正文 22.5 秒）。
           *
           * 这段时间**不推任何占位文案**（2026-11-15）：界面已有「正在处理」
           * 的运行态，再补一条「此通道不流式输出」的灰色胶囊，只是把等待
           * 解释了一遍，既占版面又像故障提示。等待由组件自身的运行态表达。
           */
          if (event.type === 'turn.started') {
            continue;
          }
          if (event.type === 'turn.completed') {
            const u = event.usage;
            tokens = Number(u.input_tokens ?? 0) + Number(u.output_tokens ?? 0);
            // P5 修1：turn.completed = 语义整轮结束（usage 已在手）——done
            // **在这里推**，不等事件流排干。实测网关拖着不关流时，正文已
            // 显示、计时还在虚跑 10 秒+。turn 之后的事件（如果有）丢弃。
            doneSent = true;
            queue.push({
              type: 'done',
              durationMs: Date.now() - started,
              ...(tokens > 0 ? { tokens } : {}),
            });
            break;
          }
          // 未知事件走原生旁路，保证「不折损」
          const mapped = mapper(event as unknown);
          if (Array.isArray(mapped)) {
            for (const ev of mapped) queue.push(ev);
          } else if (mapped) {
            queue.push(mapped);
          } else if (
            event.type !== 'item.started' &&
            event.type !== 'item.updated' &&
            event.type !== 'item.completed'
          ) {
            queue.push({
              type: 'raw',
              channel: `sdk:${String((event as ThreadEvent).type)}`,
              payload: event,
            });
          }
        }

        if (!aborted) {
          queue.push({
            type: 'done',
            durationMs: Date.now() - started,
            ...(tokens > 0 ? { tokens } : {}),
          });
        }
      } catch (err) {
        if (!aborted) {
          queue.push({
            type: 'error',
            message: (err as Error)?.message || String(err),
          });
        }
      } finally {
        // P5 修1：done 已在 turn.completed 语义结束时推过（doneSent），
        // 这里只为「流异常结束且没到过 turn.completed」的路径兜底。
        if (!aborted && !doneSent) {
          queue.push({ type: 'done', durationMs: Date.now() - started });
        }
        queue.close();
      }
    })();

    try {
      for await (const ev of queue) yield ev;
    } catch (err) {
      yield { type: 'error', message: (err as Error).message || String(err) };
    } finally {
      unlinkAbort();
      if (this.active.get(sessionId)?.abort === abort) this.active.delete(sessionId);
    }
  }

  abort(sessionId: string): void {
    this.active.get(sessionId)?.abort();
    this.active.delete(sessionId);
  }

  dispose(): void {
    for (const entry of this.active.values()) entry.abort();
    this.active.clear();
  }
}

/** SDK 构造参数：有桩二进制时指过去，否则让它自己解析平台包 */
function bundledPathOption(): { codexPathOverride?: string } {
  const binary = bundledBinary();
  return binary ? { codexPathOverride: binary } : {};
}

export { bundledBinary };
