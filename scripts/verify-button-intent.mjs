/**
 * 按钮选档闸门（2026-12-23）：实心（primary）只给终态主提交，添加/新建入口一律描边（secondary）。
 *
 * ## 背景
 *
 * 几何、颜色早已全局统一到 `.tc-btn-brand` / `.tc-btn-secondary` 两个令牌，但
 * 「这个按钮选实心还是描边」此前没有闸门，全靠人自觉；而 `TcButton` 的 `intent`
 * 默认是 `secondary`，漏写会**静默降级成描边**。于是同一种动作在不同页面落进
 * 不同档：模型通道的「+ 添加通道」实心、「+ 添加工具 Key」描边；记忆页 3 处、
 * 模型路由 1 处、远程审批 1 处「保存」漏写 intent 变成描边。
 *
 * ## 期望值来源（不与被测对象同源）
 *
 * 两份独立来源互校：
 *   · 手写契约清单 CONTRACT：本轮 8 个关键按钮的**期望档位**，人写死、代表「应当怎样」；
 *   · 源码派生：扫全站 `<TcButton>`，按 i18n 中文文案的语义规则判定期望档位，
 *     再与源码实际 `intent` 比对。
 * 任何一份单独失效（按钮被删、规则空转、文案改名）都不会让整条闸门静默全绿。
 *
 * ## 语义规则（SAVE 与 ADD 互斥，SAVE 优先）
 *
 *   · SAVE（终态提交：保存/提交/确认/启用/下载/重启/去登录…）→ 期望 primary
 *     排除否定/非提交词（取消/关闭/删除/测试/检测/复制…），避免「确认删除」等误收；
 *   · ADD（添加/新建/创建，或带 <Plus> 图标）→ 期望 secondary
 *     若文案同时含 SAVE 词（如三元「保存修改|新建自定义助手」），按终态提交算 primary。
 *   · 豁免：intent=danger/text/default、variant=dashed、size=small、关闭 X（data-dialog-close）
 *     —— 这些是有意的层级/语义区分，不纳入实心/描边二选一。
 *
 * 运行：node scripts/verify-button-intent.mjs（纯静态，不需 build）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');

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

function walk(dir) {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out = out.concat(walk(p));
    else if (e.name.endsWith('.tsx')) out.push(p);
  }
  return out;
}

// 中文文案表：从 zh.ts 读，不硬编码文案，避免文案微调就假红/假绿
const zhSrc = fs.readFileSync(path.join(SRC, 'i18n/zh.ts'), 'utf8');
const zhMap = {};
for (const m of zhSrc.matchAll(/^\s*'([^']+)'\s*:\s*'([^']*)'/gm)) zhMap[m[1]] = m[2];

function parseButtons() {
  const rows = [];
  for (const abs of walk(SRC)) {
    const f = path.relative(ROOT, abs).replace(/\\/g, '/');
    const s = fs.readFileSync(abs, 'utf8');
    const re = /<TcButton\b([\s\S]*?)>([\s\S]*?)<\/TcButton>/g;
    let m;
    while ((m = re.exec(s))) {
      const attrs = m[1];
      const inner = m[2];
      const line = s.slice(0, m.index).split('\n').length;
      const intent = (attrs.match(/intent="([^"]+)"/) || [])[1] || 'secondary';
      const variant = (attrs.match(/variant="([^"]+)"/) || [])[1] || '';
      const size = (attrs.match(/size="([^"]+)"/) || [])[1] || '';
      const plus = /<Plus\b/.test(attrs);
      const tkeys = [...inner.matchAll(/t\(\s*'([^']+)'/g)].map(x => x[1]);
      const labels = tkeys.map(k => zhMap[k] || k);
      const dataAttr = (attrs.match(/data-[a-z0-9-]+/g) || []).join(',');
      const close = /data-dialog-close/.test(attrs);
      rows.push({ f, line, intent, variant, size, plus, tkeys, labels, dataAttr, close });
    }
  }
  return rows;
}

const SAVE = /保存|提交|确认|启用|停用|确定|开始执行|立即|执行|下载|重启|去登录|登录并|发起|运行/;
const ADD = /添加|新建|创建|新增/;
const NEG_SAVE = /取消|关闭|删除|丢弃|测试|检测|重探|刷新|重试|退出|检查|试用|复制|验证是否/;

/** 返回期望档位；null = 豁免（不纳入实心/描边二选一） */
function expectedIntent(r) {
  if (r.intent === 'danger' || r.intent === 'text' || r.intent === 'default') return null;
  if (r.variant === 'dashed' || r.size === 'small' || r.close) return null;
  const txt = r.labels.join('|');
  if (SAVE.test(txt) && !NEG_SAVE.test(txt)) return 'primary';
  if ((ADD.test(txt) || r.plus) && !SAVE.test(txt)) return 'secondary';
  return null;
}

const buttons = parseButtons();

// ============= [A] 静态契约：本轮关键按钮的期望档位（手写，不与源码同源）=============
console.log('\n[A] 手写契约：关键按钮选档');
const CONTRACT = [
  { file: 'src/components/ModelChannelSettings.tsx', tkey: 'settings.channel.add', expect: 'secondary', why: '添加通道（入口）' },
  { file: 'src/components/ModelChannelSettings.tsx', tkey: 'settings.channel.toolAdd', expect: 'secondary', why: '添加工具 Key（入口，与添加通道同档）' },
  { file: 'src/components/MemoryPanel.tsx', tkey: 'settings.memory.save', expect: 'primary', why: '保存用户画像（终态提交）' },
  { file: 'src/components/MemoryPanel.tsx', tkey: 'settings.memory.saveSkill', expect: 'primary', why: '保存技能（终态提交）' },
  { file: 'src/components/ModelRouteSettings.tsx', tkey: 'settings.modelRoute.save', expect: 'primary', why: '保存模型路由（终态提交）' },
  { file: 'src/components/SettingsPage.tsx', tkey: 'settings.remote.disable', expect: 'primary', why: '远程审批启用/停用（终态提交）' },
];
for (const c of CONTRACT) {
  const hits = buttons.filter(b => b.f === c.file && b.tkeys.includes(c.tkey));
  ok(hits.length > 0, `契约按钮存在：${c.why}（${path.basename(c.file)} / ${c.tkey}）`, `找到 ${hits.length} 处`);
  ok(
    hits.every(b => b.intent === c.expect),
    `契约档位正确：${c.why} = ${c.expect}`,
    hits.map(b => `${b.f}:${b.line} intent=${b.intent}`).join(' | ')
  );
}

// 记忆页「保存到本项目/保存到全局」用三元 key，单独钉
const memCore = buttons.filter(b => b.f === 'src/components/MemoryPanel.tsx' && /settings\.memory\.saveProject|settings\.memory\.saveGlobal/.test(b.tkeys.join(',')));
ok(memCore.length === 1 && memCore[0].intent === 'primary', '契约档位正确：保存核心记忆 = primary', memCore.map(b => `${b.f}:${b.line} intent=${b.intent}`).join(' | '));

// ============= [B] 全站语义规则：确定性违规判红 =============
console.log('\n[B] 全站语义规则：终态提交实心 / 添加入口描边');
const checked = buttons.map(b => ({ ...b, expect: expectedIntent(b) })).filter(b => b.expect);
const saveChecked = checked.filter(b => b.expect === 'primary');
const addChecked = checked.filter(b => b.expect === 'secondary');
const violations = checked.filter(b => b.intent !== b.expect);
ok(saveChecked.length >= 15, `SAVE 分支受检样本足够（${saveChecked.length} 个，防规则空转）`);
ok(addChecked.length >= 10, `ADD 分支受检样本足够（${addChecked.length} 个，防规则空转）`);
ok(
  violations.length === 0,
  '全站按钮选档无违规（SAVE 实心 / ADD 描边）',
  violations.map(b => `${b.f}:${b.line} 实际=${b.intent} 期望=${b.expect} [${b.labels.join('|')}]`).join(' | ')
);

// ============= [C] 关键不变式 =============
console.log('\n[C] 不变式');
const chAdd = buttons.find(b => b.f === 'src/components/ModelChannelSettings.tsx' && b.tkeys.includes('settings.channel.add'));
const toolAdd = buttons.find(b => b.f === 'src/components/ModelChannelSettings.tsx' && b.tkeys.includes('settings.channel.toolAdd'));
ok(!!chAdd && !!toolAdd && chAdd.intent === toolAdd.intent, '「添加通道」与「添加工具 Key」选档一致（同为描边）', `添加通道=${chAdd?.intent} / 添加工具 Key=${toolAdd?.intent}`);

// ============= [D] 规则在册（载体是本脚本，不依赖私有文档）=============
// docs/DESIGN-SYSTEM.md 属内部机密、不推送 GitHub，故闸门不能硬读它，否则远端
// 跑 verify:ui 会红。选档规则的权威载体随本脚本一起推送（见文件头注释）。
console.log('\n[D] 选档规则在册');
const selfSrc = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
ok(
  /终态主提交/.test(selfSrc) && /添加\/新建入口/.test(selfSrc) && /SAVE 优先/.test(selfSrc),
  '脚本头记载「终态主提交实心 / 添加新建入口描边」规则（不依赖私有文档）'
);

console.log(`\n按钮选档一致性：${checks.total - failures.length}/${checks.total} 通过`);
if (failures.length) {
  console.log('失败项：');
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
