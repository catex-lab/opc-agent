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
  const app = stripCommentsOf('src/App.tsx');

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
}

console.log(`\n[RESULT] ${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log('失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}
