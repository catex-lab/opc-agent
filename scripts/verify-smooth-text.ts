/**
 * 正文匀速揭示（方案 C 配套）—— L1 纯函数验收。
 *
 * 为什么单独一层：`useSmoothText` 的观感（顺不顺、追不追得上）靠肉眼，
 * 但它**能不能收敛**是个纯数学问题 —— 步长算错会让正文永远差几个字，
 * 表现是「最后一句话永远少半截」，而这类 bug 在截图里几乎看不出来。
 *
 * 这里只打靶 `nextRevealLength` 的三条性质：
 *   1. 单调不减、不越过目标（不多吐一个字）；
 *   2. 积压越大单帧推进越多（跟得上快模型）；
 *   3. 积压超过上限时直接跳到尾部（断线补帧不慢放）。
 *
 * 运行：npx tsx scripts/verify-smooth-text.ts
 */
import { nextRevealLength, syntaxSafeLength, SMOOTH_FRAME_MS, SYNTAX_HOLD_MS } from '../src/hooks/useSmoothText';
import {
  advancePacing,
  arriveText,
  createPacing,
  graphemeBoundary,
  wordEdge,
  MAX_SNAPSHOT_MS,
  REVEAL_SPREAD_MS,
  spreadForBatch,
} from '../src/hooks/revealPacing';
import { splitMarkdownChunks } from '../src/answer/markdownChunks';

let pass = 0;
const fails: string[] = [];
function ok(cond: boolean, label: string, detail?: string) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    fails.push(label);
  }
}

console.log('\n[1] 单调不减、不越过目标');
{
  let prev = 0;
  let violations = 0;
  let overshoot = 0;
  // 目标以「不规则增量」推进：模拟网络包的忽大忽小
  const chunks = [3, 1, 1, 12, 2, 40, 5, 1, 1, 1, 90, 7];
  let target = 0;
  for (const c of chunks) {
    target += c;
    for (let i = 0; i < 30; i++) {
      const next = nextRevealLength(prev, target);
      if (next < prev) violations++;
      if (next > target) overshoot++;
      prev = next;
    }
  }
  ok(violations === 0, '从不回退', String(violations));
  ok(overshoot === 0, '从不越过目标（不会多吐字）', String(overshoot));
  ok(prev === target, '最终收敛到全文（不会永远差几个字）', `${prev}/${target}`);
}

console.log('\n[2] 积压越大推进越快');
{
  const small = nextRevealLength(100, 104) - 100; // 积压 4
  const mid = nextRevealLength(100, 130) - 100; // 积压 30
  const big = nextRevealLength(100, 340) - 100; // 积压 240
  ok(small >= 1, '积压 4 字时也在推进（慢模型不会看起来卡住）', String(small));
  ok(mid > small, '积压 30 字比积压 4 字推进得多', `${mid} > ${small}`);
  ok(big > mid, '积压 240 字推进得更多', `${big} > ${mid}`);
  // 30fps 下的吞吐：积压 30 字时一帧 10 字 ≈ 300 字/秒，够追上主流模型
  ok((mid / SMOOTH_FRAME_MS) * 1000 >= 200, '积压 30 字时吞吐 ≥ 200 字/秒', String(Math.round((mid / SMOOTH_FRAME_MS) * 1000)));
}

console.log('\n[3] 大积压不慢放');
{
  const shown = 100;
  const target = 3000; // 断线补帧一次冲进来
  const next = nextRevealLength(shown, target);
  ok(target - next <= 200, '积压 2900 字时直接跳到尾部附近（不做 3 分钟的慢放）', String(target - next));
  ok(next > shown, '跳帧仍然向前', `${shown} → ${next}`);
  // 跳完之后继续正常收敛
  let cur = next;
  for (let i = 0; i < 200 && cur < target; i++) cur = nextRevealLength(cur, target);
  ok(cur === target, '跳帧后仍在有限帧内收敛', String(cur));
}

console.log('\n[4] 边界');
{
  ok(nextRevealLength(0, 0) === 0, '空文本返回 0');
  ok(nextRevealLength(10, 10) === 10, '已追平时返回目标（幂等）');
  ok(nextRevealLength(20, 10) === 10, '目标变短时对齐目标（重新生成不卡住）', String(nextRevealLength(20, 10)));
  ok(nextRevealLength(0, 1) === 1, '只差 1 个字也要吐出来', String(nextRevealLength(0, 1)));
}

console.log('\n[5] 语法保护：未闭合结构内不揭示，闭合后放行');
{
  const safe = (text: string, n: number) => syntaxSafeLength(text, n);
  // 粗体 **
  ok(safe('**粗体**', 6) === 6, '闭合的 ** 完整揭示', String(safe('**粗体**', 6)));
  ok(safe('**粗体', 4) === 0, '未闭合的 ** 停在结构起点', String(safe('**粗体', 4)));
  ok(safe('前面**粗体', 6) === 2, '只回退到 ** 起点，前面的安全文字照常揭示', String(safe('前面**粗体', 6)));
  // 下划线 __
  ok(safe('__粗体__', 6) === 6, '闭合的 __ 完整揭示', String(safe('__粗体__', 6)));
  ok(safe('__粗体', 3) === 0, '未闭合的 __ 停在结构起点', String(safe('__粗体', 3)));
  // 行内反引号
  ok(safe('`code`', 6) === 6, '闭合的反引号完整揭示', String(safe('`code`', 6)));
  ok(safe('`code', 5) === 0, '未闭合的反引号停在结构起点', String(safe('`code', 5)));
  ok(safe('`a**b`', 6) === 6, '反引号内部的 ** 不参与配对', String(safe('`a**b`', 6)));
  // 方括号
  ok(safe('[链接](x)', 7) === 7, '闭合的 [ 完整揭示', String(safe('[链接](x)', 7)));
  ok(safe('见[链接', 4) === 1, '未闭合的 [ 停在结构起点', String(safe('见[链接', 4)));
  // 代码围栏
  ok(safe('```\ncode', 8) === 0, '未闭合的代码围栏不揭示', String(safe('```\ncode', 8)));
  ok(safe('```\ncode\n```', 12) === 12, '闭合的代码围栏完整揭示', String(safe('```\ncode\n```', 12)));
  ok(safe('```\na**b\n```', 12) === 12, '围栏内部的 ** 不参与配对', String(safe('```\na**b\n```', 12)));
  ok(safe('~~~\nx\n~~~', 9) === 9, '波浪线围栏同样处理', String(safe('~~~\nx\n~~~', 9)));
  // 非结构 / 边界
  ok(safe('a*b', 3) === 3, '单个 * 不是结构', String(safe('a*b', 3)));
  ok(safe('\\*\\*粗', 5) === 5, '转义的 ** 不参与配对', String(safe('\\*\\*粗', 5)));
  ok(safe('abc', 10) === 3, '候选长度不超过文本长度', String(safe('abc', 10)));
  ok(safe('', 0) === 0, '空文本返回 0');
  ok(SYNTAX_HOLD_MS === 400, '兜底时长为 400ms（不会让正文永久卡住）', String(SYNTAX_HOLD_MS));
}

console.log('\n[6] 到达节拍：按到达时间线性展开，晚到自动追平');
{
  const source = '中文正文逐字展开';
  let state = arriveText(createPacing('', 0), source, 0);
  ok(state.arrivals.length === 1, '首批到达登记一条批次');
  ok(advancePacing(state, 0).shown === 0, '到达瞬间不抢跑');
  const half = advancePacing(state, REVEAL_SPREAD_MS / 2);
  ok(half.shown > 0 && half.shown < source.length, '中途揭示一部分', `${half.shown}/${source.length}`);
  const done = advancePacing(state, REVEAL_SPREAD_MS);
  ok(done.shown === source.length, '到期时收敛到全文', `${done.shown}/${source.length}`);
  ok(done.arrivals.length === 0, '到期批次被清掉');

  // 第二批在 100ms 后到达：两批各自计时，后一批不应让前一批倒退
  let two = arriveText(createPacing('中文', 2), '中文正文', 100);
  two = arriveText(two, '中文正文逐字', 200);
  let prev = 2;
  for (let t = 100; t <= 1000; t += 16) {
    two = advancePacing(two, t);
    if (two.shown < prev) break;
    prev = two.shown;
  }
  ok(prev === 6, '多批叠加仍单调收敛', String(prev));
  ok(advancePacing(createPacing('abc', 0), 1000).shown === 0, '没有批次时不擅自推进');
  ok(advancePacing(createPacing('abc', 3), 1000).shown === 3, '已追平时幂等');

  // 2026-12-19 改：大块到达（整段返回通道）不再一帧跳到尾部，改为**有限时长平滑展开**。
  // 旧断言「积压 500 字立即跳到尾部附近」描述的正是「等半天后整块弹出」的缺陷本身。
  const huge = arriveText(createPacing('前'.repeat(100), 100), '前'.repeat(100) + '后'.repeat(500), 0);
  const early = advancePacing(huge, 16);
  ok(early.shown >= 100, '大块到达不倒退', String(early.shown));
  ok(early.shown < 200, '整段 500 字到达时 16ms 只揭示少量（不一帧弹出）', String(early.shown));
  const doneHuge = advancePacing(early, MAX_SNAPSHOT_MS);
  ok(doneHuge.shown === 600, '有限时长（≤ MAX_SNAPSHOT_MS）内收敛到全文', String(doneHuge.shown));
  ok(spreadForBatch(10) === REVEAL_SPREAD_MS, '小批量仍用 340ms 基础展开');
  ok(spreadForBatch(800) === MAX_SNAPSHOT_MS, '大批量展开时长封顶 MAX_SNAPSHOT_MS', String(spreadForBatch(800)));
  ok(spreadForBatch(300) > REVEAL_SPREAD_MS && spreadForBatch(300) < MAX_SNAPSHOT_MS, '中批量按时长线性放大', String(spreadForBatch(300)));
}

console.log('\n[9] 字素簇边界：不拆 emoji / 组合字符 / ZWJ / 国旗');
{
  const emoji = '你好😀世界'; // 😀 = 代理对，占 [2,4)
  ok(graphemeBoundary(emoji, 3) === 2, '代理对中间回退到高代理之前', String(graphemeBoundary(emoji, 3)));
  ok(graphemeBoundary(emoji, 4) === 4, '代理对之后是合法边界');
  ok(graphemeBoundary(emoji, 2) === 2, '代理对之前是合法边界');
  const combining = 'e\u0301x'; // e + 组合尖音符
  ok(graphemeBoundary(combining, 1) === 0, '组合重音不单独成帧', String(graphemeBoundary(combining, 1)));
  ok(graphemeBoundary(combining, 2) === 2, '组合字符之后是合法边界');
  const zwj = '👨\u200d👩\u200d👧!'; // 8 code units + '!'
  let badZwj = 0;
  for (let i = 1; i < zwj.length; i++) {
    const b = graphemeBoundary(zwj, i);
    if (b !== 0 && b !== 8 && b !== zwj.length) badZwj++;
  }
  ok(badZwj === 0, 'ZWJ 家庭 emoji 不在序列中间断开', String(badZwj));
  const flag = '🇨🇳x';
  ok(graphemeBoundary(flag, 2) === 0, '国旗（两个区域指示符）不在中间断开', String(graphemeBoundary(flag, 2)));
  ok(graphemeBoundary(flag, 4) === 4, '国旗之后是合法边界');
  // 节拍器全程不切代理对
  const src = '中文😀🎉🚀abc🙂组合e\u0301' + '字'.repeat(40);
  let st = arriveText(createPacing('', 0), src, 0);
  let split = 0;
  for (let t = 0; t <= 2000; t += 16) {
    st = advancePacing(st, t);
    const at = st.shown;
    if (at > 0 && at < src.length) {
      const prev = src.charCodeAt(at - 1);
      const cur = src.charCodeAt(at);
      if (prev >= 0xd800 && prev <= 0xdbff && cur >= 0xdc00 && cur <= 0xdfff) split++;
      if (cur === 0x200d) split++;
    }
  }
  ok(split === 0, '节拍器逐帧推进从不切在代理对/ZWJ 中间', String(split));
  ok(st.shown === src.length, '含 emoji 的文本最终收敛到全文', `${st.shown}/${src.length}`);
}

console.log('\n[7] 词边界：不把英文词拆成两半');
{
  ok(wordEdge('hello world', 3, true) === 5, '词已写完 → 整词放出', String(wordEdge('hello world', 3, true)));
  ok(wordEdge('hello', 3, true) === 0, '词还在末尾生长 → 先停在词首', String(wordEdge('hello', 3, true)));
  ok(wordEdge('hello', 3, false) === 5, '到期后不再扣留', String(wordEdge('hello', 3, false)));
  ok(wordEdge('中文abc', 2, true) === 2, '汉字逐字是边界，英文词从词首起算');
  ok(wordEdge('中文abc!', 2, true) === 5, '标点也是词的终点');
  ok(wordEdge('abc', 0, true) === 0 && wordEdge('abc', 3, false) === 3, '两端是幂等边界');
  ok(wordEdge('', 1, true) === 0, '空文本不越界');
}

console.log('\n[8] 块级增量切分：只在确定安全的边界下刀');
{
  const two = splitMarkdownChunks('第一段。\n\n第二段。');
  ok(two.split && two.head.includes('第一段') && two.tail === '第二段。', '两个段落切成 head + tail');

  const three = splitMarkdownChunks('第一段。\n\n第二段。\n\n第三段。');
  ok(three.split && three.head.includes('第二段') && three.tail === '第三段。', '多段时只切最后一刀');
  ok(three.tailStart > 0 && three.head.length + three.tail.length === '第一段。\n\n第二段。\n\n第三段。'.length, '切分点位置与原文对齐');

  const list = splitMarkdownChunks('- a\n\n- b\n\n正文');
  ok(!list.split, '松散列表不被劈开', JSON.stringify(list));

  const heading = splitMarkdownChunks('正文一段\n\n## 标题\n\n更多');
  ok(heading.split && heading.head.includes('## 标题') && heading.tail === '更多', '标题是新块边界');

  const fence = splitMarkdownChunks('前文\n\n```js\nconst a = 1\n```\n\n结尾');
  ok(fence.split && fence.head.includes('const a') && fence.tail === '结尾', '围栏内部不切，围栏结束后可切');

  const openFence = splitMarkdownChunks('第一段\n\n```js\nconst a = 1');
  ok(openFence.split && openFence.tail.includes('```'), '未闭合围栏留在增长块里');

  const refs = splitMarkdownChunks('正文\n\n[x]: https://example.com\n\n更多');
  ok(!refs.split, '跨块引用定义时整篇回退');
  ok(!splitMarkdownChunks('<div>\nhi\n</div>\n\n更多').split, '顶层 HTML 时整篇回退');
  ok(!splitMarkdownChunks('只有一段').split, '单段不切');
  ok(!splitMarkdownChunks('').split, '空文本不切');
}

console.log(`\n${pass}/${pass + fails.length} 通过`);
if (fails.length) {
  console.error(`\n失败：\n - ${fails.join('\n - ')}`);
  process.exit(1);
}
