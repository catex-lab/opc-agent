/**
 * Agent 官方 Logo 清单。
 *
 * 来源：https://asvg.app —— 每个条目的 `source` 字段记录了原始页面，
 * 便于日后核对版本或重新下载。
 *
 * 为什么用资源文件 + <img> 而不是把 path 内联进 JS：
 *   1. 这些是**彩色 logo**（如 workbuddy / codex 用渐变），
 *      内联成单条 path 并强制填充白色会丢掉品牌识别度；
 *   2. SVG 内部有 `url(#paint0_linear_...)` 这类渐变引用，若把多个 SVG
 *      内联进同一份 DOM，这些 id 会**互相冲突**，导致渲染串色。
 *      走 <img> 时每个 SVG 处于独立文档上下文，天然隔离；
 *   3. 浏览器可缓存，且支持任意 viewBox 与宽高比（object-fit 处理）。
 *
 * 商标归属各家厂商所有，此处仅用于标识对应的 Agent。
 */

import workbuddyLogo from './assets/agent-logos/workbuddy.svg';
import codexLogo from './assets/agent-logos/codex.svg';
import opencodeLogo from './assets/agent-logos/opencode.svg';
import claudeLogo from './assets/agent-logos/claude.svg';
import hermesLogo from './assets/agent-logos/hermes.svg';
import cursorLogo from './assets/agent-logos/cursor.svg';
import qoderLogo from './assets/agent-logos/qoder.svg';
import qoderCnLogo from './assets/agent-logos/qoder-cn.png';
import zcodeLogo from './assets/agent-logos/zcode.svg';
import kimicodeLogo from './assets/agent-logos/kimicode.svg';
import piLogo from './assets/agent-logos/pi.png';
import antigravityLogo from './assets/agent-logos/antigravity.png';
import deepseekHarnessLogo from './assets/agent-logos/deepseek-harness.svg';
import qwenLogo from './assets/agent-logos/qwen.svg';
import grokLogo from './assets/agent-logos/grok.svg';
import devecoLogo from './assets/agent-logos/deveco.png';
import devinLogo from './assets/agent-logos/devin.svg';
import copilotCliLogo from './assets/agent-logos/copilot-cli.svg';
import codebuddyCodeLogo from './assets/agent-logos/codebuddy-code.svg';
import mimoCodeLogo from './assets/agent-logos/mimo-code.svg';
import minimaxCodeLogo from './assets/agent-logos/minimax-code.svg';

export interface AgentLogo {
  /** Vite 解析后的资源地址 */
  src: string;
  /**
   * 底衬：
   *   'light' —— logo 本身透明或深色，需要浅色底才看得清
   *   'none'  —— logo 自带背景（圆角方块/渐变），直接铺满头像
   */
  tile: 'light' | 'none';
  /**
   * 图形的铺法：
   *   'contain' —— 居中留白，适合不规则图形
   *   'cover'   —— 铺满并裁成圆形，适合自带方形底的 logo
   */
  fit: 'contain' | 'cover';
  /** 品牌主色，用于兜底首字母色块与强调色 */
  hex: string;
  /** 原始页面，便于核对 */
  source: string;
}

/** key 与 Agent 的 id 对齐，前端按 id 直接取用 */
export const AGENT_LOGOS: Record<string, AgentLogo> = {
  workbuddy: {
    src: workbuddyLogo,
    // 自带青绿渐变圆角方块，铺满裁圆后本身就是一枚 app 图标
    tile: 'none',
    fit: 'cover',
    hex: '#0EC8A9',
    source: 'https://asvg.app/icons/workbuddy',
  },
  codex: {
    src: codexLogo,
    // 自带白色圆角方块 + 蓝紫渐变字形；放在浅色底上只剩字形，干净
    tile: 'light',
    fit: 'contain',
    hex: '#3941FF',
    source: 'https://asvg.app/icons/codex',
  },
  opencode: {
    src: opencodeLogo,
    tile: 'light',
    fit: 'contain',
    hex: '#211E1E',
    source: 'https://asvg.app/icons/opencode',
  },
  claude: {
    src: claudeLogo,
    tile: 'light',
    fit: 'contain',
    hex: '#D97757',
    source: 'https://asvg.app/icons/claude-code',
  },
  hermes: {
    src: hermesLogo,
    tile: 'light',
    fit: 'contain',
    hex: '#5F5E5A',
    source: 'https://asvg.app/icons/hermes-agent',
  },
  cursor: {
    src: cursorLogo,
    tile: 'light',
    fit: 'contain',
    hex: '#43413C',
    source: 'https://asvg.app/icons/cursor',
  },
  qoder: {
    src: qoderLogo,
    tile: 'light',
    fit: 'contain',
    hex: '#2ADB5C',
    source: 'https://asvg.app/icons/qoder',
  },
  // 2026-12-27 接入。Qoder CN 官方应用图标（412×412，浅灰圆角方底 + 黑色几何 Q，
  // 与 qoder.com / qoder.cn 两站 favicon 同一枚资源）——自带底，tile:'none' + fit:'cover'。
  'qoder-cn': {
    src: qoderCnLogo,
    tile: 'none',
    fit: 'cover',
    hex: '#0F0D0C',
    source: '用户提供：Qoder 官网应用图标（E:\\aiapp\\LOGO\\qoder-icon.png），源自 https://qoder.com/favIcon.svg 同款 https://img.alicdn.com/imgextra/i4/O1CN01QkSxiCocd3D0prc8_!!6000000008124-2-tps-412-412.png',
  },
  zcode: {
    src: zcodeLogo,
    tile: 'light',
    fit: 'contain',
    hex: '#534AB7',
    source: 'https://asvg.app/icons/zcode',
  },
  kimicode: {
    src: kimicodeLogo,
    tile: 'light',
    fit: 'contain',
    hex: '#1783FF',
    source: 'https://asvg.app/icons/kimi-code',
  },
  pi: {
    src: piLogo,
    // 单色 logomark（官方只提供 mono 版本），浅底才看得清
    tile: 'light',
    fit: 'contain',
    hex: '#3F3F46',
    source: 'https://asvg.app/icons/pi',
  },
  antigravity: {
    src: antigravityLogo,
    tile: 'light',
    fit: 'contain',
    hex: '#4285F4',
    source: 'https://asvg.app/icons/google-antigravity',
  },
  'deepseek-harness': {
    src: deepseekHarnessLogo,
    // DSH 官方 logomark（mono，fill=currentColor）：经 <img> 渲染时
    // currentColor 不继承 CSS 颜色 → 落成黑色字形，需要浅色底衬。
    tile: 'light',
    fit: 'contain',
    // 品牌色取 DSH 产品主色（与 descriptor.color 同源），用于兜底色块与强调
    hex: '#378ADD',
    source: '用户提供：DeepSeek Harness 官方 logomark-mono.svg（E:\\aiapp\\LOGO\\）',
  },
  // 2026-12-01 接入。两家都从 asvg.app 取官方 logomark，不自己画。
  qwen: {
    src: qwenLogo,
    // 紫色渐变几何标（#6336E7 → #6F69F7），自带 alpha=.84 的半透明填充；
    // 放在浅色底上才是设计意图的样子，深底会糊成一片紫。
    tile: 'light',
    fit: 'contain',
    hex: '#615CED',
    source: 'https://asvg.app/assets/svg/qwen/qwen-logomark-color.svg',
  },
  grok: {
    src: grokLogo,
    // mono logomark（fill=currentColor）：经 <img> 渲染时 currentColor 不继承
    // CSS 颜色 → 落成黑色字形，和 deepseek-harness 同一个坑，同样要浅色底衬。
    // viewBox 是 35×33 的非正方形，靠 object-fit: contain 居中留白。
    tile: 'light',
    fit: 'contain',
    hex: '#1A1A1A',
    source: 'https://asvg.app/assets/svg/grok/grok-logomark-mono.svg',
  },
  // 2026-12-13 接入 DevEco Code。**官方只提供 PNG**，没有 SVG —— 逐条查过：
  //   ① 官方仓库 gitcode.com/openharmony-sig/deveco-code 的 assets/ 只有
  //      readme/readme-screenshot.png，全仓无品牌 .svg；
  //   ② 本机 @deveco/deveco-code@0.3.1-stable 包内（含 vendor/）无图标文件；
  //   ③ 华为开发者官网该产品的图标是 DevEcocode-1784601043696.png，
  //      官方文档 docs/deveco-code-docs.html 页头内嵌的是同一枚标志（base64 PNG）。
  // 用户 2026-12-13 拍板：用官方 PNG，不自己描路径（描出来就是自造）。
  // 这枚 PNG 是 500×500 透明底、自带圆角渐变的 app 图标，与 workbuddy 同型，
  // 所以 tile:'none' + fit:'cover'（铺满裁圆，不额外加浅色底衬）。
  deveco: {
    src: devecoLogo,
    tile: 'none',
    fit: 'cover',
    // 像素主色（解码官方 PNG 取最饱和簇：#C150FF / #9460FF / #70BEFF），取中间紫
    hex: '#9460FF',
    source:
      '华为开发者官网 DevEco Code 图标 https://developer.huawei.com/allianceCmsResource/resource/HUAWEI_Developer_VUE/images/DevEcocode-1784601043696.png；同一枚标志内嵌于官方文档 gitcode.com/openharmony-sig/deveco-code 的 docs/deveco-code-docs.html（本文件取自该 500×500 透明底 PNG）',
  },
  // 2026-12-21 接入 Devin CLI。彩色 logomark（三色 #0294DE / #21C19A / #3969CA，透明底），
  // 来源 asvg.app 收录的 Devin 标志（与官方 devin.ai 一致），tile:'light' + fit:'contain'。
  devin: {
    src: devinLogo,
    tile: 'light',
    fit: 'contain',
    hex: '#3969CA',
    source: 'https://asvg.app/icons/devin',
  },
  // 2026-12-24 四家 ACP Agent 转正（键名与 descriptor.icon / Agent id 一致）。
  'copilot-cli': {
    src: copilotCliLogo,
    // 黑白/单色标（fill=black，含白色挖空细节）：经 <img> 渲染需浅色底衬才看得清
    tile: 'light',
    fit: 'contain',
    hex: '#6e40c9',
    source: '用户提供：GitHub Copilot 黑白 logomark（E:\\aiapp\\LOGO\\github-copilot-logomark-black.svg）',
  },
  'codebuddy-code': {
    src: codebuddyCodeLogo,
    tile: 'none',
    fit: 'cover',
    hex: '#1D9E75',
    source: 'CodeBuddy 官网 favicon SVG（40×40 圆角渐变方块）https://www.codebuddy.cn/',
  },
  'mimo-code': {
    src: mimoCodeLogo,
    // 黑白/单色标（fill=currentColor）：经 <img> 渲染落成黑色字形，需浅色底衬
    tile: 'light',
    fit: 'contain',
    hex: '#BA7517',
    source: '用户提供：Xiaomi MiMo 黑白 symbol（E:\\aiapp\\LOGO\\xiaomi-mimo-symbol-monochrome.svg）',
  },
  'minimax-code': {
    src: minimaxCodeLogo,
    // 黑白/单色标（fill=currentColor）：经 <img> 渲染落成黑色字形，需浅色底衬
    tile: 'light',
    fit: 'contain',
    hex: '#993556',
    source: '用户提供：MiniMax 黑白 symbol（E:\\aiapp\\LOGO\\minimax-symbol-monochrome.svg）',
  },
};

/** 按 key 取 logo；取不到返回 undefined，由调用方走首字母兜底 */
export function getAgentLogo(icon?: string): AgentLogo | undefined {
  if (!icon) return undefined;
  return AGENT_LOGOS[icon];
}

/** 无 logo 时的兜底底色，按 id 稳定取色，保证同一个 Agent 每次颜色一致 */
const FALLBACK_PALETTE = [
  '#0052D9', '#0594FA', '#834EC2', '#0E7A5F',
  '#D54941', '#E37318', '#4B5EAA', '#B23A6B',
];

export function fallbackColor(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_PALETTE[h % FALLBACK_PALETTE.length];
}
