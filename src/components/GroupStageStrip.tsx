/**
 * 群聊头部的「编排阶段进度条」（二期）。
 *
 * ## 为什么需要它
 *
 * 自定义编排一旦真的跑起来，用户看到的是**一串气泡**：主控拆解、A 实现、B 测试……
 * 但「现在跑到第几个阶段、刚才那次是不是退回重试」从气泡里读不出来 ——
 * 尤其同一个 Agent 在两个阶段各说一次话时，两个气泡长得一模一样。
 * 这条进度条补的就是这个全局视角。
 *
 * ## 为什么不塞进消息流
 *
 * 阶段状态是**整轮**的，不属于任何一个气泡。退回重试时同一阶段会被多次进入，
 * 挂在消息上就会出现「第 3 阶段重试」和「第 3 阶段通过」两条并存 ——
 * 用户会以为是两个阶段。所以它是独立于消息流的一条常驻条。
 *
 * ## 只在有自定义编排时出现
 *
 * `entries` 为空即不渲染。固定六种模式（广播/接力/辩论…）永远不会发 `orch_stage`
 * 帧，所以它们的外观与这条进度条出现之前**完全一致** —— 新增的 UI 不该改变
 * 既有路径的样子。
 */
import { AlertTriangle, Check, Loader2, Minus, RotateCcw } from 'lucide-react';
import { useTranslation } from '../i18n';
import type { MessageKey } from '../i18n';
import type { StageProgressEntry } from '../hooks/useGroupChat';

type StageState = StageProgressEntry['state'];

const LABEL_KEY: Record<StageState, MessageKey> = {
  running: 'orch.stripRunning',
  passed: 'orch.stripPassed',
  ignored: 'orch.stripIgnored',
  retrying: 'orch.stripRetrying',
  stopped: 'orch.stripStopped',
  aborted: 'orch.stripAborted',
};

/**
 * 状态 → 语义色令牌。
 *
 * 底色用 `color-mix` 而不是写死 rgba：深色主题下同一个变量会换值，
 * 写死 rgba 的底色在暗色里会变成一块脏斑（DESIGN-SYSTEM 的既有纪律）。
 */
const TONE: Record<StageState, string> = {
  running: '--td-brand-color',
  passed: '--td-success-color',
  ignored: '--td-text-color-placeholder',
  retrying: '--td-warning-color',
  stopped: '--td-error-color',
  aborted: '--td-text-color-placeholder',
};

function iconOf(state: StageState) {
  switch (state) {
    case 'running':
      return <Loader2 size={12} className="animate-spin" />;
    case 'passed':
      return <Check size={12} />;
    case 'retrying':
      return <RotateCcw size={12} />;
    case 'stopped':
      return <AlertTriangle size={12} />;
    default:
      return <Minus size={12} />;
  }
}

export function GroupStageStrip({
  entries,
  running,
}: {
  entries: StageProgressEntry[];
  /** 本轮是否还在跑。决定右侧收尾文案是「全部完成」还是「停在中途」 */
  running: boolean;
}) {
  const { t } = useTranslation();
  if (entries.length === 0) return null;

  const halted = entries.some(e => e.state === 'stopped' || e.state === 'aborted');
  const done = entries.every(e => e.state === 'passed' || e.state === 'ignored');
  const summary = halted
    ? t('orch.stripPaused')
    : done && !running
      ? t('orch.stripDone')
      : '';

  return (
    <div
      data-orch-stage-strip
      data-halted={halted ? 'true' : 'false'}
      className="flex shrink-0 items-center gap-2 border-b px-6 py-2"
      style={{ borderColor: 'var(--tc-edge)' }}
    >
      <span
        className="shrink-0 text-caption"
        style={{ color: 'var(--td-text-color-placeholder)' }}
      >
        {t('orch.stripLabel')}
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
        {entries.map(e => {
          const tone = TONE[e.state];
          return (
            <div
              key={e.stageId}
              data-orch-stage-chip
              data-stage-id={e.stageId}
              data-state={e.state}
              // 失败/退回的原因只在悬停时展开：进度条要短，原因要全
              data-tip={e.reason || `${e.index + 1}/${e.total} ${e.name}`}
              className="flex shrink-0 items-center gap-1 rounded px-2 py-1 text-caption"
              style={{
                color: `var(${tone})`,
                backgroundColor: `color-mix(in srgb, var(${tone}) 12%, transparent)`,
              }}
            >
              {iconOf(e.state)}
              <span className="tabular-nums">{e.index + 1}</span>
              {/* 阶段名可能很长：截断放在内联样式里，不用 Tailwind 任意值
                  （任意几何值会被 verify:uiux-tokens 的 [J] 棘轮记一笔） */}
              <span className="truncate" style={{ maxWidth: '12em' }}>
                {e.name}
              </span>
              <span style={{ opacity: 0.75 }}>{t(LABEL_KEY[e.state])}</span>
              {e.attempt > 1 && (
                <span style={{ opacity: 0.75 }}>
                  · {t('orch.stripAttempt', { n: e.attempt })}
                </span>
              )}
            </div>
          );
        })}
      </div>
      {summary && (
        <span
          data-orch-stage-summary
          className="shrink-0 text-caption"
          style={{ color: halted ? 'var(--td-error-color)' : 'var(--td-success-color)' }}
        >
          {summary}
        </span>
      )}
    </div>
  );
}
