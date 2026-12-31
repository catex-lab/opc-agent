/**
 * 附件胶囊行（Phase 2；2026-12-31 统一胶囊化）。
 *
 * 图片 / 文件 / 文件夹与引用、长文统一成同一种紧凑胶囊：图标（图片用 18px
 * 缩略图）+ 单行截断名称（+ 小字大小），悬停浮出白底预览卡（图片放大图 /
 * 文件路径），悬停时左端图标位换成 ×。图片点击交给父层 ImageViewer（闸门已
 * 钉住它）；文件/长文点击打开预览弹层：拿到文本就显示文本，拿不到就说明
 * 「用系统程序打开」，绝不拿着路径假装有内容。
 *
 * 2026-12-31：`kind === 'snippet'`（粘贴的长文）由 `ComposerSnippets` 渲染
 * 成上下文区的长文胶囊；本组件只负责图片/文件/文件夹。
 */
import { useState } from 'react';
import { Dialog } from 'tdesign-react';
import {
  ExternalLink,
  FileText,
  FileVideo,
  FolderOpen,
  Image as ImageIcon,
  X,
} from 'lucide-react';
import { DialogCloseButton } from '../DialogCloseButton';
import { useTranslation } from '../../i18n';
import { formatSize, type Attachment } from './composerModel';

interface ComposerAttachmentsProps {
  attachments: Attachment[];
  onRemove: (path: string) => void;
  onClear: () => void;
  /** 保留：片段已挪走，这里只为兼容调用方签名 */
  onExpandSnippet?: (a: Attachment) => void;
  onPreviewImage: (url?: string) => void;
}

function iconOf(kind: Attachment['kind']) {
  if (kind === 'image') return ImageIcon;
  if (kind === 'video') return FileVideo;
  if (kind === 'folder') return FolderOpen;
  return FileText;
}

/** 文件 / 片段共用的预览弹窗：拿到文本就显示全文，拿不到就给系统打开入口 */
export function AttachmentPreviewDialog({
  attachment,
  onClose,
  onExpand,
}: {
  attachment: Attachment | null;
  onClose: () => void;
  /** 片段专用：把全文展开回正文（在弹层里给入口，胶囊上不再常驻按钮） */
  onExpand?: () => void;
}) {
  const { t } = useTranslation();
  const previewText = attachment?.text ?? attachment?.textPreview;
  return (
    <Dialog
      header={attachment?.name ?? ''}
      visible={!!attachment}
      onClose={onClose}
      closeBtn={<DialogCloseButton label={t('dialog.close')} onClick={onClose} />}
      width={720}
      footer={false}
      className="opc-attachment-preview"
    >
      <div data-attachment-preview-body className="tc-scroll-fade max-h-[min(560px,70vh)] overflow-auto">
        {previewText ? (
          <>
            <pre
              data-attachment-preview-text
              className="whitespace-pre-wrap break-words text-caption"
              style={{ fontFamily: 'var(--font-mono)', lineHeight: '20px' }}
            >
              {previewText}
            </pre>
            {attachment?.textTruncated && (
              <p className="mt-2 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                {t('chat.input.previewTruncated')}
              </p>
            )}
          </>
        ) : (
          <div className="flex flex-col items-start gap-3 py-4">
            <p className="text-body" style={{ color: 'var(--td-text-color-secondary)' }}>
              {t('chat.input.previewFallback', { path: attachment?.path ?? '' })}
            </p>
            <button
              type="button"
              data-attachment-open-external
              onClick={() => {
                const bridge = (
                  window as unknown as { opc?: { openPath?: (path: string) => Promise<string> } }
                ).opc;
                void bridge?.openPath?.(attachment?.path ?? '');
              }}
              className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-caption hover:bg-[var(--tc-hover-chrome)]"
              style={{ color: 'var(--td-brand-color)' }}
            >
              <ExternalLink size={13} /> {t('chat.input.openWithSystem')}
            </button>
          </div>
        )}
        {onExpand && (
          <div className="mt-3 flex justify-end">
            <button
              type="button"
              data-attachment-expand
              onClick={onExpand}
              className="rounded-lg px-3 py-1.5 text-caption hover:bg-[var(--tc-hover-chrome)]"
              style={{ color: 'var(--td-brand-color)' }}
            >
              {t('chat.quote.expandToBody')}
            </button>
          </div>
        )}
      </div>
    </Dialog>
  );
}

export function ComposerAttachments({
  attachments,
  onRemove,
  onClear,
  onPreviewImage,
}: ComposerAttachmentsProps) {
  const { t } = useTranslation();
  const [previewing, setPreviewing] = useState<Attachment | null>(null);
  const files = attachments.filter(a => a.kind !== 'snippet');
  if (files.length === 0) return null;

  return (
    <>
      <div className="opc-chip-row" data-attachments>
        {files.map(a => {
          if (a.kind === 'image' && a.previewUrl) {
            return (
              <span
                key={a.path}
                data-tip={a.path}
                data-attachment={a.path}
                data-attachment-kind={a.kind}
                className="opc-chip opc-chip-img"
              >
                <span className="opc-chip-thumb" aria-hidden="true">
                  <img src={a.previewUrl} alt="" />
                </span>
                <button
                  type="button"
                  onClick={() => onPreviewImage(a.previewUrl)}
                  data-tip={t('chat.input.previewImage', { name: a.name })}
                  aria-label={t('chat.input.previewImage', { name: a.name })}
                  className="opc-chip-label"
                >
                  {a.name}
                </button>
                <button
                  type="button"
                  onClick={() => onRemove(a.path)}
                  data-tip={t('chat.input.removeAttachment')}
                  aria-label={t('chat.input.removeAttachmentNamed', { name: a.name })}
                  className="opc-chip-x"
                >
                  <X size={12} />
                </button>
                <span className="opc-chip-pop" role="tooltip">
                  <span className="opc-chip-pop-head">
                    <ImageIcon size={12} aria-hidden="true" />
                    {a.name}
                  </span>
                  <span className="opc-chip-pop-img">
                    <img src={a.previewUrl} alt={a.name} />
                  </span>
                  <span className="opc-chip-pop-note">
                    {t('chat.input.previewImage', { name: a.name })}
                  </span>
                </span>
              </span>
            );
          }

          const Icon = iconOf(a.kind);
          return (
            <span
              key={a.path}
              data-tip={a.path}
              data-attachment={a.path}
              data-attachment-kind={a.kind}
              className="opc-chip"
            >
              <span className="opc-chip-ic" aria-hidden="true">
                <Icon size={12} />
              </span>
              <button
                type="button"
                data-attachment-preview
                onClick={() => setPreviewing(a)}
                data-tip={t('chat.input.filePreview', { name: a.name })}
                className="opc-chip-label"
              >
                {a.name}
              </button>
              {a.size > 0 && (
                <span className="opc-chip-meta">{formatSize(a.size)}</span>
              )}
              <button
                type="button"
                onClick={() => onRemove(a.path)}
                data-tip={t('chat.input.removeAttachment')}
                aria-label={t('chat.input.removeAttachmentNamed', { name: a.name })}
                className="opc-chip-x"
              >
                <X size={12} />
              </button>
              <span className="opc-chip-pop" role="tooltip">
                <span className="opc-chip-pop-head">
                  <Icon size={12} aria-hidden="true" />
                  {a.name}
                </span>
                <span className="opc-chip-pop-text">{a.path}</span>
                <span className="opc-chip-pop-note">
                  {t('chat.input.filePreview', { name: a.name })}
                </span>
              </span>
            </span>
          );
        })}
        <button
          type="button"
          onClick={onClear}
          className="opc-chip-clear"
          data-attach-clear
        >
          {t('chat.input.clear')}
        </button>
      </div>

      <AttachmentPreviewDialog attachment={previewing} onClose={() => setPreviewing(null)} />
    </>
  );
}
