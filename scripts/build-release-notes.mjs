/**
 * 双语发布说明生成器（供 .github/workflows/release-update.yml 调用）。
 *
 * 目标：一次生成 `release-notes.md`，同时供 `gh release create/upload` 与
 * `npm run update:build -- --notes-file release-notes.md` 使用 —— 于是 GitHub
 * Release 正文与签名后的 `latest.json.notes` 天然一致，都是中英两段。
 *
 * 英文来源优先级（取第一个非空者，绝不伪造翻译）：
 *   1. `--en-file`                     —— workflow_dispatch 的 notes_en 或 v<tag>.en.md
 *   2. `--zh-file` 内的分栏标记        —— `<!-- OPC-I18N:EN -->` 或独立行 `## English`
 *   3. `--commits-file` 中的 `[EN: ...]` —— 提交标题约定：`- 中文说明 [EN: English]`
 *   4. 都没有 —— 输出诚实的英文占位摘要（版本号 + 中文段指引 + 英文 README 链接），
 *      并返回 warnings 供 CI 打 `::warning::`，提醒维护者补英文；不把中文硬翻成英文。
 *
 * 运行：
 *   node scripts/build-release-notes.mjs \
 *     --version 1.0.36 --zh-file <file> [--en-file <file>] [--commits-file <file>] \
 *     --out release-notes.md
 */

import fs from 'node:fs';
import path from 'node:path';

export const EN_MARKER = '<!-- OPC-I18N:EN -->';
export const EN_HEADING_RE = /^##\s+English(?:\s+Release\s+Notes)?\s*$/i;
export const COMMIT_EN_RE = /^-\s+(.+?)\s+\[EN:\s*(.+?)\]\s*$/;

function readArg(args, name) {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return null;
  const val = args[i + 1];
  return val && !val.startsWith('--') ? val : null;
}

function readFileOrEmpty(file) {
  return file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

/** 去掉 UTF-8 BOM 与首尾空行 */
export function clean(text) {
  return String(text ?? '').replace(/^\uFEFF/, '').trim();
}

/** 去掉与版本号重复的顶层一级标题（沿用原 workflow 的规则） */
export function stripVersionHeading(text, version) {
  const lines = clean(text).split(/\r?\n/);
  if (lines.length > 1 && /^#\s/.test(lines[0]) && lines[0].includes(version)) {
    return lines.slice(1).join('\n').trim();
  }
  return clean(text);
}

/** 从单份 notes 中拆出中文段与显式英文段；无英文段时 en 为 null */
export function splitBilingualNotes(raw) {
  const text = clean(raw);
  if (!text) return { zh: '', en: null };

  const markerIdx = text.indexOf(EN_MARKER);
  if (markerIdx >= 0) {
    return {
      zh: text.slice(0, markerIdx).trim(),
      en: clean(text.slice(markerIdx + EN_MARKER.length)) || null,
    };
  }

  const lines = text.split(/\r?\n/);
  const headingIdx = lines.findIndex(l => EN_HEADING_RE.test(l.trim()));
  if (headingIdx >= 0) {
    return {
      zh: lines.slice(0, headingIdx).join('\n').trim(),
      en: clean(lines.slice(headingIdx + 1).join('\n')) || null,
    };
  }
  return { zh: text, en: null };
}

/** 从 `git log --pretty=format:'- %s'` 行里提取 `[EN: ...]` 英文标题 */
export function extractEnglishFromCommits(raw) {
  const lines = clean(raw).split(/\r?\n/);
  const en = [];
  for (const line of lines) {
    const m = COMMIT_EN_RE.exec(line.trim());
    if (m) en.push(`- ${m[2].trim()}`);
  }
  return en.length ? en.join('\n') : null;
}

/** 英文缺失时的诚实占位（不编造翻译） */
export function englishFallback(version) {
  return [
    'English release notes are not yet available for this version.',
    '',
    `- Version: v${version}`,
    '- Detailed changes: see the Chinese section above',
    '- English README: https://github.com/catex-lab/opc-agent/blob/main/README.en.md',
  ].join('\n');
}

/**
 * 组装中英双段正文。
 * 返回 { body, hasEnglish, warnings, zh, en }。
 */
export function buildBilingualReleaseNotes({ version, zh, en = null, warnings = [] }) {
  const zhPart = stripVersionHeading(zh, version);
  const enPart = clean(en);
  const hasEnglish = enPart.length > 0;
  const finalEn = hasEnglish ? enPart : englishFallback(version);
  const notes = hasEnglish ? [...warnings] : [...warnings, 'no-english-source'];

  const body = [
    `OPC Agent v${version}`,
    '',
    '## 中文',
    '',
    zhPart || '（无中文发布说明）',
    '',
    '## English',
    '',
    finalEn,
    '',
  ].join('\n');

  return { body, hasEnglish, warnings: notes, zh: zhPart, en: finalEn };
}

export function main(argv = process.argv.slice(2)) {
  const version = readArg(argv, 'version');
  const zhFile = readArg(argv, 'zh-file');
  const enFile = readArg(argv, 'en-file');
  const commitsFile = readArg(argv, 'commits-file');
  const out = readArg(argv, 'out');
  if (!version || !zhFile || !out) {
    console.error('用法：build-release-notes.mjs --version <ver> --zh-file <file> [--en-file <file>] [--commits-file <file>] --out <file>');
    return 1;
  }

  const zhRaw = readFileOrEmpty(zhFile);
  const explicitEn = readFileOrEmpty(enFile);
  const split = splitBilingualNotes(zhRaw);
  const zh = split.zh || stripVersionHeading(zhRaw, version);
  const en = clean(explicitEn) || split.en || extractEnglishFromCommits(readFileOrEmpty(commitsFile));

  const result = buildBilingualReleaseNotes({ version, zh, en });
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, result.body, 'utf8');

  console.log(`发布说明来源：${zhFile}${en ? ' + 英文来源' : '（英文缺失，使用占位摘要）'}`);
  console.log('::group::发布说明');
  console.log(result.body.trim());
  console.log('::endgroup::');
  if (!result.hasEnglish) {
    console.log('::warning::本版未提供英文发布说明；可在 notes 中用 <!-- OPC-I18N:EN --> 分栏、提交标题加 [EN: ...]，或在 workflow_dispatch 传 notes_en');
  }
  return 0;
}

if (process.argv[1] && path.basename(process.argv[1]) === 'build-release-notes.mjs') {
  process.exit(main());
}
