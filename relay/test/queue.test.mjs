import test from 'node:test';
import assert from 'node:assert/strict';
import { CommandQueue } from '../lib/queue.mjs';
import { makeFrame } from './helpers.mjs';

function makeClock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: ms => (t += ms) };
}

function setup(opts = {}) {
  const clock = makeClock();
  const queue = new CommandQueue({ maxQueue: 100, queueTtlMs: 30 * 60_000, now: clock.now, ...opts });
  return { clock, queue };
}

test('离线入队：按 clientId+frame.id 幂等，重复入队不新增条目', () => {
  const { queue } = setup();
  const frame = makeFrame({ type: 'chat.send', payload: { message: 'hi' } });
  const a = queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame });
  assert.equal(a.ok, true);
  assert.equal(a.duplicate, false);
  assert.equal(a.entry.state, 'queued');
  assert.equal(a.entry.deadline, a.entry.enqueuedAt + 30 * 60_000);
  const b = queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame });
  assert.equal(b.duplicate, true);
  assert.equal(b.entry.seq, a.entry.seq);
  assert.equal(queue.counts().queued, 1);
  // 不同远程端用同一个 id 互不影响
  const c = queue.enqueue({ clientId: 'c2', deviceId: 'dev-1', frame });
  assert.equal(c.duplicate, false);
  assert.equal(queue.counts().queued, 2);
});

test('离线队列上限：满了返回 queue_full', () => {
  const { queue } = setup({ maxQueue: 2 });
  assert.equal(queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame: makeFrame() }).ok, true);
  assert.equal(queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame: makeFrame() }).ok, true);
  const third = queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame: makeFrame() });
  assert.equal(third.ok, false);
  assert.equal(third.error, 'queue_full');
});

test('投递顺序：按入队顺序；过期条目判 opc_offline_expired 且不投递', () => {
  const { queue, clock } = setup({ queueTtlMs: 1_000 });
  const f1 = makeFrame({ type: 'agents.list' });
  const f2 = makeFrame({ type: 'run.status' });
  const e1 = queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame: f1 }).entry;
  clock.advance(100);
  const e2 = queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame: f2 }).entry;
  clock.advance(950); // e1 已过期（1000ms），e2 还剩 50ms
  const { deliver, expired } = queue.takeDeliverable('dev-1', clock.now());
  assert.deepEqual(expired.map(e => e.frame.id), [f1.id]);
  assert.deepEqual(deliver.map(e => e.frame.id), [f2.id]);
  const expiredEntry = queue.get('c1', f1.id);
  assert.equal(expiredEntry.state, 'done');
  assert.equal(expiredEntry.result.payload.error, 'opc_offline_expired');
  assert.equal(expiredEntry.result.replyTo, f1.id);
  assert.equal(expiredEntry.result.type, 'agents.list');
  // 过期条目不会出现在后续投递里
  clock.advance(60);
  const again = queue.takeDeliverable('dev-1', clock.now());
  assert.equal(again.deliver.length, 0);
  assert.equal(again.expired.length, 1); // e2 也过期了
});

test('回应闭环：sent → done，结果缓存供幂等返回', () => {
  const { queue } = setup();
  const frame = makeFrame({ type: 'ping' });
  const entry = queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame }).entry;
  queue.markSent(entry.key);
  assert.equal(queue.get('c1', frame.id).state, 'sent');
  const response = { v: 1, id: 'resp-1', kind: 'response', type: 'ping', ts: Date.now(), enc: null, replyTo: frame.id, payload: { ok: true, pong: true } };
  queue.complete('c1', frame.id, response);
  assert.equal(queue.get('c1', frame.id).state, 'done');
  const dup = queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.entry.result, response);
  assert.equal(queue.counts().done, 1);
});

test('fail：生成与原请求同 id/type 的错误响应帧', () => {
  const { queue } = setup();
  const frame = makeFrame({ type: 'chat.send' });
  queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame });
  queue.fail('c1', frame.id, 'opc_timeout', '超时');
  const e = queue.get('c1', frame.id);
  assert.equal(e.state, 'done');
  assert.equal(e.result.kind, 'response');
  assert.equal(e.result.replyTo, frame.id);
  assert.equal(e.result.type, 'chat.send');
  assert.deepEqual(e.result.payload, { ok: false, error: 'opc_timeout', message: '超时' });
});

test('断线重投：sent 条目回到 queued 并保持原顺序（重连后靠 id 去重）', () => {
  const { queue, clock } = setup();
  const f1 = makeFrame({ type: 'chat.send' });
  const f2 = makeFrame({ type: 'run.stop' });
  const e1 = queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame: f1 }).entry;
  const e2 = queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame: f2 }).entry;
  queue.markSent(e1.key);
  queue.markSent(e2.key);
  assert.equal(queue.counts().sent, 2);
  const requeued = queue.requeueSent('dev-1', clock.now());
  assert.equal(requeued.length, 2);
  assert.equal(queue.counts().queued, 2);
  const { deliver } = queue.takeDeliverable('dev-1', clock.now());
  assert.deepEqual(deliver.map(e => e.frame.id), [f1.id, f2.id], '重投顺序与入队顺序一致');
  // 别的设备的 sent 不受影响
  const other = queue.enqueue({ clientId: 'c9', deviceId: 'dev-2', frame: makeFrame() }).entry;
  queue.markSent(other.key);
  assert.equal(queue.requeueSent('dev-1', clock.now()).length, 0);
  assert.equal(queue.get('c9', other.frame.id).state, 'sent');
});

test('sent 超时：超过 deadline 判 opc_timeout；sweep 清理已完成的旧结果', () => {
  const { queue, clock } = setup({ queueTtlMs: 1_000 });
  const frame = makeFrame({ type: 'agents.list' });
  const entry = queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame }).entry;
  queue.markSent(entry.key);
  clock.advance(1_001);
  queue.sweep(clock.now());
  const done = queue.get('c1', frame.id);
  assert.equal(done.state, 'done');
  assert.equal(done.result.payload.error, 'opc_timeout');

  // 完成后的结果保留 queueTtlMs（从完成时刻起算），过期后被清掉
  clock.advance(999);
  queue.sweep(clock.now());
  assert.ok(queue.get('c1', frame.id), '保留期内仍在');
  clock.advance(2);
  queue.sweep(clock.now());
  assert.equal(queue.get('c1', frame.id), null, '超过保留期被清理');
});

test('过期后重复同一 id：幂等返回 opc_offline_expired；结果保留期过后同一 id 才按新命令处理', () => {
  const { queue, clock } = setup({ queueTtlMs: 500 });
  const frame = makeFrame({ type: 'ping' });
  queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame });
  clock.advance(600);
  const dup = queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame });
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true, '保留期内同一 id 仍走幂等去重');
  assert.equal(dup.entry.state, 'done');
  assert.equal(dup.entry.result.payload.error, 'opc_offline_expired');
  // 等保留期（完成时刻 + 500ms）也过去，旧记录被清掉，同一 id 才会当新命令
  clock.advance(600);
  const fresh = queue.enqueue({ clientId: 'c1', deviceId: 'dev-1', frame });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.duplicate, false);
  assert.equal(fresh.entry.state, 'queued');
});
