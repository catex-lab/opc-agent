import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { RelayStore } from '../lib/store.mjs';
import { PairingService } from '../lib/pairing.mjs';
import { tempDataDir, pairCodeHash, randomPairCode, makeDeviceKeys, signHello } from './helpers.mjs';
import { opcHelloSigningString, PROTOCOL } from '../lib/protocol.mjs';

function makeClock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: ms => (t += ms) };
}

function setup(overrides = {}) {
  const clock = makeClock();
  const dataDir = tempDataDir();
  const store = new RelayStore({ dataDir, now: clock.now });
  const keys = makeDeviceKeys();
  store.upsertDevice({ deviceId: 'dev-1', name: '测试 OPC', publicKey: keys.publicKeyBase64 });
  const pairing = new PairingService({
    store,
    now: clock.now,
    config: {
      pairCodeTtlMs: 10 * 60_000,
      pairLockMs: 15 * 60_000,
      pairLockThreshold: 5,
      ticketTtlMs: 60 * 60_000,
      ...overrides,
    },
  });
  return { clock, dataDir, store, pairing, keys };
}

test('registerCodeHash：校验摘要格式、过期时间与权限对象', () => {
  const { pairing, clock } = setup();
  const t = clock.now();
  assert.equal(pairing.registerCodeHash({ deviceId: 'dev-1', codeHash: 'xyz', expiresAt: t + 1000, permissions: { read: true, dispatch: false, approve: false } }).error, 'invalid_payload');
  assert.equal(pairing.registerCodeHash({ deviceId: 'dev-1', codeHash: 'a'.repeat(64), expiresAt: t - 1, permissions: { read: true, dispatch: false, approve: false } }).error, 'invalid_payload');
  assert.equal(pairing.registerCodeHash({ deviceId: 'dev-1', codeHash: 'a'.repeat(64), expiresAt: t + 11 * 60_000, permissions: { read: true, dispatch: false, approve: false } }).error, 'invalid_payload');
  assert.equal(pairing.registerCodeHash({ deviceId: 'dev-1', codeHash: 'a'.repeat(64), expiresAt: t + 60_000, permissions: { read: true } }).error, 'invalid_payload');
  const ok = pairing.registerCodeHash({ deviceId: 'dev-1', codeHash: 'b'.repeat(64), expiresAt: t + 60_000, permissions: { read: true, dispatch: false, approve: false } });
  assert.equal(ok.ok, true);
  assert.equal(pairing.hasCodeHash('b'.repeat(64)), true);
});

test('配对成功：发长期访问令牌，落盘只存摘要不存明文，权限按配对时绑定', () => {
  const { pairing, store, clock } = setup();
  const code = randomPairCode();
  pairing.registerCodeHash({
    deviceId: 'dev-1',
    codeHash: pairCodeHash(code),
    expiresAt: clock.now() + 60_000,
    permissions: { read: true, dispatch: true, approve: false },
  });
  const r = pairing.pair({ code: code.toLowerCase(), clientName: 'Muse 手机端', clientType: 'muse', ip: '10.0.0.2' });
  assert.equal(r.ok, true);
  assert.ok(r.clientId.startsWith('rc_'));
  assert.ok(r.accessToken.length >= 32);
  assert.deepEqual(r.permissions, { read: true, dispatch: true, approve: false });
  const stored = store.getClient(r.clientId);
  assert.equal(stored.tokenHash, crypto.createHash('sha256').update(r.accessToken).digest('hex'));
  assert.notEqual(stored.tokenHash, r.accessToken);
  // 明文令牌不能出现在持久化文件里
  const raw = fs.readFileSync(store.clientsFile(), 'utf8');
  assert.equal(raw.includes(r.accessToken), false, '访问令牌明文不得落盘');
  // 配对码成功后即失效（一次性）
  assert.equal(pairing.hasCodeHash(pairCodeHash(code)), false);
});

test('配对码单次使用：第二次用同一码被拒（换 IP 排除锁定干扰）', () => {
  const { pairing, clock } = setup();
  const code = randomPairCode();
  pairing.registerCodeHash({ deviceId: 'dev-1', codeHash: pairCodeHash(code), expiresAt: clock.now() + 60_000, permissions: { read: true, dispatch: false, approve: false } });
  assert.equal(pairing.pair({ code, clientName: 'A', clientType: 'muse', ip: '10.0.0.2' }).ok, true);
  const second = pairing.pair({ code, clientName: 'B', clientType: 'muse', ip: '10.0.0.3' });
  assert.equal(second.ok, false);
  assert.equal(second.error, 'pair_invalid');
});

test('配对码过期：返回 pair_expired 且记录被清掉', () => {
  const { pairing, clock } = setup();
  const code = randomPairCode();
  pairing.registerCodeHash({ deviceId: 'dev-1', codeHash: pairCodeHash(code), expiresAt: clock.now() + 5_000, permissions: { read: true, dispatch: false, approve: false } });
  clock.advance(5_001);
  const r = pairing.pair({ code, clientName: 'A', clientType: 'muse', ip: '10.0.0.2' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'pair_expired');
  assert.equal(pairing.hasCodeHash(pairCodeHash(code)), false);
  // 过期不算「猜错」，不触发锁定
  assert.equal(pairing.lockouts.size, 0);
});

test('配对码锁定：同 IP 连续 5 次错码 → 锁 15 分钟，锁定期内正确码也拒；到期恢复', () => {
  const { pairing, clock } = setup({ pairLockMs: 15 * 60_000, pairCodeTtlMs: 60 * 60_000 });
  const code = randomPairCode();
  pairing.registerCodeHash({ deviceId: 'dev-1', codeHash: pairCodeHash(code), expiresAt: clock.now() + 30 * 60_000, permissions: { read: true, dispatch: false, approve: false } });
  const wrong = 'AAAA' + 'BBBB';
  for (let i = 1; i <= 4; i += 1) {
    const r = pairing.pair({ code: wrong, clientName: 'X', clientType: 'bot', ip: '10.9.9.9' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'pair_invalid', `第 ${i} 次错码`);
  }
  const fifth = pairing.pair({ code: wrong, clientName: 'X', clientType: 'bot', ip: '10.9.9.9' });
  assert.equal(fifth.ok, false);
  assert.equal(fifth.error, 'pair_locked');
  assert.equal(fifth.retryAfterMs, 15 * 60_000);

  // 锁定期内给出正确配对码也必须拒绝
  const duringLock = pairing.pair({ code, clientName: 'Muse', clientType: 'muse', ip: '10.9.9.9' });
  assert.equal(duringLock.ok, false);
  assert.equal(duringLock.error, 'pair_locked');
  assert.ok(duringLock.retryAfterMs > 0 && duringLock.retryAfterMs <= 15 * 60_000);

  // 其他 IP 不受影响
  assert.equal(pairing.pair({ code, clientName: 'Muse', clientType: 'muse', ip: '10.0.0.8' }).ok, true);
});

test('锁定到期后恢复；成功配对清零失败计数', () => {
  const { pairing, clock } = setup({ pairLockMs: 1_000, pairCodeTtlMs: 60 * 60_000 });
  const code = randomPairCode();
  pairing.registerCodeHash({ deviceId: 'dev-1', codeHash: pairCodeHash(code), expiresAt: clock.now() + 60_000, permissions: { read: true, dispatch: false, approve: false } });
  for (let i = 0; i < 5; i += 1) pairing.pair({ code: 'ZZZZZZZZ', clientName: 'X', clientType: 'bot', ip: '10.1.1.1' });
  assert.equal(pairing.pair({ code, clientName: 'M', clientType: 'muse', ip: '10.1.1.1' }).error, 'pair_locked');
  clock.advance(1_001);
  const ok = pairing.pair({ code, clientName: 'M', clientType: 'muse', ip: '10.1.1.1' });
  assert.equal(ok.ok, true);
});

test('会话票据：1 小时过期、令牌换票据、吊销后令牌与票据同时失效', () => {
  const { pairing, clock, store } = setup();
  const code = randomPairCode();
  pairing.registerCodeHash({ deviceId: 'dev-1', codeHash: pairCodeHash(code), expiresAt: clock.now() + 60_000, permissions: { read: true, dispatch: true, approve: false } });
  const paired = pairing.pair({ code, clientName: 'Muse', clientType: 'muse', ip: '10.0.0.2' });
  assert.equal(pairing.issueTicket('not-a-real-token').ok, false);
  const t1 = pairing.issueTicket(paired.accessToken);
  assert.equal(t1.ok, true);
  assert.equal(t1.expiresAt, clock.now() + 60 * 60_000);
  assert.ok(pairing.authenticateTicket(t1.ticket));
  assert.equal(pairing.authenticateTicket('bogus'), null);

  // 票据 1 小时过期
  clock.advance(60 * 60_000 + 1);
  assert.equal(pairing.authenticateTicket(t1.ticket), null);
  // 过期票据被清掉
  assert.equal(pairing.tickets.size, 0);

  // 访问令牌仍在有效期内（长期、可吊销），可再换新票据
  const t2 = pairing.issueTicket(paired.accessToken);
  assert.equal(t2.ok, true);
  assert.ok(pairing.authenticateTicket(t2.ticket));

  // 吊销：令牌与已签发票据立即失效
  assert.equal(pairing.revokeClient(paired.clientId), true);
  assert.equal(pairing.authenticateTicket(t2.ticket), null);
  assert.equal(pairing.issueTicket(paired.accessToken).ok, false);
  assert.equal(pairing.revokeClient(paired.clientId), false, '重复吊销返回 false');
  assert.ok(store.getClient(paired.clientId).revokedAt);
});

test('持久化：设备登记与远程端名单跨重启保留（吊销态也保留）', () => {
  const { pairing, store, dataDir, keys, clock } = setup();
  const code = randomPairCode();
  pairing.registerCodeHash({ deviceId: 'dev-1', codeHash: pairCodeHash(code), expiresAt: clock.now() + 60_000, permissions: { read: true, dispatch: false, approve: true } });
  const paired = pairing.pair({ code, clientName: '办公室', clientType: 'office', ip: '10.0.0.2' });
  pairing.revokeClient(paired.clientId);

  const store2 = new RelayStore({ dataDir, now: clock.now });
  assert.equal(store2.getDevice('dev-1').publicKey, keys.publicKeyBase64);
  const c2 = store2.getClient(paired.clientId);
  assert.ok(c2);
  assert.deepEqual(c2.permissions, { read: true, dispatch: false, approve: true });
  assert.ok(c2.revokedAt);
  assert.equal(store2.findClientByTokenHash(c2.tokenHash).clientId, paired.clientId);
  assert.equal(store2.clientsFile(), store.clientsFile());
});

test('握手签名串与 Ed25519 验签：正确签名通过、篡改任一字段失败', () => {
  const keys = makeDeviceKeys();
  const p = signHello({ deviceId: 'dev-1', privateKey: keys.privateKey });
  const str = opcHelloSigningString({ deviceId: p.deviceId, ts: p.ts, nonce: p.nonce });
  const raw = Buffer.from(keys.publicKeyBase64, 'base64');
  const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
  const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  assert.equal(crypto.verify(null, Buffer.from(str, 'utf8'), key, Buffer.from(p.sig, 'base64')), true);
  const tampered = opcHelloSigningString({ deviceId: 'dev-2', ts: p.ts, nonce: p.nonce });
  assert.equal(crypto.verify(null, Buffer.from(tampered, 'utf8'), key, Buffer.from(p.sig, 'base64')), false);
  assert.equal(PROTOCOL.signing.opcHelloPrefix, 'opc-hello-v1');
});
