/**
 * 结构化引用卡（Phase 2 / A34 升级；2026-12-31 上下文区改版）。
 *
 * 旧版「引用」直接往正文塞 `> ` 文本：长引用撑满编辑区，还看不出这段话
 * 来自谁。现在引用是一张独立卡：来源 + 原文常驻，正文区留给用户输入，
 * 发送时才由 composerModel.buildMessage 拼回消息。
 *
 * 2026-12-31：卡片挪进输入卡内的「上下文区」，并补三条交互（参考 Antigravity）：
 *   ① 长引用折两行 + 「展开全文 · N 字」，展开后限高内滚；
 *   ② 悬停浮层看全文（替代原生 data-tip：不能换行也不能滚）；
 *   ③ 带 messageId 的引用可点击定位原文，激活态常驻到再次点击 / 发送。
 */
import { useEffect, useState } from 'react';
import { Quote, X } from 'lucide-react';
import { useTranslation } from '../../i18n';
import { isLongQuote, type ComposerQuote } from './composerModel';

interface ComposerQuoteBarProps {
  quote: ComposerQuote;
  onClear: () => void;
  /** 点击引文定位原文；active=false 表示取消定位（再点一次） */
  onLocate?: (messageId: string, active: boolean) => void;
}

export function ComposerQuoteBar({ quote, onClear, onLocate }: ComposerQuoteBarProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [active, setActive] = useState(false);
  const long = isLongQuote(quote.text);
  const chars = quote.text.trim().length;
  const canLocate = !!quote.messageId && !!onLocate;

  // 换了一条引用就回到收起 / 未定位态，避免把上一条的激活态带过来
  useEffect(() => {
    setExpanded(false);
    setActive(false);
  }, [quote]);

  const toggleLocate = () => {
    if (!canLocate) return;
    const next = !active;
    setActive(next);
    onLocate(quote.messageId as string, next);
  };

  return (
    <div
      data-composer-quote
      data-quote-message-id={quote.messageId ?? ''}
      data-quote-active={active ? 'true' : undefined}
      className={`opc-quote-card${active ? ' is-active' : ''}${canLocate ? ' is-locatable' : ''}`}
    >
      <div className="opc-quote-head">
        <Quote size={12} className="opc-quote-ic" aria-hidden="true" />
        <span className="opc-quote-cap">
          {t('chat.input.quoteFrom', { source: quote.source || t('chat.input.quoteUnknown') })}
        </span>
        {canLocate && (
          <span className="opc-quote-locate" data-quote-locate-hint>
            {active ? t('chat.quote.activeHint') : t('chat.quote.locate')}
          </span>
        )}
        <button
          type="button"
          onClick={onClear}
          data-composer-quote-clear
          data-tip={t('chat.input.quoteClear')}
          aria-label={t('chat.input.quoteClear')}
          className="opc-quote-x"
        >
          <X size={12} />
        </button>
      </div>

      <div
        data-quote-text
        className={`opc-quote-text${long && !expanded ? ' is-clamp' : ''}${expanded ? ' is-open' : ''}`}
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
        {quote.text}
      </div>

      {long && (
        <button
          type="button"
          className="opc-quote-more"
          data-quote-expand
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
        >
          {expanded ? t('chat.quote.collapse') : t('chat.quote.expand', { n: chars })}
        </button>
      )}

      {long && (
        <div className="opc-quote-pop" data-quote-pop role="tooltip">
          {quote.text}
        </div>
      )}
    </div>
  );
}
