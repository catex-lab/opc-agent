/**
 * A151：模型清单「来源与可切换性」的验收闸门。
 *
 * 要钉的是用户报的那三句话：
 *   ① 「zcode / qoder 等好几个 Agent 都是『模型由 Agent 决定』」——
 *      有些是真的没有清单，有些是**我们没接**（cursor 官方一直有
 *      `cursor-agent models`，实测 270 条）；
 *   ② 「zcode 为什么不显示 z.ai 和 Start Plan 这些套餐」——
 *      它把清单写在 `~/.zcode/v2/*.json` 里，只是没人读；
 *   ③ 「qoder 家族也没展示完整」—— 官方清单 ≠ CLI 清单 ≠ 真能路由，
 *      这一条本轮只做诊断，不在本闸门范围内。
 *
 * 所以本脚本钉三件事：
 *   [2] 接口层：cursor 真的被枚举进目录；zcode 真的从配置读出来了，
 *       并且 `selectable: false` 必须原样透出（否则就是「点了不生效」的假控件）。
 *       ⚠️ 这两处原先直接打主服务端，于是**绿不绿取决于本机装没装 CLI / 有没有
 *       `~/.zcode` 配置**（本机恰好枚举出 276 条时全绿，缓存被清成 0 条时就 5 条红，
 *       换台机器连 zcode 那 13 条都读不到）。现在改为另起一个专用服务端：
 *       `OPC_DATA_DIR` 指向固定目录快照、`USERPROFILE` 指向固定 ZCode HOME，
 *       两份夹具都在 `scripts/fixtures/`；[3] 的 UI 用这个服务端返回的**真实响应**
 *       做 route 夹具。本机真实状态只嗅探、只打印、不参与判红。
 *       夹具与服务端解析器之间另有契约自检（同 [4] 的 qoder 夹具），不许悄悄失效。
 *   [3] UI 层：只读清单打开后**行不可点**、底部是解释而不是「添加模型」、
 *       并且标出「当前」用的是哪一条；
 *   [4][5] 可用性标定（P2）：判 invalid 的模型必须从菜单里消失、判 routed 的
 *       必须留下并去掉「未验证」角标、没标过的标「未验证」；界面上点一条
 *       「未验证」的，必须先打一次标定接口，通过才写进会话。
 *       **[4] 的产品行为断言跑在仓库内固定夹具 `scripts/fixtures/qoder-dynamic-texts.json`**
 *       （[5] 的 UI 用同一份夹具构造接口响应），不再依赖本机 `~/.qoder` 的
 *       外部数据；真实文件只做嗅探、只打印告警，不参与判红。夹具与解析函数
 *       对不上时，契约自检会直接红 —— 不允许夹具悄悄失效。
 *
 * 运行：npx tsx scripts/verify-a151-model-source.mjs（需先 npm run build）
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const TMP = path.join(ROOT, '.tmp', `a151-model-${Date.now()}`);
const DATA = path.join(TMP, 'data');
import { resolveChromePath } from './lib/chrome.mjs';
import { readAppSources } from './lib/app-source.mjs';
const CHROME = resolveChromePath();

// [2] 的固定夹具：目录快照 + ZCode HOME 文件树，都不读本机外部数据。
const CATALOG_FIXTURE = path.join(ROOT, 'scripts', 'fixtures', 'a151-cursor-catalog.json');
const ZCODE_FIXTURE = path.join(ROOT, 'scripts', 'fixtures', 'a151-zcode-home.json');
const FIXTURE_DATA = path.join(TMP, 'agent-fixture-data');
const FIXTURE_HOME = path.join(TMP, 'agent-fixture-home');

/* [4] 要调用**真实**解析函数做契约自检。import 链会打开 SQLite（definitions /
   probe 侧效应），所以先把自己的数据目录指到临时目录，绝不碰仓库里的真实
   `data/chat.db`；服务端子进程仍然用 spawn env 里的 OPC_DATA_DIR。 */
fs.mkdirSync(DATA, { recursive: true });
process.env.OPC_DATA_DIR = DATA;
const { mergeOfficialExtras, readOfficialModels } = await import(
  '../server/agents/modelAvailability.ts'
);
// [2] 的 cursor 夹具要用真实解析器反算一遍，形状变了必须红。
const { parseCursorModels, parseCursorDefaultModel, parsePiModels } = await import(
  '../server/agents/modelCatalog.ts'
);

let pass = 0;
let fail = 0;
const failures = [];
function ok(cond, name, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${extra ? `  [${extra}]` : ''}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ✗ ${name}${extra ? `  [${extra}]` : ''}`);
  }
}

// [1b] A213 残角：configured 放行必须先于「空列表清空」。
// 钉顺序而不是钉某行字面量：只要空列表分支先跑，用户在只读/枚举在途时
// 选的 configured 模型就会被抹掉（A151 的同源坑）。
{
  // 批次 3.2 起 App 逻辑在 src/hooks/useAppState.ts —— 读应用根层全域视图。
  const appSrc = readAppSources(ROOT);
  const start = appSrc.indexOf('if (manualModel) return;');
  const end = appSrc.indexOf('\n  }, [', start);
  const effect = start >= 0 && end > start ? appSrc.slice(start, end) : '';
  const configuredAt = effect.indexOf('configuredModels.some');
  const emptyAt = effect.indexOf('pickableModels.length === 0');
  ok(configuredAt >= 0 && emptyAt >= 0 && configuredAt < emptyAt,
    '★ [1b] configured 放行在空列表清空之前（目录为空不抹用户已选模型）');
  ok(/agentModelSource\.forAgent !== currentAgentId/.test(effect),
    '[1b] 归属守卫仍在（不拿上一个 Agent 的清单校验当前选择）');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function killTree(child) {
  if (!child || child.exitCode != null) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}

const json = async res => {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { _raw: text.slice(0, 300) };
  }
};

/**
 * 等某个选择器**恰好**出现 n 个。
 *
 * 为什么不能只 `waitForTimeout(2500)` 再 `count()`：首刷（临时数据目录 =
 * 没有磁盘缓存）时目录要并行跑 6 个 CLI，本机 pi 单条就要 11~12s，模型接口
 * 在 `loadCatalog()` 上等这一轮。而 `count()` 不等待、`click()` 会自动重试 ——
 * 于是得到「动作过了、断言没过」的假红（[7] 早先踩过同一个坑）。
 * 冷启动慢 ≠ 产品行为错，这里显式等到出现，超时 30s 仍然会红。
 */
async function waitForCount(page, selector, n = 1, timeout = 30000) {
  const deadline = Date.now() + timeout;
  let last = -1;
  while (Date.now() < deadline) {
    last = await page.locator(selector).count();
    if (last === n) return last;
    await new Promise(r => setTimeout(r, 100));
  }
  return last;
}

/**
 * 等服务端可连（`/api/sessions` 200）。
 *
 * 上限 180s 而非 90s：这个夹具要现起 `npx tsx server/index.ts`（tsx 编译 + 建库
 * + 注册 Agent），整链负载下实测被拖过 90s——第 107 段因此红过一次，而该段其余
 * 155 条断言全过、单跑 156/156 绿。放宽的只是**夹具等待**，接口断言一条不动。
 */
async function waitReady(base, child, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  let log = '';
  child.stdout?.on('data', d => (log += String(d)));
  child.stderr?.on('data', d => (log += String(d)));
  while (Date.now() < deadline) {
    if (child.exitCode != null) return { ready: false, log };
    try {
      const res = await fetch(`${base}/api/sessions`);
      if (res.ok) return { ready: true, log };
    } catch {
      /* 还没起来 */
    }
    await new Promise(r => setTimeout(r, 400));
  }
  return { ready: false, log };
}

// ============= [2] 固定夹具准备：目录快照 + ZCode HOME =============
// 这两份数据完全来自仓库内 fixtures，服务端不会去碰本机 cursor-agent 或 ~/.zcode。
const catalogFixture = JSON.parse(fs.readFileSync(CATALOG_FIXTURE, 'utf8'));
const zcodeFixtureFiles = JSON.parse(fs.readFileSync(ZCODE_FIXTURE, 'utf8'));

/** 把夹具里的相对文件树写进临时 HOME（json 项序列化，text 项原样写）。 */
function writeZcodeFixtureHome(home, spec) {
  for (const f of spec.files ?? []) {
    const target = path.join(home, ...String(f.path).split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const content = Object.prototype.hasOwnProperty.call(f, 'text')
      ? f.text
      : JSON.stringify(f.json, null, 2);
    fs.writeFileSync(target, content, 'utf8');
  }
}

/** 写一份 TTL 内的目录快照：fetchedAt 必须现算，写死会过期 → 触发本机 CLI 枚举。 */
function writeCatalogFixture(dataDir, spec) {
  fs.mkdirSync(dataDir, { recursive: true });
  const snapshot = {
    version: spec.version,
    fetchedAt: Date.now(),
    agents: spec.agents,
    providers: spec.providers,
    details: spec.details,
    defaults: spec.defaults,
  };
  fs.writeFileSync(path.join(dataDir, 'model-catalog.json'), JSON.stringify(snapshot), 'utf8');
}

writeCatalogFixture(FIXTURE_DATA, catalogFixture);
writeZcodeFixtureHome(FIXTURE_HOME, zcodeFixtureFiles);

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
console.log(`\n[1] 起服务端 :${port}`);
const child = spawn('npx tsx server/index.ts', {
  cwd: ROOT,
  shell: true,
  windowsHide: true,
  env: { ...process.env, PORT: String(port), OPC_DATA_DIR: DATA, NODE_OPTIONS: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const { ready, log } = await waitReady(base, child);
ok(ready, '[1] 服务端起来了');
if (!ready) {
  console.log(log.slice(-1500));
  killTree(child);
  console.log(`\n=== ${pass}/${pass + fail} 通过 ===`);
  process.exit(1);
}

/* ---- [2] 专用夹具服务端 ----
   只把数据目录与 HOME 换成仓库内固定夹具，主服务端环境一个字都不动：
   [7] 的平台清单 /api/models 仍走真实 SDK 缓存，别为了修 [2] 把 [7] 带红。
   PATH 里剔掉本机 Agent CLI 目录；同时关掉启动自动刷新（OPC_SKIP_STARTUP_MODEL_CATALOG_REFRESH=1），
   否则 12-29 新增的启动失效会清掉这里预置的目录快照，夹具结果就不再确定。 */
console.log('\n[1f] 起固定夹具服务端（cursor 目录快照 + ZCode HOME 夹具）');
const fixturePort = await freePort();
const fixtureBase = `http://127.0.0.1:${fixturePort}`;
const cleanPath = (process.env.PATH || '')
  .split(path.delimiter)
  .filter(p => !/cursor-agent|qoder|zcode/i.test(p))
  .join(path.delimiter);
const fixtureChild = spawn('npx tsx server/index.ts', {
  cwd: ROOT,
  shell: true,
  windowsHide: true,
  env: {
    ...process.env,
    PORT: String(fixturePort),
    OPC_DATA_DIR: FIXTURE_DATA,
    USERPROFILE: FIXTURE_HOME,
    HOME: FIXTURE_HOME,
    PATH: cleanPath,
    NODE_OPTIONS: '',
    OPC_SKIP_STARTUP_MODEL_CATALOG_REFRESH: '1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const fixtureReady = await waitReady(fixtureBase, fixtureChild);
ok(fixtureReady.ready, '[1f] 夹具服务端起来了（[2] 的数据不来自本机）');
if (!fixtureReady.ready) {
  console.log(fixtureReady.log.slice(-1500));
  killTree(child);
  killTree(fixtureChild);
  console.log(`\n=== ${pass}/${pass + fail} 通过 ===`);
  process.exit(1);
}

let browser;
try {
  // ============= [2] 接口层 =============
  console.log('\n[2] 接口层：来源与可切换性（固定夹具，不读本机）');

  /* ---- 夹具契约自检 ----
     与 [4] 的 qoder 夹具同一套纪律：夹具必须能被**真实**解析器读出来，
     结构版本必须与服务端一致。否则夹具会变成「改了解析器也不知道」的摆设。 */
  const mcSrc = fs.readFileSync(path.join(ROOT, 'server/agents/modelCatalog.ts'), 'utf8');
  const cacheVersion = Number(/const CACHE_VERSION = (\d+);/.exec(mcSrc)?.[1]);
  ok(cacheVersion === catalogFixture.version,
    '[夹具] catalog 快照版本与服务端 CACHE_VERSION 对齐',
    `${catalogFixture.version} vs ${cacheVersion}`);
  const parsedCursor = parseCursorModels(catalogFixture.cursorStdout);
  const parsedDefault = parseCursorDefaultModel(catalogFixture.cursorStdout);
  ok(parsedCursor.map(m => m.id).join('|') === catalogFixture.agents.cursor.join('|'),
    '[夹具] cursorStdout 经真实解析器反算 = 快照 id 列表（顺序与脏行过滤都对得上）',
    `${parsedCursor.length} vs ${catalogFixture.agents.cursor.length} 条`);
  ok(parsedCursor.every(m => catalogFixture.details.cursor[m.id]?.name === m.name),
    '[夹具] 每条显示名与解析结果一致（行尾 (current, default) 剥掉、(NO ZDR) 保留）');
  ok(parsedDefault === catalogFixture.defaults.cursor,
    '[夹具] CLI 自己声明的默认模型 = 快照 defaults', String(parsedDefault));
  const fixtureIds = catalogFixture.agents.cursor;
  ok(fixtureIds.length >= 3 && new Set(fixtureIds).size === fixtureIds.length &&
     fixtureIds.every(id => catalogFixture.details.cursor[id]?.name &&
       catalogFixture.details.cursor[id].name !== id),
    '[夹具] id 唯一且每条都有与 id 不同的显示名（否则下面「显示名不同」会假绿）');
  ok(fixtureIds.includes(catalogFixture.defaults.cursor), '[夹具] 默认模型在清单里');

  /* pi 的样本同样要能被真实解析器反算：表头、警告行、重复行是**故意**放进去的，
     解析器少过滤一种，这里就红（否则「pi 有清单」只是把 CLI 的输出原样贴了一遍）。 */
  const fixturePiIds = catalogFixture.agents.pi;
  const parsedPi = parsePiModels(catalogFixture.piStdout);
  ok(parsedPi.map(m => m.id).join('|') === fixturePiIds.join('|'),
    '[夹具] piStdout 经真实解析器反算 = 快照 id 列表（表头 / 警告 / 重复行都过滤掉了）',
    `${parsedPi.length} vs ${fixturePiIds.length} 条`);
  ok(parsedPi.every(m => catalogFixture.details.pi[m.id]?.description === m.description),
    '[夹具] pi 的说明（上下文 / 输出 / 思考）与解析结果逐字一致');
  ok(fixturePiIds.every(id => id.includes('/')),
    '[夹具] pi 的 id 都是 provider/model（只写 provider 会被 pi 模糊匹配到别的模型）');
  ok(parsePiModels(catalogFixture.piStdout.replace(/^fixture-pi-b {4}fixture-pi-b-2.*$/m, '')).length ===
     fixturePiIds.length - 1,
    '[夹具] 反向探针：样本少一条模型 → 解析器反算对不上');

  ok(zcodeFixtureFiles.files.length === 5 &&
     new Set(zcodeFixtureFiles.files.map(f => f.path)).size === 5,
    '[夹具] 固定 HOME 文件树齐 5 份（ZCode 4 份 + Kimi config.toml）');

  // ★ 反向探针：把夹具改坏，上面的自检必须能发现 —— 否则自检本身是摆设。
  const brokenStdout = catalogFixture.cursorStdout.replace(' - Fixture GPT 5.2', '');
  ok(parseCursorModels(brokenStdout).map(m => m.id).join('|') !== fixtureIds.join('|'),
    '[夹具] 反向探针：stdout 少一行 → 解析器反算对不上');
  const brokenNames = {
    ...catalogFixture.details.cursor,
    'fixture-cursor-01': { name: 'fixture-cursor-01' },
  };
  ok(!parsedCursor.every(m => brokenNames[m.id]?.name === m.name),
    '[夹具] 反向探针：某条显示名被改成 id 复制 → 名称自检会红');
  ok(parseCursorDefaultModel(catalogFixture.cursorStdout.replace('(current, default)', '(current)')) === undefined,
    '[夹具] 反向探针：去掉 default 标记 → 默认模型自检会红');

  // 全部打夹具服务端：`>50 条` 那种判据是本机实测值，不是产品契约。
  // 现在钉的是「快照被完整、按序、带显示名地透出来」，任何机器结果一致。
  const cursor = await json(await fetch(`${fixtureBase}/api/agents/cursor/models`));
  ok(Array.isArray(cursor.models) && cursor.models.length === fixtureIds.length,
    '[2] cursor 把目录快照完整列了出来（不再是空）', `${cursor.models?.length ?? 0} 条`);
  ok(cursor.models?.map(m => m.modelId).join('|') === fixtureIds.join('|'),
    '[2] cursor 的条目与顺序 = 快照（不增不减不重排）');
  ok(cursor.source === 'catalog', '[2] cursor 的来源是 catalog', String(cursor.source));
  ok(cursor.selectable === true, '[2] cursor 可选（能真的传下去）');
  ok(cursor.defaultModel === catalogFixture.defaults.cursor,
    '[2] cursor 给出 CLI 自己声明的默认模型（来自夹具，不是本机）', String(cursor.defaultModel));
  // 肯定式配套：名字不能只是 id 的复制，否则解析器把 `id - 显示名` 只吃了一半
  ok((cursor.models ?? []).some(m => m.name && m.name !== m.modelId),
    '[2] cursor 的显示名与 id 不同（说明 `id - 显示名` 真被拆开了）');
  ok((cursor.models ?? []).every(m => m.name === catalogFixture.details.cursor[m.modelId]?.name),
    '[2] 每条显示名都取自 details（不是 id 的复制）');

  const zcode = await json(await fetch(`${fixtureBase}/api/agents/zcode/models`));
  ok(Array.isArray(zcode.models) && zcode.models.length > 0, '[2] zcode 从自己的配置里读出了清单',
    `${zcode.models?.length ?? 0} 条`);
  ok(zcode.source === 'agent-config', '[2] zcode 的来源是 agent-config', String(zcode.source));
  ok(zcode.selectable === false, '[2] zcode 的清单是只读的（selectable:false）');
  ok(typeof zcode.note === 'string' && zcode.note.includes('不支持命令行切换'),
    '[2] zcode 给出「为什么不能在这里切」的说明', String(zcode.note ?? '').slice(0, 24));
  // 用户原话里的那两类条目必须真的出现：套餐 + 自定义 provider 的模型名
  ok((zcode.models ?? []).some(m => /Coding Plan|Start Plan/i.test(m.name)),
    '[2] 套餐条目在（z.ai / Start Plan 这类）',
    (zcode.models ?? []).map(m => m.name).filter(n => /Plan/.test(n)).join(' / '));
  ok((zcode.models ?? []).some(m => /自定义 provider/.test(m.description ?? '')),
    '[2] 自定义 provider 的真实模型名在');

  /* 「当前用的那条」必须能在清单里被指出来。
     zcode 的清单（config.json 的内置项 + provider_config 的自定义模型）与
     `currentModel`（rollout 里最近真正跑过的模型）是**两套命名空间**：
     本机实测 currentModel = GLM-5.3-Flash 挂在 `account:zai-start-plan` 套餐上，
     而清单 13 条里一条都不是它。后端不补这一行，界面上十几行就**一条高亮都没有**，
     用户只能说「这些好像都不是我在用的」。
     这条断言钉的是**契约**（清单必须能指认当前模型），不依赖本机清单里恰好有没有它。 */
  const zcodeIds = (zcode.models ?? []).map(m => m.modelId);
  ok(!!zcode.defaultModel && zcodeIds.includes(zcode.defaultModel),
    '[2] 清单必须包含当前模型（否则界面一条「当前」都标不出来）',
    `${zcode.defaultModel} ∈ ${zcodeIds.length} 条`);

  /* 补进来的那一行要**明说**它不在配置清单里 —— 它是「事实」不是「可选项」，
     不许让用户以为能在这里切过去。 */
  const currentRow = (zcode.models ?? []).find(m => m.modelId === zcode.defaultModel);
  if (currentRow && currentRow.provider === 'runtime') {
    ok(/不在\s*ZCode\s*配置的清单里|不在配置清单里/.test(currentRow.description ?? ''),
      '[2] 补进来的「当前」行明说它不在配置清单里', String(currentRow.description ?? '').slice(0, 40));
    ok(currentRow.providerName === '最近一次运行',
      '[2] 「当前」行标了来源（最近一次运行）', String(currentRow.providerName ?? ''));
  }

  /* 套餐状态是**快照**，过期就不许冒充事实。
     本机实测那份 `coding-plan-cache.json` 的 `entryStatus.updatedAt` 停在 2026-09-18，
     而用户 2026-10-30 才领的 Weekend Build —— 原样输出就是「未订阅该套餐」，
     真相只是「照片 44 天前拍的」。
     这里钉源码（接口层拿不到 stale 标志）：降级逻辑一旦被删掉就红。 */
  const modelsSrc = fs.readFileSync(path.join(ROOT, 'server/agents/agentConfigModels.ts'), 'utf8');
  ok(/entryStatus\?\.updatedAt/.test(modelsSrc),
    '[2] 套餐状态读快照时间（entryStatus.updatedAt）');
  ok(/PLAN_SNAPSHOT_STALE_MS/.test(modelsSrc) && /planStale/.test(modelsSrc),
    '[2] 过期快照降级为「状态未知」（不拿旧照片冒充未订阅）');
  ok(/缓存快照/.test(modelsSrc), '[2] 降级后仍把上次看到的样子留在括号里');

  // 对照：既没目录也没配置文件时，必须维持 unknown（不许假装有清单）。
  //
  // ⚠️ 这里原来用的是 gemini。P3 之后 gemini 归到 `manual`（它接受 --model，
  // 只是没有枚举命令），这条就红了 —— 红的是**断言的前提**，不是代码：
  // 该断言要守的是「不许编一份清单出来」，所以换一个真的既不接受 model
  // 也没有 cli 通道的 Agent（hermes）来对照，判据仍是「列表为空 + 不假装有来源」。
  const noCatalog = await json(await fetch(`${fixtureBase}/api/agents/hermes/models`));
  ok(noCatalog.source === 'unknown' && (noCatalog.models ?? []).length === 0,
    '[2] 既无目录也无配置的 Agent 维持 unknown（不编清单）',
    `${noCatalog.source}/${noCatalog.models?.length ?? 0}`);

  /* 本机真实状态只嗅探、只打印（同 [4] 的 live 文件嗅探）：
     明确这轮绿的是**代码契约**，不是「这台机器恰好装了 cursor-agent / 有 ~/.zcode」。 */
  const liveCursor = await json(await fetch(`${base}/api/agents/cursor/models`));
  const liveZcode = await json(await fetch(`${base}/api/agents/zcode/models`));
  console.log(
    `[嗅探] 本机 cursor=${liveCursor.source}/${liveCursor.models?.length ?? 0} 条，` +
    `zcode=${liveZcode.source}/${liveZcode.models?.length ?? 0} 条（非断言，闸门用固定夹具）`
  );

  // ============= [4] 产品行为（固定夹具）：qoder「未验证」与标定过滤 =============
  //
  // 这一段原来直接读本机 `~/.qoder/.auth/dynamic-texts.json` 与真实 CLI 清单，
  // 于是 Qoder 升级（v1.0.346 后本机 CLI 枚举不出模型）就把整段打红 —— 红的是
  // **外部数据前提**，不是产品行为。改成两层：
  //   产品行为 → 仓库内固定夹具 `scripts/fixtures/qoder-dynamic-texts.json`；
  //   真实文件 → 只嗅探、只打印告警（非断言，退出码不受影响）。
  // 另外加**契约自检**：夹具必须能被真实解析函数（readOfficialModels）读出来；
  // 键名/路径/语言约定任一改动而夹具没跟上，这一段直接红，夹具不许变成摆设。
  console.log('\n[4] 产品行为（固定夹具）：qoder「未验证」与标定过滤');

  const FIXTURE = path.join(ROOT, 'scripts', 'fixtures', 'qoder-dynamic-texts.json');
  const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

  /* 夹具的「期望值」独立算一遍（不调用产品函数）：产品解析契约一变，两边就对不上。 */
  const EFFORT_LABELS = new Set(['Auto', '自动', '经济', '快速', '性能', '轻量', '极致']);
  const expectedOfficialIds = locale => {
    const out = [];
    const seen = new Set();
    for (const [key, value] of Object.entries(locale ?? {})) {
      const hit = key.match(/^modelSelector\.item\.([^.]+)$/);
      if (!hit) continue;
      const name = typeof value === 'string' ? value.trim() : '';
      if (!name || EFFORT_LABELS.has(name) || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
    return out;
  };

  const zhLocale = fixture.locales?.['zh-CN'];
  const expectedZh = expectedOfficialIds(zhLocale);
  const expectedEn = expectedOfficialIds(fixture.locales?.en);

  /* —— 契约自检：把夹具放进一个临时 HOME，让**真实** readOfficialModels 去读。
     这一条同时钉住「文件路径 + locales 形状 + 语言优先级 + item 键正则 + 档位过滤」。 */
  const writeFixtureHome = (home, json) => {
    const authDir = path.join(home, '.qoder', '.auth');
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, 'dynamic-texts.json'), JSON.stringify(json), 'utf8');
  };
  const withHome = (home, fn) => {
    const prevUserProfile = process.env.USERPROFILE;
    const prevHome = process.env.HOME;
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    try {
      return fn();
    } finally {
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  };

  const fixtureHome = path.join(TMP, 'fixture-home');
  writeFixtureHome(fixtureHome, fixture);
  const officialFromFixture = withHome(fixtureHome, () => readOfficialModels('qoder'));
  ok(
    officialFromFixture.map(m => m.modelId).join('|') === expectedZh.join('|'),
    '[4] 契约自检：fixture 与解析函数对得上（路径 / locales / item 键 / 档位过滤）',
    `${officialFromFixture.length} 条 vs ${expectedZh.length} 条`
  );
  ok(
    officialFromFixture.some(
      m => m.description === zhLocale?.['modelSelector.item.gfmodel.description']
    ),
    '[4] 契约自检：description 键仍被解析',
    String(officialFromFixture.find(m => m.modelId === 'GLM-5.3-Flash')?.description ?? '')
  );

  /* 语言回落：只有 `en` 时也必须能读（readOfficialTexts 的 zh-CN → zh → en-US → en 链） */
  const enHome = path.join(TMP, 'fixture-home-en');
  writeFixtureHome(enHome, { ...fixture, locales: { en: fixture.locales?.en } });
  const officialEn = withHome(enHome, () => readOfficialModels('qoder'));
  ok(
    officialEn.map(m => m.modelId).join('|') === expectedEn.join('|'),
    '[4] 契约自检：zh-CN 缺失时回落到 en（默认值/回落）',
    `${officialEn.length} 条 vs ${expectedEn.length} 条`
  );

  /* —— 产品行为：官方清单并进菜单，未标过的一律「未验证」 */
  const nowFixture = Date.now();
  // 代表 CLI 自己列出的那几条（真实环境条数会变，夹具里固定两条）
  const baseModels = [
    { modelId: 'Default', name: 'Default' },
    { modelId: 'custom-fixture', name: 'custom-fixture' },
  ];
  const mergedNoVerdict = mergeOfficialExtras(baseModels, officialFromFixture, {}, nowFixture);
  const unverifiedIds = mergedNoVerdict.unverified;
  ok(unverifiedIds.length >= 3,
    '[4] qoder 把「官方有、CLI 没列」的模型标成未验证',
    `${unverifiedIds.length} 条（fixture）`);
  ok(mergedNoVerdict.models.length === baseModels.length + expectedZh.length,
    '[4] 未验证 ≠ 不可选（全部留在菜单里）',
    `${mergedNoVerdict.models.length} 条`);
  ok(mergedNoVerdict.models.filter(m => m.verified === false).length === unverifiedIds.length,
    '[4] unverified 名单与 verified:false 的行数一致（两个口径不许分叉）');

  const invalidId = unverifiedIds[0];
  const routedId = unverifiedIds[1];
  const clickId = unverifiedIds[2];
  ok(!!invalidId && !!routedId && !!clickId,
    '[4] 夹具里至少三条可标定的未验证模型（后两段依赖它们）',
    `${invalidId} / ${routedId} / ${clickId}`);

  const verdicts = {
    [invalidId]: {
      verdict: 'invalid',
      at: nowFixture,
      evidence: `Model "${invalidId}" is not available right now; using "qfmodel" instead.`,
    },
    [routedId]: {
      verdict: 'routed',
      at: nowFixture,
      evidence: "You've reached your credit usage limit",
    },
  };
  const merged = mergeOfficialExtras(baseModels, officialFromFixture, verdicts, nowFixture);
  ok(!merged.models.some(m => m.modelId === invalidId),
    '[4] 判 invalid 的模型不进菜单（放上去就是点了被静默替换的假控件）', invalidId);
  ok(merged.models.some(m => m.modelId === routedId && m.verified === true),
    '[4] 判 routed 的模型留在菜单里且 verified:true（名字有效、只是没额度）', routedId);
  ok(merged.unverified.length === unverifiedIds.length - 2,
    '[4] unverified 名单少了两条', `${merged.unverified.length} / ${unverifiedIds.length}`);

  /* 默认值/回落：unknown 与**过期**的标定都不许当成可用，回到「未验证」 */
  const defaultFallback = mergeOfficialExtras(baseModels, officialFromFixture, {
    [invalidId]: { verdict: 'unknown', at: nowFixture },
    [routedId]: { verdict: 'invalid', at: nowFixture - 8 * 24 * 3600 * 1000 },
  }, nowFixture);
  ok(
    defaultFallback.unverified.includes(invalidId) &&
      defaultFallback.models.some(m => m.modelId === invalidId),
    '[4] unknown 当作没标过（回落成未验证，不猜成可用）', invalidId);
  ok(defaultFallback.unverified.includes(routedId),
    '[4] 超过 7 天的判定作废（旧结论不许继续藏模型）', routedId);

  /* —— 接口行为：CLI 枚举 0 个时，官方清单仍必须被合并进来。
     用一个独立服务端钉住：HOME/USERPROFILE 指向夹具目录，PATH 里剔掉 qoder
     目录（qoder 的 extraPaths 也走 %USERPROFILE%，所以 CLI 一定是 0 条）。
     这是在验后端分支顺序 —— 旧代码会在 manual 分支提前 return，官方表永远
     没机会合并。 */
  console.log('\n[4b] 接口行为：CLI 枚举为空时的官方清单合并');
  const epPort = await freePort();
  const epBase = `http://127.0.0.1:${epPort}`;
  const noQoderPath = (process.env.PATH || '')
    .split(path.delimiter)
    .filter(p => !/qoder/i.test(p))
    .join(path.delimiter);
  // 先放一份「官方表也为空」的夹具：两个来源都空，才能验 manual 回退。
  writeFixtureHome(fixtureHome, { ...fixture, locales: { 'zh-CN': {} } });
  const epChild = spawn('npx tsx server/index.ts', {
    cwd: ROOT,
    shell: true,
    windowsHide: true,
    env: {
      ...process.env,
      PORT: String(epPort),
      OPC_DATA_DIR: path.join(TMP, 'endpoint-data'),
      USERPROFILE: fixtureHome,
      PATH: noQoderPath,
      NODE_OPTIONS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const ep = await waitReady(epBase, epChild);
    ok(ep.ready, '[4b] 接口行为专用服务端起来了');
    if (ep.ready) {
      const empty = await json(await fetch(`${epBase}/api/agents/qoder/models`));
      ok(
        empty.source === 'manual' &&
          (empty.models ?? []).length === 0 &&
          empty.selectable === true &&
          empty.manual === true,
        '[4b] CLI 与官方表都空：退回 manual（200，不报 500）',
        `${empty.source}/${(empty.models ?? []).length}/selectable=${empty.selectable}`
      );

      // 官方表恢复成完整夹具：CLI 仍是 0 条，但官方条目必须出现在响应里
      writeFixtureHome(fixtureHome, fixture);
      const withOfficial = await json(await fetch(`${epBase}/api/agents/qoder/models`));
      const ids = (withOfficial.models ?? []).map(m => m.modelId);
      ok(
        withOfficial.source === 'catalog' && (withOfficial.unverified ?? []).length >= 3,
        '[4b] CLI 枚举 0 个 + 官方表存在：仍合并出未验证模型',
        `${(withOfficial.unverified ?? []).length} 条`
      );
      ok(
        expectedZh.every(id => ids.includes(id)) && withOfficial.selectable === true,
        '[4b] 官方条目真的进了响应且仍可切换',
        `${ids.length} 条 / selectable=${withOfficial.selectable}`
      );
    }
  } finally {
    killTree(epChild);
    // 等它真的退出再往下跑：后面的 UI 断言对机器负载敏感（固定等待的坑）
    const epDeadline = Date.now() + 8000;
    while (epChild.exitCode == null && Date.now() < epDeadline) {
      await new Promise(r => setTimeout(r, 100));
    }
  }

  /* —— 真实文件：只嗅探，不参与判红（按用户要求：不认识就明说，不许静默通过） */
  const livePath = path.join(
    process.env.USERPROFILE || process.env.HOME || '',
    '.qoder',
    '.auth',
    'dynamic-texts.json'
  );
  const sniffLive = () => {
    if (!fs.existsSync(livePath)) {
      console.log(`[嗅探] dynamic-texts 不存在：${livePath}（非断言告警）`);
      return;
    }
    let topKeys = [];
    try {
      const raw = JSON.parse(fs.readFileSync(livePath, 'utf8'));
      topKeys = Object.keys(raw ?? {});
      const locales = raw?.locales ?? {};
      const recognized = Object.values(locales).some(
        v =>
          v &&
          typeof v === 'object' &&
          Object.keys(v).some(k => /^modelSelector\.item\.[^.]+$/.test(k))
      );
      if (!recognized) {
        console.log(`dynamic-texts 结构待更新：${livePath} ${JSON.stringify(topKeys)}`);
        return;
      }
      const count = Object.values(locales).reduce(
        (n, v) => n + Object.keys(v).filter(k => /^modelSelector\.item\.[^.]+$/.test(k)).length,
        0
      );
      console.log(
        `[嗅探] dynamic-texts 可用：${livePath}（顶层 ${JSON.stringify(topKeys)}，识别 ${count} 条，非断言）`
      );
    } catch (e) {
      console.log(`dynamic-texts 结构待更新：${livePath}（无法解析：${String(e).slice(0, 80)}）`);
    }
  };
  sniffLive();

  /* 运行期接口也嗅探一眼：解析函数能读 ≠ 接口一定把它合进来了 ——
     qoder 的 CLI 枚举为空时会走 manual 分支提前返回，官方清单根本没机会合并。
     这里只打印，不判红。 */
  const qLive = await json(await fetch(`${base}/api/agents/qoder/models`));
  const liveUnv = Array.isArray(qLive.unverified) ? qLive.unverified.length : 0;
  if (qLive.source !== 'catalog' || liveUnv === 0) {
    console.log(
      `[嗅探] qoder 运行期清单未合入官方表：source=${qLive.source} models=${(qLive.models ?? []).length} unverified=${liveUnv}（非断言告警）`
    );
  }

  const availFile = path.join(DATA, 'model-availability.json');
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(availFile, JSON.stringify({ version: 1, agents: { qoder: verdicts } }), 'utf8');

  // 真实写路径：POST 标定。用 hermes（kind: acp，没有 cli 通道）——
  // 它会立刻返回 unknown，**不发任何网络请求、不起任何子进程**。
  const post = (url, body) =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  ok((await post(`${base}/api/agents/nope/models/probe`, { models: ['x'] })).status === 404,
    '[4] 未知 Agent 标定返回 404');
  ok((await post(`${base}/api/agents/qoder/models/probe`, {
    models: Array.from({ length: 9 }, (_, i) => `m${i}`),
  })).status === 400, '[4] 一次超过 8 条直接 400（一条最长 60s，再多用户等不住）');
  const noCli = await json(await post(`${base}/api/agents/hermes/models/probe`, {
    models: ['probe-check'],
  }));
  ok(noCli.results?.['probe-check']?.verdict === 'unknown',
    '[4] 没有 CLI 通道的 Agent 判 unknown（不猜成可用）',
    String(noCli.results?.['probe-check']?.evidence ?? ''));
  const after = JSON.parse(fs.readFileSync(availFile, 'utf8'));
  ok(after.agents?.hermes?.['probe-check']?.verdict === 'unknown',
    '[4] 标定结果真的落库了（刷新/重启后还在）');
  ok(after.agents?.qoder?.[invalidId]?.verdict === 'invalid',
    '[4] 写别的 Agent 的结果不会冲掉已有记录（merge 不是覆盖）');

  // ============= [3] UI：只读清单真的点不动 =============
  console.log('\n[3] UI：zcode 的只读模型浮层');
  const created = await json(
    await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'zcode', title: 'A151 只读清单' }),
    })
  );
  const sessionId = created.session?.id;
  ok(!!sessionId, '[3] 建会话成功', String(sessionId));

  browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(e.message));

  /* [3] 的只读清单走 [2] 夹具服务端返回的**真实响应**（不是手编 JSON）：
     前端渲染与点击仍然是真的，但不再依赖本机 ~/.zcode 恰好有 13 条配置。 */
  const zcodeRouteHits = [];
  await page.route('**/api/agents/zcode/models', route => {
    zcodeRouteHits.push(route.request().url());
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zcode) });
  });

  await page.goto(`${base}/chat/${sessionId}`, { waitUntil: 'domcontentloaded' });

  const trigger = page.locator('[data-model-trigger]');
  /* 固定 2.5s 在冷启动/机器忙时不够：元素晚一拍出现，断言就判假，而后面
     click() 会自动等待反而成功。先显式等挂载，断言强度不变。 */
  await trigger.first().waitFor({ state: 'attached', timeout: 20000 }).catch(() => {});
  ok((await trigger.count()) === 1, '[3] 模型触发器存在（只读清单也要能打开看）');
  const triggerText = (await trigger.innerText().catch(() => '')).trim();
  ok(triggerText.includes('自动匹配模型'), '[3] 触发器上不写模型名（写了就等于说「现在用的是它」）',
    triggerText);

  await trigger.click();
  await page.waitForTimeout(400);
  const popup = page.locator('[data-model-popup]');
  ok((await popup.count()) === 1, '[3] 浮层打开了');

  const rows = page.locator('[data-model-row]');
  const rowCount = await rows.count();
  ok(rowCount >= 10, '[3] 清单真的渲染出来了', `${rowCount} 行`);
  /* 肯定式：上面「行渲染出来了」在 route 没生效、UI 仍吃本机数据时也会绿。
     必须自证清单确实来自夹具响应，否则 [3] 整段可能仍在依赖本机 ~/.zcode。 */
  ok(zcodeRouteHits.length > 0, '[3] 清单确实来自夹具响应（route 命中过）',
    `${zcodeRouteHits.length} 次`);
  ok(rowCount === zcode.models.length, '[3] 渲染行数 = 夹具清单条数（不是本机那份）',
    `${rowCount} vs ${zcode.models.length}`);

  const readonlyRows = await page.locator('[data-model-row][data-model-readonly="1"]').count();
  ok(readonlyRows === rowCount, '[3] 每一行都标了只读', `${readonlyRows}/${rowCount}`);

  const addBtn = await page.locator('[data-model-popup-add]').count();
  ok(addBtn === 0, '[3] 底部没有「添加模型」（它指向枚举刷新，对配置清单没意义）');
  const note = (await page.locator('[data-model-popup-note]').innerText().catch(() => '')).trim();
  ok(note.includes('不能切换') || note.includes('不支持'), '[3] 底部是解释文案', note.slice(0, 30));

  // 点一行：浮层必须还在、触发器文字不变 —— 只读行的 onClick 是 undefined。
  //
  // ⚠️ 这里**不能用 locator.click()**：行上挂了 `aria-disabled`，Playwright 的
  // 可操作性检查会一直等「element is not enabled」直到超时（上一版就卡在这）。
  // 也不用 force:true（那等于绕过真实命中测试，证明不了什么）。
  // 正确做法是用**真实鼠标坐标**打过去 —— 命中测试照跑，事件照发，
  // 如果真绑了 onClick 就会生效。这正是要验证的「点了没反应」。
  /* ⚠️ 不能假设「DOM 第一行」还在可视区里。
     `data-model-row` 是**选中**标记（`selected ? '1' : '0'`），打开浮层时那段
     effect 会把 `[data-model-row="1"]` 滚进可见区 —— 只读清单以前永远没有选中项
     （currentId 恒空），所以它一直是死代码、从不滚动；一旦「当前」行补进清单
     （本轮修复），列表就真的滚到那一行了，第一行被顶出容器（实测 y=89 vs 容器
     441），点击坐标落在浮层外 ⇒ 浮层被关掉，后面几条断言全被带红。
     所以：先挑一行**确实落在列表可视区内**的，再用真实坐标打，并用
     elementFromPoint 自证这一击落在该行上（项目纪律：不许 force、不许派事件）。 */
  const listBox = await page.locator('[data-model-popup-list]').boundingBox();
  const visible = [];
  for (let i = 0; i < rowCount; i++) {
    const b = await rows.nth(i).boundingBox();
    if (!b || !listBox) continue;
    const cy = b.y + b.height / 2;
    if (cy > listBox.y + 4 && cy < listBox.y + listBox.height - 4) visible.push({ i, b });
  }
  ok(visible.length > 0, '[3] 列表里至少有一行真的落在可视区内', `${visible.length}/${rowCount}`);

  const hitRow = visible[0];
  const hitRowId = await rows.nth(hitRow.i).getAttribute('data-model-id');
  ok((await rows.nth(hitRow.i).getAttribute('aria-disabled')) === 'true',
    '[3] 只读行标了 aria-disabled（读屏器也知道点不动）');
  const tx = hitRow.b.x + hitRow.b.width / 2;
  const ty = hitRow.b.y + hitRow.b.height / 2;
  const hitId = await page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y);
    return el?.closest('[data-model-id]')?.getAttribute('data-model-id') ?? '';
  }, [tx, ty]);
  ok(hitId === hitRowId, '[3] 点击坐标确实落在该行上（命中测试自证）', `${hitId} vs ${hitRowId}`);

  await page.mouse.click(tx, ty);
  await page.waitForTimeout(300);
  ok((await popup.count()) === 1, '[3] 点只读行不会关掉浮层（没有「选中」这个动作）');
  ok((await trigger.innerText()).trim() === triggerText, '[3] 点只读行不会改触发器上的文字');

  // 「当前」标记：只读清单里必须有一条被标成当前，且它就是后端给的那条
  const currentRows = page.locator('[data-model-current="1"]');
  ok((await currentRows.count()) === 1, '[3] 恰好一条被标成「当前」');
  const currentId = (await currentRows.first().getAttribute('data-model-id')) ?? '';
  ok(currentId === String(zcode.defaultModel), '[3] 「当前」那条 = 后端给的最近使用模型',
    `${currentId} vs ${zcode.defaultModel}`);

  /* 打开浮层时，「当前」那行必须被滚进可见区 —— 否则用户要在一长串里自己找。
     这条同时是上面坐标问题的**产品侧**判据：不是「闸门绕开了滚动」，
     而是「滚动本身是对的」。 */
  const curBox = await currentRows.first().boundingBox();
  ok(
    !!curBox && !!listBox && curBox.y >= listBox.y - 1 &&
      curBox.y + curBox.height <= listBox.y + listBox.height + 1,
    '[3] 打开浮层时「当前」那行被滚进可见区',
    curBox && listBox ? `row ${Math.round(curBox.y)} vs list ${Math.round(listBox.y)}..${Math.round(listBox.y + listBox.height)}` : ''
  );

  ok(!!hitRowId && currentId.length > 0, '[3] 行 id 非空（否则上面几条是假绿）');

  ok(pageErrors.length === 0, '[3] 没有未捕获异常', pageErrors.slice(0, 2).join(' | '));

  // ============= [5] UI：点「未验证」的模型必须先标定 =============
  //
  // 闸门这里**不打真的标定**（真起一次 CLI + 真花 token，8-20s 一条），
  // 用 route 夹具替掉响应，只验前端这条链：
  //   点中一行 → 恰好打一次、打的是这一条 → 按结论决定「选中」还是「贴原话」。
  // 后端判定在 `verify:model-catalog` 第 9 段用纯函数钉，写入路径在 [4] 用
  // hermes（无 CLI 通道）验，三层各管一段。
  console.log('\n[5] UI：qoder 点未验证的模型要先标定');
  const qCreated = await json(
    await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'qoder', title: 'A151 标定' }),
    })
  );
  const qSid = qCreated.session?.id;
  ok(!!qSid, '[5] 建 qoder 会话成功', String(qSid));

  const page2 = await ctx.newPage();
  const page2Errors = [];
  page2.on('pageerror', e => page2Errors.push(e.message));

  const probeCalls = [];
  let probeMode = 'invalid';
  await page2.route('**/models/probe', async route => {
    const req = route.request();
    let body = {};
    try {
      body = JSON.parse(req.postData() || '{}');
    } catch {
      /* 非 JSON 就当空 */
    }
    probeCalls.push(body);
    const id = body?.models?.[0];
    // 慢一点：给「验证中…」一个能被看见的窗口。真实标定 8-20s，这里 600ms
    await new Promise(r => setTimeout(r, 600));
    const rec =
      probeMode === 'ok'
        ? { verdict: 'ok', at: Date.now(), evidence: 'OK' }
        : {
            verdict: 'invalid',
            at: Date.now(),
            evidence: `Model "${id}" is not available right now; using "qfmodel" instead.`,
          };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ results: { [id]: rec }, probed: 1 }),
    });
  });

  /* 清单也走**同一份仓库夹具**：真实 qoder 清单依赖本机 CLI/账号，不能让它
     的外部状态决定 UI 断言。这里用 [4] 解析出来的模型 + 一条 routed 判定，
     构造接口响应；点击流程本身仍然是真的。 */
  const uiVerdicts = {
    [routedId]: {
      verdict: 'routed',
      at: Date.now(),
      evidence: "You've reached your credit usage limit",
    },
  };
  const uiMerged = mergeOfficialExtras([], officialFromFixture, uiVerdicts, Date.now());
  const uiPayload = {
    models: uiMerged.models,
    defaultModel: routedId,
    source: 'catalog',
    selectable: true,
    unverified: uiMerged.unverified,
  };
  await page2.route('**/api/agents/qoder/models', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(uiPayload),
    })
  );

  await page2.goto(`${base}/chat/${qSid}`, { waitUntil: 'domcontentloaded' });
  await page2.waitForTimeout(2500);

  const qTrigger = page2.locator('[data-model-trigger]');
  /* 整链高负载下 React 的选中态可能晚于固定 sleep 落地（单跑 1s 够，整链不够）。
     这里等**条件**而不是等时间：超时后仍把最后读到的值交给断言判红，
     不会把「没等到」伪装成绿。 */
  const waitTriggerText = async (expected, timeoutMs = 6000) => {
    const deadline = Date.now() + timeoutMs;
    let last = '';
    do {
      last = (await qTrigger.innerText()).trim();
      if (last === expected) return last;
      await page2.waitForTimeout(100);
    } while (Date.now() < deadline);
    return last;
  };
  const qTriggerCount = await waitForCount(page2, '[data-model-trigger]');
  ok(qTriggerCount === 1, '[5] qoder 的模型触发器存在（有清单就可选）', `${qTriggerCount} 个`);
  const qBefore = (await qTrigger.innerText()).trim();
  /* 肯定式：触发器上本来就该有一个真模型名。否则「标定失败后文字不变」
     在「本来就是空白」时也成立 —— 又是两边都 0 的假绿。 */
  ok(qBefore.length > 0 && qBefore !== '选择模型', '[5] 打开前触发器上已有真模型名', qBefore);
  await qTrigger.click();
  await page2.waitForTimeout(400);
  ok((await page2.locator('[data-model-popup]').count()) === 1, '[5] 浮层打开');

  const badgeCount = await page2.locator('[data-model-unverified]').count();
  /* 肯定式先钉一条：下面那条「数量相等」在**两边都是 0** 时也成立 ——
     整块未验证态被删掉时会假绿。这是本项目踩过的坑（TRAPS §4）。 */
  ok(badgeCount > 0, '[5] 至少有一条带「未验证」角标（否则下面那条相等断言会假绿）');
  ok(badgeCount === uiPayload.unverified.length,
    '[5] 每一条未验证的模型都带「未验证」角标', `${badgeCount} / ${uiPayload.unverified.length}`);
  /* 底部辅助文字按用户「简洁美观」的要求移除：探测提示与溯源行都不再渲染。
     否定式必须配肯定式 —— 单看「没有这两行」，把整个浮层删掉也会绿。
     所以前一条 [5] 浮层打开、未验证角标、下面这条「添加模型」三者俱在，
     才说明是真的删掉了那两行，而不是整块 UI 消失。 */
  ok((await page2.locator('[data-model-probe-hint]').count()) === 0,
    '[5] 底部不再显示「点了会跑一次 CLI」的辅助说明');
  ok((await page2.locator('[data-model-popup-provenance]').count()) === 0,
    '[5] 底部不再显示来源 / 刷新时间的溯源行');
  ok((await page2.locator('[data-model-popup-add]').count()) === 1,
    '[5] qoder 不是只读清单，底部仍是「添加模型」（肯定式自证浮层没被删）');

  const sel = id => `[data-model-id="${String(id).replace(/"/g, '\\"')}"]`;
  const target = page2.locator(sel(clickId));
  ok((await target.count()) === 1, '[5] 目标行存在（未验证那条）', clickId);
  const clickRow = async loc => {
    /* 先真的把它滚进可视区（用户也是这么做的：滚轮/触摸板）。
       列表有 22 条、容器 max-height 320，目标可能落在可视区外 ——
       不滚动直接 `boundingBox()` 会一直等一个稳定可见的位置直到超时。
       注意仍然用**真实鼠标坐标**点击，不用 `loc.click()`（那会走可操作性
       检查，对 aria-disabled 的行直接判失败）。 */
    await loc.scrollIntoViewIfNeeded();
    const b = await loc.boundingBox();
    if (!b) throw new Error(`目标行取不到坐标：${await loc.getAttribute('data-model-id')}`);
    await page2.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  };

  await clickRow(target);
  await page2.waitForTimeout(200);
  const badge = (await target.locator('[data-model-unverified]').innerText().catch(() => '')).trim();
  ok(badge.includes('验证中'), '[5] 标定期间角标变「验证中…」（用户知道在等什么）', badge);
  await page2.waitForTimeout(900);

  ok(probeCalls.length === 1, '[5] 恰好打了一次标定接口', `${probeCalls.length} 次`);
  ok(JSON.stringify(probeCalls[0]?.models) === JSON.stringify([clickId]),
    '[5] 标定的是**点中的那一条**', JSON.stringify(probeCalls[0]?.models));
  const verifyErr = (await page2.locator('[data-model-verify-error]').innerText().catch(() => '')).trim();
  ok(verifyErr.includes('not available right now'),
    '[5] 失败时贴 CLI 原话（不是我们改写的「不可用」）', verifyErr.slice(0, 60));
  ok((await page2.locator('[data-model-popup]').count()) === 1,
    '[5] 标定失败浮层不关（用户要能换一条再试）');
  ok((await qTrigger.innerText()).trim() === qBefore, '[5] 标定失败不改会话里的模型');

  // 第二次：同一条，这次判 ok —— 必须真的选中并关掉浮层
  probeMode = 'ok';
  await clickRow(target);
  await page2.waitForTimeout(1000);
  ok(probeCalls.length === 2, '[5] 再点一次会重新标（上次的失败不缓存成「不可用」）',
    `${probeCalls.length} 次`);
  ok((await page2.locator('[data-model-popup]').count()) === 0, '[5] 通过后浮层关掉');
  const afterProbeText = await waitTriggerText(clickId);
  ok(afterProbeText === clickId, '[5] 触发器上写的就是这条模型', afterProbeText);

  // 已标定过的行（verified:true）再点**不许**再打标定 —— 选一次花一次 token 是错的
  await qTrigger.click();
  await page2.waitForTimeout(400);
  await clickRow(page2.locator(sel(routedId)));
  await page2.waitForTimeout(600);
  ok(probeCalls.length === 2, '[5] 已标定过的行不再打标定接口', `${probeCalls.length} 次`);
  ok((await page2.locator('[data-model-popup]').count()) === 0, '[5] 已标定过的行点了直接选中');
  const afterRoutedText = await waitTriggerText(routedId);
  ok(afterRoutedText === routedId, '[5] 换成了那条已标定的模型', afterRoutedText);

  ok(page2Errors.length === 0, '[5] 没有未捕获异常', page2Errors.slice(0, 2).join(' | '));

  // ============= [6] 手动填模型名（P3） =============
  //
  // 「有 --model、但没有枚举命令」的 Agent，界面原来写的是「模型由 Agent 决定」——
  // 那是假话：应用明明能把模型名传下去，只是不知道有哪些可选。
  // 这一段钉三件事：① 谁该进这一档（判据是 buildArgs 自己，不是手写表）；
  // ② 谁**不**该进（没有 cli 通道的，填了也传不下去）；
  // ③ 三种标定结论的处置必须分开：ok/routed 选中、invalid 拦住、unknown 交用户。
  console.log('\n[6] 模型清单来源：能枚举的给清单、能读配置的只读、都没有才手填');
  /* 两家手填：claude 没有枚举命令、agy 未登录拿不到清单
     （实测理由见 verify-model-catalog 的 NO_ENUMERATION）；gemini 已于
     2026-11-26 下架，不再拿它当真服务端样本。 */
  const MANUAL_EXPECT = ['claude', 'antigravity'];
  for (const id of MANUAL_EXPECT) {
    const r = await json(await fetch(`${base}/api/agents/${id}/models`));
    ok(r.source === 'manual' && r.manual === true && r.selectable === true,
      `[6] ${id} 走手动模式（接受 --model 但没有枚举命令）`, `${r.source}/${r.manual}`);
    ok(Array.isArray(r.models) && r.models.length === 0,
      `[6] ${id} 的清单是空的（不许编一份出来）`);
  }
  // 反面对照①：没有 cli 通道的 Agent 绝不能给输入框 —— 填了也传不下去
  // deepseek-harness 有 CLI 目录兜底（catalog），不能当「没有 cli 通道」的反例。
  for (const id of ['hermes']) {
    const r = await json(await fetch(`${base}/api/agents/${id}/models`));
    ok(r.source === 'unknown' && !r.manual,
      `[6] ${id} 没有 cli 通道 ⇒ 不给手动输入框`, `${r.source}/${r.models?.length ?? 0} 条`);
  }

  /* pi：`pi --list-models` 实测可用，不该再让用户手打模型名。
     打夹具服务端（目录快照里带了 pi），结果与「本机装没装 pi」无关。 */
  const piModels = await json(await fetch(`${fixtureBase}/api/agents/pi/models`));
  ok(piModels.source === 'catalog' && !piModels.manual,
    '[6] pi 走 catalog（CLI 有枚举命令，不再手填）', String(piModels.source));
  ok(Array.isArray(piModels.models) && piModels.models.length === fixturePiIds.length,
    '[6] pi 的清单非空且条数 = 快照', `${piModels.models?.length ?? 0} 条`);
  ok(piModels.selectable === true, '[6] pi 的清单可选（--model 真生效）');
  ok((piModels.models ?? []).every(m => String(m.modelId).includes('/')),
    '[6] pi 的每条都是 provider/model（下拉里给的名字能直接喂给 --model）');

  /* kimicli：B3 起走 ACP（`kimi acp`），首选来源是协议 session/new 里的
     configOptions.model。但 ACP 没连上时（冷启动 / 进程还没起）必须能回落：
     这里断言的正是**回落档** —— 读 `~/.kimi-code/config.toml` 的 default_model。
     只读的边界必须钉住：清单来自配置文件，但我们**不写**这个文件。
     来源优先级见 routes/custom-agents.ts：ACP 上报 > 配置回落 > 手动。 */
  const kimiModels = await json(await fetch(`${fixtureBase}/api/agents/kimicli/models`));
  ok(kimiModels.source === 'agent-config' && !kimiModels.manual,
    '[6] kimicli ACP 未连上时回落 agent-config（读配置，不手填）', String(kimiModels.source));
  ok(kimiModels.defaultModel === 'fixture-kimi-default' &&
     (kimiModels.models ?? []).some(m => m.modelId === 'fixture-kimi-default'),
    '[6] kimicli 读出的就是 config.toml 里的 default_model', String(kimiModels.defaultModel));
  ok(kimiModels.selectable === true,
    '[6] kimicli 的清单可选（Kimi 的 --model 真生效，只读的是「默认值」）');
  ok(typeof kimiModels.note === 'string' && kimiModels.note.includes('不改'),
    '[6] kimicli 明说「不改它的配置」', String(kimiModels.note ?? '').slice(0, 20));

  // 反面对照②：能枚举 / 能读配置的不许退化成手动
  const cursor2 = await json(await fetch(`${fixtureBase}/api/agents/cursor/models`));
  ok(cursor2.source === 'catalog' && !cursor2.manual, '[6] 能枚举的 Agent 不走手动模式', cursor2.source);
  const zcode2 = await json(await fetch(`${fixtureBase}/api/agents/zcode/models`));
  ok(zcode2.source === 'agent-config' && !zcode2.manual, '[6] 能读配置的 Agent 不走手动模式', zcode2.source);
  ok(zcode2.selectable === false, '[6] zcode 的只读清单没有被「顺手」放开');

  const gCreated = await json(
    await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'claude', title: 'A151 手动模型' }),
    })
  );
  const gSid = gCreated.session?.id;
  ok(!!gSid, '[6] 建 claude 会话成功', String(gSid));

  const page3 = await ctx.newPage();
  const page3Errors = [];
  page3.on('pageerror', e => page3Errors.push(e.message));

  const manualCalls = [];
  let manualProbe = 'invalid';
  await page3.route('**/models/probe', async route => {
    let body = {};
    try {
      body = JSON.parse(route.request().postData() || '{}');
    } catch {
      /* 非 JSON 就当空 */
    }
    manualCalls.push(body);
    const id = body?.models?.[0];
    await new Promise(r => setTimeout(r, 300));
    const rec =
      manualProbe === 'unknown'
        ? { verdict: 'unknown', at: Date.now(), evidence: '超时（CLI 无响应）' }
        : {
            verdict: 'invalid',
            at: Date.now(),
            evidence: `Model "${id}" is not available right now; using "default" instead.`,
          };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ results: { [id]: rec }, probed: 1 }),
    });
  });

  await page3.goto(`${base}/chat/${gSid}`, { waitUntil: 'domcontentloaded' });
  await page3.waitForTimeout(2500);

  const gTrigger = page3.locator('[data-model-trigger]');
  const gTriggerCount = await waitForCount(page3, '[data-model-trigger]');
  ok(gTriggerCount === 1, '[6] 手动模式下也有模型芯片（原来这里没有芯片）', `${gTriggerCount} 个`);
  ok((await gTrigger.innerText()).trim() === '手动指定模型', '[6] 芯片上写「手动指定模型」',
    (await gTrigger.innerText()).trim());

  await gTrigger.click();
  await page3.waitForTimeout(400);
  ok((await page3.locator('[data-model-popup][data-model-popup-manual="1"]').count()) === 1,
    '[6] 浮层是手动模式');
  ok((await page3.locator('[data-model-manual-input]').count()) === 1, '[6] 有输入框');
  ok((await page3.locator('[data-model-row]').count()) === 0, '[6] 没有假列表');
  ok((await page3.locator('[data-model-popup-add]').count()) === 0,
    '[6] 没有「添加模型」（这类 Agent 永远枚举不出东西，刷新也是空）');
  const manualNote = (await page3.locator('[data-model-popup-note]').innerText().catch(() => '')).trim();
  ok(manualNote.length > 0, '[6] 底部有解释文案', manualNote.slice(0, 30));

  const mInput = page3.locator('[data-model-manual-input]');
  await mInput.fill('manual-probe-model');
  await page3.locator('[data-model-manual-confirm]').click();
  await page3.waitForTimeout(700);
  ok(manualCalls.length === 1 &&
     JSON.stringify(manualCalls[0]?.models) === JSON.stringify(['manual-probe-model']),
    '[6] 确认时把填的名字原样送去标定', JSON.stringify(manualCalls[0]?.models));
  const msg1 = (await page3.locator('[data-model-manual-msg]').innerText().catch(() => '')).trim();
  ok(msg1.includes('not available right now'), '[6] CLI 说没这个名字时贴原话', msg1.slice(0, 50));
  ok((await page3.locator('[data-model-manual-force]').count()) === 0,
    '[6] invalid 时不给「仍然使用」（那等于放行一个假控件）');
  const sessionModelAfterInvalid = await page3.evaluate(async () => {
    const r = await fetch('/api/sessions');
    const d = await r.json();
    const cur = (d.sessions ?? []).find(s => s.id === location.pathname.split('/').pop());
    return cur?.model ?? null;
  }).catch(() => 'n/a');
  ok((await gTrigger.innerText()).trim() === '手动指定模型', '[6] invalid 不写进会话',
    `实际=${(await gTrigger.innerText()).trim()} / 会话model=${JSON.stringify(sessionModelAfterInvalid)}`);

  // 第二次：CLI 没给出可判读的回应 → 允许用户自己拍板
  manualProbe = 'unknown';
  await page3.locator('[data-model-manual-confirm]').click();
  await page3.waitForTimeout(700);
  ok((await page3.locator('[data-model-manual-force]').count()) === 1,
    '[6] unknown 时给「仍然使用」（否则 claude 这类本机缺二进制的永远填不进去）');
  const msg2 = (await page3.locator('[data-model-manual-msg]').innerText().catch(() => '')).trim();
  ok(msg2.includes('超时'), '[6] unknown 的提示与 invalid 分开报', msg2.slice(0, 40));
  await page3.locator('[data-model-manual-force]').click();
  await page3.waitForTimeout(500);
  ok((await page3.locator('[data-model-popup]').count()) === 0, '[6] 「仍然使用」后浮层关掉');
  ok((await gTrigger.innerText()).trim() === 'manual-probe-model', '[6] 芯片上写的就是填的名字',
    (await gTrigger.innerText()).trim());

  // 再打开：输入框要带出当前值（否则用户看不到现在用的是哪个）
  await gTrigger.click();
  await page3.waitForTimeout(400);
  ok((await page3.locator('[data-model-manual-input]').inputValue()) === 'manual-probe-model',
    '[6] 再打开时输入框带出当前值');
  ok(page3Errors.length === 0, '[6] 没有未捕获异常', page3Errors.slice(0, 2).join(' | '));

  /* ============= [7] A161 回归：SDK 类 Agent 的平台清单必须**能切** =============
   *
   * 症状（用户报的「workbuddy 不能切换模型了」）：WorkBuddy 改走 SDK 后，
   * `/api/agents/workbuddy/models` 回 `unknown` + 空列表（SDK 不枚举），
   * 而真正的清单来自平台目录 `/api/models`。前端把「它自己没有清单」误当成
   * 「模型不可切换」，于是 26 条能选的模型被渲染成只读清单 —— 点了没反应。
   *
   * 判据必须落在**能不能点**上，不是「列表有没有内容」：
   *   · 每行不许带 `data-model-readonly="1"`（只读行才是那个假控件）；
   *   · 底部必须有「添加模型」（只读时它才消失）；
   *   · 点一行必须真的选中并关掉浮层（只读行点了浮层不动）。
   * 这三条与 [3] 的 zcode 只读断言正好互为反例：同一份前端，两种结论。 */
  console.log('\n[7] WorkBuddy：平台模型清单可切换（A161）');
  const wbCreated = await json(
    await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'workbuddy', title: 'A161 平台清单可切' }),
    })
  );
  const wbSid = wbCreated.session?.id;
  ok(!!wbSid, '[7] 建 workbuddy 会话成功', String(wbSid));

  // 先证明前提成立：Agent 级接口确实是「unknown + 空列表」，
  // 否则下面几条可能只是因为「它有清单」而绿，跟本次修复无关。
  const wbModels = await json(await fetch(`${base}/api/agents/workbuddy/models`));
  ok(wbModels.source === 'unknown' && (wbModels.models ?? []).length === 0,
    '[7] 前提：Agent 级清单是 unknown + 空（修复针对的正是这一格）',
    `${wbModels.source} / ${(wbModels.models ?? []).length} 条`);

  const page4 = await ctx.newPage();
  const page4Errors = [];
  page4.on('pageerror', e => page4Errors.push(e.message));
  /* 注入 configured + 主清单模型：这份夹具下真服务端不给 workbuddy 平台清单
     （a122 修复后闸门里的 SDK 会话指向桩，桩不讲模型清单协议 —— 以前这里
     靠的是 v2 桩注入缺失时真实 CLI 拉回来的 28 条，属历史巧合）。没有数据
     就没有「键盘能否走到自定义组 / 计数角标 >5」的可观测目标。route 只补
     数据，渲染、键盘、选中回显仍然是真的。 */
  const cfgId = 'fixture-wb-custom-model';
  const cfgLabel = 'Fixture WB Custom';
  const fixtureModels = Array.from({ length: 6 }, (_, i) => ({
    id: `fixture-wb-model-${i + 1}`,
    label: `Fixture WB Model ${i + 1}`,
    source: 'WorkBuddy 平台模型 · fixture',
    agentIds: ['workbuddy'],
  }));
  await page4.route('**/api/agents/workbuddy/models', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...wbModels,
        // A161 兜底后的终态形态：agent 级 unknown+空才回落平台目录（catalog、
        // 可切）。mock 塞了模型后「unknown+空」不再成立，必须显式给终态，
        // 否则停在 agent 级只读态（清单渲染了但全行只读、configured 组不渲染）。
        source: 'catalog',
        selectable: true,
        models: fixtureModels,
        configured: [{
          id: cfgId,
          label: cfgLabel,
          source: 'WorkBuddy 桌面端自定义模型 · fixture',
          agentIds: ['workbuddy'],
        }],
      }),
    })
  );
  await page4.goto(`${base}/chat/${wbSid}`, { waitUntil: 'domcontentloaded' });
  await page4.waitForTimeout(2500);

  const wbTrigger = page4.locator('[data-model-trigger]');
  /* 新建的会话页要先挂载输入区，2.5s 固定等待在冷启动时不够（第一版就红在
     这一条，而下面 click() 因为会自动重试反而成功 —— 断言比动作更严格，
     顺序错了就会得到「动作过了、断言没过」的假红）。这里显式等挂载。 */
  /* 90s：WorkBuddy 的芯片要等平台清单（`/api/models` → SDK 建会话）回来。
     冷启动单次实测 13.7s；闸门里前面两个页面各打过一次，且没有单飞去重，
     几次冷启动叠在一起会超过 30s。这里等的是「最终有没有」，不是延迟。 */
  const wbWaitAt = Date.now();
  const wbTriggerCount = await waitForCount(page4, '[data-model-trigger]', 1, 90000);
  ok(wbTriggerCount === 1, '[7] 模型触发器存在',
    `${wbTriggerCount} 个 / ${Date.now() - wbWaitAt}ms`);
  await wbTrigger.click();
  await page4.waitForTimeout(400);

  const wbPopup = page4.locator('[data-model-popup]');
  ok((await wbPopup.count()) === 1, '[7] 浮层打开了');

  const wbRows = page4.locator('[data-model-row]');
  /* 2026-12-02 整链第 105 段假红：上面 90s 等的是「触发器出现」，而触发器的
     模型芯片在平台清单只回来 1 条时就已经挂载了 —— 剩下 29 条还在异步到达。
     紧接 400ms 就数行数，读到的是 1（本轮实际 1+1=2，前提断言红），
     而后面的 tooltip / 键盘断言因为读得更晚反而全绿。
     这里轮询等清单真的铺开（>5 行是下面前提断言自己要求的门槛），
     不是加 sleep：sleep 只是把概率挪小，轮询才钉「最终有没有」。 */
  await page4
    .waitForFunction(() => document.querySelectorAll('[data-model-row]').length > 5, undefined, {
      timeout: 30000,
    })
    .catch(() => {
      /* 超时：让下面的前提断言按实际行数判红，不在这里吞掉失败 */
    });
  const wbRowCount = await wbRows.count();
  ok(wbRowCount >= 1, '[7] 平台清单渲染出来了', `${wbRowCount} 行`);

  /* 标题栏计数角标：口径必须是「浮层里实际能点到的行数」，不是只有主清单。
     旧实现钉 models.length（本机 28），configured 那一行就凭空消失 —— 和键盘
     游标是同一个病根：两处各自算清单，加一组就漏一处。这里同时钉肯定式
     （等于主清单 + configured）和反向式（不等于主清单条数），后者让旧实现
     必然变红；前提断言保证总数 >5 角标才显示，否则后两条是空断言。 */
  const wbCfgCount = await page4.locator('[data-configured-model]').count();
  const wbVisibleTotal = wbRowCount + wbCfgCount;
  const wbCountText = (await page4.locator('[data-model-count]').innerText()).trim();
  ok(wbVisibleTotal > 5, '[7] 前提：可见模型总数 >5（计数角标才会显示）',
    `${wbRowCount}+${wbCfgCount}=${wbVisibleTotal}`);
  ok(Number(wbCountText) === wbVisibleTotal,
    '★ [7] 计数角标 = 主清单 + configured 总数', `${wbCountText} vs ${wbVisibleTotal}`);
  ok(Number(wbCountText) !== wbRowCount,
    '★ [7] 计数角标不是只算主清单（旧实现会红）', `${wbCountText} vs ${wbRowCount}`);

  const wbReadonlyRows = await page4.locator('[data-model-row][data-model-readonly="1"]').count();
  ok(wbReadonlyRows === 0, '★ [7] 没有一行是只读的（只读＝点了没反应的假控件）',
    `${wbReadonlyRows}/${wbRowCount}`);

  ok((await page4.locator('[data-model-popup-add]').count()) === 1,
    '★ [7] 底部有「添加模型」（只读清单才把它换成解释文案）');
  ok((await page4.locator('[data-model-popup-note]').count()) === 0,
    '★ [7] 底部不是「只能读取，不能切换」那句');

  // 点一行：能选的清单点了就该选中并关浮层（只读清单点了浮层不动）
  const wbFirst = wbRows.first();
  const wbBox = await wbFirst.boundingBox();
  if (wbBox) await page4.mouse.click(wbBox.x + wbBox.width / 2, wbBox.y + wbBox.height / 2);
  await page4.waitForTimeout(400);
  ok((await wbPopup.count()) === 0, '★ [7] 点一行后浮层关闭（说明真的选中了）');

  /* ── 键盘导航纳入 configured（本轮修复）──
     判据必须落在「键盘能不能选到」，不是「序列里有没有这一项」：真按
     ArrowDown 走到 configured 行，回车后触发器必须显示那条自定义模型。
     旧实现的游标上限是 models.length-1，同样次数会停在最后一条主清单
     模型上 —— 这条会红，反向探针天然成立。 */
  await wbTrigger.click();
  await page4.waitForTimeout(400);
  ok((await wbPopup.count()) === 1, '[7] 重开浮层（键盘测试）');

  /* Tooltip 文案：否定断言配肯定断言，钉住「不再假称官方接口」，
     同时确认新文案真的说清了来源。读的是可见 tooltip 的真实 DOM 文本，
     不是源码字面量。 */
  await page4.locator('[data-model-popup-info]').hover();
  await page4.waitForTimeout(300);
  const tipText = await page4.evaluate(() => [...document.querySelectorAll('.t-popup.t-tooltip')]
    .filter(el => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return cs.display !== 'none' && cs.visibility !== 'hidden' && +cs.opacity > 0.01 && r.width > 0;
    }).map(el => el.textContent || '').join('\n'));
  ok(!tipText.includes('官方接口'),
    '★ [7] Tooltip 不再声称「各厂商官方接口」', tipText.slice(0, 140));
  ok(tipText.includes('CLI 枚举') && tipText.includes('未验证'),
    '★ [7] Tooltip 如实说明混合来源', tipText.slice(0, 140));

  const cfgRow = page4.locator(`[data-configured-model][data-model-id="${cfgId}"]`);
  ok((await cfgRow.count()) === 1, '[7] configured 组渲染出来了（键盘导航的前提）');

  // 先把游标夹到 0（多按几次 ArrowUp，有 clamp），再按主清单行数走到 configured 首行。
  for (let i = 0; i < wbRowCount + 2; i++) await page4.keyboard.press('ArrowUp');
  for (let i = 0; i < wbRowCount; i++) await page4.keyboard.press('ArrowDown');
  /* 2026-12-01 整链第 105 段假红：这一行带 `transition-colors`，背景色是**渐变**
     过去的（令牌终值 `--tc-fill-hover: rgba(15,17,21,0.04)`）。
     紧接 keypress 就读 computed style，读到的是过渡的第一帧：
       - 运气好 → rgba(15, 17, 21, 0.02)（走了一半）→ 绿
       - 运气差 → rgba(0, 0, 0, 0)（还没开始）→ 红
     也就是说这条断言**一直在读中间帧**，能不能过取决于当时的帧时机。
     改成轮询等它落定（不是加 sleep：sleep 只是把概率挪小，仍有失败窗口，
     而且会让这条无谓多等一个固定时长）。超时后按实际值判红，报错文案不变。 */
  let cfgHighlighted = await cfgRow.evaluate(el => getComputedStyle(el).backgroundColor);
  try {
    await page4.waitForFunction(
      sel => {
        const el = document.querySelector(sel);
        if (!el) return false;
        const bg = getComputedStyle(el).backgroundColor;
        return bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
      },
      `[data-configured-model][data-model-id="${cfgId}"]`,
      { timeout: 3000 }
    );
    cfgHighlighted = await cfgRow.evaluate(el => getComputedStyle(el).backgroundColor);
  } catch {
    // 超时：保持第一次读到的值（= 确实没有游标高亮），下面按实际值判红
  }
  ok(cfgHighlighted !== 'rgba(0, 0, 0, 0)' && cfgHighlighted !== 'transparent',
    '★ [7] 方向键能走到 configured 行（该行有游标高亮）', cfgHighlighted);
  await page4.keyboard.press('Enter');
  await page4.waitForTimeout(400);
  ok((await wbPopup.count()) === 0, '★ [7] 回车 configured 行后浮层关闭');
  const wbTriggerText = await wbTrigger.innerText();
  ok(wbTriggerText.includes(cfgLabel),
    '★ [7] 触发器显示 configured 模型名（键盘真的选中了它）', wbTriggerText);

  ok(page4Errors.length === 0, '[7] 没有未捕获异常', page4Errors.slice(0, 2).join(' | '));
} finally {
  if (browser) await browser.close().catch(() => {});
  killTree(child);
  killTree(fixtureChild);
  // 等两个服务端真退出再结束，避免占着随机端口影响下一段闸门
  const dead = Date.now() + 8000;
  while ((child.exitCode == null || fixtureChild.exitCode == null) && Date.now() < dead) {
    await new Promise(r => setTimeout(r, 100));
  }
}

console.log(`\n=== ${pass}/${pass + fail} 通过 ===`);
if (fail) {
  console.log('✗ 失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
