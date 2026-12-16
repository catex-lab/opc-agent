/**
 * A105「装好了却显示未安装」的探测链路修复验证。
 *
 * 背景（2026-10-24 本机实测）：
 *   - trae：应用找 `traecli`，国内版装出来的命令是 `trae-cn`（在 PATH 里），
 *     且它的垫片是「Electron 以 node 模式跑 cli.js」，三种既有垫片解析都覆盖不到
 *   - zcode：引擎是 `zcode.cjs`（无任何可执行扩展名），且按官方设计不进 PATH，
 *     安装目录由用户自选，没有任何环境变量记录
 * 修复前两者都报 `not-installed`；修复后应为 `ready`。
 *
 * 断言分三组：
 *   [1] findExecutable 的 extraExts / 数组候选（自造夹具目录，纯函数）
 *   [2] resolveLaunchTarget 对 .cjs 的启动目标（纯函数）
 *   [3] resolveElectronNodeShim 对**真实** trae-cn.cmd 的解析 + runCapture 实跑
 *       （没有 ELECTRON_RUN_AS_NODE=1 它会以 GUI 模式启动然后假超时，必须真跑）
 *   [4] shortcutInstallRoot 从开始菜单 ZCode.lnk 反推安装根
 *   [5] definitions 契约（bin 数组 / binExts / engineCandidates / shortcutNames）
 *   [6] 真探测：trae 与 zcode 的 availability 必须是 ready
 *
 * **ZCode 未安装分支**（本机 2026-11-03 实测：快捷方式指向
 * 安装目录下的 ZCode.exe，该文件已删除、PATH 也无 `zcode`）：
 *   安装态断言（引擎存在 / 探测为 ready / 真实版本号）打印固定格式的
 *   `ZCode 未安装：<原因>，跳过 N 条安装态断言（非断言）` 并显式跳过，退出码仍 0；
 *   但「未安装时 shortcutInstallRoot 必须为 null」「探测必须返回 not-installed」
 *   这两条**保留并加强** —— 环境缺失时探测正确性仍要守住。
 *   已安装分支恢复原 33 条断言，一条不少。
 *
 * 运行：npx tsx scripts/verify-a105.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  findExecutable,
  resolveLaunchTarget,
  resolveAnyLaunchTarget,
  resolveElectronNodeShim,
  runCapture,
  shortcutInstallRoot,
} from '../server/agents/probe.ts';
import { AGENT_DEFS } from '../server/agents/definitions.ts';
import { exitGate } from './lib/gate-result.mjs';

let pass = 0;
let fail = 0;
const failures = [];
let skipped = 0;
const skipList = [];

function check(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ✗ ${name}${detail ? ` —— ${detail}` : ''}`);
  }
}

/**
 * 显式跳过（非断言）：只用于「ZCode 未安装」时那些必须有安装才能验证的条目。
 * 必须打印出来 —— 不许静默跳过，也不许把跳过算成通过。
 */
function skipCheck(name, reason) {
  skipped++;
  skipList.push(name);
  console.log(`  ⊘ ${name} —— 跳过（${reason}，非断言）`);
}

/**
 * 冷启动抖动只认「产品侧明确的版本探测超时降级」这一种状态。
 *
 * 整条 verify:ui 跑到这一段时，前面 46 段刚起过大量 Electron / Playwright
 * 子进程，磁盘与 CPU 都在忙；zcode 的 node 引擎 `--version` 偶发超过产品侧
 * `PROBE_VERSION_TIMEOUT_MS`(3s) 的快失败阈值，产品如实降级为 `unknown`
 * （见 server/agents/adapters/cli.ts probe()），这不是代码回归。
 * 其他任何状态都不许重探 —— 否则重探就成了把真回归洗成绿的通道。
 */
function isVersionTimeoutUnknown(status) {
  return (
    status?.availability === 'unknown' &&
    /版本探测超过\s*\d+\s*秒未返回/.test(status?.message ?? '')
  );
}

/** 文件存在（不猜、不递归） */
function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

// 真实安装路径不写死进仓库：优先环境变量 A105_TRAE_CMD，
// 其次从 PATH 解析（trae-cn 装好后就在 PATH 里）。都没有时置空，[3] 组按失败报出。
const TRAE_CMD =
  process.env.A105_TRAE_CMD || findExecutable('trae-cn', [], ['.cmd']) || '';

// ---------- [1] findExecutable：extraExts + 数组候选 ----------
console.log('\n[1] findExecutable 扩展名与候选数组');
{
  const dir = mkdtempSync(path.join(tmpdir(), 'a105-'));
  try {
    // 只有 .cjs，没有任何可执行扩展名
    writeFileSync(path.join(dir, 'foo.cjs'), '// engine\n');
    writeFileSync(path.join(dir, 'bar.cjs'), '// engine\n');

    check('不带 extraExts 找不到 .cjs（旧行为，回归保护）', findExecutable('foo', [dir]) === null);
    check('带 [".cjs"] 能找到', findExecutable('foo', [dir], ['.cjs'])?.endsWith('foo.cjs') === true);

    // 数组候选：按顺序找第一个命中的
    check(
      '数组候选跳过不存在的、命中后面的',
      findExecutable(['nope', 'foo'], [dir], ['.cjs'])?.endsWith('foo.cjs') === true
    );
    check(
      '数组候选保持声明顺序（foo 在 bar 前）',
      findExecutable(['foo', 'bar'], [dir], ['.cjs'])?.endsWith('foo.cjs') === true
    );
    check(
      '数组候选全不中返回 null',
      findExecutable(['nope', 'nada'], [dir], ['.cjs']) === null
    );

    // 候选数组顺序敏感：bar 在前就命中 bar
    check(
      '数组顺序敏感（bar 在前时命中 bar）',
      findExecutable(['bar', 'foo'], [dir], ['.cjs'])?.endsWith('bar.cjs') === true
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- [2] resolveLaunchTarget 对 .cjs ----------
console.log('\n[2] .cjs 引擎的启动目标');
{
  const dir = mkdtempSync(path.join(tmpdir(), 'a105-'));
  try {
    const engine = path.join(dir, 'zcode.cjs');
    writeFileSync(engine, '// engine\n');
    const t = resolveLaunchTarget(engine);
    check('command 不是 .cjs 本身（不会被当可执行文件 spawn）', t.command !== engine);
    check('prefixArgs 指向引擎文件', t.prefixArgs[0] === engine);
    check('command 是 node 解释器', /node(\.exe)?$/i.test(t.command));
    check('displayPath 保留原始路径（供展示）', t.displayPath === engine);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- [3] Electron-node 垫片解析 + 实跑 ----------
console.log('\n[3] trae-cn.cmd 的 Electron-node 垫片解析');
{
  const t = TRAE_CMD ? resolveElectronNodeShim(TRAE_CMD) : null;
  check('解析成功（旧代码三种解析都覆盖不到它）', t !== null);
  if (t) {
    check('command 是 Trae CN.exe（Electron 主程序）', t.command.endsWith('Trae CN.exe'), t.command);
    check('prefixArgs 指向 cli.js', /cli\.js$/.test(t.prefixArgs[0] ?? ''), t.prefixArgs[0]);
    check(
      'env 带上 ELECTRON_RUN_AS_NODE=1（少了它会起 GUI、stdout 永远不出东西）',
      t.env?.ELECTRON_RUN_AS_NODE === '1'
    );
    check('exe 与 js 都真实存在', isFile(t.command) && isFile(t.prefixArgs[0] ?? ''));

    // 统一入口也要认它
    const any = resolveAnyLaunchTarget(TRAE_CMD);
    check('resolveAnyLaunchTarget 同样解析为 node 模式', any.env?.ELECTRON_RUN_AS_NODE === '1');

    // 实跑：判据只认「真的吐出了语义化版本号」—— 这一条才证明 env 注入生效
    // （没有 ELECTRON_RUN_AS_NODE=1 时 Electron 会起 GUI，stdout 一个字节都不出）。
    //
    // 退出码**不作为判据**：Trae CN 是 IDE 二进制，node 模式下打完版本后常走
    // `ProcessMonitor` / `Lifecycle#kill()` 收尾并以非 0 退出（2026-12-16 实测：
    // 有时 code=0 但只打生命周期日志、有时打了 1.107.1 却 code≠0）。那是 IDE
    // 自身的收尾行为，与我们的 env 注入无关；把它当断言只会得到一条看天吃饭的红。
    // 因此重试到 3 次，只要有一次拿到版本号就判过。
    let res = await runCapture(any, ['--version'], { timeoutMs: 20000 });
    let out = `${res.stdout}\n${res.stderr}`;
    for (let i = 0; i < 2 && !/\d+\.\d+\.\d+/.test(out); i++) {
      res = await runCapture(any, ['--version'], { timeoutMs: 20000 });
      out = `${res.stdout}\n${res.stderr}`;
    }
    console.log(`    退出码=${res.code}（仅记录，不作判据）`);
    check('实跑吐出真实版本号（证明 ELECTRON_RUN_AS_NODE 生效）', /\d+\.\d+\.\d+/.test(out), out.trim().slice(0, 120));
  }

  // 反证：一个不含 ELECTRON_RUN_AS_NODE 的普通 .cmd 不该被误判
  const dir = mkdtempSync(path.join(tmpdir(), 'a105-'));
  try {
    const plain = path.join(dir, 'plain.cmd');
    writeFileSync(plain, '@echo off\r\n"%~dp0..\\node.exe" "%~dp0index.js" %*\r\n');
    check('普通 npm 形态 .cmd 返回 null（不误判）', resolveElectronNodeShim(plain) === null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- [4] 快捷方式反推安装根 ----------
console.log('\n[4] ZCode.lnk 反推安装根');
const zcodeDef = AGENT_DEFS.find(d => d.descriptor.id === 'zcode');
const zcodeRoot = shortcutInstallRoot('ZCode.lnk');
const zcodePathHit = findExecutable(
  zcodeDef?.cli?.bin ?? 'zcode',
  [],
  zcodeDef?.cli?.binExts
);
/**
 * 安装判定用两个**实际可观测**的信号：
 *   - 开始菜单快捷方式能反推出安装根（= 快捷方式存在且目标可执行文件还在）；
 *   - 或者 PATH 里真的能搜到 zcode 命令。
 * 只要有一个成立就按「已安装」跑全套断言；两个都没有才是未安装。
 */
const zcodeInstalled = zcodeRoot !== null || zcodePathHit !== null;
const ZCODE_INSTALL_CHECKS = [
  '[4] 安装根下存在引擎 resources/glm/zcode.cjs',
  '[6] zcode 探测为 ready（修复前是 not-installed）',
  '[6] zcode 拿到真实版本号',
];
if (zcodeInstalled) {
  check('找到安装根', typeof zcodeRoot === 'string' && zcodeRoot.length > 0, String(zcodeRoot));
  if (zcodeRoot) {
    const engine = path.join(zcodeRoot, 'resources', 'glm', 'zcode.cjs');
    check('安装根下存在引擎 resources/glm/zcode.cjs', isFile(engine), engine);
  } else {
    // PATH 能搜到、但快捷方式反推不到安装根：引擎位置无从验证，显式跳过。
    skipCheck(ZCODE_INSTALL_CHECKS[0], 'PATH 有 zcode，但快捷方式反推不到安装根');
  }
} else {
  // 未安装不等于「不测」：探测函数在环境缺失时的正确性必须守住。
  check(
    '未安装时 shortcutInstallRoot 必须为 null（目标不存在就不猜安装根）',
    zcodeRoot === null,
    `root=${String(zcodeRoot)} / pathHit=${String(zcodePathHit)}`
  );
}
check('不存在的快捷方式返回 null（不猜）', shortcutInstallRoot('definitely-not-installed-xyz.lnk') === null);

if (!zcodeInstalled) {
  const missing = [
    zcodeRoot === null ? '开始菜单 ZCode.lnk 反推不到安装根（快捷方式缺失或目标已删除）' : '',
    zcodePathHit === null ? 'PATH 中未找到命令 zcode' : '',
  ].filter(Boolean).join('；');
  console.log(`ZCode 未安装：${missing}，跳过 ${ZCODE_INSTALL_CHECKS.length} 条安装态断言（非断言）`);
  // 引擎位置依赖安装根，未安装时无从验证 —— 显式跳过，不许静默省略。
  skipCheck(ZCODE_INSTALL_CHECKS[0], 'ZCode 未安装');
}

// ---------- [5] definitions 契约 ----------
console.log('\n[5] definitions 契约');
{
  const trae = AGENT_DEFS.find(d => d.descriptor.id === 'trae');
  const zcode = AGENT_DEFS.find(d => d.descriptor.id === 'zcode');

  check('trae 的 bin 是数组', Array.isArray(trae?.cli?.bin));
  // A119 推翻 A105 的这条期望：`bin/trae-cn.cmd` 是 VS Code 官方垫片
  // （跑 resources/app/out/cli.js，是 IDE 的 `code` 命令，没有 exec），
  // 把它当 CLI 会把 `exec --json` 当文件夹、拉起 IDE 窗口并挂到超时。
  // 所以 bin 只认 `traecli`，本机没装就如实报未安装。
  check(
    "trae 的 bin 只认 'traecli'（不再把 IDE 垫片 trae-cn 当 CLI）",
    Array.isArray(trae?.cli?.bin) && trae.cli.bin.length === 1 && trae.cli.bin[0] === 'traecli',
    JSON.stringify(trae?.cli?.bin)
  );

  check("zcode 的 binExts 含 '.cjs'（引擎无可执行扩展名）", zcode?.cli?.binExts?.includes('.cjs') === true);
  check(
    "zcode 的 engineCandidates 含 '{root}' 占位（安装目录自选，不写死盘符）",
    zcode?.engineCandidates?.some(c => c.includes('{root}')) === true
  );
  check(
    "zcode 声明了 shortcutNames（从快捷方式反推安装根）",
    zcode?.shortcutNames?.includes('ZCode.lnk') === true
  );
  check(
    'zcode 的 authFiles 仍是凭据判据（登录态在 ~/.zcode/cli/config.json）',
    zcode?.authFiles?.includes('.zcode/cli/config.json') === true
  );
}

// ---------- [6] 真探测 ----------
console.log('\n[6] 真探测（起子进程，几秒内完成）');
{
  // 反向探针：冷启动重探闸门不许把真失败态洗成绿。三条一起守住「只认超时」。
  check(
    '重探闸门只认超时降级：not-installed 不放行',
    !isVersionTimeoutUnknown({ availability: 'not-installed', message: '找不到可执行文件' })
  );
  check(
    '重探闸门只认超时降级：同为 unknown 但别的原因也不放行',
    !isVersionTimeoutUnknown({ availability: 'unknown', message: '后端不可达' })
  );
  check(
    '重探闸门正向：产品侧超时文案能被识别',
    isVersionTimeoutUnknown({ availability: 'unknown', message: '命令版本探测超过 3 秒未返回，状态未知。' })
  );
}

{
  // 探测只读 PATH / 文件系统，不写库；仍按约定把数据目录指向临时位置，
  // 避免任何情况下碰真实 data/chat.db
  const dataDir = mkdtempSync(path.join(tmpdir(), 'a105-data-'));
  mkdirSync(dataDir, { recursive: true });
  process.env.OPC_DATA_DIR = dataDir;
  const { registry: reg } = await import('../server/agents/registry.ts');

  // A150：Trae 已**暂时下架**（用户 2026-10-29 决定），注册表不再实例化它。
  // 这两条不是删掉、而是换成肯定式断言：下架机制必须真的生效 —— 否则
  // 「下架」只是界面上看不见，接口还活着，哪天深链一进来又冒出来。
  // 同时盯住另一半：**定义本身必须还在**，否则历史数据里的 agentId 解析不出名字，
  // 而且恢复时要重写那 100 行按官方文档写的（从未实测过的）事件映射。
  const trae = await reg.probeOne('trae', true);
  check(
    'trae 已下架：probeOne 返回 undefined（不进名册、不参与 probeAll）',
    trae === undefined,
    String(trae)
  );
  check(
    'trae 已下架：get() 也拿不到（这正是详情接口 404 的来源）',
    reg.get('trae') === undefined,
    String(reg.get('trae'))
  );
  check(
    'trae 已下架：名册里查不到它',
    !reg.list().some(a => a.id === 'trae'),
    reg.list().map(a => a.id).join(',')
  );
  check(
    'trae 定义仍在 AGENT_DEFS 里（恢复 = 从 RETIRED_AGENT_IDS 删一个 id）',
    AGENT_DEFS.some(d => d.descriptor.id === 'trae')
  );

  let zcode = await reg.probeOne('zcode', true);
  /* 整链跑到这一段时，前面几十段浏览器 / Electron 子进程还在收尾，磁盘与
     CPU 都很忙；zcode 的 Node 引擎 `--version` 冷启动偶发超过产品侧 3s
     快失败阈值。预热一次仍可能撞上同一波负载，所以最多再重探两次；只认
     「产品明确回报的版本探测超时」，not-installed / 其他 unknown 一律不重探。
     断言仍是下面两条，一条不减；status 由真探测产生，不伪造。 */
  for (let attempt = 0; zcodeInstalled && isVersionTimeoutUnknown(zcode?.status) && attempt < 2; attempt++) {
    if (zcode?.status.binaryPath) {
      const warmTarget = resolveAnyLaunchTarget(zcode.status.binaryPath);
      if (!warmTarget.problem) await runCapture(warmTarget, ['--version'], { timeoutMs: 20000 });
    }
    console.log(
      `  … zcode 版本探测冷启动超过 3s：预热后按原阈值重探（第 ${attempt + 1}/2 次，断言不减）`
    );
    zcode = await reg.probeOne('zcode', true);
  }
  if (zcodeInstalled) {
    check('zcode 探测为 ready（修复前是 not-installed）', zcode?.status.availability === 'ready', zcode?.status.message);
    check('zcode 拿到真实版本号', /\d+\.\d+/.test(zcode?.status.version ?? ''), zcode?.status.version);
  } else {
    // 未安装时仍要守「探测不猜」：必须如实返回 not-installed，不许委婉成 ready。
    check(
      '未安装时 zcode 探测必须返回 not-installed（不猜成 ready）',
      zcode?.status.availability === 'not-installed',
      `${zcode?.status.availability} / ${zcode?.status.message}`
    );
    for (const name of ZCODE_INSTALL_CHECKS.slice(1)) {
      skipCheck(name, 'ZCode 未安装');
    }
    // 自检：跳过清单必须是**实际检测结果**推出来的那份，且条数一致。
    check(
      '跳过清单与实际检测结果一致（' + ZCODE_INSTALL_CHECKS.length + ' 条安装态断言）',
      skipList.length === ZCODE_INSTALL_CHECKS.length &&
        skipList.every((n, i) => n === ZCODE_INSTALL_CHECKS[i]),
      skipList.join(' / ')
    );
  }

  reg.disposeAll();
  // Windows 上 sqlite 连接仍持着 chat.db，强删会 EBUSY（node-safe-delete-shim
  // 还会把它转成一次超时回收站操作）。临时目录交给系统清理，不值得为它赌 30 秒。
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* 删不掉就留下，%TEMP% 自己会收 */
  }
}

// ---------- 汇总 ----------
// 3.6：显式跳过不再默认算通过。环境缺 ZCode 时安装态断言确实无法验证，
// 但「没验证」不等于「通过了」—— 默认把跳过计入失败；确认接受该环境限制
// 时显式设 A105_ALLOW_SKIP=1，此时状态为 skip（仍不算 pass）。
const allowSkip = process.env.A105_ALLOW_SKIP === '1';
const effectiveFail = fail + (!allowSkip && skipped > 0 ? skipped : 0);
console.log(
  `\nA105 结果：${pass}/${pass + fail}` +
    (skipped ? `，显式跳过 ${skipped} 条（非断言）：${skipList.join('；')}` : '') +
    (fail ? `，失败项：${failures.join('；')}` : '') +
    (!allowSkip && skipped > 0 ? '；跳过默认计失败（确需跳过请设 A105_ALLOW_SKIP=1）' : '')
);
exitGate({ pass, fail: effectiveFail, skip: skipped });
