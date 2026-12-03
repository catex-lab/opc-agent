/**
 * ACP 模型发现闸门：状态可观测 + config_option_update 结构化消费。
 *
 * 边界（与两份优化建议的取舍）：
 * - 只做现场发现状态的只读投影，不创建临时探测会话；
 * - 不按 credentialRef 分桶缓存，不新增 AcpDiscoveredModel 平行类型；
 * - Hermes 即使上报几百条，也保持 `modelSelection:'agent'`，聊天菜单不给假控件。
 *
 * 运行：npx tsx scripts/verify-acp-model-discovery.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseAcpModelConfigUpdate,
  summarizeAcpModelDiscovery,
} from '../server/agents/adapters/acp.js';
import { findDef } from '../server/agents/definitions.js';
import type { AcpConfigOptionLike } from '../shared/model-route.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;

function ok(cond: boolean, label: string, detail?: string): void {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${label}${detail ? `\n      实际: ${detail}` : ''}`);
  }
}

function eq(actual: unknown, expected: unknown, label: string): void {
  ok(actual === expected, label, `actual=${String(actual)} expected=${String(expected)}`);
}

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/** 静态断言剥注释，避免注释里的字面量制造假绿。 */
function stripComments(src: string): string {
  /* 必须先剥行注释：行注释正文里可能出现 `server/routes/…` 这类字面量。
     若先剥块注释，那个斜杠星号会被当成块注释开头，一路吞到下一个
     块注释结束符，把后面的真实代码也删掉（4-6 的假红就是这么来的）。 */
  return src.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
}

console.log('\n[1] config_option_update：只挑 model，不把 reasoning_effort 当模型');
{
  const configOptions = [
    {
      id: 'model',
      category: 'model',
      options: [
        {
          group: 'sensenova',
          options: [
            {
              value: '["sensenova","sensenova-6.8-flash"]',
              name: 'SENNOVA 6.8 Flash',
              description: 'fast',
            },
          ],
        },
      ],
    },
    {
      id: 'reasoning_effort',
      category: 'thought_level',
      options: [{ value: 'high', name: 'High' }],
    },
  ] as AcpConfigOptionLike[];

  const routes = parseAcpModelConfigUpdate({
    sessionUpdate: 'config_option_update',
    configOptions,
  });
  eq(routes.length, 1, '1-1 只返回 model 那一项的模型（肯定式：解析器确实能解析）');
  eq(routes[0]?.providerId, 'sensenova', '1-2 provider 分组没丢');
  eq(routes[0]?.modelId, 'sensenova-6.8-flash', '1-3 modelId 没丢');
  eq(routes[0]?.source, 'session-config', '1-4 来源标记为 ACP session-config');

  eq(
    parseAcpModelConfigUpdate({
      sessionUpdate: 'config_option_update',
      configOptions: [configOptions[1]!],
    }).length,
    0,
    '1-5 只有 reasoning_effort 时不产模型（否定式配 1-1 肯定式）'
  );
  eq(
    parseAcpModelConfigUpdate({ sessionUpdate: 'agent_message_chunk', configOptions }).length,
    0,
    '1-6 非 config_option_update 不产模型'
  );
}

console.log('\n[2] 发现状态：来源/时刻/条数是独立事实');
{
  const hermes = summarizeAcpModelDiscovery({
    reportedModels: 60,
    discoveredRoutes: 0,
    modelCount: 60,
    now: 1_700_000_000_000,
    note: '来自 ACP session/new',
  });
  eq(hermes.source, 'availableModels', '2-1 Hermes 走 availableModels');
  eq(hermes.state, 'ok', '2-2 有清单就是 ok');
  eq(hermes.probedAt, 1_700_000_000_000, '2-3 probedAt 用实际取数时刻');

  const mixed = summarizeAcpModelDiscovery({
    reportedModels: 2,
    discoveredRoutes: 8,
    modelCount: 10,
  });
  eq(mixed.source, 'mixed', '2-4 两条路径都有时标 mixed，不假装只有一条');

  const notYet = summarizeAcpModelDiscovery({
    state: 'not-yet',
    reportedModels: 0,
    discoveredRoutes: 0,
    modelCount: 0,
    now: 0,
  });
  eq(notYet.state, 'not-yet', '2-5 没建立过会话时不是 empty');
  eq(notYet.probedAt, 0, '2-6 没取过就是 0，不用 Date.now() 伪装成刚拉过');

  const userOnly = summarizeAcpModelDiscovery({
    reportedModels: 0,
    discoveredRoutes: 0,
    modelCount: 2,
  });
  eq(userOnly.source, 'user-routes', '2-7 只有用户登记路由时不冒充 ACP 上报');
}

console.log('\n[3] 适配器接线：结构更新在队列检查前，raw 旁路保留');
{
  const acpSrc = stripComments(read('server/agents/adapters/acp.ts'));
  ok(
    /this\.applyModelConfigUpdate\(update\);[\s\S]{0,300}const queue = this\.streams\.get\(sessionId\)/.test(acpSrc),
    '3-1 config_option_update 先更新模型发现，再做队列归属检查'
  );
  ok(
    acpSrc.includes('if (discovered.length === 0) return;'),
    '3-2 没有 model 项的更新直接忽略，不能清空已有清单'
  );
  ok(
    /default:\s*return \{[\s\S]{0,200}type: 'raw'/.test(acpSrc),
    '3-3 未知/配置更新仍走 raw 旁路（A111 一条不丢）'
  );

  const guard = "if (update.sessionUpdate !== 'config_option_update') return [];";
  ok(acpSrc.includes(guard), '3-4 解析入口必须只认 config_option_update');
  const mutant = acpSrc.replace(guard, '');
  ok(mutant !== acpSrc && !mutant.includes(guard), '★ 3-4 反向探针：删掉守卫真的会变红');
}

console.log('\n[4] 服务端透出：状态、只读清单、溯源互不混用');
{
  const registrySrc = stripComments(read('server/agents/registry.ts'));
  ok(
    ['modelDiscoveryFor(', 'modelDiscoverySummary(', 'modelDiscoveryModelsFor('].every(s =>
      registrySrc.includes(s)
    ),
    '4-1 注册表同时提供状态、汇总、只读发现清单三个只读入口'
  );

  const routeSrc = stripComments(read('server/routes/custom-agents.ts'));
  ok(routeSrc.includes('discovery: acpForUi'), '4-2 Agent 模型接口平级下发 discovery');
  ok(routeSrc.includes('acpModelsProvenance('), '4-3 ACP 模型接口用自己的溯源文案');
  ok(
    /acpDiscovery\.count > 0[\s\S]{0,160}modelDiscoveryModelsFor/.test(routeSrc),
    '4-4 只读发现清单只在 ACP 真有数据时取'
  );

  const catalogRouteSrc = stripComments(read('server/routes/model-catalog.ts'));
  ok(catalogRouteSrc.includes('acpDiscovery: deps.acpModelDiscovery()'), '4-5 目录概况平级下发 ACP 状态');
  const indexSrc = stripComments(read('server/index.ts'));
  ok(
    indexSrc.includes('acpModelDiscovery: () => registry.modelDiscoverySummary()'),
    '4-6 依赖注入接上注册表，且只读内存'
  );
}

console.log('\n[5] 前端展示：Hermes 可见但不可切，刷新按钮不伪装 ACP 刷新');
{
  const uiSrc = stripComments(read('src/components/ModelCatalogSettings.tsx'));
  ok(uiSrc.includes('ACP_CATALOG_AGENTS'), '5-1 设置页有 ACP 现场发现行');
  ok(uiSrc.includes('data-catalog-discovery={discoveryState}'), '5-2 ACP 状态有稳定测试钩子');

  const fallback = 'json.discovery?.models ?? json.models';
  ok(uiSrc.includes(fallback), '5-3 展开明细优先读 ACP 只读清单');
  const mutant = uiSrc.replace(fallback, 'json.models');
  ok(mutant !== uiSrc && !mutant.includes(fallback), '★ 5-3 反向探针：删掉兜底真的会变红');

  ok(
    stripComments(read('src/i18n/zh.ts')).includes("'settings.models.sourceAcp'") &&
      stripComments(read('src/i18n/en.ts')).includes("'settings.models.sourceAcp'"),
    '5-4 中英文都有 ACP 来源文案'
  );
}

console.log('\n[6] 边界：没有引入被暂缓的三件事');
{
  const acpSrc = stripComments(read('server/agents/adapters/acp.ts'));
  const registrySrc = stripComments(read('server/agents/registry.ts'));
  const flavorSrc = stripComments(read('server/agents/adapters/acp-flavors.ts'));
  const cacheSrc = stripComments(read('server/model-cache.ts'));
  const combined = `${acpSrc}\n${registrySrc}\n${flavorSrc}\n${cacheSrc}`;

  ok(!combined.includes('AcpDiscoveredModel'), '6-1 没有新增平行模型类型');
  ok(
    !/supportsEphemeralProbeSession|probeModelsViaCli|inflightModelProbes/.test(combined),
    '6-2 没有自动临时探测会话/Single-flight 探测'
  );
  ok(!cacheSrc.includes('acp:${agentId}:${credentialRef}'), '6-3 没有按凭据分桶缓存');

  eq(findDef('hermes')?.modelSelection ?? 'agent', 'agent', '6-4 Hermes 仍不可切（不是假控件）');
  eq(findDef('deepseek-harness')?.modelSelection, 'client', '6-5 DSH 仍可切（肯定式对照）');
}

console.log(`\n[RESULT] ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
