/**
 * 消息块序列 → 渲染段（执行过程可视化重构 Phase 1）。
 *
 * ## 为什么要这一层
 *
 * 「哪些块属于过程、正文从哪开始」原先靠**位置猜测**散在渲染层：
 *   · `ProcessFlow.tsx` 取「最后一个 tool/thinking 之后」为正文；
 *   · `ChatMessages.tsx` 用 `lastTextIdx` / `anchorToolIdx` 双轨推答案起点；
 *   · 群聊与单聊各走一套。
 * 三处口径不同，遇到「思考 → 正文 → 尾部校验工具 → 正文」这种交错输出时，
 * 已经流式显示的正文会被重新划进过程区（用户看到正文被吸进折叠条）。
 *
 * 现在改成**按数组顺序切段**：连续的思考/工具聚成一个过程段，其余块各自
 * 成段，渲染层按顺序铺开即可 —— 不再有「答案起点」这种需要推断的概念，
 * 也不再因为尾部工具而把前面的正文吸回去。
 *
 * ## 三条硬规则（每条都对应一个真实缺陷）
 *
 * 1. **`raw` 跳过且不打断**：它从不渲染（`renderBlock` 返回 null），但 CLI
 *    每轮都会带一条 `system/init` 之类的未识别行。如果让它成段或断段，
 *    一轮过程会被拆成两三条摘要 —— 正是旧版「三个时钟并存」的成因。
 * 2. **`thinking` 与 `tool` 同一段**：思考是「为什么这么调」的注解，数据层
 *    （`buildTrace`）会把它挂到上一步工具下面；同段才能保持这个归属。
 * 3. **不合并相邻正文**：那是 `mergeAdjacentDuplicateTextBlocks()` 的职责。
 *    这里若顺手合并，去重逻辑就有了两份实现，一份改一份不改就会漂移。
 *
 * ⚠️ 本文件只放纯函数与类型，不许 import src/ 或 server/ 模块。
 */

import type { Block, ThinkingBlock, ToolBlock } from './blocks';

/** 过程段里允许出现的块型（思考与工具） */
export type TraceBlock = ThinkingBlock | ToolBlock;

/**
 * 渲染段。
 *
 * `key` 取段内首块的 id：流式追加只会往后长，首块不变，React 不会因为
 * 组内多了几步就把整段重挂载（重挂载会丢展开状态与滚动位置）。
 */
export type MessageSegment =
  | { kind: 'trace'; key: string; blocks: TraceBlock[] }
  | { kind: 'block'; key: string; block: Block };

/** 这个块能不能进过程段 */
export function isTraceBlock(block: Block): block is TraceBlock {
  return block.type === 'thinking' || block.type === 'tool';
}

/**
 * 块序列 → 渲染段（顺序保留，不丢块）。
 *
 * 切分口径：
 *   · `thinking` / `tool`  → 累积进当前过程段；
 *   · `raw`                → 跳过（不渲染，也不打断过程段）；
 *   · 其余（text / image / artifact / note / error / capability）
 *                          → 收口当前过程段，自己成为一段。
 *
 * 空过程段不产出（纯正文消息不该凭空多一个空壳）。
 */
export function partitionMessageBlocks(blocks: readonly Block[]): MessageSegment[] {
  const out: MessageSegment[] = [];
  let trace: TraceBlock[] = [];

  const flush = () => {
    if (trace.length === 0) return;
    out.push({ kind: 'trace', key: trace[0]!.id, blocks: trace });
    trace = [];
  };

  for (const block of blocks) {
    if (block.type === 'raw') continue;
    if (isTraceBlock(block)) {
      trace.push(block);
      continue;
    }
    flush();
    out.push({ kind: 'block', key: block.id, block });
  }
  flush();

  return out;
}
