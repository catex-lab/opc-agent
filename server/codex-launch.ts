/**
 * Codex 启动参数里的「地址注入」。
 *
 * 为什么不是环境变量：Codex 0.161+ 移除了 `wire_api="chat"`，新版只认 Responses
 * 协议，而且地址改由配置键 `openai_base_url` 决定（`@openai/codex-sdk` 0.172
 * 自己也是用 `--config openai_base_url="..."` 下发，见其 dist/index.js）。
 * 旧的 `OPENAI_BASE_URL` 环境变量注入在新版已失效 —— 这就是设计文档里
 * 「Codex 地址注入失效」的修复：改为启动参数 `-c openai_base_url="<url>"`。
 *
 * 纯函数、无依赖，便于离线闸门直接断言引号与注入防护。
 */

/** URL 里不允许出现的字符（TOML 双引号字符串 / 命令行参数注入面） */
const UNSAFE_URL_CHARS = /["'\\\s\u0000-\u001f]/;

/**
 * 生成 `codex app-server` 的地址覆盖参数。
 * 地址为空或不合法时返回空数组（一个参数都不发，保持原行为）。
 */
export function codexBaseUrlConfigArgs(baseUrl: string | undefined | null): string[] {
  const url = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!url) return [];
  if (!/^https?:\/\//i.test(url)) return [];
  if (UNSAFE_URL_CHARS.test(url)) return [];
  return ['-c', `openai_base_url="${url}"`];
}
