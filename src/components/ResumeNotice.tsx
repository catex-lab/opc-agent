/**
 * 「上一轮指令未完成」的流内状态行 + 处理对话框（A207 补充 · 方案 C）。
 *
 * ## 为什么改成「一行状态 + 弹层」
 *
 * 之前的流内大卡在 420 宽下要占 379.5px（长文案还要继续长高），把对话流
 * 挤掉一大块。方案 C 把「常驻信息」和「一次性的决策」拆开：
 *
 *   · 对话流里只留 38px 高的一行状态：`● 上一轮指令未完成` + `[查看处理]`。
 *     它跟着消息流一起滚，滚动离开再回来、切走再切回、刷新后都还在，
 *     用户始终能看出「卡在哪一步、为什么停」。
 *   · 点「查看处理」才弹出轻量对话框，承载决策。
 *
 * ## 2026-12-24：弹层极简化（默认只留三样）
 *
 * 用户反馈原弹层「一大堆文字、不分主次、喧宾夺主」：服务端拼好的整段
 * `detail` 被 `pre-wrap` 原样铺开，六行正文同一字号同一颜色，加上底部
 * 三段说明，一共十行字抢同一层注意力，真正要做的决定反而埋在下面。
 *
 * 现在默认态只留：标题、一张「未完成的指令」引用卡、两颗按钮（推荐项带
 * 「推荐」徽章）、一行 `跳过 · 详情`。所有解释性文案（引导、推荐依据、
 * 判定依据、模型/目录变化、安全承诺、跳过与关闭说明）收进「详情」折叠区，
 * 默认不出现、一条不删；文案改为按结构化字段渲染，不再整段铺 `detail`。
 *
 * ## 关闭 ≠ 决策
 *
 * X / Esc / 点遮罩**只关闭弹层，不替用户作答**：
 *   · 用户按下这三个键时，意图通常是「先收起来看看上下文」，
 *     而不是「替我选一个」；
 *   · 「新建会话」有副作用（清掉旧 CLI 续接令牌、旧指令不再重放），
 *     不该在用户没看全文时被一次误触执行；
 *   · 关闭后状态行仍在，用户随时可以再点「查看处理」回来作答
 *     （待决项另外按会话写进 localStorage，刷新也不会丢）。
 *
 * 所以这里选择「保持未决」，而不是「按推荐项执行 + 回写假设」。
 * 只有三个决策按钮会真正作答；跳过按钮的假设写在「详情」里，完整不省略。
 *
 * ## 自由输入出口
 *
 * 确认期间用户直接在下方输入框改写指令发送，按「新建会话」处理
 * （useChat 的 sendMessage 里已有这条规则）。
 */

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DanglingConfirmInfo } from '../hooks/useChat';
import { useTranslation, type Translate } from '../i18n';
import { TcButton } from './TcButton';

export interface ResumeNoticeProps {
  info: DanglingConfirmInfo;
  onChoose: (choice: 'continue' | 'fresh' | 'skip' | 'cancel') => void;
  /** 左侧会话列是否可见（与 ChatPage 同一口径）；决定弹窗水平居中于聊天列还是全窗 */
  sidebarVisible?: boolean;
}

/** 按钮文案固定按动作取本地化说法；服务端 label 是同义的兜底数据，不参与渲染 */
function labelOf(t: Translate, action: 'continue' | 'fresh' | 'skip'): string {
  return action === 'continue'
    ? t('chat.resume.continue')
    : action === 'fresh'
      ? t('chat.resume.fresh')
      : t('chat.resume.skip');
}

/**
 * 处理对话框。
 *
 * 高度上限 60vh：详情展开后再长也不把屏幕撑爆，超出的部分在内部滚动；
 * 底部按钮区不跟着滚，用户不需要先滚到底才能作答。
 */
function ResumeDialog({
  info,
  onChoose,
  onClose,
  sidebarVisible,
}: {
  info: DanglingConfirmInfo;
  onChoose: ResumeNoticeProps['onChoose'];
  onClose: () => void;
  sidebarVisible: boolean;
}) {
  const { t } = useTranslation();
  const closeRef = useRef<HTMLButtonElement>(null);
  const [detailOpen, setDetailOpen] = useState(false);

  useEffect(() => {
    closeRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // 只关弹层，不作答（见文件头「关闭 ≠ 决策」）
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    // 锁定背景滚动，关闭时还原原来的值（父级可能已有自己的设置）
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [onClose]);

  const recommendedFresh = info.recommended === 'fresh';
  const freshLabel = labelOf(t, 'fresh');
  const continueLabel = labelOf(t, 'continue');

  /** 推荐徽章：长在实心按钮内部（混 on-brand 淡底），不再拼进按钮文字里 */
  const badge = (
    <span className="tc-resume-badge" data-resume-recommended>
      {t('chat.resume.recommended')}
    </span>
  );

  /** 推荐项用主按钮（品牌色实心），另一项是描边按钮 —— 两者都保留，不藏 */
  const freshButton = (
    <TcButton
      key="fresh"
      intent={recommendedFresh ? 'primary' : 'secondary'}
      className="w-full"
      onClick={() => onChoose('fresh')}
    >
      {freshLabel}
      {recommendedFresh && badge}
    </TcButton>
  );
  const continueButton = (
    <TcButton
      key="continue"
      intent={recommendedFresh ? 'secondary' : 'primary'}
      className="w-full"
      onClick={() => onChoose('continue')}
    >
      {continueLabel}
      {!recommendedFresh && badge}
    </TcButton>
  );

  /**
   * 「详情」折叠区：默认不出现，展开后是原来那段全文的全部信息 ——
   * 一条不删，只是按字段拆成短行，不再和主决策抢注意力。
   */
  const detailLines: string[] = [
    info.askTool ? t('chat.resume.leadAskFailed') : t('chat.resume.lead'),
  ];
  if (info.recommendReason) {
    detailLines.push(`${t('chat.resume.recommendBasis')}${info.recommendReason}`);
  }
  if (info.reason) {
    detailLines.push(`${t('chat.resume.basis')}${info.reason}`);
  }
  if (info.modelChanged && info.fromModel && info.toModel) {
    detailLines.push(t('chat.resume.modelChanged', { from: info.fromModel, to: info.toModel }));
  }
  if (info.cwdMismatch) {
    detailLines.push(
      t('chat.resume.cwdMismatch', {
        token: info.cwdMismatch.tokenCwd,
        session: info.cwdMismatch.sessionCwd,
      })
    );
  }
  detailLines.push(t('chat.resume.safety'));
  detailLines.push(t('chat.resume.skipHint'));
  detailLines.push(t('chat.resume.closeHint'));

  return createPortal(
    <div
      className="tc-resume-mask fixed inset-0 z-[60] flex items-center justify-center"
      /* 与 ConfirmDialog 同一档遮罩：面板是半透明玻璃，实色底会让整块变黑 */
      style={{ backgroundColor: 'var(--tc-mask-soft)' }}
      /* 侧栏可见时弹窗水平对齐聊天列中心，否则回退全窗居中（见 .tc-resume-mask） */
      data-sidebar={sidebarVisible ? '1' : undefined}
      onMouseDown={e => {
        // 只有点在遮罩本身才关闭；从面板里拖出来松手不该关
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="tc-resume-title"
        data-resume-dialog
        className="tc-dialog flex w-full max-w-[400px] flex-col rounded-xl"
        style={{ maxHeight: '60vh' }}
      >
        <header className="flex items-center gap-2 px-5 pt-4">
          <span
            aria-hidden="true"
            className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ background: 'var(--td-warning-color)' }}
          />
          <h2
            id="tc-resume-title"
            className="min-w-0 flex-1 text-title-lg font-semibold"
            style={{ color: 'var(--td-text-color-primary)' }}
          >
            {t('chat.resume.dialogTitle')}
          </h2>
          <button
            ref={closeRef}
            type="button"
            aria-label={t('chat.resume.closeKeep')}
            data-tip={t('chat.resume.closeKeep')}
            onClick={onClose}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded text-body-lg"
            style={{ color: 'var(--td-text-color-secondary)' }}
          >
            ×
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-2 pt-3">
          {/* 全屏唯一的视觉锚点：卡在哪条指令上，一眼就能认出 */}
          <div
            data-resume-quote
            className="rounded-lg px-3 py-2.5"
            style={{
              backgroundColor: 'var(--td-bg-color-container)',
              border: '1px solid var(--td-component-stroke)',
            }}
          >
            <div className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              {t('chat.resume.unfinished')}
            </div>
            <div
              className="mt-0.5 whitespace-pre-wrap break-words text-body-lg"
              style={{ color: 'var(--td-text-color-primary)' }}
            >
              {info.userText}
            </div>
          </div>

          {detailOpen && (
            <div
              data-resume-details
              className="mt-3 rounded-lg px-3 py-2.5 text-caption"
              style={{
                backgroundColor: 'var(--td-bg-color-secondarycontainer)',
                color: 'var(--td-text-color-secondary)',
                lineHeight: 1.7,
              }}
            >
              {detailLines.map((line, i) => (
                <p key={i} className="m-0">
                  {line}
                </p>
              ))}
            </div>
          )}
        </div>

        <footer
          className="shrink-0 border-t px-5 py-3"
          style={{ borderColor: 'var(--td-component-stroke)' }}
        >
          {/* 推荐项在前：安全默认先被看到；两项都是显式决策 */}
          <div className="flex flex-col gap-2">
            {recommendedFresh ? [freshButton, continueButton] : [continueButton, freshButton]}
          </div>

          <div className="mt-2 flex items-center justify-center gap-1.5 text-caption">
            <button
              type="button"
              data-resume-skip
              onClick={() => onChoose('skip')}
              className="inline-flex h-7 items-center rounded px-1.5 text-caption"
              style={{ color: 'var(--td-text-color-secondary)' }}
            >
              {labelOf(t, 'skip')}
            </button>
            <span aria-hidden="true" style={{ color: 'var(--td-text-color-placeholder)' }}>
              ·
            </span>
            <button
              type="button"
              data-resume-detail-toggle
              aria-expanded={detailOpen}
              onClick={() => setDetailOpen(v => !v)}
              className="inline-flex h-7 items-center rounded px-1.5 text-caption"
              style={{ color: 'var(--td-text-color-secondary)' }}
            >
              {detailOpen ? t('chat.resume.detailCollapse') : t('chat.resume.detail')}
            </button>
          </div>
        </footer>
      </div>
    </div>,
    document.body
  );
}

export function ResumeNotice({ info, onChoose, sidebarVisible = true }: ResumeNoticeProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  return (
    <>
      {/*
        A215：状态条跟输入框同宽，且随窗口一起收缩。
        它挂在消息滚动容器里（p-6 = 左右各 24px），而输入区外层是 px-4
        （左右各 16px）——先 -mx-2 把这段 padding 差抵消，内层再套
        `.tc-chat-column`（与 ChatInput 共用的唯一列宽来源）。
        只写 max-w-* 会让它在窄窗口里仍然比输入框窄 8px；完全不写约束
        就是修复前那条撑满整个消息区的宽橙条。
      */}
      <div className="-mx-2">
        <div className="tc-chat-column mt-3">
          <section
            data-resume-notice
            role="group"
            aria-label={t('chat.resume.pendingAria')}
            className="flex h-[38px] items-center gap-2 rounded-lg px-3"
            style={{
              background: 'color-mix(in srgb, var(--td-warning-color) 7%, transparent)',
              border: '1px solid color-mix(in srgb, var(--td-warning-color) 26%, transparent)',
            }}
          >
            <span
              aria-hidden="true"
              className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ background: 'var(--td-warning-color)' }}
            />
            <span className="shrink-0 text-caption" style={{ color: 'var(--td-warning-color)' }}>
              {t('chat.resume.pending')}
            </span>
            {/* 常驻行里给一句「为什么停」；全文在弹层里，这里只省空间，不删信息 */}
            <span
              className="min-w-0 flex-1 truncate text-caption"
              style={{ color: 'var(--td-text-color-secondary)' }}
              data-tip={info.reason}
            >
              · {info.reason}
            </span>
            <button
              type="button"
              className="inline-flex h-8 shrink-0 items-center rounded px-2 text-caption"
              style={{ color: 'var(--td-brand-color)' }}
              onClick={() => setOpen(true)}
            >
              {t('chat.resume.view')}
            </button>
          </section>
        </div>
      </div>

      {open && (
        <ResumeDialog
          info={info}
          onChoose={onChoose}
          sidebarVisible={sidebarVisible}
          /* 关闭只收起弹层：待决项仍然挂着，状态行不消失 */
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
