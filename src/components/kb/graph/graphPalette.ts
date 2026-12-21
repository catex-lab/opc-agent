/**
 * 知识库关系图谱 —— 颜色令牌解析（供 Canvas 2D 使用）。
 *
 * Canvas 不认 `var(--x)` / `color-mix()`，所以这里把令牌算成具体颜色字符串。
 * 所有颜色都来自 CSS 变量（亮/暗两套由 `:root.dark` 切换），TS 里不写死色值；
 * 令牌缺失时回落到系统色 `CanvasText` / `Canvas`（浏览器原生、自动跟随主题）。
 */

import { TOPIC_COLOR_VARS } from './graphModel';

export interface RgbColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface GraphPalette {
  dark: boolean;
  /** 主文字/语义边/会话描边 */
  ink: string;
  secondary: string;
  /** 画布底色（与面板内容区同色） */
  surface: string;
  /** 卡片/胶囊/节点外环色（抬升面） */
  raised: string;
  /** 引用边与徽标（警告橙） */
  amber: string;
  /** 关系边色：主题归属（低透明绿）/ 语义相近（灰绿）/ 引用溯源（琥珀） */
  edgeTopic: string;
  edgeTopicActive: string;
  edgeSemantic: string;
  edgeSemanticActive: string;
  edgeCitation: string;
  edgeCitationActive: string;
  /** 6 档主题色 */
  topicColors: string[];
  /** 主题胶囊与选中环的投影色 */
  shadow: string;
  fontFamily: string;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** 解析 `#rgb` / `#rrggbb` / `rgb(r g b / a)` / `rgba(r, g, b, a)`；失败返回 null。 */
export function parseCssColor(input: string): RgbColor | null {
  const value = String(input ?? '').trim();
  if (!value) return null;
  if (value.startsWith('#')) {
    const hex = value.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16);
      const g = parseInt(hex[1]! + hex[1]!, 16);
      const b = parseInt(hex[2]! + hex[2]!, 16);
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) / 255 : 1;
      if ([r, g, b, a].some(part => Number.isNaN(part))) return null;
      return { r, g, b, a };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      if ([r, g, b, a].some(part => Number.isNaN(part))) return null;
      return { r, g, b, a };
    }
    return null;
  }
  const match = value.match(
    /^rgba?\(\s*([0-9.]+)[\s,]+([0-9.]+)[\s,]+([0-9.]+)(?:[\s,/]+([0-9.]+%?))?\s*\)$/i
  );
  if (!match) return null;
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  let a = 1;
  if (match[4] !== undefined) {
    a = match[4].endsWith('%') ? Number(match[4].slice(0, -1)) / 100 : Number(match[4]);
  }
  if (![r, g, b, a].every(Number.isFinite)) return null;
  return { r, g, b, a: clamp01(a) };
}

/** 给任意 CSS 颜色叠加透明度（保留原 alpha）；解析失败时原样返回。 */
export function rgba(color: string, alpha: number): string {
  const parsed = parseCssColor(color);
  if (!parsed) return color;
  const nextAlpha = clamp01(parsed.a * clamp01(alpha));
  return `rgba(${parsed.r}, ${parsed.g}, ${parsed.b}, ${nextAlpha})`;
}

/** 从根元素计算样式读令牌（暗色判断与 `:root.dark` 同源）。 */
export function readGraphPalette(root: Element = document.documentElement): GraphPalette {
  const style = getComputedStyle(root);
  const read = (name: string, fallback: string): string => {
    const value = style.getPropertyValue(name).trim();
    return value || fallback;
  };
  const ink = read('--td-text-color-primary', 'CanvasText');
  const surface = read('--tc-surface-content', 'Canvas');
  const raised = read('--tc-surface-raised', surface);
  const secondary = read('--td-text-color-secondary', ink);
  const amber = read('--td-warning-color', ink);
  // 关系边色：缺令牌时回落到已有的语义色，保证旧主题/夹具下仍可渲染。
  const edgeTopic = read('--kb-graph-edge-topic', '#4ea88f');
  const edgeTopicActive = read('--kb-graph-edge-topic-active', '#82e0c4');
  const edgeSemantic = read('--kb-graph-edge-semantic', secondary);
  const edgeSemanticActive = read('--kb-graph-edge-semantic-active', ink);
  const edgeCitation = read('--kb-graph-edge-citation', amber);
  const edgeCitationActive = read('--kb-graph-edge-citation-active', amber);
  const shadow = read('--kb-graph-shadow', 'transparent');
  const topicColors = TOPIC_COLOR_VARS.map(name => read(name, secondary));
  return {
    dark: root.classList.contains('dark'),
    ink,
    secondary,
    surface,
    raised,
    amber,
    edgeTopic,
    edgeTopicActive,
    edgeSemantic,
    edgeSemanticActive,
    edgeCitation,
    edgeCitationActive,
    topicColors,
    shadow,
    fontFamily:
      style.getPropertyValue('--kb-graph-font').trim() ||
      '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
  };
}
