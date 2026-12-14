/**
 * 定向回归断言：普通叙述段落不得被升级成命令 / 路径清单卡。
 *
 * 这不是 `verify:*` 闸门，不接入 verify:ui。它只覆盖 327f62a 引入、2026-12-14
 * 用户截图暴露的那一个错误：交接报告这类自然语言里反引号密度很高，旧逻辑会
 * 把整段正文替换成 codelist，渲染层再显示「展开全部 / 收起 / 原文（Markdown）」。
 *
 * 运行：npx tsx scripts/check-answer-codelist-regression.ts
 */
import assert from 'node:assert/strict';
import { planAnswer, type AnswerSegment } from '../src/answer/renderPlan.ts';

const HANDOFF_LIKE_PROSE = `开发状态完成。待排：当前分支 \`8322112\` > 2026-12-14 09:58（WORKING 中 27'）上，\`658de45\` 已把 deveco 接进定义表，但打包预览暴露真缺陷：UI 图标与资料页全对，探测却报「需要修复 · 无法解析该命令的启动垫片」。根因是 deveco 的 npm \`.cmd\` 垫片指向无扩展名 node 入口 \`node_modules\\@deveco\\deveco-code\\bin\\deveco\`，而 \`probe.ts\` 的 \`SHIM_JS_RE\` / \`SHIM_BIN_RE\` 强制要扩展名，原样返回 \`.cmd\` 后 \`isUnresolvedShim\` 判真。取证链为「修前 \`deveco.CMD\` → 真跑 \`spawn EINVAL\`；修后 \`code=0 / 0.3.1-stable\`」。只读核查还看到 \`git log -3\`、\`origin/main\`、\`git diff ba27f58..HEAD --name-only\`、\`data/\`、\`hooks:install\`、\`verify:model-catalog\` 这些变更，待提交清单很长，不要把这些反引号片段抽成命令清单。`;

function assertPlainMarkdown(label: string, text: string): void {
  for (const streaming of [false, true]) {
    const segments: AnswerSegment[] = planAnswer(text, { streaming });
    assert.equal(
      segments.length,
      1,
      `${label} streaming=${streaming}: 应只有一个 md 段，实际 ${JSON.stringify(segments.map(s => s.kind))}`,
    );
    assert.equal(segments[0]?.kind, 'md', `${label} streaming=${streaming}: 段类型必须是 md`);
    assert.equal(
      (segments[0] as Extract<AnswerSegment, { kind: 'md' }> | undefined)?.text,
      text,
      `${label} streaming=${streaming}: 正文必须逐字保留`,
    );
  }

  const serialized = JSON.stringify(planAnswer(text, { streaming: false }));
  for (const forbidden of ['codelist', '展开全部', '收起', '原文（Markdown）']) {
    assert.ok(!serialized.includes(forbidden), `${label}: 不应出现 ${forbidden}`);
  }
}

// 用户截图同型 fixture：叙述段落，不是清单。
assertPlainMarkdown('交接报告叙述正文', HANDOFF_LIKE_PROSE);

// 更极端的 commit hash / flag 密度，也不能因为「像命令」就吞掉整段正文。
assertPlainMarkdown(
  'commit 与 flag 密集叙述',
  `当前工作区干净，\`8322112\` 与 \`658de45\` 均已本地提交；\`origin/main\` 落后两笔。未做项包括 \`codex --version\` 的 \`spawn EINVAL\`、\`claude/gemini\` 垫片引用缺失、\`extensions/targets.ts\` 未加 \`deveco\`、\`cliConfiguredModels\` env 表未同步。打包参数 \`--noproxy '*'\` 与 \`CODEBUDDY_SAFE_DELETE_ENABLED=0\` 只用于构建环境，不属于正文清单。`,
);

// 正向对照：其它既有升级能力不能被这次熔断一起关掉。
const table = planAnswer('| 文件 | 角色 |\n| --- | --- |\n| a.txt | 文档 |\n| b.txt | 配置 |\n');
assert.equal(table[0]?.kind, 'table', '严格 GFM 表仍应升级成表格卡');

const codeRef = planAnswer('src/answer/renderPlan.ts L128–L176 +12 −3\n');
assert.equal(codeRef[0]?.kind, 'coderef', '严格代码改动行仍应升级成代码改动卡');

console.log('ALL_OK: 叙述型高密度反引号正文保持 md；表格与代码改动卡未受影响');
