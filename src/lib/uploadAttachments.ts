/**
 * 发送前把图片附件上传到服务端内容寻址图片库（2026-12-31）。
 *
 * 为什么发送前就传：气泡里的缩略图必须刷新后还在。正文 `[附件]\n- path`
 * 只有本机路径，换台机器 / 文件被挪走就裂了；上传后落成
 * `data/images/<hash>.<ext>`，由 `/api/images/:file` 长期托管，结构化附件清单
 * 里记下这个 `file` 即可。
 *
 * 任何一张失败都只是**降级**（该条不带 `file`，气泡退回图标形态），
 * 绝不阻断整条消息发送 —— 用户要发的话不能因为缩略图传不上去就发不出去。
 */
import { api } from '../api';
import type { Attachment } from '../components/composer/composerModel';

const SAFE_FILE_RE = /^[a-f0-9]{16,64}\.(png|jpg|jpeg|webp|gif)$/i;

/** 返回 `附件 path → 服务端文件名`（只含上传成功的图片） */
export async function uploadAttachmentImages(
  list: readonly Attachment[]
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const a of list) {
    if (a.kind !== 'image' || !a.sourceFile) continue;
    try {
      const res = await api.post('/api/attachments/image', {
        headers: { 'Content-Type': a.sourceFile.type || 'image/png' },
        body: a.sourceFile,
      });
      if (!res.ok) continue;
      const data = (await res.json()) as { file?: unknown };
      if (typeof data.file === 'string' && SAFE_FILE_RE.test(data.file)) {
        out.set(a.path, data.file);
      }
    } catch {
      /* 上传失败：该附件不带 file，气泡退回图标，不阻断发送 */
    }
  }
  return out;
}
