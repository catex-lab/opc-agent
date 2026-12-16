/**
 * 读取「应用根组件源码」的统一视图。
 *
 * 批次 3.2（`41969bd`）把 `src/App.tsx` 2777 行拆成 App.tsx（768）+ `useAppState.ts`（2187）+
 * 空态组件 + contextUsage 工具。源码契约闸门不能只钉住 App.tsx：
 * 「App 里有没有这段接线」这个问题的答案现在分布在两个文件里。
 *
 * 这里按固定顺序拼成一份视图，断言只问「应用根层有没有这条接线」，
 * 不依赖它住在哪个文件。顺序固定 → 反向探针与行号判据仍可复现。
 */

import fs from 'node:fs';
import path from 'node:path';

/** App 逻辑所在的文件（新增拆分文件时加进这里，而不是逐个闸门改路径）。 */
const APP_SOURCE_FILES = [
  'src/App.tsx',
  'src/hooks/useAppState.ts',
  // 41969bd 同时抽出的「头部上下文读数」纯函数（messageBlocks → lastContextUsage）
  'src/utils/contextUsage.ts',
];

export function readAppSources(root = process.cwd()) {
  return APP_SOURCE_FILES.filter(rel => fs.existsSync(path.join(root, rel)))
    .map(rel => fs.readFileSync(path.join(root, rel), 'utf8'))
    .join('\n');
}
