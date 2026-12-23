/**
 * 模型通道「预设供应商」契约闸门（2026-12-23）。
 *
 * ## 为什么需要这条闸门
 *
 * 预设数据（shared/model-channel-presets.ts）是「选一家 → 回填 base_url /
 * 协议 / 默认名称」的唯一真源，涉及两类「不报错但结果错」的风险：
 *   1. 塞进未核实 / 过时地址：用户照着官方填 Key 却连不上，界面无任何提示；
 *   2. 给单地址预设配多个协议：探测对同一 base_url 逐协议发请求，必然有一路失败。
 * 另外历史上「猜模型 ID」造成过真实故障，故预设不得内含硬编码模型名 ——
 * 模型一律走「获取模型」从 {base}/models 动态拉取 + 手动输入兜底。
 *
 * ## 期望值来源（不与被测对象同源）
 *
 *   · 手写清单 VERIFIED：本脚本写死「已核实官方地址 + 协议」的期望值；
 *   · 源码派生：解析 shared/model-channel-presets.ts 的 CHANNEL_PRESETS，
 *     并与 shared/model-channel.ts 的合法协议集合、i18n 中英文文案互校。
 * 任何一份失效（漏加文案、改坏地址、塞多协议、偷塞模型名）都会判红。
 *
 * 运行：node scripts/verify-model-channel-presets.mjs（纯静态，不需 build）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const stripComments = s =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const failures = [];
const checks = { total: 0 };
function ok(cond, label, detail) {
  checks.total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

/** 手写契约：官方文档已核实的「key / labelKey / baseUrl / protocols」。 */
const VERIFIED = [
  ['sensenova', 'settings.channel.preset.sensenova', 'https://token.sensenova.cn/v1', ['chat']],
  ['deepseek', 'settings.channel.preset.deepseek', 'https://api.deepseek.com', ['chat']],
  ['zhipu', 'settings.channel.preset.zhipu', 'https://open.bigmodel.cn/api/paas/v4', ['chat']],
  ['dashscope', 'settings.channel.preset.dashscope', 'https://dashscope.aliyuncs.com/compatible-mode/v1', ['chat']],
  ['moonshot', 'settings.channel.preset.moonshot', 'https://api.moonshot.cn/v1', ['chat']],
  ['volcengine', 'settings.channel.preset.volcengine', 'https://ark.cn-beijing.volces.com/api/v3', ['chat']],
  ['openrouter', 'settings.channel.preset.openrouter', 'https://openrouter.ai/api/v1', ['chat']],
];

const presetsSrc = stripComments(read('shared/model-channel-presets.ts'));
const protocolSrc = stripComments(read('shared/model-channel.ts'));
const uiSrc = stripComments(read('src/components/ModelChannelSettings.tsx'));
const zhSrc = read('src/i18n/zh.ts');
const enSrc = read('src/i18n/en.ts');

function parsePresets() {
  const start = presetsSrc.indexOf('export const CHANNEL_PRESETS');
  if (start < 0) return [];
  const end = presetsSrc.indexOf('];', start);
  const block = presetsSrc.slice(start, end < 0 ? undefined : end);
  const rows = [];
  const re = /\{\s*key:\s*'([^']+)',\s*labelKey:\s*'([^']+)',\s*baseUrl:\s*'([^']+)',\s*protocols:\s*\[([^\]]*)\]/g;
  let m;
  while ((m = re.exec(block))) {
    rows.push({
      key: m[1],
      labelKey: m[2],
      baseUrl: m[3],
      protocols: [...m[4].matchAll(/'([^']+)'/g)].map(x => x[1]),
    });
  }
  return rows;
}

function parseI18n(src) {
  const map = {};
  for (const m of src.matchAll(/^\s*'([^']+)'\s*:\s*'([^']*)'/gm)) map[m[1]] = m[2];
  return map;
}

const actual = parsePresets();
const zh = parseI18n(zhSrc);
const en = parseI18n(enSrc);
const protoBlock = protocolSrc.slice(
  protocolSrc.indexOf('export const CHANNEL_PROTOCOLS'),
  protocolSrc.indexOf('];', protocolSrc.indexOf('export const CHANNEL_PROTOCOLS'))
);
const validProtocols = [...protoBlock.matchAll(/'([^']+)'/g)].map(m => m[1]);

console.log('[A] 已核实清单 vs 源码预设');
ok(actual.length === VERIFIED.length, '预设数量与已核实清单一致', `源码=${actual.length} / 清单=${VERIFIED.length}`);
for (const [key, labelKey, baseUrl, protocols] of VERIFIED) {
  const got = actual.find(p => p.key === key);
  ok(
    !!got && got.labelKey === labelKey && got.baseUrl === baseUrl && got.protocols.join() === protocols.join(),
    `预设 ${key} 地址与协议匹配已核实值`,
    got ? `${got.baseUrl} · [${got.protocols.join(',')}]` : '缺失'
  );
}
const unknown = actual.filter(p => !VERIFIED.some(v => v[0] === p.key));
ok(unknown.length === 0, '无未核实/多余预设', unknown.map(p => p.key).join(', ') || '无');

console.log('\n[B] 单地址单协议 & 无硬编码模型名');
const ENDPOINT = /\/(?:chat\/completions|messages|responses|completions|models)(?:\/|$)/i;
for (const p of actual) {
  ok(
    p.baseUrl.startsWith('https://') && !ENDPOINT.test(p.baseUrl),
    `${p.key} 地址为 https 且停在版本层`,
    p.baseUrl
  );
  ok(
    p.protocols.length > 0 && p.protocols.every(x => validProtocols.includes(x)),
    `${p.key} 协议合法且为单协议（避免同址多协议探测失败）`,
    `[${p.protocols.join(',')}]`
  );
}
const blockStart = presetsSrc.indexOf('export const CHANNEL_PRESETS');
const blockEnd = presetsSrc.indexOf('];', blockStart);
const presetBlock = presetsSrc.slice(blockStart, blockEnd);
ok(!/\bmodels?\s*:/.test(presetBlock), '预设中不含硬编码模型清单（走 /models 动态拉取 + 手动兜底）');

console.log('\n[C] 中英文文案齐全');
for (const [, labelKey] of VERIFIED) {
  ok(
    typeof zh[labelKey] === 'string' && zh[labelKey].trim().length > 0 &&
      typeof en[labelKey] === 'string' && en[labelKey].trim().length > 0,
    `${labelKey} 中英文均有非空文案`,
    `zh=${zh[labelKey] ?? '缺失'} / en=${en[labelKey] ?? '缺失'}`
  );
}

console.log('\n[D] 界面完全数据驱动');
ok(/import\s*\{[^}]*\bCHANNEL_PRESETS\b[^}]*\}\s*from\s*['"][^'"]*shared\/model-channel-presets['"]/.test(uiSrc),
  'ModelChannelSettings 从 shared 引入 CHANNEL_PRESETS');
ok(!/\bconst\s+PRESETS\b/.test(uiSrc), '界面不再内嵌本地 PRESETS 副本（避免双源分叉）');
ok(/CHANNEL_PRESETS\.map/.test(uiSrc) && /CHANNEL_PRESETS\.find/.test(uiSrc),
  '下拉选项与选中回填都走同一份 CHANNEL_PRESETS');

console.log(`\n模型通道预设契约：${checks.total - failures.length}/${checks.total} 通过`);
if (failures.length) {
  console.log('失败项：');
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
