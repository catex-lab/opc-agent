/**
 * Agent 升级代跑（2026-11-29，用户拍板「一键代跑升级」）。
 *
 * ## 它做什么 / 不做什么
 *
 * 做：把**定义表里声明过官方 npm 包名**的 Agent 的升级命令
 * （`npm i -g <pkg>@latest`）拉起在一个用户可见的会话里（PTY 优先，管道
 * 兜底），输出全程可见、随时可中止；进程退出后**自动重新探测 + 强制重查
 * 版本结论**——徽标自己刷新，成功与否以探测结果为准，不解析输出猜。
 *
 * 不做：不碰安装脚本（`irm xxx | iex` 类永远不会代跑——那是「只复制不代跑」
 * 纪律的真正标的）；不升级脚本安装的副本（qoder 是 `install.method:'script'`，
 * npm 装一份新副本不会生效于 PATH 上那份，代跑只会制造「升级成功但版本没变」
 * 的假象——如实拒绝）；不升级 vendor 内置组件（codex 随 OPC 发版走）。
 *
 * ## 对「只复制不代跑」纪律的例外边界（用户拍板 2026-11-29）
 *
 * 例外**只**覆盖：`updateSource.kind === 'npm'` 且 `install.method === 'npm'`
 * 的条目；命令由服务端从定义表拼出（pkg 名不来自前端）；命令原文在对话框
 * 里先展示再执行；输出全程可见、可中止；完成后以真实探测结果刷新结论。
 * 安装（首次安装/修复）仍然只复制不代跑。
 *
 * ## 全局单会话
 *
 * 与登录代管同一取舍：同一时刻只跑一个升级会话；再点先杀旧的。
 * 关掉对话框 = 停止升级（明确动作），不做「后台继续升级」的隐式行为。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import { findDef } from './definitions.js';
import { parseVersion, resolveUpdateSourcePkg } from './versionCheck.js';

const OUTPUT_TAIL_BYTES = 64 * 1024;

export interface UpgradeRunnerState {
  agentId: string | null;
  /** 升级命令原文（对话框确认区展示的就是它） */
  command: string | null;
  running: boolean;
  /** true = node-pty（真终端）；false = 管道版（界面如实标注） */
  pty: boolean;
  startedAt: string | null;
  exitCode: number | null;
  /** 输出尾巴（64KB），晚来的订阅者/轮询者读它 */
  output: string;
}

let current: {
  agentId: string;
  kind: 'pty' | 'pipe';
  write(data: string): void;
  kill(): void;
} | null = null;

/** 退出钩子：路由层注入（退出码 0 → 重新探测 + 强制重查版本结论） */
let exitHook: ((agentId: string, exitCode: number | null) => void) | null = null;

const listeners = new Set<(chunk: string) => void>();
let outputTail = '';
let state: UpgradeRunnerState = {
  agentId: null,
  command: null,
  running: false,
  pty: false,
  startedAt: null,
  exitCode: null,
  output: '',
};

function setState(patch: Partial<UpgradeRunnerState>): void {
  state = { ...state, ...patch };
}

function pushOutput(chunk: string): void {
  outputTail = (outputTail + chunk).slice(-OUTPUT_TAIL_BYTES);
  state = { ...state, output: outputTail };
  for (const cb of listeners) {
    try {
      cb(chunk);
    } catch {
      /* 单个订阅者异常不影响进程 */
    }
  }
}

export function getUpgradeState(): UpgradeRunnerState {
  return state;
}

export function subscribeUpgradeOutput(cb: (chunk: string) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function stopUpgrade(): void {
  current?.kill();
  current = null;
  if (state.running) setState({ running: false });
}

export function writeUpgrade(data: string): void {
  current?.write(data);
}

/**
 * 守卫 + 命令拼装的唯一实现：startUpgrade 与 previewUpgrade 共用。
 * 拒绝都给**原因**（原因即指引）：没声明来源 / vendor 型 / 脚本安装。
 */
function resolveUpgradeCommand(
  agentId: string,
  installedVersion?: string
): { command: string; pkg: string } | { error: string } {
  const def = findDef(agentId);
  if (!def) return { error: 'Agent 不存在' };
  const source = def.updateSource;
  if (!source) return { error: '该 Agent 没有可核实的升级来源，不代跑' };
  if (source.kind === 'vendor') {
    return { error: '内置组件随 OPC Agent 发版升级，升级应用本体即可' };
  }
  // install 信息合并在 descriptor.install（AGENT_DEFS 模块加载时合并），
  // 不在 def 顶层——读错层级等于没有守卫（2026-11-29 实测教训）。
  const installMethod = def.descriptor.install?.method;
  if (installMethod && installMethod !== 'npm') {
    return {
      error: `该 Agent 是「${installMethod}」安装，npm 升级不会生效于本机已装副本——请用官方渠道升级`,
    };
  }
  // 与版本检查同一套选包逻辑：双线分发按已装主版本走 alt
  const pkg = resolveUpdateSourcePkg(source, parseVersion(installedVersion ?? '')?.major ?? 0);
  return { command: `npm i -g ${pkg}@latest`, pkg };
}

/** 「确认区」用：只算命令原文，不拉进程——命令原文先展示再执行。 */
export function previewUpgrade(
  agentId: string,
  installedVersion?: string
): { command: string } | { error: string } {
  const resolved = resolveUpgradeCommand(agentId, installedVersion);
  return 'error' in resolved ? resolved : { command: resolved.command };
}

/**
 * 「升级」动作的唯一入口。服务端从定义表拼命令，前端只传 agentId。
 * `installedVersion` 由路由层从 registry 取（探测写入的 status.version），
 * 双线分发（opencode 1.x/2.x）按它选 alt 包。
 */
export function startUpgrade(
  agentId: string,
  installedVersion?: string
): { started: boolean; pty: boolean; command: string } | { error: string } {
  const resolved = resolveUpgradeCommand(agentId, installedVersion);
  if ('error' in resolved) return resolved;
  const { command } = resolved;

  if (current && state.agentId === agentId && state.running) {
    return { started: false, pty: state.pty, command };
  }
  if (current) stopUpgrade();

  outputTail = '';
  setState({
    agentId,
    command,
    running: true,
    startedAt: new Date().toISOString(),
    exitCode: null,
    output: '',
  });

  const onExit = (code: number | null) => {
    setState({ running: false, exitCode: code });
    pushOutput(`\r\n[进程已退出（退出码 ${code ?? '未知'}）]\r\n`);
    current = null;
    if (exitHook) {
      try {
        exitHook(agentId, code);
      } catch (err) {
        pushOutput(`[复检触发失败：${(err as Error).message}]\r\n`);
      }
    }
  };

  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const args = ['i', '-g', `${resolved.pkg}@latest`];
  // PTY 优先：彩色实时输出。Windows 的 .cmd 不能直接 CreateProcess，
  // 套 cmd /c（与登录代管「裸命令名」的可靠性同源）。
  if (!injectedSpawner) {
    try {
      const require2 = createRequire(import.meta.url);
      const pty = require2('node-pty') as {
        spawn(file: string, args: string[], opts: Record<string, unknown>): {
          onData(cb: (chunk: string) => void): void;
          onExit(cb: (e: { exitCode: number }) => void): void;
          write(data: string): void;
          kill(): void;
        };
      };
      const isWin = process.platform === 'win32';
      const ptyFile = isWin ? (process.env.ComSpec ?? 'cmd.exe') : npmBin;
      const ptyArgs = isWin ? ['/c', npmBin, ...args] : args;
      const proc = pty.spawn(ptyFile, ptyArgs, {
        name: 'xterm',
        cols: 100,
        rows: 30,
        cwd: os.tmpdir(),
        env: process.env as Record<string, string>,
      });
      proc.onData(chunk => pushOutput(typeof chunk === 'string' ? chunk : String(chunk)));
      proc.onExit(e => onExit(e.exitCode));
      current = {
        agentId,
        kind: 'pty',
        write: d => proc.write(d),
        kill: () => proc.kill(),
      };
      setState({ pty: true });
      return { started: true, pty: true, command };
    } catch {
      /* 落到管道版 */
    }
  }

  // 管道兜底（或测试注入的 spawner）。
  // ⚠️ Windows 上不能直接 spawn('npm.cmd', …, { shell:false })：Node 22 出于
  // CVE-2024-27980 对 .cmd/.bat 一律抛 EINVAL（2026-11-29 打包版实测踩中）。
  // 与 PTY 分支同源：套 cmd.exe /c。注入式 spawner 保持收 npmBin（闸门断言
  // 「file 含 npm」不受影响）。
  try {
    const isWin = process.platform === 'win32';
    const spawnFile = isWin ? (process.env.ComSpec ?? 'cmd.exe') : npmBin;
    const spawnArgs = isWin ? ['/d', '/s', '/c', 'npm', ...args] : args;
    const child: ChildProcess =
      injectedSpawner?.(npmBin, args) ??
      spawn(spawnFile, spawnArgs, {
        cwd: os.tmpdir(),
        shell: false, // cmd.exe 自己就是 shell 外壳；Node 层仍不开 shell，参数数组传递
        windowsHide: true, // npm i -g 无交互，不弹独立控制台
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
    return { started: true, pty: false, command };
  } catch (err) {
    setState({ running: false, exitCode: -1 });
    pushOutput(`[拉起失败：${(err as Error).message}]\r\n`);
    current = null;
    return { started: false, pty: false, command };
  }
}

export function setUpgradeExitHook(fn: ((agentId: string, exitCode: number | null) => void) | null): void {
  exitHook = fn;
}

// ============= 测试注入口（闸门专用） =============

type SpawnerLike = (file: string, args: string[]) => ChildProcess;
let injectedSpawner: SpawnerLike | null = null;

/** @internal 闸门注入 spawner（不跑真实 npm） */
export function __setUpgradeSpawnerForTest(fn: SpawnerLike | null): void {
  injectedSpawner = fn;
}

/** @internal 闸门清空会话态 */
export function __resetUpgradeRunnerForTest(): void {
  current = null;
  outputTail = '';
  state = {
    agentId: null,
    command: null,
    running: false,
    pty: false,
    startedAt: null,
    exitCode: null,
    output: '',
  };
  injectedSpawner = null;
  exitHook = null;
}
