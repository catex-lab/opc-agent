/**
 * CLI 适配器：把任意「命令行 Agent」包装成统一的 AgentEvent 流。
 *
 * 安全要点（这是本适配器最重要的设计约束）：
 *   用户输入（prompt）会原封不动地作为 argv 的一个元素传给子进程，
 *   **绝不经过 shell**。具体做法是先解析 npm 生成的 `.cmd` 垫片、
 *   拿到真实的 JS 入口，然后直接 `node <entry.js> ...args`。
 *   这样既绕开了 Windows 上 cmd.exe 的引号转义地狱，也从根上
 *   消除了命令注入（`; rm -rf` 之类只会被当成普通文本参数）。
 */

import { spawn, type ChildProcess, type ChildProcessByStdio } from 'child_process';
import { normalizeSessionCapabilities, type CapabilityDecl, type CapabilityInput } from '../../../shared/agent-capabilities.js';
import { injectionDeclFor } from '../../extensions/targets.js';
import type { Readable, Writable } from 'stream';
import { randomUUID } from 'crypto';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { AsyncQueue, PendingReplies, linkAbort } from '../channel.js';
import { decideToolAccess } from '../toolPolicy.js';
import { evaluateToolCall } from '../permission-gate.js';
import { currentPermissionRules } from '../../permission-rules.js';
// 「该 Agent 永久」的落库查询（2026-11-12 变体 A）。CLI 目录只有 allow/deny
// 两档、弹不出范围选择器，但授权检查在公共路径上：有授权就自动放行，无授权照旧问。
import { hasAgentGrant } from '../../permission-grants.js';
import { agentChildEnv } from '../../child-env.js';
import { agentSpawnEnv, credentialLookupEnv } from '../../agent-credentials.js';
import {
  CLI_PERMISSION_OPTIONS,
  buildDenialMessage,
  reasonCodeOfKind,
} from '../../../shared/permissions.js';
import {
  inspectKimiCodeCredentials,
  inspectClaudeCredentials,
  inspectClaudeSettingsCredential,
  formatLocalMinute,
  type CredentialVerdict,
} from '../credentialStatus.js';
import { resolveCliCredentialSources } from '../credentialSources.js';
import { runCliAuthProbe } from '../authProbe.js';
import { appendFailureAdvice, recoveryHintFor } from '../recovery.js';
import { withAnswerLanguagePrefix } from '../../answer-language.js';
import type { AgentDefinition, CliSpec } from '../definitions.js';
import {
  findExecutable,
  resolveAnyLaunchTarget,
  isUnresolvedShim,
  isIdeLauncher,
  probeVersion,
  PROBE_VERSION_TIMEOUT_MS,
  PROBE_VERSION_RETRY_MS,
  expandPath,
  shortcutInstallRoot,
  allHostsUnreachable,
  type LaunchTarget,
} from '../probe.js';
import type {
  AgentEvent,
  AgentProvider,
  AgentStatus,
  AgentDescriptor,
  PermissionDecision,
  SendContext,
} from '../types.js';
import {
  buildStdinUserMessage,
  classifyControlMessage,
  buildControlResponse,
  buildControlError,
  buildInterruptRequest,
  type CanUseToolAsk,
  type ControlAsk,
} from './claude-control.js';

/** 去掉终端颜色 / 光标控制序列 */
const ANSI_RE = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

/**
 * 单次 CLI 调用的**总墙钟兜底**（含全部工具步骤）。
 *
 * 2026-11-20 用户实测反馈后重定义：原默认 480 秒是「整条指令」的墙钟超时，
 * 但编码类 Agent（Pi/Codex/Kimi…）一轮跑 23 步改 5 个文件轻松超过 8 分钟，
 * 被这堵墙无差别击杀（「Pi 超过 480 秒仍未完成，已终止」）。Codex/Hermes/
 * ZCode 等的口径都是**每一步/静默**计时，从不按整条指令掐表。
 *
 * 现口径：流式协议（jsonl/text）由 DEFAULT_IDLE_TIMEOUT_MS 判生死 —— 任何
 * stdout/stderr 输出都重置；本值降级为失控兜底（进程哪怕一直吐进度也最多
 * 跑这么久），默认 60 分钟。仍可被 spec.timeoutMs / OPC_CLI_TOTAL_TIMEOUT_MS
 * 覆盖。导出给闸门断言。
 */
export const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * 静默上限：流式协议下连续这么久没有任何输出（stdout/stderr 都算「活着」）
 * 才判死。默认 15 分钟 —— 2026-11-21 用户拍板再次放宽：无人值守跑长任务
 * 是核心场景，「工具静默几分钟」是合法工作状态（Pi 的 tool_execution_start
 * → end 之间、非流式网关的等待期都可能整段无声），宁可晚判死也不误杀；
 * 真卡死仍有总墙钟兜底 + 可随时手动停止。
 *
 * `json-object`（单次模式，进程结束前没有任何增量输出）不适用静默判定，
 * 只受总墙钟约束 —— 那类 Agent 的 spec 自带更长的 timeoutMs（如 zcode 15
 * 分钟）。可被 spec.idleTimeoutMs / OPC_CLI_IDLE_TIMEOUT_MS 覆盖。
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;

/** 总墙钟 / 静默上限的环境变量覆盖（>0 才生效；闸门与部署调参用） */
const ENV_TOTAL_TIMEOUT_MS = Number(process.env.OPC_CLI_TOTAL_TIMEOUT_MS) || 0;
const ENV_IDLE_TIMEOUT_MS = Number(process.env.OPC_CLI_IDLE_TIMEOUT_MS) || 0;

/**
 * A106：优雅中止的宽限窗（毫秒）。
 * 先 SIGTERM 让 CLI 自己收尾，宽限到头仍不退才 SIGKILL。
 */
export const TERM_GRACE_MS = 3000;

/**
 * A205：终止后的有界收尾窗（毫秒）。
 *
 * 为什么必须有它：Windows 上只杀直接子进程时，它拉起的 bash/PowerShell
 * 孙进程会继承 stdout/stderr 句柄。孙进程不死，Node 的 `close` 就永远不触发
 * —— 这一轮会一直挂着不结算，而超时后工具还在后台跑。
 * 终止后最多等这么久，等不到 `close` 就主动断开读端并结算，账必须当场结掉。
 *
 * 注：2026-11-03 的真机取证（qoder-cn）显示，用户看到的「14m5s」是
 * 两个并行工具各自 ~7 分钟、时长求和得到，墙钟其实正好 480 秒；
 * 这一层是防御性兜底，不是那次现象的直接原因。
 */
const KILL_SETTLE_MS = 5000;

/**
 * A106：双向模式下权限请求的等待上限。
 * 与 SdkAdapter 保持同值同语义（超时按拒绝计），前端提示文案也一致。
 */
const PERMISSION_TIMEOUT = 5 * 60 * 1000;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

/**
 * A106：优雅终止子进程 —— 先 SIGTERM，宽限到头仍不退再 SIGKILL。
 *
 * 为什么抽成模块级函数：send() 的终止链、generator 的 finally 兜底、
 * abort() 三处都要用。曾经只有 send() 会 kill，abort() 是另一种死法 ——
 * 两份实现必然漂移，所以收成一处。
 *
 * timers 可注入是为了**不起真进程也能测**（见 scripts/verify-a106-*.ts）。
 *
 * ⚠️ Windows 现实（写下来避免以后误判「改了没生效」）：Node 在 Windows 上
 * 把 SIGTERM 也映射到 TerminateProcess，没有真正的优雅窗口 —— 这条只在
 * macOS/Linux 实际生效；Windows 上行为与直接 kill 一致，但升级计时器
 * 保证了不会留下退不掉的进程。
 *
 * A205（Windows）：只杀直接子进程收不干净 —— CLI 拉起的 bash/PowerShell
 * 孙进程会继续跑，并继承 stdout/stderr 句柄（`close` 因此永不触发）。
 * Windows 上改用 `taskkill /pid <pid> /T /F` 杀整棵树；taskkill 本身失败
 * （进程已退、命令缺失、权限不足）再回退到 `child.kill()`。
 * 注意：这是尽力而为 —— taskkill 与 child.kill 都失败时，孙进程仍可能残留。
 *
 * @returns 取消升级的函数（进程自己退了就调它，省一次 SIGKILL）
 */
type TerminateTimers = { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
type TerminateDeps = {
  /** 测试注入：默认取 process.platform */
  platform?: NodeJS.Platform;
  /** 测试注入：默认 node:child_process 的 spawn */
  spawnProc?: typeof spawn;
};

export function terminateGracefully(
  child: ChildProcess,
  graceMs: number,
  timers: TerminateTimers = { setTimeout, clearTimeout },
  deps: TerminateDeps = {}
): () => void {
  if (child.killed) return () => {};
  const platform = deps.platform ?? process.platform;
  const spawnProc = deps.spawnProc ?? spawn;
  const fallback = () => {
    try {
      child.kill('SIGKILL');
    } catch {
      /* 已经退了，忽略 */
    }
  };

  if (platform === 'win32') {
    const pid = child.pid;
    if (!pid) {
      fallback();
      return () => {};
    }
    let fellBack = false;
    const onFail = () => {
      if (fellBack) return;
      fellBack = true;
      fallback();
    };
    try {
      const tk = spawnProc('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      tk.on('error', onFail);
      tk.on('exit', code => {
        // 128 = 进程已不存在；其它非 0 也说明树没杀干净
        if (code !== 0) onFail();
      });
    } catch {
      onFail();
    }
    // taskkill /F 已是终态，无需再排 SIGKILL 升级
    return () => {};
  }

  try {
    child.kill('SIGTERM');
  } catch {
    /* 进程已死，忽略 */
  }
  const t = timers.setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      /* 已经退了，忽略 */
    }
  }, graceMs);
  t.unref?.();
  return () => timers.clearTimeout(t);
}

/** 判断输出里是否像「未登录 / 缺密钥」 */
const AUTH_HINT_RE =
  /(not logged in|please log ?in|login required|authentication required|unauthenticated|unauthorized|invalid api key|api key not|missing api key|no api key|401|403|credential)/i;

/**
 * 判断输出里是否像「额度用尽 / 被限流」。
 *
 * 必须和 AUTH_HINT_RE 分开判：两者都表现为 CLI 退出码非 0、stderr 可能为空，
 * 但处置方式完全相反 —— 一个是换个模型/充值后重试，一个是去登录。
 */
const QUOTA_HINT_RE =
  /(429|too many requests|rate.?limit|usage limit|quota|insufficient_quota|free usage limit|额度|限流|余额不足|配额)/i;

/** `~/xxx` 展开成绝对路径（日志目录给用户看，不能带 `~` 让人猜） */
export function expandLogPath(dir: string): string {
  if (dir === '~') return os.homedir();
  if (dir.startsWith('~/') || dir.startsWith('~\\')) return path.join(os.homedir(), dir.slice(2));
  return dir;
}

/** 结构化错误往往是整段 JSON，压成一行并截断，避免把界面撑爆 */
function clipOneLine(value: string, max = 320): string {
  const one = value.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

export interface CliFailureInput {
  name: string;
  code: number | null;
  /** stderr 尾部若干行（已 trim、已去 ANSI） */
  stderrTail: string;
  /** 从结构化输出里捕获的最后一条错误（stderr 为空时的唯一线索） */
  lastStructuredError?: string;
  /** 该 CLI 自己的日志目录；没配置就不要假装有 */
  logDirs?: string[];
  /** spawn 阶段就失败（ENOENT 等），此时没有退出码 */
  spawnError?: { message: string; code?: string };
  /** 失败的是哪个 Agent —— 用于把「怎么恢复」贴到文案里 */
  agentId?: string;
}

/**
 * 组装 CLI 失败的最终文案。
 *
 * 三个目标：
 *   ① 额度/限流（429）与「二进制缺失/未安装」在文案上一眼可分；
 *   ② stderr 为空时不能只留「退出码 N」，要么给结构化错误、要么给日志目录，
 *      两者都没有就明说「CLI 未输出原因」，不静默；
 *   ③ 仍然只取 stderr 尾部若干行，不把整段输出倒到界面。
 *
 * 2026-11：末尾统一补「怎么恢复：…」，把 401/403、429、未安装翻译成下一步动作。
 */
export function describeCliFailure(input: CliFailureInput): string {
  const { name, code, stderrTail } = input;
  const logDirs = (input.logDirs ?? []).map(expandLogPath);

  if (input.spawnError) {
    const enoent =
      input.spawnError.code === 'ENOENT' || /ENOENT|not found|找不到指定的文件/i.test(input.spawnError.message);
    const base = enoent
      ? `${name} 未找到可执行文件（可能未安装，或不在 PATH 里）：\n${clipOneLine(input.spawnError.message)}`
      : `${name} 子进程启动失败：\n${clipOneLine(input.spawnError.message)}`;
    return appendFailureAdvice(input.agentId ?? '', base);
  }

  const quota = QUOTA_HINT_RE.test(`${stderrTail}\n${input.lastStructuredError ?? ''}`);
  const head = `${name} 退出码 ${code ?? '未知'}${quota ? '（疑似上游限流/额度用尽，不是本地没装好）' : ''}`;

  if (stderrTail) return appendFailureAdvice(input.agentId ?? '', `${head}：\n${stderrTail}`);

  const parts: string[] = [];
  if (input.lastStructuredError) {
    parts.push(`CLI 未在 stderr 输出原因，最后一次结构化错误：\n${clipOneLine(input.lastStructuredError)}`);
  } else {
    parts.push('CLI 未在 stderr 输出原因。');
  }
  if (logDirs.length) parts.push(`可查看该 CLI 自己的日志：\n${logDirs.join('\n')}`);
  else if (!input.lastStructuredError) {
    parts.push('也没有可用的日志目录。建议在终端里手动运行一次该命令，看它自己打印的报错。');
  }
  return appendFailureAdvice(input.agentId ?? '', `${head}：\n${parts.join('\n')}`);
}

/**
 * 子进程环境。
 * 在宿主环境基础上关掉交互与颜色，避免 CLI 以为自己在 TTY 里等输入。
 *
 * 导出给能力标定（P3）复用：标定也必须用同一套环境起子进程，
 * 否则会出现「标定说 JSON 解析不了、正常对话却好好的」这种口径不一致。
 */
export function childEnv(agentId?: string, model?: string | null): NodeJS.ProcessEnv {
  const extra = {
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    CI: '1',
    TERM: 'dumb',
    // 部分 CLI 会因 stdin 非 TTY 而进入交互模式，显式关掉
    NODE_NO_WARNINGS: '1',
  };
  // 传了 agentId：走按需注入（只带该 Agent 自己的凭据 + 本轮模型所属通道的变量）；
  // 没传（如跨 Agent 的工具调用）：只做剔除，不注入任何凭据。
  return agentId ? agentSpawnEnv(agentId, extra, model) : agentChildEnv(extra);
}

/**
 * 子进程类型：stdio 固定为 ['ignore', 'pipe', 'pipe']，
 * 所以 stdin 是 null，而 stdout / stderr 一定存在 —— 用这个精确类型，
 * 就不必在每处 `child.stdout` 后面加 `!` 断言。
 */
type CliChild = ChildProcessByStdio<null, Readable, Readable>;

/**
 * A106：双向模式的子进程类型 —— stdin 是管道。
 * 与 CliChild 分开而不是统一成 pipe：一次性模式的 stdin 语义就是
 * 「立刻 EOF」，混在一起会让「该不该写 stdin」要靠运行时猜。
 */
type BidiChild = ChildProcessByStdio<Writable, Readable, Readable>;

/**
 * 给一条「映射器不认识的 JSONL 行」起个通道名（A111）。
 *
 * 为什么单独抽成导出函数：这段逻辑埋在 `handleJsonLine` 这个闭包里，
 * 而那个闭包只有在真起子进程、真吐 stdout 时才跑得到 —— 想验证它就得起
 * 一个假 CLI，代价远大于收益。抽成纯函数后，验证脚本能直接喂各种形状的行，
 * 断言「通道名有没有把关键信息带出来」。
 *
 * 取字段的顺序按各 CLI 的实测习惯排：`type` 最常见，`event` 次之
 * （stream_event 这类包了一层），`kind` 兜底。三个都没有就记 `unknown` ——
 * 至少能看出「有这么一条、但它连类型字段都没有」。
 */
export function cliRawChannel(obj: unknown): string {
  if (obj && typeof obj === 'object') {
    const rec = obj as Record<string, unknown>;
    for (const key of ['type', 'event', 'kind'] as const) {
      const v = rec[key];
      if (typeof v === 'string' && v) {
        // subtype 必须带上：`system` 底下有十几种，只报 type 等于没报
        const sub = rec.subtype ?? rec.subType;
        return typeof sub === 'string' && sub ? `${v}/${sub}` : v;
      }
    }
  }
  return Array.isArray(obj) ? 'array' : typeof obj;
}

/**
 * Kimi Code 的凭据检测结论 → checkAuth 结果。
 *
 * 与 Codex / Claude 同一口径：过期但有 refresh_token **不判死**，
 * 只把文案改成「首次使用会尝试刷新」。
 */
export function resolveKimiCodeCredential(verdict: CredentialVerdict): {
  ok: boolean;
  hint: string;
} {
  switch (verdict.state) {
    case 'absent':
      return {
        ok: false,
        hint: `未检测到 Kimi Code 登录凭据（~/.kimi-code/credentials/kimi-code.json）。怎么恢复：${recoveryHintFor('kimicli')}`,
      };
    case 'unreadable':
      return {
        ok: false,
        hint: `Kimi Code 凭据文件无法解析（${verdict.reason}），请重新登录。怎么恢复：${recoveryHintFor('kimicli')}`,
      };
    case 'expired-needs-login':
      return {
        ok: false,
        hint: `Kimi Code 登录态已过期（${formatLocalMinute(
          new Date(verdict.expiresAt).toISOString()
        )}），且没有可用的刷新令牌，需要重新登录。怎么恢复：${recoveryHintFor('kimicli')}`,
      };
    case 'expired-refreshable':
      return {
        ok: true,
        hint: `已检测到 Kimi Code 凭据，但已过期（${formatLocalMinute(
          new Date(verdict.expiresAt).toISOString()
        )}）；首次使用会尝试刷新（未校验）`,
      };
    case 'present':
      return {
        ok: true,
        hint: verdict.expiresAt
          ? `已检测到 Kimi Code 凭据（未校验，有效期至 ${formatLocalMinute(
              new Date(verdict.expiresAt).toISOString()
            )}）`
          : '已检测到 Kimi Code 凭据（未校验）',
      };
  }
}

export class CliAdapter implements AgentProvider {
  /**
   * C1：命令行通道只声明拿得出证据的能力。
   * 扩展表里的 prompt / flag 注入是实测挂载方式；协议未暴露的控制面一律
   * unknown，等 C2 结构化投影后再升级，不靠 agent 名字猜。
   */
  getCapabilities() {
    const unknown: CapabilityDecl = {
      state: 'unknown',
      reason: '命令行文本协议未暴露该控制面，当前没有可验证证据',
      source: 'unverified',
    };
    const input: CapabilityInput = {
      steer: unknown,
      rollback: unknown,
      fork: unknown,
      subagent: unknown,
      plan: unknown,
      // 2026-12-03：通用 CLI 通道的 `result.usage` 是整轮累计（各 CLI 都是这么给的），
      // 没有「单次请求的输入侧计数」这条可核验的证据 ⇒ 不投影上下文占用，
      // 而不是拿累计值凑一个看起来像的数字。
      contextUsage: {
        state: 'unknown',
        reason: '该通道只回报整轮累计 usage，没有单次请求的输入侧计数，无法投影上下文占用',
        source: 'unverified',
      },
      mode: unknown,
      mcp: {
        state: 'unknown',
        reason: 'MCP 由各 CLI 自身配置决定（qoder 系列走 --mcp-config），未逐一核验',
        source: 'unverified',
      },
      injection: injectionDeclFor(this.descriptor.id),
    };
    return normalizeSessionCapabilities(input);
  }

  readonly descriptor: AgentDescriptor;

  private readonly def: AgentDefinition;
  private readonly spec: CliSpec;
  /** 已解析的启动目标（惰性、带缓存） */
  private target: LaunchTarget | null = null;
  /** 探测结果缓存 */
  private status: AgentStatus | null = null;
  /** 正在运行的子进程：sessionId → child */
  private running = new Map<string, CliChild | BidiChild>();
  /**
   * A205：终止后的有界收尾钩子：sessionId → 挂计时器的函数。
   * send() 之外调用 abort() 时也要能挂上，否则残留管道照样把会话挂住。
   */
  private armSettlers = new Map<string, () => void>();
  /**
   * A106：双向模式下待答复的权限请求（requestId → 决定）。
   * 一次性模式不产生 permission_request 事件，这张表始终是空的。
   */
  private replies = new PendingReplies<PermissionDecision>();

  constructor(def: AgentDefinition) {
    if (!def.cli) throw new Error(`CliAdapter 需要 cli 规格: ${def.descriptor.id}`);
    this.def = def;
    this.descriptor = def.descriptor;
    this.spec = def.cli;
  }

  // ============= 可执行文件定位 =============

  /**
   * 全部搜索目录（A105）。
   *
   * 三部分拼起来：
   *   1. `extraPaths` —— 装在 PATH 之外的工具（Hermes 的 bin 等）
   *   2. `engineCandidates` 的所在目录 —— 引擎是 `.cjs`、且安装目录自选的
   *      Agent（ZCode 桌面版）。`{root}` 占位符先被快捷方式反推的安装根替换
   *   3. 快捷方式（开始菜单 / 桌面）反推的安装根 —— 安装目录由用户自选，
   *      没有任何环境变量记录它，这是唯一稳定的线索
   */
  private searchDirs(): string[] {
    const dirs = (this.def.extraPaths ?? []).map(expandPath);

    const root = (this.def.shortcutNames ?? [])
      .map(name => shortcutInstallRoot(name))
      .find((r): r is string => Boolean(r));

    for (const cand of this.def.engineCandidates ?? []) {
      const filled = root && cand.includes('{root}') ? cand.replace('{root}', root) : cand;
      dirs.push(path.dirname(expandPath(filled)));
    }
    return dirs;
  }

  /** 引擎候选文件展开后的完整路径（供「文件直接命中」兜底） */
  private engineFiles(): string[] {
    const root = (this.def.shortcutNames ?? [])
      .map(name => shortcutInstallRoot(name))
      .find((r): r is string => Boolean(r));
    return (this.def.engineCandidates ?? []).map(cand => {
      const filled = root && cand.includes('{root}') ? cand.replace('{root}', root) : cand;
      return path.resolve(expandPath(filled));
    });
  }

  /**
   * 定位可执行文件。
   *
   * 先按「命令名 + 扩展名」在 PATH / extraPaths / 引擎目录里找（常规形态），
   * 再兜底逐个检查引擎候选文件本身（目录在、但文件名与 bin 名不完全对应时）。
   */
  private findBin(): string | null {
    const hit = findExecutable(this.spec.bin, this.searchDirs(), this.spec.binExts ?? []);
    if (hit) return hit;
    for (const file of this.engineFiles()) {
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch {
        /* 不存在就试下一个 */
      }
    }
    return null;
  }

  // ============= 探测 =============

  /**
   * 探测的同步前半段：定位可执行文件 + 形态守卫，**不 spawn 任何进程**。
   *
   * 单独拆出来，是因为发消息路径不能再等一次版本探测：冷启动时先定位、
   * 先放行，版本/凭据/网络在后台回填（见 send）。
   */
  private probeTarget(now: string): { binPath?: string; blocked?: AgentStatus } {
    if (this.def.unsupportedReason) {
      this.status = {
        availability: 'unsupported',
        installed: false,
        message: this.def.unsupportedReason,
        probedAt: now,
      };
      return { blocked: this.status };
    }

    const binPath = this.findBin();
    if (!binPath) {
      const label = Array.isArray(this.spec.bin) ? this.spec.bin.join('` / `') : this.spec.bin;
      this.status = {
        availability: 'not-installed',
        installed: false,
        message: `PATH 中未找到命令 \`${label}\`。怎么恢复：${
          this.def.descriptor.installHint ?? recoveryHintFor(this.descriptor.id)
        }`,
        probedAt: now,
      };
      return { blocked: this.status };
    }

    this.target = resolveAnyLaunchTarget(binPath);

    /* 具体原因优先于笼统原因：`problem` 是「知道为什么跑不起来」（比如垫片
       指向的文件不存在），`isUnresolvedShim` 只是「我不知道怎么启动它」。
       两者同时成立时必须先报前者 —— 反过来的话，用户看到的是「无法解析启动
       垫片」，而真相是「这个 CLI 没装全」，按那句话修不好。 */
    if (this.target.problem) {
      this.status = {
        availability: 'needs-setup',
        installed: true,
        binaryPath: binPath,
        message: `${this.target.problem}。${this.def.descriptor.installHint ?? ''}`.trim(),
        probedAt: now,
      };
      return { blocked: this.status };
    }

    // 垫片解析失败：宁可标记不可用，也不退回 shell（会引入注入风险）
    if (isUnresolvedShim(this.target, binPath)) {
      this.status = {
        availability: 'unsupported',
        installed: true,
        binaryPath: binPath,
        message: '无法解析该命令的启动垫片，已跳过（不退回 shell 执行以保证安全）',
        probedAt: now,
      };
      return { blocked: this.status };
    }

    /**
     * A119：把 IDE 启动器当 agent CLI 的守卫 —— 判据与理由见 isIdeLauncher()。
     *
     * 必须在 `probeVersion` **之前**拦：这类目标能起来、也能正常吐出 IDE 的
     * 版本号，跑完版本探测只会得到「就绪」这个错误结论。等真发消息时才发现，
     * 代价是用户看着界面转圈 8 分钟、桌面上凭空多出一个 IDE 窗口。
     *
     * 状态给 `unsupported`（语义就是「本机形态无法无头调用」），而不是
     * not-installed —— 文件确实在，只是它不是我们要的东西；把它报成
     * 「未安装」会让用户去重装一个已经装好的程序。
     */
    if (isIdeLauncher(this.target)) {
      this.status = {
        availability: 'unsupported',
        installed: true,
        binaryPath: binPath,
        message:
          `找到的是 ${this.def.descriptor.name} 的 IDE 命令行入口（${this.target.displayPath}），` +
          `不是 agent CLI：它把参数当成「要打开的路径」，调用时会直接拉起 IDE 窗口。` +
          `${this.def.descriptor.installHint ?? ''}`.trim(),
        probedAt: now,
      };
      return { blocked: this.status };
    }

    return { binPath };
  }

  async probe(): Promise<AgentStatus> {
    const now = new Date().toISOString();
    const { binPath, blocked } = this.probeTarget(now);
    if (!binPath) return blocked ?? (this.status as AgentStatus);

    // P5：探测预算支持 per-agent 覆盖（shim 冷启动慢的 CLI，如 pi 实测 2992ms
    // 卡在默认 3s 边缘）。缺省仍是全局 3s。
    const probeBudget = this.def.probeBudgetMs ?? PROBE_VERSION_TIMEOUT_MS;
    let { version, raw, timedOut } = await probeVersion(binPath, probeBudget);
    let effectiveBudget = probeBudget;
    // 2026-12-19：默认 3s 超时后**有限重试一次**（放宽到 8s，总计 11s < 12s 硬预算）。
    // 实测 cursor-agent 3.0–3.6s、zcode 3.5s，旧逻辑每次都超时 ⇒ 每次重启都 unknown。
    // 显式声明了 probeBudgetMs 的条目不再重试（它们的预算已经是放宽后的值）。
    if (timedOut && !this.def.probeBudgetMs) {
      effectiveBudget = PROBE_VERSION_RETRY_MS;
      ({ version, raw, timedOut } = await probeVersion(binPath, effectiveBudget));
    }

    // 版本探测超时（不再连环试三个参数）：状态如实标成「未知」。
    // 不能因为"没拿到版本号"就判不可用 —— CLI 本身可能是好的，只是启动慢；
    // 也不能静默当可用 —— 用户需要知道后续可能变慢。
    if (timedOut) {
      this.status = {
        availability: 'unknown',
        installed: true,
        binaryPath: binPath,
        // 2026-12-19：必须带 probeState='timeout'，否则 UI 只能按 availability
        // 显示「未探测」，用户分不清「还没探」与「探了但超时」；A177 的
        // classifyProbeFailure 也会把它错归为 unknown 而不是 timeout。
        probeState: 'timeout',
        message:
          `命令版本探测超过 ${Math.round(effectiveBudget / 1000)} 秒未返回，状态未知。` +
          '这不影响发送消息；首条消息可能需要等进程冷启动。',
        probedAt: now,
      };
      return this.status;
    }

    // 凭据启发式检查：只做低成本判断，不发起真实调用
    // （提前到可达性检查之前：两条信息要在同一条 message 里一起给出，
    //   否则用户只看到「网络不通」，填完 Key 才发现还有另一道门）
    const auth = this.checkAuth();

    // 后端可达性检查：放在凭据判定**之前**给出结论。
    //
    // 网络不通是比「没登录」更前置的阻塞 —— 一个凭据齐全、版本正常的
    // Agent 也可能一次都调不通（codex 就是活例：auth.json 有效、
    // 版本 0.161.0 探测通过，但唯一后端 chatgpt.com 被代理 502 拒绝）。
    // 先判网络，用户才不会拿着「未登录」的提示去反复登录一个永远连不上的服务。
    if (this.def.backendHosts?.length) {
      const blocked = await allHostsUnreachable(this.effectiveBackendHosts());
      if (blocked) {
        // 缺凭据时把两件事一起说清：这个 Agent 现在有**两道**门要过。
        const authPart = auth.ok ? '' : ` 另外：${auth.hint}`;
        this.status = {
          availability: 'unreachable',
          installed: true,
          binaryPath: binPath,
          version,
          message: `后端网络不可达：${blocked.join('、')}（本机与代理均连不上）。该 Agent 无法发起调用，请检查网络或代理设置。${authPart}`,
          probedAt: now,
        };
        return this.status;
      }
    }

    let availability: AgentStatus['availability'] = 'ready';
    let message: string | undefined;

    if (!auth.ok) {
      availability = 'needs-auth';
      message = auth.hint;
    } else if (!version && raw) {
      // 能起来但输出里没有可识别的版本 —— 多半是原生二进制缺失
      // （Claude Code 的典型症状），或者是首次运行需要初始化
      availability = 'needs-setup';
      message = `命令存在但无法正常获取版本：${raw.slice(0, 160)}。怎么恢复：${
        this.def.descriptor.installHint ?? recoveryHintFor(this.descriptor.id)
      }`;
    } else {
      // 有版本，或者命令静默退出（部分 CLI 不支持 --version）。
      // 2026-11：不再说「就绪」。这里**没有发真实请求**，能证明的只是
      // 「命令在、凭据文件/环境变量在」，所以统一口径为「已检测到凭据（未校验）」。
      const versionText = version ? `；版本 v${version}` : '（该命令不支持版本探测）';
      message = auth.declared
        ? `${auth.hint}${versionText}`
        : `命令可用，但该 Agent 未声明可检测的凭据入口（登录态未校验）${versionText}`;
    }

    this.status = {
      availability,
      installed: true,
      binaryPath: binPath,
      version,
      message,
      probedAt: now,
    };
    return this.status;
  }

  /**
   * 用前校验：只重读凭据文件（Kimi Code），不重新起进程、不发请求。
   * 其它 CLI 的探测成本高（要起子进程拿版本），这里返回 null 表示「无需/无法
   * 在发消息前做廉价校验」，由注册表跳过。
   */
  refreshCredential(): AgentStatus | null {
    const id = this.def.descriptor.id;
    if ((id !== 'kimicli' && id !== 'claude') || !this.status?.installed) return null;
    const now = new Date().toISOString();
    const versionText = this.status.version ? `；版本 v${this.status.version}` : '';
    if (id === 'claude') {
      const auth = this.claudeAuthState();
      const next: AgentStatus = {
        ...this.status,
        availability: auth.ok ? 'ready' : 'needs-auth',
        message: `${auth.hint}${versionText}`,
        probedAt: now,
      };
      if (auth.ok) {
        delete next.probeState;
        delete next.lastError;
      } else {
        next.probeState = 'credential-invalid';
      }
      this.status = next;
      return next;
    }
    const resolved = resolveKimiCodeCredential(inspectKimiCodeCredentials());
    const next: AgentStatus = {
      ...this.status,
      availability: resolved.ok ? 'ready' : 'needs-auth',
      message: `${resolved.hint}${versionText}`,
      probedAt: now,
    };
    if (resolved.ok) {
      delete next.probeState;
      delete next.lastError;
    } else {
      next.probeState = 'credential-invalid';
    }
    this.status = next;
    return next;
  }

  /**
   * Claude CLI 的凭据判定（2026-12-27，与 claude-sdk 适配器口径对齐）。
   *
   * 三条真实来源，按优先级：
   *   1. 环境变量 / 应用内凭据 / 模型通道（`credentialLookupEnv` 已合并这三者）；
   *   2. `~/.claude/.credentials.json` 或 `~/.claude.json` 的 `oauthAccount`
   *      （`inspectClaudeCredentials`，能识别过期与 refresh_token）；
   *   3. `~/.claude/settings.json` 的 `env`（中转站网关常用写法）。
   * 都没有才判 needs-auth。`.claude.json` 存在本身不算登录。
   */
  private claudeAuthState(): { ok: boolean; hint: string } {
    const envView = credentialLookupEnv('claude');
    if ((envView.ANTHROPIC_API_KEY ?? '').trim() || (envView.ANTHROPIC_AUTH_TOKEN ?? '').trim()) {
      return { ok: true, hint: '已配置 Anthropic 凭据（环境变量 / 应用内凭据 / 模型通道，未校验）' };
    }
    const verdict = inspectClaudeCredentials();
    if (verdict.state === 'present' || verdict.state === 'expired-refreshable') {
      return {
        ok: true,
        hint:
          verdict.state === 'present'
            ? '已检测到 Anthropic 登录凭据（未校验）'
            : `已检测到 Anthropic 登录凭据（已过期，含刷新令牌，首次使用会尝试刷新）`,
      };
    }
    if (verdict.state === 'unreadable' || verdict.state === 'expired-needs-login') {
      return {
        ok: false,
        hint: `Anthropic 登录凭据已失效或无法解析，请重新登录。怎么恢复：${recoveryHintFor('claude')}`,
      };
    }
    const settings = inspectClaudeSettingsCredential();
    if (settings.present) {
      return {
        ok: true,
        hint: settings.gateway
          ? '已检测到 ~/.claude/settings.json 中的自定义网关凭据（未校验）'
          : '已检测到 ~/.claude/settings.json 中的 Anthropic 凭据（未校验）',
      };
    }
    return {
      ok: false,
      hint: `未检测到 Anthropic 登录凭据（已检查环境变量、~/.claude 凭据文件与 settings.json）。怎么恢复：${recoveryHintFor('claude')}`,
    };
  }

  /**
   * 低成本凭据检查：看环境变量或常见凭据文件是否存在。
   *
   * 返回的 `declared` 表示这个 Agent 有没有「可检测的凭据入口」。
   * 没有声明入口的 Agent（系统钥匙串登录等）仍然按可用处理 —— 但不假装
   * 「已登录」，文案会明确写「登录态未校验」，并由 recoveryHintFor 给出恢复路径。
   */
  private checkAuth(): { ok: boolean; hint: string; declared: boolean } {
    const d = this.def;

    // Claude Code（2026-12-27 从 SDK 改走 CLI）：凭据来源是环境变量/应用内凭据/
    // 模型通道 + ~/.claude 凭据文件 + ~/.claude/settings.json 的 env 段；
    // 不能只看 `.claude.json` 存在（那是应用配置，未登录也会有）。
    if (d.descriptor.id === 'claude') {
      const auth = this.claudeAuthState();
      return { declared: true, ...auth };
    }

    // Kimi Code：凭据是 credentials/kimi-code.json，不是 config.toml。
    // 它带 expires_at / refresh_token，所以能预知过期；有刷新令牌不判死。
    if (d.descriptor.id === 'kimicli') {
      const resolved = resolveKimiCodeCredential(inspectKimiCodeCredentials());
      return { declared: true, ...resolved };
    }

    // 其余 Agent 统一走纯函数解析（支持 authFileBaseEnv 覆盖配置根与
    // authFileFirst 优先级），命中顺序与文案都从这里出。
    // 判定「是否已配置」：进程 env + 应用内保存的凭据（只读视图，不传给子进程）
    const resolved = resolveCliCredentialSources(d, { env: credentialLookupEnv(d.descriptor.id), home: os.homedir() });
    if (resolved.hit) {
      const hint =
        resolved.hit.kind === 'env'
          ? `已通过环境变量 ${resolved.hit.name} 配置凭据（未校验）`
          : `已检测到凭据（未校验）：${resolved.hit.label}`;
      return { ok: true, declared: true, hint };
    }

    if (resolved.declared) {
      // 声明了凭据入口但一个都不在 —— 这是**确定的**未登录，不是「检测不到」。
      const checked = resolved.sources
        .map(s => (s.kind === 'env' ? `环境变量 ${s.name}` : s.label))
        .join('、');
      return {
        ok: false,
        declared: true,
        hint: `未检测到登录凭据（已检查 ${checked}）。怎么恢复：${recoveryHintFor(
          d.descriptor.id
        )}`,
      };
    }

    // 没配任何可检测的凭据：不判失败（有些 CLI 用系统钥匙串，磁盘上确实没有），
    // 但把「怎么恢复」挂上去，运行失败时用户能直接执行。
    //
    // A30：声明了 `credential` 的 Agent 直接把「去哪儿填」写进提示 ——
    // 之前这里只重复 installHint（「设置 GEMINI_API_KEY」），而打包版用户
    // 根本没有「设置环境变量」这个动作可用，等于告诉他一条走不通的路。
    const hint = d.credential
      ? `未配置凭据：请在「设置 → 登录配置 → Agent API Key」填入 ${d.credential.keyEnv.join(
          ' 或 '
        )}（也支持环境变量）。怎么恢复：${recoveryHintFor(d.descriptor.id)}`
      : `${d.descriptor.installHint || '未检测到登录凭据，首次调用可能需要先登录'}。怎么恢复：${recoveryHintFor(
          d.descriptor.id
        )}`;

    return {
      ok: !d.authEnvs?.length && !d.authFiles?.length,
      hint,
      declared: false,
    };
  }

  /**
   * 实际用于可达性检查的后端主机。
   *
   * 声明了 `backendHostOverrideEnv` 且该变量有值时，按**它**判可达性：
   * 那是用户自己指定的接入地址（例如 Gemini 兼容网关）。官方端点被网络层
   * 阻断，并不代表用户配的这条链路也不通 —— 拿官方主机去判，会让「填了网关
   * 却仍显示不可达」成为必然。
   */
  private effectiveBackendHosts(): string[] {
    const envName = this.def.backendHostOverrideEnv;
    const raw = envName ? (process.env[envName] ?? '').trim() : '';
    if (raw) {
      try {
        const host = new URL(raw).host;
        if (host) return [host];
      } catch {
        // 非法 URL：退回官方主机（宁可判不通，也不因为一个坏地址而报「就绪」）
      }
    }
    return this.def.backendHosts ?? [];
  }

  // ============= 调用 =============

  async *send(ctx: SendContext): AsyncIterable<AgentEvent> {
    /**
     * 冷启动优化：不要再把首字等在一次进程探测上。
     *
     * 定位（findBin / 垫片解析）是纯同步的，先做掉；版本/凭据/网络探测
     * 放到后台回填。探测结果只会影响「状态徽标」和错误提示，不影响
     * 这一轮能不能发 —— 唯一例外是连可执行文件都定位不到，那就按原
     * 路径快速失败（这条路径不 spawn 任何东西）。
     */
    if (!this.status) {
      if (!this.target) this.probeTarget(new Date().toISOString());
      if (this.target) {
        void this.probe().catch(() => {
          /* 后台探测失败不影响本轮；状态会停在未知 */
        });
      } else {
        await this.probe();
      }
    }

    if (!this.target) {
      yield {
        type: 'error',
        message:
          this.status?.message ||
          `Agent ${this.descriptor.id} 当前不可用（${this.status?.availability ?? 'unknown'}）`,
      };
      return;
    }

    // 未登录预检（CliSpec.authProbe）：无头模式未登录时有些 CLI 会自己拉起
    // 交互式浏览器 OAuth 然后等授权码（agy 实测），用户拿到代码却无处可贴。
    // 先跑厂商自己的轻量查询命令，未登录直接报错并指向「打开登录」，
    // 不拉起会弹浏览器的进程。只缓存「已登录」60s，登录后下一条消息立刻生效。
    if (this.spec.authProbe) {
      const pre = await runCliAuthProbe(this.def);
      if (pre && pre.state !== 'logged-in') {
        yield {
          type: 'error',
          message: appendFailureAdvice(
            this.descriptor.id,
            pre.state === 'not-logged-in'
              ? `需要先登录 ${this.descriptor.name}：${pre.detail}`
              : `${this.descriptor.name} 未登录预检未通过：${pre.detail}`
          ),
        };
        return;
      }
    }

    const started = Date.now();
    // A106：双向模式（spec.bidi）—— 把 stdin 打开并让 buildArgs 切到
    // `--input-format stream-json`。flag 位置只有 buildArgs 知道
    // （与 variadic 的 --allowedTools 有冲突），适配器只做「要不要双向」的决定。
    const bidi = this.spec.bidi === true;
    // A223：简单 stdin 输入。与 bidi 共用「stdin 是管道」的进程形态，
    // 但语义不同：写完 prompt 立即 EOF，没有后续控制协议。
    const stdinPrompt = !bidi && this.spec.stdinPrompt === true;
    const needsStdin = bidi || stdinPrompt;
    /**
     * A209：回答语言没有原生参数，只能并进本轮用户消息（一行指令 + 空行 +
     * 原文）。
     *
     * B2 修正：上一版这里写的是「CLI 不读 `systemPrompt`」，那对**没有**原生
     * append 参数的条目仍然成立，但已不是全体事实：qoder / qoder-cn / pi /
     * qwen / grok 各自有 `--append-system-prompt`（grok 叫 `--rules`），
     * `buildArgs` 现在直接读 ctx.systemPrompt。回答语言依旧走 prompt 前缀，
     * 两条通道互不覆盖。
     *
     * 「自动」档下 `withAnswerLanguagePrefix()` **原样返回 ctx.prompt**，
     * 不多一个字节 —— 这是本项设置「零副作用」的定义方式。
     */
    const promptForCli = withAnswerLanguagePrefix(ctx.prompt, ctx.answerLanguage);
    const args = this.spec.buildArgs(
      promptForCli,
      bidi ? { ...ctx, inputFormat: 'stream-json' as const } : ctx
    );

    // A100：把自己的输出方式告诉下游。纯文本解析出来的工具事件与结构化
    // 输出在界面上长得一样，但可信度差一档 —— 不标就等于把两者画成同一个样子。
    yield {
      type: 'init',
      sessionId: ctx.sessionId,
      model: ctx.model,
      source: this.spec.parse === 'text' ? 'parsed_text' : 'structured_cli',
    };

    const queue = new AsyncQueue<AgentEvent>();
    const target = this.target;

    let child: CliChild | BidiChild;
    try {
      // 类型说明：三元表达式把 stdio 的字面量类型 widen 成了 string[]，
      // spawn 的返回值随之退化成 ChildProcess。两条分支的实际形状分别就是
      // CliChild / BidiChild，这里按事实收窄，别让后面每个调用点都写 `as`。
      child = spawn(target.command, [...target.prefixArgs, ...args], {
        cwd: ctx.cwd || process.cwd(),
        // target.env 是启动目标的一部分（如 Trae 的 ELECTRON_RUN_AS_NODE=1），
        // 必须垫在子进程环境之上 —— 少了它 Electron 会以 GUI 模式启动，
        // 挂一个看不见的窗口，stdout 永远不出东西。
        // A176：会话 id 由宿主注入，MCP 配置里不写死；kb.search 只信任这个环境变量。
        env: {
          ...childEnv(this.descriptor.id, ctx.model),
          ...(ctx.sessionId ? { OPC_KB_SESSION_ID: ctx.sessionId } : {}),
          ...(target.env ?? {}),
        },
        shell: false,           // ★ 关键：不经过 shell
        windowsHide: true,
        // A106：stdin 需要写 prompt（bidi / stdinPrompt）时走管道；
        // 一次性模式仍是 'ignore' —— 部分 CLI 见 stdin 是 TTY 会进交互模式。
        stdio: needsStdin ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      }) as CliChild | BidiChild;
    } catch (err) {
      yield { type: 'error', message: `启动失败：${(err as Error).message}` };
      return;
    }

    this.running.set(ctx.sessionId, child);

    // A106：stdin 收尾。关掉 = 告诉 CLI「没有更多输入了」，
    // 它自己走完退出路径（比信号干净，有机会把会话状态写盘）。
    // 关不上也有超时与 SIGTERM→SIGKILL 终止链兜底。
    const endStdin = () => {
      if (!needsStdin) return;
      const stdin = (child as BidiChild).stdin;
      if (!stdin || stdin.destroyed) return;
      try {
        stdin.end();
      } catch {
        /* 已经断了，忽略 */
      }
    };

    if (needsStdin) {
      // stdin 的 EPIPE 是**异步**事件（进程死了之后一次迟到的 write 才会触发），
      // try/catch 拦不住。不挂监听的话它会以 unhandled 'error' 把整个服务端
      // 炸掉（A106 实测踩到：abort 之后补写 interrupt，桩进程已退）。
      (child as BidiChild).stdin.on('error', () => {
        /* 对端没了，忽略 —— 终止链会收尸 */
      });
      try {
        if (bidi) {
          (child as BidiChild).stdin.write(buildStdinUserMessage(promptForCli) + '\n');
        } else {
          // A223：简单 stdin——写完立即 EOF（stdinPrompt 模式下 buildArgs
          // 不会带 prompt，这里就是它唯一的入口）
          (child as BidiChild).stdin.write(promptForCli + '\n');
          endStdin();
        }
      } catch (err) {
        yield { type: 'error', message: `写入 stdin 失败：${(err as Error).message}` };
        return;
      }
    }

    // ---- 超时与快速失败 ----
    // CLI 在遇到网络故障时会无限重连而不是退出，没有这两道闸门，
    // 一次对话就能把 HTTP 请求永久挂住（codex 实测如此）。
    let killed: 'abort' | 'timeout' | 'fatal' | null = null;
    let fatalDetail = '';
    /** A106：取消 SIGKILL 升级的函数；进程退出时调用 */
    let cancelKill: (() => void) | null = null;
    /** A205：本次 send() 是否已经结算；`close` 与有界兜底只允许结算一次 */
    let settled = false;
    /** A205：终止后的有界收尾计时器 */
    let settleTimer: NodeJS.Timeout | null = null;

    /** A205：挂上「终止后最多等 KILL_SETTLE_MS」的兜底；已结算则不挂 */
    const armSettleTimer = () => {
      if (settled) return;
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => settle(null, true), KILL_SETTLE_MS);
      settleTimer.unref?.();
    };

    const timeoutMs = this.spec.timeoutMs ?? (ENV_TOTAL_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
    // 静默判定只对流式协议（jsonl/text）生效：json-object 单次模式在进程
    // 结束前没有任何增量输出，静默判定必然误杀，只受总墙钟约束。
    const streaming = this.spec.parse !== 'json-object';
    const idleMs = streaming
      ? this.spec.idleTimeoutMs ?? (ENV_IDLE_TIMEOUT_MS || DEFAULT_IDLE_TIMEOUT_MS)
      : 0;
    /** 最后一次收到子进程任何输出（stdout/stderr 都算活着）的时刻 */
    let lastOutputAt = Date.now();
    const noteOutput = () => {
      lastOutputAt = Date.now();
      armIdleCheck();
    };
    /** 'idle' = 静默判死；'total' = 总墙钟兜底。两种死法文案要分开说 */
    let timeoutKind: 'idle' | 'total' | null = null;

    const timer = setTimeout(() => {
      timeoutKind = 'total';
      stopAll('timeout');
    }, timeoutMs);
    timer.unref?.();

    /**
     * 静默看门狗（2026-11-20）：在 lastOutputAt + idleMs 的到期点挂一次性
     * 检查，新输出到来就重挂到新到期点。不用 setInterval 轮询 —— 到期时间
     * 精确（闸门用秒级 idleMs 实测不抖），也没有固定节拍的空转。
     */
    let idleTimer: NodeJS.Timeout | null = null;
    const armIdleCheck = () => {
      if (!idleMs || killed) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => {
          if (Date.now() - lastOutputAt >= idleMs) {
            timeoutKind = 'idle';
            stopAll('timeout');
          } else {
            armIdleCheck();
          }
        },
        Math.max(lastOutputAt + idleMs - Date.now(), 250)
      );
      idleTimer.unref?.();
    };
    armIdleCheck();

    /**
     * 终止子进程。
     * 注意：这里**不**关闭队列 —— 交给 settle() 统一收尾，
     * 否则「超时/致命错误」的原因就来不及写进事件流了（push 到已关闭队列会被丢弃）。
     *
     * A106：终止走 terminateGracefully（先 SIGTERM，宽限后 SIGKILL）。
     * 宽限期内 stdout 照常解析（队列没关），已产出的增量不会丢。
     *
     * A205：终止后挂有界收尾 —— 孙进程若还攥着 stdout/stderr 句柄，
     * `close` 可能永远不来；到点就断开读端并结算，不能把这一轮无限挂住。
     */
    const stopAll = (reason: NonNullable<typeof killed>, detail = '') => {
      // 先到先得：超时之后 stderr 又命中判死模式时，原因保持第一次的那个
      if (killed) return;
      killed = reason;
      fatalDetail = detail;
      clearTimeout(timer);
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      cancelKill?.();
      cancelKill = null;
      if (!child.killed) cancelKill = terminateGracefully(child, TERM_GRACE_MS);
      armSettleTimer();
    };

    // 中止信号 → 杀子进程（linkAbort 会处理「信号已中止」的情况）
    const unlinkAbort = linkAbort(ctx.signal, () => {
      // A106：双向模式先按 control 协议礼貌中断（CLI 有机会停在这一轮，
      // 不留下半截工具调用），再走 SIGTERM→SIGKILL 终止链兜底。
      // 两者不冲突：interrupt 是「这轮别跑了」，SIGTERM 是「进程退不退」。
      if (bidi) {
        try {
          (child as BidiChild).stdin.write(buildInterruptRequest() + '\n');
        } catch {
          /* 进程已死，忽略 */
        }
      }
      stopAll('abort');
    });

    let stderrBuf = '';
    let lineBuf = '';
    /** 'json-object' 模式的 stdout 累积区（进程结束时整体解析） */
    let jsonBuf = '';
    let sawText = false;
    /** 是否已经由行映射给出过 error 事件（避免再补一条「没有任何输出」的废话） */
    let sawError = false;
    /**
     * 最后一条结构化错误。
     *
     * opencode 这类 CLI 把真正的失败原因（429 / quota / 模型不存在）写进自己的
     * 服务进程日志，主进程退出时 stderr 是空的 —— 于是界面只剩「退出码 1」。
     * 结构化输出里既然带了 error 事件，就把它留到最后拼进文案（A206）。
     */
    let lastStructuredError = '';
    /** 适配器是否已自行给出 done（带用量）；给了就不再由 close 兜底重复发 */
    let sawDone = false;
    /** 中途上报的用量（每步一次的那种），收尾时并进 done */
    let lastUsage: { cost?: number; tokens?: number } = {};

    // 有状态的映射器（每个会话一份，避免并发串味）；没有就用无状态的 mapLine
    const mapLine = this.spec.createMapper?.() ?? this.spec.mapLine;

    // ---- A106：双向模式的 control 协议处理 ----

    /**
     * 判定并应答一次 can_use_tool。
     *
     * 判定顺序与 SdkAdapter.canUseTool **逐条一致**（顺序即安全）：
     *   ① 场景白名单（排他语义，最先判 —— bypass 只是「不弹窗」，
     *      不是「白名单作废」；反过来的话「问答」场景配全放行就等于没限制）
     *   ② 权限门禁（规则匹配 + Bash 分类器 + 路径越界；deny 任何模式都拦）
     *   ③ bypassPermissions 直接放行（用户已经表态）
     *   ④ 用户规则明示允许（auto）
     *   ⑤ 其余 → 弹给用户，超时按拒绝计
     */
    const decideAndRespond = async (ask: CanUseToolAsk): Promise<void> => {
      const toolUseEcho = ask.toolUseId ? { toolUseID: ask.toolUseId } : {};
      const respond = (payload: Record<string, unknown>) => {
        try {
          (child as BidiChild).stdin.write(
            buildControlResponse(ask.requestId, { ...payload, ...toolUseEcho }) + '\n'
          );
        } catch {
          /* 进程已死，忽略 —— CLI 不在了，回复没有接收方 */
        }
      };

      const gate = decideToolAccess(ctx.allowedTools, ask.toolName);
      if (!gate.allowed) {
        console.log(
          `[CLI:bidi] 工具被场景白名单拦截: ${ask.toolName} (category=${gate.category ?? 'unlisted'})`
        );
        respond({
          behavior: 'deny',
          message: buildDenialMessage('rule_blocked', gate.reason ?? '场景未授权该工具'),
        });
        return;
      }

      const verdict = evaluateToolCall({
        toolName: ask.toolName,
        input: ask.input,
        cwd: ctx.cwd,
        rules: currentPermissionRules(),
      });
      if (verdict.decision === 'deny') {
        console.log(`[CLI:bidi] 门禁拦截 ${ask.toolName}: ${verdict.rule} — ${verdict.reason ?? ''}`);
        respond({
          behavior: 'deny',
          message: buildDenialMessage('rule_blocked', verdict.reason ?? verdict.rule),
        });
        return;
      }

      if (ctx.permissionMode === 'bypassPermissions' || verdict.auto) {
        respond({ behavior: 'allow', updatedInput: ask.input });
        return;
      }

      // ---- 2026-11-12 持久授权（「该 Agent 永久」）----
      // 与 SDK 桥接同序：白名单 / 门禁 / bypass / auto 之后才查表 —— 授权
      // 只省「问用户」，门禁的高危拦截在它前面原样生效。命中即按协议的
      // allow 应答回给 CLI，不发 permission_request；轨迹留一条叙述可审计。
      // 注意：CLI 的选项目录只有 allow/deny，弹不出范围选择器，所以这里
      // 正常情况下不会有新授权产生 —— 检查放在公共路径上，是为了历史
      // 授权（或未来其它入口写入的授权）在同一把尺子下生效。
      if (hasAgentGrant(this.descriptor.id, ask.toolName)) {
        console.log(`[CLI:bidi] 持久授权命中，自动放行: ${this.descriptor.id} · ${ask.toolName}`);
        queue.push({
          type: 'note',
          text: `权限：已授权范围自动放行（${this.descriptor.id} · ${ask.toolName}）`,
          level: 'info',
        });
        respond({ behavior: 'allow', updatedInput: ask.input });
        return;
      }

      const requestId = randomUUID();
      queue.push({
        type: 'permission_request',
        requestId,
        toolUseId: ask.toolUseId,
        toolName: ask.toolName,
        input: ask.input,
        // 弹窗上要显示「为什么问这一句」，否则用户只看到一堵墙
        risk: verdict.risk,
        rule: verdict.rule,
        // A132：把服务端的兜底时刻如实带下去，前端才能画倒计时而不是自己猜。
        // 三家都有 PERMISSION_TIMEOUT；ACP 没有，所以 acp.ts 不带这个字段。
        expiresAt: Date.now() + PERMISSION_TIMEOUT,
        // 双向协议只有 allow / deny 两种答复，只摆这两档
        options: [...CLI_PERMISSION_OPTIONS],
      });

      // 挂起，直到前端 POST /api/permission-response（或超时按拒绝）
      const decision = await this.replies.register(
        requestId,
        () => ({ behavior: 'deny', reasonCode: 'timeout' }),
        PERMISSION_TIMEOUT,
        ctx.sessionId,
        () => ({ behavior: 'deny', reasonCode: 'cancelled' })
      );
      if (decision.behavior === 'allow') {
        respond({ behavior: 'allow', updatedInput: ask.input });
      } else {
        const chosen = decision.optionId
          ? CLI_PERMISSION_OPTIONS.find(o => o.id === decision.optionId)
          : undefined;
        const code =
          (chosen && reasonCodeOfKind(chosen.kind)) || decision.reasonCode || 'user_rejected';
        respond({
          behavior: 'deny',
          message: buildDenialMessage(code, decision.message || ask.toolName),
        });
      }
    };

    const handleControlAsk = (ask: ControlAsk): void => {
      const write = (line: string) => {
        try {
          (child as BidiChild).stdin.write(line + '\n');
        } catch {
          /* 进程已死，忽略 */
        }
      };
      if (ask.kind === 'can_use_tool') {
        void decideAndRespond(ask).catch(err => {
          // 判定本身抛错（不该发生）也必须应答 —— 否则 CLI 挂到 8 分钟超时
          write(buildControlError(ask.requestId, `权限判定失败：${(err as Error).message}`));
        });
        return;
      }
      if (ask.kind === 'interrupt') {
        // 本端没发起过中断；空载荷即「已受理」
        write(buildControlResponse(ask.requestId, {}));
        return;
      }
      // 认识但没实现：明确回错，不装聋
      write(buildControlError(ask.requestId, `未实现的控制请求：${ask.subtype}`));
    };

    // ---- 输出解析 ----

    const handleText = (chunk: string) => {
      // A205：用户已经中止，迟到的输出不再投影（否则中止后还可能弹权限请求）
      if (killed === 'abort') return;
      const clean = stripAnsi(chunk);
      if (!clean) return;
      sawText = true;
      queue.push({ type: 'text', content: clean });
    };

    const handleJsonLine = (line: string) => {
      // A205：同上 —— 已中止就不再解析迟到的事件
      if (killed === 'abort') return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let obj: unknown;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        // 不是 JSON 就按纯文本处理（很多 CLI 会混印进度信息）
        handleText(trimmed + '\n');
        return;
      }
      // A106：双向模式下控制消息优先分流。它不是普通事件 —— 喂给 mapLine
      // 只会被当成无价值行丢掉，而那个请求就永远挂着（等它的是 8 分钟超时）。
      if (bidi) {
        const ask = classifyControlMessage(obj);
        if (ask) {
          handleControlAsk(ask);
          return;
        }
        // result 行 = 整轮结束：关 stdin 让 CLI 自己退。
        // 不关的话它会等下一个用户消息直到我们的超时点火。
        if ((obj as { type?: unknown }).type === 'result') endStdin();
      }
      const token = this.spec.extractResumeToken?.(obj);
      if (token) {
        queue.push({
          type: 'init',
          sessionId: ctx.sessionId,
          resumeToken: token,
          source: this.spec.parse === 'text' ? 'parsed_text' : 'structured_cli',
        });
      }
      const mapped = mapLine?.(obj);
      if (!mapped) {
        // A111：**CLI 层的旁路**。
        //
        // 原来这里是一句 `return` —— 这一行的内容就此消失。而这一层恰恰是
        // 12 个 Agent 里 12 个都走的路（sdk / acp 各只有一个），所以「不认识
        // 就丢掉」在这里的杀伤面最大：CLI 一升级，新增的行类型静默蒸发，
        // 界面上只表现为「它好像少做了什么」，没有任何报错。
        //
        // 代价是会有噪音：有些映射器是**故意**返回 null 的（比如流式增量之后
        // 又来的整段兜底，接了就会重复）。这些行现在也会进旁路。接受这个代价，
        // 因为投影器把整个 run 的 raw 聚成**一块**、最多留 20 条、其余只计数，
        // 且 UI 默认折叠 —— 噪音被关在抽屉里，而丢失是找不回来的。
        queue.push({
          type: 'raw',
          channel: `cli:${cliRawChannel(obj)}`,
          payload: obj,
        });
        return;
      }
      // 一行可能拆成多个事件（如「工具开始 + 工具结果」）
      for (const ev of Array.isArray(mapped) ? mapped : [mapped]) {
        if (ev.type === 'usage') {
          // 用量不是可渲染事件：攒起来，收尾时并进 done
          if (typeof ev.cost === 'number') lastUsage.cost = ev.cost;
          if (typeof ev.tokens === 'number') lastUsage.tokens = ev.tokens;
          continue;
        }
        if (ev.type === 'text') sawText = true;
        if (ev.type === 'error') {
          sawError = true;
          lastStructuredError = ev.message;
        }
        if (ev.type === 'done') sawDone = true;
        queue.push(ev);
      }
    };

    // setEncoding 使用 StringDecoder，能正确处理被切断的多字节 UTF-8
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk: string) => {
      // M01-adjacent：任何输出都证明进程活着 —— 重置静默看门狗。
      // 哪怕是 ANSI 噪音 / 空行也算：这里判的是「进程活性」不是「事件密度」。
      noteOutput();
      if (this.spec.parse === 'jsonl') {
        lineBuf += chunk;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? '';   // 最后一段可能是半行，留着
        for (const line of lines) handleJsonLine(line);
      } else if (this.spec.parse === 'json-object') {
        // 只累积不解析：整体是不是合法 JSON 要等进程结束才知道
        // （半截 JSON 逐行 parse 必然失败，然后按纯文本显示出来 —— 那就全毁了）
        jsonBuf += stripAnsi(chunk);
      } else {
        handleText(chunk);
      }
    });

    child.stderr.on('data', (chunk: string) => {
      noteOutput(); // stderr 同样算「活着」（重连提示、进度条都走这里）
      stderrBuf += stripAnsi(chunk);
      // 保留尾部，避免无限增长
      if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-8000);

      // 命中「不可恢复」模式就立刻判死，不必等到超时
      const fatal = this.spec.fatalStderrPattern;
      if (fatal && !killed && fatal.test(stderrBuf)) {
        const tail = stderrBuf.trim().split(/\r?\n/).slice(-3).join('\n');
        stopAll('fatal', tail);
      }
    });

    child.on('error', (err: Error) => {
      // spawn 失败（ENOENT 等）没有退出码，文案必须和「跑起来但退出非 0」区分：
      // 这一类基本就是没装 / 不在 PATH，别让用户去猜额度或登录（A206）。
      queue.fail(
        new Error(
          describeCliFailure({
            name: this.descriptor.name,
            code: null,
            stderrTail: '',
            spawnError: { message: err.message, code: (err as NodeJS.ErrnoException).code },
            agentId: this.descriptor.id,
          })
        )
      );
    });

    /**
     * A205：结算本次 send()。
     *
     * 两条路都会进来：子进程真的 `close` 了，或「终止后 KILL_SETTLE_MS 内
     * `close` 没来」（孙进程攥着 stdout/stderr 句柄）。幂等 —— 只结算一次，
     * `done` / `error` 绝不重复。
     *
     * forced 时主动 destroy 读端：账已经记了，不再等残留管道施舍 `close`。
     */
    const settle = (code: number | null, forced = false): void => {
      if (settled) return;
      settled = true;
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      unlinkAbort();
      clearTimeout(timer);
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      // A106：进程已经退了，SIGKILL 升级没必要再执行
      cancelKill?.();
      cancelKill = null;
      this.running.delete(ctx.sessionId);
      this.armSettlers.delete(ctx.sessionId);

      if (forced) {
        try {
          child.stdout.destroy();
        } catch {
          /* 已关闭，忽略 */
        }
        try {
          child.stderr.destroy();
        } catch {
          /* 已关闭，忽略 */
        }
      }

      // 冲刷 jsonl 残留
      if (this.spec.parse === 'jsonl' && lineBuf.trim()) handleJsonLine(lineBuf);
      // json-object：把整个累积区当一个 JSON 走同一条管线（续接令牌 / 映射 / 用量）
      if (this.spec.parse === 'json-object' && jsonBuf.trim()) handleJsonLine(jsonBuf);

      const elapsed = Date.now() - started;

      // ---- 被我们主动终止的三种情况，原因必须如实写进事件流 ----
      if (killed === 'abort') {
        // 客户端已经走了，没人听；直接收尾即可
        queue.close();
        return;
      }
      if (killed === 'timeout') {
        // 两种死法分开说：静默 = 「没动静了，可能卡住」；总墙钟 = 「一直在
        // 干但超过失控兜底」。用户据此能判断该重试还是该去查 Agent 本身。
        queue.push({
          type: 'error',
          message:
            timeoutKind === 'idle'
              ? `${this.descriptor.name} 已静默超过 ${Math.round(idleMs / 1000)} 秒无任何输出，可能卡住，已终止。`
              : `${this.descriptor.name} 全程超过 ${Math.round(timeoutMs / 1000)} 秒仍未完成（含工具步骤），已终止。`,
        });
        queue.push({ type: 'done', durationMs: elapsed });
        queue.close();
        return;
      }
      if (killed === 'fatal') {
        // 同样的判死路径有两种原因，文案不能混：
        //   - 登录态缺失（agy 未登录时会打印授权 URL 然后干等 60 秒）
        //   - 真正的不可恢复错误（kimi 的 No model configured、codex 的重连）
        const isAuth = AUTH_HINT_RE.test(stderrBuf);
        const base = isAuth
          ? `需要先登录 ${this.descriptor.name}：\n${fatalDetail || '未提供详细信息'}`
          : `${this.descriptor.name} 遇到不可恢复的错误，已终止：\n${fatalDetail || '未提供详细信息'}`;
        queue.push({
          type: 'error',
          message: appendFailureAdvice(this.descriptor.id, base),
        });
        queue.push({ type: 'done', durationMs: elapsed });
        queue.close();
        return;
      }

      if (code !== 0) {
        const tail = stderrBuf.trim().split(/\r?\n/).slice(-6).join('\n');
        const isAuth = AUTH_HINT_RE.test(stderrBuf);
        const message = isAuth
          ? appendFailureAdvice(
              this.descriptor.id,
              `需要先登录 ${this.descriptor.name}：${tail || lastStructuredError || '未提供详细信息'}`
            )
          : describeCliFailure({
              name: this.descriptor.name,
              code,
              stderrTail: tail,
              lastStructuredError: lastStructuredError || undefined,
              logDirs: this.spec.logDir ? [this.spec.logDir] : [],
              agentId: this.descriptor.id,
            });
        queue.push({ type: 'error', message });
      } else if (!sawText && !sawError) {
        // 一个字都没输出 —— 明确告诉用户，而不是静默成功。
        // stderr 里往往有真正的原因（网络失败、需要初始化等），一并带出来。
        // ⚠️ 已经给过 error 的不要再来一条：pi 的请求级失败就是这样，
        //    真实原因在 JSON 流里，再补一句「没有任何输出」只会把真因盖住。
        const tail = stderrBuf.trim().split(/\r?\n/).slice(-6).join('\n');
        queue.push({
          type: 'error',
          message: tail
            ? `${this.descriptor.name} 没有产生任何输出，stderr：\n${tail}`
            : `${this.descriptor.name} 没有产生任何输出（退出码 0）。可能需要在终端先完成一次初始化或登录。`,
        });
      }

      // 适配器自己发过 done（带 token 用量）就不再补：重复的 done 会让
      // 投影器收到两次终局，用量也可能被后一个空载荷覆盖掉
      if (!sawDone) {
        queue.push({ type: 'done', durationMs: elapsed, ...lastUsage });
      }
      queue.close();
    };

    // A205：abort() 在 send() 之外被调用时也要能挂上同一道有界收尾
    this.armSettlers.set(ctx.sessionId, armSettleTimer);

    child.on('close', (code: number | null) => settle(code));


    try {
      for await (const ev of queue) yield ev;
    } finally {
      unlinkAbort();
      // A106：消费方提前收尾（客户端断开）时进程可能还活着 ——
      // 走同一条优雅终止链，不让 CLI 成为没人管的孤儿。
      if (!child.killed && this.running.has(ctx.sessionId)) {
        terminateGracefully(child, TERM_GRACE_MS);
      }
      // A205：消费方提前走了也要保证「kill 之后不被残留管道拖住」
      armSettleTimer();
      this.armSettlers.delete(ctx.sessionId);
      this.running.delete(ctx.sessionId);
      // A106：双向模式的待答复权限请求随之作废（前端不等了）。
      // A108：只作废本会话的 —— 同一 Agent 可能同时在别的会话里等答复
      this.replies.clear(ctx.sessionId);
    }
  }

  abort(sessionId: string): void {
    const child = this.running.get(sessionId);
    if (child && !child.killed) {
      // A106：与 send() 内同一条终止链（先 SIGTERM 再 SIGKILL）——
      // 不各写一份，两份必然漂移。
      terminateGracefully(child, TERM_GRACE_MS);
      // A205：挂上有界收尾，避免孙进程攥着管道导致 send() 永不结束
      this.armSettlers.get(sessionId)?.();
      this.running.delete(sessionId);
    }
  }

  /**
   * A106：双向模式的权限答复入口（与 SdkAdapter 同形状）。
   * 一次性模式永远返回 false —— 它们不产生 permission_request 事件。
   */
  resolvePermission(requestId: string, decision: PermissionDecision): boolean {
    return this.replies.settle(requestId, decision);
  }
}
