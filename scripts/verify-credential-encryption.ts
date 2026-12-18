/**
 * 凭据加密落盘闸门（1.2 第二步）。
 *
 * 守的是「真的加密了、旧明文真的迁移了、解不开时不丢数据、降级不假装」：
 *   [1] 无 safeStorage 环境（dev/闸门）如实降级：明文 + 状态 plaintext-degraded
 *   [2] 有主密钥：落盘密文非明文、AES-256-GCM 信封、状态 encrypted
 *   [3] 独立子进程重启（同一主密钥）仍能读出凭据（不是靠内存缓存）
 *   [4] 旧明文一次性迁移：先备份 .bak → 写加密 → 成功后 .bak 删除
 *   [5] 迁移失败（.bak 不可写）保留原明文并可继续读取、错误可见；恢复后重试成功
 *   [6] 已加密文件在无密钥 / 错误密钥下进入 locked，拒绝覆盖，原文件逐字节不变
 *   [7] 密文完整性：篡改 data/tag 解不开；同明文两次加密密文不同（随机 IV）
 *   [8] 静态接线：迁移顺序、路由返回 storage、设置页标注、i18n 双语键、harness/main 通道
 *       （含逐条反向探针：改坏契约副本必须判红）
 *
 * 运行：npx tsx scripts/verify-credential-encryption.ts
 */
import './lib/temp-data-dir.js';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const DATA_DIR = process.env.OPC_DATA_DIR!;
const STORE_FILE = path.join(DATA_DIR, 'agent-credentials.json');
const BAK_FILE = `${STORE_FILE}.bak`;

let total = 0;
const failures: string[] = [];
function ok(cond: unknown, label: string, detail?: string) {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}
function eq(a: unknown, b: unknown, label: string) {
  ok(JSON.stringify(a) === JSON.stringify(b), label, `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
}

const KEY_HEX = crypto.randomBytes(32).toString('hex');
const WRONG_HEX = crypto.randomBytes(32).toString('hex');
const KEY_1 = 'fk-plain-one-1234567890';
const KEY_2 = 'fk-plain-two-0987654321';
const KEY_3 = 'fk-legacy-three-abcdefghij';
const KEY_4 = 'fk-legacy-four-zyxwvutsrq';

const {
  initCredentialCrypto,
  encryptStoreText,
  decryptStoreText,
  isEncryptedEnvelope,
} = await import('../server/credential-crypto.js');
const {
  saveCredential,
  clearCredential,
  getRawCredentialKey,
  getRawCredential,
  credentialEnvFor,
  credentialStorageStatus,
  __resetCredentialCache,
} = await import('../server/agent-credentials.js');

const readFileText = () => fs.readFileSync(STORE_FILE, 'utf8');
const exists = (p: string) => fs.existsSync(p);

/* ============= [1] 无 safeStorage 环境如实降级 ============= */
console.log('\n[1] 无 safeStorage 环境：如实降级为明文 + 状态标注');
{
  initCredentialCrypto({ reason: 'not-electron' });
  __resetCredentialCache();
  const status = credentialStorageStatus();
  eq(status.mode, 'plaintext-degraded', '无密钥时 mode = plaintext-degraded');
  eq(status.encrypted, false, '无密钥时 encrypted = false');
  eq(status.reason, 'not-electron', '降级原因如实带出');
  saveCredential('doubao', { key: KEY_1 });
  const text = readFileText();
  ok(text.includes(KEY_1), '降级时按明文落盘（不假装加密）');
  eq(JSON.parse(text).doubao.key, KEY_1, '降级落盘保持旧 JSON 形状（向后兼容）');
  eq(credentialEnvFor('doubao').ARK_API_KEY, KEY_1, '降级时按需注入仍可读到 Key');
}

/* ============= [2] 有主密钥：加密落盘 ============= */
console.log('\n[2] 有主密钥：AES-256-GCM 加密落盘，磁盘无明文');
{
  initCredentialCrypto({ key: KEY_HEX, backend: 'os-safe-storage' });
  __resetCredentialCache();
  // 此时磁盘上是 [1] 留下的旧明文 —— 第一次读取应触发一次性迁移
  const status = credentialStorageStatus();
  eq(status.mode, 'encrypted', '有密钥时 mode = encrypted');
  eq(status.encrypted, true, '有密钥时 encrypted = true');
  eq(status.migrationError, null, '迁移成功时 migrationError 为空');
  ok(!exists(BAK_FILE), '迁移成功后 .bak 已删除');
  const migrated = readFileText();
  ok(!migrated.includes(KEY_1), '迁移后文件不再含明文 Key');
  const env = JSON.parse(migrated);
  ok(isEncryptedEnvelope(env), '落盘是加密信封（magic + aes-256-gcm）');
  eq(env.alg, 'aes-256-gcm', '信封算法为 aes-256-gcm');
  eq(getRawCredentialKey('doubao'), KEY_1, '迁移后仍能解出原 Key');
  eq(credentialEnvFor('doubao').ARK_API_KEY, KEY_1, '迁移后按需注入仍为原 Key');

  saveCredential('doubao', { key: KEY_2 });
  const after = readFileText();
  ok(!after.includes(KEY_2), '新保存的 Key 不以明文落盘');
  ok(!after.includes(KEY_1), '旧 Key 也不残留在文件里');
  eq(getRawCredentialKey('doubao'), KEY_2, '新 Key 加密后可读回');
  eq(credentialEnvFor('doubao').ARK_API_KEY, KEY_2, '按需注入拿到新 Key');
}

/* ============= [3] 独立进程「重启」后可读 ============= */
console.log('\n[3] 独立子进程重启：同一主密钥仍能读出凭据');
{
  const childFile = path.join(DATA_DIR, 'restart-probe.mjs');
  const cryptoUrl = pathToFileURL(path.join(ROOT, 'server/credential-crypto.ts')).href;
  const storeUrl = pathToFileURL(path.join(ROOT, 'server/agent-credentials.ts')).href;
  fs.writeFileSync(
    childFile,
    `
process.env.OPC_DATA_DIR = ${JSON.stringify(DATA_DIR)};
const { initCredentialCrypto } = await import(${JSON.stringify(cryptoUrl)});
initCredentialCrypto({ key: process.env.TEST_CRED_KEY, backend: 'os-safe-storage' });
const { getRawCredentialKey, credentialStorageStatus } = await import(${JSON.stringify(storeUrl)});
console.log('CHILD_KEY=' + getRawCredentialKey('doubao'));
console.log('CHILD_MODE=' + credentialStorageStatus().mode);
`,
    'utf8'
  );
  const res = spawnSync(
    process.execPath,
    [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), childFile],
    {
      cwd: ROOT,
      env: { ...process.env, OPC_DATA_DIR: DATA_DIR, TEST_CRED_KEY: KEY_HEX },
      encoding: 'utf8',
      timeout: 60_000,
    }
  );
  const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  ok(/CHILD_KEY=fk-plain-two-0987654321/.test(out), '独立进程用同一主密钥读出 Key', out.slice(-300));
  ok(/CHILD_MODE=encrypted/.test(out), '独立进程状态为 encrypted', out.slice(-300));

  const bad = spawnSync(
    process.execPath,
    [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), childFile],
    {
      cwd: ROOT,
      env: { ...process.env, OPC_DATA_DIR: DATA_DIR, TEST_CRED_KEY: WRONG_HEX },
      encoding: 'utf8',
      timeout: 60_000,
    }
  );
  const badOut = `${bad.stdout ?? ''}\n${bad.stderr ?? ''}`;
  ok(/CHILD_KEY=$/m.test(badOut), '独立进程换错主密钥读不出 Key', badOut.slice(-300));
  ok(/CHILD_MODE=locked/.test(badOut), '独立进程换错主密钥进入 locked', badOut.slice(-300));
}

/* ============= [4] 旧明文迁移（从零构造） ============= */
console.log('\n[4] 旧明文一次性迁移：备份 → 加密 → 删 .bak');
{
  const legacy = JSON.stringify(
    { doubao: { key: KEY_3, baseUrl: 'https://ark.example.com' } },
    null,
    2
  );
  fs.writeFileSync(STORE_FILE, legacy, 'utf8');
  initCredentialCrypto({ key: KEY_HEX, backend: 'os-safe-storage' });
  __resetCredentialCache();
  const raw = getRawCredential('doubao');
  eq(raw.key, KEY_3, '迁移后 Key 不变');
  eq(raw.baseUrl, 'https://ark.example.com', '迁移后 baseUrl 不变');
  const text = readFileText();
  ok(!text.includes(KEY_3), '迁移后磁盘不含明文 Key');
  ok(isEncryptedEnvelope(JSON.parse(text)), '迁移后磁盘为加密信封');
  ok(!exists(BAK_FILE), '迁移成功后 .bak 不存在');
  eq(credentialStorageStatus().migrationError, null, '迁移无错误');
}

/* ============= [5] 迁移失败保留原文件并可重试 ============= */
console.log('\n[5] 迁移失败：原明文保留、错误可见、障碍移除后重试成功');
{
  const legacy = JSON.stringify({ doubao: { key: KEY_4, baseUrl: '' } }, null, 2);
  fs.writeFileSync(STORE_FILE, legacy, 'utf8');
  // 用同名目录占住 .bak 路径，使 copyFileSync 失败（Windows/POSIX 都会失败）
  fs.mkdirSync(BAK_FILE);
  initCredentialCrypto({ key: KEY_HEX, backend: 'os-safe-storage' });
  __resetCredentialCache();
  eq(getRawCredentialKey('doubao'), KEY_4, '迁移失败时仍从原明文读出 Key');
  eq(readFileText(), legacy, '迁移失败时原文件逐字节未动');
  ok(!!credentialStorageStatus().migrationError, '迁移失败原因可见（migrationError 非空）');

  fs.rmdirSync(BAK_FILE);
  __resetCredentialCache();
  eq(credentialStorageStatus().migrationError, null, '障碍移除后重试成功，错误清空');
  eq(getRawCredentialKey('doubao'), KEY_4, '重试迁移后 Key 仍为原值');
  ok(!readFileText().includes(KEY_4), '重试迁移后磁盘无明文');
  ok(!exists(BAK_FILE), '重试成功后 .bak 不存在');
}

/* ============= [6] locked：解不开时拒绝覆盖 ============= */
console.log('\n[6] 已加密文件在无密钥 / 错误密钥下 locked，拒绝覆盖');
{
  const encryptedBefore = readFileText();
  initCredentialCrypto({ reason: 'safe-storage-unavailable' });
  __resetCredentialCache();
  const st = credentialStorageStatus();
  eq(st.mode, 'locked', '无密钥读加密文件 → mode = locked');
  eq(st.reason, 'safe-storage-unavailable', 'locked 原因如实带出');
  eq(getRawCredentialKey('doubao'), '', 'locked 时读不出 Key（不返回垃圾）');
  let saveErr = '';
  try {
    saveCredential('doubao', { key: 'fk-overwrite-attempt-000' });
  } catch (e) {
    saveErr = (e as Error).message;
  }
  ok(saveErr.includes('拒绝覆盖'), 'locked 时保存抛错并说明拒绝覆盖', saveErr);
  eq(readFileText(), encryptedBefore, 'locked 保存被拒后原加密文件逐字节未动');
  let clearErr = '';
  try {
    clearCredential('doubao');
  } catch (e) {
    clearErr = (e as Error).message;
  }
  ok(clearErr.length > 0, 'locked 时清除同样被拒（不静默写坏文件）');

  initCredentialCrypto({ key: WRONG_HEX, backend: 'os-safe-storage' });
  __resetCredentialCache();
  const stWrong = credentialStorageStatus();
  eq(stWrong.mode, 'locked', '错误主密钥 → locked');
  eq(stWrong.reason, 'decrypt-failed', '错误主密钥原因是 decrypt-failed');
  eq(readFileText(), encryptedBefore, '错误密钥不触碰原文件');

  initCredentialCrypto({ key: KEY_HEX, backend: 'os-safe-storage' });
  __resetCredentialCache();
  eq(credentialStorageStatus().mode, 'encrypted', '换回正确主密钥恢复 encrypted');
  eq(getRawCredentialKey('doubao'), KEY_4, '恢复后仍读出原 Key');
}

/* ============= [7] 密文完整性 / 随机 IV ============= */
console.log('\n[7] 密文完整性：篡改解不开、同明文密文不同');
{
  const a = encryptStoreText('{"x":1}');
  const b = encryptStoreText('{"x":1}');
  ok(a !== b, '同明文两次加密密文不同（随机 IV）');
  const da = decryptStoreText(a);
  ok(da.ok && da.plain === '{"x":1}', '加密→解密回原文');
  const env = JSON.parse(a);
  const tamperedData = { ...env, data: Buffer.from('tampered-bytes').toString('base64') };
  const d1 = decryptStoreText(JSON.stringify(tamperedData));
  ok(!d1.ok, '篡改 data 后解密失败');
  const tamperedTag = { ...env, tag: Buffer.from('0'.repeat(16)).toString('base64') };
  const d2 = decryptStoreText(JSON.stringify(tamperedTag));
  ok(!d2.ok, '篡改 tag 后解密失败');

  // 真实文件篡改：改 data 后应进 locked 且不返回 Key
  const fileBefore = readFileText();
  const fileEnv = JSON.parse(fileBefore);
  const mutated = {
    ...fileEnv,
    data: Buffer.from(fileEnv.data, 'base64').map((x: number, i: number) => (i === 0 ? x ^ 0xff : x)),
  };
  fs.writeFileSync(
    STORE_FILE,
    JSON.stringify({ ...mutated, data: Buffer.from(mutated.data).toString('base64') }),
    'utf8'
  );
  __resetCredentialCache();
  eq(credentialStorageStatus().mode, 'locked', '篡改密文文件后进入 locked');
  eq(getRawCredentialKey('doubao'), '', '篡改密文文件后读不出 Key');
  fs.writeFileSync(STORE_FILE, fileBefore, 'utf8');
  __resetCredentialCache();
  eq(getRawCredentialKey('doubao'), KEY_4, '还原文件后恢复可读');
}

/* ============= [8] 静态接线 + 反向探针 ============= */
console.log('\n[8] 静态接线：迁移顺序 / 路由 / 设置页 / IPC 通道 / i18n');
{
  const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const stripComments = (s: string) =>
    s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  const storeSrc = stripComments(read('server/agent-credentials.ts'));
  const routeSrc = stripComments(read('server/routes/agent-credentials.ts'));
  const uiSrc = stripComments(read('src/components/AgentCredentialSettings.tsx'));
  const harnessSrc = stripComments(read('harness/index.ts'));
  const managerSrc = stripComments(read('electron/harness-manager.ts'));
  const mainSrc = stripComments(read('electron/main.ts'));
  const keySrc = stripComments(read('electron/credential-key.ts'));
  const zhSrc = read('src/i18n/zh.ts');
  const enSrc = read('src/i18n/en.ts');

  const migrationOrder = (s: string) => {
    const fn = s.slice(s.indexOf('function migratePlaintextStore'));
    const body = fn.slice(0, fn.indexOf('\nfunction readStore'));
    const iCopy = body.indexOf('copyFileSync(STORE_PATH, STORE_BACKUP_PATH)');
    const iEnc = body.indexOf('encryptStoreText(rawText)');
    const iRename = body.indexOf('renameSync(tmpPath, STORE_PATH)');
    const iUnlink = body.indexOf('unlinkSync(STORE_BACKUP_PATH)');
    return iCopy >= 0 && iEnc > iCopy && iRename > iEnc && iUnlink > iRename;
  };

  const contract = (src: {
    store: string;
    route: string;
    ui: string;
    harness: string;
    manager: string;
    main: string;
    key: string;
  }) => ({
    migrationOrder: migrationOrder(src.store),
    storeEncryptsOnWrite:
      /isCredentialEncryptionReady\(\)/.test(src.store) &&
      /ready\s*\?\s*encryptStoreText\(plain\)\s*:\s*plain/.test(src.store),
    storeRejectsLockedOverwrite:
      /if\s*\(lockedReason\)\s*\{[\s\S]*?拒绝覆盖/.test(src.store) &&
      /isEncryptedEnvelope\(parsed\)/.test(src.store),
    storeMigrationRetry:
      /migratePlaintextStore\(raw\)/.test(src.store) &&
      /migrationError\s*=\s*null/.test(src.store),
    routeReturnsStorage:
      /res\.json\(\{\s*credentials:\s*listCredentials\(\),\s*storage:\s*credentialStorageStatus\(\)\s*\}\)/.test(
        src.route
      ),
    uiReadsStorage:
      /data\.storage/.test(src.ui) &&
      /data-credential-storage=\{storage\.mode\}/.test(src.ui) &&
      /settings\.credential\.storage\.degraded/.test(src.ui) &&
      /settings\.credential\.storage\.locked/.test(src.ui),
    harnessAsksBeforeServer:
      src.harness.indexOf('requestCredentialKeyFromParent()') > 0 &&
      src.harness.indexOf("await import('../server/index.js')") >
        src.harness.indexOf('requestCredentialKeyFromParent()') &&
      !/^import\s+\{[^}]*startServer[^}]*\}\s+from\s+['"]\.\.\/server\/index\.js['"]/m.test(
        src.harness
      ),
    managerAnswersKeyRequest:
      /OPC_CRED_KEY_IPC_ENV/.test(src.manager) &&
      /CRED_KEY_REQUEST_TYPE/.test(src.manager) &&
      /CRED_KEY_RESPONSE_TYPE/.test(src.manager) &&
      /getOrCreateCredentialKey\(dataDirPath\)/.test(src.manager),
    mainInlineInitsKey:
      /initCredentialCrypto\(/.test(src.main) &&
      /getOrCreateCredentialKey\(dataDirPath\)/.test(src.main),
    keyUsesSafeStorage:
      /safeStorage\.encryptString\(/.test(src.key) &&
      /safeStorage\.decryptString\(/.test(src.key) &&
      /basic_text/.test(src.key) &&
      /safeStorage\.isEncryptionAvailable\(\)/.test(src.key),
    i18nBoth: (['encrypted', 'degraded', 'locked', 'migrationError'] as const).every(
      k => zhSrc.includes(`'settings.credential.storage.${k}'`) && enSrc.includes(`'settings.credential.storage.${k}'`)
    ),
  });

  const real = {
    store: storeSrc,
    route: routeSrc,
    ui: uiSrc,
    harness: harnessSrc,
    manager: managerSrc,
    main: mainSrc,
    key: keySrc,
  };
  const base = contract(real);
  for (const [k, v] of Object.entries(base)) ok(v, `[8] ${k} 接线成立（肯定式）`);

  // 反向探针：逐条把副本改坏，对应契约必须判红（证明断言不是恒真）
  const probes: Array<[keyof ReturnType<typeof contract>, Partial<typeof real>, string]> = [
    ['migrationOrder', { store: storeSrc.replace('fs.unlinkSync(STORE_BACKUP_PATH)', 'void 0') }, '去掉迁移成功后删 .bak'],
    ['storeEncryptsOnWrite', { store: storeSrc.replace('ready ? encryptStoreText(plain) : plain', 'plain') }, '写盘改回恒明文'],
    ['storeRejectsLockedOverwrite', { store: storeSrc.replace('if (lockedReason)', 'if (false)') }, '去掉 locked 拒绝覆盖'],
    ['storeMigrationRetry', { store: storeSrc.replace('migratePlaintextStore(raw)', 'void 0') }, '去掉读取时触发迁移'],
    ['routeReturnsStorage', { route: routeSrc.replace(', storage: credentialStorageStatus()', '') }, '路由去掉 storage 字段'],
    ['uiReadsStorage', { ui: uiSrc.replace('data-credential-storage={storage.mode}', '') }, '设置页去掉存储标注'],
    ['harnessAsksBeforeServer', { harness: harnessSrc.replace("await import('../server/index.js')", "await import('../server/credential-crypto.js')") }, 'harness 不再先要密钥'],
    ['managerAnswersKeyRequest', { manager: managerSrc.replace('getOrCreateCredentialKey(dataDirPath)', 'Promise.resolve({ available: false })') }, 'main 不应答主密钥'],
    ['mainInlineInitsKey', { main: mainSrc.replace('initCredentialCrypto(', 'void (') }, '内联启动不初始化密钥'],
    ['keyUsesSafeStorage', { key: keySrc.replace('safeStorage.encryptString(', 'String(') }, '主密钥改回明文写盘'],
  ];
  let probeOk = 0;
  for (const [key, patch, label] of probes) {
    const mutated = { ...real, ...patch };
    const res = contract(mutated)[key];
    ok(res === false, `反向探针：${label} → 判红`, `got ${String(res)}`);
    if (res === false) probeOk++;
  }
  // i18n 反向探针：去掉一个英文键必须判红
  {
    const mutated = contract({ ...real });
    const enWithout = enSrc.replace("'settings.credential.storage.degraded'", "'settings.credential.storage.__removed'");
    const res = (['encrypted', 'degraded', 'locked', 'migrationError'] as const).every(
      k => zhSrc.includes(`'settings.credential.storage.${k}'`) && enWithout.includes(`'settings.credential.storage.${k}'`)
    );
    ok(mutated.i18nBoth === true && res === false, '反向探针：删英文键 → i18nBoth 判红');
    if (res === false) probeOk++;
  }
  ok(probeOk >= 11, '反向探针全部有效（改坏契约会判红）', `${probeOk} 条`);
}

/* ============= [9] harness IPC 真实往返：主进程回密钥 → 子进程加密落盘 ============= */
console.log('\n[9] harness 真实子进程：经 IPC 拿到主密钥 → 凭据加密落盘 + 路由标注');
{
  const { build } = await import('esbuild');
  const harnessDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-cred-harness-'));
  // 产物必须落在仓库内（node_modules 向上解析）—— 放系统临时目录会 Cannot find module 'express'
  fs.mkdirSync(path.join(ROOT, '.tmp'), { recursive: true });
  const harnessCjs = path.join(
    ROOT,
    '.tmp',
    `cred-gate-harness-${crypto.randomBytes(4).toString('hex')}.cjs`
  );
  const harnessData = path.join(harnessDir, 'data');
  fs.mkdirSync(harnessData, { recursive: true });
  await build({
    entryPoints: [path.join(ROOT, 'harness', 'index.ts')],
    outfile: harnessCjs,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    packages: 'external',
    logLevel: 'silent',
  });
  const TOKEN = 'cred-gate-' + crypto.randomBytes(8).toString('hex');
  const KEY_9 = 'fk-harness-ipc-1234567890';
  const child = spawn(process.execPath, [harnessCjs], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPC_DATA_DIR: harnessData,
      PORT: '0',
      OPC_LOCAL_TOKEN: TOKEN,
      OPC_HARNESS_STDIN_PIPE: '1',
      OPC_HARNESS_CRED_KEY_IPC: '1',
      ELECTRON_RUN_AS_NODE: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  let asked = false;
  child.on('message', (msg: any) => {
    if (msg && msg.type === 'opc:credential-key-request') {
      asked = true;
      child.send({
        type: 'opc:credential-key-response',
        available: true,
        key: KEY_HEX,
        backend: 'os-safe-storage',
      });
    }
  });
  let stdout = '';
  child.stdout!.on('data', (c: Buffer) => {
    stdout += c.toString('utf8');
  });
  const handshake = await new Promise<{ port: number } | null>(resolve => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      const m = stdout.match(/@@OPC-HARNESS@@ (\{[^\n]+\})/);
      if (m) {
        clearInterval(timer);
        try {
          resolve(JSON.parse(m[1]));
        } catch {
          resolve(null);
        }
      } else if (Date.now() - t0 > 30_000) {
        clearInterval(timer);
        resolve(null);
      }
    }, 150);
  });
  ok(asked, 'harness 启动时经 IPC 请求主密钥');
  ok(!!handshake, 'harness 握手就绪', stdout.slice(-300));
  if (handshake) {
    const base = `http://127.0.0.1:${handshake.port}`;
    const headers = { 'x-opc-token': TOKEN, 'Content-Type': 'application/json' };
    const get1 = await fetch(`${base}/api/agent-credentials`, { headers }).catch(() => null);
    const body1: any = get1 ? await get1.json().catch(() => null) : null;
    eq(body1?.storage?.mode, 'encrypted', 'GET /api/agent-credentials 带 storage.mode=encrypted');
    eq(body1?.storage?.encrypted, true, 'storage.encrypted=true');
    const post = await fetch(`${base}/api/agent-credentials`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'doubao', key: KEY_9 }),
    }).catch(() => null);
    ok(post?.status === 200, 'POST 保存凭据成功', String(post?.status));
    const storePath = path.join(harnessData, 'agent-credentials.json');
    const text = fs.existsSync(storePath) ? fs.readFileSync(storePath, 'utf8') : '';
    ok(!text.includes(KEY_9), 'harness 子进程落盘不含明文 Key');
    ok(text.length > 0 && isEncryptedEnvelope(JSON.parse(text)), 'harness 子进程落盘为加密信封');
    ok(fs.existsSync(path.join(harnessData, 'credential-master.key')) === false, 'harness 自身不生成主密钥文件（由主进程管）');
  }
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => resolve(), 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  try {
    fs.rmSync(harnessDir, { recursive: true, force: true });
    fs.rmSync(harnessCjs, { force: true });
  } catch {
    /* Windows 句柄未释放，忽略 */
  }
}

console.log(`\n凭据加密断言：${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.log('\n✗ 失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
console.log('✓ 凭据加密落盘、旧明文迁移、降级/锁定与设置页标注全部符合预期');
