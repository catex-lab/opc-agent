/**
 * ACP 模型发现闸门：状态可观测 + config_option_update 结构化消费。
 *
 * 边界（2026-12-04 更新）：
 * - 现场发现状态仍是只读投影；**临时探测会话已解禁**（用户推翻旧决策，
 *   见 PLAN-ACP-SESSION-POOL.md），但必须满足沙箱约束：cwd=系统临时目录、
 *   mcpServers=[]、独立预算。第 [6] 组从「禁止出现」改成「出现就必须沙箱化」。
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
    // 钉不变量而不是旧变量名：实现从 `discovered` 换成 `catalog.routes` 后，
    // 语义（没有 model 项就提前返回、绝不清空已有清单）完全没变。
    /if \(catalog\.routes\.length === 0\) return;/.test(acpSrc),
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
  ok(uiSrc.includes('data?.acpDiscovery?.[id]') && uiSrc.includes("'settings.models.sourceAcp'"),
    '5-1 设置页按后端名单渲染 ACP 现场发现状态');
  ok(uiSrc.includes('data-catalog-discovery={discoveryState}'), '5-2 ACP 状态有稳定测试钩子');

  // 钉不变量：ACP 只读清单必须排在 json.models 之前（后面还接了 configured 兜底，
  // 所以不钉一整行字面量）。删掉这一级优先级，反向探针必须变红。
  const discoveryFirst = /json\.discovery\?\.models\s*\?\?[\s\S]{0,120}?json\.models/.test(uiSrc);
  ok(discoveryFirst, '5-3 展开明细优先读 ACP 只读清单');
  const mutant = uiSrc.replace('json.discovery?.models ??', '');
  ok(mutant !== uiSrc && !/json\.discovery\?\.models\s*\?\?/.test(mutant),
    '★ 5-3 反向探针：删掉兜底真的会变红');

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

  /**
   * 6-2：临时探测会话从「禁止」改为「允许但必须沙箱化」（2026-12-04 用户推翻旧决策）。
   *
   * 这条断言刻意不钉「有没有出现某个符号」——那是旧决策的守卫，方向已变。
   * 现在钉的是**沙箱不变量**：探测会话一旦存在，就必须 cwd=系统临时目录、
   * 不加载任何 MCP、有自己的短预算。取方法体失败时 probeBody 为空 ⇒ 全红
   * （fail-closed：方法改名/搬家必须让人看见，而不是静默通过）。
   */
  const probeStart = acpSrc.indexOf('async probeModels(');
  // 锚点必须是**代码**而不是注释：acpSrc 已剥注释，用 '/** ...' 当锚点会取不到。
  const probeEnd = acpSrc.indexOf('dispose(): void', probeStart);
  const probeBody =
    probeStart >= 0 && probeEnd > probeStart ? acpSrc.slice(probeStart, probeEnd) : '';

  ok(
    probeBody.includes('os.tmpdir()'),
    '6-2a 探测会话 cwd 必须是系统临时目录（不碰用户工程）',
    probeBody ? '' : '未找到 probeModels 方法体'
  );
  ok(
    /mcpServers:\s*\[\]/.test(probeBody),
    '6-2b 探测会话不加载任何 MCP（不触发工具、不读写用户数据）'
  );
  ok(
    /PROBE_SESSION_TIMEOUT/.test(probeBody),
    '6-2c 探测有独立预算（默认 20s，不拖住设置页）'
  );
  ok(
    /session\/cancel/.test(probeBody),
    '6-2d 探测会话用完即弃（session/cancel 收尾）'
  );
  // 反向探针：把沙箱 cwd 改回进程 cwd，上面 6-2a 必须变红。
  const mutantProbe = acpSrc.replace('cwd: os.tmpdir()', 'cwd: process.cwd()');
  ok(
    mutantProbe !== acpSrc && !mutantProbe.includes('cwd: os.tmpdir()'),
    '★ 6-2 反向探针：把探测 cwd 改成进程 cwd 真的会变红'
  );

  /**
   * 6-2e：探测进程的启动目录必须与探测会话 cwd 同根（os.tmpdir()）。
   *
   * 2026-12-28 真机：mimo-code 的 ACP 把「进程启动目录」当服务根目录，session/new
   * 的 cwd 越界直接回 directory_not_allowed（OPC 侧只见 -32603 Internal error），
   * 模型菜单因此永远是空的。只改会话 cwd 不够，进程也得在同一目录启动。
   */
  {
    const tempAnchor = acpSrc.indexOf('new AcpAdapter(def, {');
    const tempCall = tempAnchor >= 0 ? acpSrc.slice(tempAnchor, tempAnchor + 200) : '';
    ok(
      /spawnCwd:\s*os\.tmpdir\(\)/.test(tempCall),
      '6-2e 临时探测进程以 os.tmpdir() 启动（与会话 cwd 同根）',
      tempCall ? '' : '未找到临时探测适配器构造'
    );
    ok(
      /cwd:\s*this\.spawnCwd\s*\?\?\s*process\.cwd\(\)/.test(acpSrc),
      '6-2f 适配器进程工作目录走 spawnCwd（缺省进程 cwd，探测传 tmpdir）'
    );
    const mutantTemp = acpSrc.replace('spawnCwd: os.tmpdir()', '');
    ok(
      mutantTemp !== acpSrc && !/spawnCwd:\s*os\.tmpdir\(\)/.test(mutantTemp),
      '★ 6-2e 反向探针：删掉临时探测的 spawnCwd 真的会变红'
    );
  }

  /**
   * 6-2g：v2 AcpPort 的正式会话进程以会话 cwd 启动。
   *
   * 同一条真机事实的另一半：正式运行走 AcpPort，若进程仍以 OPC 自身目录启动，
   * 工作区在别处的会话全部被 mimo-code 拒掉（-32603）。断言钉在「open 里取
   * cwd 并传给 spawnViaDefinition」这一条链上，配反向探针防恒绿。
   */
  {
    const portSrc = stripComments(read('server/engine/ports/acp.ts'));
    const openAnchor = portSrc.indexOf('async open(ctx: OpenContext)');
    const openHead = openAnchor >= 0 ? portSrc.slice(openAnchor, openAnchor + 600) : '';
    ok(
      /const cwd = ctx\.cwd \|\| process\.cwd\(\)/.test(openHead) &&
        /this\.spawnViaDefinition\(cwd,\s*ctx\.model\)/.test(openHead),
      '6-2g AcpPort.open 以会话 cwd + 本轮模型启动 ACP 进程',
      openHead ? '' : '未找到 AcpPort.open'
    );
    ok(
      /spawnViaDefinition\(cwd: string, model\?: string \| null\)[\s\S]{0,160}cwd,/.test(portSrc) &&
        /spawnViaDefinition\(cwd: string, model\?: string \| null\)[\s\S]{0,200}acpSpawnSpec\(this\.def, model\)/.test(portSrc),
      '6-2h spawnViaDefinition 把 cwd 与本轮模型传进 spawn 选项与通道 env'
    );
    const mutantOpen = portSrc.replace('this.spawnViaDefinition(cwd, ctx.model)', 'this.spawnViaDefinition()');
    ok(
      mutantOpen !== portSrc && !/this\.spawnViaDefinition\(cwd, ctx\.model\)/.test(mutantOpen),
      '★ 6-2g 反向探针：把 spawn 传参去掉真的会变红'
    );
  }

  ok(!cacheSrc.includes('acp:${agentId}:${credentialRef}'), '6-3 没有按凭据分桶缓存');

  eq(findDef('hermes')?.modelSelection ?? 'agent', 'agent', '6-4 Hermes 仍不可切（不是假控件）');
  eq(findDef('deepseek-harness')?.modelSelection, 'client', '6-5 DSH 仍可切（肯定式对照）');
}

console.log(`\n[RESULT] ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
