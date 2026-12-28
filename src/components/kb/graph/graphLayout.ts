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
  /** 圆盘向心引力倍率（设置面板 0.4–2.0，默认 1） */
  gravity?: number;
  /** 圆盘软边界刚度倍率（设置面板 0.4–2.5，默认 1） */
  boundaryK?: number;
}

export const DEFAULT_LAYOUT_PARAMS: LayoutParams = {
  repel: 140,
  linkDist: 82,
  gravity: 1,
  boundaryK: 1,
};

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
  /** 新节点入场进度 0→1（<1 时按 appearScale 放大出现）；缺省视为 1 */
  appear?: number;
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
      appear: 1,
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

/* ══════════════ 圆盘布局（细胞吸附） ══════════════ */

/**
 * 圆盘填充率：节点占地总面积 / 圆盘面积，取 0.72 让节点刚好铺满一个圆盘。
 * 圆盘是软边界（弹簧膜）：节点可以暂时被拖出去，松手后被吸回。
 */
export const DISK_PACKING = 0.72;

/** 圆盘直径占可用短边的比例上限（内容少时 fitView 会把小圆盘放大到 1.35 上限） */
export const DISK_SCREEN_FILL = 0.72;

/** 内容多时允许 fitView 缩到的下限：决定圆盘半径上限（不再把节点压成 1px 灰点） */
export const DISK_FIT_MIN_ZOOM = 0.72;

/** 极小图的最小圆盘半径（世界坐标），避免 1–2 个节点缩成一个小点 */
export const DISK_MIN_RADIUS = 72;

/** 节点之间的最小留白（世界坐标，随 nodeScale 缩放） */
export const NODE_GAP = 8;

/** 软边界刚度（一阶项）；越出越多拉得越紧（二阶项见 stepForce） */
export const DISK_BOUNDARY_K = 0.45;

/** 圆盘向心引力（基准值，不随 nodeScale 缩小，保证小节点也能被吸回圆盘） */
export const DISK_GRAVITY_TOPIC = 0.04;
export const DISK_GRAVITY_SESSION = 0.03;

/** 拖动跟随的影响半径（相对圆盘半径）：越近跟随越多，越远越少 */
export const DRAG_FOLLOW_RATIO = 0.62;

/** 松手回吸时的 alpha 衰减（比常规 0.975 更快，约 0.8–1.1s 停稳） */
export const RELEASE_ALPHA_DECAY = 0.935;

/** 拖动中的 alpha 下限：保证拖动时圆盘持续弹性回填 */
export const DRAG_ALPHA_FLOOR = 0.16;

export interface FootprintNode {
  type?: 'session' | 'topic';
  r?: number;
  cr?: number;
  w?: number;
  h?: number;
}

/**
 * 节点占地（碰撞单元面积）：
 *   - 主题胶囊按真实矩形 (w + 留白) × (h + 留白) 计，不再按 width/2 的整圆高估；
 *   - 会话按 (2·cr + 留白)² 的方形碰撞单元计。
 */
export function nodeFootprint(node: FootprintNode): number {
  if (node.type === 'topic' && node.w !== undefined && node.h !== undefined) {
    return (node.w + NODE_GAP) * (node.h + NODE_GAP);
  }
  const cr = Math.max(8, node.cr ?? 12);
  return (cr * 2 + NODE_GAP) * (cr * 2 + NODE_GAP);
}

/** 按节点占地估算「刚好装下」的圆盘半径（与画布无关） */
export function contentDiskRadius(nodes: readonly FootprintNode[]): number {
  let sum = 0;
  for (const node of nodes) sum += nodeFootprint(node);
  return Math.max(DISK_MIN_RADIUS, Math.sqrt(sum / (Math.PI * DISK_PACKING)));
}

/** 画布允许的最大圆盘半径（保证 fitView 缩放不低于 DISK_FIT_MIN_ZOOM） */
export function maxDiskRadius(width: number, height: number): number {
  const availW = Math.max(120, width - GRAPH_FIT_PADDING.left - GRAPH_FIT_PADDING.right);
  const availH = Math.max(120, height - GRAPH_FIT_PADDING.top - GRAPH_FIT_PADDING.bottom);
  return (Math.min(availW, availH) * DISK_SCREEN_FILL) / (2 * DISK_FIT_MIN_ZOOM);
}

/**
 * 圆盘半径（内容驱动）：
 *   - 先按节点占地总面积算出「刚好装下」的半径；
 *   - 给了画布尺寸时再夹到画布能优雅展示的上限（短边 * DISK_SCREEN_FILL / (2 * fit 下限)），
 *     超出上限的部分交给 computeNodeScale 缩小会话节点；
 *   - 极小图夹到 DISK_MIN_RADIUS。
 */
export function computeDiskRadius(
  nodes: readonly FootprintNode[],
  width = 0,
  height = 0
): number {
  const contentR = contentDiskRadius(nodes);
  if (width > 0 && height > 0) {
    return Math.max(DISK_MIN_RADIUS, Math.min(contentR, maxDiskRadius(width, height)));
  }
  return contentR;
}

/**
 * 节点尺寸缩放：节点越多、节点越小，保证全部节点能塞进圆盘。
 * 主题胶囊保持可读不缩放，只按「圆盘容量 - 主题真实占地」算会话节点的缩放。
 * 返回 1 表示无需缩小；节点极多时趋近 0.12 下限。
 */
export function computeNodeScale(
  nodes: readonly FootprintNode[],
  diskRadius: number
): number {
  if (!(diskRadius > 0)) return 1;
  const capacity = Math.PI * diskRadius * diskRadius * DISK_PACKING;
  let topicFoot = 0;
  let sessionFoot = 0;
  for (const node of nodes) {
    if (node.type === 'topic') topicFoot += nodeFootprint(node);
    else sessionFoot += nodeFootprint(node);
  }
  const remaining = Math.max(0, capacity - topicFoot);
  if (sessionFoot <= remaining || sessionFoot <= 0) return 1;
  return Math.max(0.12, Math.sqrt(remaining / sessionFoot));
}

/** 拖动跟随权重：1/(1+(d/λ)²)，λ = max(80, R*0.62)；d=0 时 1，越远越小但不为 0 */
export function dragFollowWeight(distance: number, diskRadius: number): number {
  const lambda = Math.max(80, diskRadius * DRAG_FOLLOW_RATIO);
  const t = distance / lambda;
  return 1 / (1 + t * t);
}

/**
 * 拖动跟随（就地位移）：被拖节点移动 (dx,dy) 时，其余节点按到被拖节点的距离
 * 衰减地同步位移 —— 近处几乎跟着走，远处只轻轻让一点，像拉一张弹性膜。
 * 纯位移不带速度，松开后由向心引力 + 软边界把整盘吸回圆形。
 */
export function applyDragFollow(
  nodes: readonly LayoutNode[],
  draggedId: string,
  dx: number,
  dy: number,
  diskRadius: number
): void {
  if (dx === 0 && dy === 0) return;
  const dragged = nodes.find(node => node.id === draggedId);
  if (!dragged) return;
  for (const node of nodes) {
    if (node.id === draggedId || node.pinned) continue;
    const distance = Math.hypot(node.x - dragged.x, node.y - dragged.y);
    const weight = dragFollowWeight(distance, diskRadius);
    if (weight < 0.01) continue;
    node.x += dx * weight;
    node.y += dy * weight;
  }
}

export interface StepForceOptions {
  /** 圆盘半径（世界坐标）；缺省按节点碰撞半径自动估算 */
  diskRadius?: number;
  /** 当前被指针抓住的节点：位置由调用方控制，不参与受力位移（仍对邻居施力） */
  heldId?: string | null;
  /**
   * 节点尺寸缩放（节点越多越小，见 computeNodeScale）；默认 1。
   * 斥力按 s³、碰撞留白/连线长度/速度上限按 s 一起缩放，保证密铺时力平衡一致。
   */
  nodeScale?: number;
}

/* ══════════════ 力导向模拟 ══════════════ */

/**
 * 一步力模拟（就地更新节点位置/速度）：
 *   - 节点两两斥力（<560px）+ 碰撞推开（会话按圆、主题胶囊按矩形半宽/半高）；
 *   - 连线弹簧；
 *   - 向心引力（不随 nodeScale 缩小，保证小节点也能被吸回圆盘）；
 *   - 圆盘软边界：超出 R - 节点半宽后按超出量线性+二次拉回（像细胞膜，松手后被吸回圆盘）；
 *   - 速度阻尼 0.86、上限随 nodeScale 缩放；pinned 或 held 节点不动。
 */
export function stepForce(
  nodes: readonly LayoutNode[],
  links: readonly LayoutLink[],
  alpha: number,
  params: LayoutParams = DEFAULT_LAYOUT_PARAMS,
  options: StepForceOptions = {}
): void {
  if (nodes.length === 0) return;
  const diskRadius = options.diskRadius ?? computeDiskRadius(nodes);
  const heldId = options.heldId ?? null;
  const scale = clamp(options.nodeScale ?? 1, 0.05, 1);
  const repelScale = scale * scale * scale;
  const gravityScale = clamp(params.gravity ?? 1, 0.1, 4);
  const boundaryScale = clamp(params.boundaryK ?? 1, 0.1, 5);
  const gap = NODE_GAP * scale;
  // 性能：半宽半高每步预计算一次（内层双重循环 O(n²) 不再每对分配对象），
  // 长度计算用 Math.sqrt 代替 Math.hypot（避免 25 万次/步的 hypot 开销），公式语义不变。
  const count = nodes.length;
  const hws = new Float64Array(count);
  const hhs = new Float64Array(count);
  for (let i = 0; i < count; i += 1) {
    const node = nodes[i]!;
    if (node.w !== undefined && node.h !== undefined) {
      hws[i] = node.w / 2;
      hhs[i] = node.h / 2;
    } else {
      const c = Math.max(8, node.cr);
      hws[i] = c;
      hhs[i] = c;
    }
    node.fx = 0;
    node.fy = 0;
  }
  const repelK = params.repel * 24 * repelScale;
  for (let i = 0; i < count; i += 1) {
    const a = nodes[i]!;
    const eaHw = hws[i]!;
    const eaHh = hhs[i]!;
    for (let j = i + 1; j < count; j += 1) {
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
      let fx = 0;
      let fy = 0;
      if (d < 560) {
        const rf = repelK / d2;
        fx += (dx / d) * rf;
        fy += (dy / d) * rf;
      }
      // 碰撞：椭圆/矩形归一化距离 q < 1 即重叠，沿归一化梯度推开
      const sx = eaHw + hws[j]! + gap;
      const sy = eaHh + hhs[j]! + gap;
      const qx = dx / sx;
      const qy = dy / sy;
      const q2 = qx * qx + qy * qy;
      if (q2 < 1) {
        const q = Math.sqrt(q2);
        let gx = dx / (sx * sx);
        let gy = dy / (sy * sy);
        const gl = Math.sqrt(gx * gx + gy * gy) || 1;
        gx /= gl;
        gy /= gl;
        const push = (1 - q) * Math.min(sx, sy) * 0.1;
        fx += gx * push;
        fy += gy * push;
      }
      a.fx -= fx;
      a.fy -= fy;
      b.fx += fx;
      b.fy += fy;
    }
  }
  for (const link of links) {
    const a = link.a;
    const b = link.b;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.sqrt(dx * dx + dy * dy) || 0.01;
    const force = (d - link.dist * scale) * link.strength;
    const ux = dx / d;
    const uy = dy / d;
    a.fx += ux * force;
    a.fy += uy * force;
    b.fx -= ux * force;
    b.fy -= uy * force;
  }
  for (let i = 0; i < count; i += 1) {
    const node = nodes[i]!;
    if (node.pinned || node.id === heldId) continue;
    const gravity =
      (node.type === 'topic' ? DISK_GRAVITY_TOPIC : DISK_GRAVITY_SESSION) * gravityScale;
    node.fx -= node.x * gravity;
    node.fy -= node.y * gravity;
    // 软边界：细胞膜式回弹，超出 R - 节点半宽越多拉得越紧
    const hw = hws[i]!;
    const hh = hhs[i]!;
    const dist = Math.sqrt(node.x * node.x + node.y * node.y);
    const limit = Math.max(0, diskRadius - Math.max(hw, hh));
    if (dist > limit && dist > 0.001) {
      const overshoot = dist - limit;
      const pull =
        overshoot * DISK_BOUNDARY_K * boundaryScale +
        overshoot * overshoot * 0.0006 * boundaryScale;
      node.fx -= (node.x / dist) * pull;
      node.fy -= (node.y / dist) * pull;
    }
  }
  const maxSpeed = Math.max(6, 20 * scale);
  for (const node of nodes) {
    if (node.pinned || node.id === heldId) {
      node.vx = 0;
      node.vy = 0;
      continue;
    }
    node.vx = (node.vx + node.fx * alpha) * 0.86;
    node.vy = (node.vy + node.fy * alpha) * 0.86;
    const speed = Math.sqrt(node.vx * node.vx + node.vy * node.vy);
    if (speed > maxSpeed) {
      node.vx *= maxSpeed / speed;
      node.vy *= maxSpeed / speed;
    }
    node.x += node.vx;
    node.y += node.vy;
  }
}

/** alpha 衰减；低于 0.004 归零（模拟停止）。decay 可调（松手回吸更快）。 */
export function nextAlpha(alpha: number, decay = 0.975): number {
  const next = alpha * decay;
  return next < 0.004 ? 0 : next;
}

/** 一步到位跑完模拟（reduce-motion / 参数调整后同步收敛），返回执行步数。 */
export function settleLayout(
  nodes: readonly LayoutNode[],
  links: readonly LayoutLink[],
  params: LayoutParams = DEFAULT_LAYOUT_PARAMS,
  maxSteps = 260,
  options: StepForceOptions = {}
): number {
  let alpha = 1;
  let steps = 0;
  while (alpha > 0 && steps < maxSteps) {
    stepForce(nodes, links, alpha, params, options);
    alpha = nextAlpha(alpha);
    steps += 1;
  }
  return steps;
}

/* ══════════════ 静置漂浮 / 新节点入场 ══════════════ */

/** 静置时节点像水中树叶一样缓慢漂浮的振幅（世界坐标 px） */
export const AMBIENT_AMP = 2.0;
/** 漂浮角速度（弧度/秒，周期约 11 秒） */
export const AMBIENT_SPEED = 0.55;
/** 新节点入场动画时长（毫秒） */
export const APPEAR_DURATION_MS = 480;

/** 静置漂浮偏移：按节点相位错开，双轴异频，像水里的叶子 */
export function ambientOffset(phase: number, time: number, amplitude = AMBIENT_AMP): LayoutPoint {
  return {
    x: Math.sin(time * AMBIENT_SPEED + phase) * amplitude,
    y: Math.cos(time * AMBIENT_SPEED * 0.83 + phase * 1.6) * amplitude * 0.85,
  };
}

/** 新节点入场缩放（easeOutBack：0→1，中途轻微过冲，有「冒出来」的弹性） */
export function appearScale(progress: number): number {
  const t = clamp(progress, 0, 1);
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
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
      // 节点越多节点越小：命中热区保底 9px（世界坐标），否则密铺后点不中
      const reach = Math.max(node.r + 5, 9);
      if (Math.hypot(wx - node.x, wy - node.y) <= reach) return node;
    }
  }
  return null;
}
