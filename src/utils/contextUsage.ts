import type { Message } from '../types';
import { lastContextUsage, type ContextUsageView } from './formatUsage';
import { messageBlocks } from './messageBlocks';

/**
 * M5：会话头部那条上下文进度条要读的数。
 *
 * 口径与消息流**完全同源**：都走 `messageBlocks` → `lastContextUsage`，
 * 所以头顶的百分比与最后一条气泡里的「上下文 x%」不会出现两个值。
 *
 * 倒着找最近一条「带 contextUsage 块」的助手消息，而不是只看最后一条：
 * 最后一条可能是失败回合或纯工具调用，没有占用数据，但它前面那条是有的。
 * 找不到就返回 null —— 头部不画条，也不拿 session 上的旧值顶替。
 */
function headerContextUsageOf(messages: readonly Message[]): ContextUsageView | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'assistant') continue;
    const view = lastContextUsage(messageBlocks(m));
    if (view) return view;
  }
  return null;
}

export { headerContextUsageOf };
