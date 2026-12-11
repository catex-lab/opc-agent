/**
 * Steering 待注入队列（M3 批次二的纯逻辑内核）。
 *
 * ## 为什么是一个独立模块而不是散在 hook 里
 *
 * 「谁该收到这条插话」是纯函数能判清的事（会话 + 成员 + 定向），
 * 而 React 的闭包/重渲染会把这类判断搅成「看起来对、切会话就错」。
 * 这里不 import React、不读全局，闸门可以直接 new 一个跑断言。
 *
 * ## 语义
 *
 * - 一轮正在跑时，用户新发的指令**不打断**，先进队列（模式 A「追加」）。
 * - 这一轮结束后 `drain` 取出，作为下一轮的输入（带 `<user_steering>` 标签）。
 * - 群聊里一条插话默认只给**主控**；显式指定 `targetAgentId` 时只给那个成员。
 *   不广播 —— 一句插话被 N 个成员各执行一遍，产出会互相打架。
 * - 模式 B「纠偏」不走这个队列：它要立刻打断并原地重跑，排队就失去意义。
 */

import type { MessageKind } from './message-kind.js';

export interface SteeringEntry {
  /** 已落库的那条 user 消息 id（队列与历史指向同一条，避免两套 id） */
  id: string;
  sessionId: string;
  text: string;
  kind: Extract<MessageKind, 'steering' | 'correction'>;
  /**
   * 群聊定向：只给这个成员。缺省 = 主控（由调用方在 drain 时决定谁是主控，
   * 这个模块不认识编排模式）。
   */
  targetAgentId?: string;
  createdAt: number;
}

/**
 * 把多条待注入指令合成一段 prompt。
 *
 * 多条时按到达顺序用空行分隔 —— 顺序是语义的一部分（先说的和后补的
 * 冲突时，通常以后补的为准，模型需要看到这个次序）。
 */
export function mergeSteeringText(entries: readonly SteeringEntry[]): string {
  return entries
    .map(e => e.text.trim())
    .filter(Boolean)
    .join('\n\n');
}

/**
 * 这条插话该不该给 `recipientId` 这个成员。
 *
 * - 有定向：只有定向成员收
 * - 无定向：只有主控收（`controllerId` 由调用方按编排模式给出）
 *
 * 没有主控（单聊）时 `controllerId` 传会话的 agentId，语义自然退化成「给它」。
 */
export function steeringTargets(
  entry: SteeringEntry,
  recipientId: string,
  controllerId: string | undefined
): boolean {
  if (entry.targetAgentId) return entry.targetAgentId === recipientId;
  return !!controllerId && controllerId === recipientId;
}

export class SteeringBuffer {
  private bySession = new Map<string, SteeringEntry[]>();

  add(entry: SteeringEntry): void {
    const list = this.bySession.get(entry.sessionId) ?? [];
    list.push(entry);
    this.bySession.set(entry.sessionId, list);
  }

  peek(sessionId: string): readonly SteeringEntry[] {
    return this.bySession.get(sessionId) ?? [];
  }

  size(sessionId: string): number {
    return this.bySession.get(sessionId)?.length ?? 0;
  }

  /**
   * 取走这个成员该收的条目；取走后从队列里删除。
   *
   * `recipientId` 省略 = 取走该会话全部（单聊 / 调用方已确定收件人）。
   * 返回空数组 = 没有待注入项，调用方按「不追加」处理。
   */
  drain(sessionId: string, recipientId?: string, controllerId?: string): SteeringEntry[] {
    const list = this.bySession.get(sessionId);
    if (!list || list.length === 0) return [];
    if (recipientId === undefined) {
      this.bySession.delete(sessionId);
      return list.slice();
    }
    const taken: SteeringEntry[] = [];
    const rest: SteeringEntry[] = [];
    for (const entry of list) {
      if (steeringTargets(entry, recipientId, controllerId)) taken.push(entry);
      else rest.push(entry);
    }
    if (rest.length > 0) this.bySession.set(sessionId, rest);
    else this.bySession.delete(sessionId);
    return taken;
  }

  clear(sessionId: string): void {
    this.bySession.delete(sessionId);
  }
}
