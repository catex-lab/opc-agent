/**
 * 输入区附件的纯数据模型（Phase 2）。
 *
 * 这里只放「不碰 DOM、不碰 React」的部分：类型、阈值、路径还原、发送拼装。
 * 抽出来的理由很实际 —— 这些正是最容易静默出错的地方（截断阈值、去重键、
 * 引用与片段的先后顺序），离线单测要能直接打到它们，不必起浏览器。
 */

/** 与旧版一致的上限；超过必须明确提示，不能静默截断 */
export const MAX_ATTACHMENTS = 10;

/** 超长文本判定：任一维越线就折叠成片段卡 */
export const SNIPPET_MAX_CHARS = 1500;
export const SNIPPET_MAX_LINES = 30;

/**
 * 引用折叠阈值（2026-12-31）：超过任一线，引文条折成两行并给「展开全文 · N 字」。
 * 与 `isLongPaste` 互不干扰：粘贴长文是「变成长文卡」，引用是「先折两行」。
 */
export const QUOTE_PREVIEW_LINES = 2;
export const QUOTE_PREVIEW_CHARS = 120;

export function isLongQuote(text: string): boolean {
  return text.length > QUOTE_PREVIEW_CHARS || text.split('\n').length > QUOTE_PREVIEW_LINES;
}

/** 非图片附件预览最多读 200KB；超出如实标注截断，不假装是全文 */
export const PREVIEW_TEXT_BYTES = 200 * 1024;

export function isTextLikeName(name: string): boolean {
  return /\.(md|markdown|txt|log|json|ya?ml|toml|ini|csv|tsx?|jsx?|py|rs|go|java|c|h|cpp|css|scss|html?|xml|sh|bat|ps1|sql|vue|svelte)$/i.test(
    name
  );
}

export type AttachmentKind = 'image' | 'video' | 'file' | 'folder' | 'snippet';

export interface Attachment {
  /** 绝对路径（浏览器开发态退化为文件名）—— 同时用作去重键 */
  path: string;
  name: string;
  size: number;
  kind: AttachmentKind;
  /** 图片缩略 / 点击预览用的 blob URL，随附件移除/清空/发送撤销 */
  previewUrl?: string;
  /** 原始 File（图片发送前上传到内容寻址图片库用；随附件清场一起丢弃） */
  sourceFile?: File;
  /** 已上传到内容寻址图片库的文件名（`<hash>.<ext>`，气泡缩略图/预览用） */
  servedFile?: string;
  /** 非图片文件（文本/代码/md）从 File 读出的预览正文，最多 200KB */
  textPreview?: string;
  /** 预览正文是否因超过 200KB 被截断 */
  textTruncated?: boolean;
  /** snippet 全文：留在内存里，展开时回填正文，发送时拼进消息 */
  text?: string;
}

export interface ComposerQuote {
  /** 用户选中的原文 */
  text: string;
  /** 来源消息 id，用于「取消引用」精确定位 */
  messageId?: string;
  /** 来源摘要，如「WorkBuddy · 助手回复」 */
  source?: string;
}

/**
 * 跨组件「把一段原文作为引用回填到输入框」的事件名（2026-12-30）。
 *
 * 首个来源是工作区 Diff 的行级批注：WorkspacePanel 挂在 App 层，不在 ChatPage
 * 的组件树里，拿不到 ChatPage 的 `quote` state，所以沿用本仓已有的
 * window CustomEvent 约定（同 `opc:workspace-open-tab`）把原文与出处交给
 * ChatPage，由它塞进同一张引用卡 —— 不另造第二套输入区引用机制。
 */
export const COMPOSER_QUOTE_EVENT = 'opc:composer-quote';

export interface ComposerQuoteEventDetail {
  /** 引用原文（发送时拼成 `> ` 引用块） */
  text: string;
  /** 出处摘要，如「src/foo.ts:12」 */
  source?: string;
  messageId?: string;
}

export function kindOf(file: File): AttachmentKind {
  const type = file.type || '';
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  return 'file';
}

export function formatSize(bytes: number): string {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/** File → 磁盘绝对路径（拿不到就用文件名，绝不编造路径） */
export function filePathOf(file: File): string {
  const bridge = (window as unknown as { opc?: { getFilePath?: (f: File) => string } }).opc;
  return bridge?.getFilePath?.(file) || file.name;
}

export function isLongPaste(text: string): boolean {
  return text.length > SNIPPET_MAX_CHARS || text.split('\n').length > SNIPPET_MAX_LINES;
}

/** 片段卡标题：取首行有意义的 30 个字符，绝不把整段日志塞进标签 */
export function snippetName(text: string, index: number): string {
  const first = text.split('\n').map(s => s.trim()).find(Boolean) ?? '片段';
  const short = first.length > 30 ? `${first.slice(0, 30)}…` : first;
  return `${short} · ${index}`;
}

/** 给服务端的结构化附件描述（B3 + 2026-12-31 结构化落库） */
export interface ComposerAttachmentRef {
  name?: string;
  path: string;
  mime?: string;
  /** 2026-12-31：落库后气泡按 kind 还原胶囊形态（缺省服务端按 file 处理） */
  kind?: 'image' | 'video' | 'file' | 'folder';
  size?: number;
  /** 2026-12-31：图片已上传到内容寻址图片库时的文件名（`<hash>.<ext>`） */
  file?: string;
}

/**
 * B3：给服务端的结构化附件清单。
 *
 * 与 `buildMessage` 是**两条并行**的通道，不是替代关系：正文里仍然保留
 * `[附件]\n- path`（老服务端/不支持图片的通道照旧按路径读），这份清单只给
 * 声明了 image 能力的端口用来内联原生图片块；2026-12-31 起服务端还把它
 * 连同 kind/size/file 一起落进 `messages.attachments`，刷新后气泡才有缩略图。
 *
 * snippet 不是文件（正文已经拼进消息），folder 也不当图片发 —— 都跳过。
 */
export function attachmentRefsOf(
  list: readonly Attachment[]
): ComposerAttachmentRef[] {
  return list
    .filter(a => a.kind !== 'snippet' && typeof a.path === 'string' && a.path.trim().length > 0)
    .map(a => ({
      name: a.name,
      path: a.path,
      ...(a.kind !== 'snippet' ? { kind: a.kind } : {}),
      ...(a.size > 0 ? { size: a.size } : {}),
      ...(a.sourceFile?.type ? { mime: a.sourceFile.type } : {}),
    }));
}

/**
 * 发送时的上下文拼装。顺序固定：引用 → 用户正文 → 片段 → 附件路径。
 *
 * 引用放最前面，Agent 先看到「这段话是接着哪条说的」；路径放最后，
 * 与旧版 `[附件]\n- <path>` 协议逐字兼容，不改变后端读附件的方式。
 * 多次引用（2026-12-31）：每条各成一个 `[引用 · 来源]` 块，按添加顺序排列。
 */
export function buildMessage(
  text: string,
  attachments: Attachment[],
  quotes?: ComposerQuote[] | null
): string {
  const sections: string[] = [];
  for (const quote of quotes ?? []) {
    if (!quote?.text) continue;
    const quoted = quote.text
      .trim()
      .split('\n')
      .map(line => `> ${line}`)
      .join('\n');
    sections.push(`[引用${quote.source ? ` · ${quote.source}` : ''}]\n${quoted}`);
  }
  sections.push(text || '请查看以下内容');
  const snippets = attachments.filter(a => a.kind === 'snippet' && a.text);
  if (snippets.length) {
    sections.push(`[片段]\n${snippets.map(a => `--- ${a.name} ---\n${a.text}`).join('\n\n')}`);
  }
  const paths = attachments.filter(a => a.kind !== 'snippet').map(a => `- ${a.path}`);
  if (paths.length) sections.push(`[附件]\n${paths.join('\n')}`);
  return sections.join('\n\n');
}
