/**
 * 会话的**本地**标记：免打扰、手动标记未读，以及群聊设置里的几项个人偏好。
 *
 * ## 为什么不落库
 *
 * 这些都是「我这台机器上怎么显示」的偏好，不是会话本身的属性：
 * **两个例外见下面的 `groupWorktree` / `groupAutoMerge`** —— 它们决定后端
 * 用哪个目录、什么时候合并，不是显示偏好，必须落库。
 * 免打扰不影响后端怎么跑，标记未读更只是一个视觉提醒，群昵称/群备注
 * 只有本人看得见。落库要动 `sessions` 表（加列 + 迁移 + PATCH 接口），
 * 而收益只是「换台机器也记得」—— 这是个单机桌面应用，这个收益不存在。
 *
 * 已有的 `pinned` 之所以落库，是因为它改变的是**会话排序**，属于数据。
 *
 * ## 为什么要有 subscribe
 *
 * 右键菜单改完标记后，列表必须立刻重画。用 `useSyncExternalStore` 订阅一个
 * 模块级快照，比「把状态提到 App 再一层层传下去」改动面小得多，也不会因为
 * 忘了透传某个中间层而出现「点了没反应」。
 *
 * ## `muted` 与 `notifyMode` 的关系（P7 群设置）
 *
 * 群消息设置有四种状态（正常提醒 / 不提醒 / 收进群助手且不提醒 / 屏蔽），
 * 但满世界都在读的 `isMuted()` 是个布尔。所以：
 *   - `notifyMode` 是**唯一事实来源**；
 *   - `muted` 是它的投影（`muted = notifyMode !== 'normal'`），
 *     为了让老代码与列表里的静音图标继续工作而保留。
 * 写 `muted` 的旧入口（`toggleMuted`）会同步把 `notifyMode` 归位，
 * 不会出现「开关显示不提醒、下拉却显示正常」的分裂。
 */

import { useSyncExternalStore } from 'react';
import { api } from './api';

const KEY = 'opc:sessionFlags';

/** 群消息接收方式。P7 群聊设置面板的「群消息设置」下拉 */
export type NotifyMode = 'normal' | 'muted' | 'assistant' | 'blocked';

export interface SessionFlags {
  /** 消息免打扰：不弹未读红点，只留一个静音图标。= `notifyMode !== 'normal'` 的投影 */
  muted?: boolean;
  /** 手动标记未读（打开会话即清除） */
  unread?: boolean;
  /** 我在本群的昵称（群聊设置里改；空 = 用不着，不显示） */
  nickname?: string;
  /** 群聊备注：自己给这个群写的一行说明 */
  remark?: string;
  /**
   * 群头像（A115）：头像预设 id，空 = 用「多人群」图标兜底。
   *
   * 为什么和 nickname / remark 一样只存本地：这三项都是「我这台机器上
   * 这个群长什么样」，不是群本身的数据（群的数据是成员与编排模式，
   * 它们在服务端）。落库要给 sessions 表加一列 + 迁移 + PATCH 接口，
   * 收益只是「换台机器也记得」—— 单机桌面应用上没有这个场景。
   * 真要多端同步的那天，把它挪进 sessions 表即可，前端只改读写处。
   */
  avatar?: string;
  /**
   * 群自定义头像图片（A160 同款覆盖层）：`/api/avatars/<file>` 的 URL，空 = 没上传。
   *
   * 渲染优先级：avatarImage > avatar（预设）> 成员拼贴（GroupAvatar 的默认）。
   * 与 avatar 一样是「我这台机器上这个群长什么样」的本地标记，不落 sessions 表；
   * 图片文件本体走 A160 的 data/avatars/ 仓库，服务端按 sessionId 登记引用、
   * 移除时自动回收无人引用的文件。
   */
  avatarImage?: string;
  /** 群消息接收方式；缺省等同 'normal' */
  notifyMode?: NotifyMode;
  /**
   * A225/A244：群聊并行隔离（git worktree），三态：
   *   true = 明确开；false = 明确关（占位，不再被 patch 清掉）；
   *   undefined（字段不存在）= 用户没动过 → 请求里不发这个字段，
   *   服务端走自动策略（并行模式 + git 仓库 → 开）。
   * C4 期一起改为**落库**：它决定后端用哪个检出，不是纯本地显示偏好。
   * localStorage 只留作同一会话内即时回显的镜像，事实来源是 sessions.group_worktree。
   */
  groupWorktree?: boolean;
  /**
   * C4 期一：编排结束是否自动合并并清理隔离检出。false = 进入待审查。
   * 缺省等同 false；与 sessions.auto_merge 一一对应，localStorage 是镜像。
   */
  groupAutoMerge?: boolean;
  /**
   * R-13：并行隔离时是否把主区 `.env*` 复制进成员检出。缺省 / false = 不注入（默认）。
   * 与 sessions.group_env_hydrate 一一对应；localStorage 只作同一会话内的即时回显镜像。
   */
  groupEnvHydrate?: boolean;
}

type FlagMap = Record<string, SessionFlags>;

function read(): FlagMap {
  try {
    const raw = localStorage.getItem(KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? (parsed as FlagMap) : {};
  } catch {
    // localStorage 被禁用 / 内容损坏：当作没有标记，不要让列表挂掉
    return {};
  }
}

/** 当前快照。每次写入都换一个新对象 —— useSyncExternalStore 靠引用比较 */
let snapshot: FlagMap = read();

const listeners = new Set<() => void>();

function write(next: FlagMap): void {
  snapshot = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* 存不下就算了：本次会话内仍然生效，只是重启后丢 */
  }
}

/**
 * 正在飞、还没落地的 PATCH：`sessionId → 字段名集合`。
 *
 * ## 为什么需要它（2026-12-05，「群头像上传后无更新」的真正根因之一）
 *
 * 写路径是「先写本地镜像（立刻可见）→ 再发 PATCH（异步落库）」。
 * 而 `hydrateGroupAvatars()` 是「库是事实来源」的反向同步。两者会在
 * **PATCH 还没提交**的那个窗口里撞车：hydrate 读到的是**旧**的库值（空），
 * 于是按「库里没有」把刚写进去的镜像删掉 —— 用户看到头像闪一下又变回拼贴，
 * 而且此后每次拉取都保持空，直到下一次成功上传。
 *
 * 修法不是把写变成 await（那样上传后要等一个来回才看见头像，且失败就没有
 * 即时反馈），而是让 hydrate **知道哪个字段正在飞**、跳过它：
 * 在飞的字段保留本地值，其余字段照常按库纠正。
 */
const pendingWrites = new Map<string, Set<string>>();

function markPending(sessionId: string, fields: string[]): () => void {
  let set = pendingWrites.get(sessionId);
  if (!set) {
    set = new Set();
    pendingWrites.set(sessionId, set);
  }
  for (const f of fields) set.add(f);
  const mine = set;
  return () => {
    for (const f of fields) mine.delete(f);
    if (mine.size === 0) pendingWrites.delete(sessionId);
  };
}

function isPending(sessionId: string, field: string): boolean {
  return pendingWrites.get(sessionId)?.has(field) ?? false;
}

/**
 * C4 期一：把真正影响后端行为的偏好同步落库。
 *
 * 本地空壳群还没落库时 PATCH 会 404 —— 忽略即可，首条消息会把本地值随
 * /api/group-chat 一起带过去。失败也不回滚本地标记：用户刚点的开关应当
 * 立刻生效；下次启动事实来源仍是库里的值。
 *
 * 返回 Promise 只为让调用方（测试/闸门）能等到「这次写结束了」；
 * 业务代码继续 `void` 掉，不阻塞界面。
 */
function persistSessionPreference(sessionId: string, body: Record<string, unknown>): Promise<void> {
  const release = markPending(sessionId, Object.keys(body));
  return api
    .patch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    .then(
      () => undefined,
      () => {
        /* 详见上方：本地空壳 / 打靶夹具里失败属预期 */
      }
    )
    .finally(release);
}

/** 改一个会话的标记；空值字段会被顺手清掉，避免 localStorage 里堆积空壳 */
function patch(sessionId: string, next: SessionFlags): void {
  const merged: FlagMap = { ...snapshot };
  const flags: SessionFlags = { ...snapshot[sessionId], ...next };
  if (!flags.muted) delete flags.muted;
  if (!flags.unread) delete flags.unread;
  if (!flags.nickname) delete flags.nickname;
  if (!flags.remark) delete flags.remark;
  // A115：群头像同理 —— 空串不占位
  if (!flags.avatar) delete flags.avatar;
  // 自定义图片头像同款：空串 = 没上传，不留空壳
  if (!flags.avatarImage) delete flags.avatarImage;
  // 'normal' 是该字段的缺省值，不必占位
  if (!flags.notifyMode || flags.notifyMode === 'normal') delete flags.notifyMode;
  // A244：groupWorktree 的 false 不再清掉——false 现在是「明确关闭」，
  // 与「没动过」（undefined = 服务端自动策略）是两种语义，必须能存下 false。

  if (Object.keys(flags).length === 0) delete merged[sessionId];
  else merged[sessionId] = flags;

  write(merged);
  // A115（反馈）：「右键菜单改完标记后列表必须立刻重画」这句话只在
  // **右键菜单**那条路上成立 —— `patch()` 原先只写文件、不通知订阅者，
  // 于是会话行点击里的 `setManuallyUnread(id, false)` 是**静默**的：
  // 红点要等下一次无关重渲染才消失（有时一直挂着）。
  // 现在每次写入都通知一次，谁写谁生效，不再依赖「碰巧有个别的 state 变了」。
  for (const fn of listeners) fn();
}

export function subscribeSessionFlags(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * 2026-12-05：从服务端会话行回填群头像镜像。
 *
 * 头像现在落 sessions.group_avatar / group_avatar_image（重装后仍在），
 * 但渲染入口仍是本模块的订阅 Hook（三处消费者共用）。每次会话列表拉回来
 * 就用库里的值重建这两个键 —— 镜像不再是与库分叉的第二份事实，而是库的
 * 即时投影；有人没走 setter 直接改 localStorage 也会被下一次拉取纠正。
 */
export function hydrateGroupAvatars(
  sessions: ReadonlyArray<{ id: string; groupAvatar?: string; groupAvatarImage?: string }>
): void {
  const next: FlagMap = { ...snapshot };
  let changed = false;
  for (const s of sessions) {
    const prev = next[s.id] ?? {};
    // 在飞的写优先：服务端还没提交，此刻读到的空值不代表用户的选择
    const avatar = isPending(s.id, 'groupAvatar') ? (prev.avatar ?? '') : (s.groupAvatar ?? '');
    const image = isPending(s.id, 'groupAvatarImage') ? (prev.avatarImage ?? '') : (s.groupAvatarImage ?? '');
    if ((prev.avatar ?? '') === avatar && (prev.avatarImage ?? '') === image) continue;
    const flags: SessionFlags = { ...prev };
    if (avatar) flags.avatar = avatar;
    else delete flags.avatar;
    if (image) flags.avatarImage = image;
    else delete flags.avatarImage;
    if (Object.keys(flags).length === 0) delete next[s.id];
    else next[s.id] = flags;
    changed = true;
  }
  if (!changed) return;
  write(next);
  for (const fn of listeners) fn();
}

const getSnapshot = (): FlagMap => snapshot;

/** 列表组件订阅用 */
export function useSessionFlags(): FlagMap {
  return useSyncExternalStore(subscribeSessionFlags, getSnapshot, getSnapshot);
}

/** 真实接收方式（缺省 normal） */
export function notifyModeOf(sessionId: string): NotifyMode {
  return snapshot[sessionId]?.notifyMode ?? 'normal';
}

export function isMuted(sessionId: string): boolean {
  return notifyModeOf(sessionId) !== 'normal';
}

export function isManuallyUnread(sessionId: string): boolean {
  return !!snapshot[sessionId]?.unread;
}

export function groupNickname(sessionId: string): string {
  return snapshot[sessionId]?.nickname ?? '';
}

export function groupRemark(sessionId: string): string {
  return snapshot[sessionId]?.remark ?? '';
}

/**
 * 切换免打扰，返回切换后的状态。
 *
 * 只做 normal ↔ muted 两档切换（列表右键菜单的快捷开关）；
 * 要切到 assistant / blocked 请用 `setNotifyMode`。
 */
export function toggleMuted(sessionId: string): boolean {
  const next: NotifyMode = notifyModeOf(sessionId) === 'normal' ? 'muted' : 'normal';
  patch(sessionId, { notifyMode: next, muted: next !== 'normal' });
  return next !== 'normal';
}

/** 设置群消息接收方式，并同步 `muted` 投影 */
export function setNotifyMode(sessionId: string, mode: NotifyMode): void {
  patch(sessionId, { notifyMode: mode, muted: mode !== 'normal' });
}

export function setGroupNickname(sessionId: string, nickname: string): void {
  patch(sessionId, { nickname: nickname.trim() });
}

export function setGroupRemark(sessionId: string, remark: string): void {
  patch(sessionId, { remark: remark.trim() });
}

/** A115：换群头像（群聊设置里改）。空串 = 回到「多人群」图标兜底 */
export function setGroupAvatar(sessionId: string, avatar: string): void {
  const value = avatar.trim();
  patch(sessionId, { avatar: value });
  // 2026-12-05：localStorage 只是即时回显镜像；重装后事实来源是库。
  persistSessionPreference(sessionId, { groupAvatar: value || null });
}

/** A115：读群头像预设 id，没有时返回空串（非 Hook，供事件回调里读） */
export function groupAvatar(sessionId: string): string {
  return snapshot[sessionId]?.avatar ?? '';
}

/**
 * A115：同上，但**订阅式** —— 组件用它才能在「换头像」后立刻重画。
 *
 * 为什么不直接 `useSessionFlags()[id]?.avatar`：那个 Hook 返回整张表，
 * 任何一个会话的任何标记变化都会让所有消费者重渲染。这里只订一个键，
 * 语义也更直白（「我要的是这个群的头像」）。
 */
export function useGroupAvatar(sessionId: string | null | undefined): string {
  return useSyncExternalStore(
    subscribeSessionFlags,
    () => (sessionId ? snapshot[sessionId]?.avatar ?? '' : ''),
    () => ''
  );
}

/** 自定义图片头像（URL）。空串 = 没上传；非 Hook，供事件回调里读 */
export function groupAvatarImage(sessionId: string): string {
  return snapshot[sessionId]?.avatarImage ?? '';
}

/** 设置自定义图片头像。空串 = 移除，渲染自动落回下一优先级（预设 / 拼贴） */
export function setGroupAvatarImage(sessionId: string, url: string): void {
  const value = url.trim();
  patch(sessionId, { avatarImage: value });
  persistSessionPreference(sessionId, { groupAvatarImage: value || null });
}

/** 同 useGroupAvatar，但订的是自定义图片这一个键 */
export function useGroupAvatarImage(sessionId: string | null | undefined): string {
  return useSyncExternalStore(
    subscribeSessionFlags,
    () => (sessionId ? snapshot[sessionId]?.avatarImage ?? '' : ''),
    () => ''
  );
}

/**
 * A244：读群并行隔离开关的**三态**（非 Hook，供发请求的事件回调里读）。
 *
 *   true      = 用户明确要开；
 *   false     = 用户明确要关（会原样随请求下发，服务端不启用隔离）；
 *   undefined = 用户没动过开关 → 随请求**不发这个字段**（JSON.stringify 丢弃），
 *               服务端走自动策略（并行模式 + git 仓库 → 开）。
 */
export function groupWorktreeState(sessionId: string | null | undefined): boolean | undefined {
  return sessionId ? snapshot[sessionId]?.groupWorktree : undefined;
}

/** A225：设置群并行隔离开关（A244 起为三态存储：true 开 / false 明确关） */
export function setGroupWorktree(sessionId: string, on: boolean): void {
  patch(sessionId, { groupWorktree: on });
  persistSessionPreference(sessionId, { groupWorktree: on });
}

/** C4 期一：自动汇合开关（目前无独立按钮，供设置入口 / 脚本调用） */
export function setGroupAutoMerge(sessionId: string, on: boolean): void {
  patch(sessionId, { groupAutoMerge: on });
  persistSessionPreference(sessionId, { autoMerge: on });
}

/** C4 期一：读自动汇合偏好的即时镜像；缺省 undefined 交给服务端按 false 处理 */
export function groupAutoMergeState(sessionId: string | null | undefined): boolean | undefined {
  return sessionId ? snapshot[sessionId]?.groupAutoMerge : undefined;
}

/** A225：订群并行隔离开关（开关按钮用）。A244 起返回三态 */
export function useGroupWorktree(sessionId: string | null | undefined): boolean | undefined {
  return useSyncExternalStore(
    subscribeSessionFlags,
    () => (sessionId ? snapshot[sessionId]?.groupWorktree : undefined),
    () => undefined
  );
}

/** R-13：读 .env 注入授权的即时镜像（非 Hook，供发请求的事件回调里读） */
export function groupEnvHydrateState(sessionId: string | null | undefined): boolean | undefined {
  return sessionId ? snapshot[sessionId]?.groupEnvHydrate : undefined;
}

/** R-13：设置群「向隔离检出注入 .env 配置」（默认关） */
export function setGroupEnvHydrate(sessionId: string, on: boolean): void {
  patch(sessionId, { groupEnvHydrate: on });
  persistSessionPreference(sessionId, { groupEnvHydrate: on });
}

/** R-13：订 .env 注入授权（群设置开关用） */
export function useGroupEnvHydrate(sessionId: string | null | undefined): boolean {
  return useSyncExternalStore(
    subscribeSessionFlags,
    () => (sessionId ? !!snapshot[sessionId]?.groupEnvHydrate : false),
    () => false
  );
}

export function setManuallyUnread(sessionId: string, unread: boolean): void {
  patch(sessionId, { unread });
}
