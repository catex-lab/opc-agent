/**
 * 后台运行胶囊（窄屏 / 侧栏不可见时的兜底入口）。
 *
 * ## 为什么不在大屏出现
 *
 * 「哪个会话在跑」在大屏由左侧会话行直接表达（运行中 · 时长），那里天然带会话名、
 * 位置固定、点行即切换。再在输入区上方挂一颗只会重复同一个数字，所以本组件
 * 只在 `sidebarVisible === false`（窄屏单栏、侧栏收起、独立窗口等）时由 ChatPage 挂载。
 *
 * ## 交互（对齐 WorkBuddy 的后台任务胶囊）
 *
 * 收起态：「N 个会话运行中」；点击原地展开成列表（不跳走）。
 * 每条：会话名（Agent 名）+ 运行中 · 时长 + 停止按钮；点行才切到那个会话。
 * 全部结束后自动收起（list 为空时组件本身也返回 null）。
 *
 * 数据来自 `useAppState` 的 `backgroundRuns`（`/api/runs/active?exclude=当前会话`），
 * 与侧栏会话行同一份口径，不会出现两个数字。
 *
 * 注：文件沿用 `BackgroundTasksPill.tsx` 这个名字（不删/移已有文件），
 * 导出已改为 `BackgroundRunsCapsule`。
 */

import { useEffect, useState } from 'react';
import type { BackgroundTask } from '../hooks/useBackgroundTasks';
import type { RegisteredAgent } from '../types';
import { useTicker } from '../hooks/useTicker';
import { formatElapsed } from '../lib/formatElapsed';
import { useTranslation } from '../i18n';

interface BackgroundRunsCapsuleProps {
  /** 别的会话仍在跑的 run（已排除当前会话） */
  runs: BackgroundTask[];
  getAgent: (id: string) => RegisteredAgent | undefined;
  /** 点某一行：切到那个会话 */
  onOpen: (sessionId: string) => void;
  /** 点某一行右侧「停止」：中止那一轮 */
  onStop: (runId: string) => void;
}

export function BackgroundRunsCapsule({
  runs,
  getAgent,
  onOpen,
  onStop,
}: BackgroundRunsCapsuleProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  // 没有 sessionId 的 run 无处可跳，不进入列表（正常链路不会出现）
  const list = runs.filter(run => !!run.sessionId);
  const now = useTicker(list.length > 0);

  // 全部结束 → 收起面板（组件随后会因 list 为空整体不渲染）
  useEffect(() => {
    if (list.length === 0) setOpen(false);
  }, [list.length]);

  if (list.length === 0) return null;

  const liveDot = (
    <span className="tc-live-dot" aria-hidden="true">
      <span className="tc-live-core" style={{ backgroundColor: 'var(--td-brand-color)' }} />
      <span className="tc-live-ring" style={{ borderColor: 'var(--td-brand-color)' }} />
    </span>
  );

  if (!open) {
    return (
      <div className="tc-bg-runs-wrap">
        <button
          type="button"
          className="tc-bg-runs"
          data-bg-runs-capsule
          data-bg-runs={list.length}
          aria-expanded={false}
          onClick={() => setOpen(true)}
        >
          {liveDot}
          <span>{t('chat.bgTasks.capsule', { n: list.length })}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="tc-bg-runs-wrap">
      <div className="tc-bg-runs-panel" data-bg-runs-panel>
        <div className="tc-bg-runs-head">
          <div className="tc-bg-runs-title">
            {liveDot}
            <span className="truncate">{t('chat.bgTasks.capsule', { n: list.length })}</span>
          </div>
          <button
            type="button"
            className="tc-bg-runs-close"
            data-bg-runs-close
            aria-label={t('chat.bgTasks.collapse')}
            onClick={() => setOpen(false)}
          >
            {t('chat.bgTasks.collapse')}
          </button>
        </div>
        <div className="tc-bg-runs-list">
          {list.map(run => {
            const sessionId = run.sessionId as string;
            const name =
              (run.agentId ? getAgent(run.agentId)?.name : undefined) ??
              t('chat.bgTasks.otherSession');
            return (
              <div className="tc-bg-runs-row" key={run.runId} data-bg-run-row={sessionId}>
                <button
                  type="button"
                  className="tc-bg-runs-row-main"
                  onClick={() => {
                    setOpen(false);
                    onOpen(sessionId);
                  }}
                >
                  <span className="tc-bg-runs-name">{name}</span>
                  <span className="tc-bg-runs-time">
                    {t('chat.bgTasks.runningLabel')} · {formatElapsed(now - run.startedAt)}
                  </span>
                </button>
                <button
                  type="button"
                  className="tc-bg-runs-stop"
                  data-bg-run-stop={run.runId}
                  onClick={() => onStop(run.runId)}
                >
                  {t('chat.bgTasks.stop')}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export default BackgroundRunsCapsule;
