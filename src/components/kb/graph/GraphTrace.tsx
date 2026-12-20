/**
 * 知识库引用溯源回放（P1）。
 *
 * 回放只有一个 interval：播放时每拍推进一格，到末拍由独立 effect 停表。
 * 未到步的节点根本不渲染（不是透明/隐藏），避免提前泄漏来源信息。
 */

import { useEffect, useState } from 'react';
import { Pause, Play, RotateCcw, X } from 'lucide-react';
import type { KbGraphTraceResponse } from '../../../../shared/kb-graph';

const STEP_INTERVAL_MS = 900;

export interface GraphTraceProps {
  trace: KbGraphTraceResponse | null;
  loading: boolean;
  error: string;
  onClose: () => void;
  onSelectNode: (nodeId: string) => void;
}

export function GraphTrace({
  trace,
  loading,
  error,
  onClose,
  onSelectNode,
}: GraphTraceProps): JSX.Element {
  const total = trace?.steps.length ?? 0;
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    setStep(0);
    setPlaying(Boolean(trace));
  }, [trace]);

  useEffect(() => {
    if (!playing || total === 0) return;
    const timer = window.setInterval(() => setStep(current => current + 1), STEP_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [playing, total]);

  useEffect(() => {
    if (step >= total && total > 0) setPlaying(false);
  }, [step, total]);

  const visible = trace ? trace.steps.slice(0, Math.min(step, total)) : [];
  return (
    <div className="kb-graph-trace" data-kb-graph-trace role="dialog" aria-label="引用溯源回放">
      <div className="kb-graph-trace-head">
        <div>
          <h3>引用溯源</h3>
          <p>本轮提问 → 首轮检索 → 命中片段 → 相似度 → 来源会话</p>
        </div>
        <button type="button" className="kb-icon-btn" aria-label="关闭溯源" onClick={onClose}>
          <X size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>

      <div className="kb-graph-trace-body" data-kb-graph-trace-body>
        {loading ? <p className="kb-graph-insp-empty">正在读取溯源链…</p> : null}
        {!loading && error ? <p className="kb-graph-insp-empty">{error}</p> : null}
        {!loading && !error && trace && !trace.complete ? (
          <p className="kb-graph-insp-empty">本轮没有可追溯的知识库引用事件。</p>
        ) : null}
        {visible.map((item, index) => (
          <div
            key={item.kind}
            className="kb-graph-trace-step"
            data-kb-graph-trace-step={item.kind}
            data-trace-step-index={index}
          >
            <span className="kb-graph-trace-n">{index + 1}</span>
            <div className="kb-graph-trace-text">
              <b>{item.label}</b>
              <p>{item.detail}</p>
              {item.kind === 'source' && item.nodeId ? (
                <button
                  type="button"
                  className="kb-graph-link-btn"
                  data-kb-graph-trace-locate
                  onClick={() => onSelectNode(item.nodeId!)}
                >
                  在图谱中定位
                </button>
              ) : null}
            </div>
          </div>
        ))}
      </div>

      <div className="kb-graph-trace-foot">
        <button
          type="button"
          data-kb-graph-trace-prev
          disabled={step <= 0}
          onClick={() => setStep(current => Math.max(0, current - 1))}
        >
          上一步
        </button>
        <button
          type="button"
          data-kb-graph-trace-play
          disabled={total === 0}
          onClick={() => {
            if (step >= total) setStep(0);
            setPlaying(value => !value);
          }}
        >
          {playing ? <Pause size={13} strokeWidth={1.6} /> : <Play size={13} strokeWidth={1.6} />}
          {playing ? '暂停' : '播放'}
        </button>
        <button
          type="button"
          data-kb-graph-trace-next
          disabled={step >= total}
          onClick={() => setStep(current => Math.min(total, current + 1))}
        >
          下一步
        </button>
        <button
          type="button"
          data-kb-graph-trace-reset
          disabled={total === 0}
          onClick={() => {
            setStep(0);
            setPlaying(false);
          }}
        >
          <RotateCcw size={13} strokeWidth={1.6} />
          重播
        </button>
      </div>
    </div>
  );
}
