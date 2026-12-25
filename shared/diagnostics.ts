/**
 * 诊断分类学契约（接入架构收敛方案 P0，2026-11-14）。
 *
 * ## 它解决什么问题
 *
 * 「未登录 / 探测失败 / 登录态失效 / 上次失败」过去各自为政：探测启发式
 * （authFiles / authEnvs）、A177 的 probeState 四分类、运行期 recovery 的
 * 四分类、A111 的 raw 旁路——四套口径在四个地方各说各话，名册上的状态
 * 与真实可用性是两套真相。本契约把**所有通道的失败归一到一套分类**，
 * 每类绑定一个用户动作。后续 canary（P1）只认这一套。
 *
 * ## 判定原则（写死）
 *
 * - **一次失败只归一类**，归类由通道层判定（它最清楚），UI 不猜；
 * - 归类顺序沿用 recovery.ts 的既定事实：**quota 先于 auth**——限流时部分
 *   CLI 也会打印 401/unauthorized，先判登录会把用户引去重登一个额度用尽
 *   的账号（那个顺序是踩过坑的，本文件镜像它而不是重新发明）；
 * - 本文件是**纯模块**：不 import 任何 server/ 侧代码（与 permissionMeta
 *   同一条零依赖纪律），前后端共享同一份，漂移由闸门钉住。
 */

/** 诊断分类。全系统（探测 / 运行期 / 未来的 canary）只认这一套。 */
export type DiagnosticClass =
  | 'ok'
  | 'auth_missing'
  | 'auth_expired'
  | 'quota'
  | 'model_unavailable'
  | 'network'
  | 'binary_broken'
  | 'not_installed'
  | 'degraded'
  | 'unknown';

export const DIAGNOSTIC_CLASSES = [
  'ok',
  'auth_missing',
  'auth_expired',
  'quota',
  'model_unavailable',
  'network',
  'binary_broken',
  'not_installed',
  'degraded',
  'unknown',
] as const;

/** 每类绑定的用户动作键。UI 据此渲染「下一步」，文案在 i18n（diag.action.*）。 */
export type DiagnosticAction =
  | 'open_login' // 打开/重新登录（登录代管，P2 落地；先跳转详情页登录区）
  | 'open_install' // 查看安装/修复指引（A71 InstallCard）
  | 'switch_model' // 换模型或充值
  | 'check_network' // 检查网络/代理
  | 'view_details' // 查看详情（AgentDetailPanel）
  | null;

export interface DiagnosticMeta {
  /** i18n 文案键：`diag.<class>.label` */
  labelKey: string;
  /** 该类的下一步动作。null = 无需动作（在线） */
  action: DiagnosticAction;
}

export const DIAGNOSTIC_META: Record<DiagnosticClass, DiagnosticMeta> = {
  ok: { labelKey: 'diag.ok.label', action: null },
  auth_missing: { labelKey: 'diag.auth_missing.label', action: 'open_login' },
  auth_expired: { labelKey: 'diag.auth_expired.label', action: 'open_login' },
  quota: { labelKey: 'diag.quota.label', action: 'switch_model' },
  model_unavailable: { labelKey: 'diag.model_unavailable.label', action: 'switch_model' },
  network: { labelKey: 'diag.network.label', action: 'check_network' },
  binary_broken: { labelKey: 'diag.binary_broken.label', action: 'open_install' },
  not_installed: { labelKey: 'diag.not_installed.label', action: 'open_install' },
  // degraded / unknown 是「没有结论」的中性档：没有可一步完成的修复动作。
  // 以前挂的 view_details 在列表里是一颗点不开的假按钮（详情卡里也只是纯文本），
  // 已去掉——整行本身可点进资料页，不需要再挂一个伪动作。
  degraded: { labelKey: 'diag.degraded.label', action: null },
  unknown: { labelKey: 'diag.unknown.label', action: null },
};

export function isDiagnosticClass(v: unknown): v is DiagnosticClass {
  return typeof v === 'string' && (DIAGNOSTIC_CLASSES as readonly string[]).includes(v);
}

/** 一条诊断事实。探测、运行期错误、（未来的）canary 都产出它。 */
export interface Diagnostic {
  class: DiagnosticClass;
  /** 产生这条诊断的时刻（ISO）。名册据此显示「最近一次检测」 */
  at: string;
  /** 人类可读的原始细节（错误原文 / probeState 说明）。截断由产生方负责 */
  detail?: string;
  /**
   * 这条诊断的来源。canary（P1）落地前只会有 probe / runtime。
   * 为什么记录来源：同一个 Agent 的「探测说 OK」与「运行期报 401」可能并存，
   * 消费方（名册）按优先级取舍时必须知道每条事实是谁说的。
   */
  source: 'probe' | 'runtime' | 'canary';
}

// ═══════════════ 探测侧映射 ═══════════════

/**
 * 探测侧可用性 → 诊断分类。**纯函数**。
 *
 * 这不是新逻辑，是现有七档 availability 的契约化搬运：
 *   ready → ok；needs-auth → auth_missing；needs-setup / unsupported →
 * binary_broken；unreachable → network；not-installed → not_installed；
 * unknown → unknown（还没探测，诚实未知）。
 */
export type ProbeAvailability =
  | 'ready'
  | 'needs-auth'
  | 'needs-setup'
  | 'unreachable'
  | 'not-installed'
  | 'unsupported'
  | 'unknown';

export function availabilityToDiagnostic(a: ProbeAvailability): DiagnosticClass {
  switch (a) {
    case 'ready':
      return 'ok';
    case 'needs-auth':
      return 'auth_missing';
    case 'needs-setup':
    case 'unsupported':
      return 'binary_broken';
    case 'unreachable':
      return 'network';
    case 'not-installed':
      return 'not_installed';
    case 'unknown':
    default:
      return 'unknown';
  }
}

// ═══════════════ 运行期错误文本归类 ═══════════════

/**
 * 运行期错误文本 → 诊断分类。**纯函数**。
 *
 * 正则口径**镜像** `server/agents/recovery.ts` 的 classifyFailure（quota 先于
 * auth 的顺序是踩过坑的既定事实）——为什么不直接 import：本文件是前后端共享
 * 的零依赖模块，recovery.ts 在 server 侧且带凭据建议等职责；镜像漂移由
 * verify:diag-contract 的「同文本双口径必须同分类」断言钉住（两侧闸门都会
 * 跑同一组样本）。
 *
 * 与 recovery 的差异只有两处，都是**契约需要**而非口径变更：
 *   - ENOENT 类在 recovery 里叫 'not-installed'，这里如实映射为 not_installed；
 *   - unknown 在这里仍然是 unknown（总覆盖率：任何文本都有归类，UI 永远
 *     有得显示），「解析降级」是另一条独立的 DEGRADED 事实，不走文本归类。
 */
const QUOTA_RE =
  /(429|too many requests|rate.?limit|usage limit|quota|insufficient_quota|free usage limit|credits_exhausted|额度|限流|余额不足|配额)/i;
const AUTH_RE =
  /(401|403|unauthorized|unauthenticated|not logged in|please log ?in|login required|authentication required|invalid api key|missing api key|no api key|token (?:expired|invalid)|credential|未登录|凭据(?:无效|失效)|认证失败|需要先登录)/i;
const MISSING_RE =
  /(ENOENT|not found|未找到|未安装|CLI not found|找不到指定的文件|不在 PATH|command not found|is not recognized)/i;
const NETWORK_RE =
  /(ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|502|503|504|network|proxy|代理|网络不可达|连接超时|tunnel)/i;
/**
 * 模型/资源池本身不可用（与 Key 失效、网络断开区分开）：
 * 商汤 NO_AVAILABLE_POOL 会同时带 503（命中 NETWORK_RE）、400 ResourcePoolNoMatchingBinding、
 * Model 'qfmodel' is disabled.、model_not_found 等。必须在 network 之前判，否则全被归成「网络不通」。
 */
const MODEL_UNAVAILABLE_RE =
  /(NO_AVAILABLE_POOL|ResourcePoolNoMatchingBinding|Model ['"]?[^'"\n]+['"]? is disabled|model_not_found|model (?:is )?(?:not found|not available|not supported|disabled|unavailable)|model.*(?:is not available|is disabled)|invalid model|不支持的模型|模型不存在|模型未开通|模型已禁用|无可用(?:模型|资源)池)/i;

/**
 * 从外层包装错误里解出内层真实原因（如 ZCode 把商汤 400 `ResourcePoolNoMatchingBinding`
 * 包成 `Turn execution failed` / `responseStatus: 400`）。
 * 纯函数：只拼接原文里已有的 message/statusMessage/cause 字段，不编造内容。
 */
export function unwrapErrorText(message: string): string {
  const raw = message ?? '';
  const extra: string[] = [];
  const push = (s?: string) => {
    const t = s?.trim();
    if (t && t.length >= 2 && !extra.includes(t)) extra.push(t);
  };
  for (const re of [
    /"statusMessage"\s*:\s*"([^"\\]{2,200})"/g,
    /"message"\s*:\s*"([^"\\]{2,300})"/g,
    /\\"statusMessage\\"\s*:\s*\\"([^\\"]{2,200})\\"/g,
    /\\"message\\"\s*:\s*\\"([^\\"]{2,200})\\"/g,
  ]) {
    for (const m of raw.matchAll(re)) push(m[1]);
  }
  // causes=[...] 若是 JSON 片段则已在上方提取出 message，不再把整段 JSON 拼进去；
  // 非 JSON 纯文本 cause 原样保留。
  for (const m of raw.matchAll(/causes=\[([^\]]{2,600})\]/g)) {
    const seg = m[1]?.trim() ?? '';
    if (seg && !seg.startsWith('{') && !seg.startsWith('[')) push(seg);
  }
  if (!extra.length) return raw;
  const inner = extra.filter(s => !raw.trim().startsWith(s)).join('；');
  return inner ? `${raw}\n${inner}` : raw;
}

/**
 * 给界面展示的失败详情：去掉误导性的包装壳，保留原始关键信息。
 * 有内层原因时内层放前面，外层截断放后面供排查。
 */
export function formatErrorDetailForUser(message: string): string {
  const raw = (message ?? '').trim();
  const full = unwrapErrorText(raw);
  const inner = full.slice(raw.length).trim().replace(/^\n/, '');
  if (inner) {
    return `${inner}（原始信息：${raw.split('\n')[0]!.slice(0, 160)}）`;
  }
  return raw;
}

export function classifyErrorMessage(message: string): DiagnosticClass {
  const text = unwrapErrorText(message ?? '');
  if (QUOTA_RE.test(text)) return 'quota';
  if (AUTH_RE.test(text)) return 'auth_expired';
  if (MODEL_UNAVAILABLE_RE.test(text)) return 'model_unavailable';
  if (MISSING_RE.test(text)) return 'not_installed';
  if (NETWORK_RE.test(text)) return 'network';
  return 'unknown';
}

/**
 * ACP「桥活着、但会话建不出来」的判定。**纯函数**。
 *
 * 文案由 ACP 适配器的 `sessionTimeoutExhausted` 产出。这类失败既不是登录
 * 也不是网络：`initialize` 已经通过，说明进程与协议都正常，只是对方 gateway
 * 在 session/new（或 prompt）阶段不再回包。
 *
 * 为什么单独判：把它归进 unknown，名册就显示「存在异常」，用户会被引去
 * 重装/重登；而实际可执行的动作只有一个——重启对方的客户端。所以调用方
 * 应把它记成 degraded（部分受限），并在详情里保留原始阶段与原文。
 */
export function isAcpSessionTimeout(message: string): boolean {
  return /会话无响应（(?:initialize|session\/new|prompt) 阶段超时/.test(message ?? '');
}

/**
 * 运行期 auth 错误的 missing/expired 细分。**纯函数**。
 *
 * 文本本身分不出来（401 既可能是没配过也可能是过期了），但**上下文**分得
 * 出来：探测说 ready 却收到 401 = 登录态失效；本来就 needs-auth = 压根没登。
 * `wasReady` 由调用方从上一份状态取，这里不做任何猜测。
 */
export function authDiagnosticFor(wasReady: boolean): 'auth_missing' | 'auth_expired' {
  return wasReady ? 'auth_expired' : 'auth_missing';
}

// ═══════════════ 真实健康度（canary，P1）═════════════════

/** 一次真实检测的状态。checking → ok | failed；状态本身也会随探测被覆盖（诚实降级） */
export interface CanaryState {
  state: 'checking' | 'ok' | 'failed';
  /** 本次检测的时刻（ISO）。频控与「上次检测时间」都读它 */
  at: string;
  /** state === 'failed' 时携带归类结论；ok 时不带（ok 就是结论） */
  diagnostic?: Diagnostic;
}
