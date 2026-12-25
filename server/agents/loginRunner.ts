/**
 * 登录代管的进程编排（P2，接入架构收敛方案）。
 *
 * ## 它做什么 / 不做什么
 *
 * 做：把**厂商自己的登录命令**拉起在一个用户可见的会话里（PTY 优先，管道
 * 兜底），输出流给界面；进程退出后**自动跑一次 canary 复检**——绿了名册
 * 自己点亮，失败给出诊断分类。全程不解析、不代存任何凭据。
 *
 * 不做：不碰 `~/.<agent>/`、不替用户点浏览器、不在输出里找「是否成功」
 * （成功与否由 canary 说了算，输出只是给人看的）。
 *
 * ## 两个通道
 *
 * 与工作区终端（electron/terminal.ts）同一套取舍：PTY 优先（交互式菜单、
 * 密码输入需要 TTY），node-pty 加载失败降级管道版（交互式菜单不可用，
 * 界面会如实标注）。在 server 进程里直接 import node-pty——它是 N-API
 * 模块，Node/Electron 双 ABI 可用（terminal.ts 顶部已实测论证）。
 *
 * ## 全局单会话
 *
 * 桌面单用户：同一时刻只跑一个登录会话；再点「打开登录」先杀旧的。
 * 登录进程不绑定窗口生命周期——用户关掉对话框=停止登录（明确动作），
 * 不做「后台继续登录」的隐式行为。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import { findDef, type LoginAutoInputs, type LoginAutoStep } from './definitions.js';
import { expandPath, findExecutable } from './probe.js';
import { runCanary } from './canary.js';
import { agentSpawnEnv } from '../agent-credentials.js';

// 双形态解析基址：开发态 tsx 是 ESM（import.meta.url 可用），打包态 esbuild
// 把本模块内联进 main.cjs（format:'cjs'），import.meta 是空对象、url 为
// undefined —— createRequire(undefined) 会抛「filename must be ... Received
// undefined」，PTY 加载失败退化成管道版（agy 这类必须交互的登录就卡死）。
// CJS 包装器提供 __filename，以它建 require 可向上解析到 app.asar/node_modules。
declare const __filename: string | undefined;

const OUTPUT_TAIL_BYTES = 64 * 1024;
/** xterm 需要未剥 ANSI 的原始字节流；留更大的尾巴供晚连上的 SSE 快照回放。 */
const RAW_OUTPUT_TAIL_BYTES = 256 * 1024;

/**
 * PTY 输出里的终端控制序列（颜色、光标定位、清行、OSC 标题…）。
 * 登录终端对话框是 `<pre>` 行式呈现而不是 xterm —— 不剥掉的话
 * `[K` / `[10;1H` 这类字面量会糊在授权 URL 和提示语之间（agy 的交互界面实测，
 * 它还会发 `ESC[>4;2m` 这类带私有参数 `>` 的 CSI，旧式只认数字的正则会漏）。
 */
const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;

function stripTerminalAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

/** 自动导航状态机的可观测阶段 */
export type AutoNavPhase = 'running' | 'done' | 'abandoned' | 'cancelled';

export interface AutoNavState {
  phase: AutoNavPhase;
  stepIndex: number;
  totalSteps: number;
  currentLabel?: string;
}

/** 纯函数：在一段文本里从游标处匹配 expect，返回命中区间（相对 text）或 null */
export function matchAutoExpect(
  expect: LoginAutoStep['expect'],
  text: string
): { index: number; length: number } | null {
  if (typeof expect === 'string') {
    const idx = text.toLowerCase().indexOf(expect.toLowerCase());
    return idx < 0 ? null : { index: idx, length: expect.length };
  }
  try {
    const flags = expect.flags ?? 'i';
    const m = new RegExp(expect.pattern, flags).exec(text);
    return m ? { index: m.index, length: m[0].length } : null;
  } catch {
    return null;
  }
}

/**
 * 纯函数：发送前安全守卫——绝不代填凭据。
 * 拒绝空键流、超长键流，以及疑似 API Key / 私钥 / 长令牌的 send。
 */
export function autoSendGuard(send: string): string | null {
  if (typeof send !== 'string' || send.length === 0) return '空键流';
  if (Buffer.byteLength(send, 'utf8') > 64) return '键流超长（>64 字节）';
  // 常见凭据形态：sk- / ghp_ / github_pat_ / 长连续 base64url 串 / PEM 私钥
  if (/(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|github_pat_|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|[A-Za-z0-9+/_-]{40,}={0,2})/.test(send)) {
    return '疑似凭据，拒绝代填';
  }
  return null;
}

export interface AutoDriverHooks {
  /** 写键进 PTY（与 /write raw:true 同语义） */
  write(data: string): void;
  /** 往终端输出一行如实提示（非致命放弃/取消时） */
  notice(line: string): void;
  /** 状态变更回调 */
  onState(patch: AutoNavState): void;
  /** 可注入时钟/定时器，便于确定性单测 */
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * 输出信号驱动的自动导航状态机（单调游标 + 超时/取消 + 安全守卫）。
 *
 * 时序：start → 等当前步 expect（游标之后的新输出）→ 命中后 settleMs →
 * send 导航键 → 推进下一步；全部完成 = done，超时/取消 = abandoned/cancelled，
 * 均非致命且不杀登录进程。用户任意输入会调用 cancel() 立即停发键。
 */
export class AutoDriver {
  private readonly config: LoginAutoInputs;
  private readonly hooks: AutoDriverHooks;
  private readonly steps: LoginAutoStep[];
  private buffer = '';
  private cursor = 0;
  private stepIndex = 0;
  private phase: AutoNavPhase = 'running';
  private stepTimer: unknown = null;
  private settleTimer: unknown = null;
  private overallTimer: unknown = null;
  private sent = new Set<string>();

  constructor(config: LoginAutoInputs, hooks: AutoDriverHooks) {
    this.config = config;
    this.steps = config.steps ?? [];
    this.hooks = hooks;
  }

  start(): void {
    this.emitState();
    if (this.steps.length === 0) {
      this.finish('done');
      return;
    }
    this.armStepTimer();
    const overall = this.config.overallTimeoutMs ?? 60000;
    this.overallTimer = this.hooks.setTimeout(() => this.abandon('总超时'), overall);
  }

  /** 喂入剥 ANSI 后的增量输出；仅从单调游标之后匹配，防重放/防旧输出误命中 */
  feed(chunk: string): void {
    if (this.phase !== 'running') return;
    this.buffer = (this.buffer + chunk).slice(-RAW_OUTPUT_TAIL_BYTES);
    if (this.cursor > this.buffer.length) this.cursor = this.buffer.length;
    this.tryMatch();
  }

  private tryMatch(): void {
    if (this.phase !== 'running') return;
    const step = this.steps[this.stepIndex];
    if (!step) {
      this.finish('done');
      return;
    }
    const slice = this.buffer.slice(this.cursor);
    const hit = matchAutoExpect(step.expect, slice);
    if (!hit) return;
    // 命中：游标推进到本次命中末尾，防同一步重复消费
    this.cursor += hit.index + hit.length;
    this.clearStepTimer();
    const settle = step.settleMs ?? 250;
    const fire = () => {
      if (this.phase !== 'running') return;
      const bad = autoSendGuard(step.send);
      if (bad) {
        this.abandon(`安全守卫拒绝「${step.label ?? step.id}」：${bad}`);
        return;
      }
      // 每步默认最多发一次（repeatable=true 才允许重复）
      if (step.repeatable || !this.sent.has(step.id)) {
        this.sent.add(step.id);
        this.hooks.write(step.send);
      }
      if (step.repeatable) {
        // 允许重复时，从当前缓冲末尾继续等下一次命中
        this.cursor = this.buffer.length;
      } else {
        this.stepIndex += 1;
        // 发键后跳过此前缓冲，下一步只看新输出
        this.cursor = this.buffer.length;
        if (this.stepIndex >= this.steps.length) {
          this.finish('done');
          return;
        }
        this.emitState();
        this.armStepTimer();
      }
    };
    if (settle <= 0) fire();
    else this.settleTimer = this.hooks.setTimeout(fire, settle);
  }

  private armStepTimer(): void {
    const step = this.steps[this.stepIndex];
    if (!step) return;
    this.stepTimer = this.hooks.setTimeout(
      () => this.abandon(`等待「${step.label ?? step.id}」超时`),
      step.timeoutMs ?? 15000
    );
  }

  private abandon(reason: string): void {
    this.hooks.notice(`\r\n[自动导航已停止：${reason}，请继续手动操作]\r\n`);
    this.finish('abandoned');
  }

  /** 用户接管或进程退出：立即停发键，非致命 */
  cancel(): void {
    if (this.phase === 'done' || this.phase === 'cancelled') return;
    this.phase = 'cancelled';
    this.clearAllTimers();
    this.emitState();
  }

  private finish(phase: AutoNavPhase): void {
    this.phase = phase;
    this.clearAllTimers();
    this.emitState();
  }

  private emitState(): void {
    const step = this.steps[this.stepIndex];
    this.hooks.onState({
      phase: this.phase,
      stepIndex: Math.min(this.stepIndex, this.steps.length),
      totalSteps: this.steps.length,
      currentLabel: this.phase === 'running' ? step?.label : undefined,
    });
  }

  private clearStepTimer(): void {
    if (this.stepTimer !== null) {
      this.hooks.clearTimeout(this.stepTimer);
      this.stepTimer = null;
    }
    if (this.settleTimer !== null) {
      this.hooks.clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearStepTimer();
    if (this.overallTimer !== null) {
      this.hooks.clearTimeout(this.overallTimer);
      this.overallTimer = null;
    }
  }
}

export interface LoginRunnerState {
  agentId: string | null;
  running: boolean;
  /** true = node-pty（真终端）；false = 管道版（交互菜单不可用，界面如实标注） */
  pty: boolean;
  startedAt: string | null;
  exitCode: number | null;
  /** 输出尾巴（64KB），晚来的订阅者/轮询者读它 */
  output: string;
  /** 输出驱动自动导航的可观测状态；未配置 autoInputs 时无此字段 */
  auto?: AutoNavState;
}

let current: {
  agentId: string;
  kind: 'pty' | 'pipe';
  // pty 进程与管道子进程的并集操作面
  write(data: string): void;
  resize?(cols: number, rows: number): void;
  kill(): void;
} | null = null;

const listeners = new Set<(chunk: string) => void>();
const rawListeners = new Set<(chunk: string) => void>();
let outputTail = '';
let rawOutputTail = '';
let autoDriver: AutoDriver | null = null;
let state: LoginRunnerState = {
  agentId: null,
  running: false,
  pty: false,
  startedAt: null,
  exitCode: null,
  output: '',
};

function pushOutput(text: string): void {
  // 原始流（含光标移动 / 重绘 / 颜色控制码）原样推给 xterm 做终端仿真；
  // 下面剥 ANSI 的拼接版只留给旧 /state 轮询字段兼容使用。
  rawOutputTail = (rawOutputTail + text).slice(-RAW_OUTPUT_TAIL_BYTES);
  for (const cb of rawListeners) cb(text);
  const clean = stripTerminalAnsi(text);
  if (!clean) return;
  // 自动导航只看剥 ANSI 后的可见文本；notice() 自身也走 pushOutput，
  // 但那时 phase 已非 running，feed() 会直接返回，不会自激。
  autoDriver?.feed(clean);
  outputTail = (outputTail + clean).slice(-OUTPUT_TAIL_BYTES);
  // ConPTY 清行（ESC[K\r\n）会在提示语后留下成片空行；不折叠的话 <pre> 自动滚底
  // 时用户看到的主要是空白，提示语反而被顶出可视区（agy 登录页实测）。
  state = { ...state, output: outputTail.replace(/(?:\r?\n){3,}/g, '\n\n') };
  for (const cb of listeners) cb(clean);
}

function setState(patch: Partial<LoginRunnerState>): void {
  state = { ...state, ...patch };
}

export function getLoginState(): LoginRunnerState {
  return state;
}

export function subscribeLoginOutput(cb: (chunk: string) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function getLoginRawTail(): string {
  return rawOutputTail;
}

export function subscribeLoginRaw(cb: (chunk: string) => void): () => void {
  rawListeners.add(cb);
  return () => rawListeners.delete(cb);
}

/**
 * 用户按键/输入：先取消自动导航（用户接管即停），再写键。
 * 自动导航自己发键走 drivers 的 write hook（不经此函数），避免自取消。
 */
export function writeLogin(data: string): void {
  cancelAuto();
  current?.write(data);
}

export function resizeLogin(cols: number, rows: number): void {
  current?.resize?.(cols, rows);
}

/** 用户接管或关窗：立即停发自动导航键，非致命、不杀登录进程 */
export function cancelAuto(): void {
  if (!autoDriver) return;
  autoDriver.cancel();
  autoDriver = null;
  setState({ auto: undefined });
}

/** 按 def.login.autoInputs 启动自动导航；无配置或管道版（ptyOnly）不启动 */
function maybeStartAuto(agentId: string, pty: boolean): void {
  const def = findDef(agentId);
  const inputs = def?.login?.autoInputs;
  if (!inputs || inputs.steps.length === 0) return;
  if (pty === false && inputs.ptyOnly !== false) return;
  autoDriver?.cancel();
  autoDriver = new AutoDriver(inputs, {
    write: d => current?.write(d),
    notice: line => pushOutput(line),
    onState: patch => setState({ auto: patch }),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  });
  autoDriver.start();
}

export function stopLogin(): void {
  cancelAuto();
  current?.kill();
}

/**
 * 拉起某 Agent 的登录命令。def.login 不存在 = 没有已核实的命令，拒绝。
 * 返回 false = 已有会话在跑且就是同一个 Agent（幂等）。
 */
export function startLogin(
  agentId: string,
  extraEnv?: Record<string, string>
): { started: boolean; pty: boolean } | { error: string } {
  const def = findDef(agentId);
  if (!def?.login) {
    return { error: '该 Agent 没有已核实的登录命令（login 表未收录）' };
  }
  if (current && state.agentId === agentId && state.running) {
    return { started: false, pty: state.pty };
  }
  if (current) stopLogin();
  cancelAuto();

  const { command, args = [] } = def.login;
  // 登录命令按 Agent 自己的搜索路径解析（extraPaths 等）：agy 装在
  // %LOCALAPPDATA%\agy\bin，不一定在服务进程的 PATH 里；解析不到就退回原名交给 spawn 报错。
  const resolvedCommand = findExecutable(command, (def.extraPaths ?? []).map(expandPath)) ?? command;
  outputTail = '';
  rawOutputTail = '';
  setState({
    agentId,
    running: true,
    startedAt: new Date().toISOString(),
    exitCode: null,
    output: '',
  });

  const onExit = (code: number | null) => {
    cancelAuto();
    setState({ running: false, exitCode: code });
    pushOutput(`\r\n[进程已退出（退出码 ${code ?? '未知'}），正在自动复检…]\r\n`);
    // 复检闭环：登录完成（无论成败）立刻跑 canary，名册自己更新
    void runCanary(agentId)
      .then(d => pushOutput(`[复检结论：${d.class}${d.detail ? `（${d.detail.slice(0, 80)}）` : ''}]\r\n`))
      .catch(() => pushOutput('[复检失败：请手动点「真实检测」]\r\n'));
    current = null;
  };

  // PTY 优先
  let ptyFailure = '';
  try {
    // 动态 require：node-pty 是原生模块，加载失败走管道兜底（terminal.ts 同款取舍）。
    // 用 createRequire 而不是静态 import：node-pty 无 ESM 入口；它是 N-API 模块，
    // Node/Electron 双 ABI 可用（terminal.ts 顶部已实测论证）。
    const require2 = createRequire(
      typeof __filename === 'string' ? __filename : import.meta.url
    );
    const pty = require2('node-pty') as {
      spawn(file: string, args: string[], opts: Record<string, unknown>): {
        onData(cb: (chunk: string) => void): void;
        onExit(cb: (e: { exitCode: number }) => void): void;
        write(data: string): void;
        resize(cols: number, rows: number): void;
        kill(): void;
      };
    };
    // 统一走 agentChildEnv 出口：只带该 Agent 自己的凭据，剔除本机 token / 别家 Key
    const mergedEnv = agentSpawnEnv(agentId, extraEnv) as Record<string, string>;
    const proc = pty.spawn(resolvedCommand, args, {
      name: 'xterm',
      cols: 100,
      rows: 30,
      cwd: os.tmpdir(),
      env: mergedEnv,
    });
    proc.onData(chunk => pushOutput(typeof chunk === 'string' ? chunk : String(chunk)));
    proc.onExit(e => onExit(e.exitCode));
    current = {
      agentId,
      kind: 'pty',
      write: d => proc.write(d),
      resize: (cols, rows) => {
        try { proc.resize(cols, rows); } catch { /* 进程刚退出 */ }
      },
      kill: () => proc.kill(),
    };
    setState({ pty: true });
    maybeStartAuto(agentId, true);
    return { started: true, pty: true };
  } catch (err) {
    ptyFailure = ((err as Error)?.message || String(err)).slice(0, 300);
    console.warn('[LoginRunner] PTY 不可用:', ptyFailure);
  }

  // 静默降级会表现成「点了登录，弹窗一片空白」——失败原因必须进输出。
  if (ptyFailure) {
    pushOutput(`\r\n[交互终端不可用：${ptyFailure}]\r\n`);
    if (def.login.ptyRequired) {
      const cmdLine = [command, ...args].join(' ');
      pushOutput(
        `\r\n[该登录流程必须交互式终端，无 TTY 的管道模式不会显示菜单。` +
        `请在外部终端执行 ${cmdLine} 完成登录，回到应用后点「重新探测」。]\r\n`
      );
      setState({ running: false, exitCode: -1, pty: false });
      current = null;
      return {
        error: `无法启动交互式终端（${ptyFailure}）；请在外部终端运行 ${cmdLine} 完成登录`,
      };
    }
    pushOutput('\r\n[已降级为管道版；交互菜单不可用。]\r\n');
  }

  // 管道兜底：交互式菜单不可用（如实标注），但「打印 URL → 回车」类流程可用
  try {
    const child: ChildProcess = spawn(resolvedCommand, args, {
      cwd: os.tmpdir(),
      env: agentSpawnEnv(agentId, extraEnv),
      shell: false,
      windowsHide: false, // 登录要看输出，允许弹独立控制台（PTY 失败时的可见性兜底）
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d: Buffer) => pushOutput(d.toString('utf8')));
    child.stderr?.on('data', (d: Buffer) => pushOutput(d.toString('utf8')));
    child.on('error', (err: Error) => {
      pushOutput(`\r\n[拉起失败：${err.message}]\r\n`);
      onExit(-1);
    });
    child.on('close', code => onExit(code ?? -1));
    current = {
      agentId,
      kind: 'pipe',
      write: d => child.stdin?.write(d),
      kill: () => child.kill(),
    };
    setState({ pty: false });
    maybeStartAuto(agentId, false);
    return { started: true, pty: false };
  } catch (err) {
    setState({ running: false, exitCode: -1 });
    pushOutput(`[拉起失败：${(err as Error).message}]\r\n`);
    current = null;
    return { started: false, pty: false };
  }
}
