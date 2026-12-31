/**
 * 群聊 / 工作流附件结构化闸门（B8）。
 *
 * ## 为什么需要这一条
 *
 * B3 只把「结构化附件」接到了**单聊**：`/api/chat` 认 `attachments`，群聊与
 * 工作流的成员仍然只能从正文那行 `[附件]\n- path` 看到路径 —— 图片等于没发。
 * 这一条钉住三件事：
 *
 *   1. 归一化只认有路径的条目（trim / 按路径去重 / 上限 10），坏形状不炸；
 *   2. 内联只在端口**自己声明** images 时发生，读盘失败要留下原因；
 *   3. 工作流的附件**不自动**带给每一棒，必须脚本显式转发（`ctx.attachments`）。
 *
 * ## 期望值来源
 *
 * [1][2] 的期望值手写（不调用被测函数生成）；[3] 用假 `runAgent` 记录每次调用
 * 真正收到的附件 —— 断言的是「谁收到了什么」，不是「代码里写了什么」。
 *
 * ## 反向探针（手工，改完即还原）
 *
 *   · 把 `parseAttachmentRefs` 的去重删掉 ⇒ [1] 变红；
 *   · 把 `buildImageBlocks` 的超限分支删掉 ⇒ [2] 变红；
 *   · 让 `broadcast` 默认带上 `ctx.attachments` ⇒ [3] 的「未转发时为空」变红。
 *
 * 运行：npx tsx scripts/verify-attachments-structured.ts
 */
import fs from 'node:fs';
import { readChatRouteSources } from './lib/chat-source.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_ATTACHMENTS,
  MAX_IMAGE_BYTES,
  MAX_RESOURCE_TEXT_BYTES,
  buildImageBlocks,
  buildResourceBlocks,
  defaultAttachmentRoots,
  isTextLikeAttachment,
  parseAttachmentRefs,
  partitionAttachmentsByRoots,
  pickImageAttachments,
  toFileUri,
} from '../server/attachments.js';
import { runWorkflow } from '../server/workflow.js';
import {
  MAX_ATTACHMENT_NAME_CHARS,
  MAX_MESSAGE_ATTACHMENTS,
  isSafeServedImageFile,
  parseMessageAttachments,
  toMessageAttachment,
} from '../shared/messageAttachments.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let pass = 0;
const failures: string[] = [];
function ok(cond: boolean, label: string, detail = ''): void {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(label);
    console.error(`  ✗ ${label}${detail ? `\n      实际: ${detail}` : ''}`);
  }
}
function eq(actual: unknown, expected: unknown, label: string): void {
  ok(Object.is(actual, expected), label, `${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`);
}
function stripComments(rel: string): string {
  return fs
    .readFileSync(path.join(ROOT, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

console.log('[1] 归一化：只认有路径的条目');
{
  const refs = parseAttachmentRefs([
    { name: 'a.png', path: '  C:/x/a.png  ', mime: ' image/png ' },
    { name: 'a-dup', path: 'C:/x/a.png' },
    { path: 'C:/x/b.pdf' },
    { path: '   ' },
    { name: 'no-path' },
    null,
    'C:/x/string.png',
    { path: 42 },
  ]);
  eq(refs.length, 2, '1-1 坏形状 / 空路径 / 重复路径被丢掉');
  eq(refs[0].path, 'C:/x/a.png', '1-2 路径去首尾空白');
  eq(refs[0].mime, 'image/png', '1-3 mime 去空白');
  eq(refs[0].name, 'a.png', '1-4 名字保留');
  eq(refs[1].path, 'C:/x/b.pdf', '1-5 非图片条目照常保留（正文路径仍要用）');
  ok(parseAttachmentRefs('not-an-array').length === 0, '1-6 非数组 → 空清单，不抛');
  const many = parseAttachmentRefs(
    Array.from({ length: MAX_ATTACHMENTS + 5 }, (_, i) => ({ path: `C:/x/${i}.png` }))
  );
  eq(many.length, MAX_ATTACHMENTS, `1-7 上限 ${MAX_ATTACHMENTS} 条（服务端也挡）`);
}

console.log('\n[2] 内联：能力门控与失败原因');
{
  const refs = parseAttachmentRefs([
    { name: 'ok.png', path: 'C:/x/ok.png' },
    { name: 'big.png', path: 'C:/x/big.png' },
    { name: 'empty.png', path: 'C:/x/empty.png' },
    { name: 'gone.png', path: 'C:/x/gone.png' },
    { name: 'doc.pdf', path: 'C:/x/doc.pdf' },
  ]);
  eq(pickImageAttachments(refs).length, 4, '2-1 只挑图片扩展名（pdf 不进图片块）');

  const plan = await buildImageBlocks(refs, async p => {
    if (p.endsWith('big.png')) return new Uint8Array(MAX_IMAGE_BYTES + 1);
    if (p.endsWith('empty.png')) return new Uint8Array(0);
    if (p.endsWith('gone.png')) throw new Error('ENOENT');
    return new Uint8Array([1, 2, 3]);
  });
  eq(plan.blocks.length, 1, '2-2 只有正常的那张进块');
  eq(plan.blocks[0]?.mimeType, 'image/png', '2-3 mime 来自扩展名');
  eq(plan.skipped.length, 3, '2-4 超限 / 空 / 读失败都留下原因，不静默丢');
  ok(
    plan.skipped.some(s => s.reason.includes('MB')),
    '2-5 超限原因说清是大小',
    JSON.stringify(plan.skipped)
  );
}

console.log('\n[3] 工作流：附件只由脚本显式转发');
{
  type Seen = { agent: string; phase: string; attachments: number };
  const seen: Seen[] = [];
  const fakeRun = async (
    agentId: string,
    _prompt: string,
    phase: string,
    _round?: number,
    _slot?: unknown,
    attachments?: readonly { path: string }[]
  ) => {
    seen.push({ agent: agentId, phase, attachments: attachments?.length ?? 0 });
    return { text: 'ok', status: 'ok' as const };
  };
  const source = `
export default async function run(ctx) {
  await ctx.assign('a', '看图', { attachments: ctx.attachments });
  await ctx.assign('b', '不看图');
  await ctx.broadcast('全体', { attachments: ctx.attachments });
  return { n: ctx.attachments.length };
}`;
  const outcome = await runWorkflow(source, {
    runAgent: fakeRun as never,
    members: ['a', 'b'],
    attachments: [{ path: 'C:/x/1.png' }, { path: 'C:/x/2.png' }],
  });
  ok(outcome.ok, '3-1 脚本正常跑完', outcome.error ?? '');
  /* 比字段而不是比对象：Object.is 对两个内容相同的对象永远 false，
     这种「比较方式错」会让人以为被测对象坏了（本闸门首跑就是这么假红的）。 */
  eq((outcome.output as { n?: number } | undefined)?.n, 2, '3-2 ctx.attachments 是这一轮挂的清单');
  const a = seen.find(s => s.agent === 'a');
  const b = seen.find(s => s.agent === 'b');
  eq(a?.attachments, 2, '3-3 显式转发的那一棒真收到 2 个附件');
  eq(b?.attachments, 0, '3-4 没转发的那一棒**不**自动继承（不替脚本决定给谁）');
  eq(
    seen.filter(s => s.phase === 'broadcast').every(s => s.attachments === 2),
    true,
    '3-5 broadcast 的每个成员都收到'
  );

  const noAttach = await runWorkflow(
    `export default async function run(ctx) { return { n: ctx.attachments.length }; }`,
    { runAgent: fakeRun as never, members: ['a'] }
  );
  eq(
    (noAttach.output as { n?: number } | undefined)?.n,
    0,
    '3-6 不带附件时 ctx.attachments 是空数组（不是 undefined）'
  );
}

console.log('\n[4] 静态契约：三个入口都认这个字段');
{
  const chat = readChatRouteSources().replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  ok(chat.includes('parseAttachmentRefs(rawAttachments)'), '4-1 单聊入口走同一份归一化');
  ok(chat.includes('parseAttachmentRefs(rawGroupAttachments)'), '4-2 群聊入口认 attachments');
  ok(chat.includes('parseAttachmentRefs(rawWorkflowAttachments)'), '4-3 工作流入口认 attachments');
  ok(
    /attachments: groupAttachments/.test(chat),
    '4-4 群聊把清单带进每一棒（turnRunner deps）'
  );
  ok(
    /workflowAttachments\.length \? \{ attachments: workflowAttachments \}/.test(chat),
    '4-5 工作流把清单交给脚本（ctx.attachments）'
  );

  const turn = stripComments('server/turn-runner.ts');
  ok(
    /port\.capabilities\(\)\.images/.test(turn),
    '4-6 内联按端口自己的能力门控（不支持就只给路径）'
  );
  ok(
    /const firstTurn = round === undefined \|\| round <= 1/.test(turn),
    '4-7 附件只作用于首轮（不跟着每一棒复述）'
  );
  ok(turn.includes('skippedNote([...blockedRefs, ...attachPlan.skipped])'), '4-8 跳过的图片写进正文说明');

  const wf = stripComments('server/workflow.ts');
  ok(/attachments: \[\.\.\.\(deps\.attachments \?\? \[\]\)\]/.test(wf), '4-9 ctx.attachments 只读拷贝');

  const hook = stripComments('src/hooks/useGroupChat.ts');
  ok(
    (hook.match(/attachments\?\.length \? \{ attachments \}/g) ?? []).length >= 2,
    '4-10 群聊与工作流两条请求都带 attachments'
  );
  const page = stripComments('src/pages/ChatPage.tsx');
  // 不钉实现字面量：群聊带引用时正文会被 formatQuoteForModel 包一层，
  // 只要调用同时把正文与结构化附件清单传下去即满足不变量。
  const groupArgs = page.match(/sendGroupMessage\(([^\n]*)/)?.[1] ?? '';
  ok(/\bmessage\b/.test(groupArgs) && /attachmentRefs/.test(groupArgs),
    '4-11 群聊发送真把清单传下去', groupArgs);
  const dlg = stripComments('src/components/WorkflowDialog.tsx');
  ok(dlg.includes('data-wf-attach-input'), '4-12 工作流弹窗有附件入口');
  ok(dlg.includes('onRun(source, files.length ? files : undefined)'), '4-13 弹窗把附件交给运行入口');
}

console.log('\n[5] 资源块：文本类附件按原生 resource 下发');
{
  ok(isTextLikeAttachment({ path: 'C:/x/a.md' }), '5-1 .md 当文本');
  ok(isTextLikeAttachment({ path: 'C:/x/a.json' }), '5-2 .json 当文本');
  ok(isTextLikeAttachment({ path: 'C:/x/a.csv', mime: 'text/csv' }), '5-3 声明 text/csv 当文本');
  ok(!isTextLikeAttachment({ path: 'C:/x/a.pdf' }), '5-4 .pdf 不当文本（二进制容器，读出来是乱码）');
  ok(!isTextLikeAttachment({ path: 'C:/x/a.docx' }), '5-5 .docx 不当文本');
  ok(!isTextLikeAttachment({ path: 'C:/x/a.png' }), '5-6 图片走图片通道，不重复内联');
  eq(toFileUri('C:\\x\\a.md'), 'file:///C:/x/a.md', '5-7 Windows 盘符变成三斜杠 file URI');

  const refs = parseAttachmentRefs([
    { name: 'a.md', path: 'C:/x/a.md' },
    { name: 'big.md', path: 'C:/x/big.md' },
    { name: 'empty.md', path: 'C:/x/empty.md' },
    { name: 'gone.md', path: 'C:/x/gone.md' },
    { name: 'a.pdf', path: 'C:/x/a.pdf' },
  ]);
  const plan = await buildResourceBlocks(refs, async p => {
    if (p.endsWith('big.md')) return new Uint8Array(MAX_RESOURCE_TEXT_BYTES + 1);
    if (p.endsWith('empty.md')) return new Uint8Array(0);
    if (p.endsWith('gone.md')) throw new Error('ENOENT');
    return Buffer.from('# hi\n', 'utf-8');
  });
  eq(plan.blocks.length, 1, '5-8 只有正常的那份进块（pdf 不在资源通道）');
  eq(plan.blocks[0]?.type, 'resource', '5-9 块类型是 resource');
  eq(plan.blocks[0]?.text, '# hi\n', '5-10 正文按 UTF-8 读出');
  eq(plan.blocks[0]?.uri, 'file:///C:/x/a.md', '5-11 uri 是 file URI');
  eq(plan.skipped.length, 3, '5-12 超限 / 空 / 读失败都留原因');

  const chat = readChatRouteSources().replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  ok(
    /port\.capabilities\(\)\.resources[\s\S]{0,120}buildResourceBlocks/.test(chat),
    '5-13 单聊按端口 resources 能力门控'
  );
  ok(chat.includes('...resourcePlan.blocks'), '5-14 资源块真进 input');
  const turn = stripComments('server/turn-runner.ts');
  ok(
    /port\.capabilities\(\)\.resources[\s\S]{0,120}buildResourceBlocks/.test(turn),
    '5-15 群聊/工作流每一棒同样按能力门控'
  );
  ok(turn.includes('...resourcePlan.blocks'), '5-16 资源块真进每一棒的 input');
  const acp = stripComments('server/engine/ports/acp.ts');
  ok(/caps\.resources/.test(acp), '5-17 ACP 端口按 embeddedContext 声明降级（不假装支持）');
}

console.log('\n[6] 附件路径边界：任意路径 / 凭据文件不得被读盘内联');
{
  const roots = ['C:/proj', 'C:/Users/me/Downloads'];
  const refs = parseAttachmentRefs([
    { name: 'ok.png', path: 'C:/proj/a.png' },
    { name: 'escape.png', path: 'C:/proj/../secret.png' },
    { name: 'ok.md', path: 'C:/Users/me/Downloads/b.md' },
    { name: 'env', path: 'C:/Users/me/Downloads/.env' },
    { name: 'key', path: 'C:/Users/me/Downloads/id_rsa' },
    { name: 'ssh', path: 'C:/Users/me/.ssh/id_rsa' },
  ]);
  const policy = partitionAttachmentsByRoots(refs, roots);
  eq(policy.allowed.length, 2, '6-1 允许根内的普通附件放行');
  eq(policy.allowed.map(r => r.name).join(','), 'ok.png,ok.md', '6-2 放行的正是根内两份');
  eq(policy.skipped.length, 4, '6-3 越根 / 凭据文件全部被拦下');
  ok(policy.skipped.some(s => s.path.includes('secret.png')), '6-4 相对穿越路径被拒');
  ok(policy.skipped.some(s => s.reason.includes('凭据')), '6-5 凭据文件给出明确原因');
  const defaults = defaultAttachmentRoots('C:/proj');
  ok(defaults.some(r => r.toLowerCase().includes('c:\\proj') || r.toLowerCase().includes('c:/proj')), '6-6 默认根包含会话 cwd');
  ok(defaults.some(r => r.toLowerCase().includes('downloads')), '6-7 默认根包含用户可见目录');
  const chat = readChatRouteSources().replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  ok(chat.includes('partitionAttachmentsByRoots') && chat.includes('defaultAttachmentRoots'), '6-8 单聊入口走路径边界');
  const turn = stripComments('server/turn-runner.ts');
  ok(turn.includes('partitionAttachmentsByRoots') && turn.includes('defaultAttachmentRoots'), '6-9 群聊/工作流入口走路径边界');
}

console.log('\n[7] 消息级结构化附件契约（2026-12-31：气泡缩略图落库）');
{
  // 手写期望值（不调用被测函数生成）
  const valid = toMessageAttachment({
    kind: 'image',
    name: ' shot.png ',
    path: 'C:/x/shot.png',
    size: 123.6,
    mime: ' image/png ',
    file: 'a1b2c3d4e5f6a7b8.png',
  });
  eq(valid?.kind, 'image', '7-1 合法图片附件保留 kind');
  eq(valid?.name, 'shot.png', '7-2 name 去空白');
  eq(valid?.path, 'C:/x/shot.png', '7-3 path 保留');
  eq(valid?.size, 124, '7-4 size 取整');
  eq(valid?.mime, 'image/png', '7-5 mime 去空白');
  eq(valid?.file, 'a1b2c3d4e5f6a7b8.png', '7-6 合法内容寻址 file 保留');

  eq(toMessageAttachment(null), null, '7-7 null → null');
  eq(toMessageAttachment([{ path: 'C:/x/a.png' }]), null, '7-8 数组 → null');
  eq(toMessageAttachment({ name: 'no-path' }), null, '7-9 缺 path → null');
  eq(toMessageAttachment({ path: '   ' }), null, '7-10 空 path → null');
  eq(toMessageAttachment({ path: 'x'.repeat(3000) }), null, '7-11 超长 path → null');

  const fallback = toMessageAttachment({ path: 'C:/x/dir/report.pdf' });
  eq(fallback?.kind, 'file', '7-12 kind 缺省按 file（不静默当图片）');
  eq(fallback?.name, 'report.pdf', '7-13 name 缺省取 basename');
  ok(fallback?.file === undefined, '7-14 非图片不带 file');

  const longName = toMessageAttachment({ path: 'C:/x/a.txt', name: 'n'.repeat(999) });
  eq(longName?.name.length, MAX_ATTACHMENT_NAME_CHARS, '7-15 超长 name 截断');

  const badFile = toMessageAttachment({ path: 'C:/x/a.png', file: '../../etc/passwd' });
  ok(badFile?.file === undefined, '7-16 非法 file（穿越）被丢弃，不写进清单');
  const badExt = toMessageAttachment({ path: 'C:/x/a.png', file: 'a1b2c3d4e5f6a7b8.svg' });
  ok(badExt?.file === undefined, '7-17 非白名单扩展名被丢弃');
  ok(isSafeServedImageFile('0123456789abcdef.jpg') && !isSafeServedImageFile('../a.png') &&
    !isSafeServedImageFile('short.png'), '7-18 文件名白名单只放行 hash.ext');

  // 数据库列解析
  const fromJson = parseMessageAttachments(JSON.stringify([{ path: 'C:/x/a.png', kind: 'image', file: '0123456789abcdef.png' }, { bad: 1 }]));
  eq(fromJson?.length, 1, '7-19 JSON 列解析跳过坏条目');
  eq(fromJson?.[0]?.file, '0123456789abcdef.png', '7-20 JSON 列保留 file');
  eq(parseMessageAttachments('not-json'), null, '7-21 坏 JSON → null（老消息/坏值不炸）');
  eq(parseMessageAttachments('{"a":1}'), null, '7-22 非数组 JSON → null');
  eq(parseMessageAttachments('[]')?.length, 0, '7-23 空数组 → []');
  eq(parseMessageAttachments(null), null, '7-24 NULL 列 → null');
  const capped = parseMessageAttachments(
    Array.from({ length: MAX_MESSAGE_ATTACHMENTS + 3 }, (_, i) => ({ path: `C:/x/${i}.png` }))
  );
  eq(capped?.length, MAX_MESSAGE_ATTACHMENTS, `7-25 上限 ${MAX_MESSAGE_ATTACHMENTS} 条`);

  // 静态契约：路由落库 + 服务端供图
  const chatSrc = readChatRouteSources().replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  ok(
    chatSrc.includes('parseMessageAttachments(rawAttachments)') &&
      /attachments:\s*structuredAttachments[\s\S]{0,120}JSON\.stringify\(structuredAttachments\)/.test(chatSrc),
    '7-26 单聊把结构化附件清单落进 messages.attachments'
  );
  ok(
    chatSrc.includes('parseMessageAttachments(rawGroupAttachments)') &&
      /attachments:\s*groupStructuredAttachments[\s\S]{0,120}JSON\.stringify\(groupStructuredAttachments\)/.test(chatSrc),
    '7-27 群聊同样落库结构化附件'
  );
  const sessionsSrc = stripComments('server/routes/sessions.ts');
  ok(sessionsSrc.includes('attachments: parseJsonColumn(msg.attachments)'), '7-28 会话消息接口输出解析后的 attachments');
  const dbSrc = stripComments('server/db.ts');
  ok(dbSrc.includes("ensureColumn('messages', 'attachments', 'attachments TEXT')"), '7-29 messages.attachments 列有迁移');
  ok(
    /INSERT INTO messages \([^)]*attachments\)/.test(dbSrc),
    '7-30 createMessage/createMessages 的 INSERT 带 attachments 列'
  );
  const imageSrc = stripComments('server/routes/image.ts');
  ok(imageSrc.includes('app.post("/api/attachments/image"') && imageSrc.includes('storeImageBytes('),
    '7-31 图片上传端点存在且写入内容寻址图片库');
  // 注意：不能对 index.ts 用 stripComments —— 文件里有含 `/*` 的字符串字面量，
  // 去注释正则会把后面的代码整段吃掉（本闸门首跑就因此假红）。直接读原文找挂载顺序。
  const indexRaw = fs.readFileSync(path.join(ROOT, 'server/index.ts'), 'utf8');
  const rawAt = indexRaw.indexOf('app.use("/api/attachments/image", express.raw(');
  const jsonAt = indexRaw.indexOf('app.use(express.json());');
  ok(rawAt >= 0 && jsonAt > rawAt, '7-32 express.raw 必须挂在全局 express.json 之前',
    `raw@${rawAt} json@${jsonAt}`);
  ok(imageSrc.includes('Buffer.isBuffer(body)') && imageSrc.includes('mime.startsWith("image/")'),
    '7-33 上传端点校验 Buffer 与图片 mime（非图片明确报错）');
}

console.log(`\n[RESULT] ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('失败项：');
  failures.forEach(f => console.log(`  - ${f}`));
  process.exit(1);
}
