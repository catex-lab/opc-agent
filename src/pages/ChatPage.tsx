import { useState, useRef, useLayoutEffect, useCallback, useMemo, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { MessagePlugin } from 'tdesign-react';
import { v4 as uuidv4 } from 'uuid';
/*
 * 注意：chat 组件库的样式**不在这里引**，统一放在 main.tsx。
 * 在这里引会让 TDesign 的 :root 变量随懒加载后注入，把首屏的品牌色盖掉。
 */
import {
  Model,
  Session,
  Message,
  PermissionMode,
  CustomAgent,
  RegisteredAgent,
  OrchestrationMode,
  AgentModelSource,
  CliConfiguredModel,
} from '../types';
import type { CapabilityBlock } from '../../shared/blocks';
import { formatQuotesForModel } from '../../shared/quote';
import { QUOTE_MAX_COUNT } from '../../shared/quote';
import { clearQuoteHighlight, locateQuoteMessage } from '../lib/quoteLocate';
import { NewChatView } from '../components/NewChatView';
import { SCENARIOS, getScenario, enforcementGap, isModeGap, supportLimitation } from '../scenarios';
import { DEFAULT_IMAGE_MODEL, DEFAULT_IMAGE_SIZE } from '../imageOptions';
import { ChatMessages } from '../components/ChatMessages';
import { ChatComposer } from '../components/composer/ChatComposer';
import {
  COMPOSER_QUOTE_EVENT,
  type ComposerQuote,
  type ComposerQuoteEventDetail,
} from '../components/composer/composerModel';
import { GroupChatHeader } from '../components/GroupChatHeader';
import { GroupStageStrip } from '../components/GroupStageStrip';
import { GroupMemberPanel } from '../components/GroupMemberPanel';
import { GroupSettingsPanel } from '../components/GroupSettingsPanel';
import { GroupOrchestrationDialog } from '../components/GroupOrchestrationDialog';
import { GroupTaskPanel } from '../components/GroupTaskPanel';
import { useGroupTasks } from '../hooks/useGroupTasks';
import { useGroupReview } from '../hooks/useGroupReview';
import { GroupReviewPanel } from '../components/GroupReviewPanel';
import { useOrchestrationCheckpoints } from '../hooks/useOrchestrationCheckpoints';
import { OrchestrationCheckpointPanel } from '../components/OrchestrationCheckpointPanel';
import { AgentDetailModal } from '../components/AgentDetailModal';
import { WorkflowDialog } from '../components/WorkflowDialog';
import { PlanConfirmDialog } from '../components/PlanConfirmDialog';
import { DanglingNotice } from '../components/DanglingNotice';
import { BackgroundRunsCapsule } from '../components/BackgroundTasksPill';
import { notifyRunsChanged, type BackgroundTask } from '../hooks/useBackgroundTasks';
import { ResumeNotice } from '../components/ResumeNotice';
import { useGroupChat } from '../hooks/useGroupChat';
import { useGroupOrchestration } from '../hooks/useGroupOrchestration';
import type { DanglingConfirmInfo } from '../hooks/useChat';
// A115：群头像（群设置里换的，存在 sessionFlags）
import { useGroupAvatar, useGroupAvatarImage } from '../sessionFlags';
import { useTranslation, type MessageKey } from '../i18n';
import { bootPref } from '../prefs';
import { api } from '../api';

/** 权限模式词在提示里也要跟着界面语言走；判定仍用 `PermissionMode` 原值 */
const PERMISSION_MODE_TEXT: Record<PermissionMode, MessageKey> = {
  'default': 'chat.permission.default',
  'acceptEdits': 'chat.permission.acceptEdits',
  'plan': 'chat.permission.plan',
  'bypassPermissions': 'chat.permission.bypass',
};

interface ChatPageProps {
  currentSession: Session | undefined;
  /** C4：群设置里的工作区徽标改目录用；单聊头部走 App 自己的那条链 */
  onGroupWorkspaceChange?: (cwd: string) => void;
  models: Model[];
  /**
   * 模型清单的来源与可切换性（A151）。不传按「可选」处理 ——
   * 只有 zcode 那条只读清单会传 `selectable: false`。
   */
  modelSource?: AgentModelSource;
  /**
   * 「本机 CLI 配置里写过的模型名」（自动发现并可选）。
   * 由 App 按 agentIds 过滤后透传，继续交给 ChatComposer → ModelSelectPopup
   * 单独成一组、标「未验证」。不传 = 没有这一组。
   */
  configuredModels?: CliConfiguredModel[];
  /**
   * 标定一个「未验证」模型（A151 / P2）。
   *
   * 只有 qoder 家族会用到：官方清单里那些 CLI 没列出来的模型，点之前
   * 得先真跑一次看 CLI 认不认。不传 = 未验证也可直接选（老调用点）。
   */
  onProbeModel?: (modelId: string) => Promise<{ ok: boolean; message?: string }>;
  selectedModel: string;
  agents: CustomAgent[];
  /** 当前会话绑定的 Agent（用于消息流里的官方头像） */
  currentAgent?: RegisteredAgent;
  /** 按 id 反查注册表条目；群聊消息流里每个气泡各查自己的作者 */
  getAgent: (id: string) => RegisteredAgent | undefined;
  /**
   * 注册表里的全部 Agent。
   *
   * 群成员栏的「邀请成员」要用它算出「谁还没进群」—— 只有 members 的话
   * 面板就只能删人、永远加不回来。
   */
  allAgents: RegisteredAgent[];
  /** 当前会话 id（群聊 hook 需要） */
  currentSessionId: string | null;
  /**
   * 二期⑤：建群勾了「直接进编排」时的开门信号。
   *
   * App 在建群后递增一次，这里看到变化就打开编排弹窗。用计数器而不是布尔，
   * 连续建两个群都要弹 —— 布尔置回 false 的时序会吞掉第二次。
   */
  orchestrationAutoOpen?: number;
  /**
   * 这个会话的消息是否已经拉过一轮。
   *
   * 用来区分「真的没有消息」和「消息还在路上」—— 前者该显示新建对话页，
   * 后者只能显示骨架。判错的代价是一整屏闪烁（见下方 showNewChatView）。
   */
  messagesLoaded: boolean;
  /** 还有更早的消息未加载（消息分页） */
  hasMoreMessages?: boolean;
  /** 向上翻页：加载更早一页消息 */
  onLoadOlderMessages?: () => void | Promise<unknown>;
  /** 追加/合并一条群聊消息 */
  upsertGroupMessage: (sessionId: string, message: Message) => void;
  isLoading: boolean;
  inputValue: string;
  permissionMode: PermissionMode;
  onSendMessage: (
    message: string,
    newChatOptions?: NewChatOptions,
    onNavigate?: (path: string) => void,
    regen?: { replaceMessageId: string },
    resumeChoice?: 'continue' | 'fresh' | 'skip',
    steer?: { kind: 'steering' | 'correction'; steeringMessageId?: string; replaceRunId?: string }
  ) => void;
  /** M3：正在跑的那一轮的 runId（纠偏要带回服务端作废旧轮） */
  getActiveRunId?: (sessionId: string) => string | undefined;
  onStop: () => void;
  onInputChange: (value: string) => void;
  onModelChange: (modelId: string) => void;
  onPermissionModeChange: (mode: PermissionMode) => void;
  /** 群聊：改编排模式（本地 + PATCH 后端） */
  onOrchestrationChange: (mode: OrchestrationMode) => void;
  /** 群聊：改成员（本地 + PATCH 后端） */
  onMembersChange: (agentIds: string[]) => void;
  /** 群聊：改群名（本地 + PATCH 后端；本地空壳群只改内存） */
  onRenameGroup: (title: string) => void;
  /** 群设置：置顶 / 取消置顶 */
  onTogglePin: (pinned: boolean) => void;
  /**
   * A62：改某个会话的思考强度档位（本地 + PATCH 后端）。
   * 两个参数而不是一个：ChatPage 同时管着新对话与既有会话，
   * 调它的人要能说清「改哪个会话」。
   * 不传 = 输入框那颗下拉不渲染（调用方还没接上落库）。
   */
  onReasoningEffortChange?: (sessionId: string, value: string) => void;
  /** 群设置：清空聊天记录，返回删除条数（-1 = 失败） */
  onClearMessages: (sessionId: string) => Promise<number>;
  onDelete: () => void;
  /** A33：重新生成这条回复（一对一；群聊不传，按钮随之隐藏） */
  onRegenerate?: (message: Message) => void;
  /** A33：从这条消息处分支出一个新会话（同上，群聊不传） */
  onBranch?: (message: Message) => void;
  /**
   * C4：检查点「回到这一步」。文件恢复到快照态 + 分支新会话并跳过去。
   * 群聊不传（回滚动的是会话绑定的工作目录，群聊语义说不清）。
   */
  onCheckpointRollback?: (block: CapabilityBlock) => void;
  /**
   * A119：给「还没发过消息的空壳会话」换 Agent。
   *
   * 为什么需要它：内容区只在 `currentSession` 存在时才渲染 ChatPage，
   * 而空会话整页渲染的就是 NewChatView —— 所以「通讯录点发消息」这类
   * 入口会**先建一条绑好 Agent 的空壳会话**再跳进来。此时新建页里那张
   * Agent 卡片若只改自己的本地 state，点下去什么都不会发生（真正决定
   * 用哪个 Agent 的是会话的 `agentId`），是个假控件。
   *
   * 只在该会话**一条消息都没有**时才会被调用 —— 聊过一半换 Agent 语义上
   * 说不通：历史消息是前一个 Agent 的上下文。
   * 不传 = 新建页的 Agent 卡片只做展示（调用方没接落库时的降级）。
   */
  onRebindAgent?: (agentId: string) => void;
  /** 单栏（窄屏）模式下返回列表；宽屏不传 */
  onBack?: () => void;
  /**
   * 别的会话仍在跑的 run（`/api/runs/active?exclude=<当前会话>`）。
   * 与侧栏会话行同一份数据；仅当 `sidebarVisible === false` 时用于输入区胶囊。
   */
  backgroundRuns?: BackgroundTask[];
  /**
   * 左侧会话列表此刻是否可见。
   * 可见时运行态由会话行表达（运行中 · 时长），输入区上方不再重复挂胶囊；
   * 窄屏单栏、侧栏收起、独立窗口等看不见侧栏的场景传 false，胶囊才出现。
   * 缺省 true（保守：不重复显示）。
   */
  sidebarVisible?: boolean;
  /**
   * A207 补充：待确认的「上一轮指令未完成」。
   *
   * 卡片长在消息流里（不是模态弹窗），用户能边看上下文边答；
   * 数据由 useChat 的 409 分支产出，答复经 onResolveResume 原样重发。
   */
  resumeConfirm?: DanglingConfirmInfo | null;
  onResolveResume?: (choice: 'continue' | 'fresh' | 'skip' | 'cancel') => void;
}

interface NewChatOptions {
  /** 仅新建会话时使用；既有会话传 `{ imageSize }` 即可（见 useChat 的注释） */
  agentId?: string;
  cwd?: string;
  /** 新建单聊是否隔离工作树：`false` = 明确不隔离；不传 = 后端按目录判定（Git 仓库才隔离） */
  worktree?: boolean;
  /** A62：新会话的思考强度档位（`''` = 用 CLI 默认） */
  reasoningEffort?: string;
  permissionMode?: PermissionMode;
  /** P4：场景模板 id / 会话级 systemPrompt（可选，由场景入口预置） */
  scenarioId?: string;
  systemPrompt?: string;
  /** P4-4：生图尺寸 / 模型（仅生图场景生效） */
  imageSize?: string;
  imageModel?: string;
  /** B3：结构化附件（服务端按端口能力决定是否内联成原生图片块） */
  attachments?: Array<{ name?: string; path: string; mime?: string }>;
  /** 真引用（多次引用 2026-12-31）：与正文分离的结构化引用列表，落库在 messages.quotes */
  quotes?: ComposerQuote[];
}

/**
 * 流式跟随的滞回阈值（px）。距底超过 48px 认定「用户主动上滑」，停止跟随；
 * 回到 8px 以内才恢复。两个值必须留出间隔：只用一个阈值时，滚动条在
 * 边界附近抖 1px 就会反复切换跟随状态。
 */
const SCROLL_UNSTICK_GAP = 48;
const SCROLL_RESTICK_GAP = 8;

export function ChatPage({
  currentSession,
  onGroupWorkspaceChange,
  models,
  modelSource,
  configuredModels,
  onProbeModel,
  selectedModel,
  agents,
  currentAgent,
  getAgent,
  allAgents,
  currentSessionId,
  orchestrationAutoOpen,
  messagesLoaded,
  hasMoreMessages,
  onLoadOlderMessages,
  upsertGroupMessage,
  isLoading,
  inputValue,
  permissionMode,
  onSendMessage,
  getActiveRunId,
  onStop,
  onInputChange,
  onModelChange,
  onPermissionModeChange,
  onOrchestrationChange,
  onMembersChange,
  onRenameGroup,
  onTogglePin,
  onReasoningEffortChange,
  onClearMessages,
  onDelete,
  onRegenerate,
  onBranch,
  onCheckpointRollback,
  onRebindAgent,
  onBack,
  backgroundRuns = [],
  sidebarVisible = true,
  resumeConfirm,
  onResolveResume,
}: ChatPageProps) {
  const navigate = useNavigate();
  const { t } = useTranslation();
  /** 停止某个后台会话当前这一轮：走现成的 run 停止接口，成功后立即广播重拉 */
  const stopBackgroundRun = useCallback((runId: string) => {
    void api
      .post(`/api/runs/${runId}/stop`)
      .then(() => notifyRunsChanged())
      .catch(() => undefined);
  }, []);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  /**
   * 流式跟随状态（A1）。
   *
   * 用 ref 而不是 state 存「是否贴底」：`scroll` 事件里每帧都要读它，
   * 放进 state 会让滚动本身触发重渲染。只有「回到最新」按钮的显隐需要
   * 参与渲染，所以只有它用 state。
   *
   * ⚠️ `scroll` 回调只**判断**、不写 `scrollTop`。程序化贴底写在
   *    ResizeObserver 里；如果滚动回调也写，就会和用户自己的滚动互相
   *    推回去，形成自激振荡。
   */
  const stickToBottomRef = useRef(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  /**
   * 2026-11-21 对齐 ZCode：回合进行中在右下角**悬浮进度 chips**
   * （执行中 x · 完成 y）—— 从最后一条助手消息的工具块实时统计，
   * 指令发出即出现（有步骤后），回合结束随 isStreaming 消失。
   */
  const turnChips = useMemo(() => {
    if (!currentSession) return { running: 0, done: 0, total: 0 };
    const last = currentSession.messages[currentSession.messages.length - 1];
    // 块的两种形态：会话内是数组，落库后是 JSON 字符串（与 ChatMessages 的
    // toBlocks 同一容错，这里只数工具块的状态，不需要完整解析）
    const raw = (last as unknown as { blocks?: unknown } | undefined)?.blocks;
    let blocks: Array<{ type?: string; status?: string }> = [];
    if (Array.isArray(raw)) blocks = raw as Array<{ type?: string; status?: string }>;
    else if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) blocks = parsed;
      } catch {
        /* 半截 JSON（流式中）就当没有 */
      }
    }
    const tools = blocks.filter(b => b?.type === 'tool');
    const running = tools.filter(b => b?.status === 'running' || b?.status === 'pending').length;
    return { running, done: tools.length - running, total: tools.length };
  }, [currentSession]);

  /**
   * 2026-12-08：单聊不再有右侧「过程」面板 —— 过程就渲染在消息流里
   * （`ExecutionTrace`），右侧再抄一份时间轴只是同一件事说两遍。
   * 这里剩下的唯一消费者是底部「执行中 · 步骤」胶囊。
   */
  const panelBlocks = useMemo(() => {
    if (!currentSession || currentSession.kind === 'group') return [];
    const msgs = currentSession.messages ?? [];
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i];
      if (m?.role === 'assistant' && m.blocks && m.blocks.length > 0) return m.blocks;
    }
    return [];
  }, [currentSession]);
  /**
   * C4 期三：群聊任务看板是否展开。它占据右栏、与成员栏互斥（同一块位置
   * 只放一个），所以默认**收起** —— 群聊进来先看成员，需要看板再点头部「任务」。
   * 单聊没有右栏面板：过程在消息流内，任务看板只属于群协作。
   */
  const [tasksOpen, setTasksOpen] = useState(false);
  const panelStreaming = useMemo(() => {
    if (!currentSession) return false;
    const msgs = currentSession.messages ?? [];
    return !!msgs[msgs.length - 1]?.isStreaming;
  }, [currentSession]);
  /**
   * 2026-11-22 窄屏兜底：运行中用户翻到别处时，底部胶囊显示「执行中 · 步骤」。
   * 取当前回合最后一个 running 的工具（命令优先，其次工具名）。
   */
  const runningStepLabel = useMemo(() => {
    for (let i = panelBlocks.length - 1; i >= 0; i -= 1) {
      const b = panelBlocks[i];
      if (b?.type !== 'tool') continue;
      if (b.status !== 'running' && b.status !== 'pending') continue;
      const input = (b.input ?? {}) as Record<string, unknown>;
      const cmd = typeof input.command === 'string' ? input.command.split('\n')[0] : '';
      return cmd || b.name || '';
    }
    return '';
  }, [panelBlocks]);
  /**
   * 输入区现在是**布局内的实底底栏**（2026-12-02），不再盖在正文上。
   * 但 autosize / 附件行 / 群成员 chip 换行都会改变它的高度：右下角的
   * 回合进度 chips 要贴在底栏上沿，滚动容器高度变化后也要重新贴底，
   * 所以仍然用 ResizeObserver 实测，不能写死。
   */
  const [inputHeight, setInputHeight] = useState(0);
  const inputWrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = inputWrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setInputHeight(el.offsetHeight));
    ro.observe(el);
    setInputHeight(el.offsetHeight);
    return () => ro.disconnect();
  }, []);
  /** 当前观察的内容根节点（`[data-msg-list]`），切视图时会被替换 */
  const observedContentRef = useRef<HTMLElement | null>(null);

  /** 硬贴底：不走 smooth。流式期间每帧都在移动目标，平滑动画永远追不上。 */
  const pinToLatest = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, []);

  const lastScrollHeightRef = useRef(0);
  /**
   * 消息分页：向上翻页的滚动锚点。
   * prepend 更早消息会让内容整体变高，浏览器保持 scrollTop 不变 → 视口跳到
   * 更早的位置。记住翻页前的 scrollHeight/scrollTop 与首条消息 id，等 React
   * 提交后按差值补回 scrollTop，用户看到的还是原来那一屏。
   */
  const olderAnchorRef = useRef<{ firstId: string | null; prevScrollHeight: number; prevScrollTop: number } | null>(null);
  const loadingOlderRef = useRef(false);
  const handleScrollFollow = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const gap = container.scrollHeight - container.scrollTop - container.clientHeight;
    // 输入底栏变高时滚动容器被 flex 挤压，scrollHeight 跟着变；
    // 这时的 gap 不是「用户上滑」，不能把贴底状态清掉（否则补一次贴底就没了）。
    const grew = container.scrollHeight - lastScrollHeightRef.current > 8;
    lastScrollHeightRef.current = container.scrollHeight;
    if (gap > SCROLL_UNSTICK_GAP && !grew) {
      if (stickToBottomRef.current) {
        stickToBottomRef.current = false;
        setShowJumpToLatest(true);
      }
    } else if (gap <= SCROLL_RESTICK_GAP) {
      stickToBottomRef.current = true;
      // 同一个值不重复提交，滚动事件每帧都在触发
      setShowJumpToLatest(prev => (prev ? false : prev));
    }
    // 滚到接近顶部 → 拉更早一页（同会话只允许一个在途请求）
    if (
      container.scrollTop <= 80 &&
      hasMoreMessages &&
      onLoadOlderMessages &&
      !loadingOlderRef.current &&
      (currentSession?.messages.length ?? 0) > 0
    ) {
      const anchor = {
        firstId: currentSession?.messages[0]?.id ?? null,
        prevScrollHeight: container.scrollHeight,
        prevScrollTop: container.scrollTop,
      };
      olderAnchorRef.current = anchor;
      loadingOlderRef.current = true;
      Promise.resolve(onLoadOlderMessages())
        .catch(() => {})
        .finally(() => {
          loadingOlderRef.current = false;
          // 没有新消息进来（失败 / 没有更多）时锚点不会在布局 effect 里被消费，
          // 这里兜底清掉，避免下一次正常滚动被旧锚点误补偿
          window.setTimeout(() => {
            if (olderAnchorRef.current === anchor) olderAnchorRef.current = null;
          }, 0);
        });
    }
  }, [hasMoreMessages, onLoadOlderMessages, currentSession?.messages]);

  // 新对话页面状态
  const [newChatAgentId, setNewChatAgentId] = useState('default');
  const [newChatCwd, setNewChatCwd] = useState('');
  /**
   * 新对话的「隔离工作树」开关（2026-12-30）：默认勾选 —— 目录是 Git 仓库时
   * 在独立 worktree 里干活，主仓不被直接改动；取消勾选则直接改主仓工作目录。
   * 与 newChatCwd 一样只活在内存里，首条消息发出时随建会话请求带给后端。
   */
  const [newChatWorktree, setNewChatWorktree] = useState(true);
  /**
   * A62：新对话的思考强度档位。`''` = 用 CLI 自己的默认。
   *
   * 与 newChatCwd 一样只活在内存里（刷新即丢）—— 新会话还没建，
   * 没地方可存；首条消息发出时才由 useChat 一并落库。
   */
  const [newChatReasoning, setNewChatReasoning] = useState('');
  /**
   * 群设置面板是否展开。
   *
   * 状态放在这里而不是 GroupChatHeader 里：面板现在是会话区右侧的**布局栏**
   * （与成员栏同宽同起止），必须由会话区的所有者渲染，头部只剩一颗开关按钮。
   * 2026-10-20 反馈：面板要跟成员栏一样大、并且把输入框一起挤窄。
   */
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** 自主编排：配置面板比 260px 侧栏大，单独一个大弹窗承载 */
  const [orchOpen, setOrchOpen] = useState(false);
  // 二期⑤：建群勾了「直接进编排」→ App 递增计数器，这里看到变化即开门。
  // ref 必须从 0 起算、**不能用 prop 初始化**：从通讯录建群时 ChatPage 是
  // 全新挂载的，初始化值就是开门信号本身，效果会把它当成「没变化」吞掉。
  const lastAutoOpen = useRef(0);
  useEffect(() => {
    const signal = orchestrationAutoOpen ?? 0;
    if (signal !== lastAutoOpen.current) {
      lastAutoOpen.current = signal;
      if (signal > 0) setOrchOpen(true);
    }
  }, [orchestrationAutoOpen]);
  // 切会话时收起：群设置讲的是「这个群」，换了群还开着会指错对象
  useEffect(() => {
    setSettingsOpen(false);
  }, [currentSessionId]);
  // P4：选中的场景 id。选场景会预置推荐 Agent 与权限模式
  const [newChatScenarioId, setNewChatScenarioId] = useState<string | undefined>(undefined);
  // P4-4：生图选项。**跨场景保留** —— 用户在生图会话里挑了竖版，
  // 切去别的会话再回来，不该被重置回正方形。
  const [imageSize, setImageSize] = useState<string>(DEFAULT_IMAGE_SIZE);
  const [imageModel, setImageModel] = useState<string>(DEFAULT_IMAGE_MODEL);
  /**
   * 点了哪个 Agent 的头像 → 弹它的详情（P7）。
   *
   * 群聊里一条消息一个作者，一对一里作者固定是会话绑定的 Agent，
   * 两处都走这个 state + 一个 AgentDetailModal。头像本来就是「这是谁」
   * 的最强暗示，点开看详情是用户的第一直觉 —— 以前这个手势是死的。
   */
  const [detailAgentId, setDetailAgentId] = useState<string | null>(null);

  /** 选中/取消场景：预置推荐 Agent 与权限模式（用户随后仍可改） */
  const handleSelectScenario = useCallback(
    (scenarioId: string | undefined) => {
      setNewChatScenarioId(scenarioId);
      const sc = getScenario(scenarioId);
      if (sc) {
        if (sc.recommendedAgentId) setNewChatAgentId(sc.recommendedAgentId);
        onPermissionModeChange(sc.permissionMode);
      }
    },
    [onPermissionModeChange]
  );

  const isGroup = currentSession?.kind === 'group';
  const memberIds = currentSession?.agentIds ?? [];
  const orchestration = currentSession?.orchestration ?? 'dispatch';

  /**
   * 生图模式：会话已绑定生图场景，或在新对话页选中了生图场景。
   *
   * 判据用**场景**而不是 Agent：生图是独立 provider，与会话绑定的 Agent
   * 无关（场景推荐 hermes 只是因为它声明了 image 能力）。用 Agent 判断会
   * 让「在 hermes 会话里问代码问题」也走进生图通道。
   */
  const imageMode = currentSession?.scenarioId === 'image' || newChatScenarioId === 'image';

  /** 群聊成员（反查注册表拿头像/名字/在线状态） */
  const groupMembers = useMemo(
    () => memberIds.map(id => getAgent(id)).filter((a): a is RegisteredAgent => !!a),
    [memberIds, getAgent]
  );
  const onlineCount = useMemo(
    () => groupMembers.filter(m => m.status.availability === 'ready').length,
    [groupMembers]
  );

  /**
   * 评审员候选（M2 review：多评审员取最高）。
   *
   * 身份用 `agentId` 而不是槽位 id：编排每改一次槽位 id 就换一批，已经落库的
   * 分数会变成一串孤儿 id 挂在明细里；而「同一个 Agent 改主意」在服务端恰好
   * 就是「覆盖自己那个分」，语义对得上。
   */
  const reviewerOptions = useMemo(
    () => groupMembers.map(m => ({ id: m.id, name: m.name })),
    [groupMembers]
  );

  // 群聊自己的发送通道：多 Agent、按编排模式调度，与一对一的 useChat 分开
  const group = useGroupChat({
    currentSessionId: currentSession?.id ?? null,
    agentIds: memberIds,
    orchestration,
    // 本地新建的群还没落库，改名只能随首条消息一起交给后端（见 useGroupChat）
    title: currentSession?.title,
    // 工作目录同理：头部徽标选的目录在本地空壳期只在内存里，必须随消息带过去
    cwd: currentSession?.cwd,
    upsertMessage: msg => {
      if (!currentSessionId) return;
      upsertGroupMessage(currentSessionId, msg);
    },
    onOrchestrationSync: mode => onOrchestrationChange(mode),
  });

  /**
   * 二期：自定义编排配置。**必须由页面持有**而不是弹窗自己取 ——
   * 头部要在弹窗关着的时候就知道「这个群配过编排」，否则模式下拉会继续
   * 显示一个本轮不生效的值。弹窗通过 `orch` prop 复用同一份状态。
   */
  const orch = useGroupOrchestration(isGroup ? currentSessionId : null);

  /** 群任务快照（期三）：只读，随一轮结束刷新（编排收尾会落 pending_review） */
  const groupTasks = useGroupTasks(isGroup ? currentSessionId : null, group.isLoading);

  /** 待审查变更（期四）：采纳/保留/丢弃，决策结果落一条 note 回群聊 */
  const groupReview = useGroupReview(isGroup ? currentSessionId : null, group.isLoading);

  /** ⑦b：编排回滚点。每棒一个点，一轮结束自动重拉 */
  const groupCheckpoints = useOrchestrationCheckpoints(
    isGroup ? currentSessionId : null,
    group.isLoading
  );

  /**
   * 期四：把「采纳/保留/丢弃」的结果落成一条群 note。
   *
   * 为什么落消息而不只弹 toast：采纳会改主工作区，是事后要能追溯的动作；
   * 只弹一个 3 秒消失的提示，用户关掉面板就再也找不到「谁被合并了」。
   * 形态与 useGroupChat 的 group_note 分支保持一致（note 标记 + note 块），
   * 渲染层不必为它单开一条分支。
   */
  const pushGroupNote = useCallback(
    (text: string) => {
      if (!currentSessionId || !text) return;
      upsertGroupMessage(currentSessionId, {
        id: uuidv4(),
        role: 'assistant',
        content: text,
        timestamp: new Date(),
        note: true,
        blocks: [{ id: uuidv4(), type: 'note', text, level: 'info' }],
      });
    },
    [currentSessionId, upsertGroupMessage]
  );

  /** A41：动态工作流弹窗（只对群聊开放 —— 单聊没有「编排」可言） */
  const [workflowOpen, setWorkflowOpen] = useState(false);
  const openWorkflow = useCallback(() => {
    if (!isGroup) {
      MessagePlugin.info(t('chat.workflowGroupOnly'));
      return;
    }
    setWorkflowOpen(true);
  }, [isGroup, t]);

  /** C4 期二：计划确认卡。先看清分工再执行，取消不发请求。 */
  const [planOpen, setPlanOpen] = useState(false);
  const openPlan = useCallback(() => {
    if (!isGroup) {
      MessagePlugin.info(t('chat.workflowGroupOnly'));
      return;
    }
    setPlanOpen(true);
  }, [isGroup, t]);

  /**
   * 打开会话时「直接落在最后一条」，之后新消息才做平滑滚动。
   *
   * ## 为什么原来会「从第一条划到最后一条」
   *
   * 之前只有一句 `scrollIntoView({ behavior: 'smooth' })`，挂在
   * `currentSession.messages` 上。切会话时消息是异步取回来的：
   *   ① 先渲染 0 条（容器滚动位置 = 0，也就是顶部）；
   *   ② 消息到了 → 依赖变化 → 触发**平滑**滚动 → 用户看到一条长动画
   *      从第一条一路滑到最后一条。
   * 会话越长，这段动画越久，观感上像「页面自己在翻页」。
   *
   * ## 现在的判据
   *
   * 一个 ref 记住「上一次渲染的会话 id」，id 一变就置 `pendingJump`：
   * 等消息真的到了（`length > 0`）用 `behavior: 'auto'` **一次跳到底**，
   * 然后清掉标记。之后同一会话里的新消息才走 smooth —— 那时用户已经在
   * 底部附近，平滑滚动是「跟着新内容走」，不是「重新翻一遍聊天记录」。
   *
   * ⚠️ A24 修：这两个 ref 的复位原先写在 `useEffect` 里，而滚动本身在
   *    `useLayoutEffect` 里 —— **布局 effect 先跑，此时标记还是上一个会话
   *    留下的 false**，于是切到一个「消息已在缓存里」的会话时走的是 smooth
   *    分支：整段历史从第一条平滑滚到最后一条，正是原话里的「页面跳动」。
   *    现在把 id 比对放进同一个布局 effect，切会话的那一帧必定是硬跳。
   *
   * 空会话（新群 / 新对话）不会卡住：`length === 0` 时直接 return，
   * 标记留到首条消息进来时才消费。
   */
  const lastSessionIdRef = useRef<string | undefined>(undefined);
  const pendingJumpRef = useRef(true);

  /**
   * 知识库来源卡的「回到原对话」会带 `#msg-<messageId>`。
   * 只按主键定位，不把来源卡的脱敏正文塞回消息流。
   */
  const jumpToHashTarget = useCallback((): boolean => {
    const hash = window.location.hash;
    if (!hash.startsWith('#msg-')) return false;
    const messageId = hash.slice('#msg-'.length);
    if (!messageId) return false;
    const target = document.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(messageId)}"]`
    );
    if (!target) return false;
    target.scrollIntoView({ behavior: 'auto', block: 'center' });
    return true;
  }, []);

  /**
   * ⚠️ 必须是 `useLayoutEffect`，不能是 `useEffect`。
   *
   * 消息是**异步**取回来的：`useEffect` 在浏览器绘制之后才跑，所以用户
   * 会先看到一帧「消息停在顶部」，再被拽到底部 —— 会话越长这一帧越明显，
   * 观感就是「打开聊天记录时闪了一下」。`useLayoutEffect` 在绘制前把
   * 滚动位置定好，这一帧根本不存在。
   *
   * `inputHeight` 也必须在依赖里：输入底栏变高时滚动容器被 flex 挤压，
   * 而 `[data-msg-list]` 本身高度没变 —— 只观察内容的 ResizeObserver
   * 不会触发，底部就留下一条空档。输入高度写回后这里再贴一次。
   */
  useLayoutEffect(() => {
    const sessionId = currentSession?.id;
    // 切会话：标记必须在**同一次布局 effect 里**置位，不能等 passive effect
    if (lastSessionIdRef.current !== sessionId) {
      lastSessionIdRef.current = sessionId;
      pendingJumpRef.current = true;
      // 新会话必定落在底部，「跟随」状态跟着复位（否则上一个会话里
      // 上滑留下的 false 会让新会话永远不跟）
      stickToBottomRef.current = true;
      setShowJumpToLatest(false);
      olderAnchorRef.current = null;
    }

    const el = messagesEndRef.current;
    const container = scrollContainerRef.current;
    if (!el || !container) return;

    // 向上翻页刚 prepend 了更早消息：按高度差补回 scrollTop，保持视口不动
    const olderAnchor = olderAnchorRef.current;
    if (olderAnchor) {
      const firstId = currentSession?.messages[0]?.id ?? null;
      if (firstId !== olderAnchor.firstId) {
        olderAnchorRef.current = null;
        container.scrollTop =
          olderAnchor.prevScrollTop + (container.scrollHeight - olderAnchor.prevScrollHeight);
        return;
      }
    }

    // 注意：消息容器带 24px 底部内边距（p-6），`scrollIntoView(block:end)`
    // 对齐的是「零高度锚点的底部」，会停在 padding 之上，留下约 23px 空档，
    // 看着没贴底。所以直接拉 scrollTop 到 scrollHeight，确保真正贴底。
    const snapToBottom = () => {
      container.scrollTop = container.scrollHeight;
    };

    // 知识库回跳优先于「落到底部」：先渲染出的消息里已经有目标锚点时直接定位
    if ((currentSession?.messages.length ?? 0) > 0 && jumpToHashTarget()) {
      pendingJumpRef.current = false;
      return;
    }

    if (pendingJumpRef.current) {
      if ((currentSession?.messages.length ?? 0) === 0) return;
      pendingJumpRef.current = false;
      snapToBottom();
      // 图片 / 代码块 / markdown 的高度是**渲染后**才确定的，
      // 首帧跳到底可能还差一截。下一帧再补一次，用户看不到中间过程。
      requestAnimationFrame(snapToBottom);
      return;
    }

    /**
     * A1：流式跟随不再用 `scrollIntoView({ behavior: 'smooth' })`。
     *
     * 流式期间每次消息提交（约一帧一次）都会重跑这个 effect，而 smooth
     * 动画的每段都被下一个目标打断 —— 画面表现为内容在底部附近持续抖动，
     * 且用户手动上滑会被强行拽回。现在只有「贴底」状态才写一次 scrollTop，
     * 上滑后彻底放手。
     *
     * 高度变化本身由下面的 ResizeObserver 兜（平滑揭示、轨迹折叠、图片
     * 渲染都发生在消息数组不变的时候）。
     */
    if (stickToBottomRef.current) snapToBottom();
  }, [currentSession?.id, currentSession?.messages, jumpToHashTarget, inputHeight]);

  /**
   * A1：内容高度变化时贴底。
   *
   * 为什么必须单独观察高度：正文的匀速揭示按 32ms 增长、轨迹折叠是 200ms
   * 动画、图片/代码块是渲染后才定高 —— 这些都不改 `messages` 数组，上面
   * 那个布局 effect 不会被触发。只靠消息数组，用户看到的是「文字自己往上
   * 顶一截，等下一次 token 才被拽回来」。
   *
   * 观察目标是消息列表根节点（`data-msg-list`，高度 = 内容高度），不是滚动
   * 容器（它高度恒定，永远不触发）。切换新对话/加载骨架时根节点会被替换，
   * 用 MutationObserver 重新挂一次，比把 ref 一路透传下去改动面小。
   */
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    let ro: ResizeObserver | null = null;
    const attach = () => {
      const content = container.querySelector<HTMLElement>('[data-msg-list]');
      if (!content || content === observedContentRef.current) return;
      observedContentRef.current = content;
      ro?.disconnect();
      ro = new ResizeObserver(() => {
        // 只在用户仍处于底部时贴；否则阅读中的位置会被强行拽走
        if (stickToBottomRef.current) container.scrollTop = container.scrollHeight;
      });
      ro.observe(content);
    };

    attach();
    const mo = new MutationObserver(attach);
    mo.observe(container, { childList: true });
    return () => {
      ro?.disconnect();
      mo.disconnect();
      observedContentRef.current = null;
    };
  }, []);

  // 同一个会话里点「回到原对话」只会改 hash，不会重挂载页面；补一个监听。
  useEffect(() => {
    const onHashChange = () => {
      jumpToHashTarget();
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [jumpToHashTarget]);

  // 处理发送消息
  const handleSend = useCallback((
    message: string,
    attachmentRefs?: import('../components/composer/composerModel').ComposerAttachmentRef[],
    quotesForSend?: ComposerQuote[]
  ) => {
    /* B3：结构化附件只对「声明了 image 能力的端口」有意义，服务端会自己判能力；
       这里只负责把清单带出去。老服务端忽略这个字段，附件路径仍在 message 正文里。 */
    const withAttachments = attachmentRefs?.length ? { attachments: attachmentRefs } : {};
    /* 真引用（多次引用 2026-12-31）：quotes 数组为权威字段；quote 保留首条，
       老服务端 / 旧闸门还能读到单条引用。正文干净，引用只在模型输入时拼框架。 */
    const withQuote = quotesForSend?.length
      ? { quotes: quotesForSend, quote: quotesForSend[0] }
      : {};
    /* 新建对话页 = 没有会话，或当前会话是空会话（本地空壳 / 清空后的会话）。
       后者是真实入口（A119：先建空壳会话才能进 NewChatView）—— 旧代码只判
       `!currentSession`，导致新对话页选的目录 / 场景 / 思考强度 / 隔离开关
       在真实流程里根本没随首条消息发出去。 */
    const isNewChatSend =
      !currentSession ||
      (messagesLoaded && currentSession.messages.length === 0 && !isGroup);
    if (isNewChatSend) {
      // 新对话
      const agentForNew =
        (currentSession && currentSession.messages.length === 0 ? currentSession.agentId : undefined) ??
        newChatAgentId;
      onSendMessage(message, {
        agentId: agentForNew,
        cwd: newChatCwd,
        /* 隔离工作树开关：勾选（默认）= 交给后端按目录判定（Git 仓库就隔离，
           非 Git 目录自动跳过）；取消勾选 = 明确发 false 不隔离。
           勾选时不发 worktree 键，避免把「非 Git 目录」变成 400 硬失败。 */
        worktree: newChatWorktree ? undefined : false,
        // A62：新会话的档位。模型没有档位表时这里是 ''，等价于不设置
        reasoningEffort: newChatReasoning,
        permissionMode: permissionMode,
        // P4：把场景注入的 systemPrompt 一并带出，落库并优先于 Agent 自带
        scenarioId: newChatScenarioId,
        systemPrompt: getScenario(newChatScenarioId)?.systemPrompt,
        // P4-4：生图选项（非生图场景会被后端忽略）
        imageSize,
        imageModel,
        ...withAttachments,
        ...withQuote,
      }, (path) => {
        // 重置新对话选项
        setNewChatAgentId('default');
        setNewChatCwd('');
        setNewChatWorktree(true);
        setNewChatReasoning('');
        setNewChatScenarioId(undefined);
        navigate(path);
      });
    } else if (isGroup) {
      // 群聊走自己的编排端点。
      //
      // ⚠️ 必须自己清空输入框。一对一路径靠 useChat 里的 setInputValue('')
      //    收尾，而群聊根本不经过 useChat —— 早先漏了这一步，指令发出去
      //    还留在输入框里，用户以为没发成功，再按一次回车就发了两遍。
      //    先清空再发：发送是异步的，等它返回再清会让输入框在整段流式
      //    期间一直挂着旧文本。
      onInputChange('');
      /* B8：附件清单跟着走。正文里那行 `[附件]\n- path` 不变，
         这份结构化清单让声明了图片能力的成员真收到图片块。 */
      // 群聊端点暂无结构化 quotes 列：带引用时拼进正文（多条各成一个 [引用] 块），
      // 避免静默丢掉用户的引用
      void group.sendGroupMessage(formatQuotesForModel(quotesForSend ?? [], message), attachmentRefs);
    } else if (imageMode) {
      // 既有生图会话：只需带尺寸/模型，其余由会话自身决定
      onSendMessage(message, { imageSize, imageModel, ...withQuote });
    } else {
      onSendMessage(message, { ...withAttachments, ...withQuote });
    }
  }, [
    currentSession,
    isGroup,
    messagesLoaded,
    imageMode,
    imageSize,
    imageModel,
    newChatAgentId,
    newChatCwd,
    newChatWorktree,
    newChatReasoning,
    newChatScenarioId,
    permissionMode,
    onSendMessage,
    onInputChange,
    group.sendGroupMessage,
    navigate,
  ]);

  /**
   * 引用（A34 → Phase 2 → 多次引用 2026-12-31）：不再往正文塞一整段 `> ` 文本。
   * 引用是一组有序胶囊：消息选区 / Diff 行级批注等来源都追加到末尾；同一条
   * （messageId/source + 归一化原文）重复引用不重复添加，最多 QUOTE_MAX_COUNT 条。
   * 发送时走结构化 quotes 字段，正文干净。
   */
  const [quotes, setQuotes] = useState<ComposerQuote[]>([]);
  /** 当前处于定位激活态的引用下标；null = 没有激活（高亮是单例） */
  const [activeQuoteIndex, setActiveQuoteIndex] = useState<number | null>(null);
  /** 2026-12-31：高亮状态由 quoteLocate 单一出口维护 */
  const clearQuoteHit = clearQuoteHighlight;
  /** 回调里读当前列表用；引用的增删改都以它为同步真值源（快速连续追加不丢） */
  const quotesRef = useRef<ComposerQuote[]>([]);
  /** state 与 ref 同步写入：事件驱动的连续引用（Diff 批注连点）不会互相踩 */
  const applyQuotes = useCallback((next: ComposerQuote[]) => {
    quotesRef.current = next;
    setQuotes(next);
  }, []);
  /** Phase 3：发送快捷键。设置页改动后发自定义事件，本会话立即生效 */
  const [sendShortcut, setSendShortcut] = useState<'enter' | 'mod-enter'>(
    () => bootPref('sendShortcut') ?? 'enter'
  );
  useEffect(() => {
    const onChange = (e: Event) =>
      setSendShortcut((e as CustomEvent<'enter' | 'mod-enter'>).detail);
    window.addEventListener('opc:send-shortcut-change', onChange);
    return () => window.removeEventListener('opc:send-shortcut-change', onChange);
  }, []);
  /** ↑ 历史回填只认本会话真实发过的 user 指令，不拿模型回答冒充 */
  const historyCommands = useMemo(
    () =>
      (currentSession?.messages ?? [])
        .filter(m => m.role === 'user')
        .map(m => m.content)
        .filter((s): s is string => !!s && !!s.trim())
        .slice(-20),
    [currentSession?.messages]
  );
  const handleQuote = useCallback(
    (text: string, meta?: { messageId?: string; source?: string }) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const norm = trimmed.replace(/\s+/g, ' ');
      const keyOf = (q: ComposerQuote) =>
        `${q.messageId ?? q.source ?? ''}\u0000${q.text.replace(/\s+/g, ' ')}`;
      const key = `${meta?.messageId ?? meta?.source ?? ''}\u0000${norm}`;
      const prev = quotesRef.current;
      const existed = prev.findIndex(q => keyOf(q) === key);
      if (existed >= 0) {
        // 重复引用：不重复添加，定位到已有那颗让用户看见它在哪
        MessagePlugin.info(t('chat.quote.duplicate'));
        clearQuoteHit();
        setActiveQuoteIndex(existed);
        const q = prev[existed];
        if (q.messageId) locateQuoteMessage(q.messageId, q.text);
        return;
      }
      if (prev.length >= QUOTE_MAX_COUNT) {
        // 上限明确提示并拒绝新增，不静默丢
        MessagePlugin.warning(t('chat.quote.max', { n: QUOTE_MAX_COUNT }));
        return;
      }
      clearQuoteHit();
      setActiveQuoteIndex(null);
      applyQuotes([...prev, { text: trimmed, messageId: meta?.messageId, source: meta?.source }]);
      requestAnimationFrame(() => {
        document.querySelector<HTMLTextAreaElement>('[data-composer-input]')?.focus();
      });
    },
    [applyQuotes, clearQuoteHit, t]
  );
  /** 逐条移除引用；高亮与激活态一并清掉 */
  const handleQuoteRemove = useCallback(
    (index: number) => {
      applyQuotes(quotesRef.current.filter((_, i) => i !== index));
      setActiveQuoteIndex(null);
      clearQuoteHit();
    },
    [applyQuotes, clearQuoteHit]
  );
  /** 点击某颗引文 → 滚到原文并精确高亮被引句（三级降级）；active=false 时取消高亮 */
  const handleQuoteLocate = useCallback((index: number, active: boolean) => {
    if (active) {
      const q = quotesRef.current[index];
      if (q?.messageId) locateQuoteMessage(q.messageId, q.text);
      setActiveQuoteIndex(index);
    } else {
      clearQuoteHighlight();
      setActiveQuoteIndex(null);
    }
  }, []);
  /** 清掉全部引用（发送 / 取消引用） */
  const handleQuoteClear = useCallback(() => {
    applyQuotes([]);
    setActiveQuoteIndex(null);
    clearQuoteHit();
  }, [applyQuotes, clearQuoteHit]);
  // 引用属于当前会话，切走不能把它带到下一条会话里
  useEffect(() => {
    applyQuotes([]);
    setActiveQuoteIndex(null);
    clearQuoteHit();
  }, [currentSessionId, applyQuotes, clearQuoteHit]);
  /**
   * 工作区 Diff 行级批注（2026-12-30）：WorkspacePanel 不在 ChatPage 组件树里，
   * 经 window 事件把「文件:行号 + 该行原文」交给这里，复用同一张引用卡。
   */
  useEffect(() => {
    const onQuoteEvent = (e: Event) => {
      const detail = (e as CustomEvent<ComposerQuoteEventDetail>).detail;
      if (!detail?.text) return;
      handleQuote(detail.text, { messageId: detail.messageId, source: detail.source });
    };
    window.addEventListener(COMPOSER_QUOTE_EVENT, onQuoteEvent);
    return () => window.removeEventListener(COMPOSER_QUOTE_EVENT, onQuoteEvent);
  }, [handleQuote]);

  /**
   * 编辑用户消息（A49）：把这条消息的内容**填回输入框**，并把焦点送进去。
   *
   * 语义边界（不冒充「就地改并重跑」）：原消息留在历史里，改完按回车是
   * 一条新消息。真正的「改原文 + 重跑」需要后端截断会话再重放，属于另一
   * 件事 —— 这里不假装有。
   *
   * 输入区现在是 light DOM 里的原生 `<textarea>`，直接按统一语义锚点聚焦即可；
   * 不再需要递归穿透两层 shadow，也不会误命中隐藏的文件输入框。
   */
  const handleEditMessage = useCallback(
    (message: Message) => {
      onInputChange(message.content ?? '');
      // 等这一帧渲染完再聚焦，否则 focus 会被随后的 value 更新打断
      requestAnimationFrame(() => {
        const textarea = document.querySelector<HTMLTextAreaElement>('[data-composer-input]');
        if (!textarea) return;
        textarea.focus();
        // 光标落到末尾：接着改比从头改更常见
        const end = textarea.value.length;
        textarea.setSelectionRange(end, end);
      });
    },
    [onInputChange]
  );

  /**
   * 停止按钮的落点（A122）。
   *
   * 以前群聊这里给的是 `undefined`，于是下面 `handleStop ?? onStop` 把群聊的
   * 停止也接到了 1:1 的把手上 —— 而那一轮有多个 run、走的是另一条流，
   * 1:1 的把手根本不知道它们的 id，点了等于没点。停哪一轮，就必须由跑它的那个 hook 来停。
   */
  const handleStop = isGroup ? group.stopRun : onStop;
  const loading = isGroup ? group.isLoading : isLoading;

  /**
   * Phase 3 + M3：运行中排队（追加）与「立即纠偏」（纠偏）。
   *
   * 队列里存的是**已经拼装好的正文**（引用片段、附件路径都在里面），
   * 出队时直接发出去，不再回头读输入框 —— 那一刻用户很可能
   * 已经在写下一件事了。
   *
   * M3 起每条排队项还要记住 `/api/steering` 返回的消息 id：
   * 排队那一刻就落库，刷新页面后这句话仍在历史里；出队时用
   * `steeringMessageId` 复用它，不会出现「同一句话两条 user 消息」。
   *
   * 队列是会话级状态：切到别的会话必须清空，否则会把上一条会话的
   * 内容发到新会话里（和引用卡同一个坑）。
   */
  interface QueuedEntry { text: string; messageId?: string }
  const [queued, setQueued] = useState<string[]>([]);
  const queuedRef = useRef<QueuedEntry[]>([]);
  const syncQueue = useCallback((next: QueuedEntry[]) => {
    queuedRef.current = next;
    setQueued(next.map(e => e.text));
  }, []);
  const queueMessage = useCallback(
    (message: string) => {
      const sid = currentSessionId;
      if (!sid) {
        syncQueue([...queuedRef.current, { text: message }]);
        return;
      }
      // 先落库再进队列。POST 失败也不能吞掉用户的输入 —— 退回纯前端队列，
      // 出队时服务端会新建一条 user 消息（只是刷新前那句话没有落库而已）。
      void api.post('/api/steering', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, message }),
      })
        .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
        .then((r: { id?: string }) =>
          syncQueue([...queuedRef.current, { text: message, messageId: r?.id }])
        )
        .catch(() => syncQueue([...queuedRef.current, { text: message }]));
    },
    [currentSessionId, syncQueue]
  );
  const removeQueued = useCallback(
    (index: number) => syncQueue(queuedRef.current.filter((_, i) => i !== index)),
    [syncQueue]
  );
  useEffect(() => {
    queuedRef.current = [];
    setQueued([]);
  }, [currentSessionId]);

  /**
   * 纠偏只用于 1:1：群聊走的不是这条 run 链，硬套 replaceRunId 会停错人。
   * 群里点同一颗按钮时退回老发送路径（停止 + 新轮），不假装有原地重跑。
   */
  const sendSteered = useCallback(
    (message: string, steer: { kind: 'steering' | 'correction'; steeringMessageId?: string; replaceRunId?: string }) => {
      if (isGroup || !currentSession) {
        handleSendRef.current(message);
        return;
      }
      onSendMessage(message, undefined, undefined, undefined, undefined, steer);
    },
    [currentSession, isGroup, onSendMessage]
  );
  const correctionRunId = useCallback(
    () => (currentSessionId && !isGroup ? getActiveRunId?.(currentSessionId) : undefined),
    [currentSessionId, getActiveRunId, isGroup]
  );

  /** handleSend 的依赖很多、身份会变；effect 里只认最新的那一份，不把它放进依赖 */
  const handleSendRef = useRef(handleSend);
  useEffect(() => {
    handleSendRef.current = handleSend;
  }, [handleSend]);

  /**
   * Steer 之后 loading 会先落回 false、再被新的一轮顶成 true。
   * 这一跳如果被自动出队看见，就会把队里第二条也一起发出去 —— 用时间窗挡掉。
   */
  const steerGuardRef = useRef(0);
  const steerNow = useCallback(() => {
    const [head, ...rest] = queuedRef.current;
    if (!head) return;
    steerGuardRef.current = Date.now() + 2000;
    syncQueue(rest);
    handleStop();
    sendSteered(head.text, {
      kind: 'correction',
      ...(head.messageId ? { steeringMessageId: head.messageId } : {}),
      ...(correctionRunId() ? { replaceRunId: correctionRunId() } : {}),
    });
  }, [handleStop, syncQueue, sendSteered, correctionRunId]);

  /**
   * 输入区「立即发送」：不等排队、直接纠偏当前这一轮。
   * 不先落库 —— 这条由 `/api/chat` 自己以 kind='correction' 写一条 user 消息，
   * 立刻发出去没有「刷新丢失」的窗口。
   */
  const steerInputNow = useCallback(() => {
    const text = inputValue.trim();
    if (!text) return;
    steerGuardRef.current = Date.now() + 2000;
    onInputChange('');
    const runId = correctionRunId();
    sendSteered(text, {
      kind: 'correction',
      ...(runId ? { replaceRunId: runId } : {}),
    });
  }, [inputValue, onInputChange, correctionRunId, sendSteered]);

  /**
   * 用户主动按停止 / Esc：**不要**顺手把队列发出去。
   *
   * 「停止」就是「我改主意了」；停完立刻替用户发出下一条是替人做主。
   * 队列留在气泡里，等他自己决定发还是删 —— 想停完马上发走的是
   * 「停止并发送」那颗按钮，两条语义必须分开。
   */
  const stopGuardRef = useRef(0);
  const stopRun = useCallback(() => {
    stopGuardRef.current = Date.now() + 3000;
    handleStop();
  }, [handleStop]);

  /**
   * 自动出队：只认 `loading` 的 true→false 这一跳，一次只放一条。
   *
   * 不把 `queued` 写进依赖 —— 出队后 loading 还没变成 true 的那一帧里
   * 若再跑一次，整条队列会在同一帧被全发出去。
   */
  useEffect(() => {
    if (loading) return;
    if (queuedRef.current.length === 0) return;
    const now = Date.now();
    if (now < steerGuardRef.current || now < stopGuardRef.current) return;
    const [head, ...rest] = queuedRef.current;
    syncQueue(rest);
    sendSteered(head.text, {
      kind: 'steering',
      ...(head.messageId ? { steeringMessageId: head.messageId } : {}),
    });
  }, [loading, syncQueue, sendSteered]);

  /**
   * 是否显示「新建对话」页（场景卡片）。
   *
   * ## 为什么必须带 `messagesLoaded`
   *
   * 原来的判据只有 `messages.length === 0`。而打开一个已有会话时，
   * 列表里那条会话的 `messages` 一开始就是**空数组**（消息是随后 GET 回来的），
   * 于是：
   *   ① 首帧 → 判定「空会话」→ 渲染整页场景卡片；
   *   ② 消息到了 → 判定「有消息」→ 换成聊天记录。
   * 两屏内容完全不同的整页切换，就是原话里的「打开聊天记录会屏闪」。
   *
   * 现在只有**真的拉过一轮且确实为空**才算新对话；没拉过就显示骨架。
   */
  const showNewChatView =
    !currentSession ||
    (messagesLoaded && currentSession.messages.length === 0 && !isGroup);
  /** 消息还在路上：占位骨架，不做任何「换一整屏」的动作 */
  const showMessagesSkeleton = !!currentSession && !showNewChatView && !messagesLoaded;

  /**
   * A119：新建页该高亮哪个 Agent —— 空会话以**会话自身**为准。
   *
   * 背景：进入新建页的唯一路径是先建一条空壳会话（见 App 的
   * handleStartChatWith / handleNewSessionInProject），Agent 在那时就已经
   * 绑在会话上了。而 NewChatView 的选中态读的是 `newChatAgentId`
   * （默认 `'default'`）。两条来源不一致时，界面指着 default、实际发出去
   * 却用会话的 agentId —— 用户看到的是「从 A 的资料页点了发消息，结果在
   * 跟 default 聊」，而消息其实进了 A 的会话。
   *
   * 所以：会话为空 → 用会话的 agentId；没有会话时退回本地 state
   * （保留给「内容区将来改成无会话也渲染新建页」的可能）。
   * 首条消息发出后 `messages.length > 0`，这里立刻退回本地 state。
   */
  const draftAgentId =
    currentSession && currentSession.messages.length === 0 ? currentSession.agentId : undefined;
  const effectiveNewChatAgentId = draftAgentId ?? newChatAgentId;

  /**
   * A119：新建页里点 Agent 卡片。
   *
   * 本地 state 与空壳会话**两处都要改**：前者管界面高亮，后者才真正决定
   * 用谁（useChat 里 `currentAgentId = currentSession?.agentId`）。
   * 只改前者 = 假控件；只改后者 = 高亮要等一次无关重渲染才跟上。
   */
  const handleSelectNewChatAgent = useCallback(
    (agentId: string) => {
      setNewChatAgentId(agentId);
      if (currentSession && currentSession.messages.length === 0) {
        onRebindAgent?.(agentId);
      }
    },
    [currentSession, onRebindAgent]
  );

  // 指定模式下的提示：不 @ 任何人就没人会被唤醒
  const mentionHint =
    orchestration === 'mention' && groupMembers.length > 1
      ? t('chat.mentionHint')
      : undefined;

  /**
   * 会话中的实时权限缺口（P4-5：提示不再只出现在新建对话页）。
   *
   * 原来这条提示只挂在 NewChatView 上，但会话里同样能改权限模式
   * （ChatComposer 的选择器），群聊还能改成员 —— 承诺在各种入口都可能落不了地，
   * 只在新建页看得到，等于大部分时间看不到。
   *
   * 单聊取两级：
   *   ① 会话绑定场景的缺口（问答场景 + 落不了只读的 Agent）；
   *   ② 当前权限模式对会话 Agent 的缺口（实时切换后立即生效）。
   * 群聊：当前模式 × 每个成员的强制能力，点出具体是谁不行。
   */
  const livePermissionGap = useMemo(() => {
    if (isGroup) {
      const weak = groupMembers.filter(m => isModeGap(permissionMode, m.permissionSupport));
      if (weak.length === 0) return null;
      const names = weak.map(m => m.name).join(t('contacts.memberSeparator'));
      const reason = supportLimitation(weak[0].permissionSupport);
      return t('chat.permissionGap.group', { mode: t(PERMISSION_MODE_TEXT[permissionMode]), names, reason });
    }
    const scenarioGap = enforcementGap(
      getScenario(currentSession?.scenarioId),
      currentAgent?.permissionSupport
    );
    if (scenarioGap) return scenarioGap;
    if (isModeGap(permissionMode, currentAgent?.permissionSupport)) {
      return t('chat.permissionGap.agent', { mode: t(PERMISSION_MODE_TEXT[permissionMode]), reason: supportLimitation(currentAgent?.permissionSupport) });
    }
    return null;
  }, [isGroup, groupMembers, permissionMode, currentSession?.scenarioId, currentAgent, t]);

  /**
   * 群名。没起名的群用成员名兜底 —— 与消息列表、通讯录群聊目录同一套口径，
   * 否则同一个群在三个地方叫三个名字。
   *
   * 提成变量是因为它现在有两个消费者：会话头部和右侧群设置面板的栏头。
   */
  const groupTitle =
    currentSession?.title || groupMembers.map(m => m.name).join(t('contacts.memberSeparator')) || t('chat.groupFallback');

  // A115：群头像。用 Hook 而不是直接读 —— 群设置面板就在本组件里，
  // 用户点「换头像」后这里必须立刻跟着变，否则要等一次无关重渲染。
  const groupAvatar = useGroupAvatar(currentSession?.id);
  // 2026-11-12：自定义图片头像，渲染链 image > 预设 > 拼贴。
  const groupAvatarImage = useGroupAvatarImage(currentSession?.id);

  /**
   * C4 期三/期四：任务看板 + 待审查变更区。两者共用同一份数据与回调，
   * 避免「列表」与「审查区」两处渲染口径漂移。
   *
   * 期四的审查区不另开分区 —— 它只对「有待审槽位」的群有意义，
   * 独立 tab 会在多数会话里点开即空，所以挂在列表下方。
   */
  const taskPanelProps = {
    rows: groupTasks.rows,
    summary: groupTasks.summary,
    onRefresh: isGroup ? groupTasks.refresh : undefined,
    onClose: () => setTasksOpen(false),
    isStreaming: panelStreaming,
    reviewPanel: isGroup ? (
      <GroupReviewPanel
        snapshot={groupReview.snapshot}
        loading={groupReview.loading}
        onDecide={groupReview.decide}
        onRefresh={groupReview.refresh}
        onNote={pushGroupNote}
        onScore={groupReview.submitScore}
        // 群成员就是评审员候选：编排里带 reviewer 角色的槽位也在这份名单里，
        // 所以不需要为了一个下拉再去拉一遍编排配置（那会让面板依赖两条加载链）。
        reviewers={reviewerOptions}
      />
    ) : undefined,
    checkpointPanel: isGroup ? (
      <OrchestrationCheckpointPanel
        entries={groupCheckpoints.entries}
        loading={groupCheckpoints.loading}
        onRefresh={groupCheckpoints.refresh}
        onRollback={groupCheckpoints.rollback}
      />
    ) : undefined,
  };

  return (
    <>
      {/* 群聊头部：群头像（图片/预设/成员拼贴）+ 编排模式切换，替代一对一的单人头部 */}
      {isGroup && currentSession && (
        <GroupChatHeader
          title={groupTitle}
          members={groupMembers}
          onlineCount={onlineCount}
          orchestration={orchestration}
          onOrchestrationChange={onOrchestrationChange}
          onRename={onRenameGroup}
          onShowAgentDetail={setDetailAgentId}
          settingsOpen={settingsOpen}
          onSettingsOpenChange={setSettingsOpen}
          onBack={onBack}
          onOpenWorkflow={openWorkflow}
          onOpenOrchestration={() => setOrchOpen(true)}
          pipelineActive={isGroup && orch.config.stages.length > 0}
          cwd={currentSession.cwd}
          onWorkspaceChange={onGroupWorkspaceChange}
          onOpenPlan={openPlan}
          onOpenTasks={() => setTasksOpen(v => !v)}
          tasksOpen={tasksOpen}
          // A115：群头像。用户在群设置里换的，头部 leading 据此切成一整颗
          groupAvatar={groupAvatar}
          groupAvatarImage={groupAvatarImage}
          sessionId={currentSession.id}
          // A225：绑定了 git 工作目录才具备并行隔离前提（由服务端 isGitWorkTree 判定；
          // 夹具/尚未核验为 undefined 时保守按有 cwd 放行，服务端每轮仍会复核）。
          worktreeAvailable={!!currentSession.cwd && currentSession.cwdIsGit !== false}
        />
      )}

      {/* 点头像弹出的 Agent 详情弹窗：群聊与一对一消息流共用 */}
      <AgentDetailModal
        open={!!detailAgentId}
        agent={detailAgentId ? getAgent(detailAgentId) : undefined}
        onClose={() => setDetailAgentId(null)}
      />

      {/* A41：动态工作流。脚本里的每次调用都作为普通气泡落在本会话 */}
      <WorkflowDialog
        open={workflowOpen}
        onClose={() => setWorkflowOpen(false)}
        sessionId={currentSessionId}
        memberIds={memberIds}
        memberNames={groupMembers.map(m => m.name)}
        running={group.isLoading}
        onRun={(source, attachments) => {
          setWorkflowOpen(false);
          void group.runWorkflowScript(source, attachments);
        }}
      />

      {/* C4 期二：计划确认卡。确认后编译成脚本，走与工作流同一条执行链。 */}
      <PlanConfirmDialog
        open={planOpen}
        onClose={() => setPlanOpen(false)}
        sessionId={currentSessionId}
        memberIds={memberIds}
        memberNames={groupMembers.map(m => m.name)}
        task={groupTitle}
        running={group.isLoading}
        onConfirm={source => {
          void group.runWorkflowScript(source);
        }}
      />

      {/* 会话区：消息 + 输入区，群聊时右侧再挂一条成员栏。
          `relative` 是给成员栏的折叠热区做定位基准的（折叠后它 absolute
          贴在右缘，见 GroupMemberPanel 的注释）。
          `data-chat-page`：打靶脚本用它数「会话页被挂载了几次」——
          从设置页切回消息栏时，这个页面**一次都不该**挂起来（见 App.tsx
          的 handleNavigate 注释）。 */}
      <div data-chat-page className="relative flex min-h-0 flex-1">
        {/* 输入底栏是这一列的布局内子元素；这一列仍需 relative，
            给右下角回合 chips 做定位基准。 */}
        <div
          className="relative flex min-w-0 flex-1 flex-col"
        >
          {/* A1：滚动区外面再包一层 `relative`，只为给「回到最新」提供定位
              基准 —— 按钮不能挂在滚动容器**内部**，那样它会跟着内容一起滚走。
              `flex-col + min-h-0` 与原结构等价，滚动容器仍然是唯一的
              `data-chat-scroll`。 */}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {/* 二期：自定义编排的阶段进度。只在真的走了自定义编排时出现
              （固定六种模式永远不发 orch_stage 帧），所以既有路径的样子不变。 */}
          {isGroup && group.stageProgress && group.stageProgress.length > 0 && (
            <GroupStageStrip entries={group.stageProgress} running={group.isLoading} />
          )}
          {/* 消息区域。`data-chat-scroll` 是给打靶脚本量的：
              切换会话时这个容器的 scrollTop 变了几次（换成平滑滚动会动
              几十次，见 useLayoutEffect 里的 pendingJump 说明）。

              `[overflow-anchor:none]`：贴底由我们自己接管（scrollTop 写入 +
              ResizeObserver）。不关掉浏览器的滚动锚定，它会在同一帧再改写
              一次 scrollTop，两个策略互相打架，表现为底部轻微来回。
              `[scrollbar-gutter:stable]`：滚动条从无到有时不改变内容宽度。
              正文是中文整段折行，宽度少 15px 会整篇重排一次。 */}
          <div
            ref={scrollContainerRef}
            data-chat-scroll
            className="tc-chat-fade-bottom min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden p-6 [overflow-anchor:none] [scrollbar-gutter:stable]"
            onScroll={handleScrollFollow}
          >
            {showNewChatView ? (
              <NewChatView
                agents={agents}
                models={models}
                selectedModel={selectedModel}
                newChatAgentId={effectiveNewChatAgentId}
                newChatCwd={newChatCwd}
                newChatWorktree={newChatWorktree}
                newChatReasoning={newChatReasoning}
                newChatPermissionMode={permissionMode}
                scenarios={SCENARIOS}
                selectedScenarioId={newChatScenarioId}
                onSelectModel={onModelChange}
                onSelectAgent={handleSelectNewChatAgent}
                onSetCwd={setNewChatCwd}
                onSetWorktree={setNewChatWorktree}
                // A62：新对话也能先定档位。模型没有档位表时 NewChatView
                // 内部不渲染这颗下拉，这里传了也不会显示
                onSetReasoning={setNewChatReasoning}
                onSetPermissionMode={onPermissionModeChange}
                onSelectScenario={handleSelectScenario}
              />
            ) : showMessagesSkeleton ? (
              <MessagesSkeleton />
            ) : (
              <>
                {hasMoreMessages && (
                  <div
                    data-older-messages-hint
                    className="py-2 text-center text-xs"
                    style={{ color: 'var(--td-text-color-placeholder)' }}
                  >
                    上滑加载更早消息
                  </div>
                )}
                <ChatMessages
                messages={currentSession!.messages}
                models={models}
                configuredModels={configuredModels}
                messagesEndRef={messagesEndRef}
                getAgent={getAgent}
                agent={currentAgent}
                groupMode={isGroup}
                imageMode={imageMode}
                onShowAgentDetail={setDetailAgentId}
                // A33：重新生成 / 分支。群聊里这两个能力不接
                // （语义说不清，见 App.tsx 的同名注释），不传即不渲染按钮。
                onRegenerate={onRegenerate}
                onBranch={onBranch}
                // C4：检查点「回到这一步」。群聊不让用（与分支同一立场）
                onCheckpointRollback={!(currentSession?.kind === 'group') ? onCheckpointRollback : undefined}
                // A34：选中文字 → 复制 / 引用到输入框
                onQuote={handleQuote}
                // A49：用户消息下方的「编辑」→ 内容填回输入框
                onEditMessage={handleEditMessage}
                currentSessionId={currentSessionId}
                // 审批卡卡头「{name} 请求」（2026-11-18 内嵌化）：卡片长在
                // 消息流里，会话名由这里递下去
                sessionTitle={currentSession?.title ?? ''}
                // A97：验证面板要按这个目录探测「能跑哪些检查」
                sessionCwd={currentSession?.cwd}
                />
              </>
            )}

            {/* A207 补充（方案 C）：悬空回合只在对话流里留一条 38px 状态行，
                点「查看处理」才弹出轻量对话框；状态行跟着消息一起滚 ——
                滚动离开再回来、切走再切回、刷新后（useChat 落了 localStorage）
                都仍然在，用户能看出 agent 卡在哪一步。群聊走另一条编排链路，不接。 */}
            {!isGroup && resumeConfirm && onResolveResume && (
              <ResumeNotice
                info={resumeConfirm}
                onChoose={onResolveResume}
                sidebarVisible={sidebarVisible}
              />
            )}
          </div>

          {/* A1：用户上滑后不再抢滚动，改为给一个显式入口。
              点击是**硬贴底**（同一帧到位），不用 smooth —— 平滑动画在
              流式期间会被下一次内容增长打断，正好又变成要消除的那种抖动。 */}
          {showJumpToLatest && (
            <button
              type="button"
              data-jump-latest
              onClick={() => {
                stickToBottomRef.current = true;
                setShowJumpToLatest(false);
                pinToLatest();
              }}
              className="absolute left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full px-3 py-1.5 text-caption shadow-md transition-colors"
              style={{
                /* 2026-12-02：输入区回到布局内，按钮挂在滚动区这一层的
                    下缘即可，底栏已经不覆盖正文。 */
                bottom: 16,
                backgroundColor: 'var(--tc-surface-content)',
                border: '1px solid var(--tc-hairline)',
                color: 'var(--td-text-color-secondary)',
              }}
            >
              {/* 2026-11-22 窄屏兜底：运行中显示「执行中 · 步骤」，点击回到底部；
                  非运行中仍是「回到最新」原语义。 */}
              {panelStreaming ? (
                <span data-running-pill>
                  {t('chat.flow.runningPill', { step: runningStepLabel || t('chat.flow.panelRunning') })}
                </span>
              ) : (
                t('chat.jumpToLatest')
              )}
            </button>
          )}
          </div>

          {/* A100：上一轮没有产出回复。只在「最后一条是 user 且没有活跃 run」时
              由后端算出并返回 —— 刷新/重启后仍然成立，因为它查的是库里的消息
              顺序而不是内存里的运行态。群聊走另一条编排链路，这里不接。

              `dangling` 是**加载时**的快照，这一轮跑成功后不会自动消失，
              所以再拿本地消息顺序校验一次：最后一条真的是 user 才显示。
              没有这道校验，用户发完新消息、回答到了，横幅还会再冒出来。 */}
          {/*
            输入区域。
            A62：思考强度两颗 prop 见下面 —— 既有会话读库里的值，改了立刻 PATCH；
            没接 onReasoningEffortChange、或当前模型没有档位表时，
            ChatComposer 内部不渲染那颗下拉。
          */}
          {/* 回合进行中的悬浮进度 chips（右下角，贴合实底底栏上沿）。
              数据来自最后一条助手消息的工具块。 */}
          {loading && turnChips.total > 0 && (
            <div
              className="absolute right-4 z-20 flex items-center gap-1.5"
              style={{ bottom: (inputHeight || 0) + 12 }}
              data-turn-chips
            >
              {turnChips.running > 0 && (
                <span
                  className="flex items-center rounded-full px-3 py-1.5 text-caption shadow-md"
                  style={{
                    backgroundColor: 'var(--tc-surface-content)',
                    border: '1px solid var(--tc-hairline)',
                    color: 'var(--td-text-color-secondary)',
                  }}
                >
                  {t('chat.trace.chipRunning', { n: turnChips.running })}
                </span>
              )}
              <span
                className="flex items-center rounded-full px-3 py-1.5 text-caption shadow-md"
                style={{
                  backgroundColor: 'var(--tc-surface-content)',
                  border: '1px solid var(--tc-hairline)',
                  color: 'var(--td-text-color-secondary)',
                }}
              >
                {t('chat.trace.chipDoneShort', { n: turnChips.done })}
              </span>
            </div>
          )}

          {/* 2026-12-02：输入区回归布局内实底底栏（主流 IM 做法）。
              正文滚动区在它上沿结束，成员 chip / 附件行都坐在实底上，
              不再有「正文从缝隙透出来」的问题。底栏圆角由会话列统一裁切。 */}
          <div ref={inputWrapRef} className="relative shrink-0">
          {/* 后台运行胶囊：只在侧栏看不见时出现（大屏由会话行表达，不重复）。
              坐在输入区最上方，不随消息滚动；点击原地展开会话列表。 */}
          {!sidebarVisible && backgroundRuns.length > 0 && (
            <div className="px-4 pt-2">
              <div className="tc-chat-column">
                <BackgroundRunsCapsule
                  runs={backgroundRuns}
                  getAgent={getAgent}
                  onOpen={sessionId => navigate(`/chat/${sessionId}`)}
                  onStop={stopBackgroundRun}
                />
              </div>
            </div>
          )}
          {!isGroup &&
            currentSession?.dangling &&
            !loading &&
            currentSession.messages[currentSession.messages.length - 1]?.role === 'user' && (
              <DanglingNotice at={currentSession.dangling.at} />
            )}
          <ChatComposer
            agentId={isGroup ? undefined : currentAgent?.id}
            inputValue={inputValue}
            selectedModel={selectedModel}
            models={models}
            modelSource={modelSource}
            configuredModels={configuredModels}
            onSelectUnverified={onProbeModel}
            isLoading={loading}
            permissionMode={permissionMode}
            onSend={handleSend}
            onStop={stopRun}
            onChange={onInputChange}
            onModelChange={onModelChange}
            onPermissionModeChange={onPermissionModeChange}
            reasoningEffort={currentSession?.reasoningEffort ?? ''}
            onReasoningEffortChange={
              onReasoningEffortChange && currentSession && !isGroup
                ? v => onReasoningEffortChange(currentSession.id, v)
                : undefined
            }
            // 群聊：成员 chip 条 + 不用选单一模型
            mentionMembers={isGroup ? groupMembers : undefined}
            mentionHint={mentionHint}
            // P4-5：会话中的权限强制缺口（生图模式下 ChatComposer 内部会忽略）
            permissionGap={livePermissionGap}
            // P4-4：生图模式（输入区切成「描述 → 生图」）
            imageMode={imageMode}
            imageSize={imageSize}
            imageModel={imageModel}
            onImageSizeChange={setImageSize}
            onImageModelChange={setImageModel}
            // A73：模型浮层底部的「添加模型」—— 去设置页刷新模型清单
            onAddModel={() => navigate('/settings?section=models')}
            // Phase 2：结构化引用卡（来源 + 一键取消）；多次引用 + 点击定位原文（2026-12-31）
            quotes={quotes}
            activeQuoteIndex={activeQuoteIndex}
            onQuoteClear={handleQuoteClear}
            onQuoteRemove={handleQuoteRemove}
            onQuoteLocate={handleQuoteLocate}
            // Phase 3：发送快捷键与 ↑ 历史指令
            sendShortcut={sendShortcut}
            historyCommands={historyCommands}
            // Phase 3：`/plan` `/workflow` 复用头部按钮那两条打开路径
            // （单聊会被 openPlan/openWorkflow 自己拦下来并提示，不在这里分叉）
            onCommand={cmd => {
              if (cmd === 'plan') openPlan();
              else if (cmd === 'workflow') openWorkflow();
            }}
            // Phase 3：运行中排队发送 + 停止并发送
            queued={queued}
            onQueue={queueMessage}
            onQueueRemove={removeQueued}
            onSteer={steerNow}
            onSteerSend={isGroup ? undefined : steerInputNow}
          />
          </div>
        </div>

        {/* 右栏：群成员栏 / 群设置面板，同一块位置只放一个。
            两者都是布局内的 `shrink-0` 右栏，宽 236px —— 打开时消息区与
            输入框一起收窄，这就是用户要的「输入框响应式与成员栏一致」。
            2026-10-20：群设置面板不再浮在会话之上（那样会盖住输入框）。
            2026-12-08：单聊不再有右栏面板（过程已在消息流内），
            群聊右栏是成员栏 / 任务看板二选一。 */}
        {/* 期三：任务看板与成员栏互斥 —— 同一块位置只放一个，不同时占右侧。 */}
        {isGroup && !settingsOpen && tasksOpen && currentSession && (
          <GroupTaskPanel {...taskPanelProps} />
        )}
        {isGroup && !settingsOpen && !tasksOpen && (
          <GroupMemberPanel
            members={groupMembers}
            allAgents={allAgents}
            onMembersChange={onMembersChange}
          />
        )}

        {isGroup && currentSession && (
          <GroupSettingsPanel
            open={settingsOpen}
            onClose={() => setSettingsOpen(false)}
            title={groupTitle}
            members={groupMembers}
            allAgents={allAgents}
            onMembersChange={onMembersChange}
            sessionId={currentSessionId}
            pinned={!!currentSession.pinned}
            onTogglePin={onTogglePin}
            onClearMessages={onClearMessages}
            onExitGroup={onDelete}
          />
        )}

        {isGroup && (
          <GroupOrchestrationDialog
            open={orchOpen}
            sessionId={currentSessionId}
            agents={allAgents}
            onClose={() => setOrchOpen(false)}
            orch={orch}
          />
        )}

      </div>
    </>
  );
}

/**
 * 消息加载中的骨架。
 *
 * 刻意做得**很轻**：几块低对比的灰条，没有动画、没有转圈。
 * 这里的目标不是「告诉用户正在加载」（那一瞬间的事），而是「不要在这一瞬间
 * 换一整屏内容」—— 早先这里渲染的是新建对话页，几十张场景卡片一闪而过，
 * 才是真正的干扰。灰条与消息气泡同宽同位，消息到位时视觉上是「填充」，
 * 不是「切换」。
 *
 * ⚠️ A24：骨架**贴底**排（`h-full justify-end`），不是从顶上往下排。
 *    聊天记录永远是「最后一条在底部」，骨架却堆在顶部 —— 切会话时用户先
 *    看到屏幕上方三根灰条，紧接着整页内容出现在底部，视觉上就是一次跳动。
 *    贴底之后，灰条与真实消息落在同一片区域，消息到位只是「灰条换成内容」，
 *    位置不变。
 */
function MessagesSkeleton() {
  return (
    <div
      data-messages-loading
      aria-hidden
      className="flex h-full flex-col justify-end gap-5"
      style={{ opacity: 0.55 }}
    >
      {[
        { side: 'left', w: '46%', h: 34 },
        { side: 'right', w: '32%', h: 34 },
        { side: 'left', w: '58%', h: 52 },
      ].map((row, i) => (
        <div
          key={i}
          className={`flex ${row.side === 'right' ? 'justify-end' : 'justify-start'}`}
        >
          <div
            className="rounded-xl"
            style={{
              width: row.w,
              height: row.h,
              backgroundColor: 'var(--tc-hover-chrome)',
            }}
          />
        </div>
      ))}
    </div>
  );
}
