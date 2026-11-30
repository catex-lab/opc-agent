/**
 * Checkpoint 渲染位（C3 展示 + C4 动作）。
 *
 * 展示：「这一步是一个检查点」——后端已把工作区快照进 git 隐藏 ref（C4）。
 * 动作：只有块的 `data.supported === true`（后端声明真有可恢复的 ref）
 * 且上层接了 `onRollback` 时才画「回到这一步」——没有真回滚能力时
 * 给按钮就是假控件（C1 纪律）；能力未接线时如实显示「不可回滚」。
 *
 * 回滚语义（C4，诚实第一）：文件恢复到快照态 + 生成新分支会话
 * （不续接旧 Agent 上下文）+ 原会话原样保留。覆盖磁盘文件是破坏性
 * 动作，弹确认框后才真正发起。
 */
import { useState } from 'react';
import type { CapabilityBlock } from '../../shared/blocks';
import { ConfirmDialog } from './ConfirmDialog';

export function CheckpointStrip({
  blocks,
  onRollback,
}: {
  blocks: readonly CapabilityBlock[];
  /** 确认后真正发起回滚（App 层调 rollback 端点并跳到分支会话）。不传时不画按钮。 */
  onRollback?: (block: CapabilityBlock) => void;
}) {
  const points = blocks.filter(b => b.kind === 'checkpoint');
  /** 待确认回滚的检查点（null = 没有对话框） */
  const [pending, setPending] = useState<CapabilityBlock | null>(null);
  if (points.length === 0) return null;
  return (
    <div className="tc-card my-2 px-3 py-2" data-checkpoint-strip>
      <div className="text-secondary mb-1">检查点</div>
      {points.map(b => {
        const supported = b.data.supported === true && typeof b.data.ref === 'string';
        return (
          <div
            key={b.id}
            className="text-body flex items-center justify-between"
            data-checkpoint-node={String(b.data.id ?? b.id)}
          >
            <span>{typeof b.data.label === 'string' ? b.data.label : '检查点'}</span>
            {supported && onRollback ? (
              <button
                type="button"
                className="tc-btn-secondary"
                data-checkpoint-rollback={String(b.data.ref)}
                onClick={() => setPending(b)}
              >
                回到这一步
              </button>
            ) : (
              <span
                className="text-caption"
                style={{ color: 'var(--td-text-color-placeholder)' }}
              >
                {b.data.supported === false && typeof b.data.reason === 'string'
                  ? b.data.reason
                  : '不可回滚'}
              </span>
            )}
          </div>
        );
      })}

      {/* 回滚确认。覆盖磁盘文件不可逆，值得多一次明确确认（与删除会话同一立场）。
          对话侧不是「回到过去」而是分支：做不到的事在正文里明说，不给含糊期待。 */}
      <ConfirmDialog
        open={!!pending}
        title="回到这一步"
        confirmText="回滚"
        danger
        onCancel={() => setPending(null)}
        onConfirm={() => {
          if (pending) onRollback?.(pending);
          setPending(null);
        }}
      >
        <p>
          会把工作目录的文件恢复到「{typeof pending?.data.label === 'string' ? pending.data.label : '该检查点'}
          」时刻，之后的文件改动会被覆盖。
        </p>
        <p className="mt-1.5" style={{ color: 'var(--td-text-color-placeholder)' }}>
          对话会分支出新会话（不续接旧 Agent 上下文），原会话原样保留。
        </p>
      </ConfirmDialog>
    </div>
  );
}
