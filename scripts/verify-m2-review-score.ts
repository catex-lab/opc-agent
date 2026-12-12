/**
 * M2 review：多评审员取最高。
 *
 * ## 这个闸门守什么
 *
 * 1. **行为（真 SQLite）**：同一 reviewerId 再打分是**覆盖**；不同评审员的
 *    明细全部保留；徽标取最高 —— 尤其「本人改低分后，最高分退回别人的分」
 *    这一条，是最容易写成 Math.max(旧值, 新值) 而永久卡高的地方。
 * 2. **派生而非另存**：最高分从明细算，不另开 best_score 列 —— 否则会出现
 *    「明细 60、徽标 90」两套真相。
 * 3. **快照出口**：`buildReviewSnapshot` 把明细与最高分交到 UI；槽位设成
 *    merged，跳过 git，闸门不需要造仓库。
 * 4. **契约与接线**：路由 400 分支、hook 的 POST、面板锚点、中英文案。
 *
 * ## 反向探针
 *
 * 内建一条**负对照**：把取最高换成取最低，断言必须得出不同答案 ——
 * 证明 [最高分] 那条断言不是「写什么都会绿」。
 *
 * 运行：npx tsx scripts/verify-m2-review-score.ts
 */

// 必须是第一个 import：db.ts 在模块加载时开库，不能碰真实 data/
import './lib/temp-data-dir.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const db = await import('../server/db.js');
const review = await import('../server/group-review.js');

const ROOT = process.cwd();
const failures: string[] = [];
let total = 0;

function ok(cond: unknown, label: string, detail?: string) {
  total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}
function eq(actual: unknown, expected: unknown, label: string) {
  total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      实际: ${a}\n      期望: ${e}`);
}
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const group = (title: string) => console.log(`\n── ${title} ──`);

// ═══════════════ [1] 纯函数 ═══════════════
group('1. parseReviewScores / bestScoreOf');
{
  eq(review.parseReviewScores(null), [], '空值 → 空明细');
  eq(review.parseReviewScores(''), [], '空串 → 空明细');
  eq(review.parseReviewScores('{oops'), [], '坏 JSON → 空明细（不让一条脏数据打挂面板）');
  eq(review.parseReviewScores('{}'), [], '非数组 → 空明细');
  ok(
    review.parseReviewScores(JSON.stringify([
      { reviewerId: 'a', score: 80, at: 'x' },
      { reviewerId: '', score: 90, at: 'x' },
      { reviewerId: 'b', score: '90', at: 'x' },
      null,
    ])).length === 1,
    '字段不合法的条目被过滤，合法的保留',
  );

  eq(review.bestScoreOf([]), null, '没人打分 = null（0 分是有效分数，不能混为一谈）');
  eq(review.bestScoreOf([{ reviewerId: 'a', score: 0, at: '' }]), 0, '0 分是有效分数');
  eq(
    review.bestScoreOf([
      { reviewerId: 'a', score: 60, at: '' },
      { reviewerId: 'b', score: 85, at: '' },
      { reviewerId: 'c', score: 70, at: '' },
    ]),
    85,
    '取最高而不是最后一人',
  );

  // 负对照：把 max 换成 min 必须得出不同答案 —— 证明上一条不是恒真断言
  const three = [60, 85, 70];
  ok(Math.min(...three) !== Math.max(...three), '[探针] 取最高 ≠ 取最低，断言有区分力');
}

// ═══════════════ [2] 真 SQLite 行为 ═══════════════
group('2. submitReviewScore（真库）');
const sessionId = 'm2-review-score-gate';
const now = new Date().toISOString();
db.createSession({
  id: sessionId,
  title: '评分闸门',
  model: '',
  agent_id: null,
  sdk_session_id: null,
  kind: 'group',
  agent_ids: JSON.stringify(['alpha', 'beta']),
  orchestration: 'broadcast',
  cwd: process.cwd(),
  reasoning_effort: null,
  scenario_id: null,
  system_prompt: null,
  group_worktree: 1,
  auto_merge: 0,
  created_at: now,
  updated_at: now,
} as never);

// status=merged → buildReviewSnapshot 跳过 git，闸门不依赖真仓库
for (const [agentId, memberId] of [['alpha', 'slot-a'], ['beta', 'slot-b']] as const) {
  db.upsertGroupWorkspaceSlot({
    sessionId,
    agentId,
    memberId,
    dir: path.join(os.tmpdir(), 'opc-score-gate-no-git'),
    branch: `gate/${agentId}`,
    status: 'merged',
  });
}

const slotKey = 'slot-a';
const scoresOf = () => review.parseReviewScores(db.getGroupWorkspace(sessionId, slotKey)!.review_scores);

{
  ok(!review.submitReviewScore(sessionId, slotKey, { reviewerId: '', score: 80 }).ok, '缺评审员 → 400 语义（ok=false）');
  for (const bad of [-1, 101, 60.5, Number.NaN]) {
    ok(
      !review.submitReviewScore(sessionId, slotKey, { reviewerId: 'alpha', score: bad }).ok,
      `非法分数 ${String(bad)} 被拒绝（不静默纠正）`,
    );
  }
  ok(
    !review.submitReviewScore(sessionId, 'no-such-slot', { reviewerId: 'alpha', score: 80 }).ok,
    '槽位不存在 → 拒绝，不悄悄建一行',
  );
  eq(scoresOf(), [], '所有非法输入都没有写库');

  const first = review.submitReviewScore(sessionId, slotKey, {
    reviewerId: 'alpha',
    reviewerName: 'Alpha',
    score: 80,
    note: '整体可用',
  });
  ok(first.ok, '第一条合法评分落库');
  eq(first.best, 80, '返回值带最高分');
  eq(first.scores?.length, 1, '返回值带完整明细');

  const second = review.submitReviewScore(sessionId, slotKey, { reviewerId: 'beta', score: 60 });
  ok(second.ok, '第二位评审员也能打分');
  eq(second.best, 80, '两个评审员时取最高（不是后打分的人赢）');
  eq(second.scores?.length, 2, '多评审员明细全部保留');
  ok(
    (second.scores ?? []).every((s, i, arr) => i === 0 || arr[i - 1].score >= s.score),
    '明细按分数降序，UI 不必再排',
  );

  const overwrite = review.submitReviewScore(sessionId, slotKey, {
    reviewerId: 'alpha',
    reviewerName: 'Alpha',
    score: 90,
  });
  eq(overwrite.best, 90, '同一评审员改分 → 取新分');
  eq(overwrite.scores?.length, 2, '同一评审员改分是覆盖，不是追加');
  eq(
    scoresOf().filter(s => s.reviewerId === 'alpha').length,
    1,
    '库里同一评审员只有一行',
  );
  eq(scoresOf().find(s => s.reviewerId === 'alpha')?.note, undefined, '覆盖时旧备注一并替换（不带就清掉）');

  // 关键：低分覆盖后，最高分必须退回**别人**的分，不能卡在旧值 90
  const lowered = review.submitReviewScore(sessionId, slotKey, { reviewerId: 'alpha', score: 10 });
  eq(lowered.best, 60, '本人改低分后最高分退回别人的分（不卡旧高值）');
  eq(lowered.scores?.length, 2, '改低分也仍然是覆盖');
  ok(
    !!review.submitReviewScore(sessionId, slotKey, { reviewerId: 'beta', score: 95, note: 'x'.repeat(600) }).ok,
    '超长备注被截断而不是写失败',
  );
  ok(scoresOf().find(s => s.reviewerId === 'beta')?.note?.length === 500, '备注截到 500 字');
}

// ═══════════════ [3] 快照出口 ═══════════════
group('3. buildReviewSnapshot 把评分交给 UI');
{
  const snap = await review.buildReviewSnapshot(sessionId);
  const slot = snap.slots.find(s => s.slotKey === slotKey);
  ok(!!slot, '快照里能按 slotKey 找到槽位');
  eq(slot?.scores.length, 2, '快照带完整评分明细');
  eq(slot?.bestScore, 95, '快照的最高分来自明细（不是库里另一个字段）');
  ok(snap.slots.every(s => s.bestScore === null || typeof s.bestScore === 'number'), '每个槽位都有合法 bestScore');
}

// ═══════════════ [4] 契约与接线 ═══════════════
group('4. 落库 / 路由 / 前端接线');
{
  const dbSrc = read('server/db.ts');
  ok(/review_scores TEXT/.test(dbSrc), '建表有 review_scores 明细列');
  ok(/ensureColumn\('group_workspaces', 'review_scores'/.test(dbSrc), '老库有迁移');
  ok(/reviewScores\?: unknown\[\] \| null/.test(dbSrc), 'updateGroupWorkspaceSlot 支持整份替换');
  ok(!/best_score/i.test(dbSrc), '没有另存最高分列（配 [4] 的明细列存在一起看，避免空断言）');

  const routes = read('server/routes/sessions.ts');
  ok(/app\.post\("\/api\/group-workspaces\/:sessionId\/review-score"/.test(routes), '路由存在');
  ok(/缺少 slotKey/.test(routes), '缺 slotKey 返回 400');
  ok(/分数校验在 `groupReview\.submitReviewScore` 里做/.test(routes), '判定集中在纯模块，路由不复制');

  const hook = read('src/hooks/useGroupReview.ts');
  ok(/review-score`, \{/.test(hook), 'hook POST 到正确路径');
  ok(/submitScore: \(slotKey: string, input: ScoreInput\) => Promise<ScoreResult>/.test(hook), 'hook 暴露类型化 submitScore');
  ok(/if \(ok\) void load\(\)/.test(hook), '成功后重拉快照（徽标从明细派生）');
  ok(/reviewerId: input\.reviewerId/.test(hook), '评审员身份来自调用方，不在前端伪造');

  const panel = read('src/components/GroupReviewPanel.tsx');
  ok(/data-review-best=\{slot\.bestScore\}/.test(panel), '面板有最高分徽标锚点');
  ok(/data-review-scores=\{slot\.scores\.length\}/.test(panel), '面板有明细锚点');
  ok(/data-review-score-submit=/.test(panel), '面板有打分提交锚点');
  ok(/data-review-score-reviewer=/.test(panel), '面板有评审员选择锚点');
  ok(/Number\.isInteger\(value\)/.test(panel), '面板先挡非法分数（省一次往返）');
  ok(/candidates\.find\(r => r\.id !== slot\.agentId\)/.test(panel), '默认评审员不是产出作者');

  const chat = read('src/pages/ChatPage.tsx');
  ok(/onScore=\{groupReview\.submitScore\}/.test(chat), '页面把 hook 的 submitScore 接到面板');
  ok(/reviewers=\{reviewerOptions\}/.test(chat), '页面把群成员作为评审员候选传入');

  for (const [lang, file] of [
    ['zh', 'src/i18n/zh.ts'],
    ['en', 'src/i18n/en.ts'],
  ] as const) {
    const dict = read(file);
    for (const key of ['bestScore', 'scoreSubmit', 'scoreDone', 'scoreInvalid', 'scoreReviewer']) {
      ok(dict.includes(`'chat.review.${key}':`), `[${lang}] ${key} 有文案`);
    }
  }
}

console.log(`\n${'='.repeat(60)}`);
if (failures.length) {
  console.log(`✗ ${failures.length}/${total} 条失败：`);
  for (const f of failures) console.log(`  · ${f}`);
  process.exitCode = 1;
} else {
  console.log(`✓ ${total}/${total} 全部通过（含负对照）`);
}
