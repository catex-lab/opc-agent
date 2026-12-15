/**
 * 读取「聊天路由源码」的统一视图。
 *
 * 批次 3.1 把 server/routes/chat.ts 按域拆到 server/routes/chat/*.ts 后，
 * 源码契约闸门不能只钉住主文件：路由可能落在 direct/group/workflow/... 任一域。
 * 这里把它们按固定顺序拼成一份视图，断言只问「聊天路由里有没有这条接线」，
 * 不依赖它住在哪个文件。顺序固定 → 反向探针与行号判据仍可复现。
 */

import fs from 'node:fs';
import path from 'node:path';

export function readChatRouteSources(root = process.cwd()) {
  const main = path.join(root, 'server/routes/chat.ts');
  const dir = path.join(root, 'server/routes/chat');
  const parts = [main];
  if (fs.existsSync(dir)) {
    parts.push(...fs.readdirSync(dir).filter(f => f.endsWith('.ts')).sort().map(f => path.join(dir, f)));
  }
  return parts.map(f => fs.readFileSync(f, 'utf8')).join('\n');
}
