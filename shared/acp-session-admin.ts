/**
 * ACP 会话管理能力 —— 协商结果的唯一解析口径。
 *
 * ## 为什么单独一份，而不是塞进 `shared/agent-capabilities.ts`
 *
 * 那份 `SessionCapabilities` 是**跨通道**的会话控制契约（steer / rollback /
 * fork / subagent …），三态 + 人话原因，由适配层**静态**声明。它回答的是
 * 「OPC 这个宿主对这类 Agent 能做到什么」。
 *
 * 这份是**单个 ACP 进程在 initialize 里当场说的原话**：list / resume /
 * close / delete / fork / additionalDirectories 六项，外加 loadSession。
 * 它回答的是「这个 Agent 的这一个版本，现在到底开没开这几件事」。
 *
 * 两者混用会产生最糟的一类假控件：拿静态声明去画「分支」按钮，点下去
 * 对方回 `-32601 Method not found`。所以这里只做**协议原文 → 布尔**的翻译，
 * 一个字节都不猜：字段没有就是没有，`false` 就是 false。
 *
 * ## 前端也 import 这一份
 *
 * 因此这里**不许**出现任何 `node:` 导入（浏览器打包会炸）。路径的「绝对」
 * 判定用正则而不是 `path.isAbsolute`，就是这个原因。
 */

/** 六项会话管理能力（顺序固定，UI 与闸门共用）。 */
export type AcpSessionAdminKey =
  | 'list'
  | 'resume'
  | 'close'
  | 'delete'
  | 'fork'
  | 'additionalDirectories';

export const ACP_SESSION_ADMIN_KEYS: readonly AcpSessionAdminKey[] = [
  'list',
  'resume',
  'close',
  'delete',
  'fork',
  'additionalDirectories',
];

/**
 * 协商结果。
 *
 * `advertised` 与「能安全用」是两件事，这里只表达前者 —— 后者由调用方按
 * 自己的前置条件判断（例如 fork 还要求本会话已有续接令牌）。
 */
export interface AcpSessionAdminCaps {
  /** `agentCapabilities.loadSession` —— 与六项无关，但同为会话级开关 */
  loadSession: boolean;
  list: boolean;
  resume: boolean;
  close: boolean;
  delete: boolean;
  fork: boolean;
  additionalDirectories: boolean;
  /** `agentInfo.name`，拿不到就是空串（不编造） */
  agentName: string;
  /** `agentInfo.version`，同上 */
  agentVersion: string;
}

/** 全 false 的空结果。用在「还没协商」和「协商失败」两处，调用方自己带原因。 */
export function emptyAcpSessionAdminCaps(): AcpSessionAdminCaps {
  return {
    loadSession: false,
    list: false,
    resume: false,
    close: false,
    delete: false,
    fork: false,
    additionalDirectories: false,
    agentName: '',
    agentVersion: '',
  };
}

/**
 * 一项能力「被声明」的判据。
 *
 * ACP v1 的写法是空对象 `{"list": {}}`（对象里将来放参数）。所以：
 *   · 对象（含空对象）→ 声明了；
 *   · `true` → 声明了（个别实现这么写，是它自己的明确说法）；
 *   · `false` / `null` / `undefined` / 其它 → 没声明。
 *
 * 注意 `false` 必须真的算 false：把「明确关闭」读成「开启」正是假控件的源头。
 */
function advertised(value: unknown): boolean {
  if (value === true) return true;
  return typeof value === 'object' && value !== null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * 把 `initialize` 的 result 翻成协商结果。
 *
 * 入参故意宽松（`unknown`）：这条链上拿到的东西来自子进程 stdout，
 * 形状不对必须降级成 false，而不是在调用点抛异常 —— 抛了会让整个能力面板
 * 变成「读不出来」，而实际上大部分能力是能读的。
 */
export function parseAcpSessionCapabilities(init: unknown): AcpSessionAdminCaps {
  const root = asRecord(init);
  const agentCaps = asRecord(root.agentCapabilities);
  const session = asRecord(agentCaps.sessionCapabilities);
  const info = asRecord(root.agentInfo);

  const out = emptyAcpSessionAdminCaps();
  out.loadSession = agentCaps.loadSession === true;
  for (const key of ACP_SESSION_ADMIN_KEYS) out[key] = advertised(session[key]);
  out.agentName = asText(info.name);
  out.agentVersion = asText(info.version);
  return out;
}

/** Agent 侧的一条会话（`session/list` 的 SessionInfo 投影）。 */
export interface AcpRemoteSession {
  sessionId: string;
  cwd: string;
  /** 空串 = Agent 没给标题（kimi 实测回的是 `title: null`，不是缺字段） */
  title: string;
  /** ISO 8601；空串 = Agent 没给 */
  updatedAt: string;
  /** 只有声明了 additionalDirectories 的 Agent 才可能有；缺省 = 没有额外根 */
  additionalDirectories: string[];
}

export interface AcpSessionListPage {
  sessions: AcpRemoteSession[];
  /**
   * 下一页游标。**null = 没有更多**。
   *
   * 实测 kimi 回的是 `nextCursor: null`（字段存在但值为 null），而协议文档
   * 举的例子是「字段缺失」。两种都必须读成「没有更多」——只判 `undefined`
   * 会把 null 当成有效游标，下一页永远取不完。
   */
  nextCursor: string | null;
  /**
   * 被丢弃的条目数（缺 sessionId / 形状不对）。
   *
   * 不静默忽略：界面上要能说「还有 N 条读不出来」，否则用户看到的列表
   * 比实际短，却没有任何提示 —— 那是「列表为空 ≠ 没有」的另一种形态。
   */
  dropped: number;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

/** 解析 `session/list` 的 result。坏条目计数而不抛。 */
export function parseAcpSessionList(result: unknown): AcpSessionListPage {
  const root = asRecord(result);
  const raw = Array.isArray(root.sessions) ? root.sessions : [];
  const sessions: AcpRemoteSession[] = [];
  let dropped = 0;
  for (const item of raw) {
    const row = asRecord(item);
    const sessionId = asText(row.sessionId).trim();
    if (!sessionId) {
      dropped += 1;
      continue;
    }
    sessions.push({
      sessionId,
      cwd: asText(row.cwd),
      title: asText(row.title),
      updatedAt: asText(row.updatedAt),
      additionalDirectories: stringList(row.additionalDirectories),
    });
  }
  const cursor = asText(root.nextCursor).trim();
  return { sessions, nextCursor: cursor || null, dropped };
}

/** 额外工作目录的上限。够用且不至于把会话根列表撑爆。 */
export const MAX_ADDITIONAL_DIRECTORIES = 8;

/**
 * 路径「是不是绝对路径」。
 *
 * 三种写法都要认：Windows 盘符（`C:\x` / `C:/x`）、UNC（`\\server\share`）、
 * POSIX 根（`/x`）。**不用 `path.isAbsolute`** —— 这个文件会被浏览器打包。
 */
export function isAbsoluteDirPath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\/.test(value) || value.startsWith('/');
}

/**
 * 去重键：Windows 路径大小写不敏感，`E:\a` 与 `e:/a` 是同一个目录。
 * 只用于去重，不改变用户输入的原样。
 */
function dirKey(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '');
  return /^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('\\\\')
    ? trimmed.toLowerCase().replace(/\//g, '\\')
    : trimmed;
}

export type AdditionalDirectoriesParse =
  | { ok: true; value: string[] }
  | { ok: false; error: string };

/**
 * 校验请求体里的额外工作目录。
 *
 * 非法值一律报错，**不静默纠正**（与 permissionMode 同一条规矩）：
 * 静默丢掉一项，用户看到的是「我加了但没生效」，而服务端认为存好了。
 *
 * `undefined` 与 `[]` 等价（都是「没有额外根」）；非数组直接报错 ——
 * 字符串会被 `Array.from` 拆成单个字符，那种「看起来成功了」最难查。
 */
export function normalizeAdditionalDirectories(input: unknown): AdditionalDirectoriesParse {
  if (input === undefined || input === null) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, error: '额外工作目录必须是字符串数组' };
  if (input.length > MAX_ADDITIONAL_DIRECTORIES) {
    return { ok: false, error: `额外工作目录最多 ${MAX_ADDITIONAL_DIRECTORIES} 个` };
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (typeof item !== 'string') return { ok: false, error: '额外工作目录必须是字符串数组' };
    const value = item.trim();
    if (!value) return { ok: false, error: '额外工作目录不能是空字符串' };
    if (!isAbsoluteDirPath(value)) {
      return { ok: false, error: `额外工作目录必须是绝对路径：${value}` };
    }
    const key = dirKey(value);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return { ok: true, value: out };
}

/**
 * 从库里那一列（JSON 数组字符串）还原。
 *
 * 坏 JSON 退化成空数组而不是抛：一条历史坏数据不该让会话打不开。
 * 这是**读取侧**的宽容，与上面写入侧的严格是两件事，别混。
 */
export function sessionAdditionalDirectories(raw: unknown): string[] {
  if (Array.isArray(raw)) return normalizeAdditionalDirectories(raw).ok
    ? (normalizeAdditionalDirectories(raw) as { ok: true; value: string[] }).value
    : [];
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const checked = normalizeAdditionalDirectories(parsed);
    return checked.ok ? checked.value : [];
  } catch {
    return [];
  }
}

/* ────────────────────────── B5：会话生命周期 ────────────────────────── */

/**
 * 三个会话生命周期动作。
 *
 * 刻意与能力键**同名同值**（`close` / `resume` / `delete`）：发不发这个动作，
 * 判的就是同名的那个能力位。换成 `closeSession` 之类的名字就得再维护一张
 * 映射表，而映射表迟早会与能力键对不上 —— 对不上的表现就是「声明了却不给点」
 * 或者「没声明却发了」。
 */
export type AcpSessionLifecycleAction = Extract<AcpSessionAdminKey, 'close' | 'resume' | 'delete'>;

/** 顺序即 UI 顺序：先「释放」（可逆），再「恢复」，最后「删除」（不可逆）。 */
export const ACP_SESSION_LIFECYCLE_ACTIONS: readonly AcpSessionLifecycleAction[] = [
  'close',
  'resume',
  'delete',
];

/**
 * 生命周期动作「是不是可逆的」。
 *
 * 只有 `delete` 不可逆 —— 实测 kimi 2.5.3 第二次 delete 回 `-32602
 * Unknown sessionId`（不幂等），而 close 对不存在的会话也回 `{}`（幂等）。
 * UI 据此决定要不要二次确认，闸门据此断言「只有 delete 有确认步骤」。
 */
export function isIrreversibleAction(action: AcpSessionLifecycleAction): boolean {
  return action === 'delete';
}

/**
 * 关闭之后这条会话还能不能救回来。
 *
 * 实测（kimi 2.5.3）：close 之后 `session/load` 与 `session/resume` **都仍可用**。
 * 所以「关闭」在产品语义上是「先放开资源」，不是「毁掉上下文」。
 * 这条判据写在这里，是为了让 UI 文案与闸门断言都从同一个事实出发 ——
 * 别让某处文案写成「关闭后上下文将丢失」（那是假的，会吓住用户）。
 */
export const CLOSE_IS_RECOVERABLE = true;
