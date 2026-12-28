/**
 * 结构化引用卡（Phase 2 / A34 升级）。
 *
 * 旧版「引用」直接往正文塞 `> ` 文本：长引用撑满编辑区，还看不出这段话
 * 来自谁。现在引用是一张独立卡：来源 + 摘要常驻，正文区留给用户输入，
 * 发送时才由 composerModel.buildMessage 拼回消息。
 */
import { Quote, X } from 'lucide-react';
import { useTranslation } from '../../i18n';
import type { ComposerQuote } from './composerModel';

interface ComposerQuoteBarProps {
  quote: ComposerQuote;
  onClear: () => void;
}

/** 一行摘要即可；多行引用在卡里不展开，点开是发送后的事 */
function summaryOf(text: string): string {
  const first = text.trim().split('\n').find(Boolean) ?? '';
  return first.length > 90 ? `${first.slice(0, 90)}…` : first;
}

export function ComposerQuoteBar({ quote, onClear }: ComposerQuoteBarProps) {
  const { t } = useTranslation();
  return (
    <div
      data-composer-quote
      data-quote-message-id={quote.messageId ?? ''}
      className="opc-composer-quote mb-2 flex items-start gap-2 rounded-lg px-2.5 py-2"
    >
      <Quote size={13} className="mt-[2px] shrink-0" style={{ color: 'var(--td-brand-color)' }} />
      <div className="min-w-0 flex-1">
        <div className="text-caption" style={{ color: 'var(--td-brand-color)' }}>
          {t('chat.input.quoteFrom', { source: quote.source || t('chat.input.quoteUnknown') })}
        </div>
        <div
          className="mt-0.5 truncate text-caption"
          style={{ color: 'var(--td-text-color-secondary)' }}
          data-tip={quote.text}
        >
          {summaryOf(quote.text)}
        </div>
      </div>
      <button
        type="button"
        onClick={onClear}
        data-composer-quote-clear
        data-tip={t('chat.input.quoteClear')}
        aria-label={t('chat.input.quoteClear')}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded transition-colors hover:bg-[var(--tc-hover-chrome)]"
        style={{ color: 'var(--td-text-color-placeholder)' }}
      >
        <X size={12} />
      </button>
    </div>
  );
}
