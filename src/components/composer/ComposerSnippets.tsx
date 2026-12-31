/**
 * 上下文区的「长文卡」（2026-12-31）。
 *
 * 粘贴的长文（`kind === 'snippet'`）过去被当成附件 chip 混在图片/文件行里，
 * 看不出它是「这条消息的一部分」还是「一个待发文件」。现在它和引用卡同处
 * 输入卡内的上下文区：标题 + 字数/行数 + 两行摘要 + 预览全文 / 展开进正文 / 移除。
 *
 * 选择器保持与旧片段卡一致（`data-attachment-kind="snippet"` /
 * `data-attachment-preview` / `data-attachment-expand`），既有闸门无需改写。
 */
import { useState } from 'react';
import { FileCode2, X } from 'lucide-react';
import { useTranslation } from '../../i18n';
import { AttachmentPreviewDialog } from './ComposerAttachments';
import type { Attachment } from './composerModel';

interface ComposerSnippetsProps {
  snippets: Attachment[];
  onRemove: (path: string) => void;
  /** 展开进正文：全文回填 + 聚焦，并摘掉卡片，避免发送时重复 */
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
            <div
              key={a.path}
              data-attachment={a.path}
              data-attachment-kind="snippet"
              className="opc-snippet-card"
            >
              <div className="opc-snippet-head">
                <span className="opc-snippet-ic" aria-hidden="true">
                  <FileCode2 size={13} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="opc-snippet-title" data-tip={a.name}>
                    {a.name}
                  </div>
                  <div className="opc-snippet-meta" data-snippet-meta>
                    {t('chat.quote.snippetMeta', { n: chars, m: lines })}
                  </div>
                </div>
                <button
                  type="button"
                  className="opc-snippet-x"
                  data-snippet-remove
                  data-tip={t('chat.quote.removeSnippet')}
                  aria-label={t('chat.quote.removeSnippet')}
                  onClick={() => onRemove(a.path)}
                >
                  <X size={12} />
                </button>
              </div>

              <div className="opc-snippet-text">{text}</div>

              <div className="opc-snippet-acts">
                <button
                  type="button"
                  className="opc-snippet-act"
                  data-attachment-preview
                  data-tip={t('chat.input.snippetPreview')}
                  onClick={() => setPreviewing(a)}
                >
                  {t('chat.quote.previewFull')}
                </button>
                <button
                  type="button"
                  className="opc-snippet-act"
                  data-attachment-expand
                  data-tip={t('chat.input.snippetExpand')}
                  onClick={() => onExpand(a)}
                >
                  {t('chat.quote.expandToBody')}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <AttachmentPreviewDialog attachment={previewing} onClose={() => setPreviewing(null)} />
    </>
  );
}
