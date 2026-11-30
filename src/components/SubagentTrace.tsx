/**
 * 子代理轨迹（C3）—— 只投影原生事件，不自研编排。
 *
 * 数据来自 ACP `subagent_update` / Claude SDK 的 `parentToolId`，经 C2 的
 * capability 块统一成 { id, parentToolId, status, title }。这里做的是
 * **层级展示**：父子各一行、深度标记、状态如实显示。没有的字段不脑补。
 *
 * 为什么不放进 AgentTrace 的 stepRows：子代理不是「本轮的一个步骤」，
 * 它是另一条执行流；混进步骤会污染 stepCount / totalMs / 完成判定。
 */
import type { CapabilityBlock } from '../../shared/blocks';

interface Node {
  id: string;
  parent: string | null;
  title: string;
  status: string;
  depth: number;
}

function toNodes(blocks: readonly CapabilityBlock[]): Node[] {
  const nodes: Node[] = [];
  const parents = new Set<string>();
  for (const b of blocks) {
    if (b.kind !== 'subagent') continue;
    const rawParent = b.data.parentToolId ?? b.data.parentId;
    const parent = typeof rawParent === 'string' && rawParent ? rawParent : null;
    // 父节点由 parentToolId 派生（主任务那一步），不是脑补一个空壳：
    // 没有这个 id，层级就无从谈起，也就画不出「谁派生的谁」。
    if (parent && !parents.has(parent)) {
      parents.add(parent);
      nodes.push({ id: parent, parent: null, title: '主任务', status: 'completed', depth: 0 });
    }
    nodes.push({
      id: String(b.data.id ?? b.id),
      parent,
      title: typeof b.data.title === 'string' ? b.data.title : '子代理',
      status: typeof b.data.status === 'string' ? b.data.status : 'unknown',
      depth: parent ? 1 : 0,
    });
  }
  return nodes;
}

export function SubagentTrace({ blocks }: { blocks: readonly CapabilityBlock[] }) {
  const nodes = toNodes(blocks);
  if (nodes.length === 0) return null;
  return (
    <div className="tc-card my-2 px-3 py-2" data-subagent-trace>
      <div className="text-secondary mb-1">子代理轨迹</div>
      {nodes.map(n => (
        <div
          key={n.id}
          className="flex items-center gap-2 py-0.5 text-body"
          data-subagent-node={n.id}
          data-subagent-depth={String(n.depth)}
          data-subagent-status={n.status}
          style={{ paddingLeft: `${n.depth * 16}px`, color: 'var(--td-text-color-placeholder)' }}
        >
          <span aria-hidden="true">{n.depth === 0 ? '◆' : '└'}</span>
          <span>{n.title}</span>
          <span className="text-caption">{n.status}</span>
        </div>
      ))}
    </div>
  );
}
