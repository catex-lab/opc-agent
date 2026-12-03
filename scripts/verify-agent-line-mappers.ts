/**
 * CLI 行映射器闸门（2026-12-01）。
 *
 * ## 为什么必须有这条
 *
 * Qwen Code 与 Grok Build 都是「装得上、但本机未登录」的接入 —— 端到端跑不出
 * 成功流，而事件映射又恰恰是**最容易悄悄错**的一层：映射器返回 null 时适配器
 * 走 raw 旁路，界面不报错、只是什么都不显示。这类「不报错的错」靠人工点界面
 * 永远发现不了，只能拿**真实抓到的行**喂给纯函数逐条钉。
 *
 * 本文件里的每条 payload 都是实测抓的，不是照文档编的：
 *   - qwen 1.0.0-preview `-p … -o stream-json`（未配置 provider 时）
 *   - grok 1.0.70 二进制内示例串（`grep -a '"type":"…"' grok.exe`）
 *
 * ## 已经咬到过一次
 *
 * qwen 的失败行长这样（实测原文）：
 *
 *   {"type":"result","subtype":"error_during_execution","is_error":true,
 *    "errors":["Main model \"auto\" of provider \"qoder\" not found in its
 *               catalog. Run /auth to sign in again, or /model to choose
 *               another model."]}
 *
 * **没有 `result` 字段**，真原因全在 `errors[]`。旧 `mapClaudeCodeLine` 只读
 * `result` ⇒ 用户看到兜底的「执行失败」，而「去 /auth 登录」这个唯一能解决
 * 问题的动作被吞掉。第 [1-7] / [1-10] 就是钉这个的（改回旧写法立刻红）。
 *
 * 运行：npx tsx scripts/verify-agent-line-mappers.ts
 */
// 必须先于所有 server/** import：把 OPC_DATA_DIR 指向临时目录，绝不触碰真实 data/
import './lib/temp-data-dir.js';
import {
  mapClaudeCodeLine,
  createGrokMapper,
  findDef,
} from '../server/agents/definitions.js';

const failures: string[] = [];
let total = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  total++;
  const d = detail === undefined ? '' : ` —— ${JSON.stringify(detail)}`;
  if (!cond) {
    failures.push(label + d);
    console.log(`  ✗ ${label}${d}`);
  } else console.log(`  ✓ ${label}`);
}
function section(t: string) {
  console.log(`\n${t}`);
}

/** 把映射器返回值规整成数组（单事件 / 数组 / null 三种合法返回形态） */
function asEvents(r: unknown): Array<Record<string, any>> {
  if (!r) return [];
  return Array.isArray(r) ? (r as Array<Record<string, any>>) : [r as Record<string, any>];
}

/* ══════════════════════════════════════════════════════════════════
 * [1] Qwen Code：stream-json 与 Claude Code 同构，直接复用 mapClaudeCodeLine
 * ══════════════════════════════════════════════════════════════════ */
section('[1] Qwen Code（mapClaudeCodeLine 复用）');

const QWEN = findDef('qwen');
ok(!!QWEN, '1-0 定义表里有 qwen');
ok(QWEN?.cli?.mapLine === mapClaudeCodeLine, '1-1 qwen 的 mapLine 就是共享的 mapClaudeCodeLine');

/** 实测抓到的 init 行（截取关键字段，形状与原文一致） */
const QWEN_INIT = {
  type: 'system',
  subtype: 'init',
  apiKeySource: 'none',
  protocol_version: '1.5.0',
  cwd: 'C:\\Users\\83510\\AppData\\Local\\Temp',
  model: 'auto',
  permissionMode: 'default',
  uuid: '6c62720f-e032-4a95-8f2d-8069a5c41040',
  session_id: '0ae6ed13-5b17-4f18-8a46-1d0359651047',
};

// init 行本身不该变成可见事件（它是元数据），但续接 token 必须能取出来
ok(asEvents(mapClaudeCodeLine(QWEN_INIT)).length === 0, '1-2 init 行不产生可见事件');
ok(
  QWEN?.cli?.extractResumeToken?.(QWEN_INIT) === '0ae6ed13-5b17-4f18-8a46-1d0359651047',
  '1-3 从 init 行取到 session_id（续接的前提）',
  QWEN?.cli?.extractResumeToken?.(QWEN_INIT)
);
// 反向：非 init 的 system 行不许当 token（hook_diagnostics 之类）
ok(
  QWEN?.cli?.extractResumeToken?.({
    type: 'system', subtype: 'hook_diagnostics', session_id: 'x',
  }) === null,
  '1-4 非 init 的 system 行不误取 token'
);

// assistant：文本 / 思考 / 工具调用三种块
const qwenAssistant = mapClaudeCodeLine({
  type: 'assistant',
  message: {
    content: [
      { type: 'text', text: '你好' },
      { type: 'thinking', thinking: '先看目录' },
      { type: 'tool_use', id: 'tu1', name: 'Read', input: { path: 'a.ts' } },
    ],
  },
});
const qa = asEvents(qwenAssistant);
ok(qa.length === 3, '1-5 assistant 三种块都还原', qa.map(e => e.type));
ok(qa[0]?.type === 'text' && qa[0]?.content === '你好', '1-6 文本块');
ok(qa[1]?.type === 'thinking' && qa[1]?.content === '先看目录', '1-7 思考块');
ok(
  qa[2]?.type === 'tool' && qa[2]?.name === 'Read' && qa[2]?.id === 'tu1',
  '1-8 工具调用块（参数与 id 成对，卡片才能配对）'
);

// user：tool_result 回填
const qwenUser = asEvents(
  mapClaudeCodeLine({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'file body' }] },
  })
);
ok(
  qwenUser.length === 1 && qwenUser[0]?.type === 'tool_result' && qwenUser[0]?.toolId === 'tu1',
  '1-9 tool_result 按 tool_use_id 回到同一张卡片',
  qwenUser
);

// 成功 result：usage + cost
const qwenOk = asEvents(
  mapClaudeCodeLine({
    type: 'result', subtype: 'success', is_error: false,
    total_cost_usd: 0.0123,
    usage: { input_tokens: 120, output_tokens: 45 },
  })
);
ok(
  qwenOk.length === 1 && qwenOk[0]?.type === 'usage' && qwenOk[0]?.tokens === 165 &&
    qwenOk[0]?.cost === 0.0123,
  '1-10 成功 result 给出 usage（tokens 相加 + 费用）',
  qwenOk
);

/* ★ 核心：失败行只有 errors[]，没有 result —— 旧实现会退化成「执行失败」 */
const QWEN_ERR_LINE = {
  type: 'result',
  subtype: 'error_during_execution',
  duration_ms: 0,
  is_error: true,
  num_turns: 0,
  total_cost_usd: 0,
  usage: { input_tokens: 0, output_tokens: 0 },
  errors: [
    'Main model "auto" of provider "qoder" not found in its catalog. ' +
      'Run /auth to sign in again, or /model to choose another model.',
  ],
  error_code: 500,
};
const qwenErr = asEvents(mapClaudeCodeLine(QWEN_ERR_LINE));
ok(qwenErr.length === 1 && qwenErr[0]?.type === 'error', '1-11 失败行产出 error 事件', qwenErr);
ok(
  /not found in its catalog/.test(String(qwenErr[0]?.message ?? '')),
  '1-12 ★ 错误原因取自 errors[]，不是兜底的「执行失败」',
  qwenErr[0]?.message
);
ok(
  /\/auth/.test(String(qwenErr[0]?.message ?? '')),
  '1-13 ★ 用户拿得到可执行的动作（去 /auth 登录）',
  qwenErr[0]?.message
);

// 既有行为不能坏：有 result 时仍以 result 为准（claude / cursor-agent / qoder 走这条）
const withResult = asEvents(
  mapClaudeCodeLine({ type: 'result', is_error: true, result: 'API rate limited' })
);
ok(withResult[0]?.message === 'API rate limited', '1-14 有 result 时仍以 result 为准（不破坏既有）');

// 两者都没有：保持原来的兜底文案，不许变成空串
const neither = asEvents(mapClaudeCodeLine({ type: 'result', is_error: true }));
ok(neither[0]?.message === '执行失败', '1-15 两者都没有时仍是「执行失败」（不出现空白错误）');

/* ══════════════════════════════════════════════════════════════════
 * [2] Grok Build：自带事件流，走 createGrokMapper
 * ══════════════════════════════════════════════════════════════════ */
section('[2] Grok Build（createGrokMapper）');

const GROK = findDef('grok');
ok(!!GROK, '2-0 定义表里有 grok');
ok(typeof GROK?.cli?.createMapper === 'function', '2-1 grok 走 createMapper 而不是 mapLine');

/** 每次断言用新的映射器实例：sawText 是实例内状态，跨用例会串味 */
const g = () => createGrokMapper();

ok(asEvents(g()({ type: 'text', data: 'hello' }))[0]?.content === 'hello', '2-2 text → 文本事件');
ok(
  asEvents(g()({ type: 'thought', data: '想一想' }))[0]?.type === 'thinking',
  '2-3 thought → 思考事件（不是当正文渲染）'
);
const grokTool = asEvents(
  g()({ type: 'tool_call', toolCallId: 'c1', title: 'Read file', toolName: 'read', rawInput: { p: 'a' } })
);
ok(
  grokTool[0]?.type === 'tool' && grokTool[0]?.id === 'c1' && grokTool[0]?.name === 'Read file',
  '2-4 tool_call → 工具卡片（title 优先于 toolName）',
  grokTool
);
const grokToolRes = asEvents(
  g()({ type: 'tool_result', toolCallId: 'c1', data: 'ok', isError: false })
);
ok(
  grokToolRes[0]?.type === 'tool_result' && grokToolRes[0]?.toolId === 'c1',
  '2-5 tool_result 按 toolCallId 配对',
  grokToolRes
);
// assistant 行只取 tool_use，不重复吐文本（文本已经由 text 事件给过）
const grokAsst = asEvents(
  g()({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x', name: 'Write', input: {} }] } })
);
ok(
  grokAsst.length === 1 && grokAsst[0]?.type === 'tool',
  '2-6 assistant 行只取 tool_use（文本不重复）',
  grokAsst
);

/* result 的两种角色：
   - 已经吐过 text → result 只补 usage，不能再吐一遍正文（否则正文重复）；
   - 全程没吐过 text（单轮短回答）→ result.result 就是正文，必须兜住。 */
const m1 = g();
asEvents(m1({ type: 'text', data: '正文' }));
const dup = asEvents(m1({ type: 'result', subtype: 'success', result: '正文', usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.02 }));
ok(
  !dup.some(e => e.type === 'text'),
  '2-7 ★ 已有 text 时 result 不再吐正文（避免整段重复）',
  dup.map(e => e.type)
);
ok(dup.some(e => e.type === 'usage' && e.tokens === 15), '2-8 result 仍补 usage', dup);

const noText = asEvents(
  g()({ type: 'result', subtype: 'success', result: '短回答', usage: { input_tokens: 3, output_tokens: 2 } })
);
ok(
  noText.some(e => e.type === 'text' && e.content === '短回答'),
  '2-9 ★ 全程没有 text 时用 result.result 兜底正文',
  noText
);

const grokErr = asEvents(g()({ type: 'error', message: 'Not signed in' }));
ok(
  grokErr[0]?.type === 'error' && /Not signed in/.test(String(grokErr[0]?.message)),
  '2-10 error 行如实透出原文（含登录指引）',
  grokErr
);
ok(
  asEvents(g()({ type: 'usage', input_tokens: 1, output_tokens: 1 })).length === 0,
  '2-11 ★ 独立 usage 行被忽略（否则费用双计）'
);
ok(asEvents(g()({ type: 'tool_call_update', toolCallId: 'c1' })).length === 0, '2-12 tool_call_update 不新开卡片');

// 续接 token：grok 的 session_id 可能在顶层或 camelCase
ok(GROK?.cli?.extractResumeToken?.({ session_id: 's1' }) === 's1', '2-13 取 session_id');
ok(GROK?.cli?.extractResumeToken?.({ sessionId: 's2' }) === 's2', '2-14 取 sessionId（camelCase 兜底）');
ok(GROK?.cli?.extractResumeToken?.({}) === null, '2-15 没有 id 时返回 null（不编假 token）');

/* ══════════════════════════════════════════════════════════════════
 * [3] 参数构造：两家都不是「照抄 qoder」
 * ══════════════════════════════════════════════════════════════════ */
section('[3] 启动参数（实测 help 逐条对照）');

const qwenArgs = QWEN?.cli?.buildArgs('hi', { permissionMode: 'acceptEdits', model: 'qwen3' }) ?? [];
ok(qwenArgs[0] === '-p', '3-1 qwen 用 -p（实测是 boolean，提示词走位置参数）', qwenArgs);
ok(qwenArgs.includes('-o') && qwenArgs.includes('stream-json'), '3-2 qwen 要 stream-json（续接前提）');
ok(
  qwenArgs.includes('accept_edits'),
  '3-3 qwen 的权限档是下划线命名 accept_edits（不是 acceptEdits）',
  qwenArgs
);
// plan 档 qwen 没有：必须落回 default，不许把 plan 传过去（会直接报错）
const qwenPlan = QWEN?.cli?.buildArgs('hi', { permissionMode: 'plan' }) ?? [];
ok(
  qwenPlan[qwenPlan.indexOf('--permission-mode') + 1] === 'default',
  '3-4 ★ qwen 没有 plan 档 → 落回 default，不谎称只读',
  qwenPlan
);

const grokArgs = GROK?.cli?.buildArgs('hi', { permissionMode: 'plan', model: 'grok-4.6' }) ?? [];
ok(grokArgs[0] === '-p', '3-5 grok 用 -p（=--single 单轮）', grokArgs);
ok(
  grokArgs.includes('--no-auto-update'),
  '3-5b grok 自动化必须关后台更新检查（隐藏 flag，本机 1.0.70 实测接受）',
  grokArgs
);
ok(
  grokArgs.includes('--output-format') && grokArgs.includes('streaming-json'),
  '3-6 grok 要 streaming-json'
);
ok(
  grokArgs[grokArgs.indexOf('--permission-mode') + 1] === 'plan',
  '3-7 grok 有 plan 档，要如实传过去',
  grokArgs
);

/* ── 结果 ── */
console.log('');
if (failures.length > 0) {
  console.log(`✗ ${failures.length} 项失败（共 ${total} 项）：`);
  failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
  process.exit(1);
}
console.log(`✓ ${total}/${total} 全部通过（agent-line-mappers）`);
