/**
 * 浏览器闸门的统一导航就绪助手。
 *
 * ## 为什么不能再用 waitUntil: 'networkidle'
 *
 * 应用全局挂了 `useBackgroundTasks`（App.tsx），它用
 * `setInterval(tick, POLL_MS=5000)` 常驻轮询 `GET /api/runs/active`。
 * 此外停止/接回时会 `notifyRunsChanged()` 立刻补拉两次。
 *
 * 于是页面加载期会有密集请求（实测一次 goto 期间 `/api/runs/active`
 * 打了 82 次），网络永远不会出现 networkidle 要求的 500ms 静默 ——
 * `page.goto(..., waitUntil:'networkidle')` 必然 30s 超时。
 *
 * 这不是应用缺陷（后台任务胶囊本来就该轮询），是闸门用错了就绪判据。
 *
 * ## 正确判据
 *
 * 1. `domcontentloaded`：HTML + 脚本加载完
 * 2. React 挂载：`[data-nav-rail]` 出现（所有页面都有全局导航）
 * 3. 首轮数据落地：等一次 `/api/` 响应，再给一帧渲染时间
 *
 * 调用方原有的 `waitForTimeout(...)` / `waitForSelector(...)` 全部保留 ——
 * 那些是各闸门针对自己被测内容的等待，本助手不替代它们。
 */

/** 等应用挂载 + 首轮数据，然后才把控制权交回闸门 */
export async function gotoReady(page, url, options = {}) {
  const {
    /** 挂载标记，默认全局导航（所有页面都有） */
    mounted = '[data-nav-rail]',
    /** 挂载标记超时 */
    timeout = 15000,
  } = options;

  await page.goto(url, { waitUntil: 'domcontentloaded' });

  // React 挂载：nav rail 是 App 顶层渲染，出现即说明 bundle 已执行。
  if (mounted) {
    await page.waitForSelector(mounted, { timeout });
  }

  /* 首轮数据：等一批 /api/ 响应，而不是只等第一个。
     原 networkidle 会等**所有**首屏 API 完成（agents/sessions/messages/
     runs/active/权限…），某些闸门（如 verify-p7-ui 的群聊昵称）的点击
     处理器依赖这批数据。只等第一个就放行太早 —— 整链实测会假红。
     做法：收集 6 个 API 响应或 1.2 秒内没有新响应，取先到者。
     轮询虽然持续，但每次间隔 5s，不会让「静默 1.2s」失效。 */
  const responses = [];
  let settleTimer;
  await new Promise(resolve => {
    const done = () => {
      if (settleTimer) clearTimeout(settleTimer);
      page.off('response', onResponse);
      resolve();
    };
    const armSettle = () => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(done, 1200);
    };
    const onResponse = (r) => {
      if (!r.url().includes('/api/')) return;
      responses.push(r);
      if (responses.length >= 6) done();
      else armSettle();
    };
    page.on('response', onResponse);
    armSettle();
  });

  return page;
}
