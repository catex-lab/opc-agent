import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { AlertTriangle, Check, Info, Loader2, Minus, RefreshCw, RotateCw } from 'lucide-react';
import { InstallCard } from './InstallCard';
import { VendorComponentRow } from './VendorComponentCard';
import { AgentCredentialEditor } from './AgentCredentialEditor';
import { InfoHint } from './InfoHint';
import {
  describeProbeFeedback,
  describeProbeRoundItem,
  probeRoundItemOf,
  type AgentProbeFeedback,
  type ProbeRoundSnapshot,
} from '../agentProbe';
import { describeProvenance, asProvenance } from '../../shared/provenance';
import {
  SESSION_CAPABILITIES,
  SESSION_CAPABILITY_META,
  canUse,
  capabilityReason,
} from '../../shared/agent-capabilities';
import { subscribeCredentialChanges } from '../lib/credentialEvents';
import { useAgentLogin } from '../agentLogin';
import { agentStatusCopy } from '../agentStatusCopy';
import {
  CAPABILITY_META,
  EVENT_CAPABILITY_META,
  EVENT_CAPABILITY_ORDER,
  REGION_META,
  SURFACE_META,
  type AgentAccount,
  type RegisteredAgent,
} from '../types';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { TcButton } from './TcButton';

/**
 * Agent 资料的信息区块 —— 资料页（AgentDetailPanel）与详情弹窗
 * （AgentDetailModal）共用同一份。
 *
 * 之所以抽出来：「这个 Agent 能干什么、为什么连不上」是同一个问题，
 * 只是两个入口：通讯录里点开是一整页，聊天里点「⋯ → Agent 详情」是
 * 一层弹窗。如果各写一份，两处的字段迟早会漂移 —— 弹窗里少一行
 * 「上次错误」，或者资料页多一个「接入说明」，用户就会觉得
 * 「同一个 Agent 怎么两个说法」。
 *
 * 所以这里只定义**内容**（有哪些字段、按什么顺序、怎么排版），
 * 容器（整页 / 弹窗）、头部（大头像 / 紧凑行）、底部操作留给调用方。
 *
 * ## A115 排版刻度（反馈「文字、组件大小不统一」）
 *
 * 这一页原来同时存在四种「差不多大的小字」：`text-caption`(11)、
 * `text-secondary`(12)、裸 `text-[12px]`、以及 chip 上**一个字号类都没写**
 * （于是落到浏览器默认 16px，比旁边的能力 chip 大出一号）。同屏并排时
 * 就是原话里的「大小不一」。
 *
 * 现在整页只留三级字号，改字号只改这里：
 *
 *   区块标题   `tc-section-title`   15px / 600   —— 每个 section 的 h3
 *   行标签/值  `text-body`          13px         —— DetailRow 的两列
 *   次级说明   `text-secondary`     12px         —— 副行、路径、提示语、chip
 *
 *  chip 与 DetailRow 的标签列宽度也从「各写一份」收成两个常量，
 * 免得下次加一块又引入第四种内边距 / 第五种列宽。
 */
export function AgentDetailSections({
  agent,
  onSelectAgent,
  onReprobe,
  probing,
  probeFeedback,
  onCancelProbe,
  probeRound,
  onCheckUpdate,
  checkingUpdate,
  onUpgrade,
  upgrading,
  upgradeOutput,
  onCancelUpgrade,
  onRestart,
  onOpenCredential,
}: {
  agent: RegisteredAgent;
  /**
   * 装完之后重新探测。**可选** —— 弹窗里不给这个回调（那里是「看一眼就走」）。
   * A177：参数是 agentId，调用方只会探测**这一个**条目。
   */
  onReprobe?: (agentId: string) => void;
  /** 当前 Agent 是否正在探测（按钮 loading + 禁用重复点击） */
  probing?: boolean;
  /** 当前 Agent 最近一次单探测的反馈（时间戳 / 耗时 / 失败原因） */
  probeFeedback?: AgentProbeFeedback;
  /** 取消当前 Agent 正在进行的探测（P1）。不传则探测中不画取消按钮 */
  onCancelProbe?: (agentId: string) => void;
  /** 当前探测轮次进度（P1）：用于展示该条目的排队 / 重试 / 失败可重试状态 */
  probeRound?: ProbeRoundSnapshot | null;
  /** 版本更新「重查」（2026-11-29）。不传则失败态不画重查按钮（弹窗版只读） */
  onCheckUpdate?: (agentId: string) => void;
  /** 当前 Agent 是否正在重查版本更新（按钮 loading + 禁用重复点击） */
  checkingUpdate?: boolean;
  /**
   * 「一键代跑升级」（2026-11-29 用户拍板）。不传则「有更新」徽标保持纯展示
   * （弹窗版只读）；服务端对脚本安装/vendor 型有同源守卫，双保险。
   */
  onUpgrade?: (agentId: string) => void;
  /** 本 Agent 是否正在后台静默升级（版本行显示闪烁箭头） */
  upgrading?: boolean;
  /** 升级输出尾巴（版本行显示最近一行进度） */
  upgradeOutput?: string;
  /** 中止本 Agent 的后台升级 */
  onCancelUpgrade?: (agentId: string) => void;
  /** 重启常驻连接（仅 ACP / SDK 适配器传入；CLI 类不显示入口） */
  onRestart?: () => void;
  /** 跳设置页对应凭据行（`method:'key'` 的条目用） */
  onOpenCredential?: (agentId: string) => void;
  /**
   * 点同族条目跳过去。**可选** —— 通讯录资料页能跳（`App` 直接换 `detailAgentId`），
   * 聊天里的详情弹窗跳不了（换了 Agent 就脱离了当前会话的上下文）。
   * 不传就只渲染纯文本，不假装可点。
   */
  onSelectAgent?: (agentId: string) => void;
}) {
  const { t, locale } = useTranslation();
  const capabilities = agent.capabilities
    .map(cap => ({ key: cap, meta: CAPABILITY_META[cap] }))
    .filter((c): c is { key: typeof c.key; meta: NonNullable<typeof c.meta> } => !!c.meta);

  /** 状态文案统一走 token 层：主行只有结论，解释性文字只在必要时出现 */
  const statusCopy = agentStatusCopy(agent);

  /**
   * 账号与权益（A152）。按需拉 `/api/agents/:id/account`，不塞进名册接口 ——
   * 这份数据要读每个 Agent 的凭据/配置文件，不该跟着 30 秒一次的名册刷新走。
   *
   * 拿不到（null）时整块不渲染：读不到 ≠ 没有账号，摆一行「未知」只会误导。
   */
  const account = useAgentAccount(agent.id);

  // A222：登录流完成后只刷新这一个条目。`onReprobe` 在弹窗里可能没有；
  // 那种场合靠服务端 onSettled 的强制重探 + 名册轮询把状态带回来。
  const login = useAgentLogin(agent.id, agent.status.authUrl, ok => {
    if (ok) onReprobe?.(agent.id);
  });

  // A115：整页共用的排版刻度（理由见文件头）。值写成常量而不是散在 JSX 里，
  // 是为了让「加一块新内容」时直接抄这两个名字，不会再长出第四种规格。
  /** 信息行的左右内边距 —— 四个卡片容器、InstallCard、localSiblings 同一值 */
  const ROW_X = 'px-4';
  /** 信息行的上下内边距 */
  const ROW_Y = 'py-3';
  /** 标签列宽度：DetailRow 与 localSiblings 的手写标签共用，两列才对得齐 */
  const LABEL_W = 'w-[76px]';
  /** 卡片（装信息行的容器）与卡片内的子卡：相邻两档，不引入第三种圆角 */
  const CARD = 'rounded-xl';
  const CARD_INNER = 'rounded-lg';
  /** chip：能力 / 过程能力两种 chip 必须同规格，否则同屏并排会一大一小 */
  const CHIP = 'rounded-md px-2 py-1 text-secondary';

  // ── 能力概览（2026-11-26 UI 收口）──
  // 「过程能力」与「可承接的任务」原来是两个独立 section，各带自己的标题，
  // 垂直空间主要耗在后者：每条 skill 是「名称 + 描述 + tags」三行。现在合并成
  // 一个 section、一张卡、两行（76px 标签列与上半部分同构），默认只露结论：
  //   · 过程能力行 —— 支持项 chip 直接可见；不支持项视觉上收起（display:none），
  //     收进「+N 项不支持」展开钮。
  //   · 可承接任务行 —— 只露任务名；描述与 tags 收进「展开说明」。
  // a126 的 DOM 契约原样保留：7 个 data-event-capability chip、
  // data-supported / data-observed / data-observed-capabilities 全都在 ——
  // 折叠只许用 hidden 类，不许以不渲染的方式实现，否则闸门看到的是残缺清单。
  const [showUnsupportedCaps, setShowUnsupportedCaps] = useState(false);
  /** 其他版本卡的「展开说明」（2026-11-29 证据收纳）：默认只给两行 */
  const [showSiblingDetails, setShowSiblingDetails] = useState(false);
  const [showSkillDetail, setShowSkillDetail] = useState(false);
  /** P1：该 Agent 在当前探测轮次里的条目（没有则 undefined） */
  const roundItem = probeRoundItemOf(probeRound, agent.id);
  // 同族跳转会换 agent prop 而不重挂组件：上一个 Agent 的展开选择不该带过去
  useEffect(() => {
    setShowUnsupportedCaps(false);
    setShowSkillDetail(false);
  }, [agent.id]);

  /** `undefined`（后端没声明）时过程能力行不渲染 —— 那是「不知道」，不是「不支持」 */
  const capRowVisible = Boolean(agent.eventCapabilities || agent.observedCapabilities);
  const declaredCaps = agent.eventCapabilities ?? [];
  const observedProfile = agent.observedCapabilities;
  const observedCaps = observedProfile?.observed ?? [];
  const observedCapSet = new Set(observedCaps);
  const undeclaredCaps = observedCaps.filter(k => !declaredCaps.includes(k));
  const unsupportedCaps = EVENT_CAPABILITY_ORDER.filter(k => !declaredCaps.includes(k));

  const skills = agent.skills ?? [];
  /** 有没有可展开的内容：全是裸名字时「展开说明」就是假控件，不渲染 */
  const skillsHaveDetail = skills.some(
    s => Boolean(s.description) || (s.tags?.length ?? 0) > 0,
  );

  // ── 身份（A68）──
  const surfaceLabel = agent.surface ? SURFACE_META[agent.surface]?.label : undefined;
  const regionMeta = agent.region ? REGION_META[agent.region] : undefined;
  /**
   * 区域文案的优先级：**后端下发的 `regionName`（厂商官方口径）** > 通用兜底。
   *
   * 「名称显示以官方为准」就落在这个优先级上：腾讯叫「国内版」、Kimi 叫「中国站」，
   * 我们不自创统一叫法去覆盖它们；只有后端没给（老夹具）时才退回通用说法。
   */
  const regionText = agent.regionName
    ? regionMeta?.badge
      ? `${agent.regionName}（${regionMeta.badge}）`
      : agent.regionName
    : regionMeta?.label;
  /**
   * 什么时候显示「获取」卡片（A71）。
   *
   * 分两类，因为**缺的东西不一样**：
   *
   * - `method:'key'`（豆包 / Kimi / WorkBuddy）：这类由本应用直接发 HTTP 或走内置 SDK，
   *   机器上什么都不用装，缺的只是一份凭据 —— 它的状态就是 `needs-auth`。
   *   所以这一类恰好在 `needs-auth` 时出现。
   * - 其余（npm / script / installer）：只有「机器上没有（`not-installed`）」或
   *   「装了但起不来（`needs-setup`，npm 占位脚本的典型症状）」时才出现。
   *   **`needs-auth` 时绝不出现** —— 那时工具已经装好了，只差登录，
   *   给下载按钮会让用户去重装一个本来没坏的东西，越修越乱。
   *
   * 这条不对称的边界由 `verify:header-contacts` 的两个反例断言守着：
   * 一个 CLI 类条目在 `needs-auth` 下不许出现下载按钮；
   * 一个 `key` 类条目在 `needs-auth` 下**必须**出现「填写 API Key」。
   */
  const isKeyOnly = agent.install?.method === 'key';
  const showInstallCard = isKeyOnly
    ? agent.status.availability === 'needs-auth'
    : agent.status.availability === 'not-installed' ||
      agent.status.availability === 'needs-setup';

  const hasIdentity = Boolean(
    agent.familyName ||
      surfaceLabel ||
      regionText ||
      agent.authScopeName ||
      (agent.endpointHosts && agent.endpointHosts.length > 0) ||
      (agent.localSiblings && agent.localSiblings.length > 0) ||
      agent.lastRequest
  );
  /**
   * 同族关系 —— 资料页最值钱的一句话。
   *
   * 用户看到名册里两个 Kimi 时的真实疑问不是「它们叫什么」，而是
   * 「是不是一回事、额度算谁的」。答案只能来自**对方**的 `authScope`：
   * 相同 = 共用账号（额度同池），不同 = 额度不互通。
   *
   * 名字做成可点（`data-family-jump`）：同族两条本来就容易让人以为「少了一个」，
   * 能直接跳过去比读一句「与某某同族」有用。跳不了时（弹窗）退回纯文本，
   * **不做看起来能点其实没反应的假控件**。
   */
  const peers = agent.familyPeers ?? [];
  const sameScopePeers = peers.filter(p => p.authScope && p.authScope === agent.authScope);
  const otherScopePeers = peers.filter(p => !p.authScope || p.authScope !== agent.authScope);

  const peerNames = (list: typeof peers) =>
    list.map((p, i) => (
      <span key={p.id}>
        {i > 0 && '、'}
        {onSelectAgent ? (
          <button
            type="button"
            data-family-jump={p.id}
            onClick={() => onSelectAgent(p.id)}
            className="underline decoration-dotted underline-offset-2"
            style={{ color: 'var(--td-brand-color)' }}
          >
            {p.name}
          </button>
        ) : (
          p.name
        )}
      </span>
    ));

  const relationship: ReactNode =
    peers.length === 0 ? null : (
      <>
        {sameScopePeers.length > 0 && (
          <>
            与 {peerNames(sameScopePeers)} 共用同一账号（额度同池），区别在产品形态或代际
          </>
        )}
        {sameScopePeers.length > 0 && otherScopePeers.length > 0 && '；'}
        {otherScopePeers.length > 0 && (
          <>与 {peerNames(otherScopePeers)} 属同一厂商，但账号与额度不互通</>
        )}
      </>
    );

  return (
    <>
      {/* 基本信息。D1-2（审查报告）：原来的「重新探测」是一整行操作，
          夹在状态 / 版本 / 接入方式三行信息表中间 —— 信息卡里混操作行，
          读的时候容易把它当成又一条字段。现在按钮移到卡头右侧
          （探测反馈仍然在卡下方给一行，只有真有反馈时才出现）。 */}
      <section className="mt-6 first:mt-0">
        <div className="mb-2 flex items-center justify-between gap-3">
          <h3 className="tc-section-title">{t('agentDetail.section.basic')}</h3>
          {(onReprobe || onRestart) && (
            <div className="flex shrink-0 items-center gap-2">
              {probing && onCancelProbe && (
                <TcButton
                  className="shrink-0"
                  onClick={() => onCancelProbe(agent.id)}
                  data-agent-probe-cancel
                  data-tip="取消这次探测（已完成的其它条目不受影响）"
                >
                  取消
                </TcButton>
              )}
              {onReprobe && (
                <TcButton
                  className="shrink-0"
                  onClick={() => onReprobe(agent.id)}
                  disabled={probing}
                  aria-busy={probing}
                  data-agent-reprobe
                  data-tip="只探测当前条目，其他 Agent 的状态与时间戳保持不变"
                >
                  {probing ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <RefreshCw size={14} />
                  )}
                  {probing ? '探测中…' : '重新探测'}
                </TcButton>
              )}
              {onRestart && (
                <TcButton
                  className="shrink-0"
                  onClick={onRestart}
                  data-agent-restart
                  data-tip="回收常驻进程并按当前配置重建连接（有任务在跑时会拒绝）"
                >
                  <RotateCw size={14} />
                  重启连接
                </TcButton>
              )}
            </div>
          )}
        </div>
        <div className={`tc-detail-rows overflow-hidden ${CARD}`} style={{ backgroundColor: 'var(--td-bg-color-container)' }}>
          <DetailRow
            label="状态"
            // 状态词永远在第一位；结论与排查提示分层由 agentStatusCopy 统一裁定
            // —— 它是所有 Agent 共用的唯一出口，新增适配器不必再各自拼句子。
            value={
              <span>
                {statusCopy.primary}
                {statusCopy.detail && (
                  <span
                    className="mt-1 block text-secondary"
                    style={{ color: 'var(--td-text-color-placeholder)' }}
                    data-agent-status-detail
                  >
                    {statusCopy.detail}
                  </span>
                )}
              </span>
            }
          />
          {/* 启动只做探测：探测 ready 即「在线」，不再因为「还没做过真实检测」
              而降级成「未验证」。手动「真实检测」的结论由 agentStatusCopy 统一裁决。 */}
          {/* 每个非 ready 的 Agent 都给一句「怎么恢复」：401/403 去重登、
              429 是额度/限流、ENOENT 是没装好。文案由后端按 id 下发，
              前端不做猜测（自建 Agent 也有兜底话术）。 */}
          {agent.status.availability !== 'ready' && agent.recoveryHint && (
            <DetailRow label="怎么恢复" value={agent.recoveryHint} />
          )}
          {/* A177 探测反馈：按钮已上移到卡头，反馈结果仍贴在卡下方 ——
              只在「正在探测 / 有反馈 / 轮次里有待重试或失败条目」时出现，空闲时不占一行。 */}
          {onReprobe &&
            (probing ||
              probeFeedback ||
              (roundItem && roundItem.phase !== 'done')) && (
            <div
              className={`${ROW_X} ${ROW_Y} border-t`}
              style={{ borderColor: 'var(--tc-edge)' }}
              data-agent-probe-row
            >
              <div
                className="text-secondary break-words"
                style={{ color: 'var(--td-text-color-placeholder)' }}
                data-agent-probe-result
                data-agent-probe-state={
                  probing ? 'probing' : probeFeedback?.state === 'done' ? 'done' : 'idle'
                }
              >
                {probing
                  ? describeProbeFeedback({ state: 'probing' })
                  : describeProbeFeedback(probeFeedback) || ''}
              </div>
              {/* P1：轮次条目状态（排队 / 第 N 次重试 / 失败可重试 / 已取消）。
                  与上面的单探测反馈分开：反馈说「上一次点了之后发生了什么」，
                  这里说「后台轮次现在跑到哪了」。 */}
              {roundItem && roundItem.phase !== 'done' && (
                <div
                  className="mt-0.5 text-secondary break-words"
                  style={{ color: 'var(--td-text-color-placeholder)' }}
                  data-agent-probe-round-item={roundItem.phase}
                  data-agent-probe-attempt={roundItem.attempt}
                  data-agent-probe-retryable={roundItem.retryable ? '1' : '0'}
                >
                  {describeProbeRoundItem(roundItem)}
                </div>
              )}
            </div>
          )}
          {/* 需要登录时给一个一键入口。
              地址由探测以结构化字段给出，不从文案里抠 URL；
              target=_blank 会被主进程的 setWindowOpenHandler 转交
              系统浏览器打开（不在应用内开新窗口）。 */}
          {agent.status.availability === 'needs-auth' && agent.status.authUrl && (
            <div className={`${ROW_X} ${ROW_Y}`}>
              <TcButton
                intent="primary"
                data-agent-login-btn
                disabled={!login.canOpen}
                onClick={login.openLogin}
              >
                去登录 {agent.name}
              </TcButton>
              {login.label && (
                <div
                  className="mt-1 text-secondary"
                  data-agent-login-state={login.phase}
                  style={{ color: 'var(--td-text-color-secondary)' }}
                >
                  {login.label}
                </div>
              )}
            </div>
          )}
          <DetailRow
            label="版本"
            value={
              <VersionValue
                agent={agent}
                onCheckUpdate={onCheckUpdate}
                checking={checkingUpdate}
                onUpgrade={onUpgrade}
                upgrading={upgrading}
                upgradeOutput={upgradeOutput}
                onCancelUpgrade={onCancelUpgrade}
              />
            }
          />
          <DetailRow label="接入方式" value={kindLabel(agent.kind)} />
          {/* A71：没装（或装了起不来）时仍由「获取」卡片承担具体安装说明；
              已装状态的接入方式只留结论，不再重复一段灰色散文。 */}
          {/* A71：没装（或装了起不来）时，把「接入说明」这句散文升级成「获取」卡片。
              为什么只在这两个状态下出现：`needs-auth` 是"已经装好了、只差登录"，
              这时候给下载按钮会把用户引去重装一个本来就没坏的东西 —— 越修越乱。
              `ready` 更不用说。这条边界由 verify:header-contacts 的反例断言守着。 */}
          {showInstallCard && (
            <div
              className="border-t"
              /* A115 续：分区间的分隔线走 --tc-edge（4.5% 墨）——
                 「边界保险」档。安装卡有自己的底色，不需要 10% 的墨线。 */
              style={{ borderColor: 'var(--tc-edge)' }}
              data-agent-install
            >
              {/* A222：删掉「获取」这个常驻小标签 —— 下面那张卡有命令、有安装
                  按钮、有来源核实，布局本身已经说清这是什么，不需要再挂个标题。 */}
              <InstallCard
                agent={agent}
                onReprobe={onReprobe}
                /* key 类 Agent：详情页就地展开凭据编辑器，不再弹去设置页。
                   不传 onOpenCredential，InstallCard 就不会画「填写 API Key」
                   跳转按钮 —— 编辑器自己就是入口。 */
                onOpenCredential={isKeyOnly ? undefined : onOpenCredential}
              />
            </div>
          )}

          {/* 瘦身批次 2：Codex 的运行组件按需下载。
              组件已就绪或不适用时本行返回 null，其他 Agent 布局不变。
              Claude 2026-12-27 改走 CLI 通道（用户自装 claude-code），不再需要
              这条 320MB 的 SDK 运行组件，因此 cli 类型不显示该行。 */}
          {agent.kind !== 'cli' && (
            <VendorComponentRow
              agentId={agent.id}
              onInstalled={onReprobe ? () => onReprobe(agent.id) : undefined}
            />
          )}

          {/* key 类 Agent：就地凭据配置（取 / 存 / 清 + 连通性 + 模型）。
              不论 availability 是什么都显示 —— 已配置时用户可能想换 Key 或
              测连通性，未配置时这就是唯一入口。编辑器与设置页「登录配置」
              是同一块代码、同一份数据。 */}
          {isKeyOnly && (
            <div
              className="border-t"
              style={{ borderColor: 'var(--tc-edge)' }}
              data-agent-credential-inline
            >
              {/* A222：同理删掉「凭据配置」小标签；编辑器自己的输入框标签
                  已经说明这一块管什么。
                  ROW_Y：与其它详情行同档的上下 12px 留白。此前只套了
                  ROW_X，输入框/保存按钮的上下边缘直接贴住分隔线，视觉上
                  像被挤到边框（实测 input.bottom == 容器.bottom）。 */}
              <div className={`${ROW_X} ${ROW_Y}`}>
                <AgentCredentialEditor
                  agentId={agent.id}
                  onSaved={onReprobe ? () => onReprobe(agent.id) : undefined}
                />
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 身份（A68）：把「这是哪个产品、哪个区、算谁的额度」一次说清。
          没有这些字段时整块不出现 —— 老后端 / 老夹具下不显示「未知」，
          宁可不显示，也不摆一行查不到的值。 */}
      {hasIdentity && (
        <section className="mt-6" data-agent-identity>
          <h3 className="tc-section-title mb-2">{t('agentDetail.section.identity')}</h3>
          <div className={`tc-detail-rows overflow-hidden ${CARD}`} style={{ backgroundColor: 'var(--td-bg-color-container)' }}>
            {agent.familyName && <DetailRow label="产品族" value={agent.familyName} />}
            {surfaceLabel && <DetailRow label="产品形态" value={surfaceLabel} />}
            {regionText && <DetailRow label="区域" value={regionText} />}
            {agent.authScopeName && <DetailRow label="账号体系" value={agent.authScopeName} />}
            {/* 端点用 mono：主机名是给人核对用的，等宽字体才不会把 l/1/O/0 看混 */}
            {agent.endpointHosts && agent.endpointHosts.length > 0 && (
              <DetailRow label="请求端点" value={agent.endpointHosts.join(' · ')} mono />
            )}
            {relationship && <DetailRow label="同族关系" value={relationship} />}
            {/* A69：上次实际请求走的账号体系（目前只有 zcode）。
                措辞必须是「上次请求」而不是「当前连接」—— 数据来自使用记录，
                zcode 的当前 provider 存在加密字段里读不出来。来源写在同一格里，
                免得有人把它当成实时状态。 */}
            {agent.lastRequest && (
              <DetailRow
                label="上次请求"
                value={
                  <>
                    {agent.lastRequest.accountLabel} · {agent.lastRequest.model}
                    {/* A115：`text-[12px]` → `text-secondary`（同一字号的唯一写法） */}
                    <span
                      className="mt-0.5 block text-secondary leading-relaxed"
                      style={{ color: 'var(--td-text-color-placeholder)' }}
                    >
                      {formatAgo(agent.lastRequest.at)} · 来源 {agent.lastRequest.source}
                    </span>
                  </>
                }
              />
            )}
            {/* A69：同厂、但没接入的另一个版本（PLAN §6 P2「存在性提示」）。
                这一段存在的意义是「别装作没看见」：用户机器上装着 ~/.qoder-cn 或
                ~/.workbuddy-ai 时，名册只有一个条目会让人以为「不支持」，甚至
                「现在这条就是国际版」。所以只陈述探测到的事实 + 为什么没接。
                **不放接入按钮** —— 真接入要先有第二份凭据，按一下就能完成的是假控件。 */}
            {agent.localSiblings && agent.localSiblings.length > 0 && (
              <div className={`${ROW_X} ${ROW_Y}`} data-local-siblings>
                {/* A115：标签列宽度与 DetailRow 共用 LABEL_W —— 这里原来自己写了
                    一份 `w-[76px]`，两份一旦漂移，「其他版本」四个字就和左边
                    各行的标签对不齐了。 */}
                <div className={`${LABEL_W} shrink-0 text-body`} style={{ color: 'var(--td-text-color-placeholder)' }}>
                  其他版本
                </div>
                <div className="mt-1 flex flex-col gap-2">
                  {agent.localSiblings.map(s => (
                    <div
                      key={s.id}
                      data-local-sibling={s.id}
                      className={`${CARD_INNER} px-3 py-2`}
                      style={{ backgroundColor: 'var(--td-bg-color-secondarycontainer)' }}
                    >
                      {/* 证据收纳（2026-11-29）：默认两行（谁 + 为什么没接入），
                          探测路径 / 详细证据 / 下一步收进「展开说明」——信息不删，
                          不再四行铺开。 */}
                      <div className="text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                        {s.name} · {s.regionName}
                      </div>
                      <div
                        className="mt-0.5 text-secondary leading-relaxed"
                        style={{ color: 'var(--td-warning-color)' }}
                        data-sibling-blocked
                      >
                        未接入：{s.blockedBy ?? s.evidence ?? '还没有可核实的接入条件'}
                      </div>
                      {(s.detectedPath || s.evidence || s.nextStep) && (
                        <button
                          type="button"
                          data-sibling-details-toggle
                          onClick={() => setShowSiblingDetails(v => !v)}
                          className="mt-1 text-secondary underline decoration-dotted underline-offset-2"
                          style={{ color: 'var(--td-text-color-placeholder)' }}
                        >
                          {showSiblingDetails ? '收起' : '展开说明'}
                        </button>
                      )}
                      {showSiblingDetails && (
                        <>
                          <div
                            className="mt-1 break-all font-mono text-secondary"
                            style={{ color: 'var(--td-text-color-placeholder)' }}
                          >
                            {s.detectedPath}
                          </div>
                          {s.evidence && (
                            <div
                              className="mt-1 text-secondary leading-relaxed"
                              style={{ color: 'var(--td-text-color-secondary)' }}
                            >
                              {s.evidence}
                            </div>
                          )}
                          {/* blockedBy 与 nextStep 是**互补**的两层信息：前者说缺什么，
                              后者说条件满足后怎么走。所以两个都渲染 —— 早期写成
                              `!s.blockedBy && s.nextStep` 会把「要另备凭据 + 备好后怎么做」
                              这后半句吞掉，用户只能看到问题看不到出路。 */}
                          {s.nextStep && (
                            <div
                              className="mt-1 text-secondary leading-relaxed"
                              style={{ color: 'var(--td-brand-color)' }}
                              data-sibling-next-step
                            >
                              {s.blockedBy ? '条件满足后' : '要接入'}：{s.nextStep}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* 账号与权益（A152）──
          用户报的两件事：①「打开详情页不知道登录的是哪个账号」；
          ②「ZCode 领了 Start Plan，应用里看不到、也选不了」。

          这一块只做**读**：zcode 的账号是加密的（读不到就明说读不到），
          套餐状态是本地缓存（带时间戳，过期就标注），能不能在这里切由
          `modelSelectable` 说 —— 能切的才写「能切」，其余给「去哪儿切」。

          为什么放在「身份」后面：「这是哪个产品」读完，紧接着要回答的
          就是「算谁的账号、领了什么」。 */}
      {account && (
        <section className="mt-6" data-agent-account>
          <h3 className="tc-section-title mb-2">{t('agentDetail.section.account')}</h3>
          <div
            className={`tc-detail-rows overflow-hidden ${CARD}`}
            style={{ backgroundColor: 'var(--td-bg-color-container)' }}
          >
            {/* P0：账号数据自报来源与时间。老服务端没给就明说「未知」，
                绝不因为拿不到数据就省掉 —— 省掉反而最像「实时」。 */}
            <div
              className={`${ROW_X} ${ROW_Y}`}
              data-account-provenance
              data-provenance-verified={asProvenance(account.provenance)?.verified ? '1' : '0'}
            >
              <p
                className="text-secondary leading-relaxed break-words"
                style={{ color: 'var(--td-text-color-placeholder)' }}
                data-tip={asProvenance(account.provenance)?.note}
              >
                {describeProvenance(account.provenance)}
              </p>
            </div>
            {account.identity && (
              <DetailRow
                label="当前登录"
                value={
                  account.identity.email || account.identity.name ? (
                    <>
                      {account.identity.name}
                      {account.identity.name && account.identity.email ? ' · ' : ''}
                      {/* 邮箱必须掩码：详情页是会被截图分享的地方 */}
                      {account.identity.email ? maskEmail(account.identity.email) : ''}
                      <span
                        className="mt-0.5 block text-secondary leading-relaxed"
                        style={{ color: 'var(--td-text-color-placeholder)' }}
                      >
                        {[account.identity.planLabel, account.identity.source].filter(Boolean).join(' · ')}
                      </span>
                    </>
                  ) : (
                    <>
                      {account.identity.unavailableReason || '读不到账号信息'}
                      <span
                        className="mt-0.5 block text-secondary leading-relaxed"
                        style={{ color: 'var(--td-text-color-placeholder)' }}
                      >
                        来源 {account.identity.source}
                      </span>
                    </>
                  )
                }
              />
            )}

            {/* 当前套餐：按 provider family 一行。这是回答「登录的是哪个账号」
                最接近事实的部分 —— 账号名读不到，但「选中了哪套订阅」读得到。 */}
            {account.currentSelection && account.currentSelection.length > 0 && (
              <DetailRow
                label="当前套餐"
                value={
                  <>
                    {account.currentSelection.map(s => (
                      <span key={s.family} className="block" data-account-selection={s.family}>
                        {s.familyLabel}：{s.kindLabel} → {s.providerName}
                        <span
                          className="mt-0.5 block text-secondary leading-relaxed"
                          style={{
                            color: s.effective ? 'var(--td-brand-color)' : 'var(--td-warning-color)',
                          }}
                        >
                          {s.effective ? '生效中' : `未生效 · ${s.detail || '状态未知'}`}
                        </span>
                      </span>
                    ))}
                  </>
                }
              />
            )}

            {/* 已领取权益：套餐 → 状态 → 含哪些模型 → 是否生效。
                这四个字段是「能不能用、为什么不能用」的全部证据。 */}
            {account.plans.length > 0 && (
              <div className={`${ROW_X} ${ROW_Y}`} data-agent-account-plans>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-body" style={{ color: 'var(--td-text-color-placeholder)' }}>
                    已领取权益
                  </span>
                  {/* 缓存时间必须写在数据旁边，否则「未订阅」会被当成事实 */}
                  {account.checkedAt && (
                    <span
                      className="text-secondary"
                      data-account-checked-at
                      style={{
                        color: account.stale ? 'var(--td-warning-color)' : 'var(--td-text-color-placeholder)',
                      }}
                    >
                      数据 {formatAgo(account.checkedAt)}
                      {account.stale ? '（已过期，仅供参考）' : ''}
                    </span>
                  )}
                </div>
                <div className="mt-2 flex flex-col gap-2">
                  {account.plans.map(plan => (
                    <div
                      key={plan.id}
                      data-agent-plan={plan.id}
                      data-plan-status={plan.status}
                      data-plan-effective={plan.effective ? '1' : '0'}
                      className={`${CARD_INNER} px-3 py-2`}
                      style={{ backgroundColor: 'var(--td-bg-color-secondarycontainer)' }}
                    >
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span
                          className="text-body font-medium"
                          style={{
                            color:
                              plan.status === 'active'
                                ? 'var(--td-text-color-primary)'
                                : 'var(--td-text-color-secondary)',
                          }}
                        >
                          {plan.name}
                        </span>
                        <span
                          className="text-secondary"
                          style={{ color: 'var(--td-text-color-placeholder)' }}
                        >
                          {plan.detail || (plan.status === 'active' ? '可用' : '状态未知')}
                        </span>
                        {plan.effective && (
                          <span className="text-secondary" style={{ color: 'var(--td-brand-color)' }}>
                            生效中
                          </span>
                        )}
                        {/* 「已选」与「未生效」同时出现，正是用户报的那个状态 ——
                            必须两个词都写出来，只写一个都会掩盖另一半 */}
                        {plan.selected && !plan.effective && (
                          <span className="text-secondary" style={{ color: 'var(--td-warning-color)' }}>
                            已选，未生效
                          </span>
                        )}
                      </div>
                      {plan.models.length > 0 && (
                        <div
                          className="mt-1 text-secondary leading-relaxed"
                          style={{ color: 'var(--td-text-color-placeholder)' }}
                        >
                          含 {plan.models.join(' · ')}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {account.note && (
            <p
              className="mt-2 text-secondary leading-relaxed"
              data-account-note
              style={{ color: 'var(--td-text-color-placeholder)' }}
            >
              {account.note}
            </p>
          )}
          <p
            className="mt-1 text-secondary leading-relaxed"
            data-account-model-note
            style={{ color: 'var(--td-text-color-placeholder)' }}
          >
            {account.modelNote}
          </p>
          {account.switchHint && (
            <p
              className="mt-1 text-secondary leading-relaxed"
              data-account-switch-hint
              style={{ color: 'var(--td-brand-color)' }}
            >
              {account.switchHint}
            </p>
          )}
        </section>
      )}

      {/* 擅长领域 */}
      {capabilities.length > 0 && (
        <section className="mt-6">
          <h3 className="tc-section-title mb-2">{t('agentDetail.section.expertise')}</h3>
          <div className="flex flex-wrap gap-2">
            {capabilities.map(({ key, meta: cm }) => (
              <span
                key={key}
                className={CHIP}
                data-capability={key}
                /* A159：底色从同一个令牌算 —— CAPABILITY_META 的颜色是
                   `var(--tc-cap-*)`，不能再用 `${cm.color}18` 拼十六进制后缀。 */
                style={{
                  backgroundColor: `color-mix(in srgb, ${cm.color} 9%, transparent)`,
                  color: cm.color,
                }}
              >
                {cm.label}
              </span>
            ))}
          </div>
        </section>
      )}

      {/* 能力概览（2026-11-26 UI 收口）──
          原「过程能力」（A111）与「可承接的任务」两个独立板块合并成一块：
          与上半部分同构（一张卡、76px 标签列），垂直空间的大头原来在任务行 ——
          每条 skill 是「名称 + 描述 + tags」三行，N 条任务就是 3N 行。
          现在默认只露结论：过程能力行收起不支持项（+N 项不支持），
          任务行只露任务名（描述与 tags 收进「展开说明」）。

          a126 的 DOM 契约原样保留：7 个 data-event-capability chip、
          data-supported / data-observed / data-observed-capabilities 全在。
          折叠只用 hidden 类 —— 不许以不渲染的方式实现，否则闸门与
          无障碍读屏看到的都是残缺清单。

          `undefined`（后端没声明 eventCapabilities 且没有观测记录）时过程能力
          行不渲染 —— 那是「不知道」，不该被画成「不支持」；只有空数组才是
          明确的「一条都没有」。 */}
      {(capRowVisible || skills.length > 0 || agent.sessionCapabilities) && (
        <section className="mt-6" data-agent-capability-overview>
          <div className="mb-2 flex items-center gap-1.5">
            <h3 className="tc-section-title">{t('agentDetail.section.capabilityOverview')}</h3>
            {/* 标题旁唯一的 info 图标（A222）：虚线置灰的 chip 自己已经写着
                「（不支持）」，不补常驻小字；全灰看起来像坏了时才给 note。 */}
            <InfoHint
              label="能力概览说明"
              text="过程能力来自 Agent 自己声明的能力；虚线置灰表示它没有暴露这类执行过程。"
              note={
                capRowVisible && declaredCaps.length === 0 && !observedProfile
                  ? '这个 Agent 只返回最终回答，不暴露执行过程。'
                  : undefined
              }
            />
          </div>
          <div className={`tc-detail-rows overflow-hidden ${CARD}`} style={{ backgroundColor: 'var(--td-bg-color-container)' }}>
            {capRowVisible && (
              <div className={`${ROW_X} ${ROW_Y}`} data-agent-event-capabilities>
                <div className="flex gap-3">
                  <span className={`${LABEL_W} shrink-0 text-body`} style={{ color: 'var(--td-text-color-placeholder)' }}>
                    {t('agentDetail.row.process')}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {EVENT_CAPABILITY_ORDER.map(key => {
                        const meta = EVENT_CAPABILITY_META[key];
                        const supported = declaredCaps.includes(key);
                        return (
                          <span
                            key={key}
                            data-tip={meta.hint}
                            data-event-capability={key}
                            data-supported={supported ? '1' : '0'}
                            /* 有观测记录时才写这个属性：没有记录 ≠ 观察到 0 项 */
                            data-observed={observedProfile ? (observedCapSet.has(key) ? '1' : '0') : undefined}
                            /* 与能力 chip 共用 CHIP（A115，字号不许掉回浏览器默认）；
                               不支持态补 border border-transparent 占位让两种态外框同宽。
                               折叠的不支持项挂 hidden 类留在 DOM（见块头注释）。 */
                            className={`${CHIP} border border-transparent box-border ${supported || showUnsupportedCaps ? '' : 'hidden'}`}
                            style={
                              supported
                                ? {
                                    backgroundColor: 'color-mix(in srgb, var(--td-brand-color) 12%, transparent)',
                                    color: 'var(--td-brand-color)',
                                  }
                                : {
                                    // 不支持的一律走 placeholder 色 + 虚线边：视觉上明显是「没有」，
                                    // 而不是「有但很淡」
                                    border: '1px dashed var(--td-component-stroke)',
                                    color: 'var(--td-text-color-placeholder)',
                                  }
                            }
                          >
                            {meta.label}
                            {!supported && '（不支持）'}
                          </span>
                        );
                      })}
                      {unsupportedCaps.length > 0 && (
                        <button
                          type="button"
                          data-caps-unsupported-toggle
                          onClick={() => setShowUnsupportedCaps(v => !v)}
                          className="text-secondary underline decoration-dotted underline-offset-2"
                          style={{ color: 'var(--td-text-color-placeholder)' }}
                        >
                          {showUnsupportedCaps ? '收起' : `+${unsupportedCaps.length} 项不支持`}
                        </button>
                      )}
                      {observedProfile && (
                        <span
                          className="inline-flex cursor-help items-center"
                          data-tip={`最近一次运行（${observedProfile.key.model ?? '默认模型'} · ${observedProfile.key.gateway}）：${
                            observedCaps.length > 0
                              ? `实际给出 ${observedCaps.map(k => EVENT_CAPABILITY_META[k].label).join('、')}`
                              : '只返回了最终回答，过程能力一项都没出现'
                          }`}
                          data-observed-hint
                        >
                          <Info size={13} style={{ color: 'var(--td-text-color-placeholder)' }} />
                        </span>
                      )}
                    </div>
                    {observedProfile && (
                      /* 证据收纳（2026-11-29）：观测行不再常驻占行——sr-only 保留
                          语义与闸门锚点（a126 读 textContent），可见渠道是 chips 行尾
                          ⓘ 的原生 title 悬浮，信息一条不删。 */
                      <span className="sr-only text-secondary" data-observed-capabilities>
                        {observedCaps.length > 0
                          ? `最近一次运行（${observedProfile.key.model ?? '默认模型'} · ${observedProfile.key.gateway}）实际给出：${observedCaps
                              .map(k => EVENT_CAPABILITY_META[k].label)
                              .join('、')}`
                          : '最近一次运行只返回了最终回答 —— 上面这些过程能力一项都没出现。'}
                        {undeclaredCaps.length > 0 &&
                          `；其中「${undeclaredCaps.map(k => EVENT_CAPABILITY_META[k].label).join('、')}」清单里没有声明`}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            )}
            {/* C1：会话控制能力 —— 与上面的过程能力同构，但三态不同：
                supported 才实色；unsupported 与 unknown 都置灰且写明是哪一种。
                unknown 的原因保留在 DOM（sr-only）与 title 上，不许界面脑补一个按钮。 */}
            {agent.sessionCapabilities && (
              <div className={`${ROW_X} ${ROW_Y}`} data-agent-session-capabilities>
                <div className="flex gap-3">
                  <span className={`${LABEL_W} shrink-0 text-body`} style={{ color: 'var(--td-text-color-placeholder)' }}>
                    {locale === 'en' ? 'Session control' : '会话能力'}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {SESSION_CAPABILITIES.map(key => {
                        const decl = agent.sessionCapabilities?.[key];
                        const supported = canUse(agent.sessionCapabilities, key);
                        const label = SESSION_CAPABILITY_META[key][locale === 'en' ? 'en' : 'zh'];
                        const stateLabel = decl?.state === 'unsupported'
                          ? (locale === 'en' ? 'unsupported' : '不支持')
                          : (locale === 'en' ? 'unknown' : '未知');
                        return (
                          <span
                            key={key}
                            data-session-capability={key}
                            data-state={decl?.state ?? 'unknown'}
                            data-tip={capabilityReason(agent.sessionCapabilities, key)}
                            className={`${CHIP} box-border border border-transparent`}
                            style={
                              supported
                                ? {
                                    backgroundColor: 'color-mix(in srgb, var(--td-brand-color) 12%, transparent)',
                                    color: 'var(--td-brand-color)',
                                  }
                                : {
                                    border: '1px dashed var(--td-component-stroke)',
                                    color: 'var(--td-text-color-placeholder)',
                                  }
                            }
                          >
                            {label}
                            {!supported && `（${stateLabel}）`}
                          </span>
                        );
                      })}
                    </div>
                    <span className="sr-only text-secondary" data-session-capability-reasons>
                      {SESSION_CAPABILITIES.filter(
                        key => agent.sessionCapabilities?.[key]?.state !== 'supported',
                      )
                        .map(
                          key =>
                            `${SESSION_CAPABILITY_META[key][locale === 'en' ? 'en' : 'zh']}：${capabilityReason(agent.sessionCapabilities, key)}`,
                        )
                        .join('；')}
                    </span>
                  </div>
                </div>
              </div>
            )}
            {skills.length > 0 && (
              <div className={`${ROW_X} ${ROW_Y}`} data-agent-skills>
                <div className="flex gap-3">
                  <span className={`${LABEL_W} shrink-0 text-body`} style={{ color: 'var(--td-text-color-placeholder)' }}>
                    {t('agentDetail.row.tasks')}
                  </span>
                  <div className="min-w-0 flex-1">
                    {/* 任务名与过程能力 chip 同构：横向排布 + 9% 品牌底纹
                        （与「擅长领域」同一档，令牌算出，不写死十六进制）。 */}
                    <div className="flex flex-wrap items-center gap-2" data-agent-skill-list>
                      {skills.map(skill => (
                        <span
                          key={skill.id}
                          data-agent-skill={skill.id}
                          data-tip={skill.description || skill.name}
                          className={`${CHIP} box-border border border-transparent`}
                          style={{
                            backgroundColor: 'color-mix(in srgb, var(--td-brand-color) 9%, transparent)',
                            color: 'var(--td-brand-color)',
                          }}
                        >
                          {skill.name}
                        </span>
                      ))}
                    </div>
                    {/* 描述与 tags 常驻 DOM、只用 hidden 类折叠 —— 与过程能力
                        不支持项的纪律一致，闸门与读屏看到的是同一份清单。 */}
                    {skillsHaveDetail && (
                      <div className="mt-2 space-y-1.5" data-skills-details>
                        {skills.map(skill => {
                          const hasDetail = Boolean(skill.description) || (skill.tags?.length ?? 0) > 0;
                          if (!hasDetail) return null;
                          return (
                            <div
                              key={skill.id}
                              data-skill-detail={skill.id}
                              className={showSkillDetail ? '' : 'hidden'}
                            >
                              {skill.description && (
                                <div className="text-body leading-relaxed" style={{ color: 'var(--td-text-color-secondary)' }}>
                                  {skill.description}
                                </div>
                              )}
                              {skill.tags && skill.tags.length > 0 && (
                                <div className="mt-1 flex flex-wrap gap-1.5">
                                  {skill.tags.map(tag => (
                                    <span
                                      key={tag}
                                      className={CHIP}
                                      style={{ backgroundColor: 'var(--td-bg-color-component)', color: 'var(--td-text-color-secondary)' }}
                                    >
                                      {tag}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {/* A222 同款纪律：没有可展开的内容就不渲染「展开说明」——
                        假控件比没有控件更糟 */}
                    {skillsHaveDetail && (
                      <button
                        type="button"
                        data-skills-detail-toggle
                        onClick={() => setShowSkillDetail(v => !v)}
                        className="mt-1.5 text-secondary underline decoration-dotted underline-offset-2"
                        style={{ color: 'var(--td-text-color-placeholder)' }}
                      >
                        {showSkillDetail ? '收起说明' : '展开说明'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* 介绍 */}
      {agent.description && (
        <section className="mt-6">
          <h3 className="tc-section-title mb-2">{t('agentDetail.section.intro')}</h3>
          <p
            className={`${CARD} ${ROW_X} ${ROW_Y} text-body leading-relaxed`}
            style={{
              backgroundColor: 'var(--td-bg-color-container)',
              color: 'var(--td-text-color-secondary)',
            }}
          >
            {agent.description}
          </p>
        </section>
      )}

      {/* 技术信息：路径与错误只在存在时才出现，没有就不占位 */}
      {(agent.status.binaryPath || agent.status.lastError) && (
        <section className="mt-6">
          <h3 className="tc-section-title mb-2">{t('agentDetail.section.tech')}</h3>
          <div className={`tc-detail-rows overflow-hidden ${CARD}`} style={{ backgroundColor: 'var(--td-bg-color-container)' }}>
            {agent.status.binaryPath && (
              <DetailRow label="可执行文件" value={agent.status.binaryPath} mono />
            )}
            {agent.status.lastError && (
              <DetailRow label="上次错误" value={agent.status.lastError} error />
            )}
          </div>
        </section>
      )}
    </>
  );
}

/** 「标签 + 值」一行。资料页与弹窗共用，宽度与内边距只在这里定义一次。 */
/**
 * 「版本」行的值渲染（2026-11-29）：本机版本 + 更新检查徽标 + 检查来源小字。
 *
 * 五态与 shared/agent-update 的契约一一对应，徽标颜色只认既有三色令牌
 * （警告橙/成功绿/错误红，见 index.css 的 tc-ver-badge）：
 *
 * - **缺 `update` 字段** = 有源但首轮检查还没回来 —— 只显示本机版本，
 *   不装作已查过；
 * - **no-source** 是显式状态：灰徽标 + 按接入方式说明原因，**绝不显示
 *   「已是最新」**——没查过就说最新是装饰品假检查（设计定稿 §4.4）；
 * - **check-failed** 红徽标 + 脱敏原因 + 上次成功缓存的年龄；重查按钮只在
 *   调用方给了回调时出现（弹窗版只读，不画看起来能点其实没反应的假控件）；
 * - **line-mismatch** = 已装主版本比官方 latest 还新（查错分发线的信号），
 *   宁可「不判定」也不误报「落后」；
 * - **vendor 模式**（codex）徽标旁的说明固定「随 OPC 发版升级」——
 *   升级动作方是发版不是用户，不诱导自行升级 CLI 伴生件。
 */
/** 升级输出里取最后一行有内容的文本（剥掉 ANSI 转义，版本行只显示一行进度） */
function lastUpgradeLine(raw?: string): string {
  if (!raw) return '';
  const clean = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, '');
  const lines = clean.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? '').slice(0, 120);
}

function VersionValue({
  agent,
  onCheckUpdate,
  checking,
  onUpgrade,
  upgrading,
  upgradeOutput,
  onCancelUpgrade,
}: {
  agent: RegisteredAgent;
  onCheckUpdate?: (agentId: string) => void;
  checking?: boolean;
  onUpgrade?: (agentId: string) => void;
  upgrading?: boolean;
  upgradeOutput?: string;
  onCancelUpgrade?: (agentId: string) => void;
}): ReactNode {
  const { t } = useTranslation();
  const base = agent.status.version ? `v${agent.status.version}` : '未上报';
  const update = agent.update;
  // 同一命令装了多份时，只提示「另有」那些 —— OPC 实际使用的那份在「技术信息 → 可执行文件」。
  const extras = (agent.installPaths ?? []).filter(p => p !== agent.status.binaryPath);

  /**
   * 静默升级中（2026-11-29 夜）：升级态优先于检查结论显示——服务端还在跑，
   * 此刻的「有更新/已是最新」都是旧快照，不该冒充当前事实。箭头用旋转的
   * RefreshCw 闪烁，附「升级中」与最近一行输出，可点「中止」；任务完成后由
   * exitHook 重探 + 重拉名册翻结论。
   */
  if (upgrading) {
    const tail = lastUpgradeLine(upgradeOutput);
    return (
      <span data-version-check="upgrading" className="inline-flex flex-col items-start gap-1">
        <span className="inline-flex flex-wrap items-center gap-2">
          {base}
          <span
            className="tc-ver-badge tc-ver-badge--upgrading"
            data-tip={tail ? `${t('agentDetail.ver.upgradingHint')}\n${tail}` : t('agentDetail.ver.upgradingHint')}
            data-version-badge="upgrading"
          >
            <RefreshCw size={12} className="tc-ver-spin" />
            {t('agentDetail.ver.upgrading')}
          </span>
          {onCancelUpgrade && (
            <button
              type="button"
              className="underline underline-offset-2 text-caption"
              style={{ color: 'var(--td-text-color-secondary)' }}
              onClick={() => onCancelUpgrade(agent.id)}
              data-version-upgrade-cancel
            >
              {t('agentDetail.ver.upgradeCancel')}
            </button>
          )}
        </span>
        {tail && (
          <span
            className="block max-w-full truncate text-secondary"
            style={{ color: 'var(--td-text-color-placeholder)' }}
            data-tip={tail}
            data-version-upgrade-output
          >
            {tail}
          </span>
        )}
      </span>
    );
  }

  if (!update) {
    if (extras.length === 0) return base;
    return (
      <span>
        {base}
        <span
          className="mt-1 block break-all text-secondary"
          style={{ color: 'var(--td-text-color-placeholder)' }}
          data-tip={(agent.installPaths ?? []).join('\n')}
          data-agent-extra-installs
        >
          {t('agentDetail.ver.extraInstalls', { paths: extras.join('、') })}
        </span>
      </span>
    );
  }

  /**
   * 「可代跑升级」的口径（与 upgradeRunner 的服务端守卫同源，双保险）：
   * npm 通道 + 定义表声明本机就是 npm 安装。脚本安装（qoder）/ vendor 型
   * （codex）的徽标保持纯展示——npm 升级对它们的已装副本不生效，点了只会
   * 制造「升级成功但版本没变」的假象，宁可不给按钮。
   */
  const upgradeable =
    update.verdict === 'update-available' &&
    update.mode === 'npm' &&
    agent.install?.method === 'npm' &&
    onUpgrade != null;

  /**
   * 证据收纳（2026-11-29 反馈「次级文案太多」）：行上只留「上次检查 N 前」
   * （信任锚）与「检查失败：原因」（行动价值），其余证据——来源包名、
   * vendor 说明、上次成功缓存、无来源原因、版本线说明——全部进原生 title
   * 悬浮。信息一条不删（诚实纪律不动），只是不再常驻占行。
   */
  const tooltipParts: string[] = [];
  const inlineParts: string[] = [];
  const when = update.checkedAt ? formatAgo(update.checkedAt) : undefined;
  if (update.source) tooltipParts.push(`来源 ${update.source}`);
  if (when && (update.verdict === 'update-available' || update.verdict === 'up-to-date')) {
    inlineParts.push(t('agentDetail.ver.lastCheckedShort', { time: when }));
  }
  if (update.mode === 'vendor' && (update.verdict === 'update-available' || update.verdict === 'up-to-date')) {
    tooltipParts.push(t('agentDetail.ver.vendorFollow'));
  }
  if (update.verdict === 'line-mismatch') tooltipParts.push(t('agentDetail.ver.lineMismatchDetail'));
  if (update.verdict === 'no-source') {
    tooltipParts.push(
      agent.custom
        ? t('agentDetail.ver.noSourceCustom')
        : agent.kind === 'sdk'
          ? t('agentDetail.ver.noSourceSdk')
          : agent.kind === 'acp'
            ? t('agentDetail.ver.noSourceAcp')
            : t('agentDetail.ver.noSourceCli')
    );
  }
  if (update.verdict === 'check-failed') {
    if (update.error) inlineParts.push(t('agentDetail.ver.failReason', { reason: update.error }));
    if (update.lastGood?.checkedAt && update.lastGood?.latestVersion) {
      tooltipParts.push(
        t('agentDetail.ver.lastSuccess', {
          time: formatAgo(update.lastGood.checkedAt),
          version: update.lastGood.latestVersion,
        })
      );
    }
  }
  const tooltip = tooltipParts.join(' · ');
  const inline = inlineParts.join(' · ');

  let badge: ReactNode = null;
  switch (update.verdict) {
    case 'update-available':
      if (update.mode === 'vendor') {
        // vendor 跟随型（codex）：版本由应用内置组件决定，用户手动升级 CLI
        // 不会改变 OPC 使用的这份 —— 不显示可点的「有更新」，直接说明随发版升级。
        badge = (
          <span
            className="tc-ver-badge tc-ver-badge--muted"
            data-tip={tooltip || undefined}
            data-version-badge="update-available"
          >
            {t('agentDetail.ver.vendorUpdate', { version: update.latestVersion ?? '' })}
          </span>
        );
        break;
      }
      badge = upgradeable ? (
        <button
          type="button"
          className="tc-ver-badge tc-ver-badge--update tc-ver-badge--action"
          onClick={() => onUpgrade?.(agent.id)}
          data-tip={t('agentDetail.ver.upgradeTitle')}
          data-version-upgrade
        >
          {t('agentDetail.ver.updateAvailable', { version: update.latestVersion ?? '' })}
        </button>
      ) : (
        <span className="tc-ver-badge tc-ver-badge--update" data-tip={tooltip || undefined} data-version-badge="update-available">
          {t('agentDetail.ver.updateAvailable', { version: update.latestVersion ?? '' })}
        </span>
      );
      break;
    case 'up-to-date':
      badge = (
        <span className="tc-ver-badge tc-ver-badge--latest" data-tip={tooltip || undefined} data-version-badge="up-to-date">
          <Check size={12} />
          {t('agentDetail.ver.upToDate')}
        </span>
      );
      break;
    case 'line-mismatch':
      badge = (
        <span className="tc-ver-badge tc-ver-badge--muted" data-tip={tooltip || undefined} data-version-badge="line-mismatch">
          <AlertTriangle size={12} />
          {t('agentDetail.ver.lineMismatch')}
        </span>
      );
      break;
    case 'check-failed': {
      badge = (
        <span className="tc-ver-badge tc-ver-badge--failed" data-tip={tooltip || undefined} data-version-badge="check-failed">
          {checking ? (
            <>
              <Loader2 size={12} className="animate-spin" />
              {t('agentDetail.ver.checking')}
            </>
          ) : (
            <>
              <AlertTriangle size={12} />
              {t('agentDetail.ver.checkFailed')}
            </>
          )}
        </span>
      );
      break;
    }
    case 'no-source':
      badge = (
        <span className="tc-ver-badge tc-ver-badge--muted" data-tip={tooltip || undefined} data-version-badge="no-source">
          <Minus size={12} />
          {t('agentDetail.ver.noSource')}
        </span>
      );
      break;
  }

  return (
    <span data-version-check={update.verdict}>
      {base}
      {badge}
      {onCheckUpdate && update.verdict === 'check-failed' && (
        <TcButton
          className="shrink-0"
          style={{ marginLeft: 10 }}
          onClick={() => onCheckUpdate(agent.id)}
          disabled={checking}
          aria-busy={checking}
          data-version-recheck
        >
          {checking ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          {checking ? t('agentDetail.ver.checking') : t('agentDetail.ver.recheck')}
        </TcButton>
      )}
      {inline && (
        <span className="tc-ver-src" data-tip={tooltip || undefined} data-version-update-source>
          {inline}
        </span>
      )}
      {extras.length > 0 && (
        <span
          className="mt-1 block break-all text-secondary"
          style={{ color: 'var(--td-text-color-placeholder)' }}
          data-tip={(agent.installPaths ?? []).join('\n')}
          data-agent-extra-installs
        >
          {t('agentDetail.ver.extraInstalls', { paths: extras.join('、') })}
        </span>
      )}
    </span>
  );
}

export function DetailRow({
  label,
  value,
  mono,
  error,
}: {
  label: string;
  /** 允许 ReactNode：同族关系里要把对方名字渲染成可点的按钮（A68） */
  value: ReactNode;
  mono?: boolean;
  error?: boolean;
}) {
  return (
    // A115：`px-4 py-3` 原来是这里和各处手写的第四份；现在只有这一份。
    // 上下 12px 与 chip 的 `py-1`(4px)×2 + 12px 行高 = 20px 形成 2:5 的节奏，
    // 一行读起来不会显得比 chip 重。
    <div className="flex gap-3 px-4 py-3">
      <span
        className="w-[76px] shrink-0 text-body"
        style={{ color: 'var(--td-text-color-placeholder)' }}
      >
        {label}
      </span>
      <span
        className={`min-w-0 flex-1 text-body leading-relaxed ${mono ? 'break-all font-mono' : 'break-words'}`}
        style={{
          color: error ? 'var(--td-error-color)' : 'var(--td-text-color-primary)',
          fontFamily: mono ? 'ui-monospace, SFMono-Regular, Menlo, monospace' : undefined,
        }}
      >
        {value}
      </span>
    </div>
  );
}

/** 接入形态的人话表述。原始 kind 是 sdk/cli/acp 这种实现细节，用户看不懂。 */
export function kindLabel(kind: string): string {
  switch (kind) {
    case 'sdk':
      return 'SDK 接入';
    case 'cli':
      return 'CLI 子进程';
    case 'acp':
      return 'ACP 协议';
    default:
      return '未接入';
  }
}

/**
 * 「多久以前」的人话表述（A69）。
 *
 * 为什么不用 `toLocaleString()`：资料页这一行要回答的是「这份证据有多新」，
 * 「2026-10-22 10:19:47」需要用户自己做减法；「3 分钟前」不用。
 * 超过一天的退回日期，因为「37 天前」这种说法对判断新鲜度已经没有帮助了。
 */
function formatAgo(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const diff = Date.now() - t;
  if (diff < 0) return '刚刚';
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(t).toLocaleDateString('zh-CN');
}

/**
 * 账号与权益的按需加载。
 *
 * 任何失败（后端 500 / 网络断）都当作「没有」—— 详情页是核心页面，
 * 不能因为一块附加信息拉取失败就弹错误条。拉不到就整块不渲染，
 * 用户看到的仍是完整的资料页。
 *
 * `agentId` 变了（同族跳转）要重新拉：两套账号数据完全不同。
 *
 * #16：凭据 / 环境变量变更后也要重拉。以前只依赖 `agentId`，用户在同页
 * 就地保存了新 Key，账号卡却还挂着上一把 Key 读出来的旧账号 —— 服务端
 * 明明已经重探过，界面就是不动。事件按 agentId 过滤，避免别的 Agent 保存
 * 凭据时把这一页也闪一下。
 */
function useAgentAccount(agentId: string): AgentAccount | null {
  const [account, setAccount] = useState<AgentAccount | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => subscribeCredentialChanges(event => {
    if (event.agentId && event.agentId !== agentId) return;
    setRefreshKey(v => v + 1);
  }), [agentId]);

  useEffect(() => {
    let alive = true;
    setAccount(null);
    api.get(`/api/agents/${encodeURIComponent(agentId)}/account`)
      .then(res => (res.ok ? res.json() : null))
      .then((data: { account?: AgentAccount | null } | null) => {
        if (!alive) return;
        setAccount(data?.account ?? null);
      })
      .catch(() => {
        if (alive) setAccount(null);
      });
    return () => {
      alive = false;
    };
  }, [agentId, refreshKey]);
  return account;
}

/**
 * 邮箱掩码：`dev@example.com` → `d***@example.com`。
 *
 * 详情页会被截图、会被贴进群里，完整邮箱没必要出现在界面上；
 * 但保留首字母与域名，用户仍然认得出是哪个账号。
 */
function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return email;
  return `${email.slice(0, 1)}***@${email.slice(at + 1)}`;
}
