/**
 * 已存密钥登记表：**输出侧脱敏**的唯一事实来源。
 *
 * 为什么单独一个无依赖模块：`db.ts` 在落库前要对正文做脱敏，但它不能 import
 * `agent-credentials.ts` / `model-channels.ts`（那条 import 链会拉起定义表、
 * 反向又依赖 db，形成环）。所以由凭据 / 通道 / SDK 多账号在读写存储时把
 * 「当前已知的密钥明文」登记进来，db 只依赖本模块做字符串替换。
 *
 * 只登记长度 ≥ 8 的密钥，避免把短测试夹具值当成密钥误伤正文。
 */
import { maskCredential } from './credential-mask.js';

const MIN_SECRET_LEN = 8;

const known = new Set<string>();

/** 登记一批已知密钥（空值 / 过短的值自动忽略）。 */
export function registerKnownSecrets(values: Iterable<string | undefined | null>): void {
  for (const value of values) {
    const s = (value ?? '').trim();
    if (s.length >= MIN_SECRET_LEN) known.add(s);
  }
}

/** 测试用：清空登记表。 */
export function clearKnownSecrets(): void {
  known.clear();
}

export function knownSecretCount(): number {
  return known.size;
}

/**
 * 把文本里出现的已知密钥替换成掩码（`前6****后4`，与设置页掩码同一口径）。
 * 没有登记任何密钥时原样返回，零开销。
 */
export function redactKnownSecrets(text: string): string {
  if (!text || known.size === 0) return text;
  let out = text;
  for (const secret of known) {
    if (out.includes(secret)) out = out.split(secret).join(maskCredential(secret));
  }
  return out;
}
