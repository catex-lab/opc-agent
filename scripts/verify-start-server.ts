/**
 * 拆启动闸门（C1 / 绞杀者第 0 期）。
 *
 * 「import 即启动」的坑：
 *   · import 后自启动 → harness 无法独立测试/重启，两个实例抢端口（EADDRINUSE）；
 *   · 改成函数后忘了直接运行时自启动 → dev:server / 打包态起不来；
 *   · 幂等判断用 listening（异步）→ 连续调用两次仍 EADDRINUSE。
 * 用子进程实测三种启动形态，钉到最外层可观测量（HTTP 200 / 实例身份）。
 *
 * 运行：npx tsx scripts/verify-start-server.ts
 */
import './lib/temp-data-dir.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const failures: string[] = [];
let total = 0;
function ok(cond: boolean, label: string, detail?: string) {
  total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

const root = mkdtempSync(join(tmpdir(), 'opc-start-server-'));
const runner = join(process.cwd(), '.tmp');

/**
 * 用独立的 tsx 子进程跑一段脚本，返回 stdout。
 *
 * 60s 是**夹具超时**，不是产品 SLA：本机环境的 NODE_OPTIONS 会注入沙箱 shim，
 * 子进程启动偶发要 20s 以上，20s 会把「还在 import」误判成「启动失败」。
 * 真正的判据仍看 NULL/FUNC/LISTEN/HTTP 这些实际输出，放宽这里不放宽断言。
 */
function runTsx(script: string, env: Record<string, string>, timeoutMs = 60_000): string {
  const file = join(root, `probe-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(file, script);
  try {
    return execFileSync(process.execPath, [join(process.cwd(), 'node_modules/tsx/dist/cli.mjs'), file], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e: any) {
    return (e.stdout ?? '') + '\n__ERR__' + (e.stderr ?? e.message);
  }
}

function main() {
  const portA = 39901, portB = 39902;
  // 父进程算好 file URL（避免模板里多层转义反斜杠）
  const indexUrl = 'file:///' + process.cwd().split('\\').join('/') + '/server/index.ts';
  // [1] import 不自启动：server === null，且导出 startServer
  const r1 = runTsx(`
    process.env.OPC_DATA_DIR = ${JSON.stringify(join(root, 'd1'))};
    process.env.PORT = '${portA}';
    const m = await import('${indexUrl}');
    console.log('NULL=' + (m.server === null));
    console.log('FUNC=' + (typeof m.startServer === 'function'));
    process.exit(0);
  `, {});
  ok(/NULL=true/.test(r1), 'import 后 server 为 null（不自启动）', r1.slice(0, 200));
  ok(/FUNC=true/.test(r1), '导出 startServer() 函数', r1.slice(0, 200));

  // [2] 手动 startServer + 幂等 + HTTP
  const r2 = runTsx(`
    process.env.OPC_DATA_DIR = ${JSON.stringify(join(root, 'd2'))};
    process.env.PORT = '${portB}';
    const m = await import('${indexUrl}');
    const a = m.startServer(), b = m.startServer();
    console.log('SAME=' + (a === b));
    await new Promise(r => setTimeout(r, 1200));
    console.log('LISTEN=' + a.listening);
    const res = await fetch('http://127.0.0.1:${portB}/api/agents');
    console.log('HTTP=' + res.status);
    a.close(); process.exit(0);
  `, {});
  ok(/SAME=true/.test(r2), 'startServer 幂等（连调两次同一实例）', r2.slice(0, 200));
  ok(/LISTEN=true/.test(r2), 'startServer 后开始监听', r2.slice(0, 200));
  ok(/HTTP=200/.test(r2), '启动后 API 可用（HTTP 200）', r2.slice(0, 200));

  // [3] 静态闸门：主进程启动模型（M01 起双轨）。
  //
  // M01 后 main.ts **不允许静态 import** server/index —— db.ts 在模块顶层开
  // SQLite，静态 import 会让主进程在 harness 模式下也开一个同库连接。新契约：
  //   · harness 路（默认）：harnessManager spawn 子进程，main 不碰 server 模块；
  //   · 老路（OPC_HARNESS=0）：动态 import + startServer()（惰性，仅回退时执行）。
  // 两轨都必须可从 main.ts 源码上看出证据，且「静态 import server/index」必须缺席。
  const main = readFileSync(join(process.cwd(), 'electron/main.ts'), 'utf8');
  ok(!/import \{ startServer \} from '\.\.\/server\/index\.js'/.test(main),
    'main 不静态 import server/index（防主进程重复开库）');
  ok(/await import\('\.\.\/server\/index\.js'\)/.test(main), '老路：main 动态 import startServer（惰性）');
  ok(/m\.startServer\(\)!/.test(main), '老路：main 显式调用 startServer');
  ok(/harnessManager\s*\n?\s*\.start\(|void harnessManager/.test(main), '新路：main 拉起 harness 子进程');
  const idx = readFileSync(join(process.cwd(), 'server/index.ts'), 'utf8');
  ok(/export function startServer\(\)/.test(idx), 'index.ts 导出 startServer');
  ok(/export let server/.test(idx), 'server 是 live binding 导出');
  ok(/if \(entry === self\) startServer\(\)/.test(idx), '有直接运行自启动守卫');

  if (failures.length) {
    console.error(`[START] ✗ ${failures.length}/${total} 失败`);
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }
  console.log(`[START] ✓ ${total}/${total} 全部通过`);
}
main();
