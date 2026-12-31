/**
 * 发送后用户气泡里的附件 / 长文胶囊（2026-12-31）。
 *
 * 与输入区同一套胶囊形态（`tc-msg-chip`，用气泡前景色 --tc-on-brand）：
 * 图标 + 单行截断名称 + 小字元信息；悬停浮出白底卡（长文看全文 / 文件看路径），
 * 点击打开预览弹层（复用 AttachmentPreviewDialog）。引用胶囊由 ChatMessages
 * 自己渲染（要拿 messageId 定位原文），这里只负责从 [片段] / [附件] 解析出的项。
 */
import { useState } from 'react';
import {
  FileCode2,
  FileText,
  FileVideo,
  FolderOpen,
  Image as ImageIcon,
} from 'lucide-react';
import { useTranslation } from '../i18n';
import { formatSize, type Attachment } from './composer/composerModel';
import { AttachmentPreviewDialog } from './composer/ComposerAttachments';

function iconOf(kind: Attachment['kind']) {
  if (kind === 'image') return ImageIcon;
  if (kind === 'video') return FileVideo;
  if (kind === 'folder') return FolderOpen;
  if (kind === 'snippet') return FileCode2;
  return FileText;
}

export function SentAttachmentChips({ attachments }: { attachments: Attachment[] }) {
  const { t } = useTranslation();
  const [previewing, setPreviewing] = useState<Attachment | null>(null);
  if (attachments.length === 0) return null;

  return (
    <>
      {attachments.map(a => {
        const Icon = iconOf(a.kind);
        const isSnippet = a.kind === 'snippet';
        const chars = a.text?.length ?? 0;
        const lines = a.text ? a.text.split('\n').length : 0;
        // 图片附件已上传到内容寻址图片库 → 显示真实缩略图；否则退回图标
        const thumbUrl = a.kind === 'image' && a.servedFile ? `/api/images/${a.servedFile}` : null;
        return (
          <button
            key={a.path}
            type="button"
            data-msg-attachment
            data-msg-attachment-kind={a.kind}
            className="tc-msg-chip"
            onClick={() => setPreviewing(a)}
          >
            {thumbUrl ? (
              <span className="tc-msg-chip-thumb" aria-hidden="true">
                <img src={thumbUrl} alt="" />
              </span>
            ) : (
              <span className="tc-msg-chip-ic" aria-hidden="true">
                <Icon size={12} />
              </span>
            )}
            <span className="tc-msg-chip-label">{a.name}</span>
            {isSnippet ? (
              <span className="tc-msg-chip-meta">{t('chat.quote.snippetChars', { n: chars })}</span>
            ) : a.size > 0 ? (
              <span className="tc-msg-chip-meta">{formatSize(a.size)}</span>
            ) : null}
            <span className="tc-msg-chip-pop" role="tooltip">
              <span className="tc-msg-chip-pop-cap">
                {isSnippet ? t('chat.quote.snippetMeta', { n: chars, m: lines }) : a.path}
              </span>
              {isSnippet ? (
                <span className="tc-msg-chip-pop-text">{a.text}</span>
              ) : (
                <span className="tc-msg-chip-pop-note">
                  {t('chat.input.filePreview', { name: a.name })}
                </span>
              )}
            </span>
          </button>
        );
      })}
      <AttachmentPreviewDialog attachment={previewing} onClose={() => setPreviewing(null)} />
    </>
  );
}
