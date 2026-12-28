/**
 * SSE 写缓冲（R-07）。
 *
 * 背景：SSE 端点直接 `res.write()` 并忽略返回值。Node 的 `res.write()` 在写缓冲
 * 超过高水位时返回 `false`，此后继续写只会让内存里的缓冲持续增长 —— 慢客户端 /
 * 半开连接会把服务端拖到 OOM。正确做法是：返回 `false` 后把后续帧排进队列，
 * 等 `drain` 事件再按序续写。
 *
 * 设计约束：
 *   · **不引入 `await`**：重连端点必须保持「replay → isFinished → subscribe」
 *     的同步顺序（R-01 契约，见 verify-sse-backpressure 的静态断言）。
 *   · 正常客户端逐字节行为不变：队列为空且未背压时直接 `res.write(frame)`。
 *   · 队列有界：超过帧数或字节上限就主动 `res.end()` 断开慢客户端（前端会走
 *     既有重连/回放路径），不无限吃内存。
 *   · 独立成文件而非内联路由：闸门可直接 import 函数本体，用假 res 做纯单测。
 */
export interface SseWritable {
  write(chunk: string): boolean;
  once(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
  end(): unknown;
  writableEnded?: boolean;
  destroyed?: boolean;
}

export interface SseWriterOptions {
  /** 背压期间最多排队多少帧，默认 512（env OPC_SSE_MAX_QUEUED_FRAMES 可覆盖） */
  maxQueuedFrames?: number;
  /** 背压期间最多排队多少字节，默认 2MB（env OPC_SSE_MAX_QUEUED_BYTES 可覆盖） */
  maxQueuedBytes?: number;
}

export interface SseWriter {
  /** 写一帧；背压时入队，超限时断开连接（后续写入被忽略） */
  write(frame: string): void;
  /** 优雅收尾：先把队列冲完再 `res.end()`（队列为空且无背压时立即结束） */
  end(): void;
  /** 放弃：清空队列、摘掉 drain 监听（客户端已断开 / 路由 cleanup），不调 `res.end()` */
  close(): void;
  pendingFrames(): number;
  pendingBytes(): number;
  isClosed(): boolean;
}

const DEFAULT_MAX_QUEUED_FRAMES = 512;
const DEFAULT_MAX_QUEUED_BYTES = 2 * 1024 * 1024;

function envPositiveInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

export function createSseWriter(res: SseWritable, opts: SseWriterOptions = {}): SseWriter {
  const maxFrames =
    opts.maxQueuedFrames ?? envPositiveInt('OPC_SSE_MAX_QUEUED_FRAMES', DEFAULT_MAX_QUEUED_FRAMES);
  const maxBytes =
    opts.maxQueuedBytes ?? envPositiveInt('OPC_SSE_MAX_QUEUED_BYTES', DEFAULT_MAX_QUEUED_BYTES);

  interface QueuedFrame {
    frame: string;
    bytes: number;
  }

  const queue: QueuedFrame[] = [];
  let queuedBytes = 0;
  let closed = false;
  let ending = false;
  let waitingDrain = false;
  let drainAttached = false;

  const canWrite = () => !closed && !res.writableEnded && !res.destroyed;

  function attachDrain() {
    if (drainAttached || closed) return;
    drainAttached = true;
    res.once('drain', onDrain);
  }

  function detachDrain() {
    if (!drainAttached) return;
    drainAttached = false;
    res.off('drain', onDrain);
  }

  function markClosed() {
    closed = true;
    queue.length = 0;
    queuedBytes = 0;
    waitingDrain = false;
    detachDrain();
  }

  function finishRes() {
    markClosed();
    try {
      if (!res.writableEnded) res.end();
    } catch {
      /* 连接已断：收尾失败无需再抛 */
    }
  }

  function onDrain() {
    detachDrain();
    waitingDrain = false;
    if (closed) return;
    flush();
  }

  function flush() {
    while (queue.length > 0 && !closed) {
      if (!canWrite()) {
        markClosed();
        return;
      }
      const item = queue.shift()!;
      queuedBytes -= item.bytes;
      let okWrite = true;
      try {
        okWrite = res.write(item.frame);
      } catch {
        markClosed();
        return;
      }
      if (!okWrite) {
        waitingDrain = true;
        attachDrain();
        return;
      }
    }
    // 队列已空：若调用方要求收尾（end）且不在等 drain，则真正结束连接
    if (!closed && ending && queue.length === 0 && !waitingDrain) {
      finishRes();
    }
  }

  return {
    write(frame: string) {
      if (closed || ending) return;
      if (!canWrite()) {
        markClosed();
        return;
      }
      // 正在背压（上一帧返回 false）或已有积压：只能入队，保持顺序
      if (waitingDrain || queue.length > 0) {
        const bytes = Buffer.byteLength(frame, 'utf8');
        if (queue.length + 1 > maxFrames || queuedBytes + bytes > maxBytes) {
          // 队列超限：主动断开慢客户端，让前端走重连/回放，而不是无限吃内存
          finishRes();
          return;
        }
        queue.push({ frame, bytes });
        queuedBytes += bytes;
        return;
      }
      // 正常路径：直接写；返回 false 说明高水位已到，后续帧必须排队等 drain
      let okWrite = true;
      try {
        okWrite = res.write(frame);
      } catch {
        markClosed();
        return;
      }
      if (!okWrite) {
        waitingDrain = true;
        attachDrain();
      }
    },

    end() {
      if (closed || ending) return;
      ending = true;
      if (queue.length === 0 && !waitingDrain) {
        finishRes();
        return;
      }
      // 有积压或在等 drain：由 flush / onDrain 在队列冲完后调用 finishRes
      if (waitingDrain) attachDrain();
    },

    close() {
      markClosed();
    },

    pendingFrames: () => queue.length,
    pendingBytes: () => queuedBytes,
    isClosed: () => closed,
  };
}
