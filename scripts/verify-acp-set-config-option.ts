/**
 * ACP 模型切换闸门：`session/set_config_option` 的回包校验与失败语义。
 *
 * ## 为什么单独一层
 *
 * 事故原型：Hermes 的 `session/set_model` 对**任意** modelId（包括
 * `__nonsense_model__`）都返回 ok，既不校验也不生效。如果「请求没抛错」
 * 就算成功，界面会把一个根本没换的模型显示成已切换 —— 用户下一条消息
 * 仍用旧模型，但界面告诉他换了。这就是典型的「不报错的错」。
 *
 * 本闸门钉三件事：
 *   1. `verifyAcpConfigOptionResult` 能识别**真确认**与**明确不确认**；
 *   2. 「回包没带确认信息」不可判定，不能误判成失败（DSH 现在就走这条路）；
 *   3. 前端必须等结果再改本地 state，且老服务端 404 要退回旧行为。
 *
 * ## 反向探针
 *
 * 把 `verifyAcpConfigOptionResult` 里 `if (verdict.error) throw` 删掉（或把
 * `configValueEquals` 改成恒 true），第 [1] 组的「值不符必须报错」会精确变红。
 *
 * 运行：npx tsx scripts/verify-acp-set-config-option.ts
 */
import { verifyAcpConfigOptionResult } from '../server/agents/adapters/acp.js';
import { findAcpModeConfigOption, pickAcpModeValue } from '../shared/model-route.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 静态断言剥注释，避免注释里的字面量制造假绿。 */
function stripCommentsOf(rel: string): string {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  // 必须先剥行注释：行注释正文里可能出现 `/*` 这类字面量；
  // 先剥块注释会把后面的真实代码一起吞掉。
  return src.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
}

let pass = 0;
let fail = 0;
const failures: string[] = [];

function ok(cond: boolean, label: string, detail = ''): void {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${label}`);
  } else {
    fail += 1;
    failures.push(label);
    console.log(`  ✗ ${label}${detail ? `\n      实际: ${detail}` : ''}`);
  }
}

function eq(actual: unknown, expected: unknown, label: string): void {
  ok(
    Object.is(actual, expected),
    label,
    `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`
  );
}

const CONFIG_ID = 'model';
const WANTED = '["sensenova","sensenova-6.8-flash"]';

console.log('\n[1] 回包确认：真生效才敢说成功');
{
  const confirmed = verifyAcpConfigOptionResult(
    {
      configOptions: [
        { id: CONFIG_ID, category: 'model', currentValue: WANTED, options: [] },
      ],
    },
    CONFIG_ID,
    WANTED
  );
  eq(confirmed.confirmed, true, '1-1 currentValue 相符 ⇒ 已确认');
  eq(confirmed.error, undefined, '1-2 已确认时不带错误');

  const rejected = verifyAcpConfigOptionResult(
    {
      configOptions: [
        { id: CONFIG_ID, category: 'model', currentValue: '["sensenova","other"]', options: [] },
      ],
    },
    CONFIG_ID,
    WANTED
  );
  eq(rejected.confirmed, false, '1-3 值不符 ⇒ 未确认');
  ok(
    !!rejected.error && rejected.error.includes('未被 Agent 确认'),
    '1-4 值不符必须给出明确错误（失败要回滚，不能静默）',
    rejected.error ?? '(无错误)'
  );
  ok(
    !!rejected.error && rejected.error.includes('other'),
    '1-5 错误里带上 Agent 实际回报的值（用户能自查）',
    rejected.error ?? '(无错误)'
  );
}

console.log('\n[2] 不可判定 ≠ 失败（别把 DSH 的既有能力弄坏）');
{
  const empty = verifyAcpConfigOptionResult({}, CONFIG_ID, WANTED);
  eq(empty.confirmed, false, '2-1 空回包不算已确认');
  eq(empty.error, undefined, '2-2 空回包不报错（协议没给确认信息）');

  const unrelated = verifyAcpConfigOptionResult(
    { configOptions: [{ id: 'reasoning_effort', category: 'thought_level', currentValue: 'high' }] },
    CONFIG_ID,
    WANTED
  );
  eq(unrelated.confirmed, false, '2-3 回包里没有 model 项 ⇒ 未确认');
  eq(unrelated.error, undefined, '2-4 回包配置不全不算失败');

  const noValue = verifyAcpConfigOptionResult(
    { configOptions: [{ id: CONFIG_ID, options: [] }] },
    CONFIG_ID,
    WANTED
  );
  eq(noValue.error, undefined, '2-5 该项没带 currentValue 也不判失败');
}

console.log('\n[3] 值等价：JSON 字符串 / 数组 / 对象按结构比');
{
  const arrayForm = verifyAcpConfigOptionResult(
    {
      configOptions: [
        { id: CONFIG_ID, currentValue: ['sensenova', 'sensenova-6.8-flash'] },
      ],
    },
    CONFIG_ID,
    WANTED
  );
  eq(arrayForm.confirmed, true, '3-1 JSON 字符串与数组等价（ACP 两种写法都见过）');

  const objectForm = verifyAcpConfigOptionResult(
    { configOptions: [{ id: CONFIG_ID, currentValue: { b: 2, a: 1 } }] },
    CONFIG_ID,
    JSON.stringify({ a: 1, b: 2 })
  );
  eq(objectForm.confirmed, true, '3-2 对象键序不同仍等价（不能按字符串原样比）');

  const mismatchType = verifyAcpConfigOptionResult(
    { configOptions: [{ id: CONFIG_ID, currentValue: 42 }] },
    CONFIG_ID,
    WANTED
  );
  ok(!!mismatchType.error, '3-3 数字与字符串不硬凑等价（否定式）');

  const nullInput = verifyAcpConfigOptionResult(null as never, CONFIG_ID, WANTED);
  eq(nullInput.confirmed, false, '3-4 null 回包不抛异常');
}

console.log('\n[4] 源码契约：失败语义与老服务端兼容');
{
  const acp = stripCommentsOf('server/agents/adapters/acp.ts');
  const sessions = stripCommentsOf('server/routes/sessions.ts');
  // 批次 3.2 起 App 逻辑在 src/hooks/useAppState.ts —— 读应用根层全域视图。
  const app = stripCommentsOf('src/App.tsx') + '\n' + stripCommentsOf('src/hooks/useAppState.ts');

  ok(
    /const verdict = verifyAcpConfigOptionResult\(response, configId, value\);[\s\S]{0,120}if \(verdict\.error\) throw/.test(acp),
    '4-1 回包校验失败必须真的抛（不是算完就扔）',
    acp.includes('verdict.error') ? '' : '未找到 verdict.error'
  );
  ok(
    /if \(cfg\.configId !== configId\)[\s\S]{0,120}throw/.test(acp),
    '4-2 configId 只认适配器自己发现的（不接受前端乱写）'
  );
  ok(
    acp.includes('this.acpSessions.get(sessionId)'),
    '4-3 切换必须定位到这条 OPC 会话自己的 ACP 会话，不是随便一个'
  );
  ok(
    sessions.includes('if (!res.ok && res.status !== 404)') ||
      app.includes('res.status !== 404'),
    '4-4 前端对老服务端 404 要退回本地选择（新链路是增强，不是拆旧路）'
  );
  ok(
    /if \(!res\.ok[\s\S]{0,300}throw new Error\(body\.error \|\| httpErrorText\(res\.status\)\)/.test(app),
    '4-5 非 404 的失败要报后端中文错误，不能只丢状态码'
  );
  ok(
    app.indexOf('await api.post(') < app.indexOf('setSelectedModel(modelId);'),
    '4-6 先等下发结果，再改本地选中值（失败不假装成功）'
  );

  ok(
    acp.includes('pendingModelOptions') &&
      acp.includes("return 'pending'") &&
      acp.includes('flushPendingModel'),
    '4-7 ACP 会话未建立时记 pending，正式会话建立后再补发'
  );
  ok(
    sessions.includes('pending: true') && app.includes('body.pending'),
    '4-8 后端明确回报 pending，前端显示待生效而不是成功或报错'
  );
}

// ============= [5] ACP `mode` 配置项：权限档下发（B3） =============
console.log('\n[5] ACP mode：权限档 → 对方列出的取值');
{
  /* 报文原文来自 2026-12-10 本机 `kimi acp` 2.5.3 的 session/new 回包。
     期望值**手写**（不从被测代码派生），所以这里写死四个取值与语义。 */
  const kimiConfigOptions = [
    { id: 'model', category: 'model', type: 'select', currentValue: 'sensenova/sensenova-6.8-flash-lite', options: [{ value: 'kimi-code/k3' }] },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'plan', name: 'Plan' },
        { value: 'auto', name: 'Auto' },
        { value: 'yolo', name: 'YOLO' },
      ],
    },
  ];

  const modeOption = findAcpModeConfigOption(kimiConfigOptions);
  eq(modeOption?.id, 'mode', '5-1 按 id 找到 mode 项');

  // 只按 category 标注的方言也要认（id 不叫 mode 时）
  const byCategory = findAcpModeConfigOption([{ id: 'approval-mode', category: 'mode', options: [{ value: 'plan' }] }]);
  ok(!!byCategory, '5-2 id 不叫 mode 但 category=mode 也认');

  eq(pickAcpModeValue(modeOption, 'plan'), 'plan', '5-3 plan → plan');
  eq(pickAcpModeValue(modeOption, 'acceptEdits'), 'auto', '5-4 acceptEdits → auto（自动批准安全操作）');
  eq(pickAcpModeValue(modeOption, 'bypassPermissions'), 'yolo', '5-5 bypassPermissions → yolo（全批准）');
  eq(pickAcpModeValue(modeOption, 'default'), 'default', '5-6 default → default');
  eq(pickAcpModeValue(modeOption, 'weird-mode'), null, '5-7 未知档位不发（不猜）');
  eq(pickAcpModeValue(modeOption, null), null, '5-8 没选档位不发');

  /* 只有 default 一个取值：用户选 plan 时**不许**退回 default 糊弄 ——
     那会让「只读」变成「按默认档跑」，是最危险的一种假保障。 */
  const onlyDefault = findAcpModeConfigOption([
    { id: 'mode', category: 'mode', options: [{ value: 'default' }] },
  ]);
  eq(pickAcpModeValue(onlyDefault, 'plan'), null, '5-9 对方没列 plan 就不发（不拿 default 顶替）');

  // 没有 mode 项的 Agent（hermes / DSH）：找出来是 null，取值也是 null
  eq(findAcpModeConfigOption([{ id: 'model', category: 'model', options: [] }]), null, '5-10 没有 mode 项 ⇒ null');
  eq(findAcpModeConfigOption(null), null, '5-11 configOptions 为空 ⇒ null');
  eq(pickAcpModeValue(null, 'plan'), null, '5-12 没有 mode 项 ⇒ 一个参数都不发');
  eq(pickAcpModeValue({ id: 'mode', category: 'mode', options: [] }, 'plan'), null, '5-13 选项列表为空 ⇒ 不发');
}

// ============= [6] 两个端口都要接（v1 适配器 + v2 端口） =============
console.log('\n[6] 静态契约：v1 / v2 两个 ACP 通道都下发 mode');
{
  for (const [label, rel] of [
    ['v1', 'server/agents/adapters/acp.ts'],
    ['v2', 'server/engine/ports/acp.ts'],
  ] as const) {
    const src = stripCommentsOf(rel);
    ok(src.includes('pickAcpModeValue'), `6-1 ${label} 用了同一份取值映射（不各写一套）`);
    ok(
      /session\/set_config_option[\s\S]{0,160}configId/.test(src),
      `6-2 ${label} 通过 set_config_option 下发`
    );
    ok(src.includes('切换权限模式失败'), `6-3 ${label} 值不符要报错，不静默继续`);
  }
}

console.log(`\n[RESULT] ${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log('失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}
