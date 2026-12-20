import { useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw, RotateCcw, X } from 'lucide-react';
import { AgentAvatar } from './AgentAvatar';
import { InstallCard } from './InstallCard';
import { useOverflowY } from '../hooks/useOverflowY';
import { TcButton } from './TcButton';
import {
  agentStatusViewOf,
  availabilityLabelOf,
  COMING_SOON_STATUS_LABEL,
  COMING_SOON_TIER_LABEL,
  type ComingSoonAgent,
  type InstallMethod,
  type RegisteredAgent,
} from '../types';

/**
 * 「获取 Agent」清单页（A71）。
 *
 * ## 为什么需要一个清单页，而不是只在资料页做单条按钮
 *
 * 用户的问题是「**新用户装完本应用**，本地扫不到内置的 Agent」。这个场景的特征是
 * **几乎全空**：14 条里 11 条 `not-installed`。这时候让用户逐条点进资料页、
 * 每条找一次按钮，是把一件"一次性的事"拆成十一次。
 *
 * 所以这里是主入口，资料页的卡片是同一个组件的单条形态。
 *
 * ## 分组为什么按 method 而不是按厂商
 *
 * 用户此刻要做的动作只有 5 种（复制命令 / 打开安装页 / 打开下载页 / 填 Key /
 * 什么都做不了）。按厂商分会变成"14 个标题各一行"，用户还是要逐行读；
 * 按动作分，他可以直接跳到"我能做的那种"。
 *
 * ## 这里没有任何"一键安装"
 *
 * 只有复制与跳转。理由写在 InstallCard 顶部：`irm | iex` 是从网络取一段代码
 * 直接执行，我们无法审计、无法固定版本。装完点「重新检测」，状态立刻更新
 * （`POST /api/agents/probe`）。
 */

interface GetAgentsDialogProps {
  open: boolean;
  agents: RegisteredAgent[];
  /**
   * 用户从 Agent 列表移除的内置条目。它们不是「没装」，也不参与
   * groups / readyCount / isInstallable —— 单独一个恢复分组。
   */
  hiddenAgents?: RegisteredAgent[];
  /**
   * 已经**就绪/可用**的 Agent id（2026-12-02 用户明确要求）。
   *
   * 已经能用的条目**不进**「获取 Agent」清单 —— 再列一遍是同一件事说两遍。
   * 未安装 / 待设置的 Agent 虽然在名册里也有状态行，但正是获取清单要引导的对象，
   * 不能塞进这个集合（2026-12-03 整链回归：把它当「所有名册行」会让清单恒空）。
   * 缺省按「agents 全已就绪」处理（最保守）；正常调用方显式传 ready id 集合。
   */
  contactIds?: Set<string>;
  /**
   * A210「即将接入」占位清单。独立的平级数据，**不是** RegisteredAgent：
   * 不可点、不参与 groups / readyCount / isInstallable / InstallCard。
   */
  comingSoon?: ComingSoonAgent[];
  onClose: () => void;
  onReprobe?: () => void;
  onOpenCredential?: (agentId: string) => void;
  /** 点名字看完整资料（可选；清单页里点了会先关掉自己） */
  onViewDetail?: (agentId: string) => void;
  /** 把「已从列表移除」的内置 Agent 放回 Agent 列表 */
  onRestore?: (agentId: string) => void;
}

/** 分组顺序 = 用户此刻最可能动手的顺序 */
const GROUP_ORDER: InstallMethod[] = ['npm', 'script', 'installer', 'key', 'unknown'];

const GROUP_TITLE: Record<InstallMethod, string> = {
  npm: '用 npm 安装',
  script: '官方安装脚本',
  installer: '桌面端安装器',
  key: '填凭据即可',
  unknown: '本应用未收录入口',
};

/** 一句话说清这一组要做什么 —— 放在组标题右边，灰字 */
const GROUP_HINT: Record<InstallMethod, string> = {
  npm: '需要本机有 Node.js',
  script: '在终端里自己运行',
  installer: '去官网下载',
  key: '不需要安装',
  unknown: '只能手动处理',
};

/**
 * 进清单的判定（A71）。
 *
 * `method:'key'` 的条目是**特例**：它们由本应用直接发 HTTP 或走内置 SDK，
 * 机器上不用装任何东西，缺凭据时状态是 `needs-auth` —— 如果按"只有未安装才进清单"
 * 判断，走 HTTP / 内置 SDK 的条目永远不会出现在这个清单里，而它们恰恰是新用户
 * 最先要处理的一类（不填 Key 一条都用不了）。
 *
 * 其余条目仍然是「没装 / 装了起不来」才进 —— 已经装好只差登录的 CLI 不进来，
 * 否则用户会被引去重装一个没坏的东西。
 */
export function isInstallable(agent: RegisteredAgent): boolean {
  const a = agent.status.availability;
  if (agent.install?.method === 'key') {
    return a === 'needs-auth' || a === 'not-installed' || a === 'needs-setup';
  }
  return a === 'not-installed' || a === 'needs-setup';
}

export function GetAgentsDialog({
  open,
  agents,
  hiddenAgents = [],
  contactIds,
  comingSoon = [],
  onClose,
  onReprobe,
  onOpenCredential,
  onViewDetail,
  onRestore,
}: GetAgentsDialogProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  /** 打开前聚焦的元素：关闭后把焦点还回去（键盘用户不会掉到 body） */
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  // A134：内容装不下时底边渐隐 —— Windows 的 overlay 滚动条静止时不画，
  // 没有这个信号，第 4 组的分组标题就是被硬切在字中间（实测 16.73/34px）。
  const { ref: scrollRef, overflowing } = useOverflowY<HTMLDivElement>();

  useEffect(() => {
    if (!open) return;
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    return () => {
      const back = restoreFocusRef.current;
      restoreFocusRef.current = null;
      if (back && back.isConnected) back.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [open, onClose]);

  // 默认口径：没有显式传 contactIds 时，把 agents 全当作「已经就绪」。
  // 这样任何新调用方都不会把用户已经能用的 Agent 重复列进获取清单。
  const defaultContactIds = useMemo(() => new Set(agents.map(a => a.id)), [agents]);
  const shownIds = contactIds ?? defaultContactIds;
  const hiddenIds = useMemo(() => new Set(hiddenAgents.map(a => a.id)), [hiddenAgents]);
  // hidden 条目已有单独的「重新添加」分组，不再在安装分组里出现第二次。
  const pending = useMemo(
    () => agents.filter(a => isInstallable(a) && !shownIds.has(a.id) && !hiddenIds.has(a.id)),
    [agents, shownIds, hiddenIds]
  );
  const readyCount = agents.filter(a => a.status.availability === 'ready').length;

  const groups = useMemo(() => {
    const byMethod = new Map<InstallMethod, RegisteredAgent[]>();
    for (const a of pending) {
      // 没有 install 元数据的老数据归到 unknown：它会退回纯文字说明，
      // 而不是消失 —— 消失会让用户以为"这条不支持"，那是另一种假话。
      const m: InstallMethod = a.install?.method ?? 'unknown';
      const list = byMethod.get(m) ?? [];
      list.push(a);
      byMethod.set(m, list);
    }
    return GROUP_ORDER.filter(m => (byMethod.get(m)?.length ?? 0) > 0).map(m => ({
      method: m,
      items: byMethod.get(m)!,
    }));
  }, [pending]);

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-6"
      style={{ backgroundColor: 'var(--tc-mask-soft)' }}
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
      data-get-agents-overlay
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="tc-get-agents-title"
        className="tc-dialog tc-dialog-large tc-pop-in flex w-full max-w-[560px] flex-col overflow-hidden rounded-2xl"
        data-get-agents
      >
        <div
          className="flex shrink-0 items-start gap-3 px-5 pb-4 pt-5"
          style={{ borderBottom: '1px solid var(--tc-divider)' }}
        >
          <div className="min-w-0 flex-1">
            <h2
              id="tc-get-agents-title"
              className="text-title-lg font-semibold"
              style={{ color: 'var(--td-text-color-primary)' }}
            >
              获取 Agent
            </h2>
            <p
              className="mt-1 text-secondary"
              style={{ color: 'var(--td-text-color-secondary)' }}
            >
              这些命令行工具不在安装包里，需要装到你的机器上
            </p>
          </div>
          <span
            className="shrink-0 pt-1 text-secondary"
            style={{ color: 'var(--td-text-color-placeholder)' }}
            data-get-agents-count
          >
            已就绪 {readyCount} / {agents.length}
          </span>
          <button
            type="button"
            ref={closeRef}
            onClick={onClose}
            aria-label="关闭"
            data-dialog-close
            className="tc-icon-btn shrink-0"
            style={{ color: 'var(--td-text-color-secondary)' }}
          >
            <X size={16} />
          </button>
        </div>

        <div
          ref={scrollRef}
          className="tc-scroll-fade min-h-0 flex-1 overflow-y-auto"
          data-fade={overflowing ? '1' : undefined}
        >
          {/* 已从列表移除：用户自己隐藏的内置 Agent，一行一个「重新添加」。
              与下面的安装分组无关 —— 它们不缺安装、不缺 Key，缺的只是一次恢复。 */}
          {hiddenAgents.length > 0 && (
            <section data-get-agents-hidden-group>
              <div
                className="sticky top-0 z-10 flex items-baseline gap-2 px-5 py-2 text-secondary"
                style={{
                  backgroundColor: 'var(--tc-surface-raised, transparent)',
                  color: 'var(--td-text-color-placeholder)',
                  backdropFilter: 'blur(6px)',
                }}
              >
                <span style={{ color: 'var(--td-text-color-secondary)', fontWeight: 500 }}>
                  已从列表移除
                </span>
                <span>{hiddenAgents.length} 条</span>
                <span>· 点「重新添加」放回 Agent 列表</span>
              </div>
              {hiddenAgents.map(a => (
                <div
                  key={a.id}
                  className="mx-5 mb-2 flex items-center gap-2.5 rounded-xl px-4 py-3"
                  style={{
                    backgroundColor: 'var(--tc-surface-raised)',
                    border: '1px solid var(--tc-edge)',
                  }}
                  data-get-agents-hidden-row={a.id}
                >
                  <AgentAvatar
                    id={a.id}
                    name={a.name}
                    icon={a.icon}
                    src={a.logoUrl}
                    color={a.color}
                    availability={a.status.availability}
                    size={28}
                  />
                  <span
                    className="min-w-0 flex-1 truncate text-body"
                    style={{ color: 'var(--td-text-color-primary)' }}
                  >
                    {a.name}
                  </span>
                  <span className="shrink-0 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                    {availabilityLabelOf(a)}
                  </span>
                  {onRestore && (
                    <TcButton
                      className="shrink-0"
                      onClick={() => onRestore(a.id)}
                      data-get-agents-restore={a.id}
                    >
                      <RotateCcw size={12} />
                      重新添加
                    </TcButton>
                  )}
                </div>
              ))}
            </section>
          )}

          {groups.length === 0 ? (
            /* 只有「既没有可安装项、也没有隐藏项」时才是真的空 */
            hiddenAgents.length === 0 ? (
              <div
                className="px-5 py-10 text-center text-secondary"
                style={{ color: 'var(--td-text-color-secondary)' }}
                data-get-agents-empty
              >
                名单里的 Agent 都已在通讯录中，没有需要获取的条目
              </div>
            ) : null
          ) : (
            groups.map(g => (
              <section key={g.method} data-get-agents-group={g.method}>
                <div
                  className="sticky top-0 z-10 flex items-baseline gap-2 px-5 py-2 text-secondary"
                  style={{
                    backgroundColor: 'var(--tc-surface-raised, transparent)',
                    color: 'var(--td-text-color-placeholder)',
                    backdropFilter: 'blur(6px)',
                  }}
                >
                  <span style={{ color: 'var(--td-text-color-secondary)', fontWeight: 500 }}>
                    {GROUP_TITLE[g.method]}
                  </span>
                  <span>{g.items.length} 条</span>
                  <span>· {GROUP_HINT[g.method]}</span>
                </div>
                {g.items.map(a => {
                  const meta = agentStatusViewOf(a);
                  return (
                    <div
                      key={a.id}
                      className="mx-5 mb-2 overflow-hidden rounded-xl"
                      style={{
                        backgroundColor: 'var(--tc-surface-raised)',
                        // A115 续：安装卡描边 --tc-edge（4.5% 墨）—— 弹窗里
                        // 的内容卡，靠 raised 底色分层，描边只兜底。
                        border: '1px solid var(--tc-edge)',
                      }}
                      data-get-agents-row={a.id}
                    >
                      <div className="flex items-center gap-2.5 px-4 pt-3">
                        <AgentAvatar
                          id={a.id}
                          name={a.name}
                          icon={a.icon}
                          src={a.logoUrl}
                          color={a.color}
                          availability={a.status.availability}
                          size={28}
                        />
                        {onViewDetail ? (
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onViewDetail(a.id);
                            }}
                            className="min-w-0 flex-1 truncate text-left text-body"
                            style={{ color: 'var(--td-text-color-primary)' }}
                            data-get-agents-open={a.id}
                          >
                            {a.name}
                          </button>
                        ) : (
                          <span
                            className="min-w-0 flex-1 truncate text-body"
                            style={{ color: 'var(--td-text-color-primary)' }}
                          >
                            {a.name}
                          </span>
                        )}
                        <span
                          className="shrink-0 text-caption"
                          style={{ color: meta.color }}
                        >
                          {availabilityLabelOf(a)}
                        </span>
                      </div>
                      <InstallCard
                        agent={a}
                        bare
                        onReprobe={onReprobe}
                        onOpenCredential={onOpenCredential}
                      />
                    </div>
                  );
                })}
              </section>
            ))
          )}

          {/* A210「即将接入」独立分组。
              不进 groups、不进 isInstallable、不渲染 InstallCard、整行没有
              点击事件 —— 占位条目装不上，画一个安装按钮比不展示更伤。
              文案不给日期不给版本：这是规划展示，不是交付承诺。 */}
          {comingSoon.length > 0 && (
            <section data-coming-soon-group>
              <div
                className="sticky top-0 z-10 flex items-baseline gap-2 px-5 py-2 text-secondary"
                style={{
                  backgroundColor: 'var(--tc-surface-raised, transparent)',
                  color: 'var(--td-text-color-placeholder)',
                  backdropFilter: 'blur(6px)',
                }}
              >
                <span style={{ color: 'var(--td-text-color-secondary)', fontWeight: 500 }}>
                  即将接入
                </span>
                <span>{comingSoon.length} 条</span>
                <span>· 规划展示，不含交付承诺</span>
              </div>
              {comingSoon.map(a => (
                <div
                  key={a.id}
                  className="mx-5 mb-2 overflow-hidden rounded-xl px-4 py-3"
                  style={{
                    backgroundColor: 'var(--tc-surface-raised)',
                    border: '1px solid var(--tc-edge)',
                    opacity: 0.72,
                  }}
                  data-coming-soon-row={a.id}
                  data-coming-soon-selectable="0"
                >
                  <div className="flex items-baseline gap-2">
                    <span
                      className="min-w-0 flex-1 truncate text-body"
                      style={{ color: 'var(--td-text-color-secondary)' }}
                    >
                      {a.name}
                    </span>
                    <span
                      className="shrink-0 text-caption"
                      style={{ color: 'var(--td-text-color-placeholder)' }}
                    >
                      {COMING_SOON_STATUS_LABEL[a.status]}
                    </span>
                  </div>
                  <div
                    className="mt-1 text-caption"
                    style={{ color: 'var(--td-text-color-placeholder)' }}
                  >
                    {a.vendor} · {COMING_SOON_TIER_LABEL[a.tier]}
                  </div>
                  <div
                    className="mt-1 text-caption"
                    style={{ color: 'var(--td-text-color-placeholder)' }}
                  >
                    {a.reason}
                  </div>
                </div>
              ))}
            </section>
          )}
        </div>

        <div
          className="flex shrink-0 items-center gap-3 px-5 py-3"
          style={{ borderTop: '1px solid var(--tc-divider)' }}
        >
          <span
            className="min-w-0 flex-1 text-secondary"
            style={{ color: 'var(--td-text-color-placeholder)' }}
          >
            装完点重新检测，状态立刻更新，不用重启应用
          </span>
          {onReprobe && (
            <TcButton
              onClick={onReprobe}
              data-get-agents-reprobe
            >
              <RefreshCw size={12} />
              重新检测
            </TcButton>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
