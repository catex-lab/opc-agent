/**
 * 重做 P1：ProcessHost —— 进程与数据根互斥（方案 §4.4）。
 *
 * 要解决的问题（C1/C2）：探测 / canary / 模型枚举另起同一个 CLI，与正在跑的会话
 * 抢同一个数据目录的锁（WorkBuddy 的 `Lock file is already being held`）。
 *
 * 规则：
 *   · 同一个数据根同一时间只允许一个**会话级**使用者（KeyedMutex 排队）。
 *   · 数据根被会话占用期间，探测只许做只读检查（probeMode = 'readonly'），
 *     完整探测排到空闲之后。
 *
 * 进程树清理（taskkill /T /F 等）P4 从 adapters/cli.ts 的 terminateGracefully 迁入；
 * P1 只提供互斥与探测让路，避免在骨架阶段改动既有 CLI 通道。
 */
import path from 'node:path';

/** 按 key 串行的异步互斥锁。release 幂等。 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly occupancy = new Map<string, number>();

  acquire(key: string): Promise<() => void> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let unlock!: () => void;
    const mine = new Promise<void>(resolve => {
      unlock = resolve;
    });
    const tail = prev.then(() => mine);
    this.tails.set(key, tail);
    this.occupancy.set(key, (this.occupancy.get(key) ?? 0) + 1);

    return prev.then(() => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const n = (this.occupancy.get(key) ?? 1) - 1;
        if (n <= 0) this.occupancy.delete(key);
        else this.occupancy.set(key, n);
        if (this.tails.get(key) === tail) this.tails.delete(key);
        unlock();
      };
    });
  }

  /** 有持有者或排队者 */
  isBusy(key: string): boolean {
    return (this.occupancy.get(key) ?? 0) > 0;
  }
}

/** 数据根 → 互斥 key。没有数据目录信息时按 Agent 归并（保守：同 Agent 互斥）。 */
export function dataRootKey(agentId: string, dataDir?: string | null, platform: NodeJS.Platform = process.platform): string {
  if (!dataDir) return `agent:${agentId}`;
  const abs = path.resolve(dataDir);
  return `dir:${platform === 'win32' ? abs.toLowerCase() : abs}`;
}

export type ProbeMode = 'full' | 'readonly';

export class ProcessHost {
  readonly locks = new KeyedMutex();

  /** 会话级占用一个数据根，fn 结束（含抛错）后释放 */
  async withDataRoot<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const release = await this.locks.acquire(key);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** 探测 / canary 现在能做到哪一步：数据根被占用时只许只读检查，不另起 CLI */
  probeMode(key: string): ProbeMode {
    return this.locks.isBusy(key) ? 'readonly' : 'full';
  }
}

export const processHost = new ProcessHost();
