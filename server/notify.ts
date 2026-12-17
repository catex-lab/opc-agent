/**
 * 权限远程审批的通知渠道（A228）。
 *
 * ## 它解决什么问题
 *
 * 权限门是「人在电脑前」的设计：越权请求弹审批浮层，等人点。但 Agent 跑
 * 长任务时人恰恰不在电脑前——手机上看不到请求，任务就永远挂在那里。
 * 这里把待审批的请求**外发**成 IM 卡片，带「放行 / 拒绝」的一次性链接；
 * 人在手机上点一下，请求就地兑现。
 *
 * ## 边界（写死，与 local-first 的约定一致）
 *
 * - **不做官方云端中继**。通知发到用户自配的 webhook（企业 IM 群机器人 /
 *   自建服务）；审批链接的地址由「外部可达地址」设置决定——默认本机
 *   局域网 IP，进阶用户可配自己的反向代理。应用不做任何内网穿透。
 * - **卡片只带摘要**：Agent 名、工具名、输入摘要（截断）。密钥、完整
 *   diff、文件内容一律不上卡——IM 服务商看得见卡片全文。
 * - **一次性 token**：每个请求一枚，用后即焚；审批走 GET（IM 卡片里
 *   能点的只有链接），token 短随机且不重复使用。
 * - **本地界面优先**：通知只是旁路。同一条请求在应用内的审批浮层照常
 *   出现，谁先答复算谁的（`resolvePermissionAnywhere` 天然幂等：后来者 404）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import os from 'node:os';
import { dataDirPath } from './paths.js';

export type NotifyChannelKind = 'lark' | 'wecom' | 'dingtalk' | 'generic';

export interface NotifyConfig {
  /** webhook 完整地址（各 IM 群机器人的 webhook URL） */
  url: string;
  kind: NotifyChannelKind;
  enabled: boolean;
  /**
   * 审批链接的对外地址（不含路径）。空 = 用本机局域网 IP 自动推导。
   * 配了反向代理的用户填自己的地址，例如 `https://opc.example.com`。
   */
  externalBaseUrl?: string;
}

const STORE_PATH = path.join(dataDirPath, 'notify-channels.json');

const DEFAULT_CONFIG: NotifyConfig = { url: '', kind: 'lark', enabled: false };

export function loadNotifyConfig(): NotifyConfig {
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<NotifyConfig>;
    return {
      url: typeof parsed.url === 'string' ? parsed.url : '',
      kind: isNotifyKind(parsed.kind) ? parsed.kind : 'lark',
      enabled: parsed.enabled === true,
      ...(typeof parsed.externalBaseUrl === 'string' && parsed.externalBaseUrl.trim()
        ? { externalBaseUrl: parsed.externalBaseUrl.trim() }
        : {}),
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveNotifyConfig(config: NotifyConfig): void {
  const tmp = `${STORE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, STORE_PATH);
}

function isNotifyKind(v: unknown): v is NotifyChannelKind {
  return v === 'lark' || v === 'wecom' || v === 'dingtalk' || v === 'generic';
}

/** URL 是否合法且指向 http(s)。校验在保存边界做，发通知时信任配置 */
export function validateNotifyUrl(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'webhook 地址只支持 http / https';
    if (!u.hostname) return 'webhook 地址缺少主机名';
    return null;
  } catch {
    return 'webhook 地址不是合法 URL';
  }
}

/**
 * 虚拟网卡名（小写匹配）。打包版 Electron 的 `os.networkInterfaces()` 枚举顺序
 * 与系统 Node 不同（实测本机打包版把 VMware VMnet1/VMnet8 排在最前、WLAN 排第三），
 * 「取第一个非回环 IPv4」会拿到 192.168.133.1 这类仅主机网段地址——手机根本
 * 路由不到，审批链接永远「无法连接」。所以按网卡名跳过这些虚拟/隧道接口。
 */
const VIRTUAL_IFACE_RE =
  /(vmware|vmnet|virtualbox|vbox|hyper-?v|vethernet|wsl|docker|loopback|bluetooth|teredo|isatap|6to4|tap-|tun\d|wintun|utun|wireguard|zerotier|tailscale|openvpn|vpn|clash|radmin|hamachi|virbr|veth)/i;

/** 从网卡表里挑出局域网地址（纯函数，便于用夹具断言打包版那种枚举顺序） */
export function pickLanAddress(nets: NodeJS.Dict<os.NetworkInterfaceInfo[]>): string | null {
  let virtualFallback: string | null = null;
  for (const [name, list] of Object.entries(nets)) {
    for (const net of list ?? []) {
      if (net.family !== 'IPv4' || net.internal) continue;
      if (!VIRTUAL_IFACE_RE.test(name)) return net.address;
      if (!virtualFallback) virtualFallback = net.address;
    }
  }
  // 全是虚拟网卡（极端环境）→ 至少给一个，聊胜于无
  return virtualFallback;
}

/** 本机局域网 IPv4（审批链接的默认基址）。取不到 = 只能靠 externalBaseUrl */
export function lanAddress(): string | null {
  return pickLanAddress(os.networkInterfaces());
}

// ════════ 一次性审批 token ════════

interface PendingToken {
  requestId: string;
  decision: 'allow' | 'deny';
  createdAt: number;
}

const TOKEN_TTL_MS = 30 * 60 * 1000;
const MAX_TOKENS = 256;
const tokens = new Map<string, PendingToken>();

/** 答复一条远程审批。返回 null = token 无效 / 过期 / 已用 */
export function consumeRemoteToken(token: string): PendingToken | null {
  const t = tokens.get(token);
  if (!t) return null;
  tokens.delete(token);
  if (Date.now() - t.createdAt > TOKEN_TTL_MS) return null;
  return t;
}

function mintToken(requestId: string, decision: 'allow' | 'deny'): string {
  while (tokens.size >= MAX_TOKENS) {
    const oldest = tokens.keys().next().value;
    if (oldest === undefined) break;
    tokens.delete(oldest);
  }
  const token = randomBytes(16).toString('hex');
  tokens.set(token, { requestId, decision, createdAt: Date.now() });
  return token;
}

// 「发送测试」用的 ping token：点开只证明「手机能打开审批链接」，不触发任何审批。
// 与审批 token 分开存：ping 可重复打开（不删），审批 token 必须用后即焚。
const testTokens = new Map<string, number>();
const MAX_TEST_TOKENS = 32;

export function mintTestToken(): string {
  while (testTokens.size >= MAX_TEST_TOKENS) {
    const oldest = testTokens.keys().next().value;
    if (oldest === undefined) break;
    testTokens.delete(oldest);
  }
  const token = randomBytes(16).toString('hex');
  testTokens.set(token, Date.now());
  return token;
}

/** 是否是仍有效的测试 ping token（不消费） */
export function isRemoteTestToken(token: string): boolean {
  const createdAt = testTokens.get(token);
  if (createdAt === undefined) return false;
  if (Date.now() - createdAt > TOKEN_TTL_MS) {
    testTokens.delete(token);
    return false;
  }
  return true;
}

/**
 * 审批链接的对外基址：
 *   1) 配了 externalBaseUrl（反向代理 / 隧道）→ 用它，请求经代理转到主服务；
 *   2) 否则用「局域网审批小监听」的实际端口 + 本机局域网 IP。
 * 主 API 只绑 127.0.0.1，手机连不上；小监听只认 /api/remote-approve/<32hex>。
 * remotePort 为 null（小监听未开启 / 启动失败 / 找不到局域网 IP）→ 返回 null。
 */
export function approvalBaseOf(config: NotifyConfig, remotePort: number | null): string | null {
  if (config.externalBaseUrl) return config.externalBaseUrl.replace(/\/+$/, '');
  if (!remotePort) return null;
  const lan = lanAddress();
  return lan ? `http://${lan}:${remotePort}` : null;
}

// ════════ 外发 ════════

export interface RemoteApprovalPayload {
  requestId: string;
  agentId: string;
  agentName: string;
  toolName: string;
  sessionId: string;
  /** 工具输入摘要（调用方已截断 / 已扫敏感） */
  inputSummary: string;
  expiresAt?: number;
}

/** POST JSON，10s 超时。失败只记日志——通知是旁路，不能拖垮权限链 */
function postJson(url: string, body: unknown): Promise<void> {
  return new Promise(resolve => {
    const data = JSON.stringify(body);
    const mod = url.startsWith('https') ? httpsRequest : httpRequest;
    try {
      const req = mod(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
          timeout: 10_000,
        },
        res => {
          res.resume();
          res.on('end', () => resolve());
          res.on('error', () => resolve());
        }
      );
      req.on('timeout', () => {
        req.destroy();
        resolve();
      });
      req.on('error', () => resolve());
      req.end(data);
    } catch {
      resolve();
    }
  });
}

/** 卡片正文。按渠道给各自的消息壳，内容一致：谁、要对什么授权、链接 */
function cardText(p: RemoteApprovalPayload, allowUrl: string, denyUrl: string): string {
  const lines = [
    `【OPC Agent 审批请求】${p.agentName} 想执行 ${p.toolName}`,
    p.inputSummary ? `输入：${p.inputSummary}` : '',
    '',
    `✅ 放行：${allowUrl}`,
    `⛔ 拒绝：${denyUrl}`,
    '（链接一次性有效；本机应用内的审批浮层同样可以答复）',
  ];
  return lines.filter(Boolean).join('\n');
}

function wrapForKind(kind: NotifyChannelKind, text: string): unknown {
  switch (kind) {
    case 'lark':
      return { msg_type: 'text', content: { text } };
    case 'wecom':
      return { msgtype: 'markdown', markdown: { content: text } };
    case 'dingtalk':
      return { msgtype: 'markdown', markdown: { title: 'OPC Agent 审批请求', text } };
    case 'generic':
    default:
      return { event: 'permission_request', text };
  }
}

/** 外发一条审批请求。config 未启用 / 无 url = 静默跳过 */
export async function notifyPermissionRequest(
  payload: RemoteApprovalPayload,
  config: NotifyConfig,
  remotePort: number | null
): Promise<void> {
  if (!config.enabled || !config.url) return;
  const base = approvalBaseOf(config, remotePort);
  if (!base) {
    console.warn('[Notify] 没有可用的审批链接基址（局域网审批端口未开启，且未配置外部可达地址）——审批链接发不出去，跳过本次通知');
    return;
  }
  const allowUrl = `${base}/api/remote-approve/${mintToken(payload.requestId, 'allow')}`;
  const denyUrl = `${base}/api/remote-approve/${mintToken(payload.requestId, 'deny')}`;
  const text = cardText(payload, allowUrl, denyUrl);
  await postJson(config.url, wrapForKind(config.kind, text));
}

/**
 * 设置页「发送测试」：验证地址可达、消息能进群，并带一条**真能点开**的测试链接
 * （ping token，点开显示「通道正常」，不触发任何审批）。
 * 这样手机点不开时能立刻区分「消息没收到」与「链接打不开」。
 */
export async function notifyTest(config: NotifyConfig, remotePort: number | null): Promise<{ ok: boolean; message: string }> {
  const err = validateNotifyUrl(config.url);
  if (err) return { ok: false, message: err };
  const probe: NotifyConfig = { ...config, enabled: true };
  const base = approvalBaseOf(probe, remotePort);
  if (!base) {
    return { ok: false, message: '还没有可用的审批链接地址：请先开启远程审批（会自动开放局域网审批端口），或填写外部可达地址' };
  }
  const link = `${base}/api/remote-approve/${mintTestToken()}`;
  const text = `【OPC Agent】这是一条测试通知。点开下面链接应显示「通道正常」：\n${link}\n（真实审批通知会带「放行」「拒绝」两条一次性链接）`;
  await postJson(config.url, wrapForKind(probe.kind, text));
  // HTTP 侧失败被吞成 resolve()——测试语义上如实说「已发出，是否进群看聊天窗口」
  return { ok: true, message: '已发送：请到对应的聊天窗口确认是否收到' };
}
