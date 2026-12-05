/**
 * 「`<img>` 发不出请求头」的只读资源豁免（M01 本机 token 鉴权的第四个豁免面）。
 *
 * ## 为什么需要它
 *
 * M01 给 `/api` 加了本机 token：没有 `x-opc-token` 的请求一律 401。`fetch` 可以
 * 带自定义头（`src/api.ts` 统一加），但 `<img src>` 不能 —— 浏览器发出的图片
 * 请求没有地方塞请求头。于是打包版里所有经服务端托管的图片（群头像、用户头像、
 * Agent Logo、生成图）全部 401：上传与落库都成功，界面却回退成默认图。
 * 2026-12-05 用户实测「群头像上传后闪一下又变回默认」，根因就在这里。
 *
 * ## 为什么只放行这两类，而且只放行读
 *
 *   · 路径是**内容寻址**的：文件名就是内容哈希，猜不出来；拿到 URL 本身就等于
 *     拿到了那张图，token 在这里不提供任何额外的保护。
 *   · 只有 GET / HEAD：上传、删除、换绑仍然必须带 token。
 *   · 判据直接复用两条路由各自的文件名白名单（`avatar-file.ts` / `image-store.ts`），
 *     不另写一份正则 —— 放宽任何一侧，另一侧同步生效，不会出现「中间件放行了、
 *     路由却拒收」或反过来的分叉。
 *
 * 不在这里放行的：`/api/image/providers` 这类 JSON 接口（不匹配文件名形态），
 * 以及任何非 GET / HEAD。它们照旧要 token。
 */

import { AVATAR_URL_RE } from './avatar-file.js';
import { isSafeImageFile } from './image-store.js';

const IMAGES_PREFIX = '/api/images/';

/**
 * 这个请求是不是「不带 token 也必须能取到」的只读图片。
 *
 * @param method HTTP 方法
 * @param pathname **完整**路径（以 `/api/` 开头，不含查询串，保持原样的百分号编码）
 */
export function isHeaderlessAssetRequest(method: string, pathname: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (AVATAR_URL_RE.test(pathname)) return true;
  return pathname.startsWith(IMAGES_PREFIX) && isSafeImageFile(pathname.slice(IMAGES_PREFIX.length));
}
