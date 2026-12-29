import { useEffect, useMemo, useState } from 'react';
import {
  RefreshCw,
  Search,
  Loader2,
  Plus,
  Users,
  PencilLine,
  IdCard,
  Download,
  Plug,
  Terminal,
  Trash2,
  Radar,
  X,
  MessagesSquare,
  Pin,
  PinOff,
  Smartphone,
  Sparkles,
  Monitor,
  Globe,
} from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import {
  formatRelayTime,
  notifyRemoteRelayChanged,
  useRemoteRelaySnapshot,
  type RelayConnectionStatus,
  type RemoteRelayClientView,
} from '../remoteRelayState';
import { AgentAvatar } from './AgentAvatar';
import { AgentHoverCard } from './AgentHoverCard';
import { GetAgentsDialog, isInstallable } from './GetAgentsDialog';
import { ContextMenu } from './ContextMenu';
import { RemarkDialog } from './RemarkDialog';
import { ConfirmDialog } from './ConfirmDialog';
import { AddCustomCliDialog } from './AddCustomCliDialog';
import { LoginTerminalDialog } from './LoginTerminalDialog';
import { EmptyState } from './EmptyState';
import { TcButton } from './TcButton';
import { useAgentRemarks, setAgentRemark } from '../agentRemarks';
import {
  SEARCH_PILL_CLASS,
  SEARCH_ROW_CLASS,
  ROUND_ADD_CLASS,
  SEARCH_ICON_SIZE,
  ADD_ICON_SIZE,
} from './columnHeader';
import { NewGroupDialog } from './NewGroupDialog';
import { GroupAvatar, groupAvatarMembersOf } from './UserAvatar';
import { useGroupAvatar, useGroupAvatarImage } from '../sessionFlags';
import { MENU_ITEM_CLASS } from './menuItem';
import { agentStatusViewOf, diagnosticActionOf, type ComingSoonAgent, type RegisteredAgent, type Session } from '../types';
import { agentReadyOf, sortAgents } from '../agentSort';
import { probeRoundItemOf, type ProbeItemSnapshot, type ProbeRoundSnapshot } from '../agentProbe';
import { useTranslation, type MessageKey } from '../i18n';
import { api } from '../api';

interface ContactsPanelProps {
  agents: RegisteredAgent[];
  /**
   * 被用户从列表移除的内置 Agent。与 `agents` 互斥：它们不出现在通讯录，
   * 只透传给「获取 Agent」弹窗的恢复分组。
   */
  hiddenAgents?: RegisteredAgent[];
  /** A210：只透传给「获取 Agent」弹窗的独立分组，不参与通讯录任何判定 */
  comingSoon?: ComingSoonAgent[];
  loading: boolean;
  probing: boolean;
  /** 当前探测轮次进度（P1）：显示已确认 / 等待重试与失败可重试数量 */
  probeRound?: ProbeRoundSnapshot | null;
  error: string | null;
  onProbe: () => void;
  /** 取消当前轮次的全部探测（P1） */
  onCancelProbe?: () => void;
  /** 把内置 Agent 从列表移除（可恢复） */
  onHideAgent?: (agentId: string) => void;
  /** 把已移除的内置 Agent 放回列表 */
  onShowAgent?: (agentId: string) => void;
  /** 发起群聊：弹窗里勾到的成员 id 列表（与会话栏同一条建群路径）；二期⑤ 可带「建群后配编排」 */
  onCreateGroup?: (agentIds: string[], opts?: { configureOrchestration?: boolean }) => void;
  /**
   * 查看某个 Agent 的详细资料。
   *
   * 列表行只留「头像 + 名称 + 在线圆点」，其余信息（介绍、能力、路径、
   * 接入方式、上次错误）全部收进二级页 —— 列表只管「谁在线」，细节进二级页。
   * 列表负责「快速扫一眼谁在线」，资料页负责「这个 Agent 到底是什么」。
   */
  onViewDetail: (agentId: string) => void;
  /** 按 id 反查注册表（群聊标题的兜底：成员名拼接） */
  getAgent?: (id: string | undefined) => RegisteredAgent | undefined;
  /** 已有的群聊会话（「群聊」Tab 列表数据源） */
  groups?: Session[];
  /** 打开某个群聊会话 */
  onSelectGroup?: (sessionId: string) => void;
  /**
   * 置顶：会话级属性。通讯录 Agent 行只有在已有单聊会话时才有可置顶对象，
   * 所以由 App 按 agentId 查好，返回 null 表示「还没会话，别画假控件」。
   * 群聊行本身就有 sessionId，直接调 onTogglePinGroup。
   */
  getAgentPin?: (agentId: string) => { pinned: boolean; toggle: () => void } | null;
  onTogglePinGroup?: (sessionId: string, pinned: boolean) => void;
  /** 改群名（title，落库、全局可见）与删群聊（进回收站，30 天可恢复） */
  onRenameGroup?: (sessionId: string, title: string) => void;
  onDeleteGroup?: (sessionId: string) => void;
  /** 窄屏单栏模式：铺满整宽、不要右边线 */
  compact?: boolean;
  /**
   * 跳到设置页某条 Agent 的凭据行（A71）。
   * 只有 `method:'key'` 的条目（豆包 / Kimi / WorkBuddy）会用到 ——
   * 它们不需要安装，缺的是 Key。不传就不画那个按钮（不做点不动的假控件）。
   */
  /**
   * P1：手动「真实检测」全部可检测 Agent（canary，区别于启发式探测）。
   * 不传就不画菜单项。
   */
  onCanary?: () => void;
  onOpenCredential?: (agentId: string) => void;
  /**
   * 去设置页添加一个模型厂商（A129）。
   *
   * A114 起这里是一个「自定义 Agent」弹窗，只收地址+模型，Key 与连通性
   * 都不在同一个地方 —— 用户填错模型名要等第一次对话才看到 404。
   * 现在整件事收进「设置 → 登录配置 → 自定义模型厂商」，这里只做跳转。
   */
  onAddProvider?: () => void;
  /**
   * E-2：把「搜索无结果」抬给宿主（App 的右侧空态要用）。
   * `true` = 有关键词且当前 Tab 一条都匹配不上。关键词变化 / 清空时回调 false。
   */
  onNoMatchChange?: (noMatch: boolean) => void;
  /**
   * 受控关键词（E-2）：右侧「清除搜索」按钮要能清掉左栏的搜索词，
   * 所以词的**唯一真源**上移到 App。不传 = 非受控，组件自己管（老行为）。
   */
  keyword?: string;
  onKeywordChange?: (keyword: string) => void;
  /**
   * 远程入口（批次 2，方案 §14.1）：点远程端卡片 / 分组状态灯直达设置页
   * 「远程访问」分区。不传时卡片仍可点开详情，只是详情里的入口不渲染。
   */
  onOpenRemoteRelay?: () => void;
}

type Tab = 'agents' | 'groups';

/** 远程入口（批次 2）：按远程端自报类型给图标，未知类型用通用地球图标 */
function RemoteTypeIcon({ type }: { type: string }) {
  const kind = (type || '').toLowerCase();
  const style = { color: 'var(--td-brand-color)' };
  if (kind === 'muse') return <Sparkles size={14} style={style} />;
  if (kind === 'office' || kind === '3d-office' || kind === '3doffice') return <Monitor size={14} style={style} />;
  return <Globe size={14} style={style} />;
}

/** 远程入口分组标题旁的中继状态：已连接绿灯 / 断线黄灯 / 未开启灰灯 */
function remoteRelayStatusView(status: RelayConnectionStatus): { color: string; key: MessageKey } {
  if (status === 'connected') {
    return { color: 'var(--td-success-color)', key: 'contacts.remoteStatusConnected' };
  }
  if (status === 'error') {
    return { color: 'var(--td-error-color)', key: 'contacts.remoteStatusDisconnected' };
  }
  if (status === 'connecting' || status === 'reconnecting') {
    return { color: 'var(--td-warning-color)', key: 'contacts.remoteStatusDisconnected' };
  }
  return { color: 'var(--td-text-color-placeholder)', key: 'contacts.remoteStatusOff' };
}

/**
 * 通讯录 —— IM 范式下 Agent 的主界面。
 *
 * ## 版式：IM 通讯录
 *
 * 头部是 IM 通讯录的紧凑结构：
 *
 *   1. **搜索胶囊 + 添加钮**。没有「通讯录」大标题 —— 搜索框就是入口，
 *      标题那一行 88px 全是留白；
 *   2. **Tab：AGENT | 群聊**。「群聊」= 已有群聊的目录 + 发起群聊的入口，
 *      与 IM 的「联系人 | 群聊」同构（但不做「新群聊」那样的常驻入口行 ——
 *      建群是低频操作，收在右上角 + 里）。
 *
 * ## 为什么不再按「在线 / 待处理 / 未接入」分段
 *
 * 早先列表分成三段，每段一个标题 + 计数 + 说明。问题是一份十来行的名单被
 * 三段标题切成三块：**找一个具体的人要先把三块都扫一遍**，而分段想表达的
 * 其实只有一件事 ——「谁现在能用」。那件事用**排序**表达就够了：
 * 在线的永远排在最上面，其余按原顺序跟在后面。
 *
 * 状态信息并没有丢：头像右下角的点表达在线/待处理/未接入，**行尾还有一句状态词**
 * （A134 起每一行都写，不再只写异常行），悬停名片里也有完整说明。
 * 也就是说：**去掉的是分类，不是信息**。
 *
 * 2026-12-14 再收一层：同族分组（A68 的「Qoder 2」折叠标题）也去掉了 ——
 * 分组标题把平铺名单又切回目录树，同族两条还得先展开才看得全。现在名单
 * 永远平铺，排序键是「在线与否 → 显示名字母序」（见 `visibleAgents`）。
 *
 * ## 发起群聊在哪发生（A48 改）
 *
 * 点右上角 `+` → 菜单里的「发起群聊」→ 打开**与会话栏同一个**建群弹窗
 * （`NewGroupDialog`：左栏搜索 + AGENT 分组，右栏已选名单 + 完成/取消）。
 *
 * 早先这里是「通讯录内多选」：切到群聊 Tab、每行变勾选器、顶部一条确认条。
 * 需求两处入口统一成同一个新窗口逻辑，于是那套形态整块删掉了 ——
 * 同一件事在一个应用里只有一种做法，也省掉「+ 变成 X」这种状态切换。
 *
 * ## 宽度与会话栏对齐
 *
 * 这一栏与会话列表统一用 `--tc-sidebar-width`：两栏切换时中栏不会忽宽忽窄。
 */
export function ContactsPanel({
  agents,
  hiddenAgents = [],
  comingSoon = [],
  loading,
  probing,
  probeRound = null,
  error,
  onProbe,
  onCancelProbe,
  onHideAgent,
  onShowAgent,
  onCreateGroup,
  onViewDetail,
  getAgent,
  groups = [],
  onSelectGroup,
  getAgentPin,
  onTogglePinGroup,
  onRenameGroup,
  onDeleteGroup,
  compact = false,
  onOpenCredential,
  onAddProvider,
  onCanary,
  onNoMatchChange,
  keyword: keywordProp,
  onKeywordChange,
  onOpenRemoteRelay,
}: ContactsPanelProps) {
  const { t } = useTranslation();
  /** Agent 备注（本地别名）。排序按「用户看到的名字」= 备注优先，与行内显示同源 */
  const remarks = useAgentRemarks();
  // 关键词真源：受控（App 抬走了）或本地。两条路径都同步回调宿主。
  const [keywordInner, setKeywordInner] = useState('');
  const keyword = keywordProp !== undefined ? keywordProp : keywordInner;
  const setKeyword = (next: string) => {
    setKeywordInner(next);
    onKeywordChange?.(next);
  };
  /** Tab：AGENT（Agent 通讯录）/ 群聊目录 */
  const [tab, setTab] = useState<Tab>('agents');
  /**
   * 发起群聊弹窗（A48）。
   *
   * 原来这里是「多选模式」：点发起群聊 → 切到群聊 Tab、每行变勾选器、
   * 上方出现确认条。需求「和聊天页发起群聊同样的新窗口逻辑」——
   * 两处入口指向同一个 `NewGroupDialog`，勾选 / 已选名单 / 完成都在弹窗里，
   * 通讯录列表本身不再有第二种形态。
   */
  const [groupDialogOpen, setGroupDialogOpen] = useState(false);
  /**
   * 「获取 Agent」清单弹窗（A71）。
   *
   * 新用户装完本应用时 14 条里约 11 条是「未安装」（安装包里只有定义，没有 CLI）。
   * 逐条点进资料页各找一次按钮，是把一件一次性的事拆成十一次 —— 所以主入口在这里。
   */
  const [getAgentsOpen, setGetAgentsOpen] = useState(false);
  /** 右上角「+」的下拉（发起群聊 / 重新探测） */
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  /** 方案 A：取消探测后保留一条可恢复提示，直到下一次探测开始或用户点重新探测 */
  const [probeCanceled, setProbeCanceled] = useState(false);
  /**
   * A223：手动添加 CLI Agent 弹窗。editingId 非空 = 编辑模式
   * （从自定义条目的右键菜单进入）。
   */
  const [addCliOpen, setAddCliOpen] = useState(false);
  const [editingCliId, setEditingCliId] = useState<string | null>(null);
  /** A223：移除确认（右键菜单 → ConfirmDialog），pending 存待删条目 */
  const [removeCli, setRemoveCli] = useState<{ id: string; name: string } | null>(null);
  /** 内置 Agent「从列表移除」确认（可恢复，不是删除） */
  const [hideTarget, setHideTarget] = useState<{ id: string; name: string } | null>(null);
  /** P2：登录代管终端（open_login 且该 Agent 有已核实登录命令时直开） */
  const [loginTerminalAgent, setLoginTerminalAgent] = useState<RegisteredAgent | null>(null);
  /** 远程入口（批次 2）：中继状态与已配对远程端；点卡片看详情 */
  const { state: relayState, applySnapshot: applyRelaySnapshot } = useRemoteRelaySnapshot(15000);
  const [remoteDetailId, setRemoteDetailId] = useState<string | null>(null);
  const [remoteRevokeTarget, setRemoteRevokeTarget] = useState<string | null>(null);

  const filter = (list: RegisteredAgent[]) =>
    keyword
      ? list.filter(
          a =>
            a.name.toLowerCase().includes(keyword.toLowerCase()) ||
            (a.vendor || '').toLowerCase().includes(keyword.toLowerCase()) ||
            (a.description || '').toLowerCase().includes(keyword.toLowerCase())
        )
      : list;

  /**
   * AGENT 列表：一条平铺的名单，**在线的排最上面，同档按显示名字母排**。
   *
   * 排序而不是分段（见文件头注释）。2026-12-14 改版：
   *   · 取消同族分组（A68 的「Qoder 2」折叠标题）—— Qoder / Qoder CN 各自
   *     作为普通行平铺，不再需要先展开才看得全；
   *   · 排序键 1：状态词是不是绿色「在线」（`agentStatusViewOf().key === 'ready'`）。
   *     用显示状态词而不是 `availability === 'ready'`：额度受限 / 未验证这类
   *     诊断事实会把 availability 覆盖成非在线（行尾已是橙字），排序必须与
   *     用户看到的词一致；
   *   · 排序键 2：显示名 A→Z（备注优先，与行内显示同源；不区分大小写，
   *     中文按拼音 —— 与 NewGroupDialog 的 `localeCompare(..., 'zh-Hans-CN')`
   *     同一口径）。同名用 id 兜底，保证顺序稳定。
   */
  const visibleAgents = useMemo(() => {
    const filtered = filter(agents);
    // 排序口径统一在 `agentSort.ts`（就绪优先 → 显示名 A–Z → id 兜底），
    // 模型清单与启动探测共用同一份实现。
    return sortAgents(filtered, {
      nameOf: a => remarks[a.id] || a.name,
      readyOf: agentReadyOf,
      idOf: a => a.id,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, keyword, remarks]);

  const total = agents.length;
  /** 一条都没就绪 = 真正的新用户场景（安装包里不带任何 CLI），值得在列表顶上提示 */
  const readyCount = agents.filter(a => a.status.availability === 'ready').length;
  /** 探测进行中（手动全量探测或后台启动轮次） */
  const probeActive = probing || probeRound?.running === true;
  // 新一轮探测开始后，上一次「已取消」提示自动让位
  useEffect(() => {
    if (probeActive) setProbeCanceled(false);
  }, [probeActive]);
  /**
   * C3：探测期间保留真实行（头像、名称、备注与可点性都不丢），只在行尾显示
   * 排队 / 探测中 / 等待重试的过程态；不再把未出结果的行滤掉只画匿名骨架。
   */
  const probeRoundText =
    probeRound && probeRound.total > 0
      ? t('contacts.probingCount', { settled: probeRound.settled, total: probeRound.total })
      : t('contacts.probingShort');
  const probeRatio =
    probeRound && probeRound.total > 0
      ? Math.min(1, Math.max(0, probeRound.settled / probeRound.total))
      : 0;
  const handleCancelProbe = () => {
    setProbeCanceled(true);
    onCancelProbe?.();
  };
  const handleReprobeAfterCancel = () => {
    setProbeCanceled(false);
    onProbe();
  };
  // 「获取 Agent」只收**还没有就绪**的条目：已经能用的不重复推荐。
  // 未安装 / 待设置的 Agent 虽然也在名册里显示状态行，但正是获取清单要引导的对象，
  // 不能算作「通讯录里已有」（2026-12-03 整链 verify:header-contacts 抓到的口径回归）。
  // hiddenAgents 走弹窗里的「重新添加」恢复分组，也不算可获取。
  const hiddenIds = new Set(hiddenAgents.map(a => a.id));
  const contactIds = new Set(
    agents.filter(a => a.status.availability === 'ready' && !hiddenIds.has(a.id)).map(a => a.id)
  );
  const installableCount = agents.filter(
    a => isInstallable(a) && !contactIds.has(a.id) && !hiddenIds.has(a.id)
  ).length;

  // ── A223：手动接入条目的编辑 / 移除 ──────────────────────────────
  // 移除走确认框：删的是「联系人」，误触右键直接删没有后悔药。
  const removeCustomCli = async (id: string) => {
    try {
      const r = await api.delete(`/api/agents/custom-cli/${id}`);
      if (!r.ok) {
        const data = await r.json().catch(() => ({}));
        console.error('[Contacts] 移除失败:', (data as { error?: string }).error);
      }
    } finally {
      setRemoveCli(null);
      onProbe(); // 名册里少了一条，重新探测一次刷掉残留状态
    }
  };

  /** 内置 Agent 的「从列表移除」：可恢复，所以不需要重新探测 */
  const hideBuiltin = (target: { id: string; name: string }) => {
    setHideTarget(null);
    onHideAgent?.(target.id);
  };
  /** 内置条目的右键菜单项（自建条目走编辑/删除，不出现这一项） */
  const hideMenuOf = (agent: RegisteredAgent) =>
    onHideAgent && !agent.custom
      ? { onHide: () => setHideTarget({ id: agent.id, name: agent.name }) }
      : {};

  /* 同族分组（A68）已于 2026-12-14 取消：分组标题把平铺名单又切回目录树，
     同族两条还得先展开才看得全；`family` / `familyName` 字段仍保留（资料页
     「身份」小节与同族互跳在用），只是列表不再按它成组。 */

  /**
   * 群聊 Tab 的列表：先按标题过滤，再按「置顶优先 + 最近活跃倒序」排。
   *
   * 以前这里只过滤不排序，于是右键「置顶群聊」明明写了 sessions.pinned，
   * 会话栏的群行也真的排到最前，通讯录群聊目录却纹丝不动 —— 用户看到
   * 「置顶只在会话页生效」。两处列表的排序口径必须同源（与 ConversationList
   * 的 sort 一致），否则置顶就是个半截功能。
   */
  const visibleGroups = useMemo(() => {
    const filtered = keyword
      ? groups.filter(g => (g.title || '').toLowerCase().includes(keyword.toLowerCase()))
      : groups;
    return [...filtered].sort((a, b) => {
      const pinA = a.pinned ? 1 : 0;
      const pinB = b.pinned ? 1 : 0;
      if (pinA !== pinB) return pinB - pinA;
      const last = (s: typeof a): number => {
        const ts = s.messages[s.messages.length - 1]?.timestamp;
        return ts ? new Date(ts).getTime() : new Date(s.createdAt).getTime();
      };
      return last(b) - last(a);
    });
  }, [groups, keyword]);

  /** 给一行 Agent 取置顶状态；没有单聊会话时返回 null（菜单不显示该项）。 */
  const agentPinOf = (agentId: string) => getAgentPin?.(agentId) ?? null;

  const switchTab = (next: Tab) => setTab(next);

  // E-2：搜索无结果要抬给宿主 —— 右侧空态不能再说「从左侧选一个 Agent」
  //（左侧明明一条都没匹配上）。关键词为空 / 有匹配时回调 false。
  useEffect(() => {
    if (!onNoMatchChange) return;
    const noMatch =
      keyword.trim().length > 0 &&
      (tab === 'agents' ? visibleAgents.length === 0 : visibleGroups.length === 0);
    onNoMatchChange(noMatch);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyword, tab, visibleAgents, visibleGroups, onNoMatchChange]);

  // ── 远程入口（批次 2，方案 §14.1）────────────────────────────────────
  // 独立分组：只列已配对且未吊销的远程端，不混进 Agent 好友列表。
  const visibleRemoteClients = useMemo(() => {
    const list = relayState.clients.filter(c => c.revokedAt === null);
    if (!keyword.trim()) return list;
    const kw = keyword.trim().toLowerCase();
    return list.filter(c => (c.name || c.clientId).toLowerCase().includes(kw));
  }, [relayState.clients, keyword]);
  const showRemoteGroup = relayState.configured || visibleRemoteClients.length > 0;
  const remoteStatusView = remoteRelayStatusView(relayState.status);
  const remoteDetailClient: RemoteRelayClientView | null =
    remoteDetailId !== null
      ? relayState.clients.find(c => c.clientId === remoteDetailId) ?? null
      : null;
  const remoteDetailAudit = remoteDetailClient
    ? relayState.audit.filter(a => a.clientId === remoteDetailClient.clientId).slice(0, 20)
    : [];
  const remotePermText = (permissions: RemoteRelayClientView['permissions']): string => {
    const parts: string[] = [];
    if (permissions.read) parts.push(t('settings.remoteRelay.permRead'));
    if (permissions.dispatch) parts.push(t('settings.remoteRelay.permDispatch'));
    if (permissions.approve) parts.push(t('settings.remoteRelay.permApprove'));
    return parts.length ? parts.join(' / ') : t('contacts.remoteDetailNoPerm');
  };

  const handleRemoteRevoke = async (clientId: string) => {
    try {
      const res = await api.post(`/api/remote-relay/clients/${encodeURIComponent(clientId)}/revoke`, {});
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        const msg =
          typeof data.error === 'string' && data.error
            ? data.error
            : t('contacts.remoteDetailRevokeFailed');
        MessagePlugin.error(msg);
        return;
      }
      if (data.state) applyRelaySnapshot(data.state);
      notifyRemoteRelayChanged();
      MessagePlugin.success(t('contacts.remoteDetailRevoked'));
      setRemoteDetailId(null);
    } catch {
      MessagePlugin.error(t('contacts.remoteDetailRevokeFailed'));
    }
  };

  return (
    <div
      className={`flex flex-col ${compact ? 'w-full' : 'shrink-0'}`}
      style={{
        backgroundColor: 'var(--tc-surface-chrome)',
        // 与会话列表同一个宽度令牌，切栏不跳宽
        width: compact ? undefined : 'var(--tc-sidebar-width)',
        // A103：微圆角，与 ConversationList 同规格（见那里的注释）。
        // A26 的 `.tc-split-hairline` 分栏线随缝的出现一并移除。
        borderRadius: 'var(--tc-column-radius)',
      }}
    >
      {/*
        顶部：搜索胶囊 + 两个圆钮 + Tab。IM 通讯录式 —— 没有大标题，
        搜索就是入口。整块带底边线，与列表区同一框架色。
      */}
      <div
        className="shrink-0"
        style={{
          backgroundColor: 'var(--tc-surface-chrome)',
          borderBottom: '1px solid var(--tc-divider)',
          // A110：与 ConversationList 栏头同因同治 —— 铺满栏宽的不透明块
          // 会把父容器的圆角直角填平（父级 overflow 是 visible，不裁剪）。
          // 详见 ConversationList.tsx 里那段注释。
          borderRadius: 'var(--tc-column-radius) var(--tc-column-radius) 0 0',
        }}
      >
        <div className={SEARCH_ROW_CLASS}>
          {/* 搜索胶囊：圆角全圆，与 IM 的搜索框同一形态。
              尺寸类名来自 columnHeader.ts —— 与会话栏共用一份真源，
              两栏切换时搜索框不能有任何跳动。
              A84：底色已收进 SEARCH_PILL_CLASS（常态透明、hover/聚焦才浮现），
              这里不再内联 backgroundColor —— 两栏各写一份正是当初不一致的根因。 */}
          <div className={SEARCH_PILL_CLASS}>
            <Search size={SEARCH_ICON_SIZE} style={{ color: 'var(--td-text-color-placeholder)' }} />
            <input
              value={keyword}
              onChange={e => setKeyword(e.target.value)}
              placeholder={t('contacts.search')}
              className="w-full bg-transparent text-body outline-none"
              style={{ color: 'var(--td-text-color-primary)' }}
            />
            {/* E-3：有内容时显示 × 清除按钮 —— 不用让用户一个个删字。
                无内容时不渲染（而不是摆一个禁用的 ×）：空搜索框里放一个
                点不动的叉是噪声。 */}
            {keyword.length > 0 && (
              <button
                type="button"
                onClick={() => setKeyword('')}
                data-tip={t('contacts.clearSearch')}
                aria-label={t('contacts.clearSearch')}
                data-contacts-search-clear
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--tc-hover-chrome)]"
                style={{ color: 'var(--td-text-color-secondary)' }}
              >
                <X size={13} />
              </button>
            )}
          </div>

          {/* 右侧只留一个「+」：添加/建群/加好友全收在搜索框右边的这个加号里。
              原来这里是「探测 + 建群」两个圆钮 —— 探测是运维动作，不该和日常操作
              并排抢位置，收进菜单后搜索框还能宽一点。 */}
          {/* z-30：要压住下面那层「点外面关闭」的透明遮罩（z-20），
              否则菜单打开后这个按钮自己也被遮罩挡住，点第二下关不掉 */}
          <div className="relative z-30 shrink-0">
            <button
              type="button"
              onClick={() => setAddMenuOpen(v => !v)}
              data-tip={t('contacts.add')}
              aria-label={t('contacts.add')}
              aria-expanded={addMenuOpen}
              className={`relative z-30 ${ROUND_ADD_CLASS}`}
              style={{ color: 'var(--td-text-color-secondary)' }}
            >
              <Plus size={ADD_ICON_SIZE} />
            </button>

            {addMenuOpen && (
              <>
                {/* 透明遮罩：点外面收起。details/summary 不会自己关，这里显式做 */}
                <div className="fixed inset-0 z-20" onClick={() => setAddMenuOpen(false)} />
                {/* A27：这里原来是内联 `backgroundColor: var(--td-bg-color-container)`，
                    而那个变量跟的是「抬升面」—— t=100 时归零，下拉就变成一块
                    透明玻璃纸，背后的联系人名单整片穿上来。浮层必须走
                    `.tc-glass`（底色 = `--tc-overlay-alpha`，下限 0.9）。
                    ⚠️ 不能再写内联背景色：内联优先级高于 class，会把玻璃底盖掉。 */}
                <div
                  /* 宽度按英文最长项「Add model provider」量：中文「添加模型厂商」
                     只需 96px，168px 够用；英文加图标与内边距后约 180px，
                     固定 168 会把文字压成两行或截断，故放宽到 196px。
                     仍然固定宽（不跟内容自适应）：浮层宽度一跳，右侧按钮会跟着抖，
                     与 ModelSelectPopup 的 PANEL_WIDTH 同一条教训。 */
                  className="tc-glass tc-pop-in absolute right-0 top-full z-30 mt-1 w-[196px] overflow-hidden rounded-xl py-1 shadow-popup"
                  data-contacts-add-menu
                >
                  {onCreateGroup && (
                    <button
                      type="button"
                      onClick={() => {
                        setAddMenuOpen(false);
                        setGroupDialogOpen(true);
                      }}
                      className={MENU_ITEM_CLASS}
                      style={{ color: 'var(--td-text-color-primary)' }}
                    >
                      <Users size={14} />
                      {t('contacts.newGroup')}
                    </button>
                  )}
                  {/* A223：手动接入本地 CLI。放在「添加模型厂商」前面 —— 它添加的
                      是完整联系人（可进群、可分派），比「只多几个模型」高一档，
                      是「+」菜单里的第二顺位动作。 */}
                  <button
                    type="button"
                    onClick={() => {
                      setAddMenuOpen(false);
                      setEditingCliId(null);
                      setAddCliOpen(true);
                    }}
                    className={MENU_ITEM_CLASS}
                    style={{ color: 'var(--td-text-color-primary)' }}
                    data-contacts-add-cli
                  >
                    <Terminal size={14} />
                    {t('contacts.addCliAgent')}
                  </button>
                  {/* A129：自定义厂商收进设置页。这里只做跳转 —— 添加流程
                      要拉模型清单、测连通，弹窗里做不下，也不该做两套。 */}
                  <button
                    type="button"
                    onClick={() => {
                      setAddMenuOpen(false);
                      onAddProvider?.();
                    }}
                    className={MENU_ITEM_CLASS}
                    style={{ color: 'var(--td-text-color-primary)' }}
                    data-contacts-add-provider
                  >
                    <Plug size={14} />
                    {t('contacts.addProvider')}
                  </button>
                  {/* A71：获取入口。放在「重新探测」上面 —— 探测是运维动作，
                      获取是新用户第一次打开就要做的事，位置要更靠上。 */}
                  <button
                    type="button"
                    onClick={() => {
                      setAddMenuOpen(false);
                      setGetAgentsOpen(true);
                    }}
                    className={MENU_ITEM_CLASS}
                    style={{ color: 'var(--td-text-color-primary)' }}
                    data-contacts-get-agents
                  >
                    <Download size={14} />
                    {t('contacts.getAgents')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAddMenuOpen(false);
                      onProbe();
                    }}
                    disabled={probing}
                    className={MENU_ITEM_CLASS}
                    style={{
                      color: 'var(--td-text-color-primary)',
                      opacity: probing ? 0.6 : 1,
                    }}
                  >
                    {probing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                    {t('contacts.reprobe')}
                  </button>
                  {/* P1：真实检测——发一条最小真实调用核对状态（区别于启发式探测） */}
                  {onCanary && (
                    <button
                      type="button"
                      onClick={() => {
                        setAddMenuOpen(false);
                        onCanary();
                      }}
                      className={MENU_ITEM_CLASS}
                      style={{ color: 'var(--td-text-color-primary)' }}
                      data-contacts-canary
                    >
                      <Radar size={14} />
                      {t('canary.menu')}
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </div>

        {/* Tab：AGENT / 群聊。激活项品牌色 + 下划线压在整块的底边线上。
            不带计数徽标 —— 分区行里已经有计数，Tab 再放一遍是重复信息。

            A37：从「左对齐 + 固定间距」改成**两等分居中**（需求
            「AGENT」和「群聊」居中平均分布）。用 grid 而不是 justify-around：
            两个按钮各占一半，下划线自然也就铺满半栏 —— 左对齐时那两条
            下划线只有文字那么宽，在窄栏里看起来像没对齐。 */}
        {/* mt-1.5 而不是原来的 mt-2.5：搜索行从 `pt-3` 改成与会话栏一致的
            `py-2`（多出 8px 下内边距），这里少 4px 让 Tab 行回到原来的位置 ——
            栏头总高不变，只是搜索框整体上移 4px 与会话栏对齐。 */}
        <div className="mt-1.5 grid grid-cols-2 px-4" role="tablist">
          {(
            [
              ['agents', t('contacts.tabAgents')],
              ['groups', t('contacts.tabGroups')],
            ] as Array<[Tab, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              onClick={() => switchTab(key)}
              // 激活下划线用内联 borderBottom 写死 2px：Tailwind 的 border-b-2
              // 在运行时被 TDesign 的 button reset 压成 0px（computed 实测），
              // 内联样式优先级最高，可彻底规避这一层叠问题。-mb-px 让下划线
              // 压在整块的底边线上，形成「选中项贴住底栏」的效果。
              className="-mb-px flex items-center justify-center pb-2 text-body font-medium transition-colors"
              style={
                tab === key
                  ? { color: 'var(--td-brand-color)', borderBottom: '2px solid var(--td-brand-color)' }
                  : { color: 'var(--td-text-color-secondary)', borderBottom: '2px solid transparent' }
              }
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div
          className="mx-3 mt-2 rounded-lg px-2.5 py-1.5 text-secondary"
          style={{ backgroundColor: 'var(--td-error-color-1)', color: 'var(--td-error-color-6)' }}
        >
          {t('contacts.loadFailed', { error })}
        </div>
      )}

      {/* P1 + 方案 A：探测轮次进度。
          以前是一块两行的蓝色卡片（「约需 20 秒…」+「已确认/排队」），与下面
          的「都还没就绪」横幅叠成两块占掉首屏，列表每行还重复「探测中…」。
          现在收成一条单行进度：旋转指示 + 「正在探测本机 Agent 3/17」+ 取消，
          下面一条 2px 进度条；列表里未出结果的条目用骨架行占位（最多 5 行），
          不再逐行写「探测中… 查看详情」。「都还没就绪」引导只在探测结束后
          且确实 0 就绪时才出现。 */}
      {probeActive && (
        <div
          className="mx-3 mt-2"
          data-contacts-probe-round
          data-probe-round-state={probeRound?.running ? 'running' : 'starting'}
        >
          <div className="flex items-center gap-2 text-caption">
            <Loader2
              size={12}
              aria-hidden="true"
              className="tc-probe-spin shrink-0"
              style={{ color: 'var(--td-brand-color)' }}
            />
            <span
              className="min-w-0 flex-1 truncate tabular-nums"
              style={{ color: 'var(--td-text-color-primary)' }}
              data-contacts-probe-progress
            >
              {probeRoundText}
            </span>
            {onCancelProbe && (
              <button
                type="button"
                onClick={handleCancelProbe}
                data-contacts-probe-cancel
                aria-label={t('contacts.cancelProbe')}
                data-tip={t('contacts.cancelProbe')}
                className="shrink-0 underline decoration-dotted underline-offset-2"
                style={{ color: 'var(--td-text-color-secondary)' }}
              >
                {t('contacts.probeCancelShort')}
              </button>
            )}
          </div>
          {probeRound && probeRound.total > 0 && (
            <div
              className="tc-probe-bar mt-2"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={probeRound.total}
              aria-valuenow={probeRound.settled}
              aria-label={probeRoundText}
            >
              <div className="tc-probe-bar-fill" style={{ transform: `scaleX(${probeRatio})` }} />
            </div>
          )}
        </div>
      )}

      {/* 方案 A：取消探测后给一条可恢复的提示，而不是瞬间消失 */}
      {!probeActive && probeCanceled && tab === 'agents' && (
        <div
          className="mx-3 mt-2 flex items-center justify-between gap-2 text-caption"
          data-contacts-probe-canceled
        >
          <span style={{ color: 'var(--td-text-color-secondary)' }}>
            {t('contacts.probeCanceled')}
          </span>
          <button
            type="button"
            onClick={handleReprobeAfterCancel}
            data-contacts-probe-reprobe
            className="shrink-0 underline decoration-dotted underline-offset-2"
            style={{ color: 'var(--td-brand-color)' }}
          >
            {t('contacts.reprobe')}
          </button>
        </div>
      )}

      {/* 列表区 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {/* 远程入口（批次 2，方案 §14.1）：联系人列表顶部的独立分组，与 Agent
            好友列表分开 —— Agent 是「干活的」，远程端是「下指令的」。没有中继
            配置且没有已配对远程端时整组不渲染，老界面零变化。 */}
        {showRemoteGroup && (
          <section className="mb-2 pt-1" data-contacts-remote-group>
            <div className="mb-1 flex items-center justify-between gap-2 px-2">
              <span className="flex items-center gap-1.5 text-caption" style={{ color: 'var(--tc-text-caption)' }}>
                <Smartphone size={12} />
                {t('contacts.remoteGroup')}
              </span>
              <button
                type="button"
                onClick={() => onOpenRemoteRelay?.()}
                className="flex items-center gap-1 text-caption"
                style={{ color: 'var(--td-text-color-secondary)' }}
                data-contacts-remote-status={relayState.status}
                data-tip={t('contacts.remoteStatusTip')}
                aria-label={t('contacts.remoteStatusTip')}
              >
                <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: remoteStatusView.color }} />
                {t(remoteStatusView.key)}
              </button>
            </div>
            {visibleRemoteClients.length > 0 && (
              <div className="flex flex-col gap-0.5">
                {visibleRemoteClients.map(client => (
                  <button
                    key={client.clientId}
                    type="button"
                    onClick={() => setRemoteDetailId(client.clientId)}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
                    data-remote-entry={client.clientId}
                  >
                    <span
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
                      style={{ backgroundColor: 'var(--td-bg-color-secondarycontainer)' }}
                    >
                      <RemoteTypeIcon type={client.type} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                          {client.name || client.clientId}
                        </span>
                        <span
                          className="shrink-0 rounded px-1.5 py-0.5 text-caption"
                          style={{
                            backgroundColor: 'color-mix(in srgb, var(--td-brand-color) 12%, transparent)',
                            color: 'var(--td-brand-color)',
                          }}
                        >
                          {t('contacts.remoteBadge')}
                        </span>
                      </span>
                      <span
                        className="mt-0.5 flex items-center gap-1 text-caption"
                        style={{ color: 'var(--td-text-color-secondary)' }}
                      >
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full"
                          style={{
                            backgroundColor: client.online
                              ? 'var(--td-success-color)'
                              : 'var(--td-warning-color)',
                          }}
                        />
                        <span className="truncate">
                          {client.online
                            ? t('contacts.remoteDetailOnline')
                            : t('contacts.remoteDetailOffline')}
                          {' · '}
                          {remotePermText(client.permissions)}
                          {' · '}
                          {formatRelayTime(client.lastSeenAt)}
                        </span>
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>
        )}

        {/* A71：一条都没就绪时给一条提示。这是**新用户的第一屏** ——
            安装包里只有定义、没有任何 CLI，所以他看到的是整列灰点。
            不提示的话，用户会以为应用坏了，而不是"需要自己装"。
            只在这一种情况下出现（readyCount === 0）：只要有一条能用，
            这条提示就变成噪音，改从「+ → 获取 Agent」进。
            方案 A：探测进行中先不显示 —— 否则和进度条叠成两块横幅；
            等这一轮跑完仍 0 就绪再出现。 */}
        {!probeActive && tab === 'agents' && total > 0 && readyCount === 0 && (
          <button
            type="button"
            onClick={() => setGetAgentsOpen(true)}
            className="mb-1 flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left"
            style={{
              backgroundColor: 'var(--td-brand-color-light)',
              color: 'var(--td-brand-color)',
            }}
            data-get-agents-banner
          >
            <Download size={14} />
            {/* 不 truncate：英文「11 agents are not ready yet · See how to get them」
                在 264px 栏宽下会被截掉后半句（恰好是入口文案）。允许折行，
                中文仍是单行，英文最多两行；这是自适应而不是固定高度。 */}
            <span className="min-w-0 flex-1 text-caption">
              {installableCount > 0
                ? t(installableCount === 1 ? 'contacts.notReadyOne' : 'contacts.notReadyMany', {
                    n: installableCount,
                  })
                : t('contacts.noneReady')}
              {t('contacts.howToGet')}
            </span>
          </button>
        )}
        {loading && total === 0 ? (
          <div
            className="px-3 py-10 text-center text-body"
            style={{ color: 'var(--td-text-color-placeholder)' }}
          >
            {t('contacts.loading')}
          </div>
        ) : tab === 'agents' ? (
          /* ── AGENT Tab：一条平铺名单，在线的排最上、同档按显示名字母序 ── */
          <div data-contacts-list>
            {visibleAgents.length === 0 ? (
              /* 共性 3 / E-1：搜索无结果走统一空态（图标 + 标题 + 一行说明 +
                 「清除搜索」出口）；没关键词的空名册同样收进组件，不再各写一套。 */
              <EmptyState
                icon={keyword ? Search : MessagesSquare}
                fill
                compact
                title={
                  keyword
                    ? t('contacts.noMatchAgents')
                    : hiddenAgents.length > 0
                      ? t('contacts.allHidden')
                      : t('contacts.noAgents')
                }
                description={
                  keyword
                    ? t('contacts.noMatchDesc')
                    : hiddenAgents.length > 0
                      ? t('contacts.allHiddenDesc')
                      : t('contacts.noAgentsDesc')
                }
                action={
                  keyword ? t('contacts.clearSearch') : t('contacts.getAgents')
                }
                onAction={
                  keyword
                    ? () => setKeyword('')
                    : () => setGetAgentsOpen(true)
                }
              />
            ) : (
            <div className="flex flex-col gap-0.5">
              {visibleAgents.map(agent => (
                <ContactRow
                  key={agent.id}
                  agent={agent}
                  probeItem={probeActive ? probeRoundItemOf(probeRound, agent.id) : undefined}
                  onViewDetail={() => onViewDetail(agent.id)}
                  onOpenLogin={() => setLoginTerminalAgent(agent)}
                  {...(() => {
                    const p = agentPinOf(agent.id);
                    return p ? { pinned: p.pinned, onTogglePin: p.toggle } : {};
                  })()}
                  {...(agent.custom
                    ? {
                        onEdit: () => {
                          setEditingCliId(agent.id);
                          setAddCliOpen(true);
                        },
                        onRemove: () => setRemoveCli({ id: agent.id, name: agent.name }),
                      }
                    : hideMenuOf(agent))}
                />
              ))}
            </div>
          )}
          </div>
        ) : (
          /* ── 群聊 Tab · 目录：已有的群聊 ──
              **没有分类标题**（用户明确要求去掉「我的群聊」这行字样）：
              Tab 本身已经说明了「这里是群聊」，再来一行标题只是把名单
              往下推 24px。数量也不单独列 —— 名单就在眼前，数一遍比读
              一个数字更直接。 */
          <section className="mb-4 pt-1">
            {visibleGroups.length === 0 ? (
              <EmptyState
                icon={keyword ? Search : MessagesSquare}
                fill
                compact
                title={keyword ? t('contacts.noMatchGroups') : t('contacts.noGroups')}
                description={keyword ? t('contacts.noMatchDesc') : undefined}
                action={keyword ? t('contacts.clearSearch') : undefined}
                onAction={keyword ? () => setKeyword('') : undefined}
              />
            ) : (
              <div className="flex flex-col gap-0.5">
                {visibleGroups.map(session => (
                  <GroupRow
                    key={session.id}
                    session={session}
                    getAgent={getAgent}
                    onOpen={() => onSelectGroup?.(session.id)}
                    pinned={session.pinned}
                    onTogglePin={onTogglePinGroup ? () => onTogglePinGroup(session.id, !session.pinned) : undefined}
                    onRename={onRenameGroup ? title => onRenameGroup(session.id, title) : undefined}
                    onDelete={onDeleteGroup ? () => onDeleteGroup(session.id) : undefined}
                  />
                ))}
              </div>
            )}
          </section>
        )}
      </div>

      {/* 发起群聊弹窗（A48）：与会话栏的「+ → 发起群聊」是**同一个组件**，
          不再有「通讯录内多选」这套第二种交互。 */}
      {onCreateGroup && (
        <NewGroupDialog
          open={groupDialogOpen}
          agents={agents}
          groups={groups}
          // getAgent 在这个组件里是可选 prop；弹窗需要它来查已选成员的名字。
          // 没传就就地按 id 在 agents 里找 —— 同一份数据，不必要求调用方补。
          getAgent={getAgent ?? (id => agents.find(a => a.id === id))}
          onClose={() => setGroupDialogOpen(false)}
          onCreate={(ids, opts) => {
            setGroupDialogOpen(false);
            onCreateGroup(ids, opts);
          }}
          onOpenGroup={id => {
            setGroupDialogOpen(false);
            onSelectGroup?.(id);
          }}
        />
      )}

      {/* 获取 Agent 清单（A71）：新用户的主入口。与资料页的「获取」卡片
          共用 InstallCard —— 同一件事只有一种做法。 */}
      <GetAgentsDialog
        open={getAgentsOpen}
        agents={agents}
        hiddenAgents={hiddenAgents}
        contactIds={contactIds}
        comingSoon={comingSoon}
        onClose={() => setGetAgentsOpen(false)}
        onReprobe={onProbe}
        onOpenCredential={onOpenCredential}
        onViewDetail={onViewDetail}
        onRestore={onShowAgent}
      />

      {/* A223：手动添加 / 编辑本地 CLI Agent。保存成功后重探一次名册，
          新条目的状态（就绪/未安装）立刻可见，而不是等 TTL。 */}
      <AddCustomCliDialog
        open={addCliOpen}
        editingId={editingCliId}
        onClose={() => setAddCliOpen(false)}
        onSaved={onProbe}
      />

      {/* P2：登录代管终端。退出后服务端自动 canary 复检，名册经轮询自动更新 */}
      {loginTerminalAgent && (
        <LoginTerminalDialog agent={loginTerminalAgent} onClose={() => setLoginTerminalAgent(null)} />
      )}

      {/* A223：移除确认。删除只影响接入声明，本机文件不动 —— 文案要说清，
          否则「移除」看起来像卸载。 */}
      <ConfirmDialog
        open={removeCli !== null}
        title={t('contacts.removeCliAgent')}
        danger
        confirmText={t('contacts.removeCliAgent')}
        cancelText={t('addcli.cancel')}
        onConfirm={() => {
          if (removeCli) void removeCustomCli(removeCli.id);
        }}
        onCancel={() => setRemoveCli(null)}
      >
        <p>
          {t('contacts.removeCliConfirm', { name: removeCli?.name ?? '' })}
        </p>
      </ConfirmDialog>

      {/* 内置 Agent 从列表移除：可恢复，文案必须和「删除接入声明」区分开 */}
      <ConfirmDialog
        open={hideTarget !== null}
        title={t('contacts.hideAgentConfirmTitle')}
        confirmText={t('contacts.confirmHide')}
        cancelText={t('addcli.cancel')}
        onConfirm={() => {
          if (hideTarget) hideBuiltin(hideTarget);
        }}
        onCancel={() => setHideTarget(null)}
      >
        <p>
          {t('contacts.hideAgentConfirm', { name: hideTarget?.name ?? '' })}
        </p>
      </ConfirmDialog>

      {/* 远程端详情（批次 2，方案 §14.1）：权限级、该远程端的操作记录、吊销。
          权限开关（生成配对码时授予新远程端的默认权限）与全局审计在设置页
          「远程访问」里，这里只做单远程端的查看与吊销。 */}
      {remoteDetailClient && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: 'var(--tc-mask-soft)' }}
          onClick={() => setRemoteDetailId(null)}
          data-remote-detail-overlay
        >
          <div
            className="w-full max-w-md rounded-xl p-4"
            style={{ backgroundColor: 'var(--td-bg-color-container)', border: '1px solid var(--tc-edge)' }}
            onClick={e => e.stopPropagation()}
            data-remote-detail={remoteDetailClient.clientId}
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <RemoteTypeIcon type={remoteDetailClient.type} />
                <span className="truncate text-title" style={{ color: 'var(--td-text-color-primary)' }}>
                  {remoteDetailClient.name || remoteDetailClient.clientId}
                </span>
                <span
                  className="shrink-0 rounded px-1.5 py-0.5 text-caption"
                  style={{
                    backgroundColor: 'color-mix(in srgb, var(--td-brand-color) 12%, transparent)',
                    color: 'var(--td-brand-color)',
                  }}
                >
                  {t('contacts.remoteBadge')}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setRemoteDetailId(null)}
                aria-label={t('contacts.remoteDetailClose')}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full"
                style={{ color: 'var(--td-text-color-secondary)' }}
              >
                <X size={14} />
              </button>
            </div>

            <div className="mb-2 flex flex-col gap-1 text-body" style={{ color: 'var(--td-text-color-secondary)' }}>
              <div className="flex items-center gap-1.5">
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{
                    backgroundColor: remoteDetailClient.online
                      ? 'var(--td-success-color)'
                      : 'var(--td-warning-color)',
                  }}
                />
                <span>
                  {remoteDetailClient.online
                    ? t('contacts.remoteDetailOnline')
                    : t('contacts.remoteDetailOffline')}
                </span>
                <span>
                  {t('contacts.remoteDetailLastSeen', {
                    time: formatRelayTime(remoteDetailClient.lastSeenAt),
                  })}
                </span>
              </div>
              <div>
                {t('contacts.remoteDetailPermissions')}
                {'：'}
                <span style={{ color: 'var(--td-text-color-primary)' }}>
                  {remotePermText(remoteDetailClient.permissions)}
                </span>
              </div>
              <div>
                {t('contacts.remoteDetailPairedAt', {
                  time: formatRelayTime(remoteDetailClient.pairedAt),
                })}
              </div>
            </div>

            <div className="mb-2">
              <div className="mb-1 text-caption" style={{ color: 'var(--tc-text-caption)' }}>
                {t('contacts.remoteDetailAudit')}
              </div>
              {remoteDetailAudit.length === 0 ? (
                <p className="tc-hint">{t('contacts.remoteDetailAuditEmpty')}</p>
              ) : (
                <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                  {remoteDetailAudit.map((entry, index) => (
                    <div
                      key={`${entry.ts}-${index}`}
                      className="flex items-start gap-2 rounded-lg px-2 py-1.5"
                      style={{ backgroundColor: 'var(--td-bg-color-secondarycontainer)' }}
                    >
                      <span
                        className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{
                          backgroundColor: entry.ok ? 'var(--td-success-color)' : 'var(--td-error-color)',
                        }}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2">
                          <code className="font-mono text-caption" style={{ color: 'var(--td-text-color-primary)' }}>
                            {entry.command}
                          </code>
                          <span className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                            {formatRelayTime(entry.ts)}
                          </span>
                        </div>
                        <div className="tc-hint break-all">{entry.summary}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2">
              {onOpenRemoteRelay && (
                <TcButton
                  onClick={() => {
                    setRemoteDetailId(null);
                    onOpenRemoteRelay();
                  }}
                  data-remote-detail-settings
                >
                  {t('contacts.remoteDetailOpenSettings')}
                </TcButton>
              )}
              <TcButton
                intent="danger"
                onClick={() => setRemoteRevokeTarget(remoteDetailClient.clientId)}
                data-remote-detail-revoke
              >
                {t('contacts.remoteDetailRevoke')}
              </TcButton>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={remoteRevokeTarget !== null}
        title={t('contacts.remoteDetailRevoke')}
        danger
        confirmText={t('contacts.remoteDetailRevoke')}
        cancelText={t('contacts.remoteDetailClose')}
        onConfirm={() => {
          const id = remoteRevokeTarget;
          setRemoteRevokeTarget(null);
          if (id) void handleRemoteRevoke(id);
        }}
        onCancel={() => setRemoteRevokeTarget(null)}
      >
        <p>{t('contacts.remoteDetailRevokeConfirm')}</p>
      </ConfirmDialog>
    </div>
  );
}

interface ContactRowProps {
  agent: RegisteredAgent;
  onViewDetail: () => void;
  /**
   * A223：仅自定义条目（descriptor.custom）携带。缺省 = 内置条目，
   * 菜单里不出现「编辑 / 移除」—— 内置条目没有可编辑的声明。
   */
  onEdit?: () => void;
  onRemove?: () => void;
  /**
   * 内置条目的「从列表移除」：只是从 Agent 列表隐藏，可在「+ → 获取 Agent」
   * 里恢复 —— 与自定义条目的 `onRemove`（删接入声明）是两件事。
   */
  onHide?: () => void;
  /** P2：open_login 直开登录终端（仅 agent.login 存在时被调用） */
  onOpenLogin?: () => void;
  /**
   * 置顶：会话级属性（session.pinned），不是 Agent 级。
   * 通讯录里一个 Agent 只有在已有单聊会话时才有「可置顶的东西」——
   * pinned 与 onTogglePin 同时存在才显示菜单项，没有会话就不画假控件。
   */
  pinned?: boolean;
  onTogglePin?: () => void;
  /** C3：本轮探测中该 Agent 的逐项快照（仅轮次 running 时传入） */
  probeItem?: ProbeItemSnapshot;
}

/**
 * 通讯录的一行 —— 只放「头像 + 名称 + 在线圆点」。
 *
 * 原先这一行塞了厂商、版本、状态文字、描述、能力标签、接入方式，外加
 * 「对话」和「详情」两个按钮。信息密度过高，扫一眼看不出「谁在线」，
 * 反而要先读完每张卡片。现在按 IM 通讯录的做法：列表只负责识别与状态，
 * 其余信息全部收进二级资料页（AgentDetailPanel）。
 *
 * 在线与否由头像右下角的圆点 + **行尾的状态词**共同表达（A134 起每一行都有词，
 * 绿色不再是唯一线索）。原话是审查报告 P0-3：「状态文字不能只依赖绿、红、橙色小圆点」——
 * 圆点是给扫视用的，词是给读的，两者都得在。
 *
 * 行高、头像尺寸、内边距与会话列表的行完全一致（42px 头像 / px-2.5 py-2.5），
 * 两栏并排切换时列表节奏不跳。
 *
 * 行尾**不放 `>` 箭头**。IM 通讯录的行也没有箭头：整行本来就可点，
 * 悬停有底色反馈，箭头在 300px 的窄栏里只是把名称的可读宽度又切掉一截，
 * 属于「解释一个已经说清楚的事」。可点性靠 hover 态和 `title` 承担。
 */
function ContactRow({ agent, probeItem, onViewDetail, onEdit, onRemove, onHide, onOpenLogin, pinned, onTogglePin }: ContactRowProps) {
  const { t } = useTranslation();
  const remarks = useAgentRemarks();
  const remark = remarks[agent.id] ?? '';
  /** 显示名：备注优先（与消息列表、聊天头部同一套规则） */
  const displayName = remark || agent.name;
  // P1：状态词与动作都以诊断事实为准（canary > 运行期 > 探测，服务端已合并）
  const view = agentStatusViewOf(agent);
  const diagAction = diagnosticActionOf(agent);
  const phase = probeItem?.phase;
  const probePhaseActive =
    phase === 'queued' || phase === 'running' || phase === 'retry-wait';
  const probePhaseLabel = !probePhaseActive
    ? ''
    : phase === 'queued'
      ? t('contacts.queuedShort')
      : phase === 'running'
        ? t('status.probe-probing')
        : t('contacts.retryWaitShort', {
            attempt: probeItem?.attempt ?? 0,
            max: probeItem?.maxAttempts ?? 0,
          });
  // S3-3（审查报告）：「未登录」行内必须有登录入口。
  // agent.login 存在 → 按钮就是「登录」，直开登录终端；不存在（本应用
  // 替不了它登录）→ 「查看登录指引」，进资料页 —— 而不是什么都不给。
  const loginActionLabel =
    diagAction?.action === 'open_login'
      ? agent.login
        ? t('contacts.login')
        : t('contacts.loginGuide')
      : t(diagAction?.labelKey as MessageKey);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [editing, setEditing] = useState(false);

  const body = (
    <>
      {/* 头像悬停出名片：想确认「这个 Agent 是什么」不必先点进资料页 */}
      <AgentHoverCard agent={agent} onViewDetail={onViewDetail}>
        <AgentAvatar
          id={agent.id}
          name={displayName}
          icon={agent.icon}
          src={agent.logoUrl}
          color={agent.color}
          availability={agent.status.availability}
          statusView={view}
          size={42}
        />
      </AgentHoverCard>
      {/* 名称：状态由行尾状态词与头像圆点表达，失败原因只留在详情页。
          2026-11-15 规则：列表行不写解释性文案——删掉这句话，用户仍能
          正确操作，所以它不该占这行的高度。 */}
      <div className="min-w-0 flex-1">
        <div className="truncate text-body-lg font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
          {displayName}
        </div>
      </div>
      {/* 状态词：**每一行都写**，不只写异常行（A134 / 审查报告 P0-3）。
          原来只有非 ready 行才有文字，于是「三个 Agent 只有绿点、Gemini 有橙字」——
          同一列表两种表达方式，用户读不出绿点到底是「已安装」还是「已连接」还是
          「可用」。而底层 7 档状态一直是够的，缺的只是把词铺出来。
          文字比颜色可靠（色觉障碍、深浅色主题下都读得到），颜色只是**附加**线索；
          配色走 `--tc-status-*`，浅深两档都过了 4.5:1（见 index.css 那段注释）。 */}
      {probePhaseActive ? (
        <span
          className="shrink-0 text-caption"
          style={{ color: 'var(--td-brand-color)' }}
          data-agent-probe-phase={phase}
        >
          {probePhaseLabel}
        </span>
      ) : (
        <span
          className="shrink-0 text-caption"
          style={{ color: view.color }}
          data-agent-status={view.key}
        >
          {/* P1：诊断事实带 labelKey（canary/运行期/探测），优先于 availability 口径 */}
          {view.labelKey ? (t(view.labelKey as MessageKey)) : (t(`status.${view.key}` as MessageKey))}
        </span>
      )}
      {/* P1：诊断动作——有病给药，一步进资料页（登录配置/安装指引都在那里） */}
      {!probePhaseActive && diagAction && (
        <button
          type="button"
          onClick={e => {
            e.stopPropagation();
            // P2：open_login 且有已核实登录命令 → 直开登录终端；其余进资料页
            if (diagAction.action === 'open_login' && agent.login && onOpenLogin) onOpenLogin();
            else onViewDetail();
          }}
          data-tip={loginActionLabel}
          data-agent-diag-action={agent.id}
          className="shrink-0 rounded-md px-1 py-0.5 text-caption transition-colors hover:bg-[var(--tc-hover-chrome)]"
          style={{ color: view.color }}
        >
          {loginActionLabel}
        </button>
      )}
    </>
  );

  const rowClass = 'tc-list-item flex w-full items-center gap-2.5 px-2.5 py-2.5 text-left';

  return (
    <>
      <button
        type="button"
        onClick={onViewDetail}
        // 渲染自检脚本靠这个锚点进资料页（整行可点，不必先悬停出头像名片）
        data-agent-row={agent.id}
        // 右键出菜单：改备注（本地别名）/ 看资料。
        // 挂在整行而不是只挂头像 —— 头像只有 42px，行是同一个目标的大靶子；
        // 原话里的「右键头像」自然落在行上，也仍然成立。
        onContextMenu={e => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
        data-tip={t('contacts.viewProfile', { name: displayName })}
        className={rowClass}
      >
        {body}
      </button>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            {
              key: 'remark',
              label: t('contacts.editRemark'),
              icon: <PencilLine size={14} />,
              onSelect: () => setEditing(true),
            },
            // 置顶作用于「这个 Agent 的单聊会话」，只在已有会话时出现。
            // 没有会话就不画这一项 —— 与「没有清单就不给假控件」同一条纪律。
            ...(onTogglePin
              ? [
                  {
                    key: 'pin',
                    label: pinned ? t('contacts.unpinChat') : t('contacts.pinChat'),
                    icon: pinned ? <PinOff size={14} /> : <Pin size={14} />,
                    onSelect: onTogglePin,
                  },
                ]
              : []),
            {
              key: 'detail',
              label: t('contacts.viewDetail'),
              icon: <IdCard size={14} />,
              onSelect: onViewDetail,
            },
            // A223：自定义条目才有「声明」可编辑；内置条目的接入方式是核实过的，
            // 不提供编辑入口（改了等于换一条没核实过的接入）
            ...(onEdit && onRemove
              ? [
                  {
                    key: 'edit-cli',
                    label: t('contacts.editCliAgent'),
                    icon: <Terminal size={14} />,
                    onSelect: onEdit,
                  },
                  {
                    key: 'remove-cli',
                    label: t('contacts.removeCliAgent'),
                    icon: <Trash2 size={14} />,
                    onSelect: onRemove,
                  },
                ]
              : []),
            // 内置条目：只从列表隐藏（可恢复），与上面的「移除接入声明」分开
            ...(onHide
              ? [
                  {
                    key: 'hide-builtin',
                    label: t('contacts.hideAgent'),
                    icon: <Trash2 size={14} />,
                    danger: true,
                    divider: true,
                    onSelect: onHide,
                  },
                ]
              : []),
          ]}
        />
      )}

      <RemarkDialog
        open={editing}
        name={agent.name}
        value={remark}
        onCancel={() => setEditing(false)}
        onSave={next => {
          setAgentRemark(agent.id, next);
          setEditing(false);
        }}
      />
    </>
  );
}

interface GroupRowProps {
  session: Session;
  /** 按 id 反查注册表（群标题的兜底：成员名拼接） */
  getAgent?: (id: string | undefined) => RegisteredAgent | undefined;
  onOpen: () => void;
  pinned?: boolean;
  onTogglePin?: () => void;
  onRename?: (title: string) => void;
  onDelete?: () => void;
}

/**
 * 群聊 Tab 的一行 —— 已有群聊的目录。
 *
 * 标题优先用会话标题；没起过名（本地新建的群默认空标题）时退化为
 * 成员名拼接，与消息栏的兜底逻辑一致。右侧显示人数。
 */
function GroupRow({ session, getAgent, onOpen, pinned = false, onTogglePin, onRename, onDelete }: GroupRowProps) {
  const { t } = useTranslation();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const memberNames = (session.agentIds ?? [])
    .map(id => getAgent?.(id)?.name)
    .filter(Boolean) as string[];
  // 未命名群的兜底标题：中文用顿号连接，英文用逗号 + 空格。连接符也是文案，
  // 不能把一个中文顿号硬塞进英文界面。
  const separator = t('contacts.memberSeparator');
  const fallback = t('contacts.groupFallback');
  const title =
    session.title ||
    (memberNames.length > 0 ? memberNames.join(separator) : fallback) ||
    fallback;
  // A115：订阅这个群的头像（Hook 必须放在组件顶层，不能写在 JSX 里）
  const groupAvatar = useGroupAvatar(session.id);
  // 2026-11-12：自定义图片与成员拼贴。行本身是 <button>，所以格子不挂
  // onMemberClick（按钮里不能再嵌按钮）。
  const groupAvatarImage = useGroupAvatarImage(session.id);
  const members = useMemo(
    () => groupAvatarMembersOf(session.agentIds, id => getAgent?.(id)),
    [session.agentIds, getAgent]
  );

  return (
    <>
      <button
        type="button"
        onClick={onOpen}
        // 右键：改群名 / 置顶 / 删除。与会话列表那一行同一套入口语义，
        // 通讯录群聊目录以前完全没有右键菜单 —— 用户右键就什么都不发生。
        onContextMenu={e => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
        data-tip={t('contacts.openGroup', { title })}
        data-group-row={session.id}
        className="tc-list-item flex w-full items-center gap-2.5 px-2.5 py-2.5 text-left"
      >
        {/* A115：群头像。与会话列表、群聊头部共用同一个 GroupAvatar ——
            用户在群设置里换的头像，三个地方必须同时变，否则「换了没换」
            要看运气。 */}
        <GroupAvatar
          avatar={groupAvatar}
          image={groupAvatarImage}
          members={members}
          size={42}
        />
        <span
          className="min-w-0 flex-1 truncate text-body-lg font-medium"
          style={{ color: 'var(--td-text-color-primary)' }}
        >
          {title}
        </span>
        <span className="tc-hint shrink-0">
          {t(
            (session.agentIds?.length ?? 0) === 1 ? 'contacts.memberOne' : 'contacts.memberMany',
            { n: session.agentIds?.length ?? 0 }
          )}
        </span>
      </button>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            ...(onRename
              ? [{
                  key: 'rename',
                  label: t('contacts.renameGroup'),
                  icon: <PencilLine size={14} />,
                  onSelect: () => setRenaming(true),
                }]
              : []),
            ...(onTogglePin
              ? [{
                  key: 'pin',
                  label: pinned ? t('contacts.unpinGroup') : t('contacts.pinGroup'),
                  icon: pinned ? <PinOff size={14} /> : <Pin size={14} />,
                  onSelect: onTogglePin,
                }]
              : []),
            ...(onDelete
              ? [{
                  key: 'delete',
                  label: t('contacts.deleteGroup'),
                  icon: <Trash2 size={14} />,
                  danger: true,
                  divider: true,
                  onSelect: () => setConfirmDelete(true),
                }]
              : []),
          ]}
        />
      )}

      {/* 改群名走 title（落库、全局可见），不是 remark（只在本机）。
          RemarkDialog 的「备注只在本机生效」文案对群名是假的，故传自定义 hint。 */}
      <RemarkDialog
        open={renaming}
        name={title}
        value={session.title ?? ''}
        title={t('contacts.renameGroupTitle')}
        hint={t('contacts.renameGroupHint')}
        inputLabel={t('contacts.renameGroup')}
        onCancel={() => setRenaming(false)}
        onSave={next => {
          onRename?.(next);
          setRenaming(false);
        }}
      />

      <ConfirmDialog
        open={confirmDelete}
        title={t('contacts.deleteGroupTitle')}
        confirmText={t('contacts.deleteGroup')}
        danger
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => {
          setConfirmDelete(false);
          onDelete?.();
        }}
      >
        <p>{t('contacts.deleteGroupConfirm', { title })}</p>
        <p className="mt-1.5" style={{ color: 'var(--td-text-color-placeholder)' }}>
          {t('contacts.deleteGroupHint')}
        </p>
      </ConfirmDialog>
    </>
  );
}
