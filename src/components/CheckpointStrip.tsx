/**
 * Checkpoint 渲染位（C3）—— 只展示，不做回滚。
 *
 * 真正的 checkpoint / fork / rollback 逻辑属 C4（git 隐藏 ref + 新分支会话）。
 * 这里先把「这一步是一个检查点」如实画出来，避免后端给了数据界面却接不住；
 * **不画「回到这一步」按钮** —— 没有真回滚能力时给按钮就是假控件（C1 纪律）。
 */
import type { CapabilityBlock } from '../../shared/blocks';

export function CheckpointStrip({ blocks }: { blocks: readonly CapabilityBlock[] }) {
  const points = blocks.filter(b => b.kind === 'checkpoint');
  if (points.length === 0) return null;
  return (
    <div className="tc-card my-2 px-3 py-2" data-checkpoint-strip>
      <div className="text-secondary mb-1">检查点</div>
      {points.map(b => (
        <div key={b.id} className="text-body" data-checkpoint-node={String(b.data.id ?? b.id)}>
          {typeof b.data.label === 'string' ? b.data.label : '检查点'}
          <span className="text-caption ml-2" style={{ color: 'var(--td-text-color-placeholder)' }}>
            回滚能力未接入
          </span>
        </div>
      ))}
    </div>
  );
}
