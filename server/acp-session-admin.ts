/**
 * ACP 会话管理客户端 —— 为「分支 / 会话列表 / 额外目录」这组**请求级**操作
 * 起一个一次性 ACP 进程，办完就收。
 *
 * ## 为什么不在 `server/engine/` 里
 *
 * 引擎那条硬规矩是「端口零计时器」：端口的活性判断只归 RunSupervisor 一处，
 * 端口自己不许有超时（`verify:engine-skeleton` 会静态扫 engine 目录）。
 * 这里恰好相反 —— 它服务的是一个 HTTP 请求，**必须**有上限：用户点一下
 * 「分支」，总不能让请求挂到天荒地老。放在 `server/` 根下，语义和约束都
 * 对得上，也不会把引擎的静态闸门弄红。
 *
 * ## 为什么不复用 `AcpPort`
 *
 * 端口是**长连接 + 一轮对话**的生命周期：open 之后要一直握着，事件往
 * sink 里推。这组操作是「问一句就走」（initialize → 一次 method → 关），
 * 复用一个对话端口会引出「这个进程归谁管」的问题 —— 两套生命周期混在
 * 一个对象里，迟早出现「面板关掉了进程还在」。
 *
 * ## 每次都要重新 initialize
 *
 * 能力协商的结果是**进程级**事实（同一个 Agent 的同一个版本），但协议要求
 * 先握手再调方法，且不同 Agent 的握手成本不同（kimi 冷启 ~1s，DSH 更久）。
 * 所以由调用方决定缓存策略，这里只保证「一次调用 = 一次完整握手 + 干净退出」。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { acpSpawnSpec } from './agents/adapters/acp.js';
import { findDef } from './agents/definitions.js';
import type { AgentDefinition } from './agents/definitions.js';
import { killProcessTree } from './agents/probe.js';
import {
  parseAcpSessionCapabilities,
  parseAcpSessionList,
  type AcpRemoteSession,
  type AcpSessionAdminCaps,
  type AcpSessionLifecycleAction,
  type AcpSessionListPage,
} from '../shared/acp-session-admin.js';

/** 失败原因分类。路由据此决定 400 / 409 / 500，不靠字符串匹配。 */
export type AcpAdminErrorCode =
  /** 这个 Agent 不是 ACP 通道，压根没有这套方法 */
  | 'not-acp'
  /** Agent 没声明这项能力（调用方不该发） */
  | 'unsupported'
  /** 启动不了（没装 / 垫片坏 / IDE 启动器） */
  | 'spawn'
  /** 超预算 */
  | 'timeout'
  /** 协议层失败（对方回了 error） */
  | 'protocol';

export class AcpAdminError extends Error {
  readonly code: AcpAdminErrorCode;
  constructor(code: AcpAdminErrorCode, message: string) {
    super(message);
    this.name = 'AcpAdminError';
    this.code = code;
  }
}

/** 默认预算：覆盖冷启动 + 一次方法往返。 */
const DEFAULT_BUDGET_MS = 25_000;

interface WirePending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

/** 换行分隔 JSON-RPC 2.0。只有 request / notify，没有通知回调（这里不需要）。 */
class AdminWire {
  private nextId = 1;
  private readonly pending = new Map<number, WirePending>();
  private buf = '';
  private closed = false;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.feed(chunk));
    child.on('close', code => {
      this.closed = true;
      const err = new AcpAdminError('spawn', `ACP 进程已退出（code=${code}）`);
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
    });
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(new AcpAdminError('spawn', 'ACP 进程未运行'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  private feed(chunk: string): void {
    this.buf += chunk;
    let idx: number;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue; // 个别实现会把日志混进 stdout
      }
      if (typeof msg.id !== 'number') continue; // 通知（session/update 等）这里不消费
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      if (msg.error) {
        const e = msg.error as { code?: number; message?: string };
        p.reject(
          new AcpAdminError(
            'protocol',
            `ACP 错误 ${e.code ?? ''}${e.code === -32601 ? '（对方没有这个方法）' : ''}: ${e.message ?? '未知'}`
          )
        );
      } else {
        p.resolve(msg.result);
      }
    }
  }

  private write(obj: unknown): void {
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
    } catch {
      /* 进程已死，忽略 */
    }
  }
}

export interface AcpAdminOptions {
  /** 整体预算（毫秒）。默认 25s。 */
  budgetMs?: number;
  /** 测试接缝：自定义子进程（闸门用假 ACP 服务端）。 */
  spawnChild?: () => ChildProcessWithoutNullStreams;
}

export interface AcpAdminHandle {
  readonly caps: AcpSessionAdminCaps;
  request(method: string, params: unknown): Promise<unknown>;
}

/** 必须显式声明是 ACP，否则直接拒 —— 不给非 ACP Agent 猜一套方法。 */
function requireAcpDef(agentId: string): AgentDefinition {
  const def = findDef(agentId);
  if (!def) throw new AcpAdminError('not-acp', `未找到 Agent：${agentId}`);
  if (def.descriptor.kind !== 'acp') {
    throw new AcpAdminError(
      'not-acp',
      `${def.descriptor.name || agentId} 不是 ACP 通道，没有会话管理方法`
    );
  }
  return def;
}

function withDeadline<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new AcpAdminError('timeout', `${label} 超过 ${Math.round(ms / 1000)} 秒未响应`));
    }, ms);
    p.then(
      v => {
        clearTimeout(timer);
        resolve(v);
      },
      e => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/**
 * 起一个一次性 ACP 进程：握手 → 交给 fn → 无论成败都收掉进程树。
 *
 * 进程必须收干净：这是 Windows，`kill()` 只杀顶层，Agent 自己起的子进程
 * （MCP server 之类）会活下来，反复点几次面板就能攒出一堆僵尸。
 */
export async function withAcpAdmin<T>(
  agentId: string,
  fn: (handle: AcpAdminHandle) => Promise<T>,
  opts: AcpAdminOptions = {}
): Promise<T> {
  const def = requireAcpDef(agentId);
  const budget = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = opts.spawnChild ? opts.spawnChild() : spawnViaDefinition(def);
  } catch (err) {
    throw new AcpAdminError('spawn', `启动失败：${(err as Error).message}`);
  }

  const cleanup = (): void => {
    const pid = child.pid;
    if (typeof pid === 'number') killProcessTree(pid);
    try {
      child.kill();
    } catch {
      /* 已经退出 */
    }
  };

  try {
    const wire = new AdminWire(child);
    const init = await withDeadline(
      wire.request('initialize', {
        protocolVersion: 1,
        // 与端口同一份声明：我们不做 fs / terminal 代理
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'opc-agent', version: '2' },
      }),
      budget,
      'ACP 握手'
    );
    const caps = parseAcpSessionCapabilities(init);
    /* 整段（含 fn 自己）都受同一个预算约束：这条路径服务的是一个 HTTP 请求，
       任何一步卡住都必须能收手 —— 只包 request 不包 fn，调用方自己 await
       一个永远不返回的东西时，预算就形同虚设。 */
    return await withDeadline(
      fn({ caps, request: (m, p) => withDeadline(wire.request(m, p), budget, m) }),
      budget,
      'ACP 会话管理'
    );
  } finally {
    cleanup();
  }
}

function spawnViaDefinition(def: AgentDefinition): ChildProcessWithoutNullStreams {
  const spec = acpSpawnSpec(def);
  return spawn(spec.command, spec.args, {
    cwd: process.cwd(),
    env: spec.env,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/** 只握手，拿协商结果。 */
export async function probeAcpSessionAdmin(
  agentId: string,
  opts: AcpAdminOptions = {}
): Promise<AcpSessionAdminCaps> {
  return withAcpAdmin(agentId, async h => h.caps, opts);
}

function requireCap(caps: AcpSessionAdminCaps, key: keyof AcpSessionAdminCaps, label: string): void {
  if (caps[key] !== true) {
    throw new AcpAdminError('unsupported', `该 Agent 未声明「${label}」，不做这个调用`);
  }
}

/**
 * 列 Agent 侧会话。
 *
 * `cwd` 是可选的过滤条件：传了就只列这个目录下的。协议里它是绝对路径，
 * 这里不再校验（调用方从会话行里取，本来就是绝对路径）。
 */
export async function listAcpRemoteSessions(
  agentId: string,
  params: { cwd?: string; cursor?: string } = {},
  opts: AcpAdminOptions = {}
): Promise<AcpSessionListPage & { caps: AcpSessionAdminCaps }> {
  return withAcpAdmin(
    agentId,
    async h => {
      requireCap(h.caps, 'list', '会话列表');
      const req: Record<string, unknown> = {};
      if (params.cwd) req.cwd = params.cwd;
      if (params.cursor) req.cursor = params.cursor;
      const result = await h.request('session/list', req);
      return { ...parseAcpSessionList(result), caps: h.caps };
    },
    opts
  );
}

/**
 * 从一条已有 Agent 会话分支出新会话，返回新 sessionId。
 *
 * `mcpServers` 由调用方给（知识库工具要绑**新**的 OPC 会话 id，
 * 拿旧会话 id 去绑会让工具的可见范围错位）。
 */
export async function forkAcpRemoteSession(
  agentId: string,
  params: {
    sessionId: string;
    cwd: string;
    additionalDirectories?: string[];
    mcpServers?: unknown[];
  },
  opts: AcpAdminOptions = {}
): Promise<{ sessionId: string; caps: AcpSessionAdminCaps }> {
  return withAcpAdmin(
    agentId,
    async h => {
      requireCap(h.caps, 'fork', '分支');
      const req: Record<string, unknown> = {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
      };
      // 只在对方声明了才发 —— 协议明写「MUST NOT」给没声明的 Agent 发这个字段
      if (h.caps.additionalDirectories && params.additionalDirectories?.length) {
        req.additionalDirectories = params.additionalDirectories;
      }
      const result = (await h.request('session/fork', req)) as Record<string, unknown> | null;
      const sessionId = typeof result?.sessionId === 'string' ? result.sessionId.trim() : '';
      if (!sessionId) {
        throw new AcpAdminError('protocol', '分支成功但对方没有返回 sessionId（无法接续）');
      }
      return { sessionId, caps: h.caps };
    },
    opts
  );
}

/** 供路由复用的「这条 Agent 侧会话长什么样」类型导出。 */
export type { AcpRemoteSession };

/* ────────────────────────── B5：会话生命周期 ────────────────────────── */

/** 能力没声明时的报错文案里用哪个词。 */
const LIFECYCLE_LABEL: Record<AcpSessionLifecycleAction, string> = {
  close: '关闭会话',
  resume: '恢复会话',
  delete: '删除会话',
};

/**
 * 关闭一条 Agent 侧会话 —— 「先放开资源」。
 *
 * ## 这不是「毁掉上下文」
 *
 * 实测 kimi 2.5.3：close 之后 `session/load` 与 `session/resume` **都仍成功**。
 * 所以 OPC 下次发消息走 load 会自动把它拉回来，用户不会失忆。文案与闸门
 * 都从 `CLOSE_IS_RECOVERABLE` 这一条事实出发，别写成「上下文将丢失」。
 *
 * ## 幂等，不能拿它探存在性
 *
 * 对不存在的 sessionId，kimi 回的是 `{}` 而不是错误。所以这个函数**不能**
 * 用来判断「这条会话还在不在」—— 它只会说「好」。
 */
export async function closeAcpRemoteSession(
  agentId: string,
  params: { sessionId: string },
  opts: AcpAdminOptions = {}
): Promise<{ caps: AcpSessionAdminCaps }> {
  return withAcpAdmin(
    agentId,
    async h => {
      requireCap(h.caps, 'close', LIFECYCLE_LABEL.close);
      await h.request('session/close', { sessionId: params.sessionId });
      return { caps: h.caps };
    },
    opts
  );
}

/**
 * 恢复一条被关闭的 Agent 侧会话。
 *
 * ## 为什么还要单独一个入口
 *
 * `session/load` 也能达到同样效果（实测两者回包形状一致），但 load 是
 * 「接续并回放历史」的语义，resume 是「重新挂上、不回放」。OPC 自己存着
 * 消息，本来就不消费回放 —— 用 resume 更贴合意图，也不会因为对方实现里
 * 的回放逻辑多跑一遍历史。
 *
 * ## 参数带 cwd
 *
 * 协议里 resume 与 new/load 同形，cwd 必填。这里照抄调用方的会话 cwd，
 * 不做二次校验（它来自库里的会话行，本来就是绝对路径）。
 */
export async function resumeAcpRemoteSession(
  agentId: string,
  params: { sessionId: string; cwd: string; additionalDirectories?: string[] },
  opts: AcpAdminOptions = {}
): Promise<{ caps: AcpSessionAdminCaps }> {
  return withAcpAdmin(
    agentId,
    async h => {
      requireCap(h.caps, 'resume', LIFECYCLE_LABEL.resume);
      const req: Record<string, unknown> = {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: [],
      };
      // 同 fork：未声明 additionalDirectories 的 Agent，协议明写 MUST NOT 发
      if (h.caps.additionalDirectories && params.additionalDirectories?.length) {
        req.additionalDirectories = params.additionalDirectories;
      }
      await h.request('session/resume', req);
      return { caps: h.caps };
    },
    opts
  );
}

/**
 * 删除一条 Agent 侧会话 —— **不可逆**。
 *
 * ## 不幂等
 *
 * 实测 kimi 2.5.3 第二次 delete 回 `-32602 Unknown sessionId`。所以调用方
 * 成功后必须把那一行从界面上移除，不能允许重复点；路由层也不做「删两次
 * 当成功」的宽容 —— 那会把「其实早就没了」和「刚删掉」混成一件事。
 *
 * ## 已被 OPC 接回的会话由路由层拦
 *
 * 删掉之后，OPC 那条会话的续接令牌就废了，下次发消息端口会静默降级到
 * `session/new`（模型失忆且无人知晓）。所以这道闸必须设在**知道库的地方**
 * （`routes/acp-sessions.ts`），而不是这里 —— 这个文件不碰 db。
 */
export async function deleteAcpRemoteSession(
  agentId: string,
  params: { sessionId: string },
  opts: AcpAdminOptions = {}
): Promise<{ caps: AcpSessionAdminCaps }> {
  return withAcpAdmin(
    agentId,
    async h => {
      requireCap(h.caps, 'delete', LIFECYCLE_LABEL.delete);
      await h.request('session/delete', { sessionId: params.sessionId });
      return { caps: h.caps };
    },
    opts
  );
}
