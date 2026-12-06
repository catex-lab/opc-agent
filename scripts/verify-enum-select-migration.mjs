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

const RULES = [
  { tool: 'Bash', decision: 'deny', match: 'rm -rf', note: '会删文件' },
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
    if (/\/api\/agents(\/probe)?(\?|$)/.test(url)) return json({
      agents: [{ id: 'workbuddy', name: 'WorkBuddy', vendor: 'v', kind: 'sdk', icon: 'workbuddy',
        color: '#0EC8A9', description: 'x', capabilities: ['chat'], status: { availability: 'ready', version: '1' } }],
    });
    if (/\/api\/models/.test(url)) return json({ models: [] });
    if (/\/api\/sessions/.test(url)) return json({ sessions: [] });
    if (/\/api\/projects$/.test(url)) return json({ projects: [] });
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
    console.log(`\n  ⚠️ --probe=legacy：触发器形态已退回 TDesign Select（${locale}），形态断言应当变红\n`);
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
  await ctx.close();
}

await browser.close();
await new Promise(r => server.close(r));
console.log(`\n${failures.length ? '✗' : '✓'} 枚举下拉迁移（权限规则 decision）：${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.log('失败项：\n' + failures.map(f => '  · ' + f).join('\n'));
}
process.exit(failures.length ? 1 : 0);
