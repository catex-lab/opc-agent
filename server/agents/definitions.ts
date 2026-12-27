/**
 * 本机 Agent 定义表。
 *
 * 每个 Agent 的静态信息（名称、厂商、能力、调用方式）集中在这里。
 * 新增一个 Agent = 在 AGENT_DEFS 里加一条 + （若需要新适配器）实现一个 adapter。
 */

import type { AgentDescriptor, AgentEvent, AgentInstall, SendContext } from './types.js';
import type { ScenarioTool } from '../../shared/scenarios.js';
import { serializeAgentsFlag } from '../../shared/agent-subagents.js';
import type { EventSource } from '../../shared/blocks.js';
import { codexSandboxFor } from './permissions.js';
import { mcpArgsFor, skillArgsFor } from '../extensions/distribute.js';
import { kbMcpArgsFor, KB_MCP_ALLOWED_TOOL_IDS } from '../kb/tool.js';
/* 下架定义搬到 retired-defs.ts，但 findDef 仍要能解析历史会话里的 id。
   这里形成循环 import —— 是安全的：retired-defs 只用本文件的类型与四个
   **函数声明**（geminiApproval / mapPiLine / mapKimiLine /
   createCodexLineageMapper），它们在 ESM 实例化阶段就已提升，不依赖本文件
   后置的 const。若哪天要把这四个改成 const 箭头函数，必须先拆到独立模块。 */
import { RETIRED_RAW_DEFS } from './retired-defs.js';

/**
 * Claude Code 系（claude / cursor-agent）的 stream-json 行映射。
 *
 * 两者同构，所以只写一份：assistant 行里是 content blocks（text / thinking /
 * tool_use），user 行里是 tool_result。这也是「工具参数与结果成对出现」
 * 能还原成卡片的前提。
 */
export function mapClaudeCodeLine(obj: unknown): AgentEvent | AgentEvent[] | null {
  const o = obj as {
    type?: string;
    is_error?: boolean;
    result?: string;
    total_cost_usd?: number;
    usage?: { input_tokens?: number; output_tokens?: number; inputTokens?: number; outputTokens?: number };
    /** 失败时的原因列表（qwen 实测：`result` 为空，真原因在这里） */
    errors?: unknown;
    message?: { content?: Array<Record<string, any>> };
  };
  if (!o || typeof o !== 'object') return null;

  if (o.type === 'user') {
    const content = o.message?.content;
    if (!Array.isArray(content)) return null;
    const results: AgentEvent[] = [];
    for (const b of content) {
      if (b?.type !== 'tool_result') continue;
      results.push({
        type: 'tool_result',
        toolId: String(b.tool_use_id ?? ''),
        content:
          typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? ''),
        isError: !!b.is_error,
      });
    }
    return results.length ? results : null;
  }

  if (o.type === 'assistant') {
    const content = o.message?.content;
    if (!Array.isArray(content)) return null;
    const events: AgentEvent[] = [];
    for (const b of content) {
      if (b?.type === 'text' && typeof b.text === 'string' && b.text) {
        events.push({ type: 'text', content: b.text });
      } else if (b?.type === 'thinking' && typeof b.thinking === 'string' && b.thinking) {
        events.push({ type: 'thinking', content: b.thinking });
      } else if (b?.type === 'tool_use') {
        events.push({
          type: 'tool',
          id: String(b.id ?? ''),
          name: String(b.name ?? 'tool'),
          input: b.input,
        });
      }
    }
    return events.length ? events : null;
  }

  if (o.type === 'result') {
    if (o.is_error) {
      /* 2026-12-01 实测（qwen 1.0.0-preview）：
       *
       *   {"type":"result","subtype":"error_during_execution","is_error":true,
       *    "errors":["Main model \"auto\" of provider \"qoder\" not found in its
       *               catalog. Run /auth to sign in again, or /model to choose
       *               another model."]}
       *
       * 这一行的 **`result` 字段不存在**，可执行的原因全在 `errors[]` 里。
       * 旧写法只读 `result` ⇒ 用户看到的是兜底的「执行失败」，而真正该做的
       * 动作（去 /auth 登录、去 /model 选模型）被吞掉了 —— 这正是本项目最
       * 忌讳的那类「界面在骗人」。所以这里补一条兜底：result 空则拼 errors。
       * 对既有 Claude Code 系无影响（它们的 result 本来就有值，走第一条分支）。
       */
      const fromResult = typeof o.result === 'string' ? o.result.trim() : '';
      const fromErrors = Array.isArray(o.errors)
        ? o.errors.filter((e): e is string => typeof e === 'string' && e.trim() !== '').join('；')
        : '';
      return { type: 'error', message: fromResult || fromErrors || '执行失败' };
    }
    const u = o.usage ?? {};
    const tokens =
      Number(u.input_tokens ?? u.inputTokens ?? 0) + Number(u.output_tokens ?? u.outputTokens ?? 0);
    const cost = typeof o.total_cost_usd === 'number' ? o.total_cost_usd : undefined;
    return tokens > 0 || cost != null ? { type: 'usage', tokens: tokens || undefined, cost } : null;
  }

  return null;
}

/**
 * Grok Build（grok 1.0.70）`--output-format streaming-json` 的行映射。
 *
 * 事件名与字段取自本机二进制内的示例串（`grep -a '"type":"…"' grok.exe`），
 * 不是凭印象编的：
 *   {"type":"text","data":"…"}                       文本增量
 *   {"type":"thought","data":"…"}                    思考增量
 *   {"type":"tool_call","toolCallId","title","toolName","rawInput","status"}
 *   {"type":"tool_call_update",…}                    工具状态更新（不产生新卡片）
 *   {"type":"assistant","message":{"content":[{"type":"tool_use",…}]}}  Claude 同构
 *   {"type":"result","subtype":"success","is_error":false,"result":"…",
 *    "total_cost_usd":…,"usage":{…}}
 *   {"type":"error","message":"…"}
 *
 * ⚠️ 成功流未在本机实测（2026-12-01 本机未登录，只观察到 error 事件）——
 * 按二进制内的示例串实现；未知行一律忽略，不把原始 JSON 当文本打到界面。
 * 已知取舍：`assistant` 行只取 tool_use（文本已由 text 增量给出，避免重复）；
 * `usage` 行忽略（result 行已带 usage，双计会让费用翻倍）。
 */
export function createGrokMapper() {
  let sawText = false;
  return (obj: unknown): AgentEvent | AgentEvent[] | null => {
    const o = obj as {
      type?: string;
      data?: unknown;
      message?: { content?: Array<Record<string, any>> } | string;
      result?: unknown;
      is_error?: boolean;
      usage?: Record<string, unknown>;
      total_cost_usd?: number;
      toolCallId?: unknown;
      tool_use_id?: unknown;
      title?: unknown;
      toolName?: unknown;
      rawInput?: unknown;
      isError?: unknown;
    };
    if (!o || typeof o !== 'object') return null;
    switch (o.type) {
      case 'error':
        return { type: 'error', message: String(o.message ?? '执行失败') };
      case 'text':
        if (typeof o.data === 'string' && o.data) {
          sawText = true;
          return { type: 'text', content: o.data };
        }
        return null;
      case 'thought':
        return typeof o.data === 'string' && o.data
          ? { type: 'thinking', content: o.data }
          : null;
      case 'tool_call':
        return {
          type: 'tool',
          id: String(o.toolCallId ?? ''),
          name: String(o.title || o.toolName || 'tool'),
          input: o.rawInput,
        };
      case 'tool_result':
        return {
          type: 'tool_result',
          toolId: String(o.toolCallId ?? o.tool_use_id ?? ''),
          content: typeof o.data === 'string' ? o.data : JSON.stringify(o.data ?? ''),
          isError: !!o.isError,
        };
      case 'assistant': {
        // `message` 在 error 行里是字符串（错误文案），assistant 行里是对象。
        // 这里只取对象形态，字符串形态没有 tool_use 可还原。
        const msg = o.message;
        const content = typeof msg === 'object' && msg ? msg.content : undefined;
        if (!Array.isArray(content)) return null;
        const events: AgentEvent[] = [];
        for (const b of content) {
          if (b?.type === 'tool_use') {
            events.push({
              type: 'tool',
              id: String(b.id ?? ''),
              name: String(b.name ?? 'tool'),
              input: b.input,
            });
          }
        }
        return events.length ? events : null;
      }
      case 'result': {
        if (o.is_error) return { type: 'error', message: String(o.result ?? '执行失败') };
        const events: AgentEvent[] = [];
        // 只有全程没收到 text 增量时才用 result 的整段文本兜底（防止重复）
        if (!sawText && typeof o.result === 'string' && o.result) {
          events.push({ type: 'text', content: o.result });
        }
        const u = (o.usage ?? {}) as { input_tokens?: number; output_tokens?: number };
        const tokens = Number(u.input_tokens ?? 0) + Number(u.output_tokens ?? 0);
        const cost = typeof o.total_cost_usd === 'number' ? o.total_cost_usd : undefined;
        if (tokens > 0 || cost != null) {
          events.push({ type: 'usage', tokens: tokens || undefined, cost });
        }
        return events.length ? events : null;
      }
      default:
        return null;
    }
  };
}

/** 权限模式 → 各 CLI 的审批参数 */
export type PermissionMode = NonNullable<SendContext['permissionMode']>;

/** CLI 调用规格 */
export interface CliSpec {
  /**
   * PATH 中查找的命令名。传数组表示同一条目有多个可能的命令名，
   * 按顺序找第一个命中的（A105：Trae 国内版装出来是 `trae-cn`，
   * 官方文档写的却是 `traecli` —— 只写一个就会把装好的用户判成未安装）。
   */
  bin: string | string[];
  /**
   * 追加的扩展名（A105：ZCode 桌面版的引擎是 `zcode.cjs`，
   * 没有任何可执行扩展名，不加这一项 PATHEXT 匹配不到它）。
   */
  binExts?: string[];
  /** 构造 argv（不含命令本身与垫片前缀参数） */
  buildArgs(prompt: string, ctx: SendContext): string[];
  /**
   * B2：该 CLI 是否有**原生**「追加系统提示」参数（`--append-system-prompt` 等）。
   *
   * 只有 A 级证据（`--help` 原文或实机调用）能置 true：`buildArgs` 消费
   * `ctx.systemPrompt`，端口据此声明 appendSystemPrompt 能力。没有这个
   * 声明时引擎不会把人设/昵称塞进 argv —— 不能靠「听起来应该有」。
   * 注意它说的是**追加**，不是整体替换：`--system-prompt-override`
   * 不算（会抹掉 Agent 自己的原生提示）。
   */
  appendSystemPrompt?: boolean;
  /**
   * B7：该 CLI 原生支持 `--agents <json>`（A 级实机证据：`system/init.agents`
   * 随自定义定义增加）。只有声明时 buildArgs 才消费 ctx.customSubagents。
   */
  customSubagents?: boolean;
  /**
   * stdout 解析方式：
   *   - 'text'        原样当文本（会流式吐出来）
   *   - 'jsonl'       每行一个 JSON（流式事件）
   *   - 'json-object' 整个 stdout 是**一个** JSON 对象，进程结束时整体解析
   *                   （ZCode `--json` 就是这种：结束时一次性给
   *                   `{sessionId, response, usage}`。逐行解析会把
   *                   漂亮打印的多行 JSON 全当成纯文本显示出来。）
   */
  parse: 'text' | 'jsonl' | 'json-object';
  /**
   * A206：该 CLI **自己的**日志目录（相对用户主目录可用 `~` 写法）。
   *
   * 只在失败文案里出现：有的 CLI（opencode）把真因写进常驻服务进程的日志，
   * 主进程退出时 stderr 是空的 —— 这时界面至少还能告诉用户去哪儿看。
   * 没有把握就不要填：宁可不给路径，也不能指到一个不存在的位置。
   */
  logDir?: string;
  /**
   * jsonl 模式下把一行 JSON 映射为统一事件；返回 null 表示该行无输出价值。
   *
   * 允许返回数组：有的 CLI 把「工具开始 + 工具结果」塞在同一行里
   * （opencode 的 tool_use 就是如此），一条 JSON 需要拆成两个事件。
   */
  mapLine?(obj: unknown): AgentEvent | AgentEvent[] | null;
  /**
   * 有状态的映射器工厂。
   *
   * 为什么需要：codex 的 `item.updated` 给的是**累积文本**而不是增量，
   * 必须记住每个 item 上次发到第几个字符，才能算出真正的 delta。
   * 把状态放在定义表里的闭包中会在并发会话之间串味，所以每次调用新建一个。
   */
  createMapper?(): (obj: unknown) => AgentEvent | AgentEvent[] | null;
  /** 从一行 JSON 中提取续接上下文的令牌 */
  extractResumeToken?(obj: unknown): string | null;
  /**
   * 总墙钟兜底（毫秒，含全部工具步骤）。默认 60 分钟。
   *
   * 为什么必须有：这些 CLI 在遇到网络故障时会**无限重连**而不是退出
   * （codex 实测会一直打印 "Reconnecting... waiting for network"）。
   * 没有超时的话，一次对话就能把 HTTP 请求永久挂住。
   *
   * 2026-11-20 重定义：生死判定走 idleTimeoutMs（静默上限）—— 流式协议
   * 下任何输出都重置计时器，长任务（23 步改 5 个文件）不再被「整条指令」
   * 墙钟误杀。本值只是「哪怕一直有输出也最多跑这么久」的失控兜底。
   */
  timeoutMs?: number;
  /**
   * 静默上限（毫秒，流式协议专用）：连续这么久没有任何 stdout/stderr
   * 输出才判死。默认 8 分钟（DEFAULT_IDLE_TIMEOUT_MS）。
   * `json-object` 单次模式（无增量输出）不适用 —— 只受 timeoutMs 约束。
   */
  idleTimeoutMs?: number;
  /**
   * A106：stdio 双向模式（目前只有 claude 的 control 协议）。
   *
   * 开了之后适配器把 stdin 保持打开，按 claude 的 control 协议
   * 逐个应答 `can_use_tool` 权限请求，而不是靠 `--allowedTools`
   * 预授权 —— 后者会让白名单内的工具**绕过权限门禁**直接跑
   * （预授权的工具不触发控制请求，场景白名单和高危判定都没机会生效）。
   * 协议细节见 `adapters/claude-control.ts`。
   */
  bidi?: boolean;
  /**
   * A223：简单 stdin 输入（手动接入的 CLI 用）。
   *
   * 与 `bidi` 的区别：bidi 是「双向控制协议」（写完用户消息还要逐个应答
   * 权限请求），这里只是「prompt 走 stdin」——写完立即 EOF，进程自己走完。
   * 一些 CLI（以 `-` 读标准输入的那类脚本 Agent）不接受 argv 里的 prompt，
   * 只能这样喂。两者互斥：声明了 `bidi` 的条目忽略本字段。
   */
  stdinPrompt?: boolean;
  /**
   * stderr 命中该模式即判定为不可恢复，立即终止并报错。
   * 用于把「会一直重试但永远不会成功」的情况快速失败。
   */
  fatalStderrPattern?: RegExp;
  /**
   * 未登录预检（可选，见 server/agents/authProbe.ts）：拉起无头调用**之前**先跑
   * 一条厂商自己的轻量查询命令，命中 notLoggedInPattern 就当场判未登录、不拉起正式调用。
   *
   * 为什么需要：登录态只在系统钥匙串、`authEnvs`/`authFiles` 判不出来的 CLI，
   * 无头模式未登录时会自己弹交互式浏览器 OAuth 然后等授权码 —— 用户拿到代码
   * 却无处可贴（antigravity `agy -p` 实测）。没有实测过的命令不要写。
   */
  authProbe?: {
    /** 追加参数（不含 bin 本身） */
    args: string[];
    /** stdout+stderr（已去 ANSI）命中即判「未登录」 */
    notLoggedInPattern: RegExp;
    /** 预检超时（毫秒），默认 20000（未登录的 `agy models` 实测约 6s） */
    timeoutMs?: number;
  };
}

/**
 * HTTP 调用规格（kind === 'http' 时必填）。
 *
 * 三种方言覆盖了绝大多数「没 CLI 但有 API」的模型：
 *   - openai     OpenAI Chat Completions 兼容（豆包/火山方舟、DeepSeek、
 *                智谱、Kimi/Moonshot、Ollama、vLLM…… 事实标准）
 *   - anthropic  Anthropic Messages（`/v1/messages`，事件流格式不同）
 *   - gemini     Google generateContent（`streamGenerateContent`）
 *
 * `host` 单独一个字段而不是从 `url` 里解析：probe 的可达性检查要它，
 * 而 url 里带路径，直接拿去连会连错。
 */
export interface HttpSpec {
  dialect: 'openai' | 'anthropic' | 'gemini';
  /** 完整的请求地址（含路径与查询参数） */
  url: string;
  /**
   * 根地址（不含端点路径）。有它时适配器**每次请求按当前模型重拼 URL**，
   * `url` 退化成「默认模型那一条」的展示/兜底值。
   *
   * 为什么需要：Gemini 的模型名在路径里（`/models/<id>:generateContent`），
   * 用户在模型下拉里换一个模型，就换了一个端点。只存创建时拼好的 `url`
   * 会让 50 个模型全部打到第一个模型上 —— 而且报错是上游「模型不存在」，
   * 从表象看不出是本地拼错了。
   *
   * 内置条目（豆包 / Kimi / Gemini）地址是固定的，不填这个字段，行为不变。
   */
  baseUrl?: string;
  /** 用于可达性探测的主机（可带端口，默认 443） */
  host: string;
  /** 未指定模型时的默认模型 */
  defaultModel?: string;
  /** 采样温度。不传就用服务端默认 */
  temperature?: number;
  /** Anthropic 的 max_tokens（必填项，该方言没有默认值） */
  maxTokens?: number;
  timeoutMs?: number;
}

/**
 * SDK 通道（kind === 'sdk' 时必填）。
 *
 * 为什么需要它：`@tencent-ai/agent-sdk` 的内置 CLI 一套引擎服务着**两个产品**，
 * 两者的差别全在「环境 / 端点 / 配置根」这三项：
 *
 *   - CodeBuddy（国际）：`environment: 'external'`、端点由 CLI 自己选、
 *     配置根默认 `~/.codebuddy`
 *   - WorkBuddy 国内版：`environment: 'internal'`、`endpoint: www.workbuddy.cn`、
 *     配置根 `~/.workbuddy`
 *
 * 早先这三项在适配器里**写死成 external + 默认配置根**，WorkBuddy 因此一直
 * 拿着 CodeBuddy 的登录态与模型清单跑 —— 看着能通，其实接的是另一个产品。
 * 本机实测（2026-10-31）：internal + workbuddy.cn + configDir=~/.workbuddy
 * 能复用桌面端已有登录（同一账号），模型清单 16 条且含 `hy3-x` / `kimi-k3-1`
 * 这些 WorkBuddy 独有项；不带 configDir 时会卡在 initialize 超时。
 */
export interface SdkSpec {
  /**
   * 底层 SDK 厂商。缺省 `tencent`。
   *
   * 为什么 kind 仍然只有一个 `'sdk'`：对上层而言「走官方 SDK」这件事是同一档
   * 可信度（`eventSourceOf` 判 native），差别只在**谁来解析消息**。把
   * kind 拆成 `sdk-claude` / `sdk-codex` 会让所有 `kind === 'sdk'` 的判断
   * 逐处补分支，而这些判断关心的从来不是厂商。适配器工厂按 provider 分派。
   */
  provider?: 'tencent' | 'claude' | 'codex' | 'opencode';
  /** 产品环境。缺省按 external（CLI 的默认值） */
  environment?: 'internal' | 'external';
  /** 显式端点；缺省由 CLI 按 environment 自己选 */
  endpoint?: string;
  /**
   * 配置根（官方客户端的 `dataFolderName`），支持 `~`。
   *
   * ⚠️ 它不只是「日志放哪」：SDK 内置 CLI 的登录态与设置都按这个根隔离。
   * 必须指到与桌面端相同的根（`~/.workbuddy-ai` / `~/.workbuddy`），才能让 CLI
   * 看到同一套产品配置与模型清单；凭据文件则另行隔离（见 sdkRuntime 的 A234）。
   */
  configDir?: string;
  /**
   * A216：官方产品配置快照（`acc-product-config-v3*.json`）的绝对路径。
   *
   * 官方配置自己用 `productConfigPathEnv` 声明了 `ACC_PRODUCT_CONFIG_PATH`，
   * 打包 CLI 的 `resolveAuthoritativeFieldsFromConfigFile()` 会读这个文件里的
   * `endpoint` / `deploymentType` 作为**权威值**覆盖最终配置。以前我们不注入，
   * CLI 只能按 `environment` 去猜 `product.<env>.json`；桌面端声明的是
   * `external`，而打包 CLI 根本没有 `product.external.json`，于是落到
   * 「reuse product.json」并警告 endpoint 可能路由到错误 host（真机 2026-11-13
   * 的 `productName=CodeBuddy, isWorkBuddy=false` 与 endpoint 漂移即由此而来）。
   *
   * 这项**由 A211 运行时发现填充**（`applyWorkbuddyProfile`），定义表里不写死：
   * 官方快照按进程落多份带 PID+UUID 后缀的文件，写死路径必然过期。
   */
  productConfigPath?: string;
  /** 额外注入给 CLI 的环境变量（一般不需要，非必要不写） */
  env?: Record<string, string>;
}

/**
 * 这里曾经有个**Qoder 专用**的 SdkSpec（A76）：让 Qoder 走官方 Agent SDK 通道
 * （`adapters/qoder-sdk.ts`），换来更细的事件粒度（thinking / tool_use / usage）
 * 和 plan 只读档的三层强制。
 *
 * **2026-10-30 移除，原因不是技术。** Qoder 的 Product Service Terms（2026-04-29 版）
 * 通篇没有 "SDK"/"CLI" 字样；4.2 的授权是 `non-transferable, non-sublicensable`，
 * 3.2.12 禁止用其服务或输出去开发功能相似的产品。第三方客户端「集成调用其 SDK」
 * 这一层**没有授权依据**，也不属于开源许可能覆盖的范围。
 *
 * 现在 Qoder 只走 CLI 通道：用户自己装 `qodercli`、自己登录，我们只按子进程调用
 * 本机已安装的可执行文件 —— 不分发其 SDK，也不在进程内加载它。
 * 代价写清楚：plan（只读）档对 Qoder 不再可用，事件粒度退到纯文本。
 */

/**
 * 版本更新检查的权威来源声明（2026-11-29）。
 *
 * 设计铁律：**编排层读字段、不读 agentId**（T3 Code 审查 §4.3 的接入层纪律）。
 * 没写 `updateSource` 的条目 = 无权威渠道 → 详情页如实显示「无自动检查来源」，
 * 绝不显示「已是最新」——没查过就说最新是装饰品假检查。
 *
 * 来源必须是**官方发布面**：npm `dist-tags.latest` 只认官方发布者的包
 * （qoder 配 `@qoder-ai/qodercli` 是实核过 maintainers `dev@qoder.com` 的）；
 * npm 上的同名占位包（如 qoder-cn 的 0.0.1）一律不配 —— 同名 ≠ 权威。
 */
export type AgentUpdateSource =
  | {
      kind: 'npm';
      /** 官方 npm 包名；`/<pkg>/latest` 的 version 即官方最新 */
      pkg: string;
      /**
       * 已装主版本 ≥ minMajor 时改查这个包。
       *
       * 为什么存在：opencode 官方 1.x / 2.x 双包并行（`opencode-ai` 与
       * `@opencode/cli`，同一作者），查错线会把 2.x 已装判成「落后于 1.x 最新」。
       * 双线防护的另一层在 versionCheck 的 verdictFor：主版本倒挂一律
       * line-mismatch 不判定。
       */
      alt?: { minMajor: number; pkg: string };
      /**
       * 已装版本的读取方式。缺省 `'status'` = 探测写入的 `status.version`
       * （CLI `--version` 实测）；`'claude-sdk'` = 用户自装的 SDK 本体
       * （`@anthropic-ai/claude-agent-sdk` 不随应用分发，经 claudeSdkLocator
       * 定位后读其 package.json —— 它才是实际引擎代际，CLI 伴生件不是）。
       */
      installedFrom?: 'status' | 'claude-sdk';
    }
  | {
      /**
       * vendor 跟随型（codex）：实际引擎是应用按需下载的内置平台包
       * （`@openai/codex-win32-x64`，版本钉在 vendorComponents spec），
       * 升级动作方是 OPC 发版而不是用户。检查只回答「内置组件是否落后于官方」，
       * UI 文案必须说清「随 OPC 发版升级」，不诱导用户自行升级 CLI 伴生件。
       */
      kind: 'vendor';
      /** 对照用的官方 npm 包名（查 dist-tags.latest） */
      npmPkg: string;
    };

/**
 * 登录自动导航的一步（输出信号驱动）：看到 expect 再发非凭据导航键 send。
 *
 * 四条纪律（写死，与 login 的三条同源）：
 *   1. **只发非凭据键流**（回车/方向键/Tab/斜杠命令/非敏感开关）；绝不代填
 *      API Key / 密码 / 授权码——命中「paste the authorization code」这类提示
 *      必须停手，把终端交还用户；
 *   2. **单调游标防重放**：每步只从上一步命中位置之后的新输出里匹配，
 *      不重复消费旧输出、不被 TUI 重绘误导；
 *   3. **超时非致命**：超时/用户任意按键即停止自动导航，不杀登录进程；
 *   4. **成功与否仍由 canary 说了算**，输出匹配只决定发哪个导航键。
 */
export interface LoginAutoStep {
  /** 步骤 id，用于状态机去重、日志与断言锚点 */
  id: string;
  /**
   * 输出匹配器（对剥 ANSI、换行归一后的增量输出从游标处匹配）。
   * string = 忽略大小写子串；对象 = 自定义正则（默认 flags 'i'）。
   */
  expect: string | { pattern: string; flags?: string };
  /** 命中后写入 PTY 的键流，语义等同 /write {raw:true}（\r / \x1b[B / \t …） */
  send: string;
  /** 等待本步 expect 的超时（ms），超时=非致命放弃并交还用户。默认 15000 */
  timeoutMs?: number;
  /** 命中后、发键前的静默稳定时间（ms），防 TUI 重绘未完抢发。默认 250 */
  settleMs?: number;
  /** 是否允许一次登录中重复触发。默认 false（每步最多发一次） */
  repeatable?: boolean;
  /** 可读阶段说明，仅用于日志与进度提示，绝不含凭据 */
  label?: string;
}

/** 该 Agent 登录流程的输出驱动自动导航配置；不填 = 纯手动 */
export interface LoginAutoInputs {
  /** 仅真终端（PTY）启用；管道版无交互提示，绝不发键。默认 true */
  ptyOnly?: boolean;
  /** 全局自动导航总超时（ms），从 startLogin 起算。默认 60000 */
  overallTimeoutMs?: number;
  steps: LoginAutoStep[];
}

/** 一个 Agent 的完整定义 */
export interface AgentDefinition {
  descriptor: AgentDescriptor;
  /** kind === 'cli' 时必填 */
  cli?: CliSpec;
  /** kind === 'http' 时必填 */
  http?: HttpSpec;
  /** kind === 'sdk' 时必填（见 SdkSpec 的产品差异说明） */
  sdk?: SdkSpec;
  /** 已知的不可用原因（用于 GUI-only 之类） */
  unsupportedReason?: string;
  /**
   * 版本更新检查来源（2026-11-29）。缺省 = 无权威渠道，详情页如实显示
   * 「无自动检查来源」。语义见 {@link AgentUpdateSource}。
   */
  updateSource?: AgentUpdateSource;
  /**
   * 探测预算（毫秒）——`--version` 版本探测的超时预算（P5）。
   *
   * 为什么需要：默认 3 秒对「通过 node shim 冷启动的 CLI」太紧——实测
   * `pi --version` 冷启动 2992ms、热态 1974ms，卡在预算边缘，系统忙时
   * 必超时 → 名册误标「存在异常」。给慢冷启动的 Agent 单独放宽，不拖慢
   * 其它 14 家的探测。缺省 = 3000。
   */
  probeBudgetMs?: number;
  /**
   * ACP 通道的额外参数（P4 预备，接入架构收敛方案）。
   *
   * AcpAdapter 拉起 `descriptor.command` 后只传启动垫片的 prefixArgs；
   * 走 ACP 需要的旗标（如 gemini 的 `--acp`）从这里追加。缺省 = 无额外参数
   * （hermes 的 hermes-acp 不需要）。**AcpAdapter 已支持消费本字段**；
   * 切通道本身（kind: 'cli' → 'acp'）另需逐家验证四链路后才落。
   *
   * DSH（DeepSeek Harness）：桌面版 exe 自身当 node 解释器跑 profile 里的
   * ACP 入口，args 里用 `{exeDir}` 占位符引用已解析可执行文件所在目录
   * （安装目录用户自选，写死盘符必漏）。
   */
  acp?: {
    args?: string[];
    /**
     * 追加环境变量（在 `process.env` 与启动垫片 env 之后合并）。
     * DSH 需要 `ELECTRON_RUN_AS_NODE=1`：让桌面 exe 以 node 模式跑 cli.js，
     * 否则它会拉起 GUI 窗口而不是 stdio JSON-RPC。
     */
    env?: Record<string, string>;
    /**
     * 启动前从继承环境里剔除的变量。DSH 剔除 `NODE_OPTIONS`：
     * 实测继承的 Node 选项会干扰 exe-as-node 启动（探针 2026-11-24）。
     */
    deleteEnv?: string[];
  };
  /**
   * 登录代管（P2，接入架构收敛方案）：该 Agent **已核实**的登录命令。
   *
   * 三条纪律（写死）：
   *   1. **逐家实测溯源**——checkedAt/checkedFrom 必填，没核实的不写字段
   *      （没有按钮好过有假按钮）；
   *   2. 我们**永不解析、永不代存**凭据——只负责把厂商自己的登录命令拉起
   *      在可见终端里，用户自己完成；退出后自动 canary 复检；
   *   3. 命令**不经 shell**（与 cli.ts 同一安全边界），数组逐字传参。
   * SDK 类（workbuddy/claude/codex）已有 A222 显式登录流，不在此表。
   */
  login?: {
    command: string;
    args?: string[];
    /** 装完/登完之后用户该知道什么（如实一句话） */
    note?: string;
    /**
     * true = 登录流程必须交互式终端（TTY）。
     *
     * 这类命令在无 TTY 的管道版里不会打印任何提示，界面看起来像「点了没反应」。
     * PTY 起不来时 loginRunner 必须显式报错，不能静默降级成空白管道。
     */
    ptyRequired?: boolean;
    /** 输出信号驱动的非凭据自动导航；不填 = 纯手动 */
    autoInputs?: LoginAutoInputs;
    checkedAt: string;
    checkedFrom: string;
  };
  /**
   * 凭据检查：环境变量名。命中任一即认为已配置。
   * 用于在名册页直接显示「未登录」而不是等第一次调用才报错。
   */
  authEnvs?: string[];
  /** 凭据检查：相对 home 目录的凭据文件路径 */
  authFiles?: string[];
  /**
   * 凭据配置根目录可被环境变量覆盖（例如 Qoder 的 `QODER_CONFIG_DIR`，默认
   * `~/.qoder`）。与 `authFileBaseDir` 成对使用：`authFiles` 中以该目录开头
   * 的路径改为 `$<authFileBaseEnv>/<剩余部分>`；环境变量未设置/为空时仍按
   * home 解析。不声明则 `authFiles` 永远相对 home。
   */
  authFileBaseEnv?: string;
  /** 上述环境变量覆盖的默认配置根（相对 home，如 `.qoder`） */
  authFileBaseDir?: string;
  /**
   * 凭据判定优先级改为「本地登录凭据文件优先于环境变量」。
   * 默认 env-first；Qoder CN 官方口径相反（`/login` 本地凭据优先于 PAT），
   * 故单独声明。只影响文案里先报哪个来源与命中顺序。
   */
  authFileFirst?: boolean;
  /**
   * 额外搜索目录（支持 `%LOCALAPPDATA%` 这类模板）。
   * 用于装在 PATH 之外的工具，例如 Hermes 的 bin 目录。
   */
  extraPaths?: string[];
  /**
   * 引擎文件的候选路径（A105，支持 `%VAR%` / `~` 模板）。
   *
   * 与 `extraPaths` 的分工：`extraPaths` 是**目录**，靠命令名去匹配；
   * 这里是**文件**的完整路径，用于「知道引擎在哪、但不在 PATH 里」的 Agent
   * （ZCode 桌面版的引擎就是官方设计成不进 PATH 的）。探测时会把每个候选
   * 的所在目录并入搜索路径，再由 `bin` + `binExts` 命中。
   *
   * 路径里的 `{root}` 是占位符，会被 `shortcutNames` 反推出来的安装根替换
   * （安装目录由用户自选，写死任何盘符都会漏）。
   */
  engineCandidates?: string[];
  /**
   * 桌面快捷方式名（A105，Windows）。
   *
   * 安装目录由用户在安装时自选，没有任何环境变量记录它；而开始菜单 / 桌面
   * 的快捷方式一定指向真实路径。探测时解析它反推安装根，再拼上
   * `engineCandidates` 的相对部分 —— 不写死任何盘符。
   */
  shortcutNames?: string[];
  /**
   * 运行时必须能访问到的后端主机（不含协议，可带端口，默认 443）。
   *
   * 判定规则：**全部**主机都不可达时，才把该 Agent 标为 `unreachable`。
   * 之所以取「全不可达」而非「任一不可达」，是为了不产生误报 ——
   * 只要有一条路通，就说明网络层没被整体切断，不该替 Agent 下结论。
   *
   * 探测走的是与 CLI 子进程完全相同的链路（有代理就走代理），
   * 否则会出现「探测说通、真调用不通」的偏差。
   */
  backendHosts?: string[];
  /**
   * 该 Agent 可选的模型列表（CLI 类 Agent 用）。
   *
   * 为什么必须在定义表里显式声明：模型名是**各 Agent 私有的命名空间**。
   * opencode 认 `zai/glm-4.7` 这种 `provider/model` 形式，codex 认 `gpt-5.4`，
   * 而平台的默认模型（如 `claude-sonnet-4`）对它们全都无意义 ——
   * 注入过去只会让调用直接失败。有了这个白名单，后端就能把
   * 「用户选的模型是否属于这个 Agent」判断清楚。
   */
  models?: string[];
  /** 未显式选择模型时使用的模型（通常取 models[0] 中已验证可用的那个） */
  defaultModel?: string;
  /**
   * 模型选择权在谁手上。
   *
   * - `'agent'`（默认）：Agent 自己决定用哪个模型，客户端**不提供**选择器。
   *   这不是偷懒 —— hermes 这类 ACP Agent 虽然会在 `session/new` 里上报
   *   几百个模型，但实测它的 `session/set_model` 对任意 modelId
   *   （包括 `__nonsense_model__`）都返回 ok，既不校验也不生效。
   *   照上报列表做个下拉，就是给用户一个**假控件**：选完毫无变化，
   *   还会把无意义的 model 值写进会话记录，让人误以为切换成功过。
   * - `'client'`：确认过客户端调用 `session/set_model` 真能生效后才设。
   *   在此之前一律保持 `'agent'`。
   */
  modelSelection?: 'client' | 'agent';
  /**
   * 可在**应用内**填写的凭据规格（A30）。
   *
   * 为什么需要它：`authEnvs` 只认**进程环境变量**。打包成 Electron 之后，
   * 用户双击图标启动，进程环境里不会有 ARK_API_KEY / GEMINI_API_KEY ——
   * 于是名册上「豆包 / Gemini 未登录」成了一个用户**无法自己解开**的死结：
   * 界面上没有任何地方能填，只能去改系统环境变量再重启。
   *
   * 这里声明「这个 Agent 用哪个变量名收 Key」，设置页据此渲染输入框，
   * 保存后写进 `data/agent-credentials.json` 并注入 process.env ——
   * 探测与调用读的都是同一处，行为与「用户自己 export 过」完全一致。
   *
   * ⚠️ 只给**真正认这个变量**的 Agent 声明。不认的（如 codex 走 chatgpt
   * 登录态）声明了只会让用户填了个没用的 Key，然后仍显示未登录。
   */
  credential?: {
    /** 变量名候选（按优先级；第一个用于写入） */
    keyEnv: string[];
    /**
     * 可选的接入地址变量（部分 CLI/服务支持自定义网关）。
     * 例如 gemini CLI 读 `GOOGLE_GEMINI_BASE_URL`。
     */
    baseUrlEnv?: string;
    /** 填 Key 的指引（从哪申请） */
    hint?: string;
  };
  /**
   * 后端可达性检查可被某个环境变量覆盖（A30）。
   *
   * 场景：gemini 官方端点在本机被网络层阻断，但用户可以把它指向一个
   * 可达的 Gemini 兼容网关。此时**必须按网关的地址**判可达性，
   * 否则用户填了网关、状态还写着「不可达」，等于白填。
   */
  backendHostOverrideEnv?: string;
}

/**
 * 权限模式 → gemini 的 approval-mode。
 *
 * 四个取值全部来自 `gemini --help`（0.63.0 实测）：
 *   default   = prompt for approval（逐次询问审批）
 *   auto_edit = auto-approve edit tools
 *   yolo      = auto-approve all tools
 *   plan      = read-only mode（只读）
 *
 * ⚠️ 历史 bug：`default` 曾被映射成 `plan`（只读），理由是「-p 非交互模式下
 * 无法应答审批提示」。那是把两件事混为一谈 —— `plan` 在 gemini 里是**只读模式**，
 * 不是「询问失败时的降级」。结果是「工作场景（default）+ gemini」被静默降级成
 * 只读，用户以为让它改文件是产品 bug。现在按 gemini 自己的语义忠实映射：
 * default 就是 default；非交互子进程里询问不了时由 gemini 自己 fail-closed
 * （需要审批的不放行），那是 CLI 的行为，不是我们替它改的语义。
 */
export function geminiApproval(mode: PermissionMode | undefined): string {
  switch (mode) {
    case 'acceptEdits':
      return 'auto_edit';
    case 'bypassPermissions':
      return 'yolo';
    case 'plan':
      return 'plan'; // 只读
    case 'default':
    default:
      return 'default'; // gemini 自己的默认：需要审批的工具逐次询问
  }
}

/**
 * 权限模式 → qodercli 的 `--permission-mode`。
 *
 * 五个取值全部来自 `qodercli --help`（1.1.73 实测）：
 *   default / accept_edits / bypass_permissions / dont_ask / auto。
 *
 * ⚠️ 它**没有只读沙箱**（不像 codex 的 `-s read-only`、gemini 的 `plan`）。
 * `plan` 档退化为 `dont_ask`：不发起审批询问、需要授权的工具一律不放行，
 * 结果是「改不了文件」—— 行为上近似只读，但不是沙箱级保证。
 * 因此 `permissions.ts` 的矩阵里 **不把 plan 记为已强制**，UI 会如实提示缺口。
 */
function qoderPermission(mode: PermissionMode | undefined): string {
  switch (mode) {
    case 'acceptEdits':
      return 'accept_edits';
    case 'bypassPermissions':
      return 'bypass_permissions';
    case 'plan':
      return 'dont_ask';
    case 'default':
    default:
      return 'default';
  }
}

/**
 * Qoder CLI 的 argv（国际版与国内版共用一份）。
 *
 * 两个产品系列的 README 逐节同构（各 685 行，2026-10-22 核对），CLI 参数形态
 * 一致 —— 所以只写一份。复制成两份的后果是「哪天修了国际版忘了国内版」，
 * 而那种偏差在 CN 没有账号可测的前提下**永远不会被发现**。
 *
 * 参数形态来自 `qodercli --help`（1.1.73 首测；A163 时升到 1.1.78 复核，
 * 新增的续接 / 输出格式相关开关逐条实测，见函数内注释）：
 *   -p/--print 非交互输出；--permission-mode 四档；-m/--model 当前会话模型；
 *   -r/--resume <id> 续接；--output-format stream-json 结构化输出。
 * 注意 `-p` 是**开关**不是「-p 后跟提示词」，提示词是位置参数
 * （Usage: qodercli [options] [command] [query...]），放最后。
 */
/**
 * qodercli 的参数构造（qoder 与 qoder-cn 共用）。
 *
 * 做成**按 agentId 生成**的工厂而不是单函数：P2 要把 OPC 库里的 MCP 服务
 * 按目标 Agent 分别汇成 `mcp-<agentId>.json`（两者的配置文件、
 * 各自已有的服务名都不一样），硬编码一个 id 会把两个通道搞混。
 */
function makeQoderCliArgs(agentId: string) {
  return function qoderCliArgs(prompt: string, ctx: SendContext): string[] {
    // `--output-format stream-json` 不是为了「更好看」，而是**续接的前提**：
    // 纯文本模式拿不到 `session_id`，没有它下一轮就无从 `-r`。
    const args = ['-p', '--output-format', 'stream-json'];
    /* A163 续接。2026-11-01 本机 qodercli 1.1.78 实测三步：
     *   ① `-p --session-id <uuid> "记住 417"` → 建会话；
     *   ② `-p --session-id <同一个 uuid>` → 直接报
     *      "Session ID ... is already in use."（**不是**续接语义）；
     *   ③ `-p -r <uuid> "那个数字是多少"` → 答 `417`。
     * 所以续接只能用 `-r`，`--session-id` 只在「我们想自己指定首轮 id」时用。
     * 这里用 `-r`，首轮 id 由 qodercli 自己生成、我们从 init 事件里读。
     */
    if (ctx.resumeToken) args.push('-r', ctx.resumeToken);
    args.push('--permission-mode', qoderPermission(ctx.permissionMode));
    if (ctx.model) args.push('-m', ctx.model);
    // 思考强度（A62）：官方 IDE 的模型面板上有「思考强度：低/中/高/最大/超高」，
    // CLI 对应 `--reasoning-effort <level>`。**8 个合法值是从 CLI 的报错原文里
    // 拿到的**，不是猜的：
    //   "Invalid reasoning effort: bogus. Valid values are: auto, none, low,
    //    medium, high, xhigh, max, ultracode."
    if (ctx.reasoningEffort) args.push('--reasoning-effort', ctx.reasoningEffort);
    /* P2：把 OPC 库里从**别的** Agent 共享过来的 MCP 服务指给 qoder。
       零写入 —— 文件生成在 `data/extensions/mcp-<agentId>.json`，只经启动参数传入。
       没有可共享的条目时 `mcpArgsFor` 返回空数组，argv 与改动前完全一致。
       不加 `--strict-mcp-config`：那会忽略用户自己配的、还没导入 OPC 的 MCP。 */
    args.push(...mcpArgsFor(agentId));
    /* A176：知识库 kb.search。与扩展分发同机制（`--mcp-config`），
       但配置文件单独命名，避免两条线程互相覆盖；sessionId 由 CLI 子进程
       继承的环境变量注入，不落盘。 */
    if (!ctx.disableKbMcp) args.push(...kbMcpArgsFor(agentId));
    /* P5-D：OPC 共享技能。同样零写入 —— 聚合 plugin 壳 + 把镜像**拷贝**进
       `data/extensions/opc-skill-plugin/skills/`，经 `--plugin-dir` 传入。
       qoder-cli 会自动扫描 plugin 内的 skills/ 子目录。 */
    args.push(...skillArgsFor(agentId));
    /* B2：`qodercli --help` 原文有 `--append-system-prompt <text>`（国际版与
       CN 版逐字同构，CN 真 CLI 也实测到同一行）。人设/昵称走原生系统提示
       追加，不再只靠 prompt 前缀；必须在位置参数 prompt 之前。 */
    if (ctx.systemPrompt?.trim()) {
      args.push('--append-system-prompt', ctx.systemPrompt.trim());
    }
    args.push(prompt);
    return args;
  };
}

/**
 * qodercli 的 stream-json 行 → 统一事件。
 *
 * 事件形状与 Claude Code **同构**（实测 1.1.78：`system/init`、
 * `assistant.message.content[]` 带 text/thinking/tool_use、`result`），
 * 所以主体直接复用 `mapClaudeCodeLine`，只多剥一层钩子噪音。
 *
 * 为什么必须剥：qoder 每轮开头会吐 3~5 行 `system/hook_*`（SessionStart 的
 * skill 注入，单条 `additionalContext` 就有几 KB）。这些行喂给 Claude 映射器
 * 会返回 null，而 null 在适配器里等于「进 raw 旁路」—— 抽屉被钩子塞满，
 * 真正的错误反而挤不进去。返回**空数组**表示「认识这一行、且它没有可渲染
 * 内容」，比 null 更准确（适配器见到空数组既不产事件也不落 raw）。
 */
function mapQoderLine(obj: unknown): AgentEvent | AgentEvent[] | null {
  const o = obj as { type?: string; subtype?: unknown };
  if (o?.type === 'system' && typeof o.subtype === 'string' && o.subtype.startsWith('hook_')) {
    return [];
  }
  return mapClaudeCodeLine(obj);
}

/** `session_id` 只在 `system/init` 上出现一次，取它就是续接令牌 */
function qoderResumeToken(obj: unknown): string | null {
  // 先挡非对象：`JSON.parse('null')` 是合法的，一行 `null` 就能让
  // `o.type` 抛 TypeError，整轮 run 直接崩掉（不是「解析失败」而是「进程异常」）。
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as { type?: string; subtype?: string; session_id?: unknown };
  return o.type === 'system' && o.subtype === 'init' && typeof o.session_id === 'string'
    ? o.session_id
    : null;
}

/**
 * 权限模式 → claude 的 --permission-mode。
 *
 * 六个取值全部来自 `claude --help`（2.1.291 实测）：
 *   acceptEdits / auto / bypassPermissions / manual / dontAsk / plan。
 *
 * `default` 落 `manual`（逐次询问）—— 与 gemini default 同义：
 * 我们的 default 本来就是「需要审批的工具逐次询问」。非交互子进程里
 * 询问不了时表现为 fail-closed，不是静默换成别的行为。
 */
function claudeApproval(mode: PermissionMode | undefined): string {
  switch (mode) {
    case 'plan':
      return 'plan'; // 只读
    case 'acceptEdits':
      return 'acceptEdits';
    case 'bypassPermissions':
      return 'bypassPermissions';
    case 'default':
    default:
      return 'manual';
  }
}

/**
 * 场景类别 → claude 的工具名（喂给 `--allowedTools`）。
 *
 * 工具名逐个在 `claude.exe` 里 grep 到才算数（`grep -a -o '"Read"'` 等），
 * 不是凭印象编的 —— 编一个不存在的名字不会报错，只会让那条规则永远不命中。
 * 分类口径与 `server/agents/toolPolicy.ts` 的 TOOL_CATEGORY 一致
 * （Glob/Grep 归 file：都是本机文件操作）。
 *
 * `tools` 不在表里：它的语义是「不限制」，与 SDK 的 `includes('tools') → 放行`
 * 一致，见 claudeAllowedTools()。
 */
const CLAUDE_TOOL_NAMES: Record<Exclude<ScenarioTool, 'tools' | 'image'>, string[]> = {
  file: ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit'],
  shell: ['Bash'],
  search: ['WebSearch', 'WebFetch'],
};

/**
 * 场景白名单 → claude `--allowedTools` 名单；null 表示不限制。
 *
 * 两类边界（写进矩阵 limitation，不隐瞒）：
 *   - `['tools']` → null：语义本就是「全部放行」
 *   - 解析结果为空（`[]` 或仅 `['image']`）→ null：argv 无法表达
 *     「一个工具都不许」，那种场景的保证由 permissionMode=plan（只读）兜底
 */
function claudeAllowedTools(tools: readonly ScenarioTool[] | undefined): string[] | null {
  if (!tools || tools.includes('tools')) return null;
  const names = new Set<string>();
  for (const t of tools) {
    for (const n of CLAUDE_TOOL_NAMES[t as Exclude<ScenarioTool, 'tools' | 'image'>] ?? []) {
      names.add(n);
    }
  }
  return names.size > 0 ? [...names] : null;
}

// ============= A65：pi / Antigravity CLI / Kimi Code CLI 的行映射 =============

/**
 * pi（`@earendil-works/pi-coding-agent`）的 `--mode json` 事件流。
 *
 * 依据：包内官方文档 `docs/json.md`（Event Types / Output Format 逐字给出）
 * + `pi-ai` 的 `AssistantMessageEvent` 类型声明（`thinking_delta` / `text_delta`）。
 * 本机 0.82.1 实跑确认了「首行是 session 头」与「stdin 被 ignore 时才会退出」
 * 这两点（见下面 buildArgs 的注释）。
 *
 * 行形状（真实）：
 *   {"type":"session","version":3,"id":"uuid","timestamp":"...","cwd":"..."}
 *   {"type":"message_update","message":{...},"assistantMessageEvent":{"type":"text_delta","delta":"Hi"}}
 *   {"type":"tool_execution_start","toolCallId":"...","toolName":"bash","args":{...}}
 *   {"type":"tool_execution_end","toolCallId":"...","toolName":"bash","result":{...},"isError":false}
 *   {"type":"message_end","message":{"role":"assistant","usage":{...},"stopReason":"stop"}}
 */
export function mapPiLine(obj: unknown): AgentEvent | AgentEvent[] | null {
  const o = obj as any;
  if (!o || typeof o !== 'object') return null;

  switch (o.type) {
    case 'message_update': {
      const e = o.assistantMessageEvent ?? {};
      if (typeof e.delta !== 'string' || !e.delta) return null;
      if (e.type === 'text_delta') return { type: 'text', content: e.delta };
      if (e.type === 'thinking_delta') return { type: 'thinking', content: e.delta };
      // toolcall_delta 是「参数还在拼」的半截 JSON，渲染出来只会是噪声；
      // 完整的工具调用由 tool_execution_start 给，这里丢掉。
      return null;
    }
    case 'tool_execution_start':
      return {
        type: 'tool',
        id: String(o.toolCallId ?? ''),
        name: String(o.toolName ?? 'tool'),
        input: o.args,
      };
    case 'tool_execution_end':
      return {
        type: 'tool_result',
        toolId: String(o.toolCallId ?? ''),
        content:
          typeof o.result === 'string' ? o.result : JSON.stringify(o.result ?? ''),
        isError: !!o.isError,
      };
    case 'message_end': {
      // 只认 assistant 的用量；user / toolResult 消息没有计费意义
      const m = o.message ?? {};
      if (m.role !== 'assistant') return null;
      // ⚠️ pi 把**请求级失败**塞在 assistant 消息里，而不是 stderr、也不改退出码：
      //    {"role":"assistant","stopReason":"error","errorMessage":"402: ..."}
      //    实测（0.82.1，DeepSeek 余额不足）进程 exit 0、stderr 全空 ——
      //    不认这个字段，用户只会看到「没有产生任何输出」这种无信息量的兜底文案。
      if (m.stopReason === 'error' || m.stopReason === 'aborted') {
        return {
          type: 'error',
          message: String(m.errorMessage ?? 'Pi 本轮以错误状态结束'),
        };
      }
      const u = m.usage ?? {};
      const tokens = Number(u.input ?? 0) + Number(u.output ?? 0);
      const cost = typeof u.cost?.total === 'number' ? u.cost.total : undefined;
      // 全零的用量等于「没有数据」—— 发出去会让气泡上出现 $0 / 0 tokens（假数据）
      if (tokens <= 0 && !(typeof cost === 'number' && cost > 0)) return null;
      return { type: 'usage', tokens: tokens > 0 ? tokens : undefined, cost };
    }
    default:
      // agent_start / turn_start / turn_end / queue_update / compaction_* 等
      // 生命周期事件不产生可渲染内容
      return null;
  }
}

/**
 * Antigravity CLI（`agy`）的 `--output-format stream-json` 事件流。
 *
 * 依据：官方 headless 文档（antigravity.google/docs/cli/headless）逐字给出的
 * 三类事件与字段；本机 1.1.20 实测 `agy --help` 的 flag 集合与之一致。
 *
 * 行形状（真实）：
 *   {"event":"init","conversation_id":"...","init":{"cwd":"...","tools":[...],"permission_mode":"request-review"}}
 *   {"event":"step_update","step_update":{"step_index":3,"state":"DONE","step_type":"agent_response","text_delta":"...","usage":{...}}}
 *   {"event":"step_update","step_update":{"step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{...},"output":"..."}}}
 *   {"event":"result","result":{"status":"SUCCESS","response":"...","usage":{"total_tokens":11007}}}
 *
 * ⚠️ 两个必须记住的细节：
 *   1. 文本是 `text_delta` **增量**，ACTIVE 与 DONE 都会带（短回复只有 DONE 那一条）；
 *      所以要无条件拼接，不能只认某一种 state。
 *   2. `result.response` 是**整轮全文**。若已经拼过 delta 再发它，正文会重复一遍 ——
 *      因此只在「一个 delta 都没收到」时才用它兜底（有状态映射器负责判断）。
 */
function createAgyMapper(): (obj: unknown) => AgentEvent | AgentEvent[] | null {
  let sawText = false;
  return obj => {
    const o = obj as any;
    if (!o || typeof o !== 'object') return null;

    if (o.event === 'step_update') {
      const s = o.step_update ?? {};
      const events: AgentEvent[] = [];

      if (typeof s.text_delta === 'string' && s.text_delta) {
        sawText = true;
        events.push({ type: 'text', content: s.text_delta });
      }

      // 工具步骤在 DONE 时一次性给全（参数 + 输出），拆成「调用 + 结果」两个事件
      if (s.step_type === 'tool' && s.state === 'DONE') {
        const info = s.tool_info ?? {};
        const id = `agy-step-${String(s.step_index ?? '')}`;
        const failed = !!info.error;
        events.push({
          type: 'tool',
          id,
          name: String(info.name ?? s.tool_name ?? 'tool'),
          input: info.parameters,
        });
        events.push({
          type: 'tool_result',
          toolId: id,
          content: failed
            ? String(info.error?.message ?? info.error?.type ?? '工具执行失败')
            : typeof info.output === 'string'
              ? info.output
              : JSON.stringify(info.output ?? ''),
          isError: failed,
        });
      }

      return events.length ? events : null;
    }

    if (o.event === 'result') {
      const r = o.result ?? {};
      if (typeof r.status === 'string' && r.status !== 'SUCCESS') {
        return {
          type: 'error',
          message: String(r.error ?? `Antigravity 本轮状态 ${r.status}`),
        };
      }
      const events: AgentEvent[] = [];
      if (!sawText && typeof r.response === 'string' && r.response) {
        events.push({ type: 'text', content: r.response });
      }
      const tokens = Number(r.usage?.total_tokens ?? 0);
      if (tokens > 0) events.push({ type: 'usage', tokens });
      return events.length ? events : null;
    }

    // init 只用于取 conversation_id（见 extractResumeToken），不产生内容
    return null;
  };
}

/**
 * Kimi Code CLI（`kimi -p --output-format stream-json`）的行映射。
 *
 * 依据分两半，必须分清（不能把文档当成实测）：
 *   - **实测**：本机 2.3.0 跑 `kimi -p "..." --output-format stream-json`，
 *     首行就是 `{"role":"meta","type":"system.version","version":"2.3.0"}`；
 *     未登录时 stdout 只有这一行、stderr 报
 *     `No model configured. Run \`kimi\` and use /login to sign in`、退出码 1。
 *   - **文档**：官方 reference 只说「普通回复输出 Assistant 消息；调工具时先输出带
 *     `tool_calls` 的 Assistant 消息，再输出对应的 Tool 消息」，**没给字段级 schema**。
 *     社区实录（旧版 kimi-cli）的形状是 OpenAI 风格：
 *     `{"role":"assistant","content":"...","tool_calls":[{"id":"tc_1","function":{"name":"Shell","arguments":"{...}"}}]}`
 *     `{"role":"tool","tool_call_id":"tc_1","content":"..."}`
 *   所以这里按「role 优先、字段多路兜底」写：认不出就返回 null（静默跳过），
 *   绝不把整行当正文喷到气泡里。**拿到一次真实登录后的完整流之后应回来收紧。**
 *
 * ⚠️ 2026-12-10（B3）：kimicli 已改走 ACP（`kimi acp`），**没有任何定义再引用
 * 这个映射器** —— CLI 那条 `-p --output-format stream-json` 路径已经不在运行
 * 时使用。保留它只为一件事：老日志/老证据里出现 kimi CLI 行时还能对照。
 * 不要再往这里加能力；要改 kimi 的行为去 `acp` 那条。
 */
export function mapKimiLine(obj: unknown): AgentEvent | AgentEvent[] | null {
  const o = obj as any;
  if (!o || typeof o !== 'object') return null;

  const role = typeof o.role === 'string' ? o.role : typeof o.type === 'string' ? o.type : '';

  // meta：system.version / 会话开始之类，只用于取 session id
  if (role === 'meta' || role === 'system') return null;

  if (role === 'assistant') {
    const events: AgentEvent[] = [];
    if (typeof o.content === 'string' && o.content) {
      events.push({ type: 'text', content: o.content });
    }
    const calls = o.tool_calls ?? o.toolCalls;
    if (Array.isArray(calls)) {
      for (const c of calls) {
        const fn = c?.function ?? {};
        let input: unknown = fn.arguments ?? c?.arguments;
        // arguments 是 JSON 字符串（OpenAI 方言）；解析失败就原样给，便于排查
        if (typeof input === 'string') {
          try {
            input = JSON.parse(input);
          } catch {
            /* 保留字符串 */
          }
        }
        events.push({
          type: 'tool',
          id: String(c?.id ?? ''),
          name: String(fn.name ?? c?.name ?? 'tool'),
          input,
        });
      }
    }
    return events.length ? events : null;
  }

  if (role === 'tool') {
    const content = o.content;
    return {
      type: 'tool_result',
      toolId: String(o.tool_call_id ?? o.toolCallId ?? ''),
      content:
        typeof content === 'string' ? content : JSON.stringify(content ?? ''),
      isError: !!o.is_error || o.status === 'error',
    };
  }

  return null;
}

/** pi 的 `--thinking` 取值（`pi --help` 实测：off,minimal,low,medium,high,xhigh,max） */
const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * agy 的 `--effort` 取值。2026-12-10 本机 1.1.20 `agy --help` 原文：
 *   `--effort  Reasoning effort for the current CLI session (low|medium|high|xhigh|max)`
 * 旧版只写三档（low|medium|high）是照早期文档抄的，会把 xhigh / max 静默吞掉
 * —— 用户选了「极高」结果跑的是默认档，比报错更糟。B3 按 help 原文补齐五档。
 * 注意这里**没有** minimal / off：模型目录若给了这两档，白名单过滤后不传，
 * 由 agy 用自己的默认，不谎称已生效。
 */
const AGY_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

// ============= 定义表 =============

/**
 * Codex 系（`codex exec --json`）的 JSONL 行映射。
 *
 * 抽成独立函数是为了给 Trae 复用（A74）：traecli 的命令面与 codex 同构
 * （exec / --json / --sandbox / --ask-for-approval / -c key=value / resume / apply），
 * 事件结构按同族处理。`errorLabel` 只影响报错文案里的产品名。
 */
export function createCodexLineageMapper(errorLabel: string): (obj: unknown) => AgentEvent | AgentEvent[] | null {
  const textSent = new Map<string, number>();
  const outSent = new Map<string, number>();
  let auto = 0;

  const deltaOf = (sent: Map<string, number>, id: string, full: string): string => {
    const prev = sent.get(id) ?? 0;
    if (full.length <= prev) return '';
    sent.set(id, full.length);
    return full.slice(prev);
  };

  return (obj) => {
    const o = obj as any;
    if (!o || typeof o !== 'object') return null;

    if (o.type === 'error') {
      return { type: 'error', message: String(o.message ?? `${errorLabel} 错误`) };
    }
    if (o.type === 'turn.failed') {
      return { type: 'error', message: String(o.error?.message ?? `${errorLabel} 执行失败`) };
    }
    if (o.type === 'turn.completed') {
      const u = o.usage ?? {};
      const tokens =
        Number(u.input_tokens ?? 0) + Number(u.output_tokens ?? 0);
      return tokens > 0 ? { type: 'usage', tokens } : null;
    }
    if (
      o.type !== 'item.started' &&
      o.type !== 'item.updated' &&
      o.type !== 'item.completed'
    ) {
      return null;
    }

    const item = o.item ?? {};
    const id = String(item.id ?? `${item.type ?? 'item'}-${auto++}`);
    const done = o.type === 'item.completed';
    const started = o.type === 'item.started';

    switch (item.type) {
      case 'agent_message': {
        const d = deltaOf(textSent, id, String(item.text ?? ''));
        return d ? { type: 'text', content: d } : null;
      }
      case 'reasoning': {
        const d = deltaOf(textSent, id, String(item.text ?? item.summary ?? ''));
        // codex 只给 reasoning summary，从不给原始思维链 —— 描述符里写的就是
        // `thinking_summary`。这里如实标注，UI 才会换文案，而不是把摘要
        // 冒充成「完整推理过程」。
        return d ? { type: 'thinking', content: d, format: 'summary' } : null;
      }
      case 'command_execution': {
        if (started) {
          return {
            type: 'tool',
            id,
            name: 'Bash',
            input: { command: String(item.command ?? '') },
          };
        }
        const out = String(item.aggregated_output ?? '');
        if (!done) {
          const d = deltaOf(outSent, id, out);
          return d ? { type: 'tool_output', toolId: id, content: d } : null;
        }
        return {
          type: 'tool_result',
          toolId: id,
          content: out,
          isError: Number(item.exit_code ?? 0) !== 0,
        };
      }
      case 'file_change': {
        if (started) {
          return { type: 'tool', id, name: 'Edit', input: { changes: item.changes } };
        }
        if (!done) return null;
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const summary = changes
          .map((c: any) => `${c.kind ?? 'update'} ${c.path ?? ''}`)
          .join('\n');
        const events: AgentEvent[] = [{
          type: 'tool_result',
          toolId: id,
          content: summary || '文件已修改',
          isError: item.status === 'failed',
        }];
        if (item.status !== 'failed') {
          const safeChanges = changes
            .filter((c: any) => c && typeof c.path === 'string')
            .map((c: any) => ({ path: c.path, kind: String(c.kind ?? 'update') }));
          if (safeChanges.length > 0) {
            events.push({
              type: 'artifact',
              id: `codex-changes-${id}`,
              name: `文件变更（${safeChanges.length}）`,
              mediaType: 'application/vnd.opc.file-changes+json',
              data: safeChanges,
              description: 'Agent 原生 file_change 事件中的变更清单',
            });
          }
        }
        return events;
      }
      case 'mcp_tool_call': {
        const name = String(item.tool ?? item.name ?? 'MCP');
        if (started) {
          return { type: 'tool', id, name, input: item.arguments };
        }
        if (!done) return null;
        const content =
          typeof item.result === 'string' ? item.result : JSON.stringify(item.result ?? '');
        return {
          type: 'tool_result',
          toolId: id,
          content,
          isError: item.status === 'failed',
        };
      }
      case 'web_search': {
        if (started) {
          return {
            type: 'tool',
            id,
            name: 'WebSearch',
            input: { query: String(item.query ?? '') },
          };
        }
        if (!done) return null;
        return {
          type: 'tool_result',
          toolId: id,
          content: String(item.query ?? '搜索完成'),
        };
      }
      default:
        return null;
    }
  };
}

/**
 * OpenCode 系 NDJSON 行映射器（2026-12-13 从 opencode 条目的内联实现抽出）。
 *
 * 为什么抽成具名导出：DevEco Code（`@deveco/deveco-code`）基于开源 OpenCode
 * 扩展，`deveco run --format json` 的事件与字段逐字同构 —— 实测（2026-12-13）
 * 只有 `step_start` / `text` / `step_finish` 三种，`text` 读 `o.part.text`、
 * `step_finish` 读 `o.part.tokens.{input,output,reasoning}` 与 `o.part.cost`、
 * 每行都带 `sessionID`。两份实现会各自漂移，所以只留一份。
 *
 * **不变量**：抽出来时逻辑一个字没改（`verify-agent-line-mappers` 与
 * `verify:deveco-integration` 的 [2] 段同时钉它）。
 *
 * ⚠️ 是否发 reasoning 事件**按模型而定**，不能一刀切写死：
 *   · 2026-12-13 实测加 `--thinking` 后某模型仍是 `reasoning:0`、无 reasoning 行；
 *   · 2026-12-15 真跑 `deveco/GLM-5.3` 实测会发 reasoning 事件（3 个 thinking 块）。
 * 所以 deveco 的 `eventCapabilities` 已包含 `thinking`（能力上限口径：至少默认
 * 模型能给），本 mapper 的 `case 'reasoning'` 是实际会走到的路径。
 */
export function createOpenCodeMapper() {
  return (obj: unknown): AgentEvent | AgentEvent[] | null => {
    const o = obj as any;
    if (!o || typeof o !== 'object') return null;

    switch (o.type) {
      case 'text': {
        const t = o.part?.text;
        return typeof t === 'string' && t ? { type: 'text', content: t } : null;
      }
      case 'reasoning': {
        const t = o.part?.text ?? o.part?.reasoning;
        return typeof t === 'string' && t ? { type: 'thinking', content: t } : null;
      }
      case 'tool_use': {
        const p = o.part ?? {};
        const state = p.state ?? {};
        const id = String(p.id ?? p.callID ?? '');
        const events: AgentEvent[] = [
          {
            type: 'tool',
            id,
            name: String(p.tool ?? 'tool'),
            input: state.input,
          },
        ];
        if (state.status === 'completed' || state.status === 'error') {
          events.push({
            type: 'tool_result',
            toolId: id,
            content: String(state.output ?? ''),
            isError: state.status === 'error',
          });
        }
        return events;
      }
      case 'step_finish': {
        // 每一步都会报一次用量，但整轮没结束 —— 交给 CLI 适配器攒着，
        // 由最终的 done 一并带上（不能在这里发 done，否则一轮会被切成多轮）
        const p = o.part ?? {};
        const tk = p.tokens ?? {};
        const tokens =
          Number(tk.input ?? 0) + Number(tk.output ?? 0) + Number(tk.reasoning ?? 0);
        const cost = typeof p.cost === 'number' ? p.cost : undefined;
        return tokens > 0 || cost != null
          ? { type: 'usage', tokens: tokens || undefined, cost }
          : null;
      }
      case 'error': {
        const errObj = o.error;
        const msg =
          errObj?.message ??
          errObj?.data?.message ??
          o.message ??
          errObj?.name ??
          (typeof errObj === 'string' && errObj ? errObj : errObj ? JSON.stringify(errObj) : null) ??
          'CLI 执行出错';
        return {
          type: 'error',
          message: String(msg),
        };
      }
      default:
        return null;
    }
  };
}

const RAW_DEFS: AgentDefinition[] = [
  // ---------- 首批就绪 ----------
  {
    descriptor: {
      id: 'workbuddy',
      name: 'WorkBuddy',
      vendor: 'Tencent',
      kind: 'sdk',
      // 下面这三项（environment / endpoint / configDir）**只是内置兜底快照**：
      // 抄自 2026-10 的 `~/.workbuddy/cache/acc-product-config-v3.json`
      //   productName="WorkBuddy" / endpoint=https://www.workbuddy.cn /
      //   networkEnvironment="internal" / dataFolderName=".workbuddy"。
      // A211 起不再当常量用：官方把国内版/国际版安装程序合并后，活跃数据根会
      // 在 `.workbuddy` 与 `.workbuddy-ai` 之间切换，运行时由
      // `wbProductProfile.applyWorkbuddyProfile()` 读官方自己的声明覆盖这三项，
      // 本表退化为「一个客户端都没装」时的兜底 + 漂移告警的对照基准。
      //
      // 为什么**不**拆成 qoder / qoder-cn 那样的两条：两个版本共用同一个 SDK
      // 与同一份 CLI，只是配置根/endpoint 不同；一个子进程同时只能持一份凭据。
      // 拆两条会出现「两个都显示在线、点开一个必然 401」的幽灵条目。
      // 所以是「一个 Agent + 多个运行时 profile」，在设置里固定或一键切换。
      family: 'tencent-workbuddy',
      familyName: 'WorkBuddy',
      surface: 'sdk',
      region: 'cn',
      regionName: '国内版',
      authScope: 'tencent-cloud-cn',
      authScopeName: '腾讯云账号',
      capabilities: ['chat', 'code', 'write', 'tools', 'search', 'image'],
      eventCapabilities: ['thinking', 'tool', 'usage', 'cost', 'permission'],
      description: '全能型主控 Agent，可读写文件、执行命令、联网检索，适合担任群聊的调度中枢',
      icon: 'workbuddy',
      color: '#0EC8A9',
      installHint: '点「去登录」在应用内完成一次授权（登录态独立保存，不影响桌面端）；也可在下方凭据配置填 CODEBUDDY_API_KEY',
    },
    /**
     * A155：真正接到 WorkBuddy 国内产品上。
     *
     * 三项都来自 `~/.workbuddy/cache/acc-product-config-v3.json`（官方自己写的
     * 规则），不是我们猜的：`networkEnvironment` → environment、`endpoint` →
     * endpoint、`dataFolderName` → 配置根。
     *
     * 少任何一项的后果都在本机实测过：
     *   - 只改 environment/endpoint、不指配置根 → initialize 超时（174s）；
     *   - 不改 environment/endpoint（保持 external）→ 能用，但跑的是 CodeBuddy
     *     国际站，模型清单与 WorkBuddy 桌面端对不上。
     */
    sdk: {
      /**
       * P5 补口（2026-12-09 真机验收发现）：这一项**必须**写。
       *
       * `engine/port-factory.ts` 选端口的判据是 `def.sdk?.provider === 'tencent'`，
       * 缺这一项时 `createPort()` 返回 null → 整条 WorkBuddy 通道静默落回 v1
       * （20s 断线宽限、首字护栏、runHub MAX_AGE 全都还在生效），
       * 而日志里只会看到「走新执行层 cli/acp」，不会报任何错。
       * 真机证据：刷新后 `[Chat] 重连窗口结束，中止 workbuddy`，v2 run 表里没有
       * workbuddy 的行。别删。
       */
      provider: 'tencent',
      environment: 'internal',
      endpoint: 'https://www.workbuddy.cn',
      configDir: '~/.workbuddy',
    },
    /**
     * A178：让「获取」区的「可填 API Key」有真实入口。
     *
     * 之前这条没有 `credential`，于是两处文案互相打脸：
     * 获取区说「也支持填 API Key」，详情页的凭据配置却说「该 Agent 不支持」。
     * SDK 探测本身已经认 `CODEBUDDY_API_KEY`（见 sdk.ts 的 envOk），
     * 这里只是把它接到统一的凭据存储与注入链路（data/agent-credentials.json）。
     * 桌面端登录态仍是首选路径，Key 是第二条路。
     */
    credential: {
      keyEnv: ['CODEBUDDY_API_KEY'],
      hint: '应用内登录态独立保存（不与桌面端共用）；也可填腾讯云 API Key（写入 CODEBUDDY_API_KEY）',
    },
  },
  {
    descriptor: {
      id: 'codex',
      name: 'Codex',
      vendor: 'OpenAI',
      kind: 'sdk',
      // OpenAI 只有一套全球产品，没有「国内版」；region 记 intl 表示「面向海外市场，
      // 国内网络不可直连」（本机实测后端 chatgpt.com 被代理 502）。
      family: 'openai-codex',
      familyName: 'Codex',
      surface: 'cli',
      region: 'intl',
      regionName: '国际站',
      authScope: 'openai',
      authScopeName: 'OpenAI 账号',
      capabilities: ['chat', 'code', 'tools'],
      // codex 的 reasoning 只有摘要，没有原始思维链 —— 必须如实标注，
      // 否则 UI 会把它当「完整思考过程」展示
      eventCapabilities: ['thinking_summary', 'tool', 'tool_output', 'usage'],
      description: 'OpenAI 官方编码 Agent，擅长代码生成、重构与仓库级修改',
      icon: 'codex',
      color: '#1F1F1F',
      command: 'codex',
      // A157：改走 SDK 后 CLI 由平台包自带，全局安装不再是前置条件
      installHint: 'SDK 自带 codex 可执行文件，无需全局安装；运行 codex login 或设置 OPENAI_API_KEY',
    },
    /**
     * A156：改走官方 `@openai/codex-sdk`（SDK 自带平台二进制，不依赖 PATH）。
     *
     * CLI 规格保留：`codex debug models` 的模型目录枚举与能力标定仍按 CLI
     * 写，删掉会让模型菜单与 `verify:a127` 一起失去依据。
     */
    sdk: { provider: 'codex' },
    // 版本更新检查（2026-11-29）：vendor 跟随型。实际引擎是按需下载的
    // codex.exe 平台包（0.166.0-win32-x64 钉在 vendorComponents），升级随 OPC
    // 发版走；对照 npm @openai/codex 的官方 latest，只回答「内置组件是否落后」。
    updateSource: { kind: 'vendor', npmPkg: '@openai/codex' },
    cli: {
      bin: 'codex',
      // 模型清单：`codex debug models`（help 原文 "Render the raw model catalog as JSON"）。
      // 它藏在 debug 子命令下，`codex --help` 里看不到 —— 由
      // `modelCatalog.ts` 的 CATALOG_SOURCES 接进模型菜单（A58）。
      buildArgs: (prompt, ctx) => {
        // A106：会话续接走官方子命令 `codex exec resume <SESSION_ID> <PROMPT>`
        // （`codex exec resume --help` 本机实测：位置参数 SESSION_ID 在前、
        // PROMPT 在后，选项在前）。续接时**不能**传 `-s/--sandbox` ——
        // resume 子命令的选项表里没有它（只有 -c/-m/--json/--skip-git-repo-check
        // 等），续接的会话沿用第一次创建时的沙箱配置。于是「同一会话中途
        // 切场景」在 codex 上改不了沙箱强度，这一点不假装支持
        // （permissions.ts 的 limitation 里已有 plan 强制的边界说明）。
        if (ctx.resumeToken) {
          const resumeArgs = ['exec', 'resume', '--skip-git-repo-check', '--json'];
          if (ctx.model) resumeArgs.push('-m', ctx.model);
          if (ctx.reasoningEffort) {
            resumeArgs.push('-c', `model_reasoning_effort=${ctx.reasoningEffort}`);
          }
          resumeArgs.push(ctx.resumeToken, prompt);
          return resumeArgs;
        }
        // `--json`：输出 JSONL 事件流（thread/turn/item）。不加就退化成纯文本，
        // 工具与思考永远进不了 UI —— 这是 codex 之前「只有一坨文字」的根因。
        const args = ['exec', '--skip-git-repo-check', '--json'];
        if (ctx.model) args.push('-m', ctx.model);
        // P4-5：权限模式必须落到 codex 的沙箱策略上。
        // 之前这里完全忽略 permissionMode —— 于是「问答」场景（plan = 只读）配 codex 时，
        // codex 仍以默认沙箱运行、照样能改文件，「只读」是个空承诺。
        // `-s/--sandbox` 的三个取值由 `codex exec --help` 实测确认。
        const sandbox = codexSandboxFor(ctx.permissionMode);
        if (sandbox) args.push('-s', sandbox);
        // 推理强度：codex 不认 `--reasoning-effort` 这类专用参数，它统一走
        // `-c <key>=<value>` 覆盖 config.toml 的任意键。这个键名来自本机
        // `~/.codex/config.toml` 第 2 行 `model_reasoning_effort = "low"`
        // —— 是用户自己配置里就有的官方字段，不是我们发明的。
        if (ctx.reasoningEffort) {
          args.push('-c', `model_reasoning_effort=${ctx.reasoningEffort}`);
        }
        args.push(prompt);
        return args;
      },
      parse: 'jsonl',
      extractResumeToken: (obj) => {
        const o = obj as { type?: string; thread_id?: unknown };
        return o.type === 'thread.started' && typeof o.thread_id === 'string' ? o.thread_id : null;
      },
      /**
       * 行结构（2026-10-19 本机 `codex exec --json` 实测）：
       *   {"type":"thread.started","thread_id":"..."}
       *   {"type":"turn.started"}
       *   {"type":"item.started|item.updated|item.completed","item":{...}}
       *   {"type":"turn.completed","usage":{...}}
       *   {"type":"error","message":"..."}
       *
       * 注意 item 里的文本是**累积值**而不是增量，所以要用 createMapper
       * 记住每个 item 上次发到第几个字符，否则整段会被重复追加。
       */
      createMapper: () => createCodexLineageMapper('Codex'),
      // 实测：codex 在连不上 chatgpt.com 时会无限重连，必须主动判死
      fatalStderrPattern: /waiting for network/i,
    },
    // 实测：codex 唯一的后端 chatgpt.com 被代理以 502 拒绝（CONNECT tunnel
    // failed），而 0.161.0 又移除了 wire_api="chat"，无法改指向任何
    // OpenAI 兼容端点 —— 于是凭据有效却一次都调不通，必须如实上报。
    backendHosts: ['chatgpt.com', 'api.openai.com'],
    // 本机实测：~/.codex/auth.json 内含 auth_mode / tokens / last_refresh
    authEnvs: ['OPENAI_API_KEY'],
    authFiles: ['.codex/auth.json'],
  },
  {
    descriptor: {
      id: 'opencode',
      name: 'OpenCode',
      vendor: 'SST',
      kind: 'cli',
      // 没有自有账号体系：模型全部来自 `zai/*`、`zhipuai/*` 这类 provider 命名空间，
      // 额度算在各家 provider 头上。所以 region 记 any（跟随 provider），
      // 而不是硬塞一个 cn/intl —— 塞了就是编。
      family: 'opencode',
      familyName: 'OpenCode',
      surface: 'cli',
      region: 'any',
      regionName: '跟随模型 provider',
      authScope: 'none',
      authScopeName: '无自有账号',
      capabilities: ['chat', 'code', 'tools'],
      description: '开源终端编码 Agent，支持多模型provider，适合本地仓库内作业',
      eventCapabilities: ['thinking', 'tool', 'usage', 'cost'],
      icon: 'opencode',
      color: '#085041',
      command: 'opencode',
      installHint: 'npm i -g opencode-ai，并配置至少一个 provider 的 API Key',
    },
    // 版本更新检查（2026-11-29）：官方 1.x / 2.x 双包并行（同一作者），按已装
    // 主版本选线；主版本倒挂另有 line-mismatch 兜底（versionCheck.verdictFor）。
    updateSource: {
      kind: 'npm',
      pkg: 'opencode-ai',
      alt: { minMajor: 2, pkg: '@opencode/cli' },
    },
    // A158：**不接** `@opencode-ai/sdk`（1.19.5 与已装 opencode 2.0.25 不兼容：
    // 启动横幅不同导致 createOpencodeServer 永远超时；API 挂在 /api/* 且要
    // Basic Auth；/session/{id}/message 404、prompt 的 body 结构不匹配；
    // provider 清单返回空）。继续走 CLI 通道，直到官方发布与 2.x 匹配的 SDK。
        login: {
      // 2026-11-14 本机实测：`opencode auth login --help`（opencode 1.19.5）
      command: 'opencode',
      args: ['auth', 'login'],
      checkedAt: '2026-11-14',
      checkedFrom: '本机 opencode auth login --help（opencode 1.19.5）',
    },
cli: {
      bin: 'opencode',
      buildArgs: (prompt, ctx) => {
        // `--format json`：NDJSON 事件流（text / reasoning / tool_use / step_finish）。
        // 实测（2026-10-19）：工具事件在**完成时**一次性给出，
        // part.state 里带 input / output / status，所以一行要拆成「工具 + 结果」两个事件。
        //
        // A106：`--session, -s <id>` 续接（`opencode run --help` 实测：
        // "Session ID to continue, or to create if it does not exist"）。
        // extractResumeToken 从任意行取 sessionID，与 --session 同一个 ID
        // 空间（opencode 的 JSON 流每行都带会话的 sessionID）。
        //
        // `--thinking`：**必须显式加**，否则一条 reasoning 事件都不会发。
        // 它是默认关的开关（`opencode run --help`：`--thinking  Show thinking
        // blocks`），没有传的话映射器里那条 `case 'reasoning'` 永远收不到
        // 事件 —— 这正是「descriptor 声明了 eventCapabilities: ['thinking']、
        // 前端却有思考面板」的根因：清单在撒谎。
        // 它是纯布尔开关，不带取值；`opencode` 没有 reasoning-effort 参数，
        // 所以 `ctx.reasoningEffort` 在这里没有落点。若某个模型本身不支持
        // 思考，CLI 不会报错，只是不发事件 —— 前端据此什么都不渲染。
        const args = ['run', '--format', 'json', '--thinking'];
        if (ctx.resumeToken) args.push('--session', ctx.resumeToken);
        if (ctx.model) args.push('-m', ctx.model);
        /* B2：`opencode run --help` 原文 `--variant  model variant
           (provider-specific reasoning effort, e.g., high, max, minimal)`。
           这就是 reasoningEffort 的原生落点；不要动上面的 `--thinking`
           —— 它是 boolean（显示思考块），不是档位。 */
        if (ctx.reasoningEffort) args.push('--variant', ctx.reasoningEffort);
        args.push(prompt);
        return args;
      },
      parse: 'jsonl',
      // 真因（429 / quota / 模型不存在）由常驻 serve 进程写在这里，
      // `run` 子进程退出时 stderr 为空（A206 实测）
      logDir: '~/.local/share/opencode/log/',
      extractResumeToken: (obj) => {
        const o = obj as { sessionID?: unknown };
        return typeof o.sessionID === 'string' ? o.sessionID : null;
      },
      // 2026-12-13：抽成具名导出，deveco 复用同一份（见 createOpenCodeMapper 的注释）。
      createMapper: createOpenCodeMapper,
    },
    // 本机实测：~/.local/share/opencode 下只有 opencode.db，无 auth.json。
    //
    // 但它并不需要 auth.json —— `opencode auth list` 显示它直接从**环境变量**
    // 读取各 provider 的凭据（DeepSeek / GitHub Copilot / Z.AI / Zhipu /
    // SenseNova 均已就绪）。只认 OPENCODE_API_KEY 会造成「明明能用却报未登录」
    // 的假阴性，所以这里列全它实际会消费的变量名。
    authEnvs: [
      'OPENCODE_API_KEY',
      'DEEPSEEK_API_KEY',
      'ZHIPU_API_KEY',
      'GLM_API_KEY',
      'GITHUB_TOKEN',
      'COPILOT_GITHUB_TOKEN',
      'SENSENOVA_API_KEY',
      'OPENROUTER_API_KEY',
      'GROQ_API_KEY',
      'MISTRAL_API_KEY',
      'DASHSCOPE_API_KEY',
      'KIMI_API_KEY',
      'MOONSHOT_API_KEY',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
    ],
    authFiles: ['.local/share/opencode/auth.json'],
    // 逐个真实调用验证过能返回文本的模型（`opencode run -m <id>`）。
    // 只列验证过的：列一个跑不通的，等于把失败甩给用户。
    models: [
      'zai/glm-4.7',
      'zhipuai/glm-4.7',
      'sensenova/glm-5.2',
      'opencode/deepseek-v4.1-flash-free',
    ],
    defaultModel: 'zai/glm-4.7',
  },
  {
    descriptor: {
      id: 'deveco',
      name: 'DevEco Code',
      vendor: 'Huawei',
      // 走 CLI 通道：`deveco run --format json` 的 NDJSON 与 opencode 逐字同构
      // （2026-12-13 本机 0.3.1-stable 实测），所以复用 createOpenCodeMapper()。
      // 不接 `deveco acp`（虽然可用）：CLI 已实测同构，改动更小；ACP 留作备选。
      kind: 'cli',
      // family 独立（2026-12-13 用户拍板）：它虽然基于 OpenCode 扩展，但**能力不同**
      // ——模型清单与账号体系（华为账号）都是自己的。
      // 并进 opencode 族会让「同族 = 同账号」这条分组语义说谎。
      // （reasoning 事件不是区分点：2026-12-15 实测 deveco/GLM-5.3 会发 thinking 块。）
      family: 'deveco',
      familyName: 'DevEco Code',
      surface: 'cli',
      region: 'cn',
      regionName: '中国区',
      // 机器键按 2026-12-13 契约写 'account'（账号制接入）；对外的官方叫法是「华为账号」。
      // 单条目族，不参与「同族必须互不相同」的唯一性约束。
      authScope: 'account',
      authScopeName: '华为账号',
      // 实测有 text 事件；`deveco` 自带工具集（build_project / hdc_log / verify_ui 等），
      // 工具事件与 opencode 同形（tool_use + part.state）。
      capabilities: ['chat', 'code', 'tools'],
      description: '华为鸿蒙 AI 编程智能体，基于 OpenCode，内置 GLM/DeepSeek 免费模型',
      // 事件能力按**能力上限**标（与 opencode 同协议、同 mapper）：
      //   · thinking：2026-12-15 真跑 `deveco/GLM-5.3` 实测发 reasoning 事件
      //     （3 个 thinking 块）；2026-12-13 另一模型不发，按模型而定，但至少
      //     默认模型能给，不能声明成「永远没有」。
      //   · tool：实测有 tool_use 事件（只有 completed，patch+close 同毫秒、
      //     无 running 态），mapper 能映射成 tool + tool_result。
      //   · usage/cost：step_finish 的 tokens 与 cost（免费通道也有 cost=0）。
      eventCapabilities: ['thinking', 'tool', 'usage', 'cost'],
      icon: 'deveco',
      // 官方 PNG 图标（华为官网资源 + 官方文档内嵌同一枚标志）的像素主色：
      // 最饱和簇为 #C150FF / #9460FF / #70BEFF，取中间紫作强调色。
      color: '#9460FF',
      command: 'deveco',
      installHint: 'npm i -g @deveco/deveco-code，并运行 deveco auth login 登录华为账号',
    },
    // P5 预算：单独跑 `--version` 1.9–2.4s，但 16 家并行探测 + npm .cmd
    // → node → JS 启动器三层冷启动时，打包态实测撞破默认 3s 预算被误标
    // 「未知」。同 pi 的先例放宽到 15s，只影响这一条，不拖慢其它 Agent。
    probeBudgetMs: 15000,
    updateSource: {
      kind: 'npm',
      pkg: '@deveco/deveco-code',
    },
    login: {
      // 2026-12-13 本机实测：`deveco auth login` 存在（README「登录与登出」同款命令），
      // 登录态落在 ~/.config/deveco/token.enc 与 ~/.local/share/deveco/auth.json。
      command: 'deveco',
      args: ['auth', 'login'],
      checkedAt: '2026-12-13',
      checkedFrom: '本机 deveco auth list 显示 deveco oauth 1 credentials；README 登录段实读',
    },
    cli: {
      bin: 'deveco',
      buildArgs: (prompt, ctx) => {
        // `deveco run --help`（0.3.1-stable 实测）与 `opencode run --help` 逐字一致：
        // --format default|json / --thinking / -m|--model / -s|--session /
        // -c|--continue / --dir / --variant 全在，所以这里与 opencode 同构。
        //
        // `--thinking` 保留：它只是「显示思考块」的布尔开关。2026-12-13 实测某模型
        // 不发 reasoning（reasoning:0），但 2026-12-15 真跑 `deveco/GLM-5.3` 实测
        // 会发 thinking 块 —— 是否出思考块按模型而定，开关始终传着。
        const args = ['run', '--format', 'json', '--thinking'];
        if (ctx.resumeToken) args.push('--session', ctx.resumeToken);
        if (ctx.model) args.push('-m', ctx.model);
        // `--variant` 与 opencode 同义（provider 侧思考档位），是 reasoningEffort 的原生落点。
        if (ctx.reasoningEffort) args.push('--variant', ctx.reasoningEffort);
        args.push(prompt);
        return args;
      },
      parse: 'jsonl',
      // 实测该目录存在（与 opencode 的 ~/.local/share/opencode/log/ 同构）。
      logDir: '~/.local/share/deveco/log/',
      // 实测每一行 JSON 都带会话的 sessionID，与 `--session` 同一个 ID 空间。
      extractResumeToken: (obj) => {
        const o = obj as { sessionID?: unknown };
        return typeof o.sessionID === 'string' ? o.sessionID : null;
      },
      // 复用 opencode 的映射器：抽出具名导出后只留一份实现，避免两边各自漂移。
      createMapper: createOpenCodeMapper,
    },
    // 2026-12-13 本机实测这两个文件都在位（`deveco auth list` 显示已登录）。
    // 不列环境变量：DevEco Code 的免费模型通道只认华为账号 OAuth，不走 API Key。
    authFiles: ['.config/deveco/token.enc', '.local/share/deveco/auth.json'],
    // `deveco models` 实测只返回这两条（免费通道）。只列验证过的：
    // 列一个跑不通的，等于把失败甩给用户。
    models: ['deveco/GLM-5.3', 'deveco/DeepSeek-V4.1-Flash-1017'],
    defaultModel: 'deveco/GLM-5.3',
  },

  // ---------- 待接入 ----------
  {
    descriptor: {
      id: 'claude',
      name: 'Claude Code',
      vendor: 'Anthropic',
      // 2026-12-27：从 SDK 通道改回 CLI 通道（与其它 CLI Agent 一致）。
      // 用户自装 @anthropic-ai/claude-code 并登录后即可用；不再依赖
      // claude-agent-sdk + 单独下载 320MB 运行组件那条链路。
      kind: 'cli',
      family: 'anthropic-claude',
      familyName: 'Claude Code',
      surface: 'cli',
      region: 'intl',
      regionName: '国际站',
      authScope: 'anthropic',
      authScopeName: 'Anthropic 账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      description: 'Anthropic 官方编码 Agent，长文本与代码理解见长',
      eventCapabilities: ['thinking', 'tool', 'usage', 'cost'],
      icon: 'claude',
      color: '#993C1D',
      command: 'claude',
      installHint: '需要登录：打开登录终端执行 claude auth login（或设置 ANTHROPIC_API_KEY / 中转站 Key）',
    },
    // 版本更新检查：CLI 通道对照 npm 官方 @anthropic-ai/claude-code（已装版本取
    // claude --version 的探测结果）；升级由升级器按探测到的 binaryPath 反推前缀。
    updateSource: {
      kind: 'npm',
      pkg: '@anthropic-ai/claude-code',
    },
    // 登录：2026-12-27 本机 claude 2.1.358 实测 `claude auth --help` 有
    // login/logout/status 子命令；`claude auth login` 走浏览器 OAuth。
    login: {
      command: 'claude',
      args: ['auth', 'login'],
      note: '浏览器完成 Anthropic 登录（--console 可改走 Console 计费）；登录态由 claude 自己保存',
      checkedAt: '2026-12-27',
      checkedFrom: '本机 claude 2.1.358 `claude auth --help`（login / logout / status）',
    },
    // 应用内凭据：与其它 CLI 一样走「设置 → 登录配置 → Agent API Key」。
    // 官方 API Key 写 ANTHROPIC_API_KEY；中转站 Key 写同一变量并填接入地址
    // （ANTHROPIC_BASE_URL，不要带 /v1 —— claude CLI 自己会拼 /v1/messages）。
    credential: {
      keyEnv: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
      baseUrlEnv: 'ANTHROPIC_BASE_URL',
      hint: '填 Anthropic API Key 或中转站 Key；用中转站时接入地址填 https://<域名>（不要带 /v1）',
    },
    cli: {
      bin: 'claude',
      buildArgs: (prompt, ctx) => {
        // stream-json 才能拿到 content blocks（thinking / tool_use）；
        // `-p` 模式下 claude 要求 stream-json 必须配 --verbose，缺了直接报错。
        const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
        // A106：双向模式（本条目 bidi: true 时适配器会注入 inputFormat）。
        // stdin 保持打开，权限请求经 control 协议逐次问我们 —— 见
        // adapters/cli.ts 的 control 处理与 adapters/claude-control.ts。
        const bidi = ctx.inputFormat === 'stream-json';
        if (bidi) args.push('--input-format', 'stream-json');
        // 权限模式落到 --permission-mode（claude 2.1.291 --help 实测六个取值，
        // 此前完全没用过这个开关，「只读」在 claude 身上也是空承诺）。
        args.push('--permission-mode', claudeApproval(ctx.permissionMode));
        if (ctx.model) args.push('--model', ctx.model);
        // A106：`-r/--resume <session-id>`（claude --help 实测）。
        // 位置有讲究：必须在 --allowedTools **之前** —— 那是 variadic，
        // 会把后面的参数全当成工具名吃掉。
        if (ctx.resumeToken) args.push('--resume', ctx.resumeToken);
        // 原生追加系统提示（claude --help 实测 `--append-system-prompt <prompt>`）：
        // 只追加到 claude 自带系统提示之后，不替换它。
        if (ctx.systemPrompt?.trim()) args.push('--append-system-prompt', ctx.systemPrompt.trim());
        /* A176：知识库 MCP。双向模式下靠 can_use_tool 放行；非双向靠
           --allowedTools，见下面的追加。 */
        if (!ctx.disableKbMcp) args.push(...kbMcpArgsFor('claude'));
        if (bidi) {
          // 双向模式下**不能再发** --allowedTools：预授权通过的工具不会触发
          // can_use_tool 控制请求，场景白名单与高危门禁就被绕过了
          // （SDK 路径同理，白名单在回调里判，不预授权）。
          return args;
        }
        // 工具白名单落到 --allowedTools（variadic，必须放在最后，
        // 否则会把后面的参数也当成工具名吃掉）。
        const allow = claudeAllowedTools(ctx.allowedTools);
        // 只白名单非空时才追加：null 表示「不限制」，此时再传 --allowedTools
        // 会把范围意外收窄到只剩知识库。
        if (allow) {
          args.push(
            '--allowedTools',
            ...allow,
            ...(ctx.disableKbMcp ? [] : KB_MCP_ALLOWED_TOOL_IDS)
          );
        }
        return args;
      },
      parse: 'jsonl',
      mapLine: mapClaudeCodeLine,
      // 原生 `--append-system-prompt`（2026-12-27 `claude --help` 实测）：
      // 人设/记忆/扩展只追加到 claude 自带系统提示之后，不替换它。
      appendSystemPrompt: true,
      // A106：claude 走双向 control 协议（本机 2.1.291 实测 stdin/stdout 环路，
      // 2.1.358 复测 `--input-format stream-json` / `--permission-mode` 仍在）。
      // can_use_tool 的应答形状取自 claude 内嵌协议 schema；v2 下由 CliPort
      // 承载（见 server/engine/ports/cli.ts 的 bidi 分支）。
      bidi: true,
      extractResumeToken: (obj) => {
        const o = obj as { type?: string; subtype?: string; session_id?: unknown };
        return o.type === 'system' && o.subtype === 'init' && typeof o.session_id === 'string'
          ? o.session_id
          : null;
      },
    },
    // 本机 claude CLI 由 Hermes 自带的 node 前缀安装（%LOCALAPPDATA%\hermes\node），
    // 打包后的应用 PATH 可能拿不到它，显式加一条搜索目录（与 pi 同）。
    extraPaths: ['%LOCALAPPDATA%\\hermes\\node'],
    authEnvs: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
    // 只认真正的凭据文件：`.claude.json` 是应用配置，存在不等于已登录
    // （2026-11 实测本机有文件但无 oauthAccount）。
    authFiles: ['.claude/.credentials.json'],
  },
  {
    descriptor: {
      id: 'hermes',
      name: 'Hermes',
      kind: 'acp',
      // ACP 走 stdio 本地子进程，不联网、也没有厂商账号 —— region 记 any，
      // 不要因为「它在本地」就写 cn，那会让区域角标凭空多一个。
      family: 'hermes',
      familyName: 'Hermes',
      surface: 'acp',
      region: 'any',
      regionName: '本地运行',
      authScope: 'none',
      authScopeName: '无自有账号',
      // 实测：ACP initialize 时注册了 image_gen / web 插件，
      // session/new 返回了 60+ 个可用模型，能力比最初估计的强
      capabilities: ['chat', 'code', 'write', 'tools', 'image', 'search'],
      description: 'Hermes Agent，通过 ACP 协议接入。自带图像生成与联网检索插件，模型选择丰富',
      eventCapabilities: ['thinking', 'tool', 'usage'],
      icon: 'hermes',
      color: '#5F5E5A',
      command: 'hermes-acp',
      installHint: 'Hermes 通过 ACP（stdio JSON-RPC）接入，需 hermes-acp 可执行文件',
    },
    // Hermes 的 bin 目录不在 PATH 中，需要显式加入搜索
    extraPaths: ['%LOCALAPPDATA%\\hermes\\bin'],
    authFiles: ['AppData/Local/hermes/auth.json', '.hermes/auth.json'],
  },
  {
    // DSH 正式接入（2026-11-24）：原 comingSoon 占位转正。
    // 启动形态（本机实测，探针 .tmp/probe-dsh-acp.mjs）：
    //   `DeepSeek Harness.exe --expose-internals <cli.js> --profile acp`
    //   env 需 ELECTRON_RUN_AS_NODE=1（exe 当 node 用，否则拉起 GUI）、
    //   剔除 NODE_OPTIONS（继承的 Node 选项会干扰 exe-as-node）。
    // cli.js 在 app.asar 内：路径作为**参数**传给 exe（Electron 自己的 fs
    // 垫片读得到），不是从 asar 里 spawn 二进制 —— 不踩 §19 的 ENOENT 坑。
    descriptor: {
      id: 'deepseek-harness',
      name: 'DeepSeek Harness',
      vendor: 'DeepSeek',
      kind: 'acp',
      // 官方走 DeepSeek 账号，自定义 provider 时额度算各家 provider；
      // 模型路由是核心用法，region 不硬塞 cn —— 与 opencode 同一纪律。
      family: 'deepseek-harness',
      familyName: 'DeepSeek Harness',
      surface: 'acp',
      region: 'any',
      regionName: '跟随模型 provider',
      authScope: 'deepseek-account',
      authScopeName: 'DeepSeek 官方账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      description: 'DeepSeek 官方编码 Harness，通过 ACP profile 接入，支持自定义 provider 的模型路由',
      eventCapabilities: ['thinking', 'tool', 'usage'],
      icon: 'deepseek-harness',
      color: '#378ADD',
      command: 'DeepSeek Harness.exe',
      installHint: 'DeepSeek Harness 桌面版（官网安装），通过 ACP（stdio JSON-RPC）接入',
    },
    acp: {
      args: [
        '--expose-internals',
        '{exeDir}\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js',
        '--profile',
        'acp',
      ],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      deleteEnv: ['NODE_OPTIONS'],
    },
    // DSH 的模型切换走 session/set_config_option（["provider","model"] 二元组），
    // 与 hermes 的 set_model 不同：实测（verify:acp-session-timeout S11/S12 +
    // 真机 E2E）不认识的组合会明确报错、认识的组合真生效 —— 不是假控件，
    // 符合 'client' 的准入标准。不设这个字段，菜单永远「模型由 Agent 决定」。
    modelSelection: 'client',
    // 安装目录用户自选（如 E:\AI\DeepSeek Harness），不在 PATH ——
    // 与 ZCode 同一策略：桌面快捷方式反推安装根，再按 exe 名命中。
    engineCandidates: ['{root}/DeepSeek Harness.exe'],
    shortcutNames: ['DeepSeek Harness.lnk'],
    // 自定义 provider 的 apiKeyEnv 由用户在 DSH 的 patch/profile 里自己定，
    // 这里只列实测见过的通用名；官方登录凭据在 DSH 自己的 profile 里。
    authEnvs: ['DEEPSEEK_API_KEY', 'SENSENOVA_API_KEY'],
    authFiles: ['.dsh/settings.yaml.imported', '.dsh/profiles/desktop/cordis.yml'],
  },
  {
    descriptor: {
      id: 'cursor',
      name: 'Cursor',
      vendor: 'Cursor',
      kind: 'cli',
      // 产品本身是 IDE，我们接的是它的 headless CLI 那一面 —— 所以 surface 记 cli，
      // **不是** ide。这条区分正是 surface 与 kind 分开的理由（见 types.ts 注释）。
      family: 'cursor',
      familyName: 'Cursor',
      surface: 'cli',
      region: 'intl',
      regionName: '国际站',
      authScope: 'cursor',
      authScopeName: 'Cursor 账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      description: 'Cursor Agent，与 IDE 同模型同工具，支持 plan 只读模式与 worktree 隔离',
      eventCapabilities: ['thinking', 'tool', 'usage'],
      icon: 'cursor',
      color: '#2C2C2A',
      command: 'cursor-agent',
      // 曾经的 unsupportedReason「仅 GUI，无无头调用方式」是**错的**：
      // Cursor 官方提供独立的 cursor-agent CLI（2025-2026），与 IDE 同模型同工具。
      // 本机 2026-10-18 实测确认可用（见下方 cli.buildArgs 的注释）。
      installHint: '安装 Cursor Agent CLI：在 Cursor 官网下载安装器（会落到 %LOCALAPPDATA%\\cursor-agent）',
    },
    cli: {
      // 二进制名不是 `cursor`。`cursor` 是 **IDE 启动器**（--help 全是开窗口 /
      // diff / 加文件夹，没有 agent 模式），真正的 Agent CLI 叫
      // `cursor-agent`（同目录有别名 `agent`），装在 %LOCALAPPDATA%\cursor-agent。
      // PATH 里两者都有，取错就只是个「能打开 IDE 的按钮」。
      //
      // A210：`agent` 是同一份安装里确证存在的别名（本机实测），补进数组
      // 让「只装了新版 / PATH 里只有别名」的用户也能被探测到。顺序不能反：
      // `cursor-agent` 优先，别名兜底。
      bin: ['cursor-agent', 'agent'],
      buildArgs: (prompt, ctx) => {
        // 全部开关来自 2026-10-18 本机 `cursor-agent --help` 实测，
        // 并用一次真实调用验证过 stream-json 的行结构（见 mapLine）。
        const args = ['-p', '--output-format', 'stream-json'];
        // --trust：确认「这个工作目录可以读写」。**不是权限放大** ——
        // 实测不加它，CLI 直接拒绝执行并打印 Workspace Trust Required，
        // 连回复都不给。真正的「不询问就跑」是 -f/--yolo（走 bypassPermissions）。
        // 所以在任何模式下都必须有 trust，否则这个 Agent 等于不可用。
        args.push('--trust');
        // --mode 只有 plan / ask 两个取值，没有 default —— 所以只在 plan 时传。
        // ask 是「问答不落盘」，与我们的 acceptEdits 语义不符，故不映射。
        if (ctx.permissionMode === 'plan') args.push('--mode', 'plan');
        if (ctx.permissionMode === 'bypassPermissions') args.push('-f');
        if (ctx.model) args.push('--model', ctx.model);
        // --workspace 显式给出 cwd：不传时它用进程 cwd，而我们 spawn 的 cwd
        // 已经等于 ctx.cwd，这里重复一次是为了让「会话换了工作目录」也能生效。
        if (ctx.cwd) args.push('--workspace', ctx.cwd);
        // 续接令牌 = 它自己的 session_id（init 行里那个 UUID）
        if (ctx.resumeToken) args.push('--resume', ctx.resumeToken);
        args.push(prompt);
        return args;
      },
      parse: 'jsonl',
      /**
       * 行结构（2026-10-18 实测，逐字抄自真实输出）：
       *   {"type":"system","subtype":"init","apiKeySource":"login","cwd":"...",
       *    "session_id":"8a5090de-...","model":"Auto","permissionMode":"default"}
       *   {"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"OK"}]},
       *    "session_id":"..."}
       *   {"type":"result","subtype":"success","is_error":false,"result":"OK",
       *    "session_id":"...","usage":{"inputTokens":20170,"outputTokens":24}}
       *
       * 事件形状与 stream-json 高度同构，所以按同一形状解析。
       */
      // 与 stream-json 同构：assistant 行给 content blocks（text/thinking/tool_use），
      // user 行给 tool_result。之前只映射了 text，于是工具与思考全丢。
      mapLine: mapClaudeCodeLine,
      extractResumeToken: (obj) => {
        const o = obj as { type?: string; subtype?: string; session_id?: unknown };
        if (o.type === 'system' && o.subtype === 'init' && typeof o.session_id === 'string') {
          return o.session_id;
        }
        return null;
      },
    },
    // cursor-agent 装在 PATH 之外（%LOCALAPPDATA%\cursor-agent），必须显式加搜索路径
    extraPaths: ['%LOCALAPPDATA%\\cursor-agent'],
    authEnvs: ['CURSOR_API_KEY'],
    // 登录态在 ~/.cursor 下（实测 apiKeySource="login" 时该目录有这两个文件）
    authFiles: ['.cursor/agent-cli-state.json', '.cursor/cli-config.json'],
    login: {
      // 2026-12-25 本机实测：`cursor-agent login --help` 存在（Authenticate with Cursor；
      // 可设 NO_OPEN_BROWSER 禁用自动开浏览器）；另有 logout/status 子命令。
      command: 'cursor-agent',
      args: ['login'],
      note: '浏览器授权完成登录；重新登录会覆盖 ~/.cursor 下旧凭据，可用 cursor-agent logout 退出',
      checkedAt: '2026-12-25',
      checkedFrom: '本机 cursor-agent login --help（Authenticate with Cursor；Commands: login/logout/status）',
    },
  },
  {
    descriptor: {
      id: 'qoder',
      name: 'Qoder',
      vendor: 'Alibaba',
      kind: 'cli',
      // 依据：`~/.qoder/.qoder-app-status.json` → product="qoder"、已登录、头像在 qoder.com。
      // 阿里云官方文章：Qoder 与 **Qoder CN** 是两个产品系列，账号 / Credits / 模型 /
      // 部署全独立、不互通（R1）—— 所以 CN 是下面那条独立条目 `qoder-cn`，
      // 绝不合并在这一条里，也绝不能把本条的 id 改名叫 qoder。
      family: 'qoder',
      familyName: 'Qoder',
      surface: 'cli',
      region: 'intl',
      regionName: '国际版',
      authScope: 'qoder.com',
      authScopeName: 'Qoder 账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      // A76 之后事件粒度变了：SDK 通道能给出 thinking / tool / usage，
      // 文本通道给不出。这里按**能力上限**标（名册用它判断要不要画折叠条），
      // 实际走 CLI 回退时前端收到的事件自然更少，不会画出空卡片。
      // A163 改 jsonl 之后：`assistant.message.content[]` 里的 thinking /
      // tool_use 与 `result.usage` 都能映射出来了（本机 1.1.78 实测有
      // thinking 与 text 两类块），所以这里从 `[]` 改成实际能给的三类。
      // 仍**不**标 'search'：qoder 的 WebSearch 结果只出现在 tool 事件里，
      // 没有独立的 search 事件。
      eventCapabilities: ['thinking', 'tool', 'usage'],
      description: '阿里 Qoder Agent，经本机 qodercli 接入（需自行安装并登录）',
      icon: 'qoder',
      color: '#444441',
      command: 'qodercli',
      installHint: '安装 Qoder CLI（安装器会落到 %USERPROFILE%\\.qoder\\bin\\qodercli），然后 qodercli login',
    },
    // 版本更新检查（2026-11-29）：国际版 CLI 的官方 npm 包（maintainers 实核
    // dev@qoder.com；安装器分发与 npm 发版同步，1.1.97↔1.1.101 本机实证）。
    updateSource: { kind: 'npm', pkg: '@qoder-ai/qodercli' },
    cli: {
      // 二进制名不是 `qoder`。`qoder` 是 **IDE 启动器**（bin\\qoder.cmd →
      // ~/.qoder/entry/qoder.cmd → qoder-dispatcher.ps1，只负责拉起 GUI），
      // 真正的 Agent CLI 是 `qodercli`，装在 %USERPROFILE%\.qoder\bin\qodercli。
      // 2026-10-19 本机实测：`qodercli -p "..."` 直接返回文本，退出码 0。
      //
      // A210 别名决策：2026-11-12 调研说命令名随版本变（国际 `qodercli`→`qoder`，
      // CN `qoderclicn`→`qodercn`），但**这里刻意不把 `qoder` 加进别名数组**。
      // 上面那行本机实测写得很清楚：`qoder` 是 IDE 启动器。findExecutable()
      // 按 PATH 顺序取第一个命中的，加进去就会在「同时装了 IDE 与 CLI」的
      // 机器上命中 IDE，探测看似通过、发消息却只是打开一个窗口 ——
      // 正是 A105/A119 已经付出过代价的那类误判。
      // 解除条件：在**新版 CLI 真机**上确认 `qoder -p` 返回的是 agent 结果
      // 而不是启动 GUI，且 `qoder --help` 里没有 IDE 子命令，再补进数组。
      bin: 'qodercli',
      // 模型清单：`qodercli --list-models`（只列当前账号可路由的）。
      // ⚠️ 自定义模型那行是 `显示名 (provider-id…)`，**括号里那串不是 -m 的取值**：
      //    实测 `-m qoder-custom-efc0bc4d-…` → "Model ... is not available right now;
      //    using \"qfmodel\" instead."（被静默换掉），而 `-m sensenova-6.8-flash-lite`
      //    正常返回。所以 modelCatalog 取的是括号前的名字（A58）。
      buildArgs: makeQoderCliArgs('qoder'),
      appendSystemPrompt: true,
      /* A163：从 `parse: 'text'` 改成 `'jsonl'`。
       *
       * 起因是用户实测：第一轮让它装 Agent Mail CLI 失败，点「再次尝试」后
       * 它说「这一轮对话里我没有先前尝试的记录」；批准权限时又说「这条消息
       * 之前没有待批准的计划或变更」。**每轮都是全新进程，零上下文。**
       *
       * 根因不是模型记性差：本条目既没有 `extractResumeToken`，`qoderCliArgs`
       * 也从不传续接参数。而 qodercli 1.1.78 的 `--help` 明确有
       * `-c/--continue`、`-r/--resume [id]`、`--session-id`、`--list-sessions`。
       * 不用 `-c`：那是「最近一个会话」，多会话并发时会串到别人的对话上
       * （与 A142 同一类缺陷）。用 `-r <本会话的 id>`，归属明确。
       */
      parse: 'jsonl',
      mapLine: mapQoderLine,
      extractResumeToken: qoderResumeToken,
      // A205：Qoder 的长任务（大仓扫描、构建）经常超过默认 8 分钟。
      // 只放宽这一家，DEFAULT_TIMEOUT_MS 保持 480 秒不动。
      timeoutMs: 20 * 60 * 1000,
    },
    // 只走 CLI 通道。曾经这里有 `sdk: { flavor: 'qoder-intl' }`（A76），
    // 2026-10-30 因授权依据不足移除，理由见上面 `SdkSpec` 那段注释。
    // qodercli 装在 PATH 之外，必须显式加搜索目录（目录名与可执行名同名）
    extraPaths: ['%USERPROFILE%\\.qoder\\bin\\qodercli'],
    // 凭据入口（官方 docs.qoder.com/cli/authentication，2026-12-15 核对）：
    //   · PAT=`QODER_PERSONAL_ACCESS_TOKEN`，**优先于**本地 `/login`；
    //   · 配置根 `QODER_CONFIG_DIR` 默认 `~/.qoder`，`/login` 写入 `<root>/.auth/user`。
    // 只声明 authEnvs、不声明 credential：PAT 是 CLI 自己的环境变量，不是
    // 「应用内填 Key」的入口（面板输入框只给真正走 API Key 的厂商）。
    authEnvs: ['QODER_PERSONAL_ACCESS_TOKEN'],
    authFileBaseEnv: 'QODER_CONFIG_DIR',
    authFileBaseDir: '.qoder',
    authFiles: ['.qoder/.auth/user'],
    login: {
      // 2026-12-25 本机实测：`qodercli login --help` = Sign in to your account。
      command: 'qodercli',
      args: ['login'],
      note: '重新登录会覆盖 ~/.qoder/.auth/user 的账号；配置根可用 QODER_CONFIG_DIR 覆盖',
      checkedAt: '2026-12-25',
      checkedFrom: '本机 qodercli login --help（Sign in to your account）',
    },
  },
  {
    /**
     * Qoder 国内版（qoder.cn）。
     *
     * ## 为什么它是独立条目
     *
     * 阿里官方口径：Qoder 与 Qoder CN 是**两个产品系列**，账号 / Credits /
     * 模型 / 部署全独立、不互通。本机 `~/.qoder-cn/.qoder-app-status.json`
     * 实测 `product="qodercn"`、未登录。一个子进程只能持一份凭据，合并成一条
     * 就是「切了等于没切」的假控件。
     *
     * ## 诚实边界：本机验不了
     *
     * 2026-12-10 复核：真 CLI 已在本机落地 ——
     * `~/.qoder-cn/bin/qoderclicn/qoderclicn.exe`，`--help` 与国际版逐项同构
     * （`--reasoning-effort` / `--thinking` / `--append-system-prompt` /
     *  `--attachment` / `-o stream-json` 全在）。但 `~/.qoder-cn` 仍未登录，
     * 所以「能启动」验过、「能真实出结果」没有验。旧注释写的「bin 下没有
     * qoderclicn」已经过期，路径要连搜两级目录才命中。
     *   - 包名 / CLI 名 / PAT 变量名三处差异来自官方 npm 包元数据与 README
     *     （`@qodercn-ai/qodercn-agent-sdk` 1.0.55 确实存在，两份 README 逐节同构）；
     *   - **但 `qoderclicn` 的实际安装路径、配置根目录没有实测**，下面
     *     `extraPaths` / `authFiles` 按国际版同构推断，两个候选目录都搜。
     * 等有 CN 账号时先 `qoderclicn --help` 核对一遍，再把这行注释改掉。
     */
    descriptor: {
      id: 'qoder-cn',
      name: 'Qoder CN',
      vendor: 'Alibaba',
      kind: 'cli',
      family: 'qoder',
      familyName: 'Qoder',
      surface: 'cli',
      region: 'cn',
      regionName: '国内版',
      authScope: 'qoder.cn',
      authScopeName: 'Qoder CN 账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      // 与国际版同步（A163）。同样是**推断**：CN 版没有可执行文件可测，
      // 依据是两份 README 参数表同构。若哪天实测发现 CN 版不给
      // thinking / tool 事件，把这里退回 `[]`，别让它画出空的折叠条。
      eventCapabilities: ['thinking', 'tool', 'usage'],
      description:
        '阿里 Qoder 国内版（qoder.cn），账号与积分独立；经本机 qoderclicn 接入，本机无 CN 账号未实测',
      // 2026-12-27 改用独立 logo 键：官方应用图标（浅灰圆角方底 + 黑色几何 Q），
      // 与 qoder 的 currentColor 单色字形区分开
      icon: 'qoder-cn',
      color: '#444441',
      command: 'qoderclicn',
      installHint:
        '安装 Qoder CN 桌面端后使用其自带 CLI（qoderclicn）登录；' +
        '本机 CLI 在 ~/.qoder-cn/bin/qoderclicn/，但账号未登录',
      // A71 要求每条都给结构化获取方式。这里只能是 `unknown`：
      // 官方没有给 CN 版 CLI 一个独立的下载页/安装命令（桌面端装完自带），
      // 我们也没核实到 —— 那就**不画按钮**，只写说明。
      // 画一个「去下载」按钮指向猜出来的地址，比不画更糟。
      install: {
        method: 'unknown',
        note: '安装 Qoder CN 桌面端后，用其自带 CLI（qoderclicn）登录；本机已找到 CLI 但账号未登录',
        checkedAt: '2026-10-22',
        checkedFrom:
          '本机 ~/.qoder-cn 目录实查 + npm 包 @qodercn-ai/qoderclicn 元数据；官方独立安装入口未核实，故 method=unknown',
      },
    },
    cli: {
      // CN 版 CLI 的可执行名是 `qoderclicn`（npm 包 @qodercn-ai/qoderclicn
      // 的 bin 名，2026-10-22 查包元数据确认）。参数形态与国际版同构 ——
      // 所以直接复用同一个 buildArgs，不复制一份会漂的代码。
      // A210：与国际版同理，调研提到的新名 `qodercn` 未加进别名数组 ——
      // 它同样可能是 CN 版 IDE 启动器，未经真机 `-p` 验证不写死。
      bin: 'qoderclicn',
      buildArgs: makeQoderCliArgs('qoder-cn'),
      appendSystemPrompt: true,
      // A163：与国际版同步改 jsonl + `-r` 续接。`qoderclicn --help` 已实测到
      // `-o/--output-format` 与 `-r/--resume`，但**本机 CN 仍未登录**，所以
      // `stream-json` 行结构是否与国际版同构依然没验过。
      // 依据是两份 README 逐节同构、参数表一致（见上面 buildArgs 的说明）。
      // 判据留在这里：哪天装上 CN 版，第一件事跑
      //   `qoderclicn -p -o stream-json "say hi"`
      // 看有没有 `system/init` + `session_id`；没有就把这两行退回 `text`。
      parse: 'jsonl',
      mapLine: mapQoderLine,
      extractResumeToken: qoderResumeToken,
      // A205：与国际版同口径放宽到 20 分钟（默认 480 秒仍适用于其它 CLI Agent）
      timeoutMs: 20 * 60 * 1000,
    },
    // 只走 CLI 通道（理由同国际版，见 `SdkSpec` 那段注释）。
    // 两个候选目录都搜：`~/.qoder-cn/bin/qoderclicn`（与 `~/.qoder/bin/qodercli`
    // 同构）以及 `~/.qoder-cn/bin`。哪个都不在就是没装，不做更多猜测。
    extraPaths: ['%USERPROFILE%\\.qoder-cn\\bin', '%USERPROFILE%\\.qoder-cn\\bin\\qoderclicn'],
    // 登录态位置按国际版同构推断（未实测）。探测只看「文件在不在」，
    // 猜错的表现是「显示未登录」而不是「假装已登录」—— 方向是安全的。
    // 官方 CN 口径（2026-12-15 核对）：PAT=`QODERCN_PERSONAL_ACCESS_TOKEN`，
    // 且**本地 `/login` 凭据优先于环境变量**（与国际版相反）→ authFileFirst。
    authEnvs: ['QODERCN_PERSONAL_ACCESS_TOKEN'],
    authFileFirst: true,
    authFiles: ['.qoder-cn/.auth/user'],
    login: {
      // 2026-12-25 本机实测：`qoderclicn login --help` = Sign in to your account。
      command: 'qoderclicn',
      args: ['login'],
      note: '重新登录会覆盖 ~/.qoder-cn/.auth/user；本地凭据优先于环境变量（authFileFirst）',
      checkedAt: '2026-12-25',
      checkedFrom: '本机 qoderclicn login --help（Sign in to your account）',
    },
  },
  {
    descriptor: {
      id: 'zcode',
      name: 'ZCode',
      vendor: '智谱 (Z.AI)',
      kind: 'cli',
      // 一个条目、两种账号：登录时选 Z.ai（国际，美元计价）或 BigModel（国内，人民币）。
      // 配置里不写明连的是哪个，所以 region 记 any 而不是猜一个；
      // 界面上要如实显示「当前连的是哪个（读得到就读，读不到说读不到）」。
      family: 'zhipu-glm',
      familyName: '智谱 GLM',
      surface: 'cli',
      region: 'any',
      regionName: '登录时选择',
      authScope: 'bigmodel-or-zai',
      authScopeName: 'BigModel 或 Z.ai 账号',
      capabilities: ['chat', 'code', 'tools'],
      description:
        '智谱 GLM 的官方 CLI（2026-09 全量开源）。headless 单次执行：结束时一次性给出 JSON',
      eventCapabilities: ['usage'],
      icon: 'zcode',
      color: '#534AB7',
      command: 'zcode',
      installHint:
        '安装 ZCode 桌面版即可（应用会自动在开始菜单快捷方式与默认安装目录里找引擎 resources/glm/zcode.cjs，也可手动把引擎软链到 PATH）；模型与套餐在 ZCode 客户端自己的设置里切换，本应用只按 ZCode 当前配置发起对话，不代管模型配置',
    },
    cli: {
      bin: 'zcode',
      // A105：引擎是 `zcode.cjs`（Node 脚本），没有任何可执行扩展名 ——
      // 不加这项，findExecutable 按 PATHEXT 找不到它，装好的桌面版也会
      // 被报成「PATH 中未找到命令 zcode」。
      binExts: ['.cjs'],
      buildArgs: (prompt, ctx) => {
        // 依据 zcode 0.14.5 实测（Open ACE 的集成手册，与本文件其他 CLI 同规格）：
        //   --prompt <text>   单次执行，不开 TUI
        //   --json            结束时输出一个完整 JSON（response + usage + sessionId）
        //   --no-color        免得 ANSI 颜色码混进解析
        //   --mode            yolo / build / edit / plan
        // ⚠️ 没有 --model：实测该 flag 会让 zcode 打印帮助后退出；模型与套餐由
        //    ZCode 客户端自己的设置管理（本机对应 ~/.zcode/v2 下的配置）。
        //    这里**不**把 ctx.model 编进 argv —— 编了就是给用户一个静默失效的选项。
        const args = ['--prompt', prompt, '--json', '--no-color'];
        if (ctx.cwd) args.push('--cwd', ctx.cwd);
        const mode = ctx.permissionMode ?? 'default';
        args.push(
          '--mode',
          mode === 'plan'
            ? 'plan'
            : mode === 'acceptEdits'
              ? 'edit'
              : mode === 'bypassPermissions'
                ? 'yolo'
                : 'build'
        );
        // 续接：上一轮 JSON 里的 sessionId（sess_...）
        if (ctx.resumeToken) args.push('--resume', ctx.resumeToken);
        return args;
      },
      // A210：这一档是本项目**唯一**「等进程退出才出第一个字」的通道。
      //
      // 2026-11-12 生态调研确证 `zcode` 已有 `--output-format stream-json`，
      // 但同一份调研也明确：zcode / mimo / mcode / dsh 的 NDJSON 与 Claude Code
      // **不保证同构**，必须每家单列解析器。手上没有一条真机原始输出样本，
      // 直接把 parse 切成 'jsonl' + 复用别家 mapLine，等于猜格式 ——
      // 一旦猜错，zcode 会从「慢」变成「整轮无输出 / 全是 raw 噪音」。
      //
      // 所以本轮保持原样，先让 A210 的 t0–t4 埋点把这个阻塞**量化**出来
      // （这一档的 serverFirstTokenMs 会接近整轮时长，就是证据）。
      // 解除条件：拿到一条 `zcode --prompt "hi" --output-format stream-json`
      // 的原始 stdout，据此单写 mapLine，再配版本探测 + 旧版回退。
      parse: 'json-object',
      extractResumeToken: obj => {
        const o = obj as { sessionId?: unknown };
        return typeof o.sessionId === 'string' ? o.sessionId : null;
      },
      mapLine: obj => {
        const o = obj as {
          response?: unknown;
          is_error?: unknown;
          error?: unknown;
          usage?: {
            inputTokens?: unknown;
            outputTokens?: unknown;
            totalTokens?: unknown;
            cacheReadTokens?: unknown;
          };
        };
        // headless 模式下错误也走这个 JSON（或以非零退出 + stderr 收场）
        if (o.is_error) {
          return { type: 'error', message: String(o.error ?? o.response ?? 'ZCode 执行失败') };
        }
        const events: AgentEvent[] = [];
        if (typeof o.response === 'string' && o.response) {
          events.push({ type: 'text', content: o.response });
        }
        const u = o.usage ?? {};
        const tokens = Number(u.totalTokens ?? 0) || Number(u.inputTokens ?? 0) + Number(u.outputTokens ?? 0);
        if (tokens > 0) events.push({ type: 'usage', tokens });
        return events.length ? events : null;
      },
      // 单次模式没有增量输出，超时按最长档：自主任务确实可能跑十几分钟
      timeoutMs: 15 * 60 * 1000,
      // 这几个错误重试一万次也不会好，直接fail fast
      fatalStderrPattern: /ZCODE_RUNTIME_MODEL_UNAVAILABLE|Unknown option|Unknown command|MODEL_UNAVAILABLE/i,
    },
    // 凭据不在环境变量里：zcode login（OAuth）或 ~/.zcode/cli/config.json 的
    // provider.options.apiKey。探测阶段只看配置文件在不在。
    authFiles: ['.zcode/cli/config.json'],
    // A105：ZCode **只通过桌面版分发**，官方设计就是引擎不进 PATH。
    // 安装目录由用户自选（常见装在 `D:\Apps\ZCode`，默认在
    // `%LOCALAPPDATA%\Programs\ZCode`），没有任何环境变量记录它 ——
    // 所以两条路一起走：默认安装位置猜一遍，再从开始菜单 / 桌面的
    // `ZCode.lnk` 反推真实安装根（`{root}` 会被替换成那个根）。
    // 两条都不中才判未安装。
    engineCandidates: [
      '{root}\\resources\\glm\\zcode.cjs',
      '%LOCALAPPDATA%\\Programs\\ZCode\\resources\\glm\\zcode.cjs',
      '%LOCALAPPDATA%\\ZCode\\resources\\glm\\zcode.cjs',
      '%ProgramFiles%\\ZCode\\resources\\glm\\zcode.cjs',
      '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
      '~/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
    ],
    shortcutNames: ['ZCode.lnk'],
    extraPaths: [],
  },

  // ---------- A65：本机已装 / 已能无头调用的三个 CLI ----------
  {
    descriptor: {
      id: 'pi',
      name: 'Pi',
      vendor: 'Earendil Works',
      kind: 'cli',
      // 没有自有账号：`~/.pi/agent/models-store.json` 里只有 deepseek，
      // 额度算在 provider 头上 → region 记 any。
      family: 'pi',
      familyName: 'Pi',
      surface: 'cli',
      region: 'any',
      regionName: '跟随模型 provider',
      authScope: 'none',
      authScopeName: '无自有账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['thinking', 'tool', 'usage', 'cost'],
      description:
        '极简终端编码 Agent（pi），自带 read/bash/edit/write 工具与多 provider 路由，输出事件流结构清晰',
      icon: 'pi',
      color: '#3F3F46',
      command: 'pi',
      installHint:
        'npm i -g @earendil-works/pi-coding-agent，然后在交互模式用 /login 或设置 provider 的 API Key（如 DEEPSEEK_API_KEY）',
    },
    // P5：实测 `pi --version` 冷启动 2992ms（热态 1974ms），默认 3s 预算
    // 卡边缘——放宽到 10s，让这个能用的 Agent 不再被误标「存在异常」。
    // 2026-11-21 实活复测：探测全链 7487ms（.cmd shim → node 冷启动），
    // 开机期十余个 agent 并行探测抢磁盘时 10s 仍会破——放宽到 15s。
    probeBudgetMs: 15000,
    // 版本更新检查（2026-11-29）：官方 npm 包（Earendil Works），dist-tags.latest
    // 即权威最新；本机 1.6.1 → 官方 1.7.0 为上线首日实证。
    updateSource: { kind: 'npm', pkg: '@earendil-works/pi-coding-agent' },
    cli: {
      bin: 'pi',
      buildArgs: (prompt, ctx) => {
        // `--mode json`：JSONL 事件流（session 头 + message_update / tool_execution_*）。
        // `-p`：非交互单次执行。
        //
        // ⚠️ 实测（0.82.1）：pi **会读 stdin**。终端里直接跑会停在等输入，
        //    只有 stdin 被关闭时才正常退出。我们的 CLI 适配器固定
        //    stdio=['ignore',...]，等价于 /dev/null，所以这里不需要额外参数；
        //    但**不要**为了「喂 stdin」改成 pipe —— 那会让 pi 永久挂住。
        const args = ['-p', '--mode', 'json'];
        // 续接：session 头里的 id 就是它自己的项目会话 id，
        // `--session-id` 的语义是「用这个 id，没有就新建」—— 幂等，正好适合我们。
        if (ctx.resumeToken) args.push('--session-id', ctx.resumeToken);
        if (ctx.model) args.push('--model', ctx.model);
        // 思考强度：pi 有 7 档（off…max），但只有取值合法时才传 ——
        // 传错值 pi 不报错、直接按默认跑，等于静默失效。
        if (ctx.reasoningEffort && PI_THINKING_LEVELS.includes(ctx.reasoningEffort)) {
          args.push('--thinking', ctx.reasoningEffort);
        }
        // B2：`pi --help` 原文 `--append-system-prompt <text>`（可重复）。
        // 人设/昵称走原生系统提示；位置参数 prompt 必须留在最后。
        if (ctx.systemPrompt?.trim()) {
          args.push('--append-system-prompt', ctx.systemPrompt.trim());
        }
        args.push(prompt);
        return args;
      },
      appendSystemPrompt: true,
      parse: 'jsonl',
      mapLine: mapPiLine,
      // 2026-11-21：Pi 的三层静默叠加（tool_execution_start→end 之间零输出、
      // 第三方网关可能非流式、请求级失败塞消息体不吐 stderr）——静默单独放宽
      // 到 20 分钟，其余 CLI 仍吃全局 15 分钟默认。
      idleTimeoutMs: 20 * 60 * 1000,
      extractResumeToken: obj => {
        const o = obj as { type?: string; id?: unknown };
        return o.type === 'session' && typeof o.id === 'string' ? o.id : null;
      },
    },
    // pi 由 Hermes 自带的 node 前缀安装（%LOCALAPPDATA%\hermes\node），
    // 打包后的应用 PATH 可能拿不到它，显式加一条搜索目录。
    extraPaths: ['%LOCALAPPDATA%\\hermes\\node'],
    // 各家 provider 的 Key（pi 官方 providers 文档逐条列出，不是猜的）
    authEnvs: [
      'DEEPSEEK_API_KEY',
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'GEMINI_API_KEY',
      'XAI_API_KEY',
      'OPENROUTER_API_KEY',
      'GROQ_API_KEY',
      'MISTRAL_API_KEY',
      'NVIDIA_API_KEY',
      'AI_GATEWAY_API_KEY',
    ],
    // /login 会把 Key 存进 auth.json。⚠️ 该文件在「从没登录过」时也可能存在
    // （内容为 `{}`）—— 只能判「有没有这个文件」，判不了内容，属已知的弱信号。
    authFiles: ['.pi/agent/auth.json'],
  },
  {
    descriptor: {
      id: 'antigravity',
      name: 'Antigravity CLI',
      vendor: 'Google',
      kind: 'cli',
      // 与 gemini **同族同账号**（Google 账号，登录态在系统钥匙串 → 探测判不出来），
      // 但它是 Google 明确推荐的**新一代** CLI，不是 Gemini 的区域版本。
      // 产品本身是 Antigravity IDE，我们接的是 `agy` 这个 headless CLI 面 → surface=cli。
      family: 'google',
      familyName: 'Google',
      surface: 'cli',
      region: 'intl',
      regionName: '国际站',
      authScope: 'google',
      authScopeName: 'Google 账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['tool', 'usage'],
      description:
        'Google Antigravity 的终端 Agent（agy），与 IDE 共用引擎；支持 headless 事件流、计划模式与推理强度',
      icon: 'antigravity',
      color: '#4285F4',
      command: 'agy',
      installHint:
        'irm https://antigravity.google/cli/install.ps1 | iex（落到 %LOCALAPPDATA%\\agy\\bin），然后先交互运行一次 agy 完成 Google 登录',
    },
    login: {
      // 2026-12-17 本机实测：`agy --help` 没有 login 子命令（只有 acp/agent/models/plugin…），
      // 不带参数交互运行 `agy` 就是登录入口 —— `agy models` 未登录时也提示
      // 「Launch the CLI without arguments to sign in」。
      // PTY 实测流程：欢迎页「Select login method」→ 回车选 1. Google OAuth →
      // 打印授权 URL 并自动开浏览器 →「paste the authorization code below:」等授权码。
      // 登录成功后 agy 会进入交互式对话（不会自己退出）：用户关掉对话框即停止进程，
      // loginRunner 在退出回调里自动跑 canary 复检。
      command: 'agy',
      args: [],
      note: '回车选 Google OAuth，粘贴浏览器里的授权码',
      ptyRequired: true,
      // 2026-12-17 本机 PTY 实测的自动导航：只发一次回车选默认项 Google OAuth；
      // 命中「paste the authorization code」即停手（凭据绝不代填，交还用户）。
      autoInputs: {
        ptyOnly: true,
        steps: [
          {
            id: 'choose-google-oauth',
            expect: 'Select login method',
            send: '\r',
            label: '选择 Google OAuth',
          },
        ],
      },
      checkedAt: '2026-12-17',
      checkedFrom: '本机 agy 1.5.17 PTY 实测（登录方式菜单 + paste the authorization code 提示）',
    },
    cli: {
      bin: 'agy',
      buildArgs: (prompt, ctx) => {
        // 依据：官方 headless 文档 + 本机 1.1.20 `agy --help` 实测。
        const args = ['-p', prompt, '--output-format', 'stream-json'];

        // ⚠️ 这一条不是「可选优化」，是**正确性前提**：
        //    不带 --add-dir 时 agy 会在 ~/.gemini/antigravity-cli/scratch/ 里跑，
        //    既不是会话工作目录、也不触发项目 hooks，而且**照样 exit 0**。
        //    传相对路径也会被拒（同样 exit 0）—— 所以必须传绝对路径。
        if (ctx.cwd) args.push('--add-dir', ctx.cwd);

        if (ctx.model) args.push('--model', ctx.model);
        // 档位：只传 help 里列出的五个值，其余不传（agy 对非法值直接报
        // invalid model selection，静默降级反而更坏）。清单见 AGY_EFFORT_LEVELS。
        if (ctx.reasoningEffort && AGY_EFFORT_LEVELS.includes(ctx.reasoningEffort)) {
          args.push('--effort', ctx.reasoningEffort);
        }

        /* 权限：`agy --help` 原文 `--mode  Set the agent execution mode for this
           session (accept-edits, auto, plan)` —— 是**三个**取值，旧注释写的
           「只有 accept-edits / plan 两个」已过期。
           但 `auto` 不接：help 只给了取值名，没写它到底是「自动批准安全操作」
           还是「跳过全部审批」，本机也没有可对照的行为证据。拿它去映射
           bypassPermissions 属于猜，而 `--dangerously-skip-permissions` 的语义
           是明写的 —— 宁可继续用后者。
           「逐次询问」仍是它的默认（request-review），不需要传参。 */
        if (ctx.permissionMode === 'plan') args.push('--mode', 'plan');
        else if (ctx.permissionMode === 'acceptEdits') args.push('--mode', 'accept-edits');
        else if (ctx.permissionMode === 'bypassPermissions') {
          args.push('--dangerously-skip-permissions');
        }

        // 续接：result/init 里的 conversation_id
        if (ctx.resumeToken) args.push('--conversation', ctx.resumeToken);
        return args;
      },
      parse: 'jsonl',
      createMapper: createAgyMapper,
      extractResumeToken: obj => {
        const o = obj as { event?: string; conversation_id?: unknown; result?: { conversation_id?: unknown } };
        if (o.event === 'init' && typeof o.conversation_id === 'string') return o.conversation_id;
        if (o.event === 'result' && typeof o.result?.conversation_id === 'string') {
          return o.result.conversation_id;
        }
        return null;
      },
      // 未登录时它会打印授权 URL 然后**等 60 秒**再报错（stdin 已关也不会提前退出）。
      // 命中这句就立刻判死，别让用户白等一分钟。
      fatalStderrPattern: /authentication required|authentication failed/i,
      // 未登录预检（2026-12-17 本机实测）：`agy models` 未登录时**不弹浏览器**，
      // 约 6 秒后打印「Please sign in to view available models. Launch the CLI
      // without arguments to sign in.」并以 1 退出；已登录时正常列出模型。
      // 挡在 `agy -p` 之前 —— 无头 print 模式未登录会立刻 triggering interactive
      // OAuth 并通过 rundll32 弹浏览器，而 OPC 没有粘贴授权码的地方（悬空授权页）。
      authProbe: {
        args: ['models'],
        notLoggedInPattern: /Please sign in|not logged in|Launch the CLI without arguments to sign in/i,
        timeoutMs: 20_000,
      },
    },
    extraPaths: ['%LOCALAPPDATA%\\agy\\bin'],
    // ⚠️ 登录态在**系统钥匙串**里（官方文档：authenticates via the system keyring），
    // 磁盘上没有可判定的凭据文件，所以这里不声明 authEnvs / authFiles ——
    // 声明了只会得到假的「未登录」或假的「已就绪」。登录入口走 login（交互式 agy），
    // 未登录判定走 cli.authProbe（`agy models`）；运行期未登录由 fatalStderrPattern
    // 与适配器的 auth 文案兜住。
  },
  {
    descriptor: {
      id: 'kimicli',
      name: 'Kimi Code CLI',
      vendor: 'Moonshot',
      kind: 'acp',
      // 与 kimicode 同族、**不同账号**：这条走 Kimi Code 账号（`~/.kimi-code/config.toml`），
      // 区域读 `~/.kimi-code/region` = "mainland-cn"（官方 `kimi login --region` 两档：
      // "mainland-cn" 对应 kimi.com、"global" 对应 kimi.ai）。
      // 将来要做国际站那条，用 `KIMI_CODE_HOME` 隔离 + `login --region global`，
      // 而不是给这一条加区域下拉。
      family: 'kimi',
      familyName: 'Kimi',
      surface: 'acp',
      region: 'cn',
      regionName: '中国站',
      authScope: 'kimi-code-cn',
      authScopeName: 'Kimi Code 账号',
      capabilities: ['chat', 'code', 'write', 'tools', 'search'],
      // B3：改走 ACP 后思考是协议原生事件（agent_thought_chunk），不再是 CLI 的
      // 旁路。usage 没接：实测 session/prompt 回包里的 usage 是 null，
      // 声明了只会得到一行「0 tokens」的假数据。
      eventCapabilities: ['thinking', 'tool'],
      description:
        '月之暗面官方终端编码 Agent（kimi），走 ACP（stdio JSON-RPC）接入，可读写文件、执行命令、联网检索；与 HTTP 版 Kimi 是两条独立链路',
      // 复用品牌 logo（与 HTTP 版同一个 Kimi 标记）
      icon: 'kimicode',
      color: '#1783FF',
      command: 'kimi',
      installHint:
        'irm https://code.kimi.com/kimi-code/install.ps1 | iex（落到 %USERPROFILE%\\.kimi-code\\bin），然后 kimi login 完成登录',
    },
    /* B3：CLI → ACP。`kimi acp` 是官方 ACP stdio server（`kimi acp --help`：
       "Run kimi-code as an Agent Client Protocol (ACP) server over stdio"），
       只有 --login / --region 两个选项，模型与会话全走协议。

       为什么换：CLI 的 `-p` 与 --plan/--yolo/--auto **互斥**，非交互模式拿不到
       权限档位、也拿不到思考事件；ACP 实测（本机 2.5.3）一次 session/new 就回
       三个 configOption（model 12 项 / thinking 4 档 / mode 4 档），
       且 agent_thought_chunk 原生流式。这是能力升级，不是换壳。

       已实测：initialize（protocolVersion 1）→ session/new → set_config_option
       → session/prompt，5.5s 回 end_turn，thought 11 条 + message 1 条。 */
    acp: {
      args: ['acp'],
    },
    // 模型可在会话内切（实测 set_config_option(model) 生效并回新 configOptions）。
    // 不设这个字段，菜单永远「模型由 Agent 决定」。
    modelSelection: 'client',
    // 装在 PATH 之外（官方安装器落到 ~/.kimi-code/bin），必须显式加搜索目录
    extraPaths: ['%USERPROFILE%\\.kimi-code\\bin'],
    // 登录态：kimi login（device-code）写入 ~/.kimi-code/credentials/kimi-code.json。
    //
    // 2026-11 修正：之前看的是 `config.toml` —— 那是配置，不是凭据。
    // 本机实测：config.toml 在未登录/过期后仍可能存在，而真正的凭据文件
    // 带 `expires_at` 与 `refresh_token`，能直接判断「已过期」。
    authFiles: ['.kimi-code/credentials/kimi-code.json'],
    login: {
      // 2026-12-25 本机实测：`kimi login --help` = device-code flow，可加 --region。
      command: 'kimi',
      args: ['login'],
      note: '设备码登录（可加 --region mainland-cn|global 指定站点）；重新登录覆盖 ~/.kimi-code/credentials/kimi-code.json',
      checkedAt: '2026-12-25',
      checkedFrom: '本机 kimi login --help（Authenticate via device-code flow；--region mainland-cn|global）',
    },
  },
  // ── Qwen Code（2026-12-01 接入）──────────────────────────────────
  {
    descriptor: {
      id: 'qwen',
      name: 'Qwen Code',
      vendor: 'Alibaba',
      kind: 'cli',
      family: 'qwen',
      familyName: 'Qwen',
      surface: 'cli',
      region: 'cn',
      regionName: '国内',
      authScope: 'qwen',
      authScopeName: 'Qwen 账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      // 依据：本机 1.0.0-preview `qwen -p … -o stream-json` 实测 ——
      // init 行带 session_id，assistant/result 与 Claude Code 同构
      // （system/init → assistant.message.content[] → result.usage），
      // 所以能给出 thinking / tool / usage 三类事件。
      eventCapabilities: ['thinking', 'tool', 'usage'],
      description: '阿里 Qwen Code（Claude Code 兼容的终端 Agent），经本机 qwen CLI 接入',
      icon: 'qwen',
      color: '#615CED',
      command: 'qwen',
      installHint:
        'npm i -g @qwen-code/qwen-code（官方包，bin 名 qwen），然后运行 qwen 完成账号登录与模型配置',
    },
    cli: {
      bin: 'qwen',
      buildArgs: (prompt, ctx) => {
        // 依据：本机 1.0.0-preview `qwen --help` 实测 ——
        //   `-p/--print` 非交互；`-o/--output-format` choices: text|json|stream-json；
        //   `--permission-mode` choices: default|accept_edits|bypass_permissions|dont_ask|auto；
        //   `-m/--model`、`-r/--resume <id>`。
        const args = ['-p', prompt, '-o', 'stream-json'];
        // ⚠️ qwen 没有「只读 / plan」档 —— plan 落回 default，
        // 不谎称只读（P4-5 的教训：不落地的权限承诺是假保障）。
        const mode =
          ctx.permissionMode === 'acceptEdits'
            ? 'accept_edits'
            : ctx.permissionMode === 'bypassPermissions'
              ? 'bypass_permissions'
              : 'default';
        args.push('--permission-mode', mode);
        if (ctx.model) args.push('-m', ctx.model);
        if (ctx.resumeToken) args.push('-r', ctx.resumeToken);
        /* B2：`qwen --help` 原文有 `--reasoning-effort <level>`、
           `--append-system-prompt <text>`、`--mcp-config <config>`。
           档位值由模型目录约束，不在这里再猜一份合法值清单。 */
        if (ctx.reasoningEffort) args.push('--reasoning-effort', ctx.reasoningEffort);
        if (ctx.systemPrompt?.trim()) {
          args.push('--append-system-prompt', ctx.systemPrompt.trim());
        }
        // MCP 走与 qoder 同一份零写入分发文件；qwen 是 Claude Code 分支，
        // `--mcp-config` 接受 JSON 文件（help A 级；实机登录态未验）。
        args.push(...mcpArgsFor('qwen'));
        /* B7：自定义子代理。空定义一个 flag 都不发，argv 与加功能前逐字节一致；
           非空时下发 `--agents {name:{description,prompt}}`（A 级实测形状）。 */
        if (ctx.customSubagents?.length) {
          args.push('--agents', serializeAgentsFlag(ctx.customSubagents));
        }
        return args;
      },
      appendSystemPrompt: true,
      customSubagents: true,
      parse: 'jsonl',
      mapLine: mapClaudeCodeLine,
      extractResumeToken: obj => {
        const o = obj as { type?: string; subtype?: string; session_id?: unknown };
        return o.type === 'system' && o.subtype === 'init' && typeof o.session_id === 'string'
          ? o.session_id
          : null;
      },
    },
    // 登录态：两个历史凭据位置都认。
    //  - `~/.qwen/oauth_creds.json`：gemini-cli 分支同构推断的旧路径，QwenLM 官方仓库
    //    issue #2795 也用它作「删除 OAuth 凭据」的判据（结案说明旧 OAuth 浏览器路径
    //    已被 provider setup 流程取代，但文件在已登录机器上仍可能存在）。
    //  - `~/.qwen/qoder_oauth_creds.json`：本机 1.0.0-preview.2 实测的真实路径。
    //    文件里 accounts.global 带 accessToken/refreshToken 等键，且
    //    `qwen --list-models` 能列出 Qwen4-Max / Qwen3.8-Max / Qwen3.8-Flash。
    // 只做「文件在不在」的低成本检查，不读 token 值、不发真实请求；命中任一即
    // 「已检测到凭据（未校验）」。缺任一不再把已登录用户误报成 needs-auth。
    extraPaths: ['%USERPROFILE%\\.qwen\\bin\\qwen', '%USERPROFILE%\\.qwen\\bin'],
    authFiles: ['.qwen/oauth_creds.json', '.qwen/qoder_oauth_creds.json'],
    login: {
      // 2026-12-25 本机实测（1.0.0-preview.2）：无 login/auth 子命令，无参交互
      // 弹「Connect a Provider」TUI 菜单（6 种 provider），/auth 可重新认证换号。
      command: 'qwen',
      args: [],
      ptyRequired: true,
      note: '无参交互菜单选 provider（Qoder / Qwen Account / Qwen Cloud / ModelStudio / 其它 / 自定义）；已登录时敲 /auth 可换账号',
      checkedAt: '2026-12-25',
      checkedFrom: '本机 qwen 1.0.0-preview.2 PTY 实测（Connect a Provider 菜单 + 未登录报错 Run /auth to sign in again）',
    },
  },

  // ── Grok Build（2026-12-01 接入）────────────────────────────────
  {
    descriptor: {
      id: 'grok',
      name: 'Grok Build',
      vendor: 'xAI',
      kind: 'cli',
      family: 'grok',
      familyName: 'Grok',
      surface: 'cli',
      region: 'intl',
      regionName: '国际',
      authScope: 'x.ai',
      authScopeName: 'xAI 账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['thinking', 'tool', 'usage', 'cost'],
      description: 'xAI Grok Build 终端 Agent，经本机 grok CLI 单轮模式接入',
      icon: 'grok',
      color: '#1A1A1A',
      command: 'grok',
      installHint:
        '官方安装脚本为 Unix 版（curl -fsSL https://x.ai/cli/install.sh | bash）；Windows 官方命令未核实到，装好后运行 grok login',
    },
    cli: {
      bin: 'grok',
      buildArgs: (prompt, ctx) => {
        // 依据：本机 1.0.70 `grok --help` 实测 ——
        //   `-p/--single <PROMPT>` 单轮、打印结果后退出；
        //   `--output-format` choices: plain|json|streaming-json|streaming-messages-json；
        //   `--permission-mode` choices: default|acceptEdits|auto|dontAsk|bypassPermissions|plan；
        //   `-m/--model`、`-r/--resume [id]`。
        // `--no-auto-update` 是隐藏 flag（`--help` 不列），但本机 1.0.70 实测接受：
        //   自动化调用必须显式关掉后台更新检查，否则 x.ai / storage.googleapis.com
        //   不可达时会在启动阶段拖住甚至挂起（Hermes grok skill 的自动化规则同款）。
        // 放在 prompt 之后：verify-agent-line-mappers 钉住 args[0] === '-p'。
        const args = ['-p', prompt, '--no-auto-update', '--output-format', 'streaming-json'];
        const mode =
          ctx.permissionMode === 'plan'
            ? 'plan'
            : ctx.permissionMode === 'acceptEdits'
              ? 'acceptEdits'
              : ctx.permissionMode === 'bypassPermissions'
                ? 'bypassPermissions'
                : 'default';
        args.push('--permission-mode', mode);
        if (ctx.model) args.push('-m', ctx.model);
        if (ctx.resumeToken) args.push('-r', ctx.resumeToken);
        /* B2：`grok help` 原文有 `--reasoning-effort <EFFORT>`（别名 --effort）
           与 `--rules <RULES>` = "Extra rules to append to the system prompt"。
           后者是**追加**，所以用 `--rules` 带人设；`--system-prompt-override`
           会抹掉 grok 自己的原生提示，不用。 */
        if (ctx.reasoningEffort) args.push('--reasoning-effort', ctx.reasoningEffort);
        /* 必须用 `--rules=<值>` 等号形式：人设以 `---` 开头（withUserIdentity
           追加的分隔线），空格形式下 clap 会把 `---\n用户信息…` 当成 flag，
           grok 1.0.70 实测直接 `unexpected argument` 退出码 2；等号形式可用。 */
        if (ctx.systemPrompt?.trim()) args.push(`--rules=${ctx.systemPrompt.trim()}`);
        /* 不传 `--include-partial-messages`：`grok help` 明确写了
           "Only affects --output-format streaming-messages-json"。我们用的是
           `streaming-json`（NDJSON，一条 ACP session update 一行），那个 flag
           在这里是**空转**，加了反而让人以为已开增量。 */
        return args;
      },
      // `--rules` 是追加语义，不是覆盖；见上面 buildArgs 注释。
      appendSystemPrompt: true,
      parse: 'jsonl',
      // 成功流未实测（本机未登录），映射依据见 createGrokMapper 的注释。
      createMapper: () => createGrokMapper(),
      extractResumeToken: obj => {
        const o = obj as { session_id?: unknown; sessionId?: unknown };
        const id = o.session_id ?? o.sessionId;
        return typeof id === 'string' ? id : null;
      },
    },
    authEnvs: ['XAI_API_KEY'],
    // 官方安装脚本把二进制放在 ~/.grok/bin（本机实测 grok.exe / grok-1.0.70.exe），
    // 同时它也会把该目录写进用户 PATH。两处都认，PATH 被清掉的场景仍能找到。
    extraPaths: ['%USERPROFILE%\\.grok\\bin'],
    // 本机实测：~/.grok/auth.json.lock 存在但没有 auth.json ⇒ 未登录。
    authFiles: ['.grok/auth.json'],
  },
  // ── Devin CLI（2026-12-21 接入，原 comingSoon 占位转正，id 沿用 'devin-cli'）──
  {
    descriptor: {
      id: 'devin-cli',
      name: 'Devin CLI',
      vendor: 'Cognition',
      kind: 'acp',
      // Devin 只有国际服务（无国内版），账号体系独立 → 单条目族。
      family: 'devin',
      familyName: 'Devin',
      surface: 'acp',
      region: 'intl',
      regionName: '国际站',
      authScope: 'devin',
      authScopeName: 'Devin 账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      // 本机实测：agent_thought_chunk / tool_call+tool_call_update / usage_update 均原生流式。
      eventCapabilities: ['thinking', 'tool', 'usage'],
      description: 'Cognition 官方编码 Agent，走 devin acp（stdio JSON-RPC）接入；本地 CLI 与 Devin 云共用账号',
      icon: 'devin',
      color: '#3969CA',
      command: 'devin',
      installHint:
        '官方安装器（Windows 在 PowerShell 运行 irm https://static.devin.ai/cli/setup.ps1 | iex），装好后运行 devin auth login 完成登录',
    },
    /* 2026-12-21 本机 A 级实测（devin 3000.17.27，Devin Free）：
       - `devin acp` 是官方 ACP stdio server（initialize 回 protocolVersion 1、loadSession true）；
       - session/new 回 sessionId + modes(accept-edits/smart/ask/plan/bypass，无 normal) + configOptions(mode/model)；
       - session/prompt 流式 agent_thought_chunk / agent_message_chunk / tool_call(_update) / usage_update；
       - session/load 可续接；set_config_option 切 model/mode 生效并回 config_option_update / current_mode_update；
       - 注意：accept-edits 下写操作不触发 session/request_permission（审批靠 mode 而非逐次弹卡）；
       - `--process-model in-process`：不依赖共享后台 daemon，进程树清理才彻底（实测 daemon 不常驻，仍显式钉死）。 */
    acp: { args: ['acp', '--process-model', 'in-process'] },
    // 模型可在会话内切（实测 set_config_option(model) 生效并回 config_option_update）。
    modelSelection: 'client',
    // 官方安装器落到 %LOCALAPPDATA%\devin\cli\bin（本机实测不在 PATH）。
    extraPaths: ['%LOCALAPPDATA%\\devin\\cli\\bin'],
    // 登录态：devin auth login 写 %APPDATA%\devin\credentials.toml（含 windsurf_api_key）。
    authFiles: ['AppData/Roaming/devin/credentials.toml'],
    login: {
      // 2026-12-25 本机实测：`devin auth login --help` = Log in to Devin。
      command: 'devin',
      args: ['auth', 'login'],
      note: '重新登录覆盖 %APPDATA%\\devin\\credentials.toml；远程会话可加 --force-manual-token-flow 手动粘贴 token',
      checkedAt: '2026-12-25',
      checkedFrom: '本机 devin auth login --help（Log in to Devin；--force-manual-token-flow）',
    },
  },
  // ── 2026-12-24 四家 comingSoon 占位转正（全部 ACP-first，id 沿用占位期命名）──
  // GitHub Copilot CLI（2026-12-23 本机 A 级实测 1.0.129，npm @github/copilot）：
  // - ACP 入口 `copilot --acp --stdio`；initialize.authMethods[0]._meta['terminal-auth'].args = ['login']；
  // - BYOK：$COPILOT_HOME/providers.json（默认 ~/.copilot/providers.json），
  //   provider `apiKeyCommand` 实测可执行 `node -e "console.log(process.env.OPC_CHANNEL_KEY_...)"` 取到密钥；
  // - 模型选项值是 `opc-<provider>/<model>`（即 provider/model 形式），`set_config_option` 切模型生效 ——
  //   前提是不传 `--model` 启动参数（2026-12-23 实测：传了 --model 会把模型钉死，set_config_option 返回 ok 但 current 不变）；
  //   所以这里绝不往 acp.args 写死 `--model`，模型统一走 v2 会话内 `set_config_option` 下发。
  // - 权限 mode 取值是 URL（.../session-modes#agent|#plan|#autopilot），`pickAcpModeValue` 不强行猜；
  // - 事件流实测：agent_message_chunk / tool 系列 / usage_update（含 token 用量）均正常回 end_turn。
  {
    descriptor: {
      id: 'copilot-cli',
      name: 'GitHub Copilot CLI',
      vendor: 'GitHub · Microsoft',
      kind: 'acp',
      family: 'github-copilot',
      familyName: 'GitHub Copilot',
      surface: 'acp',
      region: 'intl',
      regionName: '国际站',
      authScope: 'github-copilot',
      authScopeName: 'GitHub 账号（Copilot 订阅或 BYOK 通道）',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['tool', 'usage'],
      description: 'GitHub 官方终端编码 Agent，走 copilot --acp --stdio 接入；支持 Copilot 订阅登录或自定义模型通道 BYOK',
      icon: 'copilot-cli',
      color: '#6e40c9',
      command: 'copilot',
      installHint:
        '官方仓库 github.com/github/copilot-cli 提供安装脚本与安装包（@github/copilot）；本机若装 VS Code，注意避免误用其 copilot-shim 垫片',
    },
    acp: { args: ['--acp', '--stdio'] },
    login: {
      command: 'copilot',
      args: ['login'],
      ptyRequired: true,
      note: '在终端里按提示完成 GitHub 授权；也可直接用「模型与连接 → 模型通道」写 BYOK provider（providers.json）',
      checkedAt: '2026-12-23',
      checkedFrom:
        '本机 copilot --help 含 login 子命令（Authenticate with Copilot）；ACP initialize authMethods[0]._meta.terminal-auth.args=["login"]（1.0.129 实测）',
    },
    // 标准 npm 全局目录；resolveAcpBin 对该 id 额外跳过 VS Code 的 copilot-shim 目录
    extraPaths: ['%APPDATA%\\npm', '%USERPROFILE%\\.copilot\\bin'],
    // 凭据存系统钥匙串或 ~/.copilot（providers.json 是配置不是凭据），不拿 config 文件冒充登录态
    modelSelection: 'client',
    probeBudgetMs: 45000,
  },
  // CodeBuddy Code（2026-12-23 本机实测 2.191.1）：
  // - ACP 入口 `codebuddy --acp`；与 workbuddy（SDK 内置通道）共用 codebuddy 系二进制，但配置根
  //   是 ~/.codebuddy（CODEBUDDY_CONFIG_DIR 可覆盖），账号体系与登录入口独立 → 按 A68 独立成 Agent；
  // - BYOK 实测只认环境变量 CODEBUDDY_API_KEY + CODEBUDDY_BASE_URL（models.json 写 apiKey/url 字面量
  //   会报 Authentication required）；models.json 只负责声明模型 `{id,name,vendor}`，ACP 模型值是 `custom-local:<id>`；
  // - set_config_option(model, 'custom-local:<id>') 实测切换生效，请求 model 字段为裸 `<id>`；
  // - --help 无 login 子命令（authMethods 为 iOA/external/internal/selfhosted）→ 不写未核实的 login 字段。
  {
    descriptor: {
      id: 'codebuddy-code',
      name: 'CodeBuddy Code',
      vendor: 'Tencent',
      kind: 'acp',
      family: 'codebuddy-code',
      familyName: 'CodeBuddy Code',
      surface: 'acp',
      region: 'cn',
      regionName: '中国站',
      authScope: 'codebuddy-code',
      authScopeName: 'CodeBuddy Code 账号或 CODEBUDDY_API_KEY',
      capabilities: ['chat', 'code', 'write', 'tools'],
      // 实测有 agent_message_chunk / config_option_update / session_info_update，无 usage_update
      eventCapabilities: ['tool'],
      description:
        '腾讯 CodeBuddy Code 独立 CLI（~/.codebuddy 配置根），走 codebuddy --acp 接入；与 WorkBuddy 内置 SDK 通道账号与模型清单独立',
      icon: 'codebuddy-code',
      color: '#1D9E75',
      command: 'codebuddy',
      installHint:
        'CodeBuddy 官网 www.codebuddy.cn 或官方仓库 cnb.cool/codebuddy/codebuddy-code 获取 CLI（命令 codebuddy / cbc）',
    },
    acp: { args: ['--acp'] },
    authEnvs: ['CODEBUDDY_API_KEY'],
    credential: {
      keyEnv: ['CODEBUDDY_API_KEY'],
      baseUrlEnv: 'CODEBUDDY_BASE_URL',
      hint: 'BYOK 模型通道会同时写入 models.json 模型清单并注入这两个变量；单独填写 Key 时请一并填 API 地址',
    },
    extraPaths: ['%LOCALAPPDATA%\\codebuddy\\bin'],
    modelSelection: 'client',
    probeBudgetMs: 45000,
  },
  // MiMo Code（2026-12-23 本机实测 0.1.18）：
  // - ACP 入口 `mimo acp`；默认配置 ~/.config/mimocode/mimocode.jsonc（MIMOCODE_HOME 覆盖时读
  //   $MIMOCODE_HOME/config/mimocode.jsonc，本机 probe4 已实测两条路径）；
  // - provider 写 `{ npm:'@ai-sdk/openai-compatible', options:{ baseURL, apiKey:'{env:VAR}' }, models }`，
  //   模型引用 `opc-<id>/<model>`，set_config_option 切换实测生效；
  // - 严格 schema：顶层多 `__opcChannels` 直接报 Configuration is invalid，故通道写入不写元数据（仿 DevEco）；
  // - 事件流实测有 agent_message_chunk / usage_update / end_turn + usage。
  {
    descriptor: {
      id: 'mimo-code',
      name: 'MiMo Code',
      vendor: '小米',
      kind: 'acp',
      family: 'xiaomi-mimo',
      familyName: 'MiMo',
      surface: 'acp',
      region: 'cn',
      regionName: '中国站',
      authScope: 'mimo-code',
      authScopeName: 'MiMo Code 登录凭据（~/.local/share/mimocode/auth.json）',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['tool', 'usage'],
      description: '小米 MiMo 终端编码 Agent，走 mimo acp 接入；支持官方登录与 OpenAI 兼容模型通道写配置',
      icon: 'mimo-code',
      color: '#BA7517',
      command: 'mimo',
      installHint:
        '小米 MiMo 官方安装脚本（mimo.xiaomi.com/mimocode）默认装到 %USERPROFILE%\\.mimocode\\bin，装好后运行 mimo auth login',
    },
    acp: { args: ['acp'] },
    login: {
      command: 'mimo',
      args: ['auth', 'login'],
      ptyRequired: true,
      note: '可选追加服务商地址 url（mimo auth login [url]）；登录态写入 ~/.local/share/mimocode/auth.json',
      checkedAt: '2026-12-23',
      checkedFrom: '本机 mimo auth login --help（0.1.18）：Usage: mimo auth login [url]；mimo auth list 显示凭据路径',
    },
    authFiles: ['.local/share/mimocode/auth.json'],
    extraPaths: ['%USERPROFILE%\\.mimocode\\bin'],
    modelSelection: 'client',
    probeBudgetMs: 45000,
  },
  // MiniMax Code（2026-12-23 本机实测 0.8.2，包 @minimax-ai/code）：
  // - ACP 入口 `mcode acp`；数据根 ~/.minimax（MINIMAX_DATA_DIR 覆盖），配置 config.yaml；
  // - BYOK provider 用 npm '@ai-sdk/anthropic'（实测打 /v1/messages，x-api-key 鉴权），
  //   options.apiKey 只认明文（{env:}/${} 占位均 Authentication required，与 Qwen 同类明文特例），
  //   且 config.yaml 必须写 `defaultModel: opc-<id>/<model>` 才能通过未登录态初始化；
  // - 顶层 `__opcChannels` 元数据实测被容忍 → 走标准 stampMeta 归属；
  // - ACP 模型选项值是 `m:opc-<id>:<model>:u`，set_config_option 切到该值实测生效；
  // - 权限配置项 id 为 permissionMode（category `_permission`）而非 `mode`，当前权限档不会下发（如实不写强制承诺）；
  // - 事件流实测有 agent_message_chunk / config_option_update / session_info_update，end_turn 带 usage。
  {
    descriptor: {
      id: 'minimax-code',
      name: 'MiniMax Code',
      vendor: 'MiniMax',
      kind: 'acp',
      family: 'minimax-code',
      familyName: 'MiniMax Code',
      surface: 'acp',
      region: 'cn',
      regionName: '中国站',
      authScope: 'minimax-code',
      authScopeName: 'MiniMax Code 账号（mcode login，--region cn/global）',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['tool'],
      description:
        'MiniMax 官方编码 Agent，走 mcode acp 接入；支持 mcode login 订阅登录或 Anthropic 协议模型通道写配置（config.yaml）',
      icon: 'minimax-code',
      color: '#993556',
      command: 'mcode',
      installHint: 'MiniMax Code 官方包 @minimax-ai/code（官网 www.minimaxi.com）；装好后运行 mcode login 完成登录',
    },
    acp: { args: ['acp'] },
    login: {
      command: 'mcode',
      args: ['login'],
      ptyRequired: true,
      note: '可加 --region cn 或 --region global 指定站点，加 --no-browser 走终端授权码',
      checkedAt: '2026-12-23',
      checkedFrom: '本机 mcode login --help（0.8.2）：Usage: mcode login [options] --region <cn|global> --no-browser',
    },
    authFiles: ['.minimax/auth/prod/cn/mcode-public/auth.json'],
    authFileBaseEnv: 'MINIMAX_DATA_DIR',
    authFileBaseDir: '.minimax',
    extraPaths: ['%USERPROFILE%\\.minimax-code'],
    modelSelection: 'client',
    probeBudgetMs: 45000,
  },
];

/**
 * 安装来源表（A71）。
 *
 * ## 为什么单独一张表，而不是塞进上面 14 个 descriptor
 *
 * 这 14 条 `installHint` 原来是**散文**，把三件不同的事混成一句：安装命令、
 * 登录步骤、环境变量。典型如 codex 的
 * `npm i -g @openai/codex，然后 codex login` —— 界面只能整句显示，
 * 用户不知道哪半截该粘到终端、哪半截是装完之后的事。
 *
 * 拆成结构化字段后，每段只有一个用途：`command` 整行可复制、`note` 是装完之后
 * 的动作、`url` 是核实过的官方页。**只复制不代跑**的理由见 PLAN-AGENT-INSTALL §3。
 *
 * 单独放一张表还有个实际好处：这张表是"往用户机器装东西"的唯一入口，
 * 审计时只看这一处就够；散在 14 个长块里，改一次要翻 1600 行。
 *
 * ## 核实记录（2026-10-22）
 *
 * `checkedAt` / `checkedFrom` 不是装饰：这些链接会烂，烂了要能被
 * `verify:install-meta` 的时效断言逼着有人去看。核实方式有三种，
 * 写在各条的 `checkedFrom` 里：
 *   - npm registry `GET /<pkg>/latest` 实查版本与 homepage
 *   - 官网页面实读（WebFetch），逐字抄下安装命令
 *   - 安装脚本 URL 直连 200
 *
 * ⚠️ 核实过程中**推翻了我自己方案里的两个判断**（原方案写 installer 4 条、script 2 条）：
 *   - **Cursor**：原以为只有桌面安装器，实际官网给的是 PowerShell 脚本
 *     `irm 'https://cursor.com/install?win32=true' | iex`（cursor.com/cli 实读）。
 *   - **Qoder**：同上，官网给 `irm https://qoder.com/install.ps1 | iex`（qoder.com/cli 实读）。
 *   所以现在是 **script 4 条、installer 只剩 zcode 一条**。这就是"必须实查"的价值 ——
 *   凭印象写会把两条有命令的写成"只能下安装器"，白白让用户多点三次。
 *
 * ## 宁可缺，不许假
 *
 * `zcode` 与 `hermes` **没有 `url`**：zcode 只通过 ZCode 桌面版分发（本应用不代管
 * 它的引擎与模型配置），hermes 我们没核实到可信的公开下载页。这两条界面上
 * **不画按钮**，只写说明 —— 画一个点下去 404 的按钮比不画更糟。
 */
const CHECKED = '2026-10-22';

const INSTALL_INFO: Record<string, AgentInstall> = {
  // ── 不需要安装：缺的是登录 / Key ──────────────────────────────
  workbuddy: {
    method: 'key',
    requires: 'none',
    // 2026-10-31：SDK 自带的 CLI 已随安装包分发（asarUnpack，见
    // electron-builder.yml），bootstrap.cjs 会把它注入 CODEBUDDY_CODE_PATH。
    // 所以打包版不再要求用户另装 CLI，缺的只是登录。
    note: '走内置 SDK（CLI 已随应用分发）；点「去登录」在应用内完成一次授权即可（登录态独立保存，桌面端登录不受影响，也不会互相覆盖）；也可在下方「凭据配置」填 CODEBUDDY_API_KEY',
    checkedAt: CHECKED,
    checkedFrom: '官方双版本产品配置（A68 已核：productName / networkEnvironment）',
  },
  doubao: {
    method: 'key',
    requires: 'none',
    note: '不需要安装：只缺 ARK_API_KEY（火山方舟控制台获取）',
    checkedAt: CHECKED,
    checkedFrom: '后端只需 ARK_API_KEY，走 https 直连（A68 端点已核）',
  },
  kimicode: {
    method: 'key',
    requires: 'none',
    note: '不需要安装：只缺 MOONSHOT_API_KEY（platform.moonshot.cn 获取）',
    checkedAt: CHECKED,
    checkedFrom: '后端只需 MOONSHOT_API_KEY，走 https 直连（A68 端点已核）',
  },

  // ── 桌面安装器：CLI 随 IDE 分发 ──────────────────────────────
  trae: {
    method: 'installer',
    url: 'https://www.trae.com.cn/',
    requires: 'none',
    // A119：这条 note 以前写的是「装 Trae IDE 后在 IDE 内安装命令行工具」，
    // 读起来像「装完 IDE 就有 CLI」—— 实际不是：IDE 附带的 `trae-cn` 是
    // VS Code 系 IDE 启动器（参数是「要打开的路径」），`traecli exec` 这种
    // agent 用法它会当成路径去开窗口。真正的 traecli 是另一件独立分发物。
    note: 'Trae IDE 本身不含 agent CLI：需另装 traecli（企业版旗舰套餐），装完运行 traecli login',
    checkedAt: CHECKED,
    checkedFrom:
      'trae.com.cn 官网实读（2026-10-22，标题 TRAE｜你的 AI 开发工程师）；CLI 参数与套餐限制见 docs.trae.cn/cli_command-line-parameters；A119 本机实读 bin/trae-cn.cmd 与 resources/app/out/cli.js 确认其为 IDE 启动器',
  },

  // ── npm 全局包：要求本机有 Node ──────────────────────────────
  codex: {
    method: 'npm',
    pkg: '@openai/codex',
    command: 'npm i -g @openai/codex',
    url: 'https://github.com/openai/codex',
    requires: 'node',
    note: '装完运行 codex login 登录',
    checkedAt: CHECKED,
    checkedFrom: 'npm registry 实查 @openai/codex@0.163.0，homepage 指向该仓库',
  },
  gemini: {
    method: 'npm',
    pkg: '@google/gemini-cli',
    command: 'npm i -g @google/gemini-cli',
    url: 'https://github.com/google-gemini/gemini-cli',
    requires: 'node',
    note: '装完设置 GEMINI_API_KEY，或运行 gemini 走浏览器登录',
    checkedAt: CHECKED,
    checkedFrom: 'npm registry 实查 @google/gemini-cli@0.65.0，homepage 指向该仓库',
  },
  opencode: {
    method: 'npm',
    pkg: 'opencode-ai',
    command: 'npm i -g opencode-ai',
    url: 'https://opencode.ai',
    requires: 'node',
    note: '装完至少配置一个 provider 的 API Key',
    checkedAt: CHECKED,
    checkedFrom: 'npm registry 实查 opencode-ai@1.19.3（无 homepage 字段，站点另测 200）',
  },
  deveco: {
    method: 'npm',
    pkg: '@deveco/deveco-code',
    command: 'npm i -g @deveco/deveco-code',
    // url 指向官方仓库（npm 包页只是 README 镜像，没有额外信息）。
    // gitcode.com 因此进了 INSTALL_HOSTS —— 它是华为 OpenHarmony SIG 的官方托管点，
    // 不是新开一家第三方站点。
    url: 'https://gitcode.com/openharmony-sig/deveco-code',
    requires: 'node',
    note: '装完运行 deveco auth login 登录华为账号；鸿蒙编译/真机调试另需 DevEco Studio 与 DEVECO_HOME（本期不接）',
    checkedAt: '2026-12-13',
    checkedFrom: '本机 deveco --help / npm ls -g 实测 0.3.1-stable；仓库树与 README 实读',
  },
  pi: {
    method: 'npm',
    pkg: '@earendil-works/pi-coding-agent',
    command: 'npm i -g @earendil-works/pi-coding-agent',
    url: 'https://github.com/earendil-works/pi',
    requires: 'node',
    note: '装完在交互模式用 /login，或设置 provider 的 API Key',
    checkedAt: CHECKED,
    checkedFrom: 'npm registry 实查 @earendil-works/pi-coding-agent@1.4.0',
  },
  claude: {
    method: 'npm',
    pkg: '@anthropic-ai/claude-code',
    command: 'npm i -g @anthropic-ai/claude-code',
    url: 'https://github.com/anthropics/claude-code',
    requires: 'node',
    // 原来这条的 installHint 写的是「需要登录」，被摆在"接入说明"里，
    // 新用户会以为要装。现在安装归安装、登录归这里。
    note: '装完运行 claude auth login（或设置 ANTHROPIC_API_KEY / 中转站 Key）',
    checkedAt: '2026-12-27',
    checkedFrom: '本机 claude 2.1.358 `claude auth --help`（login / logout / status）',
  },

  // ── 厂商 PowerShell 脚本：只在终端里由用户自己跑 ──────────────
  antigravity: {
    method: 'script',
    command: 'irm https://antigravity.google/cli/install.ps1 | iex',
    url: 'https://antigravity.google/docs/getting-started?tab=cli',
    requires: 'powershell',
    note: '装完先交互运行一次 agy 完成 Google 登录',
    checkedAt: CHECKED,
    checkedFrom: '官方文档 Get Started 页实读，命令逐字抄录；脚本 URL 与定义里的一致',
  },
  kimicli: {
    method: 'script',
    command: 'irm https://code.kimi.com/kimi-code/install.ps1 | iex',
    url: 'https://code.kimi.com/kimi-code',
    requires: 'powershell',
    note: '装完运行 kimi login（device-code 登录）',
    checkedAt: CHECKED,
    checkedFrom: '安装脚本 URL 直连 200；页面本身对爬虫返 403，未逐字比对命令',
  },
  cursor: {
    method: 'script',
    command: "irm 'https://cursor.com/install?win32=true' | iex",
    url: 'https://cursor.com/cli',
    requires: 'powershell',
    note: '装完运行 cursor-agent login；会落到 %LOCALAPPDATA%\\cursor-agent',
    checkedAt: CHECKED,
    checkedFrom: 'cursor.com/cli 实读，页面 PowerShell 区块逐字给出该命令（含单引号）',
  },
  qoder: {
    method: 'script',
    command: 'irm https://qoder.com/install.ps1 | iex',
    url: 'https://qoder.com/cli',
    requires: 'powershell',
    note: '装完运行 qodercli login',
    checkedAt: CHECKED,
    checkedFrom: 'qoder.com/cli 实读，页面 Windows PowerShell 区块逐字给出该命令',
  },

  // ── 没有命令行安装方式 ────────────────────────────────────
  zcode: {
    method: 'installer',
    requires: 'none',
    // 故意不给 url：ZCode 只随桌面版分发，本应用不代管它的引擎与模型配置。
    // 核实不到可信的独立下载页，就不画按钮（画一个 404 比不画更糟）。
    note: '随 ZCode 桌面版分发，没有命令行安装方式；装完把引擎软链到 PATH（本应用不代管它的模型配置）',
    checkedAt: CHECKED,
    checkedFrom: '本机 ~/.zcode 为桌面版留下的配置；未找到可核实的独立下载页',
  },
  'deepseek-harness': {
    method: 'installer',
    requires: 'none',
    // 不给 url：没有核实到可写进白名单的独立下载页，界面不画「去下载」。
    // 本机桌面版已实测能作为 node 解释器跑内置 cli.js 的 ACP profile
    // （2026-11-24 探针）；安装目录由官方安装器决定，OPC 从快捷方式反推。
    note: '安装 DeepSeek Harness 桌面版后即可被 OPC 发现；无需 PATH，OPC 从桌面快捷方式反推安装目录并通过 ACP profile 接入',
    checkedAt: '2026-11-24',
    checkedFrom:
      '本机桌面版实测：exe 以 ELECTRON_RUN_AS_NODE=1 启动 dsh-desktop-host 内置 cli.js 的 ACP profile；未核实到可公开给出的独立下载页，故不画按钮',
  },
  hermes: {
    method: 'unknown',
    requires: 'none',
    note: '需要 hermes-acp 可执行文件；本应用未收录可核实的官方安装入口',
    checkedAt: CHECKED,
    checkedFrom: '定义里只有 extraPaths（%LOCALAPPDATA%\\hermes\\bin），没有官方 URL',
  },
  qwen: {
    method: 'npm',
    pkg: '@qwen-code/qwen-code',
    command: 'npm i -g @qwen-code/qwen-code',
    // url 指向 GitHub 仓库而不是 npmjs 包页：`INSTALL_HOSTS` 里 github.com 是
    // 既有白名单成员（codex / gemini / pi 同款），换成 npmjs 等于为一个包页
    // 新开一条白名单口子 —— 那个页面本身也只是 README 的镜像，没有额外信息。
    url: 'https://github.com/QwenLM/qwen-code',
    requires: 'node',
    note: '官方 npm 包（2026-12-01 核实 latest 0.29.1，bin 名 qwen）；装完运行 qwen 登录',
    checkedAt: '2026-12-01',
    checkedFrom:
      'npm view @qwen-code/qwen-code version/bin/repository.url 实查（0.29.1，bin=qwen，仓库 QwenLM/qwen-code）；本机已装 1.0.0-preview',
  },
  grok: {
    method: 'unknown',
    requires: 'none',
    // 不画「去下载」：只核实到 Unix 安装脚本（~/.grok/README.md），
    // Windows 官方命令没有可信来源，画一个按钮等于给一个可能 404 的承诺。
    note: '官方安装脚本仅核实到 Unix 版（curl -fsSL https://x.ai/cli/install.sh | bash）；Windows 官方入口未核实，本机已装在 ~/.grok/bin；装完运行 grok login 或设 XAI_API_KEY',
    checkedAt: '2026-12-01',
    checkedFrom: '~/.grok/README.md 的 Install 段实读（只有 curl/bash 一种）；Windows 命令未找到',
  },
  // 2026-12-21 接入 Devin CLI（Cognition）。官方安装器是 PowerShell 脚本
  // （Windows）与 curl|bash（macOS/Linux）；Windows 这条本机已实跑。
  // 官方注明必须 PowerShell —— Git Bash / CMD 跑不了，所以 requires 写 powershell。
  'devin-cli': {
    method: 'script',
    command: 'irm https://static.devin.ai/cli/setup.ps1 | iex',
    url: 'https://static.devin.ai/cli/setup.ps1',
    requires: 'powershell',
    note: '装完运行 devin auth login 完成登录（凭据落在 %APPDATA%\\devin\\credentials.toml）；macOS/Linux 用 curl -fsSL https://cli.devin.ai/install.sh | bash',
    checkedAt: '2026-12-21',
    checkedFrom:
      '官方文档安装段 + 本机 PowerShell 实跑（devin 3000.17.27 已装且 devin auth status = Logged in）；脚本 URL 直连核实',
  },
  // 2026-12-24 四家 ACP Agent 的 install 统一标 installer（官方页 + 说明）：
  // verify:install-meta 规则禁止 kind:'acp' 标 npm，而四家官方主安装方式均为 npm 全局包
  // 或脚本（跨平台形态不一），标 installer 并给已核实 200 的官方页 + 完整安装/登录说明最诚实。
  'copilot-cli': {
    method: 'installer',
    url: 'https://github.com/github/copilot-cli',
    requires: 'none',
    note: '官方安装方式：npm 全局包 @github/copilot（bin 名 copilot），官方仓库 README 另附各平台安装脚本。装完运行 copilot login 登录 GitHub；也可在模型通道写 BYOK（~/.copilot/providers.json）免订阅登录。注意：VS Code 的 copilot-shim 目录可能抢占 PATH，本应用已自动跳过它。',
    checkedAt: '2026-12-23',
    checkedFrom:
      'npm view @github/copilot（1.0.129，bin copilot=npm-loader.js，homepage github.com/github/copilot-cli）；官方页 https://github.com/github/copilot-cli 直连 200；本机已实装到 E:\\AI\\copilot-cli 并跑通 ACP',
  },
  'codebuddy-code': {
    method: 'installer',
    url: 'https://www.codebuddy.cn/',
    requires: 'none',
    note: '官方 npm 包 @tencent-ai/codebuddy-code（提供 codebuddy / cbc / codebuddy-code 多个 bin），官网亦提供安装器。本机 ~/.codebuddy 配置根独立；登录可用应用内 Key 配置（CODEBUDDY_API_KEY + CODEBUDDY_BASE_URL）或模型通道 BYOK（自动写 models.json 并注入环境变量）。',
    checkedAt: '2026-12-23',
    checkedFrom:
      'npm view @tencent-ai/codebuddy-code（2.191.6，homepage cnb.cool/codebuddy/codebuddy-code）；官网 https://www.codebuddy.cn/ 与仓库页直连 200；本机 codebuddy.exe 2.191.1 实测 --acp 跑通 BYOK',
  },
  'mimo-code': {
    method: 'installer',
    url: 'https://mimo.xiaomi.com/mimocode',
    requires: 'none',
    note: '小米官方安装脚本默认把 mimo.exe 装到 %USERPROFILE%\\.mimocode\\bin 并加入 PATH（可用 MIMOCODE_INSTALL_DIR 改目录）。装完运行 mimo auth login 完成登录；也可在模型通道写 BYOK（~/.config/mimocode/mimocode.jsonc，走环境变量引用密钥）。',
    checkedAt: '2026-12-23',
    checkedFrom:
      '官网 https://mimo.xiaomi.com/mimocode 直连 200（页面含官方安装说明与 mimo.ico）；本机按官方脚本实装 0.1.18 到 E:\\AI\\mimocode 并跑通 ACP BYOK',
  },
  'minimax-code': {
    method: 'installer',
    url: 'https://www.minimaxi.com/',
    requires: 'none',
    note: '官方 npm 包 @minimax-ai/code（bin 名 mcode；本机官方安装器落在 ~/.minimax-code 并自带 mcode.cmd）。装完运行 mcode login（可加 --region cn|global）登录；BYOK 用 Anthropic 协议模型通道写 ~/.minimax/config.yaml（apiKey 为其 CLI 要求的明文特例）。',
    checkedAt: '2026-12-23',
    checkedFrom:
      'npm view @minimax-ai/code（bin mcode=cli.js，MIT）；官网 https://www.minimaxi.com/ 直连 200；本机 ~/.minimax-code 0.8.2 实测 mcode login --help 与 mcode acp BYOK 全链路',
  },
};

/**
 * 对外导出的定义表 = 原始定义 + 安装来源。
 *
 * 合并发生在模块加载时，而不是让每个消费方自己去查 `INSTALL_INFO` ——
 * 否则 registry / HTTP 层 / 验收脚本各查一次，迟早有一处忘掉。
 */
/**
 * **全量**定义表 = 15 条在用 + 4 条下架。
 *
 * 为什么下架条目仍留在 AGENT_DEFS 里：`verify-a150` 钉的是
 * `registry.list().length === AGENT_DEFS.length - RETIRED_AGENT_IDS.length`，
 * `verify-a105` 与事件模型闸门也要拿 trae/gemini 的 bin 与映射器做契约断言，
 * 历史会话还要能解析出名字。**「下架」由 registry 按名单跳过实现，
 * 不是从这张表里删掉。** 2026-12-09 把四条定义搬到 retired-defs.ts 时
 * 一度直接从这里移除，结果 verify:ui 断在 verify-event-model —— 记下来。
 */
export const AGENT_DEFS: AgentDefinition[] = [...RAW_DEFS, ...RETIRED_RAW_DEFS].map(def => {
  const install = INSTALL_INFO[def.descriptor.id];
  return install
    ? { ...def, descriptor: { ...def.descriptor, install } }
    : def;
});

/**
 * A150 / 2026-11-26：**暂时下架**的 Agent。
 *
 * 为什么是「下架」而不是「删定义」：Trae 的事件映射、argv 构造、安装说明全部
 * 按官方文档写，本机**从未实跑过一次**（真正的 `traecli` 要企业版旗舰套餐，
 * 本机只有 Trae IDE 附带的 VS Code 垫片）；Gemini / Kimi 开放平台 / 豆包是
 * 用户 2026-11-26 明确要求不再接入的。Kimi Code CLI 是另一条账号体系，
 * 用户明确要求保留，故不在名单内。删定义等于把「将来要恢复时核对什么」的依据
 * 一起扔掉，所以这里只把它们从可注册、可展示的链路里摘掉。
 *
 * 生效方式：注册表构造时跳过这些 id ⇒ 不进名册、不参与 `probeAll`、
 * `GET /api/agents/:id` 直接 404，「获取 Agent」页也不会出现；凭据列表同样
 * 跳过，设置页不再给它们留输入框。定义本身仍在 `AGENT_DEFS` 里，
 * 所以 `findDef('trae')` 照样能解析出名字（历史数据不会退化成裸 id）。
 *
 * **恢复方式：把 id 从这个数组里删掉，别处一行都不用改。**
 * Trae 恢复后第一件事是跑 `traecli exec --json "say hi"` 核对真实事件结构 ——
 * 现有映射一条都没被实测过。
 */
export const RETIRED_AGENT_IDS: readonly string[] = [
  'trae',
  'gemini',
  'doubao',
  'kimicode',
];

/** 下架判定：给名单/展示层用；`findDef()` 仍要能解析历史会话里的名字 */
export function isRetiredAgentId(id: string): boolean {
  return RETIRED_AGENT_IDS.includes(id);
}

/** 安装链接允许出现的主机白名单（`verify:install-meta` 断言用） */
export const INSTALL_HOSTS = [
  'github.com',
  'opencode.ai',
  'antigravity.google',
  'code.kimi.com',
  'cursor.com',
  'qoder.com',
  'www.trae.com.cn',
  // 2026-12-13 接入 DevEco Code 时新增：华为 OpenHarmony SIG 的官方代码托管点
  // （`@deveco/deveco-code` 的官方仓库）。与 github.com 同一性质，不是第三方下载站。
  'gitcode.com',
  // 2026-12-21 接入 Devin CLI 时新增：Cognition 官方安装脚本所在域
  // （https://static.devin.ai/cli/setup.ps1），不是第三方下载站。
  'static.devin.ai',
  // 2026-12-24 四家 ACP 转正新增的官方域名（均已直连核实 200）
  'www.codebuddy.cn',
  'mimo.xiaomi.com',
  'www.minimaxi.com',
] as const;

/** 按 id 快速查找 */
/**
 * 用户自建 Agent 的定义表（A114）。
 *
 * 启动时由 `server/index.ts` 调 `registerCustomDefs()` 灌入。之所以不并进
 * `AGENT_DEFS`：那份是**编译期常量**，而自建 Agent 是运行时从
 * `data/custom-agents.json` 读出来的 —— 用户可以随时增删，改完还要能热生效
 * （不必重启应用）。合成一份新数组等于每次增删都重新分配，而注册表那边
 * 也要跟着重建 Provider，反而不如显式注册。
 */
let customDefs: AgentDefinition[] = [];

/** 灌入自建 Agent 定义。重复调用以最后一次为准（设置页增删后重新灌） */
export function registerCustomDefs(defs: AgentDefinition[]): void {
  customDefs = defs;
}

/** 内置 + 自建。需要「全部 Agent」的地方用它，不要直接遍历 AGENT_DEFS */
export function allAgentDefs(): AgentDefinition[] {
  return [...AGENT_DEFS, ...customDefs];
}

export function findDef(id: string): AgentDefinition | undefined {
  // 自建在前：它的 id 带 `custom-` 前缀，不可能与内置条目撞名。
  // AGENT_DEFS 含下架条目，所以历史会话里的 id 也能解析出名字。
  return customDefs.find(d => d.descriptor.id === id)
    ?? AGENT_DEFS.find(d => d.descriptor.id === id);
}

/**
 * 这个 Agent 到底认不认「模型」这个参数（A151 / P3）。
 *
 * ## 为什么不查一张手写的表
 *
 * 因为手写的表一定会和代码分叉 —— 本轮 cursor 的漏接就是这么发生的：
 * `CATALOG_SOURCES` 是人维护的，`definitions.ts` 里的 `buildArgs` 也是，
 * 两边没有任何自动校验，于是「CLI 有枚举命令」和「我们接了」长期不是一回事。
 *
 * 这里改成**直接问代码本身**：拿两个不同的模型名各构造一次 argv，
 * 变了就是认、没变就是不认。判据来自真正要执行的那条路径，
 * 不是另一份描述。
 *
 * 实测（2026-10-30）：
 *   认 —— codex / gemini / opencode / claude / cursor / qoder / qoder-cn /
 *         pi / antigravity / kimicli
 *   不认 —— zcode（argv 里根本没有 model 位；它只读自己的配置）
 *   没有 cli 通道 —— workbuddy（SDK）/ hermes / doubao / kimicode
 */
export function agentAcceptsModel(id: string): boolean {
  const def = findDef(id);
  const cli = def?.cli;
  if (!cli) return false;
  const base = {
    sessionId: 'probe',
    prompt: 'probe',
    cwd: process.cwd(),
    permissionMode: 'bypassPermissions' as const,
  };
  try {
    const a = JSON.stringify(cli.buildArgs('probe', { ...base, model: '__opc_probe_a__' }));
    const b = JSON.stringify(cli.buildArgs('probe', { ...base, model: '__opc_probe_b__' }));
    return a !== b;
  } catch {
    // 构造不出 argv 就是「不确定」—— 不确定时不许给手动输入框，
    // 否则用户填了名字却传不下去，又是一个假控件。
    return false;
  }
}

/**
 * 由 Agent 定义推导它的工具事件来源（A100）。**纯函数**，可单测。
 *
 * ## 为什么需要这个函数
 *
 * 13 个 CLI 里 9 个吐 jsonl、1 个吐 json-object、3 个只有纯文本。前两类
 * 的事件是 CLI 自己声明的结构化输出；纯文本那 3 个是适配器按模式**解析**出来
 * 的。两者在界面上长得一模一样，但可信度差一个量级 —— 不区分，就等于把
 * 「我猜的」和「它说的」画成同一个样子。
 *
 * ## 判定顺序（从最可信往下）
 *
 * 1. `kind === 'sdk'` / `acp` / `http` 都是官方接口：SDK 走的是厂商 SDK，
 *    ACP 是正式协议，HTTP 是结构化接口 —— 都算 native。
 * 2. `cli` 看 `parse`：`jsonl` / `json-object` 是 CLI 自己吐的结构化输出；
 *    `text` 是适配器解析出来的，低一档。
 * 3. 其余（mock 等）返回 undefined —— **不猜**。UI 对 undefined 不标注。
 */
export function eventSourceOf(def: AgentDefinition | undefined): EventSource | undefined {
  if (!def) return undefined;
  if (
    def.descriptor.kind === 'sdk' ||
    def.descriptor.kind === 'acp' ||
    def.descriptor.kind === 'http'
  ) {
    return 'native';
  }
  if (def.cli) return def.cli.parse === 'text' ? 'parsed_text' : 'structured_cli';
  return undefined;
}
