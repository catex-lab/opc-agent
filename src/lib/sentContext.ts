/**
 * 已发送用户消息里的上下文解析（2026-12-31）。
 *
 * 发送时 composerModel.buildMessage 把「正文 → [片段] → [附件]」按固定顺序拼进
 * message.content（落库协议不变，模型输入、群聊、工作流、老消息全部照旧）。
 * 气泡里要显示成胶囊，就得在渲染时把末尾这两段摘出来，正文只留用户自己写的字：
 *
 *   body           用户正文（喂给 UserMessageBody）
 *   attachments    [片段] → snippet（带全文，可预览）；[附件] → image / file（按扩展名）
 *
 * 只认 buildMessage 生成的**末尾**结构（从尾部向前剥），正文里用户自己写的
 * `[附件]` 字样不会被误摘。
 *
 * 2026-12-31 起：新消息在 `messages.attachments` 里还有一份结构化清单
 * （带 kind/size，图片项带已上传的内容寻址 `file`）。有结构化清单时**以它为准**
 * 还原附件（缩略图才拿得到服务端图片），正文里的 `[附件]` 段照旧剥掉；
 * 长文片段仍从正文 `[片段]` 段解析（结构化清单里没有它）。老消息退回纯正文解析。
 */
import type { Attachment } from '../components/composer/composerModel';
import type { MessageAttachment } from '../../shared/messageAttachments';

export interface SentContext {
  /** 去掉 [片段] / [附件] 段之后的用户正文 */
  body: string;
  /** 按发送顺序：片段在前、附件在后 */
  attachments: Attachment[];
}

const IMAGE_NAME_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;

/** 结构化附件 → 渲染层 Attachment；图片有服务端文件名时顺带填好预览地址 */
export function attachmentFromMessage(a: MessageAttachment): Attachment {
  const url = a.file ? `/api/images/${a.file}` : undefined;
  return {
    path: a.path,
    name: a.name,
    size: a.size ?? 0,
    kind: a.kind,
    previewUrl: url,
    servedFile: a.file,
  };
}

export function parseSentContext(
  content: string,
  structured?: readonly MessageAttachment[] | null
): SentContext {
  let body = content;
  const parsedAttachments: Attachment[] = [];

  // 1) 尾部 [附件]\n- path...
  const attachMatch = /\n\n\[附件\]\n((?:- [^\n]+(?:\n|$))+)$/.exec(body);
  if (attachMatch) {
    const paths = attachMatch[1]
      .split('\n')
      .map(line => line.replace(/^- /, '').trim())
      .filter(Boolean);
    for (const p of paths) {
      const name = p.split(/[\\/]/).pop() || p;
      parsedAttachments.push({
        path: p,
        name,
        size: 0,
        kind: IMAGE_NAME_RE.test(name) ? 'image' : 'file',
      });
    }
    body = body.slice(0, attachMatch.index);
  }

  // 2) 紧邻其前的 [片段]\n--- name ---\ntext（多段用空行分隔）
  const snippets: Attachment[] = [];
  const snipMatch = /\n\n\[片段\]\n([\s\S]+)$/.exec(body);
  if (snipMatch) {
    const blocks = snipMatch[1].split(/\n\n(?=--- )/);
    for (const block of blocks) {
      const m = /^--- ([\s\S]*?) ---\n([\s\S]*)$/.exec(block);
      if (!m) continue;
      const text = m[2];
      snippets.push({
        path: `snippet:${m[1]}`,
        name: m[1],
        size: text.length,
        kind: 'snippet',
        text,
      });
    }
    if (snippets.length) body = body.slice(0, snipMatch.index);
  }

  // 3) 附件：结构化清单优先（带缩略图信息），没有就退回正文解析
  const attachments: Attachment[] = [...snippets];
  if (structured && structured.length > 0) {
    for (const a of structured) attachments.push(attachmentFromMessage(a));
  } else {
    attachments.push(...parsedAttachments);
  }

  return { body: body.trimEnd(), attachments };
}
