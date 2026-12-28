/**
 * 重做 P4：CliPort —— CLI 通道端口（text / jsonl / json-object / bidi）。
 *
 * ## 为什么不照搬 `agents/adapters/cli.ts` 的 send()
 *
 * 旧 send() 把三件事搅在一起：进程启动/解析（翻译）、总墙钟 60 分钟 +
 * 空闲 15 分钟 + 终止宽限（活性）、控制协议审批。新执行层只允许第三类留在
 * 端口，前两类的判活全部归 RunSupervisor：
 *   · 没有 `DEFAULT_TIMEOUT_MS`（总时长）—— 新引擎默认不设上限；
 *   · 没有 `DEFAULT_IDLE_TIMEOUT_MS` / `armIdleCheck()` —— 空闲只判一次；
 *   · **保留** `terminateGracefully()` 里的 `KILL_SETTLE_MS`：那是「进程树
 *     清理握手」，不是活性判断，用户已明确同意保留。删掉会造成「点停止
 *     但子进程还活着」的假成功。
 *
 * ## 双向 control 协议（2026-12-27 迁入）
 *
 * 唯一 `bidi: true` 的条目是 `claude`。它从 SDK 通道改回 CLI 通道后，v2 执行
 * 层必须自己承载双向协议（`--input-format stream-json` + `can_use_tool` 逐次
 * 审批 + interrupt）。协议编解码复用 `agents/adapters/claude-control.ts`，
 * 审批判定复用 `sdkApproval.ts` 的 `createCanUseToolBridge`（与 SDK 通道同一
 * 套四道闸门与同一形状的 permission_request 事件）；非 bidi 条目的行为与
 * 迁移前逐字一致。
 *
 * ## 复用而非复制
 *
 * `def.cli.buildArgs` / `mapLine` / `createMapper` / `extractResumeToken`
 * 直接取自定义表；`childEnv()` / `terminateGracefully()` / `cliRawChannel()`
 * 取自旧适配器。端口只负责「把子进程输出翻成 AgentEvent」。
 */
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams, type StdioOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentEvent, PermissionDecision, SendContext } from '../../agents/types.js';
import type { AgentDefinition, CliSpec } from '../../agents/definitions.js';
import {
  childEnv,
  cliRawChannel,
  describeCliFailure,
  terminateGracefully,
  TERM_GRACE_MS,
} from '../../agents/adapters/cli.js';
import { PendingReplies } from '../../agents/channel.js';
import {
  buildStdinUserMessage,
  classifyControlMessage,
  buildControlResponse,
  buildControlError,
  buildInterruptRequest,
  type ControlAsk,
} from '../../agents/adapters/claude-control.js';
import { createCanUseToolBridge } from '../../agents/adapters/sdkApproval.js';
import { CLI_PERMISSION_OPTIONS } from '../../../shared/permissions.js';
import { credentialEnvFor } from '../../agent-credentials.js';
import { channelEnvFor } from '../../model-channels.js';
import { dataDirPath } from '../../paths.js';
import { withMemoryContext } from '../../memory.js';
import { withExtensionsContext } from '../../extensions/inject.js';
import { withAnswerLanguage, withAnswerLanguagePrefix } from '../../answer-language.js';
import { findExecutable, isUnresolvedShim, killProcessTree, resolveAnyLaunchTarget } from '../../agents/probe.js';
import { startCliLogWatch } from './cli-log-watch.js';
import {
  PortError,
  type AgentPort,
  type OpenContext,
  type PortCapabilities,
  type PortSession,
  type PromptBlock,
} from '../types.js';

export interface CliPortOptions {
  /** 测试接缝：用假子进程（闸门不发真实 CLI 调用） */
  spawnChild?: (args: string[], env: Record<string, string>) => ChildProcessWithoutNullStreams;
  /** 覆盖可执行文件（自检 / 桩进程） */
  binPath?: string;
  /** 测试接缝：覆盖日志监护目录（默认取 spec.logDir） */
  logWatchDir?: string;
}

/**
 * Claude CLI 的 ANTHROPIC_BASE_URL 规范化：去掉末尾斜杠与 `/v1`。
 *
 * Claude Code 自己会在基址后拼 `/v1/messages`；用户（或中转站文档）常把
 * `https://host/v1` 填进来，结果请求打到 `/v1/v1/messages` 直接 404。
 * 只对 Claude 的注入值做这一步，不影响其它 Agent。
 */
export function normalizeAnthropicBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
}

/**
 * 把 OPC 管理的 Anthropic 凭据/模型通道写成临时 settings 文件，经
 * `--settings <file>` 传给 claude。
 *
 * 为什么需要：Claude Code 会把 `~/.claude/settings.json` 的 `env` 段应用到
 * 进程环境，且**优先级高于进程环境变量** —— 只靠 spawn env 注入时，用户
 * 本地 settings.json 里的旧网关地址/Key 会把 OPC 的凭据与模型通道盖掉。
 * `--settings` 与用户 settings 合并、且以本文件为准（2026-12-27 实测）。
 * 写临时文件而不是内联 JSON，避免 Key 出现在进程命令行里；0600 权限，
 * 进程结束即删。
 */
function writeClaudeSettingsOverride(env: Record<string, string>): string | null {
  const dir = path.join(dataDirPath, 'tmp');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `claude-settings-${randomUUID()}.json`);
    fs.writeFileSync(file, JSON.stringify({ env }), { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

export class CliPort implements AgentPort {
  readonly agentId: string;
  private readonly agentName: string;
  private readonly extraPaths: string[];
  private readonly spec: CliSpec;
  private readonly opts: CliPortOptions;

  constructor(def: AgentDefinition, opts: CliPortOptions = {}) {
    if (!def.cli) {
      throw new PortError(`Agent ${def.descriptor.id} 没有 CLI 规格`, false);
    }
    this.agentId = def.descriptor.id;
    this.agentName = def.descriptor.name || def.descriptor.id;
    this.extraPaths = def.extraPaths ?? [];
    this.spec = def.cli;
    this.opts = opts;
  }

  capabilities(): PortCapabilities {
    const bidi = this.spec.bidi === true;
    return {
      loadSession: typeof this.spec.extractResumeToken === 'function',
      images: false,
      resources: false,
      // B2：按条目看 `--help` 证据，不再一刀切说「CLI 都没有」。
      // 有原生 append 参数的条目由 buildArgs 消费 ctx.systemPrompt；
      // 其余条目的人设仍不下发 —— 声明 false 就是不承诺，不是漏接。
      appendSystemPrompt: this.spec.appendSystemPrompt === true,
      // bidi（Claude）逐次审批走 control 协议；非 bidi 靠 --allowedTools 预授权
      approval: bidi ? 'interactive' : 'none',
      mcp: bidi,
    };
  }

  async open(ctx: OpenContext): Promise<PortSession> {
    const port = this;
    let token: string | null = ctx.resumeToken || null;
    let child: ChildProcess | null = null;
    let cancelKill: (() => void) | null = null;
    let closed = false;
    /** bidi：答复槽属于会话（跨轮复用），由 respondPermission 兑现 */
    const replies = new PendingReplies<PermissionDecision>();
    /** bidi：「本会话始终允许 / 始终拒绝」记忆（与 SDK 通道同语义） */
    const approvalMemory = { allow: new Set<string>(), deny: new Set<string>() };
    /** bidi：当前轮的 stdin（中断 / 权限应答写入用） */
    let currentStdin: NodeJS.WritableStream | null = null;
    /** bidi：临时 --settings 文件，进程结束即删 */
    let settingsFile: string | null = null;

    const cleanupSettingsFile = (): void => {
      if (!settingsFile) return;
      try {
        fs.unlinkSync(settingsFile);
      } catch {
        /* 已删 / 不可删都忽略 */
      }
      settingsFile = null;
    };

    const terminate = (): void => {
      const c = child!;
      if (!c || c.killed) return;
      // 保留清理握手：SIGTERM → 宽限 → SIGKILL，并等 stdout/stderr 句柄结算。
      cancelKill?.();
      cancelKill = terminateGracefully(c, TERM_GRACE_MS);
    };

    return {
      async *send(input: PromptBlock[], signal: AbortSignal): AsyncIterable<AgentEvent> {
        if (closed) throw new PortError('CLI 端口已关闭', false);
        const q = new EventQueue();
        const startedAt = Date.now();
        const bidi = port.spec.bidi === true;
        const text = input
          .map(b => (b.type === 'text' ? b.text : b.type === 'image' ? '[图片已省略]' : `[资源已省略：${b.uri}]`))
          .join('\n');
        const prompt = withAnswerLanguagePrefix(text, ctx.answerLanguage);
        // bidi（Claude）：人设 / 记忆 / 扩展 / 回答语言与 SDK 通道同序装配，
        // 经 `--append-system-prompt` 追加到原生系统提示之后。非 bidi 保持原样。
        const bidiSystemPrompt = bidi
          ? withAnswerLanguage(
              withExtensionsContext(withMemoryContext(ctx.systemAppend || '', ctx.memoryCwd), port.agentId),
              ctx.answerLanguage
            )
          : undefined;
        const sc = {
          sessionId: ctx.sessionId,
          prompt,
          cwd: ctx.cwd || process.cwd(),
          memoryCwd: ctx.memoryCwd,
          model: ctx.model,
          // B2：只有声明了原生追加通道的条目才会读它；其余构建器忽略该字段。
          systemPrompt: bidi ? bidiSystemPrompt : ctx.systemAppend,
          reasoningEffort: ctx.reasoningEffort,
          resumeToken: ctx.resumeToken,
          permissionMode: ctx.permissionMode,
          // B7：自定义子代理；CliSpec 声明 customSubagents 的构建器才会读它
          customSubagents: ctx.customSubagents,
          allowedTools: ctx.allowedTools,
          answerLanguage: ctx.answerLanguage,
          signal,
        };
        const args = bidi
          ? port.spec.buildArgs(prompt, { ...sc, inputFormat: 'stream-json' as const })
          : port.spec.buildArgs(prompt, sc);
        q.push({
          type: 'init',
          sessionId: ctx.sessionId,
          model: ctx.model,
          source: port.spec.parse === 'text' ? 'parsed_text' : 'structured_cli',
        });

        const bin = port.opts.binPath ?? findExecutable(port.spec.bin, port.extraPaths, port.spec.binExts ?? []);
        if (!bin) {
          q.push({ type: 'error', message: `Agent ${port.agentId} 的可执行文件未找到` });
          q.close();
          return (yield* q);
        }
        /* Windows 的 npm 垫片：`opencode` 在 PATH 上只有 `.cmd`（外加一个无扩展名的
           bash 脚本），Node 20+ 对 `.cmd` 直接 spawn 会**同步抛 EINVAL**
           （CVE-2024-27980 的硬化）。必须先解析成「node <真实入口>」再 spawn ——
           与 v1 `agents/adapters/cli.ts` 共用同一个解析器，否则同一条 CLI 在 v1 能跑、
           在 v2 报「启动失败：spawn EINVAL」。 */
        const target = resolveAnyLaunchTarget(bin);
        /* 这一层原先只看「垫片能不能解析」，从不看 `target.problem`：垫片指向
           的文件不存在时会被原样 spawn，表现成一条毫无信息量的 `spawn EINVAL`。
           先拦 problem，把原因直接写进错误气泡。 */
        if (target.problem) {
          q.push({ type: 'error', message: `${port.agentId} 无法启动：${target.problem}` });
          q.close();
          return (yield* q);
        }
        if (isUnresolvedShim(target, bin)) {
          q.push({
            type: 'error',
            message: `${port.agentId} 的启动垫片无法解析（${bin}）：请在设置里改用可执行文件的完整路径`,
          });
          q.close();
          return (yield* q);
        }
        const env: Record<string, string> = {
          ...(childEnv(port.agentId, ctx.model) as Record<string, string>),
          ...(target.env ?? {}),
          NO_COLOR: '1',
          FORCE_COLOR: '0',
          OPC_KB_SESSION_ID: ctx.sessionId,
        };
        /* Claude CLI 专属：`~/.claude/settings.json` 的 `env` 会覆盖进程环境变量，
           OPC 管理的凭据 / 模型通道必须经 `--settings` 覆盖才生效；基址同时去掉
           末尾 `/v1`（claude CLI 自己拼 `/v1/messages`）。只对 claude 生效。 */
        if (port.agentId === 'claude') {
          // 本轮模型属于通道才注入通道 Key/baseURL（`--settings` 优先级高于进程 env）；
          // 选自带模型时回落登录配置（credentialEnvFor），不被通道接管。
          const opcEnv = {
            ...credentialEnvFor(port.agentId),
            ...channelEnvFor(port.agentId, ctx.model),
          };
          const override: Record<string, string> = {};
          for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
            const v = (opcEnv[k] ?? '').trim();
            if (v) override[k] = v;
          }
          const base = (opcEnv.ANTHROPIC_BASE_URL ?? '').trim();
          if (base) override.ANTHROPIC_BASE_URL = normalizeAnthropicBaseUrl(base);
          if (Object.keys(override).length) {
            settingsFile = writeClaudeSettingsOverride(override);
            if (settingsFile) args.push('--settings', settingsFile);
          }
        }
        const stdio = (bidi ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe']) as StdioOptions;
        try {
          child = port.opts.spawnChild
            ? port.opts.spawnChild(args, env)
            : spawn(target.command, [...target.prefixArgs, ...args], {
                cwd: sc.cwd,
                env,
                shell: false,
                windowsHide: true,
                stdio,
              });
        } catch (err) {
          cleanupSettingsFile();
          q.push({ type: 'error', message: `启动失败：${(err as Error).message}` });
          q.close();
          return (yield* q);
        }

        // 局部常量收窄：child 是外层可空引用，闭包里必须钉住本次的进程
        const c = child;
        currentStdin = bidi ? ((c.stdin as NodeJS.WritableStream | null) ?? null) : null;
        const writeStdinLine = (line: string): void => {
          try {
            currentStdin?.write(line + '\n');
          } catch {
            /* 对端已死，忽略 —— 终止链会收尸 */
          }
        };
        const endStdin = (): void => {
          if (!bidi) return;
          const stdin = currentStdin as (NodeJS.WritableStream & { destroyed?: boolean }) | null;
          if (!stdin || stdin.destroyed) return;
          try {
            stdin.end();
          } catch {
            /* 已经断了，忽略 */
          }
        };
        if (bidi) {
          // stdin 的 EPIPE 是**异步**事件（进程死了之后一次迟到的 write 才会触发），
          // try/catch 拦不住；不挂监听会以 unhandled 'error' 把服务端炸掉。
          c.stdin?.on('error', () => {
            /* 对端没了，忽略 */
          });
          try {
            c.stdin?.write(buildStdinUserMessage(prompt) + '\n');
          } catch (err) {
            cleanupSettingsFile();
            q.push({ type: 'error', message: `写入 stdin 失败：${(err as Error).message}` });
            q.close();
            return (yield* q);
          }
        }

        const onAbort = (): void => {
          if (bidi) {
            // 先按 control 协议礼貌中断（CLI 有机会停在这一轮），再走终止链兜底。
            writeStdinLine(buildInterruptRequest());
            replies.clear(ctx.sessionId);
          }
          terminate();
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });

        let lineBuf = '';
        let jsonBuf = '';
        let stderrBuf = '';
        let sawDone = false;
        let sawError = false;
        let lastUsage: { cost?: number; tokens?: number } = {};
        const mapLine = port.spec.createMapper?.() ?? port.spec.mapLine;
        const emit = (obj: unknown): void => {
          if (obj && typeof obj === 'object') {
            const u = obj as { usage?: { cost?: number; tokens?: number } };
            if (u.usage && typeof u.usage === 'object') {
              if (typeof u.usage.cost === 'number') lastUsage.cost = u.usage.cost;
              if (typeof u.usage.tokens === 'number') lastUsage.tokens = u.usage.tokens;
            }
            const t = port.spec.extractResumeToken?.(obj);
            if (t && t !== token) {
              token = t;
              q.push({ type: 'init', sessionId: ctx.sessionId, resumeToken: t });
            }
          }
          if (!mapLine) return;
          const mapped = mapLine(obj);
          for (const ev of Array.isArray(mapped) ? mapped : mapped ? [mapped] : []) {
            if (ev.type === 'done') sawDone = true;
            if (ev.type === 'error') sawError = true;
            q.push(ev);
          }
        };

        /* bidi：can_use_tool 逐次审批。判定走与 SDK 通道同一个桥（场景白名单 →
           高危门禁 → bypass → 自动允许 → 持久授权 → 本会话记忆 → 弹给用户），
           事件形状与 SDK 通道一致（permission_request + respondPermission）。 */
        const sendCtx: SendContext = {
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
          signal,
        };
        const bridge = bidi
          ? createCanUseToolBridge({
              queue: { push: (ev: AgentEvent) => q.push(ev) } as never,
              replies,
              memory: approvalMemory,
              ctx: sendCtx,
              sessionId: ctx.sessionId,
              agentId: port.agentId,
              options: CLI_PERMISSION_OPTIONS,
              expiresInMs: 0,
            })
          : null;
        const handleControlAsk = (ask: ControlAsk): void => {
          if (!bridge) return;
          if (ask.kind === 'can_use_tool') {
            const toolUseEcho = ask.toolUseId ? { toolUseID: ask.toolUseId } : {};
            void bridge(ask.toolName, ask.input, { toolUseID: ask.toolUseId })
              .then(res => {
                if (res.behavior === 'allow') {
                  writeStdinLine(
                    buildControlResponse(ask.requestId, {
                      behavior: 'allow',
                      updatedInput: res.updatedInput ?? ask.input,
                      ...toolUseEcho,
                    })
                  );
                } else {
                  writeStdinLine(
                    buildControlResponse(ask.requestId, {
                      behavior: 'deny',
                      message: res.message,
                      ...toolUseEcho,
                    })
                  );
                }
              })
              .catch(err => {
                // 判定本身抛错（不该发生）也必须应答 —— 否则 CLI 会一直等
                writeStdinLine(buildControlError(ask.requestId, `权限判定失败：${(err as Error).message}`));
              });
            return;
          }
          if (ask.kind === 'interrupt') {
            // 本端没发起过中断；空载荷即「已受理」
            writeStdinLine(buildControlResponse(ask.requestId, {}));
            return;
          }
          // 认识但没实现：明确回错，不装聋
          writeStdinLine(buildControlError(ask.requestId, `未实现的控制请求：${ask.subtype}`));
        };

        c.stdout?.setEncoding('utf8');
        c.stderr?.setEncoding('utf8');
        c.stdout?.on('data', (chunk: string) => {
          if (port.spec.parse === 'json-object') {
            jsonBuf += chunk;
            return;
          }
          lineBuf += chunk;
          let i: number;
          while ((i = lineBuf.indexOf('\n')) >= 0) {
            const line = lineBuf.slice(0, i).trim();
            lineBuf = lineBuf.slice(i + 1);
            if (!line) continue;
            if (port.spec.parse === 'text') {
              q.push({ type: 'text', content: line });
              continue;
            }
            try {
              const obj = JSON.parse(line) as unknown;
              if (bidi) {
                // 控制消息不是普通事件 —— 喂给 mapLine 只会被丢掉，请求永远挂着。
                const ask = classifyControlMessage(obj);
                if (ask) {
                  handleControlAsk(ask);
                  continue;
                }
                // result 行 = 整轮结束：关 stdin 让 CLI 自己退。
                if ((obj as { type?: unknown }).type === 'result') endStdin();
              }
              emit(obj);
            } catch {
              q.push({ type: 'raw', channel: cliRawChannel(line), payload: line });
            }
          }
        });
        c.stderr?.on('data', (chunk: string) => {
          stderrBuf += chunk;
          if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
          // 长构建/测试期间进度常走 stderr，转发为 raw 让 Supervisor 重置空闲窗口
          const trimmed = chunk.trim();
          if (trimmed) q.push({ type: 'raw', channel: 'cli:stderr', payload: trimmed.slice(0, 500) });
        });

        /* OpenCode 系（配了 logDir 的 CLI）免费额度耗尽时只写自己的日志，stdout/stderr
           全静默且进程不退出。事件驱动尾随新增日志行，命中本轮归属的致命错误立刻
           报错并走终止链（无 setInterval/setTimeout，活性计时仍只归 Supervisor）。 */
        const logWatchDir = port.opts.logWatchDir ?? port.spec.logDir;
        let logWatch: { stop(): void; poll(): void } | null = null;
        if (logWatchDir && !bidi) {
          logWatch = startCliLogWatch({
            dir: logWatchDir,
            agentName: port.agentName,
            model: ctx.model,
            getSessionToken: () => token,
            onFatal: message => {
              if (sawDone || sawError || signal.aborted) return;
              sawError = true;
              q.push({ type: 'error', message });
              q.close();
              terminate();
            },
          });
        }
        const stopLogWatch = (): void => {
          logWatch?.stop();
          logWatch = null;
        };

        c.once('close', () => {
          stopLogWatch();
          cleanupSettingsFile();
          currentStdin = null;
          if (port.spec.parse === 'json-object' && jsonBuf.trim()) {
            try {
              emit(JSON.parse(jsonBuf));
            } catch {
              q.push({ type: 'raw', channel: 'cli:json-object', payload: jsonBuf.slice(0, 4000) });
            }
          } else if (lineBuf.trim()) {
            const tailLine = lineBuf.trim();
            lineBuf = '';
            if (port.spec.parse === 'text') {
              q.push({ type: 'text', content: tailLine });
            } else {
              try {
                emit(JSON.parse(tailLine));
              } catch {
                q.push({ type: 'raw', channel: cliRawChannel(tailLine), payload: tailLine });
              }
            }
          }
          // 先报错再收尾 done，避免 done 抢在 error 前面
          if (!sawError && !signal.aborted && c.exitCode) {
            q.push({
              type: 'error',
              message: describeCliFailure({
                agentId: port.agentId,
                name: port.agentName,
                code: c.exitCode,
                stderrTail: stderrBuf,
                logDirs: port.spec.logDir ? [port.spec.logDir] : [],
              }),
            });
            sawError = true;
          }
          if (!sawDone && !signal.aborted && !sawError) {
            q.push({
              type: 'done',
              durationMs: Date.now() - startedAt,
              ...lastUsage,
            });
          }
          q.close();
        });
        c.once('error', err => {
          stopLogWatch();
          if (!signal.aborted) q.push({ type: 'error', message: `CLI 进程错误：${err.message}` });
          q.close();
        });

        try {
          for await (const ev of q) yield ev;
        } finally {
          stopLogWatch();
          signal.removeEventListener('abort', onAbort);
          if (!c.killed && typeof c.pid === 'number') killProcessTree(c.pid);
          child = null;
          currentStdin = null;
          cleanupSettingsFile();
        }
      },

      respondPermission(requestId: string, decision: PermissionDecision): boolean {
        // 非 bidi CLI 没有逐次审批通道，replies 为空 → 返回 false 让上层如实显示「未处理」
        return replies.settle(requestId, decision);
      },

      async cancel(): Promise<void> {
        if (port.spec.bidi === true) {
          try {
            currentStdin?.write(buildInterruptRequest() + '\n');
          } catch {
            /* 进程已死，忽略 */
          }
          replies.clear(ctx.sessionId);
        }
        terminate();
      },

      resumeToken: () => token,

      async close(): Promise<void> {
        closed = true;
        replies.clear(ctx.sessionId);
        terminate();
        cleanupSettingsFile();
      },
    };
  }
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
