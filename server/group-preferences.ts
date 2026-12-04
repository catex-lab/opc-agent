/**
 * 群聊运行偏好的唯一解析出口（C4 期一）。
 *
 * 为什么单独抽出来：这两个偏好有三态，而且「请求体 / 会话落库值 / 产品默认」
 * 三层优先级一旦在两个路由里各写一遍，就会出现前端开关显示一套、后端按另一套
 * 跑的静默错配。抽成纯函数后，闸门可以直接对判据下断言，不必在源码文本里
 * 找字符串（那种断言搬家就假红）。
 */

/** 会话行里两个可空整数列（1 = 开，0 = 关，NULL = 没设过） */
export interface StoredGroupPreferences {
  group_worktree?: number | null;
  auto_merge?: number | null;
}

export type NullableBoolResult =
  | { ok: true; value: boolean | null | undefined }
  | { ok: false; error: string };

/**
 * 请求/补丁字段的三态校验。
 *
 * `undefined` = 这次没带（不动）；`null` = 清回没设过；boolean = 明确设置。
 * 类型错一律 400，不静默当 false —— 否则 `"false"` 这种错误输入会被按某个
 * 实现者随手写的真值规则解释，用户以为设了、实际跑的是另一套。
 */
export function parseNullableBool(raw: unknown, field: string): NullableBoolResult {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  if (typeof raw === 'boolean') return { ok: true, value: raw };
  return { ok: false, error: `${field} 只能是布尔值或 null，收到 ${JSON.stringify(raw)}` };
}

/** 三态偏好转 SQLite 整数：null = 清空，undefined = 这一项不动 */
export function nullableBoolToSql(value: boolean | null | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return value ? 1 : 0;
}

/**
 * 隔离开关：请求 > 会话落库 > 自动（undefined）。
 *
 * 保留 undefined 而不是在这里替用户决定：自动档还要看编排模式与目标目录
 * 是不是 git 仓库，那两件事不属于偏好解析层。
 */
export function resolveWorktreePreference(
  requestValue: unknown,
  stored: StoredGroupPreferences
): boolean | undefined {
  if (typeof requestValue === 'boolean') return requestValue;
  const saved = stored.group_worktree;
  if (saved === null || saved === undefined) return undefined;
  return saved !== 0;
}

/**
 * 自动汇合：请求 > 会话落库 > 新默认 false。
 *
 * 默认 false 是产品决策：期四的「待审查」入口若默认 true，干净任务会在用户
 * 看到之前就被合并并清理，那个入口长期没有内容可展示。老用户显式设过
 * auto_merge=1 则保持旧行为（结束即合并）。
 */
export function resolveAutoMerge(requestValue: unknown, stored: StoredGroupPreferences): boolean {
  if (typeof requestValue === 'boolean') return requestValue;
  const saved = stored.auto_merge;
  if (saved === null || saved === undefined) return false;
  return saved !== 0;
}
