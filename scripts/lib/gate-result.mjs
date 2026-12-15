/**
 * 统一闸门结果末行（3.6）：`GATE:pass|fail|skip`。
 *
 * 为什么需要：过去每条闸门各打印各的中文结论，退出码是唯一机器可读信号；
 * 但「没找到产物 / 环境没装 / 真机未登录 → 打印跳过 → exit 0」和真正跑完
 * 全部断言都是 0，runner 与人都分不清「跑过了」和「没跑」。末行给出明确三态：
 *   · pass —— 断言全过且没有跳过；
 *   · skip —— 没有失败，但有显式跳过的条目（runner 默认应把它当「未完全验证」）；
 *   · fail —— 有失败断言。
 * 退出码保持兼容：pass/skip → 0，fail → 1（严格模式由调用方决定是否把 skip 升 fail）。
 */

export function gateStatus({ pass = 0, fail = 0, skip = 0 } = {}) {
  if (fail > 0) return 'fail';
  if (skip > 0) return 'skip';
  return 'pass';
}

/** 打印 `GATE:<status>` 并返回状态字符串（不退出，便于调用方先收尾） */
export function emitGateResult(counts = {}) {
  const status = gateStatus(counts);
  console.log(`GATE:${status}`);
  return status;
}

/** 打印末行并按状态退出（fail → 1，pass/skip → 0） */
export function exitGate(counts = {}) {
  const status = emitGateResult(counts);
  process.exit(status === 'fail' ? 1 : 0);
}
