/**
 * 双语发布说明闸门（纯离线，挂进 verify:ui）。
 *
 * 守的是「GitHub Release 正文与 latest.json.notes 自动中英双段」这条契约：
 *   - 生成器纯函数：分栏解析、提交标题 [EN: ...] 提取、中英两段拼装、英文缺失诚实占位
 *   - CLI 集成：真实写临时文件跑生成器，断言产物内容
 *   - 工作流契约：release-update.yml 调生成器、提供 notes_en 入口、把同一份
 *     release-notes.md 同时喂给 gh release 与 update:build，且不再重复加版本前缀
 *
 * 断言纪律：肯定式与否定式成对；反向探针证明解析器漏掉分栏标记时会变红。
 * 运行：node scripts/verify-release-notes-i18n.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  EN_MARKER,
  splitBilingualNotes,
  extractEnglishFromCommits,
  buildBilingualReleaseNotes,
  englishFallback,
} from './build-release-notes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GEN = path.join(ROOT, 'scripts', 'build-release-notes.mjs');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'release-update.yml');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    console.error(`  ✗ ${name}: ${e.message.split('\n')[0]}`);
  }
}

const zhBody = '## 新功能\n- 启动自动刷新模型清单\n- 登录卡收敛与折叠区优化';
const enBody = '## New features\n- Startup model catalog refresh\n- Login card layout cleanup';

check('分栏标记 <!-- OPC-I18N:EN --> 拆分中英两段', () => {
  const r = splitBilingualNotes(`${zhBody}\n\n${EN_MARKER}\n\n${enBody}`);
  assert.equal(r.zh.includes('启动自动刷新模型清单'), true);
  assert.equal(r.zh.includes('Startup model catalog refresh'), false);
  assert.equal(r.en.includes('Startup model catalog refresh'), true);
  assert.equal(r.en.includes('启动自动刷新模型清单'), false);
});

check('## English 标题同样可拆分（大小写不敏感）', () => {
  const r = splitBilingualNotes(`${zhBody}\n\n## English Release Notes\n\n${enBody}`);
  assert.equal(r.zh.includes('启动自动刷新模型清单'), true);
  assert.equal(r.en.includes('Startup model catalog refresh'), true);
});

check('纯中文 notes 不产生英文段（否定式配肯定式）', () => {
  const r = splitBilingualNotes(zhBody);
  assert.equal(r.zh.includes('启动自动刷新模型清单'), true);
  assert.equal(r.en, null);
  const bad = splitBilingualNotes(`${zhBody}\n\n${enBody}`);
  assert.equal(bad.en, null, '没有标记时不得凭空把英文正文当显式英文段');
});

check('提交标题 [EN: ...] 提取英文条目并忽略普通行', () => {
  const commits = [
    '- feat(remote-relay): 批次 3 实现 [EN: Batch 3 implementation]',
    '- fix: 修复审批竞态',
    '- docs: 本地文档 [EN: Local docs]',
  ].join('\n');
  const en = extractEnglishFromCommits(commits);
  assert.equal(en, '- Batch 3 implementation\n- Local docs');
  assert.equal(extractEnglishFromCommits('- fix: 中文提交'), null);
});

check('双段正文含版本号前缀 + 中文标题 + 英文标题，且不重复版本一级标题', () => {
  const r = buildBilingualReleaseNotes({
    version: '1.0.36',
    zh: `# OPC Agent v1.0.36\n\n${zhBody}`,
    en: enBody,
  });
  assert.equal(r.hasEnglish, true);
  assert.equal(r.body.startsWith('OPC Agent v1.0.36\n'), true);
  assert.equal(r.body.includes('\n## 中文\n'), true);
  assert.equal(r.body.includes('\n## English\n'), true);
  assert.equal(r.body.includes(zhBody), true);
  assert.equal(r.body.includes(enBody), true);
  assert.equal(r.body.includes('# OPC Agent v1.0.36'), false, '不得重复一级标题');
  assert.equal(r.warnings.length, 0);
});

check('英文缺失时输出诚实占位而不伪造翻译', () => {
  const r = buildBilingualReleaseNotes({ version: '1.0.36', zh: zhBody, en: null });
  assert.equal(r.hasEnglish, false);
  assert.ok(r.warnings.includes('no-english-source'));
  assert.equal(r.body.includes('English release notes are not yet available'), true);
  assert.equal(r.body.includes('v1.0.36'), true);
  assert.equal(r.body.includes('README.en.md'), true);
  assert.equal(r.body.includes('Startup model catalog refresh'), false, '占位段不得混入未提供的英文正文');
  assert.equal(englishFallback('1.0.36').includes('v1.0.36'), true);
});

check('CLI 真实落盘：文件输入 → 双语 release-notes.md', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-rn-i18n-'));
  try {
    const zhFile = path.join(dir, 'zh.md');
    const commitsFile = path.join(dir, 'commits.txt');
    const out = path.join(dir, 'release-notes.md');
    fs.writeFileSync(zhFile, `# OPC Agent v1.0.36\n\n${zhBody}\n`, 'utf8');
    fs.writeFileSync(commitsFile, '- feat: 模型目录刷新 [EN: Model catalog refresh]\n', 'utf8');
    const stdout = execFileSync(process.execPath, [
      GEN, '--version', '1.0.36', '--zh-file', zhFile,
      '--commits-file', commitsFile, '--out', out,
    ], { encoding: 'utf8' });
    const written = fs.readFileSync(out, 'utf8');
    assert.equal(written.startsWith('OPC Agent v1.0.36\n'), true);
    assert.equal(written.includes('## 中文\n'), true);
    assert.equal(written.includes('## English\n'), true);
    assert.equal(written.includes('启动自动刷新模型清单'), true);
    assert.equal(written.includes('- Model catalog refresh'), true);
    assert.equal(written.startsWith('\uFEFF'), false, '不得带 UTF-8 BOM');
    assert.equal(stdout.includes('::group::发布说明'), true);
    assert.equal(stdout.includes('::warning::'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('CLI 英文缺失时给出 ::warning:: 且仍产出可发版正文', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-rn-i18n-'));
  try {
    const zhFile = path.join(dir, 'zh.md');
    const out = path.join(dir, 'release-notes.md');
    fs.writeFileSync(zhFile, zhBody, 'utf8');
    const stdout = execFileSync(process.execPath, [
      GEN, '--version', '1.0.36', '--zh-file', zhFile, '--out', out,
    ], { encoding: 'utf8' });
    assert.equal(stdout.includes('::warning::'), true);
    const written = fs.readFileSync(out, 'utf8');
    assert.equal(written.includes('## English\n'), true);
    assert.equal(written.includes('English release notes are not yet available'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('工作流契约：生成器接线、notes_en 入口、同一说明文件供 Release 与更新清单共用', () => {
  const wf = fs.readFileSync(WORKFLOW, 'utf8');
  assert.equal(wf.includes('build-release-notes.mjs'), true);
  assert.equal(wf.includes('notes_en:'), true);
  assert.equal(wf.includes('--notes-file release-notes.md'), true);
  assert.equal(wf.includes('--notes-file release-notes.md') && wf.includes('gh release create'), true);
  assert.equal(wf.includes('$body = "OPC Agent v$($env:VERSION)`n`n"'), false, '生成器已加版本前缀，工作流不得再加一遍');
  assert.equal(wf.includes('$realLines = @($notes -split "`n"'), true, '中文原文仍需保留「至少两行」门禁，防止退化成空说明');
});

console.log(`\n═══ 结果：${pass} 通过 / ${fail} 失败 ═══`);
if (fail > 0) process.exit(1);
