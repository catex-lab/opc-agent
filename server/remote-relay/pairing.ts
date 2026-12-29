/**
 * OPC 侧设备密钥、配对码与中继地址校验（方案 §4.1 / §4.2）。
 *
 * 与 `relay/lib/pairing.mjs` 的分工：
 *   - 中继只保存配对码的 sha256 摘要与访问令牌摘要；
 *   - 配对码明文只在 OPC 本机生成、只显示给用户一次；
 *   - 设备私钥只落本地（`store.ts` 负责用 `credential-crypto.ts` 加密）。
 */
import crypto from 'node:crypto';
import {
  REMOTE_RELAY_PROTOCOL,
  normalizePairCode,
  opcHelloSigningString,
  relayErrorText,
} from '../../shared/remote-relay.js';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export interface DeviceIdentity {
  deviceId: string;
  /** 裸 32 字节 Ed25519 公钥的 base64（中继登记用） */
  publicKey: string;
  /** PKCS#8 DER 私钥的 base64 */
  privateKeyB64: string;
}

/** 生成一台 OPC 设备的 Ed25519 身份（设备 ID + 密钥对） */
export function generateDeviceIdentity(): DeviceIdentity {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  // SPKI 末尾 32 字节就是裸公钥；中继按 12 字节前缀 + 裸公钥重建 KeyObject
  const raw = spki.subarray(spki.length - 32);
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
  return {
    deviceId: `opc_${crypto.randomBytes(8).toString('hex')}`,
    publicKey: raw.toString('base64'),
    privateKeyB64: pkcs8.toString('base64'),
  };
}

/** 用设备私钥对 `opc-hello-v1` 签名串签名（base64） */
export function signOpcHello(
  privateKeyB64: string,
  input: { deviceId: string; ts: number; nonce: string }
): string {
  const key = crypto.createPrivateKey({
    key: Buffer.from(privateKeyB64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const signingString = opcHelloSigningString(input);
  return crypto.sign(null, Buffer.from(signingString, 'utf8'), key).toString('base64');
}

/** 生成 8 位一次性配对码（字符表去掉了 0/O/1/I） */
export function generatePairCode(): string {
  const alphabet = REMOTE_RELAY_PROTOCOL.pairCodeAlphabet;
  let code = '';
  for (let i = 0; i < REMOTE_RELAY_PROTOCOL.limits.pairCodeLength; i += 1) {
    code += alphabet[crypto.randomInt(0, alphabet.length)];
  }
  return code;
}

/** 配对码摘要（与中继 `PairingService.pair` 的算法一致：归一化后 sha256 小写 hex） */
export function pairCodeHash(code: string): string {
  return crypto.createHash('sha256').update(normalizePairCode(code), 'utf8').digest('hex');
}

/** 展示用配对码：4-4 分组，便于抄写（归一化会去掉分隔符） */
export function formatPairCode(code: string): string {
  const normalized = normalizePairCode(code);
  return normalized.length === 8 ? `${normalized.slice(0, 4)}-${normalized.slice(4)}` : normalized;
}

export type RelayUrlCheck =
  | {
      ok: true;
      /** 归一化后的 WS 地址（无尾斜杠、无路径） */
      url: string;
      /** 同主机的 HTTP(S) 基址（测试连接 /healthz 用） */
      httpBase: string;
      /** 是否本机明文 ws://（仅调试用，UI 需标注） */
      insecureLocal: boolean;
    }
  | { ok: false; error: string };

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * 校验并归一化中继地址。
 *
 * 规则（方案 §4.2）：
 *   - 公网地址必须 TLS：只接受 `wss://` / `https://`，明文 `ws://` / `http://`
 *     仅允许 localhost / 127.0.0.1 / ::1（本机调试），其余直接拒绝并说明原因；
 *   - 不接受带账号密码、查询串、片段的地址；
 *   - 中继端点固定在根路径（`/healthz`、`/opc`），不接受子路径；
 *   - 接受 `https://` / `http://` 输入并归一化成 `wss://` / `ws://`（用户更容易粘错）。
 */
export function validateRelayUrl(raw: unknown): RelayUrlCheck {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { ok: false, error: '请填写中继地址' };
  if (text.length > 512) return { ok: false, error: '中继地址过长' };
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, error: '中继地址格式不正确，示例：wss://relay.example.com' };
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'wss:' && proto !== 'ws:' && proto !== 'https:' && proto !== 'http:') {
    return { ok: false, error: '只支持 wss:// 或 https:// 地址（本机调试可用 ws://）' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: '中继地址不能包含账号或密码' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: '中继地址不能带查询参数或片段' };
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  if (path && path !== '') {
    return { ok: false, error: '中继地址只填到域名和端口，不要带子路径' };
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) return { ok: false, error: '中继地址缺少主机名' };
  const isLocal = LOCAL_HOSTS.has(hostname);
  const secure = proto === 'wss:' || proto === 'https:';
  if (!secure && !isLocal) {
    return {
      ok: false,
      error: '公网中继地址必须用加密的 wss://（或 https://）；明文 ws:// 只允许本机调试',
    };
  }
  // URL.host 带端口，IPv6 字面量保留方括号（直接用 hostname 拼会丢括号）
  const authority = parsed.host;
  if (!authority) return { ok: false, error: '中继地址缺少主机名' };
  const wsProtocol = secure ? 'wss:' : 'ws:';
  const httpProtocol = secure ? 'https:' : 'http:';
  return {
    ok: true,
    url: `${wsProtocol}//${authority}`,
    httpBase: `${httpProtocol}//${authority}`,
    insecureLocal: !secure,
  };
}

/** 中继连接/控制类错误 → 人话（设置页状态与响应 message 用；不含内部路径） */
export function describeRelayError(error: string | undefined, fallback?: string): string {
  switch (error) {
    case 'device_not_registered':
      return '这台设备还没在中继登记公钥：请在中继服务器执行设置页显示的登记命令，再重试';
    case 'bad_signature':
      return '握手签名校验失败：本机私钥与中继登记的公钥不匹配，请重新登记设备公钥';
    case 'stale_timestamp':
      return '本机时间与中继服务器相差超过 5 分钟，请校准系统时钟';
    case 'replayed_nonce':
      return '握手 nonce 重复，已拒绝连接（请重试）';
    case 'unsupported_version':
      return '协议版本不兼容：请升级中继程序或 OPC 到匹配的版本';
    case 'invalid_payload':
      return fallback && fallback.trim() ? fallback : '请求内容不合法';
    case 'not_found':
      return fallback && fallback.trim() ? fallback : '目标不存在';
    case 'internal_error':
      return fallback && fallback.trim() ? fallback : '中继内部错误';
    default:
      return fallback && fallback.trim() ? fallback : relayErrorText(error ?? 'unknown');
  }
}

/** 生成中继管理端登记设备公钥的 curl 命令（管理员令牌只留在用户服务器上） */
export function buildRegisterCommand(input: {
  relayUrl: string;
  deviceId: string;
  publicKey: string;
}): string {
  const check = validateRelayUrl(input.relayUrl);
  const httpBase = check.ok ? check.httpBase : input.relayUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
  const body = JSON.stringify({ deviceId: input.deviceId, publicKey: input.publicKey, name: 'OPC Agent' });
  return `curl -X POST ${httpBase}/devices -H "Authorization: Bearer $RELAY_ADMIN_TOKEN" -H "Content-Type: application/json" -d '${body}'`;
}

/** 仅测试/诊断用：从 PKCS#8 私钥推导公钥 base64（验证密钥对自洽） */
export function publicKeyOfPrivate(privateKeyB64: string): string {
  const priv = crypto.createPrivateKey({
    key: Buffer.from(privateKeyB64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const pub = crypto.createPublicKey(priv);
  const spki = pub.export({ type: 'spki', format: 'der' }) as Buffer;
  // 校验前缀一致（避免不同 Node 版本导出格式差异时静默错位）
  if (!spki.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
    throw new Error('Ed25519 SPKI 前缀不符');
  }
  return spki.subarray(spki.length - 32).toString('base64');
}
