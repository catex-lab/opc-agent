import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronLeft,
  Copy,
  Database,
  EllipsisVertical,
  Lock,
  Maximize2,
  PanelRightClose,
  PanelRightOpen,
  RotateCcw,
  Search,
  Settings,
  Sparkles,
} from 'lucide-react';
import type {
  KbBackfillResult,
  KbScope,
  KbSearchResult,
  KbSessionSummary,
  KbStatus,
  KbToolPolicy,
} from './types';
import type {
  KbGraphChunk,
  KbGraphResponse,
  KbGraphSessionNode,
  KbGraphTopicNode,
  KbGraphTraceResponse,
  KbTopicNamesResponse,
} from '../../../shared/kb-graph';
import {
  KbApiError,
  backfillKb,
  fetchAgentNames,
  fetchKbStatus,
  fetchKbToolPolicy,
  fetchSessionSummaries,
  patchKbPolicy,
  patchKbSession,
  patchKbToolEnabled,
  rebuildKb,
  searchKb,
} from './kbApi';
import {
  KB_SCOPE_LABEL,
  KB_SCOPE_ORDER,
  formatBytes,
  formatShortTime,
  formatTime,
} from './format';
import { KbHitCard } from './KbHitCard';
import { StatusDot } from '../StatusDot';
import { GraphCanvas, type GraphCanvasHandle } from './graph/GraphCanvas';
import { GraphInspector, GraphSettingsPanel, GraphSidebar } from './GraphSidebar';
import {
  describeGraphError,
  fetchKbGraph,
  fetchKbGraphChunks,
  fetchKbGraphTrace,
  fetchTopicNames,
  putTopicName,
  resetKbTopicNames,
  isAbortError,
} from './graph/graphApi';
import {
  DEFAULT_GRAPH_RELATIONS,
  collectAgentFacets,
  filterGraph,
  type GraphRelations,
} from './graph/graphFilter';
import { DEFAULT_LAYOUT_PARAMS, type LayoutParams } from './graph/graphLayout';
import { clearLayoutMemory } from './graph/graphLayoutMemory';
import { buildFocus, clampFocusDepth } from './graph/graphFocus';
import {
  TIMELINE_STEP_MS,
  buildTimelineGraph,
  buildTimelineStops,
} from './graph/graphTimeline';
import { TimelineBar } from './graph/TimelineBar';
import { GraphTrace } from './graph/GraphTrace';

export const KB_SCOPE_STORAGE_PREFIX = 'opc.kb.scope.';

export function readSavedKbScope(sessionId: string): KbScope {
  try {
    const saved = localStorage.getItem(`${KB_SCOPE_STORAGE_PREFIX}${sessionId}`);
    if (saved === 'session' || saved === 'workspace' || saved === 'project' || saved === 'all') {
      return saved;
    }
  } catch {
    /* localStorage 不可用时回落到默认范围 */
  }
  return 'session';
}

const SCOPE_HINT: Record<KbScope, string> = {
  session: '只检索当前这条会话里的对话 · 默认范围',
  workspace: '同一工作目录下的会话',
  project: '当前项目及其子目录下的会话',
  all: '所有项目的全部会话',
};

interface KnowledgeBasePanelProps {
  open: boolean;
  sessionId: string;
  sessionTitle?: string;
  scope: KbScope;
  onScopeChange: (scope: KbScope) => void;
  onClose: () => void;
  onOpenConversation?: (sessionId: string, messageId: string) => void;
}

type BusyKind = '' | 'session' | 'recent' | 'full' | 'rebuild';

type PanelView = 'search' | 'graph' | 'index';

const PANEL_VIEW_TABS: Array<{ id: PanelView; label: string }> = [
  { id: 'search', label: '检索' },
  { id: 'graph', label: '关系图谱' },
  { id: 'index', label: '索引管理' },
];

// v2 换 key：旧版本挂载即写 '0' 会把新默认（折叠）吃掉
const RIGHT_COLLAPSED_KEY = 'opc.kb.graph.rightCollapsed.v2'; // secret-scan:ignore localStorage 键名，不是密钥

function readRightCollapsed(): boolean {
  try {
    if (typeof window === 'undefined') return true;
    // 未设置或 '1' 都折叠；只有用户显式选择展开（'0'）才展开
    return window.localStorage.getItem(RIGHT_COLLAPSED_KEY) !== '0';
  } catch {
    return true;
  }
}

export function KnowledgeBasePanel({
  open,
  sessionId,
  sessionTitle,
  scope,
  onScopeChange,
  onClose,
  onOpenConversation,
}: KnowledgeBasePanelProps) {
  const navigate = useNavigate();
  const [status, setStatus] = useState<KbStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [pendingScope, setPendingScope] = useState<KbScope | null>(null);
  const [sessions, setSessions] = useState<Record<string, KbSessionSummary>>({});
  const [agents, setAgents] = useState<Record<string, string>>({});
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = useState<KbSearchResult | null>(null);
  const [searchError, setSearchError] = useState('');
  const [busy, setBusy] = useState<BusyKind>('');
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  /**
   * 2026-12-21：知识库从弹窗改为原生页面（路由 /knowledge）。
   * 页头范围选择器与索引页共用同一份 scope；roleFilter 只筛已返回的命中。
   */
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const [roleFilter, setRoleFilter] = useState<'all' | 'user' | 'assistant'>('all');
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [toolPolicy, setToolPolicy] = useState<KbToolPolicy | null>(null);
  const [toolBusy, setToolBusy] = useState('');
  const [toolFeedback, setToolFeedback] = useState('');
  const seqRef = useRef(0);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const scopePickerRef = useRef<HTMLDivElement | null>(null);

  /* ── 视图切换（检索 / 关系图谱 / 索引管理） ── */
  const [view, setView] = useState<PanelView>('search');
  /** 从检索/索引跳进图谱时记下来路，图谱里提供「返回」而不是让用户自己找 tab。 */
  const [graphReturnView, setGraphReturnView] = useState<PanelView | null>(null);
  /** 跳转目标在图谱数据到达后才生效，避免对尚未渲染的节点 centerOn。 */
  const [graphPendingTarget, setGraphPendingTarget] = useState<string | null>(null);

  /* ── 关系图谱状态 ── */
  const [graphData, setGraphData] = useState<KbGraphResponse | null>(null);
  const [graphLoading, setGraphLoading] = useState(false);
  const [graphError, setGraphError] = useState('');
  const [graphReloadKey, setGraphReloadKey] = useState(0);
  const [graphQuery, setGraphQuery] = useState('');
  const [graphRelations, setGraphRelations] = useState<GraphRelations>(DEFAULT_GRAPH_RELATIONS);
  const [graphTopicId, setGraphTopicId] = useState<string | null>(null);
  const [graphAgentId, setGraphAgentId] = useState<string | null>(null);
  const [graphShowOrphans, setGraphShowOrphans] = useState(true);
  const [graphSelectedId, setGraphSelectedId] = useState<string | null>(null);
  const [graphParams, setGraphParams] = useState<LayoutParams>(DEFAULT_LAYOUT_PARAMS);
  const [graphLabelFade, setGraphLabelFade] = useState(0.5);
  const [graphArrows, setGraphArrows] = useState(true);
  const [graphParticles, setGraphParticles] = useState(true);
  const [graphBreathe, setGraphBreathe] = useState(true);
  const [graphSmartLabels, setGraphSmartLabels] = useState(true);
  const [graphSettingsOpen, setGraphSettingsOpen] = useState(false);
  const [graphSettingsAnchor, setGraphSettingsAnchor] = useState<'left' | 'right'>('left');
  const [graphRightCollapsed, setGraphRightCollapsed] = useState(readRightCollapsed);
  const [graphMoreOpen, setGraphMoreOpen] = useState(false);
  const [graphToast, setGraphToast] = useState('');
  const graphToastTimerRef = useRef<number | null>(null);
  const [graphFocusActive, setGraphFocusActive] = useState(false);
  const [graphFocusDepth, setGraphFocusDepth] = useState(1);
  const [graphFocusCenter, setGraphFocusCenter] = useState<string | null>(null);
  const [graphChunks, setGraphChunks] = useState<KbGraphChunk[] | null>(null);
  const [graphChunksLoading, setGraphChunksLoading] = useState(false);
  const [graphTraceOpen, setGraphTraceOpen] = useState(false);
  const [graphTrace, setGraphTrace] = useState<KbGraphTraceResponse | null>(null);
  const [graphTraceLoading, setGraphTraceLoading] = useState(false);
  const [graphTraceError, setGraphTraceError] = useState('');
  const [topicNames, setTopicNames] = useState<Record<string, string>>({});
  const [timelineActive, setTimelineActive] = useState(false);
  const [timelineCursor, setTimelineCursor] = useState(0);
  const [timelinePlaying, setTimelinePlaying] = useState(false);
  const [reduceMotion, setReduceMotion] = useState(false);
  const graphCanvasRef = useRef<GraphCanvasHandle | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setReduceMotion(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  /**
   * Esc 离开知识库页；打开时焦点移入页面根（读屏与键盘用户都有一个明确起点）。
   *
   * 2026-12-21（页面化）：原先这里还有「Tab 只在面板内循环」的焦点陷阱 ——
   * 那是模态弹层才需要的约束。知识库现在是原生页面，左侧导航栏、设置入口
   * 都必须能被 Tab 到；保留焦点陷阱会让人以为应用卡住了。
   *
   * ⚠️ 一次性 focus 不能依赖 onClose 这种易变回调（12-10 的教训）：每次
   * 父组件重渲染都会换一个新函数，effect 跟着重跑就会反复抢焦点。这里
   * focus 只依赖 open，Esc 则按 scopeMenuOpen 分流（菜单开着时先关菜单）。
   */
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (scopeMenuOpen) setScopeMenuOpen(false);
      else if (graphMoreOpen) setGraphMoreOpen(false);
      else if (graphSettingsOpen) setGraphSettingsOpen(false);
      else onClose();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose, scopeMenuOpen, graphMoreOpen, graphSettingsOpen]);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => panelRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  /** 页头范围菜单：点击菜单外任意位置收起，避免它一直盖在内容上。 */
  useEffect(() => {
    if (!scopeMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && scopePickerRef.current?.contains(target)) return;
      setScopeMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [scopeMenuOpen]);

  /** 切分区后内容区回到顶部（与原型一致：换页不继承上一页的滚动位置）。 */
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [view]);

  const refreshStatus = useCallback(async () => {
    const seq = ++seqRef.current;
    const next = await fetchKbStatus();
    // 服务端未启用知识库时会返回 200 + 空对象，旧代码直接把它当状态用，
    // 全局入口点开就白屏（Cannot read properties of undefined）。
    // 返回结构不完整时按错误处理，让面板走错误态而不是崩掉整个应用。
    if (!next || typeof next.chunkCount !== 'number' || !next.policy) {
      throw new KbApiError('知识库服务未就绪', 503);
    }
    if (seq !== seqRef.current) return null;
    setStatus(next);
    return next;
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    setSearchResult(null);
    setSearchError('');
    setFeedback(null);
    setConfirmRebuild(false);
    setScopeMenuOpen(false);
    setRoleFilter('all');
    setToolFeedback('');
    setView('search');
    setGraphReturnView(null);
    setGraphPendingTarget(null);
    setGraphSettingsOpen(false);
    setGraphSettingsAnchor('left');
    setGraphMoreOpen(false);
    setGraphFocusActive(false);
    setGraphFocusDepth(1);
    setGraphFocusCenter(null);
    setGraphChunks(null);
    setGraphTraceOpen(false);
    setGraphTrace(null);
    setGraphTraceError('');
    setTimelineActive(false);
    setTimelineCursor(0);
    setTimelinePlaying(false);
    setGraphQuery('');
    setGraphRelations(DEFAULT_GRAPH_RELATIONS);
    setGraphTopicId(null);
    setGraphAgentId(null);
    setGraphShowOrphans(true);
    setGraphSelectedId(null);
    setGraphError('');
    setGraphData(null);
    (async () => {
      try {
        const [nextStatus, sessionList, agentMap, toolPolicyNext] = await Promise.all([
          refreshStatus(),
          fetchSessionSummaries(),
          fetchAgentNames(),
          fetchKbToolPolicy(),
        ]);
        if (cancelled) return;
        setStatus(nextStatus);
        setSessions(
          Object.fromEntries(sessionList.map(item => [item.id, item]))
        );
        setAgents(agentMap);
        setToolPolicy(toolPolicyNext);
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : '读取索引状态失败');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, sessionId]);

  // 策略没打开时，已保存的范围必须退回默认范围（本会话），避免界面显示一个实际检索不到的范围。
  useEffect(() => {
    if (!status) return;
    if (scope === 'project' && !status?.policy?.allowProject) onScopeChange('session');
    if (scope === 'all' && !status?.policy?.allowAll) onScopeChange('session');
  }, [status, scope, onScopeChange]);

  // 范围变了之后旧结果不再具代表性，清掉避免「范围写 A、结果来自 B」。
  useEffect(() => {
    setSearchResult(null);
    setSearchError('');
    setGraphSelectedId(null);
    setGraphFocusCenter(null);
  }, [scope]);

  const applyScope = useCallback(
    (next: KbScope) => {
      onScopeChange(next);
      try {
        localStorage.setItem(`${KB_SCOPE_STORAGE_PREFIX}${sessionId}`, next);
      } catch {
        /* 忽略存储失败，范围仍在本次会话内生效 */
      }
      setPendingScope(null);
    },
    [onScopeChange, sessionId]
  );

  const selectScope = useCallback(
    (next: KbScope) => {
      const locked =
        (next === 'project' && !status?.policy.allowProject) ||
        (next === 'all' && !status?.policy.allowAll);
      if (locked) {
        setPendingScope(next);
        return;
      }
      applyScope(next);
    },
    [applyScope, status]
  );

  const confirmPendingScope = useCallback(async () => {
    if (!pendingScope) return;
    setBusy('session');
    setFeedback(null);
    try {
      const patch =
        pendingScope === 'project' ? { allowProject: true } : { allowAll: true };
      await patchKbPolicy(patch);
      await refreshStatus();
      applyScope(pendingScope);
    } catch (e) {
      setFeedback({ kind: 'err', text: e instanceof KbApiError ? e.message : '范围策略保存失败' });
    } finally {
      setBusy('');
    }
  }, [applyScope, pendingScope, refreshStatus]);

  const disabledInfo = status?.disabledSessions?.find(item => item.sessionId === sessionId);

  const toggleSession = useCallback(
    async (indexed: boolean) => {
      if (!sessionId) return;
      setBusy('session');
      setFeedback(null);
      try {
        await patchKbSession(sessionId, indexed);
        await refreshStatus();
        setFeedback({
          kind: 'ok',
          text: indexed ? '已恢复该会话的索引，新消息会继续记录。' : '已停止索引该会话，此前的切片已删除。',
        });
      } catch (e) {
        setFeedback({
          kind: 'err',
          text: e instanceof KbApiError ? e.message : '会话索引状态保存失败',
        });
      } finally {
        setBusy('');
      }
    },
    [refreshStatus, sessionId]
  );

  const toggleAgentTool = useCallback(
    async (agentId: string, enabled: boolean) => {
      setToolBusy(agentId);
      setToolFeedback('');
      try {
        const next = await patchKbToolEnabled(agentId, enabled);
        setToolPolicy(next);
        setToolFeedback(
          enabled
            ? '已开启：该 Agent 本轮可直接检索，最多 2 次。'
            : '已关闭：该 Agent 不再主动检索，首轮自动注入仍生效。'
        );
      } catch (e) {
        setToolFeedback(e instanceof KbApiError ? e.message : '工具开关保存失败');
      } finally {
        setToolBusy('');
      }
    },
    []
  );

  const runBackfill = useCallback(
    async (mode: 'recent' | 'full') => {
      setBusy(mode);
      setFeedback(null);
      setError('');
      try {
        const result = await backfillKb(mode);
        await refreshStatus();
        setFeedback({ kind: 'ok', text: describeBackfill(result, mode) });
      } catch (e) {
        setFeedback({
          kind: 'err',
          text: e instanceof KbApiError ? e.message : '回填失败，请重试',
        });
      } finally {
        setBusy('');
      }
    },
    [refreshStatus]
  );

  const runRebuild = useCallback(async () => {
    setConfirmRebuild(false);
    setBusy('rebuild');
    setFeedback(null);
    try {
      const result = await rebuildKb();
      await refreshStatus();
      setFeedback({ kind: 'ok', text: describeBackfill(result, 'full', true) });
    } catch (e) {
      setFeedback({
        kind: 'err',
        text: e instanceof KbApiError ? e.message : '重建失败，请重试',
      });
    } finally {
      setBusy('');
    }
  }, [refreshStatus]);

  const runSearch = useCallback(async () => {
    const keyword = query.trim();
    if (!keyword || !sessionId) return;
    setSearching(true);
    setSearchError('');
    setSearchResult(null);
    try {
      const result = await searchKb({ query: keyword, sessionId, scope, topK: 4 });
      setSearchResult(result);
    } catch (e) {
      setSearchError(e instanceof KbApiError ? e.message : '检索失败，请重试');
    } finally {
      setSearching(false);
    }
  }, [query, scope, sessionId]);

  /**
   * 回到原对话：页面化后路由切换本身就会离开知识库页，不再额外调 onClose
   * （否则 App 的「返回锚点会话」会把这里刚导航过去的 /chat/:id 覆盖掉）。
   * 夹具传了 onOpenConversation 时仍只交付参数，由夹具自己决定怎么收尾。
   */
  const openConversation = useCallback(
    (targetSessionId: string, messageId: string) => {
      if (onOpenConversation) {
        onOpenConversation(targetSessionId, messageId);
      } else {
        navigate(`/chat/${targetSessionId}#msg-${messageId}`);
      }
    },
    [navigate, onOpenConversation]
  );

  /* ══════════════ 关系图谱：取数、派生与交互 ══════════════ */

  /** 图谱是否已有数据：后台静默刷新时不再弹「正在生成关系图谱…」盖住画布 */
  const graphDataRef = useRef(false);
  /** 上一次见到的索引指纹（切片数/会话数/回填时间/大小）：变了就静默重取图谱 */
  const kbFingerprintRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open || view !== 'graph' || !sessionId) return;
    const controller = new AbortController();
    let cancelled = false;
    // 已有图谱时是后台静默刷新（知识在增长），不显示加载态
    if (!graphDataRef.current) setGraphLoading(true);
    setGraphError('');
    fetchKbGraph({ sessionId, scope, signal: controller.signal })
      .then(data => {
        if (cancelled) return;
        graphDataRef.current = true;
        setGraphData(data);
      })
      .catch(err => {
        if (cancelled || isAbortError(err)) return;
        setGraphError(describeGraphError(err));
      })
      .finally(() => {
        if (!cancelled) setGraphLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [open, view, sessionId, scope, graphReloadKey]);

  /**
   * 知识在后台增长时图谱要「活」起来：轻量轮询 /api/kb/status（不碰 /api/kb/graph
   * 的请求计数），指纹一变（切片数/会话数/回填时间/大小）就静默重取图谱，
   * 新节点在画布里放大入场。页面不可见时暂停，离开图谱视图即停。
   */
  useEffect(() => {
    if (!open || view !== 'graph' || !sessionId) return;
    let disposed = false;
    const fingerprintOf = (s: KbStatus): string =>
      `${s.chunkCount}|${s.sessionCount}|${s.lastBackfillAt ?? ''}|${s.sizeBytes}`;
    const tick = async () => {
      if (disposed) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      try {
        const next = await fetchKbStatus();
        if (disposed) return;
        const fp = fingerprintOf(next);
        if (kbFingerprintRef.current === null) {
          kbFingerprintRef.current = fp;
          return;
        }
        if (kbFingerprintRef.current !== fp) {
          kbFingerprintRef.current = fp;
          setStatus(next);
          setGraphReloadKey(key => key + 1);
        }
      } catch {
        /* 状态轮询失败不影响图谱本身 */
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 5000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [open, view, sessionId]);

  const filteredGraph = useMemo(
    () =>
      filterGraph(graphData ?? { nodes: [], edges: [] }, {
        relations: graphRelations,
        topicId: graphTopicId,
        agentId: graphAgentId,
        showOrphans: graphShowOrphans,
        query: graphQuery,
        agentNames: agents,
      }),
    [graphData, graphRelations, graphTopicId, graphAgentId, graphShowOrphans, graphQuery, agents]
  );

  // 时间轴切片：先按 time_end 过滤，再叠加聚焦；两层的输出形状一致。
  const timelineStops = useMemo(() => buildTimelineStops(filteredGraph), [filteredGraph]);
  const timelineGraph = useMemo(
    () =>
      timelineActive
        ? buildTimelineGraph(filteredGraph, timelineStops, timelineCursor)
        : filteredGraph,
    [timelineActive, filteredGraph, timelineStops, timelineCursor]
  );
  useEffect(() => {
    if (timelineCursor > timelineStops.length - 1) {
      setTimelineCursor(Math.max(0, timelineStops.length - 1));
    }
  }, [timelineCursor, timelineStops.length]);
  useEffect(() => {
    if (!open || view !== 'graph' || !timelineActive || !timelinePlaying || reduceMotion) return;
    if (timelineCursor >= timelineStops.length - 1) {
      setTimelinePlaying(false);
      return;
    }
    const timer = window.setTimeout(
      () => setTimelineCursor(current => Math.min(current + 1, timelineStops.length - 1)),
      TIMELINE_STEP_MS
    );
    return () => window.clearTimeout(timer);
  }, [open, view, timelineActive, timelinePlaying, reduceMotion, timelineCursor, timelineStops.length]);

  // 聚焦中心优先级：显式重定中心 > 当前选中 > 本会话 > 图上第一个可见节点。
  const focusCenter = useMemo(() => {
    if (!graphFocusActive) return null;
    const candidates = [
      graphFocusCenter,
      graphSelectedId,
      `s:${sessionId}`,
      timelineGraph.nodes[0]?.id,
    ];
    return candidates.find(id => !!id && timelineGraph.nodeById.has(id)) ?? null;
  }, [graphFocusActive, graphFocusCenter, graphSelectedId, sessionId, timelineGraph]);

  const focusedGraph = useMemo(
    () => buildFocus(timelineGraph, focusCenter, graphFocusDepth),
    [timelineGraph, focusCenter, graphFocusDepth]
  );

  const selectedSessionId = useMemo(() => {
    if (!graphSelectedId) return null;
    const node = timelineGraph.nodeById.get(graphSelectedId);
    return node?.type === 'session' ? node.sessionId : null;
  }, [graphSelectedId, timelineGraph]);

  // 片段时序链只在「聚焦 + 选中会话」时读取，避免每次打开图谱都拉一串切片。
  useEffect(() => {
    if (!open || view !== 'graph' || !graphFocusActive || !selectedSessionId) {
      setGraphChunks(null);
      return;
    }
    const controller = new AbortController();
    setGraphChunksLoading(true);
    fetchKbGraphChunks({
      sessionId,
      scope,
      target: selectedSessionId,
      signal: controller.signal,
    })
      .then(data => setGraphChunks(data.chunks))
      .catch(err => {
        if (!isAbortError(err)) setGraphChunks([]);
      })
      .finally(() => {
        if (!controller.signal.aborted) setGraphChunksLoading(false);
      });
    return () => controller.abort();
  }, [open, view, graphFocusActive, selectedSessionId, sessionId, scope, graphReloadKey]);

  useEffect(() => {
    if (!open || view !== 'graph' || !graphTraceOpen) return;
    const controller = new AbortController();
    setGraphTraceLoading(true);
    setGraphTraceError('');
    fetchKbGraphTrace({ sessionId, scope, signal: controller.signal })
      .then(setGraphTrace)
      .catch(error => {
        if (!isAbortError(error)) {
          setGraphTraceError(describeGraphError(error));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setGraphTraceLoading(false);
      });
    return () => controller.abort();
  }, [open, view, graphTraceOpen, sessionId, scope, graphReloadKey]);

  useEffect(() => {
    if (!open || view !== 'graph') return;
    const controller = new AbortController();
    fetchTopicNames(controller.signal)
      .then((data: KbTopicNamesResponse) => setTopicNames(data.names))
      .catch(() => {
        /* 重命名表读不到时仍用图谱自带的名字，不阻断图谱 */
      });
    return () => controller.abort();
  }, [open, view, graphReloadKey]);

  const graphSidebarTopics = useMemo<KbGraphTopicNode[]>(() => {
    if (!graphData) return [];
    const sessions = graphData.nodes.filter(
      (node): node is KbGraphSessionNode => node.type === 'session'
    );
    const allowed = sessions.filter(
      session =>
        (graphShowOrphans || !session.orphan) &&
        (!graphAgentId ||
          session.agents.some(agent => agent.toLowerCase() === graphAgentId.toLowerCase()))
    );
    const counts = new Map<string, number>();
    for (const session of allowed) {
      for (const ref of session.topics) counts.set(ref.id, (counts.get(ref.id) ?? 0) + 1);
    }
    return graphData.nodes
      .filter((node): node is KbGraphTopicNode => node.type === 'topic')
      .map(topic => ({ ...topic, sessionCount: counts.get(topic.id) ?? 0 }))
      .filter(topic => topic.sessionCount > 0);
  }, [graphData, graphShowOrphans, graphAgentId]);

  const graphAgents = useMemo(() => {
    if (!graphData) return [];
    const sessions = graphData.nodes.filter(
      (node): node is KbGraphSessionNode => node.type === 'session'
    );
    return collectAgentFacets(sessions, agents);
  }, [graphData, agents]);

  // 数据变化后，指向已不存在节点的筛选/选中要清掉，避免「筛选写 A、画布空」。
  useEffect(() => {
    if (!graphData) return;
    if (graphSelectedId && !graphData.nodes.some(node => node.id === graphSelectedId)) {
      setGraphSelectedId(null);
    }
    if (
      graphTopicId &&
      !graphData.nodes.some(node => node.type === 'topic' && node.id === graphTopicId)
    ) {
      setGraphTopicId(null);
    }
    if (
      graphAgentId &&
      !graphData.nodes.some(
        node =>
          node.type === 'session' &&
          node.agents.some(agent => agent.toLowerCase() === graphAgentId.toLowerCase())
      )
    ) {
      setGraphAgentId(null);
    }
  }, [graphData, graphSelectedId, graphTopicId, graphAgentId]);

  // 被可见性筛选隐藏的选中节点不再保留（否则右栏显示一个画布上看不到的节点）。
  useEffect(() => {
    if (graphSelectedId && !filteredGraph.nodeById.has(graphSelectedId)) {
      setGraphSelectedId(null);
    }
  }, [filteredGraph, graphSelectedId]);

  const toggleGraphRelation = useCallback(
    (kind: keyof GraphRelations, next: boolean) => {
      setGraphRelations(prev => ({ ...prev, [kind]: next }));
    },
    []
  );

  // 聚焦态下单击节点即重定中心；非聚焦态只选中。
  const selectGraphNode = useCallback(
    (nodeId: string | null) => {
      setGraphSelectedId(nodeId);
      if (graphFocusActive && nodeId) setGraphFocusCenter(nodeId);
    },
    [graphFocusActive]
  );

  const toggleGraphFocus = useCallback(() => {
    setGraphFocusActive(value => {
      if (!value) setGraphFocusCenter(graphSelectedId ?? `s:${sessionId}`);
      return !value;
    });
  }, [graphSelectedId, sessionId]);

  const renameTopic = useCallback((sourceName: string, value: string) => {
    void putTopicName(sourceName, value)
      .then(data => {
        setTopicNames(data.names);
        setGraphReloadKey(key => key + 1);
      })
      .catch(() => {
        /* 保存失败保留当前名称，下次进图谱再拉一次 */
      });
  }, []);

  const resetTopicNameOverrides = useCallback(() => {
    void resetKbTopicNames()
      .then(data => {
        setTopicNames(data.names);
        setGraphReloadKey(key => key + 1);
      })
      .catch(() => {
        /* 同上 */
      });
  }, []);

  const toggleTimeline = useCallback(() => {
    setTimelineActive(active => {
      if (active) {
        setTimelinePlaying(false);
        setTimelineCursor(0);
      } else {
        setTimelineCursor(0);
        setTimelinePlaying(!reduceMotion);
      }
      return !active;
    });
  }, [reduceMotion]);

  const seekTimeline = useCallback((cursor: number) => {
    setTimelineCursor(cursor);
    setTimelinePlaying(false);
  }, []);

  const focusGraphChunk = useCallback((targetSessionId: string) => {
    const nodeId = `s:${targetSessionId}`;
    setGraphFocusCenter(nodeId);
    graphCanvasRef.current?.centerOn(nodeId);
  }, []);

  const locateTraceNode = useCallback((nodeId: string) => {
    setGraphSelectedId(nodeId);
    setGraphFocusCenter(nodeId);
    setGraphTraceOpen(false);
    graphCanvasRef.current?.centerOn(nodeId);
  }, []);

  /** 检索命中卡 → 图谱：记住来路，数据到达后选中并居中目标会话。 */
  const viewInGraph = useCallback(
    (targetSessionId: string) => {
      setGraphReturnView(view === 'graph' ? null : view);
      setGraphPendingTarget(targetSessionId);
      setGraphSelectedId(`s:${targetSessionId}`);
      setGraphFocusCenter(`s:${targetSessionId}`);
      setView('graph');
    },
    [view]
  );

  useEffect(() => {
    if (view !== 'graph' || !graphPendingTarget || !graphData) return;
    const nodeId = `s:${graphPendingTarget}`;
    if (!filteredGraph.nodeById.has(nodeId)) return;
    let frame = 0;
    let attempts = 0;
    const place = () => {
      // 布局首帧才建节点；等画布真的能定位到它再居中，否则 centerOn 是空操作。
      if (graphCanvasRef.current?.getNodeScreenPoint(nodeId)) {
        setGraphSelectedId(nodeId);
        setGraphFocusCenter(nodeId);
        graphCanvasRef.current.centerOn(nodeId);
        setGraphPendingTarget(null);
        return;
      }
      if (attempts++ < 60) frame = requestAnimationFrame(place);
    };
    frame = requestAnimationFrame(place);
    return () => cancelAnimationFrame(frame);
  }, [view, graphPendingTarget, graphData, filteredGraph]);

  const leaveGraph = useCallback(() => {
    setView(graphReturnView ?? 'search');
    setGraphReturnView(null);
    setGraphPendingTarget(null);
  }, [graphReturnView]);

  const resetGraphSettings = useCallback(() => {
    setGraphParams(DEFAULT_LAYOUT_PARAMS);
    setGraphLabelFade(0.5);
    setGraphShowOrphans(true);
    setGraphArrows(true);
    setGraphParticles(true);
    setGraphBreathe(true);
    setGraphSmartLabels(true);
  }, []);

  /* ── 图谱右栏折叠 / 右上角工具簇 / 设置浮层 / 更多菜单 ── */
  // 首次挂载不写入：让「未设置 = 默认折叠」真正生效，只在用户主动切换后记住选择
  const collapsedMountedRef = useRef(false);
  useEffect(() => {
    if (!collapsedMountedRef.current) {
      collapsedMountedRef.current = true;
      return;
    }
    try {
      window.localStorage.setItem(RIGHT_COLLAPSED_KEY, graphRightCollapsed ? '1' : '0');
    } catch {
      /* 隐私模式：仅本次会话生效 */
    }
  }, [graphRightCollapsed]);

  const showGraphToast = useCallback((text: string) => {
    setGraphToast(text);
    if (graphToastTimerRef.current !== null) window.clearTimeout(graphToastTimerRef.current);
    graphToastTimerRef.current = window.setTimeout(() => setGraphToast(''), 1800);
  }, []);

  useEffect(
    () => () => {
      if (graphToastTimerRef.current !== null) window.clearTimeout(graphToastTimerRef.current);
    },
    []
  );

  const toggleGraphRight = useCallback(() => {
    setGraphRightCollapsed(value => !value);
    setGraphMoreOpen(false);
  }, []);

  const toggleGraphSettings = useCallback(
    (anchor: 'left' | 'right') => {
      setGraphMoreOpen(false);
      setGraphSettingsAnchor(anchor);
      setGraphSettingsOpen(prev => !(prev && graphSettingsAnchor === anchor));
    },
    [graphSettingsAnchor]
  );

  const replayGraph = useCallback(() => {
    setGraphMoreOpen(false);
    graphCanvasRef.current?.replay();
  }, []);

  const copyGraphImage = useCallback(async () => {
    setGraphMoreOpen(false);
    const copied = await graphCanvasRef.current?.copyImage();
    showGraphToast(copied ? '已复制图谱截图' : '复制失败：当前环境不支持剪贴板图片');
  }, [showGraphToast]);

  const clearGraphLayout = useCallback(() => {
    setGraphMoreOpen(false);
    clearLayoutMemory(graphData?.layoutKey ?? '');
    graphCanvasRef.current?.relayout();
    showGraphToast('已重置布局记忆');
  }, [graphData, showGraphToast]);

  const closeGraphPopovers = useCallback(() => {
    setGraphMoreOpen(false);
    setGraphSettingsOpen(false);
  }, []);

  const openGraphSession = useCallback(
    (targetSessionId: string) => {
      if (!targetSessionId) return;
      if (targetSessionId === sessionId) {
        onClose();
        return;
      }
      // 同上：navigate 已经离开知识库页，不需要再 onClose 回锚点会话。
      navigate(`/chat/${targetSessionId}`);
    },
    [navigate, onClose, sessionId]
  );

  const centerGraphNode = useCallback((nodeId: string) => {
    setGraphSelectedId(nodeId);
    graphCanvasRef.current?.centerOn(nodeId);
  }, []);

  if (!open) return null;

  const notIndexed = !!status && status.chunkCount === 0;
  const sessionDisabled = !!disabledInfo;
  const autoStopped = disabledInfo?.reason === 'auto_failure';
  const sessionLabel =
    sessionTitle || (sessionId ? `会话 ${sessionId.slice(0, 8)}` : '当前会话');
  const scopeLocked = (item: KbScope) =>
    (item === 'project' && !status?.policy.allowProject) ||
    (item === 'all' && !status?.policy.allowAll);

  /** 范围确认提示：检索 / 索引 / 图谱三视图共用同一份（图谱页由画布上方渲染）。 */
  const scopeNotice = pendingScope ? (
    <div className="kb-notice" data-kb-scope-notice>
      <p>
        开启「{KB_SCOPE_LABEL[pendingScope]}」后，其他会话内容可被检索与展示。
        确认会写入范围策略，之后仍可随时关闭。
      </p>
      <div className="kb-inline-actions">
        <button type="button" className="kb-btn" onClick={() => setPendingScope(null)}>
          取消
        </button>
        <button
          type="button"
          className="kb-btn kb-btn-primary"
          disabled={busy === 'session'}
          onClick={() => void confirmPendingScope()}
        >
          {busy === 'session' ? '正在开启…' : '开启并切换'}
        </button>
      </div>
    </div>
  ) : null;

  /** 运行状态：与状态点同源（启用 = 绿实心，未启用 / 已停 = 灰空心）。 */
  const runState = sessionDisabled
    ? { label: '本会话已停', color: 'var(--tc-status-muted)', textColor: 'var(--tc-status-muted)', shape: 'hollow' as const }
    : status?.initialized
      ? { label: '已启用', color: 'var(--tc-status-dot-ok)', textColor: 'var(--tc-status-ok)', shape: 'solid' as const }
      : { label: '未建索引', color: 'var(--tc-status-muted)', textColor: 'var(--tc-status-muted)', shape: 'hollow' as const };

  const hits = searchResult?.hits ?? [];
  const visibleHits = hits.filter(hit => {
    if (roleFilter === 'all') return true;
    // mixed 切片同时含用户提问与助手回答，两个筛选都该看到它。
    if (roleFilter === 'user') return hit.role === 'user' || hit.role === 'mixed';
    return hit.role === 'assistant' || hit.role === 'mixed';
  });

  /**
   * 2026-12-21：知识库不再是一个弹窗，而是 /knowledge 路由下的原生页面。
   * 外框由所在栏决定（占满导航条右侧），三视图共用同一页头与 tab 行；
   * 切 tab 只换内容区，不再出现 680 ↔ 1320×800 的尺寸跳变。
   */
  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      className="kb-page"
      aria-labelledby="kb-panel-title"
      data-kb-panel
      data-kb-view={view}
    >
      <header className="kb-page-head">
        <div className="kb-page-title-wrap">
          <div className="kb-kicker">跨 Agent 知识库</div>
          <h2 className="kb-title" id="kb-panel-title">
            知识库 <span className="kb-title-ctx">· {sessionLabel}</span>
          </h2>
        </div>
        <div className="kb-page-actions">
          <div className="kb-scope-picker" ref={scopePickerRef}>
            <button
              type="button"
              className="kb-scope-picker-btn"
              data-kb-scope-picker
              aria-haspopup="listbox"
              aria-expanded={scopeMenuOpen}
              title="切换检索与图谱范围"
              onClick={() => setScopeMenuOpen(value => !value)}
            >
              范围 <strong>{KB_SCOPE_LABEL[scope]}</strong>
              <ChevronDown size={14} strokeWidth={2} aria-hidden="true" />
            </button>
            {scopeMenuOpen ? (
              <div className="kb-scope-menu" role="listbox" aria-label="检索范围" data-kb-scope-menu>
                {KB_SCOPE_ORDER.map(item => {
                  const locked = scopeLocked(item);
                  return (
                    <button
                      key={item}
                      type="button"
                      role="option"
                      aria-selected={scope === item}
                      className={`kb-scope-option${scope === item ? ' is-active' : ''}${locked ? ' is-locked' : ''}`}
                      data-kb-scope-option={item}
                      data-kb-scope-locked={locked ? 'true' : 'false'}
                      onClick={() => {
                        setScopeMenuOpen(false);
                        selectScope(item);
                      }}
                    >
                      <span className="kb-scope-option-top">
                        <span className="kb-scope-option-label">
                          {KB_SCOPE_LABEL[item]}
                          {item === 'session' ? <span className="kb-tag">默认</span> : null}
                        </span>
                        {locked ? (
                          <span className="kb-lock">
                            <Lock size={12} strokeWidth={1.5} aria-hidden="true" />
                            需显式开启
                          </span>
                        ) : null}
                      </span>
                      <span className="kb-scope-option-hint">{SCOPE_HINT[item]}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
          <button type="button" className="kb-btn kb-back-btn" data-kb-back onClick={onClose}>
            <ChevronLeft size={14} strokeWidth={1.8} aria-hidden="true" />
            返回会话
          </button>
        </div>
      </header>

      <div className="kb-view-tabs" role="tablist" aria-label="知识库视图">
        {PANEL_VIEW_TABS.map(tab => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={view === tab.id}
            className={`kb-view-tab${view === tab.id ? ' is-active' : ''}`}
            data-kb-view-tab={tab.id}
            onClick={() => setView(tab.id)}
          >
            {tab.label}
          </button>
        ))}
        {view === 'graph' && graphReturnView ? (
          <button type="button" className="kb-link kb-graph-back-tab" data-kb-graph-back onClick={leaveGraph}>
            返回{PANEL_VIEW_TABS.find(tab => tab.id === graphReturnView)?.label}
          </button>
        ) : null}
      </div>

      <div ref={bodyRef} className={`kb-body${view === 'graph' ? ' kb-body-graph' : ''}`}>
        {view === 'graph' ? (
            <div
              className={`kb-graph-view${graphSelectedId ? ' is-inspector-open' : ''}${
                graphRightCollapsed ? ' is-right-collapsed' : ''
              }`}
              data-kb-graph-view
              data-inspector-open={graphSelectedId ? 'true' : 'false'}
              data-right-collapsed={graphRightCollapsed ? 'true' : 'false'}
              data-focus-center={focusedGraph.active ? focusCenter : ''}
              data-focus-depth={focusedGraph.active ? graphFocusDepth : 0}
            >
              <GraphSidebar
                query={graphQuery}
                onQueryChange={setGraphQuery}
                parsedQuery={filteredGraph.parsedQuery}
                stats={filteredGraph.stats}
                relations={graphRelations}
                onToggleRelation={toggleGraphRelation}
                topics={graphSidebarTopics}
                topicId={graphTopicId}
                onSelectTopic={setGraphTopicId}
                agents={graphAgents}
                agentNames={agents}
                agentId={graphAgentId}
                onSelectAgent={setGraphAgentId}
                settingsOpen={graphSettingsOpen && graphSettingsAnchor === 'left'}
                onToggleSettings={() => toggleGraphSettings('left')}
                showOrphans={graphShowOrphans}
                onShowOrphansChange={setGraphShowOrphans}
                showArrows={graphArrows}
                onShowArrowsChange={setGraphArrows}
                showParticles={graphParticles}
                onShowParticlesChange={setGraphParticles}
                breathe={graphBreathe}
                onBreatheChange={setGraphBreathe}
                smartLabels={graphSmartLabels}
                onSmartLabelsChange={setGraphSmartLabels}
                params={graphParams}
                onParamsChange={setGraphParams}
                labelFade={graphLabelFade}
                onLabelFadeChange={setGraphLabelFade}
                onResetSettings={resetGraphSettings}
                focusActive={graphFocusActive}
                focusDepth={graphFocusDepth}
                onToggleFocus={toggleGraphFocus}
                onFocusDepthChange={depth => setGraphFocusDepth(clampFocusDepth(depth))}
                onOpenTrace={() => setGraphTraceOpen(true)}
                timelineActive={timelineActive}
                onToggleTimeline={toggleTimeline}
                topicNames={topicNames}
                onRenameTopic={renameTopic}
                onResetTopicNames={resetTopicNameOverrides}
              />
              <div className="kb-graph-center">
                {scopeNotice ? <div className="kb-graph-scope-notice">{scopeNotice}</div> : null}
                {graphData?.degraded.vectors && !graphError ? (
                  <div className="kb-graph-degraded" data-kb-graph-degraded role="status">
                    <AlertTriangle size={13} strokeWidth={1.6} aria-hidden="true" />
                    向量层未启用：当前只展示引用关系，语义相近与主题聚类暂不可用。
                  </div>
                ) : null}
                <GraphCanvas
                  ref={graphCanvasRef}
                  graph={focusedGraph}
                  selectedId={graphSelectedId}
                  onSelect={selectGraphNode}
                  focusActive={focusedGraph.active}
                  onOpenSession={openGraphSession}
                  onOpenTopic={topicId => setGraphTopicId(topicId)}
                  agentNames={agents}
                  resetKey={`${sessionId}|${scope}`}
                  layoutKey={graphData?.layoutKey}
                  params={graphParams}
                  labelFade={graphLabelFade}
                  showArrows={graphArrows}
                  showParticles={graphParticles}
                  breathe={graphBreathe}
                  smartLabels={graphSmartLabels}
                  loading={graphLoading}
                  error={graphError || null}
                  onRetry={() => setGraphReloadKey(key => key + 1)}
                  truncated={!!graphData?.truncated}
                  emptyHint={
                    graphQuery.trim() || graphTopicId || graphAgentId
                      ? '没有符合筛选条件的会话，试试放宽筛选。'
                      : '当前范围内还没有可展示的会话'
                  }
                >
                  <div className="kb-graph-zoom" aria-label="图谱工具">
                    <button
                      type="button"
                      title={graphRightCollapsed ? '展开详情栏' : '收起详情栏'}
                      aria-label={graphRightCollapsed ? '展开详情栏' : '收起详情栏'}
                      aria-pressed={!graphRightCollapsed}
                      data-kb-graph-detail-toggle
                      onClick={toggleGraphRight}
                    >
                      {graphRightCollapsed ? (
                        <PanelRightOpen size={14} strokeWidth={1.6} aria-hidden="true" />
                      ) : (
                        <PanelRightClose size={14} strokeWidth={1.6} aria-hidden="true" />
                      )}
                      {graphRightCollapsed && graphSelectedId ? (
                        <span className="kb-graph-tool-dot" data-kb-graph-detail-badge aria-hidden="true" />
                      ) : null}
                    </button>
                    <button
                      type="button"
                      title="图谱设置"
                      aria-label="图谱设置"
                      aria-expanded={graphSettingsOpen && graphSettingsAnchor === 'right'}
                      data-kb-graph-cluster-settings
                      onClick={() => toggleGraphSettings('right')}
                    >
                      <Settings size={14} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      title="重播生长动画"
                      aria-label="重播生长动画"
                      data-kb-graph-replay
                      onClick={replayGraph}
                    >
                      <Sparkles size={14} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      title="更多"
                      aria-label="更多"
                      aria-expanded={graphMoreOpen}
                      data-kb-graph-more
                      onClick={() => {
                        setGraphMoreOpen(value => !value);
                        setGraphSettingsOpen(false);
                      }}
                    >
                      <EllipsisVertical size={14} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                    <span className="kb-graph-zoom-sep" aria-hidden="true" />
                    <button
                      type="button"
                      title="适应画布"
                      aria-label="适应画布"
                      data-kb-graph-zoom="fit"
                      onClick={() => graphCanvasRef.current?.fit()}
                    >
                      <Maximize2 size={14} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                  </div>
                  <div className="kb-graph-stats" data-kb-graph-stats>
                    {KB_SCOPE_LABEL[scope]} · {focusedGraph.stats.sessions} 个会话 ·{' '}
                    {focusedGraph.stats.topics} 个主题 · {focusedGraph.stats.edges} 条关系
                    {focusedGraph.stats.matched > 0
                      ? ` · 命中 ${focusedGraph.stats.matched}`
                      : ''}
                  </div>
                  <div className="kb-graph-canvas-hint">
                    拖动平移 · 滚轮缩放 · 点击选中 · 双击打开会话
                  </div>
                </GraphCanvas>
                {graphSettingsOpen && graphSettingsAnchor === 'right' ? (
                  <>
                    <div
                      className="kb-graph-pop-backdrop"
                      data-kb-graph-pop-backdrop
                      onClick={closeGraphPopovers}
                    />
                    <div className="kb-graph-pop" data-kb-graph-settings-pop>
                      <GraphSettingsPanel
                        floating
                        params={graphParams}
                        onParamsChange={setGraphParams}
                        labelFade={graphLabelFade}
                        onLabelFadeChange={setGraphLabelFade}
                        showOrphans={graphShowOrphans}
                        onShowOrphansChange={setGraphShowOrphans}
                        showArrows={graphArrows}
                        onShowArrowsChange={setGraphArrows}
                        showParticles={graphParticles}
                        onShowParticlesChange={setGraphParticles}
                        breathe={graphBreathe}
                        onBreatheChange={setGraphBreathe}
                        smartLabels={graphSmartLabels}
                        onSmartLabelsChange={setGraphSmartLabels}
                        relations={graphRelations}
                        onToggleRelation={toggleGraphRelation}
                        onResetSettings={resetGraphSettings}
                        onClose={() => setGraphSettingsOpen(false)}
                      />
                    </div>
                  </>
                ) : null}
                {graphMoreOpen ? (
                  <>
                    <div
                      className="kb-graph-pop-backdrop"
                      data-kb-graph-more-backdrop
                      onClick={() => setGraphMoreOpen(false)}
                    />
                    <div className="kb-graph-more-menu" data-kb-graph-more-menu role="menu">
                      <button
                        type="button"
                        role="menuitem"
                        data-kb-graph-copy-image
                        onClick={() => void copyGraphImage()}
                      >
                        <Copy size={13} strokeWidth={1.6} aria-hidden="true" />
                        复制截图
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        data-kb-graph-more-fit
                        onClick={() => {
                          setGraphMoreOpen(false);
                          graphCanvasRef.current?.fit();
                        }}
                      >
                        <Maximize2 size={13} strokeWidth={1.6} aria-hidden="true" />
                        重置视图
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        data-kb-graph-more-relayout
                        onClick={() => {
                          setGraphMoreOpen(false);
                          graphCanvasRef.current?.relayout();
                        }}
                      >
                        <RotateCcw size={13} strokeWidth={1.6} aria-hidden="true" />
                        重新布局
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        data-kb-graph-more-clear-layout
                        onClick={clearGraphLayout}
                      >
                        <Database size={13} strokeWidth={1.6} aria-hidden="true" />
                        重置布局记忆
                      </button>
                    </div>
                  </>
                ) : null}
                {graphToast ? (
                  <div className="kb-graph-toast" data-kb-graph-toast role="status">
                    {graphToast}
                  </div>
                ) : null}
                {timelineActive ? (
                  <TimelineBar
                    stops={timelineStops}
                    cursor={timelineCursor}
                    playing={timelinePlaying}
                    reduceMotion={reduceMotion}
                    onSeek={seekTimeline}
                    onTogglePlay={() => setTimelinePlaying(value => !value)}
                    onReset={() => {
                      setTimelineCursor(0);
                      setTimelinePlaying(false);
                    }}
                    onClose={() => {
                      setTimelineActive(false);
                      setTimelinePlaying(false);
                      setTimelineCursor(0);
                    }}
                  />
                ) : null}
              </div>
              <div className="kb-graph-right-slot" data-kb-graph-right-slot>
                <GraphInspector
                  graph={graphData}
                  filtered={focusedGraph}
                  selectedId={graphSelectedId}
                  onSelect={selectGraphNode}
                  onOpenSession={openGraphSession}
                  onCenter={centerGraphNode}
                  onClose={() => setGraphSelectedId(null)}
                  agentNames={agents}
                  chunks={graphChunks}
                  chunksLoading={graphChunksLoading}
                  onFocusChunk={focusGraphChunk}
                />
              </div>
              {graphTraceOpen ? (
                <GraphTrace
                  trace={graphTrace}
                  loading={graphTraceLoading}
                  error={graphTraceError}
                  onClose={() => setGraphTraceOpen(false)}
                  onSelectNode={locateTraceNode}
                />
              ) : null}
            </div>
          ) : (
            <>
          {loading ? (
            /* D3：骨架按新页面首屏铺 — 左栏检索区，右栏索引状态卡；
               5 行状态骨架与真实索引页的 5 格统计一一对应。文字不显示，
               语义由 role=status + aria-label 承担。 */
            <div className="kb-skeleton" role="status" aria-label="正在读取索引状态…" data-kb-skeleton>
              <div className="kb-search-layout" aria-hidden="true">
                <div className="kb-search-main">
                  <div className="kb-skel-section">
                    <span className="kb-skel-fill kb-skel-line is-title" />
                    <span className="kb-skel-fill kb-skel-line is-desc" />
                    <div className="kb-skel-search">
                      <span className="kb-skel-fill kb-skel-input" />
                      <span className="kb-skel-fill kb-skel-btn" />
                    </div>
                    <span className="kb-skel-fill kb-skel-card" />
                    <span className="kb-skel-fill kb-skel-card" />
                  </div>
                </div>
                <aside className="kb-search-side">
                  <div className="kb-skel-card kb-skel-side">
                    <span className="kb-skel-fill kb-skel-line is-title" />
                    {[0, 1, 2, 3, 4].map(index => (
                      <div className="kb-skel-row" data-kb-skel-stat key={index}>
                        <span className="kb-skel-fill kb-skel-line is-label" />
                        <span className="kb-skel-fill kb-skel-line is-value" />
                      </div>
                    ))}
                  </div>
                </aside>
              </div>
            </div>
          ) : null}
          {error ? (
            <div className="kb-error" role="alert">
              <AlertTriangle size={14} strokeWidth={1.5} aria-hidden="true" />
              {error}
              <button
                type="button"
                className="kb-link"
                onClick={() => {
                  setError('');
                  void refreshStatus().catch(err =>
                    setError(err instanceof Error ? err.message : '读取索引状态失败')
                  );
                }}
              >
                重试
              </button>
            </div>
          ) : null}

          {status ? (
            view === 'search' ? (
            <div className="kb-search-view" data-kb-search-view>
              <div className="kb-search-layout">
                <div className="kb-search-main">
              <section className="kb-section" data-kb-search-section>
                <div className="kb-section-head">
                  <div className="kb-view-head-text">
                    <h3 className="kb-section-title">检索对话</h3>
                    <p className="kb-section-desc">
                      在「{KB_SCOPE_LABEL[scope]}」范围内搜索历史对话片段，来源卡只读脱敏摘要。
                    </p>
                  </div>
                  <div className="kb-role-chips" role="group" aria-label="按角色筛选检索结果">
                    {([
                      { id: 'all', label: '全部' },
                      { id: 'user', label: '用户提问' },
                      { id: 'assistant', label: 'Agent 回答' },
                    ] as const).map(item => (
                      <button
                        key={item.id}
                        type="button"
                        className={`tc-chip${roleFilter === item.id ? ' is-active' : ''}`}
                        aria-pressed={roleFilter === item.id}
                        data-kb-role-filter={item.id}
                        onClick={() => setRoleFilter(item.id)}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="kb-search">
                  <input
                    className="kb-input"
                    data-kb-search-input
                    value={query}
                    onChange={event => setQuery(event.target.value)}
                    onKeyDown={event => {
                      if (event.key === 'Enter') void runSearch();
                    }}
                    placeholder={notIndexed ? '建立索引后可检索' : '搜索对话内容'}
                    disabled={notIndexed || searching}
                  />
                  <button
                    type="button"
                    className="kb-btn kb-btn-primary"
                    data-kb-search-action
                    disabled={notIndexed || searching || !query.trim()}
                    onClick={() => void runSearch()}
                  >
                    <Search size={14} strokeWidth={1.5} aria-hidden="true" />
                    {searching ? '检索中…' : '检索'}
                  </button>
                </div>
                {searchError ? <p className="kb-inline-error">{searchError}</p> : null}
                {scopeNotice}
                {/* 2026-12-21（设计走查 P1）：未检索时不再留一片空白，给出检索指引；
                    快捷操作卡已删（视图切换交给顶部 tab），范围说明卡已删（下拉选项自带副标题）。 */}
                {!searchResult && !notIndexed ? (
                  <div className="kb-empty kb-search-idle" data-kb-search-idle>
                    <Search size={20} strokeWidth={1.5} aria-hidden="true" />
                    <div>
                      <h3 className="kb-empty-title">输入关键词开始检索</h3>
                      <p className="kb-empty-text">
                        在「{KB_SCOPE_LABEL[scope]}」范围内搜索已索引的对话片段，结果只展示脱敏摘要，不会改动聊天记录。
                      </p>
                      <ul className="kb-search-idle-tips">
                        <li>直接输入中文或英文关键词，回车即可检索。</li>
                        <li>检索只覆盖已建立的索引；索引状态见右侧「索引状态」卡。</li>
                        <li>要跨会话检索，先在右上角「范围」里切换并确认。</li>
                      </ul>
                    </div>
                  </div>
                ) : null}
                {searchResult ? (
                  <div className="kb-results" data-kb-results>
                    <p className="kb-results-meta">
                      返回 {searchResult.hits.length} 条 · 注入 {searchResult.tokensUsed} tokens
                      {searchResult.filteredOut > 0
                        ? ` · 过滤 ${searchResult.filteredOut} 条`
                        : ''}
                      {roleFilter !== 'all' ? ` · 当前显示 ${visibleHits.length} 条` : ''}
                    </p>
                    {searchResult.hits.length === 0 ? (
                      <p className="kb-empty-hits">没有检索到相关记录，可以换关键词或放宽范围。</p>
                    ) : visibleHits.length === 0 ? (
                      <p className="kb-empty-hits">当前筛选下没有命中，试试切回「全部」。</p>
                    ) : (
                      visibleHits.map((hit, index) => (
                        <KbHitCard
                          key={hit.citationId}
                          hit={hit}
                          index={index}
                          agentName={
                            agents[hit.authorAgentId || hit.agentId || ''] ||
                            hit.authorAgentId ||
                            hit.agentId ||
                            '未记录 Agent'
                          }
                          sessionTitle={
                            sessions[hit.sessionId]?.title ||
                            (sessions[hit.sessionId] ? '未命名会话' : `会话 ${hit.sessionId.slice(0, 8)}`)
                          }
                          onOpenConversation={openConversation}
                          onViewInGraph={viewInGraph}
                        />
                      ))
                    )}
                  </div>
                ) : null}
              </section>

              {notIndexed ? (
                <div className="kb-empty" data-kb-empty>
                  <Database size={20} strokeWidth={1.5} aria-hidden="true" />
                  <div>
                    <h3 className="kb-empty-title">还没有建立索引</h3>
                    <p className="kb-empty-text">
                      先回填近 90 天的对话生成第一批切片。索引只保存脱敏后的摘要，不会改动聊天记录。
                    </p>
                    <button
                      type="button"
                      className="kb-btn kb-btn-primary"
                      data-kb-empty-action
                      disabled={!!busy}
                      onClick={() => void runBackfill('recent')}
                    >
                      {busy === 'recent' ? '正在建索引…' : '先建索引'}
                    </button>
                  </div>
                </div>
              ) : null}

              {feedback ? (
                <p
                  className={`kb-feedback${feedback.kind === 'err' ? ' is-error' : ''}`}
                  data-kb-feedback
                  role={feedback.kind === 'err' ? 'alert' : 'status'}
                >
                  {feedback.kind === 'ok' ? (
                    <Check size={13} strokeWidth={1.5} aria-hidden="true" />
                  ) : (
                    <AlertTriangle size={13} strokeWidth={1.5} aria-hidden="true" />
                  )}
                  {feedback.text}
                </p>
              ) : null}
                </div>

                <aside className="kb-search-side">
                  <section className="kb-side-card" data-kb-index-status>
                    <h3 className="kb-side-title">索引状态</h3>
                    {notIndexed ? (
                      <p className="kb-side-note">还没有建立索引，先回填再检索。</p>
                    ) : (
                      <div className="kb-status-list" data-kb-stats>
                        <div className="kb-status-row" data-kb-stat="chunks">
                          <span className="kb-stat-label">已索引切片</span>
                          <span className="kb-stat-value">{status.chunkCount.toLocaleString('zh-CN')}</span>
                        </div>
                        <div className="kb-status-row" data-kb-stat="size">
                          <span className="kb-stat-label">索引体积</span>
                          <span className="kb-stat-value">{formatBytes(status.sizeBytes)}</span>
                        </div>
                        <div className="kb-status-row" data-kb-stat="last">
                          <span className="kb-stat-label">最近索引</span>
                          <span className="kb-stat-value" title={formatTime(status.lastBackfillAt)}>
                            {formatShortTime(status.lastBackfillAt)}
                          </span>
                        </div>
                        <div className="kb-status-row" data-kb-stat="scope">
                          <span className="kb-stat-label">当前范围</span>
                          <span className="kb-stat-value">{KB_SCOPE_LABEL[scope]}</span>
                        </div>
                        <div className="kb-status-row" data-kb-stat="enabled">
                          <span className="kb-stat-label">运行状态</span>
                          <span className="kb-stat-value kb-run-state">
                            <StatusDot
                              color={runState.color}
                              shape={runState.shape}
                              statusLabel={runState.label}
                            />
                            <span style={{ color: runState.textColor }}>{runState.label}</span>
                          </span>
                        </div>
                      </div>
                    )}
                  </section>
                </aside>
              </div>
            </div>
            ) : (
              <div className="kb-index-view" data-kb-index-view>
                <section className="kb-section" data-kb-index-overview>
                  <div className="kb-section-head">
                    <div className="kb-view-head-text">
                      <h3 className="kb-section-title">索引管理</h3>
                      <p className="kb-section-desc">
                        查看切片与索引状态，回填历史或重建索引；不影响聊天记录。
                      </p>
                    </div>
                  </div>
                  {!notIndexed ? (
                    <div className="kb-stats" data-kb-index-stats>
                      <div className="kb-stat" data-kb-index-stat="chunks">
                        <span className="kb-stat-label">已索引切片</span>
                        <span className="kb-stat-value">{status.chunkCount.toLocaleString('zh-CN')}</span>
                      </div>
                      <div className="kb-stat" data-kb-index-stat="size">
                        <span className="kb-stat-label">索引体积</span>
                        <span className="kb-stat-value">{formatBytes(status.sizeBytes)}</span>
                      </div>
                      <div className="kb-stat" data-kb-index-stat="last">
                        <span className="kb-stat-label">最近索引</span>
                        <span className="kb-stat-value" title={formatTime(status.lastBackfillAt)}>
                          {formatShortTime(status.lastBackfillAt)}
                        </span>
                      </div>
                      <div className="kb-stat" data-kb-index-stat="scope">
                        <span className="kb-stat-label">范围策略</span>
                        <span className="kb-stat-value">{KB_SCOPE_LABEL[scope]}</span>
                      </div>
                      <div className="kb-stat" data-kb-index-stat="enabled">
                        <span className="kb-stat-label">运行状态</span>
                        <span className="kb-stat-value kb-run-state">
                          <StatusDot
                            color={runState.color}
                            shape={runState.shape}
                              statusLabel={runState.label}
                            />
                          <span style={{ color: runState.textColor }}>{runState.label}</span>
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="kb-empty" data-kb-index-empty>
                      <Database size={20} strokeWidth={1.5} aria-hidden="true" />
                      <div>
                        <h3 className="kb-empty-title">还没有建立索引</h3>
                        <p className="kb-empty-text">
                          先回填近 90 天的对话生成第一批切片，再回到关系图谱查看会话之间的关联。
                        </p>
                        <button
                          type="button"
                          className="kb-btn kb-btn-primary"
                          data-kb-index-empty-action
                          disabled={!!busy}
                          onClick={() => void runBackfill('recent')}
                        >
                          {busy === 'recent' ? '正在建索引…' : '先建索引'}
                        </button>
                      </div>
                    </div>
                  )}
                </section>

                {feedback ? (
                  <p
                    className={`kb-feedback${feedback.kind === 'err' ? ' is-error' : ''}`}
                    data-kb-feedback
                    data-kb-index-feedback
                    role={feedback.kind === 'err' ? 'alert' : 'status'}
                  >
                    {feedback.kind === 'ok' ? (
                      <Check size={13} strokeWidth={1.5} aria-hidden="true" />
                    ) : (
                      <AlertTriangle size={13} strokeWidth={1.5} aria-hidden="true" />
                    )}
                    {feedback.text}
                  </p>
                ) : null}

              {/* 2026-12-21：设置不再藏在折叠层里 —— 索引管理页整页铺开，
                  范围 / 当前会话 / Agent 主动检索 / 回填重建四组一次可见。 */}
              <section className="kb-section" data-kb-scope-section>
                <div className="kb-section-head">
                  <div className="kb-view-head-text">
                    <h3 className="kb-section-title">检索范围</h3>
                    <p className="kb-section-desc">默认只检索本会话，跨范围需要你显式打开。</p>
                  </div>
                </div>
                <div className="kb-scope-list" role="radiogroup" aria-label="检索范围">
                  {KB_SCOPE_ORDER.map(item => {
                    const locked =
                      (item === 'project' && !status.policy.allowProject) ||
                      (item === 'all' && !status.policy.allowAll);
                    return (
                      <button
                        key={item}
                        type="button"
                        role="radio"
                        aria-checked={scope === item}
                        data-kb-scope={item}
                        data-kb-scope-locked={locked ? 'true' : 'false'}
                        className={`kb-scope-row${scope === item ? ' is-active' : ''}${locked ? ' is-locked' : ''}`}
                        onClick={() => selectScope(item)}
                      >
                        <span className="kb-radio" aria-hidden="true" />
                        <span className="kb-scope-text">
                          <span className="kb-scope-label">
                            {KB_SCOPE_LABEL[item]}
                            {item === 'session' ? <span className="kb-tag">默认</span> : null}
                          </span>
                          <span className="kb-scope-hint">{SCOPE_HINT[item]}</span>
                        </span>
                        {locked ? (
                          <span className="kb-lock">
                            <Lock size={12} strokeWidth={1.5} aria-hidden="true" />
                            需显式开启
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
                {scopeNotice}
              </section>

              <section className="kb-section" data-kb-session-section data-kb-index-session>
                <div className="kb-section-head">
                  <div className="kb-view-head-text">
                    <h3 className="kb-section-title">当前会话</h3>
                    <p className="kb-section-desc">关闭后不再写入新切片，已有切片会被删除，聊天记录不受影响。</p>
                  </div>
                </div>
                <div className="kb-session-row">
                  <div className="kb-session-main">
                    {sessionDisabled ? (
                      <>
                        <span
                          className={`kb-badge${autoStopped ? ' kb-badge-warn' : ' kb-badge-quiet'}`}
                          data-kb-stop-reason={autoStopped ? 'auto' : 'user'}
                        >
                          {autoStopped ? '自动停' : '你手动关'}
                        </span>
                        <p className="kb-session-text">
                          {autoStopped
                            ? `连续失败 ${disabledInfo?.consecutiveFailures ?? 3} 次，系统已自动停止索引。`
                            : '你手动关闭了这条会话的索引。'}
                        </p>
                        {autoStopped && disabledInfo?.lastError ? (
                          <p className="kb-session-error">{disabledInfo.lastError}</p>
                        ) : null}
                      </>
                    ) : notIndexed ? (
                      <>
                        <span className="kb-badge" data-kb-stop-reason="none">
                          待建索引
                        </span>
                        <p className="kb-session-text">建立索引后，新消息才会持续写入切片。</p>
                      </>
                    ) : (
                      <>
                        <span className="kb-badge" data-kb-stop-reason="none">
                          索引中
                        </span>
                        <p className="kb-session-text">新消息会持续写入切片，可随时关闭。</p>
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    className="kb-btn"
                    data-kb-session-action
                    data-kb-index-session-action
                    disabled={busy === 'session'}
                    onClick={() => void toggleSession(sessionDisabled)}
                  >
                    {busy === 'session' ? '保存中…' : sessionDisabled ? '恢复索引' : '不索引此会话'}
                  </button>
                </div>
              </section>

              {toolPolicy ? (
                <section className="kb-section" data-kb-tool-section>
                  <div className="kb-section-head">
                    <div className="kb-view-head-text">
                      <h3 className="kb-section-title">Agent 主动检索</h3>
                      <p className="kb-section-desc">
                        工具默认关闭。开启后该 Agent 可在回答中主动检索并引用历史会话；
                        每个 Agent 每轮最多 {toolPolicy.maxPerTurn} 次，首轮自动注入不受开关影响。
                      </p>
                    </div>
                  </div>
                  <div className="kb-agent-list" data-kb-tool-agents>
                    {toolPolicy.agents.map(agent => (
                      <div className="kb-agent-row" data-kb-tool-agent={agent.id} key={agent.id}>
                        <div className="kb-agent-main">
                          <span className="kb-agent-name">{agent.name || agent.id}</span>
                          <span className="kb-agent-hint">
                            {agent.supported
                              ? '开启后该 Agent 可在回答中主动检索并引用历史会话'
                              : '该通道不支持工具调用，仅享受首轮自动注入'}
                          </span>
                        </div>
                        {agent.supported ? (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={agent.enabled}
                            aria-label={`${agent.name || agent.id} 主动检索`}
                            className={`kb-switch${agent.enabled ? ' is-on' : ''}`}
                            data-kb-tool-toggle
                            data-kb-tool-enabled={agent.enabled ? 'true' : 'false'}
                            disabled={toolBusy === agent.id}
                            onClick={() => void toggleAgentTool(agent.id, !agent.enabled)}
                          >
                            <span className="kb-switch-track" aria-hidden="true">
                              <span className="kb-switch-thumb" />
                            </span>
                            <span className="kb-switch-text">
                              {toolBusy === agent.id
                                ? '保存中…'
                                : agent.enabled
                                  ? '已开启'
                                  : '已关闭'}
                            </span>
                          </button>
                        ) : (
                          <span className="kb-agent-unsupported">仅自动注入</span>
                        )}
                      </div>
                    ))}
                  </div>
                  {toolFeedback ? (
                    <p className="kb-feedback" data-kb-tool-feedback role="status">
                      {toolFeedback}
                    </p>
                  ) : null}
                </section>
              ) : null}

              <section className="kb-section" data-kb-maintenance data-kb-index-maintenance>
                <div className="kb-section-head">
                  <div className="kb-view-head-text">
                    <h3 className="kb-section-title">回填与重建</h3>
                    <p className="kb-section-desc">回填只补历史切片；重建会清空索引后重新生成，均不影响聊天记录。</p>
                  </div>
                </div>
                <div className="kb-row-actions">
                  <button
                    type="button"
                    className="kb-btn"
                    data-kb-backfill="recent"
                    data-kb-index-backfill="recent"
                    disabled={!!busy}
                    onClick={() => void runBackfill('recent')}
                  >
                    <RotateCcw size={14} strokeWidth={1.5} aria-hidden="true" />
                    {busy === 'recent' ? '正在回填…' : '近 90 天回填'}
                  </button>
                  <button
                    type="button"
                    className="kb-btn"
                    data-kb-backfill="full"
                    data-kb-index-backfill="full"
                    disabled={!!busy}
                    onClick={() => void runBackfill('full')}
                  >
                    {busy === 'full' ? '正在全量回填…' : '全量回填'}
                  </button>
                  <button
                    type="button"
                    className="kb-btn kb-btn-danger"
                    data-kb-rebuild
                    data-kb-index-rebuild
                    disabled={!!busy}
                    onClick={() => setConfirmRebuild(true)}
                  >
                    {busy === 'rebuild' ? '正在重建…' : '重建索引'}
                  </button>
                </div>
                {confirmRebuild ? (
                  <div className="kb-notice kb-notice-danger" data-kb-rebuild-confirm data-kb-index-rebuild-confirm>
                    {/* D4：破坏性操作要给出**量化后果**，不能只说「重新生成索引」。
                        数字来自当前索引状态，是这次操作真实会清空的量。 */}
                    <p>
                      重建会清空 {status.chunkCount.toLocaleString('zh-CN')} 个切片并重新生成；
                      不影响聊天记录，检索约 40s 不可用。
                    </p>
                    <div className="kb-inline-actions">
                      <button type="button" className="kb-btn" onClick={() => setConfirmRebuild(false)}>
                        取消
                      </button>
                      <button type="button" className="kb-btn kb-btn-danger" onClick={() => void runRebuild()}>
                        确认重建
                      </button>
                    </div>
                  </div>
                ) : null}
              </section>
            </div>
          )
          ) : null}
            </>
          )}
        </div>
    </div>
  );
}

function describeBackfill(
  result: KbBackfillResult,
  mode: 'recent' | 'full',
  rebuilt = false
): string {
  const prefix = rebuilt ? '重建完成' : mode === 'recent' ? '近 90 天回填完成' : '全量回填完成';
  const skipped = result.skippedSessions > 0 ? ` · 跳过 ${result.skippedSessions} 个会话` : '';
  return `${prefix}：${result.indexedSessions} 个会话，${result.chunks} 个切片${skipped}`;
}
