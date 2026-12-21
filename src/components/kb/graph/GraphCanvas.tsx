/**
 * 知识库关系图谱 —— Canvas 2D 画布与交互。
 *
 * 职责：
 *   - 渲染可见图（主题胶囊 + 会话圆点 + 三类边），DPR 适配、深浅主题令牌取色；
 *   - 力导向模拟（reduce-motion 时同步收敛，不播动画）、fitView、平移/缩放
 *     （0.35–2.8×）、拖拽节点固定、单击选中、双击打开会话/主题、悬停 tooltip；
 *   - 空 / 加载 / 错误 / 截断态覆盖层；
 *   - 无障碍/闸门锚点：每个节点渲染一个零尺寸 `[data-kb-graph-node]` 标记
 *     （位置随视图同步、`pointer-events:none`），供真实鼠标坐标测试取点。
 *
 * 节点透明度与边透明度全部走 `graphFilter.ts` 的纯函数（与单测同源）。
 */

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type {
  KbGraphNode,
  KbGraphSessionNode,
  KbGraphTopicNode,
} from '../../../../shared/kb-graph';
import {
  computeHighlight,
  edgeOpacity,
  nodeOpacity,
  type FilteredGraph,
} from './graphFilter';
import {
  DEFAULT_LAYOUT_PARAMS,
  buildLayoutLinks,
  clamp,
  fitView,
  hitTest,
  nextAlpha,
  screenToWorld,
  seedLayout,
  settleLayout,
  stepForce,
  worldToScreen,
  zoomAt,
  type LayoutLink,
  type LayoutNode,
  type LayoutParams,
  type LayoutPoint,
  type LayoutSeed,
  type ViewTransform,
} from './graphLayout';
import {
  TOPIC_PILL_HEIGHT,
  UNNAMED_SESSION_LABEL,
  agentDisplayName,
  citationCountBadge,
  nodeLabel,
  sessionKindLabel,
  sessionNodeRadius,
  sessionTopicNames,
  topicColorVar,
  topicPillWidth,
  truncateLabel,
} from './graphModel';
import { readGraphPalette, rgba, type GraphPalette } from './graphPalette';
import { readLayoutMemory, writeLayoutMemory } from './graphLayoutMemory';
import { lodVisibleIds } from './graphLod';

const CANVAS_FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
const SESSION_LABEL_MAX_WIDTH = 128;

export interface GraphCanvasProps {
  graph: FilteredGraph;
  selectedId: string | null;
  onSelect: (nodeId: string | null) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenTopic?: (topicId: string) => void;
  agentNames?: Record<string, string>;
  /** 变化时清空位置缓存、重置视图并重新适应画布（切换会话/范围） */
  resetKey?: string;
  /** 布局持久化键：范围 + 索引版本；同键内复用节点位置与固定状态 */
  layoutKey?: string;
  /** 力导向参数（斥力/连线长度） */
  params?: LayoutParams;
  /** 标签淡出阈值（0.2–1.4，默认 0.5） */
  labelFade?: number;
  /** 引用边是否显示箭头（默认 true） */
  showArrows?: boolean;
  /** 聚焦态：选中节点不再淡化其他节点（避免把 BFS 的 2/3 跳误显示为失效） */
  focusActive?: boolean;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  emptyHint?: string;
  truncated?: boolean;
  truncatedHint?: string;
  children?: ReactNode;
  className?: string;
}

export interface GraphCanvasHandle {
  /** 适应画布 */
  fit: () => void;
  /** 以画布中心为锚点缩放（>1 放大、<1 缩小） */
  zoomBy: (factor: number) => void;
  /** 清空位置缓存与固定点，重新布局并适应画布 */
  relayout: () => void;
  /** 把指定节点平移到画布中心（保持当前缩放） */
  centerOn: (nodeId: string) => void;
  /** 节点当前屏幕坐标（相对画布左上角）；不存在返回 null */
  getNodeScreenPoint: (nodeId: string) => LayoutPoint | null;
}

interface DragState {
  kind: 'node' | 'pan';
  node: LayoutNode | null;
  startX: number;
  startY: number;
  moved: boolean;
  viewPx: number;
  viewPy: number;
}

interface LayoutState {
  nodes: LayoutNode[];
  drawOrder: LayoutNode[];
  nodeById: Map<string, LayoutNode>;
  links: LayoutLink[];
  alpha: number;
  pendingFit: boolean;
}

function emptyLayout(): LayoutState {
  return {
    nodes: [],
    drawOrder: [],
    nodeById: new Map(),
    links: [],
    alpha: 0,
    pendingFit: false,
  };
}

/* ══════════════ 绘制工具（模块级，避免每帧重建） ══════════════ */

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number
): void {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawArrow(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  angle: number,
  size: number,
  color: string
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(-size, size * 0.55);
  ctx.lineTo(-size, -size * 0.55);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

function nodeBoundary(node: LayoutNode, fx: number, fy: number): LayoutPoint {
  const dx = node.x - fx;
  const dy = node.y - fy;
  const distance = Math.hypot(dx, dy) || 1;
  const ux = dx / distance;
  const uy = dy / distance;
  if (node.w !== undefined && node.h !== undefined) {
    return { x: node.x - ux * (node.w / 2), y: node.y - uy * (node.h / 2) };
  }
  const reach = node.r + 3;
  return { x: node.x - ux * reach, y: node.y - uy * reach };
}

function paletteTopicColor(palette: GraphPalette, colorIndex: number): string {
  const total = palette.topicColors.length;
  if (total === 0) return palette.secondary;
  const index = ((Math.trunc(colorIndex) % total) + total) % total;
  return palette.topicColors[index] ?? palette.secondary;
}

function drawLink(
  ctx: CanvasRenderingContext2D,
  link: LayoutLink,
  alpha: number,
  palette: GraphPalette,
  topicColorIndexById: ReadonlyMap<string, number>,
  showArrows: boolean
): void {
  if (alpha <= 0.01) return;
  const aBound = nodeBoundary(link.a, link.b.x, link.b.y);
  const bBound = nodeBoundary(link.b, link.a.x, link.a.y);
  ctx.save();

  if (link.kind === 'topic') {
    const topicNode = link.a.type === 'topic' ? link.a : link.b;
    const colorIndex = topicColorIndexById.get(topicNode.id) ?? 0;
    const color = paletteTopicColor(palette, colorIndex);
    const baseAlpha = link.weight >= 0.999 ? 0.3 : 0.15;
    ctx.strokeStyle = rgba(color, baseAlpha * alpha);
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    ctx.moveTo(aBound.x, aBound.y);
    ctx.lineTo(bBound.x, bBound.y);
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (link.kind === 'semantic') {
    ctx.strokeStyle = rgba(palette.ink, (0.085 + link.weight * 0.2) * alpha);
    ctx.lineWidth = 0.6 + link.weight * 1.0;
    ctx.beginPath();
    ctx.moveTo(aBound.x, aBound.y);
    ctx.lineTo(bBound.x, bBound.y);
    ctx.stroke();
    ctx.restore();
    return;
  }

  /* 引用边：琥珀弧线 + 箭头 + 次数徽标 */
  const color = rgba(palette.amber, 0.82 * alpha);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.4;
  const dx = bBound.x - aBound.x;
  const dy = bBound.y - aBound.y;
  const length = Math.hypot(dx, dy) || 1;
  const bend = 18;
  const cx = (aBound.x + bBound.x) / 2 + (-dy / length) * bend;
  const cy = (aBound.y + bBound.y) / 2 + (dx / length) * bend;
  ctx.beginPath();
  ctx.moveTo(aBound.x, aBound.y);
  ctx.quadraticCurveTo(cx, cy, bBound.x, bBound.y);
  ctx.stroke();
  if (showArrows) {
    const angle = Math.atan2(bBound.y - cy, bBound.x - cx);
    drawArrow(ctx, bBound.x, bBound.y, angle, 7.5, color);
  }
  const badge = citationCountBadge(link.count);
  if (badge) {
    const lx = (aBound.x + 2 * cx + bBound.x) / 4;
    const ly = (aBound.y + 2 * cy + bBound.y) / 4;
    ctx.font = `600 10px ${CANVAS_FONT_FAMILY}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const textWidth = ctx.measureText(badge).width;
    ctx.fillStyle = palette.raised;
    roundedRectPath(ctx, lx - textWidth / 2 - 4, ly - 8, textWidth + 8, 15, 5);
    ctx.fill();
    ctx.strokeStyle = rgba(palette.amber, 0.3 * alpha);
    ctx.lineWidth = 0.8;
    ctx.stroke();
    ctx.fillStyle = rgba(palette.amber, alpha);
    ctx.fillText(badge, lx, ly + 0.5);
  }
  ctx.restore();
}

function drawTopicNode(
  ctx: CanvasRenderingContext2D,
  node: LayoutNode,
  data: KbGraphTopicNode,
  alpha: number,
  palette: GraphPalette,
  selected: boolean,
  hovered: boolean
): void {
  const width = node.w ?? 0;
  const height = node.h ?? TOPIC_PILL_HEIGHT;
  const x = node.x - width / 2;
  const y = node.y - height / 2;
  const color = paletteTopicColor(palette, data.colorIndex);

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.shadowColor = selected ? palette.shadow : 'transparent';
  ctx.shadowBlur = selected ? 14 : 0;
  ctx.shadowOffsetY = selected ? 2 : 0;
  roundedRectPath(ctx, x, y, width, height, 13);
  ctx.fillStyle = rgba(color, palette.dark ? 0.22 : 0.12);
  ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.strokeStyle = rgba(color, selected ? 0.95 : hovered ? 0.75 : 0.5);
  ctx.lineWidth = selected ? 1.6 : 1;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(x + 15, node.y, 3.5, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = `600 12px ${CANVAS_FONT_FAMILY}`;
  ctx.fillStyle = rgba(palette.ink, 0.92);
  const name = nodeLabel(data);
  const nameWidth = ctx.measureText(name).width;
  ctx.fillText(name, x + 24, node.y + 0.5);
  ctx.font = `500 11px ${CANVAS_FONT_FAMILY}`;
  ctx.fillStyle = palette.secondary;
  ctx.fillText(String(data.sessionCount), x + 24 + nameWidth + 6, node.y + 0.8);
  ctx.restore();
}

function drawSessionNode(
  ctx: CanvasRenderingContext2D,
  node: LayoutNode,
  data: KbGraphSessionNode,
  alpha: number,
  palette: GraphPalette,
  zoom: number,
  labelFade: number,
  selected: boolean,
  hovered: boolean,
  emphasized: boolean,
  topicColorIndexById: ReadonlyMap<string, number>
): void {
  const primaryTopicId = data.topics[0]?.id ?? null;
  const color =
    primaryTopicId && topicColorIndexById.has(primaryTopicId)
      ? paletteTopicColor(palette, topicColorIndexById.get(primaryTopicId) ?? 0)
      : palette.secondary;
  const radius = node.r;

  ctx.save();
  ctx.globalAlpha = alpha;

  if (selected || hovered) {
    ctx.beginPath();
    ctx.arc(node.x, node.y, radius + (selected ? 5.5 : 4), 0, Math.PI * 2);
    ctx.strokeStyle = selected ? rgba(palette.ink, 0.85) : rgba(color, 0.7);
    ctx.lineWidth = selected ? 1.6 : 1.2;
    ctx.stroke();
  }

  ctx.beginPath();
  ctx.arc(node.x, node.y, radius, 0, Math.PI * 2);
  if (data.orphan) {
    ctx.fillStyle = palette.raised;
    ctx.fill();
    ctx.strokeStyle = rgba(color, 0.9);
    ctx.lineWidth = 1.8;
    ctx.stroke();
  } else {
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = rgba(palette.surface, palette.dark ? 0.9 : 0.92);
    ctx.lineWidth = 1.6;
    ctx.stroke();
  }

  if (data.citedBy >= 2) {
    ctx.beginPath();
    ctx.arc(node.x + radius * 0.72, node.y - radius * 0.72, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = palette.amber;
    ctx.fill();
    ctx.strokeStyle = palette.raised;
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }

  const fade = clamp((zoom - labelFade * 0.6) / 0.35, 0.35, 1);
  let labelAlpha = emphasized ? 1 : alpha < 0.5 ? alpha * 1.4 : fade;
  labelAlpha = clamp(labelAlpha, 0, 1);
  if (labelAlpha > 0.03) {
    ctx.font = `${emphasized ? 600 : 500} 12px ${CANVAS_FONT_FAMILY}`;
    const label = truncateLabel(
      data.title || UNNAMED_SESSION_LABEL,
      SESSION_LABEL_MAX_WIDTH,
      value => ctx.measureText(value).width
    );
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillStyle = emphasized ? rgba(palette.ink, 0.95) : palette.secondary;
    ctx.globalAlpha = alpha * labelAlpha;
    ctx.fillText(label, node.x, node.y + radius + 7);
  }
  ctx.restore();
}

/* ══════════════ Tooltip 内容 ══════════════ */

function TooltipBody(props: {
  node: KbGraphNode;
  semanticNeighbors: number;
  topicNames: string[];
  agentNames: Record<string, string>;
  topicColorIndexById: ReadonlyMap<string, number>;
}): JSX.Element {
  const { node, semanticNeighbors, topicNames, agentNames, topicColorIndexById } = props;
  if (node.type === 'topic') {
    return (
      <>
        <div className="kb-graph-tt-type">
          <i className="kb-graph-tt-dot" style={{ background: `var(${topicColorVar(node.colorIndex)})` }} />
          主题
        </div>
        <div className="kb-graph-tt-title">{nodeLabel(node)}</div>
        <div className="kb-graph-tt-meta">{node.sessionCount} 个会话指向这个主题</div>
        <div className="kb-graph-tt-rel">点击查看成员</div>
      </>
    );
  }
  const primaryTopicId = node.topics[0]?.id ?? null;
  const colorIndex = primaryTopicId ? (topicColorIndexById.get(primaryTopicId) ?? 0) : 0;
  const agentLabel = node.agents.map(agent => agentDisplayName(agent, agentNames)).join(' / ');
  return (
    <>
      <div className="kb-graph-tt-type">
        <i className="kb-graph-tt-dot" style={{ background: `var(${topicColorVar(colorIndex)})` }} />
        会话 · {sessionKindLabel(node.kind)}
        {node.orphan ? ' · 孤立' : ''}
      </div>
      <div className="kb-graph-tt-title">{nodeLabel(node)}</div>
      <div className="kb-graph-tt-meta">
        {topicNames.length > 0 ? topicNames.join(' / ') : '未归属主题'} · {node.chunkCount} 个片段
        {agentLabel ? ` · ${agentLabel}` : ''}
      </div>
      <div className="kb-graph-tt-rel">
        {semanticNeighbors} 条语义关联 · 被引用 {node.citedBy} 次 · 点击查看详情
      </div>
    </>
  );
}

/* ══════════════ 组件 ══════════════ */

export const GraphCanvas = forwardRef<GraphCanvasHandle, GraphCanvasProps>(function GraphCanvas(
  props,
  ref
) {
  const {
    graph,
    selectedId,
    onSelect,
    onOpenSession,
    onOpenTopic,
    agentNames,
    resetKey,
    layoutKey,
    params,
    labelFade,
    showArrows,
    focusActive,
    loading,
    error,
    onRetry,
    emptyHint,
    truncated,
    truncatedHint,
    children,
    className,
  } = props;

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const markersRef = useRef<Map<string, HTMLSpanElement>>(new Map());

  const activeParams = params ?? DEFAULT_LAYOUT_PARAMS;
  const activeAgentNames = agentNames ?? {};
  const focusActiveRef = useRef(false);
  focusActiveRef.current = Boolean(focusActive);

  const nodeDataById = useMemo(
    () => new Map<string, KbGraphNode>(graph.nodes.map(node => [node.id, node])),
    [graph.nodes]
  );
  const topicColorIndexById = useMemo(() => {
    const map = new Map<string, number>();
    for (const node of graph.nodes) {
      if (node.type === 'topic') map.set(node.id, node.colorIndex);
    }
    return map;
  }, [graph.nodes]);
  const topicNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of graph.nodes) {
      if (node.type === 'topic') map.set(node.id, node.name);
    }
    return map;
  }, [graph.nodes]);

  const graphRef = useRef(graph);
  const selectedRef = useRef(selectedId);
  const paramsRef = useRef<LayoutParams>(activeParams);
  const labelFadeRef = useRef(labelFade ?? 0.5);
  const arrowsRef = useRef(showArrows !== false);
  const nodeDataRef = useRef(nodeDataById);
  const topicColorIndexRef = useRef(topicColorIndexById);

  graphRef.current = graph;
  selectedRef.current = selectedId;
  paramsRef.current = activeParams;
  labelFadeRef.current = labelFade ?? 0.5;
  arrowsRef.current = showArrows !== false;
  nodeDataRef.current = nodeDataById;
  topicColorIndexRef.current = topicColorIndexById;

  const layoutRef = useRef<LayoutState>(emptyLayout());
  const viewRef = useRef<ViewTransform>({ k: 1, px: 0, py: 0 });
  const sizeRef = useRef({ width: 0, height: 0, dpr: 1 });
  const posCacheRef = useRef<Map<string, LayoutPoint>>(new Map());
  const pinnedRef = useRef<Set<string>>(new Set());
  const layoutKeyRef = useRef<string | null>(null);
  const savedLayoutRef = useRef(false);
  const paletteRef = useRef<GraphPalette | null>(null);
  const hoverRef = useRef<string | null>(null);
  const pointerRef = useRef<LayoutPoint>({ x: 0, y: 0 });
  const dragRef = useRef<DragState | null>(null);
  const dirtyRef = useRef(true);
  const reducedRef = useRef(false);
  const resetKeyRef = useRef<string | undefined>(undefined);
  const firstBuildRef = useRef(true);

  const [hoverNodeId, setHoverNodeId] = useState<string | null>(null);

  /* 每次渲染都标脏，让画布在下一帧重绘（选中/搜索高亮/主题切换都走这里） */
  useEffect(() => {
    dirtyRef.current = true;
  });

  const applyFit = useCallback(() => {
    const state = layoutRef.current;
    const { width, height } = sizeRef.current;
    if (state.nodes.length === 0 || width <= 0 || height <= 0) return;
    viewRef.current = fitView(state.nodes, width, height);
    state.pendingFit = false;
    dirtyRef.current = true;
  }, []);

  const measureTopicSeed = useCallback(
    (ctx: CanvasRenderingContext2D, node: KbGraphTopicNode): LayoutSeed => {
      ctx.font = `600 12px ${CANVAS_FONT_FAMILY}`;
      const nameWidth = ctx.measureText(nodeLabel(node)).width;
      ctx.font = `500 11px ${CANVAS_FONT_FAMILY}`;
      const countWidth = ctx.measureText(String(node.sessionCount)).width;
      const width = topicPillWidth(nameWidth, countWidth);
      return {
        id: node.id,
        type: 'topic',
        r: width / 2,
        w: width,
        h: TOPIC_PILL_HEIGHT,
        cr: Math.max(30, width / 2 + 2),
      };
    },
    []
  );

  const rebuildLayout = useCallback(
    (options: { reset: boolean; alpha: number; fit: boolean }) => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!ctx) return;
      if (options.reset) {
        posCacheRef.current.clear();
        pinnedRef.current.clear();
        viewRef.current = { k: 1, px: 0, py: 0 };
      }
      if (options.reset || layoutKeyRef.current !== (layoutKey ?? null)) {
        layoutKeyRef.current = layoutKey ?? null;
        const memory = readLayoutMemory(layoutKey ?? '');
        for (const [id, point] of Object.entries(memory.positions)) {
          posCacheRef.current.set(id, point);
        }
        for (const id of memory.pinned) pinnedRef.current.add(id);
        savedLayoutRef.current = false;
      }
      const current = graphRef.current;
      const seeds: LayoutSeed[] = current.nodes.map(node => {
        if (node.type === 'topic') return measureTopicSeed(ctx, node);
        const radius = sessionNodeRadius(node.chunkCount, node.citedBy);
        return {
          id: node.id,
          type: 'session',
          r: radius,
          cr: Math.max(radius + 4, 31),
          primaryTopicId: node.topics[0]?.id ?? null,
        };
      });
      const nodes = seedLayout(seeds, posCacheRef.current);
      for (const node of nodes) node.pinned = pinnedRef.current.has(node.id);
      const nodeById = new Map(nodes.map(node => [node.id, node]));
      const links = buildLayoutLinks(current.edges, nodeById, paramsRef.current);
      const drawOrder = [...nodes].sort((a, b) => {
        const pa = a.type === 'session' ? 1 : 0;
        const pb = b.type === 'session' ? 1 : 0;
        return pa - pb;
      });
      const state: LayoutState = {
        nodes,
        drawOrder,
        nodeById,
        links,
        // 大图起步低 alpha：500 节点级别用 1.0 会拖到 3 秒以上才收敛。
        alpha: nodes.length > 200 ? Math.min(options.alpha, 0.25) : options.alpha,
        pendingFit: options.fit,
      };
      layoutRef.current = state;
      if (reducedRef.current) {
        settleLayout(nodes, links, paramsRef.current);
        for (const node of nodes) posCacheRef.current.set(node.id, { x: node.x, y: node.y });
        state.alpha = 0;
        if (state.pendingFit) applyFit();
      }
      dirtyRef.current = true;
    },
    [applyFit, measureTopicSeed, layoutKey]
  );

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const { width: W, height: H, dpr: DPR } = sizeRef.current;
    if (W <= 0 || H <= 0) return;
    if (!paletteRef.current) paletteRef.current = readGraphPalette(document.documentElement);
    const palette = paletteRef.current;
    const state = layoutRef.current;
    const current = graphRef.current;
    const view = viewRef.current;

    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);

    if (state.nodes.length === 0) {
      if (wrap && wrap.dataset.kbGraphSettled !== '1') wrap.dataset.kbGraphSettled = '1';
      return;
    }

    const hoverId = hoverRef.current;
    // 聚焦态下只有悬停才淡化，选中只加描边：否则 2/3 跳节点会被选中态压暗。
    const activeId = hoverId ?? (focusActiveRef.current ? null : selectedRef.current ?? null);
    const highlight = computeHighlight(current.nodes, current.edges, {
      activeId,
      strong: hoverId !== null,
      searchMatches: current.searchMatches,
    });
    const colorIndexById = topicColorIndexRef.current;
    // LOD（P2）：低缩放只画主题 + 高分会话；社区折叠避免一团墨点。
    const lod = lodVisibleIds(current, view.k);
    if (wrap) wrap.dataset.kbLod = lod ? 'on' : 'off';

    ctx.setTransform(
      DPR * view.k,
      0,
      0,
      DPR * view.k,
      DPR * (W / 2 + view.px),
      DPR * (H / 2 + view.py)
    );

    for (const link of state.links) {
      if (lod && (!lod.has(link.source) || !lod.has(link.target))) continue;
      drawLink(
        ctx,
        link,
        edgeOpacity(link, highlight),
        palette,
        colorIndexById,
        arrowsRef.current
      );
    }

    for (const node of state.drawOrder) {
      if (lod && !lod.has(node.id)) continue;
      const data = nodeDataRef.current.get(node.id);
      if (!data) continue;
      const alpha = nodeOpacity(node.id, highlight);
      if (alpha <= 0.01) continue;
      const selected = selectedRef.current === node.id;
      const hovered = hoverId === node.id;
      if (data.type === 'topic') {
        drawTopicNode(ctx, node, data, alpha, palette, selected, hovered);
      } else {
        const emphasized = selected || hovered || Boolean(highlight.neighborNodes?.has(node.id));
        drawSessionNode(
          ctx,
          node,
          data,
          alpha,
          palette,
          view.k,
          labelFadeRef.current,
          selected,
          hovered,
          emphasized,
          colorIndexById
        );
      }
    }

    /* 同步节点标记（屏幕坐标，供真实鼠标坐标测试取点） */
    for (const node of state.nodes) {
      const marker = markersRef.current.get(node.id);
      if (!marker) continue;
      const screen = worldToScreen(view, W, H, node.x, node.y);
      marker.style.transform = `translate(${screen.x}px, ${screen.y}px)`;
      if (lod && !lod.has(node.id)) marker.dataset.kbLodHidden = '1';
      else delete marker.dataset.kbLodHidden;
    }

    if (wrap) {
      const settled = state.alpha === 0 && !state.pendingFit ? '1' : '0';
      if (wrap.dataset.kbGraphSettled !== settled) wrap.dataset.kbGraphSettled = settled;
      if (settled === '1' && layoutKeyRef.current && !savedLayoutRef.current) {
        const positions: Record<string, LayoutPoint> = {};
        for (const node of state.nodes) {
          positions[node.id] = { x: node.x, y: node.y };
          posCacheRef.current.set(node.id, { x: node.x, y: node.y });
        }
        writeLayoutMemory(layoutKeyRef.current, {
          positions,
          pinned: [...pinnedRef.current],
        });
        savedLayoutRef.current = true;
      }
    }
  }, []);

  /* ── 画布尺寸与 DPR ── */
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const resize = () => {
      const rect = wrap.getBoundingClientRect();
      const width = Math.max(240, Math.round(rect.width));
      const height = Math.max(240, Math.round(rect.height));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      sizeRef.current = { width, height, dpr };
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      if (layoutRef.current.pendingFit) applyFit();
      dirtyRef.current = true;
    };
    resize();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(resize);
      observer.observe(wrap);
    } else {
      window.addEventListener('resize', resize);
    }
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', resize);
    };
  }, [applyFit]);

  /* ── reduce-motion：同步收敛、不播模拟动画 ── */
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => {
      reducedRef.current = query.matches;
      if (reducedRef.current) {
        const state = layoutRef.current;
        if (state.alpha > 0 && state.nodes.length > 0) {
          settleLayout(state.nodes, state.links, paramsRef.current);
          for (const node of state.nodes) posCacheRef.current.set(node.id, { x: node.x, y: node.y });
          state.alpha = 0;
          dirtyRef.current = true;
        }
      }
    };
    update();
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);

  /* ── 主题令牌监听（class/style/data-theme 变化即刷新调色板） ── */
  useEffect(() => {
    paletteRef.current = readGraphPalette(document.documentElement);
    if (typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => {
      paletteRef.current = readGraphPalette(document.documentElement);
      dirtyRef.current = true;
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  /* ── 拓扑变化 → 重建布局 ── */
  const topologyKey = useMemo(() => {
    const nodePart = graph.nodes
      .map(node =>
        node.type === 'topic'
          ? `${node.id}:${node.sessionCount}:${node.name}`
          : `${node.id}:${node.chunkCount}:${node.citedBy}:${node.title}:${node.topics
              .map(topic => topic.id)
              .join(',')}`
      )
      .join('|');
    const edgePart = graph.edges.map(edge => `${edge.id}:${edge.weight}`).join(',');
    return `${nodePart}#${edgePart}`;
  }, [graph.nodes, graph.edges]);

  useEffect(() => {
    const reset = firstBuildRef.current || resetKeyRef.current !== resetKey;
    firstBuildRef.current = false;
    resetKeyRef.current = resetKey;
    rebuildLayout({ reset, alpha: reset ? 1 : 0.7, fit: reset });
  }, [topologyKey, resetKey, rebuildLayout]);

  /* ── 力导向参数变化 → 重算连线距离并重新加热 ── */
  const repel = activeParams.repel;
  const linkDist = activeParams.linkDist;
  useEffect(() => {
    const state = layoutRef.current;
    if (state.nodes.length === 0) return;
    state.links = buildLayoutLinks(graphRef.current.edges, state.nodeById, paramsRef.current);
    state.alpha = Math.max(state.alpha, 0.5);
    if (reducedRef.current) {
      settleLayout(state.nodes, state.links, paramsRef.current);
      for (const node of state.nodes) posCacheRef.current.set(node.id, { x: node.x, y: node.y });
      state.alpha = 0;
    }
    dirtyRef.current = true;
  }, [repel, linkDist]);

  /* ── 主循环：模拟步进 + 按需重绘 ── */
  useEffect(() => {
    let raf = 0;
    const frame = () => {
      const state = layoutRef.current;
      const { width, height } = sizeRef.current;
      let active = false;
      if (!reducedRef.current && state.alpha > 0 && state.nodes.length > 0) {
        // 大图全程每帧跑两步力：alpha 尾段收敛太慢会把 500 节点拖到 3 秒。
        const steps = state.nodes.length > 200 || state.alpha > 0.05 ? 2 : 1;
        for (let s = 0; s < steps && state.alpha > 0; s += 1) {
          stepForce(state.nodes, state.links, state.alpha, paramsRef.current);
          state.alpha = nextAlpha(state.alpha);
        }
        for (const node of state.nodes) posCacheRef.current.set(node.id, { x: node.x, y: node.y });
        active = true;
      }
      if (state.pendingFit && state.alpha < 0.08 && width > 0 && height > 0) {
        applyFit();
        active = true;
      }
      if (active || dirtyRef.current) {
        dirtyRef.current = false;
        draw();
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [applyFit, draw]);

  /* ── 交互 ── */
  const pointerPos = useCallback((event: { clientX: number; clientY: number }): LayoutPoint => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }, []);

  const hitAt = useCallback((sx: number, sy: number): LayoutNode | null => {
    const state = layoutRef.current;
    if (state.nodes.length === 0) return null;
    const { width, height } = sizeRef.current;
    const world = screenToWorld(viewRef.current, width, height, sx, sy);
    return hitTest(state.nodes, world.x, world.y);
  }, []);

  const positionTooltip = useCallback((sx: number, sy: number) => {
    const el = tooltipRef.current;
    const { width: W, height: H } = sizeRef.current;
    if (!el) return;
    const tw = el.offsetWidth || 240;
    const th = el.offsetHeight || 90;
    let x = sx + 16;
    let y = sy + 16;
    if (x + tw > W - 8) x = sx - tw - 14;
    if (y + th > H - 8) y = sy - th - 14;
    el.style.left = `${Math.max(8, x)}px`;
    el.style.top = `${Math.max(8, y)}px`;
  }, []);

  useLayoutEffect(() => {
    if (!hoverNodeId) return;
    positionTooltip(pointerRef.current.x, pointerRef.current.y);
  }, [hoverNodeId, positionTooltip]);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      if (event.button !== 0) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      try {
        canvas.setPointerCapture(event.pointerId);
      } catch {
        /* 指针捕获不可用时仍可拖拽，忽略 */
      }
      layoutRef.current.pendingFit = false;
      const { x: sx, y: sy } = pointerPos(event);
      const node = hitAt(sx, sy);
      dragRef.current = {
        kind: node ? 'node' : 'pan',
        node,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
        viewPx: viewRef.current.px,
        viewPy: viewRef.current.py,
      };
    },
    [hitAt, pointerPos]
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const { x: sx, y: sy } = pointerPos(event);
      pointerRef.current = { x: sx, y: sy };
      const drag = dragRef.current;
      if (drag) {
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        if (!drag.moved && Math.hypot(dx, dy) > 3) drag.moved = true;
        if (drag.moved) {
          if (drag.kind === 'node' && drag.node) {
            const { width, height } = sizeRef.current;
            const world = screenToWorld(viewRef.current, width, height, sx, sy);
            drag.node.x = world.x;
            drag.node.y = world.y;
            drag.node.pinned = true;
            drag.node.vx = 0;
            drag.node.vy = 0;
            pinnedRef.current.add(drag.node.id);
            layoutRef.current.alpha = Math.max(layoutRef.current.alpha, 0.22);
            posCacheRef.current.set(drag.node.id, { x: drag.node.x, y: drag.node.y });
            savedLayoutRef.current = false;
          } else {
            viewRef.current = {
              k: viewRef.current.k,
              px: drag.viewPx + dx,
              py: drag.viewPy + dy,
            };
          }
          if (hoverRef.current !== null) {
            hoverRef.current = null;
            setHoverNodeId(null);
          }
          dirtyRef.current = true;
        }
        return;
      }
      const node = hitAt(sx, sy);
      const id = node ? node.id : null;
      if (hoverRef.current !== id) {
        hoverRef.current = id;
        setHoverNodeId(id);
        if (canvasRef.current) canvasRef.current.style.cursor = node ? 'pointer' : 'grab';
        dirtyRef.current = true;
      }
      if (node) positionTooltip(sx, sy);
    },
    [hitAt, pointerPos, positionTooltip]
  );

  const endDrag = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const drag = dragRef.current;
      dragRef.current = null;
      if (canvasRef.current) {
        try {
          canvasRef.current.releasePointerCapture(event.pointerId);
        } catch {
          /* 忽略 */
        }
      }
      if (!drag) return;
      if (!drag.moved) {
        if (drag.kind === 'pan') onSelect(null);
        else if (drag.node) onSelect(drag.node.id);
      }
      if (canvasRef.current) canvasRef.current.style.cursor = 'default';
      dirtyRef.current = true;
    },
    [onSelect]
  );

  const handlePointerCancel = useCallback((event: ReactPointerEvent<HTMLCanvasElement>) => {
    dragRef.current = null;
    if (canvasRef.current) {
      try {
        canvasRef.current.releasePointerCapture(event.pointerId);
      } catch {
        /* 忽略 */
      }
      canvasRef.current.style.cursor = 'default';
    }
  }, []);

  const handlePointerLeave = useCallback(() => {
    if (dragRef.current) return;
    if (hoverRef.current !== null) {
      hoverRef.current = null;
      setHoverNodeId(null);
      dirtyRef.current = true;
    }
  }, []);

  const handleDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLCanvasElement>) => {
      const { x: sx, y: sy } = pointerPos(event);
      const node = hitAt(sx, sy);
      if (!node) return;
      const data = nodeDataRef.current.get(node.id);
      if (!data) return;
      if (data.type === 'session') onOpenSession?.(data.sessionId);
      else onOpenTopic?.(data.id);
    },
    [hitAt, onOpenSession, onOpenTopic, pointerPos]
  );

  /* 滚轮缩放需要非 passive 监听才能 preventDefault */
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const sx = event.clientX - rect.left;
      const sy = event.clientY - rect.top;
      const { width, height } = sizeRef.current;
      const factor = Math.exp(-event.deltaY * 0.0012);
      viewRef.current = zoomAt(viewRef.current, width, height, sx, sy, factor);
      layoutRef.current.pendingFit = false;
      dirtyRef.current = true;
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      fit: () => {
        applyFit();
        dirtyRef.current = true;
      },
      zoomBy: (factor: number) => {
        const { width, height } = sizeRef.current;
        viewRef.current = zoomAt(viewRef.current, width, height, width / 2, height / 2, factor);
        layoutRef.current.pendingFit = false;
        dirtyRef.current = true;
      },
      relayout: () => {
        posCacheRef.current.clear();
        pinnedRef.current.clear();
        rebuildLayout({ reset: true, alpha: 1, fit: true });
      },
      centerOn: (nodeId: string) => {
        const node = layoutRef.current.nodeById.get(nodeId);
        if (!node) return;
        const k = viewRef.current.k;
        viewRef.current = { k, px: -node.x * k, py: -node.y * k };
        layoutRef.current.pendingFit = false;
        dirtyRef.current = true;
      },
      getNodeScreenPoint: (nodeId: string) => {
        const node = layoutRef.current.nodeById.get(nodeId);
        if (!node) return null;
        const { width, height } = sizeRef.current;
        return worldToScreen(viewRef.current, width, height, node.x, node.y);
      },
    }),
    [applyFit, rebuildLayout]
  );

  const tooltipNode = hoverNodeId ? (nodeDataRef.current.get(hoverNodeId) ?? null) : null;
  const tooltipSemanticNeighbors =
    tooltipNode && tooltipNode.type === 'session'
      ? graph.edges.filter(
          edge =>
            edge.kind === 'semantic' &&
            (edge.source === tooltipNode.id || edge.target === tooltipNode.id)
        ).length
      : 0;
  const tooltipTopicNames =
    tooltipNode && tooltipNode.type === 'session'
      ? sessionTopicNames(tooltipNode, topicNameById)
      : [];

  const showEmpty = !loading && !error && graph.nodes.length === 0;

  return (
    <div
      ref={wrapRef}
      className={`kb-graph-canvas-wrap${className ? ` ${className}` : ''}`}
      data-kb-graph-canvas
      data-kb-graph-settled="0"
    >
      <div className="kb-graph-bg" aria-hidden="true" />
      <canvas
        ref={canvasRef}
        className="kb-graph-canvas"
        data-kb-graph-canvas-el
        role="img"
        aria-label="知识库关系图谱画布"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={handlePointerLeave}
        onDoubleClick={handleDoubleClick}
      />
      <div className="kb-graph-markers" aria-hidden="true">
        {graph.nodes.map(node => (
          <span
            key={node.id}
            className="kb-graph-node-marker"
            data-kb-graph-node={node.id}
            data-kb-graph-node-type={node.type}
            ref={el => {
              if (el) markersRef.current.set(node.id, el);
              else markersRef.current.delete(node.id);
            }}
          />
        ))}
      </div>

      {tooltipNode && (
        <div ref={tooltipRef} className="kb-graph-tooltip is-show" data-kb-graph-tooltip>
          <TooltipBody
            node={tooltipNode}
            semanticNeighbors={tooltipSemanticNeighbors}
            topicNames={tooltipTopicNames}
            agentNames={activeAgentNames}
            topicColorIndexById={topicColorIndexById}
          />
        </div>
      )}

      {loading && (
        <div className="kb-graph-state" data-kb-graph-state="loading" role="status">
          正在生成关系图谱…
        </div>
      )}
      {!loading && error && (
        <div className="kb-graph-state" data-kb-graph-state="error" role="alert">
          <p>{error}</p>
          {onRetry && (
            <button type="button" className="kb-btn" onClick={onRetry}>
              重试
            </button>
          )}
        </div>
      )}
      {showEmpty && (
        <div className="kb-graph-state" data-kb-graph-state="empty">
          {emptyHint ?? '当前范围内还没有可展示的会话'}
        </div>
      )}
      {!loading && !error && truncated && graph.nodes.length > 0 && (
        <div className="kb-graph-truncated" data-kb-graph-truncated="1">
          {truncatedHint ?? '仅展示前 200 个会话，可缩小范围查看更多'}
        </div>
      )}

      {children}
    </div>
  );
});
