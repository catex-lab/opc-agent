/**
 * 消息级结构化附件契约（2026-12-31）。
 *
 * 为什么需要它：用户发出去的图片，正文里只有一行 `[附件]\n- C:\...\shot.png`。
 * 刷新后前端拿到的只有路径 —— 既不能显示缩略图，也不能保证文件还在原地。
 * 所以发送时把图片字节上传到内容寻址图片库（`data/images/<hash>.<ext>`，
 * 由 `/api/images/:file` 托管），并把「哪条消息带了哪些附件、对应哪个已落盘
 * 文件」随消息结构化存下来（`messages.attachments` JSON 列）。
 *
 * 正文里的 `[附件]\n- path` 协议**保持不变**（模型输入、群聊、工作流、老消息
 * 全部照旧）；这份清单只给渲染层还原胶囊与缩略图用。老消息该列为 NULL，
 * 前端退回从正文解析（只有图标 + 文件名，没有缩略图）。
 */

export type MessageAttachmentKind = 'image' | 'video' | 'file' | 'folder';

export interface MessageAttachment {
  kind: MessageAttachmentKind;
  name: string;
  /** 原始绝对路径（正文 `[附件]` 段里的那一行；预览/打开用） */
  path: string;
  size?: number;
  mime?: string;
  /** 内容寻址图片库文件名（如 `a1b2c3d4e5f6a7b8.png`），仅 image 且上传成功时存在 */
  file?: string;
}

export const MAX_MESSAGE_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_NAME_CHARS = 300;
export const MAX_ATTACHMENT_PATH_CHARS = 2000;

/** 与 server/image-store.ts 的 isSafeImageFile 同一形态（shared 不能引 node 模块） */
const SAFE_IMAGE_FILE_RE = /^[a-f0-9]{16,64}\.(png|jpg|jpeg|webp|gif)$/i;
const KINDS: ReadonlySet<string> = new Set(['image', 'video', 'file', 'folder']);

export function isSafeServedImageFile(file: string): boolean {
  return SAFE_IMAGE_FILE_RE.test(file);
}

function basenameOf(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** 把一条输入归一成 MessageAttachment；形状不合法返回 null（调用方决定丢弃还是 400） */
export function toMessageAttachment(raw: unknown): MessageAttachment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const path = typeof o.path === 'string' ? o.path.trim() : '';
  if (!path || path.length > MAX_ATTACHMENT_PATH_CHARS) return null;
  const kindRaw = typeof o.kind === 'string' ? o.kind : '';
  const kind: MessageAttachmentKind = KINDS.has(kindRaw) ? (kindRaw as MessageAttachmentKind) : 'file';
  const nameRaw = typeof o.name === 'string' ? o.name.trim() : '';
  const name = (nameRaw || basenameOf(path)).slice(0, MAX_ATTACHMENT_NAME_CHARS);
  const out: MessageAttachment = { kind, name, path };
  if (typeof o.size === 'number' && Number.isFinite(o.size) && o.size >= 0) {
    out.size = Math.round(o.size);
  }
  if (typeof o.mime === 'string' && o.mime.trim()) out.mime = o.mime.trim().slice(0, 120);
  if (typeof o.file === 'string' && SAFE_IMAGE_FILE_RE.test(o.file.trim())) {
    out.file = o.file.trim();
  }
  return out;
}

/** 解析数组或数据库 JSON 列；坏值 / 非数组返回 null，空数组返回 [] */
export function parseMessageAttachments(raw: unknown): MessageAttachment[] | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(value)) return null;
  const out: MessageAttachment[] = [];
  for (const item of value) {
    const a = toMessageAttachment(item);
    if (!a) continue;
    out.push(a);
    if (out.length >= MAX_MESSAGE_ATTACHMENTS) break;
  }
  return out;
}
