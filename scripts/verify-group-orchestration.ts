/**
 * 群自主编排配置和路由的回归闸门。
 *
 * ## 为什么必须起真服务端
 * 编排的坏配置全是**跨行引用**：阶段引用槽位、退回目标引用更早阶段。
 * 只测纯函数会漏掉路由层的形状校验与 sessions.agent_ids 同步 —— 后者
 * 一旦漏了，界面上「编排里有这个人、群里没这个人」，二期接引擎就派错人。
 *
 * ## 进程清理
 * 用 spawnSync(taskkill) 等退出，不用 fire-and-forget；服务端以
 * `process.execPath + tsx loader` 起，pid 就是真 node 进程，不留孤儿。
 *
 * 运行：npm run verify:group-orchestration
 */
import './lib/temp-data-dir.js';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-verify-orch-'));

const failures: string[] = [];
let checks = 0;
function ok(cond: unknown, label: string, detail?: string) {
  checks += 1;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}
function eq(actual: unknown, expected: unknown, label: string) {
  ok(JSON.stringify(actual) === JSON.stringify(expected), label,
    `实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`);
}
function group(name: string) { console.log(`\n── ${name} ──`); }

const freePort = () => new Promise<number>(resolve => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => {
    const p = (s.address() as net.AddressInfo).port;
    s.close(() => resolve(p));
  });
});

const slot = (id: string, agentId: string, role: string, model = '') =>
  ({ id, agentId, role, model, rolePrompt: `${role} 的职责` });
const stage = (id: string, memberIds: string[], extra: Record<string, unknown> = {}) => ({
  id, name: id, execution: 'sequential', memberIds, onFailTarget: '',
  maxRetries: 2, failurePolicy: 'manual', checklist: '', ...extra,
});
const valid = (stageExtra: Record<string, unknown> = {}) => ({
  members: [slot('m1', 'claude', 'controller'), slot('m2', 'codex', 'executor')],
  stages: [stage('s1', ['m1'], stageExtra), stage('s2', ['m2'], { onFailTarget: 's1' })],
});

let child: ReturnType<typeof spawn> | null = null;
async function stopServer() {
  if (!child || child.exitCode != null || !child.pid) return;
  const pid = child.pid;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true, timeout: 5000,
    });
  } else {
    child.kill('SIGTERM');
  }
  await Promise.race([
    new Promise<void>(resolve => child!.once('exit', () => resolve())),
    new Promise<void>(resolve => setTimeout(resolve, 5000)),
  ]);
}

try {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [
    '--require', path.join(ROOT, 'node_modules/tsx/dist/preflight.cjs'),
    '--import', 'file:///' + path.join(ROOT, 'node_modules/tsx/dist/loader.mjs').replace(/\\/g, '/'),
    path.join(ROOT, 'server/index.ts'),
  ], {
    cwd: ROOT,
    windowsHide: true,
    env: { ...process.env, PORT: String(port), OPC_DATA_DIR: DATA, NODE_ENV: 'test', NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errLog = '';
  child.stderr?.on('data', d => { errLog += String(d); });

  let ready = false;
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) break;
    try {
      if ((await fetch(`${base}/api/sessions`)).ok) { ready = true; break; }
    } catch { /* 还没起来 */ }
    await new Promise(r => setTimeout(r, 400));
  }
  ok(ready, '服务端真的起来了（HTTP 探活，不认日志文案）', ready ? `:${port}` : errLog.slice(-240));
  if (!ready) throw new Error('服务端未就绪');

  const created = await fetch(`${base}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'group', agentIds: ['claude', 'codex', 'hermes'], title: '编排闸门' }),
  });
  const sid = ((await created.json()) as { session?: { id?: string } }).session?.id ?? '';
  ok(!!sid, '夹具：建出群会话', sid || JSON.stringify(created).slice(0, 160));
  const url = `${base}/api/sessions/${sid}/orchestration-config`;

  group('读取：老群没有配置是空数组，不是 404');
  const empty = await fetch(url);
  eq(empty.status, 200, 'GET 编排配置返回 200');
  const emptyBody = await empty.json() as { members: unknown[]; stages: unknown[] };
  eq(emptyBody.members, [], '老群 members 是空数组');
  eq(emptyBody.stages, [], '老群 stages 是空数组');

  group('写入：整份落库 + 同步 sessions.agent_ids');
  const saved = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(valid({ checklist: '必须跑过全部单测' })),
  });
  eq(saved.status, 200, '合法配置 PUT 返回 200', (await saved.text()).slice(0, 200));
  const readBack = await (await fetch(url)).json() as {
    members: Array<{ id: string; agentId: string; role: string }>;
    stages: Array<{ id: string; memberIds: string[]; onFailTarget: string; checklist?: string }>;
  };
  eq(readBack.members.map(m => m.id), ['m1', 'm2'], '槽位顺序与 id 原样回读');
  eq(readBack.stages[1]?.onFailTarget, 's1', '退回目标回读');
  eq(readBack.stages[1]?.memberIds, ['m2'], '阶段引用槽位 id 回读');
  // 二期④：检查点补充必须原样落库、原样回读 —— 它会被逐字注入执行 prompt，
  // 落库环节丢一个字，执行环节就多一分跑偏。
  eq(readBack.stages[0]?.checklist, '必须跑过全部单测', '检查点补充回读（s1 写了）');
  eq(readBack.stages[1]?.checklist ?? '', '', '没写检查点的阶段回读为空串');
  const sessionRow = await (await fetch(`${base}/api/sessions/${sid}`)).json() as {
    session?: { agent_ids?: string };
  };
  eq(JSON.parse(sessionRow.session?.agent_ids ?? '[]'), ['claude', 'codex'],
    'agent_ids 按槽位去重同步（hermes 没被带进来）');

  group('非法配置：400 且不静默纠正');
  const bad = async (body: unknown, label: string) => {
    const res = await fetch(url, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    eq(res.status, 400, label, `实际 ${res.status}：${(await res.text()).slice(0, 120)}`);
  };
  await bad({ ...valid(), members: [slot('m1', 'claude', 'controller'), slot('m1', 'codex', 'executor')] },
    '重复槽位 id → 400');
  await bad({ ...valid(), members: [slot('m1', 'claude', 'controller'), slot('m2', 'codex', 'controller')] },
    '两位主控 → 400');
  await bad({ ...valid(), members: [slot('m1', 'claude', 'controller'), slot('m2', 'hermes', 'executor', 'some-model')] },
    '不接受 --model 的 Agent 指定模型 → 400');
  await bad({ ...valid(), stages: [stage('s1', ['nope'])] }, '阶段引用不存在的槽位 → 400');
  await bad({ ...valid(), stages: [stage('s1', ['m1'], { onFailTarget: 's2' }), stage('s2', ['m2'])] },
    '退回目标指向后面的阶段 → 400');
  await bad({ ...valid(), stages: [stage('s1', ['m1'], { maxRetries: 0 }), stage('s2', ['m2'])] },
    '重试次数 0 → 400');
  await bad({ ...valid(), stages: [stage('s1', ['m1'], { failurePolicy: 'guess' }), stage('s2', ['m2'])] },
    '未知失败判定策略 → 400');
  await bad({ ...valid({ checklist: 'x'.repeat(1001) }) }, '检查点补充超长 → 400');
  await bad({ ...valid({ checklist: 123 }) }, '检查点补充不是字符串 → 400');
  eq((await (await fetch(url)).json() as { members: unknown[] }).members.length, 2,
    '一连串非法请求后库里仍是原配置（没有写一半）');

  group('成员栏改动反向同步编排');
  await fetch(`${base}/api/sessions/${sid}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentIds: ['claude'] }),
  });
  const afterPatch = await (await fetch(url)).json() as {
    members: Array<{ id: string }>;
    stages: Array<{ id: string; memberIds: string[] }>;
  };
  eq(afterPatch.members.map(m => m.id), ['m1'], '移出 codex 后对应槽位被修剪');
  eq(afterPatch.stages.map(s => s.id), ['s1'], '空掉的阶段一并移除');

  group('二期：配了编排 → /api/group-chat 真的走阶段流水线');
  /**
   * 这一段的判据不是「阶段跑成功了」，而是「路由真的分叉到了流水线」。
   *
   * 为什么不拿真实 Agent 跑：那需要凭据、联网，而且只能证明「这次碰巧对了」。
   * 这里用两个不存在的 Agent id —— 它们必然被判定为不可用，于是流水线会在
   * 第一个阶段就停下，但**该发的帧一个不少**。分支走没走对，看帧就知道。
   */
  const created2 = await fetch(`${base}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'group', agentIds: ['ghost-alpha', 'ghost-beta'], title: '流水线闸门' }),
  });
  const sid2 = ((await created2.json()) as { session?: { id?: string } }).session?.id ?? '';
  ok(!!sid2, '夹具：建出第二个群会话', sid2);
  await fetch(`${base}/api/sessions/${sid2}/orchestration-config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      members: [
        { id: 'g1', agentId: 'ghost-alpha', role: 'executor', model: '', rolePrompt: '执行' },
        { id: 'g2', agentId: 'ghost-beta', role: 'tester', model: '', rolePrompt: '测试' },
      ],
      stages: [
        { id: 'gs1', name: '实现', execution: 'sequential', memberIds: ['g1'], onFailTarget: '', maxRetries: 2, failurePolicy: 'manual' },
        { id: 'gs2', name: '验收', execution: 'sequential', memberIds: ['g2'], onFailTarget: 'gs1', maxRetries: 2, failurePolicy: 'manual' },
      ],
    }),
  });
  const chatRes = await fetch(`${base}/api/group-chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: sid2, message: '把登录页做出来', orchestration: 'dispatch' }),
    signal: AbortSignal.timeout(60_000),
  });
  eq(chatRes.status, 200, '群聊请求返回 200（SSE）');
  const raw = await chatRes.text();
  const frames: Array<Record<string, any>> = raw
    .split('\n\n')
    .map(chunk => chunk.trim())
    .filter(chunk => chunk.startsWith('data:'))
    .map(chunk => {
      // 帧格式是 `data: {json}`；直接切掉前缀，不用正则（少一处转义就少一类假红）
      try { return JSON.parse(chunk.slice(5).trim()); } catch { return null; }
    })
    .filter((v): v is Record<string, any> => !!v);

  const init = frames.find(f => f.type === 'group_init');
  ok(!!init, '发出了 group_init');
  eq(init?.pipeline, true, 'group_init 标了 pipeline（前端据此换成徽标）');
  eq(init?.stageCount, 2, 'group_init 带阶段数');
  // 请求里写的是 dispatch，但配了编排就必须走流水线 —— 这是本次分叉的核心判据
  ok(
    frames.some(f => f.type === 'group_note' && String(f.text).includes('按自定义编排执行')),
    '流里有「按自定义编排执行」的叙述（证明没走固定模式）',
    frames.filter(f => f.type === 'group_note').map(f => f.text).join(' | ').slice(0, 200)
  );
  const stageFrames = frames.filter(f => f.type === 'orch_stage');
  ok(stageFrames.length >= 1, '发出了阶段状态帧', `${stageFrames.length} 条`);
  eq(stageFrames[0]?.stageId, 'gs1', '第一条阶段帧是第一阶段');
  // 成员全不可用时不发 running 再发 stopped —— 它根本没跑起来，
  // 先亮一下「执行中」再熄掉只是在骗人
  eq(stageFrames[0]?.state, 'stopped', '全不可用 → 直接是 stopped（不假装 running 过）');
  ok(
    String(stageFrames[0]?.reason ?? '').includes('没有可用成员'),
    '阶段帧带上了停下原因',
    JSON.stringify(stageFrames[0]?.reason)
  );
  // 第二阶段一次都不该出现：第一阶段就停了，不该有「后面还跑过」的痕迹
  ok(!stageFrames.some(f => f.stageId === 'gs2'), '停在第一阶段后，第二阶段没有任何帧');
  ok(
    frames.some(f => f.type === 'group_note' && String(f.text).includes('没有可用成员')),
    'note 如实说明停下的原因'
  );
  // 反向探针：没有配置的群（第一个会话此时已被 PATCH 修剪成只剩 s1，仍非空）
  // 所以这里改判「清除后」的群 —— 放到下面 DELETE 之后单独跑一次
  eq(frames.at(-1)?.type, 'done', '流以 done 收尾');

  group('清除');
  const deleted = await fetch(url, { method: 'DELETE' });
  eq(deleted.status, 200, 'DELETE 返回 200');
  const cleared = await (await fetch(url)).json() as { members: unknown[]; stages: unknown[] };
  eq(cleared.members, [], '清除后槽位为空');
  eq(cleared.stages, [], '清除后阶段为空');

  group('二期⑤：空壳群先配编排，第一条消息就走流水线');
  /**
   * 从通讯录建出来的是本地空壳群：会话行不存在，此前 PUT 配置必然 404，
   * 「配好编排再发第一条消息」根本不可达。这里对着一个**确实不存在**的
   * 会话 id 走完整链路：PUT 落群壳 → 会话行真的在 → 首条消息直接进流水线。
   */
  const shellId = `shell-${Date.now().toString().slice(-8)}`;
  const shellPut = await fetch(`${base}/api/sessions/${shellId}/orchestration-config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: '建群时起的名字',
      members: [
        { id: 'k1', agentId: 'ghost-alpha', role: 'executor', model: '', rolePrompt: '执行' },
        { id: 'k2', agentId: 'ghost-beta', role: 'tester', model: '', rolePrompt: '测试' },
      ],
      stages: [
        { id: 'ks1', name: '实现', execution: 'sequential', memberIds: ['k1'], onFailTarget: '', maxRetries: 2, failurePolicy: 'manual' },
      ],
    }),
  });
  eq(shellPut.status, 200, '空壳群 PUT 配置返回 200（不再是 404）', (await shellPut.text()).slice(0, 160));
  const shellBody = await (await fetch(`${base}/api/sessions/${shellId}/orchestration-config`)).json() as {
    stages: Array<{ id: string }>;
  };
  eq(shellBody.stages.map(s => s.id), ['ks1'], '空壳群的配置落库并回读');
  const shellRow = await (await fetch(`${base}/api/sessions/${shellId}`)).json() as {
    session?: { id?: string; kind?: string; title?: string; agent_ids?: string };
  };
  eq(shellRow.session?.kind, 'group', '群壳行落库：kind 是 group');
  eq(shellRow.session?.title, '建群时起的名字', '群壳行带上了建群时的标题（刷新后不会突然改名）');
  eq(JSON.parse(shellRow.session?.agent_ids ?? '[]'), ['ghost-alpha', 'ghost-beta'],
    '群壳行的 agent_ids 与配置成员一致');

  // 首条消息直接走流水线：不经过「先发一条落库」的绕路
  const shellChat = await fetch(`${base}/api/group-chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: shellId, message: '第一件事就按编排来', orchestration: 'dispatch' }),
    signal: AbortSignal.timeout(60_000),
  });
  eq(shellChat.status, 200, '空壳群首条消息返回 200');
  const shellRaw = await shellChat.text();
  const shellFrames: Array<Record<string, any>> = shellRaw
    .split('\n\n')
    .map(chunk => chunk.trim())
    .filter(chunk => chunk.startsWith('data:'))
    .map(chunk => {
      try { return JSON.parse(chunk.slice(5).trim()); } catch { return null; }
    })
    .filter((v): v is Record<string, any> => !!v);
  const shellInit = shellFrames.find(f => f.type === 'group_init');
  ok(!!shellInit, '空壳群首条消息发出了 group_init');
  eq(shellInit?.sessionId, shellId, '首条消息复用了群壳行（不是另建一个会话）');
  eq(shellInit?.pipeline, true, '首条消息就走流水线（group_init.pipeline = true）');
  eq(shellInit?.stageCount, 1, '首条消息带阶段数');
  ok(
    shellFrames.some(f => f.type === 'group_note' && String(f.text).includes('按自定义编排执行')),
    '首条消息的叙述是「按自定义编排执行」',
    shellFrames.filter(f => f.type === 'group_note').map(f => f.text).join(' | ').slice(0, 160)
  );
} catch (err) {
  failures.push(`闸门自身异常：${err instanceof Error ? err.stack : String(err)}`);
} finally {
  await stopServer();
}

console.log(`\n结果：${checks - failures.length}/${checks}`);
if (failures.length) {
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exitCode = 1;
} else {
  console.log('✓ 群自主编排配置闸门全绿');
}
