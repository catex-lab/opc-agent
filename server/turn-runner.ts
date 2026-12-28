/**
 * 「让某个 Agent 就给定 prompt 发言」——抽出来共享的一棒执行器（A41）。
 *
 * ## 为什么抽这一层
 *
 * 这段逻辑原先长在 /api/group-chat 的路由闭包里，踩过的坑都写在注释里：
 * 每一棒要独立 runId（broadcast 时多路并发）、内部阶段静默（route 的
 * `ROUTE: xxx` 不当消息渲染）、先落库再 turn_done（中间窗口会丢气泡）。
 * 抽出来是为了让 **动态工作流**（server/workflow.ts）复用同一套转发/落库/沉淀
 * 管道 —— 否则工作流里的每个 dispatch/broadcast 都要再抄一遍，
 * 抄的这一遍必然和群聊路径行为漂移。
 *
 * ## 与群聊路由的关系
 *
 * 群聊路由现在只负责：参数解析、会话落库、SSE 头、断开宽限。
 * 「这一棒怎么跑」全在这里。两边对同一件事只有一份实现。
 */

import { randomUUID } from 'crypto';
import * as db from './db.js';
import { RunProjector } from './agents/projector.js';
import { registry } from './agents/registry.js';
import { runProfileOf } from './agents/capability.js';
import { resolveStoredModelForAgent } from './model-routing.js';
import { parseModelRouteValue } from '../shared/model-route.js';
import type { PermissionMode } from './agents/definitions.js';
import { publishRunEvent, runHub } from './run-hub.js';
import { getEngineService } from './engine/index.js';
import { createPort } from './engine/port-factory.js';
import { createConcurrencyGate } from './concurrency-gate.js';
import { startPortRun } from './engine/port-run.js';
import { loadAnswerLanguage } from './answer-language.js';
import { findDef } from './agents/definitions.js';
import { isInternalPhase, type AgentTurnResult, type TurnPhase } from './orchestrator.js';
import { distillSkill } from './skill-distill.js';
import { buildKbInjection, type KbInjection } from './kb/inject.js';
import {
  buildImageBlocks,
  buildResourceBlocks,
  defaultAttachmentRoots,
  partitionAttachmentsByRoots,
  skippedNote,
  type AttachmentRef,
} from './attachments.js';
import { getScenario } from '../shared/scenarios.js';
import { errorTextOfBlocks, textOfBlocks, toolCallsOfBlocks, type RunEvent } from '../shared/blocks.js';
// auth 类错误（401/凭据失效）的自动善后：对该 Agent 立刻 re-probe 一次，
// 让名册尽快反映「需要登录」而不是继续挂「在线」。单聊走 /api/chat 的同款调用。
import { maybeReprobeOnAuthError } from './agents/auth-recovery.js';
// M2：预算判据（纯函数）。闸门直接 import 同一份，避免「源码字符串断言」那类假绿。
import { budgetExceededReason } from '../shared/orchestration-budget.js';
// M2 编排检查点：台账落库时同一事务建点，git 快照完成后回填状态
import { captureOrchestrationCheckpoint } from './orchestration-checkpoints.js';

export interface TurnRunnerDeps {
  /** 所属会话（只需这几个字段，但整个 session 对象传进来也行） */
  session: { id: string; model?: string | null; scenario_id?: string | null; cwd?: string | null };
  /** 本次请求指定的模型；缺省时逐 Agent 解析 */
  model?: string;
  /** 工作目录。缺省退到 process.cwd()，与历史行为一致 */
  cwd?: string;
  /**
   * A225：按成员取工作目录（worktree 隔离用）。
   *
   * 群聊并行时每个成员要各在自己的检出里跑（否则并行改同一个目录必然互踩）。
   * 与 `cwd` 的关系：命中就用它，否则回落 `cwd`。单聊不传这个字段，行为不变。
   *
   * 二期加了第二个参数 `memberId`（槽位 id）：自定义编排里同一个 Agent 可以
   * 占两个槽位，各有一份检出。只给 agentId 时命中哪一份是碰运气——两个槽位
   * 都在跑时它们会写进同一个目录。实现方按「槽位优先、Agent 兜底」取。
   */
  cwdFor?: (agentId: string, memberId?: string) => string | undefined;
  /**
   * A62：思考强度档位。缺省 = 不显式传，用 CLI 自己的默认。
   *
   * 群聊也要接：否则前端在群聊里摆一个档位下拉就是假控件
   * （选了下拉、参数根本没下去）。合法性同样由调用方按档位表约束。
   */
  reasoningEffort?: string;
  /** 权限模式，原样交给适配器 */
  permissionMode?: PermissionMode;
  /** 场景 id：优先级高于会话绑定的 scenario_id */
  scenarioId?: string | null;
  /**
   * 知识库面板选的检索范围，透传给首轮自动注入。
   * 群聊/工作流与单聊同一口径：选 session 不注入，project/all 封顶 workspace。
   */
  kbScope?: import('./kb/search.js').KbScope;
  /** 触发这一轮的原始用户输入 —— A39 技能沉淀靠它判断「这是不是一个可复用手法」 */
  triggerPrompt?: string;
  /**
   * 用户这一轮附了哪些文件（B8）。
   *
   * 群聊/工作流的成员以前只能从正文那行 `[附件]\n- path` 看到路径，
   * 图片等于没发出去。这里给一份结构化清单，由**每个成员自己的端口能力**
   * 决定要不要内联成原生图片块 —— 不支持的就仍走正文路径，行为不变。
   *
   * 只作用于**首轮**（`round` 缺省或 ≤1）且非内部阶段：附件属于用户那句话，
   * 不属于后续每一棒的复述。
   */
  attachments?: readonly AttachmentRef[];
  /** 中止信号：客户端断开时由调用方 abort */
  signal: AbortSignal;
  /**
   * A244 群聊闸门：同一时刻最多多少棒并发（undefined = 不限）。
   * broadcast 把 N 个成员同时压出去，N 个 CLI 子进程 + N 份模型并发，
   * 本机和额度都吃不消；信号量把「同时跑」压到可预算的档位。
   * 群聊路由传 3；工作流不传，保持原行为。
   */
  maxConcurrency?: number;
  /**
   * A244 群聊闸门：单棒空闲超时。一棒超过这么久没有任何事件就中止它。
   * 没有它，一个挂死的成员会让 broadcast 的 Promise.all 永远等不齐，
   * 群互斥锁也一直占着。群聊路由传 shared/timing.ts 的
   * GROUP_TURN_IDLE_TIMEOUT_MS；工作流不传，保持原行为。
   */
  idleTimeoutMs?: number;
  /**
   * P5：定时任务传的总时长预算（毫秒）。透传给每一棒的 supervisor，
   * 普通群聊不传 = 无上限。断连接不再等于预算耗尽，预算只由引擎计时。
   */
  budgetMs?: number;
  /**
   * A122：中止**整个请求**（群聊/工作流里一次「停止」要停下所有成员）。
   *
   * 与 signal 分开是因为 signal 只读：按 runId 即时中止的钩子必须能真的
   * 按下 controller，光有 signal 只能等调用方自己发现该断了。
   */
  abortTurn?: () => void;
  /** v2 块事件出口（写 SSE）。传 noop 就是纯后台运行 */
  emitBlocks: (events: RunEvent[]) => void;
  /**
   * 群聊层自定义帧出口（turn_done 这一类）。
   *
   * 为什么和 emitBlocks 分开：turn_done 不是 RunEvent，它是群聊协议的帧，
   * 带的是 `duration` 而不是 `durationMs`。混在一个出口里就得让两边都认
   * 两种字段名，那是 A28 曾经踩过的坑（token 数塞进 cost）。
   */
  emitFrame?: (payload: Record<string, unknown>) => void;
}

export interface TurnRunner {
  /**
   * 让某个 Agent 就给定 prompt 发言。
   *
   * `slot`（二期）是可选的**槽位身份**：自定义编排里同一个 Agent 可以占两个槽位，
   * 各有各的模型与职责。不传 = 老行为（按 Agent 解析模型）。
   *
   * 为什么用可选第五参而不是改成一上来就传对象：调用点有十来处
   * （orchestrator 六种模式 + 工作流 + 单聊兜底），全部改签名会把这次改动
   * 摊到与需求无关的文件里；而槽位只有自定义编排一条路径需要。
   */
  runAgent(
    agentId: string,
    prompt: string,
    phase: TurnPhase,
    round?: number,
    slot?: TurnSlot,
    /**
     * 这一棒要带给 Agent 的附件（工作流原语显式透传用）。
     * 缺省 = 用 `deps.attachments`（群聊：用户这一轮挂的文件）。
     */
    attachments?: readonly AttachmentRef[]
  ): Promise<AgentTurnResult>;
  /** 正在跑的 runId。调用方（断开宽限逻辑）只读它 */
  readonly activeRuns: ReadonlySet<string>;
  /**
   * M2：本次编排的预算是否已触顶。
   *
   * 触顶后 `runAgent` 立即返回 aborted（不再起进程、不再花钱）；
   * 群聊路由在编排结束后据此把任务标成 blocked 并给一句人话说明，
   * 而不是让用户看到「一堆成员莫名失败」。
   */
  isBudgetExceeded(): boolean;
}

/**
 * 槽位身份（二期）。
 *
 * `memberId` 是槽位 id，不是 Agent id —— 同一 Agent 两个槽位时，只有它能区分
 * 「这一棒是谁在说话」。`model` 为空 = 跟随该 Agent 的默认模型。
 */
export interface TurnSlot {
  memberId: string;
  model?: string | null;
  /** M2：所属阶段 id（台账按阶段归因）。非自定义编排没有阶段，缺省 */
  stageId?: string;
}

/**
 * 由场景推导工具白名单。
 *
 * 为什么在**后端**推导：白名单是约束，由被约束方自己声明就等于没有约束。
 * 优先级：sceneId > 会话里绑定的 scenario_id；都没有 → undefined（不限制）。
 */
function allowedToolsFor(scenarioId: string | undefined, sessionScenarioId?: string | null) {
  return getScenario(scenarioId || sessionScenarioId || undefined)?.tools;
}

export function createTurnRunner(deps: TurnRunnerDeps): TurnRunner {
  const activeRuns = new Set<string>();
  const { session } = deps;

  // ── A244 闸门①：并发信号量 ──────────────────────────────────────
  // 0/undefined = 不限（工作流路径保持原行为；群聊传 3）。
  // R-02（2026-12-28）：信号量抽到 concurrency-gate.ts 并支持取消 ——
  // 排队中的一棒收到停止信号必须立刻返回 aborted，而不是等到名额后照常起进程。
  const gate = createConcurrencyGate(deps.maxConcurrency);
  /**
   * A175：同一请求的首轮只检索一次。
   *
   * broadcast / relay 会在首轮派给多个成员 —— 每个成员都需要同一份上下文，
   * 但没必要对同一个 query 重复查库。这里用惰性 memo：第一次算出来之后
   * 后续成员直接复用（`null` 也要记住，避免失败时反复重试拖慢派发）。
   */
  let kbMemo: KbInjection | null | undefined;
  const kbFor = (query: string): KbInjection | null => {
    if (kbMemo === undefined) kbMemo = buildKbInjection(session.id, query, deps.kbScope);
    return kbMemo;
  };

  /**
   * M2：预算熔断。
   *
   * ## 为什么在每一棒开始前查一次库
   *
   * 编排是多棒并行的（broadcast 一次派给 N 个成员），内存里累加会漏掉
   * 「同一批同时在跑、谁都还没收尾」的那一段。以台账为准，进程重启也不归零。
   *
   * ## 为什么是「或」
   *
   * token 与金额是两个独立的计量面：只卡 token 会漏掉按金额计费的通道，
   * 只卡金额会漏掉没有账单价的 ACP/CLI。任一触顶就停。
   */
  let budgetExceeded = false;
  const budgetReason = (): string | null => {
    try {
      const budget = db.getOrchestrationBudget(session.id);
      // 没设上限时提前返回，省掉一次 SUM 查询（这是每一棒都会走的热路径）
      if (budget.budgetTokens == null && budget.budgetCostUsd == null) return null;
      // 判据在 shared/orchestration-budget.ts：闸门直接 import 它跑边界断言，
      // 不必对着源码做字符串匹配
      return budgetExceededReason(budget, db.getOrchestrationSpend(session.id));
    } catch {
      // 读不到预算 / 台账 = 观测面故障，不能因此把整轮停掉
      return null;
    }
  };

  const runAgentImpl = async (
    agentId: string,
    prompt: string,
    phase: TurnPhase,
    round?: number,
    slot?: TurnSlot,
    turnAttachments?: readonly AttachmentRef[]
  ): Promise<AgentTurnResult> => {
    /* R-02（2026-12-28）：这一棒如果已经在排队期间被停止，绝不能再起进程/建 run。
       放在最前面：runHub.create / markRunStarted / startPortRun 都在后面，
       此处返回 aborted 是零副作用的（不落库、不发事件、不记台账）。
       runAgent 包装层已经查过一次，这里兜的是「拿到名额后、真正起跑前」被 abort 的窗口。 */
    if (deps.signal.aborted) {
      return { text: '', error: '已停止', status: 'aborted' };
    }
    /* M2：预算熔断。触顶后**不再起进程**——已经在跑的那几棒会自然收尾，
       但它们的花费已记进台账，所以下一次检查必然继续为真。 */
    const exceeded = budgetExceeded ? '预算已用尽' : budgetReason();
    if (exceeded) {
      // 只置位，不在这里发 note：TurnRunnerDeps 没有叙述出口，
      // 说明由调用方（编排层的 note / 群路由的 finally）统一给一次，避免重复。
      budgetExceeded = true;
      return {
        text: '',
        error: `编排预算已用尽：${exceeded}`,
        status: 'aborted',
        budgetExceeded: true,
      };
    }
    const messageId = randomUUID();
    // 内部阶段（如 dispatch 的 route）只服务于编排决策：不建气泡、不落库。
    // 用户的可见叙述走 group_note，见 orchestrator.ts 的 INTERNAL_PHASES 注释。
    const internal = isInternalPhase(phase);
    // 旧会话可能存着已下线的模型名（如 `claude-sonnet-4`）。Tencent SDK 的
    // 失效名在这里回退 `undefined`，不传 `--model`，交给 SDK 自己的默认。
    //
    // 二期：槽位级模型优先。自定义编排里同一个 Agent 可以在「执行」槽位用快模型、
    // 在「评审」槽位用强模型 —— 这是用户配这张图的理由之一，不能被会话级模型盖掉。
    const wantedModel =
      (slot?.model && slot.model.trim()) || deps.model || session.model || undefined;
    const resolvedModel = resolveStoredModelForAgent(agentId, wantedModel);

    /**
     * 每一棒一个独立的 run（E1）。
     *
     * 同一时刻可能有多路事件在跑（broadcast、以及 A41 工作流里的 waitAll），
     * 所以块序列必须按 run 隔离。`messageId` 就是气泡 id：前端靠 run_start
     * 把它和 runId 绑定，后续所有 block_* 事件只带 runId。
     */
    const runId = randomUUID();
    const projector = new RunProjector({
      runId,
      sessionId: session.id,
      messageId,
      agentId,
      model: resolvedModel,
      // A100：事件来源（纯文本解析 vs 结构化输出 vs 原生协议）。
      // 群聊里每一棒可能换人，所以每个棒单独取一次，不能在外层取一遍。
      source: registry.eventSourceOf(agentId),
      // P2：能力档按 (引擎 · 模型 · 网关) 记，每一棒单独算 —— 群聊成员
      // 用的是同一个网关但不同模型，折叠成一个档就分不清是谁的问题。
      capabilities: runProfileOf(agentId, resolvedModel),
    });
    // P5：v2 run 在本函数后面才创建，abort handler 先持有可写引用。
    // 点停止时 v1 registry.abort 与 v2 portRun.cancel 都要调 —— 前者停编排，
    // 后者停 RunService 里的进程；只调一个会留下「停了但还在跑」的假成功。
    let portRunRef: ReturnType<typeof startPortRun> | null = null;

    if (!internal) {
      runHub.create(runId);
      activeRuns.add(runId);
      // M01：run 台账落行（内部阶段不算回合，不记 —— 与 runHub.create 同口径）。
      try {
        db.markRunStarted(runId, session.id, agentId);
      } catch {
        // 台账失败不影响群聊主链路（单聊路径同款处理）
      }
      // A122：这一棒的即时中止入口（界面点「停止」）。群聊一次可能有几路
      // 同时在跑，所以每路单独注册：停一路只杀那一路的子进程，
      // abortTurn 负责让编排引擎别再往下派发。
      runHub.setAbortHandler(runId, () => {
        deps.abortTurn?.();
        portRunRef?.cancel();
        registry.abort(agentId, session.id);
      });
    }

    let errorMsg: string | undefined;
    // 这一棒的耗时/费用/token。曾经这里把 done 事件整个忽略，
    // 于是群聊回复永远没有成本数据 —— 同样的模型消耗，进了群聊就「免费」了。
    let turnDone: { durationMs?: number; cost?: number; tokens?: number } | null = null;

    /** 下发一条 v2 事件（内部阶段静默：既不推流也不进重连缓冲） */
    const emit = (events: RunEvent[]) => {
      if (internal) return;
      for (const e of events) {
        // 客户端已断开也要继续跑完并落库：事件仍在 runHub 里等重连
        try {
          deps.emitBlocks([e]);
        } catch {
          // 写 SSE 失败不该中断这一棒
        }
        publishRunEvent(e);
      }
    };

    // A175：群聊/工作流的首轮同样注入知识库；内部阶段（route 等）不注入，
    // 否则编排决策会读到与最终发言不一致的上下文。
    const kbInjection =
      !internal && (round === undefined || round <= 1)
        ? kbFor(deps.triggerPrompt || prompt)
        : null;
    const promptForAgent = kbInjection ? `${kbInjection.promptPrefix}\n\n${prompt}` : prompt;

    // P5：A244 闸门②的单棒空闲判断已迁到 RunSupervisor（唯一活性出口）。
    // 本文件不再有 setInterval —— 空闲窗口由 deps.idleTimeoutMs → options.idleMs
    // 透传；审批暂停、重试退避也统一在那里。落回 v1 路径的棒由旧适配器自己管。

    // P5：端口选择收敛到 port-factory —— 与单聊同一份判据，群聊/工作流
    // 的一棒也是一个 Run。OpenContext 的 cwd 按槽位取（A225 隔离），
    // 回答语言沿用 A209 的判据（内部 route 阶段钉 auto，不掺语言指令）。
    // P6：群聊/工作流的一棒与单聊走同一份判据（port-factory），**没有 v1 兜底**。
    // 编排内部阶段（route）也走端口 —— 它只是把回答语言钉成 auto，不需要另开一条路。
    const engineSvc = getEngineService();
    const def = findDef(agentId);
    const port = engineSvc && def ? createPort(def, allowedToolsFor(deps.scenarioId || undefined, session.scenario_id)) : null;
    const memberCwd = deps.cwdFor?.(agentId, slot?.memberId) || deps.cwd || process.cwd();
    /**
     * B8：附件只在首轮、非内部阶段生效。
     *
     * 能力门控与单聊同一条判据（端口自己声明 images 才内联）—— 不支持图片的
     * CLI 通道保持原样，只拿到正文里那行路径；不能假装发出去了。
     */
    const firstTurn = round === undefined || round <= 1;
    const refs = turnAttachments ?? deps.attachments;
    const wantsAttachments = !internal && firstTurn && !!refs && refs.length > 0;
    // P0：与单聊同一道附件路径边界（按本棒实际 cwd 判，不按全局猜）
    const attachmentPolicy = wantsAttachments
      ? partitionAttachmentsByRoots(refs, defaultAttachmentRoots(memberCwd))
      : { allowed: [] as AttachmentRef[], skipped: [] as Array<{ path: string; reason: string }> };
    const allowedRefs = attachmentPolicy.allowed;
    const blockedRefs = attachmentPolicy.skipped;
    const attachPlan =
      wantsAttachments && port && port.capabilities().images
        ? await buildImageBlocks(allowedRefs)
        : { blocks: [], skipped: [] };
    /* B8：文本类附件按原生资源块下发；只有声明了 resources 的端口收得到。 */
    const resourcePlan =
      wantsAttachments && port && port.capabilities().resources
        ? await buildResourceBlocks(allowedRefs)
        : { blocks: [], skipped: [] };
    const promptWithAttachments =
      promptForAgent +
      skippedNote([...blockedRefs, ...attachPlan.skipped]) +
      skippedNote([...blockedRefs, ...resourcePlan.skipped], '附件未内联');
    if (engineSvc && port) {
      portRunRef = startPortRun(engineSvc, {
        runId,
        sessionId: session.id,
        agentId,
        port,
        open: {
          sessionId: session.id,
          cwd: memberCwd,
          model: resolvedModel,
          // 群聊/工作流的一棒与单聊同口径：模型选型要下发成 ModelRoute（provider 路由 /
          // 凭据引用 / 方言），否则 ACP 端口的归属闸与凭据闸拿不到它，带 provider 的
          // 自定义路由在群里永远落回默认模型（单聊 direct.ts 早已下发，这里漏了）。
          modelRoute: parseModelRouteValue(resolvedModel) ?? undefined,
          reasoningEffort: deps.reasoningEffort,
          permissionMode: deps.permissionMode || 'default',
          memoryCwd: session.cwd || undefined,
          allowedTools: allowedToolsFor(deps.scenarioId || undefined, session.scenario_id),
          answerLanguage: internal ? 'auto' : loadAnswerLanguage(),
        },
        input: [{ type: 'text', text: promptWithAttachments }, ...attachPlan.blocks, ...resourcePlan.blocks],
        // P5：群聊的空闲判据从本文件的 setInterval 迁到 supervisor；
        // env 覆盖（OPC_GROUP_IDLE_TIMEOUT_MS）通过 idleMs 保留，语义不变。
        // 定时任务的预算也在这里一次性交给引擎。
        ...((deps.idleTimeoutMs || deps.budgetMs)
          ? { options: { ...(deps.idleTimeoutMs ? { idleMs: deps.idleTimeoutMs } : {}), ...(deps.budgetMs ? { budgetMs: deps.budgetMs } : {}) } }
          : {}),
        // R-21 批 3：DB 投影回落需要和实时投影器同一份 meta
        messageId,
        source: registry.eventSourceOf(agentId),
        capabilitiesJson: JSON.stringify(runProfileOf(agentId, resolvedModel)),
      });
    }
    const stream: AsyncIterable<import('./agents/types.js').AgentEvent> | null = portRunRef
      ? portRunRef.stream
      : null;

    if (!stream) {
      errorMsg = `Agent ${agentId} 不可用`;
      emit(projector.push({ type: 'error', message: errorMsg }));
      /* R-06（2026-12-28）：这里原先还提前 `projector.finish('error')` + emit 一次
         （为了让 runHub 记录收尾），随后又落进下面的公共收尾再 finish 一次 ——
         同一 run 发出两条 `run_end`。现在只走公共收尾的单一出口：status 会因
         `errorMsg` 取 'error'，`finish()` 关块并生成唯一的 `run_end`，`emit`
         一次、台账收行一次、落库一次。runHub 记录同样由这条 `run_end` 收尾。 */
    } else {
      // run_start 额外带上 phase/round：前端据此把「路由/执行/汇总」区分开。
      // 二期再带 memberId：同一 Agent 在两个槽位发言时，气泡标签要靠它区分。
      emit(
        projector
          .push({ type: 'init', sessionId: session.id, model: resolvedModel })
          .map(e =>
            e.type === 'run_start'
              ? { ...e, phase, round, ...(slot ? { memberId: slot.memberId } : {}) }
              : e
          )
      );
      if (kbInjection) emit([projector.kbRefs(kbInjection.citations)]);

      try {
        for await (const ev of stream) {
          // A217：零产出恢复的控制事件。群聊/工作流这条路径本来就不落
          // sdk_session_id（没有半空令牌要清），也不该把它交给投影器。
          if (ev.type === 'init' && ev.invalidateResumeToken) continue;
          if (ev.type === 'done') {
            turnDone = { durationMs: ev.durationMs, cost: ev.cost, tokens: ev.tokens };
          }
          if (ev.type === 'error') {
            errorMsg = ev.message;
            console.error(`[Turn] ${agentId} 报错: ${ev.message}`);
            registry.recordError(agentId, ev.message);
            // 401/凭据失效 → 名册不该继续挂「在线」：立刻对该成员 force re-probe
            maybeReprobeOnAuthError(agentId, ev.message);
          }
          emit(projector.push(ev));
        }
      } catch (err: any) {
        errorMsg = err?.message || String(err);
        console.error(`[Turn] ${agentId} 异常:`, errorMsg);
        // 抛出型失败同样可能是鉴权错误（SDK 在握手期直接 throw 401），
        // 善后逻辑与事件型错误保持同一路径
        registry.recordError(agentId, errorMsg ?? '未知错误');
        maybeReprobeOnAuthError(agentId, errorMsg ?? '');
        emit(projector.push({ type: 'error', message: errorMsg ?? '未知错误' }));
      }
    }

    const status = deps.signal.aborted ? 'aborted' : errorMsg ? 'error' : 'ok';
    const { closes, end } = projector.finish(status, turnDone ?? undefined);
    // closes 和 end 必须一起发：只发 closes 会让这个成员 run 永远停在活跃清单里，
    // 重连流也等不到 run_end；后续对旧 runId 的 stop 还可能误伤同一请求里的其他成员。
    emit([...closes, end]);
    // M01：run 台账收行（与落行同口径：内部阶段不记）。
    // status 映射：ok→finished / error→failed / aborted→stopped。
    if (!internal) {
      try {
        db.markRunFinished(
          runId,
          status === 'ok' ? 'finished' : status === 'error' ? 'failed' : 'stopped'
        );
      } catch {
        // 台账失败不影响群聊主链路
      }
    }
    // P2：内部阶段的"能力"不是用户看到的这一轮，不记；
    // 其余每一棒都记 —— 群聊里谁给得出思考，正是这里最想知道的事。
    if (!internal && end.type === 'run_end' && end.capabilities) {
      try {
        db.saveCapabilityProfile(end.capabilities);
      } catch (e: any) {
        console.error('[Capability] 保存观测结果失败:', e?.message ?? e);
      }
    }

    const blocks = projector.blockList;
    // A206：失败回合只有 error 块、没有正文时，用错误文案兜底 content，
    // 否则群聊历史里这一棒会显示成一条空白消息。
    const text = textOfBlocks(blocks) || errorTextOfBlocks(blocks);

    // 先落库、再通报 turn_done：客户端一收到 turn_done 就可能去刷新会话，
    // 顺序反了会在那一瞬丢掉这一棒（探针实测踩过这个窗口）。
    // 内部阶段的原文不落库：刷新后用户不该看到一句没头没尾的 `ROUTE: xxx`
    if (internal) {
      console.log(`[Turn] ${agentId} 内部阶段 ${phase} 输出 ${text.length} 字（未落库、未推送）`);
    } else if (deps.signal.aborted && blocks.length === 0) {
      // 客户端断开导致这一棒一个字都没产出：不落库，否则是个空气泡
      console.log(`[Turn] ${agentId} 被中止且无产出，跳过落库`);
    } else try {
      const tools = toolCallsOfBlocks(blocks);
      db.createMessage({
        id: messageId,
        session_id: session.id,
        role: 'assistant',
        content: text,
        model: resolvedModel || null,
        author_agent_id: agentId,
        created_at: new Date().toISOString(),
        tool_calls: tools.length > 0 ? JSON.stringify(tools) : null,
        blocks: blocks.length > 0 ? JSON.stringify(blocks) : null,
        duration_ms: turnDone?.durationMs ?? null,
        cost: turnDone?.cost ?? null,
        tokens: turnDone?.tokens ?? null,
      });

      // A39：沉淀技能。内部阶段（ROUTE / 评审）不沉淀 ——
      // 那是编排器的中间话术，学它等于学一套黑话。
      if (!internal) {
        try {
          const r = distillSkill({
            prompt: deps.triggerPrompt ?? '',
            blocks,
            durationMs: turnDone?.durationMs ?? null,
            agentId,
            aborted: deps.signal.aborted,
            hadError: !!errorMsg,
          });
          if (r.status === 'created') console.log(`[Skill] 沉淀新技能：${r.name}`);
          else if (r.status === 'reused') console.log(`[Skill] 命中已有技能：${r.name}（第 ${r.uses} 次）`);
        } catch (e: any) {
          console.error('[Skill] 沉淀失败（不影响发言）:', e?.message ?? e);
        }
      }
    } catch (dbError: any) {
      console.error(`[Turn] 保存 ${agentId} 的消息失败:`, dbError);
    }

    if (!internal) {
      activeRuns.delete(runId);
      deps.emitFrame?.({
        type: 'turn_done',
        agentId,
        messageId,
        runId,
        // 二期：槽位身份随 turn_done 一起下发，前端可据此给气泡打「执行/评审」标签
        ...(slot ? { memberId: slot.memberId } : {}),
        duration: turnDone?.durationMs,
        cost: turnDone?.cost,
        tokens: turnDone?.tokens,
      });
    }

    /* M2：台账。内部阶段（route 之类的编排决策）不记 —— 它不是一个回合，
       记进来会让「谁烧的钱」里多出没有正文的行。 */
    if (!internal) {
      const ledgerId = randomUUID();
      const checkpointId = `orch-ckpt-${ledgerId}`;
      /**
       * 快照拍的是这一棒真正落盘的目录：自定义编排里是槽位 worktree，
       * 不是会话 cwd。拿错目录会得到「快照成功但回滚不到那棒改动」。
       */
      const workspace = slot?.memberId ? db.getGroupWorkspace(session.id, slot.memberId) : undefined;
      const cwd = workspace?.dir || session.cwd || '';
      db.insertLedgerAndCheckpoint(
        {
          id: ledgerId,
          session_id: session.id,
          run_id: runId,
          member_id: slot?.memberId ?? null,
          stage_id: slot?.stageId ?? null,
          agent_id: agentId,
          phase,
          status,
          tokens: turnDone?.tokens ?? null,
          cost_usd: turnDone?.cost ?? null,
          duration_ms: turnDone?.durationMs ?? null,
        },
        {
          id: checkpointId,
          ledger_id: ledgerId,
          session_id: session.id,
          run_id: runId,
          member_id: slot?.memberId ?? null,
          stage_id: slot?.stageId ?? null,
          agent_id: agentId,
          phase,
          cwd,
        }
      );
      // await：用户在这一棒结束后就可能点回滚，快照必须已经落定。
      // 失败不抛——captureOrchestrationCheckpoint 内部把原因写进检查点行。
      await captureOrchestrationCheckpoint({
        checkpointId,
        sessionId: session.id,
        cwd,
        label: `${phase}:${agentId}${slot?.memberId ? `:${slot.memberId}` : ''}`,
      });
      // 这一棒可能刚好把预算用完：立刻置位，下一棒在起进程前就挡住
      if (!budgetExceeded && budgetReason()) budgetExceeded = true;
    }

    return { text, error: errorMsg, status };
  };

  // 对外暴露的 runAgent：过并发信号量（A244 闸门①）。排队中的棒不计入
  // activeRuns——它还没开始跑，断线宽限与「停止」都不需要看见它。
  //
  // R-02（2026-12-28）：信号量可取消。排队期间收到停止信号 → acquire 直接
  // 返回 false（未占名额、不起进程、不建 run），返回 aborted 而不是等到名额
  // 后再照常跑完。拿到名额后、起跑前再复查一次，兜住 acquire 与起跑之间的窗口。
  const runAgent: TurnRunner['runAgent'] = async (agentId, prompt, phase, round, slot, attachments) => {
    const granted = await gate.acquire(deps.signal);
    if (!granted) {
      return { text: '', error: '已停止', status: 'aborted' };
    }
    try {
      if (deps.signal.aborted) {
        return { text: '', error: '已停止', status: 'aborted' };
      }
      return await runAgentImpl(agentId, prompt, phase, round, slot, attachments);
    } finally {
      gate.release();
    }
  };

  return { runAgent, activeRuns, isBudgetExceeded: () => budgetExceeded };
}
