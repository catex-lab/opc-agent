import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { PROTOCOL, opcHelloSigningString } from '../lib/protocol.mjs';
import {
  ADMIN_TOKEN,
  api,
  connectOpc,
  createPairCode,
  makeDeviceKeys,
  makeFrame,
  pairClient,
  randomPairCode,
  registerDevice,
  setupClient,
  signHello,
  sleep,
  startRelay,
  tempDataDir,
  ticketFor,
} from './helpers.mjs';

/** 起一套「已登记设备 + OPC 已握手」的夹具 */
async function boot(relayOptions = {}) {
  const relay = await startRelay(relayOptions);
  const keys = makeDeviceKeys();
  await registerDevice(relay, { deviceId: 'dev-1', name: '测试 OPC', publicKey: keys.publicKeyBase64 });
  const opc = await connectOpc(relay, { deviceId: 'dev-1', privateKey: keys.privateKey });
  assert.equal(opc.helloResponse.payload.ok, true);
  return { relay, keys, opc };
}

function respond(opc, frame, payload = { ok: true, pong: true }) {
  opc.send(makeFrame({ kind: 'response', type: frame.type, replyTo: frame.id, payload }));
}

async function expectNoFrame(opc, match, ms = 250) {
  await assert.rejects(opc.nextFrame(match, ms), /timeout waiting frame/);
}

test('健康检查与管理员鉴权：/healthz 免鉴权，/devices 必须管理员令牌', async t => {
  const relay = await startRelay();
  t.after(() => relay.close());

  const health = await api(relay, 'GET', '/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.name, 'opc-relay');
  assert.equal(health.json.protocolVersion, PROTOCOL.version);

  const noAuth = await api(relay, 'GET', '/devices');
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.json.error, 'unauthorized');

  const wrong = await api(relay, 'GET', '/devices', { token: 'not-admin' });
  assert.equal(wrong.status, 401);

  const ok = await api(relay, 'GET', '/devices', { token: ADMIN_TOKEN });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.devices, []);
});

test('设备登记：deviceId / 公钥格式校验，重复登记幂等更新', async t => {
  const relay = await startRelay();
  t.after(() => relay.close());
  const keys = makeDeviceKeys();

  const badId = await api(relay, 'POST', '/devices', { token: ADMIN_TOKEN, body: { deviceId: 'x', name: 'a', publicKey: keys.publicKeyBase64 } });
  assert.equal(badId.status, 400);
  const badKey = await api(relay, 'POST', '/devices', { token: ADMIN_TOKEN, body: { deviceId: 'dev-1', name: 'a', publicKey: 'short' } });
  assert.equal(badKey.status, 400);

  const first = await registerDevice(relay, { deviceId: 'dev-1', name: '甲', publicKey: keys.publicKeyBase64 });
  assert.equal(first.deviceId, 'dev-1');
  const second = await registerDevice(relay, { deviceId: 'dev-1', name: '乙', publicKey: keys.publicKeyBase64 });
  assert.equal(second.name, '乙');
  assert.equal(second.createdAt, first.createdAt);
  const list = await api(relay, 'GET', '/devices', { token: ADMIN_TOKEN });
  assert.equal(list.json.devices.length, 1);
});

test('OPC 握手：正确签名通过；重放 nonce / 坏签名 / 未登记设备 / 版本不兼容 / 非 hello 首帧都被拒', async t => {
  const relay = await startRelay();
  t.after(() => relay.close());
  const keys = makeDeviceKeys();
  const other = makeDeviceKeys();
  await registerDevice(relay, { deviceId: 'dev-1', name: '测试 OPC', publicKey: keys.publicKeyBase64 });

  // 正确握手
  const good = await connectOpc(relay, { deviceId: 'dev-1', privateKey: keys.privateKey });
  assert.equal(good.helloResponse.payload.ok, true);
  assert.equal(good.helloResponse.payload.protocolVersion, 1);
  assert.equal(good.helloResponse.payload.relayVersion.length > 0, true);

  // 重放同一 nonce（即使签名正确）→ replayed_nonce
  const payload = signHello({ deviceId: 'dev-1', privateKey: keys.privateKey });
  const replay1 = await connectOpc(relay, { deviceId: 'dev-1', helloPayload: payload });
  assert.equal(replay1.helloResponse.payload.ok, true);
  const replay2 = await connectOpc(relay, { deviceId: 'dev-1', helloPayload: payload });
  assert.equal(replay2.helloResponse.payload.ok, false);
  assert.equal(replay2.helloResponse.payload.error, 'replayed_nonce');
  assert.equal((await replay2.closed).code, 4401);

  // 坏签名（用另一把私钥签）
  const bad = await connectOpc(relay, { deviceId: 'dev-1', helloPayload: signHello({ deviceId: 'dev-1', privateKey: other.privateKey }) });
  assert.equal(bad.helloResponse.payload.error, 'bad_signature');
  assert.equal((await bad.closed).code, 4401);

  // 未登记设备
  const unreg = await connectOpc(relay, { deviceId: 'dev-unknown', privateKey: keys.privateKey });
  assert.equal(unreg.helloResponse.payload.error, 'device_not_registered');

  // 时间戳过旧
  const stale = await connectOpc(relay, {
    deviceId: 'dev-1',
    helloPayload: signHello({ deviceId: 'dev-1', privateKey: keys.privateKey, ts: Date.now() - 10 * 60_000 }),
  });
  assert.equal(stale.helloResponse.payload.error, 'stale_timestamp');

  // 版本不兼容：明确报 unsupported_version 并断开，不静默降级
  const v2 = await connectOpc(relay, {
    deviceId: 'dev-1',
    rawHelloFrame: { v: 2, id: 'hello-v2', kind: 'command', type: 'opc.hello', ts: Date.now(), enc: null, payload: signHello({ deviceId: 'dev-1', privateKey: keys.privateKey }) },
  });
  assert.equal(v2.helloResponse.payload.error, 'unsupported_version');
  assert.equal((await v2.closed).code, 4401);

  // 非 hello 首帧
  const badFirst = await connectOpc(relay, {
    deviceId: 'dev-1',
    rawHelloFrame: { v: 1, id: 'first-ping', kind: 'command', type: 'ping', ts: Date.now(), enc: null, payload: {} },
  });
  assert.equal(badFirst.helloResponse.payload.error, 'unauthorized');

  good.close();
  for (const c of [replay1, replay2, bad, unreg, stale, v2, badFirst]) {
    try {
      c.close();
    } catch {
      /* ignore */
    }
  }
});

test('配对 → 换票据 → 命令往返：OPC 收到白名单帧，远程端拿到 OPC 的回应', async t => {
  const { relay, opc } = await boot();
  t.after(() => relay.close());
  t.after(() => opc.close());

  // 错误配对码
  const wrong = await pairClient(relay, { code: 'AAAABBBB' });
  assert.equal(wrong.status, 404);
  assert.equal(wrong.json.error, 'pair_invalid');

  const client = await setupClient(relay, opc, {
    permissions: { read: true, dispatch: true, approve: false },
    clientName: 'Muse 手机端',
    clientType: 'muse',
  });
  assert.equal(client.permissions.read, true);
  assert.equal(client.permissions.dispatch, true);
  assert.equal(client.permissions.approve, false);

  // OPC 收到 pair.created 管理通知
  const created = await opc.nextFrame(f => f.kind === 'event' && f.type === 'pair.created');
  assert.equal(created.payload.clientId, client.clientId);

  // 命令往返
  const ping = makeFrame({ type: 'ping', payload: { message: 'hello' } });
  const pending = api(relay, 'POST', '/command', { token: client.ticket, body: ping });
  const delivered = await opc.nextFrame(f => f.kind === 'command' && f.id === ping.id);
  assert.equal(delivered.type, 'ping');
  assert.equal(delivered.v, 1);
  assert.equal(delivered.enc, null);
  assert.equal(delivered.payload.message, 'hello');
  // 批次 2：转发时附来源远程端元数据（OPC 写审计 / 二次权限校验用）
  assert.equal(delivered.from?.clientId, client.clientId);
  assert.equal(delivered.from?.name, 'Muse 手机端');
  assert.equal(delivered.from?.type, 'muse');
  assert.deepEqual(delivered.from?.permissions, { read: true, dispatch: true, approve: false });
  respond(opc, delivered, { ok: true, pong: true, echo: delivered.payload.message });
  const res = await pending;
  assert.equal(res.status, 200);
  assert.equal(res.json.kind, 'response');
  assert.equal(res.json.replyTo, ping.id);
  assert.equal(res.json.payload.ok, true);
  assert.equal(res.json.payload.echo, 'hello');

  // 未带票据 / 坏令牌
  const noTicket = await api(relay, 'POST', '/command', { body: makeFrame() });
  assert.equal(noTicket.status, 401);
  const badSession = await ticketFor(relay, 'not-a-token');
  assert.equal(badSession.status, 401);
});

test('权限分级：只读不能派活、派活不能审批、审批命令只给 approve 权限的远程端', async t => {
  const { relay, opc } = await boot();
  t.after(() => relay.close());
  t.after(() => opc.close());

  const reader = await setupClient(relay, opc, { permissions: { read: true, dispatch: false, approve: false }, clientName: '只读端' });
  const dispatcher = await setupClient(relay, opc, { permissions: { read: true, dispatch: true, approve: false }, clientName: '派活端' });
  const approver = await setupClient(relay, opc, { permissions: { read: true, dispatch: false, approve: true }, clientName: '审批端' });

  // 只读端：agents.list 允许
  const listFrame = makeFrame({ type: 'agents.list' });
  const listPending = api(relay, 'POST', '/command', { token: reader.ticket, body: listFrame });
  const delivered = await opc.nextFrame(f => f.kind === 'command' && f.id === listFrame.id);
  respond(opc, delivered, { ok: true, agents: [{ id: 'claude', status: 'online' }] });
  const listRes = await listPending;
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.payload.agents[0].id, 'claude');

  // 只读端：chat.send 被拦，且绝不转发给 OPC
  const chatFrame = makeFrame({ type: 'chat.send', payload: { agentId: 'claude', message: '帮我看看' } });
  const denied = await api(relay, 'POST', '/command', { token: reader.ticket, body: chatFrame });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error, 'forbidden_command');
  await expectNoFrame(opc, f => f.kind === 'command' && f.id === chatFrame.id);

  // 派活端：chat.send 允许；approval.respond 被拦
  const chat2 = makeFrame({ type: 'chat.send', payload: { agentId: 'claude', message: '派活' } });
  const chatPending = api(relay, 'POST', '/command', { token: dispatcher.ticket, body: chat2 });
  const chatDelivered = await opc.nextFrame(f => f.kind === 'command' && f.id === chat2.id);
  respond(opc, chatDelivered, { ok: true, sessionId: 'sess-1', runId: 'run-1' });
  const chatRes = await chatPending;
  assert.equal(chatRes.status, 200);
  assert.equal(chatRes.json.payload.runId, 'run-1');

  const approvalDenied = await api(relay, 'POST', '/command', {
    token: dispatcher.ticket,
    body: makeFrame({ type: 'approval.respond', payload: { requestId: 'p1', decision: 'allow' } }),
  });
  assert.equal(approvalDenied.status, 403);

  // 审批端：approval.respond 允许
  const approvalFrame = makeFrame({ type: 'approval.respond', payload: { requestId: 'p1', decision: 'allow' } });
  const approvalPending = api(relay, 'POST', '/command', { token: approver.ticket, body: approvalFrame });
  const approvalDelivered = await opc.nextFrame(f => f.kind === 'command' && f.id === approvalFrame.id);
  respond(opc, approvalDelivered, { ok: true, requestId: 'p1', result: 'allowed' });
  const approvalRes = await approvalPending;
  assert.equal(approvalRes.status, 200);
  assert.equal(approvalRes.json.payload.result, 'allowed');
});

test('白名单外命令与非法帧：一律拒绝且不转发给 OPC', async t => {
  const { relay, opc } = await boot();
  t.after(() => relay.close());
  t.after(() => opc.close());
  const client = await setupClient(relay, opc, { permissions: { read: true, dispatch: true, approve: true } });

  const unknown = await api(relay, 'POST', '/command', { token: client.ticket, body: makeFrame({ type: 'fs.read', payload: { path: '/etc/passwd' } }) });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json.error, 'unsupported');

  const shell = await api(relay, 'POST', '/command', { token: client.ticket, body: makeFrame({ type: 'shell.exec', payload: { cmd: 'whoami' } }) });
  assert.equal(shell.status, 400);
  assert.equal(shell.json.error, 'unsupported');

  const v2 = await api(relay, 'POST', '/command', { token: client.ticket, body: { ...makeFrame({ type: 'ping' }), v: 2 } });
  assert.equal(v2.status, 400);
  assert.equal(v2.json.error, 'unsupported_version');

  const badPayload = await api(relay, 'POST', '/command', { token: client.ticket, body: { ...makeFrame({ type: 'ping' }), payload: [1, 2] } });
  assert.equal(badPayload.status, 400);
  assert.equal(badPayload.json.error, 'bad_frame');

  const badKind = await api(relay, 'POST', '/command', { token: client.ticket, body: makeFrame({ type: 'ping', kind: 'event' }) });
  assert.equal(badKind.status, 400);
  assert.equal(badKind.json.error, 'bad_frame');

  const notJson = await api(relay, 'POST', '/command', { token: client.ticket, body: '{oops' });
  assert.equal(notJson.status, 400);
  assert.equal(notJson.json.error, 'bad_frame');

  await expectNoFrame(opc, f => f.kind === 'command' && ['fs.read', 'shell.exec'].includes(f.type));
});

test('限流：同一远程端 60/分钟（测试用 3/分钟），第 4 条 429；另一远程端不受影响', async t => {
  const { relay, opc } = await boot({ rateLimitMax: 3, rateLimitWindowMs: 60_000 });
  t.after(() => relay.close());
  t.after(() => opc.close());
  const a = await setupClient(relay, opc, { permissions: { read: true, dispatch: false, approve: false } });
  const b = await setupClient(relay, opc, { permissions: { read: true, dispatch: false, approve: false } });

  for (let i = 0; i < 3; i += 1) {
    const frame = makeFrame({ type: 'ping' });
    const pending = api(relay, 'POST', '/command', { token: a.ticket, body: frame });
    const delivered = await opc.nextFrame(f => f.kind === 'command' && f.id === frame.id);
    respond(opc, delivered);
    const res = await pending;
    assert.equal(res.status, 200, `第 ${i + 1} 条应放行`);
  }
  const limited = await api(relay, 'POST', '/command', { token: a.ticket, body: makeFrame({ type: 'ping' }) });
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error, 'rate_limited');
  assert.ok(limited.json.retryAfterMs > 0);

  // 另一远程端额度独立
  const frameB = makeFrame({ type: 'ping' });
  const pendingB = api(relay, 'POST', '/command', { token: b.ticket, body: frameB });
  const deliveredB = await opc.nextFrame(f => f.kind === 'command' && f.id === frameB.id);
  respond(opc, deliveredB);
  assert.equal((await pendingB).status, 200);
});

test('重复 id 幂等：只转发一次，第二次直接返回缓存响应', async t => {
  const { relay, opc } = await boot();
  t.after(() => relay.close());
  t.after(() => opc.close());
  const client = await setupClient(relay, opc, { permissions: { read: true, dispatch: true, approve: false } });

  const frame = makeFrame({ type: 'run.status', payload: { runId: 'run-9' } });
  const firstPending = api(relay, 'POST', '/command', { token: client.ticket, body: frame });
  const delivered = await opc.nextFrame(f => f.kind === 'command' && f.id === frame.id);
  respond(opc, delivered, { ok: true, status: 'running' });
  const first = await firstPending;
  assert.equal(first.status, 200);
  assert.equal(first.json.payload.status, 'running');

  const second = await api(relay, 'POST', '/command', { token: client.ticket, body: frame });
  assert.equal(second.status, 200);
  assert.deepEqual(second.json.payload, first.json.payload);
  await expectNoFrame(opc, f => f.kind === 'command' && f.id === frame.id);
});

test('离线队列：OPC 断线时入队 202，重连后按序投递并返回结果；过期回 opc_offline_expired', async t => {
  const { relay, keys, opc } = await boot({ queueTtlMs: 300 });
  t.after(() => relay.close());
  const client = await setupClient(relay, opc, { permissions: { read: true, dispatch: true, approve: false } });

  opc.close();
  await opc.closed;
  await sleep(50);

  const f1 = makeFrame({ type: 'chat.send', payload: { agentId: 'claude', message: '离线第一条' } });
  const f2 = makeFrame({ type: 'run.stop', payload: { runId: 'run-x' } });
  const q1 = await api(relay, 'POST', '/command', { token: client.ticket, body: f1 });
  assert.equal(q1.status, 202);
  assert.equal(q1.json.queued, true);
  assert.equal(q1.json.id, f1.id);
  const q2 = await api(relay, 'POST', '/command', { token: client.ticket, body: f2 });
  assert.equal(q2.status, 202);

  // 重复 id 不重复入队
  const dup = await api(relay, 'POST', '/command', { token: client.ticket, body: f1 });
  assert.equal(dup.status, 202);
  assert.equal(dup.json.pending, true);

  // 轮询状态：pending
  const pendingState = await api(relay, 'GET', `/command/${encodeURIComponent(f1.id)}`, { token: client.ticket });
  assert.equal(pendingState.status, 200);
  assert.equal(pendingState.json.status, 'pending');

  // OPC 重连 → 按序投递 f1、f2
  const opc2 = await connectOpc(relay, { deviceId: 'dev-1', privateKey: keys.privateKey });
  t.after(() => opc2.close());
  const d1 = await opc2.nextFrame(f => f.kind === 'command' && f.id === f1.id);
  const d2 = await opc2.nextFrame(f => f.kind === 'command' && f.id === f2.id);
  assert.equal(d1.type, 'chat.send');
  assert.equal(d1.payload.message, '离线第一条');
  assert.equal(d2.type, 'run.stop');

  respond(opc2, d1, { ok: true, sessionId: 'sess-off', runId: 'run-off' });
  respond(opc2, d2, { ok: true, stopped: true });

  const done1 = await api(relay, 'GET', `/command/${encodeURIComponent(f1.id)}`, { token: client.ticket });
  assert.equal(done1.json.status, 'done');
  assert.equal(done1.json.response.payload.runId, 'run-off');
  const done2 = await api(relay, 'GET', `/command/${encodeURIComponent(f2.id)}`, { token: client.ticket });
  assert.equal(done2.json.status, 'done');
  assert.equal(done2.json.response.payload.stopped, true);

  // 完成后重复 id 返回缓存结果，不再投递
  const dupDone = await api(relay, 'POST', '/command', { token: client.ticket, body: f1 });
  assert.equal(dupDone.status, 200);
  assert.equal(dupDone.json.payload.runId, 'run-off');
  await expectNoFrame(opc2, f => f.kind === 'command' && f.id === f1.id);

  // 再离线一条 → 等超过 300ms TTL → opc_offline_expired，重连也不再投递
  opc2.close();
  await opc2.closed;
  await sleep(50);
  const f3 = makeFrame({ type: 'chat.send', payload: { agentId: 'claude', message: '会过期' } });
  const q3 = await api(relay, 'POST', '/command', { token: client.ticket, body: f3 });
  assert.equal(q3.status, 202);
  await sleep(380);
  const expired = await api(relay, 'GET', `/command/${encodeURIComponent(f3.id)}`, { token: client.ticket });
  assert.equal(expired.json.status, 'done');
  assert.equal(expired.json.response.payload.error, 'opc_offline_expired');

  const opc3 = await connectOpc(relay, { deviceId: 'dev-1', privateKey: keys.privateKey });
  t.after(() => opc3.close());
  await expectNoFrame(opc3, f => f.kind === 'command' && f.id === f3.id, 300);
});

test('在线超时：OPC 不回应 → 504 opc_timeout；迟到的回应被忽略，中继不崩', async t => {
  const { relay, opc } = await boot({ commandTimeoutMs: 200 });
  t.after(() => relay.close());
  t.after(() => opc.close());
  const client = await setupClient(relay, opc, { permissions: { read: true, dispatch: false, approve: false } });

  const frame = makeFrame({ type: 'agents.list' });
  const res = await api(relay, 'POST', '/command', { token: client.ticket, body: frame });
  assert.equal(res.status, 504);
  assert.equal(res.json.error, 'opc_timeout');
  const delivered = await opc.nextFrame(f => f.kind === 'command' && f.id === frame.id);
  // 迟到回应：忽略即可
  respond(opc, delivered, { ok: true, late: true });
  await sleep(50);
  const state = await api(relay, 'GET', `/command/${encodeURIComponent(frame.id)}`, { token: client.ticket });
  assert.equal(state.json.status, 'done');
  assert.equal(state.json.response.payload.error, 'opc_timeout');
  const health = await api(relay, 'GET', '/healthz');
  assert.equal(health.status, 200);
});

test('配对码过期与锁定（端到端）：过期 410；同 IP 连续错码锁定后正确码也 429，到期恢复', async t => {
  const { relay, opc } = await boot({ pairCodeTtlMs: 400, pairLockMs: 300, pairLockThreshold: 3 });
  t.after(() => relay.close());
  t.after(() => opc.close());

  // 过期
  const code1 = randomPairCode();
  const pc1 = await createPairCode(opc, { code: code1, expiresAt: Date.now() + 100, permissions: { read: true, dispatch: false, approve: false } });
  assert.equal(pc1.payload.ok, true);
  await sleep(150);
  const expired = await pairClient(relay, { code: code1 });
  assert.equal(expired.status, 410);
  assert.equal(expired.json.error, 'pair_expired');

  // 锁定：连续 3 次错码
  const code2 = randomPairCode();
  const pc2 = await createPairCode(opc, { code: code2, expiresAt: Date.now() + 350, permissions: { read: true, dispatch: false, approve: false } });
  assert.equal(pc2.payload.ok, true);
  for (let i = 0; i < 2; i += 1) {
    const r = await pairClient(relay, { code: 'ZZZZZZZZ' });
    assert.equal(r.status, 404);
  }
  const third = await pairClient(relay, { code: 'ZZZZZZZZ' });
  assert.equal(third.status, 429);
  assert.equal(third.json.error, 'pair_locked');
  const duringLock = await pairClient(relay, { code: code2 });
  assert.equal(duringLock.status, 429);
  assert.equal(duringLock.json.error, 'pair_locked');

  // 锁定到期后正确码可用（重新下发一个有效期足够的新码）
  await sleep(320);
  const code3 = randomPairCode();
  const pc3 = await createPairCode(opc, { code: code3, expiresAt: Date.now() + 350, permissions: { read: true, dispatch: false, approve: false } });
  assert.equal(pc3.payload.ok, true);
  const ok = await pairClient(relay, { code: code3 });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
});

test('事件推送：seq 递增、approval.requested 只发给有 approve 权限的远程端、长轮询可等待、环挤掉后 reset', async t => {
  const { relay, opc } = await boot({ eventRingSize: 3 });
  t.after(() => relay.close());
  t.after(() => opc.close());
  const reader = await setupClient(relay, opc, { permissions: { read: true, dispatch: false, approve: false }, clientName: '只读' });
  const approver = await setupClient(relay, opc, { permissions: { read: true, dispatch: false, approve: true }, clientName: '审批' });

  const sendEvent = (type, payload) => opc.send(makeFrame({ kind: 'event', type, payload }));

  sendEvent('run.started', { runId: 'run-1', agentId: 'claude' });
  sendEvent('approval.requested', { requestId: 'p-1', runId: 'run-1', tool: 'Bash' });

  const readerEvents = await api(relay, 'GET', '/events?after=0', { token: reader.ticket });
  assert.equal(readerEvents.status, 200);
  assert.equal(readerEvents.json.nextSeq, 2);
  assert.deepEqual(readerEvents.json.events.map(e => e.frame.type), ['run.started'], '只读端看不到审批事件');
  assert.equal(readerEvents.json.events[0].seq, 1);

  const approverEvents = await api(relay, 'GET', '/events?after=0', { token: approver.ticket });
  assert.deepEqual(approverEvents.json.events.map(e => e.frame.type), ['run.started', 'approval.requested']);

  // 长轮询：只读端 after=1 等着，OPC 推一条 run.progress 后被唤醒
  const longPoll = api(relay, 'GET', '/events?after=1&wait=3000', { token: reader.ticket });
  await sleep(80);
  sendEvent('run.progress', { runId: 'run-1', summary: '正在读取文件' });
  const polled = await longPoll;
  assert.equal(polled.status, 200);
  assert.deepEqual(polled.json.events.map(e => e.frame.type), ['run.progress']);
  assert.equal(polled.json.events[0].seq, 3);

  // 事件环上限 3：再推两条把 seq 1、2 挤掉 → after=0 返回 reset
  sendEvent('run.finished', { runId: 'run-1', status: 'ok' });
  sendEvent('agent.status', { agentId: 'claude', status: 'idle' });
  const reset = await api(relay, 'GET', '/events?after=0', { token: reader.ticket });
  assert.equal(reset.json.reset, true);
  assert.deepEqual(reset.json.events.map(e => e.seq), [3, 4, 5]);
  assert.equal(reset.json.nextSeq, 5);

  // 没有 read 也没有 approve 权限的远程端不能读事件
  const noPerm = await setupClient(relay, opc, { permissions: { read: false, dispatch: true, approve: false }, clientName: '仅派活' });
  const denied = await api(relay, 'GET', '/events?after=0', { token: noPerm.ticket });
  assert.equal(denied.status, 403);

  // OPC 不能伪造管理类事件
  const forged = makeFrame({ kind: 'event', type: 'pair.created', payload: {} });
  opc.send(forged);
  const err = await opc.nextFrame(f => f.kind === 'response' && f.replyTo === forged.id);
  assert.equal(err.payload.error, 'unsupported');
});

test('远程端 WSS /client：票据握手、收事件、经 WS 发命令拿回应；坏票据被拒', async t => {
  const { relay, opc } = await boot();
  t.after(() => relay.close());
  t.after(() => opc.close());
  const client = await setupClient(relay, opc, { permissions: { read: true, dispatch: true, approve: false } });

  // 坏票据
  const rejected = await new Promise(resolve => {
    const ws = new WebSocket(`${relay.url.replace(/^http/, 'ws')}/client?ticket=bad-ticket`);
    let opened = false;
    ws.addEventListener('open', () => {
      opened = true;
      resolve({ opened });
    });
    ws.addEventListener('error', () => resolve({ opened }));
    ws.addEventListener('close', () => resolve({ opened }));
  });
  assert.equal(rejected.opened, false);

  // 正确票据
  const ws = new WebSocket(`${relay.url.replace(/^http/, 'ws')}/client?ticket=${encodeURIComponent(client.ticket)}`);
  t.after(() => {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  });
  const inbox = [];
  const waiters = [];
  ws.addEventListener('message', ev => {
    const frame = JSON.parse(String(ev.data));
    const idx = waiters.findIndex(w => w.match(frame));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(frame);
    } else {
      inbox.push(frame);
    }
  });
  const nextFrame = (match, timeoutMs = 3000) => {
    const idx = inbox.findIndex(match);
    if (idx >= 0) return Promise.resolve(inbox.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = {
        match,
        resolve,
        timer: setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error('timeout waiting ws frame'));
        }, timeoutMs),
      };
      waiters.push(w);
    });
  };
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', () => reject(new Error('client ws open failed')));
  });

  // 收事件
  opc.send(makeFrame({ kind: 'event', type: 'run.started', payload: { runId: 'run-ws' } }));
  const ev = await nextFrame(f => f.kind === 'event' && f.type === 'run.started');
  assert.equal(ev.payload.runId, 'run-ws');

  // 经 WS 发命令
  const cmd = makeFrame({ type: 'ping' });
  ws.send(JSON.stringify(cmd));
  const delivered = await opc.nextFrame(f => f.kind === 'command' && f.id === cmd.id);
  respond(opc, delivered, { ok: true, pong: true, via: 'ws' });
  const resp = await nextFrame(f => f.kind === 'response' && f.replyTo === cmd.id);
  assert.equal(resp.payload.via, 'ws');
});

test('吊销：管理员吊销立即生效（令牌/票据/WS 断开/通知 OPC）；OPC 侧吊销同效', async t => {
  const { relay, opc } = await boot();
  t.after(() => relay.close());
  t.after(() => opc.close());
  const c1 = await setupClient(relay, opc, { permissions: { read: true, dispatch: false, approve: false }, clientName: '待吊销' });
  const c2 = await setupClient(relay, opc, { permissions: { read: true, dispatch: false, approve: false }, clientName: 'OPC 吊销' });

  // 管理员吊销 c1
  const revoke = await api(relay, 'POST', `/clients/${encodeURIComponent(c1.clientId)}/revoke`, { token: ADMIN_TOKEN });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.json.alreadyRevoked, false);
  assert.ok(revoke.json.client.revokedAt);
  const notified = await opc.nextFrame(f => f.kind === 'event' && f.type === 'client.revoked' && f.payload.clientId === c1.clientId);
  assert.equal(notified.payload.clientId, c1.clientId);

  // 立即失效
  assert.equal((await ticketFor(relay, c1.accessToken)).status, 401);
  assert.equal((await api(relay, 'POST', '/command', { token: c1.ticket, body: makeFrame() })).status, 401);
  assert.equal((await api(relay, 'GET', '/events?after=0', { token: c1.ticket })).status, 401);
  // 重复吊销幂等
  const again = await api(relay, 'POST', `/clients/${encodeURIComponent(c1.clientId)}/revoke`, { token: ADMIN_TOKEN });
  assert.equal(again.status, 200);
  assert.equal(again.json.alreadyRevoked, true);

  // 另一个远程端不受影响
  const f = makeFrame({ type: 'ping' });
  const pending = api(relay, 'POST', '/command', { token: c2.ticket, body: f });
  const delivered = await opc.nextFrame(x => x.kind === 'command' && x.id === f.id);
  respond(opc, delivered);
  assert.equal((await pending).status, 200);

  // OPC 通过长连接吊销 c2
  const revokeFrame = makeFrame({ kind: 'command', type: 'client.revoke', payload: { clientId: c2.clientId } });
  opc.send(revokeFrame);
  const ack = await opc.nextFrame(x => x.kind === 'response' && x.replyTo === revokeFrame.id);
  assert.equal(ack.payload.ok, true);
  assert.equal((await ticketFor(relay, c2.accessToken)).status, 401);
  // 不属于本设备的 clientId 被拒
  const bogus = makeFrame({ kind: 'command', type: 'client.revoke', payload: { clientId: 'rc_not_mine' } });
  opc.send(bogus);
  const nack = await opc.nextFrame(x => x.kind === 'response' && x.replyTo === bogus.id);
  assert.equal(nack.payload.error, 'not_found');
});

test('帧大小上限：HTTP 413；WS 超限回 frame_too_large 并断开', async t => {
  const { relay, opc } = await boot();
  t.after(() => relay.close());
  t.after(() => opc.close());
  const client = await setupClient(relay, opc, { permissions: { read: true, dispatch: false, approve: false } });

  const huge = makeFrame({ type: 'ping', payload: { blob: 'x'.repeat(PROTOCOL.limits.maxFrameBytes) } });
  const httpRes = await api(relay, 'POST', '/command', { token: client.ticket, body: huge });
  assert.equal(httpRes.status, 413);
  assert.equal(httpRes.json.error, 'frame_too_large');

  // WS 帧略超上限（低于 maxPayload 缓冲，保证能进到我们的检查）
  const big = JSON.stringify({ ...makeFrame({ type: 'ping' }), payload: { blob: 'y'.repeat(PROTOCOL.limits.maxFrameBytes + 100) } });
  opc.sendRaw(big);
  const err = await opc.nextFrame(f => f.kind === 'response' && f.payload?.error === 'frame_too_large', 3000);
  assert.equal(err.payload.error, 'frame_too_large');
  const closed = await opc.closed;
  assert.equal(closed.code, 1009);
});

test('未认证的 OPC 连接不发 opc.hello：超时被断开', async t => {
  const relay = await startRelay({ helloTimeoutMs: 150 });
  t.after(() => relay.close());
  const ws = new WebSocket(`${relay.url.replace(/^http/, 'ws')}/opc`);
  const closed = await new Promise(resolve => {
    ws.addEventListener('close', ev => resolve({ code: ev.code, reason: ev.reason }));
    ws.addEventListener('error', () => {});
  });
  assert.equal(closed.code, 4400);
});

test('中继重启：设备登记与已配对远程端保留，旧票据失效需重新换票', async t => {
  const dataDir = tempDataDir();
  const relay1 = await startRelay({ dataDir });
  const keys = makeDeviceKeys();
  await registerDevice(relay1, { deviceId: 'dev-1', name: '测试 OPC', publicKey: keys.publicKeyBase64 });
  const opc1 = await connectOpc(relay1, { deviceId: 'dev-1', privateKey: keys.privateKey });
  const client = await setupClient(relay1, opc1, { permissions: { read: true, dispatch: false, approve: false } });
  opc1.close();
  await opc1.closed;
  await relay1.close();

  const relay2 = await startRelay({ dataDir });
  t.after(() => relay2.close());
  const opc2 = await connectOpc(relay2, { deviceId: 'dev-1', privateKey: keys.privateKey });
  t.after(() => opc2.close());
  assert.equal(opc2.helloResponse.payload.ok, true);

  // 旧票据是内存态，重启后失效；访问令牌落盘（摘要），重新换票即可继续用
  const oldTicket = await api(relay2, 'POST', '/command', { token: client.ticket, body: makeFrame() });
  assert.equal(oldTicket.status, 401);
  const fresh = await ticketFor(relay2, client.accessToken);
  assert.equal(fresh.status, 200);
  const frame = makeFrame({ type: 'ping' });
  const pending = api(relay2, 'POST', '/command', { token: fresh.json.ticket, body: frame });
  const delivered = await opc2.nextFrame(f => f.kind === 'command' && f.id === frame.id);
  respond(opc2, delivered);
  assert.equal((await pending).status, 200);
});

test('客户端未配对时不能配对未下发的码；pair.create 校验 codeHash/有效期/权限', async t => {
  const { relay, opc } = await boot({ pairCodeTtlMs: 60_000 });
  t.after(() => relay.close());
  t.after(() => opc.close());

  const badHash = makeFrame({ kind: 'command', type: 'pair.create', payload: { codeHash: 'abc', expiresAt: Date.now() + 1000, permissions: { read: true, dispatch: false, approve: false } } });
  opc.send(badHash);
  assert.equal((await opc.nextFrame(f => f.kind === 'response' && f.replyTo === badHash.id)).payload.error, 'invalid_payload');

  const past = makeFrame({ kind: 'command', type: 'pair.create', payload: { codeHash: 'a'.repeat(64), expiresAt: Date.now() - 1, permissions: { read: true, dispatch: false, approve: false } } });
  opc.send(past);
  assert.equal((await opc.nextFrame(f => f.kind === 'response' && f.replyTo === past.id)).payload.error, 'invalid_payload');

  const tooLong = makeFrame({ kind: 'command', type: 'pair.create', payload: { codeHash: 'a'.repeat(64), expiresAt: Date.now() + 120_000, permissions: { read: true, dispatch: false, approve: false } } });
  opc.send(tooLong);
  assert.equal((await opc.nextFrame(f => f.kind === 'response' && f.replyTo === tooLong.id)).payload.error, 'invalid_payload');

  const badPerm = makeFrame({ kind: 'command', type: 'pair.create', payload: { codeHash: 'a'.repeat(64), expiresAt: Date.now() + 1000, permissions: { read: true } } });
  opc.send(badPerm);
  assert.equal((await opc.nextFrame(f => f.kind === 'response' && f.replyTo === badPerm.id)).payload.error, 'invalid_payload');

  // 中继内部状态里没有落任何配对码明文（codes 只有摘要 key）
  for (const key of relay.pairing.codes.keys()) {
    assert.match(key, /^[0-9a-f]{64}$/);
  }
});

test('协议签名串与 shared/remote-relay.ts 镜像一致（此处断言 relay 侧实现本身稳定）', () => {
  assert.equal(opcHelloSigningString({ deviceId: 'dev-1', ts: 1, nonce: 'abcdefgh' }), 'opc-hello-v1\ndev-1\n1\nabcdefgh');
  assert.ok(crypto.randomUUID().length > 0);
});
