/**
 * 消息的「来路」：普通提问 / 运行中追加的指令 / 纠偏重做。
 *
 * ## 为什么必须落库
 *
 * 只存在内存里的话，刷新之后历史里就只剩一条和普通提问长得一样的句子。
 * 下一轮装配上下文时它会被当成一次独立提问（语义完全不同），
 * 用户也看不出「这句是当时插进去的」。所以 `messages.kind` 是持久字段。
 *
 * `chat` 是老数据的默认值（迁移 DDL 里 `DEFAULT 'chat'`），
 * 读取侧不必区分「没有这个字段」与「就是普通对话」。
 *
 * ## 为什么不做成 `role` 的扩展
 *
 * `role` 是协议层的东西（user / assistant），数据库 CHECK 与上游适配器都认它；
 * 把 steering 塞进 role 会让「谁是用户」这件事在协议层失真。
 * kind 是应用层语义，两者正交。
 */
export type MessageKind = 'chat' | 'steering' | 'correction';

export const MESSAGE_KINDS: readonly MessageKind[] = ['chat', 'steering', 'correction'];

export function isMessageKind(value: unknown): value is MessageKind {
  return typeof value === 'string' && (MESSAGE_KINDS as readonly string[]).includes(value);
}

/**
 * 解析请求体里的 `kind`。
 *
 * 三态语义与仓库其它可选字段一致：
 *   - `undefined` / `null` → `'chat'`（老客户端不带这个字段，行为一字不变）
 *   - 合法值               → 原值
 *   - 非法值               → `null`，**由路由返回 400**
 *
 * 非法值不静默纠正成 `'chat'`：用户点的是「纠正」，静默当成普通提问
 * 会让他以为纠偏生效了，实际只是又发了一句话。
 */
export function parseMessageKind(raw: unknown): MessageKind | null {
  if (raw === undefined || raw === null) return 'chat';
  return isMessageKind(raw) ? raw : null;
}

/** 这类消息要不要给模型加语义标签。普通对话不加，原文照发。 */
export function steeringTag(kind: MessageKind): 'user_steering' | 'user_correction' | null {
  if (kind === 'steering') return 'user_steering';
  if (kind === 'correction') return 'user_correction';
  return null;
}

/**
 * 给发给模型的 prompt 加语义标签（**不改落库内容**）。
 *
 * 落库存用户原话，prompt 里带标签 —— 两者用途不同：
 *   - 界面/历史要读的是人话，标签是噪声；
 *   - 模型需要知道「这句是在上一轮跑到一半时插进来的」，
 *     否则它会把它当成一个新的独立任务，从头再来一遍。
 *
 * `chat` 原样返回，保证老路径逐字节不变。
 */
export function wrapSteeringPrompt(kind: MessageKind, text: string): string {
  const tag = steeringTag(kind);
  if (!tag) return text;
  const lead =
    tag === 'user_steering'
      ? '用户在你上一轮执行过程中追加的指令。把它当作对原任务的补充：与之冲突的部分以它为准，已经完成且不受影响的步骤不要重做。'
      : '用户打断并纠正了你上一轮的回答。按这条纠正重做这一轮，不要沿用上一轮里被纠正的结论；上一轮未受影响的部分可以复用。';
  return `<${tag}>\n${lead}\n\n${text}\n</${tag}>`;
}
