/**
 * 附件 → 原生图片块（B3 起）。
 *
 * ## 为什么需要这一层
 *
 * 2026-12-10 之前，前端把附件写成一段纯文本（`[附件]\n- C:\...\a.png`）塞进
 * 消息正文，服务端**从不读文件**。于是所有通道都拿不到图片字节：ACP Agent
 * 明明在 `initialize` 里声明了 `promptCapabilities.image`，我们却只给它一行路径。
 * 这就是缺口 G3（「图片在所有通道都被丢弃」）。
 *
 * 这里只做一件事：把「用户附了哪些文件」变成端口能消费的 `image` 块。
 * 判断与读盘分开（`pickImageAttachments` 纯函数 / `buildImageBlocks` 注入读盘），
 * 闸门可以直接喂清单断言，不必真的碰磁盘。
 *
 * ## 刻意不做的
 *
 * - **不猜 mime**：只认扩展名白名单，认不出就当普通附件（不进 image 块）。
 * - **不吞失败**：读不到 / 超限的文件返回一条 `skipped` 原因，由调用方写进
 *   正文一行说明。悄悄丢掉图片，用户会以为发出去了。
 * - **不处理非图片**：PDF / 视频等各家参数差异大且没有 A 级证据，仍走原文本路径。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 前端传来的附件描述（只列用得上的字段） */
export interface AttachmentRef {
  name?: string;
  path: string;
  /** 前端已知的 mime；缺省时按扩展名推 */
  mime?: string;
}

/** 端口消费的图片块（与 engine/types.ts 的 InputBlock.image 同形） */
export interface ImageInputBlock {
  type: 'image';
  mimeType: string;
  data: string;
}

/**
 * 单条消息的附件条数上限。与前端输入区的 `MAX_ATTACHMENTS` 同值。
 *
 * 服务端也挡一道的理由：这个字段现在**不止输入区会发**（群聊、工作流、
 * 派发接口都能带），挡不住就等于允许脚本一次塞几百个路径让我们逐个读盘。
 */
export const MAX_ATTACHMENTS = 10;

/**
 * 把请求体里的附件清单归一成 `AttachmentRef[]`。
 *
 * 三个入口（单聊 `/api/chat`、群聊 `/api/group-chat`、工作流 `/api/workflow/run`）
 * 共用这一份：以前只有单聊解析，群聊/工作流**整个字段都不认**，附件只能以
 * 正文里那行 `[附件]\n- path` 的纯文本形式到达成员 —— 图片因此全部退化成路径。
 *
 * 宽松过滤（不 400）与单聊历史行为一致：坏条目丢掉，好条目照常发。
 * 但**去重按路径**，同一张图挂两次只读一次盘。
 */
export function parseAttachmentRefs(raw: unknown): AttachmentRef[] {
  if (!Array.isArray(raw)) return [];
  const out: AttachmentRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const p = typeof o.path === 'string' ? o.path.trim() : '';
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push({
      name: typeof o.name === 'string' && o.name.trim() ? o.name.trim() : undefined,
      path: p,
      mime: typeof o.mime === 'string' && o.mime.trim() ? o.mime.trim() : undefined,
    });
    if (out.length >= MAX_ATTACHMENTS) break;
  }
  return out;
}

/** 单张图片上限：8MB。base64 后约 10.7MB，超过多数 Agent 的报文上限。 */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};

/** 按扩展名推 mime；认不出返回 null（= 不是我们敢当图片发的东西）。 */
export function imageMimeOf(ref: AttachmentRef): string | null {
  const declared = typeof ref.mime === 'string' ? ref.mime.toLowerCase().trim() : '';
  if (declared.startsWith('image/')) {
    // 前端声明的 mime 只在扩展名认不出时兜底 —— 但 .svg 这类「图片」多数
    // Agent 不接受，白名单外一律不当图片发。
    const byExt = MIME_BY_EXT[extOf(ref.path)];
    return byExt ?? (declared === 'image/svg+xml' ? null : declared);
  }
  return MIME_BY_EXT[extOf(ref.path)] ?? null;
}

function extOf(p: string): string {
  const i = p.lastIndexOf('.');
  return i < 0 ? '' : p.slice(i).toLowerCase();
}

/** 纯函数：挑出可以当图片发的附件；其余原样留给文本通道。 */
export function pickImageAttachments(
  refs: readonly AttachmentRef[] | null | undefined
): Array<{ ref: AttachmentRef; mimeType: string }> {
  if (!Array.isArray(refs)) return [];
  const out: Array<{ ref: AttachmentRef; mimeType: string }> = [];
  for (const ref of refs) {
    if (!ref || typeof ref.path !== 'string' || !ref.path.trim()) continue;
    const mimeType = imageMimeOf(ref);
    if (mimeType) out.push({ ref, mimeType });
  }
  return out;
}

export interface ImagePlan {
  blocks: ImageInputBlock[];
  /** 被跳过的图片与原因；调用方要把它写进正文，别静默丢 */
  skipped: Array<{ path: string; reason: string }>;
}

/**
 * 读盘并编码。`readFile` 注入（默认 node:fs/promises）——闸门用假读取器测
 * 超限 / 读失败两条分支，不必造真文件。
 */
export async function buildImageBlocks(
  refs: readonly AttachmentRef[] | null | undefined,
  readFile: (path: string) => Promise<Uint8Array> = async p => {
    const { readFile: rf } = await import('node:fs/promises');
    return rf(p);
  }
): Promise<ImagePlan> {
  const plan: ImagePlan = { blocks: [], skipped: [] };
  for (const { ref, mimeType } of pickImageAttachments(refs)) {
    try {
      const bytes = await readFile(ref.path);
      if (bytes.byteLength === 0) {
        plan.skipped.push({ path: ref.path, reason: '文件为空' });
        continue;
      }
      if (bytes.byteLength > MAX_IMAGE_BYTES) {
        plan.skipped.push({
          path: ref.path,
          reason: `超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB`,
        });
        continue;
      }
      plan.blocks.push({
        type: 'image',
        mimeType,
        data: Buffer.from(bytes).toString('base64'),
      });
    } catch (err) {
      plan.skipped.push({ path: ref.path, reason: (err as Error).message || '读取失败' });
    }
  }
  return plan;
}

/** 被跳过的图片要留一行可读说明，接在正文后面（不改动原文）。 */
export function skippedNote(
  skipped: readonly { path: string; reason: string }[],
  label = '图片未内联'
): string {
  if (skipped.length === 0) return '';
  const lines = skipped.map(s => `- ${s.path}（${s.reason}）`);
  return `\n\n[${label}]\n${lines.join('\n')}`;
}

// ============================================================================
// 附件路径边界（P0：防止请求体里的任意路径被读盘并带进模型报文）
// ============================================================================

/** 明显是凭据的文件名：即使落在允许根内也拒绝（`.env` / 私钥 / 证书）。 */
const SENSITIVE_NAME_RE = /^(\.env(\..*)?|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?)$|\.(key|pem|p12|pfx)$/i;

/** 允许读取附件的默认根：会话 cwd + 用户常用可见目录 + 剪贴板粘贴目录。 */
export function defaultAttachmentRoots(cwd?: string | null): string[] {
  const roots: string[] = [];
  if (typeof cwd === 'string' && cwd.trim()) roots.push(cwd.trim());
  const home = os.homedir();
  for (const name of ['Desktop', 'Downloads', 'Documents', 'Pictures', 'Videos']) {
    roots.push(path.join(home, name));
  }
  // 剪贴板图片由主进程写到 temp/opc-paste（见 electron/main.ts）
  roots.push(path.join(os.tmpdir(), 'opc-paste'));
  // 显式配置的额外根（多个用系统 path 分隔符分隔）
  const extra = process.env.OPC_ATTACHMENT_ROOTS;
  if (extra) {
    for (const p of extra.split(path.delimiter)) {
      if (p.trim()) roots.push(p.trim());
    }
  }
  return [...new Set(roots.map(r => path.resolve(r)))];
}

/** 大小写口径跟随平台（Windows 不区分大小写）。 */
function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(target: string, root: string): boolean {
  const t = normalizeForCompare(target);
  const r = normalizeForCompare(root);
  return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/** 若文件存在，用 realpath 消掉符号链接；不存在时退回词法路径。 */
function realOrResolved(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * 把附件清单分成「允许读取」与「被边界拦下」两组。
 *
 * 规则：路径必须落在 defaultAttachmentRoots 的某个根内（词法或 realpath 任一
 * 命中都算，防符号链接逃逸误杀）；敏感文件名一律拒绝。被拒绝的带原因返回，
 * 由调用方写进 skippedNote，不静默丢。
 */
export function partitionAttachmentsByRoots(
  refs: readonly AttachmentRef[] | null | undefined,
  roots: readonly string[]
): { allowed: AttachmentRef[]; skipped: Array<{ path: string; reason: string }> } {
  const allowed: AttachmentRef[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  if (!Array.isArray(refs)) return { allowed, skipped };
  const resolvedRoots = roots.map(r => path.resolve(r));
  for (const ref of refs) {
    if (!ref || typeof ref.path !== 'string' || !ref.path.trim()) continue;
    if (SENSITIVE_NAME_RE.test(path.basename(ref.path))) {
      skipped.push({ path: ref.path, reason: '凭据类文件不允许作为附件内联' });
      continue;
    }
    const real = realOrResolved(ref.path);
    const within = resolvedRoots.some(root => isInsideRoot(ref.path, root) || isInsideRoot(real, root));
    if (!within) {
      skipped.push({ path: ref.path, reason: '路径不在允许的附件目录内' });
      continue;
    }
    allowed.push(ref);
  }
  return { allowed, skipped };
}

// ============================================================================
// 资源块（B8）：非图片附件里「能当文本读」的那一类
// ============================================================================

/**
 * 单份文本附件内联上限：256KB。
 *
 * 为什么不是 8MB（图片那条）：文本会原样进 prompt，256KB 已经约 6 万 token，
 * 再多就不是「附一份文件」而是「把仓库塞进去」。超限的仍走路径，并留一行原因。
 */
export const MAX_RESOURCE_TEXT_BYTES = 256 * 1024;

/** 一轮里所有文本附件加起来的上限：1MB（多份文件别把上下文一次撑爆）。 */
export const MAX_RESOURCE_TOTAL_BYTES = 1024 * 1024;

/** 端口消费的资源块（与 engine/types.ts 的 PromptBlock.resource 同形） */
export interface ResourceInputBlock {
  type: 'resource';
  uri: string;
  mimeType?: string;
  text?: string;
}

/** 资源块计划：与图片计划同形，但块类型不同（不能共用 ImagePlan） */
export interface ResourcePlan {
  blocks: ResourceInputBlock[];
  skipped: Array<{ path: string; reason: string }>;
}

/**
 * 能安全当文本读的扩展名。
 *
 * 只收**纯文本**：PDF / docx / xlsx 这些是二进制容器，按 UTF-8 读出来是乱码，
 * 假装「内联了文件」比只给路径更糟 —— 模型会基于乱码下结论。
 */
const TEXT_EXTS = new Set([
  '.md', '.markdown', '.txt', '.log', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini',
  '.csv', '.tsv', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go',
  '.java', '.kt', '.c', '.h', '.cpp', '.hpp', '.cs', '.rb', '.php', '.swift',
  '.css', '.scss', '.less', '.html', '.htm', '.xml', '.svg', '.sh', '.bash', '.bat',
  '.ps1', '.sql', '.vue', '.svelte', '.env', '.gitignore', '.dockerfile',
]);

const TEXT_MIME_RE = /^text\//i;

/** 这份附件能不能当文本内联（图片走图片通道，不在这里）。 */
export function isTextLikeAttachment(ref: AttachmentRef): boolean {
  if (imageMimeOf(ref)) return false;
  const declared = typeof ref.mime === 'string' ? ref.mime.trim() : '';
  if (declared && TEXT_MIME_RE.test(declared)) return true;
  const ext = extOf(ref.path);
  if (TEXT_EXTS.has(ext)) return true;
  // 无扩展名但声明了 json/yaml 一类：只在明确声明时认，不猜
  return /^(application\/(json|xml|x-yaml|yaml|toml))$/i.test(declared);
}

/**
 * 路径 → `file://` URI。
 *
 * Windows 盘符必须变成 `file:///C:/...`（三斜杠）：ACP 的 TextResourceContents
 * 要的是 URI，`C:/x` 会被当成 scheme `c`。反斜杠统一转正斜杠，其余字符不做
 * 百分号编码 —— 各家对 `#`/空格的处理不一致，编码过的路径反而更难对上。
 */
export function toFileUri(p: string): string {
  const norm = p.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(norm)) return `file:///${norm}`;
  if (norm.startsWith('/')) return `file://${norm}`;
  return `file:///${norm}`;
}

/**
 * 把「能当文本读」的附件变成原生资源块。
 *
 * 与图片通道**并列**而不是替代：同一个文件只会走其中一条（`isTextLikeAttachment`
 * 先排除图片）。读不到 / 超限都返回 skipped 原因，由调用方写进正文 —— 悄悄丢
 * 一份附件，用户会以为发出去了。
 */
export async function buildResourceBlocks(
  refs: readonly AttachmentRef[] | null | undefined,
  readFile: (path: string) => Promise<Uint8Array> = async p => {
    const { readFile: rf } = await import('node:fs/promises');
    return rf(p);
  }
): Promise<ResourcePlan> {
  const plan: ResourcePlan = { blocks: [], skipped: [] };
  if (!Array.isArray(refs)) return plan;
  let total = 0;
  for (const ref of refs) {
    if (!ref || typeof ref.path !== 'string' || !ref.path.trim()) continue;
    if (!isTextLikeAttachment(ref)) continue;
    try {
      const bytes = await readFile(ref.path);
      if (bytes.byteLength === 0) {
        plan.skipped.push({ path: ref.path, reason: '文件为空' });
        continue;
      }
      if (bytes.byteLength > MAX_RESOURCE_TEXT_BYTES) {
        plan.skipped.push({
          path: ref.path,
          reason: `超过 ${Math.round(MAX_RESOURCE_TEXT_BYTES / 1024)}KB`,
        });
        continue;
      }
      if (total + bytes.byteLength > MAX_RESOURCE_TOTAL_BYTES) {
        plan.skipped.push({ path: ref.path, reason: '本轮附件总量超限' });
        continue;
      }
      total += bytes.byteLength;
      plan.blocks.push({
        type: 'resource',
        uri: toFileUri(ref.path),
        ...(ref.mime ? { mimeType: ref.mime } : {}),
        text: Buffer.from(bytes).toString('utf-8'),
      });
    } catch (err) {
      plan.skipped.push({ path: ref.path, reason: (err as Error).message || '读取失败' });
    }
  }
  return plan;
}
