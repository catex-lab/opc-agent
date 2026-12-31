/**
 * 真引用的共享契约（2026-12-31）。
 *
 * 引用不再是「拼进正文的一段 `> ` 文本」，而是消息上的独立结构化字段：
 * 落库存干净正文 + quote JSON；只有构造发给模型的输入时才加 `[引用]` 框架
 * （对齐 Hermes 的 display_metadata.reply_to / [Reply context] 做法）。
 */
export interface QuoteRef {
  /** 用户选中的原文（全文，不截断存储） */
  text: string;
  /** 来源消息 id，发送后仍可点击定位并高亮原文 */
  messageId?: string;
  /** 出处摘要，如「WorkBuddy · 助手回复」或「src/foo.ts:12」 */
  source?: string;
}

export const QUOTE_MAX_CHARS = 8000;
export const QUOTE_MAX_SOURCE_CHARS = 200;
export const QUOTE_MAX_ID_CHARS = 200;
/** 一条消息最多引用几段原文（超出明确提示并拒绝新增，不静默丢） */
export const QUOTE_MAX_COUNT = 10;

export type ParseQuoteResult =
  | { ok: true; value: QuoteRef | null }
  | { ok: false; error: string };

/** 解析并校验请求体里的 quote 字段；非法值 400，不静默丢弃 */
export function parseQuote(raw: unknown): ParseQuoteResult {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'quote 必须是对象' };
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.text !== 'string' || !o.text.trim()) {
    return { ok: false, error: 'quote.text 必须是非空字符串' };
  }
  if (o.text.length > QUOTE_MAX_CHARS) {
    return { ok: false, error: `quote.text 超过 ${QUOTE_MAX_CHARS} 字符` };
  }
  const value: QuoteRef = { text: o.text.trim() };
  if (o.messageId !== undefined && o.messageId !== null) {
    if (typeof o.messageId !== 'string' || o.messageId.length > QUOTE_MAX_ID_CHARS) {
      return { ok: false, error: 'quote.messageId 不合法' };
    }
    if (o.messageId.trim()) value.messageId = o.messageId.trim();
  }
  if (o.source !== undefined && o.source !== null) {
    if (typeof o.source !== 'string' || o.source.length > QUOTE_MAX_SOURCE_CHARS) {
      return { ok: false, error: 'quote.source 不合法' };
    }
    if (o.source.trim()) value.source = o.source.trim();
  }
  return { ok: true, value };
}

/** 读取数据库 JSON 列（坏值返回 null，不让整条会话打不开） */
export function parseQuoteColumn(raw: unknown): QuoteRef | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const parsed = parseQuote(value);
  return parsed.ok ? parsed.value : null;
}

export type ParseQuotesResult =
  | { ok: true; value: QuoteRef[] }
  | { ok: false; error: string };

/**
 * 解析并校验请求体里的 quotes 字段（多次引用，2026-12-31）。
 * 0..QUOTE_MAX_COUNT 条；非法值 400，不静默丢弃。
 */
export function parseQuotes(raw: unknown): ParseQuotesResult {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, error: 'quotes 必须是数组' };
  if (raw.length > QUOTE_MAX_COUNT) {
    return { ok: false, error: `quotes 最多 ${QUOTE_MAX_COUNT} 条` };
  }
  const value: QuoteRef[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, error: `quotes[${i}] 必须是对象` };
    }
    const parsed = parseQuote(item);
    if (!parsed.ok) return { ok: false, error: `quotes[${i}]：${parsed.error}` };
    if (parsed.value) value.push(parsed.value);
  }
  return { ok: true, value };
}

/**
 * 读取数据库引用列（`messages.quotes` 数组，兼容旧 `messages.quote` 单对象）。
 * 坏值返回 null，不让整条会话打不开；空数组返回 []。
 */
export function parseQuotesColumn(raw: unknown): QuoteRef[] | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) {
    const parsed = parseQuotes(value);
    return parsed.ok ? parsed.value : null;
  }
  const single = parseQuote(value);
  if (!single.ok || !single.value) return null;
  return [single.value];
}

/** 只在发给模型时拼引用框架（多条按添加顺序各成一块），落库正文保持干净 */
export function formatQuotesForModel(
  quotes: QuoteRef[] | null | undefined,
  content: string
): string {
  const blocks: string[] = [];
  for (const quote of quotes ?? []) {
    if (!quote?.text) continue;
    const quoted = quote.text
      .trim()
      .split('\n')
      .map(line => `> ${line}`)
      .join('\n');
    blocks.push(`[引用${quote.source ? ` · ${quote.source}` : ''}]\n${quoted}`);
  }
  if (blocks.length === 0) return content;
  return `${blocks.join('\n\n')}\n\n${content}`;
}

/** 旧单引用入口：行为等价于只有一条的 formatQuotesForModel */
export function formatQuoteForModel(quote: QuoteRef | null, content: string): string {
  return formatQuotesForModel(quote ? [quote] : [], content);
}
