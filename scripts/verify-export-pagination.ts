/**
 * 会话导出分页完整性闸门（V30-DATA-2）。
 *
 * ## 守什么
 *
 * `GET /api/sessions/:id` 是分页接口（默认最新 50 条）。导出如果只拉一页，
 * 超过 50 条的会话会静默缺最早部分，而文件「看起来是完整的」。这里真起
 * 服务端、真往库里写 120 条消息，用真实 HTTP 抓取跑导出拉取逻辑：
 *
 *   [1] 接口默认一页确实只有 50 条（证明夹具确实跨页，不是一页装得下）
 *   [2] 导出拉取 = 库内全部 120 条，首尾都在、顺序正确、无重复
 *   [3] Markdown 正文包含首尾消息且 120 条一条不少
 *   [4] 中途失败 / 游标缺失 / 游标原地打转 → 明确抛错，不返回半截结果
 *
 * 运行：npx tsx scripts/verify-export-pagination.ts
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-export-pagination-'));
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });

let total = 0;
const failures: string[] = [];
function ok(cond: boolean, label: string, detail?: string) {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitReady(base: string, child: ChildProcess, timeoutMs = 60_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode != null) return false;
    try {
      const res = await fetch(`${base}/api/sessions`);
      if (res.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise(r => setTimeout(r, 400));
  }
  return false;
}

function killTree(child: ChildProcess) {
  if (child.exitCode != null) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}

const TOTAL_MSGS = 120;

async function main() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  console.log(`\n会话导出分页（服务端 :${port}）`);

  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const child = spawn(process.execPath, [tsxCli, 'server/index.ts'], {
    cwd: ROOT,
    windowsHide: true,
    env: { ...process.env, PORT: String(port), OPC_DATA_DIR: DATA, NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', d => {
    log += String(d);
  });
  child.stderr?.on('data', d => {
    log += String(d);
  });

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    killTree(child);
    try {
      fs.rmSync(TMP, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };
  process.on('exit', cleanup);

  try {
    const ready = await waitReady(base, child);
    ok(ready, '服务端启动并就绪', ready ? '' : log.slice(-400));
    if (!ready) return;

    const created = await (
      await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '导出分页', agentId: 'workbuddy' }),
      })
    ).json();
    const sid: string = created.session?.id;
    ok(!!sid, '会话创建成功', sid);
    if (!sid) return;

    // 往库里写 120 条消息（时间递增 1 秒，id/content 带序号）
    const dbPath = path.join(DATA, 'chat.db');
    const raw = new DatabaseSync(dbPath);
    const ins = raw.prepare(
      `INSERT INTO messages (id, session_id, role, content, model, author_agent_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
    for (let i = 1; i <= TOTAL_MSGS; i++) {
      const n = String(i).padStart(3, '0');
      const at = new Date(baseMs + i * 1000).toISOString();
      ins.run(
        `m${n}`,
        sid,
        i % 2 === 1 ? 'user' : 'assistant',
        `消息-${n}`,
        i % 2 === 0 ? 'test-model' : null,
        i % 2 === 0 ? 'workbuddy' : null,
        at
      );
    }
    const dbCount = (raw.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(sid) as { n: number }).n;
    raw.close();
    ok(dbCount === TOTAL_MSGS, `夹具：库内 ${TOTAL_MSGS} 条消息`, String(dbCount));

    // ── [1] 接口默认一页只有 50 条（跨页是真实存在的）────────────────
    console.log('\n[1] 接口默认分页');
    const firstPage = await (await fetch(`${base}/api/sessions/${sid}`)).json();
    ok(firstPage.messages?.length === 50, '默认一页 50 条（>50 条的会话确实跨页）', String(firstPage.messages?.length));
    ok(firstPage.hasMore === true, '默认一页 hasMore=true');

    // ── [2] 导出拉取 = 库内全量 ───────────────────────────────────────
    console.log('\n[2] 导出按游标拉全量');
    const { fetchAllSessionMessages, buildSessionMarkdown, EXPORT_PAGE_LIMIT } = await import(
      '../src/utils/exportSession.js'
    );
    const calls: string[] = [];
    const realFetch = async (url: string) => {
      calls.push(url);
      return fetch(`${base}${url}`);
    };
    const { session, messages } = await fetchAllSessionMessages(sid, realFetch);
    ok(calls.length >= 2, '拉取确实翻了多页', `请求数=${calls.length}，每页上限=${EXPORT_PAGE_LIMIT}`);
    ok(messages.length === dbCount, '导出条数 = 库内条数', `导出=${messages.length} 库=${dbCount}`);
    ok(messages[0]?.id === 'm001', '首条（最早）消息在', messages[0]?.id);
    ok(messages[messages.length - 1]?.id === 'm120', '末条（最新）消息在', messages[messages.length - 1]?.id);
    const ids = messages.map(m => m.id);
    ok(new Set(ids).size === ids.length, '没有重复消息');
    ok(
      ids.every((id, i) => i === 0 || ids[i - 1] < id),
      '顺序为时间正序（旧 → 新）'
    );
    ok(session?.id === sid, '元信息取自同一会话', String(session?.id));

    // ── [3] Markdown 正文完整 ─────────────────────────────────────────
    console.log('\n[3] 导出正文');
    const meta = {
      id: session.id,
      title: session.title ?? '未命名会话',
      model: session.model ?? '',
      agent_id: session.agent_id ?? null,
      kind: session.kind ?? null,
      agent_ids: session.agent_ids ?? null,
      cwd: session.cwd ?? null,
      scenario_id: session.scenario_id ?? null,
      created_at: session.created_at ?? new Date().toISOString(),
    };
    const md = buildSessionMarkdown(meta, messages);
    ok(md.includes('消息-001'), '正文含最早一条消息');
    ok(md.includes('消息-120'), '正文含最新一条消息');
    const headings = (md.match(/^## /gm) ?? []).length;
    ok(headings === TOTAL_MSGS, `正文小节数 = ${TOTAL_MSGS}`, String(headings));

    // ── [4] 失败与游标异常必须抛错，不许产出半截结果 ──────────────────
    console.log('\n[4] 失败明确报错');
    let failErr = '';
    try {
      await fetchAllSessionMessages(sid, async url => {
        if (url.includes('before=')) {
          return { ok: false, status: 500, json: async () => ({}) };
        }
        return fetch(`${base}${url}`);
      });
    } catch (e: any) {
      failErr = String(e?.message ?? e);
    }
    ok(/HTTP 500/.test(failErr), '中途一页失败 → 抛错并带 HTTP 状态', failErr || '（没有抛错）');

    let cursorErr = '';
    try {
      await fetchAllSessionMessages(sid, async () => ({
        ok: true,
        status: 200,
        json: async () => ({ session: { id: sid }, messages: [{ id: 'x', role: 'user', content: 'x', created_at: '' }], hasMore: true, nextCursor: null }),
      }));
    } catch (e: any) {
      cursorErr = String(e?.message ?? e);
    }
    ok(/游标/.test(cursorErr), 'hasMore=true 但无游标 → 抛错', cursorErr || '（没有抛错）');

    let loopErr = '';
    try {
      await fetchAllSessionMessages(sid, async () => ({
        ok: true,
        status: 200,
        json: async () => ({ session: { id: sid }, messages: [{ id: 'x', role: 'user', content: 'x', created_at: '' }], hasMore: true, nextCursor: 'same-cursor' }),
      }));
    } catch (e: any) {
      loopErr = String(e?.message ?? e);
    }
    ok(/重复|死循环/.test(loopErr), '游标原地打转 → 抛错（不会无限翻页）', loopErr || '（没有抛错）');

    // 反向对照：只拉一页（旧实现行为）会明显少于库内条数 —— 证明本闸门能抓到截断
    const onePage = await (await fetch(`${base}/api/sessions/${sid}?limit=${EXPORT_PAGE_LIMIT}`)).json();
    ok(
      onePage.messages.length < dbCount && onePage.hasMore === true,
      '反向对照：只拉一页时条数不足且 hasMore=true（旧实现会被本闸门判红）',
      `一页=${onePage.messages.length} 库=${dbCount}`
    );
  } finally {
    cleanup();
  }
}

main()
  .catch(err => {
    console.error('\n脚本异常：', err);
    failures.push('脚本异常');
  })
  .finally(() => {
    console.log(`\n导出分页断言：${total - failures.length}/${total} 通过`);
    if (failures.length) {
      console.log('\n✗ 失败项：');
      for (const f of failures) console.log(`  · ${f}`);
      process.exit(1);
    }
    console.log('✓ 导出按游标拉全量、失败明确报错、正文完整');
    process.exit(0);
  });
