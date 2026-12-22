/**
 * 凭据掩码的唯一口径（原 `agent-credentials.ts` 里的 `maskCredential`）。
 *
 * 单独拆成无依赖的小模块，是为了让「模型通道」「输出脱敏」等模块也能复用
 * 同一套头尾长度，而不必 import 会拉起 DB 的 `agent-credentials.ts`。
 * `agent-credentials.ts` 仍原样 re-export，旧调用点零改动。
 */
export function maskCredential(key: string): string {
  const v = key.trim();
  if (!v) return '';
  if (v.length <= 10) return `${v.slice(0, 2)}****`;
  return `${v.slice(0, 6)}****${v.slice(-4)}`;
}
