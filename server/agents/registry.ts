/**
 * Agent 注册表。
 *
 * 启动时按定义表实例化所有 Provider，并维护探测结果缓存。
 * 上层（HTTP 层、群聊编排层）只通过这里拿 Agent。
 *
 * 设计取舍：探测是「有副作用」的（ACP 要起进程、SDK 要走一次鉴权），
 * 所以做了两级缓存 —— 内存态 + TTL。默认 TTL 内不重复探测，
 * 显式调用 probeAll(true) 才强制刷新。
 */

import path from 'node:path';
import { AGENT_DEFS, RETIRED_AGENT_IDS, findDef, eventSourceOf } from './definitions.js';
import type { AgentDefinition } from './definitions.js';
import { createProvider, AcpAdapter } from './adapters/index.js';
import { probeAcpModels, type AcpModelDiscoveryInfo } from './adapters/acp.js';
import { flavorFor } from './adapters/acp-flavors.js';
import { familyHintsFor } from './familyHints.js';
import { installEnv } from './installEnv.js';
import { recoveryHintFor, appendFailureAdvice } from './recovery.js';
import { getModelsForAgent, mergeModelOptions, type ModelOption } from './modelCatalog.js';
import { permissionSupportFor } from './permissions.js';
// 版本更新检查（2026-11-29）：探测落地后异步触发；toInfo 只读缓存
import { checkAgentUpdate, updateForAgent } from './versionCheck.js';
import { findAllExecutablePaths } from './probe.js';
import { toAgentInfo, unknownStatus, deriveDiagnostic } from './types.js';
import { normalizeSessionCapabilities } from '../../shared/agent-capabilities.js';
import type { StartupProbeMode } from '../../shared/startup-probe.js';
// 体验治理 P1：探测轮次状态契约（单项阶段机 / 退避重试 / 轮次快照）与前端共用一份
import {
  PROBE_MAX_ATTEMPTS,
  PROBE_RETRY_BACKOFF_MS,
  emptyProbeRound,
  isAutoRetryableProbeState,
  isTerminalProbePhase,
  probeRetryDelayMs,
  summarizeProbeRound,
  type ProbeFailureReason,
  type ProbeItemSnapshot,
  type ProbeRoundSnapshot,
} from '../../shared/probe-status.js';
// A160：Agent 自定义 Logo（用户上传）。映射在 data/agent-appearance.json，
// 不改定义表 —— 恢复默认 = 删映射。
import { getAgentLogoUrl } from '../avatar-store.js';
// A115：用户资料注入（昵称 → systemPrompt）。见 withUserIdentity 的注释。
import { withUserIdentity } from '../user-profile.js';
// A209：回答语言偏好的唯一读取点。适配器不各自读 prefs，避免「有的通道生效、
// 有的不生效」这种没有报错的静默分歧。
import { loadAnswerLanguage } from '../answer-language.js';
import type { EventSource } from '../../shared/blocks.js';
// P0 诊断分类学契约：运行期错误 → 诊断分类（纯函数，shared 侧）
import { authDiagnosticFor, classifyErrorMessage, isAcpSessionTimeout } from '../../shared/diagnostics.js';
import type { CanaryState, Diagnostic } from '../../shared/diagnostics.js';
// C3 / 1.1c：全通道首字护栏。包在 stream() 返回侧，外层兜底，不动适配器。
import { withFirstTokenGuard } from './firstTokenGuardStream.js';
import type {
  AgentDescriptor,
  AgentInfo,
  AgentProvider,
  AgentStatus,
  InstallEnv,
  PermissionDecision,
  AgentEvent,
  SendContext,
} from './types.js';
import type { AgentUpdateCheck } from '../../shared/agent-update.js';

/** 探测结果缓存有效期 */
const PROBE_TTL_MS = 5 * 60 * 1000;

/**
 * 探测并发上限：ACP 要起 Python 进程，SDK 要走网络，一次性全开会很慢。
 *
 * 2026-12-19 实测（本机 16 个 Agent）：
 *   · 全局 2 并发：52s 跑完，14/16 就绪（cursor/zcode 超时问题修复后），
 *     其中 3 个慢 ACP/SDK 的探测也能在各自预算内完成；
 *   · 分道 4(CLI)+3(ACP/SDK) 并发：7 个进程互抢 CPU/磁盘，cursor/deveco/
 *     workbuddy/hermes 的**版本探测**被拖到 12–20s 触发外层超时，就绪数掉到 10/16。
 * 结论：并发不是瓶颈，资源竞争才是 —— 保持 2，靠「声明预算 + 有限重试」解决误判。
 */
const PROBE_CONCURRENCY = 2;

/** 多份安装扫描缓存：60s 内不重复扫 PATH（轮询 3s 一次，不能每次全量 stat） */
const INSTALL_PATHS_TTL_MS = 60_000;
const installPathsCache = new Map<string, { at: number; paths: string[] }>();

/**
 * 启动后延迟多久再开始全量探测。
 *
 * 窗口刚起来时最需要资源：渲染首帧、加载会话、用户往往在几秒内就发第一条
 * 消息。这时候 15 个 Agent 一起探（每个都 spawn 子进程）会把首字拖慢。
 * 实测启动瞬间能看到挂死的 `gemini version` / `codebuddy-headless` 在抢 CPU。
 * 让出 5 秒，等窗口 idle 之后再探。
 */
const PROBE_START_DELAY_MS = 5_000;

/**
 * 单 Agent 探测的**硬预算**（A177）。
 *
 * 这里给的是「到点就按未知放行」的上限，不再是「等到 SDK 自己放弃」：
 * - CLI：版本探测单参数 3 秒 + 后端可达性 2.5 秒，12 秒足够；
 * - ACP：拉起 Python 并完成 initialize，本机实测常在 20 秒上下；
 * - SDK（WorkBuddy/CodeBuddy）：initialize 60 秒超时 + 31 秒重试的旧预算
 *   （120/45 秒）会直接挡在首字前面。探测只负责「能不能用」的粗略判断，
 *   20 秒拿不到就降级为「状态未知」，真正的调用由用户发消息时的运行时决定。
 */
const SINGLE_PROBE_TIMEOUT_MS = 12_000;
const ACP_PROBE_TIMEOUT_MS = 20_000;
const SDK_PROBE_TIMEOUT_MS = 20_000;

/**
 * 群聊这类「先确认成员状态」的等待上限。
 * 超过就按「状态未知但可发」继续，绝不让一轮对话无限挂着。
 */
const ENSURE_PROBED_BUDGET_MS = 3_000;
/** 前端可显式指定预算，但不允许无限等 */
export const MAX_SINGLE_PROBE_TIMEOUT_MS = 180_000;

/** 单 Agent 探测的失败分类。只有这四类，前端不需要猜。定义收敛在 shared/probe-status。 */
export type { ProbeFailureReason };

export interface SingleProbeResult {
  agentId: string;
  /** 探测动作本身是否正常完成（`not-installed` 也算完成，原因里标 not-found） */
  ok: boolean;
  status: AgentStatus;
  /** 与 /api/agents 列表同一出口（deriveDiagnostic）派生的诊断，前端合并后不再显示旧 diagnostic */
  diagnostic?: Diagnostic;
  durationMs: number;
  probedAt: string;
  /** 失败分类；`cancelled` = 用户取消（单独一档，不参与自动重试） */
  reason?: ProbeFailureReason | 'cancelled';
  error?: string;
}

/**
 * A177：agentId 只允许小写字母、数字与连字符。
 *
 * 内置 id（workbuddy / doubao / ...）与自建 id（custom-xxxxxxxx）都满足。
 * 这个校验发生在**任何路径拼接之前**，且探测链路本身不使用 agentId 拼路径，
 * 因此 `../`、盘符、斜杠、百分号编码一律在入口被拒。
 */
export function isValidAgentId(id: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
}

/**
 * 把一次已完成的探测结果归类为四种失败原因之一（A177）。
 *
 * 只在**探测动作失败**时返回原因；`not-installed` 是「探测成功、Agent 不在本机」，
 * 但对调用方来说仍属于 not-found，所以也给出。
 */
export function classifyProbeFailure(status: AgentStatus): ProbeFailureReason | undefined {
  if (status.probeState === 'timeout') return 'timeout';

  const message = status.message ?? '';
  if (status.availability === 'not-installed') return 'not-found';
  if (/ENOENT|not found|未找到|未安装|CLI not found/i.test(message)) return 'not-found';
  if (/EACCES|EPERM|permission denied|拒绝访问|无权限|没有权限/i.test(message)) return 'permission';
  if (/Request timeout|timed out|timeout|超时/i.test(message)) return 'timeout';
  if (status.availability === 'unknown') return 'unknown';
  return undefined;
}

/**
 * 轮次条目的终态判定（体验治理 P1）。
 *
 * - `done`：拿到了明确结论（ready / needs-auth / credential-invalid /
 *   session-invalid / unsupported / not-installed 等），重试没有意义；
 * - `failed`：探测动作本身失败（timeout / probe-failed / 权限 / 未知），
 *   带 `reason` 且 `retryable=true`，可手动重试（timeout/probe-failed 在
 *   后台轮次还会退避自动重试）。
 *
 * 「没装」是探测**完成**后的既定结论（classifyProbeFailure 会给 not-found），
 * 不能当失败去重试 —— 否则每个未安装的 Agent 都会白跑三次进程。
 */
function classifyProbeItemOutcome(
  status: AgentStatus | undefined
): { phase: 'done' | 'failed'; reason?: ProbeFailureReason } {
  if (!status) return { phase: 'failed', reason: 'unknown' };
  const reason = classifyProbeFailure(status);
  if (!reason) return { phase: 'done' };
  if (reason === 'not-found' && status.availability === 'not-installed') return { phase: 'done' };
  return { phase: 'failed', reason };
}

/**
 * 把「这次探测的结果」落到 `lastError` 上，让名册页不用点进详情就能看到
 * 上次失败是什么。
 *
 * 只改这一个字段，**不动 availability**（状态机保持原样）：
 *   - ready / unsupported / not-installed：清掉上一次的失败原因。
 *     「没装」本身就是名册上的既定状态，不算一次失败，别让每个未安装的
 *     Agent 都挂一行红字；
 *   - 其它非 ready（未登录 / 探测超时 / 需要修复 / 网络不可达）：把探测文案
 *     镜像到 lastError。
 */
export function withProbeOutcome(status: AgentStatus): AgentStatus {
  if (
    status.availability === 'ready' ||
    status.availability === 'unsupported' ||
    status.availability === 'not-installed'
  ) {
    if (!status.lastError) return status;
    const { lastError: _dropped, ...rest } = status;
    return rest;
  }
  if (!status.message || status.lastError === status.message) return status;
  return { ...status, lastError: status.message };
}

class AgentRegistry {
  private providers = new Map<string, AgentProvider>();
  private statuses = new Map<string, AgentStatus>();
  private probedAt = new Map<string, number>();
  /**
   * 进行中的模型探测（single-flight）。键是 agentId，值是那一次的 Promise。
   *
   * 单独一张表而不是复用 `probedAt`：那是**状态探测**（进程在不在），
   * 这是**模型探测**（清单有什么），缓存语义完全不同，混用会让
   * 「刚探过状态」挡住「还没探过模型」。
   */
  private modelProbes = new Map<string, Promise<AcpModelDiscoveryInfo | null>>();
  /**
   * 正在进行中的探测。
   *
   * 为什么必须去重：探测是有副作用的（ACP 要起 Python 进程、SDK 要走鉴权）。
   * 启动后台探测、名册首次拉取、群聊前的可用性校验都可能同时要求探测同一个
   * Agent，没有这张表就会并发起多个 ACP 进程，互相抢 stdio 并留下孤儿进程。
   */
  private inflight = new Map<string, Promise<AgentStatus>>();
  /**
   * 每个 Agent 的探测代数（2026-12-19 加入）。
   *
   * 硬超时会把 inflight 清掉并放行，但底层 `provider.probe()` 仍在跑；用户
   * 下一轮再探测时就会起一个新任务。旧任务迟到返回若直接写 statuses/probedAt，
   * 会把**更新的结果**覆盖成旧结果（状态回退）。每次 startProbe 自增，迟到
   * 回包只在代数仍匹配时才落库。
   */
  private probeGen = new Map<string, number>();
  /** 是否已经完成过至少一轮全量探测 */
  private probedOnce = false;
  /** 全量探测是否正在跑（含启动前的 5s 延迟）：用于把未出结果的条目呈现为「探测中」 */
  private probeAllRunning = false;
  /**
   * 自定义启动名单里正在探测的条目（2026-12-19）。
   *
   * 不能复用 probeAllRunning：那会让**未选中**的 Agent 也显示「探测中」，
   * 用户明明只勾了 A、B，名册上却像整轮都在跑。
   */
  private probingIds = new Set<string>();
  /**
   * 探测轮次进度（体验治理 P1，2026-12-20）。
   *
   * 以前「一轮探测跑到哪了」只有 `probeAllRunning` 一个比特；现在按轮次记录
   * 每个条目的阶段机（契约见 shared/probe-status.ts），`GET /api/agents`
   * 以 `probeRound` 下发，前端能显示排队 / 探测中 / 等待重试 / 失败可重试。
   * 单探测（probeSingle）不另开轮次；若目标在既有轮次里，取消会同步更新条目。
   */
  private probeRoundNumber = 0;
  private probeRoundRunning = false;
  private probeRoundStartedAt: number | null = null;
  private probeRoundFinishedAt: number | null = null;
  private probeRoundItems = new Map<string, ProbeItemSnapshot>();
  /** 轮次代次：取消整轮 / 新一轮启动时自增，旧 worker 与启动延迟据此提前退出 */
  private probeRoundToken = 0;
  /** 可被取消提前唤醒的等待（启动 5s 延迟、退避重试） */
  private probeDelayCancels = new Set<() => void>();
  private probeItemDelayCancels = new Map<string, () => void>();
  /** 正在等待取消信号的探测任务（startProbe 注册；取消时立刻以 cancelled 收口） */
  private probeCancelListeners = new Map<string, Set<() => void>>();
  /**
   * 自动重试退避表（ms）。默认 PROBE_RETRY_BACKOFF_MS；做成实例字段只为
   * 闸门能注入极短退避（否则每个重试用例都要真等 1s + 3s）。
   */
  private probeRetryDelays: readonly number[] = PROBE_RETRY_BACKOFF_MS;
  /**
   * 启动探测策略（2026-12-19）。
   *
   * GET /api/agents 的冷启动兜底也会自动起一轮探测；如果只看 server/index.ts
   * 的启动块，用户关掉开关后一打开通讯录又被兜底探测，等于开关失效。
   * 两条自动路径必须共用同一份策略；手动 probeAll(true) / probeOne 不读它。
   */
  private startupProbePolicy: {
    enabled: boolean;
    mode: StartupProbeMode;
    agentIds: string[];
  } = { enabled: true, mode: 'all', agentIds: [] };
  /**
   * 已经做过「用前凭据校验」的会话。
   *
   * 触发点刻意克制：每个会话只在**第一次发消息**时校验一次，之后不再读盘；
   * 手动「重新探测」走 probeSingle，是另一条显式路径。这样既不会每条消息
   * 都校验，也不会拖垮首字延迟（三个适配器的校验都只是读一个小文件）。
   */
  private credentialChecked = new Set<string>();
  /** 与上面的 Set 配套的淘汰顺序（防止会话数无限增长） */
  private credentialCheckedOrder: string[] = [];
  /** 本机安装前置条件（A71）：启动时预热，toInfo 同步读取 */
  private installEnvCache?: InstallEnv;

  constructor() {
    for (const def of AGENT_DEFS) {
      // A150：暂时下架的条目**不实例化**（见 RETIRED_AGENT_IDS 的注释）。
      // 必须在 createProvider 之前 continue：只要进了 providers，就会同时进
      // list()（名册）、probeAll()（每轮都去探一次）和 get()（详情 404 失效），
      // 三者是同一个 Map 派生的，事后过滤必然漏掉一处。
      if (RETIRED_AGENT_IDS.includes(def.descriptor.id)) continue;
      try {
        this.providers.set(def.descriptor.id, createProvider(def));
      } catch (err) {
        console.error(
          `[Registry] 实例化 ${def.descriptor.id} 失败:`,
          (err as Error).message
        );
      }
    }
    console.log(`[Registry] 已注册 ${this.providers.size} 个 Agent`);
    // A71：安装前置条件（Node / PowerShell）在构造时就探好。
    //
    // 为什么必须在构造函数里：`GET /api/agents` 在冷启动时走的是
    // `ensureProbedInBackground()` + `registry.list()` 这条**不等探测完成**的路
    // （ACP 握手要 20 秒以上，等它名册就空了）。如果只在 `probeAll()` 里赋值，
    // 第一次拉名册时缓存还是空的，「本机没 Node」这行提示就永远不出来。
    //
    // 为什么可以直接同步赋值：`installEnv()` 只做 PATH 查找、不起子进程
    // （第一版用 `node -v` 取版本号，spawn 一旦不返回就让整个 promise 挂住，
    //  缓存永远不写 —— 一个可选的美化信息把必要的功能拖死了）。
    this.installEnvCache = installEnv();
  }

  /**
   * 正在探测中的条目呈现为 probeState='probing'（2026-12-19）。
   *
   * 之前「还没轮到探测」「正在探测」与「探测失败后未知」在名册上全是同一个
   * 「未探测」，启动后 5s 延迟 + 52s 整轮探测期间用户分不清是在跑还是没探到。
   * 只对**尚无任何 probeState 的 unknown** 加这个标记：超时（timeout）、
   * 凭据无效、探测失败等已有结论的状态保持原样，不被覆盖。
   */
  private statusForView(id: string, status: AgentStatus): AgentStatus {
    if (status.availability !== 'unknown' || status.probeState) return status;
    if (this.probeAllRunning || this.inflight.has(id) || this.probingIds.has(id)) {
      return { ...status, probeState: 'probing' };
    }
    return status;
  }

  /** 全部 Agent 的 描述 + 状态 */
  list(): AgentInfo[] {
    const out: AgentInfo[] = [];
    for (const [id, provider] of this.providers) {
      const status = this.statusForView(id, this.statuses.get(id) ?? unknownStatus());
      out.push(this.toInfo(id, provider.descriptor, status));
    }
    return out;
  }

  get(id: string): AgentInfo | undefined {
    const provider = this.providers.get(id);
    if (!provider) return undefined;
    return this.toInfo(
      id,
      provider.descriptor,
      this.statusForView(id, this.statuses.get(id) ?? unknownStatus())
    );
  }

  /** 只判断是否存在，不组装 AgentInfo（A177：避免单探测链路顺带读别名册信息） */
  hasAgent(id: string): boolean {
    return this.providers.has(id);
  }

  /**
   * 统一的「描述 + 状态 + 权限能力」组装。
   *
   * 把 `permissionSupport` 挂在这里而不是 `toAgentInfo()`，是为了避免
   * `types.ts → permissions.ts → types.ts` 的循环依赖。
   */
  /**
   * 同一命令在 PATH 里的全部安装路径（去重、60s 缓存）。
   *
   * 只对「声明 npm 更新来源 + 已探测到二进制」的条目做：它们的升级若写到
   * 另一份安装上，表现就是升级后版本不变；把多份路径如实下发给详情页提示。
   */
  private installPathsFor(id: string, status: AgentStatus): string[] | undefined {
    const def = findDef(id);
    if (!def?.updateSource || def.updateSource.kind !== 'npm') return undefined;
    if (!status.installed || !status.binaryPath || !def.descriptor.command) return undefined;
    const cached = installPathsCache.get(id);
    const now = Date.now();
    if (cached && now - cached.at < INSTALL_PATHS_TTL_MS) return cached.paths;
    const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    let paths = findAllExecutablePaths(def.descriptor.command);
    const detected = path.resolve(status.binaryPath);
    if (!paths.some(p => norm(p) === norm(detected))) paths = [detected, ...paths];
    installPathsCache.set(id, { at: now, paths });
    return paths;
  }

  private toInfo(
    id: string,
    descriptor: AgentDescriptor,
    status: AgentStatus
  ): AgentInfo {
    // 端点主机从定义层的 `backendHosts` 派生，**不在 descriptor 里再抄一份**：
    // 这份数据是给用户看「请求打到哪」的，两份来源必然漂移，漂了就是骗人。
    const hosts = findDef(id)?.backendHosts;
    // 同族条目同理：资料页要回答「这两个 Kimi 是不是一回事」，答案取决于**对方**的
    // 账号体系，单个 descriptor 看不到别人。后端本来就持有全表，算一次给出去。
    const family = descriptor.family;
    const peers = family
      ? AGENT_DEFS.filter(d => d.descriptor.family === family && d.descriptor.id !== id).map(d => ({
          id: d.descriptor.id,
          name: d.descriptor.name,
          ...(d.descriptor.authScope ? { authScope: d.descriptor.authScope } : {}),
          ...(d.descriptor.regionName ? { regionName: d.descriptor.regionName } : {}),
        }))
      : [];
    // A69：同厂「另一个版本」的本地痕迹与 zcode 的上次请求。
    // 探测本身有缓存（30s TTL），不会每次刷新名册都开一次 sqlite。
    // 只在真的探测到时挂字段 —— 探不到就不出现，不写「未知」占位。
    const hints = familyHintsFor(id);
    const env = this.installEnvFor(descriptor);
    // A156：SDK 厂商只下发**显式写了**的那些；缺省仍是 Tencent SDK，
    // 前端把「缺字段」当 tencent 处理，与旧版本响应兼容。
    const sdkProvider = findDef(id)?.sdk?.provider;
    // P2：已核实的登录命令原样下发（UI 据此画「打开登录」；没核实就没字段，不画假按钮）
    const login = findDef(id)?.login;
    // A160：自定义 Logo 只挂**有值**的；缺字段 = 用内置 icon，与老响应兼容。
    const logoUrl = getAgentLogoUrl(id);
    // 版本更新检查（2026-11-29）：有源读缓存（首轮检查没回来就缺字段，UI 只显示
    // 本机版本，不装作已查）；无源给 no-source，UI 如实说明而不是「已是最新」。
    const update = updateForAgent(id, findDef(id));
    // 同一命令在 PATH 里装了多份时如实下发（60s 缓存，避免每次轮询全量 stat）。
    // 只对声明了 npm 更新来源、且已探测到二进制的 CLI 条目做 —— 那是升级
    // 写错位置会直接表现为「升级后版本不变」的场景。
    const installPaths = this.installPathsFor(id, status);
    // C1：能力声明失败也不能拖垮整份名册 —— 降级为全 unknown 并说明来源。
    let sessionCapabilities;
    try {
      sessionCapabilities = normalizeSessionCapabilities(this.providers.get(id)?.getCapabilities?.());
    } catch {
      sessionCapabilities = normalizeSessionCapabilities();
    }
    return {
      ...toAgentInfo(descriptor, status),
      sessionCapabilities,
      ...(sdkProvider && descriptor.kind === 'sdk' ? { sdkProvider } : {}),
      ...(login ? { login } : {}),
      ...(logoUrl ? { logoUrl } : {}),
      ...(update ? { update } : {}),
      ...(installPaths && installPaths.length > 1 ? { installPaths } : {}),
      ...(hosts && hosts.length > 0 ? { endpointHosts: hosts } : {}),
      ...(peers.length > 0 ? { familyPeers: peers } : {}),
      ...(hints?.localSiblings && hints.localSiblings.length > 0
        ? { localSiblings: hints.localSiblings }
        : {}),
      ...(hints?.lastRequest ? { lastRequest: hints.lastRequest } : {}),
      // 每个 Agent 一句「怎么恢复」：名册与详情页的非 ready 状态都能直接给下一步。
      recoveryHint: recoveryHintFor(id),
      permissionSupport: permissionSupportFor(id),
      ...(env ? { installEnv: env } : {}),
    };
  }

  /**
   * 只挂**这一条真正需要**的那一项（A71）。
   *
   * 为什么不整份下发：`requires:'node'` 的条目看到 `powershell` 是噪声，
   * 而且 14 条各带一份完整对象，接口体积会白涨一倍。
   * 拿不到缓存就返回 undefined —— 界面据此不显示「本机缺 Node」这种话，
   * 而不是显示一个猜出来的结论。
   */
  private installEnvFor(descriptor: AgentDescriptor): InstallEnv | undefined {
    const need = descriptor.install?.requires;
    if (!need || need === 'none') return undefined;
    const env = this.installEnvCache;
    if (!env) return undefined;
    if (need === 'node' && env.node) return { node: env.node };
    if (need === 'powershell' && env.powershell) return { powershell: env.powershell };
    return undefined;
  }

  getProvider(id: string): AgentProvider | undefined {
    return this.providers.get(id);
  }

  /**
   * 注册一条用户自建 Agent（A114）。
   *
   * 为什么是运行时方法而不是构造函数里遍历：registry 是模块级单例，
   * **在 import 时就构造完了**，而自建 Agent 的定义来自
   * `data/custom-agents.json`（要读盘）。启动时由 server/index.ts 逐个调，
   * 设置页新建后也调同一个方法 —— 不必重启应用就能用上。
   *
   * 只往 `providers` 里加，**不**主动探测：探测是有副作用的（要走一次网络），
   * 而 `/api/agents` 冷启动那条路本来就是「后台探 + 本次按缓存返回」。
   * 由调用方决定要不要立刻 `probeOne(id, true)`。
   */
  registerCustom(def: AgentDefinition): void {
    const id = def.descriptor.id;
    if (this.providers.has(id)) return; // 幂等：重复注册不覆盖已有实例
    try {
      this.providers.set(id, createProvider(def));
      // 新条目没有探测记录，状态给 unknown 而不是沿用上一次的旧状态
      this.statuses.delete(id);
      this.probedAt.delete(id);
    } catch (err) {
      console.error(`[Registry] 注册自建 Agent ${id} 失败:`, (err as Error).message);
    }
  }

  /** 注销一条自建 Agent。删配置时调，避免删完还能在名册里点到它 */
  unregisterCustom(id: string): void {
    this.providers.delete(id);
    this.statuses.delete(id);
    this.probedAt.delete(id);
    this.inflight.delete(id);
  }

  /**
   * A211：切换 WorkBuddy 产品 profile 时**重建**适配器。
   *
   * 为什么不能只改一个变量：SdkAdapter 在构造时把 runtime（environment /
   * endpoint / CODEBUDDY_CONFIG_DIR）算进 `this.runtime`，并按会话缓存常驻
   * CLI 进程（slots）。那些进程启动时就继承了旧配置根与旧 token —— 只改状态
   * 会留下「界面显示新版本、实际还在用旧凭据」的假切换，正是
   * definitions.ts:1695 里「切了等于没切」的那类缺陷。
   *
   * 先 dispose()（closeEntry 逐个关掉 CLI 进程）再按同一份定义表重建，并清掉
   * 探测状态与时间戳，让下一轮探测真的用新参数跑一次。
   */
  replaceProvider(id: string): boolean {
    const def = findDef(id);
    if (!def) return false;
    try {
      const old = this.providers.get(id);
      try {
        old?.dispose?.();
      } catch (err) {
        console.error(`[Registry] 回收 ${id} 旧适配器失败:`, (err as Error).message);
      }
      this.providers.set(id, createProvider(def));
    } catch (err) {
      console.error(`[Registry] 重建 ${id} 适配器失败:`, (err as Error).message);
      return false;
    }
    this.statuses.delete(id);
    this.probedAt.delete(id);
    this.inflight.delete(id);
    return true;
  }

  /**
   * 某个 Agent 可用的模型（用于前端模型选择）。
   *
   * 优先级：ACP Agent 运行时上报的模型 > 静态白名单 + 动态目录。
   *
   * 动态目录（`modelCatalog.ts`）解决的是「白名单只有几条、而 CLI 实际能跑
   * 几十条」的问题：opencode 的清单来自它自己的 `opencode models`，
   * 元数据（显示名 / 免费付费 / 上下文）来自 models.dev。白名单里的项
   * 仍然排在最前 —— 那几条是逐个真实调用验证过的。
   *
   * 两者都没有就返回空数组 —— 空数组对前端意味着「不显示模型下拉」，
   * 这比硬塞一份 SDK 的模型列表要诚实：那些模型名对该 Agent 毫无意义，
   * 选中后只会让调用直接失败。
   */
  async modelsFor(id: string): Promise<ModelOption[]> {
    const def = findDef(id);

    // ACP Agent 上报的 availableModels **不等于客户端能切换**。
    // 实测 hermes-acp 的 session/set_model 对任意 modelId（包括
    // `__nonsense_model__`）都返回 ok，既不校验也不生效 —— 把它做成下拉
    // 就是一个假控件：用户以为切到了 claude-sonnet-5，实际什么都没变，
    // 还会把无意义的 model 值写进会话记录。所以只有显式声明
    // modelSelection: 'client'（即我们确实会调用 set_model 并验证过）时才暴露。
    if (def?.modelSelection === 'client') {
      const p = this.providers.get(id);
      if (p instanceof AcpAdapter && p.availableModels.length > 0) {
        return p.availableModels;
      }
    }

    const declared = def?.models ?? [];
    const catalog = await getModelsForAgent(id);
    if (catalog.length === 0) {
      return declared.map(modelId => ({ modelId, name: modelId }));
    }
    return mergeModelOptions(declared, catalog);
  }

  /**
   * ACP 现场发现的状态（来源 / 时刻 / 条数）。
   *
   * 只读内存，绝不因为设置页打开就起进程 —— 这里看不到信息时如实返回 null，
   * 让上层说「尚未建立 ACP 会话」，而不是拿空数组冒充「没有模型」。
   */
  modelDiscoveryFor(id: string): AcpModelDiscoveryInfo | null {
    const p = this.providers.get(id);
    return p instanceof AcpAdapter ? p.modelDiscoveryInfo : null;
  }

  /** 给「设置 → 模型清单」的一次性快照；键只覆盖真正挂了 ACP 适配器的 Agent。 */
  modelDiscoverySummary(): Record<string, AcpModelDiscoveryInfo> {
    const out: Record<string, AcpModelDiscoveryInfo> = {};
    for (const [id, p] of this.providers) {
      if (p instanceof AcpAdapter) out[id] = p.modelDiscoveryInfo;
    }
    return out;
  }

  /** 挂了 ACP 适配器的 Agent id。刷新按钮据此决定要探测谁。 */
  acpAgentIds(): string[] {
    const out: string[] = [];
    for (const [id, p] of this.providers) {
      if (p instanceof AcpAdapter) out.push(id);
    }
    return out;
  }

  /**
   * ACP 现场发现的模型名，**只读展示**用。
   *
   * 与 `modelsFor()` 刻意分开：Hermes 也有几百条 ACP 上报，但它不接受可信的
   * 客户端切换，所以聊天菜单拿不到；设置页展示「Agent 自己看到了什么」则是事实。
   */
  modelDiscoveryModelsFor(id: string): ModelOption[] | null {
    const p = this.providers.get(id);
    return p instanceof AcpAdapter ? [...p.availableModels] : null;
  }

  /**
   * 主动探测一个 ACP Agent 的模型清单（设置页「刷新」/ 打开模型页时调用）。
   *
   * single-flight：同一个 Agent 的并发探测只跑一次。没有这道闸，用户连点
   * 三下刷新就会起三个临时 ACP 进程 —— 每个都要 spawn + initialize，
   * 在 Windows 上还会互相抢同一份 CLI 配置锁。
   *
   * 结论写回**常驻适配器**（`applyProbedCatalog`），哪怕这次是用临时实例探的：
   * 设置页探完，聊天菜单必须立刻能看到同一份清单。
   *
   * 非 ACP Agent 返回 null（这条能力只对 ACP 有意义）。
   */
  async probeModelsFor(id: string): Promise<AcpModelDiscoveryInfo | null> {
    const provider = this.providers.get(id);
    if (!(provider instanceof AcpAdapter)) return null;
    const def = findDef(id);
    if (!def) return null;

    const running = this.modelProbes.get(id);
    if (running) return running;

    const task = (async () => {
      try {
        const result = await probeAcpModels(def, {
          flavor: flavorFor(id),
          resident: provider,
        });
        provider.applyProbedCatalog(result.catalog, result.state, result.note);
        return provider.modelDiscoveryInfo;
      } catch (err) {
        // 探测是「顺带更好」的能力，失败不能把调用方拖进 500：
        // 记成 error 状态，让界面说「这次没探到」，清单保持上一次的。
        console.error(`[registry] 探测 ${id} 模型清单失败：${(err as Error)?.message ?? err}`);
        return provider.modelDiscoveryInfo;
      } finally {
        this.modelProbes.delete(id);
      }
    })();

    this.modelProbes.set(id, task);
    return task;
  }

  private isFresh(id: string): boolean {
    const at = this.probedAt.get(id);
    if (at === undefined) return false;
    if (!this.statuses.has(id)) return false;
    return Date.now() - at < PROBE_TTL_MS;
  }

  /**
   * P1：给调用方一个「需不需要等探测」的廉价判断。
   * 只在缓存缺失/过期时返回 true，用于在 SSE 头之后决定要不要先发一条
   * 「正在检查成员状态」——缓存热的时候不该每轮都制造一条噪声 note。
   */
  needsProbe(ids: string[]): boolean {
    return ids.some(id => !this.isFresh(id));
  }

  /**
   * 内部：真正跑一次探测并把结果写回**目标 Agent** 的缓存。
   *
   * A177 的隔离性基座：全量探测与单 Agent 探测都只走这一个函数，
   * 它只接收一个 `id`，没有「顺手把别人也探一遍」的分支。
   * `probeAll()` 是循环调用 `probeOne()`，**不是**反过来。
   */
  /**
   * 写回探测结果时保留「真实检测 / 运行期失败」的事实（B1）。
   *
   * provider.probe() 返回的是全新对象（只含二进制/凭据文件探测结论），直接覆盖
   * `statuses` 会把上一轮 canary 结论和运行期错误一起抹掉——这就是「重新探测后
   * 又变回未验证 / 诊断退回 probe 派生」的根因。
   */
  private commitProbeStatus(id: string, status: AgentStatus): AgentStatus {
    const prev = this.statuses.get(id);
    const merged: AgentStatus = { ...status };
    if (merged.lastCanary === undefined && prev?.lastCanary !== undefined) {
      merged.lastCanary = prev.lastCanary;
    }
    if (merged.lastDiagnostic === undefined && prev?.lastDiagnostic !== undefined) {
      merged.lastDiagnostic = prev.lastDiagnostic;
    }
    const next = withProbeOutcome(merged);
    this.statuses.set(id, next);
    return next;
  }

  private startProbe(id: string, provider: AgentProvider): Promise<AgentStatus> {
    const gen = (this.probeGen.get(id) ?? 0) + 1;
    this.probeGen.set(id, gen);
    const isCurrent = () => this.probeGen.get(id) === gen;
    const task = (async (): Promise<AgentStatus> => {
      const budget = this.probeBudgetFor(provider);
      // 同步抛错也要收成 unknown：否则 async IIFE 直接 reject，probeAll 的
      // 并发队列里这个 worker 会中断，后面的 Agent 被一起阻断。
      const live = Promise.resolve()
        .then(() => provider.probe())
        .catch((err: unknown): AgentStatus => {
          const message = (err as Error)?.message || String(err);
          return {
            availability: 'unknown',
            installed: false,
            message: `探测失败：${message}`,
            probeState: 'probe-failed',
            probedAt: new Date().toISOString(),
          };
        });

      // 硬超时：探测**只是状态判断**，不能成为发消息的前置阻塞。
      // 到点先按「未知」放行；底层探测若之后真的回来，再覆盖成真实结果。
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<AgentStatus>(resolve => {
        timer = setTimeout(() => {
          resolve({
            availability: 'unknown',
            installed: this.statuses.get(id)?.installed ?? false,
            message: `探测超过 ${Math.round(budget / 1000)} 秒未返回，状态未知（可直接发消息）`,
            probeState: 'timeout',
            probedAt: new Date().toISOString(),
          });
        }, budget);
      });

      // 取消信号（P1）：取消后立刻以 cancelled 状态结束本次任务，让 await 它的
      // 探测队列 / 单探测请求马上收口；迟到回包仍由 isCurrent() 代次守卫丢弃。
      let cancelResolve: ((status: AgentStatus) => void) | undefined;
      const cancelled = new Promise<AgentStatus>(resolve => {
        cancelResolve = resolve;
      });
      const offCancel = this.onProbeCancel(id, () => {
        cancelResolve?.(this.cancelledStatusFor(id));
      });

      const status = await Promise.race([live, timeout, cancelled]);
      if (timer) clearTimeout(timer);
      offCancel();

      if (status.probeState === 'timeout') {
        // 超时标记不写 probedAt：下一轮仍应重试，不能被 5 分钟 TTL 冻住
        const committed = isCurrent() ? this.commitProbeStatus(id, status) : status;
        void live.then(real => {
          // 迟到回包：只有这一代探测仍是当前代才落库，避免覆盖更新的结果
          if (!isCurrent()) return;
          this.commitProbeStatus(id, real);
          this.probedAt.set(id, Date.now());
          this.scheduleUpdateCheck(id, real);
        }).catch(() => {});
        return committed;
      }

      if (!isCurrent()) return status;
      const committed = this.commitProbeStatus(id, status);
      this.probedAt.set(id, Date.now());
      this.scheduleUpdateCheck(id, status);
      return committed;
    })();
    // P1：只清自己这一条 —— 旧任务迟到收尾若按 id 直接删，会把新一代刚登记的
    // inflight 一起删掉，后续并发探测就会重复起进程。
    let tracked: Promise<AgentStatus>;
    tracked = task.finally(() => {
      if (this.inflight.get(id) === tracked) this.inflight.delete(id);
    });

    this.inflight.set(id, tracked);
    return tracked;
  }

  /**
   * provider 自己声明的探测预算（CLI 的 `probeBudgetMs`，如 deveco/pi = 15000）。
   *
   * 外层硬超时必须 ≥ 内层预算 + 余量，否则会出现「内层还在按 15s 跑、外层 12s 就
   * 判超时」的错位（2026-12-19 复核：deveco/pi 声明 15000 但 CLI 硬预算只有 12s）。
   */
  private declaredProbeBudget(provider: AgentProvider): number {
    const declared = findDef(provider.descriptor.id)?.probeBudgetMs;
    return typeof declared === 'number' && Number.isFinite(declared) && declared > 0
      ? declared
      : 0;
  }

  /** 按 Agent 类型给探测硬预算：SDK 不再沿用 120/45 秒的冷启动长预算 */
  private probeBudgetFor(provider: AgentProvider): number {
    let base: number;
    switch (provider.descriptor.kind) {
      case 'sdk':
        base = SDK_PROBE_TIMEOUT_MS;
        break;
      case 'acp':
        base = ACP_PROBE_TIMEOUT_MS;
        break;
      default:
        base = SINGLE_PROBE_TIMEOUT_MS;
    }
    const declared = this.declaredProbeBudget(provider);
    return declared > 0 ? Math.max(base, declared + 1_000) : base;
  }

  /** 复用进行中的探测（同一 Agent 并发点击只起一次进程） */
  private probeTask(id: string, provider: AgentProvider): Promise<AgentStatus> {
    return this.inflight.get(id) ?? this.startProbe(id, provider);
  }

  /** 注册「该 Agent 的探测被取消」回调；返回注销函数（startProbe 用） */
  private onProbeCancel(id: string, fn: () => void): () => void {
    let set = this.probeCancelListeners.get(id);
    if (!set) {
      set = new Set();
      this.probeCancelListeners.set(id, set);
    }
    set.add(fn);
    return () => {
      const current = this.probeCancelListeners.get(id);
      if (!current) return;
      current.delete(fn);
      if (current.size === 0) this.probeCancelListeners.delete(id);
    };
  }

  /** 可被 cancelProbe / cancelAllProbes 提前唤醒的等待（首轮启动延迟、退避重试） */
  private waitProbeDelay(ms: number, id?: string): Promise<void> {
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.probeDelayCancels.delete(finish);
        if (id && this.probeItemDelayCancels.get(id) === finish) {
          this.probeItemDelayCancels.delete(id);
        }
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.probeDelayCancels.add(finish);
      if (id) this.probeItemDelayCancels.set(id, finish);
    });
  }

  /**
   * 取消后的状态：明确「已取消」+ 可手动重新探测。
   *
   * 不写 probedAt（取消不是真实探测结果）；保留上一份 availability 让
   * 「上次已知可用性」不丢，但状态词由 probeState='cancelled' 接管。
   */
  private cancelledStatusFor(id: string): AgentStatus {
    const prev = this.statuses.get(id) ?? unknownStatus();
    const message = '探测已取消，可手动重新探测';
    return withProbeOutcome({
      ...prev,
      message,
      statusSummary: '探测已取消',
      statusDetail: '可手动重新探测',
      probeState: 'cancelled',
      probedAt: new Date().toISOString(),
    } as AgentStatus);
  }

  /**
   * 当前轮次快照（体验治理 P1）。尚未跑过任何一轮时返回空快照，不编造时间戳。
   * `GET /api/agents` 以 `probeRound` 下发；前端据此显示轮次进度与单项重试状态。
   */
  getProbeRound(): ProbeRoundSnapshot {
    if (this.probeRoundNumber === 0) return emptyProbeRound();
    return summarizeProbeRound({
      round: this.probeRoundNumber,
      running: this.probeRoundRunning,
      startedAt: this.probeRoundStartedAt,
      finishedAt: this.probeRoundFinishedAt,
      items: [...this.probeRoundItems.values()],
    });
  }

  /**
   * 取消单个 Agent 的探测（单探测或轮次里的条目）。
   *
   * 取消 = 代次失效：递增 probeGen，底层 provider.probe() 的迟到回包
   * 会被 isCurrent() 守卫丢弃，不会把「已取消」覆盖回旧结论；同时唤醒
   * 正在等待该任务的队列 worker / 单探测请求，让它们立刻收口。
   * @returns 是否真的有进行中的探测被取消
   */
  cancelProbe(id: string): boolean {
    const item = this.probeRoundItems.get(id);
    const itemActive = !!item && !isTerminalProbePhase(item.phase);
    const hadInflight = this.inflight.has(id);
    const hasListeners = (this.probeCancelListeners.get(id)?.size ?? 0) > 0;
    if (!itemActive && !hadInflight && !hasListeners) return false;

    // 代次失效：旧任务的迟到回包不再写 statuses / probedAt
    this.probeGen.set(id, (this.probeGen.get(id) ?? 0) + 1);
    this.inflight.delete(id);
    this.probedAt.delete(id);
    this.probeItemDelayCancels.get(id)?.();
    this.probeItemDelayCancels.delete(id);

    this.statuses.set(id, this.cancelledStatusFor(id));

    if (item && !isTerminalProbePhase(item.phase)) {
      this.probeRoundItems.set(id, {
        ...item,
        phase: 'cancelled',
        finishedAt: Date.now(),
        nextRetryAt: null,
        retryable: true,
      });
    }

    // 通知等待中的任务：以 cancelled 状态立刻收口
    const listeners = this.probeCancelListeners.get(id);
    if (listeners) for (const fn of [...listeners]) fn();

    // 取消后本轮已无未终结条目：提前唤醒启动延迟 / 退避等待，让轮次立即收口
    if (
      this.probeRoundRunning &&
      [...this.probeRoundItems.values()].every(item => isTerminalProbePhase(item.phase))
    ) {
      for (const finish of [...this.probeDelayCancels]) finish();
    }
    return true;
  }

  /**
   * 取消当前轮次里所有未终结的条目 + 所有进行中的单探测。
   *
   * 轮次 token 自增让队列 worker 与启动延迟提前退出；条目统一落 cancelled
   * 终态（retryable=true），之后用户可手动重新探测。
   * @returns 被取消的 Agent 数量
   */
  cancelAllProbes(): number {
    const targets = new Set<string>();
    for (const [id, item] of this.probeRoundItems) {
      if (!isTerminalProbePhase(item.phase)) targets.add(id);
    }
    for (const id of this.inflight.keys()) targets.add(id);
    for (const [id, listeners] of this.probeCancelListeners) {
      if (listeners.size > 0) targets.add(id);
    }

    // 先让队列停手：token 自增 + 唤醒启动延迟 / 退避等待
    this.probeRoundToken += 1;
    for (const finish of [...this.probeDelayCancels]) finish();
    this.probeDelayCancels.clear();

    let cancelled = 0;
    for (const id of targets) {
      if (this.cancelProbe(id)) cancelled += 1;
    }
    if (this.probeRoundRunning) {
      this.probeRoundRunning = false;
      this.probeRoundFinishedAt = Date.now();
      this.probedOnce = true;
    }
    return cancelled;
  }

  /**
   * 版本更新检查（2026-11-29）：探测落地后异步触发，**绝不占探测预算**——
   * npm 抓取 8s×2 镜像的最坏路径绝不允许拖慢「能不能用」的判断。
   * TTL / inflight 防重入 / 磁盘缓存都在 versionCheck 内部，这里只管触发。
   */
  private scheduleUpdateCheck(id: string, status: AgentStatus): void {
    const def = findDef(id);
    if (!def?.updateSource) return;
    void checkAgentUpdate({ id, source: def.updateSource, statusVersion: status.version }).catch(
      () => {}
    );
  }

  /**
   * 「重查」按钮：强制绕过 TTL 真查一次。
   *
   * 与 probeSingle 同样的隔离纪律：只碰目标 Agent，绝不顺手探别人。
   * 最坏耗时 = 两个镜像各 8s 超时（≈16s），路由层不再加预算——
   * 检查是纯外呼，没有子进程，挂死的代价只是一次 HTTP 请求。
   */
  async refreshVersionCheck(id: string): Promise<AgentUpdateCheck | undefined> {
    const provider = this.providers.get(id);
    if (!provider) return undefined;
    const def = findDef(id);
    const status = this.statuses.get(id);
    return checkAgentUpdate({
      id,
      source: def?.updateSource,
      statusVersion: status?.version,
      force: true,
    });
  }

  /** 探测单个 Agent（同一 Agent 的并发探测会复用同一个 Promise） */
  async probeOne(id: string, force = false): Promise<AgentInfo | undefined> {
    const provider = this.providers.get(id);
    if (!provider) return undefined;

    if (!force && this.isFresh(id)) return this.get(id);

    await this.probeTask(id, provider);
    return this.get(id);
  }

  /**
   * A177：单 Agent 探测（供 `POST /api/agents/:agentId/probe` 使用）。
   *
   * 与 `probeOne` 的关键差别：
   * 1. **不调用 `get()`/`toInfo()`** —— 那会触发 `familyHintsFor(id)`，
   *    顺带扫描同厂其它配置目录。单探测期间只允许碰目标 Agent。
   * 2. **带可控超时**。超时后只写目标 Agent 的缓存与时间戳，其它 Agent 不动。
   * 3. **绝不兜底调 `probeAll()`**。调用链固定为
   *    `probeSingle → probeTask/startProbe → provider.probe()`。
   */
  async probeSingle(
    id: string,
    opts: { timeoutMs?: number } = {}
  ): Promise<SingleProbeResult | undefined> {
    const provider = this.providers.get(id);
    if (!provider) return undefined;

    const started = Date.now();
    const hadProbe = this.probedAt.has(id);
    const timeoutMs = this.singleProbeTimeoutFor(provider, hadProbe, opts.timeoutMs);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });

    const task = this.probeTask(id, provider);
    const winner = await Promise.race([
      task.then(status => ({ kind: 'done' as const, status })),
      timeoutPromise.then(kind => ({ kind } as const)),
    ]);
    if (timer) clearTimeout(timer);

    const durationMs = Date.now() - started;

    if (winner.kind === 'timeout') {
      const seconds = Math.max(1, Math.round(timeoutMs / 1000));
      const status: AgentStatus = {
        availability: 'unknown',
        installed: this.statuses.get(id)?.installed ?? false,
        message: `探测超时：已等待 ${seconds} 秒仍未返回`,
        statusSummary: '探测超时',
        statusDetail: `已等待 ${seconds} 秒仍未返回`,
        probeState: 'timeout',
        probedAt: new Date().toISOString(),
      };
      // 只写目标 Agent；底层探测若后来返回，会以真实结果覆盖这条超时标记。
      // 注意不写 this.probedAt（与 startProbe 同口径）：超时不是真实结果，
      // 写进去会被 isFresh 当成新鲜状态冻住 5 分钟，下一轮全量探测不再重试。
      const marked = this.commitProbeStatus(id, status);
      return {
        agentId: id,
        ok: false,
        status: marked,
        diagnostic: deriveDiagnostic(marked),
        durationMs,
        probedAt: status.probedAt,
        reason: 'timeout',
        error: status.message,
      };
    }

    const status = this.statuses.get(id) ?? winner.status;
    // P1：被用户取消 —— 不能把旧任务回包当成「本次成功/失败原因」
    if (status.probeState === 'cancelled') {
      return {
        agentId: id,
        ok: false,
        status,
        diagnostic: deriveDiagnostic(status),
        durationMs,
        probedAt: status.probedAt,
        reason: 'cancelled',
        error: status.message,
      };
    }
    const reason = classifyProbeFailure(status);
    return {
      agentId: id,
      ok: reason !== 'timeout' && reason !== 'permission' && reason !== 'unknown',
      status,
      diagnostic: deriveDiagnostic(status),
      durationMs,
      probedAt: status.probedAt,
      ...(reason ? { reason } : {}),
      ...(reason ? { error: status.message } : {}),
    };
  }

  /** 按 Agent 类型给单探测预算：SDK 冷启动明显更慢，不能和 CLI 用同一档 */
  private singleProbeTimeoutFor(
    provider: AgentProvider,
    hadProbe: boolean,
    requested?: number
  ): number {
    if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
      return Math.min(Math.floor(requested), MAX_SINGLE_PROBE_TIMEOUT_MS);
    }
    // `hadProbe` 不再区分冷/热：SDK 的 60s+31s 长预算已被硬超时取代，
    // 留参是为了不改变调用方签名（前端仍可按需传 requested）。
    void hadProbe;
    let base: number;
    switch (provider.descriptor.kind) {
      case 'sdk':
        base = SDK_PROBE_TIMEOUT_MS;
        break;
      case 'acp':
        base = ACP_PROBE_TIMEOUT_MS;
        break;
      default:
        base = SINGLE_PROBE_TIMEOUT_MS;
    }
    const declared = this.declaredProbeBudget(provider);
    return declared > 0 ? Math.max(base, declared + 1_000) : base;
  }


  /**
   * 探测队列的共用实现。
   *
   * 启动全量探测与「只探所选 Agent」必须走同一条路：首轮 5 秒延迟、并发
   * 上限、inflight 去重、probeGen 代数守卫、超时不写 probedAt 这些语义
   * 一旦分叉，用户勾不勾名单就会得到两种完全不同的结果（A177 的教训）。
   */
  private async probeQueue(ids: string[], force: boolean): Promise<void> {
    if (!ids.length) return;
    // P1：每轮探测建立一份条目状态机快照（queued → running → done / failed /
    // cancelled；可重试失败先进入 retry-wait，退避后自动重试）。
    // 用户显式 force 的阻塞轮次只跑一次（verify:a177 依赖同步抛错立即落到
    // probe-failed）；后台轮次才按 PROBE_MAX_ATTEMPTS 有限重试。
    const token = ++this.probeRoundToken;
    const autoRetry = !force;
    const maxAttempts = autoRetry
      ? Math.max(1, Math.min(PROBE_MAX_ATTEMPTS, this.probeRetryDelays.length + 1))
      : 1;
    this.probeRoundNumber += 1;
    this.probeRoundRunning = true;
    this.probeRoundStartedAt = Date.now();
    this.probeRoundFinishedAt = null;
    this.probeRoundItems = new Map(
      ids.map(id => [
        id,
        {
          agentId: id,
          phase: 'queued' as const,
          attempt: 0,
          maxAttempts,
          startedAt: null,
          finishedAt: null,
          nextRetryAt: null,
          retryable: false,
        },
      ])
    );

    // 首轮探测让窗口先 idle 5 秒，别和首帧/首批消息抢进程资源。
    // 显式 force（用户点「重新探测」）不等。
    if (!force && !this.probedOnce) {
      // 不能 unref：这个延迟是「本轮探测的前半段」，不是可丢弃的装饰。
      // unref 之后如果进程里暂时没有别的句柄，Node 会直接退出，
      // 首轮探测就再也不会发生（闸门脚本里实测 exit 13）。
      // 但必须可被取消提前唤醒：用户点取消不该还要等满 5 秒。
      await this.waitProbeDelay(PROBE_START_DELAY_MS);
      if (token !== this.probeRoundToken) {
        this.finishProbeRound(token);
        return;
      }
    }
    // C2：非阻塞退避任务池。pending 记录每个未终结条目的「下次可跑时刻」；
    // 某条进入 retry-wait 后立刻归还 worker 去拉别的 ready 条目，不再抱着
    // 1s/3s 退避睡眠占住宝贵的 2 个并发槽。
    const pending = new Map<string, number>(ids.map(id => [id, 0]));
    const wakeups = new Set<() => void>();
    const wakeAll = () => {
      for (const finish of [...wakeups]) finish();
    };
    const nap = (ms: number) =>
      new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer);
          this.probeDelayCancels.delete(finish);
          wakeups.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, ms);
        this.probeDelayCancels.add(finish);
        wakeups.add(finish);
      });

    const workers = Array.from(
      { length: Math.min(PROBE_CONCURRENCY, ids.length) },
      async () => {
        while (token === this.probeRoundToken) {
          const now = Date.now();
          let nextId: string | undefined;
          for (const [id, readyAt] of pending) {
            const item = this.probeRoundItems.get(id);
            if (!item || isTerminalProbePhase(item.phase)) {
              pending.delete(id);
              continue;
            }
            // queued / retry-wait 才可被领取；running 正被另一个 worker 占用
            if (item.phase !== 'queued' && item.phase !== 'retry-wait') continue;
            if (readyAt <= now) {
              nextId = id;
              break;
            }
          }
          if (nextId) {
            pending.delete(nextId);
            // 单个 Agent 探测抛错不能中断整个 worker
            try {
              await this.runProbeAttempt(nextId, force, token);
            } catch (err) {
              console.error(`[Registry] 探测 ${nextId} 失败:`, (err as Error)?.message || err);
            }
            const after = this.probeRoundItems.get(nextId);
            if (
              token === this.probeRoundToken &&
              after &&
              !isTerminalProbePhase(after.phase) &&
              after.phase !== 'running'
            ) {
              pending.set(nextId, after.nextRetryAt ?? Date.now());
            }
            wakeAll();
            continue;
          }
          if (pending.size === 0) break;
          let nextAt = Infinity;
          for (const readyAt of pending.values()) {
            if (readyAt < nextAt) nextAt = readyAt;
          }
          // 切片上限 200ms：即使只剩退避中的条目，取消/新条目也能很快响应
          await nap(Math.max(10, Math.min(nextAt - Date.now(), 200)));
        }
      }
    );
    await Promise.all(workers);
    // A71：顺手刷新安装环境（60s 缓存，多数时候是空操作）
    this.installEnvCache = installEnv();
    this.finishProbeRound(token);
  }

  /**
   * 轮次里单个条目的**一次尝试**：queued/retry-wait → running → done / failed /
   * retry-wait。退避睡眠由外层调度池统一做，本函数不在 worker 里等退避，
   * 因此退避中的慢条目不会卡住排在后面的其他 Agent。
   */
  private async runProbeAttempt(id: string, force: boolean, token: number): Promise<void> {
    if (token !== this.probeRoundToken) return;
    const item = this.probeRoundItems.get(id);
    if (!item || isTerminalProbePhase(item.phase) || item.phase === 'running') return;

    const attempt = item.attempt + 1;
    this.probeRoundItems.set(id, {
      ...item,
      phase: 'running',
      attempt,
      startedAt: Date.now(),
      finishedAt: null,
      nextRetryAt: null,
    });

    let status: AgentStatus | undefined;
    try {
      // 重试必须绕过 TTL：第一次 probe-failed 会写入 probedAt（isFresh=true），
      // 不 force 的话 probeOne 会直接返回缓存、重试变成空转。
      await this.probeOne(id, force || attempt > 1);
      status = this.statuses.get(id);
    } catch (err) {
      console.error(`[Registry] 探测 ${id} 失败:`, (err as Error)?.message || err);
    }

    // 探测期间被取消 / 被新一轮取代：条目已由取消路径写好，不再改
    if (token !== this.probeRoundToken) return;
    const current = this.probeRoundItems.get(id);
    if (!current || current.phase === 'cancelled' || isTerminalProbePhase(current.phase)) return;

    const outcome = classifyProbeItemOutcome(status);
    if (outcome.phase === 'done') {
      this.probeRoundItems.set(id, {
        ...current,
        phase: 'done',
        finishedAt: Date.now(),
        nextRetryAt: null,
        retryable: false,
      });
      return;
    }

    const autoRetryable = isAutoRetryableProbeState(status?.probeState);
    const delay =
      autoRetryable && attempt < current.maxAttempts
        ? probeRetryDelayMs(attempt, this.probeRetryDelays)
        : null;
    if (delay !== null) {
      this.probeRoundItems.set(id, {
        ...current,
        phase: 'retry-wait',
        finishedAt: Date.now(),
        nextRetryAt: Date.now() + delay,
        reason: outcome.reason,
        retryable: true,
      });
      return;
    }

    this.probeRoundItems.set(id, {
      ...current,
      phase: 'failed',
      finishedAt: Date.now(),
      nextRetryAt: null,
      reason: outcome.reason,
      retryable: true,
    });
  }

  /**
   * 轮次收口：验收不变量 —— 轮次结束时每个条目都必须落在终态
   * （done / failed / cancelled），不允许停在 queued / running / retry-wait。
   * 非当前代次（被取消或被新一轮取代）直接返回，不能动新轮次的条目。
   */
  private finishProbeRound(token: number): void {
    if (token !== this.probeRoundToken) return;
    for (const [id, item] of this.probeRoundItems) {
      if (isTerminalProbePhase(item.phase)) continue;
      this.probeRoundItems.set(id, {
        ...item,
        phase: 'failed',
        finishedAt: Date.now(),
        nextRetryAt: null,
        reason: item.reason ?? 'unknown',
        retryable: true,
      });
    }
    if (this.probeRoundRunning) {
      this.probeRoundRunning = false;
      this.probeRoundFinishedAt = Date.now();
    }
    this.probedOnce = true;
  }

  /**
   * 探测全部 Agent（带并发上限）。
   * @param force 忽略 TTL 强制重探
   */
  async probeAll(force = false): Promise<AgentInfo[]> {
    this.probeAllRunning = true;
    try {
      await this.probeQueue([...this.providers.keys()], force);
    } finally {
      this.probeAllRunning = false;
    }
    return this.list();
  }

  /**
   * 只探测给定 Agent（启动时用户自定义名单走这里）。
   *
   * 不存在的 id 直接过滤：用户改过名册后旧偏好里可能残留，不能让整个
   * 启动探测崩掉。未选中的条目不会被标成「探测中」。
   */
  async probeSelected(ids: string[], force = false): Promise<AgentInfo[]> {
    const wanted = [...new Set(ids)].filter(id => this.providers.has(id));
    for (const id of wanted) this.probingIds.add(id);
    try {
      await this.probeQueue(wanted, force);
    } finally {
      for (const id of wanted) this.probingIds.delete(id);
    }
    return this.list();
  }

  /** 是否已经完成过至少一轮探测（否则名册里全是 unknown） */
  hasProbedOnce(): boolean {
    return this.probedOnce;
  }

  /** 当前是否有探测轮次 / 单探测在跑（供自动 canary 错峰，避免与探测抢 CPU/磁盘） */
  isProbeBusy(): boolean {
    return this.probeRoundRunning || this.probeAllRunning || this.inflight.size > 0;
  }

  /**
   * 该 Agent 是否已经返回过至少一次**真实探测结果**。
   *
   * 与 `AgentStatus.probedAt`（字符串）不是一回事：`unknownStatus()` 给未探测
   * 条目也填了时间戳，不能当「探过」的判据。这里的依据是 `probedAt` Map——
   * 只有 probeTask 的真实结果（含超时后的真实回包）写入过才为 true。
   *
   * 用途：canary 自动触发的门（2026-11-16 seg39 归因）——未探测过的 Agent
   * 不发真实 ping，否则 canary 会在探测窗口上再叠一层进程风暴 + send 路径
   * 的同步 PATH 重扫。
   */
  hasProbedResult(id: string): boolean {
    return this.probedAt.has(id);
  }

  /**
   * 由启动路径注入用户偏好。
   *
   * 必须在任何 `ensureProbedInBackground()` 之前调用（server/index.ts 的
   * listening 回调里就是这么排的），否则第一次名册请求会按默认全量探测跑。
   */
  configureStartupProbe(policy: {
    enabled: boolean;
    mode: StartupProbeMode;
    agentIds: string[];
  }): void {
    this.startupProbePolicy = {
      enabled: policy.enabled,
      mode: policy.mode,
      agentIds: [...new Set(policy.agentIds)].filter(id => this.providers.has(id)),
    };
  }

  /**
   * 若尚未探测过，就在后台起一轮。
   *
   * 这里是 GET /api/agents 的冷启动兜底，必须与 server/index.ts 的启动块
   * 读同一份用户策略 —— 否则用户关掉「启动自动探测」后，只要打开通讯录
   * 又被兜底探测一遍，开关就成了安慰剂。
   *
   * 为什么不 await：ACP 握手要 20 秒以上，把首次名册请求挂在那里，
   * 用户会看到一个长时间空白的通讯录。这里只负责「把探测启动起来」，
   * 前端轮询拿结果。
   */
  ensureProbedInBackground(): void {
    // 必须同时挡住「轮次已启动但还在 5s 启动延迟 / 条目间隙」的窗口：
    // 那时 inflight.size 可能为 0，若只看 inflight 就会每次名册请求都新开一轮
    // probeAll、把上一轮 token 作废重启（实测重启后刷出 46 轮空转轮次）。
    if (
      this.probedOnce ||
      this.probeRoundRunning ||
      this.probeAllRunning ||
      this.inflight.size > 0
    ) {
      return;
    }
    const policy = this.startupProbePolicy;
    if (!policy.enabled) return;
    if (policy.mode === 'selected') {
      if (!policy.agentIds.length) return;
      void this.probeSelected(policy.agentIds).catch(err =>
        console.error('[Registry] 后台所选探测失败:', (err as Error).message)
      );
      return;
    }
    void this.probeAll().catch(err =>
      console.error('[Registry] 后台探测失败:', (err as Error).message)
    );
  }

  /**
   * 确保指定 Agent 的状态是新鲜的（供群聊这类「必须先知道谁能用」的场景）。
   * 已新鲜的直接命中缓存，不会重复起进程。
   *
   * 带**总预算**：到点没探完就按「未知但可发」放行并返回 timedOut。
   * 群聊不应该因为某个成员冷启动慢（比如 SDK 的 initialize）把整轮挂住。
   */
  async ensureProbed(
    ids: string[],
    budgetMs = ENSURE_PROBED_BUDGET_MS
  ): Promise<{ timedOut: string[] }> {
    const targets = ids.filter(id => this.providers.has(id));
    if (!targets.length) return { timedOut: [] };
    // 全都新鲜：零等待
    if (!targets.some(id => !this.isFresh(id))) return { timedOut: [] };

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), budgetMs);
    });
    const done = Promise.all(
      targets.map(id => this.probeOne(id).then(() => null).catch(() => null))
    ).then(() => 'done' as const);

    const winner = await Promise.race([done, timeout]);
    if (timer) clearTimeout(timer);
    if (winner === 'done') return { timedOut: [] };

    const timedOut = targets.filter(id => !this.isFresh(id));
    for (const id of timedOut) {
      const prev = this.statuses.get(id);
      // 不写 probedAt：下一轮还会重试；这一轮只保证「能继续发」
      this.commitProbeStatus(
        id,
        {
          ...(prev ?? {}),
          availability: 'unknown',
          installed: prev?.installed ?? false,
          message:
            `成员状态检查超过 ${Math.round(budgetMs / 1000)} 秒，暂按未知处理（不影响发送）。` +
            (prev?.message ? `上一次结果：${prev.message}` : ''),
          probeState: 'timeout',
          probedAt: new Date().toISOString(),
        } as AgentStatus
      );
    }
    return { timedOut };
  }

  /**
   * P1：记录一次真实健康度检测（canary）的状态。
   *
   * 为什么独立成方法而不是让 canary.ts 直接改 statuses：与 recordError
   * 同一条纪律——状态缓存只能经注册表的写入口变更。checking 会被后续
   * 探测覆盖（探测是状态的本体），canary 完成时再写回来，可接受。
   */
  recordCanary(id: string, entry: CanaryState): void {
    const prev = this.statuses.get(id);
    if (!prev) return;
    this.statuses.set(id, { ...prev, lastCanary: entry });
  }

  /** 把运行时错误回写到状态里，让名册页能显示「上次为什么失败」 */
  recordError(id: string, message: string): void {
    const prev = this.statuses.get(id);
    if (!prev) return;
    // 运行期失败同样要可执行：401/403 → 重新登录，429 → 额度/限流，ENOENT → 未安装。
    const annotated = appendFailureAdvice(id, message);
    // P0：运行期失败是比探测更新的事实，归类进诊断契约（shared/diagnostics），
    // toAgentInfo 优先消费它。auth 的 missing/expired 细分靠上下文：探测说
    // ready 却收到 401 = 登录态失效；本来就 needs-auth = 压根没登录。
    const classified = classifyErrorMessage(message);
    // ACP 建会话超时：握手已通过，属于「部分受限」而不是来路不明的故障。
    const diagClass = isAcpSessionTimeout(message)
      ? 'degraded'
      : classified === 'auth_expired'
        ? authDiagnosticFor(prev.availability === 'ready')
        : classified;
    this.statuses.set(id, {
      ...prev,
      lastError: annotated,
      lastDiagnostic: {
        class: diagClass,
        at: new Date().toISOString(),
        detail: message.slice(0, 300),
        source: 'runtime',
      },
    });
  }

  /**
   * 把一次调用转成事件流（统一入口，供 /api/chat 使用）
   *
   * A115：`systemPrompt` 在这里过一次 `withUserIdentity()` —— 用户资料
   * （昵称）注入的**唯一**入口。选注册表而不是逐个适配器：适配器有五个
   * （sdk / http / acp / qoder-sdk / mock），漏一个就变成「有的 Agent
   * 认得我、有的不认得」，而这种不一致没有任何报错，只有用户会发现。
   *
   * A209：回答语言也在这里定（`answerLanguage`），但**不直接改 systemPrompt**：
   * SDK 在 systemPrompt 为空时会回落到自己的 DEFAULT_SYSTEM_PROMPT，注册表
   * 若凭空写进一句语言指令，就把那份默认提示顶掉了。所以决策在这里、
   * 拼接在适配器各自的提示词组装处（顺序仍保持「用户人设 → 项目记忆 → 语言」）。
   * 调用方显式传 `'auto'`（群聊编排的内部阶段）时不覆盖。
   */
  stream(id: string, ctx: SendContext): AsyncIterable<AgentEvent> | null {
    const provider = this.providers.get(id);
    if (!provider) return null;
    // 用前校验：每个会话第一次发消息时做一次（只读本地文件，不发网络请求）。
    // 失败会写回名册，界面上的绿点会在下一次刷新时撤回。
    this.validateCredentialOnce(id, provider, ctx.sessionId);
    const source = provider.send({
      ...ctx,
      systemPrompt: withUserIdentity(ctx.systemPrompt),
      answerLanguage: ctx.answerLanguage ?? loadAnswerLanguage(),
    });
    // C3 / 1.1c：全通道首字护栏（外层兜底）。只守首字前，超时交给 turn-runner
    // 的既有 catch/finish 发 error + run_end。OPC_REGISTRY_FIRST_TOKEN_GUARD=0
    // 可整体关闭（回退=去掉这一层）；阈值沿用 FirstTokenGuard 的 120s 默认值。
    if (process.env.OPC_REGISTRY_FIRST_TOKEN_GUARD === '0') return source;
    return withFirstTokenGuard(source);
  }

  /**
   * 会话级的「用前凭据校验」。
   *
   * 为什么放在注册表而不是每个适配器的 send()：
   *   - 适配器只管自己的探测，不知道「这是不是本会话第一条消息」；
   *   - 校验结果必须写回**注册表缓存**，否则名册上的绿点不会撤回；
   *   - 只对实现了 `refreshCredential` 的适配器生效（Codex / Claude / Kimi Code），
   *     WorkBuddy 等没有廉价校验接口的不参与，避免拖垮首字延迟。
   */
  private validateCredentialOnce(id: string, provider: AgentProvider, sessionId?: string): void {
    if (!sessionId || !provider.refreshCredential) return;
    if (this.credentialChecked.has(sessionId)) return;
    this.credentialChecked.add(sessionId);
    this.credentialCheckedOrder.push(sessionId);
    if (this.credentialCheckedOrder.length > 2000) {
      const oldest = this.credentialCheckedOrder.shift();
      if (oldest) this.credentialChecked.delete(oldest);
    }
    try {
      const refreshed = provider.refreshCredential();
      if (!refreshed) return;
      this.commitProbeStatus(id, refreshed);
      this.probedAt.set(id, Date.now());
    } catch (err) {
      // 校验是附加保护，失败不能挡住用户发消息
      console.error(`[Registry] ${id} 用前校验失败（忽略）:`, (err as Error).message);
    }
  }

  abort(id: string, sessionId: string): void {
    this.providers.get(id)?.abort(sessionId);
  }

  /**
   * 回收临时会话（canary 用完即弃）：优先走适配器的 closeSession（会关 ACP 会话
   * 并清理本地映射 / SDK 常驻槽位），未实现则回退 abort。不碰其它会话或连接。
   */
  closeSession(id: string, sessionId: string): void {
    const provider = this.providers.get(id);
    if (!provider) return;
    try {
      if (provider.closeSession) provider.closeSession(sessionId);
      else provider.abort(sessionId);
    } catch {
      try {
        provider.abort(sessionId);
      } catch {
        /* 已退出 */
      }
    }
  }

  /**
   * 预热某个 Agent 的常驻进程（目前只有 SDK 会话池实现）。
   *
   * 为什么放在注册表而不是直接拿 provider：调用方（HTTP 层）只认 agentId，
   * 不该知道哪个 Agent 背后是 SDK、哪个是子进程 CLI。
   */
  prewarm(id: string, ctx: SendContext): void {
    try {
      const fire = () => {
        try {
          this.providers.get(id)?.prewarm?.({
            ...ctx,
            systemPrompt: withUserIdentity(ctx.systemPrompt),
            answerLanguage: ctx.answerLanguage ?? loadAnswerLanguage(),
          });
        } catch (err) {
          console.error('[Registry] prewarm 失败（忽略）:', (err as Error).message);
        }
      };

      const availability = this.statuses.get(id)?.availability;
      if (availability === 'ready') {
        fire();
        return;
      }

      // 重启后的首次全量探测要几十秒（实测 15 个 Agent ≈48s），而用户往往
      // 在这个窗口里就已经点进会话了。旧实现此时读到的是 undefined/unknown，
      // 直接放弃预热 —— 等探测落定时预热窗口早过去了，首条消息只能冷启动。
      // 这里挂到进行中的探测上：探测结果若是 ready 立刻预热，否则照旧不预热
      // （未登录 / 未安装仍然不白起进程）。
      if (availability === undefined || availability === 'unknown') {
        const pending = this.inflight.get(id);
        if (pending) {
          void pending
            .then(status => {
              if (status.availability === 'ready') fire();
            })
            .catch(() => {
              /* 探测失败不预热，也不冒泡 */
            });
        }
      }
    } catch (err) {
      // 预热纯属优化：任何异常都不该冒到请求层
      console.error('[Registry] prewarm 失败（忽略）:', (err as Error).message);
    }
  }

  resolvePermission(
    id: string,
    requestId: string,
    decision: PermissionDecision
  ): boolean {
    return this.providers.get(id)?.resolvePermission?.(requestId, decision) ?? false;
  }

  /**
   * 不知道是哪个 Agent 发起的权限请求时，向所有 Provider 问一遍。
   *
   * 为什么需要：网页面只回传 `requestId`，不带 agent id。旧实现硬编码了
   * `['workbuddy', 'hermes']` 两个 id —— 用户自己接的供应商（自定义 sdk /
   * acp / cli 条目）弹出的审批卡点了「允许」永远没反应，因为那个循环根本
   * 没问过它。requestId 是全局唯一的 UUID，命中即返回；没命中返回 null。
   *
   * @returns 命中的 Agent id（供日志），未命中返回 null
   */
  resolvePermissionAnywhere(
    requestId: string,
    decision: PermissionDecision
  ): string | null {
    for (const [id, provider] of this.providers) {
      if (provider.resolvePermission?.(requestId, decision)) return id;
    }
    return null;
  }

  /** 按 id 反查定义（供需要 cli 规格等静态信息的场景） */
  definition(id: string) {
    return findDef(id);
  }

  /**
   * 这个 Agent 的工具事件是什么来源（A100）。
   *
   * ## 为什么按 Agent 而不是按事件
   *
   * 一个 Agent 的输出方式不会中途改变：走 SDK 的全程是原生事件，
   * 走 jsonl 的全程是结构化事件，只有纯文本的那 3 个全程是解析出来的。
   * 逐事件标注只是把同一个值抄一万遍。
   *
   * 判定逻辑本体在 `definitions.ts` 的 `eventSourceOf`（纯函数）——
   * 这里只是按 id 取定义。分开是为了让那套判定能被单测覆盖：
   * 若把逻辑写在注册表里，测一次就得把 16 个 Agent 的探测全跑一遍。
   */
  eventSourceOf(id: string): EventSource | undefined {
    return eventSourceOf(findDef(id));
  }

  /**
   * 进程退出时清理长驻子进程。
   *
   * 以前只认 AcpAdapter（那时候唯一会跨轮活着的就是 ACP 的 python 进程）。
   * A107 给 SDK 适配器加了常驻 CLI 会话池，同一个钩子必须覆盖到它 ——
   * 否则退出应用会在后台留下最多 3 个 node 进程。所以改成按可选方法调用，
   * 新适配器只要实现 dispose() 就自动被回收，不必回来改这里。
   */
  disposeAll(): void {
    for (const [, provider] of this.providers) {
      try {
        provider.dispose?.();
      } catch (err) {
        console.error('[Registry] dispose 失败:', (err as Error).message);
      }
    }
  }
}

/** 单例 */
export const registry = new AgentRegistry();
export { PROBE_TTL_MS };
