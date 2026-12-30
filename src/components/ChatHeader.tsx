import { useEffect, useRef, useState } from 'react';
import { Tooltip } from 'tdesign-react';
import { MoreHorizontal, PanelRight, CalendarClock, ArrowLeftRight, IdCard, Trash2, GitCommitHorizontal, GitBranch, Bot } from 'lucide-react';
import { PanelHeader } from './PanelHeader';
import { StatusDot } from './StatusDot';
import { AgentDetailModal } from './AgentDetailModal';
import { ConfirmDialog } from './ConfirmDialog';
import { ScheduleDialog } from './ScheduleDialog';
import { HandoffDialog } from './HandoffDialog';
import { AcpSessionPanel } from './AcpSessionPanel';
import { AgentSubagentsPanel } from './AgentSubagentsPanel';
import { agentSupportsSubagentCatalog } from '../../shared/agent-subagents';
import { WorkspaceBadge } from './WorkspaceBadge';
import { ChatWorktreeActions } from './ChatWorktreeActions';
import { KbScopeChip } from './kb/KbScopeChip';
import { MENU_ITEM_CLASS } from './menuItem';
import { agentStatusViewOf, type RegisteredAgent } from '../types';
import type { ScenarioTemplate } from '../scenarios';
import { useAgentRemarks } from '../agentRemarks';
import { useTranslation, type MessageKey } from '../i18n';
import type { ContextUsageView } from '../utils/formatUsage';

/** 状态词仍由 `agentStatusViewOf` 判定，这里只把它的 key 映射到文案表 */
const STATUS_KEY: Record<string, MessageKey> = {
  ready: 'status.ready',
  'needs-auth': 'status.needs-auth',
  'needs-setup': 'status.needs-setup',
  unreachable: 'status.unreachable',
  'not-installed': 'status.not-installed',
  unsupported: 'status.unsupported',
  unknown: 'status.unknown',
  'probe-timeout': 'status.probe-timeout',
  'credential-invalid': 'status.credential-invalid',
  'probe-failed': 'status.probe-failed',
  'needs-key': 'status.needs-key',
  'session-invalid': 'status.session-invalid',
  'probe-probing': 'status.probe-probing',
  'probe-cancelled': 'status.cancelled',
};

interface ChatHeaderProps {
  agent: RegisteredAgent | undefined;
  /** 会话已绑定但 Agent 未注册（例如后端已下线该 Agent）时的兜底标题 */
  fallbackTitle: string;
  isLoading: boolean;
  /** P4：会话绑定的场景（有则显示场景标签） */
  scenario?: ScenarioTemplate;
  /** A63：会话的工作目录（undefined = 未指定，Agent 用后端进程目录） */
  cwd?: string;
  /** A63：换工作目录。'' = 清空回默认。不传则栏头不渲染工作区徽标 */
  onCwdChange?: (cwd: string) => void;
  /** A77：工作区文件面板是否展开 */
  workspaceOpen?: boolean;
  /** A77：展开 / 收起工作区文件面板。不传则不渲染开关（窄屏单栏模式） */
  onToggleWorkspace?: () => void;
  /**
   * C4 补口（2026-11-30）：手动打检查点。后端 POST /api/sessions/:id/checkpoints
   * 一直存在，但此前前端没有任何入口，用户永远见不到检查点卡片。
   * 由上层决定是否传入：只给「非群聊 + 已绑工作目录」的会话传 ——
   * 群聊没有单一 cwd 语义（与回滚同一道闸）；没绑目录时后端必然 400，
   * 摆一个点了必报错的按钮就是假控件。不传 = 头部不渲染。
   */
  onCreateCheckpoint?: () => void;
  onDelete: () => void;
  /**
   * N-1：这是不是一条「还没开始」的空壳会话（新建会话页）。
   * true 时顶栏显示「新会话」、不显示 Agent 状态 —— 正文正在让用户选 Agent，
   * 顶栏提前顶着某个人的名字是「预选」的假象。只改显示态，不改选择逻辑。
   */
  isNewChatShell?: boolean;
  /** 单栏（窄屏）模式下返回列表；宽屏不传 */
  onBack?: () => void;
  /** 知识库面板按会话维度开关，必须知道当前会话 */
  sessionId?: string;
  /** 会话标题，仅用于知识库面板头部 */
  sessionTitle?: string;
  /**
   * A226：跨 Agent 转交。由上层实现（POST + 本地状态更新）；
   * 不传 = 菜单里不出现这个入口（本地空壳会话还没有归属，谈不上转交）。
   */
  onHandoff?: (
    targetAgentId: string
  ) => Promise<{ ok: boolean; error?: string; targetName?: string }>;
  /**
   * B8：把任务派给某个子代理。由上层实现（走正常一轮对话），
   * 不传 = 子代理面板里不出现「派发」按钮。
   */
  onSubagentDispatch?: (
    target: { name: string; description?: string },
    task: string
  ) => void;
  /** 派发是否可用（没有会话 / 正在跑一轮时为 false） */
  canDispatchSubagent?: boolean;
  /**
   * B4：ACP 原生会话能力（分支 / 额外目录 / Agent 侧会话）。
   *
   * 由上层注入而不是本组件自己发请求：分支成功后要把**新会话切到前台**，
   * 那是 App 的事；接回同理。头部只负责入口与弹窗。
   *
   * 不传 = 不渲染这个入口（例如本地空壳会话还没落库）。
   */
  acp?: {
    /** 当前会话的额外工作目录（读会话行，不读本地 state） */
    additionalDirectories: string[];
    /** Agent 侧有没有上下文（决定分支按钮可不可点） */
    hasRemoteContext?: boolean;
    onDirsChange: (dirs: string[]) => Promise<{ ok: boolean; error?: string }>;
    onFork: () => Promise<{ ok: boolean; error?: string; title?: string }>;
    onAdopt: (remote: { sessionId: string; cwd: string; title: string }) => Promise<{ ok: boolean; error?: string }>;
  };
  /**
   * M5：当前会话的上下文占用（由上层按「最后一条助手消息」算出）。
   *
   * 传 null / 不传 = 不画那条进度条。拿不到分母（模型没声明窗口上限）时
   * `percent` 是 undefined，同样不画 —— 顶部一条永远 0% 的条比没有更糟：
   * 它看起来像「上下文是空的」。
   */
  contextUsage?: ContextUsageView | null;
}

/**
 * 会话头部（一对一）—— 一行紧凑条。
 *
 * ## 从「88px 联系人卡片」压成「52px 一行」
 *
 * 原来这里是 PanelHeader 的标准规格：头像 + 名字 + 在线状态 + 模型按钮 +
 * 详情 + 删除，88px 高。看着像一张名片，但它每天出现几十次，而**聊天区
 * 才是用户真正要看的地方** —— 一道 88px 的横条压在消息列表上面，
 * 窄窗口里能少看好几条消息。
 *
 * 现在的取舍：
 *   - **不显示头像**：头像在消息流里每条都有，头部再放一个大的属于重复；
 *     名字 + 状态点已经说清「在跟谁说话」。
 *   - **模型选择移出头**：输入区底部本来就有模型下拉（ComposerFooter），
 *     头部再放一个同功能按钮是冗余控件。
 *   - **详情 / 删除收进「⋯」**：两个低频操作不值得常驻右侧。
 *     菜单用原生 details/summary（与群聊的模式选择同一手法）——
 *     点外面自动收起，不用自己管 outside-click。
 *
 * ## 详情是弹窗，不是抽屉
 *
 * 早先点「Agent 详情」会在头部内部展开一块详情区，把消息区整体往下推。
 * 现在改成浮层弹窗（AgentDetailModal）：背后的会话一动不动，点空白即关。
 * 这样头部高度永远是 52px，两栏的分隔线不会跳。
 */
export function ChatHeader({
  agent,
  fallbackTitle,
  // isLoading 仍留在 props 里（调用方与 UI 探针都用它表达「正在生成」），
  // 但头部不再渲染任何「正在输入」的字样 —— 见上面 badge 里的注释。
  isNewChatShell = false,
  scenario,
  cwd,
  onCwdChange,
  onCreateCheckpoint,
  workspaceOpen,
  onToggleWorkspace,
  onDelete,
  onBack,
  sessionId,
  sessionTitle,
  onHandoff,
  onSubagentDispatch,
  canDispatchSubagent = false,
  acp,
  contextUsage,
}: ChatHeaderProps) {
  const { t } = useTranslation();
  const [showDetail, setShowDetail] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // A224：定时任务管理（⋯ 菜单入口）
  const [scheduleOpen, setScheduleOpen] = useState(false);
  // A226：跨 Agent 转交（⋯ 菜单入口）
  const [handoffOpen, setHandoffOpen] = useState(false);
  // B4：原生会话能力（⋯ 菜单入口）
  const [acpOpen, setAcpOpen] = useState(false);
  // B6：Agent 子代理目录（⋯ 菜单入口）
  const [subagentsOpen, setSubagentsOpen] = useState(false);
  const moreRef = useRef<HTMLDetailsElement>(null);
  /** 备注优先：列表里显示什么名字，头部就显示什么名字，不能两处不一致 */
  const remarks = useAgentRemarks();
  const displayName = (agent && remarks[agent.id]) || agent?.name || fallbackTitle;

  const meta = agent ? agentStatusViewOf(agent) : null;
  /** 状态词由 `agentStatusViewOf` 的 key 决定展示语言，判定逻辑不变 */
  const statusText = agent && meta ? t(STATUS_KEY[meta.key] ?? 'status.unknown') : t('chat.offline');

  const closeMore = () => {
    if (moreRef.current) moreRef.current.open = false;
  };

  /**
   * details 元素不会自动在点击空白处收起，需要手动补。
   *
   * ⚠️ 统一用 `pointerdown`，按下即收（A118）：旧版输入框曾在 shadow 里吞掉
   * mousedown / click；Phase 1 换原生 textarea 后仍保留同一关闭时机，
   * 避免各浮层行为分叉。完整背景见 WorkspaceBadge 的注释。
   */
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const el = moreRef.current;
      if (el?.open && !el.contains(e.target as Node)) {
        el.open = false;
      }
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, []);

  return (
    <PanelHeader
      compact
      // 容器查询的容器挂在「这一行」上（见 kb-ui.css 的 .chat-row）。
      // 会话头部要按**这一行**的可用宽度降级：右侧工作区一展开，窗口宽度
      // 没变但这一行少了 300px，媒体查询量不出来。
      rowClassName="chat-row"
      // A103（需求）：标题栏与左栏同色 —— 从 `content` 改回 `chrome`。
      //
      // 这里原来是 `content`（#ffffff），理由是「聊天区是一条连续的白色工作面，
      // 头部压一块灰会像一条横条盖在消息上」。但实际观感是：
      // 头部比左边列表栏浅一档，同一行里两种灰并排，反而像没对齐。
      //
      // 改成 chrome 之后，消息列表栏与会话头部同为 #f5f5f5，两栏标题落在
      // 同一条色带上；消息区仍是白色，靠圆角（A103）和那道 6px 的缝分出层次。
      // 窗口最顶上那条标题条仍是 rail（#ececec），与最左导航条同色 ——
      // 三处框架面各自与相邻的栏一致，不要求全部相等。
      surface="chrome"
      className="relative"
      // M5：上下文占用条贴在头部下沿。绝对定位、不占高度 ——
      // 头部 52px 是硬约束，多一行会把群设置面板与成员栏的栏头一起顶歪。
      // 没有分母（percent 缺失）时整条不画：一条永远 0% 的条看起来像
      // 「上下文是空的」，比不显示更容易误读。
      bottomBar={
        contextUsage && typeof contextUsage.percent === 'number' ? (
          <div
            className="tc-ctx-bar"
            data-chat-ctx-bar
            data-ctx-level={contextUsage.level}
            data-ctx-percent={contextUsage.percent}
            title={contextUsage.tooltip}
          >
            <i style={{ width: `${Math.min(100, Math.max(0, contextUsage.percent))}%` }} />
          </div>
        ) : undefined
      }
      onBack={onBack}
      backLabel={t('chat.back')}
      // 名字允许被截断，但截断后的完整名字要能读回来：
      // h1 自带 truncate，这里再套一层只为挂 title（原生悬停提示）。
      // N-1：空壳会话（新建页）显示「新会话」，不预选 Agent。
      title={
        <span className="block truncate" title={isNewChatShell ? t('chat.newSession') : displayName}>
          {isNewChatShell ? t('chat.newSession') : displayName}
        </span>
      }
      badge={
        <>
          {/* 在线状态紧贴名字：IM 里「在跟谁说话 / 他能不能回」是同一眼要读到的信息。
              N-1：新建页还没有「在跟谁说话」这个事实，状态一并隐藏 ——
              挂着某个 Agent 的「在线」等于把预选画在头上。 */}
          {!isNewChatShell && meta ? (
            <span
              // 状态点是**读数**不是装饰：宽度再紧也不参与压缩，更不能折行 ——
              // 折成「在 / 线」两行时，徽标比名字还占高，52px 的单行头部直接破功。
              data-chat-status
              className="flex shrink-0 items-center gap-1 whitespace-nowrap text-secondary"
              style={{ color: meta.color }}
              title={agent?.status.message || statusText}
            >
              <StatusDot color={meta.dot} shape={meta.dotShape} size={6} statusLabel={statusText} />
              {statusText}
            </span>
          ) : !isNewChatShell ? (
            <span
              data-chat-status
              className="shrink-0 whitespace-nowrap text-secondary"
              style={{ color: 'var(--td-text-color-placeholder)' }}
            >
              {t('chat.offline')}
            </span>
          ) : null}
          {scenario && (
            <span
              // 场景标签同样按「不换行、不压缩」处理：它是可选的第三块内容，
              // 一旦允许它抢宽度，被挤掉的就是 Agent 名字。
              className="shrink-0 whitespace-nowrap rounded px-1.5 py-[1px] text-caption"
              style={{
                backgroundColor: `color-mix(in srgb, ${scenario.color} 12%, transparent)`,
                color: scenario.color,
              }}
              title={t('chat.scenarioTitle', { description: scenario.description })}
            >
              {scenario.label}
            </span>
          )}
          {/* A35（反馈）：这里原来还有一个「正在输入…」小徽标，删掉了。
              理由有二：
                1. 它是**假的** —— 这个位置跟的是「对方正在敲键盘」这个 IM 语义，
                   而 Agent 不会先敲再发，请求一发出去就已经在生成；
                2. 它是**多余的** —— 消息流末尾的状态行（正在处理 / 正在思考 /
                   正在调用工具）比这里更准确，还会走进度秒数。两处同时闪，
                   等于同一件事说两遍。 */}
        </>
      }
      actions={
        <>
          {/* A63：工作区徽标。最左 —— 它表达的是「当前在哪儿干活」，
              是随时要看的状态；删除是低频操作，继续躲在 ⋯ 里。 */}
          {onCwdChange && <WorkspaceBadge cwd={cwd} onChange={onCwdChange} />}
          {/* 单聊 Worktree 徽标 + 操作菜单 + 「在终端续接」（2026-12-30） */}
          {!isNewChatShell && sessionId && cwd && (
            <ChatWorktreeActions
              sessionId={sessionId}
              cwd={cwd}
              workspaceOpen={workspaceOpen}
              onToggleWorkspace={onToggleWorkspace}
            />
          )}
          {/* C4 补口：打检查点。与工作区徽标相邻 —— 它做的事（git 快照）
              就发生在徽标指的那个目录里；图标 + 文字与工作区开关同规格，
              窄宽下的退化交给 kb-ui.css 的容器查询。 */}
          {onCreateCheckpoint && (
            <Tooltip content={t('chat.createCheckpoint')}>
              <button
                type="button"
                onClick={onCreateCheckpoint}
                aria-label={t('chat.createCheckpoint')}
                data-create-checkpoint
                className="tc-header-action transition-colors hover:bg-[var(--tc-hover-chrome)]"
                style={{ color: 'var(--td-text-color-secondary)' }}
              >
                <GitCommitHorizontal size={14} />
              </button>
            </Tooltip>
          )}
          {/* 知识库入口：范围是会话级状态，和「在哪儿干活」一样需要随时看到 */}
          {sessionId && <KbScopeChip sessionId={sessionId} />}
          {/* A82（需求）：工作区开关紧贴「⋯」的**左侧**。

              原先它在整行最左边，和 ⋯ 之间隔着工作区徽标 —— 两个都是
              28px 的图标按钮，却被一条文字徽标隔开，看着像两组无关的控件。
              现在右侧这一组是「面板开关 + 更多」，内容状态徽标在它们左边：
              同一类的东西挨着，人才不用在脑子里给它们分组。

              A84（需求）：**面板展开后这里不再出现这个按钮** ——
              展开态下同一枚按钮已经搬到工作区栏头的原「×」位置，由它自己
              充当收起入口。两处同时留一个「收起工作区」，等于同一件事说两遍；
              而且栏头的那个离面板本体更近，符合「收起谁就点谁」的直觉。
              另外去掉它常驻的 --tc-active-chrome 底色：这个按钮从来不是
              「选中项」，只是一个开关，常驻底色会让人误读成已激活状态。 */}
          {onToggleWorkspace && !workspaceOpen && (
            <Tooltip content={t('chat.expandWorkspace')}>
              <button
                type="button"
                onClick={onToggleWorkspace}
                aria-label={t('chat.expandWorkspace')}
                data-workspace-toggle="expand"
                className="tc-header-action transition-colors hover:bg-[var(--tc-hover-chrome)]"
                style={{ color: 'var(--td-text-color-secondary)' }}
              >
                <PanelRight size={14} />
              </button>
            </Tooltip>
          )}
          <details ref={moreRef} className="relative" data-chat-more>
          <summary
            className="flex h-8 w-8 cursor-pointer list-none items-center justify-center rounded-lg bg-transparent transition-colors hover:bg-[var(--tc-hover-chrome)]"
            style={{ color: 'var(--td-text-color-secondary)' }}
            title={t('chat.more')}
            aria-label={t('chat.moreActions')}
          >
            <MoreHorizontal size={16} />
          </summary>

          <div
            className="tc-glass absolute right-0 top-full z-[60] mt-1 w-[160px] overflow-hidden rounded-xl py-1 shadow-popup"
            data-chat-more-menu
            /* P2：给浮层哨兵一个识别点。这个菜单是自绘的（不是 TDesign 弹层），
                       不加这个属性，浏览器预览视图会把它盖住 —— 用户看到的是
                       「点了 ⋯ 没反应」。 */
            data-opc-overlay
          >
            <button
              type="button"
              onClick={() => {
                closeMore();
                setShowDetail(true);
              }}
              className={MENU_ITEM_CLASS}
              style={{ color: 'var(--td-text-color-primary)' }}
            >
              <IdCard size={14} />
              {t('chat.agentDetail')}
            </button>
            {/* A224：定时任务。低频配置，收在「⋯」里与详情/删除同一层；
                有 sessionId 才渲染（新建空壳会话还没落库，没有可挂任务的对象） */}
            {sessionId && (
              <button
                type="button"
                onClick={() => {
                  closeMore();
                  setScheduleOpen(true);
                }}
                className={MENU_ITEM_CLASS}
                style={{ color: 'var(--td-text-color-primary)' }}
                data-chat-schedule
              >
                <CalendarClock size={14} />
                {t('chat.schedule')}
              </button>
            )}
            {/* A226：转交给另一位 Agent。与定时任务同层 —— 都是会话级的低频操作 */}
            {sessionId && onHandoff && (
              <button
                type="button"
                onClick={() => {
                  closeMore();
                  setHandoffOpen(true);
                }}
                className={MENU_ITEM_CLASS}
                style={{ color: 'var(--td-text-color-primary)' }}
                data-chat-handoff
              >
                <ArrowLeftRight size={14} />
                {t('chat.handoff')}
              </button>
            )}
            {/* B4：原生会话能力。只在 ACP 通道的 Agent 上出现 ——
                非 ACP 的 Agent 压根没有这套方法，摆一个点开就说
                「不是 ACP」的入口，等于让用户替我们发现实现细节。 */}
            {sessionId && acp && agent?.kind === 'acp' && (
              <button
                type="button"
                onClick={() => {
                  closeMore();
                  setAcpOpen(true);
                }}
                className={MENU_ITEM_CLASS}
                style={{ color: 'var(--td-text-color-primary)' }}
                data-chat-acp
              >
                <GitBranch size={14} />
                {t('chat.acpPanel')}
              </button>
            )}
            {/* B6：Agent 子代理目录。只对有 A 级证据支持 `agents list` 的 Agent
                出现（白名单与服务端共用 shared 那一份），不支持的不摆假入口。 */}
            {agent && agentSupportsSubagentCatalog(agent.id) && (
              <button
                type="button"
                onClick={() => {
                  closeMore();
                  setSubagentsOpen(true);
                }}
                className={MENU_ITEM_CLASS}
                style={{ color: 'var(--td-text-color-primary)' }}
                data-chat-subagents
              >
                <Bot size={14} />
                {t('chat.subagentsPanel')}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                closeMore();
                setConfirmDelete(true);
              }}
              className={MENU_ITEM_CLASS}
              style={{ color: 'var(--td-error-color)' }}
            >
              <Trash2 size={14} />
              {t('chat.deleteChat')}
            </button>
          </div>
        </details>
        </>
      }
    >
      {/* 详情改成浮层弹窗：不再往下顶消息区，点空白即关 */}
      <AgentDetailModal open={showDetail} agent={agent} onClose={() => setShowDetail(false)} />

      {/* A224：定时任务管理。入口菜单已挡掉无 sessionId 的场景 */}
      {sessionId && (
        <ScheduleDialog
          open={scheduleOpen}
          session={{ id: sessionId, title: sessionTitle || agent?.name || '', kind: 'direct' }}
          onClose={() => setScheduleOpen(false)}
        />
      )}

      {/* A226：转交给另一位 Agent。成功后上层更新会话归属，头部随之换人 */}
      {sessionId && onHandoff && (
        <HandoffDialog
          open={handoffOpen}
          currentAgentId={agent?.id}
          onClose={() => setHandoffOpen(false)}
          onHandoff={onHandoff}
        />
      )}

      {/* B4：原生会话能力面板。入口已挡掉非 ACP / 无 sessionId 的场景 */}
      {sessionId && acp && (
        <AcpSessionPanel
          open={acpOpen}
          agentId={agent?.id}
          agentName={displayName}
          sessionId={sessionId}
          cwd={cwd}
          additionalDirectories={acp.additionalDirectories}
          hasRemoteContext={acp.hasRemoteContext}
          onClose={() => setAcpOpen(false)}
          onDirsChange={acp.onDirsChange}
          onFork={acp.onFork}
          onAdopt={acp.onAdopt}
        />
      )}

      {/* B6：Agent 子代理目录（只读）。入口已按 shared 白名单门控。
          B8：同一面板里加「派发」—— 由上层走正常一轮对话，不另开执行路径。 */}
      <AgentSubagentsPanel
        open={subagentsOpen}
        agentId={agent?.id}
        agentName={displayName}
        onDispatch={onSubagentDispatch}
        canDispatch={canDispatchSubagent}
        onClose={() => setSubagentsOpen(false)}
      />

      {/* 删除确认：与会话列表同一个对话框（两步确认，不误删） */}
      <ConfirmDialog
        open={confirmDelete}
        title={t('chat.deleteTitle')}
        confirmText={t('chat.delete')}
        danger
        onConfirm={() => {
          setConfirmDelete(false);
          onDelete();
        }}
        onCancel={() => setConfirmDelete(false)}
      >
        {t('chat.deleteDesc')}
      </ConfirmDialog>
    </PanelHeader>
  );
}
