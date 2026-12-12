/**
 * M5-4：群聊成员栏「移出」按钮的禁用态必须可见、且提示有载体。
 *
 * ## 这个闸门守什么
 *
 * 改前的写法是 `disabled:opacity-0`：只剩一位成员时整颗按钮消失，
 * `title="至少保留一位成员"` 挂在一个看不见的东西上 —— 等于没提示。
 * 用户看到的是「这一行没有任何操作」，而不是「不能移出，因为只剩一个」。
 *
 * 所以这里同时钉四件事：
 *   1. 禁用态**可见**（`disabled:opacity-30`，不是 `opacity-0`）
 *   2. 提示有**载体**（`<Tooltip` 包在外面那层 span 上；disabled 元素
 *      不派发鼠标事件，Tooltip 直接包 button 永远不触发）
 *   3. 文案走 i18n（`groupSettings.lastMember` / `groupSettings.removeMember`），
 *      组件里不再出现硬编码中文
 *   4. 留一个稳定锚点 `data-remove-disabled` 给 UI 闸门
 *
 * ## 反向探针
 *
 * 脚本末尾把源码里的 `disabled:opacity-30` 换回 `disabled:opacity-0`，
 * 判定必须由 true 变 false。否则「断言写错但源码刚好对」这种假绿会漏过去。
 *
 * 运行：npx tsx scripts/verify-m5-group-member-remove.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures: string[] = [];
let total = 0;

function ok(cond: boolean, label: string, detail?: string) {
  total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

const COMPONENT = path.join(ROOT, 'src/components/GroupMemberPanel.tsx');
const src = fs.readFileSync(COMPONENT, 'utf8');

/**
 * 取「移出」那一整块：从注释 `{/* 移出。` 开始，到 `</Tooltip>` 结束。
 *
 * 不用「锚点前后固定窗口」——注释块本身就有二十多行，窗口开小了会把
 * `<Tooltip>` 切掉，闸门就变成在测自己的窗口大小（本轮实测：1400 字符
 * 不够，直接误报「没有 Tooltip 载体」）。
 */
function blockOf(text: string): string {
  const idx = text.indexOf('data-remove-member');
  if (idx < 0) return '';
  const start = text.lastIndexOf('{/* 移出', idx);
  const end = text.indexOf('</Tooltip>', idx);
  if (start >= 0 && end > idx) return text.slice(start, end + '</Tooltip>'.length);
  return text.slice(Math.max(0, idx - 2200), idx + 600);
}

interface Verdict {
  block: string;
  visibleDisabled: boolean;
  noInvisibleDisabled: boolean;
  tooltipWrapper: boolean;
  i18nKeys: boolean;
  noHardcodedZh: boolean;
  anchor: boolean;
}

/** 剥掉 JSX 注释：注释里会原样引用旧写法（`disabled:opacity-0`），
 *  不剥就会把「解释为什么改」当成「还没改」—— 本轮实测踩到，[3] 假红。 */
function stripJsxComments(s: string): string {
  return s.replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
}

function judge(text: string): Verdict {
  const raw = blockOf(text);
  // 判定只看真正会被渲染的属性值，不看注释
  const block = stripJsxComments(raw);
  const classNames = [...block.matchAll(/className="([^"]*)"/g)]
    .map(m => m[1])
    .join(' ');
  return {
    block: raw,
    visibleDisabled: /disabled:opacity-30/.test(classNames),
    noInvisibleDisabled: !/disabled:opacity-0(?!\d)/.test(classNames),
    tooltipWrapper: /<Tooltip/.test(block) && /<\/Tooltip>/.test(block),
    i18nKeys:
      /groupSettings\.lastMember/.test(block) && /groupSettings\.removeMember/.test(block),
    noHardcodedZh: !/至少保留一位成员|移出群聊/.test(block),
    anchor: /data-remove-disabled/.test(block),
  };
}

const v = judge(src);

ok(v.block.length > 0, '[1] 找得到移出按钮（data-remove-member）', '锚点丢了？');
ok(v.visibleDisabled, '[2] 禁用态可见（disabled:opacity-30）');
ok(v.noInvisibleDisabled, '[3] 不再用 disabled:opacity-0 让按钮整颗隐形');
ok(v.tooltipWrapper, '[4] 提示有载体（Tooltip 包在 button 外层）');
ok(v.i18nKeys, '[5] 文案走 i18n 键（lastMember / removeMember）');
ok(v.noHardcodedZh, '[6] 组件内无硬编码中文提示');
ok(v.anchor, '[7] 留有 data-remove-disabled 锚点');

// ---- 文案必须中英双份且非空 ----
for (const [lang, file] of [
  ['zh', 'src/i18n/zh.ts'],
  ['en', 'src/i18n/en.ts'],
] as const) {
  const dict = fs.readFileSync(path.join(ROOT, file), 'utf8');
  ok(
    /'groupSettings\.lastMember':\s*'[^']+'/.test(dict),
    `[8-${lang}] groupSettings.lastMember 有文案`,
  );
  ok(
    /'groupSettings\.removeMember':\s*'[^']+'/.test(dict),
    `[8-${lang}] groupSettings.removeMember 有文案`,
  );
}

// ---- 反向探针：把可见禁用态改回隐形，判定必须变红 ----
const mutated = src.replace('disabled:opacity-30', 'disabled:opacity-0');
ok(mutated !== src, '[9] 反向探针：变异确实改到了源码', '字符串没匹配上，探针无效');
const mv = judge(mutated);
ok(
  mv.visibleDisabled === false && mv.noInvisibleDisabled === false,
  '[10] 反向探针：改回 opacity-0 后两条断言都变红（证明断言真的会失败）',
  `visible=${mv.visibleDisabled} noInvisible=${mv.noInvisibleDisabled}`,
);

console.log(`\n${'='.repeat(60)}`);
if (failures.length) {
  console.log(`✗ ${failures.length}/${total} 条失败：`);
  for (const f of failures) console.log(`  · ${f}`);
  process.exitCode = 1;
} else {
  console.log(`✓ ${total}/${total} 全部通过（含反向探针）`);
}
