import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  changedFilesMatch,
  classifyResult,
  globToRegExp,
  parseGateMarker,
  runnerExitCode,
  selectGates,
  validateManifest,
} from '../../scripts/gate.mjs';

const readJson = (rel: string) =>
  JSON.parse(readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8'));

const manifest = readJson('scripts/gates.json');
const pkg = readJson('package.json');
const registry = readJson('scripts/gate-registry.json');

describe('闸门 runner：GATE 末行判定', () => {
  it('取最后一条 GATE 末行，忽略正文里的同形文字与尾随噪声', () => {
    expect(parseGateMarker('前面提到 GATE:pass 只是说明\nGATE:skip\n\n')).toBe('skip');
    expect(parseGateMarker('GATE:pass\r\nGATE:fail\r\n')).toBe('fail');
    expect(parseGateMarker('没有末行')).toBeNull();
  });

  it('退出码优先；有 fail 就是 fail，skip 不会被悄悄算成 pass', () => {
    expect(classifyResult({ code: 0, output: 'GATE:pass' })).toEqual({ status: 'pass', marker: 'pass', legacy: false });
    expect(classifyResult({ code: 0, output: 'GATE:skip' }).status).toBe('skip');
    expect(classifyResult({ code: 1, output: 'GATE:skip' }).status).toBe('fail');
    expect(classifyResult({ code: 0, output: 'GATE:fail' }).status).toBe('fail');
  });

  it('历史闸门没有 GATE 末行时按退出码判，但标记 legacy 以便治理', () => {
    expect(classifyResult({ code: 0, output: '42/42 通过' })).toEqual({ status: 'pass', marker: null, legacy: true });
    expect(classifyResult({ code: 1, output: '崩了' })).toEqual({ status: 'fail', marker: null, legacy: false });
  });

  it('runner 退出码：pass=0 / fail=1 / 未放行的 skip=2', () => {
    expect(runnerExitCode({ pass: 3 })).toBe(0);
    expect(runnerExitCode({ pass: 2, fail: 1 })).toBe(1);
    expect(runnerExitCode({ pass: 2, skip: 1 })).toBe(2);
    expect(runnerExitCode({ pass: 2, skip: 1 }, true)).toBe(0);
    expect(runnerExitCode({ fail: 1, skip: 1 })).toBe(1);
  });
});

describe('闸门 runner：改动路径匹配', () => {
  it('** 跨目录、* 不跨目录', () => {
    expect(globToRegExp('src/**').test('src/a/b.ts')).toBe(true);
    expect(globToRegExp('src/**/*.ts').test('src/a/b.ts')).toBe(true);
    expect(globToRegExp('src/**/*.ts').test('src/a/b.md')).toBe(false);
    expect(globToRegExp('*.md').test('docs/a.md')).toBe(false);
    expect(globToRegExp('*.md').test('CHANGELOG.md')).toBe(true);
  });

  it('Windows 反斜杠路径也能命中', () => {
    expect(changedFilesMatch(['src\\hooks\\useChat.ts'], ['src/**'])).toBe(true);
    expect(changedFilesMatch(['server\\db.ts'], ['src/**'])).toBe(false);
  });
});

describe('闸门 runner：清单契约与选门', () => {
  it('真实 gates.json 与 package.json / gate-registry.json 一致', () => {
    expect(validateManifest(manifest, pkg, registry)).toEqual([]);
  });

  it('清单写坏（幽灵脚本 / 重复档位 / 未知分类）必须报出来', () => {
    const ghost = JSON.parse(JSON.stringify(manifest));
    ghost.tiers.static.scripts[0] = 'verify:zz-not-exist';
    expect(validateManifest(ghost, pkg, registry).join(' ')).toContain('不存在的 npm 脚本');

    const duplicate = JSON.parse(JSON.stringify(manifest));
    duplicate.tiers.offline.scripts.push('test:unit');
    expect(validateManifest(duplicate, pkg, registry).join(' ')).toContain('同时写在多个档位');

    const badCategory = JSON.parse(JSON.stringify(manifest));
    badCategory.tiers.offline.fromRegistryCategories = ['whatever'];
    expect(validateManifest(badCategory, pkg, registry).join(' ')).toContain('不存在的分类');
  });

  it('offline 档从 registry 分类展开，不维护第二份名单', () => {
    const { ids, sources } = selectGates({ manifest, pkg, registry, tier: 'offline' });
    expect(ids.length).toBe(Object.values(registry.entries).filter((e: any) => e.category === 'offline-unit').length);
    expect(ids).toContain('verify:usage');
    expect([...sources.get('verify:usage')]).toContain('registry:offline-unit');
  });

  it('--changed 只增不减：档位脚本保留，命中规则追加，未命中不追加', () => {
    const baseArgs = { manifest, pkg, registry, tier: 'static', changedFiles: [] };
    const plain = selectGates(baseArgs).ids;
    expect(plain).toEqual(manifest.tiers.static.scripts);

    const hit = selectGates({ ...baseArgs, changedFiles: ['server/db.ts'] }).ids;
    expect(hit).toEqual([...plain, 'verify:a122-stop', 'verify:session']);

    // 未命中任何规则时只剩档位脚本；changed.always 与档位脚本重合要去重
    const miss = selectGates({ ...baseArgs, changedFiles: ['docs/readme.md'] }).ids;
    expect(miss).toEqual(plain);

    // 换一个不含 gate-registry 的档位，才能看出 changed.always 确实补了它
    const always = selectGates({ ...baseArgs, tier: 'env', changedFiles: ['docs/readme.md'] }).ids;
    expect(always).toContain('verify:gate-registry');
    expect(always.filter(id => id === 'verify:gate-registry')).toHaveLength(1);

    const explicit = selectGates({ ...baseArgs, explicit: ['verify:session'] }).ids;
    expect(explicit).toEqual([...plain, 'verify:session']);
  });
});
