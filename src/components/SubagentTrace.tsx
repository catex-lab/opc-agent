/**
 * 子代理轨迹（C3 建位，C5 补成完整投影）—— 只投影原生事件，不自研编排。
 *
 * 数据来自 ACP `subagent_update` / Claude SDK 的 `parent_tool_use_id`，统一成
 * capability(subagent) 块：{ id, parentToolId, title, status, input?, output? }。
 * 这里做层级与原文展示：父子各一行、深度标记、输入/输出如实显示，没有就留空。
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
  input?: string;
  output?: string;
}

const textOf = (v: unknown): string | undefined =>
  typeof v === 'string' && v ? v : undefined;

function toNodes(blocks: readonly CapabilityBlock[]): Node[] {
  const nodes: Node[] = [];
  const parents = new Set<string>();
  const parentOf = new Map<string, string | null>();
  // 父 id 若本身就是一个真实子代理节点，不能再用「主任务」空壳画第二行。
  const realIds = new Set(
    blocks
      .filter(b => b.kind === 'subagent' && typeof b.data.id === 'string' && b.data.id)
      .map(b => String(b.data.id))
  );
  // 先建完整父子表，再按链算深度：子代理自己也可能派生下一层。
  for (const b of blocks) {
    if (b.kind !== 'subagent') continue;
    const rawParent = b.data.parentToolId ?? b.data.parentId;
    const id = String(b.data.id ?? b.id);
    parentOf.set(id, typeof rawParent === 'string' && rawParent ? rawParent : null);
  }
  const depthOf = (id: string): number => {
    let depth = 0;
    let cursor = parentOf.get(id) ?? null;
    while (cursor && depth < 8) {
      depth += 1;
      cursor = parentOf.get(cursor) ?? null;
    }
    return depth;
  };
  for (const b of blocks) {
    if (b.kind !== 'subagent') continue;
    const rawParent = b.data.parentToolId ?? b.data.parentId;
    const parent = typeof rawParent === 'string' && rawParent ? rawParent : null;
    // 父节点由 parentToolId 派生（主任务那一步），不是脑补一个空壳：
    // 没有这个 id，层级就无从谈起，也就画不出「谁派生的谁」。
    // 父行的状态在块里没有证据，标「未知」而不是假称完成。
    if (parent && !parents.has(parent) && !realIds.has(parent)) {
      parents.add(parent);
      nodes.push({ id: parent, parent: null, title: '主任务', status: '未知', depth: 0 });
    }
    nodes.push({
      id: String(b.data.id ?? b.id),
      parent,
      title: typeof b.data.title === 'string' ? b.data.title : '子代理',
      status: typeof b.data.status === 'string' ? b.data.status : 'unknown',
      depth: depthOf(String(b.data.id ?? b.id)),
      input: textOf(b.data.input),
      output: textOf(b.data.output),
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
          className="py-0.5 text-body"
          data-subagent-node={n.id}
          data-subagent-depth={String(n.depth)}
          data-subagent-status={n.status}
          style={{ paddingLeft: `${n.depth * 16}px`, color: 'var(--td-text-color-placeholder)' }}
        >
          <div className="flex items-center gap-2">
            <span aria-hidden="true">{n.depth === 0 ? '◆' : '└'}</span>
            <span>{n.title}</span>
            <span className="text-caption">{n.status}</span>
          </div>
          {n.input && (
            <div className="text-caption truncate" data-subagent-input data-tip={n.input}>
              输入：{n.input}
            </div>
          )}
          {n.output && (
            <div className="text-caption truncate" data-subagent-output data-tip={n.output}>
              输出：{n.output}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
