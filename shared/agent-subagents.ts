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
