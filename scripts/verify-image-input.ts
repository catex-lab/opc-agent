/**
 * 图片输入闸门（B3）：附件 → 原生 image 块。
 *
 * ## 缺口原型（G3）
 *
 * 2026-12-10 之前，前端把附件写成 `[附件]\n- C:\...\a.png` 一段纯文本，服务端
 * **从不读文件**。ACP Agent 在 initialize 里声明了 `promptCapabilities.image`
 * 也拿不到字节 —— 界面上图片「发出去了」，Agent 只看到一行路径。
 *
 * 本闸门钉四件事：
 *   1. 只有白名单扩展名才算图片（不猜、不把 svg 当图片发）；
 *   2. 空文件 / 超限 / 读失败要**明确跳过并给出原因**，不许静默丢；
 *   3. 跳过原因要拼进正文，用户能看到「哪张没发出去、为什么」；
 *   4. 服务端只在端口**自己声明**了 images 能力时才内联（否则老通道行为不变）。
 *
 * ## 反向探针
 *
 * 把 `pickImageAttachments` 的白名单判断改成「有 path 就收」，[1] 组里
 * 「.txt 不算图片」与「.svg 不算图片」会精确变红。
 *
 * 运行：npx tsx scripts/verify-image-input.ts
 */
import fs from 'node:fs';
import { readChatRouteSources } from './lib/chat-source.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_IMAGE_BYTES,
  buildImageBlocks,
  imageMimeOf,
  pickImageAttachments,
  skippedNote,
  type AttachmentRef,
} from '../server/attachments.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let pass = 0;
let fail = 0;
const failures: string[] = [];
function ok(cond: boolean, label: string, detail = ''): void {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    fail += 1;
    failures.push(label);
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}
function eq(actual: unknown, expected: unknown, label: string): void {
  ok(
    JSON.stringify(actual) === JSON.stringify(expected),
    label,
    `实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`
  );
}

// ============= [1] 只认白名单 =============
console.log('\n[1] 哪些附件才算「图片」');
{
  eq(imageMimeOf({ path: 'a.png' }), 'image/png', '1-1 .png 认');
  eq(imageMimeOf({ path: 'a.JPG' }), 'image/jpeg', '1-2 .JPG 大小写不敏感');
  eq(imageMimeOf({ path: 'a.jpeg' }), 'image/jpeg', '1-3 .jpeg 认');
  eq(imageMimeOf({ path: 'a.webp' }), 'image/webp', '1-4 .webp 认');
  eq(imageMimeOf({ path: 'a.txt' }), null, '1-5 .txt 不算图片');
  eq(imageMimeOf({ path: 'a.svg' }), null, '1-6 .svg 不当图片发（多数 Agent 不收）');
  eq(imageMimeOf({ path: 'noext' }), null, '1-7 无扩展名不算');
  eq(imageMimeOf({ path: 'a.txt', mime: 'image/png' }), 'image/png', '1-8 前端声明了 image mime 且扩展名不冲突 ⇒ 认');
  eq(imageMimeOf({ path: 'a.png', mime: 'text/plain' }), 'image/png', '1-9 扩展名优先于错误声明');

  const picked = pickImageAttachments([
    { path: 'a.png' },
    { path: 'b.txt' },
    { path: 'c.jpg', name: 'c' },
    { path: '' },
  ] as AttachmentRef[]);
  eq(picked.map(p => p.ref.path), ['a.png', 'c.jpg'], '1-10 只挑出图片，顺序不变');
  eq(pickImageAttachments(null), [], '1-11 空清单 ⇒ 空数组');
}

// ============= [2] 读盘：成功 / 空 / 超限 / 失败 =============
console.log('\n[2] 读盘失败与超限必须明确跳过');
{
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const okPlan = await buildImageBlocks([{ path: 'a.png' }], async () => PNG);
  eq(okPlan.blocks.length, 1, '2-1 正常图片产出 1 个块');
  eq(okPlan.blocks[0]?.type, 'image', '2-2 块类型是 image');
  eq(okPlan.blocks[0]?.mimeType, 'image/png', '2-3 mime 来自扩展名');
  eq(okPlan.blocks[0]?.data, Buffer.from(PNG).toString('base64'), '2-4 内容是 base64');
  eq(okPlan.skipped, [], '2-5 正常时没有跳过项');

  const emptyPlan = await buildImageBlocks([{ path: 'a.png' }], async () => new Uint8Array(0));
  eq(emptyPlan.blocks.length, 0, '2-6 空文件不产出块');
  eq(emptyPlan.skipped[0]?.reason, '文件为空', '2-7 空文件给出原因');

  const bigPlan = await buildImageBlocks(
    [{ path: 'big.png' }],
    async () => new Uint8Array(MAX_IMAGE_BYTES + 1)
  );
  eq(bigPlan.blocks.length, 0, '2-8 超限不产出块');
  ok(/8MB/.test(bigPlan.skipped[0]?.reason ?? ''), '2-9 超限原因写清上限', bigPlan.skipped[0]?.reason);

  const failPlan = await buildImageBlocks([{ path: 'x.png' }], async () => {
    throw new Error('EACCES: 拒绝访问');
  });
  eq(failPlan.blocks.length, 0, '2-10 读失败不产出块');
  ok(/EACCES/.test(failPlan.skipped[0]?.reason ?? ''), '2-11 读失败带上真实原因', failPlan.skipped[0]?.reason);

  const mixed = await buildImageBlocks(
    [{ path: 'a.png' }, { path: 'b.txt' }, { path: 'c.png' }],
    async p => (p === 'c.png' ? Promise.reject(new Error('boom')) : Promise.resolve(PNG))
  );
  eq(mixed.blocks.length, 1, '2-12 混合清单只内联能读的图片');
  eq(mixed.skipped.length, 1, '2-13 非图片不进跳过清单（它本来就走文本通道）');
}

// ============= [3] 跳过原因要写进正文 =============
console.log('\n[3] 跳过的图片要留可读说明');
{
  eq(skippedNote([]), '', '3-1 没有跳过项时不加任何字');
  const note = skippedNote([{ path: 'a.png', reason: '超过 8MB' }]);
  ok(note.includes('[图片未内联]'), '3-2 有明确标题', note.trim());
  ok(note.includes('a.png') && note.includes('超过 8MB'), '3-3 带上路径与原因', note.trim());
  ok(note.startsWith('\n\n'), '3-4 与正文之间留空行（不粘在最后一句后面）');
}

// ============= [4] 服务端只在声明了能力时内联 =============
console.log('\n[4] 静态契约：按端口能力内联');
{
  const chat = readChatRouteSources(ROOT);
  ok(
    /port\.capabilities\(\)\.images[\s\S]{0,160}buildImageBlocks/.test(chat),
    '4-1 只有 capabilities().images 为真才读盘'
  );
  // B8 起 input 里还会并列资源块（...resourcePlan.blocks），判据钉「图片块
  // 与正文同在 input 里」这个不变量，不钉整行字面量。
  ok(
    /input:\s*\[\{\s*type:\s*'text',\s*text:\s*promptWithImages\s*\},\s*\.\.\.imagePlan\.blocks/.test(chat),
    '4-2 图片块与正文一起进 input（不是只发正文）'
  );
  // 路径边界加固后，被拒的附件与图片跳过原因分两行拼进正文；两处都要在
  ok(/skippedNote\(\[\.\.\.blockedAttachments, \.\.\.imagePlan\.skipped\]\)/.test(chat)
    && chat.includes("skippedNote([...blockedAttachments, ...resourcePlan.skipped], '附件未内联')"),
  '4-3 跳过原因拼进正文');

  const composer = fs.readFileSync(
    path.join(ROOT, 'src/components/composer/ChatComposer.tsx'),
    'utf8'
  );
  ok(composer.includes('attachmentRefsOf(attachments)'), '4-4 前端把结构化附件带出');

  const model = fs.readFileSync(
    path.join(ROOT, 'src/components/composer/composerModel.ts'),
    'utf8'
  );
  ok(model.includes("a.kind !== 'snippet'"), '4-5 snippet 不算文件（正文已拼进消息）');

  const port = fs.readFileSync(path.join(ROOT, 'server/engine/ports/acp.ts'), 'utf8');
  ok(
    /caps\.images[\s\S]{0,120}type: 'image'/.test(port),
    '4-6 ACP 端口把 image 块按协议发出去'
  );
  ok(
    port.includes('该 Agent 未声明 image 能力'),
    '4-7 未声明的通道降级成一行说明（不假装发了）'
  );
}

console.log(`\n[RESULT] ${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log('失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}
