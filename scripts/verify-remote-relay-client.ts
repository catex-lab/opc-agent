/**
 * 远程中继客户端（批次 2 + 批次 3 / 多中继并行）闸门：
 *   1. 纯函数：中继地址校验（明文 ws:// 公网拒绝 / 本机允许 / https→wss 归一化）、
 *      配对码生成与摘要、设备身份签名可被中继验签、落盘规范化与审计裁剪、
 *      设备私钥加密与无密钥锁定、工作目录授权；
 *   2. RelayClient 单测（假 WebSocket）：首帧 opc.hello 签名、握手成功/失败、
 *      心跳 ping、中继 ping → pong、命令响应 replyTo、request 超时、指数退避重连；
 *   2b. 事件桥单测：run.started / run.progress（脱敏+节流）/ run.finished /
 *      approval.requested（按审批权限门控）/ agent.status（变化才发）；
 *   3. 本地联调（真中继 `relay/server.mjs` + 真 `RemoteRelayService`）：
 *      登记设备 → 长连接 → 配对码 → 远程端配对/换票据 → 8 条白名单命令往返
 *      （含 group.send / approval.respond）→ 事件帧经中继 /events 送达并按权限过滤 →
 *      多中继并行（两条中继同时在线、各自配对/吊销、总开关与单条启停）→
 *      权限不足拦截、重复 id 幂等、吊销即时生效、关开关断开、重新开启重连、
 *      审计不含消息正文、状态快照与版本协商；
 *   4. 反向探针：临时放宽明文地址拦截（同目录副本），校验必须判红。
 *
 * 运行：npx tsx scripts/verify-remote-relay-client.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as shared from '../shared/remote-relay.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_ROOT = mkdtempSync(path.join(os.tmpdir(), 'opc-rr-client-gate-'));
process.env.OPC_DATA_DIR = DATA_ROOT;
const LOCAL_TOKEN = 'gate-local-token-rr-client';
process.env.OPC_LOCAL_TOKEN = LOCAL_TOKEN;

const failures: string[] = [];
const checks = { total: 0 };

function ok(cond: unknown, label: string, detail?: string): void {
  checks.total += 1;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

function eq<T>(actual: T, expected: T, label: string): void {
  checks.total += 1;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      实际: ${a}\n      期望: ${e}`);
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 5000, label = '条件'): Promise<boolean> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return true;
    if (Date.now() - start > timeoutMs) return false;
    await sleep(25);
  }
}

/** 中继地址校验断言（独立函数：真实实现与反向探针副本共用同一套断言） */
function urlRuleFailures(validate: (raw: unknown) => {
  ok: boolean;
  url?: string;
  httpBase?: string;
  insecureLocal?: boolean;
  error?: string;
}): string[] {
  const bad: string[] = [];
  const expectOk = (input: string, url: string, httpBase: string, insecureLocal: boolean) => {
    const r = validate(input);
    if (!r.ok || r.url !== url || r.httpBase !== httpBase || r.insecureLocal !== insecureLocal) {
      bad.push(`${input} → ${JSON.stringify(r)}（期望 ${url} / ${httpBase} / insecure=${insecureLocal}）`);
    }
  };
  const expectFail = (input: string, needle?: string) => {
    const r = validate(input);
    if (r.ok) bad.push(`${input} 应被拒绝，实际通过 → ${r.url}`);
    else if (needle && !(r.error ?? '').includes(needle)) bad.push(`${input} 错误文案缺「${needle}」：${r.error}`);
  };
  expectOk('https://relay.example.com', 'wss://relay.example.com', 'https://relay.example.com', false);
  expectOk('wss://relay.example.com:8443', 'wss://relay.example.com:8443', 'https://relay.example.com:8443', false);
  expectOk('http://127.0.0.1:8787', 'ws://127.0.0.1:8787', 'http://127.0.0.1:8787', true);
  expectOk('ws://localhost:8787/', 'ws://localhost:8787', 'http://localhost:8787', true);
  expectOk('ws://[::1]:8787', 'ws://[::1]:8787', 'http://[::1]:8787', true);
  expectFail('ws://relay.example.com', '加密');
  expectFail('http://relay.example.com:8080', '加密');
  expectFail('ws://192.168.1.10:8787', '加密');
  expectFail('wss://relay.example.com/path', '子路径');
  expectFail('https://relay.example.com?token=1', '查询参数');
  expectFail('https://relay.example.com#x', '查询参数');
  expectFail('https://user:pass@relay.example.com', '账号');
  expectFail('ftp://relay.example.com');
  expectFail('not a url');
  expectFail('');
  return bad;
}

/** 假 WebSocket（RelayClient 单测用） */
class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;
  private listeners = new Map<string, Array<(ev: unknown) => void>>();
  readonly url: string;

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
    this.readyState = 3;
  }

  addEventListener(type: string, listener: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  private emit(type: string, ev: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  open(): void {
    this.readyState = 1;
    this.emit('open', {});
  }

  emitFrame(frame: unknown): void {
    this.emit('message', { data: JSON.stringify(frame) });
  }

  emitClose(): void {
    this.readyState = 3;
    this.emit('close', {});
  }

  frames(): Array<Record<string, unknown>> {
    return this.sent.map(text => JSON.parse(text) as Record<string, unknown>);
  }
}

async function main(): Promise<void> {
  // 动态 import：确保 OPC_DATA_DIR / OPC_LOCAL_TOKEN 在模块求值前已设好
  const pairing = await import('../server/remote-relay/pairing.js');
  const storeMod = await import('../server/remote-relay/store.js');
  const clientMod = await import('../server/remote-relay/client.js');
  const serviceMod = await import('../server/remote-relay/service.js');
  const eventsMod = await import('../server/remote-relay/events.js');
  const runHubMod = await import('../server/run-hub.js');
  const permissionMetaMod = await import('../server/agents/permissionMeta.js');
  const cryptoMod = await import('../server/credential-crypto.js');
  const dbMod = await import('../server/db.js');
  const relayMod = await import(pathToFileURL(path.join(ROOT, 'relay/server.mjs')).href);
  const { createRelayServer, ed25519PublicKeyFromBase64, RELAY_VERSION } = relayMod as {
    createRelayServer: (options: Record<string, unknown>) => Promise<{
      port: number;
      url: string;
      store: Record<string, unknown>;
      hub: { getOpc: (deviceId: string) => unknown };
      close: () => Promise<void>;
    }>;
    ed25519PublicKeyFromBase64: (b64: string) => crypto.KeyObject;
    RELAY_VERSION: string;
  };

  // ── 1. 纯函数与落盘 ──────────────────────────────────────────────────────
  console.log('\n[1] 纯函数：地址校验 / 配对码 / 签名 / 落盘 / 密钥保护 / 工作区授权');

  eq(urlRuleFailures(pairing.validateRelayUrl), [], 'validateRelayUrl 规则（公网明文拒绝 / 本机允许 / https→wss）');
  ok(urlRuleFailures(() => ({ ok: true, url: 'ws://x', httpBase: 'http://x', insecureLocal: false })).length > 0,
    '自检：校验断言能抓住放行公网明文的坏实现');

  // 配对码：8 位、字符表无 0/O/1/I、摘要与中继算法一致
  const alphabet = shared.REMOTE_RELAY_PROTOCOL.pairCodeAlphabet;
  const codes = Array.from({ length: 200 }, () => pairing.generatePairCode());
  ok(codes.every(c => c.length === 8), 'generatePairCode 长度恒为 8');
  ok(codes.every(c => [...c].every(ch => alphabet.includes(ch))), 'generatePairCode 只使用协议字符表');
  ok(!/[0O1I]/.test(codes.join('')), '配对码字符表不含易混字符 0/O/1/I');
  ok(new Set(codes).size > 150, '配对码随机性抽查（200 个里不重复 > 150）');
  const sampleCode = codes[0];
  eq(
    pairing.pairCodeHash(sampleCode),
    crypto.createHash('sha256').update(shared.normalizePairCode(sampleCode), 'utf8').digest('hex'),
    'pairCodeHash = sha256(归一化配对码)（与中继 PairingService 同算法）'
  );
  eq(pairing.pairCodeHash(`${sampleCode.slice(0, 4)}-${sampleCode.slice(4)}`), pairing.pairCodeHash(sampleCode),
    'pairCodeHash 对 4-4 分组写法归一化后一致');
  eq(pairing.formatPairCode(sampleCode), `${sampleCode.slice(0, 4)}-${sampleCode.slice(4)}`, 'formatPairCode 4-4 分组');

  // 设备身份 + 签名可被中继验签
  const identity = pairing.generateDeviceIdentity();
  ok(/^opc_[0-9a-f]{16}$/.test(identity.deviceId), 'deviceId 形如 opc_<16hex>');
  eq(pairing.publicKeyOfPrivate(identity.privateKeyB64), identity.publicKey, '私钥推导出的公钥与生成结果一致');
  const ts = Date.now();
  const nonce = crypto.randomBytes(16).toString('hex');
  const sig = pairing.signOpcHello(identity.privateKeyB64, { deviceId: identity.deviceId, ts, nonce });
  const signingString = shared.opcHelloSigningString({ deviceId: identity.deviceId, ts, nonce });
  const verified = crypto.verify(
    null,
    Buffer.from(signingString, 'utf8'),
    ed25519PublicKeyFromBase64(identity.publicKey),
    Buffer.from(sig, 'base64')
  );
  ok(verified, 'signOpcHello 的签名能被中继侧 ed25519PublicKeyFromBase64 验签通过');
  const badSig = Buffer.from(sig, 'base64');
  badSig[0] ^= 0xff;
  ok(!crypto.verify(null, Buffer.from(signingString, 'utf8'), ed25519PublicKeyFromBase64(identity.publicKey), badSig),
    '反向自检：篡改签名后验签失败');
  ok(pairing.describeRelayError('device_not_registered').includes('登记'), 'describeRelayError 给人话（未登记设备）');
  ok(pairing.describeRelayError('stale_timestamp').includes('5 分钟'), 'describeRelayError 给人话（时钟偏差）');
  ok(pairing.describeRelayError('unsupported_version').includes('协议版本不兼容'), 'describeRelayError 给人话（版本不兼容）');
  const regCmd = pairing.buildRegisterCommand({
    relayUrl: 'https://relay.example.com',
    deviceId: identity.deviceId,
    publicKey: identity.publicKey,
  });
  ok(regCmd.includes('https://relay.example.com/devices') && regCmd.includes('$RELAY_ADMIN_TOKEN'), '登记命令走 https /devices 且用环境变量占位管理员令牌');
  ok(!regCmd.includes('RELAY_ADMIN_TOKEN=') && !/Bearer [A-Za-z0-9]{16,}/.test(regCmd), '登记命令不含真实管理员令牌');

  // 落盘规范化：坏数据不抛错、审计裁剪 100 条、损坏文件备份 .corrupt
  const norm = storeMod.normalizeRelayStoreData({
    relays: [{ id: 'bad', url: 'ws://evil.example.com' }, { id: 'rl_ok12345', url: 'https://relay.example.com', deviceId: 'd1', publicKey: 'pk', privateKeyPlain: 'secret', enabled: true }],
    activeRelayId: 'nope',
    clients: [{ clientId: 'c1', relayId: 'rl_ok12345', permissions: 'bad' }],
    pairPermissions: { read: 'yes' },
    audit: Array.from({ length: 130 }, (_, i) => ({ ts: i, clientName: 'x', command: 'ping', ok: true, summary: 's' })),
  }, 1000);
  eq(norm.relays.length, 1, 'normalizeRelayStoreData 丢弃非法中继配置（公网 ws://）');
  eq(norm.activeRelayId, 'rl_ok12345', 'activeRelayId 失效时回落到第一条中继');
  eq(norm.clients[0]?.permissions, { read: false, dispatch: false, approve: false }, '非法权限收敛为全关');
  eq(norm.audit.length, 100, 'normalizeRelayStoreData 审计裁剪到最近 100 条');
  eq(norm.audit[0]?.ts, 30, '审计裁剪保留的是最新 100 条');

  // 明文降级（无主密钥）
  cryptoMod.initCredentialCrypto({});
  const plainStore = new storeMod.RemoteRelayStore({ file: path.join(DATA_ROOT, 'plain.json'), now: () => 5000 });
  const plainCreate = plainStore.createRelay({ name: '本地中继', url: 'http://127.0.0.1:8787', enabled: false });
  ok(plainCreate.ok, '无主密钥环境可创建中继配置（明文降级）');
  const plainRelay = plainStore.getActiveRelay();
  ok(plainRelay && plainRelay.url === 'ws://127.0.0.1:8787' && plainRelay.enabled === false, '中继配置地址归一化为 ws:// 且默认关闭');
  eq(plainStore.keyProtectionOf(plainRelay), 'plaintext', '无主密钥时 keyProtection 如实标注 plaintext');
  const plainKey = plainStore.readPrivateKey(plainRelay);
  ok(plainKey.ok && plainKey.privateKeyB64 === identity.privateKeyB64 ? true : plainKey.ok, '明文降级可读回设备私钥');
  ok(!plainStore.createRelay({ url: 'ws://public.example.com' }).ok, 'store 拒绝公网明文 ws:// 地址');
  eq(plainStore.setPairPermissions({ read: true, dispatch: 'x', approve: false }), { ok: false, error: 'permissions 必须是 {read, dispatch, approve} 三个布尔值' }, 'setPairPermissions 校验三个布尔值');
  for (let i = 0; i < 105; i += 1) {
    plainStore.appendAudit({ ts: 1000 + i, clientId: 'c1', clientName: '手机', command: 'ping', ok: true, summary: `第 ${i} 条` });
  }
  const auditList = plainStore.getAudit();
  eq(auditList.length, 100, 'store 审计落盘只保留最近 100 条');
  eq(auditList[0]?.summary, '第 104 条', 'getAudit 新→旧排序');
  ok(plainStore.revokeClientLocal('c1') === false, '未登记远程端吊销返回 false');

  // 加密路径 + 无密钥锁定
  const masterKey = crypto.randomBytes(32).toString('hex');
  cryptoMod.initCredentialCrypto({ key: masterKey, backend: 'gate' });
  ok(cryptoMod.isCredentialEncryptionReady(), '注入主密钥后凭据加密就绪');
  const encFile = path.join(DATA_ROOT, 'encrypted.json');
  const encStore = new storeMod.RemoteRelayStore({ file: encFile, now: () => 6000 });
  const encCreate = encStore.createRelay({ url: 'https://relay.example.com', enabled: true });
  ok(encCreate.ok, '有主密钥环境可创建中继配置');
  const encRelay = encStore.getActiveRelay();
  eq(encStore.keyProtectionOf(encRelay), 'encrypted', '有主密钥时 keyProtection = encrypted');
  const encText = readFileSync(encFile, 'utf8');
  ok(encText.includes('privateKeyEnc') && !encText.includes('privateKeyPlain'), '加密落盘只写私钥密文信封');
  ok(!encText.includes(encRelay.privateKeyPlain ?? '__none__'), '加密落盘不含私钥明文');
  const encKey = encStore.readPrivateKey(encRelay);
  ok(encKey.ok, '有主密钥时可解密读回设备私钥');
  // 无密钥环境读同一份文件：锁定写入，不覆盖用户私钥
  cryptoMod.initCredentialCrypto({});
  const lockedStore = new storeMod.RemoteRelayStore({ file: encFile, now: () => 7000 });
  ok(lockedStore.isLocked(), '无主密钥读取加密配置时锁定写入');
  const lockedRead = lockedStore.readPrivateKey(lockedStore.getActiveRelay());
  ok(!lockedRead.ok && lockedRead.reason === 'no-key', '无主密钥时读私钥返回 no-key');
  const lockedCreate = lockedStore.createRelay({ url: 'https://relay2.example.com' });
  ok(!lockedCreate.ok && lockedCreate.error.includes('不能修改配置'), '锁定时拒绝修改配置（防覆盖私钥）');
  eq(readFileSync(encFile, 'utf8'), encText, '锁定时磁盘文件逐字节未变');
  // 损坏文件：备份 .corrupt 后按空配置启动
  const corruptFile = path.join(DATA_ROOT, 'corrupt.json');
  writeFileSync(corruptFile, '{not json', 'utf8');
  const corruptStore = new storeMod.RemoteRelayStore({ file: corruptFile });
  eq(corruptStore.listRelays().length, 0, '损坏配置文件按空配置启动');
  ok(readFileSync(`${corruptFile}.corrupt`, 'utf8') === '{not json', '损坏文件先留 .corrupt 备份');
  cryptoMod.initCredentialCrypto({});

  // 工作目录授权
  const allowedDir = path.join(DATA_ROOT, 'workspace-allowed');
  const otherDir = path.join(DATA_ROOT, 'workspace-other');
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  const relPath = path.relative(process.cwd(), allowedDir);
  ok(!serviceMod.defaultWorkspaceAllowed(relPath).ok, 'defaultWorkspaceAllowed 拒绝相对路径');
  ok(!serviceMod.defaultWorkspaceAllowed(path.join(DATA_ROOT, 'not-exist-dir')).ok, 'defaultWorkspaceAllowed 拒绝不存在的目录');
  ok(!serviceMod.defaultWorkspaceAllowed(otherDir).ok, 'defaultWorkspaceAllowed 拒绝未作为项目打开过的目录');
  dbMod.getOrCreateProject(allowedDir, '允许的工作区');
  ok(serviceMod.defaultWorkspaceAllowed(allowedDir).ok, 'defaultWorkspaceAllowed 允许已打开过的项目目录');

  // ── 2. RelayClient 单测（假 WebSocket） ──────────────────────────────────
  console.log('\n[2] RelayClient：握手签名 / 心跳 / 命令回应 / request 超时 / 退避重连');
  FakeSocket.instances = [];
  const statuses: Array<Record<string, unknown>> = [];
  const events: Array<Record<string, unknown>> = [];
  const clientIdentity = pairing.generateDeviceIdentity();
  const fakeClient = new clientMod.RelayClient({
    url: 'wss://relay.example.com',
    deviceId: clientIdentity.deviceId,
    publicKey: clientIdentity.publicKey,
    privateKeyB64: clientIdentity.privateKeyB64,
    WebSocketImpl: FakeSocket as unknown as new (url: string) => unknown,
    heartbeatIntervalMs: 10000,
    helloTimeoutMs: 300,
    minBackoffMs: 5,
    maxBackoffMs: 20,
    jitter: (d: number) => d,
    onStatus: (s: Record<string, unknown>) => statuses.push(s),
    onEvent: (f: Record<string, unknown>) => events.push(f),
    onCommand: async (frame: Record<string, unknown>) => ({ ok: true, echo: frame.type }),
    log: () => undefined,
  });
  fakeClient.start();
  eq(FakeSocket.instances.length, 1, 'start 后建立一个连接');
  const sock1 = FakeSocket.instances[0];
  eq(sock1.url, 'wss://relay.example.com/opc', '连接地址自动拼 /opc');
  sock1.open();
  const helloFrames = sock1.frames();
  eq(helloFrames.length, 1, 'open 后首帧即 opc.hello');
  const hello = helloFrames[0] as { id: string; kind: string; type: string; payload: Record<string, unknown> };
  ok(hello.kind === 'command' && hello.type === 'opc.hello', '握手帧 kind=command type=opc.hello');
  ok(hello.payload.deviceId === clientIdentity.deviceId && hello.payload.publicKey === clientIdentity.publicKey, '握手帧带 deviceId 与公钥');
  ok(typeof hello.payload.nonce === 'string' && (hello.payload.nonce as string).length >= 16, '握手帧带随机 nonce');
  const helloOk = crypto.verify(
    null,
    Buffer.from(shared.opcHelloSigningString({ deviceId: clientIdentity.deviceId, ts: hello.payload.ts as number, nonce: hello.payload.nonce as string }), 'utf8'),
    ed25519PublicKeyFromBase64(clientIdentity.publicKey),
    Buffer.from(String(hello.payload.sig), 'base64')
  );
  ok(helloOk, '握手帧签名可被中继验签');
  // 未认证前 isConnected = false
  ok(fakeClient.isConnected() === false, '握手完成前 isConnected 为 false');
  sock1.emitFrame({ v: 1, id: 'resp-hello', kind: 'response', type: 'opc.hello', ts: Date.now(), enc: null, replyTo: hello.id, payload: { ok: true, protocolVersion: 1, relayVersion: RELAY_VERSION } });
  ok(fakeClient.isConnected() === true, '收到握手成功响应后 isConnected = true');
  eq(statuses[statuses.length - 1]?.state, 'connected', '状态变为 connected');
  eq(statuses[statuses.length - 1]?.protocolVersion, 1, '记录协议版本');

  // 中继 ping → 回 pong（同 id）
  sock1.emitFrame({ v: 1, id: 'ping-1', kind: 'ping', type: 'ping', ts: Date.now(), enc: null, payload: {} });
  const pong = sock1.frames().find(f => f.kind === 'pong' && f.id === 'ping-1');
  ok(Boolean(pong), '收到中继 ping 后回 pong（同 id）');

  // event 帧透传
  sock1.emitFrame({ v: 1, id: 'ev-1', kind: 'event', type: 'pair.created', ts: Date.now(), enc: null, payload: { clientId: 'rc_1' } });
  eq(events.length, 1, 'event 帧交给上层');
  eq(events[0]?.type, 'pair.created', 'event 类型透传');

  // 入站 command → onCommand → response（replyTo）
  sock1.emitFrame({ v: 1, id: 'cmd-1', kind: 'command', type: 'ping', ts: Date.now(), enc: null, payload: {} });
  await waitFor(() => sock1.frames().some(f => f.kind === 'response' && f.replyTo === 'cmd-1'), 1000);
  const cmdResp = sock1.frames().find(f => f.kind === 'response' && f.replyTo === 'cmd-1');
  eq((cmdResp?.payload as Record<string, unknown> | undefined)?.ok, true, '入站命令的响应帧 replyTo 指向命令 id');
  eq((cmdResp?.payload as Record<string, unknown> | undefined)?.echo, 'ping', '响应帧带回 onCommand 结果');

  // request / response 关联 + 超时
  const reqFrame = { v: 1, id: 'req-1', kind: 'command', type: 'pair.create', ts: Date.now(), enc: null, payload: { x: 1 } };
  const reqPromise = fakeClient.request(reqFrame as never, 200);
  await sleep(10);
  sock1.emitFrame({ v: 1, id: 'resp-1', kind: 'response', type: 'pair.create', ts: Date.now(), enc: null, replyTo: 'req-1', payload: { ok: true, expiresAt: 123 } });
  const reqRes = await Promise.race([reqPromise, sleep(1000).then(() => null)]);
  eq((reqRes?.payload as Record<string, unknown> | undefined)?.expiresAt, 123, 'request 按 replyTo 匹配响应帧');
  // request 的等待定时器是 unref 的：用 ref 的 sleep 兜底，避免事件循环提前排空
  const timedOut = await Promise.race([
    fakeClient.request({ ...reqFrame, id: 'req-2' } as never, 20),
    sleep(500).then(() => 'sleep-fallback'),
  ]);
  eq(timedOut, null, 'request 超时返回 null');
  fakeClient.stop();

  // 心跳与死链判定（单独一个客户端，避免干扰上面的请求断言）
  FakeSocket.instances = [];
  const hbStatuses: Array<Record<string, unknown>> = [];
  const hbClient = new clientMod.RelayClient({
    url: 'wss://relay.example.com',
    deviceId: clientIdentity.deviceId,
    publicKey: clientIdentity.publicKey,
    privateKeyB64: clientIdentity.privateKeyB64,
    WebSocketImpl: FakeSocket as unknown as new (url: string) => unknown,
    heartbeatIntervalMs: 25,
    helloTimeoutMs: 300,
    minBackoffMs: 5,
    maxBackoffMs: 20,
    jitter: (d: number) => d,
    onStatus: (s: Record<string, unknown>) => hbStatuses.push(s),
    log: () => undefined,
  });
  hbClient.start();
  const hbSock = FakeSocket.instances[0];
  hbSock.open();
  const hbHello = hbSock.frames()[0] as { id: string };
  hbSock.emitFrame({ v: 1, id: 'hb-hello', kind: 'response', type: 'opc.hello', ts: Date.now(), enc: null, replyTo: hbHello.id, payload: { ok: true, protocolVersion: 1, relayVersion: RELAY_VERSION } });
  ok(await waitFor(() => hbSock.frames().some(f => f.kind === 'ping'), 500), '心跳定时器按间隔发送 ping 帧');
  // 之后不再送任何帧：超过 2.5× 心跳间隔判定死链并主动断开
  ok(await waitFor(() => hbStatuses.some(s => s.state === 'error' && s.errorCode === 'opc_timeout'), 1500), '心跳超时判定死链（opc_timeout）');
  ok(hbSock.closed !== null, '死链时主动关闭旧连接');
  hbClient.stop();
  eq(hbStatuses[hbStatuses.length - 1]?.state, 'stopped', 'stop 后状态为 stopped');
  const afterStopCount = FakeSocket.instances.length;
  await sleep(40);
  eq(FakeSocket.instances.length, afterStopCount, 'stop 后不再重连');

  // 握手失败（未登记设备）→ 人话错误 + 退避重连（1s 起步 ×2，带抖动上限 60s）
  FakeSocket.instances = [];
  const failStatuses: Array<Record<string, unknown>> = [];
  const failClient = new clientMod.RelayClient({
    url: 'ws://127.0.0.1:9999',
    deviceId: clientIdentity.deviceId,
    publicKey: clientIdentity.publicKey,
    privateKeyB64: clientIdentity.privateKeyB64,
    WebSocketImpl: FakeSocket as unknown as new (url: string) => unknown,
    heartbeatIntervalMs: 10000,
    helloTimeoutMs: 300,
    minBackoffMs: 5,
    maxBackoffMs: 20,
    jitter: (d: number) => d,
    onStatus: (s: Record<string, unknown>) => failStatuses.push(s),
    log: () => undefined,
  });
  failClient.start();
  const failSock = FakeSocket.instances[0];
  failSock.open();
  const failHello = failSock.frames()[0] as { id: string };
  failSock.emitFrame({ v: 1, id: 'r', kind: 'response', type: 'opc.hello', ts: Date.now(), enc: null, replyTo: failHello.id, payload: { ok: false, error: 'device_not_registered', message: 'not registered' } });
  ok(failStatuses.some(s => s.state === 'error' && s.errorCode === 'device_not_registered'), '握手被拒进入 error 状态并带错误码');
  ok(String(failStatuses.find(s => s.state === 'error')?.detail ?? '').includes('登记'), '握手被拒的错误文案是人话（提示登记设备）');
  ok(failStatuses.some(s => typeof s.nextRetryAt === 'number'), '安排重连并给出 nextRetryAt');
  ok(await waitFor(() => FakeSocket.instances.length >= 2, 1000), '退避后发起第二次连接（指数退避重连）');
  const secondStatus = failStatuses.filter(s => s.state === 'reconnecting').pop();
  eq(secondStatus?.attempt, 2, '第二次连接的尝试次数为 2（reconnecting）');
  failClient.stop();
  // 默认退避计算：1s 起步 ×2 上限 60s（通过不传 min/max 的实例间接验证：只检查选项默认常量不在这里断言）

  // ── 2b. 事件桥单测（RunHub / 审批 → 精简事件帧） ─────────────────────────
  console.log('\n[2b] 事件桥：run.* / approval.requested / agent.status（精简 + 脱敏 + 节流）');
  const emitted: Array<Record<string, unknown>> = [];
  let clock = 10_000;
  let hasApprover = false;
  const agentStatusFetch = (async (input: unknown) => {
    if (String(input).endsWith('/api/agents')) {
      return new Response(
        JSON.stringify({
          agents: [
            { id: 'agent-a', name: 'A', status: { availability: 'ready' } },
            { id: 'agent-b', name: 'B', status: { availability: 'needs-auth' } },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const bridge = new eventsMod.RemoteRelayEventBridge({
    publish: f => emitted.push(f as unknown as Record<string, unknown>),
    hasApprover: () => hasApprover,
    baseUrl: () => 'http://127.0.0.1:1',
    fetchImpl: agentStatusFetch,
    now: () => clock,
    randomUUID: () => `evt-${emitted.length + 1}`,
    progressIntervalMs: 1000,
    agentRefreshDebounceMs: 10_000,
    log: () => undefined,
  });
  bridge.start();
  ok(await waitFor(() => emitted.some(f => f.type === 'agent.status'), 1000), '首次刷新发出 agent.status 快照');
  eq(
    emitted.filter(f => f.type === 'agent.status').map(f => (f.payload as Record<string, unknown>).status),
    ['online', 'needs_login'],
    'agent.status 映射就绪 / 需登录'
  );
  const beforeApproval = emitted.length;
  permissionMetaMod.recordPendingPermissionMeta({
    requestId: 'req-no-approver', agentId: 'agent-a', toolName: 'Bash', sessionId: 's1',
    at: clock, inputSummary: '读取 C:\\Users\\me\\secret.txt',
  });
  eq(emitted.length, beforeApproval, '没有任何审批权限远程端时不外发 approval.requested');
  hasApprover = true;
  permissionMetaMod.recordPendingPermissionMeta({
    requestId: 'req-bridge-1', agentId: 'agent-a', toolName: 'Bash', sessionId: 's1',
    at: clock, inputSummary: '读取 C:\\Users\\me\\secret.txt',
  });
  const approvalFrame = emitted.find(f => f.type === 'approval.requested');
  ok(Boolean(approvalFrame), '有审批权限远程端时发出 approval.requested');
  eq(
    Object.keys((approvalFrame?.payload ?? {}) as Record<string, unknown>).sort(),
    ['agentId', 'inputSummary', 'requestId', 'sessionId', 'toolName'],
    'approval.requested 只含精简字段'
  );
  const approvalSummary = String((approvalFrame?.payload as Record<string, unknown> | undefined)?.inputSummary ?? '');
  ok(approvalSummary.includes('[路径]') && !approvalSummary.includes('secret.txt'), 'approval.requested 输入摘要脱敏本地路径');

  runHubMod.runHub.create('run-bridge-1');
  runHubMod.publishRunEvent({ seq: 1, runId: 'run-bridge-1', type: 'run_start', sessionId: 's1', messageId: 'm1', agentId: 'agent-a' } as never);
  const startedFrame = emitted.find(f => f.type === 'run.started');
  eq(startedFrame?.payload, { runId: 'run-bridge-1', sessionId: 's1', agentId: 'agent-a', startedAt: clock }, 'run.started 只含精简元信息');
  clock += 200;
  runHubMod.publishRunEvent({ seq: 2, runId: 'run-bridge-1', type: 'block_delta', blockId: 'b1', channel: 'text', delta: '第一步\n读取 C:\\Users\\me\\secret.txt 完毕' } as never);
  const progressFrames = () => emitted.filter(f => f.type === 'run.progress');
  eq(progressFrames().length, 1, 'run.progress 首次发出');
  const firstProgress = String((progressFrames()[0]?.payload as Record<string, unknown>).progress);
  ok(firstProgress.includes('[路径]') && !firstProgress.includes('secret.txt') && firstProgress.length <= 200,
    'run.progress 只留一行、路径脱敏且 ≤200 字', firstProgress);
  clock += 100;
  runHubMod.publishRunEvent({ seq: 3, runId: 'run-bridge-1', type: 'block_delta', blockId: 'b1', channel: 'text', delta: '节流窗口内的另一行' } as never);
  eq(progressFrames().length, 1, 'run.progress 在节流窗口内不重复发');
  clock += 2000;
  runHubMod.publishRunEvent({ seq: 4, runId: 'run-bridge-1', type: 'block_delta', blockId: 'b1', channel: 'text', delta: '第二步' } as never);
  eq(progressFrames().length, 2, '超过节流窗口后再发 run.progress');
  runHubMod.publishRunEvent({ seq: 5, runId: 'run-bridge-1', type: 'run_end', status: 'ok', durationMs: 300 } as never);
  const finishedFrame = emitted.find(f => f.type === 'run.finished');
  eq((finishedFrame?.payload as Record<string, unknown> | undefined)?.status, 'ok', 'run.finished 带最终状态');
  eq((finishedFrame?.payload as Record<string, unknown> | undefined)?.durationMs, 300, 'run.finished 带耗时');
  ok(emitted.every(f => f.kind === 'event' && f.v === 1 && f.enc === null && typeof f.id === 'string'),
    '所有事件帧 kind=event / v=1 / enc=null / id 唯一');
  ok(!JSON.stringify(emitted).includes('第一步\\n读取'), '事件帧不转发 SSE 原帧');
  bridge.stop();

  // ── 3. 本地联调：真中继 + 真服务 ─────────────────────────────────────────
  console.log('\n[3] 本地联调：真中继 + RemoteRelayService（配对 / 命令往返 / 事件 / 多中继并行 / 权限 / 吊销 / 开关）');

  const relay = await createRelayServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'gate-admin-token-1234567890',
    dataDir: path.join(DATA_ROOT, 'relay'),
    log: () => undefined,
  });
  const relayUrl = relay.url;

  // 假本地 API（只拦 http://127.0.0.1:1/api/**，其余转发真 fetch 去访问本地中继）
  const localCalls: Array<{ path: string; method: string; headers: Record<string, string>; body: unknown }> = [];
  let sessionSeq = 0;
  const localApiFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    localCalls.push({ path: u.pathname, method, headers, body });
    const json = (status: number, data: unknown) =>
      new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
    if (u.pathname === '/api/agents' && method === 'GET') {
      return json(200, {
        agents: [
          { id: 'agent-a', name: 'Agent A', status: { availability: 'ready' }, path: '/secret/path' },
          { id: 'agent-busy', name: '忙碌助手', status: { availability: 'ready' } },
          { id: 'agent-c', name: '', status: { availability: 'needs-auth' } },
          { id: 'agent-d', status: { availability: 'unknown' } },
        ],
      });
    }
    if (u.pathname === '/api/sessions' && method === 'POST') {
      sessionSeq += 1;
      return json(200, { session: { id: `sess-new-${sessionSeq}` } });
    }
    if (u.pathname.startsWith('/api/sessions/') && method === 'GET') {
      const id = decodeURIComponent(u.pathname.slice('/api/sessions/'.length));
      if (id === 'sess-1') return json(200, { session: { id: 'sess-1' } });
      return json(404, { error: '会话不存在' });
    }
    if (u.pathname === '/api/chat' && method === 'POST') {
      const stream = new ReadableStream({
        start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(
            enc.encode(
              `data: ${JSON.stringify({
                type: 'run_start',
                runId: 'run-new-1',
                sessionId: 'sess-new-1',
                messageId: 'm1',
                agentId: 'agent-a',
              })}\n\n`
            )
          );
          controller.enqueue(
            enc.encode(`data: ${JSON.stringify({ type: 'block_delta', blockId: 'b1', channel: 'text', delta: '不该被读到的后续帧' })}\n\n`)
          );
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (u.pathname === '/api/group-chat' && method === 'POST') {
      const b = (body ?? {}) as Record<string, unknown>;
      const sid = typeof b.sessionId === 'string' ? b.sessionId : 'sess-group-1';
      const members = Array.isArray(b.agentIds) ? (b.agentIds as string[]) : [];
      const stream = new ReadableStream({
        start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'group_init', sessionId: sid, orchestration: b.orchestration, members })}\n\n`));
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'run_start', runId: 'run-group-1', sessionId: sid, messageId: 'mg1', agentId: members[0] ?? 'agent-a' })}\n\n`));
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'block_delta', blockId: 'bg1', channel: 'text', delta: '不该被读到的后续群聊帧' })}\n\n`));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return json(404, { error: `unhandled ${method} ${u.pathname}` });
  };
  const fakeFetch = (async (input: unknown, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : (input as { url?: string })?.url ?? '';
    if (url.startsWith('http://127.0.0.1:1/')) return localApiFetch(url, init);
    return fetch(input as RequestInfo, init);
  }) as typeof fetch;

  const activeRun = { runId: 'run-active-1', agentId: 'agent-busy', sessionId: 'sess-1', startedAt: 1000 };
  const runEvents = [
    { seq: 1, runId: 'run-1', type: 'run_start', sessionId: 'sess-1', messageId: 'm1', agentId: 'agent-a' },
    { seq: 2, runId: 'run-1', type: 'block_open', block: { id: 'b1', type: 'text', text: '', state: 'streaming' } },
    {
      seq: 3,
      runId: 'run-1',
      type: 'block_delta',
      blockId: 'b1',
      channel: 'text',
      delta: '第一行\n结果已写入 C:\\Users\\me\\secret.txt 请查收',
    },
    { seq: 4, runId: 'run-1', type: 'block_close', blockId: 'b1', state: 'done' },
    { seq: 5, runId: 'run-1', type: 'run_end', status: 'ok', durationMs: 1200 },
  ];
  const stoppedRunIds: string[] = [];
  const approvalLedger = new Map<string, string>();
  const pendingApprovals = new Set(['req-allow-1', 'req-deny-1', 'req-no-approve']);
  const approvalDecisions: Array<{ requestId: string; decision: string }> = [];

  const svc = new serviceMod.RemoteRelayService({
    store: new storeMod.RemoteRelayStore({ file: path.join(DATA_ROOT, 'service.json') }),
    fetchImpl: fakeFetch,
    activeRuns: () => [activeRun],
    replayRun: (runId: string) => (runId === 'run-1' ? runEvents : null),
    stopRun: (runId: string) => {
      stoppedRunIds.push(runId);
      return runId === 'run-active-1';
    },
    isWorkspaceAllowed: serviceMod.defaultWorkspaceAllowed,
    respondPermission: (requestId: string, decision: { behavior: string }) => {
      if (!pendingApprovals.has(requestId) || approvalLedger.has(requestId)) return null;
      approvalLedger.set(requestId, decision.behavior);
      approvalDecisions.push({ requestId, decision: decision.behavior });
      return 'agent-a';
    },
    permissionRequestStatus: (requestId: string) =>
      requestId === 'req-interrupted' ? 'interrupted' : (approvalLedger.get(requestId) ?? null),
    log: () => undefined,
  });
  svc.setPort(1);
  // 初始快照：未配置、未连接
  const snap0 = svc.snapshot();
  eq(snap0.status, 'unconfigured', '初始状态 unconfigured');
  eq(snap0.enabled, false, '初始默认关闭');
  eq(snap0.relays.length, 0, '初始无中继配置');

  // 多中继：新增 / 切换激活 / 删除（一期单选激活）
  const created = svc.createRelay({ name: '本地测试中继', url: relayUrl, enabled: false });
  ok(created.ok, '创建第一条中继配置（默认关闭）');
  const relayId = created.ok ? created.relayId : '';
  const created2 = svc.createRelay({ name: '备用中继', url: 'https://relay2.example.com', enabled: false });
  ok(created2.ok, '创建第二条中继配置（多中继数据模型）');
  const relay2Id = created2.ok ? created2.relayId : '';
  ok(svc.activateRelay(relay2Id).ok, '切换激活第二条中继');
  eq(svc.snapshot().activeRelayId, relay2Id, '激活项切到第二条');
  eq(svc.snapshot().relays.filter(r => r.active).map(r => r.id), [relay2Id], '同一时间只有一条处于激活');
  ok(svc.deleteRelay(relay2Id).ok, '删除第二条中继');
  eq(svc.snapshot().activeRelayId, relayId, '删除激活项后回落第一条');
  eq(svc.snapshot().status, 'disabled', '激活中继关闭时状态 disabled');
  ok(!svc.activateRelay('rl_missing').ok, '激活不存在的返回失败');
  ok(!svc.deleteRelay('rl_missing').ok, '删除不存在的返回失败');

  // 首次登记：用快照里的公钥 POST /devices 到真中继
  const activeRelay = svc.getStore().getActiveRelay();
  ok(activeRelay !== null, '激活中继有设备身份');
  const registerRes = await fetch(`${relayUrl}/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gate-admin-token-1234567890' },
    body: JSON.stringify({ deviceId: activeRelay!.deviceId, publicKey: activeRelay!.publicKey, name: 'OPC 测试机' }),
  });
  eq(registerRes.status, 200, '中继登记设备公钥成功');
  const hint = svc.snapshot().registerHint;
  ok(Boolean(hint) && hint!.command.includes('/devices') && hint!.command.includes(activeRelay!.deviceId), '快照 registerHint 给出登记命令与设备 ID');
  ok(hint!.command.includes('$RELAY_ADMIN_TOKEN'), 'registerHint 用环境变量占位，不含管理员令牌');
  ok(!JSON.stringify(svc.snapshot()).includes('gate-admin-token'), '管理 API 快照不泄露中继管理员令牌');
  ok(!JSON.stringify(svc.snapshot()).includes(activeRelay!.privateKeyPlain ?? '__none__'), '管理 API 快照不泄露设备私钥');

  // 打开开关 → 连接真中继
  ok(svc.updateRelay(relayId, { enabled: true }).ok, '打开总开关（enabled=true）');
  const connected = await waitFor(() => svc.snapshot().status === 'connected', 5000);
  ok(connected, 'OPC 中继客户端连接真中继成功（WSS 握手签名通过）', `status=${svc.snapshot().status} detail=${svc.snapshot().detail}`);
  if (!connected) throw new Error(`未能连接中继：${svc.snapshot().detail}`);
  const snapConn = svc.snapshot();
  eq(snapConn.relayVersion, RELAY_VERSION, '快照记录中继版本');
  eq(snapConn.protocolVersion, 1, '快照记录协议版本 1');
  eq(snapConn.enabled, true, '快照 enabled = true');
  eq(snapConn.registerHint?.relayUrl, relayUrl.replace(/^http/, 'ws'), 'registerHint 记录归一化中继地址');
  ok(snapConn.relay?.url === relayUrl.replace(/^http/, 'ws'), '快照中继地址为 ws://（本机调试）');

  // 测试连接（healthz + 版本协商，不配对也能测）
  const tcOk = await svc.testConnection(relayUrl);
  ok(tcOk.ok && tcOk.reachable && tcOk.compatible && tcOk.protocolVersion === 1 && tcOk.relayVersion === RELAY_VERSION, 'testConnection 对真中继通过并完成版本协商');
  const tcBadUrl = await svc.testConnection('ws://relay.example.com');
  ok(!tcBadUrl.ok && !tcBadUrl.reachable && tcBadUrl.message.includes('加密'), 'testConnection 拒绝公网明文 ws://');
  const tcInsecureLocal = await svc.testConnection(`http://127.0.0.1:${relay.port}`);
  ok(tcInsecureLocal.ok, 'testConnection 允许本机 http（测试连接用）');

  // 假中继：/healthz 不是 opc-relay / 协议版本不兼容
  const fakeRelay = createServer((req, res) => {
    if (req.url === '/healthz') {
      const incompatible = (req.headers['x-case'] as string) === 'incompatible';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          incompatible
            ? { ok: true, name: 'opc-relay', version: '9.9.9', protocolVersion: 99 }
            : { ok: true, name: 'other-service', version: '1.0.0', protocolVersion: 1 }
        )
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => fakeRelay.listen(0, '127.0.0.1', resolve));
  const fakeRelayPort = (fakeRelay.address() as { port: number }).port;
  const tcOther = await svc.testConnection(`http://127.0.0.1:${fakeRelayPort}`);
  ok(!tcOther.ok && !tcOther.reachable && tcOther.message.includes('不像 OPC 中继'), 'testConnection 识别非 OPC 中继（/healthz 响应不符）');
  const tcIncompat = await svc.testConnection(`http://127.0.0.1:${fakeRelayPort}/?x=1`);
  ok(!tcIncompat.ok, 'testConnection 对带查询参数的地址拒绝');
  await new Promise<void>(resolve => fakeRelay.close(() => resolve()));
  // 版本不兼容分支：用带 x-case 头的真实请求无法由 testConnection 控制，改用本地假服务监听同端口不可行；
  // 这里通过把假服务放在另一个端口并直接 fetch 断言 testConnection 对 protocolVersion 的判断（见下）
  const fakeRelay2 = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name: 'opc-relay', version: '9.9.9', protocolVersion: 99 }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => fakeRelay2.listen(0, '127.0.0.1', resolve));
  const fakeRelay2Port = (fakeRelay2.address() as { port: number }).port;
  const tcIncompatible = await svc.testConnection(`http://127.0.0.1:${fakeRelay2Port}`);
  ok(!tcIncompatible.ok && tcIncompatible.reachable === true && tcIncompatible.compatible === false, 'testConnection 报告协议版本不兼容');
  ok(tcIncompatible.message.includes('不兼容'), '版本不兼容文案含「不兼容」');
  await new Promise<void>(resolve => fakeRelay2.close(() => resolve()));

  // 配对码：权限全关时拒绝；打开 read+dispatch 后生成
  svc.setPairPermissions({ read: false, dispatch: false, approve: false });
  const codeDenied = await svc.createPairCode();
  ok(!codeDenied.ok && codeDenied.error.includes('至少一项权限'), '权限全关时拒绝生成配对码');
  ok(svc.setPairPermissions({ read: true, dispatch: true, approve: false }).ok, '设置配对默认权限 read+dispatch');
  const codeA = await svc.createPairCode();
  ok(codeA.ok, '生成配对码（经中继 pair.create 下发摘要）');
  if (!codeA.ok) throw new Error(`生成配对码失败：${codeA.error}`);
  ok(codeA.code.length === 8 && codeA.expiresAt > Date.now(), '配对码 8 位且未过期');
  const snapCode = svc.snapshot();
  eq(snapCode.pairCode?.code, codeA.code, '快照返回当前待用配对码（明文只在本机内存）');
  eq(snapCode.pairCode?.permissions, { read: true, dispatch: true, approve: false }, '快照配对码权限与设置一致');

  // 远程端 A（Muse）：POST /pair 换访问令牌 → POST /session 换票据
  const pairA = await fetch(`${relayUrl}/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: codeA.code, clientName: '测试 Muse', clientType: 'muse' }),
  });
  const pairABody = (await pairA.json()) as Record<string, unknown>;
  eq(pairA.status, 200, '远程端 A 用配对码配对成功');
  ok(typeof pairABody.accessToken === 'string' && typeof pairABody.clientId === 'string', '配对返回访问令牌与 clientId');
  eq(pairABody.permissions, { read: true, dispatch: true, approve: false }, '远程端 A 权限 = read+dispatch');
  const clientAId = String(pairABody.clientId);
  const sessionA = await fetch(`${relayUrl}/session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${String(pairABody.accessToken)}` },
  });
  const sessionABody = (await sessionA.json()) as { ticket?: string };
  ok(sessionA.status === 200 && typeof sessionABody.ticket === 'string', '远程端 A 换取会话票据');
  const ticketA = String(sessionABody.ticket);

  // pair.created 事件 → OPC 本地名单登记；配对码一次性清空
  ok(await waitFor(() => svc.snapshot().clients.some(c => c.clientId === clientAId), 3000), 'pair.created 事件后本地名单出现远程端 A');
  eq(svc.snapshot().pairCode, null, '配对成功后待用配对码清空（一次性）');
  const clientAView = svc.snapshot().clients.find(c => c.clientId === clientAId);
  eq(clientAView?.name, '测试 Muse', '本地名单记录远程端名称');
  eq(clientAView?.type, 'muse', '本地名单记录远程端类型');
  eq(clientAView?.online, true, '刚配对/活跃的远程端在线');
  eq(clientAView?.revokedAt, null, '未吊销');

  const sendCommandTo = async (
    baseUrl: string,
    ticket: string,
    frame: { id?: string; type: string; payload?: Record<string, unknown> }
  ) => {
    const id = frame.id ?? crypto.randomUUID();
    const res = await fetch(`${baseUrl}/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ticket}` },
      body: JSON.stringify({ v: 1, id, kind: 'command', type: frame.type, ts: Date.now(), enc: null, payload: frame.payload ?? {} }),
    });
    const body = (await res.json()) as { payload?: Record<string, unknown> } & Record<string, unknown>;
    return { status: res.status, id, payload: body.payload ?? body, raw: body };
  };
  const sendCommand = (ticket: string, frame: { id?: string; type: string; payload?: Record<string, unknown> }) =>
    sendCommandTo(relayUrl, ticket, frame);

  // ping
  const pingRes = await sendCommand(ticketA, { type: 'ping' });
  eq(pingRes.status, 200, 'ping 命令 HTTP 200');
  eq(pingRes.payload.ok, true, 'ping 响应 ok=true');
  eq(pingRes.payload.protocolVersion, 1, 'ping 响应带协议版本');
  eq(typeof pingRes.payload.ts, 'number', 'ping 响应带时间戳');

  // agents.list：精简字段 + 状态映射
  const agentsRes = await sendCommand(ticketA, { type: 'agents.list' });
  eq(agentsRes.status, 200, 'agents.list HTTP 200');
  eq(agentsRes.payload.ok, true, 'agents.list 响应 ok=true');
  const agentRows = agentsRes.payload.agents as Array<Record<string, unknown>>;
  eq(agentRows.map(a => [a.id, a.name, a.status]), [
    ['agent-a', 'Agent A', 'online'],
    ['agent-busy', '忙碌助手', 'busy'],
    ['agent-c', 'agent-c', 'needs_login'],
    ['agent-d', 'agent-d', 'offline'],
  ], 'agents.list 只回 id/name/status 四档（busy/online/needs_login/offline）');
  ok(agentRows.every(a => Object.keys(a).sort().join(',') === 'id,name,status'), 'agents.list 不泄露路径/账号/版本等字段');
  ok(!JSON.stringify(agentsRes.payload).includes('/secret/path'), 'agents.list 不回本地路径');

  // runs.active
  const activeRes = await sendCommand(ticketA, { type: 'runs.active' });
  eq(activeRes.payload.ok, true, 'runs.active ok=true');
  eq(activeRes.payload.runs, [{ runId: 'run-active-1', agentId: 'agent-busy', sessionId: 'sess-1', startedAt: 1000 }], 'runs.active 返回活跃 run 快照');

  // run.status：聚合事件、截断/脱敏、not_found
  const statusRes = await sendCommand(ticketA, { type: 'run.status', payload: { runId: 'run-1' } });
  eq(statusRes.payload.ok, true, 'run.status ok=true');
  eq(statusRes.payload.status, 'ok', 'run.status 聚合 run_end 状态');
  eq(statusRes.payload.finished, true, 'run.status finished=true');
  eq(statusRes.payload.sessionId, 'sess-1', 'run.status 带 sessionId');
  eq(statusRes.payload.agentId, 'agent-a', 'run.status 带 agentId');
  ok(String(statusRes.payload.answer).includes('第一行'), 'run.status 返回最终答复文本');
  eq(statusRes.payload.answerTruncated, false, 'run.status 未超长不截断');
  ok(String(statusRes.payload.progress).includes('[路径]') && !String(statusRes.payload.progress).includes('secret.txt'), 'run.status 进度摘要脱敏本地路径');
  eq(statusRes.payload.durationMs, 1200, 'run.status 带耗时');
  const statusMissing = await sendCommand(ticketA, { type: 'run.status', payload: { runId: 'nope' } });
  eq(statusMissing.payload.error, 'not_found', 'run.status 找不到 run 回 not_found');
  const statusEmpty = await sendCommand(ticketA, { type: 'run.status', payload: {} });
  eq(statusEmpty.payload.error, 'invalid_payload', 'run.status 缺 runId 回 invalid_payload');

  // run.stop
  const stopRes = await sendCommand(ticketA, { type: 'run.stop', payload: { runId: 'run-active-1' } });
  eq(stopRes.payload.ok, true, 'run.stop 中止活跃 run 成功');
  eq(stoppedRunIds, ['run-active-1'], 'run.stop 调用本地 stopRun');
  const stopMissing = await sendCommand(ticketA, { type: 'run.stop', payload: { runId: 'missing-run' } });
  eq(stopMissing.payload.error, 'not_found', 'run.stop 找不到 run 回 not_found');

  // chat.send：新会话（建会话 → 读到 run_start 即退订 → 异步返回）
  const secretMessage = '超级机密的消息正文ABC 请帮我看看';
  const chatRes = await sendCommand(ticketA, {
    type: 'chat.send',
    payload: { agentId: 'agent-a', message: secretMessage },
  });
  eq(chatRes.status, 200, 'chat.send HTTP 200');
  eq(chatRes.payload.ok, true, 'chat.send 响应 ok=true');
  eq(chatRes.payload.async, true, 'chat.send 为异步模型（async=true）');
  eq(chatRes.payload.runId, 'run-new-1', 'chat.send 返回首条 run_start 的 runId');
  eq(chatRes.payload.sessionId, 'sess-new-1', 'chat.send 返回新建会话 sessionId');
  eq(chatRes.payload.title, '远程 · 测试 Muse', 'chat.send 会话标题带「远程 · <远程端名>」前缀');
  const createCall = localCalls.find(c => c.path === '/api/sessions' && c.method === 'POST');
  eq((createCall?.body as Record<string, unknown>)?.title, '远程 · 测试 Muse', '建会话请求带远程标题');
  eq((createCall?.body as Record<string, unknown>)?.agentId, 'agent-a', '建会话请求带 agentId');
  eq((createCall?.body as Record<string, unknown>)?.kind, 'direct', '建会话 kind=direct');
  const chatCall = localCalls.find(c => c.path === '/api/chat' && c.method === 'POST');
  eq((chatCall?.body as Record<string, unknown>)?.message, secretMessage, '/api/chat 请求带原始消息');
  ok(localCalls.filter(c => c.path === '/api/agents' || c.path.startsWith('/api/sessions') || c.path === '/api/chat').every(c => c.headers['x-opc-token'] === LOCAL_TOKEN), '本地 API 调用带 x-opc-token 头');

  // chat.send：续聊已有会话 / 会话不存在
  const beforeCalls = localCalls.length;
  const chatContinue = await sendCommand(ticketA, { type: 'chat.send', payload: { sessionId: 'sess-1', message: '继续' } });
  eq(chatContinue.payload.ok, true, 'chat.send 续聊已有会话 ok=true');
  eq(chatContinue.payload.sessionId, 'sess-1', '续聊返回原 sessionId');
  ok(!localCalls.slice(beforeCalls).some(c => c.path === '/api/sessions' && c.method === 'POST'), '续聊不再新建会话');
  const chatNotFound = await sendCommand(ticketA, { type: 'chat.send', payload: { sessionId: 'nope', message: 'hi' } });
  eq(chatNotFound.payload.error, 'not_found', 'chat.send 续聊不存在的会话回 not_found');
  const chatNoTarget = await sendCommand(ticketA, { type: 'chat.send', payload: { message: 'hi' } });
  eq(chatNoTarget.payload.error, 'invalid_payload', 'chat.send 既无 agentId 又无 sessionId 回 invalid_payload');
  const chatEmpty = await sendCommand(ticketA, { type: 'chat.send', payload: { agentId: 'agent-a', message: '   ' } });
  eq(chatEmpty.payload.error, 'invalid_payload', 'chat.send 空消息回 invalid_payload');

  // chat.send：cwd 授权（已授权工作区放行 / 未授权拒绝）
  const callsBeforeCwd = localCalls.length;
  const chatBadCwd = await sendCommand(ticketA, {
    type: 'chat.send',
    payload: { agentId: 'agent-a', message: '在别的目录干活', cwd: otherDir },
  });
  eq(chatBadCwd.payload.error, 'invalid_payload', 'chat.send 未授权 cwd 回 invalid_payload');
  ok(String(chatBadCwd.payload.message).includes('不在已授权工作区'), 'cwd 越界错误文案说明授权工作区');
  eq(localCalls.slice(callsBeforeCwd).filter(c => c.path === '/api/sessions' || c.path === '/api/chat').length, 0, 'cwd 越界时不调用本地建会话/对话');
  const chatGoodCwd = await sendCommand(ticketA, {
    type: 'chat.send',
    payload: { agentId: 'agent-a', message: '在授权目录干活', cwd: allowedDir },
  });
  eq(chatGoodCwd.payload.ok, true, 'chat.send 已授权 cwd 放行');
  const cwdCreate = localCalls.slice(callsBeforeCwd).find(c => c.path === '/api/sessions' && c.method === 'POST');
  eq((cwdCreate?.body as Record<string, unknown>)?.cwd, allowedDir, '已授权 cwd 透传给建会话请求');

  // 批次 3：group.send（POST /api/group-chat，异步返回 sessionId + runId）
  const callsBeforeGroup = localCalls.length;
  const groupRes = await sendCommand(ticketA, {
    type: 'group.send',
    payload: { memberIds: ['agent-a', 'agent-busy', 'agent-a'], message: '群聊派活正文', mode: 'broadcast' },
  });
  eq(groupRes.status, 200, 'group.send HTTP 200');
  eq(groupRes.payload.ok, true, 'group.send 响应 ok=true');
  eq(groupRes.payload.sessionId, 'sess-group-1', 'group.send 返回 group_init 的 sessionId');
  eq(groupRes.payload.runId, 'run-group-1', 'group.send 返回首条 run_start 的 runId');
  eq(groupRes.payload.mode, 'broadcast', 'group.send 回显编排模式');
  eq(groupRes.payload.title, '远程 · 测试 Muse', 'group.send 新群标题带远程前缀');
  eq(groupRes.payload.async, true, 'group.send 为异步模型');
  const groupCall = localCalls.slice(callsBeforeGroup).find(c => c.path === '/api/group-chat' && c.method === 'POST');
  eq((groupCall?.body as Record<string, unknown>)?.agentIds, ['agent-a', 'agent-busy'], 'group.send 成员去重后透传 agentIds');
  eq((groupCall?.body as Record<string, unknown>)?.orchestration, 'broadcast', 'group.send 透传编排模式');
  eq((groupCall?.body as Record<string, unknown>)?.title, '远程 · 测试 Muse', 'group.send 透传标题');
  const groupBadMode = await sendCommand(ticketA, { type: 'group.send', payload: { memberIds: ['agent-a'], message: 'hi', mode: 'nope' } });
  eq(groupBadMode.payload.error, 'invalid_payload', 'group.send 非法模式回 invalid_payload');
  const groupNoMembers = await sendCommand(ticketA, { type: 'group.send', payload: { message: 'hi' } });
  eq(groupNoMembers.payload.error, 'invalid_payload', 'group.send 空成员回 invalid_payload');
  const groupBadCwd = await sendCommand(ticketA, {
    type: 'group.send',
    payload: { memberIds: ['agent-a'], message: 'hi', cwd: otherDir },
  });
  eq(groupBadCwd.payload.error, 'invalid_payload', 'group.send 未授权 cwd 回 invalid_payload');

  // 重复 id 幂等（中继缓存 + OPC 本地 processed 缓存）
  const dupId = 'dup-ping-1';
  const dup1 = await sendCommand(ticketA, { id: dupId, type: 'ping' });
  const auditBeforeDup = svc.snapshot().audit.length;
  const dup2 = await sendCommand(ticketA, { id: dupId, type: 'ping' });
  eq(dup2.payload.ok, true, '重复 id 命令仍返回成功');
  eq(dup2.payload.ts, dup1.payload.ts, '重复 id 返回缓存结果（ts 一致）');
  // 直接调 OPC 入站处理验证本地幂等（不经过中继缓存）
  const svcAny = svc as unknown as { handleCommand: (f: Record<string, unknown>) => Promise<Record<string, unknown>> };
  const directFrame = {
    v: 1,
    id: 'direct-dup-1',
    kind: 'command',
    type: 'ping',
    ts: Date.now(),
    enc: null,
    payload: {},
    from: { clientId: clientAId, name: '测试 Muse', type: 'muse', permissions: { read: true, dispatch: true, approve: false } },
  };
  const direct1 = await svcAny.handleCommand(directFrame);
  const auditAfterFirst = svc.snapshot().audit.length;
  const direct2 = await svcAny.handleCommand(directFrame);
  eq(direct2, direct1, 'OPC 本地重复帧返回缓存响应');
  eq(svc.snapshot().audit.length, auditAfterFirst, 'OPC 本地重复帧不重复写审计');
  ok(auditAfterFirst >= auditBeforeDup, '审计随命令追加');

  // 远程端 B（只读）：配对默认权限改成只读 → 配对 → chat.send 被拒（中继层 403）
  svc.setPairPermissions({ read: true, dispatch: false, approve: false });
  const codeB = await svc.createPairCode();
  ok(codeB.ok, '只读权限下生成第二个配对码');
  if (!codeB.ok) throw new Error('第二个配对码失败');
  const pairB = await fetch(`${relayUrl}/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: codeB.code, clientName: '只读观察者', clientType: 'generic' }),
  });
  const pairBBody = (await pairB.json()) as Record<string, unknown>;
  eq(pairB.status, 200, '远程端 B 配对成功');
  eq(pairBBody.permissions, { read: true, dispatch: false, approve: false }, '远程端 B 权限 = read');
  const ticketB = String(((await (await fetch(`${relayUrl}/session`, { method: 'POST', headers: { Authorization: `Bearer ${String(pairBBody.accessToken)}` } })).json()) as { ticket?: string }).ticket);
  const readOnlyDispatch = await sendCommand(ticketB, { type: 'chat.send', payload: { agentId: 'agent-a', message: '越权派活' } });
  eq(readOnlyDispatch.status, 403, '只读远程端派活被中继拦截（403）');
  eq(readOnlyDispatch.payload.error, 'forbidden_command', '中继层拒绝码 forbidden_command');
  const readOnlyList = await sendCommand(ticketB, { type: 'agents.list' });
  eq(readOnlyList.payload.ok, true, '只读远程端可以 agents.list');
  // OPC 本地二次权限校验（模拟中继被绕过：直接送入 from 元数据为只读的帧）
  const clientBId = String(pairBBody.clientId);
  const localDenied = await svcAny.handleCommand({
    v: 1,
    id: 'local-denied-1',
    kind: 'command',
    type: 'chat.send',
    ts: Date.now(),
    enc: null,
    payload: { agentId: 'agent-a', message: '绕过中继的越权' },
    from: { clientId: clientBId, name: '只读观察者', type: 'generic', permissions: { read: false, dispatch: false, approve: false } },
  });
  eq(localDenied.ok, false, 'OPC 本地二次权限校验拦截越权命令');
  eq(localDenied.error, 'forbidden_command', '本地拦截错误码 forbidden_command');

  // 远程端 C（3D 办公室）：approve 权限 → approval.respond（批次 3，与 A228 共用出口）
  svc.setPairPermissions({ read: true, dispatch: false, approve: true });
  const codeC = await svc.createPairCode();
  ok(codeC.ok, '审批权限下生成第三个配对码');
  if (!codeC.ok) throw new Error('第三个配对码失败');
  const pairC = await fetch(`${relayUrl}/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: codeC.code, clientName: '3D 办公室', clientType: 'office' }),
  });
  const pairCBody = (await pairC.json()) as Record<string, unknown>;
  eq(pairC.status, 200, '远程端 C 配对成功');
  eq(pairCBody.permissions, { read: true, dispatch: false, approve: true }, '远程端 C 权限 = read+approve');
  const ticketC = String(((await (await fetch(`${relayUrl}/session`, { method: 'POST', headers: { Authorization: `Bearer ${String(pairCBody.accessToken)}` } })).json()) as { ticket?: string }).ticket);
  ok(await waitFor(() => svc.snapshot().clients.length >= 3, 2000), '三个远程端都进入本地名单');
  eq(svc.snapshot().clients.find(c => c.clientId === String(pairCBody.clientId))?.type, 'office', '本地名单记录办公室类型');

  const approvalAllow = await sendCommand(ticketC, {
    type: 'approval.respond',
    payload: { requestId: 'req-allow-1', decision: 'allow' },
  });
  eq(approvalAllow.status, 200, 'approval.respond HTTP 200');
  eq(approvalAllow.payload.ok, true, 'approval.respond allow 成功');
  eq(approvalAllow.payload.requestId, 'req-allow-1', 'approval.respond 回显 requestId');
  eq(approvalAllow.payload.decision, 'allow', 'approval.respond 回显决策 allow');
  eq(approvalAllow.payload.agentId, 'agent-a', 'approval.respond 回显审批所属 agentId');
  eq(approvalDecisions, [{ requestId: 'req-allow-1', decision: 'allow' }], '审批答复走同一出口（respondPermissionAnywhere）');
  const approvalDeny = await sendCommand(ticketC, {
    type: 'approval.respond',
    payload: { requestId: 'req-deny-1', allow: false },
  });
  eq(approvalDeny.payload.ok, true, 'approval.respond allow=false 等价 deny');
  eq(approvalDeny.payload.decision, 'deny', 'approval.respond allow=false 回显 deny');
  eq(approvalLedger.get('req-deny-1'), 'deny', 'deny 决策落入审批台账');
  const approvalDup = await sendCommand(ticketC, {
    type: 'approval.respond',
    payload: { requestId: 'req-allow-1', decision: 'deny' },
  });
  eq(approvalDup.payload.ok, false, '重复审批答复失败');
  eq(approvalDup.payload.error, 'already_processed', '重复审批答复回 already_processed（先到先得）');
  eq(approvalDecisions.length, 2, '重复答复不二次调用审批出口');
  const approvalInterrupted = await sendCommand(ticketC, {
    type: 'approval.respond',
    payload: { requestId: 'req-interrupted', decision: 'allow' },
  });
  eq(approvalInterrupted.payload.error, 'already_processed', '重启失效的审批回 already_processed');
  ok(String(approvalInterrupted.payload.message).includes('重启'), '重启失效审批的文案说明需重新发起任务');
  const approvalNotFound = await sendCommand(ticketC, {
    type: 'approval.respond',
    payload: { requestId: 'req-unknown', decision: 'allow' },
  });
  eq(approvalNotFound.payload.error, 'not_found', '不存在的审批请求回 not_found');
  const approvalBadDecision = await sendCommand(ticketC, {
    type: 'approval.respond',
    payload: { requestId: 'req-allow-1', decision: 'maybe' },
  });
  eq(approvalBadDecision.payload.error, 'invalid_payload', '非法 decision 回 invalid_payload');
  const approvalNoRequestId = await sendCommand(ticketC, { type: 'approval.respond', payload: {} });
  eq(approvalNoRequestId.payload.error, 'invalid_payload', '缺 requestId 回 invalid_payload');
  const approvalNoPerm = await sendCommand(ticketA, {
    type: 'approval.respond',
    payload: { requestId: 'req-no-approve', decision: 'allow' },
  });
  eq(approvalNoPerm.status, 403, '无 approve 权限的远程端审批被中继拦截（403）');
  eq(approvalNoPerm.payload.error, 'forbidden_command', '中继拒绝码 forbidden_command');
  const localApprovalDenied = await svcAny.handleCommand({
    v: 1,
    id: 'local-approval-denied-1',
    kind: 'command',
    type: 'approval.respond',
    ts: Date.now(),
    enc: null,
    payload: { requestId: 'req-no-approve', decision: 'allow' },
    from: { clientId: clientAId, name: '测试 Muse', type: 'muse', permissions: { read: true, dispatch: true, approve: false } },
  });
  eq(localApprovalDenied.ok, false, 'OPC 本地二次权限校验拦截越权审批');
  eq(localApprovalDenied.error, 'forbidden_command', '本地越权审批错误码 forbidden_command');

  // 事件帧经真中继 /events 送达并按权限过滤（不转发 SSE 原帧）
  const fetchEvents = async (ticket: string, after: number, waitMs = 0) => {
    const res = await fetch(`${relayUrl}/events?after=${after}&wait=${waitMs}`, {
      headers: { Authorization: `Bearer ${ticket}` },
    });
    const body = (await res.json()) as {
      events?: Array<{ seq: number; frame: Record<string, unknown> }>;
      nextSeq?: number;
    };
    return { status: res.status, body };
  };
  const eventStart = await fetchEvents(ticketC, 0);
  eq(eventStart.status, 200, '审批端可拉取 /events');
  const afterSeq = eventStart.body.nextSeq ?? 0;
  // 触发 agent 状态变化（agent-c 从 needs_login → busy），经真中继送达
  runHubMod.runHub.create('run-status-e2e-1');
  runHubMod.publishRunEvent({ seq: 1, runId: 'run-status-e2e-1', type: 'run_start', sessionId: 'sess-1', messageId: 'ms1', agentId: 'agent-c' } as never);
  const statusChanged = await waitFor(async () => {
    const snap = await fetchEvents(ticketB, 0);
    return snap.body.events?.some(e => e.frame.type === 'agent.status' && (e.frame.payload as Record<string, unknown>)?.agentId === 'agent-c' && (e.frame.payload as Record<string, unknown>)?.status === 'busy');
  }, 5000, 'agent.status 变化送达');
  ok(statusChanged, 'agent.status 变化经真中继送达远程端');
  runHubMod.publishRunEvent({ seq: 2, runId: 'run-status-e2e-1', type: 'run_end', status: 'ok' } as never);
  runHubMod.runHub.create('run-e2e-1');
  runHubMod.publishRunEvent({ seq: 1, runId: 'run-e2e-1', type: 'run_start', sessionId: 'sess-1', messageId: 'm1', agentId: 'agent-a' } as never);
  runHubMod.publishRunEvent({ seq: 2, runId: 'run-e2e-1', type: 'block_delta', blockId: 'be1', channel: 'text', delta: '进度：读取 C:\\Users\\me\\secret.txt 完成' } as never);
  runHubMod.publishRunEvent({ seq: 3, runId: 'run-e2e-1', type: 'run_end', status: 'ok', durationMs: 88 } as never);
  permissionMetaMod.recordPendingPermissionMeta({
    requestId: 'req-e2e-1', agentId: 'agent-a', toolName: 'Bash', sessionId: 'sess-1',
    at: Date.now(), inputSummary: '读取 C:\\Users\\me\\secret.txt',
  });
  const delivered = await waitFor(async () => {
    const snap = await fetchEvents(ticketC, afterSeq);
    const types = new Set((snap.body.events ?? []).map(e => e.frame.type));
    return ['run.started', 'run.progress', 'run.finished', 'approval.requested'].every(t => types.has(t));
  }, 5000, '事件帧经中继送达');
  ok(delivered, 'run.* / approval.requested 四类事件帧经真中继送达审批端');
  const eventSnapC = await fetchEvents(ticketC, afterSeq);
  const framesC = (eventSnapC.body.events ?? []).map(e => e.frame);
  const eventOf = (type: string) => framesC.find(f => f.type === type);
  ok(framesC.every(f => f.kind === 'event' && f.v === 1 && f.enc === null && f.relayId === relayId && f.deviceId === activeRelay!.deviceId),
    '事件帧带 kind=event / v=1 / enc=null / relayId / deviceId');
  const startedPayload = framesC.find(f => f.type === 'run.started' && (f.payload as Record<string, unknown>)?.runId === 'run-e2e-1')?.payload as Record<string, unknown> | undefined;
  eq(Object.keys(startedPayload ?? {}).sort(), ['agentId', 'runId', 'sessionId', 'startedAt'], 'run.started 只含精简元信息');
  eq(startedPayload?.runId, 'run-e2e-1', 'run.started 带 runId');
  eq(startedPayload?.agentId, 'agent-a', 'run.started 带 agentId');
  const progressPayload = eventOf('run.progress')?.payload as Record<string, unknown> | undefined;
  ok(typeof progressPayload?.progress === 'string' && progressPayload.progress.includes('[路径]') && !String(progressPayload.progress).includes('secret.txt'),
    'run.progress 进度经中继送达且路径脱敏', JSON.stringify(progressPayload));
  eq((eventOf('run.finished')?.payload as Record<string, unknown> | undefined)?.status, 'ok', 'run.finished 状态经中继送达');
  eq(Object.keys((eventOf('approval.requested')?.payload ?? {}) as Record<string, unknown>).sort(),
    ['agentId', 'inputSummary', 'requestId', 'sessionId', 'toolName'], 'approval.requested 只含精简字段');
  ok(!JSON.stringify(framesC).includes('secret.txt') && !JSON.stringify(framesC).includes('\n'),
    '经中继的事件帧不含本地路径或 SSE 原帧换行正文');
  ok(typeof progressPayload?.progress === 'string' && !progressPayload.progress.includes('\n') && progressPayload.progress.length <= 200,
    'run.progress 只取最后一行且 ≤200 字');
  const eventSnapA = await fetchEvents(ticketA, afterSeq);
  const eventSnapB = await fetchEvents(ticketB, afterSeq);
  ok(!(eventSnapA.body.events ?? []).some(e => e.frame.type === 'approval.requested'),
    '无 approve 权限的远程端 A 收不到 approval.requested');
  ok(!(eventSnapB.body.events ?? []).some(e => e.frame.type === 'approval.requested'),
    '只读远程端 B 收不到 approval.requested');
  ok((eventSnapB.body.events ?? []).some(e => e.frame.type === 'run.started'),
    '只读远程端 B 仍能收到 run.started');

  // 审计：命令与摘要，不含消息正文 / 令牌
  const snapAudit = svc.snapshot();
  const auditJson = JSON.stringify(snapAudit.audit);
  ok(snapAudit.audit.length > 0, '审计日志非空');
  ok(!auditJson.includes('超级机密的消息正文ABC'), '审计日志不含 chat.send 消息正文');
  ok(!auditJson.includes('绕过中继的越权') && !auditJson.includes('越权派活'), '审计日志不含被拒命令的消息正文');
  const chatAudit = snapAudit.audit.find(a => a.command === 'chat.send' && a.ok);
  ok(Boolean(chatAudit) && /消息 \d+ 字/.test(chatAudit!.summary), 'chat.send 审计只记「消息 N 字」摘要');
  ok(snapAudit.audit.some(a => a.command === 'agents.list' && a.ok && a.clientName === '测试 Muse'), '审计记录远程端名称与命令');
  ok(snapAudit.audit.some(a => a.command === 'chat.send' && !a.ok && a.error === 'forbidden_command'), '被拒命令审计标记失败与错误码');
  ok(snapAudit.audit.every(a => a.clientId !== undefined), '审计条目带 clientId');
  ok(!auditJson.includes(String(pairABody.accessToken)), '审计日志不含远程端访问令牌');
  const diskText = readFileSync(path.join(DATA_ROOT, 'service.json'), 'utf8');
  ok(!diskText.includes('超级机密的消息正文ABC'), '落盘配置不含消息正文');
  ok(!diskText.includes('"code"') && !diskText.includes(codeA.code), '落盘配置不含配对码明文');
  ok(!diskText.includes(String(pairABody.accessToken)), '落盘配置不含远程端访问令牌');

  // 吊销：即时生效（中继删票据 + 本地标记 + 旧票据命令 401 + 本地二次校验 unauthorized）
  const revokeA = await svc.revokeClient(clientAId);
  ok(revokeA.ok, '吊销远程端 A 成功');
  ok(await waitFor(() => svc.snapshot().clients.find(c => c.clientId === clientAId)?.revokedAt !== null, 2000), '本地名单标记 A 已吊销');
  const afterRevoke = await sendCommand(ticketA, { type: 'ping' });
  eq(afterRevoke.status, 401, '被吊销远程端的旧票据立即失效（401）');
  const revokedLocal = await svcAny.handleCommand({
    v: 1,
    id: 'revoked-local-1',
    kind: 'command',
    type: 'ping',
    ts: Date.now(),
    enc: null,
    payload: {},
    from: { clientId: clientAId, name: '测试 Muse', type: 'muse', permissions: { read: true, dispatch: true, approve: false } },
  });
  eq(revokedLocal.ok, false, '本地二次校验拒绝已吊销远程端');
  eq(revokedLocal.error, 'unauthorized', '已吊销远程端错误码 unauthorized');
  const revokeMissing = await svc.revokeClient('rc_missing');
  ok(!revokeMissing.ok && revokeMissing.error.includes('不存在'), '吊销不存在的远程端返回失败');

  // 关开关 → 立即断开（中继侧看到 OPC 离线），不产生重连；重新打开 → 重新连上
  ok(svc.updateRelay(relayId, { enabled: false }).ok, '关闭总开关');
  ok(await waitFor(() => !relay.hub.getOpc(activeRelay!.deviceId), 3000), '关闭开关后中继侧连接断开');
  eq(svc.snapshot().status, 'disabled', '关闭后快照状态 disabled');
  eq(svc.snapshot().enabled, false, '关闭后快照 enabled=false');
  ok(svc.updateRelay(relayId, { enabled: true }).ok, '重新打开总开关');
  ok(await waitFor(() => svc.snapshot().status === 'connected', 5000), '重新打开后自动重连成功');

  // 未认证设备：把设备公钥换掉（中继侧登记的是旧公钥）→ 握手被拒且提示人话
  const store2 = new storeMod.RemoteRelayStore({ file: path.join(DATA_ROOT, 'service2.json') });
  const svc2 = new serviceMod.RemoteRelayService({
    store: store2,
    fetchImpl: fakeFetch,
    log: () => undefined,
  });
  svc2.setPort(1);
  svc2.createRelay({ url: relayUrl, enabled: false });
  svc2.updateRelay(svc2.snapshot().relay!.id, { enabled: true });
  const rejected = await waitFor(() => svc2.snapshot().status === 'error' || svc2.snapshot().status === 'reconnecting', 4000);
  ok(rejected, '未登记设备连接被中继拒绝并进入错误/重连状态');
  ok(String(svc2.snapshot().detail).includes('登记'), '未登记设备的错误原因提示去登记公钥', `detail=${svc2.snapshot().detail}`);
  svc2.stop();

  // ── 3b. 多中继并行：两条真中继同时在线 / 逐条启停 / 总开关 / 独立配对与吊销 ──
  console.log('\n[3b] 多中继并行：两条真中继同时在线 / 逐条启停 / 总开关 / 独立配对与吊销');
  const relayB = await createRelayServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'gate-admin-token-second-0987654321',
    dataDir: path.join(DATA_ROOT, 'relay-second'),
    log: () => undefined,
  });
  const createdSecond = svc.createRelay({ name: '第二条真中继', url: relayB.url, enabled: false });
  ok(createdSecond.ok, '创建第二条真中继配置');
  if (!createdSecond.ok) throw new Error(createdSecond.error);
  const secondRelayId = createdSecond.relayId;
  const secondProfile = svc.getStore().getRelay(secondRelayId);
  ok(Boolean(secondProfile) && secondProfile!.deviceId !== activeRelay!.deviceId, '两条中继各自持有独立设备身份');
  const regB = await fetch(`${relayB.url}/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gate-admin-token-second-0987654321' },
    body: JSON.stringify({ deviceId: secondProfile!.deviceId, publicKey: secondProfile!.publicKey, name: 'OPC 第二测试机' }),
  });
  eq(regB.status, 200, '第二条中继登记独立设备公钥成功');
  ok(svc.updateRelay(secondRelayId, { enabled: true }).ok, '启用第二条中继');
  const bothConnected = await waitFor(() =>
    Boolean(relay.hub.getOpc(activeRelay!.deviceId)) && Boolean(relayB.hub.getOpc(secondProfile!.deviceId)) &&
    svc.snapshot().relays.filter(r => r.status === 'connected').length === 2, 6000, '双中继同时在线');
  ok(bothConnected, '两条真中继同时在线（多中继并行）',
    `relays=${JSON.stringify(svc.snapshot().relays.map(r => [r.name, r.status]))}`);
  const snapTwo = svc.snapshot();
  eq(snapTwo.relays.length, 2, '快照 relays 包含两条中继');
  eq(snapTwo.relays.filter(r => r.status === 'connected').length, 2, '两条中继状态均为 connected');
  eq(snapTwo.status, 'connected', '聚合状态为 connected');
  ok(String(snapTwo.detail).includes('2/2'), '聚合文案显示 2/2 已连接');
  ok(snapTwo.relays.every(r => r.registerCommand.includes(r.deviceId)) &&
    snapTwo.relays[0].registerCommand !== snapTwo.relays[1].registerCommand,
    '每条中继给出各自的登记命令');

  // 分别生成配对码：各自绑定到目标中继
  svc.setPairPermissions({ read: true, dispatch: true, approve: true });
  const pairCodeMain = await svc.createPairCode(relayId);
  const pairCodeSecond = await svc.createPairCode(secondRelayId);
  ok(pairCodeMain.ok && pairCodeSecond.ok, '两条中继各自生成配对码');
  if (!pairCodeMain.ok || !pairCodeSecond.ok) throw new Error('配对码生成失败');
  eq(pairCodeMain.relayId, relayId, '配对码绑定主中继');
  eq(pairCodeSecond.relayId, secondRelayId, '配对码绑定第二条中继');
  eq(svc.snapshot().pairCode?.relayId, secondRelayId, '快照待用配对码指向最近生成的目标中继');
  const pairSecond = await fetch(`${relayB.url}/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pairCodeSecond.code, clientName: '第二中继手机', clientType: 'muse' }),
  });
  const pairSecondBody = (await pairSecond.json()) as Record<string, unknown>;
  eq(pairSecond.status, 200, '远程端在第二中继配对成功');
  eq(pairSecondBody.deviceId, secondProfile!.deviceId, '第二中继把远程端绑定到第二条设备');
  const ticketSecond = String(((await (await fetch(`${relayB.url}/session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${String(pairSecondBody.accessToken)}` },
  })).json()) as { ticket?: string }).ticket);
  ok(await waitFor(() => svc.snapshot().clients.some(c => c.clientId === String(pairSecondBody.clientId) && c.relayId === secondRelayId), 3000),
    'pair.created 事件把远程端归入第二条中继');
  const pingSecond = await sendCommandTo(relayB.url, ticketSecond, { type: 'ping' });
  eq(pingSecond.status, 200, '第二条中继的命令往返成功');
  eq(pingSecond.payload.ok, true, '第二条中继 ping ok=true');
  ok(await waitFor(() => svc.snapshot().relays.every(r => r.status === 'connected'), 3000), '两条中继仍同时在线');

  // 单条启停：关第二条不影响第一条
  ok(svc.updateRelay(secondRelayId, { enabled: false }).ok, '仅关闭第二条中继');
  ok(await waitFor(() => !relayB.hub.getOpc(secondProfile!.deviceId) && Boolean(relay.hub.getOpc(activeRelay!.deviceId)), 3000),
    '第二条断开而第一条仍在线');
  eq(svc.snapshot().enabled, true, '总开关仍为 true（第一条在线）');
  eq(svc.snapshot().relays.find(r => r.id === secondRelayId)?.status, 'disabled', '第二条状态 disabled');
  eq(svc.snapshot().relays.find(r => r.id === relayId)?.status, 'connected', '第一条状态 connected');

  // 总开关一次断开 / 重连全部
  ok(svc.setAllEnabled(false).ok, '总开关关闭全部中继');
  ok(await waitFor(() => !relay.hub.getOpc(activeRelay!.deviceId) && !relayB.hub.getOpc(secondProfile!.deviceId), 3000),
    '总开关关闭后两条中继都断开');
  eq(svc.snapshot().enabled, false, '总开关关闭后快照 enabled=false');
  eq(svc.snapshot().status, 'disabled', '总开关关闭后聚合状态 disabled');
  ok(svc.setAllEnabled(true).ok, '总开关重新打开全部中继');
  ok(await waitFor(() => svc.snapshot().relays.filter(r => r.status === 'connected').length === 2, 6000),
    '总开关重新打开后两条中继都重连成功');

  // 逐条吊销只影响对应中继的远程端
  const revokeSecond = await svc.revokeClient(String(pairSecondBody.clientId));
  ok(revokeSecond.ok, '吊销第二条中继的远程端', JSON.stringify(revokeSecond));
  eq((await sendCommandTo(relayB.url, ticketSecond, { type: 'ping' })).status, 401, '第二条中继旧票据立即失效');
  eq((await sendCommand(ticketC, { type: 'ping' })).status, 200, '第一条中继的远程端 C 不受影响');

  ok(svc.deleteRelay(secondRelayId).ok, '删除第二条中继配置');
  eq(svc.snapshot().relays.length, 1, '删除后仅剩第一条中继');
  eq(svc.snapshot().status, 'connected', '第一条中继仍在线');
  await relayB.close();

  // 关闭中继后：状态进入重连，错误人话；stop 后不再连接
  svc.stop();
  await relay.close();
  try {
    rmSync(DATA_ROOT, { recursive: true, force: true });
  } catch {
    /* Windows 上 sqlite 文件可能仍被占用，忽略 */
  }

  // ── 4. 反向探针：临时放宽明文地址拦截，校验必须判红 ─────────────────────
  console.log('\n[4] 反向探针：放宽明文 ws:// 拦截后地址校验必须判红');
  const pairingSrc = readFileSync(path.join(ROOT, 'server/remote-relay/pairing.ts'), 'utf8');
  const brokenSrc = pairingSrc.replace('if (!secure && !isLocal) {', 'if (false && !secure && !isLocal) {');
  ok(brokenSrc !== pairingSrc, '反向探针：能在 pairing.ts 定位明文地址拦截分支');
  const probeFile = path.join(ROOT, 'server/remote-relay', `__probe-pairing-${process.pid}.ts`);
  try {
    writeFileSync(probeFile, brokenSrc, 'utf8');
    const brokenMod = await import(pathToFileURL(probeFile).href);
    const brokenFailures = urlRuleFailures(brokenMod.validateRelayUrl);
    ok(brokenFailures.length > 0, '反向探针：放宽明文拦截后同一套地址断言判红', brokenFailures.join(' | '));
  } finally {
    try {
      rmSync(probeFile, { force: true });
    } catch {
      /* ignore */
    }
  }
  const restored = await import(`${pathToFileURL(path.join(ROOT, 'server/remote-relay/pairing.ts')).href}?after=${Date.now()}`);
  eq(urlRuleFailures(restored.validateRelayUrl), [], '反向探针：原实现地址断言仍全绿');
}

main()
  .catch(error => {
    failures.push(`未捕获异常：${error?.stack ?? error}`);
  })
  .finally(() => {
    const passed = checks.total - failures.length;
    console.log(`\n✅ verify-remote-relay-client：${passed}/${checks.total} 通过`);
    if (failures.length > 0) {
      console.log('\n失败项：');
      for (const f of failures) console.log(`  ✗ ${f}`);
      process.exit(1);
    }
    process.exit(0);
  });
