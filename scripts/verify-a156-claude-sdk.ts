/**
 * A156（2026-12-27 改版）：Claude 走 CLI 通道验收闸门。
 *
 * 历史：A156 原先把 claude 从 CLI 切到 `@anthropic-ai/claude-agent-sdk`
 * （ClaudeSdkAdapter）。2026-12-27 用户拍板改回 CLI 通道（与其它 CLI Agent
 * 一致：用户自装 `@anthropic-ai/claude-code`、`claude auth login` 或填 Key），
 * 本闸门同步改钉新口径：
 *
 * 1. **分派真的换了**：claude 条目 kind 是 'cli'、无 sdk 字段、cli.bidi=true；
 *    `createProvider` 返回 CliAdapter（不是 ClaudeSdkAdapter），
 *    `createPort` 返回 CliPort（bidi 控制协议已迁入 v2 端口）。
 * 2. **CLI 口径齐备**：login 走 `claude auth login`；credential 支持
 *    ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN + ANTHROPIC_BASE_URL；
 *    updateSource 对照 `@anthropic-ai/claude-code`；`.claude.json` 不再当凭据。
 * 3. **权限不降级**：CliPort 的 bidi 分支复用 `sdkApproval` 的共享审批桥
 *    （与 SDK 通道同一套四道闸门），并保留 plan / acceptEdits / bypass 映射。
 *
 * 运行：npm run verify:a156-claude-sdk
 * 实跑：OPC_LIVE=1 npm run verify:a156-claude-sdk（需 claude 已登录或已配凭据）
 */
// 必须先于所有 server/** import：把 OPC_DATA_DIR 指向临时目录，绝不触碰真实 data/
import './lib/temp-data-dir.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findDef } from '../server/agents/definitions.js';
import { readAppSources } from './lib/app-source.mjs';
import { createProvider } from '../server/agents/adapters/index.js';
import { createPort } from '../server/engine/port-factory.js';
import { CliAdapter } from '../server/agents/adapters/cli.js';
import { inspectClaudeCredentials, inspectClaudeSettingsCredential } from '../server/agents/credentialStatus.js';
import { resolveModelForAgent, PLATFORM_DEFAULT_MODEL } from '../server/model-routing.js';
import type { AgentEvent } from '../server/agents/types.js';

const ROOT = process.cwd();

let pass = 0;
let fail = 0;
const failures: string[] = [];
function ok(cond: unknown, name: string, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${extra ? `  [${extra}]` : ''}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ✗ ${name}${extra ? `  [${extra}]` : ''}`);
  }
}

/** 去掉注释后的源码行（理由同 A155：注释里会提到旧写法，不能算进断言） */
function codeLines(src: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const line of src.split('\n')) {
    const t = line.trim();
    if (inBlock) {
      if (t.includes('*/')) inBlock = false;
      continue;
    }
    if (t.startsWith('/*')) {
      if (!t.includes('*/')) inBlock = true;
      continue;
    }
    if (t.startsWith('//') || t.startsWith('*')) continue;
    out.push(line);
  }
  return out;
}

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf-8');
}

// ───────────────────── [1] 定义 / 工厂 / 端口 ─────────────────────
console.log('\n[1] 定义表与工厂：claude 走 CLI 通道 + v2 CliPort');
{
  const def = findDef('claude');
  ok(def?.descriptor.kind === 'cli', 'claude → kind=cli', String(def?.descriptor.kind));
  ok(def?.sdk === undefined, 'claude 不再声明 sdk 字段', String(def?.sdk));
  ok(def?.cli && typeof def.cli.buildArgs === 'function', 'CLI 规格存在（A106/A127 基线）');
  ok(def?.cli?.bidi === true, 'claude CLI 开启 bidi 双向协议');
  ok(def?.cli?.appendSystemPrompt === true, '声明原生 --append-system-prompt');

  ok(def?.login?.command === 'claude', 'login 命令为 claude', String(def?.login?.command));
  ok(
    Array.isArray(def?.login?.args) && def.login.args.join(' ') === 'auth login',
    'login 参数为 auth login',
    String(def?.login?.args)
  );
  ok(
    Boolean(def?.credential) &&
      def.credential!.keyEnv.includes('ANTHROPIC_API_KEY') &&
      def.credential!.keyEnv.includes('ANTHROPIC_AUTH_TOKEN'),
    'credential 认 ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN'
  );
  ok(def?.credential?.baseUrlEnv === 'ANTHROPIC_BASE_URL', 'credential 支持中转站基址 ANTHROPIC_BASE_URL');
  ok(
    def?.updateSource?.kind === 'npm' && def.updateSource.pkg === '@anthropic-ai/claude-code',
    'updateSource 对照 @anthropic-ai/claude-code',
    JSON.stringify(def?.updateSource)
  );
  ok(
    !(def?.authFiles ?? []).includes('.claude.json'),
    '★ .claude.json 不再当登录凭据（存在 ≠ 已登录）'
  );

  const provider = def ? createProvider(def) : undefined;
  ok(provider instanceof CliAdapter, '工厂返回 CliAdapter', provider?.constructor?.name);
  ok(provider?.descriptor.id === 'claude', 'descriptor 透传正确', String(provider?.descriptor.id));

  const port = def ? createPort(def) : null;
  ok(port?.constructor?.name === 'CliPort', '★ v2 端口为 CliPort（不再走 ClaudeSdkPort）', String(port?.constructor?.name));
  if (port) {
    const caps = port.capabilities();
    ok(caps.approval === 'interactive', 'CliPort 声明逐次审批 interactive');
    ok(caps.appendSystemPrompt === true, 'CliPort 声明原生追加系统提示');
    ok(caps.mcp === true, 'CliPort 声明 MCP（kb 检索）');
  }

  // 凭据判定：`.claude.json` 只是配置，存在 ≠ 已登录（2026-11 修正）
  const credTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-claude-cred-'));
  fs.writeFileSync(path.join(credTmp, '.claude.json'), JSON.stringify({ theme: 'dark' }));
  ok(
    inspectClaudeCredentials(credTmp).state === 'absent',
    '★ .claude.json 存在但没有 oauthAccount → 未检测到登录凭据'
  );
  fs.mkdirSync(path.join(credTmp, '.claude'), { recursive: true });
  const credFile = path.join(credTmp, '.claude', '.credentials.json');
  fs.writeFileSync(credFile, JSON.stringify({ claudeAiOauth: { accessToken: 'x' } }));
  ok(
    inspectClaudeCredentials(credTmp).state === 'present',
    '.credentials.json 里有 accessToken → 检测到凭据（未校验）'
  );
  fs.writeFileSync(
    credFile,
    JSON.stringify({
      claudeAiOauth: { accessToken: 'x', refreshToken: 'r', expiresAt: Date.now() - 60_000 },
    })
  );
  ok(
    inspectClaudeCredentials(credTmp).state === 'expired-refreshable',
    '★ 已过期但有 refresh_token → 不判不可用（过期待刷新）'
  );
  fs.writeFileSync(
    credFile,
    JSON.stringify({ claudeAiOauth: { accessToken: 'x', expiresAt: Date.now() - 60_000 } })
  );
  ok(
    inspectClaudeCredentials(credTmp).state === 'expired-needs-login',
    '已过期且无 refresh_token → 需要重新登录'
  );

  // settings.json 的 env 段（中转站网关常用写法）
  fs.writeFileSync(
    path.join(credTmp, '.claude', 'settings.json'),
    JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'x', ANTHROPIC_BASE_URL: 'https://gw.example' } })
  );
  const settingsCred = inspectClaudeSettingsCredential(credTmp);
  ok(settingsCred.present && settingsCred.gateway, 'settings.json 的 env 段被识别为网关凭据');
  fs.writeFileSync(path.join(credTmp, '.claude', 'settings.json'), JSON.stringify({ env: {} }));
  ok(
    !inspectClaudeSettingsCredential(credTmp).present,
    'settings.json 无 Key → 不算凭据'
  );
  fs.rmSync(credTmp, { recursive: true, force: true });

  // 模型路由：claude 的名字空间与 WorkBuddy 不同，绝不能落到平台默认模型
  ok(resolveModelForAgent('claude', undefined) === undefined,
    '★ 缺省不塞平台默认模型（交 Claude 自己决定）');
  ok(resolveModelForAgent('claude', PLATFORM_DEFAULT_MODEL) === undefined,
    '★ 历史遗留的 claude-sonnet-4 被拦掉');
  ok(resolveModelForAgent('claude', 'claude-opus-4') === 'claude-opus-4',
    '用户显式模型原样透传');
}

// ───────────────────── [2] 源码契约 ─────────────────────
console.log('\n[2] 源码契约：bidi 控制协议 / 共享审批桥 / 权限映射');
{
  const cliPort = codeLines(read('server/engine/ports/cli.ts'));
  const sdk = codeLines(read('server/agents/adapters/sdk.ts'));
  const approval = codeLines(read('server/agents/adapters/sdkApproval.ts'));
  const defs = codeLines(read('server/agents/definitions.ts'));
  const factory = codeLines(read('server/engine/port-factory.ts'));
  const routing = codeLines(read('server/model-routing.ts'));
  const registry = codeLines(read('server/agents/registry.ts'));
  const sdkAccounts = codeLines(read('server/sdk-accounts.ts'));
  // 批次 3.2 起 App 逻辑在 src/hooks/useAppState.ts —— 读应用根层全域视图。
  const app = codeLines(readAppSources());

  ok(approval.some(l => l.includes('export function createCanUseToolBridge')),
    'sdkApproval 导出共享审批桥');
  ok(cliPort.some(l => l.includes('createCanUseToolBridge(')),
    '★ CliPort 的 bidi 分支复用共享审批桥（与 SDK 通道同一套四道闸门）');
  ok(sdk.some(l => l.includes('createCanUseToolBridge(')),
    '★ WorkBuddy 与 Claude 用同一个审批桥（没有各写一份）');
  ok(cliPort.some(l => l.includes('classifyControlMessage')),
    'CliPort 识别 claude control 请求');
  ok(cliPort.some(l => l.includes('buildStdinUserMessage')), 'CliPort 以 stream-json 写用户消息');
  ok(cliPort.some(l => l.includes('buildInterruptRequest')), 'CliPort 中止走 control interrupt');
  ok(cliPort.some(l => l.includes('replies.settle(requestId, decision)')),
    'CliPort respondPermission 兑现待答复请求');
  ok(cliPort.some(l => l.includes('normalizeAnthropicBaseUrl')), 'CliPort 规范化 ANTHROPIC_BASE_URL（去 /v1）');
  ok(cliPort.some(l => l.includes("'--settings'")), 'CliPort 用 --settings 覆盖用户 settings.json 的 env');

  ok(defs.some(l => l.includes('mapClaudeCodeLine')), '复用 CLI 的块级映射器');
  ok(defs.some(l => l.includes('--append-system-prompt')), 'claude buildArgs 传 --append-system-prompt');
  ok(defs.some(l => l.includes("return 'plan'")), 'plan → permission-mode=plan');
  ok(defs.some(l => l.includes("return 'acceptEdits'")), 'acceptEdits → permission-mode=acceptEdits');
  ok(defs.some(l => l.includes("return 'bypassPermissions'")), 'bypassPermissions → permission-mode=bypassPermissions');

  ok(factory.some(l => l.includes("kind === 'cli' && def.cli")) && !factory.some(l => l.includes('ClaudeSdkPort')),
    '★ 端口工厂让 CLI（含 bidi）统一走 CliPort，不再有 ClaudeSdkPort 分支');
  ok(!sdkAccounts.some(l => /^\s*claude:\s*\{/.test(l)),
    'SDK 多账号不再管理 claude（改用设置页凭据 / 模型通道）');

  // 模型路由与前端兜底都必须认「只有 Tencent SDK 吃平台模型」
  ok(routing.some(l => l.includes("(def.sdk?.provider ?? 'tencent') === 'tencent'")),
    '模型路由只对 Tencent SDK 用平台默认模型');
  ok(registry.some(l => l.includes('sdkProvider')), '名册下发 sdkProvider');
  ok(app.some(l => l.includes("currentAgent.sdkProvider ?? 'tencent'")),
    '前端只对 Tencent SDK 兜平台模型清单');
}

// ───────────────────── [3] 实跑（可选） ─────────────────────
if (process.env.OPC_LIVE === '1') {
  console.log('\n[3] 实跑：真跑一轮 Claude CLI（OPC_LIVE=1）');
  const def = findDef('claude');
  const provider = def ? createProvider(def) : undefined;
  if (!provider) {
    ok(false, '实跑：拿不到 claude provider');
  } else {
    const status = await provider.probe();
    ok(status.installed === true, '实跑：claude CLI 可用', status.binaryPath ?? status.message);
    if (status.availability !== 'ready') {
      console.log(`  · 无 Anthropic 凭据，跳过真实对话（${status.message}）`);
    } else {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 120000);
      const events: AgentEvent[] = [];
      try {
        for await (const ev of provider.send({
          sessionId: 'verify-a156',
          prompt: '只回答两个字：正常',
          cwd: process.cwd(),
          permissionMode: 'plan',
          signal: ac.signal,
        })) {
          events.push(ev);
        }
      } catch (e) {
        ok(false, '实跑：一轮对话', (e as Error)?.message || String(e));
      } finally {
        clearTimeout(timer);
      }
      ok(events.some(e => e.type === 'init'), '实跑：收到 init 事件');
      ok(events.some(e => e.type === 'done'), '实跑：正常收尾（done）');
    }
  }
} else {
  console.log('\n[3] 实跑层已跳过（设 OPC_LIVE=1 可开启，需 claude 已登录/已配凭据）');
}

console.log(`\n${failures.length ? '✗' : '✓'} A156 Claude CLI 接入：${pass}/${pass + fail} 通过`);
if (failures.length) {
  console.log('失败项：\n' + failures.map(f => `  · ${f}`).join('\n'));
  process.exit(1);
}
