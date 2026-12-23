/**
 * E 段批5：原生 `<button class="tc-btn-*">` 迁移到 `TcButton` 的**等价性闸门**。
 *
 * ## 为什么不能只靠 a124
 *
 * a124 量的是几何（高 / 宽 / padding / font-size 共 34 项），它的判据是
 * 「动作按钮都落在 32 / 15 / 14 这一档」。两种实现**都**落在同一档时 a124 是绿的，
 * 但它们的颜色、边框、hover 反馈可以完全不同 —— 那部分 a124 看不见。
 *
 * 批1–4 是**同构替换**（`<Button variant="outline" className="tc-btn-secondary">`
 * → `<TcButton intent="secondary">`），两者渲染出的 DOM 和 class 一模一样，
 * 所以 a124 全绿就等于零回归。
 *
 * 批5 是**跨组件替换**（原生 `<button>` → TDesign `<Button>`），TDesign 会额外
 * 挂上 `.t-button--variant-outline` 等类，而 `src/index.css:1812` 那组带
 * `!important` 的覆盖规则只对 `.t-button--variant-outline` 生效 ⇒ 迁移会**改变
 * hover 观感**。这个闸门就是来把这个差异量成数字，而不是靠「看起来一样」。
 *
 * ## 判据
 *
 * 把同一个按钮的两种实现放进**同一个父容器**（继承链完全相同），逐属性比对：
 *
 *   · 常态：所有属性必须完全一致（边框色两边其实同为 7% 墨，只是变量名不同）；
 *   · hover：几何与字体必须一致；`background-color` / `border-color` / `color`
 *     允许不同，但**必须落在 KNOWN_HOVER_DIFF 里** —— 这是「统一到品牌色反馈」
 *     的已知后果，不是漏测。出现清单外的差异一律判红。
 *
 * ## 为什么用 cloneNode
 *
 * 真实渲染出的 TcButton 带着 TDesign 的全部类名与内部结构（`<span class="t-button__text">`）。
 * 手动拼 class 列表来造对照，漏一个就假绿。clone 一个**已经渲染好**的节点，
 * 再在旁边插一个裸 `<button class="tc-btn-secondary">`，两者除了实现方式外
 * 一切相同，差异只可能来自实现方式本身。
 *
 * 用法：`node scripts/verify-tc-button-parity.mjs [--dark]`
 * 需要先 `npm run build`（脚本托管 dist，`/api/**` 全走夹具，不依赖真后端）。
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DIST = path.join(ROOT, 'dist');
const THEME = process.argv.includes('--dark') ? 'dark' : 'light';

/** 几何类属性允许的抖动（子像素合成 / 边框取整） */
const TOL = 0.5;

/**
 * 已知且**刻意**的 hover 差异。
 *
 * `src/index.css:1819` 有一条 `.t-button--variant-outline:hover { … !important }`，
 * 把 TDesign 的 outline 按钮 hover 统一成「品牌淡底 + 品牌色边 + 品牌色字」。
 * 原生 `<button class="tc-btn-secondary">` 走的是 `.tc-btn-secondary:hover`
 * 那套「微灰底 + 灰边 + 字色不变」。
 *
 * 批1–4 迁完的 87 处早就是品牌色反馈，所以批5 的 59 处迁过去 = 向多数派看齐，
 * 这正是「全局一套标准」要的结果。差异被显式列在这里，是为了让它**可见**，
 * 而不是把它藏进"反正闸门不看颜色"里。
 */
const KNOWN_HOVER_DIFF = new Set(['backgroundColor', 'borderTopColor', 'color']);

function resolveChrome() {
  const system = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  if (fs.existsSync(system)) return system;
  const root = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  const dirs = fs.existsSync(root)
    ? fs.readdirSync(root).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
    : [];
  for (const d of dirs) {
    const exe = path.join(root, d, 'chrome-win64', 'chrome.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

function mime(f) {
  if (f.endsWith('.js')) return 'text/javascript';
  if (f.endsWith('.css')) return 'text/css';
  if (f.endsWith('.html')) return 'text/html; charset=utf-8';
  return 'application/octet-stream';
}

function serve() {
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent((req.url || '/').split('?')[0]);
    const file = path.join(DIST, url === '/' ? 'index.html' : url);
    if (file.startsWith(DIST) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { 'content-type': mime(file) });
      fs.createReadStream(file).pipe(res);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(DIST, 'index.html')));
  });
  // listen(0) 由内核挑空闲端口，避免和本机常驻进程撞车（实测 QQ 占 4310）
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

/**
 * 量一组元素：几何 + 字体 + 边框 + 填充。
 *
 * 通过 `addInitScript` 注入成 `window.__parityPick`，而不是在 evaluate 里
 * `eval(字符串)` —— 生产构建的页面可能带 CSP，eval 会被直接拦掉，
 * 那时报出来的是「脚本异常」而不是「按钮不一致」，很容易被误判成产品坏了。
 */
const PICK_INIT = () => {
  window.__parityPick = el => {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const q = n => Math.round(n * 10) / 10;
    return {
      height: q(r.height),
      width: q(r.width),
      paddingLeft: cs.paddingLeft,
      paddingRight: cs.paddingRight,
      fontSize: cs.fontSize,
      lineHeight: cs.lineHeight,
      fontWeight: cs.fontWeight,
      fontFamily: cs.fontFamily.split(',')[0].replace(/["']/g, '').trim(),
      borderTopWidth: cs.borderTopWidth,
      borderTopColor: cs.borderTopColor,
      backgroundColor: cs.backgroundColor,
      color: cs.color,
      borderRadius: cs.borderRadius,
      display: cs.display,
      gap: cs.gap,
      boxSizing: cs.boxSizing,
      whiteSpace: cs.whiteSpace,
    };
  };
};

const NUMERIC = new Set(['height', 'width', 'paddingLeft', 'paddingRight', 'fontSize', 'lineHeight']);

/** 逐属性比对，返回差异数组 */
function diffOf(a, b) {
  const out = [];
  for (const k of Object.keys(a)) {
    const va = a[k];
    const vb = b[k];
    if (NUMERIC.has(k)) {
      const na = parseFloat(va);
      const nb = parseFloat(vb);
      if (Math.abs(na - nb) > TOL) out.push({ key: k, tc: va, native: vb, delta: Math.round((na - nb) * 10) / 10 });
    } else if (va !== vb) {
      out.push({ key: k, tc: va, native: vb });
    }
  }
  return out;
}

async function main() {
  if (!fs.existsSync(DIST)) {
    console.log('\n  ⚠️ 没有 dist，先跑 `npm run build`\n');
    process.exit(1);
  }
  const exe = resolveChrome();
  if (!exe) {
    console.log('\n  ⚠️ 找不到 Chrome/Chromium\n');
    process.exit(1);
  }

  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox', '--disable-gpu-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

  await page.addInitScript(t => {
    try {
      localStorage.setItem('theme', t);
    } catch {
      /* 隐私模式不可写，不因此放弃整轮 */
    }
  }, THEME);
  await page.addInitScript(PICK_INIT);

  // 全离线夹具：只够让设置弹窗渲染出按钮
  await page.route('**/api/**', route => {
    const url = route.request().url();
    const send = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (/\/api\/agents\/custom/.test(url)) return send({ agents: [] });
    if (/\/api\/agent-credentials/.test(url)) {
      return send({
        credentials: [
          {
            agentId: 'claude', name: 'Claude Code', keyEnvs: ['ANTHROPIC_API_KEY'],
            baseUrlEnv: 'ANTHROPIC_BASE_URL', masked: 'sk-ant-••••7f2a',
            fromEnv: false, configured: true, hint: '留空则沿用环境变量里的值',
          },
        ],
      });
    }
    if (/\/api\/agents(\/|$)/.test(url) && !/probe/.test(url)) {
      return send({
        agents: [
          { id: 'workbuddy', name: 'WorkBuddy', status: { availability: 'ready' }, capabilities: ['chat', 'code', 'tools'], kind: 'sdk' },
          { id: 'claude', name: 'Claude Code', status: { availability: 'ready' }, capabilities: ['chat', 'code'], kind: 'cli' },
        ],
      });
    }
    if (/\/api\/memory/.test(url)) {
      return send({ core: '# 核心记忆', user: '# 用户画像', skills: [], budget: { used: 0, limit: 800 } });
    }
    if (/\/api\/permission-rules/.test(url)) {
      return send({ rules: [{ tool: 'Bash', decision: 'deny', match: 'rm -rf', note: '会删文件' }] });
    }
    if (/\/api\/sessions/.test(url)) return send({ sessions: [] });
    if (/\/api\/models/.test(url)) return send({ models: [] });
    if (/\/api\/check-login/.test(url)) {
      return send({ isLoggedIn: false, envConfigured: false, cliConfigured: false, envVars: {} });
    }
    return send({});
  });

  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);

  // 设置弹窗默认停在「我的资料」——那一分区还是原生 button（`t-button` 计数为 0），
  // 拿不到 TcButton 样本。批2 迁的是「登录配置」分区（14 + 13 处），所以切过去；
  // 再展开「添加厂商」表单，「保存」（primary）与「测试连接」（secondary）才出现。
  await page.locator('[aria-label="设置"]').first().click();
  await page.waitForTimeout(900);
  // 方案 B：登录配置并入「模型与连接」，点导航默认落「登录配置」分段。
  await page.locator('[data-settings-section="connection"]').first().click();
  await page.waitForTimeout(900);
  const addVendor = page.getByRole('button', { name: /添加厂商/ }).first();
  if (await addVendor.count()) {
    await addVendor.click();
    await page.waitForTimeout(900);
  }

  let pass = 0;
  let fail = 0;
  const failures = [];

  /**
   * 在真实按钮旁边并排插一个「原生实现」对照，再分别量。
   *
   * 对照组插在**原按钮的父节点**里 —— 继承链（字体、字号、color 继承）完全一致，
   * 唯一变量就是「TcButton 渲染的 TDesign 按钮」vs「裸 button + 同名令牌类」。
   */
  async function parityOf(selector, label) {
    const has = await page.locator(selector).count();
    if (!has) {
      fail++;
      failures.push(`${label}：找不到样本 ${selector}`);
      console.log(`  ✗ ${label}：找不到样本（选择器 ${selector}）`);
      return;
    }

    const setup = await page.evaluate(sel => {
      const tc = document.querySelector(sel);
      if (!tc) return { ok: false, why: 'no-such-button' };
      const host = tc.parentElement || document.body;
      const box = document.createElement('div');
      box.setAttribute('data-parity-box', '1');
      box.style.cssText = 'display:flex;align-items:center;gap:8px;';

      const tcClone = tc.cloneNode(true);
      tcClone.setAttribute('data-parity-el', 'tc');
      // 原按钮可能是禁用态（夹具里并不总是启用）；对照要测常态与 hover，
      // 所以两边都解除禁用，否则量到的是 :disabled 分支。
      tcClone.classList.remove('t-is-disabled');
      tcClone.removeAttribute('disabled');
      tcClone.removeAttribute('aria-disabled');

      const nat = document.createElement('button');
      nat.setAttribute('data-parity-el', 'native');
      nat.className = tc.className.includes('tc-btn-brand') ? 'tc-btn-brand' : 'tc-btn-secondary';
      nat.textContent = (tc.textContent || '').trim();

      box.appendChild(tcClone);
      box.appendChild(nat);
      host.appendChild(box);

      return { ok: true, normal: { tc: window.__parityPick(tcClone), native: window.__parityPick(nat) } };
    }, selector);

    if (!setup.ok) {
      fail++;
      failures.push(`${label}：${setup.why}`);
      console.log(`  ✗ ${label}：${setup.why}`);
      return;
    }

    const normalDiff = diffOf(setup.normal.tc, setup.normal.native);

    // hover 态：分别真鼠标移到两个元素上再量（伪类无法用 JS 伪造）
    const hoverPick = async which => {
      const box = await page.locator(`[data-parity-box="1"] [data-parity-el="${which}"]`).first().boundingBox();
      if (!box) return null;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(220);
      return page.evaluate(w => {
        const el = document.querySelector(`[data-parity-box="1"] [data-parity-el="${w}"]`);
        return el ? window.__parityPick(el) : null;
      }, which);
    };

    const hoverTc = await hoverPick('tc');
    const hoverNative = await hoverPick('native');
    const hoverDiff = hoverTc && hoverNative ? diffOf(hoverTc, hoverNative) : [];

    // 收拾现场，别影响下一个样本
    await page.evaluate(() => document.querySelector('[data-parity-box="1"]')?.remove());

    const unexpectedNormal = normalDiff;
    const unexpectedHover = hoverDiff.filter(d => !KNOWN_HOVER_DIFF.has(d.key));

    const fmt = arr => arr.map(d => `${d.key}: tc=${d.tc} native=${d.native}${d.delta != null ? ` Δ${d.delta}` : ''}`).join('; ');

    if (!unexpectedNormal.length && !unexpectedHover.length) {
      pass++;
      const known = hoverDiff.length ? `  [已知 hover 差异 ${hoverDiff.map(d => d.key).join('/')}]` : '';
      console.log(`  ✓ ${label}：常态一致${known}`);
    } else {
      fail++;
      const parts = [];
      if (unexpectedNormal.length) parts.push(`常态 ${fmt(unexpectedNormal)}`);
      if (unexpectedHover.length) parts.push(`hover ${fmt(unexpectedHover)}`);
      failures.push(`${label}：${parts.join(' | ')}`);
      console.log(`  ✗ ${label}：${parts.join(' | ')}`);
    }

    if (hoverDiff.length) {
      console.log(`      已知 hover 差异（统一到品牌色反馈）：${fmt(hoverDiff)}`);
    }
  }

  console.log(`\nTcButton 迁移等价性（${THEME === 'dark' ? '深色' : '浅色'}）`);
  // TcButton 渲染出来的按钮一定带 .t-button；未迁移的原生 button 没有这个类，
  // 所以这两个选择器精确锁定了「已走统一入口」的样本。
  await parityOf('button.tc-btn-brand.t-button', '主按钮 intent=primary');
  await parityOf('button.tc-btn-secondary.t-button', '次按钮 intent=secondary');

  await browser.close();
  await new Promise(r => server.close(r));

  console.log(`\n${fail === 0 ? '✅' : '❌'} TcButton 迁移等价性（${THEME === 'dark' ? '深色' : '浅色'}）：${pass}/${pass + fail} 通过`);
  if (fail) {
    console.log('\n失败项：');
    for (const f of failures) console.log('  · ' + f);
  }
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(err => {
  console.error('\n脚本异常：', err);
  process.exit(1);
});
