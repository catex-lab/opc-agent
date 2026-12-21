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
  /** 慢速光粒：引用边常驻、聚焦激活边附带（默认 true；reduced-motion 下自动静止） */
  showParticles?: boolean;
  /** 主题中心微呼吸光晕（默认 true；reduced-motion 下退化为静态淡光） */
  breathe?: boolean;
  /** 标签碰撞避让：重叠时跳过次要标签（默认 true） */
  smartLabels?: boolean;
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

/** 二次贝塞尔控制点：沿两点连线法线偏移，offset 随弦长增长并封顶 42px。 */
function curveControlPoint(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  sign: number,
  curvature: number
): LayoutPoint {
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const offset = Math.min(len * curvature, 42) * sign;
  return { x: mx + nx * offset, y: my + ny * offset };
}

/** 贝塞尔曲线上 t∈[0,1] 的点（光粒沿边流动用）。 */
function quadPoint(
  x1: number,
  y1: number,
  cx: number,
  cy: number,
  x2: number,
  y2: number,
  t: number
): LayoutPoint {
  const mt = 1 - t;
  return {
    x: mt * mt * x1 + 2 * mt * t * cx + t * t * x2,
    y: mt * mt * y1 + 2 * mt * t * cy + t * t * y2,
  };
}

/** 边 id → 稳定 ±1：同一条边每次重绘都朝同一侧弯，避免所有弧线叠在一起。 */
function edgeCurveSign(id: string): number {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) | 0;
  }
  return hash >= 0 ? 1 : -1;
}

interface LinkVisual {
  /** edgeOpacity() 的纯函数系数 */
  alpha: number;
  /** 与高亮节点相连（或其两端都在邻域内） */
  active: boolean;
  /** 搜索态下两端都没命中 */
  searchFade: boolean;
  /** 当前存在高亮根（悬停/选中），非活动边要额外淡出 */
  focusRoot: boolean;
  /** 秒；reduced-motion 下传 0，虚线光流与光粒静止 */
  animTime: number;
  showParticles: boolean;
  /** 相位错开索引，避免所有光粒同步闪烁 */
  particleIndex: number;
}

function drawLink(
  ctx: CanvasRenderingContext2D,
  link: LayoutLink,
  visual: LinkVisual,
  palette: GraphPalette,
  showArrows: boolean
): void {
  const {
    alpha,
    active,
    searchFade,
    focusRoot,
    animTime,
    showParticles,
    particleIndex,
  } = visual;
  if (alpha <= 0.01) return;
  const aBound = nodeBoundary(link.a, link.b.x, link.b.y);
  const bBound = nodeBoundary(link.b, link.a.x, link.a.y);
  // 三类边全部走二次贝塞尔，弯曲方向由 id 决定，曲率按语义分档。
  const curvature = link.kind === 'topic' ? 0.14 : link.kind === 'citation' ? 0.24 : 0.08;
  const control = curveControlPoint(
    aBound.x,
    aBound.y,
    bBound.x,
    bBound.y,
    edgeCurveSign(link.id),
    curvature
  );
  ctx.save();

  if (link.kind === 'topic') {
    // 主题归属：#4EA88F 低透明绿弧线，聚焦/搜索时进一步淡出到近乎不可见。
    const base = active ? 0.72 : searchFade || focusRoot ? 0.05 : 0.2;
    ctx.strokeStyle = rgba(active ? palette.edgeTopicActive : palette.edgeTopic, base * alpha);
    ctx.lineWidth = active ? 1.8 : 1.05;
  } else if (link.kind === 'semantic') {
    // 语义相近：透明度/线宽按权重映射（参考稿公式），聚焦激活边提亮。
    const weight = clamp(link.weight, 0, 1);
    const baseOp = clamp(0.09 + (weight - 0.6) * 0.34, 0.035, 0.5);
    const finalOp = active
      ? Math.min(0.85, baseOp + 0.48)
      : searchFade || focusRoot
        ? 0.03
        : baseOp;
    ctx.strokeStyle = rgba(active ? palette.edgeSemanticActive : palette.edgeSemantic, finalOp * alpha);
    ctx.lineWidth = active ? 1.4 : clamp(0.7 + (weight - 0.6) * 1.4, 0.6, 1.6);
  } else {
    // 引用溯源：琥珀虚线 + 定向光流（animTime=0 时静止，尊重 reduced-motion）。
    ctx.setLineDash([5, 4]);
    ctx.lineDashOffset = animTime > 0 ? -animTime * 22 : 0;
    const base = active ? 0.92 : searchFade || focusRoot ? 0.1 : 0.52;
    ctx.strokeStyle = rgba(active ? palette.edgeCitationActive : palette.edgeCitation, base * alpha);
    ctx.lineWidth = active ? 2.1 : 1.45;
  }

  ctx.beginPath();
  ctx.moveTo(aBound.x, aBound.y);
  ctx.quadraticCurveTo(control.x, control.y, bBound.x, bBound.y);
  ctx.stroke();
  ctx.setLineDash([]);

  // 慢速光粒：引用边常驻，其余只在聚焦激活边上出现；reduced-motion 下外层不绘制。
  if (showParticles && !searchFade && (link.kind === 'citation' || active)) {
    const speed = link.kind === 'citation' ? 0.34 : 0.22;
    const t = (animTime * speed + particleIndex * 0.17) % 1;
    const pt = quadPoint(aBound.x, aBound.y, control.x, control.y, bBound.x, bBound.y, t);
    const particleColor =
      link.kind === 'citation'
        ? palette.edgeCitationActive
        : link.kind === 'topic'
          ? palette.edgeTopicActive
          : palette.edgeSemanticActive;
    ctx.fillStyle = rgba(particleColor, active ? 0.95 : 0.8);
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, link.kind === 'citation' ? 2.8 : 2.1, 0, Math.PI * 2);
    ctx.fill();
  }

  // 引用边：沿曲线终点切线画箭头 + 次数徽标（徽标落在 t=0.5 的曲线点上）。
  if (link.kind === 'citation') {
    if (showArrows) {
      const angle = Math.atan2(bBound.y - control.y, bBound.x - control.x);
      drawArrow(ctx, bBound.x, bBound.y, angle, 7.5, ctx.strokeStyle as string);
    }
    const badge = citationCountBadge(link.count);
    if (badge) {
      const lx = (aBound.x + 2 * control.x + bBound.x) / 4;
      const ly = (aBound.y + 2 * control.y + bBound.y) / 4;
      ctx.font = `600 10px ${CANVAS_FONT_FAMILY}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const textWidth = ctx.measureText(badge).width;
      ctx.fillStyle = palette.raised;
      roundedRectPath(ctx, lx - textWidth / 2 - 4, ly - 8, textWidth + 8, 15, 5);
      ctx.fill();
      ctx.strokeStyle = rgba(palette.edgeCitation, 0.3 * alpha);
      ctx.lineWidth = 0.8;
      ctx.stroke();
      ctx.fillStyle = rgba(palette.edgeCitationActive, alpha);
      ctx.fillText(badge, lx, ly + 0.5);
    }
  }
  ctx.restore();
}

/** 主题中心微呼吸光晕：pulse 固定时仍是静态淡光，不播动画也保留视觉层级。 */
function drawTopicGlow(
  ctx: CanvasRenderingContext2D,
  node: LayoutNode,
  alpha: number,
  palette: GraphPalette,
  animTime: number,
  breathe: boolean
): void {
  if (alpha <= 0.01) return;
  const pulse = breathe && animTime > 0 ? Math.sin(animTime * 1.6) * 0.5 + 0.5 : 0.4;
  const base = (node.w ?? node.r * 2) / 2;
  const glowR = base + 22 + pulse * 14;
  const gradient = ctx.createRadialGradient(node.x, node.y, base * 0.4, node.x, node.y, glowR);
  gradient.addColorStop(0, rgba(palette.edgeTopic, (0.1 + pulse * 0.06) * alpha));
  gradient.addColorStop(1, rgba(palette.edgeTopic, 0));
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.arc(node.x, node.y, glowR, 0, Math.PI * 2);
  ctx.fill();
}

interface SessionLabelCandidate {
  node: LayoutNode;
  label: string;
  alpha: number;
  important: boolean;
  priority: number;
}

/** 标签碰撞避让：按优先级排布，重叠即跳过；重要节点（悬停/选中）始终显示。 */
function drawSessionLabels(
  ctx: CanvasRenderingContext2D,
  candidates: readonly SessionLabelCandidate[],
  palette: GraphPalette,
  zoom: number,
  labelFade: number,
  smart: boolean,
  focusIds: ReadonlySet<string> | null
): void {
  const placed: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const ordered = [...candidates].sort((a, b) => b.priority - a.priority);
  for (const item of ordered) {
    const { node, label, alpha, important } = item;
    const fade = clamp((zoom - labelFade * 0.6) / 0.35, 0.35, 1);
    let labelAlpha = important ? 1 : alpha < 0.5 ? alpha * 1.4 : fade;
    labelAlpha = clamp(labelAlpha, 0, 1);
    if (labelAlpha <= 0.03) continue;
    const fontSize = Math.round(clamp(11.5 * Math.pow(zoom, 0.35), 10.5, 13));
    ctx.font = `${important ? 600 : 500} ${fontSize}px ${CANVAS_FONT_FAMILY}`;
    const tw = ctx.measureText(label).width;
    const th = fontSize + 4;
    const lx = node.x;
    const ly = node.y + node.r + 11;
    if (smart && !important) {
      const box = {
        x1: lx - tw / 2 - 4,
        y1: ly - th / 2 - 2,
        x2: lx + tw / 2 + 4,
        y2: ly + th / 2 + 2,
      };
      const collides = placed.some(
        other =>
          !(box.x2 < other.x1 || box.x1 > other.x2 || box.y2 < other.y1 || box.y1 > other.y2)
      );
      if (collides) continue;
      // 聚焦态下低缩放只保留邻域标签，远处标签让位给灯光效果。
      if (focusIds && !focusIds.has(node.id) && zoom < 1.25) continue;
      placed.push(box);
    }
    ctx.save();
    ctx.globalAlpha = alpha * labelAlpha;
    ctx.lineJoin = 'round';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    // 与底色同色的细描边：在明暗两套主题下都能把字从连线里抠出来。
    ctx.strokeStyle = rgba(palette.surface, palette.dark ? 0.92 : 0.85);
    ctx.lineWidth = 3;
    ctx.strokeText(label, lx, ly);
    ctx.fillStyle = important ? rgba(palette.ink, 0.95) : palette.secondary;
    ctx.fillText(label, lx, ly);
    ctx.restore();
  }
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
  selected: boolean,
  hovered: boolean,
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

  // 标签统一交给 drawSessionLabels 做碰撞避让，这里只画节点本体。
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
    showParticles,
    breathe,
    smartLabels,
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
  const particlesRef = useRef(showParticles !== false);
  particlesRef.current = showParticles !== false;
  const breatheRef = useRef(breathe !== false);
  breatheRef.current = breathe !== false;
  const smartLabelsRef = useRef(smartLabels !== false);
  smartLabelsRef.current = smartLabels !== false;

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
  const animTimeRef = useRef(0);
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
    // reduced-motion：animTime=0 ⇒ 虚线光流、呼吸、光粒全部静止。
    const animTime = reducedRef.current ? 0 : animTimeRef.current;
    const showParticles = particlesRef.current && !reducedRef.current;
    const focusRoot = highlight.activeId !== null;
    const neighborNodes = highlight.neighborNodes;
    const neighborEdges = highlight.neighborEdges;
    const searchMatches = highlight.searchMatches;

    ctx.setTransform(
      DPR * view.k,
      0,
      0,
      DPR * view.k,
      DPR * (W / 2 + view.px),
      DPR * (H / 2 + view.py)
    );

    /* 主题中心微呼吸光晕：先画在边下层，最多 8 个主题，避免大图每帧开销失控 */
    if (breatheRef.current) {
      let glowCount = 0;
      for (const node of state.drawOrder) {
        if (glowCount >= 8) break;
        if (node.type !== 'topic') continue;
        if (lod && !lod.has(node.id)) continue;
        const glowAlpha = nodeOpacity(node.id, highlight);
        if (glowAlpha <= 0.01) continue;
        drawTopicGlow(
          ctx,
          node,
          glowAlpha,
          palette,
          animTime,
          breatheRef.current && !reducedRef.current
        );
        glowCount += 1;
      }
    }

    const labelCandidates: SessionLabelCandidate[] = [];
    let particleIndex = 0;

    for (const link of state.links) {
      if (lod && (!lod.has(link.source) || !lod.has(link.target))) continue;
      const active = neighborEdges?.has(link.id) ?? false;
      const searchFade = Boolean(
        searchMatches && !searchMatches.has(link.source) && !searchMatches.has(link.target)
      );
      drawLink(
        ctx,
        link,
        {
          alpha: edgeOpacity(link, highlight),
          active,
          searchFade,
          focusRoot,
          animTime,
          // 大图限制光粒数量：引用边再多也只让前 80 条发光，守住 500 节点帧率。
          showParticles: showParticles && particleIndex < 80,
          particleIndex,
        },
        palette,
        arrowsRef.current
      );
      particleIndex += 1;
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
        drawSessionNode(ctx, node, data, alpha, palette, selected, hovered, colorIndexById);
        // 标签收齐后统一做碰撞避让：重要节点优先，其次邻域，再按节点半径。
        const important = selected || hovered;
        ctx.font = `500 12px ${CANVAS_FONT_FAMILY}`;
        labelCandidates.push({
          node,
          label: truncateLabel(
            data.title || UNNAMED_SESSION_LABEL,
            SESSION_LABEL_MAX_WIDTH,
            value => ctx.measureText(value).width
          ),
          alpha,
          important,
          priority: (important ? 1000 : neighborNodes?.has(node.id) ? 800 : 0) + node.r,
        });
      }
    }

    drawSessionLabels(
      ctx,
      labelCandidates,
      palette,
      view.k,
      labelFadeRef.current,
      smartLabelsRef.current,
      neighborNodes
    );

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
    const frame = (ts: number) => {
      animTimeRef.current = ts * 0.001;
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
      // 视觉动效需要持续帧：引用虚线光流常驻，光粒/呼吸按开关；reduced-motion 一律静止。
      if (!reducedRef.current && state.nodes.length > 0) {
        const hasCitation = state.links.some(link => link.kind === 'citation');
        if (hasCitation || particlesRef.current || breatheRef.current) active = true;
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
