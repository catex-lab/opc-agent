/**
 * 模型路由的凭据引用查询：**只回布尔，绝不回传 Key**。
 *
 * 单独拆成没有副作用的小模块，是因为调用方横跨服务端适配器和纯离线闸门：
 * 一旦从 `agent-credentials.ts` 导入，后者的 import 链会拉起 DB，
 * 离线闸门就会顺手打开用户真实的 `data/chat.db`（已有老坑）。
 *
 * `credentialRef` 在设置页里的语义就是环境变量名（如 `SENSENOVA_API_KEY`）：
 * 用户自己 export 的，与在设置页保存 / 模型通道注入的，都算「有凭据」。
 * 但 P0-05 之后应用内保存的 Key 不再写进 `process.env`，只看进程环境会把
 * 「明明填了 Key」的引用判成缺失 —— 所以这里留一个 resolver 注入点，
 * 由 `agent-credentials.ts` 在加载时注册（`credentialRefAvailable`），
 * 本模块自身保持零依赖。resolver 未注册时行为退回「只看 process.env」。
 */
export type CredentialRefResolver = (ref: string) => boolean;

let resolver: CredentialRefResolver | null = null;

/** 注册「应用内已存凭据 / 通道 Key」的查询器（`agent-credentials.ts` 加载时调用）。 */
export function setCredentialRefResolver(fn: CredentialRefResolver | null): void {
  resolver = fn;
}

export function hasCredentialRef(ref: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) return false;
  if ((process.env[ref] ?? '').trim().length > 0) return true;
  return resolver ? resolver(ref) : false;
}
