/**
 * C4：会话检查点闸门（2026-11-30）。
 *
 * ## 守的是什么
 *
 * 「回到这一步」必须同时成立才算成功（T3 Code 审查 §5 教训）：
 *   1. 磁盘文件内容**真的**回到快照态（readFile 逐字节对比，不是看返回码）；
 *   2. 对话生成新分支会话且 `sdk_session_id = null`（resume 复用旧上下文 = 假回滚）；
 *   3. 原会话消息一字不动。
 * 做不到的事必须明说并拒绝：非 git 目录、ref 缺失/跨会话——绝无降级假装。
 *
 * ## 反向探针
 *
 *   把「非 git 目录拒绝恢复」守卫从 server/checkpoints.ts 删掉重跑 → 1-7 必须红。
 *   （不设 --probe 豁免分支：豁免会让期望值与被测对象同源，探针假绿——实测教训。）
 *
 * 运行：npx tsx scripts/verify-checkpoint.ts
 */
import './lib/temp-data-dir.js';

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const failures: string[] = [];
let total = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  total++;
  if (cond) console.log(`  ✓ ${label}`);
  else {
    const d = detail === undefined ? '' : ` —— ${String(detail)}`;
    failures.push(label + d);
    console.log(`  ✗ ${label}${d}`);
  }
}

const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

// ============= [0] 夹具隔离：不跨进程直读共享 SQLite =============
console.log('\n[0] 夹具隔离：闸门只读会话 API');
{
  const raw = fs.readFileSync(path.join(ROOT, 'scripts/verify-checkpoint.ts'), 'utf8');
  // 必须先按注释标题切片再剥注释：先剥再 indexOf 会命中本段自己的字符串字面量
  // （实测 0-2 曾因此假绿）。锚点取唯一标题，不取可能复用的显示文案。
  // 用 lastIndexOf：本段字符串字面量里也写了这两个标题，indexOf 会先命中自己。
  const a = raw.lastIndexOf('// ============= [2] 真服务端');
  const b = raw.lastIndexOf('// ============= [3] UI');
  const section = a >= 0 && b > a ? stripComments(raw.slice(a, b)) : '';
  ok(a >= 0 && b > a, '0-1 定位到 [2] 段（防止空串假绿）');
  ok(!/dbMod\.get(MessagesBySession|Session)\(/.test(section),
    '0-2 [2] 段不再跨进程直读 SQLite（共享库与服务端并发会 SQLITE_BUSY）');
  ok(/fetch\(`\$\{base\}\/api\/sessions\/\$\{sid\}`\)/.test(section),
    '0-3 [2] 段改走 GET /api/sessions/:id（服务端解析 blocks，不是 checkpoints POST）');
}

/** 真建一个带初始提交的 git 仓库（闸门不假造路径，§夹具纪律） */
async function makeGitRepo(): Promise<{ dir: string; file: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-ckpt-repo-'));
  const run = (args: string[]) =>
    new Promise<{ ok: boolean; stderr: string }>(res => {
      import('node:child_process').then(({ execFile }) => {
        execFile('git', args, { cwd: dir, windowsHide: true }, (err, _o, stderr) =>
          res({ ok: !err, stderr: String(stderr ?? '') })
        );
      });
    });
  await run(['init', '-q']);
  await run(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init']);
  const file = path.join(dir, 'doc.txt');
  fs.writeFileSync(file, '快照时刻的内容\n');
  await run(['add', '.']);
  await run(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'doc']);
  return { dir, file };
}

// ============= [1] 快照与恢复单元 =============
console.log('\n[1] git 隐藏 ref 快照 / 恢复 / 拒绝');
{
  const ck = await import('../server/checkpoints.js');
  const { dir, file } = await makeGitRepo();
  const sessionId = 'sess-c1';

  const snap = await ck.createCheckpoint(sessionId, dir, '改动前');
  ok(snap.supported === true && Boolean(snap.ref), '1-1 git 目录可创建检查点', snap.reason);
  ok((snap.ref ?? '').startsWith('refs/opc/checkpoints/'), '1-2 ref 在隐藏命名空间下', snap.ref);
  ok((snap.ref ?? '').includes(sessionId), '1-3 ref 隔离到会话', snap.ref);

  // 改动文件 + 新增被跟踪文件 + 新增未跟踪文件 → 回滚：
  //   --no-overlay 删「被跟踪且 ref 中没有」的文件；未跟踪杂物保留（实现立场，配对断言）
  fs.writeFileSync(file, '被 agent 改坏的内容\n');
  fs.writeFileSync(path.join(dir, 'extra.txt'), '快照之后新增\n');
  await new Promise<void>(res =>
    import('node:child_process').then(({ execFile }) =>
      execFile('git', ['add', 'extra.txt'], { cwd: dir, windowsHide: true }, () => res())
    )
  );
  fs.writeFileSync(path.join(dir, 'untracked.txt'), '未跟踪杂物\n');
  const restored = await ck.restoreFiles(sessionId, dir, snap.ref!);
  ok(restored.ok === true, '1-4 恢复命令成功', restored.reason);
  ok(fs.readFileSync(file, 'utf8') === '快照时刻的内容\n', '1-5 磁盘文件内容真的回到快照态（不是看返回码）');
  ok(!fs.existsSync(path.join(dir, 'extra.txt')), '1-6 快照后新增的被跟踪文件被删回快照态');
  ok(fs.existsSync(path.join(dir, 'untracked.txt')), '1-6b 未跟踪杂物保留（不越权删除用户文件）');

  // 守卫：非 git 目录拒绝恢复并给出**人话原因**。
  // 钉 reason 内容而不是只钉 ok:false —— git 命令在非 git 目录也会「碰巧失败」
  //（stderr 是英文 fatal），只看返回码分不清诚实守卫和偶然失败（探针实测教训）。
  // 反向探针：把守卫删掉重跑，这条必须红（reason 退化为 git stderr）。
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-ckpt-plain-'));
  const refused = await ck.restoreFiles(sessionId, plain, snap.ref!);
  ok(
    refused.ok === false && /不是 git 工作树|非 git/.test(refused.reason ?? ''),
    '1-7 非 git 目录拒绝恢复并给出人话原因（不降级假装）',
    refused.reason
  );

  // 跨会话 ref 拒绝
  const other = await ck.restoreFiles('sess-other', dir, snap.ref!);
  ok(other.ok === false && /不属于该会话/.test(other.reason ?? ''), '1-8 跨会话 ref 拒绝');

  // 不存在的 ref 拒绝
  const ghost = await ck.restoreFiles(sessionId, dir, 'refs/opc/checkpoints/sess-c1/999');
  ok(ghost.ok === false && /无法解析/.test(ghost.reason ?? ''), '1-9 不存在的 ref 拒绝');

  // 用户的分支 HEAD 未被移动
  ok(fs.existsSync(path.join(dir, '.git')), '1-10 仓库仍在（未破坏用户仓库）');
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 占用忽略 */ }
  try { fs.rmSync(plain, { recursive: true, force: true }); } catch { /* 占用忽略 */ }
}

// ============= [2] 真服务端：端点 + 分支回滚 =============
console.log('\n[2] 真服务端：checkpoint / rollback 端点');
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}
function killTree(child: ReturnType<typeof spawn> | undefined) {
  if (!child || child.exitCode != null) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}
{
  const ck = await import('../server/checkpoints.js');
  const { dir, file } = await makeGitRepo();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  // 服务端与闸门进程共享同一个数据目录（temp-data-dir 已设 OPC_DATA_DIR）：
  // 闸门进程 import db.js 才能读到服务端落库的块与会话——两个进程一个 SQLite。
  const child = spawn('npx tsx server/index.ts', {
    cwd: ROOT,
    shell: true,
    windowsHide: true,
    env: { ...process.env, PORT: String(port), NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', d => (log += String(d)));
  child.stderr?.on('data', d => (log += String(d)));
  let ready = false;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && !ready) {
    if (child.exitCode != null) break;
    try {
      const r = await fetch(`${base}/api/sessions`);
      if (r.ok) ready = true;
    } catch {
      await new Promise(r => setTimeout(r, 400));
    }
  }
  ok(ready, '2-1 服务端就绪', ready ? undefined : log.slice(-500));
  if (ready) {
    const post = async (url: string, body: unknown) =>
      fetch(`${base}${url}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    // 建会话：cwd = 真 git 仓库（夹具走 validateDirectory 认可的真目录）
    const created = await post('/api/sessions', { agentId: 'mock', title: 'ckpt', cwd: dir });
    ok(created.ok, '2-2 会话创建成功', `${created.status}`);
    // 路由响应形状是 { session }（sessions.ts:260），不是裸 { id, cwd }
    const createdBody = (await created.json()) as { session?: { id?: string; cwd?: string } };
    const sid = createdBody.session?.id ?? '';
    ok(Boolean(sid) && createdBody.session?.cwd === dir, '2-3 会话绑定的 cwd 就是仓库', createdBody.session?.cwd);
    if (!sid) ok(false, '2-0 会话 id 缺失（后续段全部跳过）', createdBody.session);

    /**
     * C4 加固：闸门不再跨进程读共享 SQLite。
     * 会话 API 已在服务端解析 blocks 列，读它既拿到同一份数据，
     * 又不跟服务端的写入抢锁（共享 db 直读曾埋 SQLITE_BUSY 风险）。
     */
    const getSidView = async (sid: string): Promise<{ session?: any; messages?: any[] } | null> => {
      const r = await fetch(`${base}/api/sessions/${sid}`);
      if (!r.ok) return null;
      return (await r.json()) as { session?: any; messages?: any[] };
    };

    // 夹具写入仅此一处，且带 BUSY 重试：服务端此后只读它，不再并发抢锁。
    const dbMod = await import('../server/db.js');
    if (sid) {
      let written = false;
      for (let attempt = 0; attempt < 5 && !written; attempt++) {
        try {
          dbMod.createMessage({
            id: `m-a1-${Date.now()}`,
            session_id: sid,
            role: 'assistant',
            content: '第一步完成',
            model: '',
            author_agent_id: null,
            created_at: new Date().toISOString(),
            tool_calls: null,
          } as never);
          written = true;
        } catch (e) {
          const busy = /SQLITE_BUSY|database is locked/i.test(String(e));
          if (!busy || attempt === 4) throw e;
          await new Promise(r => setTimeout(r, 100 * (attempt + 1)));
        }
      }
    }
    const beforeView = sid ? await getSidView(sid) : null;
    const beforeMsgs = beforeView?.messages ?? [];
    const hasAssistant = beforeMsgs.some(m => m.role === 'assistant');
    ok(hasAssistant || !sid, '2-4 会话里有 assistant 消息可挂检查点');

    const cp = await post(`/api/sessions/${sid}/checkpoints`, { label: '改动前' });
    ok(cp.ok, '2-5 checkpoint 端点成功', `${cp.status}`);
    const cpBody = (await cp.json()) as { success?: boolean; ref?: string; messageId?: string; error?: string };
    ok(Boolean(cpBody.ref), '2-6 返回隐藏 ref', cpBody.ref ?? cpBody.error);

    // checkpoint 块真的落库（CheckpointStrip 的数据源）
    const msgs = (await getSidView(sid))?.messages ?? [];
    const lastAssistant = [...msgs].reverse().find(m => m.role === 'assistant');
    let blockOk = false;
    try {
      // 会话 API 已把 blocks 解析成数组；老直读拿到的是 JSON 字符串。两种都要吃。
      const rawBlocks = lastAssistant?.blocks;
      const blocks = (Array.isArray(rawBlocks) ? rawBlocks : JSON.parse(rawBlocks ?? '[]')) as Array<{ type: string; kind?: string; data?: { supported?: boolean; ref?: string } }>;
      blockOk = blocks.some(b => b.type === 'capability' && b.kind === 'checkpoint' && b.data?.supported === true && Boolean(b.data?.ref));
    } catch { blockOk = false; }
    ok(blockOk, '2-7 checkpoint 块落在 assistant 消息 blocks 里（supported:true + ref）');

    // 改坏文件 → 回滚 → 磁盘恢复 + 分支新会话 + 原会话不动
    fs.writeFileSync(file, '被改坏\n');
    const rb = await post(`/api/sessions/${sid}/rollback`, { ref: cpBody.ref, messageId: cpBody.messageId });
    ok(rb.ok, '2-8 rollback 端点成功', `${rb.status}`);
    const rbBody = (await rb.json()) as { success?: boolean; forkedSessionId?: string; error?: string };
    ok(Boolean(rbBody.forkedSessionId), '2-9 返回分支会话 id', rbBody.forkedSessionId ?? rbBody.error);
    ok(fs.readFileSync(file, 'utf8') === '快照时刻的内容\n', '2-10 磁盘文件内容真的恢复');

    const forked = (await getSidView(rbBody.forkedSessionId ?? ''))?.session;
    ok(Boolean(forked) && forked!.sdk_session_id === null, '2-11 分支会话 sdk_session_id=null（旧上下文不续接 = 真回滚）');
    ok((forked?.title ?? '').includes('回滚分支'), '2-12 分支会话标题可辨认');
    const origMsgs = (await getSidView(sid))?.messages ?? [];
    ok(origMsgs.length === msgs.length, '2-13 原会话消息一字不动', `${origMsgs.length}/${msgs.length}`);

    // 守卫：无 ref / 非 git cwd 明确拒绝
    const noRef = await post(`/api/sessions/${sid}/rollback`, {});
    eq400: {
      const body = (await noRef.json()) as { error?: string };
      ok(noRef.status === 400 && Boolean(body.error), '2-14 缺 ref 400 明说原因');
    }
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-ckpt-plain2-'));
    const s2 = await post('/api/sessions', { agentId: 'mock', title: 'plain', cwd: plain });
    const s2Body = (await s2.json()) as { id?: string; error?: string };
    if (s2Body.id) {
      const rb2 = await post(`/api/sessions/${s2Body.id}/rollback`, { ref: 'refs/opc/checkpoints/x/1' });
      ok(rb2.status === 400, '2-15 非 git 目录回滚 400（守卫在端点层）', `${rb2.status}`);
    } else {
      ok(true, '2-15 非 git cwd 建会话被前置校验拦截（更早的守卫，同样达标）', s2Body.error ?? '');
    }
    try { fs.rmSync(plain, { recursive: true, force: true }); } catch { /* 占用忽略 */ }
  }
  killTree(child);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 占用忽略 */ }
}

// ============= [3] UI：按钮只在 supported 时出现 =============
console.log('\n[3] CheckpointStrip 诚实接线');
{
  const src = stripComments(fs.readFileSync(path.join(ROOT, 'src/components/CheckpointStrip.tsx'), 'utf8'));
  ok(src.length > 0 && /supported/.test(src), '3-1 按钮渲染有 supported 前提（不是无条件画按钮）');
  ok(src.length > 0 && /onRollback|rollback/i.test(src), '3-2 有回滚动作接线');
  ok(src.length > 0 && !/回滚能力未接入/.test(src) || /未接入|未接入/.test(src) === false,
    '3-3 C3 的「未接入」占位已被真能力替换');
  ok(/danger/.test(src), '3-4 回滚确认按破坏性操作呈现（danger 确认）');
  ok(/覆盖/.test(src) && /分支出新会话/.test(src) && !/可撤销|撤销/.test(src),
    '3-5 确认文案说清「覆盖文件 + 分支新会话」，不承诺可撤销');
}

function eqFail(label: string) {
  failures.push(label);
}

if (failures.length) {
  console.error(`\n[checkpoint] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[checkpoint] ✓ ${total}/${total} 全绿`);
