/**
 * 执行过程轨迹的唯一渲染层（Phase 2）。
 *
 * ## 为什么是「一个组件」而不是再修一版
 *
 * 改造前同屏并存三套过程 UI：`ProcessFlow`（单聊流内）、`ProcessPanel`
 * （右侧/吸顶/浮动/最小化四态面板）、`AgentTrace`（旧 v2 轨迹）。三套各自
 * 维护一份动词表、一套步数口径、一份 CSS，结果是同一轮里「摘要说 3 步、
 * 面板说 4 步」「一边写 `websearch`、一边写『搜索』」。这个组件是它们的
 * **唯一替代品**：数据全部来自 `shared/trace` 的纯函数（`buildTrace` →
 * `resolveTraceItems` → `groupTraceRuns` / `groupPhases` / `summarizeTrace`），
 * 自己不做任何语义判断。
 *
 * ## 形态（对齐 Codex / Claude Code 的克制版）
 *
 *   1 行摘要（状态图标 + 聚合摘要 + 耗时 + 展开箭头）
 *   ┊ 运行中：一行当前步骤胶囊（「正在搜索 xxx · 1.2s」）
 *   ┊ 展开：按行的步骤；相邻同类合成组（「已读取 3 次」），组内可再展开
 *   ┊ 条件式 2px 阶段微条：**只有同时出现「修改」与「验证/失败」时才画**
 *
 * 为什么去掉常驻 8px 灰条与 5 色图例：80% 的问答/检索回合没有「修改/验证」，
 * 那条灰条与图例白占约 70px，且颜色档位对纯检索毫无信息量。
 *
 * ## 数据契约
 *
 * `blocks` 必须是**一段连续的过程块**（由 `partitionMessageBlocks` 切出），
 * 不是整条消息 —— 答案正文由调用方按数组顺序平铺在段之间，所以这里既不
 * 需要「答案锚点」，也不会把已经流式显示的正文吸回折叠区。
 *
 * ## 诚实的三个状态（不许合并）
 *
 * `error`（失败）/ `interrupted`（结果未回传）/ `running`（还在跑）在图标、
 * 颜色、文案上都是三档：把「没回话」画成「失败」是凭空指控，画成「完成」
 * 是假装跑过了。判定仍走 `src/trace/fold.ts` 的完成口径。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  CircleAlert,
  CircleDashed,
  Loader2,
} from 'lucide-react';
import type { ThinkingBlock, ToolBlock } from '../../../shared/blocks';
import {
  buildDiffHunks,
  buildTrace,
  formatHandledDurationText,
  formatStepDuration,
  groupPhases,
  groupTraceRuns,
  summarizeTrace,
  type TraceDiff,
  type TraceItem,
} from '../../../shared/trace';
import { resolveTraceItems, shouldFoldProcess, type ResolvedTraceItem } from '../../trace/fold';
import { flowIcon, isWaitingTool } from '../../trace/icons';
import { VERB_KEY } from '../../trace/verbKeys';
import { DiffView } from '../DiffView';
import { useTranslation } from '../../i18n';
import '../../trace/executionTrace.css';

/** 思考正文的展示上限（真实思考远长于演示数据，不设上限会把消息流撑爆） */
const THINK_LIMIT = 2000;
/** 其余工具的入参预览上限 */
const INPUT_LIMIT = 300;
/** 命令原文的展示上限 */
const CMD_LIMIT = 500;
/**
 * 过程轨迹最少可见时长（ms）。
 *
 * 有些通道把过程与正文在同一批事件里一次性送到（非流式 CLI / 整段 jsonl），
 * 若正文一落下来就立刻收起轨迹，用户根本来不及看到这一轮做过什么。
 * 流式中触发自动折叠前至少让轨迹完整露出这么久；历史消息（非流式）不受影响，
 * 仍然立即折叠。手动点击始终优先，不被这个计时器改写。
 */
const FOLD_MIN_VISIBLE_MS = 1000;
/** 思考行的单行预览上限（完整正文点开看） */
const THINK_PREVIEW_LIMIT = 80;

export interface ExecutionTraceProps {
  /** 一段连续的过程块（thinking / tool），顺序即数组顺序 */
  blocks: readonly (ThinkingBlock | ToolBlock)[];
  /** 这一段所属回合是否仍在流式 */
  isStreaming?: boolean;
  /**
   * 这一段是不是消息的**活跃过程前沿**（最后一个有效段且是过程段）。
   *
   * 实时胶囊（正在读取 / 深度思考中 / 等待模型响应）、进行中耗时与
   * 「进行中」结果档只属于前沿：一条消息里可能有多个过程段，正文已经开始
   * 输出后，前面那些早已跑完的段不该继续挂着「正在输出答案」转圈。
   * 正文流式时前沿是正文段，这里传 false —— 正文本身就是反馈。
   * 缺省 true：单独渲染一个过程段（无消息上下文）时保持原有行为。
   */
  live?: boolean;
  /** 服务端 `run_end` 盖章的整轮时长；回合结束后优先用它 */
  durationMs?: number;
  /**
   * 这一段之后是否已经出现正文。
   * 只影响**默认收折**：正文开始后过程让位，但手动展开过就不再干预。
   */
  contentStarted?: boolean;
  /** 整轮是否以失败结束（避免下方已有红色失败卡时，轨迹汇总仍显示「成功」） */
  turnFailed?: boolean;
}

type PillState = 'tool' | 'thinking' | 'waiting' | 'done';

export function ExecutionTrace({
  blocks,
  isStreaming = false,
  live = true,
  durationMs,
  contentStarted = false,
  turnFailed = false,
}: ExecutionTraceProps) {
  const { t, locale } = useTranslation();

  const steps = useMemo(() => {
    // 完成判定（真实结束事件 > 下一条事件兜底 > 未回传）在这一层一次算清；
    // 渲染只读结论，不再自己看 block.status 猜。
    // 段内不含 text 块（旁白由 `partitionMessageBlocks` 切成独立正文段），
    // 所以这里就是「建轨迹 → 定完成态」两步，不需要再插旁白行。
    const resolved = resolveTraceItems(buildTrace(blocks), { streaming: isStreaming, contentStarted });
    // 挂靠在工具下的思考也要进**可见行序列**（父行之后紧跟子行）。
    // 漏掉这一步的后果：摘要说 6 步、展开只有 5 行 —— 步数与明细对不上
    // （Phase 2 实测缺陷，verify-think-view 抓到）。
    const flat: ResolvedTraceItem[] = [];
    for (const item of resolved) {
      flat.push(item);
      if (item.nested.length) flat.push(...item.nested);
    }
    return flat;
  }, [blocks, isStreaming, contentStarted]);

  const summary = useMemo(() => summarizeTrace(steps), [steps]);
  const groups = useMemo(() => groupTraceRuns(steps), [steps]);
  const phases = useMemo(() => groupPhases(steps), [steps]);

  /** 本段是否真的在跑（活跃前沿 + 整轮仍在流式） */
  const liveStreaming = isStreaming && live;

  /** 每秒一跳：运行中的耗时现算（Date.now() 取，不累计漂移） */
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!liveStreaming) return;
    const iv = setInterval(() => setTick(n => n + 1), 1000);
    return () => clearInterval(iv);
  }, [liveStreaming]);

  /**
   * 整段耗时。回合结束后优先用服务端盖章值（块时间戳只覆盖过程块，
   * 答案段不在里面）；流式中按最早 startedAt 现算。
   * 非活跃的历史段即使整轮还在流也不该继续涨秒 —— 它已经跑完了。
   */
  const elapsedMs = (() => {
    if (!isStreaming && typeof durationMs === 'number' && durationMs > 0) return durationMs;
    let start = Infinity;
    let end = 0;
    for (const b of blocks) {
      const s = b.startedAt ?? 0;
      const e = b.endedAt ?? 0;
      if (s > 0) start = Math.min(start, s);
      if (e > 0) end = Math.max(end, e);
    }
    if (!Number.isFinite(start)) return durationMs ?? null;
    if (liveStreaming) return Math.max(0, Date.now() - start);
    return end > start ? end - start : null;
  })();

  /** 折叠：手动优先；否则「正文已出现」或「回合已结束」即收（口径在 fold.ts） */
  const [manualFold, setManualFold] = useState<boolean | null>(null);
  const shouldFold = shouldFoldProcess({ hasAnswer: contentStarted, streaming: isStreaming });
  /**
   * 流式回合里的折叠闸门：轨迹至少露出 FOLD_MIN_VISIBLE_MS 才允许自动收起。
   * 非流式（历史消息 / 已结束）直接放行，保持「历史默认折叠」不变。
   */
  const mountedAtRef = useRef<number>(Date.now());
  const [foldArmed, setFoldArmed] = useState(!isStreaming);
  useEffect(() => {
    if (!isStreaming) {
      setFoldArmed(true);
      return;
    }
    if (!shouldFold) {
      setFoldArmed(false);
      return;
    }
    const elapsed = Date.now() - mountedAtRef.current;
    if (elapsed >= FOLD_MIN_VISIBLE_MS) {
      setFoldArmed(true);
      return;
    }
    const timer = setTimeout(() => setFoldArmed(true), FOLD_MIN_VISIBLE_MS - elapsed);
    return () => clearTimeout(timer);
  }, [isStreaming, shouldFold]);
  const folded = manualFold !== null ? manualFold : shouldFold && foldArmed;

  const runningTool = liveStreaming
    ? [...steps].reverse().find(i => i.kind === 'tool' && i.status === 'running')
    : undefined;
  const runningThink = liveStreaming && steps.some(i => i.kind === 'thinking' && i.status === 'running');

  const pill: { state: PillState; text: string } | null = (() => {
    // 实时胶囊只挂在活跃前沿段：历史过程段哪怕整轮还在流，也不该继续报状态
    if (!liveStreaming) return null;
    if (runningTool) {
      const verb = verbText(runningTool.verb, t, true);
      const target = targetText(runningTool, t);
      const startedAt = runningTool.block?.startedAt ?? 0;
      const secs = startedAt > 0 ? formatStepDuration(Date.now() - startedAt) : null;
      return {
        state: 'tool',
        text: `${t('chat.trace.pill.doingPrefix')}${verb}${target ? ` ${target}` : ''}${secs ? ` · ${secs}` : ''}`,
      };
    }
    if (runningThink) return { state: 'thinking', text: t('chat.trace.thinkingLive') };
    // 正文流式期间不挂「正在输出答案」：正文本身就在屏幕上逐字出现，再挂一条
    // 状态只是重复噪音（且正文段才是前沿时本段 live=false，不会走到这里）。
    // 只有真的在等（没有在跑的工具/思考）才显示等待计时。
    // 步骤之间的静默期（模型在生成下一步 / 非流式通道在攒整段）也要有可动的
    // 反馈：挂上「等待模型响应 · 12.3s」，每秒随 tick 刷新。
    let lastAt = 0;
    for (const s of steps) {
      const b = s.block;
      if (b) {
        const st = typeof b.startedAt === 'number' ? b.startedAt : 0;
        const en = typeof b.endedAt === 'number' ? b.endedAt : 0;
        lastAt = Math.max(lastAt, en || st);
      }
      const th = s.thinking;
      if (th) {
        const st = typeof th.startedAt === 'number' ? th.startedAt : 0;
        const en = typeof th.endedAt === 'number' ? th.endedAt : 0;
        lastAt = Math.max(lastAt, en || st);
      }
    }
    const waitSecs = lastAt > 0 ? formatStepDuration(Date.now() - lastAt) : null;
    return {
      state: 'waiting',
      text: `${t('chat.trace.pill.waiting')}${waitSecs ? ` · ${waitSecs}` : ''}`,
    };
  })();

  /**
   * 阶段微条：**只在真的发生了「改 + 验」时才出现**。
   * 纯检索/纯问答回合没有阶段可言，画一条全灰的进度条等于制造信息。
   */
  const showPhaseBar =
    phases.some(p => p.kind === 'change' || p.kind === 'fix') &&
    phases.some(p => p.kind === 'verify' || p.failed);

  if (steps.length === 0) return null;

  /**
   * 结果档：活跃前沿且整轮仍在流式时，步骤全跑完也不能提前说「成功」——
   * 模型还在继续，摘要要保持「进行中」（与 summarizeTrace「还在跑 → 进行中」
   * 同一口径；否则会出现「成功 · 调用 2 次 · 52 秒」下面又挂「等待模型响应」）。
   */
  const outcome =
    liveStreaming && summary.outcome === 'ok'
      ? 'running'
      : turnFailed && summary.outcome === 'ok'
        ? 'error'
        : summary.outcome;

  const stateClass =
    outcome === 'running'
      ? 'is-running'
      : outcome === 'error'
        ? 'is-error'
        : outcome === 'interrupted'
          ? 'is-interrupted'
          : 'is-ok';
  const StateIcon =
    outcome === 'running'
      ? Loader2
      : outcome === 'error'
        ? CircleAlert
        : outcome === 'interrupted'
          ? CircleDashed
          : Check;

  const summaryText = buildSummaryText(summary, outcome, groups, elapsedMs, locale, t);

  return (
    <div
      className="et"
      data-exec-trace
      data-exec-state={liveStreaming ? 'running' : 'done'}
      data-trace-outcome={outcome}
      /* 整轮耗时的机器可读口径：文案要跟着语言变，闸门不该去解析本地化文本。
         流式中是现算值（每秒一跳），回合结束后优先用服务端盖章的 durationMs。 */
      data-trace-elapsed={elapsedMs != null ? Math.round(elapsedMs) : undefined}
    >
      {showPhaseBar && (
        <div className="et-bar" data-trace-phases aria-hidden="true">
          {phases.map((p, i) => (
            <i
              key={`${p.kind}:${i}`}
              className={`is-${p.kind}${p.failed ? ' is-failed' : ''}`}
              data-phase-segment={p.kind}
              data-phase-failed={p.failed ? '1' : undefined}
              style={{ flexGrow: p.steps, flexBasis: 0 }}
            />
          ))}
        </div>
      )}

      <div
        className="et-summary"
        data-trace-summary
        role="button"
        tabIndex={0}
        aria-expanded={!folded}
        title={folded ? t('chat.trace.foldDone') : t('chat.trace.collapse')}
        onClick={() => setManualFold(!folded)}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setManualFold(!folded);
          }
        }}
      >
        <StateIcon className={`et-state ${stateClass}`} size={14} strokeWidth={1.75} aria-hidden="true" />
        <span className="et-summary-text">{summaryText}</span>
        {folded && <span className="et-foldtag">{t('chat.trace.folded')}</span>}
        <ChevronRight
          className={`et-chev${folded ? '' : ' is-open'}`}
          size={13}
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </div>

      {pill && (
        <div className="et-pill" data-trace-pill={pill.state} aria-live="polite">
          {pill.text}
        </div>
      )}

      {!folded && (
        <div className="et-rows" data-trace-rows>
          {groups.map(g =>
            g.count > 1 ? (
              <GroupRow key={g.key} group={g} t={t} />
            ) : (
              <StepLine key={g.key} item={g.items[0]!} t={t} />
            )
          )}
        </div>
      )}
    </div>
  );
}

// ── 摘要文案 ────────────────────────────────────────────────────────

/**
 * 聚合摘要（一行）：优先说「改了什么」，其次「读了多少」，再补思考与
 * 成组的重复动作，最后挂耗时。
 *
 * 口径来源全部是 `summarizeTrace` 的计数 —— 这里**不做第二次统计**，
 * 否则「摘要说 3 步、明细有 4 行」的老毛病会从渲染层长回来。
 */
/** 结果档 → i18n 键（键名写死成映射，`t` 的字面量联合类型才收得住） */
const OUTCOME_KEY = {
  running: 'chat.trace.outcome.running',
  error: 'chat.trace.outcome.error',
  interrupted: 'chat.trace.outcome.interrupted',
  ok: 'chat.trace.outcome.ok',
} as const;

function buildSummaryText(
  summary: ReturnType<typeof summarizeTrace>,
  outcome: ReturnType<typeof summarizeTrace>['outcome'],
  groups: ReturnType<typeof groupTraceRuns>,
  elapsedMs: number | null,
  locale: 'zh' | 'en' | undefined,
  t: ReturnType<typeof useTranslation>['t']
): string {
  const parts: string[] = [];
  const editedReported = summary.editedFiles.length > 0;
  const readReported = !editedReported && summary.files.length > 0;
  if (editedReported) {
    parts.push(t('chat.trace.summary.edited', { n: summary.editedFiles.length }));
  } else if (readReported) {
    parts.push(t('chat.trace.summary.read', { n: summary.files.length }));
  }
  // 结果档紧跟头部：这是摘要里唯一说清「这轮到底成没成」的地方。
  // 图标承载同一信息，但文字才是可朗读、可截屏取证的口径 ——
  // 「未回传」必须写出来，不能只靠一颗灰色的图标（a36 契约）。
  if (outcome === 'ok' && summary.retries > 0) {
    parts.push(t('chat.trace.outcome.okRetried', { n: summary.retries }));
  } else {
    const outcomeKey = OUTCOME_KEY[outcome];
    if (outcomeKey) parts.push(t(outcomeKey));
  }
  if (summary.thinkingCount > 0) {
    // 只标「有没有想过」这一档：思考耗时已经在各行的 meta 上，摘要再算一遍
    // 就会和整段耗时并列成两个数字，用户得自己判断该信哪个。
    // 多于一段时才报次数 —— 「深度思考 1 次」是句废话。
    const label = t('chat.trace.thinking');
    parts.push(
      summary.thinkingCount > 1
        ? `${label} ${t('chat.trace.groupRuns', { n: summary.thinkingCount })}`
        : label
    );
  }
  for (const g of groups) {
    if (g.count <= 1) continue;
    // 文件数已经报过同一件事，再挂「已读取 3 次」就是同一句说两遍
    if (editedReported && g.category === 'edit') continue;
    if (readReported && g.category === 'read') continue;
    parts.push(`${verbText(g.verb, t, false)} ${t('chat.trace.groupRuns', { n: g.count })}`);
  }
  if (parts.length === 0) {
    const verbs = summary.verbs
      .slice(0, 3)
      .map(v => verbText(v, t, false))
      .join(t('chat.trace.listSeparator'));
    if (verbs) parts.push(verbs + (summary.verbs.length > 3 ? t('chat.trace.more') : ''));
  }
  if (elapsedMs != null && elapsedMs > 0) {
    const dur = formatHandledDurationText(elapsedMs, locale ?? 'zh');
    if (dur) parts.push(dur);
  }
  return parts.join(' · ');
}

// ── 组行 / 单步行 ───────────────────────────────────────────────────

type Translate = ReturnType<typeof useTranslation>['t'];

/** 动作词 → 当前语言；`live` 把完成态「已读取」换成进行态「读取」 */
function verbText(verb: string, t: Translate, live: boolean): string {
  const key = live && verb === '已读取' ? 'chat.trace.verb.read' : VERB_KEY[verb];
  return key ? t(key) : verb;
}

/** 单行内容：文件给文件名，命令给首行，查询给关键词 */
function targetText(item: TraceItem, t: Translate): string {
  if (item.kind === 'thinking') return '';
  const target = item.target || '';
  const key = TARGET_KEY_OF[target];
  return key ? t(key) : target;
}

/** `shared/trace` 的占位目标词 → i18n（只翻兜底词，真实内容原样显示） */
const TARGET_KEY_OF: Record<string, 'chat.trace.target.command' | 'chat.trace.target.web' | 'chat.trace.target.skill' | 'chat.trace.target.content'> = {
  命令: 'chat.trace.target.command',
  网页: 'chat.trace.target.web',
  技能: 'chat.trace.target.skill',
  内容: 'chat.trace.target.content',
};

function DiffTag({ diff }: { diff: TraceDiff }) {
  if (diff.known) {
    return (
      <span className="et-diff" data-trace-diff={`+${diff.added} -${diff.removed}`}>
        <span className="et-diff-add">+{diff.added}</span>
        <span className="et-diff-del">-{diff.removed}</span>
      </span>
    );
  }
  if (diff.added > 0) {
    return (
      <span className="et-diff" data-trace-diff={`+${diff.added}`}>
        <span className="et-diff-add">+{diff.added}</span>
      </span>
    );
  }
  // 明确「没有可靠增删数据」：显示 ±0 而不是留白（留白会被读成「没改」）
  return (
    <span className="et-diff" data-trace-diff="±0">
      <span className="et-diff-none">±0</span>
    </span>
  );
}

/** 行状态 → 文案（四档，未回传与失败不许合并） */
function metaText(item: ResolvedTraceItem, t: Translate): string {
  if (item.kind === 'thinking') {
    if (item.status === 'running') {
      const startedAt = item.thinking?.startedAt ?? 0;
      return startedAt > 0 ? formatStepDuration(Date.now() - startedAt) ?? t('chat.trace.executing') : t('chat.trace.executing');
    }
    return formatStepDuration(item.durationMs) ?? '';
  }
  if (item.status === 'running') return t('chat.trace.running');
  if (item.status === 'error') {
    const dur = formatStepDuration(item.durationMs);
    return dur ? `${t('chat.trace.failed')} · ${dur}` : t('chat.trace.failed');
  }
  if (item.status === 'interrupted') return t('chat.trace.noResult');
  return formatStepDuration(item.durationMs) ?? '';
}

function stateOf(item: ResolvedTraceItem): 'running' | 'done' | 'error' | 'interrupted' | 'wait' {
  if (item.kind === 'tool' && isWaitingTool('tool', item.toolName)) return 'wait';
  if (item.status === 'running') return 'running';
  if (item.status === 'error') return 'error';
  if (item.status === 'interrupted') return 'interrupted';
  return 'done';
}

/** 相邻同类合成的一行（「已读取 3 次」）：展开后才是逐条明细 */
function GroupRow({ group, t }: { group: ReturnType<typeof groupTraceRuns>[number]; t: Translate }) {
  const [open, setOpen] = useState(false);
  const first = group.items[0]!;
  const state = group.failed ? 'error' : group.running ? 'running' : group.interrupted ? 'interrupted' : 'done';
  const Icon = flowIcon(first.kind === 'thinking' ? 'thinking' : 'tool', first.toolName, commandOf(first));

  return (
    <div className={`et-row is-${state}`} data-tool-group={group.category ?? 'thinking'} data-tool-state={state}>
      <Icon className="et-ico" size={14} strokeWidth={1.75} aria-hidden="true" />
      {/* 行内容必须包一层纵向容器：`.et-row` 是 flex row，明细直接当兄弟节点
          会排到行的**右侧**（第一版实测就是这样，diff 卡片飘在右边）。 */}
      <div className="et-row-main">
        <div
          className="et-row-head"
          data-clickable="1"
          role="button"
          tabIndex={0}
          aria-expanded={open}
          onClick={() => setOpen(v => !v)}
          onKeyDown={e => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setOpen(v => !v);
            }
          }}
        >
          <span className="et-verb">{verbText(group.verb, t, false)}</span>
          <span className="et-count">{t('chat.trace.groupRuns', { n: group.count })}</span>
          {group.diff.added > 0 || group.diff.removed > 0 ? (
            <DiffTag diff={{ ...group.diff, known: true }} />
          ) : null}
          <ChevronRight className={`et-chev${open ? ' is-open' : ''}`} size={13} strokeWidth={1.75} aria-hidden="true" />
        </div>
        {open && (
          <div className="et-children" data-trace-group-children>
            {group.items.map(it => (
              <StepLine key={it.id} item={it as ResolvedTraceItem} t={t} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** 单步行：`[图标][动词][单行内容][diff 芯片][耗时/状态]`，点开看明细 */
function StepLine({ item, t }: { item: ResolvedTraceItem; t: Translate }) {
  const [open, setOpen] = useState(false);
  const isThink = item.kind === 'thinking';
  const redacted = isThink && !!item.thinking?.redacted;
  const state = stateOf(item);
  const Icon = flowIcon(isThink ? 'thinking' : 'tool', item.toolName, commandOf(item));
  const hunks = !isThink && item.block ? buildDiffHunks(item.toolName, item.block.input) : null;
  const hasDetail = isThink
    ? !!(item.thinking?.text && !item.thinking?.redacted)
    : hunks != null || !!commandOf(item) || !!item.block?.output || !!item.block?.input;
  const meta = metaText(item, t);
  const target = redacted ? '' : targetText(item, t);
  // 思考行的单行预览：有些通道一次只给整段思考，收起时只剩「深度思考」
  // 看不出想了什么；把首行压成一行预览挂在行上，完整正文仍然点开看。
  const thinkPreview =
    isThink && !redacted && item.thinking?.text
      ? item.thinking.text.replace(/\s+/g, ' ').trim().slice(0, THINK_PREVIEW_LIMIT)
      : '';

  return (
    <div
      className={`et-row is-${state}`}
      data-tool-step={item.id}
      data-tool-state={state}
      data-tool-kind={isThink ? 'thinking' : 'tool'}
      data-tool-verb={isThink ? undefined : item.verb}
    >
      <Icon className="et-ico" size={14} strokeWidth={1.75} aria-hidden="true" />
      <div className="et-row-main">
        <div
          className="et-row-head"
          data-clickable={hasDetail ? '1' : undefined}
          role={hasDetail ? 'button' : undefined}
          tabIndex={hasDetail ? 0 : undefined}
          aria-expanded={hasDetail ? open : undefined}
          onClick={hasDetail ? () => setOpen(v => !v) : undefined}
          onKeyDown={
            hasDetail
              ? e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setOpen(v => !v);
                  }
                }
              : undefined
          }
        >
          <span className="et-verb">
            {redacted ? t('chat.trace.redacted') : verbText(item.verb, t, item.status === 'running')}
          </span>
          {isThink && item.thinking?.format === 'summary' && (
            <span className="et-badge" data-trace-think-badge="summary" title={t('chat.trace.summaryBadge')}>
              {t('chat.trace.summaryBadge')}
            </span>
          )}
          {target && (
            <span className={`et-target${commandOf(item) ? ' mono' : ''}`}>{target}</span>
          )}
          {thinkPreview && (
            <span className="et-preview" data-trace-think-preview>
              {thinkPreview}
            </span>
          )}
          {item.diff && !isThink && <DiffTag diff={item.diff} />}
          {meta && <span className="et-meta">{meta}</span>}
        </div>
        {open && hasDetail && <RowDetail item={item} hunks={hunks} t={t} />}
      </div>
    </div>
  );
}

/** shell 工具的 command（非 shell 返回空串） */
function commandOf(item: TraceItem): string {
  if (item.kind !== 'tool') return '';
  const cmd = item.block?.input?.command;
  return typeof cmd === 'string' ? cmd : '';
}

function RowDetail({
  item,
  hunks,
  t,
}: {
  item: ResolvedTraceItem;
  hunks: ReturnType<typeof buildDiffHunks>;
  t: Translate;
}) {
  if (item.kind === 'thinking') {
    const text = item.thinking?.text ?? '';
    if (!text) return null;
    return (
      <div className="et-detail et-think" data-trace-think-note>
        {text.length > THINK_LIMIT ? `${text.slice(0, THINK_LIMIT)}…` : text}
      </div>
    );
  }

  if (hunks) {
    return (
      <div className="et-detail" data-trace-diff-body>
        <DiffView hunks={hunks} />
      </div>
    );
  }

  const cmd = commandOf(item);
  const output = item.block?.output ?? '';
  if (cmd || output) {
    return (
      <div className="et-detail">
        {cmd && (
          <div className="et-cmd" data-tool-cmd>
            $ {cmd.slice(0, CMD_LIMIT)}
          </div>
        )}
        {output && <OutputBox text={output} running={item.status === 'running'} isError={item.status === 'error'} t={t} />}
      </div>
    );
  }

  const input = item.block?.input;
  if (!input || Object.keys(input).length === 0) return null;
  let json = '';
  try {
    json = JSON.stringify(input, null, 2);
  } catch {
    json = String(input);
  }
  return (
    <div className="et-detail">
      <pre className="et-pre" data-tool-input>
        {json.slice(0, INPUT_LIMIT)}
      </pre>
    </div>
  );
}

/**
 * 命令输出：**上限 5 行区内滚动 + 吸底跟随 + 上滚冻结**。
 *
 * 与旧轨迹同一口径（用户 2026-11-21 拍板）：流式中贴底；用户向上滚走即冻结
 * 在当时的文本快照（不再被新输出拽走），滚回底部恢复跟随。
 */
function OutputBox({
  text,
  running,
  isError,
  t,
}: {
  text: string;
  running: boolean;
  isError?: boolean;
  t: Translate;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [frozen, setFrozen] = useState<string | null>(null);
  const followedRef = useRef(false);

  useEffect(() => {
    if (!running) return;
    followedRef.current = true;
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [running, text]);

  const display = frozen ?? text;
  return (
    <div className="et-out-wrap">
      <div className="et-dlabel">
        <span>{isError ? t('chat.trace.error') : t('chat.trace.output')}</span>
        <span className="et-dhint">{t('chat.trace.outputCap')}</span>
      </div>
      <div
        ref={ref}
        className={`et-out${isError ? ' is-error' : ''}`}
        data-tool-output
        onScroll={el => {
          if (!running || !followedRef.current) return;
          const box = el.currentTarget;
          const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight <= 8;
          if (!atBottom && frozen === null) setFrozen(text);
          else if (atBottom && frozen !== null) setFrozen(null);
        }}
      >
        {display}
      </div>
    </div>
  );
}
