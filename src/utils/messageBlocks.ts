import type { Block, Message } from '../types';
import { legacyToBlocks } from '../../shared/blocks';

/**
 * 一条消息 → 渲染块。**唯一实现**。
 *
 * 原来这段逻辑是 `ChatMessages` 里的一个 `useCallback`，只有消息流用得到。
 * M5 的顶部紧凑进度条要在**会话头部**读「最后一条助手消息的上下文占用」，
 * 而头部在 `App` 层渲染、拿不到那个闭包。再抄一份必然漂移 ——
 * 消息流认 `blocks` 优先、头部只认 `contentBlocks`，同一轮在上下两处
 * 显示不同的百分比，是这类「两处各算一遍」的典型后果。
 *
 * 三层优先级（与旧实现逐行一致）：
 *   1. `blocks`：新消息，块结构已落库
 *   2. `contentBlocks`：中间形态，文本/图片/工具三种
 *   3. `legacy`：只有 content + thinking + toolCalls 的老消息
 */
export function messageBlocks(message: Message): Block[] {
  if (message.blocks && message.blocks.length > 0) return message.blocks;

  if (message.contentBlocks && message.contentBlocks.length > 0) {
    return message.contentBlocks.map((b, i): Block => {
      if (b.type === 'text') {
        return { id: `cb-${i}`, type: 'text', text: b.text, state: 'done' };
      }
      if (b.type === 'image') {
        return { id: `cb-${i}`, type: 'image', image: b.image };
      }
      const t = b.toolCall;
      return {
        id: `cb-${i}`,
        type: 'tool',
        toolId: t.id,
        name: t.name,
        input: t.input,
        output: t.result,
        status: t.status === 'completed' ? 'completed' : t.status === 'error' ? 'failed' : 'running',
        isError: t.isError,
        startedAt: 0,
        endedAt: 0,
      };
    });
  }

  return legacyToBlocks({
    content: message.content,
    thinking: message.thinking,
    toolCalls: message.toolCalls,
    images: message.images,
  });
}
