import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Database,
  Lock,
  Maximize2,
  Minus,
  Plus,
  RotateCcw,
  Search,
  X,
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
import { GraphCanvas, type GraphCanvasHandle } from './graph/GraphCanvas';
import { GraphInspector, GraphSidebar } from './GraphSidebar';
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
  /** 用户要求：打开知识库即展开设置，检索范围等配置首屏直接可见。 */
  const [settingsOpen, setSettingsOpen] = useState(true);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [toolPolicy, setToolPolicy] = useState<KbToolPolicy | null>(null);
  const [toolBusy, setToolBusy] = useState('');
  const [toolFeedback, setToolFeedback] = useState('');
  const seqRef = useRef(0);
  const panelRef = useRef<HTMLElement | null>(null);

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
  const [graphSettingsOpen, setGraphSettingsOpen] = useState(false);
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

  // E1：弹层此前只有 role=dialog + aria-modal，键盘用户实际被困在背后 ——
  // 没有 Esc 关闭、没有 aria-labelledby、打开后焦点还在触发按钮上。
  // 这里补齐三件事：Esc 关闭、焦点移入、Tab 只在面板内循环。
  useEffect(() => {
    if (!open) return;
    const focusables = () => {
      const root = panelRef.current;
      if (!root) return [] as HTMLElement[];
      return Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
        )
      ).filter(node => node.getClientRects().length > 0);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const list = focusables();
      if (!list.length) return;
      const first = list[0];
      const last = list[list.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const inside = !!active && !!panelRef.current?.contains(active);
      if (event.shiftKey && (!inside || active === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || active === last)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    const frame = requestAnimationFrame(() => panelRef.current?.focus());
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onClose]);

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
    setSettingsOpen(true);
    setToolFeedback('');
    setView('search');
    setGraphReturnView(null);
    setGraphPendingTarget(null);
    setGraphSettingsOpen(false);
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

  const openConversation = useCallback(
    (targetSessionId: string, messageId: string) => {
      if (onOpenConversation) {
        onOpenConversation(targetSessionId, messageId);
      } else {
        navigate(`/chat/${targetSessionId}#msg-${messageId}`);
      }
      onClose();
    },
    [navigate, onClose, onOpenConversation]
  );

  /* ══════════════ 关系图谱：取数、派生与交互 ══════════════ */

  useEffect(() => {
    if (!open || view !== 'graph' || !sessionId) return;
    const controller = new AbortController();
    let cancelled = false;
    setGraphLoading(true);
    setGraphError('');
    fetchKbGraph({ sessionId, scope, signal: controller.signal })
      .then(data => {
        if (cancelled) return;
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
  }, []);

  const openGraphSession = useCallback(
    (targetSessionId: string) => {
      if (!targetSessionId) return;
      if (targetSessionId === sessionId) {
        onClose();
        return;
      }
      navigate(`/chat/${targetSessionId}`);
      onClose();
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

  return (
    <div className="kb-overlay" data-kb-panel-overlay onClick={onClose}>
      <section
        ref={panelRef}
        tabIndex={-1}
        className={`kb-panel${view === 'graph' ? ' kb-panel-graph' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="kb-panel-title"
        data-kb-panel
        data-kb-view={view}
        onClick={event => event.stopPropagation()}
      >
        <header className="kb-head">
          <div className="kb-head-main">
            {/* S6-1（审查报告）：标题原来堆了三层 —— kicker「跨 Agent 知识库」+
                大标题「检索与索引」+ 副标题「会话名」，而「检索」一词在下面的
                分区里又出现一次。现在只留一行「知识库 · 会话名」，面板定位
                与对象一眼可读。aria-labelledby 指向的 id 保持不变。 */}
            <h2 className="kb-title" id="kb-panel-title">
              知识库 · {sessionTitle || (sessionId ? `会话 ${sessionId.slice(0, 8)}` : '当前会话')}
            </h2>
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
            </div>
          </div>
          {view === 'graph' && graphReturnView ? (
            <button
              type="button"
              className="kb-link"
              data-kb-graph-back
              onClick={leaveGraph}
            >
              返回{PANEL_VIEW_TABS.find(tab => tab.id === graphReturnView)?.label}
            </button>
          ) : null}
          <button type="button" className="kb-icon-btn" onClick={onClose} aria-label="关闭知识库" data-dialog-close>
            <X size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </header>

        <div className={`kb-body${view === 'graph' ? ' kb-body-graph' : ''}`}>
          {view === 'graph' ? (
            <div
              className={`kb-graph-view${graphSelectedId ? ' is-inspector-open' : ''}`}
              data-kb-graph-view
              data-inspector-open={graphSelectedId ? 'true' : 'false'}
              data-focus-center={focusedGraph.active ? focusCenter : ''}
              data-focus-depth={focusedGraph.active ? graphFocusDepth : 0}
            >
              <GraphSidebar
                scope={scope}
                scopePolicy={status?.policy ?? { allowProject: false, allowAll: false }}
                onSelectScope={selectScope}
                pendingScope={pendingScope}
                onCancelPendingScope={() => setPendingScope(null)}
                onConfirmPendingScope={() => void confirmPendingScope()}
                scopeBusy={busy === 'session'}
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
                settingsOpen={graphSettingsOpen}
                onToggleSettings={() => setGraphSettingsOpen(value => !value)}
                showOrphans={graphShowOrphans}
                onShowOrphansChange={setGraphShowOrphans}
                showArrows={graphArrows}
                onShowArrowsChange={setGraphArrows}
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
                  <div className="kb-graph-zoom" aria-label="画布缩放">
                    <button
                      type="button"
                      title="放大"
                      aria-label="放大"
                      data-kb-graph-zoom="in"
                      onClick={() => graphCanvasRef.current?.zoomBy(1.2)}
                    >
                      <Plus size={14} strokeWidth={1.7} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      title="缩小"
                      aria-label="缩小"
                      data-kb-graph-zoom="out"
                      onClick={() => graphCanvasRef.current?.zoomBy(1 / 1.2)}
                    >
                      <Minus size={14} strokeWidth={1.7} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      title="适应画布"
                      aria-label="适应画布"
                      data-kb-graph-zoom="fit"
                      onClick={() => graphCanvasRef.current?.fit()}
                    >
                      <Maximize2 size={14} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      title="重新布局"
                      aria-label="重新布局"
                      data-kb-graph-zoom="relayout"
                      onClick={() => graphCanvasRef.current?.relayout()}
                    >
                      <RotateCcw size={14} strokeWidth={1.6} aria-hidden="true" />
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
            /* D3：原先只有一行「正在读取索引状态…」，冷启时看起来像加载失败后的残留。
               骨架按加载完成后的首屏两块铺：检索区（标题 / 说明 / 输入 + 按钮）与
               5 个状态卡（与真实 .kb-stats 同一套网格，数据到达时不发生结构位移）。
               视觉上不显示任何文字，语义由 role=status + aria-label 承担。 */
            <div className="kb-skeleton" role="status" aria-label="正在读取索引状态…" data-kb-skeleton>
              <div className="kb-skel-section" aria-hidden="true">
                <span className="kb-skel-fill kb-skel-line is-title" />
                <span className="kb-skel-fill kb-skel-line is-desc" />
                <div className="kb-skel-search">
                  <span className="kb-skel-fill kb-skel-input" />
                  <span className="kb-skel-fill kb-skel-btn" />
                </div>
              </div>
              <div className="kb-stats" aria-hidden="true">
                {[0, 1, 2, 3, 4].map(index => (
                  <div className="kb-stat kb-skel-stat" data-kb-skel-stat key={index}>
                    <span className="kb-skel-fill kb-skel-line is-label" />
                    <span className="kb-skel-fill kb-skel-line is-value" />
                  </div>
                ))}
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
            <>
              {/* A1：检索是这一页的主功能，原先排在四个设置分区之后，
                  首屏折叠线以下看不到（实测检索框 y=843，面板高 852）。
                  现在提到最前，设置收进下面的分组行。 */}
              <section className="kb-section" data-kb-search-section>
                <div className="kb-section-head">
                  <h3 className="kb-section-title">检索</h3>
                  <p className="kb-section-desc">在「{KB_SCOPE_LABEL[scope]}」范围内搜索对话，来源卡只读脱敏摘要。</p>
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
                {searchResult ? (
                  <div className="kb-results" data-kb-results>
                    <p className="kb-results-meta">
                      返回 {searchResult.hits.length} 条 · 注入 {searchResult.tokensUsed} tokens
                      {searchResult.filteredOut > 0
                        ? ` · 过滤 ${searchResult.filteredOut} 条`
                        : ''}
                    </p>
                    {searchResult.hits.length === 0 ? (
                      <p className="kb-empty-hits">没有检索到相关记录，可以换关键词或放宽范围。</p>
                    ) : (
                      searchResult.hits.map((hit, index) => (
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

              {/* S6-1（续）：「检索」与「索引管理」拆成面板内两个分区。
                  S6-2（审查报告）：未建索引时 5 格统计条几乎全是 0/—，
                  夹在检索框与空态卡之间没有信息量 —— 隐藏它，只留空态卡 +
                  「先建索引」；索引建成后再显示。 */}
              <section className="kb-section" data-kb-index-section>
                <div className="kb-section-head">
                  <h3 className="kb-section-title">索引管理</h3>
                </div>
                {!notIndexed && (
                  <div className="kb-stats" data-kb-stats>
                    <div className="kb-stat" data-kb-stat="chunks">
                      <span className="kb-stat-label">已索引切片</span>
                      <span className="kb-stat-value">{status.chunkCount.toLocaleString('zh-CN')}</span>
                    </div>
                    <div className="kb-stat" data-kb-stat="size">
                      <span className="kb-stat-label">索引体积</span>
                      <span className="kb-stat-value">{formatBytes(status.sizeBytes)}</span>
                    </div>
                    <div className="kb-stat" data-kb-stat="last">
                      <span className="kb-stat-label">最近索引</span>
                      <span
                        className="kb-stat-value"
                        title={formatTime(status.lastBackfillAt)}
                      >
                        {formatShortTime(status.lastBackfillAt)}
                      </span>
                    </div>
                    <div className="kb-stat" data-kb-stat="scope">
                      <span className="kb-stat-label">范围策略</span>
                      <span className="kb-stat-value">{KB_SCOPE_LABEL[scope]}</span>
                    </div>
                    <div className="kb-stat" data-kb-stat="enabled">
                      <span className="kb-stat-label">运行状态</span>
                      <span className="kb-stat-value">
                        {sessionDisabled ? '本会话已停' : status.initialized ? '已启用' : '未建索引'}
                      </span>
                    </div>
                  </div>
                )}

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
              </section>

              {/* 操作反馈放在折叠区之外：空态「先建索引」等入口即使设置分组
                  收起，也要能看到结果，不能把回复藏进未展开的分组里。 */}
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

              <section
                className="kb-section kb-settings"
                data-kb-settings-fold
                data-open={settingsOpen ? 'true' : 'false'}
              >
                <button
                  type="button"
                  className="kb-settings-toggle"
                  data-kb-settings-toggle
                  aria-expanded={settingsOpen}
                  aria-controls="kb-settings-body"
                  onClick={() => setSettingsOpen(value => !value)}
                >
                  {/* S6-4（审查报告）：底部原来把 4 个设置项压缩成一行摘要
                      （「范围 · 本会话 · 主动检索 · 回填与重建」），读不出点开
                      是什么。改成「知识库设置 ›」单入口 —— 收起时右向箭头
                      （与「进详情」同一语言），点开后 4 项各成一行。 */}
                  <h3 className="kb-section-title">知识库设置</h3>
                  {settingsOpen ? (
                    <ChevronDown className="kb-settings-chev" size={16} strokeWidth={1.5} aria-hidden="true" />
                  ) : (
                    <ChevronRight className="kb-settings-chev" size={16} strokeWidth={1.5} aria-hidden="true" />
                  )}
                </button>
                {settingsOpen ? (
                  <div className="kb-settings-body" id="kb-settings-body" data-kb-settings-body>
              <section className="kb-section" data-kb-scope-section>
                <div className="kb-section-head">
                  <h3 className="kb-section-title">检索范围</h3>
                  <p className="kb-section-desc">默认只检索本会话，跨范围需要你显式打开。</p>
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
                {pendingScope ? (
                  <div className="kb-notice" data-kb-scope-notice>
                    <p>
                      打开「{KB_SCOPE_LABEL[pendingScope]}」后，其他会话内容可被检索。本操作会写入范围策略，
                      之后仍可在同一位置关闭。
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
                ) : null}
              </section>

              <section className="kb-section" data-kb-session-section>
                <div className="kb-section-head">
                  <h3 className="kb-section-title">当前会话</h3>
                  <p className="kb-section-desc">关闭后不再写入新切片，已有切片会被删除，聊天记录不受影响。</p>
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
                        <p className="kb-session-text">新消息会持续写入切片，可在下方随时关闭。</p>
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    className="kb-btn"
                    data-kb-session-action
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
                    <h3 className="kb-section-title">Agent 主动检索</h3>
                    <p className="kb-section-desc">
                      工具默认关闭。开启后该 Agent 可在回答中主动检索并引用历史会话；
                      每个 Agent 每轮最多 {toolPolicy.maxPerTurn} 次，首轮自动注入不受开关影响。
                    </p>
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

              <section className="kb-section" data-kb-maintenance>
                <div className="kb-section-head">
                  <h3 className="kb-section-title">回填与重建</h3>
                  <p className="kb-section-desc">回填只补历史切片；重建会清空索引后重新生成，均不影响聊天记录。</p>
                </div>
                <div className="kb-row-actions">
                  <button
                    type="button"
                    className="kb-btn"
                    data-kb-backfill="recent"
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
                    disabled={!!busy}
                    onClick={() => void runBackfill('full')}
                  >
                    {busy === 'full' ? '正在全量回填…' : '全量回填'}
                  </button>
                  <button
                    type="button"
                    className="kb-btn kb-btn-danger"
                    data-kb-rebuild
                    disabled={!!busy}
                    onClick={() => setConfirmRebuild(true)}
                  >
                    {busy === 'rebuild' ? '正在重建…' : '重建索引'}
                  </button>
                </div>
                {confirmRebuild ? (
                  <div className="kb-notice kb-notice-danger" data-kb-rebuild-confirm>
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
                ) : null}
              </section>
            </>
            ) : (
              <div className="kb-index-view" data-kb-index-view>
                <section className="kb-section" data-kb-index-overview>
                  <div className="kb-section-head">
                    <h3 className="kb-section-title">索引管理</h3>
                    <p className="kb-section-desc">
                      查看切片与索引状态，回填历史或重建索引；不影响聊天记录。
                    </p>
                  </div>
                  {!notIndexed ? (
                    <div className="kb-stats" data-kb-index-stats>
                      <div className="kb-stat" data-kb-index-stat="chunks">
                        <span className="kb-stat-label">已索引切片</span>
                        <span className="kb-stat-value">
                          {status.chunkCount.toLocaleString('zh-CN')}
                        </span>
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
                        <span className="kb-stat-value">
                          {sessionDisabled ? '本会话已停' : status.initialized ? '已启用' : '未建索引'}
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

                <section className="kb-section" data-kb-index-maintenance>
                  <div className="kb-section-head">
                    <h3 className="kb-section-title">回填与重建</h3>
                    <p className="kb-section-desc">
                      回填只补历史切片；重建会清空索引后重新生成，均不影响聊天记录。
                    </p>
                  </div>
                  <div className="kb-row-actions">
                    <button
                      type="button"
                      className="kb-btn"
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
                      data-kb-index-backfill="full"
                      disabled={!!busy}
                      onClick={() => void runBackfill('full')}
                    >
                      {busy === 'full' ? '正在全量回填…' : '全量回填'}
                    </button>
                    <button
                      type="button"
                      className="kb-btn kb-btn-danger"
                      data-kb-index-rebuild
                      disabled={!!busy}
                      onClick={() => setConfirmRebuild(true)}
                    >
                      {busy === 'rebuild' ? '正在重建…' : '重建索引'}
                    </button>
                  </div>
                  {confirmRebuild ? (
                    <div className="kb-notice kb-notice-danger" data-kb-index-rebuild-confirm>
                      <p>
                        重建会清空 {status.chunkCount.toLocaleString('zh-CN')} 个切片并重新生成；
                        不影响聊天记录，检索约 40s 不可用。
                      </p>
                      <div className="kb-inline-actions">
                        <button
                          type="button"
                          className="kb-btn"
                          onClick={() => setConfirmRebuild(false)}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="kb-btn kb-btn-danger"
                          onClick={() => void runRebuild()}
                        >
                          确认重建
                        </button>
                      </div>
                    </div>
                  ) : null}
                </section>

                <section className="kb-section" data-kb-index-session>
                  <div className="kb-section-head">
                    <h3 className="kb-section-title">当前会话索引</h3>
                    <p className="kb-section-desc">
                      关闭后不再写入新切片，已有切片会被删除，聊天记录不受影响。
                    </p>
                  </div>
                  <div className="kb-session-row">
                    <div className="kb-session-main">
                      <span
                        className={`kb-badge${
                          sessionDisabled && autoStopped
                            ? ' kb-badge-warn'
                            : sessionDisabled
                              ? ' kb-badge-quiet'
                              : ''
                        }`}
                        data-kb-index-session-state={
                          sessionDisabled ? (autoStopped ? 'auto' : 'user') : 'on'
                        }
                      >
                        {sessionDisabled
                          ? autoStopped
                            ? '自动停'
                            : '你手动关'
                          : notIndexed
                            ? '待建索引'
                            : '索引中'}
                      </span>
                      <p className="kb-session-text">
                        {sessionDisabled
                          ? autoStopped
                            ? `连续失败 ${disabledInfo?.consecutiveFailures ?? 3} 次，系统已自动停止索引。`
                            : '你手动关闭了这条会话的索引。'
                          : notIndexed
                            ? '建立索引后，新消息才会持续写入切片。'
                            : '新消息会持续写入切片，可在下方随时关闭。'}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="kb-btn"
                      data-kb-index-session-action
                      disabled={busy === 'session'}
                      onClick={() => void toggleSession(sessionDisabled)}
                    >
                      {busy === 'session' ? '保存中…' : sessionDisabled ? '恢复索引' : '不索引此会话'}
                    </button>
                  </div>
                </section>
              </div>
            )
          ) : null}
            </>
          )}
        </div>
      </section>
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
