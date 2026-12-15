/**
 * M3 Steering 纯函数闸门。
 *
 * ## 这个闸门守什么
 *
 *   A. message-kind：三态解析（缺省=chat、非法=null 由路由 400）、prompt 标签只改发送不改落库
 *   B. mergeSteeringText：多条按到达顺序拼、空串丢弃、只 trim 不改内容
 *   C. steeringTargets：定向只给定向成员；非定向只给主控；没有主控谁也不收
 *   D. SteeringBuffer：会话隔离、定向 drain 只取走该收的、取走后不再重复注入
 *   E. 接线：服务端端点 / runId 作废 / DB 持久字段都在
 *
 * ## 为什么 C 段值得单独钉
 *
 *   「一句插话被 N 个成员各执行一遍」是群聊里最难察觉的故障之一：
 *   每个成员都正常返回，界面上只是多了几份互相打架的答案。
 *   把 `return !!controllerId && controllerId === recipientId` 改成 `return true`
 *   不会报任何错，只有这段断言会红。
 *
 * 运行：npx tsx scripts/verify-steering-buffer.ts
 */
import fs from 'node:fs';
import { readChatRouteSources } from './lib/chat-source.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures: string[] = [];
const checks = { total: 0 };

function ok(cond: boolean, label: string, detail?: string) {
  checks.total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}
function eq<T>(actual: T, expected: T, label: string) {
  checks.total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      实际: ${a}\n      期望: ${e}`);
}
function src(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

type Kind = 'chat' | 'steering' | 'correction';
interface Entry {
  id: string;
  sessionId: string;
  text: string;
  kind: Extract<Kind, 'steering' | 'correction'>;
  targetAgentId?: string;
  createdAt: number;
}
const entry = (over: Partial<Entry> = {}): Entry => ({
  id: 'e',
  sessionId: 's',
  text: 'text',
  kind: 'steering',
  createdAt: 1,
  ...over,
});

async function main() {
  const kinds = (await import(
    pathToFileURL(path.join(ROOT, 'shared', 'message-kind.ts')).href
  )) as {
    MESSAGE_KINDS: readonly Kind[];
    isMessageKind: (v: unknown) => boolean;
    parseMessageKind: (v: unknown) => Kind | null;
    steeringTag: (k: Kind) => string | null;
    wrapSteeringPrompt: (k: Kind, text: string) => string;
  };
  const buffer = (await import(
    pathToFileURL(path.join(ROOT, 'shared', 'steering-buffer.ts')).href
  )) as {
    mergeSteeringText: (entries: readonly Entry[]) => string;
    steeringTargets: (e: Entry, recipientId: string, controllerId?: string) => boolean;
    SteeringBuffer: new () => {
      add: (e: Entry) => void;
      peek: (s: string) => readonly Entry[];
      size: (s: string) => number;
      drain: (s: string, recipientId?: string, controllerId?: string) => Entry[];
      clear: (s: string) => void;
    };
  };
  const { parseMessageKind, steeringTag, wrapSteeringPrompt, isMessageKind, MESSAGE_KINDS } = kinds;
  const { mergeSteeringText, steeringTargets, SteeringBuffer } = buffer;

  console.log('\n[A] message-kind：三态解析 + prompt 标签');
  eq(parseMessageKind(undefined), 'chat', 'A-1 缺省 = 普通对话');
  eq(parseMessageKind(null), 'chat', 'A-2 null = 普通对话');
  eq(parseMessageKind('chat'), 'chat', 'A-3 chat 原样');
  eq(parseMessageKind('steering'), 'steering', 'A-4 steering 原样');
  eq(parseMessageKind('correction'), 'correction', 'A-5 correction 原样');
  eq(parseMessageKind('CHAT'), null, 'A-6 大小写不符 = 非法（不静默纠正）');
  eq(parseMessageKind('bogus'), null, 'A-7 未知值 = 非法');
  eq(parseMessageKind(42), null, 'A-8 非字符串 = 非法');
  eq(MESSAGE_KINDS, ['chat', 'steering', 'correction'], 'A-9 清单只有三种');
  ok(isMessageKind('steering') && !isMessageKind('nope'), 'A-10 类型守卫与清单同口径');
  eq(steeringTag('chat'), null, 'A-11 普通对话不加标签');
  eq(steeringTag('steering'), 'user_steering', 'A-12 追加 → user_steering');
  eq(steeringTag('correction'), 'user_correction', 'A-13 纠偏 → user_correction');
  eq(wrapSteeringPrompt('chat', '  原样  '), '  原样  ', 'A-14 chat 逐字节不变（含空白）');
  const steerPrompt = wrapSteeringPrompt('steering', '补一句');
  const correctPrompt = wrapSteeringPrompt('correction', '改一下');
  ok(steerPrompt.startsWith('<user_steering>') && steerPrompt.endsWith('</user_steering>'),
    'A-15 steering prompt 带成对标签', steerPrompt.slice(0, 40));
  ok(correctPrompt.startsWith('<user_correction>') && correctPrompt.endsWith('</user_correction>'),
    'A-16 correction prompt 带成对标签', correctPrompt.slice(0, 40));
  ok(steerPrompt.includes('补一句') && correctPrompt.includes('改一下'),
    'A-17 原文在 prompt 里（不是被说明替代）');
  ok(!steerPrompt.includes('打断并纠正') && !correctPrompt.includes('追加的指令'),
    'A-18 两种模式的引导语不串台');

  console.log('\n[B] mergeSteeringText：顺序、空串、trim');
  eq(mergeSteeringText([]), '', 'B-1 空队列 = 空串');
  eq(mergeSteeringText([entry({ text: '  A  ' })]), 'A', 'B-2 单条只 trim');
  eq(
    mergeSteeringText([entry({ text: 'A' }), entry({ id: 'b', text: 'B' }), entry({ id: 'c', text: 'C' })]),
    'A\n\nB\n\nC',
    'B-3 多条按入队顺序、空行分隔'
  );
  eq(
    mergeSteeringText([entry({ text: 'A' }), entry({ id: 'b', text: '   ' }), entry({ id: 'c', text: 'C' })]),
    'A\n\nC',
    'B-4 纯空白项被丢弃（不留空行）'
  );
  eq(mergeSteeringText([entry({ text: 'a\nb' })]), 'a\nb', 'B-5 内部换行保留');

  console.log('\n[C] steeringTargets：谁该收到这条插话');
  ok(steeringTargets(entry({ targetAgentId: 'claude' }), 'claude', 'leader'),
    'C-1 定向项给定向成员');
  ok(!steeringTargets(entry({ targetAgentId: 'claude' }), 'codex', 'leader'),
    'C-2 定向项不给别的成员');
  ok(!steeringTargets(entry({ targetAgentId: 'claude' }), 'leader', 'leader'),
    'C-3 定向项不给主持人（除非它是目标）');
  ok(steeringTargets(entry(), 'leader', 'leader'), 'C-4 非定向给主持人');
  ok(!steeringTargets(entry(), 'claude', 'leader'), 'C-5 非定向不给普通成员');
  ok(!steeringTargets(entry(), 'leader'), 'C-6 没有主持人时谁也不收（不是广播）');
  ok(steeringTargets(entry({ targetAgentId: '' }), 'leader', 'leader'),
    'C-7 空目标按非定向处理（给主持人，不是谁也不给）');
  ok(steeringTargets(entry({ targetAgentId: 'codex' }), 'codex', undefined),
    'C-8 定向不依赖主持人存在');

  console.log('\n[D] SteeringBuffer：会话隔离 + 定向 drain');
  const b = new SteeringBuffer();
  b.add(entry({ id: 'a', text: 'A' }));
  b.add(entry({ id: 'b', text: 'B' }));
  eq(b.size('s'), 2, 'D-1 add 后 size 正确');
  eq(b.peek('s').map(e => e.id), ['a', 'b'], 'D-2 peek 保持顺序且不清空');
  eq(b.size('other'), 0, 'D-3 跨会话隔离');

  const b2 = new SteeringBuffer();
  b2.add(entry({ id: 'all', text: '全体' }));
  b2.add(entry({ id: 'one', text: '点名', targetAgentId: 'claude' }));
  const toClaude = b2.drain('s', 'claude', 'leader');
  eq(toClaude.map(e => e.id), ['one'], 'D-4 定向 drain 只取点名给自己的那条');
  eq(b2.peek('s').map(e => e.id), ['all'], 'D-5 非定向项留给主持人（不被成员顺手拿走）');
  eq(b2.drain('s', 'leader', 'leader').map(e => e.id), ['all'], 'D-5b 主持人随后取走非定向项');
  eq(b2.size('s'), 0, 'D-5c 取走的不再留在队列（不会重复注入）');

  const b3 = new SteeringBuffer();
  b3.add(entry({ id: 'a', text: 'A' }));
  b3.add(entry({ id: 'b', text: 'B', targetAgentId: 'codex' }));
  const toCodex = b3.drain('s', 'codex', 'leader');
  eq(toCodex.map(e => e.id), ['b'], 'D-6 只取别人的定向项');
  eq(b3.peek('s').map(e => e.id), ['a'], 'D-7 非定向项留给主持人');
  const toLeader = b3.drain('s', 'leader', 'leader');
  eq(toLeader.map(e => e.id), ['a'], 'D-8 主持人随后取走非定向项');
  eq(b3.size('s'), 0, 'D-9 两次 drain 后队列为空');

  const b4 = new SteeringBuffer();
  eq(b4.drain('s', 'claude', 'leader'), [], 'D-10 空队列 drain = 空数组');
  b4.add(entry({ id: 'x' }));
  b4.clear('s');
  eq(b4.size('s'), 0, 'D-11 clear 清干净');
  b4.add(entry({ id: 'y', sessionId: 't' }));
  eq(b4.size('s'), 0, 'D-12 clear 不影响别的会话');
  eq(b4.drain('s').map(e => e.id), [], 'D-13 不传收件人时也必须按会话取');

  console.log('\n[E] 服务端接线（静态，钉不变量不钉变量名字面量）');
  const chat = stripComments(readChatRouteSources());
  const hub = stripComments(src('server/run-hub.ts'));
  const db = stripComments(src('server/db.ts'));
  const sessions = stripComments(src('src/hooks/useSessions.ts'));
  ok(/\/api\/steering/.test(chat), 'E-1 有 /api/steering 端点');
  ok(/kind:\s*'steering'/.test(chat), 'E-2 追加消息落库时带 steering kind');
  ok(/kind ===\s*'correction'/.test(chat), 'E-3 纠偏分支按 correction 识别');
  ok(/replaceRunId/.test(chat) && /markSuperseded/.test(chat),
    'E-4 纠偏会作废旧 run（不是只发一条新消息）');
  ok(/markSuperseded\s*\(/.test(hub), 'E-5 runHub 有 markSuperseded 实现');
  ok(/kind TEXT NOT NULL DEFAULT 'chat'/.test(db), 'E-6 DB 持久字段有 chat 默认值');
  ok(/kind/.test(sessions), 'E-7 前端会话映射读取 kind（刷新不丢来路）');
  eq(parseMessageKind('correction'), 'correction', 'E-8 路由解析与闸门共用同一份口径');

  console.log(`\n结果：${checks.total - failures.length}/${checks.total} 通过`);
  if (failures.length > 0) {
    console.log('\n失败项：');
    for (const f of failures) console.log(`  ✗ ${f}`);
    process.exitCode = 1;
  } else {
    console.log('全部通过');
  }
}

main().catch(err => {
  console.error('闸门自身异常：', err);
  process.exitCode = 1;
});
