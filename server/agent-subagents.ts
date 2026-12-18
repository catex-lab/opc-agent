/**
 * Agent 子代理目录 —— 起一次性 CLI 进程跑 `agents list`，读完就收。
 *
 * ## 为什么不用对话里的 `system/init.agents`
 *
 * 实测 qwen 的 `system/init` 确实带 `agents` 数组（传 `--agents` 后多出自定义项）。
 * 但那要动事件链、块投影和落库才能呈现给用户，而「这个 Agent 有哪些子代理」
 * 是**Agent 侧的静态事实**，不是某一轮对话的事件。
 * 跑一次 `agents list` 就能拿到同一份事实，链路短得多 —— 与 B4/B5 的
 * 「一次性进程 + 能力门控 + 有预算」是同一个形状。
 *
 * ## 为什么放 `server/` 根而不是 `engine/`
 *
 * 引擎有「端口零计时器」硬规矩（`verify:engine-skeleton` 静态扫）。
 * 这里服务的是 HTTP 请求，必须有超时：用户点一下目录不能永久挂住。
 *
 * ## 白名单不是偷懒
 *
 * 19 个 Agent 里只有 qwen 实测支持 `agents list`（本机 1.0.0-preview）。
 * 给没验证过的 Agent 发这个子命令，结果要么是帮助文本、要么是被当成路径，
 * 两者都会被解析成「有子代理」的假数据。宁可明确说「这个 Agent 没接」。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { agentSpawnEnv } from './agent-credentials.js';
import { findDef } from './agents/definitions.js';
import { expandPath, findExecutable, killProcessTree } from './agents/probe.js';
import { listCustomSubagents } from './subagent-defs.js';
import {
  agentSupportsSubagentCatalog,
  parseAgentSubagentList,
  subagentCatalogCommand,
  type AgentSubagentCatalog,
  type SubagentDispatchTarget,
} from '../shared/agent-subagents.js';

export type SubagentCatalogErrorCode = 'not-supported' | 'spawn' | 'timeout' | 'protocol';

export class SubagentCatalogError extends Error {
  readonly code: SubagentCatalogErrorCode;
  constructor(code: SubagentCatalogErrorCode, message: string) {
    super(message);
    this.name = 'SubagentCatalogError';
    this.code = code;
  }
}

/**
 * 白名单在 `shared/agent-subagents.ts`，前后端同一份（见该文件说明）。
 * re-export 便于服务端调用方只认一个模块，不再维护第二份 id 清单。
 */
export { agentSupportsSubagentCatalog };

/** 子代理名：CLI 标识符风格（`Explore` 这种大写内置名也要认）。 */
const DISPATCH_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;

/**
 * 解析一次派发请求的目标（B8）。
 *
 * 两条来源、两种可信度，**必须分开**：
 * - `custom`：磁盘上的定义是权威来源，描述与提示词都从库里读，前端传什么都不算数；
 * - `catalog`：Agent 自己报的目录项只有名字与分组，没有提示词。服务端**不为此
 *   再起一次 `agents list`**（一次派发多等两秒不值），描述由前端从已经拿到的
 *   目录里回传，长度截断；它只用于人设文案，不参与任何执行决策。
 *
 * 返回 null = 形状不合法 / 这个 Agent 没接子代理能力 —— 调用方按 400 处理，
 * 不静默退化成「主 Agent 自己回答」（那会让用户以为派发生效了）。
 */
export function resolveDispatchTarget(
  agentId: string,
  raw: unknown
): SubagentDispatchTarget | null {
  if (!agentSupportsSubagentCatalog(agentId)) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const name = typeof o.name === 'string' ? o.name.trim() : '';
  if (!DISPATCH_NAME_RE.test(name)) return null;

  const def = listCustomSubagents(agentId).find(d => d.name === name);
  if (def) {
    return { name: def.name, description: def.description, prompt: def.prompt, source: 'custom' };
  }

  const description =
    typeof o.description === 'string' ? o.description.trim().slice(0, 240) : '';
  return { name, description: description || undefined, source: 'catalog' };
}

/**
 * 派发目标解析（带目录校验）。
 *
 * 与 `resolveDispatchTarget` 的区别只有一条：目录项会**真跑一次 `agents list`**
 * 确认这个名字确实存在。前端只列它拿到的目录，理论上不会错；但面板可能是几分钟
 * 前打开的（Agent 升级 / 定义被删），派一个不存在的名字会得到一段「我尽力了」
 * 的泛泛回答，用户还以为派发生效了。
 *
 * **校验不了 ≠ 名字无效**：起不来 / 超时 / 协议错都按「无法确认」放行，
 * 用前端回传的描述继续 —— 把环境故障当成用户输入错误，会让派发在没装 CLI 的
 * 机器上直接不可用。
 */
export async function resolveDispatchTargetChecked(
  agentId: string,
  raw: unknown
): Promise<
  | { ok: true; target: SubagentDispatchTarget }
  | { ok: false; code: 'invalid' | 'not-found'; message: string }
> {
  const target = resolveDispatchTarget(agentId, raw);
  if (!target) {
    return { ok: false, code: 'invalid', message: '子代理派发参数不合法，或该 Agent 未接子代理能力' };
  }
  if (target.source === 'custom') return { ok: true, target };
  try {
    const catalog = await listAgentSubagents(agentId);
    const hit = catalog.entries.some(e => e.name === target.name);
    if (!hit) {
      return { ok: false, code: 'not-found', message: `子代理「${target.name}」不在该 Agent 的目录里` };
    }
  } catch (err) {
    console.warn(
      `[AgentSubagents] 派发前无法核对目录（按无法确认放行）:`,
      (err as Error)?.message ?? err
    );
  }
  return { ok: true, target };
}

/** 覆盖冷启动 + 一次列表。比 ACP 管理进程短：这里不建立 JSON-RPC 会话。 */
const DEFAULT_BUDGET_MS = 20_000;

export interface SubagentCatalogResult extends AgentSubagentCatalog {
  agentId: string;
  /** 实际执行的命令（可访问名称，不是绝对路径 —— 不把本机路径写进响应） */
  command: string;
}

export interface SubagentCatalogOptions {
  budgetMs?: number;
  /**
   * 测试接缝：闸门用假子进程，不依赖本机装了 qwen。
   * 参数是**真实要发的 argv** —— 让闸门能自证「确实跑了 agents list」，
   * 而不是只断言一个硬编码的 command 字段（那会说谎）。
   */
  spawnChild?: (args: readonly string[]) => ChildProcess;
}

/**
 * 列出一个 Agent 的子代理目录。
 *
 * 失败一律分类（`not-supported` / `spawn` / `timeout` / `protocol`），
 * 路由据此回不同状态码 —— 不把「没接这个能力」和「命令崩了」混成 500。
 */
export async function listAgentSubagents(
  agentId: string,
  opts: SubagentCatalogOptions = {}
): Promise<SubagentCatalogResult> {
  const def = findDef(agentId);
  if (!def) throw new SubagentCatalogError('not-supported', `未找到 Agent：${agentId}`);
  const bin = subagentCatalogCommand(agentId);
  if (!bin) {
    throw new SubagentCatalogError(
      'not-supported',
      `${def.descriptor.name || agentId} 未接子代理目录`
    );
  }

  const extraDirs = (def.extraPaths ?? []).map(template => expandPath(template));
  const exe = opts.spawnChild ? '' : findExecutable(bin, extraDirs);
  if (!opts.spawnChild && !exe) {
    throw new SubagentCatalogError('spawn', `找不到可执行文件：${bin}`);
  }

  const args = ['agents', 'list'] as const;
  let child: ChildProcess;
  try {
    child = opts.spawnChild
      ? opts.spawnChild(args)
      : spawn(exe!, [...args], {
          cwd: process.cwd(),
          // 只带该 Agent 自己的凭据，剔除本机 token / 别家 Key
          env: agentSpawnEnv(agentId),
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
  } catch (err) {
    throw new SubagentCatalogError('spawn', `启动失败：${(err as Error).message}`);
  }

  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', chunk => {
    stdout += chunk;
  });
  child.stderr?.on('data', chunk => {
    stderr += chunk;
  });

  const budget = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const pid = child.pid;

  return await new Promise<SubagentCatalogResult>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      if (typeof pid === 'number') killProcessTree(pid);
      try {
        child.kill();
      } catch {
        /* 已经退出 */
      }
    };
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const timer = setTimeout(() => {
      finish(() =>
        reject(new SubagentCatalogError('timeout', `读取子代理目录超过 ${Math.round(budget / 1000)} 秒`))
      );
    }, budget);

    child.once('error', err => {
      finish(() => reject(new SubagentCatalogError('spawn', `启动失败：${(err as Error).message}`)));
    });
    child.once('close', code => {
      finish(() => {
        if (code !== 0) {
          const hint = stderr.trim().slice(0, 200);
          reject(
            new SubagentCatalogError(
              'protocol',
              `agents list 退出码 ${code}${hint ? `：${hint}` : ''}`
            )
          );
          return;
        }
        const catalog = parseAgentSubagentList(stdout);
        resolve({ ...catalog, agentId, command: `${bin} agents list` });
      });
    });
  });
}
