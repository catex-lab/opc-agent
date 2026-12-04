/**
 * `extractAcpModels` 纯函数闸门：一次 `session/new` 能提供哪些模型事实。
 *
 * ## 为什么要单独一层
 *
 * 抽取逻辑过去散在两处（`session/new` 与 `config_option_update` 各写一遍），
 * 形状靠「读代码时记得一致」维持。`verify:acp-model-discovery` 只覆盖
 * `parseAcpModelConfigUpdate`（旧路径），盖不到新引入的 configId / currentValue /
 * group 三件事 —— 那三件恰好是「切换模型」与「菜单分组」的唯一依据。
 *
 * 这个闸门直接喂报文，不起 ACP 进程、不碰本机 CLI，所以能精确钉住：
 *   - DSH 两层 group 形（外层 provider、叶子才是模型）
 *   - Hermes `models.availableModels` 形
 *   - 两路同时存在时的优先级（availableModels 在前）
 *   - `configId` / `currentValue` 只有 configOptions 路径才有
 *   - 非标准字段（flavor 钩子）**只在标准两路都空时**才问
 *
 * ## 反向探针
 *
 * 第 [5] 组用 spy 计数证明「有 configOptions 时绝不问 meta」；把
 * `if (models.length === 0 && flavor?.extractModelsFromMeta)` 里的
 * `models.length === 0 &&` 删掉，[5] 立刻变红（meta 会覆盖协议事实）。
 *
 * 运行：npx tsx scripts/verify-acp-extract-models.ts
 */
import { extractAcpModels } from '../server/agents/adapters/acp.js';
import { VANILLA } from '../server/agents/adapters/acp-flavors.js';

let pass = 0;
let fail = 0;
const failures: string[] = [];

function ok(cond: boolean, label: string, detail = ''): void {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${label}`);
  } else {
    fail += 1;
    failures.push(label);
    console.log(`  ✗ ${label}${detail ? `\n      实际: ${detail}` : ''}`);
  }
}

function eq(actual: unknown, expected: unknown, label: string): void {
  ok(
    Object.is(actual, expected),
    label,
    `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`
  );
}

/* ============ 夹具 ============ */

/** DSH 0.2.2-rc.5 实测形状：外层按 provider 分组，叶子才是模型。 */
const DSH_SESSION = {
  sessionId: 'sess-dsh',
  configOptions: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: '["sensenova","sensenova-6.8-flash"]',
      options: [
        {
          group: 'sensenova',
          options: [
            {
              value: '["sensenova","sensenova-6.8-flash"]',
              name: 'SenseNova 6.8 Flash',
              description: '快',
            },
            { value: '["sensenova","sensenova-6.8-pro"]', name: 'SenseNova 6.8 Pro' },
          ],
        },
        {
          group: 'deepseek',
          options: [{ value: '["deepseek","deepseek-v4-flash"]', name: 'DeepSeek V4 Flash' }],
        },
      ],
    },
    {
      // 干扰项：thought_level 的 off/high 会被 parseModelRouteValue 当成合法裸模型名。
      id: 'reasoning_effort',
      category: 'thought_level',
      options: [{ value: 'high', name: 'High' }],
    },
  ],
};

/** Hermes 形状：只有 models.availableModels，没有 configOptions。 */
const HERMES_SESSION = {
  sessionId: 'sess-hermes',
  models: {
    availableModels: [
      { modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', description: '均衡' },
      { modelId: 'gpt-5.4' },
    ],
  },
};

console.log('\n[1] DSH 两层 group：模型一个不漏、分组不丢');
{
  const catalog = extractAcpModels(DSH_SESSION);
  eq(catalog.models.length, 3, '1-1 三个模型全在（外层 group 不是模型）');
  eq(catalog.routes.length, 3, '1-2 路由数与模型数一致');
  eq(catalog.source, 'configOptions', '1-3 来源标为 configOptions');
  eq(catalog.configId, 'model', '1-4 configId 取配置项 id（切换模型要用）');
  eq(
    catalog.currentValue,
    '["sensenova","sensenova-6.8-flash"]',
    '1-5 currentValue 原样保留（不归一化，归一化会丢厂商语义）'
  );
  const flash = catalog.models.find(m => m.name === 'SenseNova 6.8 Flash');
  ok(!!flash, '1-6 展示名取 ACP 原文', JSON.stringify(catalog.models));
  eq(flash?.group, 'sensenova', '1-7 group 记下 provider 分组（菜单分组用）');
  eq(flash?.description, '快', '1-8 description 透传');
  ok(
    !catalog.models.some(m => m.modelId === 'high'),
    '1-9 thought_level 的 high 没被当成模型（否定式）',
    JSON.stringify(catalog.models.map(m => m.modelId))
  );
  const route = catalog.routes.find(r => r.modelId === 'sensenova-6.8-pro');
  eq(route?.providerId, 'sensenova', '1-10 路由 providerId 来自 group 兜底');
}

console.log('\n[2] Hermes availableModels：没有 configId 就不能假装能切');
{
  const catalog = extractAcpModels(HERMES_SESSION);
  eq(catalog.models.length, 2, '2-1 两条都读到');
  eq(catalog.source, 'availableModels', '2-2 来源标为 availableModels');
  eq(catalog.configId, undefined, '2-3 没有 configOptions ⇒ 没有 configId（界面保持只读）');
  eq(catalog.routes.length, 0, '2-4 availableModels 不产路由（它没有 provider 归属）');
  eq(catalog.models[0]?.name, 'Claude Sonnet 4.5', '2-5 展示名优先用 ACP 给的');
  eq(catalog.models[1]?.name, 'gpt-5.4', '2-6 没给 name 时退回 id，不编展示名');
}

console.log('\n[3] 两路同时存在：availableModels 在前，source=mixed');
{
  const catalog = extractAcpModels({
    sessionId: 'sess-both',
    models: { availableModels: [{ modelId: 'hermes-first', name: 'Hermes First' }] },
    configOptions: DSH_SESSION.configOptions,
  });
  eq(catalog.source, 'mixed', '3-1 两路都有 ⇒ mixed');
  eq(catalog.models[0]?.modelId, 'hermes-first', '3-2 availableModels 排在最前（旧行为不变）');
  eq(catalog.models.length, 4, '3-3 合并后 1+3=4 条');
  eq(catalog.configId, 'model', '3-4 mixed 也有 configId');
}

console.log('\n[4] 兜底：标准两路都空时才问 flavor 的非标准字段');
{
  const metaFlavor = {
    ...VANILLA,
    extractModelsFromMeta: (res: Record<string, unknown>) =>
      Array.isArray(res.modelList)
        ? (res.modelList as Array<{ id: string; label?: string }>).map(m => ({
            modelId: m.id,
            name: m.label,
            group: 'vendor-x',
          }))
        : [],
  };
  const catalog = extractAcpModels(
    { sessionId: 'sess-meta', modelList: [{ id: 'x-1', label: 'X One' }] },
    metaFlavor
  );
  eq(catalog.models.length, 1, '4-1 非标准字段被抽出来');
  eq(catalog.source, 'meta', '4-2 来源标为 meta（不冒充协议事实）');
  eq(catalog.models[0]?.group, 'vendor-x', '4-3 钩子给的 group 保留');
  eq(catalog.configId, undefined, '4-4 meta 路径没有 configId');
}

console.log('\n[5] 反向探针：有协议事实时绝不问 meta（否则猜测会覆盖事实）');
{
  let metaCalls = 0;
  const spyFlavor = {
    ...VANILLA,
    extractModelsFromMeta: () => {
      metaCalls += 1;
      return [{ modelId: 'should-never-appear', name: 'Wrong' }];
    },
  };
  const catalog = extractAcpModels(DSH_SESSION, spyFlavor);
  eq(metaCalls, 0, '5-1 configOptions 有货时 meta 钩子一次都没被调用');
  ok(
    !catalog.models.some(m => m.modelId === 'should-never-appear'),
    '5-2 猜测的模型没混进清单（肯定式：上面 5-1 已证明钩子存在）'
  );
}

console.log('\n[6] 边界：空报文 / 无 id 的配置项');
{
  const empty = extractAcpModels({ sessionId: 'sess-empty' });
  eq(empty.models.length, 0, '6-1 空报文 ⇒ 空清单');
  eq(empty.source, 'none', '6-2 来源标为 none（不是「没有模型」，是「没探到」）');
  eq(empty.configId, undefined, '6-3 空报文没有 configId');

  const noId = extractAcpModels({
    configOptions: [
      {
        // 实测有的实现只给 category，不给 id。
        category: 'model',
        currentValue: 'a',
        options: [{ value: 'a', name: 'A' }],
      },
    ],
  });
  eq(noId.models.length, 1, '6-4 只靠 category 也能认出模型项');
  eq(noId.configId, 'model', '6-5 缺 id 时 configId 回退标准值 model');

  const byName = extractAcpModels({
    configOptions: [
      { name: 'Model', options: [{ value: 'b', name: 'B' }] },
    ],
  });
  eq(byName.models.length, 1, '6-6 只给 name=Model 时也能认（第三档判据）');

  const garbage = extractAcpModels(null);
  eq(garbage.models.length, 0, '6-7 null 输入不抛异常，返回空清单');
}

console.log(`\n[RESULT] ${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log('失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}
