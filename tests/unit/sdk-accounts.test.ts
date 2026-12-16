import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSdkAccount,
  deleteSdkAccount,
  getActiveSdkAccountId,
  listSdkAccounts,
  sdkAccountEnvFor,
  supportsSdkAccounts,
  switchSdkAccount,
} from '../../server/sdk-accounts.js';

describe('sdk-accounts', () => {
  let tmpDir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-sdk-acc-'));
    prevDataDir = process.env.OPC_DATA_DIR;
    process.env.OPC_DATA_DIR = tmpDir;
  });

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.OPC_DATA_DIR;
    else process.env.OPC_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('identifies supported SDK agents accurately', () => {
    expect(supportsSdkAccounts('claude')).toBe(true);
    expect(supportsSdkAccounts('codex')).toBe(true);
    expect(supportsSdkAccounts('workbuddy')).toBe(true);
    expect(supportsSdkAccounts('deveco')).toBe(false);
    expect(supportsSdkAccounts('kimicli')).toBe(false);
  });

  it('keeps default OAuth zero-intrusion and isolates new OAuth / API Key accounts', () => {
    expect(getActiveSdkAccountId('claude')).toBe('default');
    expect(sdkAccountEnvFor('claude')).toEqual({});

    const oauthCreated = createSdkAccount('claude', { label: '工作号', mode: 'oauth' });
    expect(oauthCreated.active).toBe(oauthCreated.account.id);
    const oauthEnv = sdkAccountEnvFor('claude');
    expect(oauthEnv.CLAUDE_CONFIG_DIR).toBeTruthy();
    expect(fs.existsSync(oauthEnv.CLAUDE_CONFIG_DIR)).toBe(true);

    const apiCreated = createSdkAccount('codex', {
      label: '中转Key',
      mode: 'apikey',
      apiKey: 'sk-test-secret-123456',
      baseUrl: 'https://relay.example.com/v1',
    });
    expect(apiCreated.account.maskedKey).toBe('sk-t••••3456');
    expect(JSON.stringify(apiCreated)).not.toContain('sk-test-secret-123456');

    const codexEnv = sdkAccountEnvFor('codex');
    expect(codexEnv.CODEX_HOME).toBeTruthy();
    expect(codexEnv.OPENAI_API_KEY).toBe('sk-test-secret-123456');
    expect(codexEnv.OPENAI_BASE_URL).toBe('https://relay.example.com/v1');

    switchSdkAccount('codex', 'default');
    expect(getActiveSdkAccountId('codex')).toBe('default');
    expect(sdkAccountEnvFor('codex')).toEqual({});

    const afterDelete = deleteSdkAccount('codex', apiCreated.account.id);
    expect(afterDelete.accounts.length).toBe(1);
    expect(listSdkAccounts('codex').active).toBe('default');
  });
});
