import { useState, useCallback, useRef } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { Message, OrchestrationMode } from '../types';
import { groupAutoMergeState, groupEnvHydrateState, groupWorktreeState } from '../sessionFlags';
// A132：与单聊共用同一个待授权队列与唯一答复出口
import { push as pushPermission, markSessionEnded } from '../permissions/permissionStore';
import {
  applyRunEvent,
  textOfBlocks,
  thinkingOfBlocks,
  toolCallsOfBlocks,
  type Block,
  type KbCitationRef,
  type RunEvent,
} from '../../shared/blocks';
import { api } from '../api';
import { parseMessageAttachments } from '../../shared/messageAttachments';
// 与单聊同口径：把知识库面板选的范围带给服务端，首轮注入据此决定是否引用历史。
import { readSavedKbScope } from '../components/kb/KnowledgeBasePanel';
import { httpErrorText } from '../lib/http-error';
// 3.3：分帧/静默看门狗/rAF 合并/after-seq 重连/停止收口都在共享引擎里，
// 这里只保留「事件 → 气泡」的领域映射。
import { createRunStream, type RunStreamEngine } from '../lib/run-stream';
import { groupAvatar, groupAvatarImage } from '../sessionFlags';

/**
 * 群聊消息流 hook。
 *
 * 与 `useChat` 的分工：那个服务一对一（单 Agent、单气泡、可续接上下文）；
 * 这个服务群聊（多 Agent、每个 turn 一个独立气泡、按编排模式调度）。
 *
 * ## 事件契约（E1 之后）
 *
 *   group_init  { sessionId, orchestration, members, userMessageId }
 *   run_start   { runId, messageId, agentId, model, phase?, round? }
 *   block_open / block_delta / block_patch / block_close / snapshot
 *   turn_done   { agentId, messageId, runId, duration?, cost?, tokens? }
 *   group_note  { text }
 *   done
 *
 * 每一棒（turn）是一个独立的 run：broadcast 模式下多路并发时，
 * 靠 runId 把事件分流到各自的气泡，不再用 agentId 猜「当前在说哪个」——
 * dispatch 模式下同一个 Agent 会先后有 路由/执行/汇总 三棒，
 * 按 agentId 归位必然把汇总写进已经结束的执行气泡。
 *
 * ## A41 之后：工作流复用同一条流
 *
 * 动态工作流（/api/workflow/run）吐的是**同一套事件**，所以
 * `runWorkflowScript` 与 `sendGroupMessage` 共用下面的
 * `createEventStreamSession`：块累积逻辑只有一份（还在 shared/blocks.ts
 * 的 applyRunEvent），两处调用方各自持有一个独立的 run 状态表。
 * 如果将来加第三种「往会话里灌事件」的入口，也应该复用它而不是再抄一遍。
 */

interface RunState {
  runId: string;
  messageId: string;
  agentId: string;
  phase?: string;
  blocks: Block[];
  streaming: boolean;
  error?: string;
  /** 失败分类（服务端盖章；'auth' → 错误卡渲染「去登录 / 重新探测」） */
  errorKind?: string;
  /** A175：首轮知识库引用；undefined = 本轮没注入，UI 不显示 */
  kbRefs?: KbCitationRef[];
}

/** 六种编排模式。group_init 里的值必须落在这里面才算合法 */
const KNOWN_MODES: OrchestrationMode[] = ['dispatch', 'broadcast', 'relay', 'debate', 'mention', 'leader'];

/**
 * 一个阶段在进度条上的样子（二期）。
 *
 * 只保留渲染需要的字段：`stageId` 是键（**不是 index** —— 退回重试会让 index
 * 反复跳，按 index 归位会把「第 3 阶段重试」写成「第 1 阶段通过」）。
 */
export interface StageProgressEntry {
  stageId: string;
  name: string;
  index: number;
  total: number;
  state: 'running' | 'passed' | 'ignored' | 'retrying' | 'stopped' | 'aborted';
  attempt: number;
  reason?: string;
}

interface UseGroupChatOptions {
  currentSessionId: string | null;
  agentIds: string[];
  orchestration: OrchestrationMode;
  title?: string;
  /**
   * 会话绑定的工作目录。必须与请求一起发：本地空壳群在首条消息之前选的目录
   * 只在前端内存里（setSessionCwd 对 isLocal 直接 return），请求不带 cwd 时
   * 服务端会把会话建成 cwd=null，成员随后退到 process.cwd()（安装目录）——
   * 与单聊 useChat 的 `cwd: currentCwd` 同一口径。
   */
  cwd?: string | null;
  /** 追加或合并一条消息到当前会话（按 id 匹配，命中则合并字段） */
  upsertMessage: (message: Message) => void;
  onOrchestrationSync?: (mode: OrchestrationMode) => void;
}

/**
 * 一次 SSE 会话的领域映射层：群聊与工作流共用。
 *
 * 机制层（run 表 / rAF 合并 / 停止 / after-seq 重连 / seal / 看门狗）已提到
 * `lib/run-stream.ts`；这里只回答「一条事件落到哪个气泡的哪个字段」。
 */
function createEventStreamSession(opts: {
  upsertMessage: (message: Message) => void;
  currentSessionId: string | null;
  onOrchestrationSync?: (mode: OrchestrationMode) => void;
  /** 二期：阶段进度帧。只有自定义编排会发，其它路径永不触发 */
  onStage?: (entry: StageProgressEntry) => void;
}) {
  const { upsertMessage } = opts;

  const pushMessage = (r: RunState) => {
    upsertMessage({
      id: r.messageId,
      role: 'assistant',
      agentId: r.agentId,
      timestamp: new Date(),
      isStreaming: r.streaming,
      blocks: [...r.blocks],
      // 兼容字段：列表预览、导出、旧组件仍读
      content: textOfBlocks(r.blocks),
      toolCalls: toolCallsOfBlocks(r.blocks),
      thinking: thinkingOfBlocks(r.blocks) || undefined,
      error: r.error,
      errorKind: r.errorKind,
      kbRefs: r.kbRefs,
    });
  };

  const engine = createRunStream<RunState>({
    flush: pushMessage,
    resume: (r, after, signal) =>
      api.stream(`/api/runs/${r.runId}/stream?after=${after}`, { signal }),
    stopRun: r => { api.post(`/api/runs/${r.runId}/stop`).catch(() => {}); },
    onEvent: (data, ctx) => handleEvent(data, ctx),
  });

  const openRun = (data: any, ctx: RunStreamEngine<RunState>) => {
    const runId: string = data.runId;
    if (!runId) return;
    const existing = ctx.runs.get(runId);
    if (existing) return;
    const r: RunState = {
      runId,
      messageId: data.messageId || uuidv4(),
      agentId: data.agentId || 'assistant',
      phase: data.phase,
      blocks: [],
      streaming: true,
    };
    ctx.addRun(r, r.messageId);
    // 先落一个空气泡：用户能立刻看到「谁开始说话了」
    pushMessage(r);
  };

  const handleEvent = (data: any, ctx: RunStreamEngine<RunState>) => {
    switch (data.type) {
      case 'group_init':
        // 工作流的 group_init 带的是 'workflow'（不在五种模式里）——
        // 只有合法模式才回写，否则会用脏值覆盖用户的模式选择
        if (data.orchestration && (KNOWN_MODES as string[]).includes(data.orchestration) && opts.onOrchestrationSync) {
          opts.onOrchestrationSync(data.orchestration);
        }
        break;

      case 'run_start':
        if (typeof data.seq === 'number') ctx.noteSeq(data.runId, data.seq);
        openRun(data, ctx);
        break;

      case 'kb_refs': {
        // A175：知识库引用挂在气泡上，不进 blocks（不影响折叠/快照）
        if (typeof data.seq === 'number' && data.runId) ctx.noteSeq(data.runId, data.seq);
        const r = ctx.runs.get(data.runId);
        if (!r) break;
        r.kbRefs = Array.isArray(data.citations) ? data.citations : [];
        ctx.schedule(r.runId);
        break;
      }

      case 'block_open':
      case 'block_delta':
      case 'block_patch':
      case 'block_close':
      case 'snapshot': {
        if (typeof data.seq === 'number' && data.runId) ctx.noteSeq(data.runId, data.seq);
        const r = ctx.runs.get(data.runId);
        if (!r) break;
        if (applyRunEvent(r.blocks, data as RunEvent)) ctx.schedule(r.runId);
        break;
      }

      case 'turn_done': {
        const runId = data.runId || ctx.runByMessage.get(data.messageId);
        const r = runId ? ctx.runs.get(runId) : undefined;
        if (!r) break;
        r.streaming = false;
        // 防御性收口：turn_done 理论上排在所有 block_close 之后，但少一帧就会
        // 让 thinking/tool spinner 永久转下去；seal 只动仍处于流式态的块，幂等。
        ctx.seal(r);
        // 用量随 turn_done 下发；没有就是没有，不写 0 冒充「免费」
        pushMessage(r);
        upsertMessage({
          id: r.messageId,
          role: 'assistant',
          content: textOfBlocks(r.blocks),
          timestamp: new Date(),
          isStreaming: false,
          durationMs: typeof data.duration === 'number' ? data.duration : undefined,
          cost: typeof data.cost === 'number' ? data.cost : undefined,
          tokens: typeof data.tokens === 'number' ? data.tokens : undefined,
          kbRefs: r.kbRefs,
        });
        break;
      }

      case 'error': {
        // 有归属的错误挂到当前 run；没有归属的（编排层整体失败）单独一条
        const r = data.runId ? ctx.runs.get(data.runId) : undefined;
        if (r) {
          r.error = data.message || '未知错误';
          // auth 类错误带结构化分类（单聊与群聊同一份契约）
          r.errorKind = data.errorKind ? String(data.errorKind) : undefined;
          ctx.schedule(r.runId);
        } else {
          upsertMessage({
            id: uuidv4(),
            role: 'assistant',
            content: '',
            agentId: data.agentId,
            timestamp: new Date(),
            error: data.message || '编排失败',
          });
        }
        break;
      }

      case 'group_note':
        // 编排叙述只进内存不落库：刷新后重放会让用户以为重新发生了。
        // 同时包成一个 note 块，渲染层不必为它单开一条分支。
        upsertMessage({
          id: uuidv4(),
          role: 'assistant',
          content: data.text || '',
          timestamp: new Date(),
          note: true,
          blocks: [{ id: uuidv4(), type: 'note', text: data.text || '', level: 'info' }],
        });
        break;

      case 'orch_stage':
        // 二期：自定义编排的阶段状态帧。它不进消息流 ——
        // 阶段进度是「本轮跑到哪」的全局状态，塞进对话会刷屏且刷新后消失。
        if (opts.onStage && data.stageId) {
          opts.onStage({
            stageId: String(data.stageId),
            name: String(data.name ?? ''),
            index: Number(data.index ?? 0),
            total: Number(data.total ?? 0),
            state: data.state as StageProgressEntry['state'],
            attempt: Number(data.attempt ?? 1),
            reason: data.reason ? String(data.reason) : undefined,
          });
        }
        break;

      case 'permission_request':
        pushPermission(
          {
            requestId: data.requestId,
            toolUseId: data.toolUseId || '',
            toolName: data.toolName,
            input: data.input,
            // 会话 id 可能还是空壳（本地新建的群没落库）：用空串占位。
            // 答复按 requestId 反查，本来就不依赖这个字段；这里只影响「排在第几位」。
            sessionId: opts.currentSessionId ?? '',
            timestamp: Date.now(),
            risk: data.risk,
            rule: data.rule,
            // C5：群聊同样只展示服务端派生的子代理归属，不改答复路由
            subagent: data.subagent?.id && data.subagent?.title
              ? { id: String(data.subagent.id), title: String(data.subagent.title) }
              : undefined,
            // P4：群聊卡片同样按服务端下发的目录渲染
            options: Array.isArray(data.options) ? data.options : undefined,
            expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : undefined,
          },
          'group',
          Date.now(),
          // M5：群聊是多个 run 并行，卡必须带上是哪一轮的 ——
          // 否则某个成员收尾时会把另一个成员还在等的授权一起摘掉。
          // 事件没带 runId 就不填，收敛时退回会话级（不伪造）。
          typeof data.runId === 'string' ? data.runId : undefined
        );
        break;

      case 'done':
        // 流结束 = 这一轮彻底收尾（群聊每条 run 结束只发 turn_done，
        // done 才是整条流的终点）。此刻还挂着的待答复项已被服务端按 cancelled
        // 兑现，前端留着就是永远批不掉的僵尸卡。
        //
        // 刻意**不**在 `error` 里清：群聊的 error 是**单条 run** 级别的，
        // 一个 Agent 报错不该把同会话里另一条还在等授权的卡一起抹掉。
        //
        // 这里也**刻意不传 runId**：`done` 是整条流的终点（不是单条 run 的
        // turn_done），此刻所有 run 都已收口，整会话的 pending 卡都该摘。
        markSessionEnded(opts.currentSessionId ?? '');
        break;
    }
  };

  // 停止/收口/重连/看门狗都在 engine 里；这里保持原来的返回形状，
  // 群聊发言与工作流脚本两处调用方一行都不用改。
  return {
    handleEvent: (data: any) => engine.handleEvent(data),
    consume: engine.consume,
    consumeWithReconnect: engine.consumeWithReconnect,
    drain: engine.drain,
    dispose: engine.dispose,
    stop: engine.stop,
    signal: engine.signal,
    isStopped: engine.isStopped,
  };
}

export function useGroupChat(options: UseGroupChatOptions) {
  const {
    currentSessionId,
    agentIds,
    orchestration,
    title,
    cwd,
    upsertMessage,
    onOrchestrationSync,
  } = options;

  const [isLoading, setIsLoading] = useState(false);
  /**
   * 二期：本轮自定义编排的阶段进度。`null` = 本轮没走自定义编排（不渲染进度条）。
   *
   * 为什么留在 hook 里而不是挂到某条消息上：阶段是**整轮**的状态，
   * 不属于任何一个气泡；退回重试时同一个阶段会被多次进入，
   * 挂在消息上就会出现「第 1 阶段通过」和「第 1 阶段重试」两条并存。
   */
  const [stageProgress, setStageProgress] = useState<StageProgressEntry[] | null>(null);

  /**
   * 当前这条流。群聊发言与工作流脚本共用一个槽位 —— 同一时刻只有一轮在发
   * （`isLoading` 已经把并发挡住了），所以不需要按 runId 建表。
   */
  const streamRef = useRef<ReturnType<typeof createEventStreamSession> | null>(null);

  /** 新开一条流会话（群聊发言与工作流共用同一套状态机） */
  const newSession = () =>
    createEventStreamSession({
      upsertMessage,
      currentSessionId,
      onOrchestrationSync,
      onStage: entry => {
        setStageProgress(prev => {
          const next = prev ? [...prev] : [];
          const at = next.findIndex(x => x.stageId === entry.stageId);
          if (at >= 0) next[at] = entry;
          else next.push(entry);
          // 按 index 排序：退回重试会让帧的到达顺序与阶段顺序不一致
          next.sort((a, b) => a.index - b.index);
          return next;
        });
      },
    });

  const sendGroupMessage = useCallback(
    async (
      messageContent: string,
      attachments?: import('../components/composer/composerModel').ComposerAttachmentRef[]
    ) => {
      if (!messageContent.trim() || isLoading) return;
      if (!currentSessionId || agentIds.length === 0) return;

      upsertMessage({
        id: uuidv4(),
        role: 'user',
        content: messageContent,
        timestamp: new Date(),
        // 结构化附件（2026-12-31）：乐观气泡立刻有胶囊/缩略图
        ...(() => {
          const atts = parseMessageAttachments(attachments ?? null);
          return atts && atts.length > 0 ? { attachments: atts } : {};
        })(),
      });

      setIsLoading(true);
      // 上一轮的阶段进度属于上一轮：不清掉会在新一轮开局显示旧阶段
      setStageProgress(null);
      const stream = newSession();
      streamRef.current = stream;

      try {
        const response = await api.stream('/api/group-chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // A122：停止要能掐掉这条流（否则气泡继续往下长字）
          signal: stream.signal,
          body: JSON.stringify({
            sessionId: currentSessionId,
            message: messageContent,
            agentIds,
            orchestration,
            title,
            // 工作目录：必须与消息同发。本地空壳群选的目录只在内存里，
            // 少了这个字段服务端首条消息落库就是 cwd=null，成员跑进安装目录。
            cwd: cwd || undefined,
            kbScope: currentSessionId ? readSavedKbScope(currentSessionId) : undefined,
            // A225/A244：并行隔离开关（sessionFlags 三态）。没动过开关 → undefined
            //（JSON.stringify 会丢弃该字段）→ 服务端先查会话落库值，再走自动策略。
            worktree: groupWorktreeState(currentSessionId),
            // C4 期一：自动汇合偏好。缺键时服务端读 sessions.auto_merge，
            // 仍缺则按新默认 false（暂停汇合、进待审查）。
            autoMerge: groupAutoMergeState(currentSessionId),
            // R-13：.env 注入授权（sessionFlags 镜像）。缺键时服务端读 sessions.group_env_hydrate，仍缺按不注入。
            envHydrate: groupEnvHydrateState(currentSessionId),
            /**
             * 2026-12-05：群头像随首条消息一起落库。
             *
             * 从通讯录建的群是**本地空壳**，上传头像那一刻 PATCH 必然 404
             * （会话行还不存在），头像只活在 localStorage 镜像里。首条消息建行
             * 时不带上它，下一次 hydrateGroupAvatars 就会按「库里没有」清掉镜像 ——
             * 用户看到的就是「上传了但没生效」。
             * 会话已存在时这两个值也与库里一致（镜像由 hydrate 维护），
             * 所以无条件带上不会覆盖出分叉。
             */
            groupAvatar: groupAvatar(currentSessionId),
            groupAvatarImage: groupAvatarImage(currentSessionId),
            // B8：附件结构化 —— 每个成员端口按自己的能力内联成图片块。
            // 正文里那行 `[附件]\n- path` 仍在（老通道照旧读路径）。
            ...(attachments?.length ? { attachments } : {}),
          }),
        });

        if (!response.ok) {
          throw new Error(httpErrorText(response.status));
        }

        await stream.consumeWithReconnect(response);
        // 兜底：流正常结束但没收到 turn_done 的 run，解除流式状态
        stream.drain();
      } catch (error) {
        // 用户按的停止不是失败：各路气泡已由 stop() 解除流式态，
        // 这里再补一条「请求失败」等于把用户的主动操作报成故障
        if (stream.isStopped()) return;
        console.error('[GroupChat] 请求失败:', error);
        upsertMessage({
          id: uuidv4(),
          role: 'assistant',
          content: '',
          timestamp: new Date(),
          error: `请求失败：${(error as Error).message || '未知错误'}`,
        });
      } finally {
        // 任何出口（正常结束 / 用户停止 / 报错）都做一次块级收口：
        // 停止时服务端补发的 block_close 送不到，报错时流已断，开着的块
        // 不收口就会让气泡里的 spinner 一直转。drain 幂等，重复调用无害。
        stream.drain();
        stream.dispose();
        setIsLoading(false);
      }
    },
    [currentSessionId, agentIds, orchestration, title, cwd, isLoading, upsertMessage, onOrchestrationSync]
  );

  /**
   * 跑一段工作流脚本（A41）。
   *
   * 与 sendGroupMessage 的唯一区别是端点与请求体：脚本替掉「一句话」，
   * 事件协议完全一致，所以 run 气泡、断线重连、权限请求都是同一套。
   * 脚本里每一次 assign/broadcast 都会以正常的气泡出现在会话里。
   */
  const runWorkflowScript = useCallback(
    async (
      source: string,
      attachments?: import('../components/composer/composerModel').ComposerAttachmentRef[]
    ) => {
      if (!source.trim() || isLoading) return;
      if (!currentSessionId || agentIds.length === 0) return;

      setIsLoading(true);
      const stream = newSession();
      streamRef.current = stream;

      try {
        const response = await api.stream('/api/workflow/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // A122：与群聊同一个停止把手
          signal: stream.signal,
          body: JSON.stringify({
            sessionId: currentSessionId,
            source,
            agentIds,
            orchestration,
            title,
            // 与群聊发言同一口径：工作流也按会话绑定的目录取检出根
            cwd: cwd || undefined,
            // B8：脚本通过 ctx.attachments 看到这一轮挂的文件
            ...(attachments?.length ? { attachments } : {}),
          }),
        });

        if (!response.ok) {
          throw new Error(httpErrorText(response.status));
        }

        await stream.consumeWithReconnect(response);
        stream.drain();
      } catch (error) {
        if (stream.isStopped()) return;
        console.error('[Workflow] 请求失败:', error);
        upsertMessage({
          id: uuidv4(),
          role: 'assistant',
          content: '',
          timestamp: new Date(),
          error: `工作流失败：${(error as Error).message || '未知错误'}`,
        });
      } finally {
        // 任何出口（正常结束 / 用户停止 / 报错）都做一次块级收口：
        // 停止时服务端补发的 block_close 送不到，报错时流已断，开着的块
        // 不收口就会让气泡里的 spinner 一直转。drain 幂等，重复调用无害。
        stream.drain();
        stream.dispose();
        setIsLoading(false);
      }
    },
    [currentSessionId, agentIds, orchestration, title, cwd, isLoading, upsertMessage, onOrchestrationSync]
  );

  /**
   * 停止当前这一轮（A122）。
   *
   * 没有正在跑的流时静默不做任何事：「停止」按钮在流收尾的那一帧之后才消失，
   * 那一刻点下去不该发出一个必然 404 的请求，更不该报错。
   */
  const stopRun = useCallback(() => {
    setIsLoading(false);
    streamRef.current?.stop();
    // A1：route 等内部阶段还没有 runId 可 POST，补一次会话级中止；
    // 失败静默（本轮可能已自然结束，与逐路 stop 同口径）。
    if (currentSessionId) {
      api.post(`/api/chat/group/${encodeURIComponent(currentSessionId)}/stop`).catch(() => {});
    }
  }, [currentSessionId]);

  /**
   * 群聊审批的答复口**已删除**（A132）。
   *
   * 旧缺陷是「卡片显示群请求、按钮却回复了 null」—— 因为 ChatPage 把 useChat 的
   * handler 递给了群聊卡片。现在 requestId 全局唯一、答复口全局唯一
   * （`permissionStore.answer()`），这类「接错线」在结构上不可能再发生。
   */
  return {
    isLoading,
    sendGroupMessage,
    runWorkflowScript,
    stopRun,
    /** 二期：本轮自定义编排的阶段进度；null = 本轮没走自定义编排 */
    stageProgress,
  };
}
