/**
 * 重做 P1：RunSupervisor —— 全系统**唯一**判断「这一轮还活着吗」的地方（方案 §4.2）。
 *
 * 规则（与 Codex / Hermes 现行做法一致）：
 *   · 只按空闲判死：任何 Agent 事件都重置空闲窗口（默认 ENGINE_IDLE_TIMEOUT_MS）。
 *   · 等待审批期间**暂停**空闲计时；审批本身默认不设超时（R-16：显式传
 *     `permissionWaitMs` 才在到期时自动拒绝并中止，终态 `permission_timeout`）。
 *   · 端口可声明启动看门狗 `startupStallMs`：从尝试开始到首个实质事件（非 init /
 *     capability / note）超时即判「这个进程没起来」，按可重试错误（startup_timeout）
 *     关掉会话换新进程重来（WorkBuddy CLI 启动期死锁的兜底）。
 *   · 默认**没有总时长上限**；只有调用方显式传 budgetMs（定时任务）才生效。
 *   · 可恢复错误先指数退避重试：
 *       - 端口抛 PortError 且 retryable=true（端口担保重来安全）；或
 *       - 归类为 network 且本次尝试**还没有任何实质产出**（避免重复执行工具）。
 *   · 只有两种情况会停：用户取消，或 Agent 自己结束。界面连接与本模块无关。
 *
 * 本模块不认识任何厂商、不读 env、不直接用 setTimeout（计时一律走注入的 Clock）。
 */
import type { AgentEvent, PermissionDecision } from '../agents/types.js';
import { classifyErrorMessage } from '../../shared/diagnostics.js';
import {
  ENGINE_IDLE_TIMEOUT_MS,
  ENGINE_RETRY_BASE_MS,
  ENGINE_RETRY_MAX,
  ENGINE_RETRY_MAX_DELAY_MS,
} from '../../shared/timing.js';
import { realClock, type Clock, type TimerHandle } from './clock.js';
import {
  PortError,
  type AgentPort,
  type OpenContext,
  type PortSession,
  type PromptBlock,
  type RunErrorClass,
  type RunOutcome,
  type RunState,
} from './types.js';

export interface SuperviseOptions {
  /** 空闲窗口；<= 0 或非有限值 = 不判空闲（仅测试 / 用户显式关闭） */
  idleMs?: number;
  /** 总预算；缺省 = 不限（定时任务才传） */
  budgetMs?: number;
  retryMax?: number;
  retryBaseMs?: number;
  retryMaxDelayMs?: number;
  /** 启动卡死看门狗；未设则读端口声明的 `startupStallMs`；<= 0 / 非有限 = 不启用 */
  startupStallMs?: number;
  /**
   * R-16：审批等待超时；未设 / <= 0 / 非有限 = 不限时（默认，保持现契约）。
   * 到期对仍挂起的审批自动拒绝（reasonCode = timeout）并中止本轮。
   */
  permissionWaitMs?: number;
  clock?: Clock;
}

export interface StateDetail {
  attempt: number;
  errorClass?: RunErrorClass;
  message?: string;
  /** 正在等待重试时给出「重连 n/N」 */
  retry?: { attempt: number; max: number; delayMs: number };
}

export interface SuperviseHooks {
  onState?(state: RunState, detail: StateDetail): void;
  onEvent?(event: AgentEvent): void;
  onResumeToken?(token: string | null): void;
  /**
   * R-19：一条待审批请求已有结论（用户答复 / R-16 超时自动拒绝 / 本轮收尾失效）。
   * 由 RunService 落库到 permission_requests（approved / denied / expired / interrupted）。
   * 回调失败不影响审批链本身。
   */
  onPermissionResolved?(requestId: string, decision: PermissionDecision): void;
}

export interface SupervisedRun {
  readonly done: Promise<RunOutcome>;
  respondPermission(requestId: string, decision: PermissionDecision): boolean;
  cancel(): void;
  state(): RunState;
}

/** 第 n 次重试（n 从 1 起）的退避时长 */
export function retryDelayMs(retryNo: number, baseMs: number, capMs: number): number {
  return Math.min(capMs, baseMs * 2 ** Math.max(0, retryNo - 1));
}

/** 不算「实质产出」的控制类事件：它们出现后重试仍然安全 */
const CONTROL_EVENTS: ReadonlySet<AgentEvent['type']> = new Set<AgentEvent['type']>(['init', 'capability']);

/**
 * 启动看门狗**不**算「进程已经活过来」的事件：控制事件 + 端口自己的等待说明
 * （`note` 是 waitNote 定时器推的，不代表 Agent 有任何产出）。其余任何事件都算。
 */
const STALL_IGNORED_EVENTS: ReadonlySet<AgentEvent['type']> = new Set<AgentEvent['type']>([
  'init',
  'capability',
  'note',
]);

const RETRYABLE_CLASSES: ReadonlySet<RunErrorClass> = new Set<RunErrorClass>(['network']);

type Stop =
  | { kind: 'idle' }
  | { kind: 'budget' }
  | { kind: 'cancel' }
  | { kind: 'permission_timeout' };

class Aborted extends Error {
  constructor() {
    super('aborted');
    this.name = 'Aborted';
  }
}

/** p 与 signal 赛跑：signal 中止即以 Aborted 拒绝（端口不响应 signal 时的兜底）。 */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.reject(new Aborted());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Aborted());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      v => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      e => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      }
    );
  });
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function supervise(
  port: AgentPort,
  open: OpenContext,
  input: PromptBlock[],
  hooks: SuperviseHooks = {},
  opts: SuperviseOptions = {}
): SupervisedRun {
  const clock = opts.clock ?? realClock;
  const idleMs = opts.idleMs ?? ENGINE_IDLE_TIMEOUT_MS;
  const retryMax = opts.retryMax ?? ENGINE_RETRY_MAX;
  const retryBase = opts.retryBaseMs ?? ENGINE_RETRY_BASE_MS;
  const retryCap = opts.retryMaxDelayMs ?? ENGINE_RETRY_MAX_DELAY_MS;
  const stallRaw = opts.startupStallMs ?? port.startupStallMs ?? 0;
  const startupStallMs = stallRaw > 0 && Number.isFinite(stallRaw) ? stallRaw : 0;
  const waitRaw = opts.permissionWaitMs ?? 0;
  const permissionWaitMs = waitRaw > 0 && Number.isFinite(waitRaw) ? waitRaw : 0;

  let state: RunState = 'queued';
  let session: PortSession | null = null;
  let stop: Stop | null = null;
  let attemptAbort: AbortController | null = null;
  let idleTimer: TimerHandle | null = null;
  let stallTimer: TimerHandle | null = null;
  let attemptStalled = false;
  let budgetTimer: TimerHandle | null = null;
  let permissionTimer: TimerHandle | null = null;
  let wakeRetrySleep: (() => void) | null = null;
  let attempt = 0;
  let totalEvents = 0;
  let resumeToken: string | null = open.resumeToken ?? null;
  const pendingPermissions = new Set<string>();

  // 读闭包变量一律走函数：避免 TS 把 let 变量在 await 之间错误收窄
  const currentStop = (): Stop | null => stop;
  const currentState = (): RunState => state;
  const currentSession = (): PortSession | null => session;

  const setState = (next: RunState, detail: Omit<Partial<StateDetail>, 'attempt'> = {}): void => {
    state = next;
    hooks.onState?.(next, { attempt, ...detail });
  };

  const halt = (s: Stop): void => {
    if (stop) return;
    stop = s;
    attemptAbort?.abort();
    wakeRetrySleep?.();
  };

  const disarmIdle = (): void => {
    idleTimer?.cancel();
    idleTimer = null;
  };

  const disarmStall = (): void => {
    stallTimer?.cancel();
    stallTimer = null;
  };

  const disarmPermission = (): void => {
    permissionTimer?.cancel();
    permissionTimer = null;
  };

  /**
   * R-16：审批等待超时（只在调用方显式配置 permissionWaitMs > 0 时启用）。
   * 从进入 awaiting_permission 的首个待审批请求起表；所有挂起请求都答复后
   * disarm，下一次进入审批重新计时（不累计）。
   * 到期：对仍挂起的每个 requestId 走正常答复通道发 deny（reasonCode = timeout），
   * 再 halt 兜底 —— 端口不响应答复时按取消路径 abort + cancel + close。
   */
  const armPermission = (): void => {
    disarmPermission();
    if (!(permissionWaitMs > 0)) return;
    permissionTimer = clock.after(permissionWaitMs, () => {
      permissionTimer = null;
      if (stop || pendingPermissions.size === 0) return;
      const s = currentSession();
      const ids = [...pendingPermissions];
      const decision: PermissionDecision = {
        behavior: 'deny',
        reasonCode: 'timeout',
        message: 'permission_wait_timeout',
      };
      for (const id of ids) {
        if (s) {
          try {
            s.respondPermission(id, decision);
          } catch {
            /* 端口答复失败不影响下面的中止兜底与落库收口 */
          }
        }
        try {
          hooks.onPermissionResolved?.(id, decision);
        } catch {
          /* 落库失败不影响中止 */
        }
      }
      pendingPermissions.clear();
      halt({ kind: 'permission_timeout' });
    });
  };

  /**
   * 启动看门狗：从一次尝试开始计时，直到首个实质事件出现。
   * 到点仍只有控制事件 / 等待说明 → 记 `attemptStalled` 并中止本次尝试，
   * 下面的 catch 把它归成可重试的 startup_timeout（换新进程重来）。
   */
  const armStall = (): void => {
    disarmStall();
    if (!startupStallMs) return;
    stallTimer = clock.after(startupStallMs, () => {
      stallTimer = null;
      if (stop) return;
      attemptStalled = true;
      attemptAbort?.abort();
    });
  };

  const armIdle = (): void => {
    disarmIdle();
    // 审批期间暂停：人离开多久都不算 Agent 卡死
    if (pendingPermissions.size > 0) return;
    if (!(idleMs > 0) || !Number.isFinite(idleMs)) return;
    idleTimer = clock.after(idleMs, () => halt({ kind: 'idle' }));
  };

  if (typeof opts.budgetMs === 'number' && opts.budgetMs > 0 && Number.isFinite(opts.budgetMs)) {
    budgetTimer = clock.after(opts.budgetMs, () => halt({ kind: 'budget' }));
  }

  const sleep = (ms: number): Promise<void> =>
    new Promise<void>(resolve => {
      const t = clock.after(ms, () => {
        wakeRetrySleep = null;
        resolve();
      });
      wakeRetrySleep = () => {
        t.cancel();
        wakeRetrySleep = null;
        resolve();
      };
    });

  const safeClose = async (s: PortSession | null): Promise<void> => {
    if (!s) return;
    try {
      await s.close();
    } catch {
      /* 关闭失败不改变结论 */
    }
  };

  const finish = async (
    final: RunOutcome['state'],
    err: { cls: RunErrorClass; message: string } | null
  ): Promise<RunOutcome> => {
    budgetTimer?.cancel();
    budgetTimer = null;
    disarmIdle();
    disarmStall();
    disarmPermission();
    // R-19：本轮收尾时仍挂着的审批请求没有结论 —— 落「失效（interrupted）」，
    // 不能让它们永远停在 pending（例如用户取消、空闲超时、预算超限、端口结束）。
    if (pendingPermissions.size > 0) {
      const ids = [...pendingPermissions];
      pendingPermissions.clear();
      const decision: PermissionDecision = {
        behavior: 'deny',
        reasonCode: 'cancelled',
        message: 'run_ended',
      };
      for (const id of ids) {
        try {
          hooks.onPermissionResolved?.(id, decision);
        } catch {
          /* 落库失败不影响收尾 */
        }
      }
    }
    const s = currentSession();
    if (final !== 'completed' && s) {
      try {
        await s.cancel();
      } catch {
        /* 进程已退出等：不影响结论 */
      }
    }
    await safeClose(s);
    session = null;
    setState(final, err ? { errorClass: err.cls, message: err.message } : {});
    return {
      state: final,
      ...(err ? { errorClass: err.cls, errorMessage: err.message } : {}),
      attempts: attempt,
      events: totalEvents,
      resumeToken,
    };
  };

  const finishStopped = (s: Stop): Promise<RunOutcome> => {
    if (s.kind === 'cancel') return finish('cancelled', null);
    if (s.kind === 'permission_timeout') {
      return finish('failed', {
        cls: 'permission_timeout',
        message: `等待审批超过 ${Math.max(1, Math.round(permissionWaitMs / 60000))} 分钟，已自动拒绝并中止`,
      });
    }
    if (s.kind === 'budget') {
      return finish('failed', {
        cls: 'budget_exceeded',
        message: `已达到本次运行的时长预算（${Math.round((opts.budgetMs ?? 0) / 60000)} 分钟）`,
      });
    }
    return finish('failed', {
      cls: 'idle_timeout',
      message: `${Math.max(1, Math.round(idleMs / 60000))} 分钟内没有任何活动，已中止`,
    });
  };

  const run = async (): Promise<RunOutcome> => {
    while (true) {
      const stopped = currentStop();
      if (stopped) return finishStopped(stopped);

      attempt += 1;
      pendingPermissions.clear();
      attemptStalled = false;
      setState('starting');

      const ac = new AbortController();
      attemptAbort = ac;
      let outputEvents = 0;
      let ended: 'done' | 'end' | 'error' = 'end';
      let lastError: { cls: RunErrorClass; message: string } | null = null;
      let retryable = false;

      armIdle(); // open 阶段同样受空闲窗口约束（卡在建会话 = 无活动）
      armStall(); // 启动卡死看门狗同样从 open 阶段起算
      try {
        let s = currentSession();
        if (!s) {
          // signal 交给端口：卡在握手（initialize / session/new）时也能被中止，
          // 否则 abort 只是「引擎不再等」，进程会留在那里。
          s = await raceAbort(port.open({ ...open, resumeToken, signal: ac.signal }), ac.signal);
          session = s;
        }
        setState('running');
        armIdle();
        const iterator = s.send(input, ac.signal)[Symbol.asyncIterator]();
        try {
          while (true) {
            const step = await raceAbort(iterator.next(), ac.signal);
            if (step.done) break;
            const ev = step.value;
            totalEvents += 1;
            // 首个实质事件到达 → 进程确实活过来了，撤掉启动看门狗
            if (stallTimer && !STALL_IGNORED_EVENTS.has(ev.type)) disarmStall();

            if (ev.type === 'permission_request') {
              pendingPermissions.add(ev.requestId);
              disarmIdle();
              if (currentState() !== 'awaiting_permission') setState('awaiting_permission');
              // 首个待审批请求起表；同时挂多条时共用同一只表，不各自累计
              if (!permissionTimer) armPermission();
            } else {
              if (currentState() === 'awaiting_permission' && pendingPermissions.size === 0) {
                setState('running');
              }
              armIdle();
            }

            if (ev.type === 'init' && ev.resumeToken !== undefined) {
              resumeToken = ev.resumeToken ?? null;
              hooks.onResumeToken?.(resumeToken);
            }

            hooks.onEvent?.(ev);

            if (ev.type === 'done') {
              ended = 'done';
              break;
            }
            if (ev.type === 'error') {
              const cls = classifyErrorMessage(ev.message);
              lastError = { cls, message: ev.message };
              retryable = RETRYABLE_CLASSES.has(cls) && outputEvents === 0;
              ended = 'error';
              break;
            }
            if (!CONTROL_EVENTS.has(ev.type)) outputEvents += 1;
          }
        } finally {
          void Promise.resolve(iterator.return?.(undefined)).catch(() => {});
        }
      } catch (err) {
        if (attemptStalled && !currentStop()) {
          // 看门狗触发：进程起来了但一个实质事件都没有（WorkBuddy CLI 认证/配置刷新死锁等）。
          // 不是用户取消、也不是「Agent 没输出」，归成可重试错误换新进程重来。
          ended = 'error';
          lastError = {
            cls: 'startup_timeout',
            message: `启动超时：${Math.max(1, Math.round(startupStallMs / 1000))} 秒内没有任何输出（CLI 可能卡在认证或配置刷新）`,
          };
          retryable = true;
        } else if (err instanceof Aborted || currentStop()) {
          // 由 halt() 触发：落到循环顶部按 stop 收尾
        } else if (err instanceof PortError) {
          ended = 'error';
          lastError = { cls: err.diagnostic ?? classifyErrorMessage(err.message), message: err.message };
          retryable = err.retryable;
        } else {
          ended = 'error';
          const message = messageOf(err);
          const cls = classifyErrorMessage(message);
          lastError = { cls, message };
          retryable = RETRYABLE_CLASSES.has(cls) && outputEvents === 0;
        }
      } finally {
        disarmIdle();
        disarmStall();
        disarmPermission();
        attemptAbort = null;
      }

      const stoppedNow = currentStop();
      if (stoppedNow) return finishStopped(stoppedNow);

      if (ended === 'done') return finish('completed', null);
      if (ended === 'end') {
        return outputEvents > 0
          ? finish('completed', null)
          : finish('failed', { cls: 'empty', message: 'Agent 没有任何输出就结束了' });
      }

      // ended === 'error'
      const err = lastError ?? { cls: 'unknown' as RunErrorClass, message: '未知错误' };
      const retryNo = attempt; // 已失败的尝试次数 = 即将进行的第 retryNo 次重试
      if (retryable && retryNo <= retryMax) {
        // 会话可能已坏：释放后下次带 resumeToken 重新 open
        await safeClose(currentSession());
        session = null;
        if (err.cls === 'startup_timeout') {
          // 这次进程压根没起来：它临时生成的续接令牌在 CLI 侧不存在，重试回到本轮开头的令牌
          resumeToken = open.resumeToken ?? null;
          hooks.onResumeToken?.(resumeToken);
        }
        const delayMs = retryDelayMs(retryNo, retryBase, retryCap);
        hooks.onState?.(currentState(), {
          attempt,
          errorClass: err.cls,
          message: err.message,
          retry: { attempt: retryNo, max: retryMax, delayMs },
        });
        await sleep(delayMs);
        continue;
      }
      return finish('failed', err);
    }
  };

  const done = run().catch(err =>
    finish('failed', { cls: 'port_error', message: `引擎内部错误：${messageOf(err)}` })
  );

  return {
    done,
    state: () => state,
    cancel: () => halt({ kind: 'cancel' }),
    respondPermission(requestId, decision) {
      const s = session;
      if (!s || !pendingPermissions.has(requestId)) return false;
      const hit = s.respondPermission(requestId, decision);
      if (!hit) return false;
      pendingPermissions.delete(requestId);
      try {
        hooks.onPermissionResolved?.(requestId, decision);
      } catch {
        /* 落库失败不影响答复本身 */
      }
      if (pendingPermissions.size === 0) {
        disarmPermission();
        if (state === 'awaiting_permission') {
          setState('running');
          armIdle();
        }
      }
      return true;
    },
  };
}
