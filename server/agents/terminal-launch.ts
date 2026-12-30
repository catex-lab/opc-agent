/**
 * Chat ↔ PTY 终端互通：各家 Agent 的交互式终端启动与续接命令生成器（2026-12-30）。
 *
 * 把「怎么在真 PTY 里拉起并续接某个 Agent 会话」收敛在这一处，
 * 不散落在前端或主进程里。所有命令均以 `{ command, args }` 数组形式返回，
 * 禁止拼接 shell 字符串。
 */
import type { AgentDefinition } from './definitions.js';

export interface TerminalLaunchSpec {
  agentId: string;
  title: string;
  command: string;
  args: string[];
  cwd: string;
  /** true = 带上了会话 resumeToken；false = 全新交互会话 */
  resumed: boolean;
  /** 不支持独立 TUI 交互时给出人话原因，UI 诚实提示用户改为开 shell */
  unsupportedReason?: string;
}

/**
 * 已知支持交互式 CLI 续接的 Agent 启动表。
 * 键为 `AgentDefinition.descriptor.id`。
 */
const INTERACTIVE_LAUNCH_TABLE: Record<
  string,
  { command: string; resumeArgs: (token: string) => string[]; baseArgs?: string[] }
> = {
  claude: { command: 'claude', resumeArgs: t => ['--resume', t] },
  codex: { command: 'codex', resumeArgs: t => ['resume', t] },
  cursor: { command: 'cursor-agent', resumeArgs: t => ['--resume', t] },
  opencode: { command: 'opencode', resumeArgs: t => ['--session', t] },
  deveco: { command: 'deveco', resumeArgs: t => ['--session', t] },
  zcode: { command: 'zcode', resumeArgs: t => ['--resume', t] },
  pi: { command: 'pi', resumeArgs: t => ['--resume', t] },
  qwen: { command: 'qwen', resumeArgs: t => ['--resume', t] },
  grok: { command: 'grok', resumeArgs: t => ['--resume', t] },
  antigravity: { command: 'agy', resumeArgs: t => ['--resume', t] },
  qoder: { command: 'qodercli', resumeArgs: t => ['--resume', t] },
  'qoder-cn': { command: 'qoderclicn', resumeArgs: t => ['--resume', t] },
};

function pickCliBin(bin?: string | string[]): string | undefined {
  if (Array.isArray(bin)) return bin[0];
  return typeof bin === 'string' && bin ? bin : undefined;
}

/**
 * 为指定会话生成终端交互式启动参数。
 * 纯函数，方便单测。
 */
export function buildTerminalLaunchSpec(
  def: Pick<AgentDefinition, 'descriptor' | 'cli'>,
  ctx: { cwd: string; resumeToken: string | null }
): TerminalLaunchSpec {
  const id = def.descriptor.id;
  const title = def.descriptor.name || id;
  const entry = INTERACTIVE_LAUNCH_TABLE[id];
  if (entry) {
    const token = ctx.resumeToken?.trim() || null;
    const args = token
      ? [...(entry.baseArgs ?? []), ...entry.resumeArgs(token)]
      : [...(entry.baseArgs ?? [])];
    return {
      agentId: id,
      title,
      command: pickCliBin(def.cli?.bin) || entry.command,
      args,
      cwd: ctx.cwd,
      resumed: Boolean(token),
    };
  }
  // 其它 CLI 条目（含自定义 CLI）：兜底直接用 cli.bin 全新启动，不瞎猜 resume 参数
  const fallbackBin = pickCliBin(def.cli?.bin);
  if (def.descriptor.kind === 'cli' && fallbackBin) {
    return {
      agentId: id,
      title,
      command: fallbackBin,
      args: [],
      cwd: ctx.cwd,
      resumed: false,
    };
  }
  // 纯 ACP / SDK 无独立终端 TUI：如实告知不支持
  return {
    agentId: id,
    title,
    command: '',
    args: [],
    cwd: ctx.cwd,
    resumed: false,
    unsupportedReason: `${title} 通过 ${def.descriptor.kind.toUpperCase()} 协议接入，暂无独立终端交互界面；可在终端标签中直接打开 Shell`,
  };
}
