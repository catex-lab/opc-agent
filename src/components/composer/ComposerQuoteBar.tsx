/**
 * 结构化引用胶囊（Phase 2 / A34 → 2026-12-31 统一胶囊化）。
 *
 * 旧版「引用」直接往正文塞 `> ` 文本：长引用撑满编辑区，还看不出这段话
 * 来自谁。现在引用是一颗独立胶囊：图标 + 单行截断原文，正文区留给用户输入，
 * 发送时由 composerModel.buildMessage / 结构化 quote 字段拼回消息。
 *
 * 形态对齐 WorkBuddy 的输入区引用胶囊（2026-12-31）：
 *   · 单行胶囊（图标 + 原文截断 + 悬停 ×），不再占整块卡片；
 *   · 悬停 / 聚焦浮出白底全文卡（出处 + 全文 + 定位提示）；
 *   · 带 messageId 的引用可点击定位原文，激活态常驻到再次点击 / 发送。
 */
import { useEffect, useState } from 'react';
import { Quote, X } from 'lucide-react';
import { useTranslation } from '../../i18n';
import type { ComposerQuote } from './composerModel';

interface ComposerQuoteBarProps {
  quote: ComposerQuote;
  onClear: () => void;
  /** 点击引文定位原文；active=false 表示取消定位（再点一次） */
  onLocate?: (messageId: string, active: boolean) => void;
}

export function ComposerQuoteBar({ quote, onClear, onLocate }: ComposerQuoteBarProps) {
  const { t } = useTranslation();
  const [active, setActive] = useState(false);
  const canLocate = !!quote.messageId && !!onLocate;

  // 换了一条引用就回到未定位态，避免把上一条的激活态带过来
  useEffect(() => {
    setActive(false);
  }, [quote]);

  const toggleLocate = () => {
    if (!canLocate) return;
    const next = !active;
    setActive(next);
    onLocate(quote.messageId as string, next);
  };

  return (
    <span
      data-composer-quote
      data-quote-message-id={quote.messageId ?? ''}
      data-quote-active={active ? 'true' : undefined}
      className={`opc-chip opc-quote-chip${active ? ' is-active' : ''}${canLocate ? ' is-locatable' : ''}`}
      role={canLocate ? 'button' : undefined}
      tabIndex={canLocate ? 0 : undefined}
      onClick={toggleLocate}
      onKeyDown={e => {
        if (!canLocate) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleLocate();
        }
      }}
    >
      <span className="opc-chip-ic" aria-hidden="true">
        <Quote size={12} />
      </span>
      <span data-quote-text className="opc-chip-label">
        {quote.text}
      </span>
      <button
        type="button"
        onClick={e => {
          e.stopPropagation();
          onClear();
        }}
        data-composer-quote-clear
        data-tip={t('chat.input.quoteClear')}
        aria-label={t('chat.input.quoteClear')}
        className="opc-chip-x"
      >
        <X size={12} />
      </button>
      <span className="opc-chip-pop" data-quote-pop role="tooltip">
        <span className="opc-chip-pop-head">
          <Quote size={12} aria-hidden="true" />
          {t('chat.input.quoteFrom', { source: quote.source || t('chat.input.quoteUnknown') })}
        </span>
        <span className="opc-chip-pop-text">{quote.text}</span>
        {canLocate && (
          <span className="opc-chip-pop-note" data-quote-locate-hint>
            {active ? t('chat.quote.activeHint') : t('chat.quote.locate')}
          </span>
        )}
      </span>
    </span>
  );
}
