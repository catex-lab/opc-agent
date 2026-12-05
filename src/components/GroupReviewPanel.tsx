import { useState } from 'react';
import { Button, MessagePlugin, Dialog } from 'tdesign-react';
import { Check, Archive, Trash2, AlertTriangle } from 'lucide-react';
import { useTranslation, type MessageKey } from '../i18n';
import type { ReviewSnapshot, ReviewSlot, ReviewAction } from '../hooks/useGroupReview';
import { DialogCloseButton } from './DialogCloseButton';

/**
 * 待审查变更面板（C4 期四）。
 *
 * ## 三条完成标准落在哪
 * 1. adopt 由服务端 mergeWorktree 真正合并，成功后槽位转 merged —— 这里只发请求；
 * 2. keep 只保留现场，面板显示分支与路径让用户找得到；
 * 3. discard 必须二次确认（Dialog），取消不删任何东西。
 *
 * ## 冲突是整体问题
 * 被两个以上成员改到的文件列在顶部；对应槽位的「采纳」按钮直接禁用并写明
 * 原因 —— 不允许对冲突成员单独采纳假装安全（完成标准 4）。
 */

interface GroupReviewPanelProps {
  snapshot: ReviewSnapshot | null;
  loading: boolean;
  /** slotKey：编排路径是槽位 id，非编排路径退化成 agentId */
  onDecide: (slotKey: string, action: ReviewAction, confirm?: boolean) => Promise<{ ok: boolean; note?: string; error?: string }>;
  onRefresh: () => void;
  /** 决策结果回群聊（落一条 note，可追溯） */
  onNote?: (text: string) => void;
}

/**
 * 文案键写死成映射而不是拼字符串：`t` 的入参是字面量联合类型，
 * 模板拼接会退化成 string 而被类型系统拒绝；顺带让「状态漏翻译」
 * 在编译期就暴露，而不是运行时把原始 key 画到界面上。
 */
const ACTION_LABEL: Record<ReviewAction, MessageKey> = {
  adopt: 'chat.review.adopt',
  keep: 'chat.review.keep',
  discard: 'chat.review.discard',
};

const ACTION_DONE: Record<ReviewAction, MessageKey> = {
  adopt: 'chat.review.adoptDone',
  keep: 'chat.review.keepDone',
  discard: 'chat.review.discardDone',
};

const STATUS_LABEL: Record<string, MessageKey> = {
  active: 'chat.review.status.active',
  pending_review: 'chat.review.status.pending_review',
  merged: 'chat.review.status.merged',
  conflict: 'chat.review.status.conflict',
  failed: 'chat.review.status.failed',
  abandoned: 'chat.review.status.abandoned',
};

export function GroupReviewPanel({ snapshot, loading, onDecide, onRefresh, onNote }: GroupReviewPanelProps) {
  const { t } = useTranslation();
  const [pending, setPending] = useState<string | null>(null);
  const [discardTarget, setDiscardTarget] = useState<ReviewSlot | null>(null);

  if (!snapshot) {
    return <div className="pf-review-empty" data-review-empty>{t('chat.review.loading')}</div>;
  }
  if (snapshot.slots.length === 0) {
    return (
      <div className="pf-review-empty" data-review-empty>
        <div>{t('chat.review.none')}</div>
        <div className="mt-1">{t('chat.review.noneDetail')}</div>
      </div>
    );
  }

  const run = async (slot: ReviewSlot, action: ReviewAction, confirm?: boolean) => {
    setPending(`${slot.slotKey}:${action}`);
    try {
      const result = await onDecide(slot.slotKey, action, confirm);
      if (result.note) onNote?.(result.note);
      if (!result.ok) {
        MessagePlugin.warning(result.error || t('chat.review.failed'));
      } else {
        MessagePlugin.success(t(ACTION_DONE[action]));
      }
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="pf-review" data-review-panel>
      {snapshot.conflictFiles.length > 0 && (
        <div className="pf-review-conflict" data-review-conflict>
          <AlertTriangle size={13} aria-hidden="true" />
          <span>
            {t('chat.review.conflictBanner', { n: snapshot.conflictFiles.length })}
            {' '}
            {snapshot.conflictFiles.join('、')}
          </span>
        </div>
      )}

      <div className="pf-review-list">
        {snapshot.slots.map(slot => {
          const busy = pending?.startsWith(`${slot.slotKey}:`) ?? false;
          return (
            <div className="pf-review-row" key={slot.slotKey} data-review-slot={slot.slotKey}>
              <div className="pf-review-head">
                <span className="pf-review-agent">{slot.agentId}</span>
                {/* 同一 Agent 占两个槽位时两行 agentId 一模一样，角色是唯一能区分它们的字段 */}
                {slot.role && (
                  <span className="pf-review-role" data-review-role={slot.role}>{slot.role}</span>
                )}
                <span className={`pf-review-badge is-${slot.status}`} data-review-status={slot.status}>
                  {t(STATUS_LABEL[slot.status] ?? 'chat.review.status.active')}
                </span>
                {slot.changeCount > 0 && (
                  <span className="pf-review-count" data-review-count>
                    {t('chat.review.changeCount', { n: slot.changeCount })}
                  </span>
                )}
              </div>

              {slot.files.length > 0 && (
                <ul className="pf-review-files" data-review-files>
                  {slot.files.slice(0, 6).map(f => (
                    <li key={f} title={f}>{f}</li>
                  ))}
                  {slot.files.length > 6 && <li>…</li>}
                </ul>
              )}

              {!slot.adoptable && slot.blockedReason && (
                <div className="pf-review-blocked" data-review-blocked>
                  {slot.blockedReason}
                </div>
              )}

              <div className="pf-review-actions">
                {/* 走 .tc-btn-* 令牌套（32px/15px），不用裸 size="small"：
                    那是第三套几何，A137 的棘轮只许减不许增。 */}
                <Button
                  theme="primary"
                  className="tc-btn-brand"
                  disabled={!slot.adoptable || busy}
                  loading={pending === `${slot.slotKey}:adopt`}
                  onClick={() => void run(slot, 'adopt')}
                  data-review-adopt={slot.slotKey}
                >
                  <Check className="mr-1" size={13} />
                  {t(ACTION_LABEL.adopt)}
                </Button>
                <Button
                  variant="outline"
                  className="tc-btn-secondary"
                  disabled={busy}
                  loading={pending === `${slot.slotKey}:keep`}
                  onClick={() => void run(slot, 'keep')}
                  data-review-keep={slot.slotKey}
                >
                  <Archive className="mr-1" size={13} />
                  {t(ACTION_LABEL.keep)}
                </Button>
                <Button
                  variant="text"
                  theme="danger"
                  disabled={busy}
                  onClick={() => setDiscardTarget(slot)}
                  data-review-discard={slot.slotKey}
                >
                  <Trash2 className="mr-1" size={13} />
                  {t(ACTION_LABEL.discard)}
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      <button type="button" className="pf-review-refresh" onClick={onRefresh} disabled={loading} data-review-refresh>
        {loading ? t('chat.review.refreshing') : t('chat.review.refresh')}
      </button>

      {/* 丢弃二次确认：取消不删任何东西 */}
      <Dialog
        visible={!!discardTarget}
        header={t('chat.review.discardTitle')}
        onClose={() => setDiscardTarget(null)}
        closeBtn={<DialogCloseButton label={t('dialog.close')} onClick={() => setDiscardTarget(null)} />}
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setDiscardTarget(null)} data-review-discard-cancel>
              {t('chat.review.cancel')}
            </Button>
            <Button
              theme="danger"
              data-review-discard-confirm
              onClick={() => {
                const target = discardTarget;
                setDiscardTarget(null);
                if (target) void run(target, 'discard', true);
              }}
            >
              {t('chat.review.discardConfirm')}
            </Button>
          </div>
        }
      >
        <p className="text-sm" style={{ color: 'var(--td-text-color-secondary)' }}>
          {t('chat.review.discardBody', { agent: discardTarget?.agentId ?? '' })}
        </p>
      </Dialog>
    </div>
  );
}
