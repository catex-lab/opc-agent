/**
 * 真实健康度检测（canary）—— 接入架构收敛方案 P1。
 *
 * ## 它解决什么问题
 *
 * 名册状态过去来自探测启发式（二进制在不在、凭据文件在不在、版本号能不能
 * 打出来），它与「真实可用」是两套真相：A222 的登录态失效、A155 的 initialize
 * 超时、antigravity 的钥匙串——全是「猜错」的实例。canary 把状态的定义改成
 * **最近一次真实最小调用**：发一条 `ping`，等首个内容事件即判 OK；失败按
 * 诊断契约（shared/diagnostics）归类。
 *
 * ## 边界（写死）
 *
 * - **消息不落库**：canary 不经过 /api/chat，不写 chat.db。各 CLI 自己的
 *   会话文件由厂商写（每次 canary 会多一个微小会话，TTL 30 分钟限制了量级）；
 * - **工具全拒**：ping 不需要工具，`allowedTools: []` 全部拒绝（SendContext
 *   的排他语义），杜绝「检测时顺手改了用户文件」；
 * - **首个内容事件即中止**：拿到「活着」的证据后立刻 abort，不再烧 token；
 * - **frequency**：自动触发每 Agent 每 TTL 至多一次；手动「重新检测」不受限；
 * - **不假装实时**：两次 canary 之间名册显示的是上次结果，UI 会带时间。
 */

import type { Diagnostic, DiagnosticClass } from '../../shared/diagnostics.js';
import { classifyErrorMessage, authDiagnosticFor, isAcpSessionTimeout } from '../../shared/diagnostics.js';
// H-04：SDK 预算与首字护栏对齐（shared/timing.ts 集中登记）
import { FIRST_TOKEN_TIMEOUT_DEFAULT_MS } from '../../shared/timing.js';
import { registry } from './registry.js';
import { findDef } from './definitions.js';
import { runCliAuthProbe } from './authProbe.js';
import { loadPrefs } from '../preferences.js';
import { resolveStoredModelForAgent } from '../model-routing.js';
import { writerSpecOf } from '../channel-writers.js';
import { channelModelEntriesFor } from '../model-channels.js';

/** 自动检测的缓存期。TTL 内不重复烧用户的额度 */
export const CANARY_TTL_MS = 30 * 60 * 1000;
/** 自动检测的并发上限（与探测的 2 并发同一纪律，避免冷启动风暴） */
const AUTO_CONCURRENCY = 2;

/**
 * 各通道的检测预算。
 *
 * 尊重原生 Agent 的启动节奏：ACP/CLI 冷启动 + MCP 初始化 + 上游排队/重试
 * 动辄几十秒，30s 会把「能用的慢启动」误判成「零产出」。SDK 仍对齐首字护栏
 * 默认值（A214 120s）；HTTP 直连是单次请求，30s 足够。
 */
function budgetFor(kind: string): number {
  switch (kind) {
    case 'sdk':
      // H-04：显式对齐首字护栏默认值（shared/timing.ts）——护栏调参时这里跟着走
      return FIRST_TOKEN_TIMEOUT_DEFAULT_MS;
    case 'acp':
      return 90_000;
    case 'cli':
      return 90_000;
    case 'http':
    default:
      return 30_000;
  }
}

/** 纯函数：该 Agent 现在是否需要跑自动 canary（闸门直接测） */
export function shouldAutoCanary(
  lastCanaryAt: number | undefined,
  now: number,
  ttlMs: number = CANARY_TTL_MS
): boolean {
  return lastCanaryAt === undefined || now - lastCanaryAt >= ttlMs;
}

/**
 * 自动 canary 连续失败后的退避间隔（纯函数）：
 *   第 1 次失败 → 30 分钟；第 2 次 → 2 小时；第 3 次及以上 → 6 小时。
 * 成功一次立即清零。防止坏上游 + 30 分钟 TTL 每半小时拉起一轮 ACP/CLI 进程空烧。
 * 手动点「真实检测」走 runCanary，不受此退避限制。
 */
export function autoCanaryFailureBackoffMs(streak: number): number {
  if (!Number.isFinite(streak) || streak < 1) return 0;
  if (streak === 1) return 30 * 60 * 1000;
  if (streak === 2) return 2 * 60 * 60 * 1000;
  return 6 * 60 * 60 * 1000;
}

/** 正在跑的 canary（agentId → promise）。防同 Agent 重入 */
const inflight = new Map<string, Promise<Diagnostic>>();

/** 上次自动触发时刻（频控）。手动触发不写这里 */
const lastAutoAt = new Map<string, number>();
/** 连续失败次数与下次允许自动触发的时刻（失败指数退避；成功清零） */
const failStreak = new Map<string, number>();
const nextAutoAllowedAt = new Map<string, number>();

/**
 * 跑一次真实检测。失败不抛——结论（含失败）就是返回值，调用方只管呈现。
 */
export async function runCanary(
  agentId: string,
  opts?: { budgetMs?: number }
): Promise<Diagnostic> {
  const existing = inflight.get(agentId);
  if (existing) return existing;

  const job = (async (): Promise<Diagnostic> => {
    const info = registry.get(agentId);
    if (!info) return failure('unknown', 'Agent 不存在');

    // 未安装 / 形态不支持：跑不了真实调用，结论直接沿用探测侧
    // （这两类没有「真实调用」可言，硬跑只会得到 spawn ENOENT 的噪音）
    if (info.status.availability === 'not-installed') {
      return { class: 'not_installed', at: new Date().toISOString(), source: 'canary', detail: '未安装，无法真实检测' };
    }
    if (info.status.availability === 'unsupported') {
      return { class: 'binary_broken', at: new Date().toISOString(), source: 'canary', detail: '本机形态无法无头调用' };
    }

    // 未登录预检（CliSpec.authProbe）：登录态只在系统钥匙串的 CLI（如 agy）在无头
    // 模式下未登录会自己弹交互式浏览器 OAuth 然后等授权码 —— 用户拿到一串代码却
    // 无处可贴。先用厂商自己的轻量查询命令判一次，未登录直接记 auth_missing
    //（界面动作 = 「打开登录」），不拉起会弹浏览器的进程。真实检测必须吃当下事实。
    const def = findDef(agentId);
    const pre = def ? await runCliAuthProbe(def, { bypassCache: true }) : null;
    if (pre && pre.state !== 'logged-in') {
      const notLoggedIn = pre.state === 'not-logged-in';
      return finish(
        agentId,
        failure(
          notLoggedIn ? 'auth_missing' : 'unknown',
          notLoggedIn ? `未登录（${pre.detail}）` : `未登录预检未通过：${pre.detail}`
        )
      );
    }

    const kind = info.kind;
    const wasReady = info.status.availability === 'ready';
    registry.recordCanary(agentId, { state: 'checking', at: new Date().toISOString() });

    const sessionId = `canary:${agentId}:${Date.now()}`;
    const ac = new AbortController();
    // 预算可注入（闸门用短预算测超时路径，不真等 90s）
    const budget = opts?.budgetMs ?? budgetFor(kind);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, budget);
    timer.unref?.();

    // 与聊天同路径：写配置类目标优先用模型通道下发给该 Agent 的首个模型（即模型菜单
    // 里会选中的那条），其余交给 resolveStoredModelForAgent 按白名单/默认模型决定。
    // 不传模型时 CLI/ACP 会落回各自配置文件里的默认值 —— 通道模型根本没被用上，
    // 于是出现「聊天能用、真实检测却报 qfmodel disabled / 401 旧 Key」的假失败。
    const channelModel = writerSpecOf(agentId) ? channelModelEntriesFor(agentId)[0]?.id : undefined;
    const model = resolveStoredModelForAgent(agentId, channelModel);

    try {
      const stream = registry.stream(agentId, {
        sessionId,
        prompt: 'ping',
        model,
        permissionMode: 'default',
        // ping 不需要任何工具：[] = 全部拒绝（SendContext 的排他语义）
        allowedTools: [],
        // ping 不用 kb.search：不挂 kb-mcp（避免每轮多起 MCP 子进程 + 全量备份）
        disableKbMcp: true,
        // 上游错误立即透传，不陪厂商内部无限重试干等预算
        failFastOnUpstreamError: true,
        answerLanguage: 'auto',
        signal: ac.signal,
      });
      if (!stream) {
        return finish(agentId, failure('binary_broken', '通道不可用（provider 未注册或已下架）'));
      }
      let lastStopReason: string | undefined;
      for await (const ev of stream) {
        if (ev.type === 'error') {
          // 厂商内部重试是正常行为，不是用户要修的失败：如实说「上游重试中」，
          // 不归到 quota/network 等需要用户动手的失败类里。
          if (/ACP 上游正在重试/.test(ev.message)) {
            return finish(agentId, failure('unknown', ev.message.replace(/^ACP\s*/, '')));
          }
          const cls = classifyErrorMessage(ev.message);
          const final = cls === 'auth_expired' ? authDiagnosticFor(wasReady) : cls;
          // ACP 的会话创建超时：握手已通过，只是对方 gateway 不回包 ——
          // 记「部分受限」而不是「存在异常」，否则用户会被引去重装/重登。
          const diagClass = isAcpSessionTimeout(ev.message) ? 'degraded' : final;
          return finish(agentId, failure(diagClass, ev.message));
        }
        // 首个内容事件 = 通道活着、凭据被接受、模型开始产出 → 结论 OK，
        // 立刻中止省 token（ping 的答案没人看）
        if (ev.type === 'text' || ev.type === 'thinking' || ev.type === 'tool') {
          return finish(agentId, { class: 'ok', at: new Date().toISOString(), source: 'canary' });
        }
        // ACP 整轮结束但没正文时带上 stopReason，便于区分正常空回复与重试耗尽
        if (ev.type === 'done') {
          if (typeof ev.stopReason === 'string' && ev.stopReason) lastStopReason = ev.stopReason;
          continue;
        }
        // init / usage / raw 等继续等
      }
      // 流正常结束却没有任何内容事件：零产出（A217 的形态）——
      // 只作「未得出结论」的中性结论，文案不出现内部预算数字。
      if (timedOut) {
        return finish(
          agentId,
          failure('unknown', '暂时没有收到模型回复，可能模型响应较慢或上游暂不可用')
        );
      }
      return finish(
        agentId,
        failure(
          'unknown',
          lastStopReason
            ? `没有收到模型回复（上游已结束本轮：${lastStopReason}），可能上游重试失败或模型返回为空`
            : '没有收到模型回复，可能上游暂不可用或模型返回为空'
        )
      );
    } catch (err) {
      if (timedOut) {
        return finish(
          agentId,
          failure('unknown', '暂时没有收到模型回复，可能模型响应较慢或上游暂不可用')
        );
      }
      return finish(agentId, failure('unknown', (err as Error)?.message || '检测异常'));
    } finally {
      clearTimeout(timer);
      // 无论结论如何都要收尸并回收会话映射 / MCP / SDK 常驻槽位（不杀共享连接）
      try {
        registry.closeSession(agentId, sessionId);
      } catch {
        /* 已退出 */
      }
    }
  })();

  inflight.set(agentId, job);
  try {
    return await job;
  } finally {
    inflight.delete(agentId);
  }

  function failure(cls: DiagnosticClass, detail: string): Diagnostic {
    return { class: cls, at: new Date().toISOString(), source: 'canary', detail };
  }
  /** 结论落名册（checking 由入口先写）。落完返回 diagnostic 供调用方用 */
  function finish(agentId: string, diagnostic: Diagnostic): Diagnostic {
    registry.recordCanary(agentId, {
      state: diagnostic.class === 'ok' ? 'ok' : 'failed',
      at: diagnostic.at,
      ...(diagnostic.class === 'ok' ? {} : { diagnostic }),
    });
    return diagnostic;
  }
}

/**
 * 自动触发一批 canary（打开名册 / 登录完成后调用）。
 *
 * 规则：总开关（prefs.canaryEnabled，**默认关**——启动只做探测，探测 ready 即
 * 显示「在线」；真实 ping 只在用户手动点「真实检测」时跑，避免名册一打开就
 * 给所有 Agent 烧额度、并把慢启动误标成失败）→ 每 Agent TTL 内不重复 →
 * 同 Agent 在跑不重复 → 未安装/不支持的跳过（没有可检测的真实调用）。
 * fire-and-forget：调用方（GET /api/agents）不等它，前端靠既有轮询收回结果。
 */
export function scheduleAutoCanaries(agentIds: string[]): void {
  if (loadPrefs().canaryEnabled !== true) return;
  // 与探测错峰：探测轮次/单探测正在跑时先不自动拉起真实 ping，下一轮名册轮询再补
  if (registry.isProbeBusy()) return;
  const now = Date.now();
  const runnable = agentIds.filter(id => {
    if (inflight.has(id)) return false;
    if ((nextAutoAllowedAt.get(id) ?? 0) > now) return false;
    const info = registry.get(id);
    if (!info) return false;
    // 从未探测过的不自动 canary（2026-11-16 seg39 归因）：名册冷启动时探测
    // 队列本身就带着 PATH 扫描 + 进程风暴，canary 的真实 ping 再叠一层——
    // 还会顺带在 CLI send 路径里同步重扫一遍 PATH。探测结果回来后
    // （probedAt Map 写入），下一轮名册轮询自然会触发 canary。
    if (!registry.hasProbedResult(id)) return false;
    if (info.status.availability === 'not-installed' || info.status.availability === 'unsupported') {
      return false;
    }
    if (info.status.lastCanary?.state === 'checking') return false;
    return shouldAutoCanary(parseAt(info.status.lastCanary?.at), now);
  });
  // 并发上限：串行分批，简单且足够
  const queue = [...runnable];
  const workers = Array.from({ length: Math.min(AUTO_CONCURRENCY, queue.length) }, async () => {
    for (;;) {
      if (registry.isProbeBusy()) return;
      const id = queue.shift();
      if (!id) return;
      if (!shouldAutoCanary(lastAutoAt.get(id), Date.now())) continue;
      lastAutoAt.set(id, Date.now());
      try {
        const result = await runCanary(id);
        if (result.class === 'ok') {
          failStreak.delete(id);
          nextAutoAllowedAt.delete(id);
        } else {
          const streak = (failStreak.get(id) ?? 0) + 1;
          failStreak.set(id, streak);
          nextAutoAllowedAt.set(id, Date.now() + autoCanaryFailureBackoffMs(streak));
        }
      } catch {
        /* runCanary 不抛；这里兜一层防御 */
      }
    }
  });
  void Promise.all(workers);
}

function parseAt(iso?: string): number | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : t;
}

/** 仅供验证脚本复位频控状态 */
export function resetCanaryForTest(): void {
  inflight.clear();
  lastAutoAt.clear();
  failStreak.clear();
  nextAutoAllowedAt.clear();
}
