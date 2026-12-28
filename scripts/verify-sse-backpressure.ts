/**
 * R-07 SSE 背压与限速写缓冲契约验证。
 *
 * 为什么值得单独测：慢客户端下 `res.write()` 返回 false 后继续直写，服务端
 * 内存会无界增长；而「看起来写成功了」在真机上要等到 OOM 才暴露。用假 res
 * 精确制造背压、drain、再次背压、超限与断开，逐条断言顺序、不丢不重、有界。
 * 同时钉住 R-01 的同步契约：重连端点 replay→subscribe 之间不许出现 await。
 *
 * 运行：npx tsx scripts/verify-sse-backpressure.ts
 */
import { readFileSync } from 'node:fs';
import { createSseWriter, type SseWritable } from '../server/sse-write.js';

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

class FakeRes implements SseWritable {
  written: string[] = [];
  endCalls = 0;
  writableEnded = false;
  destroyed = false;
  private listeners = new Map<string, Set<() => void>>();
  private writeReturns: boolean | ((chunk: string, index: number) => boolean);
  private throwsOnWrite: boolean;

  constructor(
    writeReturns: boolean | ((chunk: string, index: number) => boolean) = true,
    throwsOnWrite = false
  ) {
    this.writeReturns = writeReturns;
    this.throwsOnWrite = throwsOnWrite;
  }

  setWriteReturns(v: boolean | ((chunk: string, index: number) => boolean)) {
    this.writeReturns = v;
  }

  write(chunk: string): boolean {
    if (this.writableEnded || this.destroyed) throw new Error('write after end');
    if (this.throwsOnWrite) throw new Error('socket closed');
    this.written.push(chunk);
    return typeof this.writeReturns === 'function'
      ? this.writeReturns(chunk, this.written.length - 1)
      : this.writeReturns;
  }

  once(event: string, listener: () => void) {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  off(event: string, listener: () => void) {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  end() {
    this.endCalls++;
    this.writableEnded = true;
    return this;
  }

  emit(event: string) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) fn();
  }

  listenerCount(event: string) {
    return this.listeners.get(event)?.size ?? 0;
  }
}

const f = (s: string) => `data: ${s}\n\n`;

// ── 1. 正常客户端：无背压时逐帧直写，零排队 ─────────────────────────
{
  const res = new FakeRes(true);
  const w = createSseWriter(res);
  const frames = [f('A'), f('B'), f('C')];
  for (const frame of frames) w.write(frame);
  eq(res.written, frames, '正常路径：帧按序立即写出');
  eq(w.pendingFrames(), 0, '正常路径：无排队');
  eq(res.listenerCount('drain'), 0, '正常路径：不挂 drain 监听');
  eq(res.endCalls, 0, '正常路径：未提前断开');
}

// ── 2. 背压入队 + drain 按序续写（不丢不重） ────────────────────────
{
  const res = new FakeRes(false);
  const w = createSseWriter(res);
  const frames = [f('F1'), f('F2'), f('F3'), f('F4')];
  w.write(frames[0]!);
  eq(res.written, [frames[0]], '背压：首帧直写（已被 Node 缓冲接收）');
  eq(res.listenerCount('drain'), 1, '背压：res.write 返回 false 后挂一次 drain');
  for (const frame of frames.slice(1)) w.write(frame);
  eq(res.written, [frames[0]], '背压：后续帧进入队列，不再直写');
  eq(w.pendingFrames(), 3, '背压：队列帧数准确');
  eq(w.pendingBytes(), frames.slice(1).reduce((n, s) => n + Buffer.byteLength(s), 0), '背压：队列字节数准确');

  res.setWriteReturns(true);
  res.emit('drain');
  eq(res.written, frames, 'drain：队列按序全部吐出，不丢不重');
  eq(w.pendingFrames(), 0, 'drain：队列清空');
  eq(w.pendingBytes(), 0, 'drain：字节计数归零');
  eq(res.listenerCount('drain'), 0, 'drain：监听已摘');
}

// ── 3. 续写过程中再次背压：多轮 drain 仍保持顺序 ────────────────────
{
  // 第 0 次写（F1）返回 false；drain 后第 1 次写（F2）再次返回 false
  const res = new FakeRes((_chunk, index) => index !== 0);
  const w = createSseWriter(res);
  const frames = [f('F1'), f('F2'), f('F3'), f('F4')];
  w.write(frames[0]!);
  for (const frame of frames.slice(1)) w.write(frame);
  eq(w.pendingFrames(), 3, '二次背压前：3 帧在队列');

  res.setWriteReturns((_chunk, index) => index !== 1);
  res.emit('drain');
  eq(res.written, frames.slice(0, 2), '二次背压：首轮 drain 只吐出 F2 后停住');
  eq(w.pendingFrames(), 2, '二次背压：F3/F4 继续排队');
  eq(res.listenerCount('drain'), 1, '二次背压：重新挂一次 drain');

  res.setWriteReturns(true);
  res.emit('drain');
  eq(res.written, frames, '二次背压恢复：剩余帧按序吐出，整体不丢不重');
  eq(w.pendingFrames(), 0, '二次背压恢复：队列清空');
}

// ── 4. close()：放弃队列、摘监听，不主动 end ────────────────────────
{
  const res = new FakeRes(false);
  const w = createSseWriter(res);
  w.write(f('F1'));
  w.write(f('F2'));
  w.write(f('F3'));
  w.close();
  eq(w.pendingFrames(), 0, 'close：清空队列');
  eq(res.listenerCount('drain'), 0, 'close：摘掉 drain 监听');
  eq(res.endCalls, 0, 'close：不主动 end（由路由决定是否收尾连接）');
  eq(w.isClosed(), true, 'close：writer 标记已关闭');
  res.setWriteReturns(true);
  w.write(f('F4'));
  res.emit('drain');
  eq(res.written, [f('F1')], 'close：后续写入与 drain 都不再产生输出');
}

// ── 5. end()：先把积压冲完再结束连接 ───────────────────────────────
{
  const res = new FakeRes(false);
  const w = createSseWriter(res);
  const frames = [f('F1'), f('F2'), f('F3')];
  w.write(frames[0]!);
  w.write(frames[1]!);
  w.write(frames[2]!);
  w.end();
  eq(res.endCalls, 0, 'end：有积压时等 drain，不立刻 end（否则丢队列里的帧）');
  eq(res.listenerCount('drain'), 1, 'end：drain 监听仍在');
  res.setWriteReturns(true);
  res.emit('drain');
  eq(res.written, frames, 'end：drain 后积压帧全部写出');
  eq(res.endCalls, 1, 'end：队列冲完后调用一次 res.end');
  eq(w.isClosed(), true, 'end：结束后 writer 关闭');
}

// ── 6. end()：队列空但仍在等 drain ─────────────────────────────────
{
  const res = new FakeRes(false);
  const w = createSseWriter(res);
  w.write(f('F1'));
  w.end();
  eq(res.endCalls, 0, 'end（仅背压）：先等 drain');
  res.setWriteReturns(true);
  res.emit('drain');
  eq(res.endCalls, 1, 'end（仅背压）：drain 后结束连接');
}

// ── 7. end()：无积压立即结束 ───────────────────────────────────────
{
  const res = new FakeRes(true);
  const w = createSseWriter(res);
  w.write(f('F1'));
  w.end();
  eq(res.endCalls, 1, 'end（无积压）：立即调用一次 res.end');
  w.write(f('F2'));
  eq(res.written, [f('F1')], 'end（无积压）：结束后不再写入');
}

// ── 8. 超限按帧数主动断开 ──────────────────────────────────────────
{
  const res = new FakeRes(false);
  const w = createSseWriter(res, { maxQueuedFrames: 3 });
  w.write(f('F1'));
  w.write(f('F2'));
  w.write(f('F3'));
  w.write(f('F4'));
  eq(w.pendingFrames(), 3, '超限（帧）：到达上限前仍正常排队');
  eq(res.endCalls, 0, '超限（帧）：未提前断开');
  w.write(f('F5'));
  eq(res.endCalls, 1, '超限（帧）：再入一帧就主动 res.end 一次');
  eq(w.isClosed(), true, '超限（帧）：writer 关闭');
  eq(w.pendingFrames(), 0, '超限（帧）：队列清空（不再吃内存）');
  eq(res.listenerCount('drain'), 0, '超限（帧）：监听摘除');
  w.write(f('F6'));
  eq(res.written, [f('F1')], '超限（帧）：断开后拒绝后续写入');
}

// ── 9. 超限按字节主动断开 ──────────────────────────────────────────
{
  const res = new FakeRes(false);
  const w = createSseWriter(res, { maxQueuedBytes: 20 });
  w.write(f('a'.repeat(10)));
  w.write(f('b'.repeat(10)));
  eq(w.pendingBytes(), Buffer.byteLength(f('b'.repeat(10))), '超限（字节）：字节预算按实际帧大小计');
  w.write(f('c'.repeat(11)));
  eq(res.endCalls, 1, '超限（字节）：超出字节上限主动断开');
  eq(w.isClosed(), true, '超限（字节）：writer 关闭');
}

// ── 10. 连接已 destroyed / write 抛错：不炸掉调用方 ────────────────
{
  const res = new FakeRes(true);
  res.destroyed = true;
  const w = createSseWriter(res);
  w.write(f('F1'));
  eq(w.isClosed(), true, '已销毁连接：writer 自行关闭，不往外抛');
  eq(res.written.length, 0, '已销毁连接：不写');
}
{
  const res = new FakeRes(true, true);
  const w = createSseWriter(res);
  w.write(f('F1'));
  eq(w.isClosed(), true, 'write 抛错：被吞住且 writer 关闭');
}

// ── 11. 源码契约：两处路由接入 writer，重连端点保持同步（R-01） ─────
function stripComments(s: string) {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}
{
  const chatRaw = readFileSync(new URL('../server/routes/chat.ts', import.meta.url), 'utf8');
  const chat = stripComments(chatRaw);
  const replayAt = chat.indexOf('runHub.replay(');
  const subscribeAt = chat.indexOf('runHub.subscribe(');
  ok(replayAt >= 0 && subscribeAt > replayAt, 'R-01 契约：replay 在 subscribe 之前');
  const between = chat.slice(replayAt, subscribeAt);
  ok(!/\bawait\b/.test(between), 'R-01 契约：replay 到 subscribe 之间无 await（不得引入新竞态）');
  ok(chat.includes('createSseWriter(res)'), 'R-07 重连端点：接入 createSseWriter');
  ok(!chat.includes('res.write('), 'R-07 重连端点：不再直接写 res.write');
  ok(chat.includes('writer.end()') && chat.includes('writer.close()'), 'R-07 重连端点：收尾与清理都经过 writer');

  const groupRaw = readFileSync(new URL('../server/routes/chat/group.ts', import.meta.url), 'utf8');
  const group = stripComments(groupRaw);
  ok(group.includes('createSseWriter(res)'), 'R-07 群聊路由：接入 createSseWriter');
  ok(!group.includes('res.write('), 'R-07 群聊路由：不再直接写 res.write');
  ok(group.includes('writer.write(') && group.includes('writer.close()') && group.includes('writer.end()'),
    'R-07 群聊路由：sse / emitBlocks / close / end 全走 writer');

  const impl = stripComments(readFileSync(new URL('../server/sse-write.ts', import.meta.url), 'utf8'));
  ok(/=\s*res\.write\(frame\)/.test(impl) && /if \(!okWrite\)/.test(impl),
    'R-07 实现：检查 res.write 返回值并据此进入背压');
  ok(impl.includes("res.once('drain'") && impl.includes('res.off(\'drain\''),
    'R-07 实现：drain 监听一次并在 close 时摘除');
  ok(impl.includes('res.end()') && /maxQueuedFrames|maxQueuedBytes/.test(impl),
    'R-07 实现：队列有界，超时主动断开慢客户端');
}

// ── 结果 ───────────────────────────────────────────────────────────
console.log(`\n${failures.length ? '❌' : '✅'} verify-sse-backpressure：${checks.total - failures.length}/${checks.total} 通过\n`);
if (failures.length) {
  for (const x of failures) console.error(`  · ${x}`);
  console.error('');
  process.exit(1);
}
process.exit(0);
