/**
 * 群聊编排 API（从 chat.ts 原样迁出，行为零改动）。
 * A244 的互斥锁随本模块一起搬：它只服务 group-chat 端点。
 */

import { parseBudgetMs } from "./shared.js";
import { promises as fsPromises } from "node:fs";
import type { Express } from "express";
import { v4 as uuidv4 } from "uuid";
import * as db from "../../db.js";
import { startSseHeartbeat } from "../../sse-heartbeat.js";
import { createSseWriter } from "../../sse-write.js";
import { runHub } from "../../run-hub.js";
import { GROUP_TURN_IDLE_TIMEOUT_MS } from "../../../shared/timing.js";
import { registry } from "../../agents/registry.js";
import { scoreAgentSkills } from "../../agents/types.js";
import { resolveAutoMerge, resolveWorktreePreference } from "../../group-preferences.js";
import { assembleGroupTranscript } from "../../history.js";
import { createTurnRunner } from "../../turn-runner.js";
import { runOrchestration, extractMentioned } from "../../orchestrator.js";
import { runPipeline, type PipelineConfig } from "../../pipeline.js";
import { orchConfigFromDb } from "../sessions.js";
import { createOrReuseWorktrees, cleanupWorktrees, isGitWorkTree, mergeWorktree, worktreeChangedFiles } from "../../worktree.js";
import { parseAttachmentRefs } from "../../attachments.js";
import { parseMessageAttachments } from "../../../shared/messageAttachments.js";
import { createGroupTask, getOrCreateWorkspaceForCwd, setGroupTaskWorktreeEnabled, updateGroupTaskStatus, updateGroupWorkspaceSlot } from "../../db.js";

/** 单轮里同时跑的棒数上限（A244）。串行模式不受影响。 */
const GROUP_MAX_CONCURRENCY = 3;
const groupChatBusy = new Set<string>();
/**
 * A1：sessionId → 本轮群聊编排的 AbortController。
 *
 * `route` 等内部阶段不建 runHub 记录、不发 run_start，前端手里的 runId 列表为空，
 * 于是「停止」请求无对象，服务端编排会继续跑完（烧额度）。按会话登记 ac 后，
 * 停止键除了逐路 POST /api/runs/:runId/stop，再补一次会话级中止即可覆盖内部阶段。
 * 与 groupChatBusy 同键、同生命周期，turn 结束即删，不留孤儿句柄。
 */
const groupChatAbortControllers = new Map<string, AbortController>();

export function registerGroupRoutes(app: Express): void {
/**
 * 群聊编排端点。
 *
 * 与 /api/chat 的分工：那个端点服务一对一（单 Agent、可续接上下文）；
 * 这个端点服务群聊（多 Agent、按编排模式调度、不做上下文续接）。
 * 两者共用同一套 AgentEvent 协议，只是群聊的每个内容事件都多带一个
 * `agentId`，前端据此把不同 Agent 的输出分流到各自的流式气泡里。
 *
 * 新增的 SSE 事件（一对一里不会出现）：
 *   group_init  —— 开场：成员名单与编排模式
 *   turn_start  —— 某个 Agent 开始发言（前端新建一个气泡）
 *   turn_done   —— 该 Agent 发言结束
 *   group_note  —— 编排过程说明（谁被跳过、主控选了谁、第几棒）
 */
app.post("/api/group-chat", async (req, res) => {
  const {
    sessionId,
    message,
    agentIds = [],
    orchestration = 'dispatch',
    model,
    cwd,
    // A62：思考强度档位。群聊的每个成员都可能是 CLI Agent，
    // 这一档对它们同样成立（档位表不同，见 modelCatalog）
    reasoningEffort,
    permissionMode,
    // P4：场景模板 id / 会话级系统提示词（可选）
    scenarioId,
    systemPrompt,
    // A225：群聊并行隔离（git worktree）。三态（A244）：
    //   true  = 强制开（任何模式，只要绑定了 git 目录）；
    //   false = 强制关（用户明确不要隔离）；
    //   undefined = 自动——并行模式（广播/带队/@多人）+ git 仓库 → 开，
    //   其余情况不开。前端未动过开关时不发这个字段，走自动。
    worktree,
    // C4 期一：结束后的汇合策略。true = 老行为（立即 merge + cleanup）；
    // false / undefined = 新默认（落 pending_review，保留检出等待用户决定）。
    autoMerge,
    // R-13：并行隔离时是否把主区 .env* 复制进成员检出（默认不注入）
    envHydrate,
    // A244：主控成员（dispatch 的路由者 / leader 的队长）。缺省 = 成员列表第一个
    controllerAgentId,
    // 群名。用户可能在建群后、发第一条消息之前就改过群名 ——
    // 那时会话还没落库（前端是本地空壳），改名只能攒着，随首条消息一起带上。
    // 不带的话，落库时会用「首条消息前 30 字」把用户起的名字盖掉。
    title,
    // 知识库面板范围，透传首轮注入（与单聊同口径）
    kbScope,
    // 2026-12-05：群头像。从通讯录建的群是**本地空壳**，上传头像那一刻
    // PATCH /api/sessions/:id 必然 404（会话行还不存在），头像只写进了
    // localStorage 镜像。首条消息建行时必须把它一起带上，否则下一次
    // hydrateGroupAvatars 会按「库里没有」把镜像清掉 —— 表现为「上传了没生效」。
    groupAvatar,
    groupAvatarImage,
    // P5：定时任务传的总时长预算（毫秒），透传给每一棒的 supervisor
    budgetMs: rawBudgetMs,
    // B8：结构化附件清单。与单聊同一份形状 —— 群聊成员各自的端口按自己的
    // 能力决定内联成图片块还是只读正文路径。老客户端不带，行为不变。
    attachments: rawGroupAttachments,
  } = req.body;
  const budgetMs = parseBudgetMs(rawBudgetMs);
  /* B8：群聊附件。解析放在最前面 —— 后面建 runner 时要把它带进每一棒，
     晚解析就得再穿一次参数。 */
  const groupAttachments = parseAttachmentRefs(rawGroupAttachments);
  // 结构化附件清单（2026-12-31）：与单聊同一份契约，落库供气泡还原胶囊/缩略图
  const groupStructuredAttachments = parseMessageAttachments(rawGroupAttachments);

  if (!message) {
    return res.status(400).json({ error: "消息不能为空" });
  }
  // C4 期一：非法值 400，不静默当 false —— 否则前端写错字段名会 silently
  // 退回「待审查」，用户以为自己开了自动汇合却永远等不到合并。
  if (autoMerge !== undefined && typeof autoMerge !== 'boolean') {
    return res.status(400).json({ error: 'autoMerge 只能是布尔值' });
  }
  if (worktree !== undefined && typeof worktree !== 'boolean') {
    return res.status(400).json({ error: 'worktree 只能是布尔值' });
  }
  // R-13：非法值 400，不静默当 false
  if (envHydrate !== undefined && typeof envHydrate !== 'boolean') {
    return res.status(400).json({ error: 'envHydrate 只能是布尔值' });
  }
  // 群头像：与 PATCH /api/sessions 同一套判据（那边是 parseAvatarField）。
  // 这里单独写一份而不是 import：路由模块之间互相引用会把「哪个文件先加载」
  // 变成隐式契约。判据很短，重复的代价小于耦合的代价。
  const avatarOf = (raw: unknown, field: string, mustBeUrl: boolean): string | null | undefined => {
    if (raw === undefined) return undefined; // 没带 = 不动
    if (raw === null || raw === '') return null;
    if (typeof raw !== 'string') throw new Error(`${field} 必须是字符串或 null`);
    if (raw.length > 512) throw new Error(`${field} 过长`);
    if (mustBeUrl && !raw.startsWith('/api/avatars/')) {
      throw new Error(`${field} 必须是 /api/avatars/ 下的地址`);
    }
    return raw;
  };
  let avatarPreset: string | null | undefined;
  let avatarImage: string | null | undefined;
  try {
    avatarPreset = avatarOf(groupAvatar, 'groupAvatar', false);
    avatarImage = avatarOf(groupAvatarImage, 'groupAvatarImage', true);
  } catch (e: any) {
    return res.status(400).json({ error: e?.message || '群头像参数非法' });
  }

  // A244：成员去重。以前重复 id 会让同一 Agent 并发跑两次——两个子进程
  // 写同一个检出（worktree 槽位还按 agentId 收敛成一个 Map，第二批覆盖第一批）。
  let members: string[] = [...new Set(
    (Array.isArray(agentIds) ? agentIds : []).filter((v: unknown): v is string => typeof v === 'string')
  )];

  /**
   * 二期：读这份群的自定义编排。
   *
   * 有阶段就走阶段流水线，没有就走原来的固定模式 —— 这是**一个明确的分叉**，
   * 不是「配置优先生效」那种隐式覆盖：用户配了图却看不到图在跑，是最难排查的一类问题。
   *
   * 读的是 `sessionId` 而不是 `session`：新群还没有 session 行，但也不可能有配置，
   * 所以「sessionId 存在 → 读库」就够了，不需要等会话落库。
   */
  let pipelineConfig: PipelineConfig | null = null;
  if (sessionId && typeof sessionId === 'string') {
    try {
      const raw = db.getGroupOrchestration(sessionId);
      if (raw.stages.length > 0) pipelineConfig = orchConfigFromDb(raw);
    } catch (e: any) {
      // 配置读不出来不该让整轮发不出去：退化为固定模式，并在流里如实说一句
      console.warn('[GroupChat] 读取自定义编排失败，本轮退回固定模式:', e?.message ?? e);
    }
  }

  /**
   * 走流水线时，真正的参与者是**配置里的槽位所属 Agent**。
   *
   * 前端同时会发 `agentIds`（它从会话里读），理论上两者一致（PUT 配置会同步
   * `agent_ids`）；但配置是服务端唯一可信来源 —— 用户改了配置却没刷新页面时，
   * 以配置为准才不会「配了三个人、只跑了一个」。
   */
  if (pipelineConfig) {
    const fromConfig = [...new Set(pipelineConfig.members.map(m => m.agentId))];
    if (fromConfig.length > 0) members = fromConfig;
  }

  if (members.length === 0) {
    return res.status(400).json({ error: "群聊至少需要一个成员" });
  }

  // 编排层要靠 availability 决定「谁能上」，状态来自探测缓存。
  // P1：探测必须放在 SSE 头之后 —— 冷启动时 SDK 单探最长 120 秒，
  // 放在头之前会让前端「点发送后零帧」。这里只记录意图，真正等待挪到下面。
  const needsProbe = registry.needsProbe(members);

  const membersJson = JSON.stringify(members);
  const now = new Date().toISOString();

  let session = sessionId ? db.getSession(sessionId) : null;
  if (!session) {
    console.log(`[GroupChat] 创建群聊会话，成员 ${members.join(', ')}`);
    session = db.createSession({
      id: sessionId || uuidv4(),
      // 有用户起的群名就用它，否则退回首条消息的截断
      title:
        (typeof title === 'string' && title.trim()) ||
        message.slice(0, 30) + (message.length > 30 ? '...' : ''),
      // 群聊没有单一模型：每个成员在调用时各自解析。'' = 未指定
      model: model || '',
      // 群聊没有单一归属 Agent
      agent_id: null,
      sdk_session_id: null,
      kind: 'group',
      agent_ids: membersJson,
      orchestration,
      // P4：群聊同样可绑定工作目录/场景
      cwd: cwd || null,
      // A62：群聊也存档位（turn-runner 会真的传给每个成员）
      reasoning_effort: reasoningEffort || null,
      scenario_id: scenarioId || null,
      system_prompt: systemPrompt || null,
      // C4 期一：本地空壳群在首条消息落库时，把用户已点过的开关一起写进去
      group_worktree: typeof worktree === 'boolean' ? (worktree ? 1 : 0) : null,
      auto_merge: typeof autoMerge === 'boolean' ? (autoMerge ? 1 : 0) : null,
      group_env_hydrate: typeof envHydrate === 'boolean' ? (envHydrate ? 1 : 0) : null,
      // 同上：本地空壳群期间上传的头像也只在这里能落库
      group_avatar: avatarPreset ?? null,
      group_avatar_image: avatarImage ?? null,
      created_at: now,
      updated_at: now,
    });
  } else {
    // 成员与模式以本次请求为准 —— 用户可能刚在群聊头部改过
    db.updateSession(session.id, { agent_ids: membersJson, orchestration });
    session = { ...session, agent_ids: membersJson, orchestration };
  }

  /**
   * C4 期一：偏好优先级 = 本次请求 > 会话落库值 > 产品默认。
   * 隔离保持三态：请求没带时读库；库里也是 NULL 才走自动策略。
   * 汇合只有两态：请求/库都没设过 → false（暂停、待审查）。
   */
  const worktreePreference = resolveWorktreePreference(worktree, {
    group_worktree: session.group_worktree,
    auto_merge: session.auto_merge,
  });
  const autoMergeEnabled = resolveAutoMerge(autoMerge, {
    group_worktree: session.group_worktree,
    auto_merge: session.auto_merge,
  });
  if (typeof worktree === 'boolean' || typeof autoMerge === 'boolean' || typeof envHydrate === 'boolean') {
    db.updateSession(session.id, {
      ...(typeof worktree === 'boolean' ? { group_worktree: worktree ? 1 : 0 } : {}),
      ...(typeof autoMerge === 'boolean' ? { auto_merge: autoMerge ? 1 : 0 } : {}),
      ...(typeof envHydrate === 'boolean' ? { group_env_hydrate: envHydrate ? 1 : 0 } : {}),
    });
  }
  // R-13：本次请求 > 会话落库值 > 默认不注入（NULL / 0 都是不注入）
  const envHydrateEnabled =
    typeof envHydrate === 'boolean' ? envHydrate : session.group_env_hydrate === 1;

  // ── A244 群互斥锁：同一群上一轮还在执行时直接 409 ─────────────────
  // 检查与占位必须落在用户消息落库之前：被拒的请求不能留下半条记录。
  // 锁的释放只在本函数唯一的 finally 里（所有早退路径都会经过）。
  if (groupChatBusy.has(session.id)) {
    return res.status(409).json({
      error: '该群上一轮还在执行中（可在界面点「停止」中止）。稍候再发，或换一个群。',
    });
  }
  groupChatBusy.add(session.id);
  /** C4 期一：本轮群聊任务台账。早退路径也要把状态收口，不能停在 running */
  let groupTaskId: string | null = null;
  /** A1：try 内创建的 ac 需要在 finally 里按身份注销，避免误删下一轮句柄 */
  let turnAbort: AbortController | null = null;
  let taskStatus: 'running' | 'pending_review' | 'completed' | 'blocked' | 'stopped' = 'running';
  try {
    // 落库用户消息（无作者）
    const userMessageId = uuidv4();
    try {
      db.createMessage({
        id: userMessageId,
        session_id: session.id,
        role: 'user',
        content: message,
        model: null,
        author_agent_id: null,
        created_at: now,
        tool_calls: null,
        attachments:
          groupStructuredAttachments && groupStructuredAttachments.length > 0
            ? JSON.stringify(groupStructuredAttachments)
            : null,
      });
    } catch (dbError: any) {
      console.error(`[GroupChat] 保存用户消息失败:`, dbError);
      return res.status(500).json({ error: "保存消息失败", detail: dbError?.message });
    }

    // SSE 头
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    startSseHeartbeat(res);

    // R-07（2026-12-28）：SSE 写缓冲（背压入队 + drain 续写 + 超限断开）
    const writer = createSseWriter(res);
    const sse = (payload: Record<string, unknown>) => {
      writer.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    // C4 期一：一轮群聊从开始就有任务 id。失败/中止也要收口状态，
    // 否则任务面板将来会把「挂掉的轮次」永远显示成运行中。
    try {
      groupTaskId = createGroupTask({
        sessionId: session.id,
        title: message.slice(0, 80),
        orchestration,
        memberIds: members,
        worktreeEnabled: false, // 真正建检出后再由 createOrReuseWorktrees 落槽位
        autoMerge: autoMergeEnabled,
      }).id;
    } catch (e: any) {
      console.warn('[GroupChat] 任务台账创建失败（不影响本轮执行）:', e?.message ?? e);
    }
    /** 槽位状态采集失败不能顶掉编排结果；磁盘现场仍在 DB 之外独立存在 */
    const markSlot = (
      /** 槽位键（memberId，非编排路径退化成 agentId）—— 二期起定位依据是它 */
      slotKey: string,
      patch: Parameters<typeof updateGroupWorkspaceSlot>[2]
    ): void => {
      try {
        updateGroupWorkspaceSlot(session.id, slotKey, {
          ...patch,
          ...(groupTaskId ? { taskId: groupTaskId } : {}),
        });
      } catch (e: any) {
        console.warn(`[GroupChat] 槽位 ${slotKey} 状态更新失败:`, e?.message ?? e);
      }
    };

    /** 成员展示名（note 与交接物里都用人话；查不到就退回 id） */
    const displayNameOf = (id: string) => registry.get(id)?.name || id;

    // P6：每一棒的生命周期归 RunSupervisor，与界面连接无关——断开只退订，
    // 不中止（旧的 20s 断线宽限已删除）。
    const ac = new AbortController();
    turnAbort = ac;
    groupChatAbortControllers.set(session.id, ac);
    res.on('close', () => {
      // R-07：连接已关，丢弃未写的队列并摘掉 drain 监听（run 照常跑完落库）
      writer.close();
      if (res.writableEnded) return;
      console.log('[GroupChat] 客户端断开：run 与连接无关，保持运行');
    });

    /**
     * 「让某个 Agent 就给定 prompt 发言」搬到了 server/turn-runner.ts（A41）：
     * 动态工作流的 dispatch/broadcast/relay/debate 走的是同一份实现，
     * 群聊路由只留下 SSE 与断开口。
     */
    // A225：worktree 批次。在下面按需创建；createTurnRunner 的 cwdFor 用闭包取值
    let wtBatch: Awaited<ReturnType<typeof createOrReuseWorktrees>> | null = null;
    const turn = createTurnRunner({
      session,
      model,
      // A244：请求体 > 会话里存的目录（与一对一 /api/chat 同一口径）。
      // 以前群聊只认请求体，会话里 PATCH 过的目录在第二轮就悄悄失效，
      // 兜底直接退到服务进程目录——在那里写文件是事故。
      cwd: cwd || session.cwd || undefined,
      // A225：worktree 隔离时按成员取各自的检出目录。wtBatch 在下面才创建，
      // 用闭包取值（未启用时恒为 undefined，回落共享目录）
      // 二期：先按槽位找 —— 同一 Agent 两个槽位各有一份检出；槽位没命中
      // 才退回按 Agent 找（非编排路径与老数据）。
      cwdFor: (agentId, memberId) =>
        (memberId ? wtBatch?.slots.get(memberId)?.dir : undefined) || wtBatch?.slots.get(agentId)?.dir,
      reasoningEffort: reasoningEffort || session.reasoning_effort || undefined,
      // A123：每一棒也要吃会话里存的权限档（请求体没带时兜住），与一对一同一口径
      permissionMode: permissionMode || session.permission_mode || undefined,
      scenarioId,
      kbScope,
      triggerPrompt: message,
      signal: ac.signal,
      /* B8：用户这一轮挂的附件 —— 由每个成员端口自己判能力后内联 */
      ...(groupAttachments.length ? { attachments: groupAttachments } : {}),
      // A244 闸门：并发信号量（默认 3 棒）+ 单棒空闲超时（shared/timing.ts，
      // env OPC_GROUP_IDLE_TIMEOUT_MS 可覆盖——env 在消费方读，shared 常量
      // 要跟客户端 watchdog 同文件打包，浏览器里没有 process）。
      maxConcurrency: GROUP_MAX_CONCURRENCY,
      idleTimeoutMs: Number(process.env.OPC_GROUP_IDLE_TIMEOUT_MS) || GROUP_TURN_IDLE_TIMEOUT_MS,
      // P5：定时任务的预算透传给每一棒的 supervisor
      ...(budgetMs ? { budgetMs } : {}),
      // A122：界面上的「停止」走这里按下 controller
      abortTurn: () => {
        if (!ac.signal.aborted) ac.abort();
      },
      emitBlocks: events => {
        for (const e of events) {
          // R-07：背压由 writer 接管；客户端已断开时 writer 静默忽略，
          // 本轮继续跑完并落库，事件仍在 runHub 里等重连
          writer.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
        }
      },
      emitFrame: sse,
    });
    const runAgent = turn.runAgent;

    sse({
      type: 'group_init',
      sessionId: session.id,
      orchestration,
      members,
      userMessageId,
      // 二期：本轮按自定义编排的图在跑。前端据此在头部标一句「自定义编排」，
      // 否则模式下拉还显示「分派」，用户会以为配置没生效。
      ...(pipelineConfig ? { pipeline: true, stageCount: pipelineConfig.stages.length } : {}),
    });

    // P1：先让前端拿到 group_init，再等探测。
    // 缓存热时不发 note，避免每轮都多一条噪声。
    if (needsProbe) {
      sse({ type: 'group_note', text: '正在检查成员状态，首次启动可能需要几秒…' });
      await registry.ensureProbed(members);
      // 探测期间用户可能已经点了停止/关掉面板；别再对着已关闭的 SSE 跑一整场。
      if (ac.signal.aborted) {
        console.log('[GroupChat] 探测期间客户端离开，跳过本轮');
        writer.end();
        return;
      }
    }

    // A244：群聊背景转录。取本轮提问之前的已完成发言（末尾悬空的 user 就是
    // 本轮提问，装配器会跳过它），带 token 预算截断；读不到就不注入。
    // 这解决「把刚才那个再改一下」里「刚才」无据可依的问题；
    // CLI 会话续接依旧不做（取舍见 orchestrator.ts 头注释）。
    let messageForOrchestration = message;
    try {
      const transcript = assembleGroupTranscript(db.getMessagesBySession(session.id), displayNameOf, {
        // M3：按 id 排除本轮提问，不再靠「跳过尾随 user 行」——
        // 那个规则会把运行中追加的 steering / correction 行一起吞掉。
        excludeIds: [userMessageId],
      });
      if (transcript) {
        messageForOrchestration = `${transcript}\n\n【本次请求】\n${message}`;
        console.log(`[GroupChat] 注入群聊背景转录 ${transcript.length} 字`);
      }
    } catch (e: any) {
      console.warn('[GroupChat] 群聊背景读取失败（不影响本轮）:', e?.message ?? e);
    }

    try {
      // ── A225/A244：worktree 隔离的创建 ────────────────────────────
      // 三态语义（见上文解构处注释）：
      //   worktreePreference === true   → 强制开（任何模式，只要绑定了 git 目录）；
      //   worktreePreference === false  → 强制关（用户明确不要隔离）；
      //   undefined（没设过）→ 自动：并行模式 + git 仓库才开。
      // 并行 = 广播 / 带队 / @ 到多个成员；分派、接力、辩论是串行的，
      // 不会同时写目录，不值得为它们建检出。单成员的「群」同样跳过。
      // 二期：自定义编排只要有任一阶段是「并行且多成员」，同样需要隔离 ——
      // 阶段之间的串行不影响这个判断，同一阶段内并行就是会同时写目录。
      const pipelineHasParallelStage =
        !!pipelineConfig &&
        pipelineConfig.stages.some(
          s => s.execution === 'parallel' && s.memberIds.length > 1
        );
      const isParallelMode =
        pipelineHasParallelStage ||
        orchestration === 'broadcast' ||
        orchestration === 'leader' ||
        (orchestration === 'mention' &&
          extractMentioned(message, members, displayNameOf).length > 1);
      const wantWorktree =
        (worktreePreference === true || (worktreePreference === undefined && isParallelMode)) &&
        members.length > 1 &&
        typeof session.cwd === 'string' &&
        !!session.cwd;
      if (wantWorktree) {
        // wantWorktree 已确认 session.cwd 是非空字符串；TS 的收尾进不了分支，这里收一次
        const repoDir = session.cwd as string;
        const isRepo = await isGitWorkTree(repoDir);
        if (!isRepo) {
          sse({
            type: 'group_note',
            text: isParallelMode
              ? `并行执行但没有隔离可用（${repoDir} 不是 git 仓库）：成员将同时写同一目录，输出可能互相覆盖。` +
                '建议先把目录提交进 git，或改用接力、分派这类串行模式'
              : `已开启并行隔离，但工作目录不是 git 仓库（${repoDir}），本轮退回共享目录执行`,
          });
        } else {
          const workspace = getOrCreateWorkspaceForCwd(repoDir, session.title);
          /**
           * 二期：编排路径按**槽位**建检出。
           *
           * 同一个 Agent 以「主控 / 审查」两个身份进群时，两处都要能同时改
           * 文件。只按 agentId 建的话它们共用一个目录，隔离等于没做，而且
           * 后一个槽位会把前一个的检出记录覆盖掉。
           */
          const worktreeMembers = pipelineConfig
            ? pipelineConfig.members.map(m => ({ agentId: m.agentId, memberId: m.id }))
            : members;
          wtBatch = await createOrReuseWorktrees(session.id, worktreeMembers, repoDir, {
            taskId: groupTaskId ?? undefined,
            workspaceId: workspace?.id ?? null,
            copyEnv: envHydrateEnabled,
          });
          for (const f of wtBatch.failures) {
            sse({ type: 'group_note', text: `${displayNameOf(f.agentId)} 的隔离检出创建失败（${f.reason}），退回共享目录` });
          }
          for (const slotKey of wtBatch.reused) {
            // reused 存的是槽位键，显示名要从槽位上取 Agent —— 编排路径下
            // 槽位 id 不是 Agent id，直接 displayNameOf(slotKey) 会显示成 uuid。
            const slot = wtBatch.slots.get(slotKey);
            sse({
              type: 'group_note',
              text: `复用 ${displayNameOf(slot?.agentId ?? slotKey)} 上一轮的隔离检出（${slot?.dir}），改动仍在原处`,
            });
          }
          if (wtBatch.hadLeftovers && wtBatch.reused.length === 0) {
            sse({ type: 'group_note', text: `上次保留的隔离检出还在 ${wtBatch.root}（本轮用新检出，旧目录原样不动）` });
          }
          const made = wtBatch.slots.size;
          if (made > 0 && groupTaskId) setGroupTaskWorktreeEnabled(groupTaskId, true);
          if (made > 0) {
            sse({
              type: 'group_note',
              text: `已开启并行隔离：${made} 位成员各在独立检出中执行，` +
                (autoMergeEnabled ? '结束后逐个汇合（绝不自动 push）' : '结束后保留检出，等待审查后再汇合（绝不自动 push）'),
            });
            // R-14：如实说明隔离边界 —— 只隔离源代码文件，依赖目录与主区共享
            sse({
              type: 'group_note',
              text: '并行隔离只隔离源代码文件；依赖目录 node_modules 与主区共享（可写），Agent 对依赖的改动会作用到主区',
            });
            // R-13：.env* 默认不注入；只有用户显式开启才复制，并明确告知风险
            if (envHydrateEnabled) {
              sse({
                type: 'group_note',
                text: '已把主目录的 .env* 复制进成员检出：Agent 可读取其中的秘密（可在群设置里关闭）',
              });
            } else {
              const hasEnvFile = await fsPromises
                .readdir(repoDir, { withFileTypes: true })
                .then(es => es.some(e => e.isFile() && /^\.env(\..+)?$/.test(e.name)))
                .catch(() => false);
              if (hasEnvFile) {
                sse({
                  type: 'group_note',
                  text: '本轮未向成员检出注入主目录的 .env*（如需环境配置，可在群设置里开启「向隔离检出注入 .env 配置」）',
                });
              }
            }
          }
        }
      } else if (worktreePreference === false && isParallelMode && members.length > 1 && session.cwd) {
        // 用户明确关了隔离却要并行写目录：如实提醒一句（不是错误——
        // 用户可能就是要对比式问答，多数成员并不会写文件）
        sse({ type: 'group_note', text: '并行隔离已关闭：并行成员将在同一目录执行，写文件时可能互相覆盖' });
      }

      // 成员完成标记：汇合时只处理真的跑完编排的成员（中止/失败的不汇合——
      // 半途而废的改动也可能是有用的，但它没有走完编排，由用户自己在检出里看）
      let orchestrationFinished = false;
      /**
       * 二期：流水线的结局。它比 `orchestrationFinished` 多一档信息 ——
       * 「停在中途」与「被用户中止」在收尾时处置不同（前者要留现场并标 blocked）。
       */
      let pipelineStatus: 'completed' | 'paused' | 'failed' | 'aborted' | null = null;
      try {
        if (pipelineConfig) {
          // ── 二期：按用户画的那张图推进阶段 ────────────────────────
          // 槽位级模型与身份通过 runAgent 的第五参下去；编排层只认槽位，不认 Agent。
          const pipelineResult = await runPipeline(pipelineConfig, messageForOrchestration, {
            runSlot: (slot, prompt, phase, round, stageId) =>
              runAgent(slot.agentId, prompt, phase, round, {
                memberId: slot.id,
                model: slot.model || null,
                // M2：阶段归因给台账；没有阶段（理论上不会）就缺省
                ...(stageId ? { stageId } : {}),
              }),
            note: text => sse({ type: 'group_note', text }),
            onStage: ev => sse(ev as unknown as Record<string, unknown>),
            displayName: displayNameOf,
            isUsable: id => registry.get(id)?.status.availability === 'ready',
            signal: ac.signal,
            // M2 replan：连败跨轮看台账；预算已触顶时 replan 不许再起一棒
            failureStreak: () => db.consecutiveFailedLedgerRuns(session.id),
            isBudgetExceeded: () => turn.isBudgetExceeded(),
          });
          pipelineStatus = pipelineResult.status;
          // 只有整张图走完才算「编排完成」：停在中途的现场不能自动汇合，
          // 否则用户还没看到的半成品会直接进主工作区。
          orchestrationFinished = !ac.signal.aborted && pipelineResult.status === 'completed';
        } else {
          await runOrchestration(
            {
              mode: orchestration,
              members,
              prompt: messageForOrchestration,
              // A244：主控可指定；不合法（不在成员列表）时编排层自行回落第一个成员
              controllerAgentId:
                typeof controllerAgentId === 'string' && controllerAgentId.trim()
                  ? controllerAgentId.trim()
                  : undefined,
            },
            {
              runAgent,
              note: text => sse({ type: 'group_note', text }),
              displayName: displayNameOf,
              skillScore: id => {
                const agent = registry.get(id);
                return agent ? scoreAgentSkills(agent.skills ?? [], message) : 0;
              },
              // 只把真正可用的 Agent 纳入编排：把任务派给一个必然失败的人，
              // 只会浪费一轮调用并给用户一个空结果
              isUsable: id => registry.get(id)?.status.availability === 'ready',
              // M2 replan：接力一失败就停，本轮内攒不到 N 次；连败必须跨轮看台账
              failureStreak: () => db.consecutiveFailedLedgerRuns(session.id),
            }
          );
          orchestrationFinished = !ac.signal.aborted;
        }
      } finally {
        /* M2：预算触顶。编排层已经停止派发，这里把任务标成 blocked（不是
           stopped —— 用户没有点停止），并给一句人话说明。 */
        const budgetHit = turn.isBudgetExceeded();
        if (budgetHit) {
          sse({ type: 'group_note', text: '编排预算已用尽，本轮提前结束。可在「自主编排」里提高上限后继续。' });
        }
        taskStatus = orchestrationFinished && !budgetHit
          ? autoMergeEnabled
            ? 'completed'
            : 'pending_review'
          : budgetHit || pipelineStatus === 'paused' || pipelineStatus === 'failed'
            ? // 停在某个阶段：这不是「用户停了」，而是编排判定没过。任务面板必须
              // 能和 stopped 区分开，否则用户会以为是自己手滑点了停止。
              'blocked'
            : 'stopped';

        if (wtBatch) {
          // ── C4 期一：autoMerge=true 保持老行为，逐字保留 A244 的现场规则 ──
          if (orchestrationFinished && autoMergeEnabled) {
            // 串行汇合：并发 merge 会互相踩主区的 index
            const keep = new Set<string>();
            for (const [slotKey, slot] of wtBatch.slots) {
              // 显示名与合并署名取槽位上的 Agent：编排路径下槽位 id 是 uuid
              const who = displayNameOf(slot.agentId);
              const outcome = await mergeWorktree(wtBatch, slot, who);
              switch (outcome.kind) {
                case 'merged':
                  markSlot(slotKey, { status: 'merged', changes: null });
                  sse({
                    type: 'group_note',
                    text: `已汇合 ${who} 的改动（${outcome.files} 个文件）`,
                  });
                  break;
                case 'clean':
                  markSlot(slotKey, { status: 'merged', changes: null });
                  sse({ type: 'group_note', text: `${who} 没有文件改动` });
                  break;
                case 'conflict':
                  keep.add(slotKey);
                  markSlot(slotKey, { status: 'conflict', changes: outcome.files });
                  sse({
                    type: 'group_note',
                    text:
                      `${who} 的改动与主工作区冲突：${outcome.files.join('、')}。` +
                      `已停止自动汇合，改动保留在分支 ${outcome.branch}（检出：${outcome.dir}），解完后自行合并或删除`,
                  });
                  break;
                case 'failed':
                  // A244：失败也保留。以前这里不进 keep，cleanupWorktrees 会把
                  // 分支与检出连成果一起删掉（提交身份缺失 / 钩子拒绝 / 主区脏
                  // 都会走到这里）。现在原样留下并告诉用户在哪。
                  keep.add(slotKey);
                  markSlot(slotKey, { status: 'failed', changes: null });
                  sse({
                    type: 'group_note',
                    text: `汇合 ${who} 的改动失败：${outcome.reason}。` +
                      `改动已原样保留——分支 ${slot.branch}，检出 ${slot.dir}；可自行取回或删除`,
                  });
                  break;
              }
            }
            await cleanupWorktrees(wtBatch, keep);
            if (keep.size > 0) taskStatus = 'blocked';
          } else {
            // ── C4 期一：暂停汇合。一个槽位都不清，主工作区不碰 ──
            // 成功但 autoMerge=false、以及中止/异常，都进待审查：中途的改动
            // 也可能是用户要的现场，删掉才是不可逆的错误（A244 同一条纪律）。
            let changedSlots = 0;
            for (const [slotKey, slot] of wtBatch.slots) {
              const files = await worktreeChangedFiles(slot);
              if (files.length > 0) changedSlots += 1;
              markSlot(slotKey, { status: 'pending_review', changes: files });
            }
            if (wtBatch.slots.size > 0) {
              const reason = orchestrationFinished
                ? '本轮编排完成'
                : ac.signal.aborted
                  ? '本轮已中止'
                  : pipelineStatus === 'paused' || pipelineStatus === 'failed'
                    ? '编排停在中途（未判定通过）'
                    : '编排异常中断';
              sse({
                type: 'group_note',
                text:
                  `${reason}：${wtBatch.slots.size} 个隔离检出未合并、未删除，` +
                  `${changedSlots} 个有待审查改动，原样保留在 ${wtBatch.root}；主工作区未被改动`,
              });
            }
          }
        }
      }
    } catch (err: any) {
      taskStatus = 'blocked';
      if (wtBatch) {
        for (const [slotKey, slot] of wtBatch.slots) {
          try {
            const files = await worktreeChangedFiles(slot);
            markSlot(slotKey, { status: 'pending_review', changes: files });
          } catch {
            /* 现场保留优先，状态写不进去也不能再抛 */
          }
        }
      }
      console.error(`[GroupChat] 编排失败:`, err);
      sse({ type: 'error', message: err?.message || '编排失败' });
    }

    if (groupTaskId) {
      try {
        updateGroupTaskStatus(groupTaskId, taskStatus);
      } catch (e: any) {
        console.warn('[GroupChat] 任务状态收口失败:', e?.message ?? e);
      }
    }

    sse({ type: 'done' });
    console.log(`[GroupChat] 请求完成 ✓ (${orchestration})`);
    writer.end();
  } finally {
    // A244：互斥锁只在真正结束时释放（探测期间离开、500、编排异常全都会经过）
    groupChatBusy.delete(session.id);
    // A1：同键注销本轮中止句柄（只删自己那一只，避免误删下一轮新句柄）
    if (turnAbort && groupChatAbortControllers.get(session.id) === turnAbort) {
      groupChatAbortControllers.delete(session.id);
    }
  }
});

/**
 * A1：会话级停止——覆盖 runHub 里还没有 runId 的内部阶段（route / dispatch）。
 *
 * 与 `/api/runs/:runId/stop` 互补：那个按 runId 停已经开跑的棒，这个按 sessionId
 * 掐掉编排的 AbortController 并补停该会话所有活跃 run。没有本轮编排时回 404，
 * 不返回 200 假装成功。
 */
app.post("/api/chat/group/:sessionId/stop", (req, res) => {
  const sessionId = String(req.params.sessionId ?? '');
  const ac = groupChatAbortControllers.get(sessionId);
  if (!ac) {
    return res.status(404).json({ error: "该会话没有正在进行的群聊编排" });
  }
  if (!ac.signal.aborted) ac.abort();
  let stoppedRuns = 0;
  for (const run of runHub.activeRuns()) {
    if (run.sessionId === sessionId && runHub.stop(run.runId)) stoppedRuns++;
  }
  console.log(`[GroupChat][Stop] 已中止会话 ${sessionId} 的编排（${stoppedRuns} 个活跃 run）`);
  res.json({ ok: true, sessionId, stoppedRuns });
});
}
