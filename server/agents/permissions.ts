/**
 * 权限模式的**真实强制能力矩阵**。
 *
 * 为什么需要这个文件：`permissionMode` 一直是个「声明式」参数 —— 前端传下去，
 * 但并不是每个适配器都会把它翻译成 CLI 的实际开关。实测（2026-10-17，逐个查
 * `--help`）发现：
 *
 *   | Agent   | 是否真的强制 `plan`（只读）                          |
 *   |---------|------------------------------------------------------|
 *   | workbuddy | ✅ SDK 的 `permissionMode` + `canUseTool` 审批桥     |
 *   | gemini    | ✅ `--approval-mode plan`                            |
 *   | codex     | ✅ `-s/--sandbox read-only`（2026-10-17 修复）        |
 *   | opencode  | ❌ 没有只读/沙箱参数                                  |
 *   | hermes    | ❌ ACP 只有交互式审批，没有只读模式                    |
 *   | claude    | ✅ `--permission-mode plan`（二进制补齐后 10-17 实测） |
 *
 * 也就是说「问答场景 = 只读」这个承诺，在 5 个可用 Agent 里有 3 个是**落不了地**的。
 * 与其继续假装，不如：
 *   1. 能在适配器层落地的（codex）真的落地；
 *   2. 落不了的，把**能力边界如实暴露给 UI**，让用户在选场景/选 Agent 时就看见。
 *
 * ⚠️ 本矩阵的每一条都必须有实测依据（`--help` 输出 / 适配器源码）。**不要凭印象加**：
 * 加一个不存在的开关，就是把「假控件」换成了「假保障」，比不写更糟。
 *
 * ## A40 之后新增的一层（`permission-gate.ts`）
 *
 * 危险命令分类器与自定义规则作用在**每一次回到本应用代码的工具调用回调**上：
 * SDK 适配器的 `canUseTool`（`adapters/sdkApproval.ts`）、CLI 双向控制请求
 * （`adapters/cli.ts` 的 `can_use_tool`，走同一个 `evaluateToolCall`）、
 * 以及 ACP 的 `session/request_permission`（走 `decideAcpToolAccess`）。
 * 没有发起回调的工具、以及 CLI / ACP 子进程内部自行放行的行为，
 * 参数之外的我们看不见也拦不住；真正兜底是对方自身的权限档位或 OS 沙箱。
 *
 * ## R-10：三指标拆分（与权限模式并列，互不蕴含）
 *
 * `toolWhitelist` / `perCallApproval` / `fsSandbox` 分别回答「能否按类别裁工具」、
 * 「每次调用能否回到本应用审批」、「有无真实 OS/CLI 级文件系统沙箱」。
 * 三者一律 `=== true` 才算支持，缺省或 false 保守视为不支持并写明依据；
 * 每条依据必须能在 `--help` 输出、适配器源码或本机实测记录里找到，不凭印象声称。
 * 未列入本矩阵的 Agent 一律走 `permissionSupportFor()` 的保守兜底。
 */

import type { PermissionMode, PermissionSupport } from './types.js';
import { enforcementGap, getScenario } from '../../shared/scenarios.js';

export type { PermissionSupport };

/** codex 的 `-s/--sandbox` 取值（`codex exec --help` 实测） */
export type CodexSandbox = 'read-only' | 'workspace-write' | 'danger-full-access';

/**
 * 权限模式 → codex 沙箱策略。
 *
 * `default` 返回 null，表示不传 `-s`，交给 codex 自己的默认策略 ——
 * 替用户挑一个他没要求的沙箱级别属于擅自扩大行为，不做。
 */
export function codexSandboxFor(mode: PermissionMode | undefined): CodexSandbox | null {
  switch (mode) {
    case 'plan':
      // 只读：禁止写文件、禁止执行会改磁盘的命令
      return 'read-only';
    case 'acceptEdits':
      return 'workspace-write';
    case 'bypassPermissions':
      return 'danger-full-access';
    default:
      return null;
  }
}

const FULL: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];

/**
 * Agent id → 能力矩阵。
 * 未列出的 Agent 一律按「不支持任何强制」处理（保守方向：宁可少承诺）。
 *
 * `toolWhitelist` / `perCallApproval` / `fsSandbox` 单独成列，因为「能强制权限模式」
 * 与「能按类别裁剪工具」「每次调用都回到本应用审批」「有真实文件系统沙箱」
 * 是四件不同的事 —— 例如 codex 有 `-s` 沙箱却没有逐次审批回调，
 * hermes 的审批请求能回到本应用却没有文件系统沙箱。
 */
const MATRIX: Record<string, PermissionSupport> = {
  // SDK 适配器把 permissionMode 原样交给 SDK，并用 canUseTool 回调做逐次审批
  workbuddy: {
    enforced: FULL,
    toolWhitelist: {
      enforced: true,
      // 说明边界而不是含糊过去：SDK 对**不需要授权**的只读工具（如 Read/Grep）
      // 可能直接放行、不经过 canUseTool。这不影响白名单的有效性 ——
      // 需要拦的是会改磁盘/执行命令的那批工具，而它们恰恰必须走授权回调。
      limitation: '仅对会触发授权的工具生效（只读工具由 SDK 自动放行，不在拦截目标内）',
    },
    perCallApproval: true,
    perCallApprovalLimitation: 'SDK canUseTool 回调逐次判权，但只读工具由 SDK 自动放行、不经过回调',
    fsSandbox: false,
    fsSandboxLimitation: 'SDK permissionMode + canUseTool 是应用层门禁，不是操作系统级文件系统沙箱',
  },

  // definitions.ts 的 geminiApproval() 映射到 --approval-mode。
  // gemini 0.63.0 --help 实测四值：default=逐次询问 / auto_edit=自动批编辑 /
  // yolo=全放行 / plan=只读，四档一一对应，含 default。
  //
  // 曾经的 bug（2026-10-17 修复）：default 被映射成 plan（只读），造成
  // 「工作场景 + gemini → 改不了文件」的困惑。已按 gemini 自己的语义修正。
  // 运行期注意：`-p` 非交互子进程无法应答审批提示，gemini 对 default 档位
  // 自行 fail-closed（需要审批的不放行）—— 那是 CLI 的行为，我们不再替它改语义。
  gemini: {
    enforced: FULL,
    toolWhitelist: {
      enforced: false,
      // `gemini --help` 里确实有 --allowed-tools，但已被标注 DEPRECATED；
      // 且本机 gemini 后端不可达（代理拦截），改了无法实测。不声称支持。
      limitation: '`--allowed-tools` 在 gemini 中已标记废弃，且本机不可达无法实测，故未采用',
    },
    perCallApproval: false,
    perCallApprovalLimitation: 'CLI 子进程没有逐次回到本应用的审批回调；`-p` 非交互下无法应答审批提示',
    fsSandbox: false,
    fsSandboxLimitation: '`--approval-mode` 是 CLI 权限档位，不是可证实的文件系统沙箱隔离',
  },

  // 本次新增：映射到 -s/--sandbox（--help 实测 read-only/workspace-write/danger-full-access）
  codex: {
    enforced: FULL,
    toolWhitelist: {
      enforced: false,
      // codex 只有沙箱级别（管写盘/网络），没有「允许哪些工具」的开关
      limitation: 'codex 只有沙箱级别（-s），没有工具级白名单，只能约束写盘与网络',
    },
    perCallApproval: false,
    perCallApprovalLimitation: 'codex exec 没有逐次回到本应用的审批回调，强度由 -s 沙箱档位决定',
    fsSandbox: true,
    fsSandboxLimitation: '`-s read-only/workspace-write/danger-full-access` 为 --help 实测；default 不传 -s，交给 codex 自身默认策略',
  },

  // qodercli 1.1.73 --help 实测 `--permission-mode` 五值：
  // default / accept_edits / bypass_permissions / dont_ask / auto。
  //
  // A76 之后这一条分两种通道，**保证强度不同**，所以必须写清楚：
  //   - SDK 通道（默认）：`permissionMode: 'plan'` 是 SDK 自己的档位（取值域里
  //     确实有 plan），再叠 `disallowedTools` 硬拒写盘/命令类工具，再叠
  //     `canUseTool` 的只读白名单 —— 三层，所以 plan 记为已强制；
  //   - CLI 回退通道：没有只读沙箱，plan 退化成 dont_ask（不询问即拒绝，
  //     近似只读但不是沙箱级保证）。只在 SDK 包缺失/握手失败时发生，
  //     名册的状态文案会写明当前是哪条通道。
  //
  // ⚠️ 这里不玩「反正大多数时候是 SDK」的模糊话术：用户在「问答」场景下
  //    拿到的只读承诺，取决于运行期走的是哪条路，而这件事界面上能看见。
  qoder: {
    enforced: ['default', 'acceptEdits', 'bypassPermissions'],
    limitation:
      '只走 CLI 通道（2026-10-30 移除 SDK）。--permission-mode 可传 default/accept_edits/bypass_permissions/dont_ask，但 dont_ask 是「近似只读」而非沙箱级保证；没有 disallowedTools + 回调白名单那样的三层强制',
    toolWhitelist: {
      enforced: false,
      limitation:
        'CLI 通道没有 canUseTool 回调，工具调用由 qodercli 内部处理；适配器层无法按场景类别做白名单拦截',
    },
    perCallApproval: false,
    perCallApprovalLimitation: 'CLI 通道没有 canUseTool 回调，工具调用由 qodercli 内部处理',
    fsSandbox: false,
    fsSandboxLimitation: 'CLI 仅 `--permission-mode dont_ask`（近似只读）而非沙箱级保证',
  },

  // 国内版：与国际版同一套 CLI 参数，**但本机没有 CN 账号，运行期未实测**。
  'qoder-cn': {
    enforced: ['default', 'acceptEdits', 'bypassPermissions'],
    limitation:
      '与国际版同一套 CLI 通道（SDK 已移除）；本机无 Qoder CN 账号，运行期未实测',
    toolWhitelist: {
      enforced: false,
      limitation:
        'CLI 通道没有 canUseTool 回调；CN 通道未实测',
    },
    perCallApproval: false,
    perCallApprovalLimitation: 'CLI 通道没有 canUseTool 回调；CN 通道未实测',
    fsSandbox: false,
    fsSandboxLimitation: '与国际版同一套 CLI 通道（无沙箱级参数）；本机无 CN 账号未实测',
  },

  opencode: {
    enforced: ['default'],
    limitation:
      'opencode 没有只读或沙箱参数（`opencode run --help` 实测只有 --auto / --agent），无法强制只读',
    toolWhitelist: {
      enforced: false,
      limitation: 'opencode 没有工具级开关（`opencode run --help` 实测无相关参数）',
    },
    perCallApproval: false,
    perCallApprovalLimitation: 'opencode run 没有逐次回到本应用的审批回调',
    fsSandbox: false,
    fsSandboxLimitation: 'opencode run --help 实测无只读或沙箱参数',
  },

  hermes: {
    enforced: ['default'],
    limitation:
      'ACP 只提供交互式审批（session/request_permission），没有只读模式；工具是否放行取决于 Hermes 自身策略',
    toolWhitelist: {
      enforced: true,
      // ACP 的授权请求是我们回的包，所以能在这一层直接拒绝；
      // 但「不发起授权请求」的工具（如纯思考）无从拦截。
      limitation: '仅对发起 session/request_permission 的工具生效',
    },
    perCallApproval: true,
    perCallApprovalLimitation: '仅对发起 session/request_permission 的工具生效；不发起该请求的工具无从拦截',
    fsSandbox: false,
    fsSandboxLimitation: 'ACP 没有文件系统沙箱参数，工具放行取决于 Hermes 自身策略',
  },

  // claude 2.1.291 --help 实测：--permission-mode 有 acceptEdits / auto /
  // bypassPermissions / manual / dontAsk / plan 六值，四档权限模式全部可落地
  // （default → manual，语义同为「逐次询问」）；--allowedTools 收 variadic 工具名，
  // 工具名逐个在 claude.exe 里 grep 验证过（Read/Write/Edit/Glob/Grep/
  // NotebookEdit/Bash/WebSearch/WebFetch）。
  //
  // ⚠️ 运行期未经真实验证：本机 claude 未登录（需 `claude` → `/login`），
  // 无法发起一次真实调用；声称的依据是 --help 证据 + buildArgs 反证断言
  // （verify:permission 逐条核对产出参数）。登录后建议补一次真机冒烟。
  claude: {
    enforced: FULL,
    toolWhitelist: {
      enforced: true,
      limitation:
        'argv 无法表达「一个工具都不许」（空名单跳过 --allowedTools，由只读模式兜底）；["tools"] 按语义不限制；运行期未真实验证（本机未登录）',
    },
    perCallApproval: true,
    perCallApprovalLimitation: 'CLI 双向 can_use_tool 请求回到本应用判权（`adapters/cli.ts`）；未发起该请求的工具不经过本应用；运行期未真实验证',
    fsSandbox: false,
    fsSandboxLimitation: '--permission-mode 是权限档位而非 OS 级文件系统沙箱；运行期未真实验证（本机未登录）',
  },

  // agy 1.1.20 `--help` + 官方 headless 文档实测四档全落地：
  //   plan → --mode plan（只读）／acceptEdits → --mode accept-edits／
  //   bypassPermissions → --dangerously-skip-permissions／default → 不传
  //   （它的默认就是 request-review，headless 下拿不到审批的工具一律 soft-deny）。
  // ⚠️ soft-deny 的表现是「工具被拒但进程 exit 0」，比我们的 default 更严，
  //    不是更松 —— 所以记作已强制，但把这条差异写进 limitation。
  antigravity: {
    enforced: FULL,
    limitation:
      'default 档在 headless 下是 request-review：需要审批的工具会被 soft-deny（拒绝但不报错、进程 exit 0），比「逐次询问」更严',
    toolWhitelist: {
      enforced: false,
      limitation:
        'agy 的工具白名单只能写在 ~/.gemini/antigravity-cli/settings.json 的 permissions.allow 里，argv 无法按场景传入',
    },
    perCallApproval: false,
    perCallApprovalLimitation: 'headless 下 default=request-review 由 agy 自行 soft-deny，没有逐次回到本应用的审批回调',
    fsSandbox: false,
    fsSandboxLimitation: '--mode plan 是权限档位，未实测到 OS 级文件系统沙箱',
  },

  // pi 0.82.1 `--help` 实测：有 --tools / --exclude-tools（工具名白名单）与
  // --no-tools，但**没有只读沙箱**；plan 模式来自 plan-mode 扩展（不保证装了）。
  // 因此不声称能强制任何权限档位 —— 只读承诺在 pi 上落不了地，UI 如实提示。
  pi: {
    enforced: [],
    limitation:
      'pi 没有只读沙箱（plan 模式依赖可选扩展）；只有 --tools 工具名白名单，无法表达「只读」',
    toolWhitelist: {
      enforced: false,
      limitation:
        'pi 的 --tools 收的是工具名，与场景类别（file/shell/search）的映射未实测，不声称支持',
    },
    perCallApproval: false,
    perCallApprovalLimitation: 'pi 只有 --tools / --exclude-tools 白名单参数，没有逐次审批回调',
    fsSandbox: false,
    fsSandboxLimitation: 'pi 没有只读沙箱（plan 模式依赖可选扩展）',
  },

  // B3（2026-12-10）：kimi 已 ACP 化（kind: 'acp'，CLI argv 通道退役）。
  // 权限档位走 ACP `session/set_config_option`（mode: default/plan/auto/yolo），
  // 映射与下发已实测（四值确认回包，见 verify:acp-set-config-option）。
  // 但 enforced 仍不声称：对方确认收到 mode ≠ 只读保证真的落地，
  // plan 场景的只读约束在 kimi ACP 上还缺一次实机验证 —— 保守不承诺。
  kimicli: {
    enforced: [],
    limitation:
      'kimi 的权限档位经 ACP mode 通道下发（plan/auto/yolo 已实测确认回包），但只读约束是否真落地未经实机验证，暂不声称强制',
    toolWhitelist: {
      enforced: false,
      limitation: 'kimi 没有 argv 级工具白名单（审批与放行规则在其配置文件里）',
    },
    perCallApproval: false,
    perCallApprovalLimitation: 'ACP 通道可回 session/request_permission，但 kimi 是否逐次发起该请求未经实机验证，保守不承诺',
    fsSandbox: false,
    fsSandboxLimitation: 'ACP 未提供文件系统沙箱参数；只读落地同样未经实机验证',
  },

  // 2026-12-21 本机 A 级实测（devin 3000.17.27）：ACP mode 可下发
  // accept-edits/smart/ask/plan/bypass，但 accept-edits 下写操作**不触发**
  // session/request_permission（审批靠 mode，而非逐次弹卡）—— R-10 的直接证据。
  // enforced 仍不声称：mode 下发成功不等于 OS 级读写约束经实测。
  'devin-cli': {
    enforced: [],
    limitation:
      'Devin 的写操作审批靠 ACP mode（accept-edits 下不触发逐次权限请求）；mode 下发已实测，但未逐项验证只读落地',
    toolWhitelist: {
      enforced: false,
      limitation: 'ACP 白名单只对发起 session/request_permission 的工具生效；Devin accept-edits 下写操作不触发该请求',
    },
    perCallApproval: false,
    perCallApprovalLimitation: '本机实测 accept-edits 下写操作不触发 session/request_permission（审批靠 mode 而非逐次弹卡）',
    fsSandbox: false,
    fsSandboxLimitation: 'ACP 未提供 OS 级文件系统沙箱，写操作靠 mode 约束',
  },
};

/** 取某个 Agent 的能力矩阵。未知 Agent → 不支持任何强制。 */
export function permissionSupportFor(agentId: string): PermissionSupport {
  return MATRIX[agentId] ?? { enforced: [], limitation: '未知 Agent，不声称支持任何强制' };
}

/** 该 Agent 能否真的强制某个权限模式 */
export function canEnforce(agentId: string, mode: PermissionMode): boolean {
  return permissionSupportFor(agentId).enforced.includes(mode);
}

/**
 * 「这个场景要求的约束，当前 Agent 落不了地」时的提示文案；能落地则返回 null。
 *
 * ⚠️ 判据**不在本文件实现**，而是直接复用 `shared/scenarios.ts` 的
 *    `enforcementGap()` —— 场景定义已经前后端共享，UI 与后端调用的就是同一个函数。
 *
 * 之前这里是**第二份实现**（因为前端不能 import server 模块），靠
 * `verify:permission` 做逐字比对来防漂移。现在共享层消除了根因：
 * 只有一份实现，就不存在「两份写得不一样」的可能。
 */
export function describeEnforcementGap(
  agentId: string,
  scenarioId: string | undefined
): string | null {
  return enforcementGap(getScenario(scenarioId), permissionSupportFor(agentId));
}
