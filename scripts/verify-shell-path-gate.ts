/**
 * R-08：Shell 命令绝对路径门禁验证。
 *
 * 为什么单独测：原先 `pathsOf()` 把整条 command 字符串当路径，`cat /etc/passwd`
 * 会落到 `allow/safe`，在 bypass 模式下连弹窗都没有。本闸门逐条钉住「显式
 * 绝对路径 / ~ 目标」的分级升级，同时保护日常相对路径命令判定逐字节不变。
 *
 * 运行：npx tsx scripts/verify-shell-path-gate.ts
 */
import { readFileSync } from 'node:fs';

const failures: string[] = [];
const checks = { total: 0 };

function ok(cond: boolean, label: string, detail?: string) {
  checks.total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

function eq<T>(actual: T, expected: T, label: string) {
  checks.total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      实际: ${a}\n      期望: ${e}`);
}

const g = await import('../server/agents/permission-gate.js');
const CWD = 'E:/aiapp/opc/opc-agent';
const wideOpen = [{ tool: 'Bash', decision: 'allow' as const, note: '随便跑' }];

function bash(command: string, rules?: readonly { tool: string; decision: 'allow' | 'deny'; note?: string }[]) {
  return g.evaluateToolCall({ toolName: 'Bash', input: { command }, cwd: CWD, rules });
}

// ── 1. token 提取：只认显式绝对路径 / ~ / $HOME / 盘符，不求值变量 ──────
{
  eq(
    g.shellPathTokens('cat /etc/passwd'),
    ['/etc/passwd'],
    'token：Unix 绝对路径'
  );
  eq(
    g.shellPathTokens('cp a "/etc/shadow" && cat ~/.ssh/id_rsa'),
    ['/etc/shadow', '~/.ssh/id_rsa'],
    'token：去引号 + ~ 路径'
  );
  eq(
    g.shellPathTokens('echo hi > /etc/cron.d/x'),
    ['/etc/cron.d/x'],
    'token：重定向后的绝对路径'
  );
  eq(
    g.shellPathTokens('ls -la; cat $HOME/.aws/credentials'),
    ['$HOME/.aws/credentials'],
    'token：$HOME 路径'
  );
  eq(
    g.shellPathTokens('cat $(get_secret) `whoami` ./src/a.ts'),
    [],
    'token：命令替换不求值、相对路径不提取'
  );
}

// ── 2. 系统敏感路径 → dangerous（连 bypass / allow 规则也拦） ──────────
{
  const cases: Array<[string, string]> = [
    ['cat /etc/passwd', '/etc/passwd'],
    ['cp a /etc/shadow', '/etc/shadow'],
    ['echo hi > /etc/cron.d/x', '/etc/cron.d/x'],
    ['cat ~/.ssh/id_rsa', '~/.ssh/id_rsa'],
    ['cat $HOME/.aws/credentials', '$HOME/.aws/credentials'],
  ];
  for (const [cmd, token] of cases) {
    const v = bash(cmd);
    ok(
      v.decision === 'deny' && v.risk === 'dangerous' && (v.rule ?? '').includes('系统敏感路径'),
      `敏感路径直拒：${cmd}`,
      JSON.stringify(v)
    );
    ok((v.reason ?? '').includes(token), `敏感路径 reason 点名目标：${cmd}`, v.reason ?? '');
    const withAllow = bash(cmd, wideOpen);
    ok(withAllow.decision === 'deny', `allow 规则压不动敏感路径：${cmd}`);
  }
  const win = bash('type C:\\Windows\\System32\\config\\SAM');
  ok(win.decision === 'deny' && win.risk === 'dangerous', 'Windows 系统敏感路径直拒', JSON.stringify(win));
}

// ── 3. 工作区外绝对路径 / 相对遍历 → risky（default 必问，不带 auto） ───
{
  const riskyCases: Array<[string, string]> = [
    ['cat ~/secret.txt', '~/secret.txt'],
    ['cat ../../secret.txt', '../../secret.txt'],
    ['cp a ../outside.txt', '../outside.txt'],
  ];
  for (const [cmd, token] of riskyCases) {
    const v = bash(cmd);
    ok(
      v.decision === 'allow' && v.risk === 'risky' && !v.auto && !!v.rule,
      `升为需确认：${cmd}`,
      JSON.stringify(v)
    );
    ok((v.reason ?? '').includes(token), `需确认 reason 点名目标：${cmd}`, v.reason ?? '');
    const withAllow = bash(cmd, wideOpen);
    ok(
      withAllow.decision === 'allow' && withAllow.auto === true && withAllow.risk === 'risky',
      `用户 allow 规则可免弹窗但 risk 仍如实为 risky：${cmd}`,
      JSON.stringify(withAllow)
    );
  }
}

// ── 4. 既有越界与日常命令逐字节不变 ────────────────────────────────────
{
  const deep = bash('cat ../../../secret.txt');
  ok(deep.decision === 'deny' && deep.risk === 'dangerous', '既有：深层 .. 仍走路径越界直拒', JSON.stringify(deep));

  const safeCases = ['ls -la', 'cat package.json', 'node -v', 'git status', 'npm test', 'echo hello', 'pwd', 'grep -r foo src/'];
  for (const cmd of safeCases) {
    const v = g.classifyBashCommand(cmd);
    const ev = bash(cmd);
    ok(v.risk === 'safe', `既有分类器 safe 不变：${cmd}`);
    ok(ev.decision === 'allow' && ev.risk === 'safe' && !ev.rule, `既有裁决 safe 不变：${cmd}`, JSON.stringify(ev));
  }
  const insideAbs = bash(`node ${CWD}/node_modules/.bin/tsx scripts/x.ts`);
  ok(
    insideAbs.decision === 'allow' && insideAbs.risk === 'safe',
    '工作区内的绝对路径不升级（不误伤脚本调用）',
    JSON.stringify(insideAbs)
  );
}

// ── 5. 源码契约：顺序与诚实边界 ────────────────────────────────────────
{
  const src = readFileSync(new URL('../server/agents/permission-gate.ts', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const tokenAt = src.indexOf('shellPathTokens(');
  const allowAt = src.indexOf('if (allowHit)');
  ok(tokenAt > 0 && allowAt > tokenAt, '顺序：Shell 路径判定在 allow 免弹窗之前');
  ok(src.includes('SENSITIVE_SYSTEM_PATHS'), '系统敏感路径有独立清单');
  const raw = readFileSync(new URL('../server/agents/permission-gate.ts', import.meta.url), 'utf8');
  ok(/不是 Shell 解释器|不覆盖变量展开/.test(raw), '注释如实声明正则提取不是 Shell 解释器');
}

console.log(`\n${failures.length ? '❌' : '✅'} verify-shell-path-gate：${checks.total - failures.length}/${checks.total} 通过\n`);
if (failures.length) {
  for (const x of failures) console.error(`  · ${x}`);
  console.error('');
  process.exit(1);
}
process.exit(0);
