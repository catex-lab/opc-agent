/**
 * 上下文区的「长文胶囊」（2026-12-31 统一胶囊化）。
 *
 * 粘贴的长文（`kind === 'snippet'`）过去是独立大卡片；现在和引用/图片/文件
 * 统一成一颗紧凑胶囊：代码图标 + 标题（截断）+ 字数，悬停浮出白底全文卡，
 * 点击打开预览弹层（弹层里保留「展开进正文」）。
 *
 * 选择器保持与旧片段卡一致（`data-attachment-kind="snippet"` /
 * `data-attachment-preview` / `data-snippet-remove` / `data-snippet-meta`），
 * 既有闸门只需跟随「展开进正文」挪进预览弹层。
 */
import { useState } from 'react';
import { FileCode2, X } from 'lucide-react';
import { useTranslation } from '../../i18n';
import { AttachmentPreviewDialog } from './ComposerAttachments';
import type { Attachment } from './composerModel';

interface ComposerSnippetsProps {
  snippets: Attachment[];
  onRemove: (path: string) => void;
  /** 展开进正文：全文回填 + 聚焦，并摘掉胶囊，避免发送时重复 */
  onExpand: (a: Attachment) => void;
}

export function ComposerSnippets({ snippets, onRemove, onExpand }: ComposerSnippetsProps) {
  const { t } = useTranslation();
  const [previewing, setPreviewing] = useState<Attachment | null>(null);
  if (snippets.length === 0) return null;

  return (
    <>
      <div className="opc-ctx-snippets" data-snippet-cards>
        {snippets.map(a => {
          const text = a.text ?? '';
          const chars = text.length;
          const lines = text ? text.split('\n').length : 0;
          return (
            <span
              key={a.path}
              data-attachment={a.path}
              data-attachment-kind="snippet"
              className="opc-chip opc-snippet-chip"
            >
              <span className="opc-chip-ic" aria-hidden="true">
                <FileCode2 size={12} />
              </span>
              <button
                type="button"
                className="opc-chip-label"
                data-attachment-preview
                data-tip={t('chat.input.snippetPreview')}
                onClick={() => setPreviewing(a)}
              >
                {a.name}
              </button>
              <span className="opc-chip-meta">{t('chat.quote.snippetChars', { n: chars })}</span>
              <button
                type="button"
                className="opc-chip-x"
                data-snippet-remove
                data-tip={t('chat.quote.removeSnippet')}
                aria-label={t('chat.quote.removeSnippet')}
                onClick={() => onRemove(a.path)}
              >
                <X size={12} />
              </button>
              <span className="opc-chip-pop" role="tooltip">
                <span className="opc-chip-pop-head">
                  <FileCode2 size={12} aria-hidden="true" />
                  <span data-snippet-meta>{t('chat.quote.snippetMeta', { n: chars, m: lines })}</span>
                </span>
                <span className="opc-chip-pop-text">{text}</span>
                <span className="opc-chip-pop-note">{t('chat.quote.snippetHint')}</span>
              </span>
            </span>
          );
        })}
      </div>

      <AttachmentPreviewDialog
        attachment={previewing}
        onClose={() => setPreviewing(null)}
        onExpand={
          previewing
            ? () => {
                const a = previewing;
                setPreviewing(null);
                onExpand(a);
              }
            : undefined
        }
      />
    </>
  );
}
