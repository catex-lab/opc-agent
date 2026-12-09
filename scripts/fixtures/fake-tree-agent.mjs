/**
 * 假「agent 子进程」——专门给 verify-v2-smoke 验进程树清理（V8）。
 *
 * 行为：
 *   1. 启动后立刻 spawn 一个孙进程（node -e，持续保活）；
 *   2. 把父子两个 PID 写到 <FAKE_TREE_DIR>/pids.json；
 *   3. 父进程每秒往 stdout 写一行文本事件，模拟持续输出；
 *   4. 收到 SIGTERM 就退出（孙进程不会自动退，必须由 killProcessTree 连树杀掉）。
 *
 * 为什么孙进程要独立保活：如果只测父进程退出，杀 PID 就够了，测不出
 * 「进程树」清理——真实事故正是父死了、孙进程还在跑（占着端口/文件）。
 */
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const dir = process.env.FAKE_TREE_DIR || process.cwd();
const pidFile = `${dir}/pids.json`;

// 孙进程：只保活，不做别的。设置 detached=false，随父进程组一起被杀。
const grandchild = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
  stdio: 'ignore',
  windowsHide: true,
});

fs.writeFileSync(
  pidFile,
  JSON.stringify({ parent: process.pid, grandchild: grandchild.pid }),
  'utf8'
);

// 持续输出：模拟一个还在干活的 agent（每行一个 JSON 事件）
const tick = setInterval(() => {
  process.stdout.write(JSON.stringify({ type: 'text', content: 'tick' }) + '\n');
}, 500);

const shutdown = () => {
  clearInterval(tick);
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
