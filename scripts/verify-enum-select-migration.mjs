/**
 * F 段：简单枚举下拉迁移到 EnumSelect 的等价性闸门（第一批：权限规则 decision）。
 *
 * ## 这批守什么
 *
 * `PermissionRulesPanel` 的「裁决」下拉原来用 TDesign `<Select>`，浮层由组件库绘制、
 * 锚点 `.t-select` / `.t-select-option`。F 段把它迁到 `EnumSelect`（全局唯一自绘下拉），
 * 外观与其余已迁下拉一致，并保留外层 `data-permission-field="decision"` 锚点。
 *
 * 断言打到最外层可观测量，而不是「源码里有没有 EnumSelect」：
 *   1. 触发器是 `role=combobox`（EnumSelect 的 WAI-ARIA 形态），不再是 `.t-select`；
 *   2. 打开后两项都在、选中项带 aria-selected，用真实鼠标坐标点「允许」；
 *   3. 点完真的 PUT 了 decision=allow（不是只改了前端 state）；
 *   4. 选项数与文案来自 i18n，闸门按中英两档各跑一遍（文案不许写死）。
 *
 * 反向探针 `--probe=legacy`：运行时把 EnumSelect 的 DOM 形态「退回」成 TDesign
 * Select（去掉 role=combobox、加回 .t-select 类），形态断言必须变红。
 *
 * 运行：node scripts/verify-enum-select-migration.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
import { resolveChromePath } from './lib/chrome.mjs';
const CHROME = resolveChromePath();
const PROBE = process.argv.includes('--probe=legacy');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
};
const failures = [];
let total = 0;
function ok(cond, label, detail) {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}
// 1.3 顶栏收纳：执行方式入口在「···」菜单里，闸门先开菜单再按原锚点点击。
const openOverflow = async page => {
  const menu = page.locator('[data-chat-overflow-menu]');
  if (await menu.count() && await menu.isVisible()) return;
  const box = await page.locator('[data-chat-overflow-button]').boundingBox();
  if (!box) throw new Error('找不到「···」溢出按钮');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForSelector('[data-chat-overflow-menu]', { state: 'visible', timeout: 5000 });
};

/**
 * 给「迁移前的 .t-select / 迁移后的 .opc-select」打一个闸门临时锚点。
 * 这样测试先行阶段不依赖产品源码的新 data 属性：同一个控件两版都能定位，
 * 红必须红在形态断言上，而不是红在「找不到选择器」。
 */
async function gateAnchor(page, how, arg) {
  return page.evaluate(({ how, arg }) => {
    let el = null;
    if (how === 'first') {
      el = document.querySelector('.t-select, .opc-select');
    } else if (how === 'label') {
      const lab = [...document.querySelectorAll('label')].find(l => l.textContent?.includes(arg));
      el = lab?.parentElement?.querySelector('.t-select, .opc-select') ?? null;
    } else if (how === 'within') {
      const shell = document.querySelector(arg);
      el = shell?.querySelector('.t-select, .opc-select') ?? null;
    }
    if (!el) return false;
    // 锚点打在**父容器**：locator 的 .t-select/.opc-select__trigger 都是后代选择器，
    // 打在控件自身会数不到自己（迁移前假绿）。
    (el.parentElement ?? el).setAttribute('data-gate-anchor', '1');
    return true;
  }, { how, arg });
}

const RULES = [
  { tool: 'Bash', decision: 'deny', match: 'rm -rf', note: '会删文件' },
];
// 第三批夹具：memory 作用域的两个项目、agent-picker 的两个 Agent、环境变量保存回执。
const PROJECTS = [
  { id: 'p1', path: 'E:/proj/ProjA', name: 'ProjA', sessionCount: 2, created_at: '', last_opened_at: '', memory: null },
  { id: 'p2', path: 'E:/proj/ProjB', name: 'ProjB', sessionCount: 1, created_at: '', last_opened_at: '', memory: null },
];
const AGENTS = [
  { id: 'workbuddy', name: 'WorkBuddy', vendor: 'v', kind: 'sdk', icon: 'workbuddy',
    color: '#0EC8A9', description: 'x', capabilities: ['chat'], status: { availability: 'ready', version: '1' } },
  { id: 'opencode', name: 'OpenCode', vendor: 'v', kind: 'cli', icon: 'opencode',
    color: '#10A37F', description: 'x', capabilities: ['chat'], status: { availability: 'ready', version: '1' } },
];

const server = createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  let file = join(DIST, url === '/' ? 'index.html' : url);
  let body;
  try { body = await readFile(file); } catch { file = join(DIST, 'index.html'); body = await readFile(file); }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: CHROME, headless: true });

for (const locale of ['zh', 'en']) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const puts = [];
  const envSaves = [];
  await ctx.addInitScript(l => {
    // 应用的真实持久化键是 opc.interface-language（shared/interface-language.ts）。
    // 写错键会让 en 那一轮仍显示中文，闸门假红。
    try { localStorage.setItem('opc.interface-language', l); } catch { /* 隐私模式 */ }
  }, locale);
  await ctx.route('**/api/**', async route => {
    const url = route.request().url();
    const method = route.request().method();
    const json = (o, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(o) });
    if (/\/api\/permission-rules$/.test(url) && method === 'PUT') {
      puts.push(JSON.parse(route.request().postData() || '{}'));
      return json({ ok: true });
    }
    if (/\/api\/permission-rules$/.test(url)) return json({ rules: RULES });
    if (/\/api\/agents\/custom/.test(url)) return json({ agents: [] });
    if (/\/api\/model-routes/.test(url)) {
      if (method === 'GET') return json({ routes: [] });
      return json({ ok: true, route: {} });
    }
    if (/\/api\/agents(\/probe)?(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (/\/api\/models/.test(url)) return json({ models: [] });
    if (/\/api\/sessions/.test(url)) return json({ sessions: [] });
    if (/\/api\/projects$/.test(url)) return json({ projects: PROJECTS });
    if (/\/api\/memory(\?|$)/.test(url) && !url.includes('/search') && !url.includes('/skills')) {
      return json({ core: '# 全局\n统一 2 空格', user: '# 画像\n偏好中文', skills: [],
        stats: { coreTokens: 12, coreBudget: 800, userTokens: 6, userBudget: 500,
          skillCount: 0, skillTokens: 0, indexedDocs: 0 }, project: null });
    }
    if (/\/api\/memory\/search/.test(url)) return json({ hits: [] });
    if (/\/api\/memory\/skills/.test(url)) return json({ name: 'x', title: 'x', body: '# x', tokens: 1 });
    if (/\/api\/save-env-config$/.test(url)) {
      envSaves.push(JSON.parse(route.request().postData() || '{}'));
      return json({ success: true, message: 'ok' });
    }
    if (/\/api\/check-login/.test(url)) return json({ isLoggedIn: false, envConfigured: false, cliConfigured: false, envVars: {} });
    return json({});
  });

  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(900);
  // 界面语言切换后 aria-label 也跟着翻（zh「设置」/ en「Settings」）。
  await page.locator(`nav button[aria-label="${locale === 'zh' ? '设置' : 'Settings'}"]`).click();
  await page.waitForTimeout(600);
  await page.locator('[data-settings-section="permission"]').click();
  await page.waitForTimeout(600);
  await page.locator('[data-permission-rules-panel]').waitFor();

  if (PROBE) {
    await page.evaluate(() => {
      document.querySelectorAll('[data-permission-field="decision"] .opc-select__trigger').forEach(el => {
        el.removeAttribute('role');
        el.classList.add('t-select');
      });
    });
  }

  const shell = page.locator('[data-permission-field="decision"]');
  ok(await shell.count() === 1, `[${locale}] 外层锚点 data-permission-field=decision 保留`);
  const trigger = shell.locator('.opc-select__trigger');
  const hasTrigger = await trigger.count() === 1;
  ok(hasTrigger, `[${locale}] 触发器走 EnumSelect（.opc-select__trigger）`);
  if (!hasTrigger) {
    // 迁移前是 TDesign Select，别让 getAttribute 等 30s 掩盖真正的失败原因。
    console.log(`  ⚠️ [${locale}] 触发器还不是 EnumSelect，跳过本 locale 的形态/点击断言`);
    await ctx.close();
    continue;
  }
  ok(await trigger.getAttribute('role') === 'combobox', `[${locale}] 触发器是 combobox（TDesign Select 没有这个 role）`);
  ok(await shell.locator('.t-select').count() === 0, `[${locale}] 不再有 .t-select 触发器`);

  // 真实鼠标打开 + elementFromPoint 自证
  const box = await trigger.boundingBox();
  const hit = await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    return { onTrigger: !!el?.closest('.opc-select__trigger'), tag: el?.tagName };
  }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
  ok(hit.onTrigger, `[${locale}] 触发器中心点真实可命中（elementFromPoint 自证）`, `命中 ${hit.tag}`);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(250);

  const options = shell.locator('[role="option"]');
  const optTexts = await options.allInnerTexts();
  ok(optTexts.length === 2, `[${locale}] 两项都在`, `${optTexts.length} 项：${JSON.stringify(optTexts)}`);
  const allowLabel = locale === 'zh' ? '允许' : 'Allow';
  const denyLabel = locale === 'zh' ? '禁止' : 'Deny';
  const allowIdx = optTexts.findIndex(t => t.trim() === allowLabel);
  ok(allowIdx >= 0, `[${locale}] 找得到「${allowLabel}」`, JSON.stringify(optTexts));
  if (allowIdx >= 0) {
    const ob = await options.nth(allowIdx).boundingBox();
    const ohit = await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      return !!el?.closest('[role="option"]');
    }, { x: ob.x + ob.width / 2, y: ob.y + ob.height / 2 });
    ok(ohit, `[${locale}] 选项真实可点（elementFromPoint 自证）`);
    await page.mouse.click(ob.x + ob.width / 2, ob.y + ob.height / 2);
    await page.waitForTimeout(300);
    // 这是规则编辑器：点选项只改前端草稿，PUT 发生在点「保存」之后。
    // 先钉草稿确实变了（肯定式），再钉保存后请求体——分两层，不把产品
    // 的「编辑/保存」语义误判成缺陷。
    const shown = await trigger.innerText();
    ok(shown.trim() === allowLabel, `[${locale}] 草稿值切到「${allowLabel}」（UI 可见）`, shown.trim());
    ok(puts.length === 0, `[${locale}] 未点保存前不发 PUT（编辑器语义）`, `puts=${puts.length}`);
    const saveBtn = page.locator('[data-permission-rules-panel] button').filter({ hasText: locale === 'zh' ? '保存' : 'Save' }).first();
    ok(await saveBtn.count() === 1, `[${locale}] 有改动后「保存」可点`);
    await saveBtn.click();
    await page.waitForTimeout(500);
    ok(puts.length === 1 && puts[0].rules?.[0]?.decision === 'allow',
      `[${locale}] 点保存真的 PUT 了 decision=allow（不是只改前端 state）`,
      JSON.stringify(puts));
    ok(optTexts.some(t => t.trim() === denyLabel), `[${locale}] 「${denyLabel}」仍在（否定式配肯定式）`);
  }

  // ── 第二批：厂商方言下拉（data-provider-field=dialect）────────────
  // 深链 /settings?section=login&provider=add 直接打开新增厂商表单（App.tsx:1640）。
  await page.goto(base + '/settings?section=login&provider=add', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1000);
  const dialectShell = page.locator('[data-provider-field="dialect"]');
  ok(await dialectShell.count() === 1, `[${locale}] provider 编辑器有 dialect 字段锚点`);
  if (await dialectShell.count() === 1) {
    const dTrigger = dialectShell.locator('.opc-select__trigger');
    const hasD = await dTrigger.count() === 1;
    ok(hasD, `[${locale}] dialect 触发器走 EnumSelect`);
    ok(await dialectShell.locator('.t-select').count() === 0, `[${locale}] dialect 不再有 .t-select`);
    if (hasD) {
      const dBox = await dTrigger.boundingBox();
      const dHit = await page.evaluate(({ x, y }) =>
        !!document.elementFromPoint(x, y)?.closest('.opc-select__trigger'),
        { x: dBox.x + dBox.width / 2, y: dBox.y + dBox.height / 2 });
      ok(dHit, `[${locale}] dialect 触发器真实可命中（elementFromPoint 自证）`);
      await page.mouse.click(dBox.x + dBox.width / 2, dBox.y + dBox.height / 2);
      await page.waitForTimeout(250);
      const dOpts = await dialectShell.locator('[role="option"]').allInnerTexts();
      ok(dOpts.length === 3 && dOpts.some(x => x.includes('Anthropic')),
        `[${locale}] dialect 三项都在（含 Anthropic）`, JSON.stringify(dOpts));
    }
  }
  // ── 第二批：下发方言下拉（data-model-route-field=deliveryDialect）──
  // 在「模型清单」分区，点「添加路由」才展开编辑器（model-route-ui [4]）。
  await page.goto(base + '/settings?section=models', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1000);
  const addRoute = page.locator('[data-model-route-add]');
  if (await addRoute.count() === 1) {
    await addRoute.click();
    await page.waitForTimeout(400);
  }
  const deliveryShell = page.locator('[data-model-route-field="deliveryDialect"]');
  ok(await deliveryShell.count() === 1, `[${locale}] model route 编辑器有 deliveryDialect 锚点`);
  if (await deliveryShell.count() === 1) {
    const vTrigger = deliveryShell.locator('.opc-select__trigger');
    const hasV = await vTrigger.count() === 1;
    ok(hasV, `[${locale}] deliveryDialect 触发器走 EnumSelect`);
    ok(await deliveryShell.locator('.t-select').count() === 0, `[${locale}] deliveryDialect 不再有 .t-select`);
    if (hasV) {
      // 模型路由编辑器在分区下方，触发器 y≈925 超出 900 视口；不先滚进视口，
      // elementFromPoint 只会拿到 null（夹具假红，不是组件缺陷）。
      await vTrigger.scrollIntoViewIfNeeded();
      const vBox = await vTrigger.boundingBox();
      const vHit = await page.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return { onTrigger: !!el?.closest('.opc-select__trigger'), tag: el?.tagName,
          cls: el?.className, text: el?.textContent?.slice(0, 40) };
      }, { x: vBox.x + vBox.width / 2, y: vBox.y + vBox.height / 2 });
      ok(vHit.onTrigger, `[${locale}] deliveryDialect 触发器真实可命中（elementFromPoint 自证）`,
        `命中 ${vHit.tag}.${vHit.cls} "${vHit.text}" box=${JSON.stringify(vBox)}`);
      await page.mouse.click(vBox.x + vBox.width / 2, vBox.y + vBox.height / 2);
      await page.waitForTimeout(250);
      const vOpts = await deliveryShell.locator('[role="option"]').allInnerTexts();
      ok(vOpts.length === 5, `[${locale}] delivery 五项都在（自动/acp/cli/sdk/http）`, JSON.stringify(vOpts));
    }
  }

  // ── 第三批 A 类：memory scope（带 placeholder + 动态项目列表）────
  await page.goto(base + '/settings?section=memory', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(900);
  const banner = page.locator('[data-memory-injection-banner]');
  ok(await banner.count() === 1, `[${locale}] 记忆分区确实打开了（否定式断言前提）`);
  ok(await gateAnchor(page, 'first', ''), `[${locale}] 记忆分区找到作用域下拉`);
  const mShell = page.locator('[data-gate-anchor="1"]');
  if (PROBE) {
    await mShell.locator('.opc-select__trigger').evaluate(el => {
      el.removeAttribute('role'); el.classList.add('t-select');
    });
  }
  ok(await mShell.locator('.opc-select__trigger').count() === 1,
    `[${locale}] 作用域触发器走 EnumSelect`);
  ok(await mShell.locator('.t-select').count() === 0, `[${locale}] 作用域不再有 .t-select`);
  const mTrigger = mShell.locator('.opc-select__trigger');
  if (await mTrigger.count() === 1) {
    ok(await mTrigger.getAttribute('role') === 'combobox', `[${locale}] 作用域触发器是 combobox`);
    // 空值占位：当前项目路径为空 → 显示「全局」，不能拿动态列表第一项顶替
    const shown = (await mTrigger.innerText()).trim();
    ok(shown === (locale === 'zh' ? '全局（所有项目共用）' : 'Global (shared by all projects)'),
      `[${locale}] 作用域空值显示「全局」占位（不是被动态项顶掉）`, shown);
    await mTrigger.scrollIntoViewIfNeeded();
    const mb = await mTrigger.boundingBox();
    const mhit = await page.evaluate(({ x, y }) =>
      !!document.elementFromPoint(x, y)?.closest('.opc-select__trigger'),
      { x: mb.x + mb.width / 2, y: mb.y + mb.height / 2 });
    ok(mhit, `[${locale}] 作用域触发器真实可命中`);
    await page.mouse.click(mb.x + mb.width / 2, mb.y + mb.height / 2);
    await page.waitForTimeout(250);
    const mOpts = await mShell.locator('[role="option"]').allInnerTexts();
    // 全局 + ProjA + ProjB：动态项目列表完整，i18n 参数插值正确
    ok(mOpts.length === 3 && mOpts[1].includes('ProjA') && mOpts[2].includes('ProjB'),
      `[${locale}] 作用域三项都在（全局 + 两个动态项目）`, JSON.stringify(mOpts));
    // 选一项，钉真的改了 UI（不只是渲染了列表）
    await page.mouse.click(
      (await mShell.locator('[role="option"]').nth(1).boundingBox()).x + 40,
      (await mShell.locator('[role="option"]').nth(1).boundingBox()).y + 16);
    await page.waitForTimeout(300);
    ok((await mTrigger.innerText()).includes('ProjA'), `[${locale}] 选中 ProjA 后 UI 真的变了`);
  }

  // ── 第三批 A 类：agent-picker（带 placeholder + 动态 agents）────
  await page.goto(base + '/settings?section=models', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(900);
  ok(await gateAnchor(page, 'within', '[data-model-route-agent-picker]'),
    `[${locale}] agent-picker 找到下拉`);
  const aShell = page.locator('[data-gate-anchor="1"]');
  if (PROBE) {
    await aShell.locator('.opc-select__trigger').evaluate(el => {
      el.removeAttribute('role'); el.classList.add('t-select');
    });
  }
  ok(await aShell.locator('.opc-select__trigger').count() === 1,
    `[${locale}] agent-picker 触发器走 EnumSelect`);
  ok(await aShell.locator('.t-select').count() === 0, `[${locale}] agent-picker 不再有 .t-select`);
  const aTrigger = aShell.locator('.opc-select__trigger');
  if (await aTrigger.count() === 1) {
    ok(await aTrigger.getAttribute('role') === 'combobox', `[${locale}] agent-picker 触发器是 combobox`);
    // 默认选了第一个 Agent（ModelRouteSettings 的 setSelectedAgent 行为），占位不应顶替
    const aShown = (await aTrigger.innerText()).trim();
    ok(aShown.includes('WorkBuddy') || aShown.includes('OpenCode'),
      `[${locale}] agent-picker 默认项可见（不是 placeholder 顶替）`, aShown);
    await aTrigger.scrollIntoViewIfNeeded();
    const ab = await aTrigger.boundingBox();
    const ahit = await page.evaluate(({ x, y }) =>
      !!document.elementFromPoint(x, y)?.closest('.opc-select__trigger'),
      { x: ab.x + ab.width / 2, y: ab.y + ab.height / 2 });
    ok(ahit, `[${locale}] agent-picker 触发器真实可命中`);
    await page.mouse.click(ab.x + ab.width / 2, ab.y + ab.height / 2);
    await page.waitForTimeout(250);
    const aOpts = await aShell.locator('[role="option"]').allInnerTexts();
    ok(aOpts.length === 2 && aOpts[0].includes('WorkBuddy') && aOpts[1].includes('OpenCode'),
      `[${locale}] agent-picker 两项都在（动态 agents 顺序同接口）`, JSON.stringify(aOpts));
  }

  // ── 第三批 A 类：internetEnv（带 placeholder + clearable）────────
  await page.goto(base + '/settings?section=login', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(900);
  // 12-29：WorkBuddy 登录卡瘦身，手动环境变量收进 <details data-wb-advanced>；
  // 真鼠标点开折叠区后再点「配置环境变量」，否则该按钮不可见。
  const advSummary = page.locator('[data-wb-advanced] summary').first();
  if (await advSummary.count()) {
    await advSummary.click();
    await page.waitForTimeout(200);
  }
  const cfgBtn = page.locator('button').filter({ hasText: locale === 'zh' ? '配置环境变量' : 'Set environment variables' }).first();
  ok(await cfgBtn.count() === 1, `[${locale}] 环境变量配置按钮存在`);
  if (await cfgBtn.count() === 1) {
    await cfgBtn.click();
    await page.waitForTimeout(250);
    ok(await gateAnchor(page, 'label', 'CODEBUDDY_INTERNET_ENVIRONMENT'),
      `[${locale}] internetEnv 找到下拉`);
    const iShell = page.locator('[data-gate-anchor="1"]');
    if (PROBE) {
      await iShell.locator('.opc-select__trigger').evaluate(el => {
        el.removeAttribute('role'); el.classList.add('t-select');
      });
    }
    ok(await iShell.locator('.opc-select__trigger').count() === 1,
      `[${locale}] internetEnv 触发器走 EnumSelect`);
    ok(await iShell.locator('.t-select').count() === 0, `[${locale}] internetEnv 不再有 .t-select`);
    const iTrigger = iShell.locator('.opc-select__trigger');
    if (await iTrigger.count() === 1) {
      ok(await iTrigger.getAttribute('role') === 'combobox', `[${locale}] internetEnv 触发器是 combobox`);
      // 空值占位：'' 不在 options 里，必须显示 placeholder，不能拿 internal 顶替
      const iShown = (await iTrigger.innerText()).trim();
      ok(iShown === (locale === 'zh' ? '网络环境（可选）' : 'Network environment (optional)'),
        `[${locale}] internetEnv 空值显示 placeholder（不是被 internal 顶掉）`, iShown);
      await iTrigger.scrollIntoViewIfNeeded();
      const ib = await iTrigger.boundingBox();
      const ihit = await page.evaluate(({ x, y }) =>
        !!document.elementFromPoint(x, y)?.closest('.opc-select__trigger'),
        { x: ib.x + ib.width / 2, y: ib.y + ib.height / 2 });
      ok(ihit, `[${locale}] internetEnv 触发器真实可命中`);
      await page.mouse.click(ib.x + ib.width / 2, ib.y + ib.height / 2);
      await page.waitForTimeout(250);
      const iOpts = await iShell.locator('[role="option"]').allInnerTexts();
      ok(iOpts.length === 2 && iOpts[0] === 'internal' && iOpts[1] === 'iOA',
        `[${locale}] internetEnv 两项都在（internal/iOA）`, JSON.stringify(iOpts));
      // 选 internal → 出现 clear 按钮 → 点它回到空值（clearable 语义）
      await page.mouse.click(
        (await iShell.locator('[role="option"]').nth(0).boundingBox()).x + 40,
        (await iShell.locator('[role="option"]').nth(0).boundingBox()).y + 16);
      await page.waitForTimeout(250);
      ok((await iTrigger.innerText()).trim() === 'internal', `[${locale}] internetEnv 选中 internal 后 UI 变了`);
      const clear = iShell.locator('[data-opc-select-clear]');
      ok(await clear.count() === 1, `[${locale}] internetEnv 有 clearable 清空按钮`);
      if (await clear.count() === 1) {
        await clear.click();
        await page.waitForTimeout(250);
        ok((await iTrigger.innerText()).trim() === (locale === 'zh' ? '网络环境（可选）' : 'Network environment (optional)'),
          `[${locale}] 点清空按钮回到 placeholder（clearable 真的清空）`);
      }
    }
  }
    await ctx.close();
}

// ── 第三批 B 类：PlanConfirmDialog agent（动态成员列表）────────────
// 计划卡在群聊页，夹具与设置页不同：单独一个 ctx + 会话/成员/Agent 夹具。
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const GID = 'grp-enum-plan';
  const MEMBERS = ['alpha', 'beta', 'gamma'];
  const AGENT_LIST = MEMBERS.map((id, i) => ({
    id, name: `Member ${id.toUpperCase()}`, vendor: 'Fixture', kind: 'cli', icon: 'workbuddy',
    color: '#888', description: 'x', capabilities: ['chat'], status: { availability: 'ready', version: '1' },
  }));
  const SESSION = {
    id: GID, title: '计划卡', agent_id: null, kind: 'group',
    agent_ids: JSON.stringify(MEMBERS), orchestration: 'dispatch', model: '',
    created_at: new Date().toISOString(),
  };
  const MESSAGES = [{ id: 'u1', role: 'user', content: '拆分登录页', author_agent_id: null,
    created_at: new Date().toISOString() }];
  await ctx.route('**/api/**', async route => {
    const url = route.request().url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/api/workflow/run')) return route.fulfill({
      status: 200, contentType: 'text/event-stream; charset=utf-8', body: 'data: {"type":"done"}\n\n',
    });
    if (/\/api\/agents\/[^/]+\/models/.test(url)) return json({ models: [] });
    if (/\/api\/agents(\/probe)?(\?|$)/.test(url)) return json({ agents: AGENT_LIST });
    if (/\/api\/models/.test(url)) return json({ models: [], defaultModel: null });
    if (/\/api\/sessions\/[^/]+$/.test(url)) return json({ session: SESSION, messages: MESSAGES });
    if (/\/api\/sessions/.test(url)) return json({ sessions: [SESSION] });
    if (/\/api\/projects$/.test(url)) return json({ projects: [] });
    if (/\/api\/check-login/.test(url)) return json({ isLoggedIn: false, envConfigured: false, cliConfigured: false, envVars: {} });
    return json({});
  });
  await gotoReady(page, base + `/chat/${GID}`);
  await page.waitForTimeout(1200);
  await openOverflow(page);
  await page.locator('[data-chat-run-trigger]').click();
  await page.waitForTimeout(200);
  const planBtn = page.locator('[data-chat-plan]');
  ok(await planBtn.count() === 1, '[plan] 群聊「执行方式」下拉里有「计划」项（否定式前提）');
  if (await planBtn.count() === 1) {
    await planBtn.click();
    await page.waitForTimeout(500);
    const items = page.locator('[data-plan-item]');
    ok(await items.count() === 3, '[plan] 三个成员各一条子任务');
    ok(await gateAnchor(page, 'within', '[data-plan-item]'), '[plan] 子任务里找到 agent 下拉');
    const pShell = page.locator('[data-gate-anchor="1"]');
    ok(await pShell.count() === 1, '[plan] 子任务里有 agent 选择锚点');
    if (await pShell.count() === 1) {
      if (PROBE) {
        await pShell.locator('.opc-select__trigger').evaluate(el => {
          el.removeAttribute('role'); el.classList.add('t-select');
        });
      }
      ok(await pShell.locator('.opc-select__trigger').count() === 1,
        '[plan] agent 触发器走 EnumSelect');
      ok(await pShell.locator('.t-select').count() === 0, '[plan] agent 不再有 .t-select');
      const pTrigger = pShell.locator('.opc-select__trigger');
      if (await pTrigger.count() === 1) {
        ok(await pTrigger.getAttribute('role') === 'combobox', '[plan] agent 触发器是 combobox');
        await pTrigger.scrollIntoViewIfNeeded();
        const pb = await pTrigger.boundingBox();
        const phit = await page.evaluate(({ x, y }) =>
          !!document.elementFromPoint(x, y)?.closest('.opc-select__trigger'),
          { x: pb.x + pb.width / 2, y: pb.y + pb.height / 2 });
        ok(phit, '[plan] agent 触发器真实可命中');
        await page.mouse.click(pb.x + pb.width / 2, pb.y + pb.height / 2);
        await page.waitForTimeout(250);
        const pOpts = await pShell.locator('[role="option"]').allInnerTexts();
        ok(pOpts.length === 3 && pOpts[1].includes('BETA'),
          '[plan] 三个动态成员都在（顺序同 memberIds）', JSON.stringify(pOpts));
      }
    }
  }
  ok(errors.length === 0, '[plan] 页面无未捕获异常', errors.slice(0, 2).join(' | '));
  await ctx.close();
}

await browser.close();
await new Promise(r => server.close(r));
console.log(`\n${failures.length ? '✗' : '✓'} 枚举下拉迁移（三批）：${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.log('失败项：\n' + failures.map(f => '  · ' + f).join('\n'));
}
process.exit(failures.length ? 1 : 0);
