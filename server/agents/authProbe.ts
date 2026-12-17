/**
 * 未登录预检（CliSpec.authProbe 的执行器）。
 *
 * ## 为什么需要它
 *
 * 有些 CLI 的登录态只在**系统钥匙串**里（磁盘上没有 authFiles、环境变量也读不到），
 * 探测启发式判不出「有没有登录」。而它们的**无头（print）模式**在未登录时会自己
 * 拉起交互式浏览器 OAuth 然后等用户粘贴授权码 —— 用户拿到一串代码，OPC 这边却
 * 没有粘贴的地方（antigravity 的 `agy -p` 实测：`triggering interactive OAuth` →
 * `rundll32 url.dll,FileProtocolHandler <url>` → 进程被 fatalStderrPattern 判死）。
 *
 * 所以在拉起正式无头调用**之前**，先跑一条厂商自己的轻量查询命令（不会弹浏览器），
 * 命中「请先登录」就当场判未登录：canary 记 `auth_missing`（界面动作 = 「打开登录」），
 * 普通发消息直接报错 —— 两种情况都不再拉起会弹浏览器的进程。
 *
 * ## 边界
 *
 * - 只跑定义表里**实测过**的 `authProbe`，没有就不预检（不猜）；
 * - 只缓存「已登录」（60s）：未登录/不确定的结果可能因为用户刚登录而变化，下次必须重查；
 * - 预检超时/异常不当作已登录（宁可不发，也不弹一个用户关不掉的浏览器授权页）。
 */

import { agentChildEnv } from '../child-env.js';
import type { AgentDefinition } from './definitions.js';
import { expandPath, findExecutable, resolveAnyLaunchTarget, runCapture } from './probe.js';

export type AuthProbeOutcome =
  | { state: 'logged-in' }
  | { state: 'not-logged-in'; detail: string }
  | { state: 'inconclusive'; detail: string };

/** 「已登录」的缓存时长：普通对话每条消息都预检太慢（agy models 未登录实测 ~6s） */
const LOGGED_IN_TTL_MS = 60_000;

const cache = new Map<string, { at: number; outcome: AuthProbeOutcome }>();

/** 仅供验证脚本复位缓存 */
export function resetAuthProbeCacheForTest(): void {
  cache.clear();
}

function clip(text: string, max = 160): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

/**
 * 跑某 Agent 的未登录预检。定义表没有 authProbe 返回 null（调用方按原路径走）。
 *
 * @param opts.bypassCache canary 用：真实检测必须拿当下的事实，不吃 60s 缓存
 */
export async function runCliAuthProbe(
  def: AgentDefinition,
  opts?: { bypassCache?: boolean }
): Promise<AuthProbeOutcome | null> {
  const probe = def.cli?.authProbe;
  if (!probe) return null;
  const id = def.descriptor.id;

  if (!opts?.bypassCache) {
    const hit = cache.get(id);
    if (hit && Date.now() - hit.at < LOGGED_IN_TTL_MS) return hit.outcome;
  }

  const bin = def.cli?.bin ?? def.descriptor.command;
  if (!bin) return null;
  const binPath = findExecutable(bin, (def.extraPaths ?? []).map(expandPath));
  // 找不到可执行文件 / 垫片坏了：交给正常通道报「未安装 / 需要修复」，这里不抢答
  if (!binPath) return null;
  const target = resolveAnyLaunchTarget(binPath);
  if (target.problem) return null;

  const res = await runCapture(target, probe.args, {
    timeoutMs: probe.timeoutMs ?? 20_000,
    env: agentChildEnv({ NO_COLOR: '1', FORCE_COLOR: '0', CI: '1', TERM: 'dumb' }),
  });
  const text = `${res.stdout}\n${res.stderr}`;

  let outcome: AuthProbeOutcome;
  if (probe.notLoggedInPattern.test(text)) {
    const line = text
      .split(/\r?\n/)
      .map(s => s.trim())
      .find(l => l && probe.notLoggedInPattern.test(l));
    outcome = { state: 'not-logged-in', detail: clip(line ?? '预检提示未登录') };
  } else if (res.timedOut) {
    outcome = { state: 'inconclusive', detail: '未登录预检超时' };
  } else if (res.code === 0) {
    outcome = { state: 'logged-in' };
  } else {
    outcome = { state: 'inconclusive', detail: `未登录预检退出码 ${res.code ?? '未知'}：${clip(text) || '无输出'}` };
  }

  if (outcome.state === 'logged-in') cache.set(id, { at: Date.now(), outcome });
  else cache.delete(id);
  return outcome;
}
