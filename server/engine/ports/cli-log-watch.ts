/**
 * OpenCode 系 CLI 的「写日志但 stdout/stderr 静默挂死」运行期监护。
 *
 * 背景（2026-12-29 实测 `~/.local/share/opencode/log/opencode.log`）：
 *   `opencode run -m opencode/flint-v1.1-free` 免费额度耗尽时，上游只往自己的日志写
 *   `level=ERROR ... modelID=flint-v1.1-free session.id=ses_... error.error="... Free usage limit reached ..."`，
 *   然后既不往 stdout 发 error 事件、也不写 stderr、也不退出 —— CliPort 只能干等
 *   RunSupervisor 的 15 分钟空闲窗口，界面表现为无限转圈。
 *
 * 约束：
 *   · 不在端口里使用 setTimeout/setInterval（verify-engine-skeleton 静态契约：
 *     活性计时只归 RunSupervisor）；本模块用事件驱动的 `fs.watch` + `fs.watchFile`
 *     Stat 兜底轮询（均非持久句柄，计时器在 Node 核心，不在端口源码里）。
 *     12-29 真机证实：Windows 的目录 `fs.watch` 会漏掉 39MB 日志的单次追加，
 *     只靠事件驱动让 `Free usage limit reached` 晚了 8 分半才上报；1 秒 Stat
 *     兜底保证几秒内报错终止，同时不破坏端口零计时器静态契约。
 *   · 偏移量从启动时刻的文件末尾开始，绝不翻旧账命中历史报错。
 *   · 归属判定收紧：已知会话令牌（ses_...）只认 `session.id=<token>` 的行；
 *     尚未拿到令牌（新会话零 stdout）时按 `providerID` + `modelID` 精确匹配本轮模型，
 *     避免把并发其它会话/其它模型的额度报错扣到本轮头上。
 */
import fs from 'node:fs';
import path from 'node:path';
import { expandLogPath } from '../../agents/adapters/cli.js';

export interface CliLogFatalHit {
  line: string;
  kind: 'free-limit';
}

function field(line: string, key: string): string | null {
  const m = new RegExp(`(?:^|\\s)${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=([^\\s"']+)`).exec(line);
  return m ? m[1] : null;
}

/** 从 `provider/model` 形式拆出日志里的 providerID / modelID 对照值 */
export function splitLogModelRef(model: string | null | undefined): { provider: string | null; modelId: string } | null {
  const m = (model ?? '').trim();
  if (!m) return null;
  const slash = m.indexOf('/');
  if (slash <= 0 || slash >= m.length - 1) return { provider: null, modelId: m };
  return { provider: m.slice(0, slash), modelId: m.slice(slash + 1) };
}

export function findCliLogFatalError(
  text: string,
  opts: { sessionToken?: string | null; model?: string | null }
): CliLogFatalHit | null {
  const token = (opts.sessionToken ?? '').trim();
  const ref = splitLogModelRef(opts.model);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !line.includes('level=ERROR')) continue;
    if (!/free usage limit reached/i.test(line)) continue;

    if (token) {
      // 已确定会话：只认本会话的行，其它会话/无 session.id 的行一律不碰
      if (field(line, 'session.id') !== token) continue;
    } else {
      // 新会话还没吐出任何 stdout（拿不到 sessionID）：必须按本轮模型精确归属
      if (!ref) continue;
      if (field(line, 'modelID') !== ref.modelId) continue;
      if (ref.provider && field(line, 'providerID') !== ref.provider) continue;
    }
    return { line: line.slice(0, 600), kind: 'free-limit' };
  }
  return null;
}

export function formatCliLogFatalMessage(name: string, hit: CliLogFatalHit): string {
  if (hit.kind === 'free-limit') {
    return (
      `${name} 自带免费模型的免费额度已用完（Free usage limit reached）。` +
      `上游 CLI 遇到该错误后既不输出错误也不退出，OPC 已自动终止这次卡死的进程。\n\n` +
      `怎么恢复：切换到「模型通道」里的模型（走你自己的 API Key）后重试；` +
      `或前往 https://opencode.ai 订阅 OpenCode Go 后继续使用其免费模型。\n\n` +
      `原始日志：${hit.line}`
    );
  }
  return `${name} 上游日志报告致命错误，已终止卡死进程：${hit.line}`;
}

function listLogFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter(f => f.endsWith('.log'))
      .map(f => path.join(dir, f));
  } catch {
    return [];
  }
}

function fileSize(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return -1;
  }
}

/** 读取偏移量之后新增的完整行（末尾半行留给下次），返回文本与新偏移量 */
export function readLogDelta(file: string, fromOffset: number): { text: string; nextOffset: number } {
  const size = fileSize(file);
  if (size < 0) return { text: '', nextOffset: fromOffset };
  let start = size < fromOffset ? 0 : fromOffset;
  const MAX_READ = 512 * 1024;
  if (size - start > MAX_READ) start = size - MAX_READ;
  const len = size - start;
  if (len <= 0) return { text: '', nextOffset: start };

  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const read = fs.readSync(fd, buf, 0, len, start);
    const s = buf.toString('utf8', 0, read);
    const lastNl = s.lastIndexOf('\n');
    if (lastNl < 0) {
      // 没有完整换行：未读满窗口则等下一拍，读满窗口则强制推进防卡死
      return read >= MAX_READ
        ? { text: s, nextOffset: start + read }
        : { text: '', nextOffset: start };
    }
    return { text: s.slice(0, lastNl + 1), nextOffset: start + lastNl + 1 };
  } finally {
    fs.closeSync(fd);
  }
}

export interface CliLogWatchOptions {
  /** 日志目录（支持 `~`） */
  dir: string;
  agentName: string;
  model?: string | null;
  /** 动态取当前会话令牌（stdout 提取到 resumeToken 后会收紧归属） */
  getSessionToken: () => string | null;
  onFatal: (message: string) => void;
  /** 测试接缝：注入假 watch（默认 fs.watch） */
  watchImpl?: typeof fs.watch;
  /** 测试接缝：注入假 Stat 兜底轮询（默认 fs.watchFile） */
  watchFileImpl?: typeof fs.watchFile;
  unwatchFileImpl?: typeof fs.unwatchFile;
}

export interface CliLogWatchHandle {
  stop(): void;
  /** 立即扫描一次增量（fs.watch 回调内部也走它；测试可手动调用保证确定性） */
  poll(): void;
}

export function startCliLogWatch(opts: CliLogWatchOptions): CliLogWatchHandle {
  const dir = expandLogPath(opts.dir);
  const offsets = new Map<string, number>();
  for (const f of listLogFiles(dir)) offsets.set(f, Math.max(0, fileSize(f)));

  let stopped = false;
  let polling = false;
  let again = false;
  let watcher: fs.FSWatcher | null = null;
  const watchedFiles = new Set<string>();
  const watchFile = opts.watchFileImpl ?? fs.watchFile;
  const unwatchFile = opts.unwatchFileImpl ?? fs.unwatchFile;

  /** 每个日志文件挂一个非持久 Stat 轮询兜底，防 Windows 目录 watch 漏事件 */
  function ensureFileWatched(file: string): void {
    if (stopped || watchedFiles.has(file)) return;
    watchedFiles.add(file);
    try {
      watchFile(file, { interval: 1000, persistent: false }, () => poll());
    } catch {
      /* 文件刚轮转/被删：下轮 poll 会再尝试 */
      watchedFiles.delete(file);
    }
  }

  const poll = (): void => {
    if (stopped) return;
    if (polling) {
      again = true;
      return;
    }
    polling = true;
    try {
      do {
        again = false;
        for (const file of listLogFiles(dir)) {
          if (stopped) return;
          ensureFileWatched(file);
          const prev = offsets.get(file);
          // 启动后才新建的文件从 0 开始；已存在的文件只读本次启动之后追加的字节
          const { text, nextOffset } = readLogDelta(file, prev === undefined ? 0 : prev);
          offsets.set(file, nextOffset);
          if (!text) continue;
          const hit = findCliLogFatalError(text, {
            sessionToken: opts.getSessionToken(),
            model: opts.model,
          });
          if (hit) {
            stop();
            opts.onFatal(formatCliLogFatalMessage(opts.agentName, hit));
            return;
          }
        }
      } while (again && !stopped);
    } catch {
      /* 目录被删/权限抖动等 best-effort 忽略，不影响主进程与退出收尾 */
    } finally {
      polling = false;
    }
  };

  function stop(): void {
    if (stopped) return;
    stopped = true;
    try {
      watcher?.close();
    } catch {
      /* 已关闭 */
    }
    watcher = null;
    for (const file of watchedFiles) {
      try {
        unwatchFile(file);
      } catch {
        /* 已注销 */
      }
    }
    watchedFiles.clear();
  }

  for (const file of listLogFiles(dir)) ensureFileWatched(file);

  try {
    const w = (opts.watchImpl ?? fs.watch)(dir, { persistent: false }, () => {
      poll();
    });
    w.on('error', () => {
      /* watcher 自身异常不致命：停止监护即可，CLI 主流程与退出处理照常 */
      stop();
    });
    watcher = w;
  } catch {
    watcher = null;
  }

  return { stop, poll };
}
