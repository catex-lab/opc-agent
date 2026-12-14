/**
 * 用户消息正文的「长消息」三档呈现（2026-12-14）。
 *
 * ## 为什么需要它
 *
 * 旧实现里用户气泡就是 `<div class="tc-bubble-user">{content}</div>` ——
 * 没有任何高度约束。实测一条 1,434 字的粘贴消息把气泡撑到 815px，而消息区
 * 只有 561px：**一条消息吃掉整块对话区**（145%），下面 Agent 的回复全被挤
 * 出屏幕，只能滚。
 *
 * ## 三档判据是「渲染后的行数」，不是字数
 *
 * 同样 800 字，宽屏 12 行、窄栏 30 行 —— 撑爆面板的是行数，不是字数。
 * 行数只能量，所以这里有一次 `useLayoutEffect` 测量（在浏览器绘制之前完成，
 * 用户看不到「先全展开再折叠」的跳变）。
 *
 *   plain  ≤6 行    原样（绝大多数消息都落在这一档，零视觉变化）
 *   clamp  7–20 行  锁 6 行 + 底部渐隐 + 「展开全文 · N 字」
 *   card   >20 行   2 行摘要 + 文本卡，全文进右侧抽屉
 *
 * 之所以不用「定高 + 渐隐」一刀切（WorkBuddy 那种）：收起态两者差不多，
 * 但**展开后**前者随字数线性涨回去（3,000 字就是 2,000px+），后者恒定。
 * 真正要保证的是「任意长度都有上界」，而不是「默认看起来矮」。
 *
 * ## 测量为什么要先摘裁剪
 *
 * 被 `max-height` / `-webkit-line-clamp` 裁过的元素，`scrollHeight` 返回的是
 * **裁剪后**的高度。第一版直接量，得到「2 行」这种假数，卡片上的「N 行」
 * 全是错的。这里量之前把三条裁剪内联属性临时清掉、量完立刻还原，全部发生在
 * 同一个 layout effect 里，不会闪。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlignLeft, X } from 'lucide-react';
import { useTranslation } from '../i18n';

/** 折叠档上限（行）：超过就渐隐 + 展开按钮 */
const CLAMP_LINES = 6;
/** 文本卡档上限（行）：超过就不再展示正文主体，只留摘要 + 一张卡 */
const CARD_LINES = 20;

type Tier = 'measure' | 'plain' | 'clamp' | 'card';

export function UserMessageBody({ content }: { content: string }) {
  const { t, locale } = useTranslation();
  const bodyRef = useRef<HTMLDivElement>(null);
  const [tier, setTier] = useState<Tier>('measure');
  const [lines, setLines] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const measure = useCallback(() => {
    const el = bodyRef.current;
    if (!el) return;
    const lineHeight = parseFloat(getComputedStyle(el).lineHeight);
    if (!lineHeight) return;

    // 摘掉裁剪再量（见文件头注释）
    const prevMax = el.style.maxHeight;
    const prevMask = el.style.webkitMaskImage;
    const prevMaskStd = el.style.maskImage;
    const prevClamp = el.style.webkitLineClamp;
    el.style.maxHeight = 'none';
    el.style.webkitMaskImage = 'none';
    el.style.maskImage = 'none';
    el.style.webkitLineClamp = 'unset';
    const height = el.scrollHeight;
    el.style.maxHeight = prevMax;
    el.style.webkitMaskImage = prevMask;
    el.style.maskImage = prevMaskStd;
    el.style.webkitLineClamp = prevClamp;

    const n = Math.max(1, Math.round(height / lineHeight));
    setLines(n);
    setTier(n <= CLAMP_LINES ? 'plain' : n <= CARD_LINES ? 'clamp' : 'card');
  }, []);

  // 内容变了重新量（编辑过这条消息时档位可能变），并回到收起态
  useLayoutEffect(() => {
    setExpanded(false);
    measure();
  }, [content, measure]);

  /**
   * 宽度变了行数就变了（拖窗口 / 开关侧栏）。只认宽度变化：
   * 高度变化是本组件自己造成的（折叠/展开），跟着它重量会自激。
   */
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let width = el.getBoundingClientRect().width;
    let raf = 0;
    const ro = new ResizeObserver(entries => {
      const next = entries[0]?.contentRect.width ?? width;
      if (Math.abs(next - width) < 1) return;
      width = next;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [measure]);

  const charCount = content.replace(/\s/g, '').length;
  const charText = charCount.toLocaleString(locale);

  return (
    <>
      <div
        ref={bodyRef}
        data-tier={tier}
        data-lines={lines || undefined}
        className={
          'tc-user-msg-body'
          + (tier === 'clamp' && !expanded ? ' is-clipped' : '')
          + (tier === 'card' ? ' is-summary' : '')
        }
      >
        {content}
      </div>

      {tier === 'clamp' && (
        <button
          type="button"
          className={'tc-user-msg-more' + (expanded ? ' is-open' : '')}
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
        >
          {expanded ? t('chat.msg.collapse') : t('chat.msg.expandFull', { n: charText })}
          <span className="tc-user-msg-chev" aria-hidden="true">▾</span>
        </button>
      )}

      {tier === 'card' && (
        <button
          type="button"
          className="tc-user-msg-card"
          onClick={() => setDrawerOpen(true)}
        >
          <span className="tc-user-msg-card-icon" aria-hidden="true">
            <AlignLeft size={14} />
          </span>
          <span className="tc-user-msg-card-main">
            <span className="tc-user-msg-card-title">{t('chat.msg.longTitle')}</span>
            <span className="tc-user-msg-card-meta">
              {t('chat.msg.longMeta', { chars: charText, lines })}
            </span>
          </span>
          <span className="tc-user-msg-card-go">{t('chat.msg.viewFull')}</span>
        </button>
      )}

      {drawerOpen && (
        <LongMessageDrawer
          content={content}
          lines={lines}
          onClose={() => setDrawerOpen(false)}
        />
      )}
    </>
  );
}

/**
 * 长消息全文抽屉。
 *
 * 焦点只依赖「挂载」：`closeRef` 在挂载后聚焦一次。Esc 监听单独一个 effect、
 * 用 ref 取最新的 `onClose` —— 把 `onClose` 放进依赖会让父组件每次重渲染都
 * 重装监听、并且重跑聚焦（踩过的坑：聚焦效果依赖易变回调 ⇒ 抢走焦点）。
 */
function LongMessageDrawer({
  content,
  lines,
  onClose,
}: {
  content: string;
  lines: number;
  onClose: () => void;
}) {
  const { t, locale } = useTranslation();
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const charText = content.replace(/\s/g, '').length.toLocaleString(locale);

  const copyAll = () => {
    void (async () => {
      try {
        await navigator.clipboard.writeText(content);
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      } catch {
        // 剪贴板不可用时什么都不做：这里不是唯一出口（气泡下方还有复制按钮）
      }
    })();
  };

  return createPortal(
    <>
      <div
        className="tc-longmsg-scrim"
        onMouseDown={e => {
          if (e.target === e.currentTarget) onClose();
        }}
      />
      <div
        className="tc-longmsg-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={t('chat.msg.longTitle')}
      >
        <div className="tc-longmsg-head">
          <div className="tc-longmsg-head-main">
            <div className="tc-longmsg-title">{t('chat.msg.longTitle')}</div>
            <div className="tc-longmsg-meta">
              {t('chat.msg.longMeta', { chars: charText, lines })}
            </div>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="tc-longmsg-close"
            aria-label={t('chat.msg.closeFull')}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>
        <div className="tc-longmsg-body">{content}</div>
        <div className="tc-longmsg-foot">
          <button type="button" className="tc-btn-secondary" onClick={copyAll}>
            {copied ? t('chat.msg.copied') : t('chat.msg.copyAll')}
          </button>
          <span className="tc-longmsg-esc">{t('chat.msg.escHint')}</span>
        </div>
      </div>
    </>,
    document.body
  );
}
