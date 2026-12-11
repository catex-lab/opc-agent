/**
 * Agent 子代理目录 —— `agents list` 输出的唯一解析口径。
 *
 * ## 只放「有实测的形状」
 *
 * 本机 qwen（`qwen agents list`，1.0.0-preview）实测输出：
 *
 * ```
 * 4 active agents
 *
 * Built-in:
 *   Explore · Inherit
 *   general-purpose · Inherit
 *   Plan · Inherit
 *   statusline-setup · Inherit
 * ```
 *
 * 另外实测 `qwen -p ... --agents '{"probe":{"description":"…","prompt":"…"}}'`
 * 时 `system/init` 的 `agents` 数组里多出 `probe` —— 说明这份目录是**运行时
 * 真实可用**的子代理，不是我们照着 help 猜出来的一串名字。
 *
 * ## 为什么要解析函数而不是直接把文本丢给前端
 *
 * 输出是给人看的，缩进 / 分组标题 / `·` 分隔符都可能随版本变。静默吞掉
 * 读不懂的行会让用户以为「就这几个」，而实际还有别的 —— 这是「列表为空 ≠
 * 没有」的又一个形态。所以坏行进 `dropped`，由界面明说「还有 N 条读不出来」。
 *
 * ## 这个文件前后端都用
 *
 * 浏览器侧要用同一份类型渲染目录，因此**不许有 `node:` 导入**。
 */

/**
 * 有 A 级证据支持 `agents list` 的 Agent。
 *
 * 前后端共用这一份：前端靠它决定要不要画入口，服务端靠它决定要不要
 * 真的起进程。写两份的话，改一处就会变成「有入口点了报不支持」或
 * 「支持却没入口」—— 后者更糟，用户根本不知道有这个功能。
 */
export const SUBAGENT_CATALOG_AGENT_IDS: readonly string[] = Object.freeze(['qwen']);

export function agentSupportsSubagentCatalog(agentId: string): boolean {
  return SUBAGENT_CATALOG_AGENT_IDS.includes(agentId);
}

/**
 * 跑目录用的命令名。白名单里的 id 与 CLI 命令名同名（qwen → qwen）；
 * 将来加了不同名的 Agent，只改这一处，别让前后端各自写一份映射。
 */
export function subagentCatalogCommand(agentId: string): string | null {
  return agentSupportsSubagentCatalog(agentId) ? agentId : null;
}

export interface AgentSubagentEntry {
  /** 子代理名。不改大小写、不做翻译 —— 这是 Agent 的原生标识符 */
  name: string;
  /** 分组标题（`Built-in` / `Project` / `User` …）；没分组时是空串 */
  source: string;
  /** `·` 后面的模型标注（实测是 `Inherit`）；没有就是空串 */
  model: string;
}

export interface AgentSubagentCatalog {
  entries: AgentSubagentEntry[];
  /** Agent 自己报的总数。缺字段 / 形状不对就是 null，不猜 */
  reportedCount: number | null;
  /** 读不懂的行数（不是「没有子代理」） */
  dropped: number;
  /** 非空行数，用于自检「解析器真的读过东西」 */
  rawLines: number;
}

const COUNT_RE = /^(\d+)\s+active agents?\s*$/i;
/** 分组标题：不以空白开头、以冒号收尾（`Built-in:` 的连字符要认） */
const GROUP_RE = /^([A-Za-z][\w -]*):\s*$/;
/** 条目：至少两个前导空格，名字里允许 `-` / `.` / `_`，`·` 后是模型标注 */
const ENTRY_RE = /^\s{2,}([^\s:][^\s·]*)\s*(?:·\s*(.+?))?\s*$/;

/** 解析 `agents list` 的 stdout。不抛：坏行计数，好行照常出来。 */
export function parseAgentSubagentList(stdout: unknown): AgentSubagentCatalog {
  const text = typeof stdout === 'string' ? stdout : '';
  const entries: AgentSubagentEntry[] = [];
  let reportedCount: number | null = null;
  let dropped = 0;
  let rawLines = 0;
  let source = '';

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    rawLines += 1;

    const count = line.match(COUNT_RE);
    if (count) {
      reportedCount = Number(count[1]);
      continue;
    }
    const group = line.match(GROUP_RE);
    if (group) {
      source = group[1].trim();
      continue;
    }
    const entry = line.match(ENTRY_RE);
    if (entry) {
      const name = (entry[1] ?? '').trim();
      if (!name) {
        dropped += 1;
        continue;
      }
      entries.push({ name, source, model: (entry[2] ?? '').trim() });
      continue;
    }
    dropped += 1;
  }

  return { entries, reportedCount, dropped, rawLines };
}

/** 只要名字（给「可用子代理：A / B」这类紧凑展示用）。 */
export function subagentNames(catalog: AgentSubagentCatalog): string[] {
  return catalog.entries.map(e => e.name);
}

/**
 * 目录是不是「读不出来」。
 *
 * 一条都没读到**且**有非空行 ⇒ 格式变了（全部落到 dropped）；
 * 一条都没有且也没有非空行 ⇒ 命令成功但确实没有子代理。
 * 两者对用户的意义不同，界面必须分开说。
 */
export function catalogUnreadable(catalog: AgentSubagentCatalog): boolean {
  return catalog.entries.length === 0 && catalog.rawLines > 0;
}

// ============================================================================
// B7：自定义子代理定义（`--agents <json>` 写入侧）
// ============================================================================

/**
 * 一个有实测支持的自定义子代理定义。
 *
 * A 级证据（2026-12-10 实机）：`qwen -p ... --agents '{"probe":{...}}'` 让
 * `system/init.agents` 多出 `probe`。所以键 = 名字，值 = `{description, prompt}`。
 * `tools` 等其它字段**没有实测**，不在这里造 —— 只下发有证据的两个字段。
 */
export interface CustomSubagentDef {
  /** Agent 原生标识符：小写字母/数字/连字符/下划线，不是给人看的显示名 */
  name: string;
  /** 一句话说明，模型据此决定要不要委托给它 */
  description: string;
  /** 这个子代理的系统提示词 */
  prompt: string;
}

/** 名字是 CLI 标识符，不是自由文本：约束太松会 injection、太紧会挡住合法名 */
const NAME_RE = /^[a-z][a-z0-9_-]{0,39}$/;

export const CUSTOM_SUBAGENT_LIMITS = Object.freeze({
  maxCount: 12,
  nameMax: 40,
  descriptionMax: 240,
  promptMax: 8000,
});

export type NormalizeDefResult =
  | { ok: true; value: CustomSubagentDef }
  | { ok: false; error: string };

/** 校验单个定义。前端预校验与服务端落盘都用这一份，避免两边松紧不一。 */
export function normalizeCustomSubagentDef(input: unknown): NormalizeDefResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: '定义必须是对象' };
  }
  const o = input as Record<string, unknown>;
  const name = typeof o.name === 'string' ? o.name.trim() : '';
  if (!NAME_RE.test(name)) {
    return { ok: false, error: '名字须以小写字母开头，只用小写字母/数字/-/_，不超过 40 字' };
  }
  const description = typeof o.description === 'string' ? o.description.trim() : '';
  if (!description) return { ok: false, error: '描述不能为空' };
  if (description.length > CUSTOM_SUBAGENT_LIMITS.descriptionMax) {
    return { ok: false, error: `描述不超过 ${CUSTOM_SUBAGENT_LIMITS.descriptionMax} 字` };
  }
  const prompt = typeof o.prompt === 'string' ? o.prompt.trim() : '';
  if (!prompt) return { ok: false, error: '提示词不能为空' };
  if (prompt.length > CUSTOM_SUBAGENT_LIMITS.promptMax) {
    return { ok: false, error: `提示词不超过 ${CUSTOM_SUBAGENT_LIMITS.promptMax} 字` };
  }
  return { ok: true, value: { name, description, prompt } };
}

export type NormalizeDefsResult =
  | { ok: true; value: CustomSubagentDef[] }
  | { ok: false; error: string };

/**
 * 校验整份定义清单。名字重复直接拒绝（JSON 对象键会静默覆盖，用户以为有两个）。
 * `input` 非数组返回失败而不是空数组 —— 「没定义」与「定义坏了」必须分开。
 */
export function normalizeCustomSubagentDefs(input: unknown): NormalizeDefsResult {
  if (!Array.isArray(input)) return { ok: false, error: '定义清单必须是数组' };
  if (input.length > CUSTOM_SUBAGENT_LIMITS.maxCount) {
    return { ok: false, error: `最多 ${CUSTOM_SUBAGENT_LIMITS.maxCount} 个子代理` };
  }
  const seen = new Set<string>();
  const value: CustomSubagentDef[] = [];
  for (const item of input) {
    const checked = normalizeCustomSubagentDef(item);
    if (!checked.ok) return checked;
    if (seen.has(checked.value.name)) {
      return { ok: false, error: `名字重复：${checked.value.name}` };
    }
    seen.add(checked.value.name);
    value.push(checked.value);
  }
  return { ok: true, value };
}

/**
 * 序列化成 `--agents` 的参数值：`{name:{description,prompt}}`。
 * 顺序按名字排，保证同一份定义每次 argv 逐字节一致（便于闸门与缓存比对）。
 */
export function serializeAgentsFlag(defs: readonly CustomSubagentDef[]): string {
  const obj: Record<string, { description: string; prompt: string }> = {};
  for (const d of [...defs].sort((a, b) => a.name.localeCompare(b.name))) {
    obj[d.name] = { description: d.description, prompt: d.prompt };
  }
  return JSON.stringify(obj);
}

/** 自定义名与目录里的内置名撞了会覆盖原生定义 —— 落盘前拦。 */
export function defsCollideWithCatalog(
  defs: readonly CustomSubagentDef[],
  catalogNames: readonly string[],
): string[] {
  const built = new Set(catalogNames.map(n => n.toLowerCase()));
  return defs.filter(d => built.has(d.name.toLowerCase())).map(d => d.name);
}

// ============================================================================
// B8：派发入口 —— 子代理人设
// ============================================================================

/**
 * 一次派发的目标。
 *
 * `custom` 来自 B7 的定义（有完整提示词）；`catalog` 来自 Agent 自己报的目录
 * （只有名字与分组，没有提示词 —— 人设只能按名字与职责描述写，不假装知道
 * 它的内部提示词）。
 */
export interface SubagentDispatchTarget {
  name: string;
  description?: string;
  prompt?: string;
  source: 'custom' | 'catalog';
}

/**
 * 子代理人设（追加到系统提示，不塞进用户这句话）。
 *
 * 为什么单独成函数：这段文本是**前后端与服务端三处共同依赖的契约** ——
 * 闸门要断言「自定义定义里的提示词真的进了人设」「目录项没有提示词时不会
 * 编一段出来」。写在路由闭包里就没法离线测。
 *
 * 结尾那句不是客套：不写的话，模型常常在子代理线程里继续「转派」或
 * 汇报给不存在的上级 —— 它看到的只有一句话，没有会话结构。
 */
export function subagentPersona(target: SubagentDispatchTarget): string {
  const name = target.name.trim();
  const description = (target.description ?? '').trim();
  const prompt = (target.prompt ?? '').trim();
  const parts: string[] = [`你正在以「${name}」子代理的身份工作。`];
  if (description) parts.push(`职责：${description}`);
  if (prompt) parts.push(prompt);
  parts.push(
    '只完成用户交办的这一件事：先给结论，再给依据。不要扩散到别的任务，' +
      '也不要假装还能继续派发别的子代理 —— 你这一轮的产出会直接回到用户面前。'
  );
  return parts.join('\n\n');
}
