/**
 * 验证闸门：Chat ↔ PTY 终端互通原语（OSC 7501、TerminalManager、buildTerminalLaunchSpec）。
 */
import assert from 'node:assert/strict';
import {
  MAX_TERMINAL_TABS,
  parseOsc7501,
  TerminalManager,
} from '../electron/terminal.js';
import { buildTerminalLaunchSpec } from '../server/agents/terminal-launch.js';

let passed = 0;
function ok(name: string) {
  passed += 1;
  console.log(`PASS ${name}`);
}

function main() {
  // 1. parseOsc7501 多种形态与容错
  assert.equal(parseOsc7501('plain stdout no osc'), null);
  assert.deepEqual(parseOsc7501('\x1b]7501;{"state":"working","children":2}\x07'), {
    state: 'working',
    childCount: 2,
  });
  assert.deepEqual(parseOsc7501('\x1b]7501;{"state":"blocked","kind":"permission","detail":"rm"}\x1b\\'), {
    state: 'blocked',
    kind: 'permission',
    detail: 'rm',
  });
  assert.deepEqual(parseOsc7501('\x1b]7501;idle\x07'), { state: 'idle' });
  assert.deepEqual(parseOsc7501('\x1b]7501;blocked:auth\x07'), { state: 'blocked', kind: 'auth' });
  assert.equal(parseOsc7501('\x1b]7501;{bad-json\x07'), null);
  ok('parseOsc7501 parses valid JSON/kv sequences and ignores malformed ones');

  // 2. TerminalManager 多 tab 上限与隔离
  const mgr = new TerminalManager();
  assert.equal(mgr.listStates().length, 0);
  for (let i = 0; i < MAX_TERMINAL_TABS; i++) {
    mgr.getOrCreate(`tab-${i}`);
  }
  const over = mgr.start({ tabId: 'tab-overflow', cwd: process.cwd() });
  assert.equal(over.ok, false);
  mgr.killAll();
  assert.equal(mgr.listStates().length, 0);
  ok('TerminalManager enforces MAX_TERMINAL_TABS and cleans up on killAll');

  // 3. buildTerminalLaunchSpec 覆盖主流 Agent 与 ACP 诚实降级
  const claude = buildTerminalLaunchSpec(
    { descriptor: { id: 'claude', name: 'Claude Code', kind: 'cli' } as never },
    { cwd: 'E:/repo', resumeToken: 'sess-123' }
  );
  assert.equal(claude.command, 'claude');
  assert.deepEqual(claude.args, ['--resume', 'sess-123']);
  assert.equal(claude.resumed, true);

  const codex = buildTerminalLaunchSpec(
    { descriptor: { id: 'codex', name: 'Codex', kind: 'sdk' } as never },
    { cwd: 'E:/repo', resumeToken: 'thr-99' }
  );
  assert.equal(codex.command, 'codex');
  assert.deepEqual(codex.args, ['resume', 'thr-99']);
  assert.equal(codex.resumed, true);

  const opencode = buildTerminalLaunchSpec(
    { descriptor: { id: 'opencode', name: 'OpenCode', kind: 'cli' } as never },
    { cwd: 'E:/repo', resumeToken: 'oc-1' }
  );
  assert.deepEqual(opencode.args, ['--session', 'oc-1']);

  const hermes = buildTerminalLaunchSpec(
    { descriptor: { id: 'hermes', name: 'Hermes', kind: 'acp' } as never },
    { cwd: 'E:/repo', resumeToken: null }
  );
  assert.equal(hermes.command, '');
  assert.ok(Boolean(hermes.unsupportedReason));
  ok('buildTerminalLaunchSpec builds resume args and degrades ACP honestly');

  console.log(`\nDONE: ${passed} checks passed`);
}

main();
