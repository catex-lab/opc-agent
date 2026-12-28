import { useState } from 'react';
import { MessagePlugin, Dialog } from 'tdesign-react';
import { TcButton } from './TcButton';
import { Check, Archive, Trash2, AlertTriangle, Star } from 'lucide-react';
import { useTranslation, type MessageKey } from '../i18n';
import type { ReviewSnapshot, ReviewSlot, ReviewAction, ScoreInput, ScoreResult } from '../hooks/useGroupReview';
import { DialogCloseButton } from './DialogCloseButton';
import '../trace/groupReviewPanel.css';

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
  /**
   * 记录一次评审打分（多评审员取最高）。
   *
   * 缺省 = 只显示明细、不给录入入口 —— 一对一路径与「没有成员」的空群
   * 都不该长出一个点不动的按钮。
   */
  onScore?: (slotKey: string, input: ScoreInput) => Promise<ScoreResult>;
  /**
   * 可打分的评审员候选。
   *
   * 用 `agentId` 当 reviewerId 而不是槽位 id：编排改一次槽位 id 就换一批，
   * 而库里已经落下的分数会变成一串孤儿 id 挂在明细里。同一个 Agent 改主意
   * 就是「覆盖自己那个分」，正好是服务端的语义。
   */
  reviewers?: { id: string; name: string }[];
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

export function GroupReviewPanel({
  snapshot,
  loading,
  onDecide,
  onRefresh,
  onNote,
  onScore,
  reviewers,
}: GroupReviewPanelProps) {
  const { t } = useTranslation();
  const [pending, setPending] = useState<string | null>(null);
  const [discardTarget, setDiscardTarget] = useState<ReviewSlot | null>(null);
  /** 正在打分的槽位；null = 没有展开的录入区（同一时刻只开一个） */
  const [scoreTarget, setScoreTarget] = useState<string | null>(null);
  const [scoreReviewer, setScoreReviewer] = useState('');
  const [scoreValue, setScoreValue] = useState('');
  const [scoreNote, setScoreNote] = useState('');
  const [scoreSaving, setScoreSaving] = useState(false);

  const candidates = reviewers ?? [];
  const canScore = !!onScore && candidates.length > 0;

  if (!snapshot) {
    return <div className="grp-empty" data-review-empty>{t('chat.review.loading')}</div>;
  }
  if (snapshot.slots.length === 0) {
    return (
      <div className="grp-empty" data-review-empty>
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

  /**
   * 默认评审员：优先挑「不是这份产出的作者」的人。
   *
   * 自评不禁止（服务端也不拦，一个 Agent 完全可能审自己的产出），但默认值
   * 给作者本人是没意义的 —— 用户每次都得手动改一次下拉，很快就懒得评分了。
   */
  const defaultReviewerId = (slot: ReviewSlot) =>
    candidates.find(r => r.id !== slot.agentId)?.id ?? candidates[0]?.id ?? '';

  const openScore = (slot: ReviewSlot) => {
    const reviewerId = defaultReviewerId(slot);
    const prev = slot.scores.find(s => s.reviewerId === reviewerId);
    setScoreTarget(slot.slotKey);
    setScoreReviewer(reviewerId);
    // 预填这个人上次打的分：改分是「改一个数」，不是重新想一个数
    setScoreValue(prev ? String(prev.score) : '');
    setScoreNote(prev?.note ?? '');
  };

  const pickReviewer = (slot: ReviewSlot, reviewerId: string) => {
    const prev = slot.scores.find(s => s.reviewerId === reviewerId);
    setScoreReviewer(reviewerId);
    setScoreValue(prev ? String(prev.score) : '');
    setScoreNote(prev?.note ?? '');
  };

  const submitScore = async (slot: ReviewSlot) => {
    if (!onScore) return;
    // 前端先挡一次只为省一次往返；判定口径与 server/group-review.ts 完全一致
    const value = Number(scoreValue);
    if (!Number.isInteger(value) || value < 0 || value > 100) {
      MessagePlugin.warning(t('chat.review.scoreInvalid'));
      return;
    }
    const reviewer = candidates.find(r => r.id === scoreReviewer);
    if (!reviewer) return;
    setScoreSaving(true);
    try {
      const result = await onScore(slot.slotKey, {
        reviewerId: reviewer.id,
        reviewerName: reviewer.name,
        score: value,
        ...(scoreNote.trim() ? { note: scoreNote.trim() } : {}),
      });
      if (!result.ok) {
        MessagePlugin.warning(result.error || t('chat.review.failed'));
        return;
      }
      MessagePlugin.success(t('chat.review.scoreDone', { name: reviewer.name, n: value }));
      setScoreTarget(null);
    } finally {
      setScoreSaving(false);
    }
  };

  return (
    <div className="grp" data-review-panel>
      {snapshot.conflictFiles.length > 0 && (
        <div className="grp-conflict" data-review-conflict>
          <AlertTriangle size={13} aria-hidden="true" />
          <span>
            {t('chat.review.conflictBanner', { n: snapshot.conflictFiles.length })}
            {' '}
            {snapshot.conflictFiles.join('、')}
          </span>
        </div>
      )}

      <div className="grp-list">
        {snapshot.slots.map(slot => {
          const busy = pending?.startsWith(`${slot.slotKey}:`) ?? false;
          return (
            <div className="grp-row" key={slot.slotKey} data-review-slot={slot.slotKey}>
              <div className="grp-head">
                <span className="grp-agent">{slot.agentId}</span>
                {/* 同一 Agent 占两个槽位时两行 agentId 一模一样，角色是唯一能区分它们的字段 */}
                {slot.role && (
                  <span className="grp-role" data-review-role={slot.role}>{slot.role}</span>
                )}
                <span className={`grp-badge is-${slot.status}`} data-review-status={slot.status}>
                  {t(STATUS_LABEL[slot.status] ?? 'chat.review.status.active')}
                </span>
                {slot.changeCount > 0 && (
                  <span className="grp-count" data-review-count>
                    {t('chat.review.changeCount', { n: slot.changeCount })}
                  </span>
                )}
              </div>

              {slot.files.length > 0 && (
                <ul className="grp-files" data-review-files>
                  {slot.files.slice(0, 6).map(f => (
                    <li key={f} data-tip={f}>{f}</li>
                  ))}
                  {slot.files.length > 6 && <li>…</li>}
                </ul>
              )}

              {!slot.adoptable && slot.blockedReason && (
                <div className="grp-blocked" data-review-blocked>
                  {slot.blockedReason}
                </div>
              )}

              {/* 评分区：有分或能打分才占位。没有分数的槽位不长一行「暂无评分」——
                  那只是把「没有」画出来，还会把每一行都撑高一级。 */}
              {(slot.bestScore !== null || canScore) && (
                <div className="grp-score" data-review-score-bar={slot.slotKey}>
                  {slot.bestScore !== null && (
                    <span className="grp-score-best" data-review-best={slot.bestScore}>
                      <Star size={11} aria-hidden="true" />
                      {t('chat.review.bestScore', { n: slot.bestScore })}
                    </span>
                  )}
                  {slot.scores.length > 0 && (
                    <span
                      className="grp-score-detail"
                      data-review-scores={slot.scores.length}
                      data-tip={slot.scores
                        .map(s => `${s.reviewerName || s.reviewerId} ${s.score}${s.note ? `：${s.note}` : ''}`)
                        .join('\n')}
                    >
                      {slot.scores.map(s => `${s.reviewerName || s.reviewerId} ${s.score}`).join(' · ')}
                    </span>
                  )}
                  {canScore && scoreTarget !== slot.slotKey && (
                    <button
                      type="button"
                      className="grp-score-open"
                      onClick={() => openScore(slot)}
                      data-review-score-open={slot.slotKey}
                    >
                      {slot.bestScore === null ? t('chat.review.score') : t('chat.review.rescore')}
                    </button>
                  )}
                </div>
              )}

              {canScore && scoreTarget === slot.slotKey && (
                <div className="grp-score-form" data-review-score-form={slot.slotKey}>
                  <select
                    className="tc-input grp-score-select"
                    value={scoreReviewer}
                    onChange={e => pickReviewer(slot, e.target.value)}
                    aria-label={t('chat.review.scoreReviewer')}
                    data-review-score-reviewer={slot.slotKey}
                  >
                    {candidates.map(r => (
                      <option key={r.id} value={r.id}>{r.name}</option>
                    ))}
                  </select>
                  <input
                    className="tc-input grp-score-value"
                    type="number"
                    min={0}
                    max={100}
                    step={1}
                    inputMode="numeric"
                    value={scoreValue}
                    onChange={e => setScoreValue(e.target.value)}
                    aria-label={t('chat.review.scoreValue')}
                    data-review-score-value={slot.slotKey}
                  />
                  <input
                    className="tc-input grp-score-note"
                    type="text"
                    maxLength={500}
                    value={scoreNote}
                    onChange={e => setScoreNote(e.target.value)}
                    placeholder={t('chat.review.scoreNotePlaceholder')}
                    aria-label={t('chat.review.scoreNote')}
                    data-review-score-note={slot.slotKey}
                  />
                  <div className="grp-score-form-actions">
                    <TcButton
                      intent="primary"
                      loading={scoreSaving}
                      disabled={scoreSaving}
                      onClick={() => void submitScore(slot)}
                      data-review-score-submit={slot.slotKey}
                    >
                      {t('chat.review.scoreSubmit')}
                    </TcButton>
                    <TcButton
                      disabled={scoreSaving}
                      onClick={() => setScoreTarget(null)}
                      data-review-score-cancel={slot.slotKey}
                    >
                      {t('chat.review.cancel')}
                    </TcButton>
                  </div>
                </div>
              )}

              <div className="grp-actions">
                {/* 走 .tc-btn-* 令牌套（32px/15px），不用裸 size="small"：
                    那是第三套几何，A137 的棘轮只许减不许增。 */}
                <TcButton
                  intent="primary"
                  disabled={!slot.adoptable || busy}
                  loading={pending === `${slot.slotKey}:adopt`}
                  onClick={() => void run(slot, 'adopt')}
                  data-review-adopt={slot.slotKey}
                >
                  <Check className="mr-1" size={13} />
                  {t(ACTION_LABEL.adopt)}
                </TcButton>
                <TcButton
                  disabled={busy}
                  loading={pending === `${slot.slotKey}:keep`}
                  onClick={() => void run(slot, 'keep')}
                  data-review-keep={slot.slotKey}
                >
                  <Archive className="mr-1" size={13} />
                  {t(ACTION_LABEL.keep)}
                </TcButton>
                <TcButton
                  intent="danger"
                  variant="text"
                  disabled={busy}
                  onClick={() => setDiscardTarget(slot)}
                  data-review-discard={slot.slotKey}
                >
                  <Trash2 className="mr-1" size={13} />
                  {t(ACTION_LABEL.discard)}
                </TcButton>
              </div>
            </div>
          );
        })}
      </div>

      <button type="button" className="grp-refresh" onClick={onRefresh} disabled={loading} data-review-refresh>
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
            <TcButton onClick={() => setDiscardTarget(null)} data-review-discard-cancel>
              {t('chat.review.cancel')}
            </TcButton>
            <TcButton
              intent="danger"
              data-review-discard-confirm
              onClick={() => {
                const target = discardTarget;
                setDiscardTarget(null);
                if (target) void run(target, 'discard', true);
              }}
            >
              {t('chat.review.discardConfirm')}
            </TcButton>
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
