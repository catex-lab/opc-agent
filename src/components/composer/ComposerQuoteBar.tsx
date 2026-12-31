/**
 * 结构化引用胶囊（Phase 2 / A34 → 2026-12-31 统一胶囊化 → 多次引用）。
 *
 * 旧版「引用」直接往正文塞 `> ` 文本：长引用撑满编辑区，还看不出这段话
 * 来自谁。现在引用是一组独立胶囊（多次引用 2026-12-31）：图标 + 单行截断
 * 原文 + 悬停 ×，正文区留给用户输入；发送时由 composerModel.buildMessage /
 * 结构化 quotes 字段拼回消息，每条各成一个 `[引用 · 来源]` 块。
 *
 * 形态对齐 WorkBuddy 的输入区引用胶囊：
 *   · 多颗胶囊按添加顺序排列（flex-wrap 换行，与长文/附件同处上下文区）；
 *   · 悬停 / 聚焦浮出白底全文卡（出处 + 全文，不放定位提示文案）；
 *   · 带 messageId 的引用可点击定位原文；高亮是单例，激活态由父层维护
 *     （activeIndex），切到另一颗自动切换。
 */
import { Quote, X } from 'lucide-react';
import { useTranslation } from '../../i18n';
import type { ComposerQuote } from './composerModel';

interface ComposerQuoteBarProps {
  quotes: ComposerQuote[];
  /** 当前处于定位激活态的引用下标；null = 没有激活 */
  activeIndex: number | null;
  /** 移除某一颗 */
  onRemove: (index: number) => void;
  /** 点击引文定位原文；active=false 表示取消定位（再点一次） */
  onLocate?: (index: number, active: boolean) => void;
}

export function ComposerQuoteBar({
  quotes,
  activeIndex,
  onRemove,
  onLocate,
}: ComposerQuoteBarProps) {
  const { t } = useTranslation();

  return (
    <span className="opc-quotes" data-composer-quotes>
      {quotes.map((quote, index) => {
        const active = activeIndex === index;
        const canLocate = !!quote.messageId && !!onLocate;
        const toggleLocate = () => {
          if (!canLocate) return;
          onLocate?.(index, !active);
        };
        return (
          <span
            key={`${quote.messageId ?? quote.source ?? ''}-${index}`}
            data-composer-quote
            data-quote-index={index}
            data-quote-message-id={quote.messageId ?? ''}
            data-quote-active={active ? 'true' : undefined}
            className={`opc-chip opc-quote-chip${active ? ' is-active' : ''}${canLocate ? ' is-locatable' : ''}`}
            role={canLocate ? 'button' : undefined}
            tabIndex={canLocate ? 0 : undefined}
            onClick={canLocate ? toggleLocate : undefined}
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
                onRemove(index);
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
            </span>
          </span>
        );
      })}
    </span>
  );
}
