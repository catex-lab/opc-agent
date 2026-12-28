/**
 * 附件 / 片段预览条（Phase 2）。
 *
 * 图片仍交给父层的 ImageViewer（闸门已钉住它）；这里只画文件 chip 与片段卡，
 * 并提供一个诚实的轻量预览：拿到文本就显示文本，拿不到就说明「用系统程序打开」，
 * 绝不拿着路径假装有内容。
 */
import { useState } from 'react';
import { Dialog } from 'tdesign-react';
import {
  ExternalLink,
  FileCode2,
  FileText,
  FileVideo,
  FolderOpen,
  Image as ImageIcon,
  Maximize2,
  X,
} from 'lucide-react';
import { DialogCloseButton } from '../DialogCloseButton';
import { useTranslation } from '../../i18n';
import { formatSize, type Attachment } from './composerModel';

interface ComposerAttachmentsProps {
  attachments: Attachment[];
  onRemove: (path: string) => void;
  onClear: () => void;
  /** 展开片段回正文：全文回填 + 聚焦，并把片段卡移除 */
  onExpandSnippet: (a: Attachment) => void;
  onPreviewImage: (url?: string) => void;
}

function iconOf(kind: Attachment['kind']) {
  if (kind === 'image') return ImageIcon;
  if (kind === 'video') return FileVideo;
  if (kind === 'folder') return FolderOpen;
  if (kind === 'snippet') return FileCode2;
  return FileText;
}

export function ComposerAttachments({
  attachments,
  onRemove,
  onClear,
  onExpandSnippet,
  onPreviewImage,
}: ComposerAttachmentsProps) {
  const { t } = useTranslation();
  const [previewing, setPreviewing] = useState<Attachment | null>(null);
  if (attachments.length === 0) return null;

  const previewText = previewing?.text ?? previewing?.textPreview;

  return (
    <>
      <div className="tcv2-glassrow mb-2 flex flex-wrap items-center gap-1.5 px-3 py-2" data-attachments>
        {attachments.map(a => {
          if (a.kind === 'image' && a.previewUrl) {
            return (
              <span
                key={a.path}
                data-tip={a.path}
                data-attachment={a.path}
                data-attachment-kind={a.kind}
                className="group relative h-14 w-14 overflow-hidden rounded-lg border"
                style={{ borderColor: 'var(--td-component-border)' }}
              >
                <button
                  type="button"
                  onClick={() => onPreviewImage(a.previewUrl)}
                  data-tip={t('chat.input.previewImage', { name: a.name })}
                  aria-label={t('chat.input.previewImage', { name: a.name })}
                  className="h-full w-full"
                >
                  <img src={a.previewUrl} alt={a.name} className="h-full w-full object-cover" />
                </button>
                <button
                  type="button"
                  onClick={() => onRemove(a.path)}
                  data-tip={t('chat.input.removeAttachment')}
                  aria-label={t('chat.input.removeAttachmentNamed', { name: a.name })}
                  className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full transition-opacity hover:bg-[var(--tc-hover-chrome)] sm:opacity-0 sm:group-hover:opacity-100"
                  style={{ backgroundColor: 'var(--td-bg-color-secondarycontainer)' }}
                >
                  <X size={10} />
                </button>
              </span>
            );
          }

          if (a.kind === 'snippet') {
            return (
              <span
                key={a.path}
                data-attachment={a.path}
                data-attachment-kind="snippet"
                className="opc-composer-snippet flex max-w-[300px] items-center gap-1.5 rounded-lg px-2 py-1 text-caption"
                style={{ backgroundColor: 'var(--td-bg-color-secondarycontainer)' }}
              >
                <FileCode2 size={12} className="shrink-0" style={{ color: 'var(--td-brand-color)' }} />
                <span className="min-w-0 truncate" data-tip={a.name}>
                  {a.name}
                </span>
                <span className="shrink-0 tabular-nums opacity-60">{formatSize(a.size)}</span>
                <button
                  type="button"
                  data-attachment-preview
                  onClick={() => setPreviewing(a)}
                  data-tip={t('chat.input.snippetPreview')}
                  aria-label={t('chat.input.snippetPreview')}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-[var(--tc-hover-chrome)]"
                >
                  <Maximize2 size={11} />
                </button>
                <button
                  type="button"
                  data-attachment-expand
                  onClick={() => onExpandSnippet(a)}
                  data-tip={t('chat.input.snippetExpand')}
                  className="shrink-0 underline-offset-2 hover:underline"
                  style={{ color: 'var(--td-brand-color)' }}
                >
                  {t('chat.input.snippetExpandShort')}
                </button>
                <button
                  type="button"
                  onClick={() => onRemove(a.path)}
                  data-tip={t('chat.input.removeAttachment')}
                  aria-label={t('chat.input.removeAttachmentNamed', { name: a.name })}
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full hover:bg-[var(--tc-hover-chrome)]"
                >
                  <X size={10} />
                </button>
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
              className="flex max-w-[260px] items-center gap-1.5 rounded-lg px-2 py-1 text-caption"
              style={{
                backgroundColor: 'var(--td-bg-color-secondarycontainer)',
                color: 'var(--td-text-color-secondary)',
              }}
            >
              <Icon size={12} className="shrink-0" />
              <button
                type="button"
                data-attachment-preview
                onClick={() => setPreviewing(a)}
                data-tip={t('chat.input.filePreview', { name: a.name })}
                className="min-w-0 truncate text-left hover:underline"
              >
                {a.name}
              </button>
              {a.size > 0 && (
                <span className="shrink-0 tabular-nums opacity-60">{formatSize(a.size)}</span>
              )}
              <button
                type="button"
                onClick={() => onRemove(a.path)}
                data-tip={t('chat.input.removeAttachment')}
                aria-label={t('chat.input.removeAttachmentNamed', { name: a.name })}
                className="ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full hover:bg-[var(--tc-hover-chrome)]"
              >
                <X size={10} />
              </button>
            </span>
          );
        })}
        <button
          type="button"
          onClick={onClear}
          className="text-caption underline-offset-2 hover:underline"
          style={{ color: 'var(--td-text-color-placeholder)' }}
          data-attach-clear
        >
          {t('chat.input.clear')}
        </button>
      </div>

      <Dialog
        header={previewing?.name ?? ''}
        visible={!!previewing}
        onClose={() => setPreviewing(null)}
        closeBtn={<DialogCloseButton label={t('dialog.close')} onClick={() => setPreviewing(null)} />}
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
              {previewing?.textTruncated && (
                <p className="mt-2 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  {t('chat.input.previewTruncated')}
                </p>
              )}
            </>
          ) : (
            <div className="flex flex-col items-start gap-3 py-4">
              <p className="text-body" style={{ color: 'var(--td-text-color-secondary)' }}>
                {t('chat.input.previewFallback', { path: previewing?.path ?? '' })}
              </p>
              <button
                type="button"
                data-attachment-open-external
                onClick={() => {
                  const bridge = (
                    window as unknown as { opc?: { openPath?: (path: string) => Promise<string> } }
                  ).opc;
                  void bridge?.openPath?.(previewing?.path ?? '');
                }}
                className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-caption hover:bg-[var(--tc-hover-chrome)]"
                style={{ color: 'var(--td-brand-color)' }}
              >
                <ExternalLink size={13} /> {t('chat.input.openWithSystem')}
              </button>
            </div>
          )}
        </div>
      </Dialog>
    </>
  );
}
