/**
 * SDK 多账号（server/sdk-accounts.ts）单测。
 *
 * ⚠️ 隔离的关键在**导入时机**：`server/paths.ts` 的 `dataDirPath` 是模块加载时
 * 算出来的常量，所以「先 import、再改 OPC_DATA_DIR」等于没改 —— 那会把真实
 * `data/` 当成测试目录（本文件初版就踩了这个坑：断言读到用户真实账号，且一旦
 * 通过就会往真实 data/ 里写账号）。正确做法是先设环境变量、`vi.resetModules()`
 * 再动态 import，让 paths 用临时目录重新求值。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type SdkAccounts = typeof import('../../server/sdk-accounts.js');

describe('sdk-accounts', () => {
  let tmpDir: string;
  let prevDataDir: string | undefined;
  let mod: SdkAccounts;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-sdk-acc-'));
    prevDataDir = process.env.OPC_DATA_DIR;
    process.env.OPC_DATA_DIR = tmpDir;
    // 关键：清掉模块缓存后重新 import，让 paths.dataDirPath 指向临时目录
    vi.resetModules();
    mod = await import('../../server/sdk-accounts.js');
  });

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.OPC_DATA_DIR;
    else process.env.OPC_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.resetModules();
  });

  it('identifies supported SDK agents accurately', () => {
    // 2026-12-27：claude 改回 CLI 通道，不再走 SDK 多账号
    expect(mod.supportsSdkAccounts('claude')).toBe(false);
    expect(mod.supportsSdkAccounts('codex')).toBe(true);
    expect(mod.supportsSdkAccounts('workbuddy')).toBe(true);
    expect(mod.supportsSdkAccounts('deveco')).toBe(false);
    expect(mod.supportsSdkAccounts('kimicli')).toBe(false);
  });

  it('writes into the isolated data dir, never the real one', () => {
    mod.createSdkAccount('workbuddy', { label: '隔离检查', mode: 'oauth' });
    // 账户文件必须落在临时目录里：这是上面「导入时机」那条坑的回归护栏。
    const written = fs.readdirSync(tmpDir).some(f => f.includes('sdk-account'));
    expect(written).toBe(true);
  });

  it('keeps default OAuth zero-intrusion and isolates new OAuth / API Key accounts', () => {
    expect(mod.getActiveSdkAccountId('workbuddy')).toBe('default');
    expect(mod.sdkAccountEnvFor('workbuddy')).toEqual({});

    const oauthCreated = mod.createSdkAccount('workbuddy', { label: '工作号', mode: 'oauth' });
    expect(oauthCreated.active).toBe(oauthCreated.account.id);
    const oauthEnv = mod.sdkAccountEnvFor('workbuddy');
    expect(oauthEnv.CODEBUDDY_CONFIG_DIR).toBeTruthy();
    expect(fs.existsSync(oauthEnv.CODEBUDDY_CONFIG_DIR)).toBe(true);

    const apiCreated = mod.createSdkAccount('codex', {
      label: '中转Key',
      mode: 'apikey',
      apiKey: 'sk-test-secret-123456',
      baseUrl: 'https://relay.example.com/v1',
    });
    expect(apiCreated.account.maskedKey).toBe('sk-t••••3456');
    expect(JSON.stringify(apiCreated)).not.toContain('sk-test-secret-123456');

    const codexEnv = mod.sdkAccountEnvFor('codex');
    expect(codexEnv.CODEX_HOME).toBeTruthy();
    expect(codexEnv.OPENAI_API_KEY).toBe('sk-test-secret-123456');
    expect(codexEnv.OPENAI_BASE_URL).toBe('https://relay.example.com/v1');

    mod.switchSdkAccount('codex', 'default');
    expect(mod.getActiveSdkAccountId('codex')).toBe('default');
    expect(mod.sdkAccountEnvFor('codex')).toEqual({});

    const afterDelete = mod.deleteSdkAccount('codex', apiCreated.account.id);
    expect(afterDelete.accounts.length).toBe(1);
    expect(mod.listSdkAccounts('codex').active).toBe('default');
  });
});
