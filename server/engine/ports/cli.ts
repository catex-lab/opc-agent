/**
 * 重做 P4：CliPort —— 无双向 control 协议的 CLI（text / jsonl / json-object）。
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
 * ## 双向 control 协议为什么落回 v1
 *
 * 唯一 `bidi: true` 的条目是 `claude`，而它在 v2 下走 ClaudeSdkPort
 * （`sdk.provider === 'claude'`），根本不会进 CliPort。与其在这里写一份
 * 永远走不到的控制协议，不如让 `routes/chat.ts` 对 bidi 显式落回 v1。
 *
 * ## 复用而非复制
 *
 * `def.cli.buildArgs` / `mapLine` / `createMapper` / `extractResumeToken`
 * 直接取自定义表；`childEnv()` / `terminateGracefully()` / `cliRawChannel()`
 * 取自旧适配器。端口只负责「把子进程输出翻成 AgentEvent」。
 */
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { AgentEvent } from '../../agents/types.js';
import type { AgentDefinition, CliSpec } from '../../agents/definitions.js';
import {
  childEnv,
  cliRawChannel,
  describeCliFailure,
  terminateGracefully,
  TERM_GRACE_MS,
} from '../../agents/adapters/cli.js';
import { findExecutable, isUnresolvedShim, killProcessTree, resolveAnyLaunchTarget } from '../../agents/probe.js';
import { withAnswerLanguagePrefix } from '../../answer-language.js';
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
    if (def.cli.bidi) {
      // 见顶注：v2 下 claude 走 SDK 端口；其它 bidi 条目必须先补控制协议再接管
      throw new PortError(`Agent ${def.descriptor.id} 的双向协议尚未迁入 CliPort`, false);
    }
    this.agentId = def.descriptor.id;
    this.agentName = def.descriptor.name || def.descriptor.id;
    this.extraPaths = def.extraPaths ?? [];
    this.spec = def.cli;
    this.opts = opts;
  }

  capabilities(): PortCapabilities {
    return {
      loadSession: typeof this.spec.extractResumeToken === 'function',
      images: false,
      resources: false,
      // B2：按条目看 `--help` 证据，不再一刀切说「CLI 都没有」。
      // 有原生 append 参数的条目由 buildArgs 消费 ctx.systemPrompt；
      // 其余条目的人设仍不下发 —— 声明 false 就是不承诺，不是漏接。
      appendSystemPrompt: this.spec.appendSystemPrompt === true,
      // 非 bidi CLI 靠 --allowedTools 预授权，没有逐次审批回调
      approval: 'none',
      mcp: false,
    };
  }

  async open(ctx: OpenContext): Promise<PortSession> {
    const port = this;
    let token: string | null = ctx.resumeToken || null;
    let child: ChildProcess | null = null;
    let cancelKill: (() => void) | null = null;
    let closed = false;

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
        const text = input
          .map(b => (b.type === 'text' ? b.text : b.type === 'image' ? '[图片已省略]' : `[资源已省略：${b.uri}]`))
          .join('\n');
        const prompt = withAnswerLanguagePrefix(text, ctx.answerLanguage);
        const sc = {
          sessionId: ctx.sessionId,
          prompt,
          cwd: ctx.cwd || process.cwd(),
          memoryCwd: ctx.memoryCwd,
          model: ctx.model,
          // B2：只有声明了原生追加通道的条目才会读它；其余构建器忽略该字段。
          systemPrompt: ctx.systemAppend,
          reasoningEffort: ctx.reasoningEffort,
          resumeToken: ctx.resumeToken,
          permissionMode: ctx.permissionMode,
          // B7：自定义子代理；CliSpec 声明 customSubagents 的构建器才会读它
          customSubagents: ctx.customSubagents,
          allowedTools: ctx.allowedTools,
          answerLanguage: ctx.answerLanguage,
          signal,
        };
        const args = port.spec.buildArgs(prompt, sc);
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
          ...(childEnv(port.agentId) as Record<string, string>),
          ...(target.env ?? {}),
          NO_COLOR: '1',
          FORCE_COLOR: '0',
          OPC_KB_SESSION_ID: ctx.sessionId,
        };
        try {
          child = port.opts.spawnChild
            ? port.opts.spawnChild(args, env)
            : spawn(target.command, [...target.prefixArgs, ...args], {
                cwd: sc.cwd,
                env,
                shell: false,
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
              });
        } catch (err) {
          q.push({ type: 'error', message: `启动失败：${(err as Error).message}` });
          q.close();
          return (yield* q);
        }

        const onAbort = (): void => terminate();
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

        // 局部常量收窄：child 是外层可空引用，闭包里必须钉住本次的进程
        const c = child;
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
              emit(JSON.parse(line));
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

        c.once('close', () => {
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
          if (!signal.aborted) q.push({ type: 'error', message: `CLI 进程错误：${err.message}` });
          q.close();
        });

        try {
          for await (const ev of q) yield ev;
        } finally {
          signal.removeEventListener('abort', onAbort);
          if (!c.killed && typeof c.pid === 'number') killProcessTree(c.pid);
          child = null;
        }
      },

      respondPermission(): boolean {
        // 非 bidi CLI 没有逐次审批通道；返回 false 让上层如实显示「未处理」
        return false;
      },

      async cancel(): Promise<void> {
        terminate();
      },

      resumeToken: () => token,

      async close(): Promise<void> {
        closed = true;
        terminate();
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
