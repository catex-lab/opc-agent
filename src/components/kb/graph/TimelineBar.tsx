/**
 * 知识库关系图谱（P2）—— 时间轴回放控件。
 *
 * 播放状态由外层单一 effect 驱动；本组件只负责呈现与上报 seek。
 * prefers-reduced-motion 下禁用自动播放，手动拖动仍可用。
 */

import { Pause, Play, RotateCcw, X } from 'lucide-react';
import type { TimelineStop } from './graphTimeline';

export interface TimelineBarProps {
  stops: readonly TimelineStop[];
  cursor: number;
  playing: boolean;
  reduceMotion: boolean;
  onSeek: (cursor: number) => void;
  onTogglePlay: () => void;
  onReset: () => void;
  onClose: () => void;
}

export function TimelineBar({
  stops,
  cursor,
  playing,
  reduceMotion,
  onSeek,
  onTogglePlay,
  onReset,
  onClose,
}: TimelineBarProps): JSX.Element {
  const total = stops.length;
  const stop = stops[cursor];
  return (
    <div className="kb-graph-timeline" data-kb-graph-timeline>
      <div className="kb-graph-timeline-head">
        <div>
          <b>时间轴回放</b>
          <span data-kb-graph-timeline-count>
            {total === 0 ? '暂无可回放的会话' : `第 ${cursor + 1}/${total} 帧 · 累计 ${stop?.sessionCount ?? 0} 个会话`}
          </span>
        </div>
        <button
          type="button"
          className="kb-icon-btn"
          aria-label="关闭时间轴"
          data-kb-graph-timeline-close
          onClick={onClose}
        >
          <X size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>

      <input
        className="kb-graph-timeline-range"
        type="range"
        min={0}
        max={Math.max(0, total - 1)}
        step={1}
        value={cursor}
        disabled={total === 0}
        aria-label="回放进度"
        data-kb-graph-timeline-range
        onChange={event => onSeek(Number(event.target.value))}
      />

      <div className="kb-graph-timeline-stops">
        {stops.map(item => (
          <button
            key={item.timeEnd}
            type="button"
            className={`kb-graph-timeline-stop${item.index === cursor ? ' is-active' : ''}`}
            data-kb-graph-timeline-stop={item.index}
            aria-current={item.index === cursor ? 'step' : undefined}
            data-tip={item.timeEnd}
            onClick={() => onSeek(item.index)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="kb-graph-timeline-foot">
        <button
          type="button"
          data-kb-graph-timeline-play
          disabled={total === 0 || reduceMotion}
          data-tip={reduceMotion ? '系统已开启减少动态效果，自动播放已禁用' : undefined}
          onClick={onTogglePlay}
        >
          {playing ? <Pause size={13} strokeWidth={1.6} /> : <Play size={13} strokeWidth={1.6} />}
          {playing ? '暂停' : '播放'}
        </button>
        <button
          type="button"
          data-kb-graph-timeline-reset
          disabled={total === 0}
          onClick={onReset}
        >
          <RotateCcw size={13} strokeWidth={1.6} />
          回到起点
        </button>
        {reduceMotion ? (
          <span className="kb-graph-hint-text">已按系统设置禁用自动播放，可手动拖动。</span>
        ) : null}
      </div>
    </div>
  );
}
