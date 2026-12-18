/**
 * Agent 版本更新检查（2026-11-29）。
 *
 * ## 它回答什么
 *
 * 详情页「版本」行旁的徽标：本机已装的 Agent 版本相对官方最新版是
 * 「有更新 / 已是最新 / 无法判定」。本机版本来自探测（`--version` 实测、
 * ACP 握手 agentInfo、用户自装 SDK 的 package.json），官方最新来自
 * npm registry 的 `dist-tags.latest` —— 只有定义表声明了 `updateSource`
 * 的 Agent 才查，其余如实 `no-source`。
 *
 * ## 「真检查」的四条底线（设计定稿，闸门逐条断言）
 *
 * 1. **无源不假装**：没声明来源 → `no-source`，绝不显示「已是最新」。
 * 2. **失败不假装**：超时 / 非 200 / 解析失败 → `check-failed` + 脱敏原因；
 *    上次成功的结论挪进 `lastGood` 保留年龄，不冒充刚查的。
 * 3. **比对不拍脑袋**：semver 逐段比较；已装主版本 **高于** 官方 latest
 *    → `line-mismatch`（官方 latest 不可能比已装还旧，只会是查错分发线，
 *    如 opencode 1.x/2.x 双包）—— 宁可「不判定」也不误报「落后」。
 * 4. **外呼有纪律**：匿名 GET、不带凭据、固定 8s 超时；npmmirror 优先 +
 *    npmjs 兜底（vendorComponents 既有先例）；成功 TTL 6h / 失败 5min；
 *    inflight 防重入；结果落盘 `dataDir/version-check.json`。
 *    **绝不进探测同步路径** —— probe.ts 有「取版本拖慢首字」的血泪教训，
 *    本模块只由探测完成后的异步触发与「重查」按钮调用。
 *
 * ## 与探测（probe）的边界
 *
 * 探测 TTL 5 分钟、本检查 TTL 6 小时，生命周期不同；检查结论不写进
 * AgentStatus，由 registry 在 toInfo() 时挂到 AgentInfo 顶层 `update` 字段。
 */

import fs from 'node:fs';
import path from 'node:path';
import { dataDirPath } from '../paths.js';
import type { AgentUpdateCheck } from '../../shared/agent-update.js';
import type { AgentUpdateSource, AgentDefinition } from './definitions.js';
import { vendorComponentForAgent } from './vendorComponents.js';
import { locateClaudeSdk } from './claudeSdkLocator.js';

/** 成功结论的缓存时长：版本发布节奏以天计，6 小时足够新鲜 */
const CHECK_TTL_MS = 6 * 60 * 60 * 1000;
/** 失败结论的缓存时长：短到「重查」能真查，长到不会每次刷新名册都打一次 npm */
const FAIL_TTL_MS = 5 * 60 * 1000;
/** 单镜像抓取超时。npm registry 直连实测 0.4–1.4s，8s 已是 5 倍余量 */
const FETCH_TIMEOUT_MS = 8_000;
/** 抓取顺序：镜像优先（vendorComponents 同款先例），官方兜底 */
const NPM_BASES = ['https://registry.npmmirror.com', 'https://registry.npmjs.org'] as const;
/** 磁盘缓存的结构版本：字段形状变化时 +1，旧文件整体作废（modelCatalog 纪律） */
const CACHE_VERSION = 1;

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;

// ============= 纯函数（闸门直接断言） =============

/** 解析 semver 核心三段 + 预发布标签；解析不了返回 null（宁可「无法判定」不硬比） */
export function parseVersion(
  raw: string
): { major: number; minor: number; patch: number; pre?: string } | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    raw.trim()
  );
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), ...(m[4] ? { pre: m[4] } : {}) };
}

/**
 * semver 比较：a<b → -1，a=b → 0，a>b → 1；任一解析失败 → null。
 * 预发布 < 同核心正式版（semver 规则）；构建元数据忽略。
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va || !vb) return null;
  for (const k of ['major', 'minor', 'patch'] as const) {
    if (va[k] !== vb[k]) return va[k] < vb[k] ? -1 : 1;
  }
  if (va.pre && vb.pre) return va.pre === vb.pre ? 0 : va.pre < vb.pre ? -1 : 1;
  if (va.pre) return -1;
  if (vb.pre) return 1;
  return 0;
}

/** 按已装主版本选查询包：双线分发（opencode）走 alt，其余走主包 */
export function resolveUpdateSourcePkg(source: AgentUpdateSource, installedMajor: number): string {
  if (source.kind === 'vendor') return source.npmPkg;
  if (source.alt && installedMajor >= source.alt.minMajor) return source.alt.pkg;
  return source.pkg;
}

/**
 * 结论判定。输入已解析成功（installed/latest 均为可比较字符串）。
 *
 * 主版本倒挂（installed 主版本 > latest 主版本）一律 line-mismatch：
 * 官方 latest 对该分发线应是单调的，倒挂只可能是「查错了包」或「镜像滞后」，
 * 此时任何「落后/最新」的断言都是编造。
 */
export function verdictFor(
  installed: string,
  latest: string
): { verdict: 'update-available' | 'up-to-date' | 'line-mismatch' } | { verdict: 'check-failed'; error: string } {
  const c = compareVersions(installed, latest);
  if (c === null) return { verdict: 'check-failed', error: '版本格式无法解析，暂不判定' };
  if (c < 0) return { verdict: 'update-available' };
  if (c === 0) return { verdict: 'up-to-date' };
  return { verdict: 'line-mismatch' };
}

// ============= 抓取与已装版本解析 =============

/**
 * 升级确认框专用：解析某个 npm 包当前的最新**确切版本**（用于把命令钉到 pkg@x.y.z，
 * 不再使用 @latest）。匿名 GET、同 fetchLatestNpm 的镜像顺序与超时纪律。
 */
export async function fetchLatestVersionForPkg(
  pkg: string,
  fetchImpl?: FetchLike
): Promise<{ version: string } | { error: string }> {
  const impl = fetchImpl ?? injectedFetch ?? ((url, init) => fetch(url, init));
  return fetchLatestNpm(pkg, impl);
}


/**
 * 查 npm 官方 latest。逐镜像尝试，全部失败返回错误原因（已脱敏：只有
 * HTTP 状态码 / 超时 / 网络错误短语，不含本机路径与凭据）。
 */
async function fetchLatestNpm(
  pkg: string,
  fetchImpl: FetchLike
): Promise<{ version: string } | { error: string }> {
  let lastError = '无可用源';
  for (const base of NPM_BASES) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetchImpl(`${base}/${pkg}/latest`, { signal: controller.signal });
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        continue;
      }
      const json = (await res.json()) as { version?: unknown };
      if (typeof json?.version === 'string' && json.version.trim()) {
        return { version: json.version.trim() };
      }
      lastError = '响应缺少 version 字段';
    } catch (err) {
      const message = (err as Error)?.name === 'AbortError' ? `请求超时（${FETCH_TIMEOUT_MS / 1000}s）` : String((err as Error)?.message || err).slice(0, 120);
      lastError = `网络错误：${message}`;
    } finally {
      clearTimeout(timer);
    }
  }
  return { error: lastError };
}

/**
 * 已装版本解析。
 * - npm + 缺省：探测写入的 `status.version`（CLI `--version` 实测）；
 * - npm + `installedFrom:'claude-sdk'`：定位用户自装 SDK 本体读 package.json
 *   （它才是实际引擎代际）；定位不到 → undefined，由调用方如实报「无法判定」；
 * - vendor：vendorComponents 钉住的 spec 版本（剥掉平台后缀作展示）。
 */
function installedVersionFor(id: string, source: AgentUpdateSource, statusVersion?: string): string | undefined {
  if (source.kind === 'vendor') {
    const spec = vendorComponentForAgent(id);
    return spec ? spec.version.replace(/-win32-x64$/, '') : undefined;
  }
  if (source.installedFrom === 'claude-sdk') {
    return readClaudeSdkVersion();
  }
  return statusVersion?.trim() || undefined;
}

/** 读用户自装 SDK 本体的版本号（locateClaudeSdk 有进程内缓存，反复调用廉价） */
function readClaudeSdkVersion(): string | undefined {
  const located = locateClaudeSdk();
  if (!located) return undefined;
  try {
    const pkgFile = path.join(path.dirname(located.entry), 'package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

// ============= 缓存（内存 + 磁盘） =============

const cache = new Map<string, AgentUpdateCheck>();
const inflight = new Map<string, Promise<AgentUpdateCheck>>();
let diskLoaded = false;
/** 测试注入的 fetch 实现；null = 用全局 fetch */
let injectedFetch: FetchLike | null = null;

interface DiskCache {
  version: number;
  checks: Record<string, AgentUpdateCheck>;
}

function cacheFile(): string {
  return path.join(dataDirPath, 'version-check.json');
}

function loadDisk(): void {
  if (diskLoaded) return;
  diskLoaded = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile(), 'utf8')) as DiskCache;
    if (parsed?.version !== CACHE_VERSION || typeof parsed.checks !== 'object') return;
    for (const [id, check] of Object.entries(parsed.checks)) {
      if (check && typeof check.verdict === 'string') cache.set(id, check);
    }
  } catch {
    /* 没有缓存文件 / 损坏 = 冷启动，首轮检查会重建 */
  }
}

function saveDisk(): void {
  try {
    fs.mkdirSync(dataDirPath, { recursive: true });
    const payload: DiskCache = { version: CACHE_VERSION, checks: Object.fromEntries(cache) };
    const tmp = `${cacheFile()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, cacheFile());
  } catch {
    /* 磁盘缓存写不进去只影响下次冷启动少一份旧结果，检查本身照常 */
  }
}

/** 结论是否仍在 TTL 内（成功 6h / 失败 5min：重查要真查，名册刷新不许轰炸 npm） */
function isFresh(check: AgentUpdateCheck): boolean {
  if (!check.checkedAt) return false;
  const age = Date.now() - Date.parse(check.checkedAt);
  if (!Number.isFinite(age) || age < 0) return false;
  return age < (check.verdict === 'check-failed' ? FAIL_TTL_MS : CHECK_TTL_MS);
}

// ============= 入口 =============

export interface CheckAgentUpdateArgs {
  /** Agent id（vendor 型要靠它反查 vendorComponents spec） */
  id: string;
  /** 定义表声明的来源；缺省 = no-source */
  source: AgentUpdateSource | undefined;
  /** 探测写入的 status.version（installedFrom:'status' 时使用） */
  statusVersion?: string;
  /** 跳过 TTL 与 inflight（「重查」按钮） */
  force?: boolean;
}

/**
 * 检查一个 Agent 的版本更新。fire-and-forget 场景由调用方 `.catch(() => {})`；
 * `force`（重查按钮）时直接等结果。
 */
export async function checkAgentUpdate(args: CheckAgentUpdateArgs): Promise<AgentUpdateCheck> {
  const { id, source } = args;
  if (!source) return { verdict: 'no-source' };

  loadDisk();

  if (!args.force) {
    const cached = cache.get(id);
    if (cached && isFresh(cached)) return cached;
    const pending = inflight.get(id);
    if (pending) return pending;
  }

  const task = doCheck(id, source, args).finally(() => inflight.delete(id));
  if (!args.force) inflight.set(id, task);
  return task;
}

async function doCheck(
  id: string,
  source: AgentUpdateSource,
  args: CheckAgentUpdateArgs
): Promise<AgentUpdateCheck> {
  const checkedAt = new Date().toISOString();
  const fetchImpl = injectedFetch ?? ((url, init) => fetch(url, init));
  const sourceTag =
    source.kind === 'vendor' ? `npm ${source.npmPkg}` : `npm ${resolveUpdateSourcePkg(source, 0)}`;

  const finish = (check: Omit<AgentUpdateCheck, 'mode'>): AgentUpdateCheck => {
    // mode 随来源定死：vendor 型的 UI 文案必须说「随 OPC 发版升级」，
    // npm 型才是「用户可自行升级」——口径在数据层分流，不在前端猜。
    const full: AgentUpdateCheck = {
      mode: source.kind === 'vendor' ? 'vendor' : 'npm',
      ...check,
    };
    cache.set(id, full);
    saveDisk();
    return full;
  };

  // ── 已装版本解析。解析不了 = 无法判定（诚实），不是「已是最新」。
  const installedVersion = installedVersionFor(id, source, args.statusVersion);
  if (!installedVersion) {
    const reason =
      source.kind === 'npm' && source.installedFrom === 'claude-sdk'
        ? '未找到本机 SDK 本体，无法判定更新'
        : '本机版本未知（尚未探测成功），暂不判定';
    return finish({
      verdict: 'check-failed',
      source: sourceTag,
      checkedAt,
      error: reason,
      ...lastGoodOf(id),
    });
  }

  const pkg = resolveUpdateSourcePkg(
    source,
    parseVersion(installedVersion)?.major ?? Number.NaN
  );
  // 主版本解析失败时 resolveUpdateSourcePkg 拿到 NaN：只可能命中缺 alt 的主包，
  // 语义正确（alt 的 minMajor 比较对 NaN 恒 false）。
  const effectiveTag = `npm ${pkg}`;

  const latest = await fetchLatestNpm(pkg, fetchImpl);
  if ('error' in latest) {
    return finish({
      verdict: 'check-failed',
      installedVersion,
      source: effectiveTag,
      checkedAt,
      error: latest.error,
      ...lastGoodOf(id),
    });
  }

  const verdict = verdictFor(installedVersion, latest.version);
  if (verdict.verdict === 'check-failed') {
    return finish({
      ...verdict,
      installedVersion,
      source: effectiveTag,
      checkedAt,
      ...lastGoodOf(id),
    });
  }

  return finish({
    ...verdict,
    installedVersion,
    latestVersion: latest.version,
    source: effectiveTag,
    checkedAt,
  });
}

/** 上次成功的结论（仅 check-failed 时保留年龄展示；新检查成功后自然消失） */
function lastGoodOf(id: string): { lastGood?: { latestVersion: string; checkedAt: string } } {
  const prev = cache.get(id);
  if (
    prev &&
    (prev.verdict === 'update-available' || prev.verdict === 'up-to-date') &&
    prev.latestVersion &&
    prev.checkedAt
  ) {
    return { lastGood: { latestVersion: prev.latestVersion, checkedAt: prev.checkedAt } };
  }
  return {};
}

/**
 * 同步取「现在该显示什么」——registry.toInfo() 专用。
 *
 * 没声明来源 → `no-source`（每次现算，无状态可丢）；
 * 声明了来源 → 读缓存，首轮检查还没回来就返回 undefined（UI 只显示本机版本，
 * 不装作已查过）。
 */
export function updateForAgent(
  id: string,
  def: Pick<AgentDefinition, 'updateSource'> | undefined
): AgentUpdateCheck | undefined {
  if (!def?.updateSource) return { verdict: 'no-source' };
  loadDisk();
  return cache.get(id);
}

// ============= 测试注入口（闸门专用，modelCatalog 同款模式） =============

/** @internal 闸门注入 fetch 实现（不发真实外呼） */
export function __setVersionFetchImplForTest(fn: FetchLike | null): void {
  injectedFetch = fn;
}

/** @internal 闸门注入检查结论（绕过抓取直接测 UI/载荷契约） */
export function __setVersionCheckStateForTest(state: Record<string, AgentUpdateCheck | null>): void {
  cache.clear();
  for (const [id, check] of Object.entries(state)) {
    if (check) cache.set(id, check);
    else cache.delete(id);
  }
  diskLoaded = true; // 注入态不许被磁盘缓存覆盖
}

/** @internal 闸门清空全部内存态（不落盘） */
export function __resetVersionCheckForTest(): void {
  cache.clear();
  inflight.clear();
  diskLoaded = true;
  injectedFetch = null;
}
