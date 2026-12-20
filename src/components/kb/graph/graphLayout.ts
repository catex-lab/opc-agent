/**
 * 知识库关系图谱 —— 力导向布局、视图变换与命中测试（纯函数，不碰 DOM）。
 *
 * 从预览版迁移并按数据契约收敛：节点几何由调用方（GraphCanvas）按模型算好
 * 传入，这里只负责种子位置、力模拟、fitView 安全边距、hitTest、平移缩放。
 * 所有函数对同一输入确定（种子用 FNV 哈希，不依赖 Math.random）。
 */

import type { KbGraphEdgeKind } from '../../../../shared/kb-graph';

export interface LayoutPoint {
  x: number;
  y: number;
}

/** 视图变换：screen = 画布中心 + (px, py) + world * k */
export interface ViewTransform {
  k: number;
  px: number;
  py: number;
}

export interface LayoutParams {
  /** 节点斥力（设置面板 60–260，默认 140） */
  repel: number;
  /** 连线长度基准（设置面板 50–140，默认 82） */
  linkDist: number;
}

export const DEFAULT_LAYOUT_PARAMS: LayoutParams = { repel: 140, linkDist: 82 };

export const GRAPH_ZOOM_MIN = 0.35;
export const GRAPH_ZOOM_MAX = 2.8;
export const GRAPH_FIT_ZOOM_MIN = 0.42;
export const GRAPH_FIT_ZOOM_MAX = 1.35;

/** fitView 安全边距：上方留给模式条、下方留给统计/提示条。 */
export const GRAPH_FIT_PADDING = { left: 64, right: 64, top: 78, bottom: 54 } as const;

/** 会话节点下方标签占位（fitView 时计入包围盒，避免标签被裁）。 */
export const SESSION_LABEL_PAD = 20;

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** FNV-1a 32 位哈希（与预览一致），用于确定性种子角度。 */
export function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash);
}

/* ══════════════ 节点与连线 ══════════════ */

export interface LayoutSeed {
  id: string;
  type: 'session' | 'topic';
  /** 会话半径；主题胶囊为半宽 */
  r: number;
  /** 主题胶囊宽高（会话不传） */
  w?: number;
  h?: number;
  /** 碰撞半径 */
  cr: number;
  /** 会话：主主题节点 id（`t:...`），用于围绕该主题播种 */
  primaryTopicId?: string | null;
}

export interface LayoutNode {
  id: string;
  type: 'session' | 'topic';
  x: number;
  y: number;
  vx: number;
  vy: number;
  fx: number;
  fy: number;
  pinned: boolean;
  r: number;
  w?: number;
  h?: number;
  cr: number;
}

export interface LayoutLink {
  id: string;
  source: string;
  target: string;
  a: LayoutNode;
  b: LayoutNode;
  kind: KbGraphEdgeKind;
  weight: number;
  /** 仅引用边：次数（>1 时画 ×N 徽标） */
  count?: number;
  dist: number;
  strength: number;
}

export interface LayoutEdgeInput {
  id: string;
  source: string;
  target: string;
  kind: KbGraphEdgeKind;
  weight: number;
  count?: number;
}

/**
 * 生成种子布局：主题在椭圆环上均布，会话围绕其主主题散开；命中位置缓存
 * （`positions`）的节点沿用旧坐标，保证筛选切换/重新打开时布局不跳。
 */
export function seedLayout(
  seeds: readonly LayoutSeed[],
  positions?: ReadonlyMap<string, LayoutPoint>
): LayoutNode[] {
  const nodes: LayoutNode[] = seeds.map(seed => {
    const cached = positions?.get(seed.id);
    return {
      id: seed.id,
      type: seed.type,
      x: cached ? cached.x : Number.NaN,
      y: cached ? cached.y : Number.NaN,
      vx: 0,
      vy: 0,
      fx: 0,
      fy: 0,
      pinned: false,
      r: seed.r,
      w: seed.w,
      h: seed.h,
      cr: seed.cr,
    };
  });
  const nodeById = new Map(nodes.map(node => [node.id, node]));

  /* 主题：按出现顺序沿椭圆环均布 */
  const topicNodes = nodes.filter(node => node.type === 'topic');
  const topicTotal = Math.max(1, topicNodes.length);
  topicNodes.forEach((node, index) => {
    if (Number.isFinite(node.x) && Number.isFinite(node.y)) return;
    const angle = -Math.PI / 2 + index * ((Math.PI * 2) / topicTotal);
    node.x = Math.cos(angle) * 215;
    node.y = Math.sin(angle) * 190;
  });

  /* 会话：围绕主主题（无主题时围绕原点），角度由 id 哈希决定 */
  for (let i = 0; i < seeds.length; i += 1) {
    const seed = seeds[i]!;
    const node = nodes[i]!;
    if (node.type !== 'session') continue;
    if (Number.isFinite(node.x) && Number.isFinite(node.y)) continue;
    const topic = seed.primaryTopicId ? nodeById.get(seed.primaryTopicId) : undefined;
    const base = topic && Number.isFinite(topic.x) && Number.isFinite(topic.y) ? topic : { x: 0, y: 0 };
    const hash = hashString(node.id);
    const angle = ((hash % 360) * Math.PI) / 180;
    const radius = (topic ? 66 : 120) + (hash % 4) * 15;
    node.x = base.x + Math.cos(angle) * radius;
    node.y = base.y + Math.sin(angle) * radius;
  }

  /* 兜底：任何非有限坐标都落到确定性的哈希位置 */
  for (const node of nodes) {
    if (!Number.isFinite(node.x)) node.x = (hashString(node.id) % 200) - 100;
    if (!Number.isFinite(node.y)) node.y = (hashString(`${node.id}:y`) % 200) - 100;
  }
  return nodes;
}

/** 连线理想距离与强度（与预览公式一致）。 */
export function linkParams(kind: KbGraphEdgeKind, weight: number): { dist: number; strength: number } {
  if (kind === 'topic') {
    return { dist: weight >= 0.999 ? 106 : 88, strength: 0.048 * weight };
  }
  if (kind === 'semantic') {
    return { dist: 70 + (1 - weight) * 58, strength: 0.03 + weight * 0.045 };
  }
  return { dist: 128, strength: 0.024 };
}

export function buildLayoutLinks(
  edges: readonly LayoutEdgeInput[],
  nodeById: ReadonlyMap<string, LayoutNode>,
  params: LayoutParams = DEFAULT_LAYOUT_PARAMS
): LayoutLink[] {
  const scale = params.linkDist / 82;
  const links: LayoutLink[] = [];
  for (const edge of edges) {
    const a = nodeById.get(edge.source);
    const b = nodeById.get(edge.target);
    if (!a || !b) continue;
    const base = linkParams(edge.kind, edge.weight);
    links.push({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      a,
      b,
      kind: edge.kind,
      weight: edge.weight,
      count: edge.count,
      dist: base.dist * scale,
      strength: base.strength,
    });
  }
  return links;
}

/* ══════════════ 力导向模拟 ══════════════ */

/**
 * 一步力模拟（就地更新节点位置/速度）：
 *   - 节点两两斥力（<560px）+ 碰撞推开（minD）；
 *   - 连线弹簧；
 *   - 向心引力（主题 0.011 / 会话 0.0045）；
 *   - 速度阻尼 0.86、上限 20；pinned 节点不动。
 */
export function stepForce(
  nodes: readonly LayoutNode[],
  links: readonly LayoutLink[],
  alpha: number,
  params: LayoutParams = DEFAULT_LAYOUT_PARAMS
): void {
  if (nodes.length === 0) return;
  for (const node of nodes) {
    node.fx = 0;
    node.fy = 0;
  }
  for (let i = 0; i < nodes.length; i += 1) {
    const a = nodes[i]!;
    for (let j = i + 1; j < nodes.length; j += 1) {
      const b = nodes[j]!;
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let d2 = dx * dx + dy * dy;
      if (d2 < 4) {
        dx = ((i % 3) - 1) * 0.8 + 0.4;
        dy = ((j % 3) - 1) * 0.8 + 0.4;
        d2 = dx * dx + dy * dy;
      }
      const d = Math.sqrt(d2);
      const minD = a.cr + b.cr + 14;
      let force = 0;
      if (d < 560) force += (params.repel * 54) / d2;
      if (d < minD) force += (minD - d) * 0.1;
      const ux = dx / d;
      const uy = dy / d;
      a.fx -= ux * force;
      a.fy -= uy * force;
      b.fx += ux * force;
      b.fy += uy * force;
    }
  }
  for (const link of links) {
    const a = link.a;
    const b = link.b;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.hypot(dx, dy) || 0.01;
    const force = (d - link.dist) * link.strength;
    const ux = dx / d;
    const uy = dy / d;
    a.fx += ux * force;
    a.fy += uy * force;
    b.fx -= ux * force;
    b.fy -= uy * force;
  }
  for (const node of nodes) {
    if (node.pinned) continue;
    const gravity = node.type === 'topic' ? 0.011 : 0.0045;
    node.fx -= node.x * gravity;
    node.fy -= node.y * gravity;
  }
  for (const node of nodes) {
    if (node.pinned) {
      node.vx = 0;
      node.vy = 0;
      continue;
    }
    node.vx = (node.vx + node.fx * alpha) * 0.86;
    node.vy = (node.vy + node.fy * alpha) * 0.86;
    const speed = Math.hypot(node.vx, node.vy);
    if (speed > 20) {
      node.vx *= 20 / speed;
      node.vy *= 20 / speed;
    }
    node.x += node.vx;
    node.y += node.vy;
  }
}

/** alpha 衰减；低于 0.004 归零（模拟停止）。 */
export function nextAlpha(alpha: number): number {
  const next = alpha * 0.975;
  return next < 0.004 ? 0 : next;
}

/** 一步到位跑完模拟（reduce-motion / 参数调整后同步收敛），返回执行步数。 */
export function settleLayout(
  nodes: readonly LayoutNode[],
  links: readonly LayoutLink[],
  params: LayoutParams = DEFAULT_LAYOUT_PARAMS,
  maxSteps = 260
): number {
  let alpha = 1;
  let steps = 0;
  while (alpha > 0 && steps < maxSteps) {
    stepForce(nodes, links, alpha, params);
    alpha = nextAlpha(alpha);
    steps += 1;
  }
  return steps;
}

/* ══════════════ 视图变换 ══════════════ */

/** 适应画布：留安全边距，缩放夹在 0.42–1.35；空节点返回单位变换。 */
export function fitView(
  nodes: readonly LayoutNode[],
  width: number,
  height: number
): ViewTransform {
  if (nodes.length === 0) return { k: 1, px: 0, py: 0 };
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    let hw: number;
    let hh: number;
    let below = 0;
    if (node.w !== undefined && node.h !== undefined) {
      hw = node.w / 2;
      hh = node.h / 2;
    } else if (node.type === 'session') {
      hw = Math.max(node.r, 56);
      hh = node.r;
      below = SESSION_LABEL_PAD;
    } else {
      hw = node.r;
      hh = node.r;
    }
    minX = Math.min(minX, node.x - hw);
    maxX = Math.max(maxX, node.x + hw);
    minY = Math.min(minY, node.y - hh);
    maxY = Math.max(maxY, node.y + hh + below);
  }
  const boundsW = Math.max(80, maxX - minX);
  const boundsH = Math.max(80, maxY - minY);
  const availW = Math.max(
    120,
    width - GRAPH_FIT_PADDING.left - GRAPH_FIT_PADDING.right
  );
  const availH = Math.max(
    120,
    height - GRAPH_FIT_PADDING.top - GRAPH_FIT_PADDING.bottom
  );
  const k = clamp(
    Math.min(availW / boundsW, availH / boundsH),
    GRAPH_FIT_ZOOM_MIN,
    GRAPH_FIT_ZOOM_MAX
  );
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const sx = GRAPH_FIT_PADDING.left + availW / 2;
  const sy = GRAPH_FIT_PADDING.top + availH / 2;
  return {
    k,
    px: sx - width / 2 - cx * k,
    py: sy - height / 2 - cy * k,
  };
}

export function screenToWorld(
  view: ViewTransform,
  width: number,
  height: number,
  sx: number,
  sy: number
): LayoutPoint {
  return {
    x: (sx - width / 2 - view.px) / view.k,
    y: (sy - height / 2 - view.py) / view.k,
  };
}

export function worldToScreen(
  view: ViewTransform,
  width: number,
  height: number,
  wx: number,
  wy: number
): LayoutPoint {
  return {
    x: width / 2 + view.px + wx * view.k,
    y: height / 2 + view.py + wy * view.k,
  };
}

export function clampZoom(k: number): number {
  return clamp(Number.isFinite(k) ? k : 1, GRAPH_ZOOM_MIN, GRAPH_ZOOM_MAX);
}

/** 围绕屏幕点 (sx, sy) 缩放：缩放前后该点对应的世界坐标不变。 */
export function zoomAt(
  view: ViewTransform,
  width: number,
  height: number,
  sx: number,
  sy: number,
  factor: number
): ViewTransform {
  const world = screenToWorld(view, width, height, sx, sy);
  const k = clampZoom(view.k * factor);
  return {
    k,
    px: sx - width / 2 - world.x * k,
    py: sy - height / 2 - world.y * k,
  };
}

export function panView(view: ViewTransform, dx: number, dy: number): ViewTransform {
  return { k: view.k, px: view.px + dx, py: view.py + dy };
}

/* ══════════════ 命中测试 ══════════════ */

/** 会话优先于主题（主题胶囊面积大、盖在会话上时不应抢命中）。 */
export function hitTest(
  nodes: readonly LayoutNode[],
  wx: number,
  wy: number
): LayoutNode | null {
  const ordered = [...nodes].sort((a, b) => {
    const pa = a.type === 'session' ? 0 : 1;
    const pb = b.type === 'session' ? 0 : 1;
    return pa - pb;
  });
  for (const node of ordered) {
    if (node.w !== undefined && node.h !== undefined) {
      if (Math.abs(wx - node.x) <= node.w / 2 + 2 && Math.abs(wy - node.y) <= node.h / 2 + 2) {
        return node;
      }
    } else {
      const reach = node.r + 5;
      if (Math.hypot(wx - node.x, wy - node.y) <= reach) return node;
    }
  }
  return null;
}
