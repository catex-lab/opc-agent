/**
 * relay 测试公共夹具：临时数据目录、Ed25519 设备密钥、HTTP 调用、OPC 模拟连接。
 * 只用 Node 内置能力（global WebSocket / fetch / node:test），不引测试框架。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRelayServer } from '../server.mjs';
import { PROTOCOL, opcHelloSigningString } from '../lib/protocol.mjs';

export const ADMIN_TOKEN = 'admin-test';

export function tempDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'opc-relay-test-'));
}

/** 生成 Ed25519 设备密钥对；返回私钥对象与裸 32 字节公钥 base64（与 OPC 侧登记格式一致） */
export function makeDeviceKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const raw = spki.subarray(spki.length - 32);
  return { privateKey, publicKeyBase64: raw.toString('base64') };
}

export function randomPairCode() {
  let out = '';
  for (let i = 0; i < PROTOCOL.limits.pairCodeLength; i += 1) {
    out += PROTOCOL.pairCodeAlphabet[crypto.randomInt(PROTOCOL.pairCodeAlphabet.length)];
  }
  return out;
}

export function pairCodeHash(code) {
  return crypto.createHash('sha256').update(String(code), 'utf8').digest('hex');
}

export function signHello({ deviceId, privateKey, ts = Date.now(), nonce = crypto.randomBytes(12).toString('hex') }) {
  const str = opcHelloSigningString({ deviceId, ts, nonce });
  const sig = crypto.sign(null, Buffer.from(str, 'utf8'), privateKey).toString('base64');
  return { deviceId, ts, nonce, sig };
}

export async function startRelay(overrides = {}) {
  const dataDir = overrides.dataDir ?? tempDataDir();
  return createRelayServer({
    adminToken: ADMIN_TOKEN,
    port: 0,
    host: '127.0.0.1',
    dataDir,
    log: () => {},
    ...overrides,
  });
}

export async function api(relay, method, pathname, { token, body, headers } = {}) {
  const res = await fetch(`${relay.url}${pathname}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(headers ?? {}),
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 响应保留 text */
  }
  return { status: res.status, json, text };
}

export async function registerDevice(relay, { deviceId = 'dev-1', name = '测试 OPC', publicKey }) {
  const r = await api(relay, 'POST', '/devices', { token: ADMIN_TOKEN, body: { deviceId, name, publicKey } });
  if (r.status !== 200) throw new Error(`registerDevice failed: ${r.status} ${r.text}`);
  return r.json.device;
}

/** 连接 /opc 并完成 opc.hello；resolve 时已收到握手成功的 response 帧 */
export function connectOpc(relay, { deviceId, privateKey, helloPayload, rawHelloFrame } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${relay.url.replace(/^http/, 'ws')}/opc`);
    const frames = [];
    const waiters = [];
    const deliver = frame => {
      const idx = waiters.findIndex(w => w.match(frame));
      if (idx >= 0) {
        const [w] = waiters.splice(idx, 1);
        clearTimeout(w.timer);
        w.resolve(frame);
      } else {
        frames.push(frame);
      }
    };
    ws.addEventListener('message', ev => {
      let frame;
      try {
        frame = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      deliver(frame);
    });
    const nextFrame = (match = () => true, timeoutMs = 3000) => {
      const idx = frames.findIndex(match);
      if (idx >= 0) return Promise.resolve(frames.splice(idx, 1)[0]);
      return new Promise((res, rej) => {
        const entry = {
          match,
          resolve: res,
          timer: setTimeout(() => {
            const i = waiters.indexOf(entry);
            if (i >= 0) waiters.splice(i, 1);
            rej(new Error('timeout waiting frame'));
          }, timeoutMs),
        };
        waiters.push(entry);
      });
    };
    const closed = new Promise(r => {
      ws.addEventListener('close', ev => r({ code: ev.code, reason: ev.reason }));
    });
    ws.addEventListener('error', () => reject(new Error('ws connection error')));
    ws.addEventListener('open', () => {
      const hello = rawHelloFrame ?? {
        v: PROTOCOL.version,
        id: crypto.randomUUID(),
        kind: 'command',
        type: 'opc.hello',
        ts: Date.now(),
        enc: null,
        payload: helloPayload ?? signHello({ deviceId, privateKey }),
      };
      ws.send(JSON.stringify(hello));
      nextFrame(f => f.kind === 'response' && f.replyTo === hello.id, 3000).then(
        helloResponse => {
          resolve({
            ws,
            frames,
            nextFrame,
            closed,
            helloResponse,
            send: frame => ws.send(JSON.stringify(frame)),
            sendRaw: text => ws.send(text),
            close: () => ws.close(),
          });
        },
        err => reject(err)
      );
    });
  });
}

/** OPC 侧下发配对码摘要（pair.create） */
export async function createPairCode(opc, { code, permissions, expiresAt, deviceId } = {}) {
  const frame = {
    v: PROTOCOL.version,
    id: crypto.randomUUID(),
    kind: 'command',
    type: 'pair.create',
    ts: Date.now(),
    enc: null,
    payload: {
      codeHash: pairCodeHash(code),
      expiresAt: expiresAt ?? Date.now() + PROTOCOL.limits.pairCodeTtlMs,
      permissions: permissions ?? { read: true, dispatch: false, approve: false },
      ...(deviceId ? { deviceId } : {}),
    },
  };
  opc.send(frame);
  return opc.nextFrame(f => f.kind === 'response' && f.replyTo === frame.id);
}

export async function pairClient(relay, { code, clientName = 'Muse 手机端', clientType = 'muse' }) {
  return api(relay, 'POST', '/pair', { body: { code, clientName, clientType } });
}

export async function ticketFor(relay, accessToken) {
  return api(relay, 'POST', '/session', { token: accessToken });
}

/** 一次跑完 建码 → 配对 → 换票据；返回 {clientId, accessToken, ticket, permissions} */
export async function setupClient(relay, opc, { code = randomPairCode(), permissions = { read: true, dispatch: true, approve: false }, clientName, clientType } = {}) {
  const pc = await createPairCode(opc, { code, permissions });
  if (pc.payload?.ok !== true) throw new Error(`pair.create failed: ${JSON.stringify(pc)}`);
  const paired = await pairClient(relay, { code, clientName, clientType });
  if (paired.status !== 200) throw new Error(`pair failed: ${paired.status} ${paired.text}`);
  const sess = await ticketFor(relay, paired.json.accessToken);
  if (sess.status !== 200) throw new Error(`session failed: ${sess.status} ${sess.text}`);
  return {
    clientId: paired.json.clientId,
    accessToken: paired.json.accessToken,
    ticket: sess.json.ticket,
    permissions: paired.json.permissions,
    client: paired.json.client,
  };
}

export function makeFrame(overrides = {}) {
  return {
    v: PROTOCOL.version,
    id: crypto.randomUUID(),
    kind: 'command',
    type: 'ping',
    ts: Date.now(),
    enc: null,
    payload: {},
    ...overrides,
  };
}

export function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}
