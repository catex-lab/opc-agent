import { useMemo, useRef, useState } from 'react';
import {
  Plus,
  Search,
  Trash2,
  Pin,
  PinOff,
  Bell,
  BellOff,
  Copy,
  MailOpen,
  Mail,
  Users,
  UserPlus,
  Download,
  PencilLine,
} from 'lucide-react';
import { AgentAvatar } from './AgentAvatar';
import { AgentHoverCard } from './AgentHoverCard';
import { ParticleStatusOrb } from './ParticleStatusOrb';
import { GroupAvatar, groupAvatarMembersOf } from './UserAvatar';
import { ContextMenu } from './ContextMenu';
import { ConfirmDialog } from './ConfirmDialog';
import { RemarkDialog } from './RemarkDialog';
import { NewGroupDialog } from './NewGroupDialog';
import { MENU_ITEM_CLASS } from './menuItem';
import {
  SEARCH_PILL_CLASS,
  SEARCH_ROW_CLASS,
  ROUND_ADD_CLASS,
  SEARCH_ICON_SIZE,
  ADD_ICON_SIZE,
} from './columnHeader';
import {
  useSessionFlags,
  toggleMuted,
  setManuallyUnread,
  setGroupRemark,
} from '../sessionFlags';
import { useAgentRemarks, setAgentRemark } from '../agentRemarks';
import { countFor, usePermissionSnapshot } from '../permissions/permissionStore';
import { permissionWaitingDetail } from './PermissionCard';
import { useTranslation } from '../i18n';
import { OPC_SESSION_DND } from '../lib/chatLayoutDnd';
import { formatElapsed } from '../lib/formatElapsed';
import { useTicker } from '../hooks/useTicker';
import type { BackgroundTask } from '../hooks/useBackgroundTasks';
import { agentStatusViewOf, availabilityLabelOf, type RegisteredAgent, type Session } from '../types';

const LAST_READ_KEY = 'opc:lastRead';

/**
 * 「正在跑」角标的 Canvas 实例预算（2026-11-18 粒子状态行落地）。
 *
 * 每条正在跑的会话挂一颗 16px 星轨粒子环（12 颗稀疏粒子 + 局部亮弧）。
 * Canvas 2D 单实例很便宜，但极端情况下列表可能
 * 同时出现 N 条并行会话 —— 为把同屏动画实例的 CPU/GPU 开销钉住，
 * **Canvas 实例 ≤4**：按列表顺序取前 4 条，其后的会话降级为 CSS 旋转圆环
 * （ParticleStatusOrb 的 degrade 形态，同尺寸同令牌色，只丢粒子质感）。
 * 排前的通常是用户正看着的会话；消息列的 24px 主环全屏唯一，不占这份预算。
 */
const CANVAS_ORB_BUDGET = 4;

/** 读取「上次已读时间」表，用于算未读红点 */
export function readLastReadMap(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(LAST_READ_KEY) || '{}');
  } catch {
    return {};
  }
}

/** 标记某个会话已读 */
export function markSessionRead(sessionId: string): void {
  try {
    const map = readLastReadMap();
    map[sessionId] = new Date().toISOString();
    localStorage.setItem(LAST_READ_KEY, JSON.stringify(map));
  } catch {
    /* localStorage 不可用时静默忽略 */
  }
}

interface ConversationListProps {
  sessions: Session[];
  currentSessionId: string | null;
  /**
   * 正在跑的会话 id（a142 的 runningIds，useChat 按「每会话一轮」记录）。
   * 命中的会话在预览行首挂一颗 16px 星轨粒子环角标（2026-11-19 降噪改版），
   * 让「哪个 Agent 还在干活」不点进会话也一眼可见。
   */
  runningIds: string[];
  /**
   * 别的会话仍在跑的 run（`/api/runs/active?exclude=<当前会话>`）。
   *
   * 与 `runningIds` 取并集作为「正在跑」的完整口径：`runningIds` 只记本客户端
   * 发起的轮次，服务端恢复出来、本机没发起的 run 只有这里才有；顺带提供
   * `startedAt` 用于显示「运行中 · 1:42」的时长。
   */
  backgroundRuns?: BackgroundTask[];
  getAgent: (id: string | undefined) => RegisteredAgent | undefined;
  /** 点「+」菜单里的「重新探测」：去通讯录（那里才是发现 / 探测 Agent 的地方） */
  onAddContacts: () => void;
  onSelect: (sessionId: string) => void;
  /** 双击会话项：弹成独立桌面窗口（单击仍走 onSelect） */
  onDetach?: (sessionId: string, title?: string) => void;
  /** 长按会话项：进入指针拖拽（触摸板/无边框窗口下原生 drag 不稳） */
  onSessionPointerDrag?: (
    sessionId: string,
    title: string,
    point: { x: number; y: number }
  ) => void;
  onDelete: (sessionId: string) => void;
  /** 置顶 / 取消置顶 */
  onTogglePin: (sessionId: string, pinned: boolean) => void;
  /** 导出为 Markdown */
  onExport?: (sessionId: string) => void;
  /** 窄屏单栏模式：铺满整宽、不要右边线 */
  compact?: boolean;
  /** 「发起群聊」弹窗的成员池：通讯录里的全部 Agent */
  agents: RegisteredAgent[];
  /** 「发起群聊」弹窗里「选择一个已有群」的数据源 */
  groups: Session[];
  /** 建群：把勾选到的成员 id 交给上层（与通讯录建群同一条路径）；二期⑤ 可带「建群后配编排」 */
  onCreateGroup: (agentIds: string[], opts?: { configureOrchestration?: boolean }) => void;
  /** 建群弹窗里点已有群：直接进那个群 */
  onSelectGroup: (sessionId: string) => void;
}

/**
 * 会话列表 —— 社交应用里的「消息」页。
 *
 * 与工具型界面的关键差别：一对一会话的主标题是**联系人的名字**（Agent 名），
 * 而不是从第一条消息截出来的会话标题。会话标题降级为副信息，
 * 只在标题确实提供额外信息（用户改过名）时才显示。
 */
export function ConversationList({
  sessions,
  currentSessionId,
  runningIds,
  backgroundRuns = [],
  getAgent,
  onAddContacts,
  onSelect,
  onDetach,
  onSessionPointerDrag,
  onDelete,
  onTogglePin,
  onExport,
  compact = false,
  agents,
  groups,
  onCreateGroup,
  onSelectGroup,
}: ConversationListProps) {
  const [keyword, setKeyword] = useState('');
  /** 「+」的下拉菜单是否打开（发起群聊 / 重新探测） */
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  /** 发起群聊弹窗是否打开 */
  const [groupDialogOpen, setGroupDialogOpen] = useState(false);
  /** 右键菜单：位置来自指针坐标，targetId 是它指向的那一行 */
  const [menu, setMenu] = useState<{ targetId: string; x: number; y: number } | null>(null);
  /** 待确认删除的会话（null = 没有对话框） */
  const [confirmDelete, setConfirmDelete] = useState<{ id: string; name: string } | null>(null);

  /**
   * 长按拖拽的计时器与「本次点击已被长按消费」标记。
   * 250ms 是「按住不放」与「正常点一下」的分界；达标后浮出跟手提示，
   * 随后的 click 必须吞掉，否则长按结束还会顺带打开会话。
   */
  const pressRef = useRef<{
    timer: number;
    id: string;
    title: string;
    x: number;
    y: number;
  } | null>(null);
  const longPressedRef = useRef(false);
  const cancelPress = () => {
    if (pressRef.current) {
      clearTimeout(pressRef.current.timer);
      pressRef.current = null;
    }
  };

  const lastRead = useMemo(() => readLastReadMap(), [sessions, currentSessionId]);
  /** 免打扰 / 手动标记未读（本地标记，见 sessionFlags.ts） */
  const flags = useSessionFlags();
  const { t } = useTranslation();
  /**
   * 「正在跑」的完整口径：本客户端发起的（runningIds）∪ 服务端仍活跃的
   * run（backgroundRuns，排除当前会话）。后者补齐了刷新/重启后恢复出来、
   * 本客户端没发起的 run，也带来 `startedAt` 供行上显示时长。
   */
  const runBySession = useMemo(() => {
    const map = new Map<string, BackgroundTask>();
    for (const run of backgroundRuns) {
      if (run.sessionId && !map.has(run.sessionId)) map.set(run.sessionId, run);
    }
    return map;
  }, [backgroundRuns]);
  const runningSet = useMemo(() => {
    const set = new Set<string>(runningIds);
    for (const id of runBySession.keys()) set.add(id);
    return set;
  }, [runningIds, runBySession]);
  /** 秒级时钟：只在真有会话在跑时才挂定时器 */
  const now = useTicker(runningSet.size > 0);
  // A132：「等授权」角标。**必须调这个 hook** —— `countFor()` 只是普通函数，
  // 光调它组件不会订阅 store，角标会永久停在旧值（切走会话前是 0 就永远是 0）。
  // 2026-11-18（P-5）：预览也吃同一份快照 —— 有待授权的会话不再显示「还没有消息」，
  // 改为「等待授权：{工具} {命令/路径}」，切走的会话正卡在哪一步一眼可见。
  const permissionItems = usePermissionSnapshot().items;
  /** Agent 备注（本地别名，见 agentRemarks.ts） */
  const remarks = useAgentRemarks();
  /** 正在改备注的那一行（null = 没开弹窗） */
  const [remarkTarget, setRemarkTarget] = useState<{
    sessionId: string;
    agentId?: string;
    name: string;
    value: string;
  } | null>(null);

  /** 把会话整理成 IM 条目 */
  const items = useMemo(() => {
    return sessions
      .map(session => {
        const agent = getAgent(session.agentId);
        const lastMessage = session.messages[session.messages.length - 1];
        const lastAt = lastMessage?.timestamp
          ? new Date(lastMessage.timestamp)
          : session.createdAt;

        // 一对一会话：显示联系人名。
        // 群聊：优先会话标题，没起名就拼成员名 —— 之前这里直接退到「新对话」，
        // 于是消息列表里每个没起名的群都叫「新对话」，完全分不出是哪个群。
        //
        // 备注**替换**显示名：一对一路由 agentId 取备注，
        // 群聊取群聊备注。用户写备注的目的就是不想再看到原名。
        const memberNames = (session.agentIds ?? [])
          .map(id => getAgent(id)?.name)
          .filter(Boolean) as string[];
        const displayName =
          session.kind === 'group'
            ? flags[session.id]?.remark || session.title || memberNames.join('、') || '群聊'
            : remarks[session.agentId ?? ''] || agent?.name || session.title || '新对话';
        // P-5：这条会话有挂着等人批的授权吗？取先到的那条（与审批卡「先来先批」
        // 同一顺序），预览写成「等待授权：编辑文件 demo-shop/README.md」——
        // 角标说「要你动手」，预览说「动什么」。没有待授权才回落到消息预览。
        const waiting = permissionItems
          .filter(it => it.sessionId === session.id && it.state === 'pending')
          .sort((a, b) => a.receivedAt - b.receivedAt)[0];
        const preview = waiting
          ? t('permission.list.waiting', { detail: permissionWaitingDetail(waiting.request) })
          : lastMessage?.content?.trim() || '还没有消息';

        const muted = !!flags[session.id]?.muted;
        const readAt = lastRead[session.id];
        // 手动「标记未读」优先于已读时间：它就是为了让人回头再看一眼
        const unread =
          !!flags[session.id]?.unread ||
          (session.id !== currentSessionId &&
            session.messages.length > 0 &&
            (!readAt || new Date(readAt) < lastAt));

        return { session, agent, displayName, preview, lastAt, unread, muted };
      })
      .filter(({ displayName, preview }) =>
        keyword
          ? displayName.toLowerCase().includes(keyword.toLowerCase()) ||
            preview.toLowerCase().includes(keyword.toLowerCase())
          : true
      )
      .sort((a, b) => {
        // 置顶的永远在最前，与最近活跃时间无关 —— 这正是「置顶」的意思。
        // 两个都置顶或都不置顶时，才退回按时间倒序。
        const pinA = a.session.pinned ? 1 : 0;
        const pinB = b.session.pinned ? 1 : 0;
        if (pinA !== pinB) return pinB - pinA;
        return b.lastAt.getTime() - a.lastAt.getTime();
      });
  }, [sessions, getAgent, lastRead, currentSessionId, keyword, flags, remarks, permissionItems, t]);

  /** 本屏吃到 Canvas 预算的「正在跑」会话（见上方 CANVAS_ORB_BUDGET 注释） */
  const canvasOrbIds = (() => {
    const ids = new Set<string>();
    for (const item of items) {
      if (ids.size >= CANVAS_ORB_BUDGET) break;
      if (runningSet.has(item.session.id)) ids.add(item.session.id);
    }
    return ids;
  })();

  return (
    <div
      className={`flex flex-col ${compact ? 'w-full' : 'shrink-0'}`}
      style={{
        // 框架面：与导航条、标题栏同色（见 index.css 的 --tc-surface-chrome）
        backgroundColor: 'var(--tc-surface-chrome)',
        // 宽度走令牌（--tc-sidebar-width）：通讯录用同一个值，切栏不跳宽
        width: compact ? undefined : 'var(--tc-sidebar-width)',
        // A103：微圆角。父级容器有 6px 内缩 + 6px 缝，四个角都看得见。
        //
        // 原来这里挂着 `tc-split-hairline`（右缘一条 1px 渐隐线）—— A26 加它是
        // 为了在两栏**紧贴**时交代边界。现在边界由缝与圆角承担，那条线只会
        // 在圆角卡片右侧再画一道多余的竖痕，故移除（该类已无使用者）。
        borderRadius: 'var(--tc-column-radius)',
      }}
    >
      {/*
        顶部：搜索框 + 新建会话。没有标题行。

        之前这里是 PanelHeader（「消息」+「N 个会话」+ 右侧 +），搜索框被挤到
        列表区里 sticky 吸顶 —— 一个栏头要同时装标题、计数、按钮和搜索框，
        结果搜索框只能缩成一个 32px 的小格子。现在标题与计数都去掉：
        会话栏里排着的就是会话，「这是消息页」「有 12 个会话」都是用户
        一眼就看得见的事，标题只是在重复。

        省下的高度全部给搜索框，它变成栏头的一等公民；新建按钮挪到它右边，
        **两者同高（h-9）同圆角（全圆）** —— 高度差 1px 都会在 52px 的行里
        显出一条毛边。

        整行高度 = py-2 (8+8) + h-9 (36) = 52px，与聊天头部（PanelHeader
        compact 的 52px）齐平，两栏的底边线在顶部连成一条直线。
        用 <header> 而不是 <div>：它是这一栏的栏头，语义上就该是 header
        （打靶脚本也靠 `document.querySelectorAll('header')` 的下标定位它）。
      */}
      <header
        className={`${SEARCH_ROW_CLASS} shrink-0`}
        style={{
          backgroundColor: 'var(--tc-surface-chrome)',
          borderBottom: '1px solid var(--tc-divider)',
          // A110：栏头必须自己带顶部圆角。
          //
          // 这一栏的父容器有 `border-radius: var(--tc-column-radius)`，但父级
          // `overflow` 是默认的 visible —— 它不裁剪子元素。而栏头从父容器的
          // 左上角起、铺满整个栏宽、底色又不透明，于是它那两个**直角**正好
          // 盖在父容器的圆角上，把圆角「填平」了：量出来父级 radius 是 8px，
          // 屏幕上看到的却是直角。
          //
          // 导航条（NavRail）没这个毛病，因为它的子元素是按钮、不铺满，
          // 圆角自然露得出来 —— 这正是「左一栏是圆的、左二栏是方的」观感来源。
          //
          // 不给父容器加 `overflow: hidden`：会话栏里有绝对定位的「新建」菜单
          // 和右键菜单，一旦裁剪就会被切掉（菜单 `top-full` 正好在栏头下沿之外）。
          borderRadius: 'var(--tc-column-radius) var(--tc-column-radius) 0 0',
        }}
      >
        {/* A84：底色收进 SEARCH_PILL_CLASS（常态透明、hover/聚焦才浮现）。
            原先这里内联一块 `--tc-surface-raised` 常驻圆块，视觉上就是压在
            栏头浅底上的一块浅白补丁，放大镜本身反而不显眼。 */}
        <div className={SEARCH_PILL_CLASS}>
          <Search size={SEARCH_ICON_SIZE} style={{ color: 'var(--td-text-color-placeholder)' }} />
          <input
            value={keyword}
            onChange={e => setKeyword(e.target.value)}
            placeholder="搜索会话"
            className="w-full bg-transparent text-body outline-none"
            style={{ color: 'var(--td-text-color-primary)' }}
          />
        </div>
        {/* A45：这个「+」不再直接跳到新对话页，而是先出菜单（发起群聊 /
            重新探测）—— 需求「点加号弹窗，再选发起群聊」。
            z-30 与通讯录那颗「+」同因同治：要压住下面那层点外关闭的透明遮罩，
            否则菜单打开后按钮自己被遮住，点第二下关不掉。 */}
        <div className="relative z-30 shrink-0">
          <button
            type="button"
            onClick={() => setAddMenuOpen(v => !v)}
            data-tip="新建"
            aria-label="新建"
            aria-expanded={addMenuOpen}
            data-conversation-add
            className={`relative z-30 ${ROUND_ADD_CLASS}`}
            style={{ color: 'var(--td-text-color-secondary)' }}
          >
            <Plus size={ADD_ICON_SIZE} />
          </button>

          {addMenuOpen && (
            <>
              {/* 透明遮罩：点外面收起 */}
              <div className="fixed inset-0 z-20" onClick={() => setAddMenuOpen(false)} />
              <div
                className="tc-glass tc-pop-in absolute right-0 top-full z-30 mt-1 w-[168px] overflow-hidden rounded-xl py-1 shadow-popup"
                data-conversation-add-menu
              >
                <button
                  type="button"
                  onClick={() => {
                    setAddMenuOpen(false);
                    setGroupDialogOpen(true);
                  }}
                  className={MENU_ITEM_CLASS}
                  style={{ color: 'var(--td-text-color-primary)' }}
                  data-start-group
                >
                  <Users size={14} />
                  发起群聊
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAddMenuOpen(false);
                    onAddContacts();
                  }}
                  className={MENU_ITEM_CLASS}
                  style={{ color: 'var(--td-text-color-primary)' }}
                  data-add-contacts
                >
                  <UserPlus size={14} />
                  重新探测
                </button>
              </div>
            </>
          )}
        </div>
      </header>

      {/* 列表。搜索框已在栏头里，这里不再需要 sticky 那一层 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 pt-1">
        {items.length === 0 ? (
          <div
            className="px-3 py-10 text-center text-body"
            style={{ color: 'var(--td-text-color-placeholder)' }}
          >
            {sessions.length === 0 ? '还没有会话，点右上角 + 找人聊聊' : '没有匹配的会话'}
          </div>
        ) : (
          items.map(({ session, agent, displayName, preview, lastAt, unread, muted }) => {
            const isActive = session.id === currentSessionId;
            // 2026-12-21：头像圆点与行尾状态词同源（诊断优先），避免「文字未验证、圆点绿」。
            const agentView = agent ? agentStatusViewOf(agent) : null;
            return (
              <div
                key={session.id}
                role="button"
                tabIndex={0}
                onClick={() => {
                  if (longPressedRef.current) {
                    longPressedRef.current = false;
                    return;
                  }
                  // 点开即清掉「手动未读」标记，否则红点会一直挂着
                  setManuallyUnread(session.id, false);
                  markSessionRead(session.id);
                  onSelect(session.id);
                }}
                onPointerDown={e => {
                  if (e.button !== 0 || !onSessionPointerDrag) return;
                  cancelPress();
                  longPressedRef.current = false;
                  const point = { x: e.clientX, y: e.clientY };
                  const timer = window.setTimeout(() => {
                    pressRef.current = null;
                    longPressedRef.current = true;
                    onSessionPointerDrag(session.id, displayName, point);
                  }, 250);
                  pressRef.current = { timer, id: session.id, title: displayName, ...point };
                }}
                onPointerMove={e => {
                  const press = pressRef.current;
                  if (!press) return;
                  // 还没到阈值就明显移动了：交给原生 drag，别再弹自定义提示。
                  if (Math.abs(e.clientX - press.x) > 8 || Math.abs(e.clientY - press.y) > 8) {
                    cancelPress();
                  }
                }}
                onPointerUp={() => {
                  cancelPress();
                  // click 在同一轮事件里先到；给它机会消费标记，再兜底清掉，
                  // 免得在行外松手后下一次点击被误吞。
                  if (longPressedRef.current) {
                    window.setTimeout(() => { longPressedRef.current = false; }, 0);
                  }
                }}
                onPointerCancel={() => {
                  cancelPress();
                  longPressedRef.current = false;
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter') onSelect(session.id);
                }}
                // 双击 = 弹成独立桌面窗口；单击的选会话逻辑保持原样。
                // 双击必然先触发两次 click，两次都指向同一会话，不会有副作用。
                onDoubleClick={e => {
                  e.preventDefault();
                  onDetach?.(session.id, displayName);
                }}
                // 拖进应用内分栏。只写自定义 MIME，dragover 一侧据此决定
                // 要不要亮放置区，避免把「拖选文字」误当成拖会话。
                draggable
                onDragStart={e => {
                  e.dataTransfer.setData(OPC_SESSION_DND, session.id);
                  e.dataTransfer.effectAllowed = 'copy';
                }}
                // 会话操作（置顶 / 删除）收进右键菜单。
                // 原先删除按钮在悬停时浮现在行右上角，会压住时间戳和未读点，
                // 而且鼠标扫过列表时一直在闪 —— 一个不可逆的破坏性操作，
                // 不该靠「碰巧划过」触发。
                onContextMenu={e => {
                  e.preventDefault();
                  setMenu({ targetId: session.id, x: e.clientX, y: e.clientY });
                }}
                className={`tc-list-item group relative mb-0.5 flex cursor-pointer items-center gap-2.5 px-2.5 py-2.5${isActive ? ' is-active' : ''}`}
                // A132：给列表项一个稳定锚点。以前只能靠 `.tc-list-item` 序号选，
                // 排序一变断言就指向别的会话 —— 那种「点了但不是它」的假绿最难查。
                data-conversation-item={session.id}
                data-session-running={runningSet.has(session.id) ? '1' : undefined}
              >
                {/* 头像悬停出名片：扫列表时想确认「这是谁」不必点进会话。
                    未注册的 Agent（后端已下线）没有资料可看，就不挂名片。 */}
                {session.kind === 'group' ? (
                  // 群聊没有单一 Agent。A115：换成 GroupAvatar；2026-11-12 起
                  // 渲染链是 自定义图片 > 预设 > 成员拼贴（前 4 位）> 兜底图标，
                  // 图片与预设读 sessionFlags，成员按 agentIds 反查注册表。
                  <GroupAvatar
                    avatar={flags[session.id]?.avatar}
                    image={flags[session.id]?.avatarImage}
                    members={groupAvatarMembersOf(session.agentIds, getAgent)}
                    size={42}
                  />
                ) : agent ? (
                  <AgentHoverCard agent={agent}>
                    <AgentAvatar
                      id={agent.id}
                      name={displayName}
                      icon={agent.icon}
                      src={agent.logoUrl}
                      color={agent.color}
                      availability={agent.status.availability}
                      statusView={agentView ?? undefined}
                      size={42}
                    />
                  </AgentHoverCard>
                ) : (
                  <AgentAvatar
                    id={session.id}
                    name={displayName}
                    availability={undefined}
                    size={42}
                  />
                )}

                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <span
                      className="truncate text-body-lg font-medium"
                      style={{ color: 'var(--td-text-color-primary)' }}
                    >
                      {displayName}
                    </span>
                    {/* 置顶标记：不标的话用户看不出「这条为什么排在最上面」 */}
                    {session.pinned && (
                      <Pin
                        size={11}
                        className="shrink-0"
                        style={{ color: 'var(--td-text-color-placeholder)' }}
                        aria-label="已置顶"
                      />
                    )}
                    <span
                      className="ml-auto shrink-0 text-caption"
                      style={{ color: 'var(--td-text-color-placeholder)' }}
                    >
                      {formatTime(lastAt)}
                    </span>
                  </div>
                  <div className="mt-0.5 flex items-center gap-2">
                    {/* 「正在跑」角标：16px 星轨粒子环（12 颗稀疏尺寸）。
                        超出 CANVAS_ORB_BUDGET 的并发会话降级为 CSS 旋转圆环，
                        注释见上方 canvasOrbIds。纯状态指示，title 即无障碍名。 */}
                    {runningSet.has(session.id) && (
                      <ParticleStatusOrb
                        state="working"
                        size={16}
                        degrade={!canvasOrbIds.has(session.id)}
                        title={t('chat.status.turnRunning')}
                      />
                    )}
                    {/* 运行态是独立的一维状态：预览位照旧显示「最近一条消息」，
                        这里只在运行时多一段「运行中 · 1:42」，结束即消失、不留痕。
                        时长取 backgroundRuns 的 startedAt；本客户端刚发起、还没进
                        服务端活跃表的那几秒只显示「运行中」。 */}
                    {runningSet.has(session.id) && (
                      <span
                        className="shrink-0 text-caption"
                        data-session-running-label={session.id}
                        style={{ color: 'var(--td-text-color-secondary)' }}
                      >
                        {(() => {
                          const run = runBySession.get(session.id);
                          const label = t('chat.bgTasks.runningLabel');
                          return run?.startedAt
                            ? `${label} · ${formatElapsed(now - run.startedAt)}`
                            : label;
                        })()}
                      </span>
                    )}
                    <span
                      // flex 子项默认 min-width:auto，没有 min-w-0 时 truncate
                      // 不会生效 —— 多屏拉宽窗口后长预览会顶出列表栏。
                      className="min-w-0 truncate text-secondary"
                      data-session-preview={session.id}
                      style={{ color: 'var(--td-text-color-secondary)' }}
                    >
                      {preview}
                    </span>
                    {/* A132：「等授权」是独立的一维状态 —— 它不是「有新消息」，
                        用户必须能在切走的会话上看见「这条正卡着等人批」，
                        否则六个并行 Agent 里那个卡住的永远不会被想起来。
                        用 warning 色而不是未读红：红点是「来看」，这是「要你动手」。 */}
                    {countFor(session.id) > 0 && (
                      <span
                        className="shrink-0 rounded px-1 text-caption"
                        data-permission-waiting={session.id}
                        style={{
                          backgroundColor: 'var(--td-warning-color-1)',
                          color: 'var(--td-warning-color)',
                        }}
                      >
                        等授权
                      </span>
                    )}
                    {/* 未读与免打扰：
                        · 免打扰**不隐藏**未读点，只把它从红色降为灰色 ——
                          原话是「别打扰我」，不是「别让我知道」。
                          隐藏红点等于把消息彻底藏起来，那是「折叠」，不是免打扰。
                        · 静音图标常驻，表示这条会话的提醒是关着的。 */}
                    {(muted || unread) && (
                      <span className="ml-auto flex shrink-0 items-center gap-1">
                        {muted && (
                          <BellOff
                            size={11}
                            style={{ color: 'var(--td-text-color-placeholder)' }}
                            aria-label="消息免打扰"
                          />
                        )}
                        {unread && (
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{
                              backgroundColor: muted
                                ? 'var(--td-text-color-disabled)'
                                : 'var(--td-error-color)',
                            }}
                            data-tip="有新消息"
                          />
                        )}
                      </span>
                    )}
                  </div>
                  {agentView && agentView.key !== 'ready' && (
                    <span
                      className="mt-1 inline-block text-caption"
                      style={{ color: agentView.color }}
                    >
                      {availabilityLabelOf(agent!)}
                    </span>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* 右键菜单 */}
      {menu && (() => {
        const target = items.find(i => i.session.id === menu.targetId);
        if (!target) return null;
        const isPinned = !!target.session.pinned;
        const isMuted = !!flags[target.session.id]?.muted;
        const markedUnread = !!flags[target.session.id]?.unread;
        return (
          <ContextMenu
            x={menu.x}
            y={menu.y}
            onClose={() => setMenu(null)}
            items={[
              // 修改备注放第一项：它是「这条是谁」的入口，比置顶/免打扰更基础。
              // 一对一改的是 Agent 备注（通讯录同步），群聊改的是群聊备注。
              {
                key: 'remark',
                label: '修改备注',
                icon: <PencilLine size={14} />,
                onSelect: () => {
                  setRemarkTarget({
                    sessionId: target.session.id,
                    agentId: target.session.kind === 'group' ? undefined : target.session.agentId,
                    name: target.displayName,
                    value:
                      target.session.kind === 'group'
                        ? (flags[target.session.id]?.remark ?? '')
                        : (remarks[target.session.agentId ?? ''] ?? ''),
                  });
                },
              },
              {
                key: 'pin',
                label: isPinned ? '取消置顶' : '置顶',
                icon: isPinned ? <PinOff size={14} /> : <Pin size={14} />,
                onSelect: () => onTogglePin(target.session.id, !isPinned),
              },
              {
                key: 'unread',
                // 已是手动未读时给「标记已读」—— 菜单项永远是「点了会发生什么」
                label: markedUnread ? '标记已读' : '标记未读',
                icon: markedUnread ? <MailOpen size={14} /> : <Mail size={14} />,
                onSelect: () => setManuallyUnread(target.session.id, !markedUnread),
              },
              {
                key: 'mute',
                label: isMuted ? '取消免打扰' : '消息免打扰',
                icon: isMuted ? <Bell size={14} /> : <BellOff size={14} />,
                onSelect: () => toggleMuted(target.session.id),
              },
              {
                key: 'copy',
                label: '复制名称',
                icon: <Copy size={14} />,
                onSelect: () => void copyText(target.displayName),
              },
              // 导出放在删除之前、且有分隔线：和「置顶/未读/免打扰/复制」
              // 这些日常操作分段，与破坏性的删除拉开距离
              ...(onExport
                ? [
                    {
                      key: 'export',
                      label: '导出为 Markdown',
                      icon: <Download size={14} />,
                      divider: true,
                      onSelect: () => onExport(target.session.id),
                    },
                  ]
                : []),
              {
                key: 'delete',
                label: '删除会话',
                icon: <Trash2 size={14} />,
                danger: true,
                divider: true,
                onSelect: () =>
                  setConfirmDelete({ id: target.session.id, name: target.displayName }),
              },
            ]}
          />
        );
      })()}

      {/* 删除确认。菜单里点「删除会话」不直接删 —— 删掉的消息不在列表里了，
          值得多一次明确的确认。

          B1（2026-11-26）：后端已改为「先快照进回收站再删」，保留 30 天。
          所以这里**不能再说「无法恢复」**——那句话现在是假的，会让用户
          以为数据彻底没了而放弃找回。 */}
      <ConfirmDialog
        open={!!confirmDelete}
        title="删除会话"
        confirmText="删除"
        danger
        onCancel={() => setConfirmDelete(null)}
        onConfirm={() => {
          if (confirmDelete) onDelete(confirmDelete.id);
          setConfirmDelete(null);
        }}
      >
        <p>确定删除「{confirmDelete?.name}」吗？</p>
        <p className="mt-1.5" style={{ color: 'var(--td-text-color-placeholder)' }}>
          该会话的全部消息会一并从列表移除，保留 30 天可恢复。
        </p>
      </ConfirmDialog>

      {/* 改备注。一对一写 Agent 备注（通讯录、聊天头部同步显示），
          群聊写群聊备注。留空保存 = 恢复原名。 */}
      <RemarkDialog
        open={!!remarkTarget}
        name={remarkTarget?.name ?? ''}
        value={remarkTarget?.value ?? ''}
        onCancel={() => setRemarkTarget(null)}
        onSave={next => {
          if (remarkTarget?.agentId) setAgentRemark(remarkTarget.agentId, next);
          else if (remarkTarget) setGroupRemark(remarkTarget.sessionId, next);
          setRemarkTarget(null);
        }}
      />

      {/* 发起群聊（A45）：左右两栏的建群弹窗，勾完点「完成」直接落到群会话。
          建群本身走的是通讯录那条老路（App.handleCreateGroup），不另开一套。 */}
      <NewGroupDialog
        open={groupDialogOpen}
        agents={agents}
        groups={groups}
        getAgent={getAgent}
        onClose={() => setGroupDialogOpen(false)}
        onCreate={(ids, opts) => {
          setGroupDialogOpen(false);
          onCreateGroup(ids, opts);
        }}
        onOpenGroup={id => {
          setGroupDialogOpen(false);
          onSelectGroup(id);
        }}
      />
    </div>
  );
}

/**
 * 复制到剪贴板。
 *
 * Electron 里页面是 http://127.0.0.1:<port>（安全上下文），`navigator.clipboard`
 * 可用；但纯静态预览（file://）下会被拒绝 —— 那种情况静默失败即可，
 * 复制名称不是什么必须成功的操作，弹一个错误框反而打扰。
 */
async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    /* 剪贴板不可用：忽略 */
  }
}

/** IM 风格的时间：今天只显示时分，昨天显示「昨天」，更早显示月/日 */function formatTime(date: Date): string {
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return '昨天';
  }

  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}
