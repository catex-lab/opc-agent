/**
 * A153：Agent 详情页就地凭据配置（不再弹去设置页）。
 *
 * 守的是四件事：
 *   1. key 类 Agent 的详情页**就地**展开凭据编辑器，不再有「填写 API Key」
 *      跳转按钮（之前那个按钮把人扔到设置页的外观区，是个 bug）。
 *   2. 编辑器的完整闭环：填 Key → 保存 → 显示掩码 + 「检测连通性」「获取模型」
 *      按钮出现 → 点连通性出真实状态 → 点获取模型出清单。
 *   3. 「检测连通性」「获取模型」**只在已配置后**出现 —— 没 Key 时不让点。
 *   4. 设置页跳转 bug 已修：带 `section=login` 时落到登录配置区，且定位到
 *      目标 Agent 的凭据行（不再静默落在外观页）。
 *
 * 用临时 OPC_DATA_DIR，不碰真实凭据。保存用假 Key（探测必然返回 needs-auth，
 * 但「保存」本身只写盘，与 Key 是否有效无关 —— 这条正好验「保存不校验有效性」）。
 *
 * 运行：node scripts/verify-a153-credential-inline.mjs（需先 npm run build）
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const TMP = path.join(ROOT, '.tmp', `a153-cred-${Date.now()}`);
const DATA = path.join(TMP, 'data');
const SHOTS = path.join(ROOT, '.tmp', 'a153-credential-inline');
import { resolveChromePath } from './lib/chrome.mjs';
const CHROME = resolveChromePath();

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

async function waitReady(base, child, timeoutMs = 90000) {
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

let browser;
try {
  fs.mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch({ executablePath: CHROME, headless: true });

  const openDetail = async agentId => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));

    /* WorkBuddy 是唯一保留应用内凭据的条目，但它是 SDK 型：真实 POST 会顺带
       跑一次 SDK 探测，不适合放在这条 UI 闸门里等。这里只夹具化「保存后的
       回读 / 探测 / 模型」三段，保存落盘与环境变量注入由 verify:credentials 钉。 */
    let savedKey = false;
    await page.route(u => u.pathname === '/api/agent-credentials', async route => {
      const method = route.request().method();
      if (method === 'POST') {
        savedKey = true;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            credential: {
              agentId,
              name: agentId === 'workbuddy' ? 'WorkBuddy' : agentId,
              keyEnv: 'CODEBUDDY_API_KEY',
              keyEnvs: ['CODEBUDDY_API_KEY'],
              configured: true,
              masked: 'cb-tes****456',
              fromEnv: false,
              baseUrl: '',
              hint: 'fixture',
            },
            agent: { id: agentId, status: { availability: 'needs-auth' } },
          }),
        });
        return;
      }
      if (savedKey) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            credentials: [
              {
                agentId,
                name: agentId === 'workbuddy' ? 'WorkBuddy' : agentId,
                keyEnv: 'CODEBUDDY_API_KEY',
                keyEnvs: ['CODEBUDDY_API_KEY'],
                configured: true,
                masked: 'cb-tes****456',
                fromEnv: false,
                baseUrl: '',
                hint: 'fixture',
              },
            ],
          }),
        });
        return;
      }
      await route.continue();
    });
    await page.route(
      u => u.pathname === `/api/agents/${agentId}` && u.searchParams.get('probe') === '1',
      async route => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            agent: { id: agentId, status: { availability: 'needs-auth', message: 'fixture: key rejected' } },
          }),
        });
      }
    );
    await page.route(u => u.pathname === `/api/agents/${agentId}/models`, async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ models: [], note: 'fixture: no models' }),
      });
    });

    await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
    const goContacts = page.getByRole('button', { name: '打开通讯录' });
    if (await goContacts.count()) await goContacts.click();
    // 环境解耦（2026-12-23）：本机安全中心的程序黑名单会拦掉探测用的
    // reg.exe / sc.exe 子进程，启动探测轮次永远不落定，未出结果的行一直
    // 渲染成骨架行（data-agent-row 不出现）。探测不是本闸门的被测对象 ——
    // 进度条存在就点「取消」，骨架让位给真实行，后续断言不受探测状态影响。
    const cancelProbe = page.locator('[data-contacts-probe-cancel]');
    if (await cancelProbe.count()) {
      await cancelProbe.first().click();
    }
    await page.waitForSelector(`[data-agent-row="${agentId}"]`, { timeout: 60000 });
    await page.locator(`[data-agent-row="${agentId}"]`).click();
    await page.waitForSelector('[data-agent-detail-page]', { timeout: 20000 });
    await page.waitForSelector('[data-agent-credential-inline]', { timeout: 15000 });
    return { ctx, page, errors };
  };

  // ============= [2] 详情页就地编辑器 =============
  console.log('\n[2] 详情页：WorkBuddy 就地凭据编辑器');
  const d = await openDetail('workbuddy');

  ok(
    (await d.page.locator('[data-agent-credential-inline]').count()) === 1,
    '[2] 详情页就地展开凭据编辑器'
  );
  ok(
    (await d.page.locator('[data-agent-install] [data-install-open-settings]').count()) === 0,
    '[2] 不再有「填写 API Key」跳转按钮'
  );
  // 外层 [data-agent-credential-inline] 出现 ≠ 输入框已挂载：编辑器首帧走的是
  // 「加载中」占位分支（AgentCredentialEditor 的 loading），Input 要等 /account
  // 回来才有。2026-11-11 整条 verify:ui 跑到第 90 段时，瞬时 count() 正好撞上
  // 这个窗口取到 0，单跑却 14/14 绿 —— 是断言早于挂载，不是产品回归。
  // 修法：先等编辑器本体 + 输入框挂载（超时显式判红），再钉死「恰好 1 个」。
  const keyInput = d.page.locator('[data-credential-key="workbuddy"]');
  let editorReady = true;
  try {
    await d.page.waitForSelector('[data-credential-editor="workbuddy"]', { timeout: 15000 });
    await keyInput.first().waitFor({ state: 'attached', timeout: 15000 });
  } catch {
    editorReady = false;
  }
  ok(editorReady, '[2] 凭据编辑器完成加载（不是停在「加载中」占位）');
  ok((await keyInput.count()) === 1, '[2] 有 API Key 输入框');
  // 未配置时：连通性 / 获取模型按钮不应出现
  const actionBtnsBefore = await d.page
    .locator('[data-agent-credential-inline] button')
    .allInnerTexts();
  // 否定式断言的前提：面板真的渲染出按钮了。停在 loading 占位时按钮列表为空，
  // 「没有检测连通性」会假绿 —— 必须配肯定式自证。
  ok(
    actionBtnsBefore.some(t => t.includes('保存')),
    '[2] 未配置时保存按钮在（否定式断言的前提：面板真渲染了）',
    actionBtnsBefore.join('|')
  );
  // 2026-11-26 用户要求：保存按钮贴在输入框右侧，不再独占一行。
  // 量真实几何而不是看 DOM 顺序 —— 换行/错位用 innerText 看不出来。
  const saveLayout = await d.page.evaluate(() => {
    const input = document.querySelector('[data-credential-key="workbuddy"]');
    const save = document.querySelector('[data-credential-save="workbuddy"]');
    if (!input || !save) return null;
    const a = input.getBoundingClientRect();
    const b = save.getBoundingClientRect();
    // 内层容器才是真正的留白边界；外层 [data-agent-credential-inline]
    // 带 1px border-t，量它会把边框算进去。
    const box = document.querySelector('[data-agent-credential-inline] > div');
    const c = box?.getBoundingClientRect();
    // 顶边留白必须量「容器的第一个子元素」，量 input 会把状态行 + label
    // 的高度一起算进去 —— 那样即使 py-3 被删也会假绿。
    const first = document.querySelector('[data-credential-editor="workbuddy"] > div');
    const f = first?.getBoundingClientRect();
    return {
      inputRight: Math.round(a.right),
      saveLeft: Math.round(b.left),
      inputMid: Math.round((a.top + a.bottom) / 2),
      saveMid: Math.round((b.top + b.bottom) / 2),
      saveHeight: Math.round(b.height),
      padTop: c && f ? Math.round(f.top - c.top) : null,
      padBottom: c ? Math.round(c.bottom - a.bottom) : null,
      padLeft: c ? Math.round(a.left - c.left) : null,
      padRight: c ? Math.round(c.right - b.right) : null,
    };
  });
  ok(!!saveLayout, '[2] 保存按钮有稳定锚点 data-credential-save');
  ok(
    !!saveLayout && saveLayout.saveLeft >= saveLayout.inputRight - 1,
    '[2] 保存按钮在输入框右侧',
    JSON.stringify(saveLayout),
  );
  ok(
    !!saveLayout && Math.abs(saveLayout.inputMid - saveLayout.saveMid) <= 4,
    '[2] 保存按钮与输入框垂直居中对齐',
    JSON.stringify(saveLayout),
  );
  ok(
    !!saveLayout && saveLayout.saveHeight === 32,
    '[2] 保存按钮走 32px 设计档（--tc-btn-height）',
    JSON.stringify(saveLayout),
  );
  // 2026-11-27 用户反馈「内容挤到边框」：此前凭据区只套 ROW_X（px-4），
  // 少了 ROW_Y（py-3），输入框/按钮上下边缘贴住容器边。量真实几何，
  // 上下各钉 >=10px，防止再退回去。
  ok(
    !!saveLayout && saveLayout.padTop !== null && saveLayout.padTop >= 10,
    '[2] API Key 行上方留白 >=10px（不贴边框）',
    JSON.stringify(saveLayout),
  );
  ok(
    !!saveLayout && saveLayout.padBottom !== null && saveLayout.padBottom >= 10,
    '[2] API Key 行下方留白 >=10px（不贴边框）',
    JSON.stringify(saveLayout),
  );
  ok(
    !!saveLayout && saveLayout.padLeft !== null && saveLayout.padLeft >= 12
      && saveLayout.padRight !== null && saveLayout.padRight >= 12,
    '[2] API Key 行左右留白 >=12px（px-4）',
    JSON.stringify(saveLayout),
  );
  ok(
    !actionBtnsBefore.some(t => t.includes('检测连通性') || t.includes('获取模型')),
    '[2] 未配置时不出现「检测连通性 / 获取模型」按钮',
    actionBtnsBefore.join('|')
  );

  // 填假 Key 并保存（TDesign Input 的真实 input 在 wrapper 内层）
  await d.page.locator('[data-credential-key="workbuddy"] input').fill('cb-test-key-123456');
  await d.page.getByRole('button', { name: '保存' }).click();
  // 保存成功 → 状态变成已配置，掩码出现
  await d.page.waitForSelector('[data-credential-editor="workbuddy"] .t-tag--success', { timeout: 10000 });
  ok(
    /已配置|\*\*\*\*/.test(await d.page.locator('[data-credential-editor="workbuddy"]').innerText()),
    '[2] 保存后显示已配置 + 掩码'
  );

  // 保存后连通性 / 获取模型按钮出现
  await d.page.getByRole('button', { name: '检测连通性' }).waitFor({ timeout: 5000 });
  ok(
    (await d.page.getByRole('button', { name: '检测连通性' }).count()) === 1,
    '[2] 已配置后出现「检测连通性」'
  );
  ok(
    (await d.page.getByRole('button', { name: '获取模型' }).count()) === 1,
    '[2] 已配置后出现「获取模型」'
  );

  // 点连通性 —— 假 Key，探测应返回 needs-auth（非 ready），但结果块必须出现
  await d.page.getByRole('button', { name: '检测连通性' }).click();
  await d.page.waitForSelector('[data-connectivity-result]', { timeout: 15000 });
  const connText = await d.page.locator('[data-connectivity-result]').innerText();
  ok(
    connText.trim().length > 0,
    '[2] 连通性结果块出现',
    connText.slice(0, 40)
  );

  // 点获取模型 —— 必有结果区（有清单列清单，没有给说明）
  await d.page.getByRole('button', { name: '获取模型' }).click();
  await d.page.waitForSelector('[data-models-result]', { timeout: 15000 });
  ok(
    (await d.page.locator('[data-models-result]').count()) === 1,
    '[2] 获取模型后出现结果区'
  );

  await d.page.locator('[data-agent-credential-inline]').screenshot({ path: path.join(SHOTS, 'workbuddy-editor-after-save.png') });
  ok(d.errors.length === 0, '[2] 详情页无控制台错误', d.errors.slice(0, 2).join(' | '));
  await d.ctx.close();

  // ============= [3] 设置页跳转 bug 修复 =============
  console.log('\n[3] 设置页：?section=login 落到登录配置并定位行');
  const ctx3 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p3 = await ctx3.newPage();
  const errors3 = [];
  p3.on('pageerror', e => errors3.push(e.message));
  // 方案 B：登录配置并入「模型与连接」，深链 ?section=login 落到其「登录配置」分段；
  // 导航 data-settings-section 只剩 connection，等待的是内层面板。
  await p3.goto(`${base}/settings?section=login&agent=workbuddy`, { waitUntil: 'domcontentloaded' });
  await p3.waitForSelector('[data-settings-panel="login"]', { timeout: 10000 });
  // 分区切换与凭据行渲染都是异步的：waitForSelector 命中的是导航按钮，
  // 行本身可能晚一帧出现。先等行可见再断言，避免把中间态判成走错分区。
  await p3
    .waitForSelector('[data-credential-row="workbuddy"]', { state: 'visible', timeout: 10000 })
    .catch(() => {});
  // 登录配置区的凭据行只在 section==='login' 时渲染 —— 行可见就证明
  // 落到了正确分区（之前的 bug 是落在外观页，行根本不渲染）。
  const rowVisible = await p3.locator('[data-credential-row="workbuddy"]').isVisible();
  ok(rowVisible, '[3] ?section=login 落到登录配置区（凭据行可见）');
  // 凭据行存在且可见（不再静默失败）
  const rowCount = await p3.locator('[data-credential-row="workbuddy"]').count();
  ok(rowCount === 1, '[3] 目标 Agent 的凭据行存在', `count=${rowCount}`);
  await p3.screenshot({ path: path.join(SHOTS, 'settings-login-jump.png') });
  ok(errors3.length === 0, '[3] 设置页无控制台错误', errors3.slice(0, 2).join(' | '));
  await ctx3.close();

  console.log(`\n  截图：${SHOTS}`);
} finally {
  await browser?.close();
  killTree(child);
}

console.log(`\n=== A153 就地凭据配置：${pass}/${pass + fail} 通过 ===`);
if (fail) {
  console.log(`失败项：\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
