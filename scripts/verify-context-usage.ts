/**
 * 「上下文占用」全通道与显示层验证（2026-12-03）。
 *
 * ## 背景：这条数据以前只有 ACP 有
 *
 * 在本次改造前，`kind: 'contextUsage'` 的唯一生产者是 `adapters/acp.ts` 的
 * `usage_update` 分支；其余五个通道（SDK / Claude SDK / Codex SDK / CLI / HTTP）
 * 的 `getCapabilities()` 一律把它标成 `unknown`。于是同一个产品里，
 * 走 ACP 的 Agent 有占用数据、走 SDK 的没有，用户看到的是「有时候有有时候没有」。
 *
 * ## 这个闸门守的四件事
 *
 *   A. 合成口径：`used` 只算输入侧三项、不加 output、不跨轮累加；
 *      `size` 拿不到就不带（绝不发默认 200K）。
 *   B. 分母来源：窗口上限只认模型自己声明的三处（models.dev / codex /
 *      pi 表格），解析不出来就 `undefined`。
 *   C. 显示层：`14.6k` / `1M` 的缩写、60/85 两档阈值、无分母不画百分比、
 *      多块取最后一条。
 *   D. 接线：Claude SDK 真的从**逐条 assistant 消息**取输入侧（不是
 *      `result.usage` 那个整轮累计），且灰底调试胶囊已经不存在。
 *
 * ## 为什么 A 段要单独钉「不加 output」
 *
 * 上下文占用 = 这次请求**送进去**的 token。把 output 加进去等于把「模型
 * 刚写完的字」也算成「已经装进上下文的字」—— 数字会稳定偏高，而且偏高
 * 的量随回答长度浮动，看起来完全像真的。
 *
 * 运行：npx tsx scripts/verify-context-usage.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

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

function src(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

/**
 * 剥注释。
 *
 * **必须先剥行注释再剥块注释**：行注释正文里可能出现 `server/routes/*`
 * 这类字面量，先剥块注释会把那个斜杠星号当成块注释开头，一路吞到下一个
 * `*` + `/`，把后面的真实代码也删掉 —— 于是「代码里没有」这种否定式断言
 * 全部假绿。本文件要断言的 `（上下文占用，非本轮消耗）` 恰好出现在注释里，
 * 不剥就会假红。
 */
function stripComments(code: string): string {
  return code
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

function has(file: string, needle: string, label: string) {
  ok(src(file).includes(needle), label, `${file} 中找不到: ${needle}`);
}

function absentInCode(file: string, needle: string, label: string) {
  ok(!stripComments(src(file)).includes(needle), label, `${file} 代码中仍存在: ${needle}`);
}

async function main() {
  // ================================================ A. 合成口径（纯函数）
  console.log('\n[A] buildContextUsage：只算输入侧，拿不到分母就不带');
  const { buildContextUsage, contextUsageEvent } = await import('../server/agents/contextUsage.js');

  eq(
    buildContextUsage({ inputTokens: 1000, cacheCreationTokens: 200, cacheReadTokens: 3000 }),
    { used: 4200 },
    'A-1 三项输入侧相加；没有 size 时结果里不带 size 字段'
  );
  eq(
    buildContextUsage({ inputTokens: 4200, size: 200000 }),
    { used: 4200, size: 200000 },
    'A-2 有真实分母就带上'
  );
  eq(buildContextUsage({}), null, 'A-3 三项全空 → null（不是 0）');
  eq(
    buildContextUsage({ inputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 }),
    null,
    'A-4 三项全 0 → null'
  );
  eq(
    buildContextUsage({ inputTokens: -5, cacheCreationTokens: Number.NaN, cacheReadTokens: 1200 }),
    { used: 1200 },
    'A-5 负数 / NaN 当 0，不把非法值算进分子'
  );
  eq(
    buildContextUsage({ inputTokens: 250000, size: 200000 }),
    { used: 250000 },
    'A-6 分母比分子小 → 丢掉分母（不给「已用 125%」的假进度）'
  );
  eq(
    buildContextUsage({ inputTokens: 500, size: 0 }),
    { used: 500 },
    'A-7 size=0 → 视为没有分母'
  );

  // 反向探针：把 output 混进分子就会变成 5000，这里必须仍是 4200。
  // 直接证明「不加 output」—— 契约里根本没有 output 这个入参。
  const withOutputKey = buildContextUsage({
    inputTokens: 1000,
    cacheCreationTokens: 200,
    cacheReadTokens: 3000,
    // @ts-expect-error 故意多传一个 outputTokens：函数签名不收它，运行时也不能生效
    outputTokens: 800,
  } as never);
  eq(withOutputKey, { used: 4200 }, 'A-8 反向探针：多传 outputTokens 也不进分子（4200 而非 5000）');

  const ev = contextUsageEvent({ used: 4200, size: 200000 });
  eq(ev.type, 'capability', 'A-9 事件类型是 capability');
  eq((ev as { kind?: string }).kind, 'contextUsage', 'A-10 kind 是 contextUsage');
  eq(
    Object.keys((ev as { data: Record<string, unknown> }).data).sort(),
    ['size', 'used'],
    'A-11 data 里只有 used/size —— 多一个 cost 字段就会被当成金额渲染'
  );
  eq(
    Object.keys((contextUsageEvent({ used: 4200 }) as { data: Record<string, unknown> }).data),
    ['used'],
    'A-12 没有分母时 data 里只有 used（不塞 size: 0）'
  );

  // ================================================ B. 分母来源（模型目录）
  console.log('\n[B] 窗口上限只认模型自己声明的来源');
  const catalog = await import('../server/agents/modelCatalog.js');

  eq(catalog.parseContextText('1M'), 1_000_000, 'B-1 `1M` → 1000000（标称口径，不按 1024）');
  eq(catalog.parseContextText('272K'), 272_000, 'B-2 `272K` → 272000');
  eq(catalog.parseContextText('1.5M'), 1_500_000, 'B-3 `1.5M` → 1500000');
  eq(catalog.parseContextText('200000'), 200_000, 'B-4 纯数字原样');
  eq(catalog.parseContextText('?'), undefined, 'B-5 `?` 占位符 → undefined（不猜）');
  eq(catalog.parseContextText(''), undefined, 'B-6 空 → undefined');
  eq(catalog.parseContextText('-'), undefined, 'B-7 `-` → undefined');

  const codexEntries = catalog.parseCodexModels(
    JSON.stringify({
      models: [
        {
          slug: 'gpt-x',
          display_name: 'GPT X',
          visibility: 'list',
          context_window: 272000,
          priority: 1,
        },
        { slug: 'no-ctx', display_name: 'NoCtx', visibility: 'list', priority: 2 },
      ],
    })
  );
  eq(codexEntries[0]?.contextLength, 272000, 'B-8 codex 的 context_window 提升为 contextLength');
  eq(codexEntries[1]?.contextLength, undefined, 'B-9 codex 没声明窗口上限 → 字段缺失（不是 0）');

  const piEntries = catalog.parsePiModels(
    ['provider  model              context  max-out  thinking  images',
      'deepseek  deepseek-v4-flash  1M       384K     yes       no',
    ].join('\n')
  );
  eq(piEntries[0]?.contextLength, 1_000_000, 'B-10 pi 表格的 context 列提升为 contextLength');

  // 两处来源：details（CLI 自报）优先，providers（models.dev）兜底
  catalog.__setCatalogStateForTest({
    version: 6,
    fetchedAt: 0,
    agents: {},
    providers: { zai: { 'glm-4.7': { limit: { context: 200000 } } } },
    details: { codex: { 'gpt-x': { contextLength: 272000 } } },
  } as never);
  eq(catalog.getModelContextLimit('codex', 'gpt-x'), 272000, 'B-11 命中 details（CLI 自报）');
  eq(catalog.getModelContextLimit('opencode', 'zai/glm-4.7'), 200000, 'B-12 命中 providers（models.dev）');
  eq(catalog.getModelContextLimit('qoder', 'qwen-max'), undefined, 'B-13 两处都没有 → undefined，不猜');
  eq(catalog.getModelContextLimit('codex', ''), undefined, 'B-14 空 modelId → undefined');
  catalog.__setCatalogStateForTest(null);

  // ================================================ C. 显示层
  console.log('\n[C] 显示层：缩写、两档阈值、无分母不画百分比');
  const fmt = await import('../src/utils/formatUsage.js');

  eq(fmt.formatTokenCompact(999), '999', 'C-1 < 1000 原样');
  eq(fmt.formatTokenCompact(14578), '14.6k', 'C-2 14578 → 14.6k');
  eq(fmt.formatTokenCompact(272000), '272k', 'C-3 272000 → 272k（三位不进小数）');
  eq(fmt.formatTokenCompact(1_000_000), '1M', 'C-4 1000000 → 1M');
  eq(fmt.formatTokenCompact(1_500_000), '1.5M', 'C-5 1500000 → 1.5M');
  eq(fmt.formatTokenCompact(0), '0', 'C-6 0 → 0（由调用方决定是否显示）');

  const normal = fmt.formatContextUsage(14578, 1_000_000);
  eq(normal?.label, '上下文 1.5%', 'C-7 元信息行片段是「上下文 1.5%」');
  eq(normal?.level, 'normal', 'C-8 1.5% 落在中性档');
  ok(/14,578/.test(normal?.tooltip ?? ''), 'C-9 悬浮详情给完整分子', normal?.tooltip);
  ok(/1,000,000/.test(normal?.tooltip ?? ''), 'C-10 悬浮详情给完整分母', normal?.tooltip);
  ok(/非本轮消耗/.test(normal?.tooltip ?? ''), 'C-11 悬浮详情必须写明「非本轮消耗」', normal?.tooltip);
  ok(
    /14\.6k \/ 1M \(1\.5%\)/.test(normal?.tooltip ?? ''),
    'C-11b M5 紧凑整串 `14.6k / 1M (1.5%)` 在 Tooltip 里',
    normal?.tooltip
  );
  eq(
    fmt.formatContextUsage(500, 1_000_000)?.label,
    '上下文 <0.1%',
    'C-11c M5 小于 0.1% 不写成 0%'
  );
  ok(
    /<0\.1%/.test(fmt.formatContextUsage(500, 1_000_000)?.tooltip ?? ''),
    'C-11d M5 紧凑串里同样是 <0.1%',
    fmt.formatContextUsage(500, 1_000_000)?.tooltip
  );

  eq(fmt.formatContextUsage(700_000, 1_000_000)?.level, 'warning', 'C-12 70% 进琥珀档');
  eq(fmt.formatContextUsage(600_000, 1_000_000)?.level, 'warning', 'C-13 60% 是琥珀档的下边界（含）');
  eq(fmt.formatContextUsage(599_000, 1_000_000)?.level, 'normal', 'C-14 59.9% 仍是中性档');
  const danger = fmt.formatContextUsage(900_000, 1_000_000);
  eq(danger?.level, 'danger', 'C-15 90% 进警戒档');
  ok(/压缩|新建会话/.test(danger?.tooltip ?? ''), 'C-16 警戒档 Tooltip 给出该做的动作', danger?.tooltip);

  const noSize = fmt.formatContextUsage(14578);
  eq(noSize?.percent, undefined, 'C-17 没有分母 → 没有百分比');
  eq(noSize?.label, '上下文 14.6k', 'C-18 没有分母时只报分子');
  eq(fmt.formatContextUsage(0), null, 'C-19 used=0 → null（这一行不显示）');
  eq(fmt.formatContextUsage(300_000, 200_000)?.percent, undefined, 'C-20 分母比分子小 → 丢弃分母');

  const blocks = [
    { id: 'b1', type: 'capability', kind: 'contextUsage', data: { used: 1000, size: 200000 } },
    { id: 't1', type: 'text', text: 'x' },
    { id: 'b2', type: 'capability', kind: 'contextUsage', data: { used: 4000, size: 200000 } },
  ] as never;
  eq(fmt.lastContextUsage(blocks)?.used, 4000, 'C-21 多块取最后一条（不是第一条、不是最大值）');
  eq(fmt.lastContextUsage([]), null, 'C-22 空序列 → null');
  eq(
    fmt.lastContextUsage([{ id: 'b', type: 'capability', kind: 'plan', data: {} }] as never),
    null,
    'C-23 别的 capability 不算上下文占用'
  );

  // ================================================ D. 接线（源码契约）
  console.log('\n[D] 接线：Claude SDK 取逐条消息的输入侧；调试胶囊已删除');

  const claude = 'server/agents/adapters/claude-sdk.ts';
  has(claude, "from '../contextUsage.js'", 'D-1 Claude SDK 复用统一的合成出口');
  has(claude, 'cache_creation_input_tokens', 'D-2 读 prompt cache 写入量（属于输入侧）');
  has(claude, 'cache_read_input_tokens', 'D-3 读 prompt cache 读取量（属于输入侧）');
  has(claude, 'getModelContextLimit(', 'D-4 分母来自模型目录');
  // 取「contextUsage 声明处往后 260 字」再判，别用跨行正则 ——
  // 跨行正则一旦写错会静默恒假，这种「恒假」在闸门里和在产品里一样糟。
  {
    const at = src(claude).indexOf('contextUsage: {');
    const decl = at >= 0 ? src(claude).slice(at, at + 260) : '';
    ok(decl.includes("state: 'supported'"),
      'D-5 能力声明升级为 supported（不再声称 unknown）', decl.slice(0, 80));
  }
  // 反向探针：上下文占用**不许**用 result 的累计 usage
  ok(
    /lastPrompt\s*=\s*\{/.test(src(claude)),
    'D-6 输入侧记在 lastPrompt（逐条覆盖），不是从 result 取一次'
  );
  ok(
    !/buildContextUsage\(\{[\s\S]{0,200}r\.usage/.test(src(claude)),
    'D-7 反向探针：合成上下文占用时没有读 result.usage（那是整轮累计）'
  );

  const chat = 'src/components/ChatMessages.tsx';
  // B1（b827ca7）后正文块统一经 CapabilityView 分派，调试胶囊的「返回 null」
  // 从 ChatMessages 的裸判别搬进了 CapabilityViews.tsx —— 契约跟着实现走，
  // 但意图不变：contextUsage 绝不在正文/过程区渲染（已并入气泡元信息行）。
  const capView = 'src/components/CapabilityViews.tsx';
  has(capView, 'if (block.kind === \'contextUsage\') return null;', 'D-8 灰底调试胶囊已删除（经 CapabilityView 返回 null）');
  absentInCode(chat, '（上下文占用，非本轮消耗）', 'D-9 旧的原始数字文案不再出现在代码里');
  has(chat, 'lastContextUsage(toBlocks(message))', 'D-10 元信息行从块序列取上下文占用');
  has(chat, 'data-usage={usageText}', 'D-11 肯定对照：元信息行仍然带 data-usage（不是整行删掉）');
  has(chat, 'data-ctx-level={contextView.level}', 'D-12 三档配色挂到 data 属性上（CSS 按它取色）');

  const css = src('src/index.css');
  // 4px 最小宽度写在 `.tc-ctx-meter i`（内层填充条）上，不是外层轨道 ——
  // 外层是固定 28px 的槽，内层才是按百分比伸缩的那条。
  {
    const at = css.indexOf('.tc-ctx-meter i {');
    const rule = at >= 0 ? css.slice(at, at + 300) : '';
    ok(rule.includes('min-width: var(--space-1)'),
      'D-13 微型条有 4px 最小宽度（1% 也要看得见）', rule.slice(0, 80));
  }
  ok(/\.tc-ctx\[data-ctx-level='warning'\]/.test(css) && /\.tc-ctx\[data-ctx-level='danger'\]/.test(css),
    'D-14 琥珀 / 警戒两档各自有颜色规则');
  ok(!/#[0-9a-fA-F]{3,8}/.test(
    css.slice(css.indexOf('.tc-ctx {'), css.indexOf('/* ── A33'))
  ), 'D-15 新增样式没有硬编码十六进制颜色（全部走令牌）');

  const fmtSrc = src('src/utils/formatUsage.ts');
  ok(fmtSrc.includes('本轮 ${formatTokenCompact('),
    'D-16 本轮消耗带「本轮」前缀（与上下文区分）');

  // ================================================ 结果
  if (failures.length) {
    console.error(`\n[context-usage] ✗ ${failures.length}/${checks.total} 失败`);
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }
  console.log(`\n[context-usage] ✓ ${checks.total}/${checks.total} 全绿`);
}

void main();
