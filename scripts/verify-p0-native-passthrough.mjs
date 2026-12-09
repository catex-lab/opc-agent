/**
 * verify:p0-native — 重做方案 P0-B1/B2/B3：WorkBuddy（腾讯 SDK）原生能力透传。
 *
 * ## 钉的是什么
 *
 *   B1 systemPrompt 只许以 `{ append }` 追加（SDK：string = --system-prompt 整体替换，
 *      { append } = --append-system-prompt）；旧缺省「你是一个专业的 AI 助手…」不许回来。
 *   B2 不许再传 maxTurns（旧值 10 把复杂任务截断）。
 *   B3 会话子进程 settingSources = user,project,local（与 CLI 原生默认一致）。
 *   另：SDK 安装包里 systemPrompt 的 append 语义仍在（升级 SDK 时语义漂移要先红）。
 *
 * 全静态、离线：剥注释后按调用表达式判断，不 import server/**。
 * 反向探针：内置三份「旧实现」片段，同一判定函数必须判红 —— 防止恒绿摆设。
 *
 * 运行：node scripts/verify-p0-native-passthrough.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0;
const failures = [];
function ok(cond, name, detail = '') {
  if (cond) { pass++; console.log(`✓ ${name}`); }
  else { failures.push(`${name}${detail ? ` — ${detail}` : ''}`); console.log(`✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

/** 粗剥注释：块注释 + 行注释（不处理字符串里的 //，本文件判定不依赖那类内容）。 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
}

/** 取 `systemPrompt:` 之后第一个括号配平的调用表达式。 */
function systemPromptExprs(src) {
  const out = [];
  const re = /systemPrompt:\s*/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const start = m.index + m[0].length;
    let depth = 0, opened = false, end = -1;
    for (let i = start; i < src.length; i++) {
      const ch = src[i];
      if (ch === '(') { depth++; opened = true; }
      else if (ch === ')') { depth--; if (opened && depth === 0) { end = i + 1; break; } }
      else if (!opened && (ch === ',' || ch === '\n')) { end = i; break; }
    }
    out.push(end > start ? src.slice(start, end).trim() : '');
  }
  return out;
}

/** B1 判定：每条 systemPrompt 都经 asAppendPrompt 包装，且源码里没有旧缺省提示。 */
function appendOnly(src) {
  const exprs = systemPromptExprs(src);
  return exprs.length === 2
    && exprs.every(e => /^asAppendPrompt\s*\(/.test(e))
    && !/DEFAULT_SYSTEM_PROMPT/.test(src)
    && !/专业的 AI 助手/.test(src)
    && /function asAppendPrompt\([^)]*\)[^{]*\{[\s\S]*?\{\s*append:\s*t\s*\}\s*:\s*undefined/.test(src);
}

/** B2 判定：代码里不再出现 maxTurns 属性。 */
const noMaxTurns = (src) => !/\bmaxTurns\s*:/.test(src);

/** B3 判定：settingSources 恰为 user,project,local。 */
function nativeSources(src) {
  const m = /settingSources:\s*\[([^\]]*)\]/.exec(src);
  if (!m) return false;
  const vals = m[1].split(',').map(s => s.trim().replace(/['"]/g, '')).filter(Boolean);
  return vals.join(',') === 'user,project,local';
}

const sdk = stripComments(read('server/agents/adapters/sdk.ts'));
const rt = stripComments(read('server/agents/sdkRuntime.ts'));
const dts = read('server/types/tencent-agent-sdk.d.ts');

console.log('[1] 产品源码');
ok(appendOnly(sdk), 'B1 两条 systemPrompt 路径（会话池 + one-shot）都以 { append } 追加，无旧缺省提示',
  JSON.stringify(systemPromptExprs(sdk).map(e => e.slice(0, 40))));
ok(noMaxTurns(sdk), 'B2 sdk.ts 不再传 maxTurns');
ok(nativeSources(rt), 'B3 settingSources = user,project,local');
ok(/systemPrompt\?:\s*string\s*\|\s*\{\s*append:\s*string\s*\}/.test(dts), '本地类型声明允许 { append }');
ok(/configKeyOf[\s\S]{0,200}withMemoryContext\(ctx\.systemPrompt \|\| ''/.test(sdk), '会话指纹与发送内容用同一份基底（无旧缺省）');

console.log('\n[2] SDK 安装包语义（升级漂移哨兵）');
const sdkLib = path.join(ROOT, 'node_modules', '@tencent-ai', 'agent-sdk', 'lib');
if (fs.existsSync(sdkLib)) {
  const session = fs.readFileSync(path.join(sdkLib, 'session.js'), 'utf8');
  const query = fs.readFileSync(path.join(sdkLib, 'query.js'), 'utf8');
  const transport = fs.readFileSync(path.join(sdkLib, 'transport', 'process-transport.js'), 'utf8');
  ok(/systemPrompt\.append/.test(session) && /systemPrompt\.append/.test(query), 'SDK 会话 / one-shot 都解析 systemPrompt.append');
  ok(/--append-system-prompt/.test(transport), 'SDK transport 仍有 --append-system-prompt');
  ok(/opts\.maxTurns !== undefined/.test(transport), 'SDK 仅在传值时才加 --max-turns（不传 = 不限）');
} else {
  ok(false, 'SDK 安装包存在', `${sdkLib} 不存在（未 npm install？）`);
}

console.log('\n[3] 反向探针：旧实现必须判红');
const OLD_REPLACE = `systemPrompt: withAnswerLanguage(withExtensionsContext(withMemoryContext(ctx.systemPrompt || DEFAULT_SYSTEM_PROMPT, x), this.descriptor.id), y),
  other: 1, systemPrompt: withAnswerLanguage(z, y)`;
ok(!appendOnly(OLD_REPLACE), '探针：string 整体替换版本被判红');
ok(!noMaxTurns('const o = { maxTurns: 10 };'), '探针：maxTurns: 10 被判红');
ok(!nativeSources("settingSources: ['user'],"), "探针：settingSources=['user'] 被判红");

const total = pass + failures.length;
console.log(`\n${pass}/${total} 通过`);
if (failures.length) {
  for (const f of failures) console.error(`✗ ${f}`);
  process.exit(1);
}
