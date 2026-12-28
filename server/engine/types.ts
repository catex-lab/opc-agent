/**
 * 重做 P1：新执行层的类型契约（重做方案 §4.3）。
 *
 * 三条铁律（违反即评审打回）：
 *   1. AgentPort / PortSession 只做**翻译**：不带计时器、不判活、不重试——这些只在
 *      RunSupervisor 里做一次。
 *   2. 原生优先：OpenContext.systemAppend 只能**追加**到 Agent 原生系统提示后；
 *      端口不许替换原生提示、不许私加步数/时长上限。
 *   3. send() 必须响应 signal：signal 中止后尽快结束迭代（Supervisor 另有 race 兜底，
 *      但端口不响应会留下孤儿进程）。
 */
import type { AgentEvent, PermissionDecision, PermissionMode } from '../agents/types.js';
import type { AnswerLanguage } from '../../shared/answer-language.js';
import type { ScenarioTool } from '../../shared/scenarios.js';
import type { DiagnosticClass } from '../../shared/diagnostics.js';

/** Run 状态机（见 run-machine.ts 的合法迁移表）。 */
export type RunState =
  | 'queued'
  | 'starting'
  | 'running'
  | 'awaiting_permission'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

/** 失败归类：七类诊断 + 引擎自身的几种终止原因。 */
export type RunErrorClass =
  | DiagnosticClass
  | 'idle_timeout'
  | 'budget_exceeded'
  | 'port_error'
  | 'startup_timeout'
  | 'permission_timeout'
  | 'interrupted'
  | 'empty';

/** 多模态提示块：端口按 capabilities() 声明决定能送哪些。 */
export type PromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'resource'; uri: string; mimeType?: string; text?: string };

/** 端口的**原生**能力声明（拿不到证据就填 false，不许猜）。 */
export interface PortCapabilities {
  /** 能否按 resumeToken 接回上一个会话（ACP session/load、SDK resume…） */
  loadSession: boolean;
  images: boolean;
  resources: boolean;
  /** 能否把 systemAppend 追加到原生系统提示（否则引擎拼进首轮提示） */
  appendSystemPrompt: boolean;
  /** interactive = 会发 permission_request 并等待答复；none = 不支持逐次审批 */
  approval: 'interactive' | 'none';
  mcp: boolean;
}

export interface OpenContext {
  sessionId: string;
  cwd?: string;
  model?: string;
  reasoningEffort?: string;
  permissionMode?: PermissionMode;
  /** 上一次的原生续接令牌；端口支持 loadSession 时用它接回上下文 */
  resumeToken?: string | null;
  /**
   * B4：额外工作目录（会话级，绝对路径，已去重）。
   *
   * 只有 ACP 通道有原生落点（`session/new` / `session/load` 的
   * `additionalDirectories`），且必须对方在 initialize 里声明过才发。
   * 别的通道拿到这个字段**什么也不做** —— 它们是进程级 cwd，没有第二个根
   * 的概念，假装支持会让用户以为 Agent 能看到那些目录。
   */
  additionalDirectories?: string[];
  /**
   * B7：自定义子代理定义（全局清单，按 agentId 读）。
   *
   * 只有声明了 `--agents` 原生参数的 CLI 端口会消费（当前只有 qwen，且有
   * A 级实测）；别的端口读到什么也不做。空数组 = 不传 flag，argv 与加这个
   * 功能之前逐字节一致。
   */
  customSubagents?: import('../../shared/agent-subagents.js').CustomSubagentDef[];
  /** 本项目的人设/记忆/扩展/语言——**只追加**，为空则完全走原生 */
  systemAppend?: string;
  /** 本轮回答语言。SDK 端口按 `withAnswerLanguage` 追加，不替换原生提示 */
  answerLanguage?: AnswerLanguage;
  /**
   * 记忆作用域。**只认会话自己绑定的目录，不跟随 cwd 回落** ——
   * 否则没绑目录的问答会话会吃进后端进程所在仓库的项目记忆。
   */
  memoryCwd?: string;
  /** 场景工具白名单（排他语义）。SDK / CLI 端口要用 */
  allowedTools?: ScenarioTool[];
  /**
   * 带 provider 的模型路由（DSH 的 `["provider","model"]` 形式）。
   *
   * 裸模型名仍走 `model`；只有这一字段非空时端口才做显式下发（ACP 是
   * session/set_config_option）。归属/方言/凭据三道闸由调用方预先过完，
   * 端口只负责翻译 —— 判活与重试不在这里。
   */
  modelRoute?: import('../../shared/model-route.js').ModelRoute;
  /** 已按 token 预算整理好的历史对话；只有无状态的 HTTP 端口消费 */
  history?: Array<{ role: string; content: string }>;
  /**
   * 本轮监管信号：中止时端口必须尽快停手（握手阶段也一样）。
   * Supervisor 的空闲判断触发中止时，靠它把「卡在 initialize / session/new
   * 的端口」拉回来 —— 没有它，abort 只是让引擎不再等，进程会留在那儿。
   */
  signal?: AbortSignal;
}

export interface PortSession {
  /** 发送一轮；事件流以 done 或 error 结束。**不许**在内部设计时器。 */
  send(input: PromptBlock[], signal: AbortSignal): AsyncIterable<AgentEvent>;
  /** 答复一条 permission_request；返回是否命中待处理请求 */
  respondPermission(requestId: string, decision: PermissionDecision): boolean;
  /** 中止当前轮：优先协议级取消，进程树兜底由 ProcessHost 负责 */
  cancel(): Promise<void>;
  /** 当前原生续接令牌（没有就 null） */
  resumeToken(): string | null;
  /** 释放本轮对会话的占用（池化端口可以不真正关进程） */
  close(): Promise<void>;
}

export interface AgentPort {
  readonly agentId: string;
  /**
   * 端口可选的启动看门狗（毫秒）：从尝试开始到首个实质事件（非 init / capability / note）
   * 的最长等待。超时由 Supervisor 按可重试错误处理（关会话 → 换新进程重来）。
   * 未声明或 <= 0 = 不启用（只受空闲窗口约束）。
   */
  readonly startupStallMs?: number;
  capabilities(): PortCapabilities;
  open(ctx: OpenContext): Promise<PortSession>;
}

/**
 * 端口抛出的结构化错误。`retryable = true` 表示**端口担保**重来是安全的
 * （例如能按 resumeToken 接回、不会重复执行工具）；引擎才会在已有产出后仍重试。
 */
export class PortError extends Error {
  readonly retryable: boolean;
  readonly diagnostic?: DiagnosticClass;
  constructor(message: string, retryable: boolean, diagnostic?: DiagnosticClass) {
    super(message);
    this.name = 'PortError';
    this.retryable = retryable;
    if (diagnostic) this.diagnostic = diagnostic;
  }
}

/** 一次受监管运行的最终结果。 */
export interface RunOutcome {
  state: 'completed' | 'failed' | 'cancelled';
  errorClass?: RunErrorClass;
  errorMessage?: string;
  /** 实际尝试次数（含重试） */
  attempts: number;
  /** 收到的 Agent 事件总数 */
  events: number;
  resumeToken: string | null;
}
