/**
 * ACP 适配器：接入实现了 Agent Client Protocol 的 Agent（目前是 Hermes）。
 *
 * ACP 是 stdio 上的换行分隔 JSON-RPC 2.0。实测确认的交互序列：
 *
 *   client → initialize      { protocolVersion, clientCapabilities, clientInfo }
 *   agent  ← { agentCapabilities, agentInfo, authMethods }
 *   client → session/new     { cwd, mcpServers }
 *   agent  ← { sessionId, models: { availableModels } }
 *   client → session/prompt  { sessionId, prompt: [{ type:'text', text }] }
 *   agent  ← session/update × N   （流式：agent_message_chunk / agent_thought_chunk /
 *                                   tool_call / tool_call_update / usage_update）
 *   agent  ← { stopReason, usage }
 *
 * 与 CLI 适配器的根本区别：CLI 是「一问一答起进程」，ACP 是「长驻进程 + 多会话」，
 * 所以这里维护一个常驻子进程和一张 sessionId 映射表。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { normalizeSessionCapabilities, type CapabilityDecl, type CapabilityInput } from '../../../shared/agent-capabilities.js';
import { injectionDeclFor } from '../../extensions/targets.js';
import { flavorFor, VANILLA, type AcpFlavor, type AcpModelMeta, type Json } from './acp-flavors.js';
import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AsyncQueue, linkAbort } from '../channel.js';
import {
  findExecutable,
  findExecutableSkippingDir,
  resolveAnyLaunchTarget,
  isUnresolvedShim,
  isIdeLauncher,
  expandPath,
  shortcutInstallRoot,
  killProcessTree,
  type LaunchTarget,
} from '../probe.js';
import type { AgentDefinition } from '../definitions.js';
import { kbMcpServerSpec, KB_MCP_SERVER_NAME } from '../../kb/tool.js';
import type {
  AgentDescriptor,
  AgentEvent,
  AgentProvider,
  AgentStatus,
  PermissionDecision,
  SendContext,
} from '../types.js';
import { decideAcpToolAccess } from '../toolPolicy.js';
// 「该 Agent 永久」的落库查询（2026-11-12 变体 A）：命中即在弹卡前自动放行
import { hasAgentGrant } from '../../permission-grants.js';
import { appendFailureAdvice, recoveryHintFor } from '../recovery.js';
import { withAnswerLanguage } from '../../answer-language.js';
import type { ScenarioTool } from '../../../shared/scenarios.js';
import {
  normalizePermissionOptions,
  behaviorOfKind,
  type PermissionOption,
} from '../../../shared/permissions.js';
import {
  findAcpModelConfigOption,
  findAcpModeConfigOption,
  parseAcpModelConfigOptions,
  parseModelRouteValue,
  parseRouteConfigOptions,
  pickAcpModeValue,
  pickAcpModelOptionValue,
  routeKey,
  routeLabel,
  routeToValue,
  type AcpConfigOptionLike,
  type ModelRoute,
} from '../../../shared/model-route.js';
import { applyModelRoute, resolveModelRoute } from '../../model-route-resolution.js';
import { modelRoutesForAgent } from '../../modelRoutes.js';
// 凭据闸的查询函数：设置页保存的 Key 已由 loadAgentCredentials() 注入 env，
// 与用户自己 export 的走同一条判据。不传这个函数 = 带凭据的路由恒被拒。
import { hasCredentialRef } from '../../credential-ref.js';
import { agentSpawnEnv } from '../../agent-credentials.js';

/**
 * 从 ACP 归一化后的选项里挑一个回给服务端。
 *
 * 为什么单独抽成纯函数：选择规则是这一段里最容易悄悄出错的地方 ——
 * 早先的实现在 allow 时「找不到 allow 就退回第一个选项」，而 ACP 的
 * 选项顺序由服务端决定，第一个很可能是 reject。用户点了允许，工具却被
 * 拒了，日志里看不出来。现在找不到就返回 null，调用方回 cancelled。
 */
export function selectAcpOption(
  options: readonly PermissionOption[],
  decision: { behavior: 'allow' | 'deny'; optionId?: string }
): PermissionOption | null {
  if (decision.optionId) {
    const exact = options.find(o => o.id === decision.optionId);
    if (exact) return exact;
  }
  const want = decision.behavior;
  return options.find(o => behaviorOfKind(o.kind) === want) ?? null;
}

interface AcpModelOption {
  modelId: string;
  name: string;
  description?: string;
  /**
   * 展示分组（ACP 的 provider 分组名）。
   *
   * 与 `ModelRoute.providerId` 同源，但用途不同：providerId 是路由归属，
   * group 只决定菜单里怎么分组。同源却分开存，是因为菜单不该因为
   * 「这条路由没有 provider」就把模型塞进「未分组」。
   */
  group?: string;
}

/** ACP 上报的模型条目只认 modelId；name 缺失时退回 id，不凭空编展示名。 */
function isAcpModelOption(value: unknown): value is AcpModelOption {
  return !!value && typeof value === 'object'
    && typeof (value as { modelId?: unknown }).modelId === 'string';
}

/** 把统一路由转成旧模型清单形状：modelId 用可逆编码，provider 不会在下发时丢。 */
export function acpModelOptionsFromRoutes(routes: readonly ModelRoute[]): AcpModelOption[] {
  return routes.map(route => ({
    modelId: routeToValue(route),
    name: routeLabel(route),
    ...(route.description ? { description: route.description } : {}),
    ...(route.providerId ? { group: route.providerId } : {}),
  }));
}

/**
 * 合并两种发现来源：ACP 的 `models.availableModels`（Hermes 原有路径）优先，
 * DSH 的 `configOptions[model]` 补充在后面。按 modelId 去重，不覆盖前者的名字。
 */
export function mergeAcpModelOptions(
  reported: unknown,
  routes: readonly ModelRoute[]
): AcpModelOption[] {
  const out: AcpModelOption[] = Array.isArray(reported)
    ? reported.filter(isAcpModelOption).map(item => ({
        modelId: item.modelId,
        name: typeof item.name === 'string' && item.name ? item.name : item.modelId,
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
        ...(typeof item.group === 'string' && item.group ? { group: item.group } : {}),
      }))
    : [];
  const seen = new Set(out.map(item => item.modelId));
  for (const item of acpModelOptionsFromRoutes(routes)) {
    if (seen.has(item.modelId)) continue;
    seen.add(item.modelId);
    out.push(item);
  }
  return out;
}

/** 一次 `session/new`（或 config_option_update）能提供的模型事实从哪来。 */
export type AcpModelCatalogSource =
  | 'configOptions'
  | 'availableModels'
  | 'mixed'
  | 'meta'
  | 'none';

/**
 * 一次模型抽取的完整结果。
 *
 * 为什么要比 `ModelRoute[]` 多带 configId / currentValue：
 * 切换模型最终要发 `session/set_config_option`，那个调用必须带**配置项 id**
 * 与目标值。只留 routes 的话，调用方还得回头再解析一遍原始报文 —— 那就是
 * 「同一份事实两种读法」，两边迟早不一致。
 */
export interface AcpModelCatalog {
  /** 展示条目（带 group）；顺序 = availableModels 优先，configOptions 补在后面 */
  models: AcpModelOption[];
  /** 统一路由；切换与归属校验都用这份 */
  routes: ModelRoute[];
  /** `session/set_config_option` 的 configId（实测 'model'）；只有 configOptions 路径才有 */
  configId?: string;
  /** ACP 报的当前选中值原文（可能是 JSON 字符串或数组，未归一化） */
  currentValue?: unknown;
  source: AcpModelCatalogSource;
}

/**
 * 从 `session/new` 返回（或 `config_option_update` 的等价形状）里抽模型事实。
 *
 * 三条来源，按优先级：
 *   1. `models.availableModels`（Hermes 原有路径）
 *   2. `configOptions[model]`（DSH 0.2.2-rc.5 实测；带 configId / currentValue）
 *   3. `flavor.extractModelsFromMeta`（非标准字段兜底，**只在 1、2 都空时才问**）
 *
 * 纯函数：不读全局、不碰实例状态、不发请求。这样闸门可以直接喂报文断言，
 * 不必起 ACP 进程。
 */
export function extractAcpModels(
  sessionResult: unknown,
  flavor?: AcpFlavor
): AcpModelCatalog {
  const res = (sessionResult && typeof sessionResult === 'object' ? sessionResult : {}) as Json;
  const configOptions = (res.configOptions ?? res.configurationOptions) as
    | readonly AcpConfigOptionLike[]
    | null
    | undefined;
  const modelOption = findAcpModelConfigOption(configOptions);
  const routes = modelOption ? parseRouteConfigOptions(modelOption.options) : [];

  const available = (res.models as { availableModels?: unknown } | undefined)?.availableModels;
  const reportedCount = Array.isArray(available) ? available.filter(isAcpModelOption).length : 0;

  let models = mergeAcpModelOptions(available, routes);
  let source: AcpModelCatalogSource =
    reportedCount > 0 && routes.length > 0
      ? 'mixed'
      : reportedCount > 0
        ? 'availableModels'
        : routes.length > 0
          ? 'configOptions'
          : 'none';

  // 兜底只在标准两路都空时才走：非标准字段是猜测，不能覆盖协议层已给的事实。
  if (models.length === 0 && flavor?.extractModelsFromMeta) {
    const meta = flavor.extractModelsFromMeta(res);
    const normalized: AcpModelOption[] = [];
    for (const item of Array.isArray(meta) ? meta : []) {
      const id = typeof item?.modelId === 'string' ? item.modelId.trim() : '';
      if (!id) continue;
      const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
      const group = item.group ?? item.providerId;
      normalized.push({
        modelId: id,
        name,
        ...(typeof item.description === 'string' && item.description
          ? { description: item.description }
          : {}),
        ...(typeof group === 'string' && group ? { group } : {}),
      });
    }
    if (normalized.length > 0) {
      models = normalized;
      source = 'meta';
    }
  }

  const configId = typeof modelOption?.id === 'string' && modelOption.id
    ? modelOption.id
    : modelOption ? 'model' : undefined;

  return {
    models,
    routes,
    ...(configId ? { configId } : {}),
    ...(modelOption && 'currentValue' in modelOption
      ? { currentValue: modelOption.currentValue }
      : {}),
    source,
  };
}

/**
 * 模型发现的**状态**，不是模型列表本身。
 *
 * 只描述「这份清单什么时候、从哪条 ACP 路径拿到的」，不改变模型选择权：
 * Hermes 即使上报几百条，也仍是 `modelSelection:'agent'` —— 它不接受可信的
 * 客户端切换，菜单不能因为「看得见」就变成假控件。
 *
 * `auth_required` 与 `empty` 必须分开：前者是「你还没登录，登录后就有」，
 * 后者是「登录了，但这家确实没报」。合成一个状态，用户会去查错方向。
 */
export type AcpModelDiscoveryState = 'not-yet' | 'ok' | 'empty' | 'error' | 'auth_required';
export type AcpModelDiscoverySource =
  | 'none'
  | 'availableModels'
  | 'configOptions'
  | 'mixed'
  | 'user-routes';

export interface AcpModelDiscoveryInfo {
  state: AcpModelDiscoveryState;
  source: AcpModelDiscoverySource;
  count: number;
  /** 真正从 ACP 拿到清单的时刻；0 = 还没拿到过 */
  probedAt: number;
  note?: string;
}

/** 把一次现场发现压成可展示的状态。纯函数，供闸门直接断言。 */
export function summarizeAcpModelDiscovery(input: {
  state?: AcpModelDiscoveryState;
  reportedModels: number;
  discoveredRoutes: number;
  modelCount: number;
  now?: number;
  note?: string;
}): AcpModelDiscoveryInfo {
  const reported = Number.isFinite(input.reportedModels) ? Math.max(0, input.reportedModels) : 0;
  const discovered = Number.isFinite(input.discoveredRoutes) ? Math.max(0, input.discoveredRoutes) : 0;
  const count = Number.isFinite(input.modelCount) ? Math.max(0, input.modelCount) : 0;
  const source: AcpModelDiscoverySource =
    reported > 0 && discovered > 0
      ? 'mixed'
      : reported > 0
        ? 'availableModels'
        : discovered > 0
          ? 'configOptions'
          : count > 0
            ? 'user-routes'
            : 'none';
  const state = input.state ?? (count > 0 ? 'ok' : 'empty');
  return {
    state,
    source,
    count,
    probedAt: input.now ?? Date.now(),
    ...(input.note ? { note: input.note } : {}),
  };
}

/**
 * ACP 错误对象 → 可读文案。
 *
 * 实现常把真因放进 `error.data.details`：Kimi 实测 -32603 的 message 只有
 * "Internal error"，details 才写明 `Model "..." is not configured in
 * config.toml.`。只留 message 等于把唯一可诊断的信息扔掉。
 */
export function formatAcpError(error: unknown): string {
  const e = (error ?? {}) as { message?: unknown; code?: unknown; data?: unknown };
  const code = typeof e.code === 'number' || typeof e.code === 'string' ? String(e.code) : '';
  const message = typeof e.message === 'string' && e.message ? e.message : '未知';
  let detail = '';
  const data = e.data;
  if (data && typeof data === 'object') {
    const d = data as Record<string, unknown>;
    for (const key of ['details', 'detail', 'message']) {
      const v = d[key];
      if (typeof v === 'string' && v.trim()) {
        detail = `（${v.trim().slice(0, 300)}）`;
        break;
      }
    }
  }
  return `ACP 错误 ${code}: ${message}${detail}`;
}

/**
 * 从 ACP `session/update` 里识别「上游错误 / 重试退避」通知（纯函数，闸门可直接测）。
 *
 * 背景：部分 ACP 实现遇到上游 503/限流时不发标准错误、而是发 retry/error 变体并
 * 内部退避重试，`session/prompt` 一直不返回 —— canary 只能干等到预算超时，最后
 * 得到一句「零产出」。本函数只认明确的 error/retry 信号，普通正文、工具调用、
 * 计划、usage 一律返回 null；是否透出由调用方按 `failFastSessions` 决定（普通
 * 聊天不因此打断厂商自身的重试）。
 */
export function extractAcpFailureNotice(update: Json): string | null {
  if (!update || typeof update !== 'object') return null;
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
  // 工具失败不是模型/凭据失败，不触发 canary 提前判死
  if (kind.startsWith('tool_call')) return null;

  const part =
    update.part && typeof update.part === 'object' && !Array.isArray(update.part)
      ? (update.part as Json)
      : update.content && typeof update.content === 'object' && !Array.isArray(update.content)
        ? (update.content as Json)
        : null;

  const kindIsFailure = /(^|\/|_)(error|retry|session_error|turn_error)$/i.test(kind) || kind === 'error' || kind === 'retry';
  const partIsFailure = !!part && (part.type === 'retry' || part.type === 'error');
  const topIsRetry = !kind && update.type === 'retry';
  const hasErrorField = update.error !== undefined && update.error !== null && update.error !== '';
  if (!kindIsFailure && !partIsFailure && !topIsRetry && !hasErrorField) return null;

  const isRetry = kind.toLowerCase().includes('retry') || part?.type === 'retry' || update.type === 'retry';
  const textOf = (v: unknown): string => {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (v && typeof v === 'object') {
      const o = v as Json;
      for (const key of ['message', 'detail', 'details', 'text']) {
        if (typeof o[key] === 'string' && (o[key] as string).trim()) return (o[key] as string).trim();
      }
    }
    return '';
  };
  const inner =
    textOf(update.error) ||
    textOf(part?.message) ||
    textOf(part) ||
    textOf(update.message) ||
    textOf(update);
  const suffix = inner ? `：${inner.slice(0, 300)}` : '';
  return isRetry ? `ACP 上游正在重试${suffix}` : `ACP 上游返回错误${suffix}`;
}

/**
 * 校验 `session/set_config_option` 的回包是否确认了目标值。
 *
 * 为什么必须校验：Hermes 的 `session/set_model` 对**任意** modelId（包括
 * `__nonsense_model__`）都返回 ok，既不校验也不生效。只凭「请求没抛错」就
 * 更新界面，等于画一个假控件 —— 用户以为切到了，实际什么都没变。
 *
 * 三档结果：
 *   - 回包带了这一项且 currentValue 不符 → `error`（真失败，必须回滚）
 *   - 回包带了这一项且值相同 → `confirmed: true`
 *   - 回包没带 configOptions / 没带这一项 → `confirmed: false` 但无 error
 *     （协议没给确认信息，不能把「不可判定」当成「失败」；DSH 当前就是
 *      按请求已送达处理的，这里不能把已有能力弄坏）
 */
export function verifyAcpConfigOptionResult(
  response: Json,
  configId: string,
  requested: unknown
): { confirmed: boolean; error?: string } {
  if (!response || typeof response !== 'object') return { confirmed: false };
  const options = (response.configOptions ?? response.configurationOptions) as
    | readonly AcpConfigOptionLike[]
    | null
    | undefined;
  if (!Array.isArray(options) || options.length === 0) return { confirmed: false };
  const updated = options.find(o =>
    !!o && (o.id === configId || o.category === configId)
  );
  if (!updated || !('currentValue' in updated)) return { confirmed: false };

  const same = configValueEquals(updated.currentValue, requested);
  if (same) return { confirmed: true };
  return {
    confirmed: false,
    error:
      `模型切换未被 Agent 确认：请求 ${configValueText(requested)}，` +
      `回报 ${configValueText(updated.currentValue)}`,
  };
}

/** 字符串形态的 JSON 先解成结构，ACP 实测同一份值两种写法都出现过。 */
function normalizeConfigValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== '[' && trimmed[0] !== '{')) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

/** 对象键序无关：递归排序后再序列化，否则 {a:1,b:2} 与 {b:2,a:1} 会假判不等。 */
function canonicalConfigValue(value: unknown): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v).sort()) {
        out[key] = sorted((v as Record<string, unknown>)[key]);
      }
      return out;
    }
    return v;
  };
  const normalized = sorted(normalizeConfigValue(value));
  // 带类型前缀：数字 42 不能和字符串 "42" 凑成等价。
  return `${typeof normalized}:${JSON.stringify(normalized) ?? String(normalized)}`;
}

function configValueEquals(a: unknown, b: unknown): boolean {
  return canonicalConfigValue(a) === canonicalConfigValue(b);
}

function configValueText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * ACP `config_option_update` 里的模型配置更新。
 *
 * 协议类型是「完整 configOptions 集合」；这里只挑 model 那一项，绝不把
 * `reasoning_effort` 之类当成模型。没有 model 项时返回空数组，由调用方
 * 忽略本次通知 —— 宁可不更新，也不能把已有清单清成 empty。
 */
export function parseAcpModelConfigUpdate(update: Json): ModelRoute[] {
  if (update.sessionUpdate !== 'config_option_update') return [];
  const raw = (update.configOptions ?? update.configurationOptions) as
    | readonly AcpConfigOptionLike[]
    | null
    | undefined;
  return parseAcpModelConfigOptions(raw);
}

/** ACP 现场发现 + 用户登记可能撞同一条路由；按 provider/model 去重，先发现的优先。 */
export function dedupeModelRoutes(routes: readonly ModelRoute[]): ModelRoute[] {
  const seen = new Set<string>();
  const out: ModelRoute[] = [];
  for (const route of routes) {
    const key = routeKey(route);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(route);
  }
  return out;
}

/** ACP 协议版本，实测 Hermes 接受 1 */
const PROTOCOL_VERSION = 1;
const INIT_TIMEOUT = 60_000;
/**
 * 单个 RPC 请求的默认超时：90 秒（产品默认值）。
 *
 * 为什么要短：实测事故里 hermes-acp 骑在用户常驻 gateway 上，session/new
 * 确定性挂起 —— 更长的默认会让「上百秒级无反馈卡顿」变成干等。90 秒让
 * 挂死变成可感知的快速失败；已有的超时自愈逻辑（杀树重建、重试一次）原样保留。
 *
 * 可用两种方式覆盖（闸门仍通过 options / `OPC_ACP_REQUEST_TIMEOUT_MS`
 * 注入 ~1.5s 测真超时路径，别让测试真等 90 秒）：
 *   1. 构造参数 `new AcpAdapter(def, { requestTimeoutMs: 1500 })`（优先）；
 *   2. 环境变量 `OPC_ACP_REQUEST_TIMEOUT_MS`（闸门 / 诊断用，不用改调用方）。
 * 非法值（非数字 / ≤0）一律回落默认 —— 配置错了不能把超时变成「永不超时」。
 */
const DEFAULT_REQUEST_TIMEOUT = 90 * 1000;
const REQUEST_TIMEOUT_ENV = 'OPC_ACP_REQUEST_TIMEOUT_MS';

/**
 * 临时探测会话的预算：20 秒。
 *
 * 探测只为读清单，慢就不该等 —— 设置页被一个挂死的 CLI 拖住，比「暂时没探到」
 * 更糟。这个值刻意比默认 RPC 超时（90s）短一个数量级。
 */
const PROBE_SESSION_TIMEOUT = 20_000;
/** 探测会话收尾（session/cancel）的预算：收不掉不影响已经拿到的清单。 */
const PROBE_CANCEL_TIMEOUT = 5_000;

/**
 * 探测时服务方要求先登录。
 *
 * 单独一类错误，因为处置完全不同：鉴权失败要引导用户去登录，
 * 其它失败要报「桥坏了/超时」。混成一句「获取模型失败」等于两种药方搅成废话。
 */
export class AcpAuthRequiredError extends Error {
  constructor(public readonly detail: string) {
    super(`需要先登录：${detail}`);
    this.name = 'AcpAuthRequiredError';
  }
}

/**
 * 超时自愈耗尽后的用户文案。
 *
 * 实测事故（3 次）：hermes-acp 骑在用户常驻的 Hermes gateway 上，gateway 在
 * session.create 路径确定性挂起（永不回复；默认 90 秒后超时）。适配器现在会在第一次超时后
 * 自动杀树重建并重试一次；第二次仍超时才报错 —— 文案必须短、可执行、不甩锅，
 * 并且诚实说明「已经自动重启过」，引导用户做唯一剩下的那步动作。
 */
/**
 * P5：整轮会话超时且重试耗尽的诚实文案。两处修正：
 *   1. **带阶段**（initialize / session/new / prompt）——用户与支持方分得清
 *      「桥坏了」还是「gateway 忙」；
 *   2. **不写死 Hermes**——适配器是通用的，gemini / opencode 切 ACP 后
 *      同一份文案必须说它们的名字。
 */
function sessionTimeoutExhausted(name: string, method: string): string {
  return (
    `${name} 会话无响应（${method} 阶段超时，其 gateway 可能已挂起）。` +
    `已自动重启连接并重试仍失败——请重启 ${name} 桌面端后重试。`
  );
}

/**
 * P5：session/new 的重试预算（次）。与 initialize 的 retryBudget 分开：
 * gateway 瞬时忙时，第二拍常能过——实测一次「Reconnecting」后恢复的案例，
 * 1 次重试不够，2 次覆盖绝大多数瞬态（最坏等待 = 3 × 90s 请求超时）。
 */
const SESSION_NEW_RETRY_BUDGET = 2;

export interface AcpAdapterOptions {
  /**
   * 单个 RPC 请求的超时毫秒数。缺省读环境变量 `OPC_ACP_REQUEST_TIMEOUT_MS`，
   * 再缺省 90 秒（产品默认值）。
   */
  requestTimeoutMs?: number;
  /** initialize 握手超时毫秒数。缺省 60s。 */
  initTimeoutMs?: number;
  /** C2：测试可注入自定义 flavor；产品走 flavorFor(id) 自动分派 */
  flavor?: AcpFlavor;
  /**
   * 拉起 ACP 进程时的工作目录（缺省 `process.cwd()`）。
   *
   * 有些 ACP 实现（mimo-code 实测）把「进程启动目录」当作服务根目录，`session/new`
   * 的 cwd 必须落在它之内，否则回 `directory_not_allowed`（OPC 侧看到的是
   * `-32603 Internal error`）。临时探测适配器用 `cwd = os.tmpdir()` 开探测会话，
   * 进程就必须以同一个目录启动。
   */
  spawnCwd?: string;
}

function resolveTimeoutMs(optionValue: number | undefined, fallback: number): number {
  if (typeof optionValue === 'number' && Number.isFinite(optionValue) && optionValue > 0) {
    return optionValue;
  }
  const raw = process.env[REQUEST_TIMEOUT_ENV];
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

/**
 * 请求超时专用错误。自愈逻辑靠 `instanceof` 区分「超时」（可自愈）与
 * 「进程退出 / 协议错误」（走各自的既有路径），不能靠解析错误字符串。
 */
export class AcpRequestTimeoutError extends Error {
  constructor(method: string) {
    super(`ACP 请求超时：${method}`);
    this.name = 'AcpRequestTimeoutError';
  }
}

/** C2：Json 与 flavor 类型统一从 acp-flavors.ts 出口，避免两处各写一份 */

/** 极简 JSON-RPC 2.0 stdio 客户端（换行分隔，非 LSP 的 Content-Length 分帧） */
interface PendingRequest {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

class JsonRpcStdio {
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private buf = '';
  private closed = false;

  /** 服务端主动发来的请求（需要回包，如 session/request_permission） */
  onRequest: ((msg: Json) => void) | null = null;
  /** 服务端主动发来的通知（如 session/update） */
  onNotification: ((msg: Json) => void) | null = null;
  onClose: ((code: number | null) => void) | null = null;
  /**
   * 进程 stderr 的尾部读取器（由适配器注入）。
   *
   * 为什么必须挂在请求层：进程死亡时，正在飞的请求是被**这里**拒绝的，
   * 而调用方拿到的那条 message 会一路显示给用户。不带上 stderr，用户就只
   * 看到「ACP 进程已退出（code=1）」——真因（如 Hermes 的 install state
   * 不可写、Python traceback）全被吞掉，支持方无从判断。
   */
  stderrTail: (() => string) | null = null;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.feed(chunk));
    child.on('close', code => {
      this.closed = true;
      const tail = this.stderrTail?.().trim() ?? '';
      const err = new Error(
        `ACP 进程已退出（code=${code}）${tail ? `：${tail.slice(-800)}` : ''}`
      );
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      this.onClose?.(code);
    });
  }

  private feed(chunk: string): void {
    this.buf += chunk;
    let idx: number;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg: Json;
      try {
        msg = JSON.parse(line) as Json;
      } catch {
        continue; // 非 JSON 行（个别库会把日志混进 stdout）
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: Json): void {
    // 响应包
    if (typeof msg.id === 'number' && ('result' in msg || 'error' in msg)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        p.reject(new Error(formatAcpError(msg.error)));
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    // 服务端 → 客户端的请求（有 id，需要回包）
    if (msg.method && msg.id !== undefined) {
      this.onRequest?.(msg);
      return;
    }
    // 通知（无 id）
    if (msg.method) this.onNotification?.(msg);
  }

  /** 定时器到点：有触顶标记就报 hard-cap 文案，否则报普通请求超时。 */
  private expire(id: number): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    p.reject(new AcpRequestTimeoutError(p.method));
  }

  /**
   * 发一条 RPC 并等回包。窗口 = timeoutMs（一次性，不续期）。
   *
   * P2 删除：原「活动续期 + 硬上限」在这里维护一个 renew 表，session/update
   * 到达就把窗口往后推，总时长封顶 30 分钟。那套机制已由新执行层的
   * RunSupervisor 接管（唯一活性判断，只按空闲，默认无总时长），见
   * `server/engine/supervisor.ts`。ACP 适配器只在 OPC_ENGINE 关闭时兜底。
   */
  request(method: string, params: Json, timeoutMs = DEFAULT_REQUEST_TIMEOUT): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('ACP 进程未运行'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.expire(id), timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Json): void {
    if (this.closed) return;
    this.write({ jsonrpc: '2.0', method, params });
  }

  respond(id: unknown, result: unknown): void {
    if (this.closed) return;
    this.write({ jsonrpc: '2.0', id, result });
  }

  respondError(id: unknown, code: number, message: string): void {
    if (this.closed) return;
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private write(obj: unknown): void {
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
    } catch {
      /* 进程已死，忽略 */
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

// ============= P2：定位与启动（适配器与新执行层端口共用同一套规则） =============
//
// 为什么抽成模块级函数而不是留在类里：新执行层的 AcpPort 必须用**同一套**
// 定位规则与启动参数（IDE 启动器守卫、垫片解析、DSH 的 {exeDir}、env 叠加
// 次序都在这里）。各写一份必然漂移，而漂移的表现是「端口能起、适配器起不来」
// 这种最难查的不一致。

/** 快捷方式反推的安装根（ZCode / DSH 这类安装目录自选的桌面应用）。 */
export function acpShortcutRoot(def: AgentDefinition): string | null {
  return (
    (def.shortcutNames ?? [])
      .map(name => shortcutInstallRoot(name))
      .find((r): r is string => Boolean(r)) ?? null
  );
}

/** engineCandidates 展开 `{root}` 后的文件完整路径（供「文件直接命中」兜底） */
export function acpEngineFiles(def: AgentDefinition): string[] {
  const root = acpShortcutRoot(def);
  return (def.engineCandidates ?? []).map(cand => {
    const filled = root && cand.includes('{root}') ? cand.replace('{root}', root) : cand;
    return path.resolve(expandPath(filled));
  });
}

/**
 * 定位 ACP 可执行文件。
 *
 * hermes：命令名 + extraPaths 就够（bin 目录固定）。
 * DSH：桌面版安装目录用户自选、exe 不在 PATH —— 与 CliAdapter 的
 * searchDirs 同构：extraPaths + engineCandidates 所在目录（{root} 由
 * 快捷方式反推），最后兜底逐个检查引擎候选文件本身。
 */
export function resolveAcpBin(def: AgentDefinition): string | null {
  const root = acpShortcutRoot(def);
  const dirs = (def.extraPaths ?? []).map(expandPath);
  for (const cand of def.engineCandidates ?? []) {
    const filled = root && cand.includes('{root}') ? cand.replace('{root}', root) : cand;
    dirs.push(path.dirname(expandPath(filled)));
  }
  const cmd = def.descriptor.command || 'hermes-acp';
  /* Copilot 特例：VS Code 的 `copilot-shim` 目录排在 PATH 前面时会给出一个
     「not found」占位启动器，跳过它去找真正的 npm 全局 `copilot`（见 probe.ts）。 */
  const hit =
    def.descriptor.id === 'copilot-cli'
      ? findExecutableSkippingDir(cmd, dirs, 'copilot-shim')
      : findExecutable(cmd, dirs);
  if (hit) return hit;
  for (const file of acpEngineFiles(def)) {
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* 候选不存在就试下一个 */
    }
  }
  return null;
}

export interface AcpSpawnSpec {
  binPath: string;
  target: LaunchTarget;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/**
 * 解析出「怎么起这个 ACP Agent」：可执行文件 → 启动目标 → 完整 argv/env。
 *
 * A119 的 IDE 启动器守卫必须在这里：ACP 是长连接，接错目标不会「报错」，
 * 而是拉起一个 IDE 窗口然后 stdin 永远等不到 initialize 应答（表现成握手超时）。
 */
export function acpSpawnSpec(def: AgentDefinition, model?: string | null): AcpSpawnSpec {
  const binPath = resolveAcpBin(def);
  if (!binPath) throw new Error(`未找到 ${def.descriptor.command}`);
  const target = resolveAnyLaunchTarget(binPath);
  // 具体原因优先：「垫片指向的文件不存在」比「无法解析垫片」可行动得多
  if (target.problem) throw new Error(target.problem);
  if (isUnresolvedShim(target, binPath)) {
    throw new Error('无法解析 ACP 启动垫片（不退回 shell 执行）');
  }
  if (isIdeLauncher(target)) {
    throw new Error(
      `${binPath} 是 IDE 的命令行入口，不是 ACP agent（它会拉起 IDE 窗口而不是走 stdio 协议）`
    );
  }
  // P4 预备：ACP 旗标（如 gemini 的 --acp）从定义表追加在启动垫片之后。
  // DSH：args 里可用 `{exeDir}` 引用已解析可执行文件所在目录 —— cli.js
  // 藏在 app.asar 内，路径随安装目录变，静态写死必漏。
  const exeDir = path.dirname(binPath);
  const acpArgs = (def.acp?.args ?? []).map(a => a.replace('{exeDir}', exeDir));
  // env 叠加次序：process.env → 启动垫片 env → 定义表 acp.env；
  // deleteEnv 最后剔除（DSH：NODE_OPTIONS 会干扰 exe-as-node 启动）。
  const env: NodeJS.ProcessEnv = agentSpawnEnv(def.descriptor.id, {
    ...(target.env ?? {}),
    ...(def.acp?.env ?? {}),
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  }, model);
  for (const key of def.acp?.deleteEnv ?? []) delete env[key];
  return { binPath, target, command: target.command, args: [...target.prefixArgs, ...acpArgs], env };
}

export class AcpAdapter implements AgentProvider {
  /**
   * C1：ACP 侧只把「已有实证」的项标 supported。
   * plan / usage / mode / subagent 在协议里有事件，但当前只进 raw 折叠，
   * 未结构化投影（C2），所以仍是 unknown —— 有事件 ≠ 宿主能控制。
   */
  getCapabilities() {
    const projected: CapabilityDecl = {
      state: 'supported',
      reason: 'ACP 原生事件已结构化为 capability 块（C2）',
      source: 'protocol',
    };
    const unknown: CapabilityDecl = {
      state: 'unknown',
      reason: 'ACP 协议未暴露会话级控制面，没有可验证证据',
      source: 'protocol',
    };
    const input: CapabilityInput = {
      steer: unknown,
      rollback: unknown,
      fork: unknown,
      subagent: projected,
      plan: projected,
      contextUsage: {
        state: 'supported',
        reason: 'usage_update 已投影为上下文占用（used/size），不是本轮消耗',
        source: 'protocol',
      },
      mode: projected,
      mcp: {
        state: 'supported',
        reason: 'session/new 已带 mcpServers（kb MCP 管线）',
        source: 'runtime',
      },
      injection: injectionDeclFor(this.descriptor.id),
    };
    return normalizeSessionCapabilities(input);
  }

  /** C2：每家 ACP 实现的怪癖隔离在 flavor 对象里，协议层不认厂商名 */
  private readonly flavor: AcpFlavor;

  readonly descriptor: AgentDescriptor;

  private readonly def: AgentDefinition;
  private status: AgentStatus | null = null;

  /** 常驻 ACP 进程 */
  private child: ChildProcessWithoutNullStreams | null = null;
  private rpc: JsonRpcStdio | null = null;
  private starting: Promise<JsonRpcStdio> | null = null;

  /** 本应用的会话 ID → ACP 的 sessionId */
  private acpSessions = new Map<string, string>();
  /**
   * 已选但还没下发成功的模型配置项：OPC sessionId → { configId, value }。
   *
   * 模型探测会创建临时 ACP 会话，探测完就 cancel；它不属于任何 OPC 会话，
   * 因此用户可能在正式 ACP 会话建立之前就选好了模型。这个 map 只记用户的
   * 明确选择，不伪造「已切换」：等 send() 真正拿到正式 acpSessionId，再把
   * 这份选择下发。连接被重置时 acpSessions 作废，但这里的内容要留着 ——
   * 进程重建后的第一个 ACP 会话仍应兑现用户刚才的选择。
   */
  private pendingModelOptions = new Map<string, { configId: string; value: unknown }>();
  /** ACP sessionId → 当前正在消费的事件队列 */
  private streams = new Map<string, AsyncQueue<AgentEvent>>();
  /**
   * ACP sessionId → 该轮对话的场景工具白名单。
   *
   * 权限请求是**服务端主动发来**的（`session/request_permission`），
   * 那时手里只有 acpSessionId，拿不到当初的 SendContext，
   * 所以必须在这里按会话存一份，否则白名单在 ACP 上无从判断。
   */
  private allowlists = new Map<string, ScenarioTool[] | undefined>();
  /** 要求上游错误立即透出的 ACP sessionId 集合（canary 等轻量检测会话专用） */
  private failFastSessions = new Set<string>();
  /** 待答复的权限请求：requestId → { rpcId, acpSessionId, options } */
  private pendingPerms = new Map<
    string,
    { rpcId: unknown; options: PermissionOption[] }
  >();
  private agentInfo: { name?: string; version?: string } | null = null;
  /** session/new 返回的模型清单，供前端选择（Hermes availableModels + DSH configOptions） */
  private models: AcpModelOption[] = [];
  /** 从 ACP configOptions 发现的统一路由，供后续 set_config_option / 路由校验使用 */
  private modelRoutes: ModelRoute[] = [];
  /**
   * 切换模型要用的配置项 id（ACP 实测是 `model`）。
   *
   * 只有走过 `configOptions[model]` 这条路径才会有值；Hermes 那种只报
   * `availableModels` 的 Agent 恒为 undefined —— 没有 configId 就意味着
   * 「本应用没有可信的切换通道」，界面据此保持只读，不画假下拉。
   */
  private modelConfigId: string | undefined;
  /** ACP 自己报的当前选中值原文（未归一化，可能是 JSON 字符串或数组） */
  private modelCurrentValue: unknown;
  /** 这份清单的现场发现状态；只描述来源/时刻，不改变模型选择权 */
  private modelDiscovery: AcpModelDiscoveryInfo = {
    state: 'not-yet',
    source: 'none',
    count: 0,
    probedAt: 0,
  };

  /**
   * B3：ACP `mode` 配置项（kimi 实测 `{id:'mode', category:'mode'}`）。
   *
   * 有它 = 这个 Agent 把权限模式做成了会话级配置项，我们可以按 OPC 的
   * permissionMode 下发；没有（hermes / DSH）= 一个参数都不发，不假装
   * 「模式已设置」。`currentValue` 用来避免每轮重复下发同一个值。
   */
  private modeConfig: AcpConfigOptionLike | null = null;
  /**
   * 会话 `model` 配置项原文（session/new 或 config_option_update 回来时记下）。
   *
   * 各家 ACP 的 configOption 取值方言不同：DSH 实测是 JSON 数组
   * `["provider","model"]`，Kimi 是斜杠串 `provider/model`（传 JSON 数组会被
   * Kimi 判成「不在 config.toml 里」回 -32603）。下发前按它列出的取值反查。
   */
  private modelConfigOption: AcpConfigOptionLike | null = null;
  /** 单个 RPC 请求的超时（可注入；默认 90 秒 = 产品默认值） */
  private readonly requestTimeoutMs: number;
  /** initialize 握手超时（可注入；默认 60s） */
  private readonly initTimeoutMs: number;
  /** 拉起进程的工作目录（缺省 process.cwd()；探测适配器传 os.tmpdir()） */
  private readonly spawnCwd: string | undefined;
  /**
   * 超时自愈的重试预算：硬编码 1 —— 第一次超时杀树重建再试一次，
   * 第二次仍超时就把诚实文案交给用户。
   *
   * 为什么不做成配置项：这个数字一旦可调，「无限重试把用户拖死」就会
   * 回来（旧实现没有自愈，挂死进程让每次重试都拖满一个默认超时窗口，
   * 现产品默认 90 秒）。预算锁死在适配器内部，闸门反向探针会临时改它
   * 来验证预算行为。
   */
  private retryBudget = 1;

  constructor(def: AgentDefinition, options: AcpAdapterOptions = {}) {
    this.def = def;
    this.descriptor = def.descriptor;
    this.flavor = options.flavor ?? flavorFor(def.descriptor.id);
    this.requestTimeoutMs = resolveTimeoutMs(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT);
    this.initTimeoutMs = resolveTimeoutMs(options.initTimeoutMs, INIT_TIMEOUT);
    this.spawnCwd = options.spawnCwd;
  }

  get availableModels() {
    return this.models;
  }

  /** 原始路由（含 providerId / 凭据引用），比 availableModels 的字符串更能表达来源 */
  get availableRoutes() {
    return this.modelRoutes;
  }

  /**
   * 切换模型的通道。`null` = 这个 Agent 没报过 `configOptions[model]`，
   * 也就是**本应用没有可信的切换通道** —— 界面应保持只读，而不是画个假下拉。
   */
  get modelSwitchConfig(): { configId: string; currentValue?: unknown } | null {
    if (!this.modelConfigId) return null;
    return { configId: this.modelConfigId, currentValue: this.modelCurrentValue };
  }

  /**
   * 这条路由在这台 ACP Agent 上该下发成什么值。
   *
   * 优先用对方 `configOptions[model].options` 里列出的真实取值（Kimi=斜杠串
   * `provider/model`、DSH=JSON 数组），列不出来才回退通用编码 `routeToValue`。
   * 路由层与适配器内部下发共用这一份判据，不能各写一套。
   */
  modelOptionValueFor(route: ModelRoute): string {
    return pickAcpModelOptionValue(this.modelConfigOption, route) ?? routeToValue(route);
  }

  /** 只读快照：调用方拿到的永远是副本，不能反向改适配器内部状态 */
  get modelDiscoveryInfo(): AcpModelDiscoveryInfo {
    return { ...this.modelDiscovery };
  }

  // ============= 进程管理 =============

  /**
   * 快捷方式反推的安装根（ZCode / DSH 这类安装目录自选的桌面应用）。
   * 没有 shortcutNames 或反推不到时返回 null。
   */
  /**
   * 定位 ACP 可执行文件（实现见模块级 `resolveAcpBin`，端口也要用同一套规则）。
   */
  private resolveBin(): string | null {
    return resolveAcpBin(this.def);
  }

  /** 启动 ACP 进程并完成 initialize（幂等；initialize 超时自愈：杀树重建后重试一次） */
  private ensureRpc(): Promise<JsonRpcStdio> {
    if (this.rpc && !this.rpc.isClosed) return Promise.resolve(this.rpc);
    if (this.starting) return this.starting;

    this.starting = this.startRpcWithRetry();

    // 失败后允许重试
    this.starting.catch(() => {
      this.starting = null;
      this.rpc = null;
    });

    return this.starting;
  }

  /**
   * 带自愈预算的启动：initialize 超时 → 杀树重建再试一次（预算 1）。
   *
   * 实测事故里 gateway 挂起同样会卡死 initialize（hermes-acp 起来后
   * 第一句握手就骑在 gateway 上），所以自愈必须覆盖这里，而不只是
   * session/new。第二次仍超时，报 SESSION_TIMEOUT_EXHAUSTED_MESSAGE。
   * 预算耗尽时的非超时错误（如进程秒退）原样上抛，走「进程退出」文案。
   */
  private async startRpcWithRetry(): Promise<JsonRpcStdio> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.startRpcOnce();
      } catch (err) {
        if (!(err instanceof AcpRequestTimeoutError)) throw err;
        if (attempt >= this.retryBudget) {
          throw attempt > 0
            ? new Error(sessionTimeoutExhausted(this.descriptor.name, 'initialize'))
            : err; // 预算为 0：没重建过，诚实报原始超时，不谎称「已重启」
        }
        console.error('[ACP] initialize 超时，自动重启连接并重试一次');
      }
    }
  }

  /** 单次「spawn + initialize」。失败时回收这次拉起的进程（超时挂死进程不回收 = 每次重试都再拖满超时）。 */
  private async startRpcOnce(): Promise<JsonRpcStdio> {
    // 定位与启动参数全部走模块级 acpSpawnSpec（新执行层的 AcpPort 用同一套）：
    // IDE 启动器守卫、垫片解析、{exeDir} 展开、env 叠加次序都只此一处。
    const spec = acpSpawnSpec(this.def);
    const child = spawn(spec.command, spec.args, {
      cwd: this.spawnCwd ?? process.cwd(),
      env: spec.env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    // stderr 是 Hermes 的日志通道，仅保留尾部用于报错。
    // 必须挂在 onClose 之前声明：onClose 的报错文案要引用它。
    let errTail = '';
    child.stderr?.on('data', (d: string) => {
      errTail += d;
      if (errTail.length > 4000) errTail = errTail.slice(-4000);
    });
    child.on('error', () => { /* 由 onClose 统一处理 */ });

    const rpc = new JsonRpcStdio(child);
    // 进程死亡时，在飞请求（initialize / session/new / prompt）的报错要带 stderr 尾部
    rpc.stderrTail = () => errTail;
    rpc.onNotification = msg => this.handleNotification(msg);
    rpc.onRequest = msg => this.handleServerRequest(msg);
    rpc.onClose = code => {
      // 只清理「还是当前连接」的进程：超时自愈会杀旧起新，旧进程的
      // close 事件迟到时绝不能把新连接打掉（否则重建被自己拆掉）。
      if (this.rpc !== rpc) return;
      this.rpc = null;
      this.child = null;
      this.starting = null;
      const tail = errTail.trim();
      // 进程死亡是异常结束，必须 fail 而不是 close：close 会把正在等的
      // 那轮当成「正常结束的空回复」（channel.ts 的 A108 注释）。
      // 退出码 + stderr 尾部一起给到，用户看到的不是静默空结束。
      const err = new Error(
        `ACP 进程已退出（code=${code}）${tail ? `：${tail.slice(-800)}` : ''}`
      );
      for (const [, q] of this.streams) q.fail(err);
      this.streams.clear();
      // 进程没了，会话映射与待答复的权限请求全部作废。
      // 留着它们，下次 send 会拿死 sessionId 去 prompt。
      this.acpSessions.clear();
      this.allowlists.clear();
      this.failFastSessions.clear();
      this.pendingPerms.clear();
    };

    try {
      const result = (await rpc.request(
        'initialize',
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: 'opc-agent', version: '0.1.0' },
        },
        this.initTimeoutMs
      )) as Json;

      this.agentInfo = (result.agentInfo as { name?: string; version?: string }) ?? null;
      this.rpc = rpc;
      return rpc;
    } catch (err) {
      // 握手失败：这次拉起的进程必须回收。旧实现只在 onClose 里清理，
      // 而「活着但挂死」的进程永远不会触发 onClose —— 于是它一直占着
      // this.child，下一次重试复用它，再拖满一个完整超时。
      this.rpc = null;
      this.child = null;
      killProcessTree(child.pid);
      throw err;
    }
  }

  /**
   * 超时自愈：杀整棵进程树 → 清空内部映射 → 重建连接。
   *
   * 「杀整棵树」用 taskkill /T（probe.ts 的 killProcessTree）：本机
   * hermes-acp 是 .EXE，它会再拉起 python 子进程 —— 只杀直接子进程会留
   * 下一棵挂死的进程树，继续占着 gateway 连接。
   *
   * 清空映射的口径与 dispose/onClose 一致：进程没了，acpSessions 里的
   * sessionId、正在消费的 streams、场景工具 allowlists、待答复的权限
   * 请求全部作废。留着它们，重建后 send 会拿死 sessionId 去 prompt。
   */
  private destroyConnection(): void {
    const child = this.child;
    this.rpc = null;
    this.child = null;
    this.starting = null;
    killProcessTree(child?.pid);
    // 其他会话还在这个进程上的在飞轮次：立刻告诉它们连接没了，
    // 而不是让它们各自等到自己的超时。
    for (const [, q] of this.streams) {
      q.fail(new Error('ACP 连接已重置（请求超时后自动重启进程），请重试'));
    }
    this.streams.clear();
    this.acpSessions.clear();
    this.allowlists.clear();
    this.failFastSessions.clear();
    this.pendingPerms.clear();
    // 清单本身先留着（菜单不能突然空掉），但必须说清它来自旧进程；
    // 下一次 session/new / config_option_update 会覆盖这条说明。
    if (this.modelDiscovery.state !== 'not-yet' && this.modelDiscovery.state !== 'error') {
      this.modelDiscovery = {
        ...this.modelDiscovery,
        note: 'ACP 进程已重建；清单将在下一次会话或配置更新时刷新',
      };
    }
  }

  /** 超时后的自动重建：旧连接作废 + 全新进程 + 重新 initialize。 */
  private async recoverRpc(): Promise<JsonRpcStdio> {
    this.destroyConnection();
    return await this.ensureRpc();
  }

  // ============= 服务端消息处理 =============

  private handleNotification(msg: Json): void {
    if (msg.method !== 'session/update') return;
    const params = msg.params as { sessionId?: string; update?: Json } | undefined;
    const sessionId = params?.sessionId;
    const update = params?.update;
    if (!sessionId || !update) return;

    // 模型发现先于队列归属检查：config_option_update 可能在两个 prompt
    // 之间到达，那时 streams 里没有队列，但这条通知仍然是对的模型事实。
    // 结构化消费只改内存清单；mapUpdate 下面照旧把原文送进 raw，一条不丢。
    this.applyModelConfigUpdate(update);

    const queue = this.streams.get(sessionId);
    if (!queue) return;

    // canary 等 failFast 会话：上游 error/retry 通知立即转成 error 事件提前收口，
    // 不陪厂商内部退避到 45s 后只得到一句「零产出」。普通会话保持原重试逻辑。
    if (this.failFastSessions.has(sessionId)) {
      const notice = extractAcpFailureNotice(update);
      if (notice) {
        queue.push({ type: 'error', message: notice });
        queue.close();
        return;
      }
    }

    const ev = mapUpdate(update, this.flavor);
    if (Array.isArray(ev)) ev.forEach(item => queue.push(item));
    else if (ev) queue.push(ev);
  }

  /**
   * 只消费 model 那一类 config_option_update。
   *
   * 刻意不覆盖用户当前选中的模型路由：选中值属于会话状态，这里只刷新
   * 「有哪些可选」。没有 model 项的更新一律忽略，避免厂商发半包时把菜单清空。
   */
  private applyModelConfigUpdate(update: Json): void {
    // 只认 config_option_update；其它 update 里即使带 configOptions 也不是「模型事实」。
    if (update.sessionUpdate !== 'config_option_update') return;
    /* B3：同一条 update 里也可能带 `mode` 项（kimi 实测三件套 model/thinking/mode）。
       先刷新权限模式的事实，再走模型分支 —— 模型没变时 mode 仍要跟上。 */
    const updateOptions = (update.configOptions ?? update.configurationOptions) as
      | readonly AcpConfigOptionLike[]
      | null
      | undefined;
    const modeOption = findAcpModeConfigOption(updateOptions);
    if (modeOption) this.modeConfig = modeOption;
    /* 模型配置项同样要跟着刷新：切模型后对方回的新 options 才是当前事实。 */
    const modelOption = findAcpModelConfigOption(updateOptions);
    if (modelOption) this.modelConfigOption = modelOption;
    const catalog = extractAcpModels(update, this.flavor);
    if (catalog.routes.length === 0) return;
    const routes = dedupeModelRoutes([
      ...catalog.routes,
      ...modelRoutesForAgent(this.descriptor.id),
    ]);
    const merged = mergeAcpModelOptions(undefined, routes);
    this.modelRoutes = routes;
    this.models = merged;
    this.rememberModelConfig(catalog);
    this.modelDiscovery = summarizeAcpModelDiscovery({
      reportedModels: 0,
      discoveredRoutes: catalog.routes.length,
      modelCount: merged.length,
      note: '来自 ACP config_option_update',
    });
  }

  /**
   * 记住切换模型所需的配置项 id 与当前值。
   *
   * 只在新报文真的带了 configOptions 时更新：厂商发半包（只带 availableModels）
   * 时不能把已知的 configId 清掉，否则下一次切换会退化成「不知道往哪写」。
   */
  private rememberModelConfig(catalog: AcpModelCatalog): void {
    if (catalog.configId) this.modelConfigId = catalog.configId;
    if ('currentValue' in catalog) this.modelCurrentValue = catalog.currentValue;
  }

  private handleServerRequest(msg: Json): void {
    const params = (msg.params ?? {}) as Json;

    if (msg.method === 'session/request_permission') {
      const acpSessionId = params.sessionId as string | undefined;
      const queue = acpSessionId ? this.streams.get(acpSessionId) : undefined;
      const toolCall = (params.toolCall ?? {}) as Json;
      // P4：选项先归一化再使用。认不出的 kind 直接丢，不按 allow/deny 猜；
      // 归一化结果既用于回包选择，也原样发给前端渲染。
      const options = normalizePermissionOptions(params.options);

      // ---- P4-5 工具白名单：不满足就直接回 reject，不再打扰用户 ----
      //
      // 用 toolCall.kind（协议语义枚举）而不是 title（人话标题）来分类，
      // 见 toolPolicy.ts 的 ACP_KIND_CATEGORY。
      const title = String(toolCall.title ?? toolCall.kind ?? 'tool');
      const gate = decideAcpToolAccess(
        acpSessionId ? this.allowlists.get(acpSessionId) : undefined,
        toolCall.kind as string | undefined,
        title
      );
      if (!gate.allowed) {
        const reject = selectAcpOption(options, { behavior: 'deny' });
        console.log(
          `[ACP] 工具被场景白名单拦截: ${title} (kind=${String(toolCall.kind ?? '未提供')})`
        );
        this.rpc?.respond(
          msg.id,
          reject
            ? { outcome: { outcome: 'selected', optionId: reject.id } }
            : { outcome: { outcome: 'cancelled' } }
        );
        return;
      }

      // ---- 2026-11-12 持久授权（「该 Agent 永久」）----
      // 白名单之后、弹卡之前：命中即按协议的**正常 allow 应答路径**回选
      // allow 档，不向客户端发 permission_request；轨迹里留一条叙述可审计。
      // 授权只能省「问用户」，省不掉前面的白名单 —— 上面那道闸没被挪动。
      // 没有 allow 档可回选时照旧弹卡：授权存在但协议回不去，绝不假装放行。
      if (hasAgentGrant(this.descriptor.id, title)) {
        const autoAllow = selectAcpOption(options, { behavior: 'allow' });
        if (autoAllow) {
          console.log(`[ACP] 持久授权命中，自动放行: ${this.descriptor.id} · ${title}`);
          if (queue) {
            queue.push({
              type: 'note',
              text: `权限：已授权范围自动放行（${this.descriptor.id} · ${title}）`,
              level: 'info',
            });
          }
          this.rpc?.respond(
            msg.id,
            { outcome: { outcome: 'selected', optionId: autoAllow.id } }
          );
          return;
        }
      }

      const requestId = randomUUID();
      this.pendingPerms.set(requestId, { rpcId: msg.id, options });

      if (queue) {
        queue.push({
          type: 'permission_request',
          requestId,
          toolUseId: toolCall.toolCallId as string | undefined,
          toolName: String(toolCall.title ?? toolCall.kind ?? 'tool'),
          input: (toolCall.rawInput ?? {}) as Record<string, unknown>,
          // 服务端一个选项都没给时保持缺省，UI 退回两按钮兜底
          ...(options.length ? { options } : {}),
        });
      } else {
        // 没有消费者就直接拒绝，避免 ACP 侧永久挂起
        this.rpc?.respond(msg.id, { outcome: { outcome: 'cancelled' } });
        this.pendingPerms.delete(requestId);
      }
      return;
    }

    // 我们声明了 fs / terminal 能力为 false，理论上不该收到这些请求；
    // 收到就明确回错，而不是静默挂起。
    if (msg.method === 'fs/read_text_file' || msg.method === 'fs/write_text_file') {
      this.rpc?.respondError(msg.id, -32601, '本客户端未启用文件系统能力');
      return;
    }
    if (msg.method === 'terminal/create' || String(msg.method).startsWith('terminal/')) {
      this.rpc?.respondError(msg.id, -32601, '本客户端未启用终端能力');
      return;
    }

    this.rpc?.respondError(msg.id, -32601, `未实现的方法：${msg.method}`);
  }

  // ============= 探测 =============

  async probe(): Promise<AgentStatus> {
    const now = new Date().toISOString();
    const binPath = this.resolveBin();

    if (!binPath) {
      this.status = {
        availability: 'not-installed',
        installed: false,
        message: `未找到 \`${this.def.descriptor.command}\`。怎么恢复：${
          this.def.descriptor.installHint ?? recoveryHintFor(this.descriptor.id)
        }`,
        probedAt: now,
      };
      return this.status;
    }

    // 真正跑一次 initialize —— 这是唯一能确证「ACP 进程可用」的方式。
    // 但 initialize 只证明「进程会说话」，它不验证凭据、也不验证
    // session/new 能不能建出会话 —— 实测事故里 gateway 挂死时 initialize
    // 一样能过，于是 probe 报「在线」而第一次发消息挂满默认 90 秒超时。
    // 为什么不在这里真跑一次 session/new 验证：会真的建出 ACP 会话
    // （泄漏），而 probe 只该问「活着吗」。所以把能力边界写进文案。
    try {
      await this.ensureRpc();
      this.status = {
        availability: 'ready',
        installed: true,
        binaryPath: binPath,
        version: this.agentInfo?.version,
        message: this.agentInfo?.version
          ? `ACP 握手成功（凭据未校验；会话创建未验证）：${this.agentInfo.name ?? 'agent'} v${this.agentInfo.version}`
          : 'ACP 握手成功（凭据未校验；会话创建未验证）',
        statusSummary: this.agentInfo?.version
          ? `ACP 握手成功：${this.agentInfo.name ?? 'agent'} v${this.agentInfo.version}`
          : 'ACP 握手成功',
        statusDetail: '凭据未校验；会话创建未验证',
        probedAt: now,
      };
    } catch (err) {
      this.status = {
        availability: 'needs-setup',
        installed: true,
        binaryPath: binPath,
        message: appendFailureAdvice(
          this.descriptor.id,
          `ACP 握手失败：${(err as Error).message}`
        ),
        probedAt: now,
      };
    }
    return this.status;
  }

  // ============= 调用 =============

  async *send(ctx: SendContext): AsyncIterable<AgentEvent> {
    const started = Date.now();

    let rpc: JsonRpcStdio;
    try {
      rpc = await this.ensureRpc();
    } catch (err) {
      yield { type: 'error', message: `无法连接 ACP Agent：${(err as Error).message}` };
      return;
    }

    // 取得（或新建）ACP 会话
    let acpSessionId = this.acpSessions.get(ctx.sessionId);
    const cwd = ctx.cwd || process.cwd();

    if (!acpSessionId) {
      // A176：ACP 的 stdio MCP 配置（env 必须是 [{name,value}] 数组）。
      // 会话 id 随进程环境注入，工具侧不接受调用方传 sessionId。
      const kbSpec = ctx.disableKbMcp ? null : kbMcpServerSpec(ctx.sessionId, this.descriptor.id);
      const mcpServers = kbSpec
        ? [
            {
              name: KB_MCP_SERVER_NAME,
              command: kbSpec.command,
              args: kbSpec.args,
              env: Object.entries(kbSpec.env).map(([name, value]) => ({ name, value })),
            },
          ]
        : [];

      // 超时自愈循环：第一次超时 → 杀整棵进程树 + 清映射 + 重建连接，再试一次
      //（预算 retryBudget=1，防死循环）。第二次仍超时才把诚实文案交给用户，
      // 并把这次重建出来、确认挂死的进程也收掉 —— 不留挂死进程给下次重试复用。
      // 旧实现超时只是 reject：挂死进程原样留着，下一次重试复用它再拖满
      // 一个默认超时窗口（现产品默认 90 秒）—— 用户干等一轮超时才得到
      // 一句死板报错，而且越试越糟。
      for (let attempt = 0; ; attempt++) {
        try {
          const res = (await rpc.request('session/new', { cwd, mcpServers }, this.requestTimeoutMs)) as Json;
          acpSessionId = res.sessionId as string;
          this.acpSessions.set(ctx.sessionId, acpSessionId);

          // Hermes 走 models.availableModels；DSH 0.2.2-rc.5 的 session/new
          // 把它放在 configOptions[model].options 的 provider 分组里（实测
          // models.availableModels 为空）。抽取统一交给 extractAcpModels，
          // 保证 session/new 与 config_option_update 两条路径读出同一种形状
          // （含 configId / currentValue，切换模型要用）。
          const catalog = extractAcpModels(res, this.flavor);
          const createdOptions = (res.configOptions ?? res.configurationOptions) as
            | readonly AcpConfigOptionLike[]
            | null
            | undefined;
          /* B3：会话级 `mode` 配置项（kimi 实测）。记住它，本轮就能按
             permissionMode 下发；没有这一项的 Agent 保持 null，什么都不发。 */
          this.modeConfig = findAcpModeConfigOption(createdOptions) ?? this.modeConfig;
          /* 模型配置项原文也记下：下发模型路由时要按对方列出的取值反查方言。 */
          this.modelConfigOption = findAcpModelConfigOption(createdOptions) ?? this.modelConfigOption;
          // 用户登记过的路由也属于这个 Agent；否则「设置里存好了」在菜单里
          // 等于不存在。现场发现的排在前面，同名时保留 ACP 原文的展示名。
          const routes = dedupeModelRoutes([
            ...catalog.routes,
            ...modelRoutesForAgent(this.descriptor.id),
          ]);
          if (routes.length > 0) this.modelRoutes = routes;
          this.models = mergeAcpModelOptions(catalog.models, routes);
          this.rememberModelConfig(catalog);
          this.modelDiscovery = summarizeAcpModelDiscovery({
            reportedModels: catalog.source === 'availableModels' || catalog.source === 'mixed'
              ? catalog.models.length
              : 0,
            discoveredRoutes: catalog.routes.length,
            modelCount: this.models.length,
            note: '来自 ACP session/new',
          });
          break;
        } catch (err) {
          this.modelDiscovery = {
            state: 'error',
            source: this.modelDiscovery.source,
            count: this.modelDiscovery.count,
            probedAt: Date.now(),
            note: '创建 ACP 会话失败；模型清单未更新',
          };
          const timeout = err instanceof AcpRequestTimeoutError;
          if (timeout && attempt < SESSION_NEW_RETRY_BUDGET) {
            console.error('[ACP] session/new 超时，自动重启连接（杀进程树）并重试');
            try {
              rpc = await this.recoverRpc();
            } catch (recoverErr) {
              yield {
                type: 'error',
                message: `无法连接 ACP Agent：${(recoverErr as Error).message}`,
              };
              return;
            }
            continue;
          }
          if (timeout && attempt > 0) {
            // 重试过的那次进程同样挂死：它上面不可能有别的会话（重建时
            // 映射已清空），收掉它，别把挂死状态留给下一次 send。
            this.destroyConnection();
            yield {
              type: 'error',
              message: sessionTimeoutExhausted(this.descriptor.name, 'session/new'),
            };
            return;
          }
          yield {
            type: 'error',
            message: `创建 ACP 会话失败：${(err as Error).message}`,
          };
          return;
        }
      }
    }

    /* pending 模型补发必须早于本轮任何真正执行：用户选的模型还没下发成功
       就让 Agent 开跑，等于这一轮偷偷用了旧模型。连接重建后 acpSessions
       已清空，但 pendingModelOptions 留着，这里补发到新的 acpSessionId。 */
    const pendingModelFailure = await this.flushPendingModel(ctx.sessionId, acpSessionId);
    if (pendingModelFailure) {
      yield { type: 'error', message: pendingModelFailure };
      return;
    }

    /* B3：权限模式下发。每轮都过一遍（用户可能中途改档），但只在值真的
       变了时才发请求；Agent 没列这个选项就一个字节都不发。

       为什么失败要中断本轮而不是静默继续：权限档是**安全承诺**。用户选了
       「只读」，我们却让它按默认档跑，等于给了一个假的保障 —— 这类「不报错
       的错」比直接报错严重得多（P4-5 的教训）。 */
    const modeFailure = await this.applyPermissionMode(rpc, acpSessionId, ctx.permissionMode);
    if (modeFailure) {
      yield { type: 'error', message: modeFailure };
      return;
    }

    // 模型路由：只有带 provider 的路由才需要显式下发。老会话里的裸模型名
    // 继续交给 ACP Agent 自己决定（Hermes 的既有行为不变）。
    // 归属闸在这里是硬要求：没在本次 session/new 里发现的路由宁可报错，
    // 也不能让 ACP 悄悄用默认模型回一句「成功」。
    const requestedRoute = parseModelRouteValue(ctx.model);
    if (requestedRoute?.providerId) {
      const resolved = resolveModelRoute(requestedRoute, {
        agentId: this.descriptor.id,
        availableRoutes: this.modelRoutes,
        supportedDialects: ['acp-config'],
        credentialAvailable: hasCredentialRef,
      });
      if (!resolved.ok) {
        yield { type: 'error', message: `模型路由未生效：${resolved.message}` };
        return;
      }
      const application = applyModelRoute(resolved.route, 'acp-config');
      // 编译期收窄：applyModelRoute 对 acp-config 只会返回第一种形状。
      // 真出现别的方言就是接线接错了，宁可报错也不把未知参数发给 ACP。
      if (application.dialect !== 'acp-config') {
        yield { type: 'error', message: `模型路由方言错误：${application.dialect}` };
        return;
      }
      try {
        /* 各家 configOption 的取值方言不同（DSH=JSON 数组、Kimi=斜杠串
           provider/model）：优先用对方 session/new 里列出的那个值，没列才
           回退通用编码。传错值 Kimi 会回 -32603。 */
        const optionValue = pickAcpModelOptionValue(this.modelConfigOption, resolved.route);
        await rpc.request(
          application.method,
          {
            sessionId: acpSessionId,
            ...application.params,
            ...(optionValue ? { value: optionValue } : {}),
          },
          this.requestTimeoutMs
        );
      } catch (err) {
        yield { type: 'error', message: `切换模型失败：${(err as Error).message}` };
        return;
      }
    }

    yield {
      type: 'init',
      sessionId: ctx.sessionId,
      model: ctx.model,
      resumeToken: acpSessionId,
      source: 'native',
    };

    const queue = new AsyncQueue<AgentEvent>();
    this.streams.set(acpSessionId, queue);
    this.allowlists.set(acpSessionId, ctx.allowedTools);
    if (ctx.failFastOnUpstreamError) this.failFastSessions.add(acpSessionId);

    const acpSession = acpSessionId;
    // ACP 的中止方式是发 session/cancel 通知（linkAbort 会处理「信号已中止」）
    const unlinkAbort = linkAbort(ctx.signal, () => {
      rpc.notify('session/cancel', { sessionId: acpSession });
      queue.close();
    });

    // prompt 的返回是「整轮结束」，流式内容走 session/update 通知
    rpc
      .request(
        'session/prompt',
        {
          sessionId: acpSessionId,
          prompt: [{ type: 'text', text: buildPrompt(ctx) }],
        },
        // P2：不再传活动续期窗口 —— 活性判断只由 RunSupervisor 做（只按空闲、
        // 默认无总时长）。这里的 requestTimeoutMs 只兜「静默无活动」这一种情况。
        this.requestTimeoutMs
      )
      .then(res => {
        const body = (res ?? {}) as Json;
        const usage = body.usage as Json | undefined;
        const stopReason = typeof body.stopReason === 'string' ? body.stopReason : '';
        if (this.failFastSessions.has(acpSessionId)) {
          const badStop =
            stopReason === 'refusal' || /error|fail/i.test(stopReason) || !!body.error;
          if (badStop) {
            const errText =
              typeof body.error === 'string'
                ? body.error
                : body.error
                  ? formatAcpError(body.error)
                  : `ACP 会话异常结束但未产出正文（stopReason=${stopReason || '未知'}）`;
            queue.push({ type: 'error', message: errText });
          }
        }
        queue.push({
          type: 'done',
          durationMs: Date.now() - started,
          // ACP 只给 token 数，不给钱 —— 放进 tokens，别塞进 cost
          tokens: typeof usage?.totalTokens === 'number' ? (usage.totalTokens as number) : undefined,
          ...(stopReason ? { stopReason } : {}),
        });
        queue.close();
      })
      .catch(err => {
        queue.push({ type: 'error', message: (err as Error).message });
        queue.push({ type: 'done', durationMs: Date.now() - started });
        queue.close();
      });

    try {
      for await (const ev of queue) yield ev;
    } finally {
      unlinkAbort();
      this.streams.delete(acpSessionId);
      this.allowlists.delete(acpSessionId);
      this.failFastSessions.delete(acpSessionId);
    }
  }

  abort(sessionId: string): void {
    const acpSessionId = this.acpSessions.get(sessionId);
    if (acpSessionId && this.rpc) {
      this.rpc.notify('session/cancel', { sessionId: acpSessionId });
      this.streams.get(acpSessionId)?.close();
    }
  }

  /**
   * 回收临时会话（canary）：cancel 当前轮 + best-effort `session/close` 让远端
   * 释放会话（含远端挂着的 MCP 子进程），再清本地队列/白名单/映射。
   * **不** destroyConnection：同一常驻 ACP 连接上可能还有用户的其它聊天在跑。
   */
  closeSession(sessionId: string): void {
    const acpSessionId = this.acpSessions.get(sessionId);
    const rpc = this.rpc;
    if (acpSessionId && rpc && !rpc.isClosed) {
      try {
        rpc.notify('session/cancel', { sessionId: acpSessionId });
      } catch {
        /* 进程已退出 */
      }
      try {
        void rpc
          .request('session/close', { sessionId: acpSessionId }, PROBE_CANCEL_TIMEOUT)
          .catch(() => undefined);
      } catch {
        /* 不支持 session/close 的实现忽略 */
      }
    }
    if (acpSessionId) {
      this.streams.get(acpSessionId)?.close();
      this.streams.delete(acpSessionId);
      this.allowlists.delete(acpSessionId);
      this.failFastSessions.delete(acpSessionId);
    }
    this.acpSessions.delete(sessionId);
  }

  resolvePermission(requestId: string, decision: PermissionDecision): boolean {
    const pending = this.pendingPerms.get(requestId);
    if (!pending || !this.rpc) return false;
    this.pendingPerms.delete(requestId);

    // 按 id 精确回选；没带 id 就按行为找第一档；找不到一律 cancelled。
    // 绝不能「退回第一个选项」—— 服务端给的顺序里第一个可能是 reject。
    const picked = selectAcpOption(pending.options, decision);
    this.rpc.respond(
      pending.rpcId,
      picked
        ? { outcome: { outcome: 'selected', optionId: picked.id } }
        : { outcome: { outcome: 'cancelled' } }
    );
    return true;
  }

  /**
   * 只为读模型清单开一个**临时会话**：cwd=系统临时目录、mcpServers=[]、20s 预算。
   *
   * 为什么允许这么做（此前一度否决）：设置页想显示「这个 Agent 现在能提供哪些
   * 模型」，而清单只在 `session/new` 的返回里。没有探测就只能等用户先聊一句 ——
   * 「打开设置看不到清单」本身就被当成缺陷报过。
   *
   * 沙箱约束是硬要求，不是建议：
   *   - `cwd = os.tmpdir()`：绝不把用户的工程目录交给一个只为读清单而起的会话；
   *   - `mcpServers: []`：不加载任何 MCP，探测不会触发工具、不会读写用户数据；
   *   - 独立预算（默认 20s）：探测慢不该拖住设置页，超时就当没探到；
   *   - 读完 `session/cancel`：临时会话不进 `acpSessions` 映射，不属于任何 OPC 会话。
   *
   * 返回的是抽取结果（含 configId / currentValue）；鉴权失败抛
   * `AcpAuthRequiredError`，由调用方转成 `auth_required` 状态 —— 不能静默空数组，
   * 那会让用户以为「这个 Agent 真的没有模型」。
   */
  async probeModels(options: { timeoutMs?: number } = {}): Promise<AcpModelCatalog> {
    const timeoutMs = resolveTimeoutMs(options.timeoutMs, PROBE_SESSION_TIMEOUT);
    let rpc: JsonRpcStdio;
    let res: Json;
    try {
      rpc = await this.ensureRpc();
      res = (await rpc.request(
        'session/new',
        { cwd: os.tmpdir(), mcpServers: [] },
        timeoutMs
      )) as Json;
    } catch (err) {
      const message = (err as Error)?.message ?? '';
      if (this.flavor.requiresSignIn?.(message)) {
        throw new AcpAuthRequiredError(message);
      }
      throw err;
    }

    const catalog = extractAcpModels(res, this.flavor);
    const sessionId = typeof res.sessionId === 'string' ? res.sessionId : '';
    if (sessionId) {
      // 用完即弃：cancel 失败不影响已经拿到的清单，也不该让探测整体失败。
      try {
        await rpc.request('session/cancel', { sessionId }, PROBE_CANCEL_TIMEOUT);
      } catch {
        /* 临时会话收不掉时交给进程空闲回收，不向上抛 */
      }
    }
    return catalog;
  }

  /**
   * 把一次**外部**探测的结论写回适配器。
   *
   * 探测可能是用临时会话做的（那个临时实例读完就 dispose 了），但结论属于
   * 这个 Agent：清单、configId、发现状态都该记在常驻实例上，否则设置页刚
   * 探完、聊天菜单还是空的。
   *
   * 用户登记过的路由照旧合并进来 —— 现场发现不该把用户配置挤掉。
   */
  applyProbedCatalog(
    catalog: AcpModelCatalog,
    state: AcpModelDiscoveryState,
    note?: string
  ): void {
    const routes = dedupeModelRoutes([
      ...catalog.routes,
      ...modelRoutesForAgent(this.descriptor.id),
    ]);
    if (routes.length > 0) this.modelRoutes = routes;
    this.models = mergeAcpModelOptions(catalog.models, routes);
    this.rememberModelConfig(catalog);
    this.modelDiscovery = summarizeAcpModelDiscovery({
      state,
      reportedModels:
        catalog.source === 'availableModels' || catalog.source === 'mixed'
          ? catalog.models.length
          : 0,
      discoveredRoutes: catalog.routes.length,
      modelCount: this.models.length,
      ...(note ? { note } : {}),
    });
  }

  /**
   * 切换模型配置项；正式 ACP 会话还没建立时先记成 pending。
   *
   * 只接受当前适配器自己发现过的 configId —— 调用方拿不到别人的 configId
   * 来乱写（配置 id 是会话级事实，不是全局常量）。
   *
   * `pending` 不是「成功」的同义词：它只表示用户选择已经被可靠接住，等
   * send() 建好正式 ACP 会话后会真下发。若那次下发失败，本轮会明确报错，
   * 绝不继续按旧模型跑还假装用户选的模型已经生效。
   */
  async setModelOption(
    sessionId: string,
    configId: string,
    value: unknown
  ): Promise<'applied' | 'pending'> {
    const cfg = this.modelSwitchConfig;
    if (!cfg) {
      throw new Error('这个 Agent 没有可切换的模型配置项（只上报了 availableModels）');
    }
    if (cfg.configId !== configId) {
      throw new Error(`模型配置项不匹配：当前是 ${cfg.configId}，收到 ${configId}`);
    }

    const acpSessionId = this.acpSessions.get(sessionId);
    if (!acpSessionId) {
      this.pendingModelOptions.set(sessionId, { configId, value });
      return 'pending';
    }

    await this.applyModelConfigValue(acpSessionId, configId, value);
    // 会话已存在时不存在 pending；仍删一次，避免历史残留的旧选择留到下一轮。
    this.pendingModelOptions.delete(sessionId);
    return 'applied';
  }

  /**
   * 正式 ACP 会话建立后兑现 pending 模型。
   *
   * 失败时返回可直接展示的原因，但**保留** pending：用户选过一次不该因为
   * 一次 RPC 抖动就静默丢掉；下次 send 还会再试，直到成功或被新选择覆盖。
   */
  private async flushPendingModel(
    sessionId: string,
    acpSessionId: string
  ): Promise<string | null> {
    const pending = this.pendingModelOptions.get(sessionId);
    if (!pending) return null;

    const cfg = this.modelSwitchConfig;
    if (!cfg) {
      return '待生效模型暂时无法下发：这个 Agent 没有报告可切换的模型配置项';
    }
    if (cfg.configId !== pending.configId) {
      // 进程重建后 configId 变了：旧的 pending 已经没有可靠目标，不能拿新
      // configId 硬套旧值（那正是「看起来切了、其实写错地方」的假成功）。
      this.pendingModelOptions.delete(sessionId);
      return `待生效模型已失效：配置项从 ${pending.configId} 变成 ${cfg.configId}，请重新选择模型`;
    }

    try {
      /* 记 pending 时还没有正式会话，那时算出来的值只能是通用编码（JSON 数组）；
         现在 session/new 已经回来了，按对方列出的取值重新映射一次再发
         （Kimi 认斜杠串、DSH 认 JSON 数组）。 */
      const pendingRoute = parseModelRouteValue(pending.value);
      const value = pendingRoute ? this.modelOptionValueFor(pendingRoute) : pending.value;
      await this.applyModelConfigValue(acpSessionId, pending.configId, value);
    } catch (err) {
      return `待生效模型下发失败：${(err as Error).message}`;
    }
    this.pendingModelOptions.delete(sessionId);
    return null;
  }

  /**
   * 真正下发一次 `session/set_config_option`，并走回包校验与清单更新。
   *
   * 独立出来是为了让「用户当场切换」和「会话建立后补发」共用同一条成功
   * 判据 —— 两条路径若各写一遍，迟早一边认为成功、一边认为失败。
   */
  private async applyModelConfigValue(
    acpSessionId: string,
    configId: string,
    value: unknown
  ): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || rpc.isClosed) {
      throw new Error('ACP 连接已断开；重试即可，模型选择没有被改掉');
    }

    const response = (await rpc.request(
      'session/set_config_option',
      { sessionId: acpSessionId, configId, value },
      this.requestTimeoutMs
    )) as Json;
    const verdict = verifyAcpConfigOptionResult(response, configId, value);
    if (verdict.error) throw new Error(verdict.error);

    this.modelCurrentValue = value;
    const options = (response.configOptions ?? response.configurationOptions) as
      | readonly AcpConfigOptionLike[]
      | null
      | undefined;
    if (Array.isArray(options) && options.length > 0) {
      this.applyModelConfigUpdate({
        sessionUpdate: 'config_option_update',
        configOptions: options,
      });
    }
  }

  /**
   * B3：把 OPC 的权限档下发到 ACP 的 `mode` 配置项。
   *
   * 三个「不发」条件，都是刻意的：
   *   1. Agent 没在 configOptions 里列 `mode`（hermes / DSH）—— 它没有这个
   *      概念，发了只会报错或空转；
   *   2. `pickAcpModeValue` 找不到语义对齐的取值 —— 绝不发明一个「看起来像」
   *      的字符串，那会得到一个点不动或点了被忽略的假控件；
   *   3. 当前值已经等于目标值 —— 每轮重复下发没有意义，还会多一次 RTT。
   *
   * 回包判定复用 `verifyAcpConfigOptionResult`：值不符要报错，没带确认信息
   * 不算失败（协议允许 Agent 只回 ok）。
   */
  private async applyPermissionMode(
    rpc: JsonRpcStdio,
    acpSessionId: string,
    permissionMode: string | null | undefined
  ): Promise<string | null> {
    const desired = pickAcpModeValue(this.modeConfig, permissionMode);
    if (!desired) return null;
    const configId = String(this.modeConfig?.id ?? 'mode');
    if (String(this.modeConfig?.currentValue ?? '') === desired) return null;
    const response = (await rpc.request(
      'session/set_config_option',
      { sessionId: acpSessionId, configId, value: desired },
      this.requestTimeoutMs
    )) as Json;
    const verdict = verifyAcpConfigOptionResult(response, configId, desired);
    if (verdict.error) return `切换权限模式失败：${verdict.error}`;
    this.modeConfig = { ...(this.modeConfig ?? {}), currentValue: desired };
    return null;
  }

  /** 进程退出时清理，供 registry 在服务关闭时调用 */
  dispose(): void {
    const rpc = this.rpc;
    if (rpc && !rpc.isClosed) rpc.notify('session/cancel', {});
    // 复用自愈的清理口：taskkill /T 杀整棵树（hermes-acp 的 python 子进程
    // 一并回收，不留残留），映射清空口径与自愈 / onClose 一致。
    this.destroyConnection();
  }
}

/** 探测失败/未探测时的空结果：形状完整，调用方不必再判 null。 */
const EMPTY_MODEL_CATALOG: AcpModelCatalog = { models: [], routes: [], source: 'none' };

/** 把 flavor 钩子给的裸元信息归一成 catalog（routes 用同一套解析，保证形状一致）。 */
function catalogFromMeta(metas: readonly AcpModelMeta[]): AcpModelCatalog {
  const models: AcpModelOption[] = [];
  const routes: ModelRoute[] = [];
  const seen = new Set<string>();
  for (const meta of metas) {
    const id = typeof meta?.modelId === 'string' ? meta.modelId.trim() : '';
    if (!id) continue;
    const providerId = meta.providerId ?? meta.group;
    const key = providerId ? `${providerId}/${id}` : id;
    if (seen.has(key)) continue;
    seen.add(key);
    models.push({
      modelId: providerId ? JSON.stringify([providerId, id]) : id,
      name: meta.name?.trim() || id,
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.group ?? providerId ? { group: (meta.group ?? providerId) as string } : {}),
    });
    routes.push({
      modelId: id,
      ...(providerId ? { providerId } : {}),
      origin: 'official',
      source: 'session-config',
      ...(meta.name?.trim() ? { displayName: meta.name.trim() } : {}),
      ...(meta.description ? { description: meta.description } : {}),
    });
  }
  return {
    models,
    routes,
    ...(models.length > 0 ? { source: 'meta' as const } : { source: 'none' as const }),
  };
}

/** 一次探测的结论：清单 + 该显示成什么状态。 */
export interface AcpProbeResult {
  catalog: AcpModelCatalog;
  state: AcpModelDiscoveryState;
  note?: string;
}

/**
 * 探测一个 ACP Agent 的模型清单，三条路按成本从低到高：
 *
 *   1. `flavor.probeModelsViaCli` —— 最便宜，不产生会话（拿不到就降级）
 *   2. 已有常驻适配器 —— 复用它的进程，只多开一个临时会话
 *   3. 新建临时适配器 —— 只为这一次探测 spawn，读完立刻 dispose
 *
 * 第 3 条是最后手段：它要付一次进程启动的代价，所以放在最后。`flavor`
 * 显式声明 `supportsEphemeralProbeSession: false` 时**不会**走到这一步 ——
 * 有副作用的 Agent 宁可报「未探测」，也不硬闯。
 *
 * 鉴权失败一律转成 `auth_required`，不返回空数组：空数组在界面上等于
 * 「这个 Agent 没有模型」，而真相是「你还没登录」。
 */
export async function probeAcpModels(
  def: AgentDefinition,
  opts: {
    flavor?: AcpFlavor;
    /** 已有的常驻适配器；传了就先复用它，省一次 spawn */
    resident?: AcpAdapter | null;
    timeoutMs?: number;
    /** flavor 的 CLI 钩子要用的可执行文件路径 */
    executable?: string | null;
  } = {}
): Promise<AcpProbeResult> {
  const flavor = opts.flavor ?? flavorFor(def.descriptor.id);
  const timeoutMs = resolveTimeoutMs(opts.timeoutMs, PROBE_SESSION_TIMEOUT);

  const authResult = (err: AcpAuthRequiredError): AcpProbeResult => ({
    catalog: EMPTY_MODEL_CATALOG,
    state: 'auth_required',
    note: err.detail || '这个 Agent 还没登录',
  });

  const fromCatalog = (catalog: AcpModelCatalog, note: string): AcpProbeResult => ({
    catalog,
    state: catalog.models.length > 0 ? 'ok' : 'empty',
    ...(catalog.models.length > 0 ? { note } : {}),
  });

  // 1) CLI 枚举：不产生会话，最便宜
  if (flavor.probeModelsViaCli) {
    try {
      const metas = await flavor.probeModelsViaCli({
        agentId: def.descriptor.id,
        executable: opts.executable ?? null,
        timeoutMs,
      });
      if (metas && metas.length > 0) {
        return fromCatalog(catalogFromMeta(metas), '来自 CLI 枚举');
      }
    } catch (err) {
      // CLI 这条路失败不算探测失败：降级到会话探测，由它给出最终结论。
      if (err instanceof AcpAuthRequiredError) return authResult(err);
    }
  }

  // 2) 复用常驻会话
  if (opts.resident) {
    try {
      return fromCatalog(await opts.resident.probeModels({ timeoutMs }), '来自常驻 ACP 会话');
    } catch (err) {
      if (err instanceof AcpAuthRequiredError) return authResult(err);
      // 常驻会话坏了 → 降级到临时会话，别把「常驻会话坏了」当成「探测失败」。
    }
  }

  // 3) 临时会话（有副作用的 flavor 不许走这条）
  if (flavor.supportsEphemeralProbeSession === false) {
    return {
      catalog: EMPTY_MODEL_CATALOG,
      state: 'not-yet',
      note: '这个 Agent 不支持临时探测会话；等它自己上报模型清单',
    };
  }

  // 探测会话 cwd 固定 os.tmpdir()；进程也以同一目录启动，否则把启动目录当服务根的
  // ACP 实现（mimo-code 实测）会拒掉 session/new（directory_not_allowed → -32603），
  // 模型菜单永远是空的。常驻适配器（第 2 步）进程根是 OPC 自身目录，对这类实现必然
  // 探测失败并落到这里，所以这条 spawnCwd 是它们的唯一可用路径。
  const temp = new AcpAdapter(def, { flavor, requestTimeoutMs: timeoutMs, spawnCwd: os.tmpdir() });
  try {
    return fromCatalog(await temp.probeModels({ timeoutMs }), '来自临时探测会话');
  } catch (err) {
    if (err instanceof AcpAuthRequiredError) return authResult(err);
    return {
      catalog: EMPTY_MODEL_CATALOG,
      state: 'error',
      note: (err as Error)?.message || '临时探测会话失败',
    };
  } finally {
    // 探测进程用完即弃：不留常驻进程，也不进 acpSessions 映射。
    temp.dispose();
  }
}

// ============= 协议 → 统一事件 映射 =============
/**
 * 把 ACP 的 session/update 映射成统一事件；返回 null 表示无需呈现
 *（空 chunk 这类「确实没内容」的情况，与「不认识」是两件事）。
 *
 * 导出是为了能直接断言「未知 update 走 raw 而不是被丢掉」（scripts/verify-a111）。
 */
export function mapUpdate(update: Json, flavor: AcpFlavor = VANILLA): AgentEvent | AgentEvent[] | null {
  const normalized = flavor.normalizeSessionUpdate?.(update) ?? update;
  const kind = normalized.sessionUpdate as string | undefined;

  switch (kind) {
    case 'agent_message_chunk': {
      const text = extractText(update.content);
      return text ? { type: 'text', content: text } : null;
    }
    case 'agent_thought_chunk': {
      const text = extractText(update.content);
      return text ? { type: 'thinking', content: text } : null;
    }
    case 'tool_call': {
      return {
        type: 'tool',
        id: String(update.toolCallId ?? randomUUID()),
        name: String(update.title ?? update.kind ?? 'tool'),
        input: (update.rawInput ?? {}) as Record<string, unknown>,
      };
    }
    case 'tool_call_update': {
      const status = String(update.status ?? '');
      if (status !== 'completed' && status !== 'failed') return null;
      const events: AgentEvent[] = [{
        type: 'tool_result',
        toolId: String(update.toolCallId ?? ''),
        content: stringifyToolOutput(update),
        isError: status === 'failed',
      }];
      if (status === 'completed' && Array.isArray(update.content)) {
        for (const [index, item] of update.content.entries()) {
          if (!item || typeof item !== 'object') continue;
          const content = item as Json;
          if (content.type === 'resource_link' && typeof content.uri === 'string') {
            events.push({
              type: 'artifact',
              id: `acp-resource-${String(update.toolCallId ?? 'tool')}-${index}`,
              name: String(content.name ?? `资源 ${index + 1}`),
              mediaType: String(content.mimeType ?? 'application/octet-stream'),
              uri: content.uri,
              ...(typeof content.description === 'string' ? { description: content.description } : {}),
            });
          }
          if (content.type === 'image' && typeof content.data === 'string') {
            const mimeType = typeof content.mimeType === 'string' ? content.mimeType : 'image/png';
            events.push({
              type: 'artifact',
              id: `acp-image-${String(update.toolCallId ?? 'tool')}-${index}`,
              name: `图像产物 ${index + 1}`,
              mediaType: mimeType,
              data: { encoding: 'base64', content: content.data },
              description: '由 ACP 工具结果返回的图像数据',
            });
          }
        }
      }
      return events;
    }
    // ── C2：ACP 原生能力事件 → 统一的 capability 事件 ──────────────
    // 翻不出来的（flavor 抽不到结构化数据）一律退回 raw，不许静默丢（A111）。
    case 'plan':
    case 'plan_update':
    case 'plan_removed':
      return {
        type: 'capability',
        kind: 'plan',
        data: { phase: kind, entries: Array.isArray(normalized.entries) ? normalized.entries : [] },
      };
    case 'available_commands_update': {
      // ACP 协议真名是 `availableCommands`（camelCase；Hermes 实测就是
      // `{ availableCommands: [{ name, description, input }] }`），旧夹具/部分
      // 实现写成 `commands`。之前只读 `commands`，真字段落空 ⇒ 命令表恒为
      // 空数组，界面显示「可用命令 · 0（原生未给出命令）」。两种都认，优先真名。
      const list = Array.isArray(normalized.availableCommands)
        ? normalized.availableCommands
        : Array.isArray(normalized.commands)
          ? normalized.commands
          : [];
      return {
        type: 'capability',
        kind: 'commands',
        data: { commands: list },
      };
    }
    case 'current_mode_update':
      return {
        type: 'capability',
        kind: 'mode',
        data: { mode: normalized.currentModeId ?? null },
      };
    case 'usage_update': {
      const usage = flavor.extractContextUsage?.(normalized);
      if (!usage) {
        // 抽不出 used/size：按原生原文进 raw，绝不猜一个 0 冒充用量。
        return { type: 'raw', channel: 'acp:usage_update', payload: normalized };
      }
      // 语义铁律：这是「上下文占用」，不是本轮消耗，更不是费用。
      return { type: 'capability', kind: 'contextUsage', data: { used: usage.used, size: usage.size } };
    }
    case 'subagent_update': {
      const sub = flavor.extractSubagentUpdate?.(normalized);
      if (!sub) return { type: 'raw', channel: 'acp:subagent_update', payload: normalized };
      return { type: 'capability', kind: 'subagent', data: sub };
    }
    // B1：上下文压缩是原生通知（compaction_update / compaction_summary_chunk），
    // 不是本轮消耗 —— 绝不能并进 usage.tokens / cost。字段原样透传，不猜语义。
    case 'compaction_update':
    case 'compaction_summary_chunk': {
      const payload = update && typeof update === 'object'
        ? (update as Record<string, unknown>)
        : {};
      return {
        type: 'capability',
        kind: 'compaction',
        data: { phase: kind, ...payload },
      };
    }
    // A111：其余未知变体全部走 raw 旁路，UI 折叠展示，一条都不丢。
    default:
      return {
        type: 'raw',
        channel: `acp:${kind || 'unknown'}`,
        payload: update,
      };
  }
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(c => extractText(c))
      .filter(Boolean)
      .join('');
  }
  if (content && typeof content === 'object') {
    const c = content as Json;
    if (c.type === 'text' && typeof c.text === 'string') return c.text;
    if (c.type === 'resource_link') return `[${c.name ?? c.uri ?? 'link'}]`;
  }
  return '';
}

function stringifyToolOutput(update: Json): string {
  const out = update.rawOutput ?? update.content;
  if (out === undefined || out === null) return '已完成';
  if (typeof out === 'string') return out;
  const text = extractText(out);
  return text || JSON.stringify(out).slice(0, 4000);
}

/** ACP 没有独立的 system prompt 概念，需要时并入用户消息 */
function buildPrompt(ctx: SendContext): string {
  // A209：ACP 同样没有系统提示参数，回答语言并入「提示段」末尾；
  // 自动档下 withAnswerLanguage 原样返回 ctx.systemPrompt（含 undefined）。
  const system = withAnswerLanguage(ctx.systemPrompt, ctx.answerLanguage);
  return system
    ? `${system}\n\n${ctx.prompt}`
    : ctx.prompt;
}
