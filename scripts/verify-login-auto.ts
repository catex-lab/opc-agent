/**
 * 登录自动导航闸门（login.autoInputs / AutoDriver）。
 *
 * 层次：
 *   [F] 纯函数 + 确定性状态机 —— 注入假定时器，逐帧验证输出匹配时序：
 *       expect 命中 → settle → 发非凭据键 → 推进下一步；单调游标防重放；
 *       超时/用户接管非致命停发；安全守卫拦凭据；ptyOnly 与管道版边界。
 *   [S] 源码/定义契约 —— antigravity 已核实实例、路由与前端接线、文案双份。
 *   [P] 反向探针 —— 拆掉守卫/单调游标/取消接线，必须变红。
 *
 * 运行：npx tsx scripts/verify-login-auto.ts [--probe=no-guard|no-cursor|no-cancel]
 */

import './lib/temp-data-dir.js';

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const probe = (() => {
  const eq = process.argv.find(a => a.startsWith('--probe='));
  if (eq) return eq.slice('--probe='.length);
  const i = process.argv.indexOf('--probe');
  return i >= 0 ? process.argv[i + 1] : null;
})();

let pass = 0;
let fail = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    pass += 1;
    if (!probe) console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    console.error(`  ✗ ${name}: ${(e as Error).message.split('\n')[0]}`);
  }
}

const sourceCache = new Map<string, string>();
function repoSource(rel: string, mutate?: (src: string) => string): string {
  const key = mutate ? `${rel}::probe` : rel;
  if (!sourceCache.has(key)) {
    let src = fs.readFileSync(path.join(import.meta.dirname, '..', rel), 'utf8');
    if (mutate) src = mutate(src);
    sourceCache.set(key, src);
  }
  return sourceCache.get(key)!;
}

const MUTATIONS: Record<string, { file: string; apply: (src: string) => string }> = {
  'no-guard': {
    file: 'server/agents/loginRunner.ts',
    apply: src => src.replace('const bad = autoSendGuard(step.send);', 'const bad: string | null = null;'),
  },
  'no-cursor': {
    file: 'server/agents/loginRunner.ts',
    apply: src => src.replace('const slice = this.buffer.slice(this.cursor);', 'const slice = this.buffer;'),
  },
  'no-cancel': {
    file: 'server/agents/loginRunner.ts',
    apply: src => src.replace('export function writeLogin(data: string): void {\n  cancelAuto();', 'export function writeLogin(data: string): void {\n  // cancelAuto();'),
  },
};

// ── 假定时器：完全确定性，不依赖真实时钟 ──────────────────────────────
interface FakeTimer {
  id: number;
  fn: () => void;
  ms: number;
  cleared: boolean;
}
class FakeClock {
  timers: FakeTimer[] = [];
  private next = 1;
  setTimeout = (fn: () => void, ms: number): number => {
    const id = this.next++;
    this.timers.push({ id, fn, ms, cleared: false });
    return id;
  };
  clearTimeout = (id: unknown): void => {
    const t = this.timers.find(x => x.id === id);
    if (t) t.cleared = true;
  };
  /** 只触发最早到期的一个未取消定时器（贴近真实事件循环，避免同轮连锁误触发超时） */
  tick(): void {
    const due = this.timers.filter(t => !t.cleared).sort((a, b) => a.ms - b.ms);
    if (!due.length) return;
    const t = due[0];
    t.cleared = true;
    this.timers = this.timers.filter(x => x !== t);
    t.fn();
  }
  pending(): number {
    return this.timers.filter(t => !t.cleared).length;
  }
}

async function main(): Promise<void> {
  // 源码契约读取按探针变异；纯函数/状态机部分始终跑真实实现（变异由源码断言抓红）
  const mutation = probe ? MUTATIONS[probe] : null;
  const S = (rel: string) =>
    repoSource(rel, mutation && mutation.file === rel ? mutation.apply : undefined);

  const { matchAutoExpect, autoSendGuard, AutoDriver } = await import('../server/agents/loginRunner.js');

  console.log('\n[F] 纯函数：expect 匹配与安全守卫');
  check('子串 expect 忽略大小写并返回命中区间', () => {
    const hit = matchAutoExpect('Select login method', 'hi\nSELECT LOGIN METHOD\n>');
    assert.ok(hit && hit.index === 3 && hit.length === 'SELECT LOGIN METHOD'.length);
    assert.equal(matchAutoExpect('not-here', 'anything'), null);
  });
  check('正则 expect 支持自定义 flags，非法正则不抛错', () => {
    const hit = matchAutoExpect({ pattern: 'paste .* authorization code', flags: 'i' }, 'PASTE THE AUTHORIZATION CODE');
    assert.ok(hit && hit.length > 0);
    assert.equal(matchAutoExpect({ pattern: '[' }, 'anything'), null);
  });
  check('安全守卫拒绝空键流 / 超长 / 疑似凭据，放行导航键', () => {
    assert.ok(autoSendGuard(''));
    assert.ok(autoSendGuard('x'.repeat(80)));
    assert.ok(autoSendGuard('sk-abcdefghijklmnopqrst')); // secret-scan:ignore（假凭据样本，测守卫）
    assert.ok(autoSendGuard('ghp_abcdefghijklmnopqrstuvwx'));
    assert.ok(autoSendGuard('-----BEGIN RSA PRIVATE KEY-----')); // secret-scan:ignore（假私钥样本，测守卫）
    assert.equal(autoSendGuard('\r'), null);
    assert.equal(autoSendGuard('\x1b[B'), null);
    assert.equal(autoSendGuard('/login\r'), null);
    assert.equal(autoSendGuard('--no-browser\r'), null);
  });

  console.log('\n[F] 确定性状态机：输出匹配时序');
  const makeDriver = (steps: any[], clock: FakeClock, out: { writes: string[]; notes: string[]; states: any[] }) =>
    new AutoDriver(
      { steps },
      {
        write: d => out.writes.push(d),
        notice: l => out.notes.push(l),
        onState: s => out.states.push(s),
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
      }
    );

  check('命中 expect → settle → 发键 → 推进下一步 → done', () => {
    const clock = new FakeClock();
    const out = { writes: [] as string[], notes: [] as string[], states: [] as any[] };
    const d = makeDriver(
      [
        { id: 's1', expect: 'Select login method', send: '\r', label: '选 Google OAuth', settleMs: 100 },
        { id: 's2', expect: 'paste the authorization code', send: '\t', settleMs: 100 },
      ],
      clock,
      out
    );
    d.start();
    d.feed('welcome\nSelect login method\n');
    clock.tick(); // settle 到期 → 发 \r，进入第 2 步
    assert.deepEqual(out.writes, ['\r']);
    assert.equal(out.states[out.states.length - 1].stepIndex, 1);
    assert.equal(out.states[out.states.length - 1].phase, 'running');
    d.feed('\r\n paste the authorization code below:');
    clock.tick(); // settle 到期 → 发 \t → done
    assert.deepEqual(out.writes, ['\r', '\t']);
    assert.equal(out.states[out.states.length - 1].phase, 'done');
    assert.equal(clock.pending(), 0, '完成后不应残留定时器');
  });

  check('单调游标防重放：旧输出不会重复触发同一步或下一步', () => {
    const clock = new FakeClock();
    const out = { writes: [] as string[], notes: [] as string[], states: [] as any[] };
    const d = makeDriver(
      [
        { id: 's1', expect: 'Select login method', send: '\r', settleMs: 0 },
        { id: 's2', expect: 'Select login method', send: '\t', settleMs: 0 },
      ],
      clock,
      out
    );
    d.start();
    // 一次喂入两遍相同文案：s1 命中第一遍后发 \r，游标跳到缓冲末尾，进入 s2
    d.feed('Select login method\nSelect login method\n');
    assert.deepEqual(out.writes, ['\r']);
    assert.equal(out.states[out.states.length - 1].phase, 'running');
    // 空增量触发一次评估：s2 expect 与 s1 相同，但这两遍都在旧缓冲里，不得命中
    d.feed('');
    assert.deepEqual(out.writes, ['\r']);
    assert.equal(out.states[out.states.length - 1].phase, 'running');
  });

  check('超时非致命：abandoned 且输出如实提示，不杀进程', () => {
    const clock = new FakeClock();
    const out = { writes: [] as string[], notes: [] as string[], states: [] as any[] };
    const d = makeDriver([{ id: 's1', expect: 'never-appears', send: '\r', timeoutMs: 5000 }], clock, out);
    d.start();
    d.feed('some unrelated output');
    clock.tick(); // 步超时
    assert.deepEqual(out.writes, []);
    assert.equal(out.states[out.states.length - 1].phase, 'abandoned');
    assert.ok(out.notes.some(n => n.includes('自动导航已停止')));
  });

  check('用户接管 cancel：立即停发 settle 中键流，phase=cancelled', () => {
    const clock = new FakeClock();
    const out = { writes: [] as string[], notes: [] as string[], states: [] as any[] };
    const d = makeDriver([{ id: 's1', expect: 'ready', send: '\r', settleMs: 100 }], clock, out);
    d.start();
    d.feed('ready');
    d.cancel();
    clock.tick();
    assert.deepEqual(out.writes, [], '取消后不得再发键');
    assert.equal(out.states[out.states.length - 1].phase, 'cancelled');
  });

  check('安全守卫在发键前拦下疑似凭据并放弃', () => {
    const clock = new FakeClock();
    const out = { writes: [] as string[], notes: [] as string[], states: [] as any[] };
    const d = makeDriver([{ id: 's1', expect: 'api key:', send: 'sk-abcdefghijklmnopqrst', settleMs: 0 }], clock, out); // secret-scan:ignore（假凭据样本，测守卫）
    d.start();
    d.feed('api key:');
    clock.tick();
    assert.deepEqual(out.writes, [], '凭据绝不代填');
    assert.equal(out.states[out.states.length - 1].phase, 'abandoned');
    assert.ok(out.notes.some(n => n.includes('安全守卫')));
  });

  if (!probe || probe === 'no-cursor') {
    check('源码：feed 必须走单调游标 slice(this.cursor)', () => {
      assert.match(S('server/agents/loginRunner.ts'), /this\.buffer\.slice\(this\.cursor\)/);
    });
  }
  if (!probe || probe === 'no-guard') {
    check('源码：发键前必须过 autoSendGuard', () => {
      assert.match(S('server/agents/loginRunner.ts'), /const bad = autoSendGuard\(step\.send\)/);
    });
  }
  if (!probe || probe === 'no-cancel') {
    check('源码：writeLogin 用户接管即取消自动导航', () => {
      const src = S('server/agents/loginRunner.ts');
      const fn = src.slice(src.indexOf('export function writeLogin'), src.indexOf('export function resizeLogin'));
      // 剥注释锚行首：注释掉的 // cancelAuto(); 不算真调用
      const lines = fn.split('\n').map(l => l.replace(/\/\/.*$/, '').trim());
      assert.ok(lines.includes('cancelAuto();'), 'writeLogin 未接取消');
    });
  }

  console.log('\n[S] 定义 / 路由 / 前端接线契约');
  check('antigravity 有已实测 autoInputs 实例且只发非凭据键', () => {
    const src = S('server/agents/definitions.ts');
    const idx = src.indexOf("id: 'antigravity'");
    const block = src.slice(idx, idx + 3000);
    assert.ok(block.includes('autoInputs: {'), 'antigravity 缺 autoInputs');
    assert.ok(block.includes("expect: 'Select login method'"), '缺实测 expect');
    assert.ok(block.includes("send: '\\r'"), '只应发回车');
  });
  check('类型 LoginAutoStep / LoginAutoInputs 已导出', () => {
    const src = S('server/agents/definitions.ts');
    assert.match(src, /export interface LoginAutoStep/);
    assert.match(src, /export interface LoginAutoInputs/);
    assert.match(src, /autoInputs\?: LoginAutoInputs/);
  });
  check('路由 /auto-cancel 已注册', () => {
    assert.ok(S('server/routes/agent-roster.ts').includes('/api/agents/login-terminal/auto-cancel'));
  });
  check('前端同步 auto 状态并显示进度/接管入口', () => {
    const dlg = S('src/components/LoginTerminalDialog.tsx');
    assert.ok(dlg.includes('setAuto('), '未同步 auto 状态');
    assert.ok(dlg.includes('data-login-auto-nav'), '未显示自动导航进度');
    assert.ok(dlg.includes('data-login-auto-takeover'), '无接管按钮');
  });
  check('已登录态文案双份且与 login.terminal.reopen 一致', () => {
    const zh = S('src/i18n/zh.ts');
    const en = S('src/i18n/en.ts');
    for (const key of ['login.terminal.autoNav', 'login.terminal.takeOver', 'login.terminal.reopen', 'login.terminal.reopenHint']) {
      assert.ok(zh.includes(`'${key}'`), `zh 缺 ${key}`);
      assert.ok(en.includes(`'${key}'`), `en 缺 ${key}`);
    }
  });

  console.log(`\n═══ 结果：${pass} 通过 / ${fail} 失败 ═══`);
  if (probe) {
    if (fail === 0) {
      console.error(`探针失败：变异（${probe}）后闸门仍然全绿——探针无效`);
      process.exit(1);
    }
    console.log(`探针有效：变异后 ${fail} 条变红（按预期）`);
    process.exit(0);
  }
  process.exit(fail > 0 ? 1 : 0);
}

void main();
