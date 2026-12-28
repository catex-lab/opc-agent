/**
 * 群聊任务看板 · 右侧常驻面板（C4 期三/期四）。
 *
 * ## 为什么从 ProcessPanel 里拆出来
 * 改造前 `ProcessPanel` 同时承载两件事：单聊的四态「过程」面板（right / top /
 * floating / minimized），和群聊的「任务」分区（任务台账 + 待审查变更区）。
 * 前者已被消息流内的 `ExecutionTrace` 完全替代（过程就该跟在正文里，不该
 * 在右侧再抄一份时间轴），后者是群协作独有的看板，与过程无关。
 * 于是过程面板随四态一起删掉，任务看板独立成这一个组件。
 *
 * ## 形态
 * 只有一个形态：**布局内的固定右栏**（与群成员栏 / 群设置面板同槽位、同宽
 * 236px，互斥）。不再有吸顶 / 浮动 / 最小化胶囊，因此也不需要
 * `panelGeometry.ts` 的吸附几何与 `preferences.json` 里的位置持久化。
 *
 * ## 锚点契约（闸门依赖，勿改）
 * `[data-panel-tasks]` / `[data-panel-tasks-empty]` / `[data-panel-task-summary]`
 * / `[data-panel-task-row]` / `[data-task-state]` / `[data-task-changes]`
 * / `[data-panel-task-refresh]` / `[data-panel-review]` / `[data-review-jump]`
 * 与拆分前逐字一致 —— `verify-task-panel-ui` / `verify-group-review-ui` 不用改。
 */

import { useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from '../i18n';
import type { TaskPanelRow } from '../taskPanel';
import '../trace/groupTaskPanel.css';

/** 顶部汇总（与 `summarizeTaskRows` 同形，这里取它的返回类型避免两处漂移） */
export interface TaskPanelSummary {
  total: number;
  running: number;
  review: number;
  done: number;
  blocked: number;
  pendingChanges: number;
}

export interface GroupTaskPanelProps {
  /** 任务行：由 `useGroupTasks` 派生好传进来，面板只画 */
  rows: readonly TaskPanelRow[];
  summary?: TaskPanelSummary;
  onRefresh?: () => void;
  /** 期四：待审查变更区（可选）。传了就在任务列表下方挂一块 */
  reviewPanel?: ReactNode;
  /** ⑦b：编排回滚点区（可选）。与审查区同槽位、上下排列 */
  checkpointPanel?: ReactNode;
  /** 关掉看板（回到群成员栏）。缺省不渲染关闭键 */
  onClose?: () => void;
  /** 编排仍在跑：头部挂一条 14×2 扫描线 */
  isStreaming?: boolean;
}

export function GroupTaskPanel({
  rows,
  summary,
  onRefresh,
  reviewPanel,
  checkpointPanel,
  onClose,
  isStreaming = false,
}: GroupTaskPanelProps) {
  const { t } = useTranslation();
  const reviewRef = useRef<HTMLDivElement | null>(null);

  return (
    <aside className="gtp" data-group-task-panel aria-label={t('chat.flow.panel.tabTasks')}>
      <div className="gtp-hd">
        <b className="gtp-title">{t('chat.flow.panel.tabTasks')}</b>
        <span className="gtp-pill" data-panel-pill>
          {t('chat.flow.panel.taskCount', { n: rows.length })}
        </span>
        {isStreaming && <i className="gtp-live" data-panel-live aria-hidden="true" />}
        {onClose && (
          <button
            type="button"
            className="gtp-close"
            data-panel-close
            aria-label={t('chat.flow.panel.tasksClose')}
            data-tip={t('chat.flow.panel.tasksClose')}
            onClick={onClose}
          >
            <X size={13} strokeWidth={1.75} aria-hidden="true" />
          </button>
        )}
      </div>

      <div className="gtp-body" data-panel-tasks>
        {rows.length === 0 ? (
          <div className="gtp-empty" data-panel-tasks-empty>
            {t('chat.flow.panel.tasksEmpty')}
          </div>
        ) : (
          <>
            {summary && (
              <div className="gtp-summary" data-panel-task-summary>
                {summary.running > 0 && (
                  <span className="gtp-chip is-running">
                    {t('chat.flow.panel.stateRunning')} {summary.running}
                  </span>
                )}
                {summary.review > 0 && (
                  <button
                    type="button"
                    className="gtp-chip is-review"
                    data-review-jump
                    aria-label={t('chat.review.jump')}
                    data-tip={t('chat.review.jump')}
                    onClick={() => reviewRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })}
                  >
                    {t('chat.flow.panel.stateReview')} {summary.review}
                  </button>
                )}
                {summary.done > 0 && (
                  <span className="gtp-chip is-done">
                    {t('chat.flow.panel.stateDone')} {summary.done}
                  </span>
                )}
                {summary.blocked > 0 && (
                  <span className="gtp-chip is-blocked">
                    {t('chat.flow.panel.stateBlocked')} {summary.blocked}
                  </span>
                )}
              </div>
            )}
            <div className="gtp-list" data-panel-task-list>
              {rows.map(row => (
                <div
                  key={row.id}
                  className={`gtp-row is-${row.state}`}
                  data-panel-task-row={row.id}
                  data-task-state={row.state}
                >
                  <span className="gtp-dot" data-task-state-dot aria-hidden="true" />
                  <div className="gtp-row-main">
                    <span className="gtp-row-title" data-tip={row.title}>{row.title}</span>
                    <span className="gtp-row-meta">
                      {row.agentIds.join(t('contacts.memberSeparator')) || '—'}
                      {row.pendingChanges > 0 && (
                        <span className="gtp-changes" data-task-changes>
                          {t('chat.flow.panel.changeCount', { n: row.pendingChanges })}
                        </span>
                      )}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        {onRefresh && (
          <button type="button" className="gtp-refresh" data-panel-task-refresh onClick={onRefresh}>
            {t('chat.flow.panel.refresh')}
          </button>
        )}

        {/* 期四：待审查变更。不并进 taskRows —— 任务已结案但槽位仍待审是常态
            （编排收尾落 pending_review），那时列表可能是空的。 */}
        {reviewPanel && (
          <div className="gtp-review" data-panel-review ref={reviewRef}>
            <div className="gtp-review-title">{t('chat.review.open')}</div>
            {reviewPanel}
          </div>
        )}

        {/* ⑦b：回滚点不并进任务行 —— 任务已结案的点仍然要能回滚 */}
        {checkpointPanel && (
          <div className="gtp-review" data-panel-checkpoint-slot>
            {checkpointPanel}
          </div>
        )}
      </div>
    </aside>
  );
}
