/**
 * Agent 升级代跑（2026-11-29，用户拍板「一键代跑升级」；11-29 夜改静默并发）。
 *
 * ## 它做什么 / 不做什么
 *
 * 做：把**定义表里声明过官方 npm 包名**的 Agent 的升级命令
 * （`npm i -g <pkg>@latest`）拉起在后台（PTY 优先，管道兜底）；进程退出后
 * **自动重新探测 + 强制重查版本结论**——徽标自己刷新，成功与否以探测
 * 结果为准，不解析输出猜。失败时由路由层写一条站内信。
 *
 * 不做：不碰安装脚本（`irm xxx | iex` 类永远不会代跑——那是「只复制不代跑」
 * 纪律的真正标的）；不升级脚本安装的副本（qoder 是 `install.method:'script'`，
 * npm 装一份新副本不会生效于 PATH 上那份，代跑只会制造「升级成功但版本没变」
 * 的假象——如实拒绝）；不升级 vendor 内置组件（codex 随 OPC 发版走）。
 *
 * ## 对「只复制不代跑」纪律的例外边界（用户拍板 2026-11-29）
 *
 * 例外**只**覆盖：`updateSource.kind === 'npm'` 且 `install.method === 'npm'`
 * 的条目；命令由服务端从定义表拼出（pkg 名不来自前端）；命令原文在确认
 * 对话框里先展示再执行；完成后以真实探测结果刷新结论。
 * 安装（首次安装/修复）仍然只复制不代跑。
 *
 * ## 并发模型（2026-11-29 夜，用户拍板「升级期间点另一个 Agent 也能更新」）
 *
 * 按 agentId 分会话，各会话有独立 state / 输出尾巴 / 子进程句柄：
 *   • 同一 Agent 重复点 → 复用在跑的会话（不重起）；
 *   • 不同 Agent 可同时升级，互不抢占；
 *   • `stopUpgrade(agentId)` 只停指定；`stopAllUpgrades()` 停全部（应用退出）。
 *
 * 静默升级不再有「关对话框 = 停止」的语义：对话框确认后即关闭，升级在
 * 后台继续，直到退出或用户显式中止。应用退出时由 `stopAllUpgrades` 收口，
 * Windows 上补 taskkill /T 杀整棵树（npm 会再拉孙进程）。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { findDef } from './definitions.js';
import { compareVersions, parseVersion, resolveUpdateSourcePkg } from './versionCheck.js';
import { agentChildEnv } from '../child-env.js';

// 双形态解析基址：与 claude-sdk.ts / loginRunner.ts 同款。打包态 CJS 下
// import.meta.url 为 undefined，createRequire(undefined) 会让升级命令的 PTY
// 通道失效并静默退化管道版；CJS 用 __filename 建 require。
declare const __filename: string | undefined;

const OUTPUT_TAIL_BYTES = 64 * 1024;

/**
 * 升级进程最长运行时间（10 分钟）。
 *
 * npm registry 卡住时进程既不退出也不报错，旧实现会让「升级中」永远转下去
 * （2026-12-27 实测：npm 直连 registry.npmjs.org 反复 ECONNRESET，挂了 10 分钟
 * 仍 running）。到点自动中止并写站内信；测试可注入更短值。
 */
export const UPGRADE_TIMEOUT_MS = 10 * 60 * 1000;
let upgradeTimeoutMs = UPGRADE_TIMEOUT_MS;

/** 退出钩子附加事实：目标版本 / 安装前缀 / 是否超时或被用户中止 */
export interface UpgradeExitMeta {
  command: string;
  targetVersion: string;
  /** 显式传给 npm 的全局前缀（探测到的安装位置）；缺省 = 默认 npm 全局目录 */
  prefix?: string;
  timedOut?: boolean;
  cancelled?: boolean;
}

/**
 * 从探测到的可执行文件路径反推 npm 全局前缀。
 *
 * 为什么必须反推：探测/聊天按 PATH 解析二进制（本机 pi 在 hermes\node、
 * deveco 在 WorkBuddy node 目录），而 `npm i -g` 默认写 PATH 里第一个 npm
 * 的前缀（Roaming\npm）—— 装完探测读到的还是旧那份，表现为「升级成功但
 * 版本没变」。升级命令显式带 `--prefix <探测到的前缀>` 才能装到 OPC 实际
 * 使用的那一份。
 *
 * 判据只认目录事实（Windows 前缀根有 node_modules；Unix 是 <prefix>/bin +
 * <prefix>/lib/node_modules），推不出返回 null 由调用方拒绝代跑，不瞎猜。
 */
export function inferNpmPrefix(binaryPath: string | undefined | null): string | null {
  if (!binaryPath) return null;
  try {
    const dir = path.dirname(path.resolve(binaryPath));
    if (process.platform === 'win32') {
      return fs.statSync(path.join(dir, 'node_modules')).isDirectory() ? dir : null;
    }
    if (path.basename(dir) === 'bin') {
      const prefix = path.dirname(dir);
      if (fs.statSync(path.join(prefix, 'lib', 'node_modules')).isDirectory()) return prefix;
    }
    return fs.statSync(path.join(dir, 'node_modules')).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

/** 命令原文里的单个参数：含空白或引号时加双引号（与 spawn 参数语义一致） */
function quoteShellArg(value: string): string {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

/** 升级命令原文的唯一拼装点（preview 展示 / start 重算比对 / spawn 参数同源） */
export function buildUpgradeCommand(pkg: string, targetVersion: string, prefix?: string): string {
  return `npm i -g${prefix ? ` --prefix ${quoteShellArg(prefix)}` : ''} ${pkg}@${targetVersion}`;
}

/**
 * 升级退出后的版本核对（纯函数，闸门直接断言）。
 *
 * 退出码 0 不等于版本真的变了：npm 可能装到了另一个前缀。只有重探后的
 * 版本 >= 目标版本才算成功；否则必须给出明确原因（不静默假成功）。
 */
export function verifyUpgradeOutcome(input: {
  targetVersion: string;
  afterVersion?: string;
}): { ok: boolean; reason?: string } {
  const { targetVersion, afterVersion } = input;
  if (!afterVersion) return { ok: false, reason: '升级后没有探测到版本号' };
  const cmp = compareVersions(afterVersion, targetVersion);
  if (cmp === null) {
    return afterVersion === targetVersion
      ? { ok: true }
      : { ok: false, reason: `升级后版本仍为 v${afterVersion}（目标 v${targetVersion}）` };
  }
  if (cmp < 0) return { ok: false, reason: `升级后版本仍为 v${afterVersion}（目标 v${targetVersion}）` };
  return { ok: true };
}

export interface UpgradeRunnerState {
  agentId: string | null;
  /** 升级命令原文（确认框展示的就是它） */
  command: string | null;
  running: boolean;
  /** true = node-pty（真终端）；false = 管道版（界面如实标注） */
  pty: boolean;
  startedAt: string | null;
  exitCode: number | null;
  /** 输出尾巴（64KB），晚来的订阅者/轮询者读它 */
  output: string;
}

interface Session {
  agentId: string;
  state: UpgradeRunnerState;
  outputTail: string;
  listeners: Set<(chunk: string) => void>;
  current: {
    kind: 'pty' | 'pipe';
    pid?: number;
    write(data: string): void;
    kill(): void;
  } | null;
  /** 本轮升级的目标/前缀/中止原因（退出钩子据此复检与写站内信） */
  meta: UpgradeExitMeta;
  timer: ReturnType<typeof setTimeout> | null;
  timedOut: boolean;
  cancelled: boolean;
}

function idleState(): UpgradeRunnerState {
  return {
    agentId: null,
    command: null,
    running: false,
    pty: false,
    startedAt: null,
    exitCode: null,
    output: '',
  };
}

/** 按 agentId 隔离的会话表；Agent 数量有限（十几条），不设上限清理 */
const sessions = new Map<string, Session>();
/** 无参 getUpgradeState 取「最近启动的会话」，保持既有单会话 API 形状 */
let lastStartedId: string | null = null;

/** 退出钩子：路由层注入（0 → 重探 + 强制重查；非 0 → 站内信） */
let exitHook: ((agentId: string, exitCode: number | null, meta: UpgradeExitMeta) => void) | null = null;

function sessionOf(agentId: string): Session {
  let session = sessions.get(agentId);
  if (!session) {
    session = {
      agentId,
      state: { ...idleState(), agentId },
      outputTail: '',
      listeners: new Set(),
      current: null,
      meta: { command: '', targetVersion: '' },
      timer: null,
      timedOut: false,
      cancelled: false,
    };
    sessions.set(agentId, session);
  }
  return session;
}

/** 清理超时定时器（退出/中止/重置都要清，避免悬空定时器杀下一轮） */
function clearSessionTimer(session: Session): void {
  if (session.timer) {
    clearTimeout(session.timer);
    session.timer = null;
  }
}

/** 回收当前子进程；Windows 的 PTY 额外按 pid 杀整棵树（npm 会再拉孙进程） */
function killSessionCurrent(session: Session): void {
  const cur = session.current;
  if (!cur) return;
  try {
    cur.kill();
  } catch {
    /* 已退出 */
  }
  if (process.platform === 'win32' && cur.kind === 'pty' && cur.pid) {
    try {
      spawn('taskkill', ['/pid', String(cur.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      /* 尽力而为：pid 已退场时 taskkill 会自己失败 */
    }
  }
}

/** 启动超时定时器：到点标记超时并中止，退出回调随后写站内信 */
function armSessionTimer(session: Session): void {
  clearSessionTimer(session);
  const ms = upgradeTimeoutMs;
  if (!(ms > 0)) return;
  session.timer = setTimeout(() => {
    if (!session.state.running) return;
    session.timedOut = true;
    pushOutput(session, '\r\n[升级超时，已中止]\r\n');
    killSessionCurrent(session);
  }, ms);
  session.timer.unref?.();
}

function setState(session: Session, patch: Partial<UpgradeRunnerState>): void {
  session.state = { ...session.state, ...patch };
}

function pushOutput(session: Session, chunk: string): void {
  session.outputTail = (session.outputTail + chunk).slice(-OUTPUT_TAIL_BYTES);
  session.state = { ...session.state, output: session.outputTail };
  for (const cb of session.listeners) {
    try {
      cb(chunk);
    } catch {
      /* 单个订阅者异常不影响进程 */
    }
  }
}

/**
 * 按 agentId 取会话状态；不传 = 最近启动的会话（兼容旧调用）。
 * 返回对象附 `sessions`：当前所有会话的快照，供前端一次拿全「谁在升级」。
 */
export function getUpgradeState(agentId?: string): UpgradeRunnerState & {
  sessions: UpgradeRunnerState[];
} {
  const list = [...sessions.values()].map(s => ({ ...s.state }));
  const picked = agentId
    ? sessions.get(agentId)?.state
    : lastStartedId
      ? sessions.get(lastStartedId)?.state
      : undefined;
  return { ...(picked ? { ...picked } : idleState()), sessions: list };
}

/** 所有仍被记录的会话（含已结束，供 UI 恢复「升级中」态） */
export function getAllUpgradeStates(): UpgradeRunnerState[] {
  return [...sessions.values()].map(s => ({ ...s.state }));
}

export function subscribeUpgradeOutput(agentId: string, cb: (chunk: string) => void): () => void {
  const listeners = sessionOf(agentId).listeners;
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** 停指定 Agent；不传 = 停全部（退出收口） */
export function stopUpgrade(agentId?: string): void {
  const targets = agentId ? [sessionOf(agentId)] : [...sessions.values()];
  for (const session of targets) {
    clearSessionTimer(session);
    if (session.state.running) session.cancelled = true;
    killSessionCurrent(session);
    session.current = null;
    if (session.state.running) setState(session, { running: false });
  }
}

/** 应用退出：停全部 + Windows 按 pid 杀整棵树（npm 孙进程） */
export function stopAllUpgrades(): void {
  for (const session of sessions.values()) {
    clearSessionTimer(session);
    if (session.state.running) session.cancelled = true;
    killSessionCurrent(session);
    session.current = null;
    if (session.state.running) setState(session, { running: false });
  }
}

// 进程级兜底：即使忘记显式调用，正常退出也会对子进程发出 kill。
// exit 回调只能同步操作，这里只做 child.kill（taskkill 由 stopAllUpgrades 负责）。
process.once('exit', () => {
  for (const session of sessions.values()) session.current?.kill();
});

export function writeUpgrade(agentId: string, data: string): void {
  sessionOf(agentId).current?.write(data);
}

/**
 * 守卫 + 命令拼装的唯一实现：startUpgrade 与 previewUpgrade 共用。
 * 拒绝都给**原因**（原因即指引）：没声明来源 / vendor 型 / 脚本安装。
 */
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?(?:\+[0-9A-Za-z.-]+)?$/;

/** 确认令牌有效期：够用户看一眼命令并点确认，过期须重新预览 */
export const UPGRADE_CONFIRM_TTL_MS = 2 * 60 * 1000;

export interface UpgradeConfirmRecord {
  agentId: string;
  command: string;
  targetVersion: string;
  /** 预览时按探测到的安装位置反推的 npm 前缀；缺省 = 默认全局目录 */
  prefix?: string;
  expiresAt: number;
}

/** 一次性确认令牌表（内存，进程内有效；重启后需重新预览） */
const confirmTokens = new Map<string, UpgradeConfirmRecord>();
let nowFn: () => number = () => Date.now();

function issueConfirmToken(
  agentId: string,
  command: string,
  targetVersion: string,
  prefix?: string
): {
  confirmToken: string;
  expiresAt: number;
} {
  // 顺手清过期项，避免长时间运行后表无限增长
  const now = nowFn();
  for (const [k, v] of confirmTokens) if (v.expiresAt < now) confirmTokens.delete(k);
  const confirmToken = randomBytes(24).toString('hex');
  const expiresAt = now + UPGRADE_CONFIRM_TTL_MS;
  confirmTokens.set(confirmToken, {
    agentId,
    command,
    targetVersion,
    ...(prefix ? { prefix } : {}),
    expiresAt,
  });
  return { confirmToken, expiresAt };
}

/** 守卫 + 选包（不含版本锁定）：start 与 preview 共用 */
export function resolveUpgradePkg(
  agentId: string,
  installedVersion?: string
): { pkg: string } | { error: string } {
  const def = findDef(agentId);
  if (!def) return { error: 'Agent 不存在' };
  const source = def.updateSource;
  if (!source) return { error: '该 Agent 没有可核实的升级来源，不代跑' };
  if (source.kind === 'vendor') {
    return { error: '内置组件随 OPC Agent 发版升级，升级应用本体即可' };
  }
  const installMethod = def.descriptor.install?.method;
  if (installMethod && installMethod !== 'npm') {
    return {
      error: `该 Agent 是「${installMethod}」安装，npm 升级不会生效于本机已装副本——请用官方渠道升级`,
    };
  }
  const pkg = resolveUpdateSourcePkg(source, parseVersion(installedVersion ?? '')?.major ?? 0);
  return { pkg };
}

function resolveUpgradeCommand(
  agentId: string,
  installedVersion?: string,
  targetVersion?: string,
  prefix?: string | null
): { command: string; pkg: string; targetVersion: string; prefix?: string } | { error: string } {
  // install 信息合并在 descriptor.install（AGENT_DEFS 模块加载时合并），
  // 不在 def 顶层——读错层级等于没有守卫（2026-11-29 实测教训）。
  const resolved = resolveUpgradePkg(agentId, installedVersion);
  if ('error' in resolved) return resolved;
  const { pkg } = resolved;
  // prefix === null：探测到了安装位置但推不出 npm 前缀 —— 拒绝代跑，
  // 否则 npm 会写默认全局目录，重演「升级成功但版本没变」。
  if (prefix === null) {
    return { error: '无法从当前安装位置判断 npm 全局前缀，请用官方渠道升级（或重新探测后再试）' };
  }
  const version = (targetVersion ?? '').trim();
  if (!VERSION_RE.test(version)) {
    return { error: '缺少确切的目标版本（不再使用 @latest：请先预览解析到的版本）' };
  }
  return {
    command: buildUpgradeCommand(pkg, version, prefix ?? undefined),
    pkg,
    targetVersion: version,
    ...(prefix ? { prefix } : {}),
  };
}

/**
 * 「确认区」用：只算命令原文并签发一次性确认令牌，不拉进程——命令原文先展示再执行。
 * `targetVersion` 必须由调用方解析出确切版本（见 versionCheck.fetchLatestVersionForPkg）。
 * `prefix` 由路由层按探测到的 binaryPath 反推（`inferNpmPrefix`）；缺省沿用默认 npm 前缀。
 */
export function previewUpgrade(
  agentId: string,
  installedVersion: string | undefined,
  targetVersion: string | undefined,
  prefix?: string | null
):
  | { command: string; targetVersion: string; confirmToken: string; expiresAt: number; prefix?: string }
  | { error: string } {
  const resolved = resolveUpgradeCommand(agentId, installedVersion, targetVersion, prefix);
  if ('error' in resolved) return resolved;
  const { confirmToken, expiresAt } = issueConfirmToken(
    agentId,
    resolved.command,
    resolved.targetVersion,
    resolved.prefix
  );
  return {
    command: resolved.command,
    targetVersion: resolved.targetVersion,
    confirmToken,
    expiresAt,
    ...(resolved.prefix ? { prefix: resolved.prefix } : {}),
  };
}

/**
 * 「升级」动作的唯一入口。服务端从定义表拼命令，前端只传 agentId。
 * `installedVersion` 由路由层从 registry 取（探测写入的 status.version），
 * 双线分发（opencode 1.x/2.x）按它选 alt 包。
 */
export function startUpgrade(
  agentId: string,
  installedVersion?: string,
  confirmToken?: string
): { started: boolean; pty: boolean; command: string } | { error: string } {
  // 1) 先过守卫（无源 / vendor / 脚本安装）：拒绝原因本身即指引，不必先要令牌
  const guard = resolveUpgradePkg(agentId, installedVersion);
  if ('error' in guard) return guard;

  // 2) 确认令牌校验：服务端不信任前端「已经确认过」这句话
  const token = typeof confirmToken === 'string' ? confirmToken.trim() : '';
  if (!token) {
    return { error: '缺少确认令牌：请先在确认框预览升级命令再确认' };
  }
  const record = confirmTokens.get(token);
  if (!record) return { error: '确认令牌无效或已使用，请重新预览确认' };
  // 一次性：校验即消费（无论后续成败都不能复用同一个令牌）
  confirmTokens.delete(token);
  if (record.agentId !== agentId) return { error: '确认令牌与 Agent 不匹配，请重新确认' };
  if (record.expiresAt < nowFn()) return { error: '确认令牌已过期，请重新预览确认' };

  // 3) 重算命令，必须与令牌绑定的命令原文逐字一致（含预览时的安装前缀）
  const resolved = resolveUpgradeCommand(
    agentId,
    installedVersion,
    record.targetVersion,
    record.prefix ?? undefined
  );
  if ('error' in resolved) return resolved;
  if (resolved.command !== record.command) {
    return { error: '升级命令与确认时不一致，请重新预览确认' };
  }
  const { command, pkg, targetVersion, prefix } = resolved;

  const session = sessionOf(agentId);
  // 同一 Agent 正在跑 → 复用（静默态下用户可能重复点徽标）
  if (session.current && session.state.running) {
    return { started: false, pty: session.state.pty, command };
  }

  lastStartedId = agentId;
  session.outputTail = '';
  session.timedOut = false;
  session.cancelled = false;
  session.meta = {
    command,
    targetVersion,
    ...(prefix ? { prefix } : {}),
  };
  setState(session, {
    agentId,
    command,
    running: true,
    startedAt: new Date().toISOString(),
    exitCode: null,
    output: '',
  });
  armSessionTimer(session);

  let exited = false;
  const onExit = (code: number | null) => {
    if (exited) return;
    exited = true;
    clearSessionTimer(session);
    setState(session, { running: false, exitCode: code });
    pushOutput(session, `\r\n[进程已退出（退出码 ${code ?? '未知'}）]\r\n`);
    session.current = null;
    if (exitHook) {
      try {
        exitHook(agentId, code, {
          ...session.meta,
          ...(session.timedOut ? { timedOut: true } : {}),
          ...(session.cancelled ? { cancelled: true } : {}),
        });
      } catch (err) {
        pushOutput(session, `[复检触发失败：${(err as Error).message}]\r\n`);
      }
    }
  };

  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  // 安装前缀与探测到的 binaryPath 对齐（见 inferNpmPrefix）；参数顺序与
  // buildUpgradeCommand 的命令原文一致：i -g [--prefix <prefix>] <pkg>@<version>
  const args = ['i', '-g', ...(prefix ? ['--prefix', prefix] : []), `${pkg}@${targetVersion}`];
  // PTY 优先：彩色实时输出。Windows 的 .cmd 不能直接 CreateProcess，
  // 套 cmd /c（与登录代管「裸命令名」的可靠性同源）。
  if (!injectedSpawner) {
    try {
      const require2 = createRequire(
        typeof __filename === 'string' ? __filename : import.meta.url
      );
      const pty = require2('node-pty') as {
        spawn(file: string, args: string[], opts: Record<string, unknown>): {
          pid?: number;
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
        // env 走收口：npm lifecycle 脚本读不到本机 token / 厂商 Key / CDP / 更新信任锚
        env: agentChildEnv() as Record<string, string>,
      });
      proc.onData(chunk => pushOutput(session, typeof chunk === 'string' ? chunk : String(chunk)));
      proc.onExit(e => onExit(e.exitCode));
      session.current = {
        kind: 'pty',
        pid: proc.pid,
        write: d => proc.write(d),
        kill: () => proc.kill(),
      };
      setState(session, { pty: true });
      return { started: true, pty: true, command };
    } catch {
      /* 落到管道版 */
    }
  }

  // 管道兜底（或测试注入的 spawner）。
  // Windows 上不能直接 spawn('npm.cmd', …, { shell:false })：Node 22 出于
  // CVE-2024-27980 对 .cmd/.bat 一律抛 EINVAL；与 PTY 分支同源套 cmd.exe /c。
  try {
    const isWin = process.platform === 'win32';
    const spawnFile = isWin ? (process.env.ComSpec ?? 'cmd.exe') : npmBin;
    const spawnArgs = isWin ? ['/d', '/s', '/c', 'npm', ...args] : args;
    const childEnv = agentChildEnv();
    const child: ChildProcess =
      injectedSpawner?.(npmBin, args, childEnv) ??
      spawn(spawnFile, spawnArgs, {
        cwd: os.tmpdir(),
        env: childEnv,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    child.stdout?.on('data', (d: Buffer) => pushOutput(session, d.toString('utf8')));
    child.stderr?.on('data', (d: Buffer) => pushOutput(session, d.toString('utf8')));
    child.on('error', (err: Error) => {
      pushOutput(session, `\r\n[拉起失败：${err.message}]\r\n`);
      onExit(-1);
    });
    child.on('close', code => onExit(code ?? -1));
    session.current = {
      kind: 'pipe',
      pid: child.pid ?? undefined,
      write: d => child.stdin?.write(d),
      kill: () => child.kill(),
    };
    setState(session, { pty: false });
    return { started: true, pty: false, command };
  } catch (err) {
    clearSessionTimer(session);
    setState(session, { running: false, exitCode: -1 });
    pushOutput(session, `[拉起失败：${(err as Error).message}]\r\n`);
    session.current = null;
    return { started: false, pty: false, command };
  }
}

export function setUpgradeExitHook(
  fn: ((agentId: string, exitCode: number | null, meta: UpgradeExitMeta) => void) | null
): void {
  exitHook = fn;
}

// ============= 测试注入口（闸门专用） =============

type SpawnerLike = (file: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
let injectedSpawner: SpawnerLike | null = null;

/** @internal 闸门注入 spawner（不跑真实 npm） */
export function __setUpgradeSpawnerForTest(fn: SpawnerLike | null): void {
  injectedSpawner = fn;
}

/** @internal 闸门注入升级超时（验证到点中止，不真等 10 分钟） */
export function __setUpgradeTimeoutForTest(ms: number | null): void {
  upgradeTimeoutMs = typeof ms === 'number' && ms > 0 ? ms : UPGRADE_TIMEOUT_MS;
}

/** @internal 闸门清空会话态 */
export function __resetUpgradeRunnerForTest(): void {
  for (const session of sessions.values()) clearSessionTimer(session);
  sessions.clear();
  lastStartedId = null;
  injectedSpawner = null;
  exitHook = null;
  confirmTokens.clear();
  nowFn = () => Date.now();
  upgradeTimeoutMs = UPGRADE_TIMEOUT_MS;
}

/** @internal 闸门注入时钟（验证令牌过期，不真等 2 分钟） */
export function __setUpgradeClockForTest(fn: (() => number) | null): void {
  nowFn = fn ?? (() => Date.now());
}
