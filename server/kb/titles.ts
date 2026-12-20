/**
 * 会话标题的安全出口：首轮注入（inject.ts）与关系图谱（graph-store.ts）共用。
 *
 * 标题可能被用户随手贴进密钥，所以任何对外输出标题的地方都必须过脱敏；
 * 两份实现迟早分叉，收口到这一处。
 */

import * as chatDb from '../db.js';
import { redactForStorage } from './redact.js';
import { clipChars } from './text.js';

/**
 * 读取并脱敏会话标题。
 *
 * `cache` 由调用方按请求持有，避免同一批节点反复查主库。返回值：
 *   - 有标题且干净 → 截断后的标题
 *   - 命中脱敏 → 「（标题已脱敏）」
 *   - 会话不存在/无标题/查询失败 → undefined
 */
export function safeSessionTitle(
  sessionId: string,
  cache: Map<string, string | undefined>
): string | undefined {
  if (cache.has(sessionId)) return cache.get(sessionId);
  let title: string | undefined;
  try {
    const session = chatDb.getSession(sessionId);
    if (session?.title) {
      const { text, redactedCount } = redactForStorage(session.title);
      title = redactedCount > 0 ? '（标题已脱敏）' : clipChars(text, 60);
    }
  } catch {
    title = undefined;
  }
  cache.set(sessionId, title);
  return title;
}
