/**
 * 中继侧持久化：只存「设备登记」与「已配对远程端」两份小清单。
 *
 * 红线（方案 §4.2 / §7）：
 *   - 不落盘消息内容、不落盘配对码明文、不落盘访问令牌明文（只存 sha256 摘要）；
 *   - 断电重启后设备登记与远程端名单不丢；配对码 / 票据 / 离线队列允许丢（内存态）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DEVICES_FILE = 'devices.json';
const CLIENTS_FILE = 'clients.json';

function atomicWriteJson(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJsonFile(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    // 文件损坏时如实按空清单启动（不静默覆盖坏文件：先留一份 .corrupt 备份）
    try {
      fs.copyFileSync(file, `${file}.corrupt`);
    } catch {
      /* ignore */
    }
    return fallback;
  }
}

export class RelayStore {
  constructor({ dataDir, now = Date.now }) {
    this.dataDir = dataDir;
    this.now = now;
    this.devices = new Map();
    this.clients = new Map();
    this.ensureDir();
    this.load();
  }

  ensureDir() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
  }

  devicesFile() {
    return path.join(this.dataDir, DEVICES_FILE);
  }

  clientsFile() {
    return path.join(this.dataDir, CLIENTS_FILE);
  }

  load() {
    const dev = readJsonFile(this.devicesFile(), { devices: [] });
    for (const d of Array.isArray(dev.devices) ? dev.devices : []) {
      if (d && typeof d.deviceId === 'string' && typeof d.publicKey === 'string') {
        this.devices.set(d.deviceId, { ...d });
      }
    }
    const cli = readJsonFile(this.clientsFile(), { clients: [] });
    for (const c of Array.isArray(cli.clients) ? cli.clients : []) {
      if (c && typeof c.clientId === 'string' && typeof c.tokenHash === 'string') {
        this.clients.set(c.clientId, {
          ...c,
          permissions: {
            read: c.permissions?.read === true,
            dispatch: c.permissions?.dispatch === true,
            approve: c.permissions?.approve === true,
          },
          revokedAt: c.revokedAt ?? null,
        });
      }
    }
  }

  saveDevices() {
    atomicWriteJson(this.devicesFile(), { devices: [...this.devices.values()] });
  }

  saveClients() {
    atomicWriteJson(this.clientsFile(), { clients: [...this.clients.values()] });
  }

  // ── 设备登记 ────────────────────────────────────────────────────────────
  upsertDevice({ deviceId, name, publicKey }) {
    const now = this.now();
    const prev = this.devices.get(deviceId);
    const device = {
      deviceId,
      name: String(name ?? prev?.name ?? deviceId),
      publicKey,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };
    this.devices.set(deviceId, device);
    this.saveDevices();
    return device;
  }

  getDevice(deviceId) {
    return this.devices.get(deviceId) ?? null;
  }

  listDevices() {
    return [...this.devices.values()];
  }

  // ── 已配对远程端 ────────────────────────────────────────────────────────
  createClient({ name, type, deviceId, permissions, tokenHash }) {
    const now = this.now();
    const client = {
      clientId: `rc_${crypto.randomBytes(6).toString('hex')}`,
      name: String(name ?? '').slice(0, 80) || '未命名远程端',
      type: String(type ?? 'other').slice(0, 32) || 'other',
      deviceId,
      permissions: {
        read: permissions?.read === true,
        dispatch: permissions?.dispatch === true,
        approve: permissions?.approve === true,
      },
      tokenHash,
      createdAt: now,
      lastActiveAt: now,
      revokedAt: null,
    };
    this.clients.set(client.clientId, client);
    this.saveClients();
    return client;
  }

  getClient(clientId) {
    return this.clients.get(clientId) ?? null;
  }

  findClientByTokenHash(tokenHash) {
    for (const c of this.clients.values()) {
      if (c.tokenHash === tokenHash) return c;
    }
    return null;
  }

  listClients(deviceId) {
    const all = [...this.clients.values()];
    return deviceId ? all.filter(c => c.deviceId === deviceId) : all;
  }

  touchClient(clientId, ts) {
    const c = this.clients.get(clientId);
    if (!c) return;
    // 每分钟最多落盘一次，避免每个命令都写盘
    if (ts - (c.lastActiveAt ?? 0) >= 60_000) {
      c.lastActiveAt = ts;
      this.saveClients();
    }
  }

  revokeClient(clientId, ts) {
    const c = this.clients.get(clientId);
    if (!c || c.revokedAt) return false;
    c.revokedAt = ts;
    this.saveClients();
    return true;
  }
}

/** 给 HTTP 返回用的公开视图：绝不带 tokenHash */
export function publicClientView(client) {
  return {
    clientId: client.clientId,
    name: client.name,
    type: client.type,
    deviceId: client.deviceId,
    permissions: { ...client.permissions },
    createdAt: client.createdAt,
    lastActiveAt: client.lastActiveAt,
    revokedAt: client.revokedAt ?? null,
  };
}
