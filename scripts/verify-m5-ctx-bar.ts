/**
 * M5-3：会话头部下沿的上下文占用条。
 *
 * ## 这个闸门守什么
 *
 * 1. **不占高度**：头部 52px 是硬约束（群设置面板、群成员栏的栏头都按它对齐）。
 *    条必须走 `bottomBar` 槽位的绝对定位，不能是 header 里的普通子元素 ——
 *    后者会把三处栏头一起顶歪，而且这种错在单页截图里看不出来。
 * 2. **没有分母就不画**：`percent` 缺失（模型没声明窗口上限）时整条不渲染。
 *    一条永远 0% 的条看起来像「上下文是空的」，比不显示更糟。
 * 3. **同源**：头部与气泡元信息行必须走同一套 `messageBlocks → lastContextUsage`。
 *    两处各算一遍的后果是同一轮在头顶写 3%、在气泡里写 4%。
 *
 * ## 反向探针
 *
 * 把 ChatHeader 里 `typeof contextUsage.percent === 'number'` 改成 `true`，
 * 「无分母不画」那条必须变红。
 *
 * 运行：npx tsx scripts/verify-m5-ctx-bar.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAppSources } from './lib/app-source.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures: string[] = [];
let total = 0;

function ok(cond: boolean, label: string, detail?: string) {
  total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const panel = read('src/components/PanelHeader.tsx');
const header = read('src/components/ChatHeader.tsx');
  // 批次 3.2 起 App 逻辑在 src/hooks/useAppState.ts、头部读数在 utils/contextUsage.ts
  // —— 统一读应用根层全域视图（helpers 见 scripts/lib/app-source.mjs）。
  const app = readAppSources(ROOT);
const messages = read('src/components/ChatMessages.tsx');
const css = read('src/index.css');
const blocks = read('src/utils/messageBlocks.ts');

// ---- 1. 槽位：绝对定位、不占高度 ----
ok(/bottomBar\?: ReactNode/.test(panel), '[1] PanelHeader 提供 bottomBar 槽位');
ok(
  /absolute inset-x-0 bottom-0/.test(panel),
  '[2] bottomBar 是绝对定位贴底沿（不参与 flex 高度）',
);
ok(/pointer-events-none/.test(panel), '[3] 槽位不吃鼠标事件（读数是读数，不是控件）');
ok(
  /bottomBar \? 'relative'/.test(panel),
  '[4] 传了 bottomBar 才补 relative（不改变其它调用方的定位上下文）',
);

// ---- 2. 头部：没有分母不画 ----
ok(/data-chat-ctx-bar/.test(header), '[5] ChatHeader 渲染上下文条');
ok(
  /typeof contextUsage\.percent === 'number'/.test(header),
  '[6] 只有拿到分母（percent 是数字）才渲染',
);
ok(/contextUsage\?: ContextUsageView \| null/.test(header), '[7] contextUsage 是可选入参（缺省不画）');

// ---- 3. 同源 ----
ok(
  /messageBlocks\(m\)/.test(app) && /lastContextUsage\(/.test(app),
  '[8] App 的头部读数走 messageBlocks → lastContextUsage',
);
ok(
  /export function messageBlocks/.test(blocks),
  '[9] messageBlocks 是独立单一实现',
);
ok(
  !/legacyToBlocks\(\{/.test(messages),
  '[10] ChatMessages 不再自己抄一份块转换（否则两处必然漂移）',
);
ok(/from '\.\.\/utils\/messageBlocks'/.test(messages), '[11] ChatMessages 复用同一实现');

// ---- 4. 样式：三档取令牌，不写死颜色 ----
ok(/\.tc-ctx-bar\s*\{/.test(css), '[12] .tc-ctx-bar 样式存在');
ok(/height:\s*3px/.test(css), '[13] 高度与 .tc-ctx-meter 同档（3px）');
for (const lvl of ['warning', 'danger']) {
  ok(
    new RegExp(`\\.tc-ctx-bar\\[data-ctx-level='${lvl}'\\]\\s*>\\s*i`).test(css),
    `[14-${lvl}] ${lvl} 档有独立颜色`,
  );
}
const barBlock = css.slice(css.indexOf('.tc-ctx-bar'));
const barRules = barBlock.slice(0, 900);
ok(
  !/#[0-9a-fA-F]{3,8}\b/.test(barRules),
  '[15] 上下文条样式里没有写死 hex 色值（必须走令牌）',
  '发现硬编码颜色',
);

// ---- 5. 反向探针：把「有分母才画」改成恒真 ----
const mutated = header.replace(
  /typeof contextUsage\.percent === 'number'/,
  'true',
);
ok(mutated !== header, '[16] 反向探针：变异确实改到了源码', '正则没匹配上，探针无效');
ok(
  !/typeof contextUsage\.percent === 'number'/.test(mutated),
  '[17] 反向探针：改成恒真后 [6] 会变红（证明断言真的会失败）',
);

console.log(`\n${'='.repeat(60)}`);
if (failures.length) {
  console.log(`✗ ${failures.length}/${total} 条失败：`);
  for (const f of failures) console.log(`  · ${f}`);
  process.exitCode = 1;
} else {
  console.log(`✓ ${total}/${total} 全部通过（含反向探针）`);
}
