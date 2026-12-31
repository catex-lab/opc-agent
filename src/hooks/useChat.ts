import { useState, useCallback, useEffect, useRef } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { v4 as uuidv4 } from 'uuid';
import { Message, PermissionMode, Session, CustomAgent, ImageBlock } from '../types';
// A132：答复口与待授权队列都收到全局 store 里，这里只负责把流事件喂进去。
// 以前这里既攥单值 state、又自己 fetch 答复，导致并行会话后来的顶掉前一条。
import { push as pushPermission, markSessionEnded } from '../permissions/permissionStore';
// 3.3：看门狗 / after-seq 重连 / rAF 合并 / 停止收口都由共享引擎负责。
// 这里只保留「事件 → 单聊气泡字段」的领域映射。
import { createRunStream, type RunStreamEngine, type RunStreamRun } from '../lib/run-stream';
// 工作流脚本那条独立端点仍直接读 SSE，不走 run 引擎。
import { readSseStream } from '../lib/sse-parse';
// 体验治理 P0：正文交付画像（增量/突发/整段/累计快照），与首字分段并列单列。
import { createDeliveryTracker, deliveryObservationOf } from '../lib/deliveryProfile';
import { notifyRunsChanged } from './useBackgroundTasks';
import {
  applyRunEvent,
  sealOpenBlocks,
  textEventInfo,
  textOfBlocks,
  thinkingOfBlocks,
  toolCallsOfBlocks,
  type Block,
  type RunEvent,
} from '../../shared/blocks';
import { decideModelEcho } from '../../shared/model-effective';
// A210：首字分段。服务端给 t0/t1/t2，前端只补 t3 与 UI 揭示延迟。
import {
  buildTimingSummary,
  publishTiming,
  takeReveal,
  type ServerTimingMarks,
  type TimingSummary,
} from '../utils/runTiming';
import { api } from '../api';
import { parseMessageAttachments } from '../../shared/messageAttachments';
// 知识库面板的检索范围存在 localStorage（按会话）。发消息时带上，
// 服务端首轮自动注入据此决定是否引用历史：选「本会话」就不注入。
import { readSavedKbScope } from '../components/kb/KnowledgeBasePanel';

const STORAGE_KEYS = {
  draftInput: 'draftInput',
  /**
   * A207 补充：待确认的「上一轮指令未完成」。
   *
   * 状态行要「刷新后仍常驻」，所以把可序列化的那部分按会话存一份；
   * `onNavigate` 是函数、`replacedOriginal` 是刷新前内存里的临时对象，
   * 这两项不落盘（重发时会按当前会话重新取）。
   */
  resumePrompt: 'resumePrompt',
};

interface UseChatOptions {
  currentSession: Session | undefined;
  currentSessionId: string | null;
  selectedModel: string;
  getAgent: (id: string) => CustomAgent | undefined;
  addSession: (session: Session) => void;
  updateSession: (sessionId: string, updates: Partial<Session>) => void;
  updateSessionMessages: (sessionId: string, updater: (messages: Message[]) => Message[]) => void;
  updateSessionModel: (sessionId: string, modelId: string) => void;
  setCurrentSessionId: (id: string | null) => void;
  setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
  /**
   * V4 修复（2026-12-09 真机验收）：这个会话的历史消息是否已经落定。
   *
   * 刷新后要在历史之上挂「接回这一轮」的占位气泡，必须等 `GET /api/sessions/:id`
   * 回来之后再挂 —— 反过来会被后到的历史覆盖掉，界面就变成「有 run 没气泡」。
   */
  isMessagesLoaded?: (sessionId: string) => boolean;
  /**
   * 强制重拉某个会话的消息（绕过 useSessions 的「每会话只拉一次」去重）。
   *
   * run 结束时服务端才把助手消息落库，本地占位气泡必须被服务端真值覆盖，
   * 否则正文会缺尾 / 出现两条（占位 + 真值）。
   */
  reloadSessionMessages?: (sessionId: string) => Promise<void> | void;
  /**
   * P1：服务端把「这一轮真正生效的模型」盖章回来时通知上层回显。
   *
   * 为什么不让 `useChat` 自己改 `selectedModel`：这个 hook 拿不到那个 state
   * （它只从 options 里读一份快照），而回显必须同时更新会话里存的那份，
   * 否则切换会话时 effect 会按旧值把界面拉回去。
   *
   * `effective` 为空串 = 不传 `--model`、由 Agent 自己决定；此时**不要**
   * 把输入框清成空，只要给用户一句说明（空的下拉是个更糟的假状态）。
   */
  onModelResolved?: (info: {
    sessionId: string;
    effective: string;
    requested: string;
  }) => void;
}

interface NewChatOptions {
  /**
   * 以下三项仅在「从新对话页发起第一条消息」时用于建会话。
   * 已是既有会话时调用方只需带 `imageSize` / `imageModel`（生图场景用），
   * 因此这三个字段是可选的 —— 否则调用方得为一次改尺寸而虚构一个 agentId。
   */
  agentId?: string;
  cwd?: string;
  /**
   * 新建单聊时是否开启 Git Worktree 隔离（2026-12-30）。
   *
   * `false` = 用户在新对话页取消了「隔离工作树」，明确不隔离；
   * `true` / 不传 = 交给后端按目录判定（Git 仓库默认隔离，非 Git 目录自动跳过）。
   */
  worktree?: boolean;
  /**
   * A62：思考强度档位。
   *
   * `''` = 用 CLI 自己的默认（显式表达「不设」），
   * 具体档位值 = 从模型 `reasoning.levels` 里选的那一个。
   * `null` = 库里存的就是「未设置」（与 `''` 等价，统一成 undefined 再下发）。
   * 前端只在模型真有档位表时才发，否则这个字段不出现（后端按 undefined 处理 = 不碰）。
   */
  reasoningEffort?: string | null;
  permissionMode?: PermissionMode;
  /** P4：场景模板 id（可选，由场景入口预置） */
  scenarioId?: string;
  /** P4：会话级系统提示词（可选，场景注入） */
  systemPrompt?: string;
  /** P4-4：生图尺寸（仅生图场景生效，不传由后端取默认） */
  imageSize?: string;
  /** P4-4：生图模型（仅生图场景生效，不传由后端取默认） */
  imageModel?: string;
  /**
   * B3：结构化附件清单。
   *
   * 附件仍然会以 `[附件]\n- path` 的形式拼进 message（老服务端照样能读路径）；
   * 这里额外给一份结构化描述，让**声明了 image 能力**的端口能把图片按原生
   * 图片块发出去，而不是只给 Agent 一行路径。
   */
  attachments?: import('../components/composer/composerModel').ComposerAttachmentRef[];
  /**
   * B8：以某个子代理的身份跑这一轮（派发入口）。
   *
   * 服务端把 `description`（目录项才有）拼进人设，并给这一轮的回复打上归因。
   * 只对声明了子代理能力的 Agent 生效；其余 Agent 会被服务端 400。
   */
  subagent?: { name: string; description?: string };
  /** 真引用（多次引用 2026-12-31）：结构化 QuoteRef[]，与正文分离落库 */
  quotes?: import('../../shared/quote').QuoteRef[];
}

  /** 生图场景的 id。命中它就把发送改道到 `/api/image` */
  const IMAGE_SCENARIO_ID = 'image';

  /**
   * A207：后端返回的「上一轮指令未完成」确认请求。
   *
   * 只要 /api/chat 以 409 返回它，前端就撤回刚加上的乐观气泡、把提问放回
   * 输入框，并在**消息流里的确认卡**（ResumeNotice）让用户三选一。
   */
  export interface DanglingConfirmInfo {
    kind: 'dangling-cli-turn';
    title: string;
    detail: string;
    userText: string;
    reason: string;
    source: 'opencode' | 'local';
    /** 上一轮尝试提问但工具失败的工具名（说明「问不出去」） */
    askTool: string | null;
    modelChanged: boolean;
    fromModel: string | null;
    toModel: string | null;
    cwdMismatch: { tokenCwd: string; sessionCwd: string } | null;
    /** 安全默认选项与依据（界面据此标「推荐」） */
    recommended: 'continue' | 'fresh';
    recommendReason: string;
    options: Array<{ action: 'continue' | 'fresh' | 'skip'; label: string }>;
  }

  /** 等待用户答复的那一次发送（保存足够的参数，确认后原样重发） */
  interface ResumePrompt {
    info: DanglingConfirmInfo;
    /**
     * 这次确认属于哪个会话。
     *
     * `resumePrompt` 是全局单值，切到别的会话时不能把卡片跟着带过去 ——
     * 那张卡片问的是「这个会话上一轮怎么了」，换个会话就指错了对象。
     */
    sessionId: string;
    messageContent: string;
    newChatOptions?: NewChatOptions;
    onNavigate?: (path: string) => void;
    regen?: RegenerateOptions;
    /** 重新生成时被临时替换掉的旧回复；取消确认时要还原回去 */
    replacedOriginal?: Message;
  }

  /**
   * A33「重新生成」的入参。
   *
   * `replaceMessageId`：要顶掉的那条旧回复。传了它就表示这不是一次普通
   * 发送 —— 界面不新增用户气泡（提问已在会话里），旧回复原位换成新的流式
   * 气泡，后端也不再重复落 user 消息。
   */
  interface RegenerateOptions {
    replaceMessageId: string;
  }

  /**
   * M3：运行中追加 / 纠偏的发送附加参数。
   *
   * 与 `NewChatOptions` 分开：那一份会被写进 localStorage 的待决项里，
   * 而 steeringMessageId / replaceRunId 是**一次性**的 run 句柄，
   * 刷新后复用会指向已经不存在的 run —— 绝不能被持久化。
   */
  interface SteerOptions {
    kind: 'steering' | 'correction';
    /** 复用的已落库 user 消息 id（排队那一刻写进去的那条） */
    steeringMessageId?: string;
    /** 纠偏要顶掉的那一轮；服务端据此标 superseded，旧轮不再落库 */
    replaceRunId?: string;
  }

/** 待决项落盘时只保留刷新后仍用得上的字段（见 STORAGE_KEYS.resumePrompt） */
type PersistedResumePrompt = Pick<
  ResumePrompt,
  'info' | 'sessionId' | 'messageContent' | 'newChatOptions' | 'regen'
>;

/**
 * A207 补充：刷新后恢复待决项。
 *
 * 不校验「会话是否还存在」：App 只在 `resumePrompt.sessionId === 当前会话 id`
 * 时才显示状态行，过期条目不会串到别的会话里。形状校验只是防止手改
 * localStorage 或旧版本残留把界面喂进坏数据。
 */
function readPersistedResumePrompt(): ResumePrompt | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.resumePrompt);
    if (!raw) return null;
    const saved = JSON.parse(raw) as Partial<PersistedResumePrompt> | null;
    if (
      !saved
      || !saved.info
      || saved.info.kind !== 'dangling-cli-turn'
      || typeof saved.sessionId !== 'string'
      || !saved.sessionId
      || typeof saved.messageContent !== 'string'
      || !saved.messageContent
    ) {
      return null;
    }
    return {
      info: saved.info,
      sessionId: saved.sessionId,
      messageContent: saved.messageContent,
      newChatOptions: saved.newChatOptions,
      regen: saved.regen,
    };
  } catch {
    return null;
  }
}

function persistResumePrompt(prompt: ResumePrompt | null) {
  try {
    if (!prompt) {
      localStorage.removeItem(STORAGE_KEYS.resumePrompt);
      return;
    }
    const saved: PersistedResumePrompt = {
      info: prompt.info,
      sessionId: prompt.sessionId,
      messageContent: prompt.messageContent,
      newChatOptions: prompt.newChatOptions,
      regen: prompt.regen,
    };
    localStorage.setItem(STORAGE_KEYS.resumePrompt, JSON.stringify(saved));
  } catch {
    // 隐私模式等写不进去：本次确认照常可用，只是刷新后状态行会丢
  }
}

/**
 * 一轮对话的句柄（A142 起每会话一个）。
 *
 * `sessionId` 在 `run_start` 之前可能是前端自己造的临时会话 id，`applyInit()`
 * 拿到后端真值后会改写它 —— 所以它必须是**可变字段**，而且改写时要同步搬
 * `turnsRef` 的 key（否则停止键会按旧 id 找一个已经不存在的句柄）。
 */
/** 单聊一轮在共享引擎里的状态；runId 在 run_start 前是占位值，不会被提交 */
interface ChatRun extends RunStreamRun {
  messageId: string;
}

interface Turn {
  controller: AbortController;
  runId: string | null;
  stopped: boolean;
  /** 3.3：本轮的流引擎，停止时要连重连后的 attempt 把手一起掐掉 */
  stream?: RunStreamEngine<ChatRun>;
  /** 流式气泡的落点；run_start 之后要换成后端返回的真 id */
  sessionId: string;
  messageId: string;
  /**
   * A122 第四段绳：把本轮仍开着的块就地收口并立刻刷进 React。
   * `handleStop` 掐断 SSE 之后服务端的 `block_close` 就再也送不到了，
   * 不补这一下，thinking 块的 spinner 与秒表会一直挂着（假停止观感）。
   */
  seal?: () => void;
}

export function useChat(options: UseChatOptions) {
  const {
    currentSession,
    currentSessionId,
    selectedModel,
    getAgent,
    updateSessionModel,
    setCurrentSessionId,
    setSessions,
    onModelResolved,
    isMessagesLoaded,
    reloadSessionMessages,
  } = options;

  /**
   * P1 / A142：回显生效模型前的「这一轮属于谁」判定要用**最新**的当前会话，
   * 不能用渲染时的 `currentSessionId` 快照。会话 A 还在流、用户切到 B 时，
   * A 迟到的 run_start 若按旧快照判定就会把 B 的输入框改成 A 的模型。
   * 每次渲染同步一次，是这份 hook 里读「此刻在看哪个会话」的唯一出处。
   */
  const currentSessionIdRef = useRef(currentSessionId);
  currentSessionIdRef.current = currentSessionId;

  /**
   * A142：**每个会话一轮**，不是「全应用一轮」。
   *
   * 原来这里是一个 `useState(false)` 的布尔 + 一个 `turnRef` 单值，等于把整个
   * 应用当成「一次只能干一件事」。后果实测（`.tmp/probe-concurrency.mjs`）：
   * 会话 A 还在回复时切到会话 B，输入框仍然挂着「停止」态 ——
   *   ① B 的消息根本发不出去（`POST /api/chat` 里没有 B，一次都没有）；
   *   ② 更糟的是那颗按钮还是**停止键**，点下去停的是 **A** 的 run。
   * 用户报的「提示后台一个任务进行中」就是这一条：后台任务胶囊在提示
   * 另一个会话还在跑，而输入区把整个应用锁住了。
   *
   * 现在按会话记：`Map<sessionId, Turn>`。同一会话仍然互斥（CLI 一个进程
   * 同时只跑一个 prompt，并发两轮会把上一轮顶掉 —— 见 sdk.ts 顶部注释），
   * 但**不同会话之间互不影响**，这才是用户要的。
   */
  const turnsRef = useRef<Map<string, Turn>>(new Map());
  /** 正在跑的会话 id。派生给 UI 的 `isLoading` 只反映**当前会话** */
  const [runningIds, setRunningIds] = useState<string[]>([]);
  /** A207：等待用户答复的悬空回合确认（同一时刻只会有一个） */
  const [resumePrompt, setResumePrompt] = useState<ResumePrompt | null>(readPersistedResumePrompt);

  /**
   * A207 补充：待决项跟着状态一起落盘。
   *
   * 初始值直接从 localStorage 恢复，所以刷新后状态行仍然在；用户在
   * 弹层里作答（或直接在输入框改写发送）时 setResumePrompt(null)
   * 会触发这里把旧条目清掉 —— 不留过期数据。
   */
  useEffect(() => {
    persistResumePrompt(resumePrompt);
  }, [resumePrompt]);

  const [inputValue, setInputValue] = useState(() => {
    return localStorage.getItem(STORAGE_KEYS.draftInput) || '';
  });
  /**
   * 本轮的「停止」把手（A122）。
   *
   * 三件事各管一段，缺一件就停不干净：
   *   · controller —— 掐掉本端这条 SSE。不掐的话气泡会一直往下长字。
   *   · runId —— 让服务端**立刻**中止子进程。只掐 fetch 会落进 20s 断线宽限
   *     （那是给网络抖动准备的），Agent 照旧在改文件、照旧烧额度。
   *   · stopped —— 「用户主动停」和「网络断了」在 catch 里长得一模一样
   *     （都是一个 AbortError / 读流异常）。没有这个标记，断线重连会把刚
   *     停掉的流又接回来，并且给用户贴一条「请求失败」。
   *
   * A142 起这些把手**每轮一个**（存在 `turnsRef` 里），不再是全局单值 ——
   * 单值下停谁全看「最后一次发送是谁」，两个会话同时在跑就会停错人。
   */
  const isLoading = currentSessionId ? runningIds.includes(currentSessionId) : false;

  // 保存输入框内容到 localStorage（防抖）
  const saveInput = useCallback((value: string) => {
    setInputValue(value);
  }, []);

  /**
   * A227：停掉某个会话正在跑的那一轮（打断并追加 与 停止按钮 共用同一份实现）。
   *
   * 原先这段逻辑只长在 handleStop 里；「追加发送」要做的是同一件事
   * （掐 SSE + 服务端立刻中止子进程 + 收口 spinner），复制一份必然漂移。
   * 返回是否真的停了东西（发送链路据此决定要不要带「上一轮被打断」的说明）。
   */
  const stopActiveTurn = useCallback((sessionId: string): boolean => {
    const turn = turnsRef.current.get(sessionId);
    if (!turn || turn.stopped) return false;

    turn.stopped = true;
    if (turn.runId) {
      // A122：记下「这是用户停的」，挂载/切会话的接回逻辑见到它就跳过
      userStoppedRunIds.current.add(turn.runId);
      // fire-and-forget：按停止不该被一次网络往返拖住，界面要立刻收。
      // 失败也不管 —— 最坏退回到「断开宽限后中止」，仍然会停。
      api.post(`/api/runs/${turn.runId}/stop`).catch(() => {});
    }
    // 共享引擎同时掐首连与重连后的 attempt 把手（重连后 controller 已 abort，
    // 只 abort 它会让续接流继续长字），并立起它自己的 stopped 防自动重连。
    // 服务端 stop 上面已经单独发过，这里不重复发。
    turn.stream?.stop({ notifyServer: false, drain: false });
    turn.controller.abort();
    // 第四段绳：SSE 一断，服务端 finish() 补发的 block_close 就到不了了。
    // 不在这里收口，thinking 块的 spinner 和「已用 Ns」会一直挂着。
    turn.seal?.();
    // 立刻摘掉：不等 finally（abort 到 finally 之间还隔着一次读流 reject，
    // 那段时间按钮仍是「停止」，用户会以为没点上）
    setRunningIds(prev => prev.filter(id => id !== sessionId));
    setSessions(prev => prev.map(s => (
      s.id !== sessionId
        ? s
        : {
            ...s,
            messages: s.messages.map(m => (
              m.id === turn.messageId ? { ...m, isStreaming: false, stopped: true } : m
            )),
          }
    )));
    /* 让后台任务胶囊立刻重拉。
       不加这句的话，用户点完停止马上切会话，那一刻拿到的还是停止前的快照 ——
       界面上挂着一颗「1 个后台任务运行中」，看起来就像停止没生效（实测反馈）。
       轮询间隔是 5 秒，靠它自己刷太晚。 */
    notifyRunsChanged();
    return true;
  }, [setSessions]);

  // 发送消息
  const sendMessage = useCallback(async (
    messageContent: string,
    newChatOptions?: NewChatOptions,
    onNavigate?: (path: string) => void,
    /** A33 重新生成：带上它就是「重跑最后一轮」，不是新提问 */
    regen?: RegenerateOptions,
    /** A207：用户对「上一轮指令未完成」的答复，确认后原样重发时带上 */
    resumeChoice?: 'continue' | 'fresh' | 'skip',
    /** M3：运行中追加 / 纠偏的语义。普通发送不传，老路径逐字不变。 */
    steer?: SteerOptions
  ) => {
    if (!messageContent.trim()) return;
    /* A142：只拦「这个会话」自己。以前是 `|| isLoading`，全局一个布尔，
       于是别的会话在跑 = 谁都发不出去，而且按钮还是停止键（点了停错人）。
       同一会话仍然要拦：CLI 一个进程同时只跑一个 prompt，并发两轮会把上一轮
       顶掉（`cli.ts` 的 `running.set(sessionId, child)` 是覆盖写）。

       A227 改动：同一会话在跑时**不再拦**，改为「打断并追加」——
       停掉当前轮，然后让这条新指令照常走发送链。以前弹一句「等它结束，
       或先点停止」就把用户挡回来，可用户的意图明明是「我有更急的事」：
       让他先点停止再发，等于把一次意图拆成两次操作。被打断的那轮照旧
       落库（部分产出保留），新指令成为下一轮。 */
    const busy = currentSessionId ? turnsRef.current.get(currentSessionId) : undefined;
    // `stopped` 的不算忙：用户按了停止之后 Map 里那条要等 finally 才摘掉，
    // 这中间他完全可能马上重发一条 —— 那一下不该被自己刚才的停止挡住。
    const interrupted = !!(busy && !busy.stopped && currentSessionId && stopActiveTurn(currentSessionId));
    if (interrupted) {
      MessagePlugin.warning('已打断上一轮，正在发送你的新指令');
    }

    /**
     * A207 补充：待确认期间，用户直接在输入框里改写后发送 = 自由输入出口。
     *
     * 按「新建会话」处理：旧 CLI 会话不再续接，新指令不会和那条没答完的
     * 旧指令混在一起。弹层正文里已经写明这一点。
     *
     * 只认**同一个会话**的待决项：待确认是「这个会话上一轮怎么了」，
     * 在别的会话里发消息不该把它悄悄清掉（否则切走再切回就看不出卡在哪了）；
     * 也不该把 `fresh` 这个答复带到别的会话上。
     */
    const pendingHere = resumePrompt && resumePrompt.sessionId === (currentSessionId ?? '')
      ? resumePrompt
      : null;
    const effectiveResumeChoice = resumeChoice ?? (pendingHere ? 'fresh' : undefined);
    if (!resumeChoice && pendingHere) setResumePrompt(null);

    let sessionId = currentSessionId;
    let currentCwd = currentSession?.cwd;
    // A62：档位是**随时可改的会话设置**。`''` 与 undefined 语义不同：
    // '' = 用户明确选了「CLI 默认」（后端据此清掉旧值），undefined = 不碰。
    let currentReasoning: string | undefined = currentSession?.reasoningEffort ?? undefined;
    let currentAgentId = currentSession?.agentId || 'workbuddy';
    let currentPermissionMode = currentSession?.permissionMode || 'default';
    // P4：会话级（场景注入）的 systemPrompt / scenarioId
    let currentSystemPrompt = currentSession?.systemPrompt;
    let currentScenarioId = currentSession?.scenarioId;
    
    /* 新建会话 = 没有会话，或当前是新建对话页的空壳/空会话（未落库的本地空壳、
       清空后的空会话）。此时新对话页上的选择（Agent / 目录 / 场景 / 档位 /
       隔离开关）要随首条消息带走 —— 空壳会话已存在 sessionId，旧判据只看
       `!sessionId` 会把这些选项全部丢掉。 */
    const isDraftSession =
      !sessionId ||
      !!currentSession?.isLocal ||
      (!!currentSession && (currentSession.messages?.length ?? 0) === 0);
    const creatingNewSession = isDraftSession && !!newChatOptions;

    // 空壳/空会话已有 sessionId，不会走下面「造本地会话」的分支，这里把
    // 新对话页的选项并进本轮生效值（未传的字段保持会话原值，不覆盖）。
    if (creatingNewSession && newChatOptions) {
      if (newChatOptions.cwd) currentCwd = newChatOptions.cwd;
      if (newChatOptions.agentId) currentAgentId = newChatOptions.agentId;
      if (newChatOptions.reasoningEffort !== undefined) {
        currentReasoning = newChatOptions.reasoningEffort ?? undefined;
      }
      if (newChatOptions.permissionMode) currentPermissionMode = newChatOptions.permissionMode;
      if (newChatOptions.systemPrompt !== undefined) currentSystemPrompt = newChatOptions.systemPrompt;
      if (newChatOptions.scenarioId) currentScenarioId = newChatOptions.scenarioId;
    }

    // 如果没有当前会话，使用新对话页面的选项创建新会话
    if (!sessionId && newChatOptions) {
      const requestedAgentId = newChatOptions.agentId || 'workbuddy';
      const selectedAgent = getAgent(requestedAgentId);
      const agentPermissionMode = selectedAgent?.permissionMode || 'default';
      const requestedMode = newChatOptions.permissionMode;
      const finalPermissionMode =
        requestedMode && requestedMode !== 'default' ? requestedMode : agentPermissionMode;

      /* A162：目标 Agent 与当前会话的 Agent **不同**时，绝不沿用界面上的模型名。
         模型名是各 Agent 私有的命名空间（opencode 的 `zai/glm-4.7` 之于 gemini），
         写进新会话就是一个「界面显示已选中、发出去被忽略」的假值，而且会随
         会话落库。留空由后端解释成「用该 Agent 自己的默认模型」。

         没有当前会话时（这个分支的兜底形态）**照旧沿用**：那种情况下
         `selectedModel` 就是用户刚在新对话页上亲手选的，不存在「别的 Agent
         的残留」—— 一刀切留空会把用户的选择丢掉，那是另一种 bug。 */
      const carryModel =
        currentSession?.agentId && currentSession.agentId !== requestedAgentId
          ? ''
          : selectedModel;

      const newSession: Session = {
        id: uuidv4(),
        title: messageContent.slice(0, 30) + (messageContent.length > 30 ? '...' : ''),
        model: carryModel,
        agentId: requestedAgentId,
        cwd: newChatOptions.cwd || undefined,
        // A62：新会话从新对话页带来的档位（没摆下拉就 undefined）
        reasoningEffort: newChatOptions.reasoningEffort ?? undefined,
        // P4：场景绑定（当前无 UI 提供，字段先打通，P4-3 接上入口）
        scenarioId: newChatOptions.scenarioId || undefined,
        systemPrompt: newChatOptions.systemPrompt || undefined,
        permissionMode: finalPermissionMode,
        createdAt: new Date(),
        messages: [],
        // 本条消息正是落库的触发点，不必再回头 GET 一次
        isLocal: true,
      };
      
      setSessions(prev => [newSession, ...prev]);
      setCurrentSessionId(newSession.id);
      sessionId = newSession.id;
      currentCwd = newSession.cwd;
      currentReasoning = newSession.reasoningEffort ?? undefined;
      currentAgentId = newSession.agentId || 'workbuddy';
      currentPermissionMode = newSession.permissionMode || 'default';
      currentSystemPrompt = newSession.systemPrompt;
      currentScenarioId = newSession.scenarioId;
      
      // 空值不必写进 sessionModels —— 那张表是「这个会话记下的模型」，
      // 记一个空串只会让恢复逻辑多走一次 falsy 分支。
      if (carryModel) updateSessionModel(newSession.id, carryModel);
      
      onNavigate?.(`/chat/${newSession.id}`);
    }

    const tempUserMessageId = uuidv4();
    const tempAssistantMessageId = uuidv4();

    const userMessage: Message = {
      id: tempUserMessageId,
      role: 'user',
      content: messageContent,
      timestamp: new Date(),
      // 真引用（多次引用）：乐观气泡也带结构化引用，刷新后由 messages.quotes 还原同一形态
      ...(newChatOptions?.quotes?.length ? { quotes: newChatOptions.quotes } : {}),
      // 结构化附件（2026-12-31）：乐观气泡也带清单，图片项已含上传后的 file → 立刻有缩略图
      ...(() => {
        const atts = parseMessageAttachments(newChatOptions?.attachments ?? null);
        return atts && atts.length > 0 ? { attachments: atts } : {};
      })(),
    };

    const assistantMessage: Message = {
      id: tempAssistantMessageId,
      role: 'assistant',
      content: '',
      model: selectedModel,
      agentId: currentAgentId,
      timestamp: new Date(),
      isStreaming: true,
      contentBlocks: []
    };

    // A207：确认请求回来时要还原这一条。必须在乐观替换之前取。
    const replacedOriginal = regen
      ? currentSession?.messages.find(m => m.id === regen.replaceMessageId)
      : undefined;

    setSessions(prev => prev.map(s => {
      if (s.id !== sessionId) return s;
      if (regen) {
        // 重新生成：**原位**换掉旧回复 —— 不新增用户气泡（提问已在会话里），
        // 也不把新回复接在旧回复后面（那会让一问问出两个答案）。
        return {
          ...s,
          messages: s.messages.map(m =>
            m.id === regen.replaceMessageId ? { ...assistantMessage } : m
          ),
        };
      }
      const newTitle = s.messages.length === 0
        ? messageContent.slice(0, 30) + (messageContent.length > 30 ? '...' : '')
        : s.title;
      return {
        ...s,
        title: newTitle,
        messages: [...s.messages, userMessage, assistantMessage]
      };
    }));

    setInputValue('');
    localStorage.removeItem(STORAGE_KEYS.draftInput);

    // A122：这一轮的停止把手。气泡此刻还是临时 id，run_start 到达后由
    // applyInit 换成后端真值（换错的后果是停止时点不到正在流的那条消息）。
    const controller = new AbortController();
    const turn: Turn = {
      controller,
      runId: null,
      stopped: false,
      // sessionId 理论上一定有（新对话路径在上面已经造好本地会话），
      // 但 `sessionId!` 是个谎：真为空时 Map 的 key 会变成 undefined，
      // 停止键就永远找不到这一轮。用临时消息 id 兜底，applyInit 会搬走。
      sessionId: sessionId || tempAssistantMessageId,
      messageId: tempAssistantMessageId,
    };
    turnsRef.current.set(turn.sessionId, turn);
    setRunningIds(prev => (prev.includes(turn.sessionId) ? prev : [...prev, turn.sessionId]));

    const agent = getAgent(currentAgentId);
    // 会话级（场景注入）的 systemPrompt 优先于 Agent 自带的：
    // 场景模板要能覆盖 Agent 的默认人设，否则「问答=只读」这类约束落不了地。
    const systemPrompt = currentSystemPrompt || agent?.systemPrompt;

    // 生图场景改道到独立端点：生图不是「把 prompt 交给 Agent 会话上下文」，
    // 而是无状态的一次 HTTP 调用。判据是**会话绑定的场景**而非某个 Agent，
    // 这样刷新后重进生图会话仍然走生图通道。
    const imageMode = currentScenarioId === IMAGE_SCENARIO_ID;

    let realSessionId: string = sessionId!;
    let realAssistantMessageId = tempAssistantMessageId;
    /** P1：一局只回显一次。断线重连会重放 run_start，不能每条都弹提示 */
    let modelResolvedDone = false;
    let errorText = '';
    /**
     * 本轮的块序列（E3）：领域数据。何时提交、何时收口由共享引擎决定，
     * 这里只负责把块翻译成气泡字段。
     */
    const blocks: Block[] = [];
    let runId: string | null = null;
    /** 「正在重连」提示只登记一次，收到首帧时由 handleEvent 清掉 */
    let reconnectingShown = false;

    const flushNow = () => {
      if (blocks.length === 0) return;
      patchAssistant({
        blocks: [...blocks],
        // 兼容字段同步派生：列表预览、搜索、旧组件仍读它们
        content: textOfBlocks(blocks),
        toolCalls: toolCallsOfBlocks(blocks),
        thinking: thinkingOfBlocks(blocks) || undefined,
      });
    };

    /** 领域事件映射的槽位：handleEvent 在 try 块里赋值，引擎只经这里转发 */
    let handleEvent: ((data: any, ctx: RunStreamEngine<ChatRun>) => void) | null = null;

    const stream = createRunStream<ChatRun>({
      flush: () => flushNow(),
      resume: (r, after, signal) =>
        api.stream(`/api/runs/${r.runId}/stream?after=${after}`, { signal }),
      onSilentReconnect: () => {
        reconnectingShown = true;
        patchAssistant({ reconnecting: true });
      },
      // 原来续接非 2xx 会抛错贴「请求失败」，别因为抽引擎把错误吞掉
      onResumeNotOk: resp => { throw new Error(`断线重连失败（${resp.status}）`); },
      onEvent: (data, ctx) => handleEvent?.(data, ctx),
    });
    turn.stream = stream;

    /**
     * A122 第四段绳：停止时先让引擎逐轮收口并立刻提交；
     * run_start 还没到（引擎里没有 run）时收口本地数组兜底。
     */
    turn.seal = () => {
      stream.sealAll();
      if (stream.runs.size === 0 && sealOpenBlocks(blocks)) flushNow();
    };

    /** 统一更新助手消息的可变字段，避免每个分支重复写一大段 */
    const patchAssistant = (patch: Partial<Message>) => {
      setSessions(prev => prev.map(s => {
        if (s.id !== realSessionId) return s;
        return {
          ...s,
          messages: s.messages.map(m =>
            m.id === realAssistantMessageId ? { ...m, ...patch } : m
          ),
        };
      }));
    };

    try {
      const response = await api.stream(imageMode ? '/api/image' : '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // A122：停止时掐掉这条流（生图端点同样受益：断开即中止）
        signal: controller.signal,
        body: JSON.stringify(imageMode ? {
          sessionId,
          // 生图端点的入参叫 prompt（它不是对话消息，是一次生成请求）
          prompt: messageContent,
          imageModel: newChatOptions?.imageModel,
          size: newChatOptions?.imageSize,
          agentId: currentAgentId,
          cwd: currentCwd,
          scenarioId: currentScenarioId,
          systemPrompt,
          ...(regen
            ? { regenerate: true, replaceMessageId: regen.replaceMessageId }
            : {}),
        } : {
          sessionId,
          message: messageContent,
          // 真引用（多次引用）：与正文分离的结构化字段；quote 保留首条兼容旧服务端，
          // 新服务端落库到 messages.quotes
          ...(newChatOptions?.quotes?.length
            ? { quotes: newChatOptions.quotes, quote: newChatOptions.quotes[0] }
            : {}),
          model: selectedModel,
          systemPrompt,
          // A210：t0。渲染进程与内嵌 Express 同机同钟，Date.now() 可直接相减；
          // 生图端点不走投影器，不带这个字段。
          clientSentAt: Date.now(),
          // B3：结构化附件（老服务端忽略这个字段，行为不变）
          ...(newChatOptions?.attachments?.length
            ? { attachments: newChatOptions.attachments }
            : {}),
          // B8：派发入口（老服务端忽略；新服务端据此加人设与归因）
          ...(newChatOptions?.subagent ? { subagent: newChatOptions.subagent } : {}),
          // 新对话页的「隔离工作树」开关：只在明确取消（false）时下发，老服务端忽略
          ...(creatingNewSession && newChatOptions?.worktree === false ? { worktree: false } : {}),
          cwd: currentCwd,
          // A62：档位值。模型没有档位表时前端不发这个键，
          // 后端收到 undefined 就不碰会话里已有的值。
          reasoningEffort: currentReasoning,
          permissionMode: currentPermissionMode,
          // 知识库面板选的检索范围：服务端首轮注入据此决定是否引用历史。
          // 选「本会话」时新会话不注入（否则会引用到工作区历史）。
          kbScope: sessionId ? readSavedKbScope(sessionId) : undefined,
          // 决定后端把这次调用路由到哪个适配器
          agentId: currentAgentId,
          // P4：场景模板 id（后端据此落库，便于刷新后还原场景）
          scenarioId: currentScenarioId,
          // A33 重新生成：后端据此跳过 user 消息、删掉被顶掉的旧回复
          ...(regen
            ? {
                regenerate: true,
                replaceMessageId: regen.replaceMessageId,
              }
            : {}),
          // A207：用户已确认「继续 / 新建 / 跳过」，本轮不再弹同一个确认
          ...(effectiveResumeChoice ? { resumeChoice: effectiveResumeChoice } : {}),
          // M3：追加 / 纠偏。三个字段只在这一轮带上，普通发送一个键都不多。
          // kind 决定服务端给 prompt 加哪种标签；steeringMessageId 复用排队时
          // 已经落库的那条 user 消息，刷新页面后那句话不会凭空消失。
          ...(steer ? {
            kind: steer.kind,
            ...(steer.replaceRunId ? { replaceRunId: steer.replaceRunId } : {}),
            ...(steer.steeringMessageId ? { steeringMessageId: steer.steeringMessageId } : {}),
          } : {}),
        })
      });

      // 生图端点在「缺密钥 / 未知 provider」时返回的是普通 JSON 400（不是 SSE）。
      // 不先判断就会拿 JSON 当 SSE 逐行解析，结果什么都不发生 ——
      // 用户只看到一个永远转圈、最后静默停下的气泡，完全不知道为什么。
      if (!response.ok) {
        let detail = `HTTP ${response.status}`;
        let body: any = null;
        try {
          body = await response.json();
          if (body?.error) detail = String(body.error);
        } catch {
          // 非 JSON 响应（网关错误页等），保留状态码
        }

        // A207：上一轮指令未完成 —— 后端在落库前就挡住了本轮。
        // 这里要把乐观气泡撤回：后端没有写 user 消息，留着它就是一条
        // 永远等不到回复的悬空提问（刷新后又会变成新的悬空回合）。
        const confirm = body?.confirm;
        if (confirm?.kind === 'dangling-cli-turn') {
          setSessions(prev => prev.map(s => {
            if (s.id !== sessionId) return s;
            if (regen) {
              // 原位还原旧回复；旧回复在后端也还没被删除
              return {
                ...s,
                messages: s.messages.map(m =>
                  m.id === tempAssistantMessageId ? (replacedOriginal ?? m) : m
                ),
              };
            }
            return {
              ...s,
              messages: s.messages.filter(
                m => m.id !== tempUserMessageId && m.id !== tempAssistantMessageId
              ),
            };
          }));
          // 普通提问放回输入框：用户点「取消」时不丢内容；重新生成没有输入框语义，跳过
          if (!regen) {
            setInputValue(messageContent);
            try {
              localStorage.setItem(STORAGE_KEYS.draftInput, messageContent);
            } catch {
              // 隐私模式等写不进去，不影响本次发送
            }
          }
          setResumePrompt({
            info: confirm as DanglingConfirmInfo,
            sessionId: sessionId ?? '',
            messageContent,
            newChatOptions,
            onNavigate,
            regen,
            replacedOriginal,
          });
          return;
        }

        patchAssistant({
          isStreaming: false,
          error: `${imageMode ? '生图失败' : '请求失败'}：${detail}`,
        });
        return;
      }

      /** A210：本轮首个正文增量到达前端的时刻（t3）。断线重放也走同一个
       *  handleEvent，所以这个变量按 send() 一轮一份，不放在 hook 级 state。 */
      let firstContentAt: number | null = null;
      /** 体验治理 P0：本轮正文交付画像的累加器（block_open/delta/patch 逐条喂） */
      const deliveryTracker = createDeliveryTracker();
      /** 重连可能重放 run_end，汇总只允许发布一次 */
      let timingPublished = false;
      /** A210 归因：run_start 事件携带的 agentId + modelEffective，run_end 汇总时带上 */
      let runAttribution: { agentId: string; model: string | null } | null = null;

      /** init / run_start 共用：把临时会话与气泡 id 换成后端的真值 */
      const applyInit = (sid: string, mid: string, _modelId?: string, modelEffective?: string) => {
        if (sid) realSessionId = sid;
        if (mid) realAssistantMessageId = mid;

        /* P1：把服务端盖章的生效模型回显到输入框。
         *
         * 只认 `modelEffective`（`/api/chat` 从 resolveStoredModelForAgent 的结果
         * 写入），不拿 `model` 元信息反推 —— 历史夹具都带 `model: 'stub-model'`，
         * 拿它回显会凭空改掉夹具里的选中值，那是一次静默的产品行为变更。
         *
         * 三道闸：① 一局只做一次（重连会重放）；② 这一轮必须属于用户此刻
         * 正在看的会话（A142 并发，别的会话不许改我的输入框）；③ 生效值
         * 与请求值真的不同才动 —— 相同还回显纯属多余渲染。 */
        if (modelEffective !== undefined && !modelResolvedDone) {
          modelResolvedDone = true;
          const decision = decideModelEcho({
            declared: modelEffective,
            alreadyDone: false,
            watching: currentSessionIdRef.current,
            turnSessionId: sessionId,
            realSessionId,
            requested: selectedModel,
          });
          if (decision.echo) {
            onModelResolved?.({
              sessionId: realSessionId,
              effective: decision.effective,
              requested: decision.requested,
            });
            if (decision.effective) {
              MessagePlugin.info(`模型已按 Agent 的实际配置生效：${decision.effective}`);
            } else {
              MessagePlugin.info('这个 Agent 本轮由自己决定模型，输入框里的名称不生效');
            }
          }
        }

        // 停止要落在这条气泡上，而它的 id 在这里才从临时值换成后端真值
        if (turn.sessionId !== realSessionId) {
          // A142：key 跟着搬。不搬的话 `turnsRef` 里留着一条按旧 id 索引的
          // 死句柄 —— 停止键按新 id 找不到它（点了没反应），而旧 id 又永远
          // 不会再来第二次 send，那条记录就一直挂着。
          const oldKey = turn.sessionId;
          turnsRef.current.delete(oldKey);
          turn.sessionId = realSessionId;
          turnsRef.current.set(realSessionId, turn);
          setRunningIds(prev => [...prev.filter(id => id !== oldKey), realSessionId]);
        }
        turn.messageId = realAssistantMessageId;

        if (realSessionId !== sessionId) {
          setSessions(prev => prev.map(s => (s.id === sessionId ? { ...s, id: realSessionId } : s)));
          setCurrentSessionId(realSessionId);
          sessionId = realSessionId;
        }

        setSessions(prev => prev.map(s => {
          if (s.id !== realSessionId) return s;
          return {
            ...s,
            messages: s.messages.map(m =>
              m.id === tempAssistantMessageId ? { ...m, id: realAssistantMessageId } : m
            ),
          };
        }));
      };

      /** 把一条 SSE 事件应用到本地状态（机制交给共享引擎，这里只做领域映射） */
      handleEvent = (data: any, ctx: RunStreamEngine<ChatRun>) => {
        // C8：重连后收到第一个真实事件 = 连接恢复，撤掉「正在重连」提示。
        // 只在登记过提示时清一次，避免每个事件都 setState。
        if (reconnectingShown) {
          reconnectingShown = false;
          patchAssistant({ reconnecting: false });
        }
        if (imageMode) {
          if (data.type === 'init') {
            applyInit(data.sessionId, data.assistantMessageId, data.model);
          } else if (data.type === 'image') {
            const imgs: ImageBlock[] = Array.isArray(data.images)
              ? data.images.filter((im: any) => im && typeof im.url === 'string' && im.url)
              : [];
            for (const im of imgs) {
              blocks.push({ id: `img-${blocks.length}`, type: 'image', image: im });
            }
            flushNow();
            // images 与 blocks 同时写：前者与 DB 的 images 列对齐，
            // 后者供本次流式渲染保持顺序
            patchAssistant({ images: imgs });
          } else if (data.type === 'error') {
            errorText = data.message || '未知错误';
            patchAssistant({ error: errorText });
          } else if (data.type === 'done') {
            flushNow();
            patchAssistant({ isStreaming: false });
          }
          return;
        }

        switch (data.type) {
          case 'run_start':
            runId = data.runId ?? null;
            turn.runId = runId;
            /* 用户在 run_start 到达之前就点了停止：那一刻 `turn.runId` 还是 null，
               handleStop 里那句 stop 请求根本发不出去，服务端只能等 20s 断线宽限
               —— 这 20 秒里后台任务胶囊一直显示「1 个运行中」，正是「我明明停了，
               那边还在跑」的观感。runId 一到就补发一次，把 20 秒压到一次往返。 */
            if (turn.stopped && turn.runId) {
              api.post(`/api/runs/${turn.runId}/stop`).catch(() => {});
            }
            if (typeof data.seq === 'number' && runId) ctx.noteSeq(runId, data.seq);
            applyInit(data.sessionId, data.messageId, data.model, data.modelEffective);
            // 引擎此刻才知道真 runId；blocks 是同一个数组引用，之前攒的帧不丢
            if (runId) ctx.addRun({ runId, messageId: realAssistantMessageId, blocks, streaming: true }, realAssistantMessageId);
            /* A210 归因：run_start 事件本身带 agentId + modelEffective（服务端真值），
               run_end 汇总时传给 buildTimingSummary，使 window.__OPC_TIMING_STATS__()
               能按通道分组算 p50/p95。agentId 缺失时兜底取当前会话的 agentId。 */
            runAttribution = {
              agentId: typeof data.agentId === 'string' ? data.agentId : currentAgentId,
              model: typeof data.modelEffective === 'string' ? data.modelEffective : null,
            };
            /* B8：派发入口的归因。服务端只在子代理派发时带这个字段；
               普通对话没有 → 不 patch，气泡保持原样（不画徽标）。 */
            if (data.subagent && typeof data.subagent.name === 'string' && data.subagent.name) {
              patchAssistant({ subagentName: data.subagent.name });
            }
            break;

          case 'kb_refs':
            // A175：知识库引用只挂在消息上，不参与块状态
            if (typeof data.seq === 'number' && runId) ctx.noteSeq(runId, data.seq);
            patchAssistant({ kbRefs: Array.isArray(data.citations) ? data.citations : [] });
            break;

          case 'block_open':
          case 'block_delta':
          case 'block_patch':
          case 'block_close':
          case 'snapshot':
            if (typeof data.seq === 'number' && runId) ctx.noteSeq(runId, data.seq);
            // A210 + 体验治理 P1：t3 与服务端 t2 用同一判据（shared/blocks.textEventInfo）——
            // text 型 block_open（snapshot）/ channel=text 的 block_delta（append）/
            // 带 text 的 block_patch（replace，空块后整段补发的通道以前 t3 永远是 null）。
            // 思考（channel=thinking）与工具（input/output）不算。
            if (firstContentAt === null && textEventInfo(data) !== null) {
              firstContentAt = Date.now();
            }
            // 体验治理 P0/P1：每条正文到达（open / delta / patch）记一次交付观察，
            // 判据与首字同源；整段 patch 只计新增后缀（prevText = 应用前的正文全文）。
            {
              const deliveryObs = deliveryObservationOf(data, Date.now(), textOfBlocks(blocks));
              if (deliveryObs) deliveryTracker.observe(deliveryObs);
            }
            if (applyRunEvent(blocks, data as RunEvent) && runId) ctx.schedule(runId);
            break;

          case 'error':
            // 服务端明确报错 = 本轮结束，挂在它上面的待答复项不会再有人兑现
            markSessionEnded(realSessionId, turn.runId ?? undefined);
            errorText = data.message || '未知错误';
            patchAssistant({
              error: errorText,
              // auth 类错误（WorkBuddy 401 等）带结构化分类：错误卡据此
              // 渲染「去登录 / 重新探测」。缺字段 = 普通错误，不加动作行。
              ...(data.errorKind ? { errorKind: String(data.errorKind) } : {}),
            });
            break;

          case 'permission_request':
            pushPermission(
              {
                requestId: data.requestId,
                toolUseId: data.toolUseId || '',
                toolName: data.toolName,
                input: data.input,
                sessionId: realSessionId,
                timestamp: Date.now(),
                risk: data.risk,
                rule: data.rule,
                // C5：子代理归属由服务端从事件流派生，前端只搬运展示
                subagent: data.subagent?.id && data.subagent?.title
                  ? { id: String(data.subagent.id), title: String(data.subagent.title) }
                  : undefined,
                // 缺省保持缺省：没声明选项 ≠ 给了 0 个选项
                options: Array.isArray(data.options) ? data.options : undefined,
                // 没有超时兜底的适配器（ACP）不带这个字段，UI 画「无超时」——
                // 不许在这里补一个 Date.now()+5min 冒充
                expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : undefined,
              },
              'single',
              Date.now(),
              // M5：同一会话可能同时有两轮（立即发送打断重做）。
              // runId 让「本轮收尾」只摘本轮的卡，不去动另一轮还在等的授权。
              turn.runId ?? undefined
            );
            break;

          case 'run_end':
            // 本轮收尾：服务端 `PendingReplies.clear()` 已把这些按 cancelled 兑现，
            // 前端再留一张卡就是永远批不掉的僵尸卡
            markSessionEnded(realSessionId, turn.runId ?? undefined);
            if (typeof data.seq === 'number' && runId) ctx.noteSeq(runId, data.seq);
            flushNow();
            /* A210：汇总这一轮的首字分段。
               t0/t1/t2 来自 run_end.timing，t3 是本地首个正文增量，
               UI 揭示延迟由 useSmoothText 采样、经 takeReveal() 配对取走。
               uiSmoothMs 单独一列，绝不并入 ttftMs —— 那是动画慢，不是 Agent 慢。
               没有 timing（老服务端 / 本轮无正文）就不落字段，不编 0ms。 */
            let timingSummary: TimingSummary | null = null;
            if (!timingPublished) {
              const marks = data.timing as ServerTimingMarks | undefined;
              const reveal = takeReveal();
              timingSummary = buildTimingSummary(marks, firstContentAt, reveal?.delayMs ?? null, runAttribution);
              if (timingSummary) {
                // 体验治理 P0：交付画像挂在同一份汇总上（单列，不并入 TTFT）
                timingSummary.delivery = deliveryTracker.summary();
                publishTiming(timingSummary);
                timingPublished = true;
              }
            }
            patchAssistant({
              isStreaming: false,
              durationMs: typeof data.durationMs === 'number' ? data.durationMs : undefined,
              cost: typeof data.cost === 'number' ? data.cost : undefined,
              tokens: typeof data.tokens === 'number' ? data.tokens : undefined,
              ...(timingSummary ? { timing: timingSummary } : {}),
            });
            break;
        }
      };

      // 静默看门狗、after-seq 重连、重连时的可见提示都在共享引擎里；
      // 引擎内部会在 stopped 时拒绝重连，避免「按了停止字还在长」。
      await stream.consumeWithReconnect(response);

    } catch (error) {
      const userStopped = turn.stopped === true;
      if (!userStopped) console.error('Chat error:', error);
      // 必须按 realAssistantMessageId 匹配：applyInit() 早就把气泡 id 从
      // 临时值换成了后端真值，这里再用 tempAssistantMessageId 就一个都
      // 匹配不上 —— 错误贴不上、isStreaming 也不置 false，永久转圈。
      // run_start 之前出错时两者恰好相等，所以真 id 覆盖两种情况。
      setSessions(prev => prev.map(s => {
        if (s.id === sessionId) {
          return {
            ...s,
            messages: s.messages.map(m =>
              m.id === realAssistantMessageId
                ? {
                    ...m,
                    isStreaming: false,
                    // 用户停的：标记 stopped，揭示动画立刻对齐、不再吐字
                    ...(userStopped ? { stopped: true } : {}),
                    // 用户自己按的停止不是失败：已经吐出来的字留着，
                    // 不贴「请求失败：signal is aborted without reason」这种内部话
                    error: userStopped
                      ? m.error
                      : `请求失败：${(error as Error).message || '未知错误'}`,
                  }
                : m
            )
          };
        }
        return s;
      }));
    } finally {
      // 看门狗：不管 run_end 有没有到、流有没有正常读完，这一轮都必须收尾。
      // isStreaming 停在 true 的代价是气泡永久转圈 —— 宁多关一次，不可漏关。
      // blocks 里可能还闷着没提交的尾帧，先冲掉再关。
      // 第四段绳兜底：任何没收到服务端 closes 的出口（停止 / 报错 / 断流 /
      // 早退）都在这里收口；正常 run_end 的块已是终态，seal 不会动它们。
      sealOpenBlocks(blocks);
      flushNow();
      patchAssistant({ isStreaming: false });
      // A142：只摘掉**这一轮**，别的会话继续跑。
      // 用 turn.sessionId（applyInit 可能已经换成后端真值）而不是闭包里的
      // sessionId —— 后者是发送那一刻的快照，换过 id 就摘错了。
      //
      // A227：还必须确认 Map 里挂着的**就是这一轮**。「打断并追加」会在同一
      // 会话上立刻起下一轮并覆盖这个键 —— 旧轮的 finally 迟到一步，无条件
      // delete 就会把新轮的停止把手拆掉（停止键失效、runningIds 被误摘，
      // 气泡还在长字按钮却变回了发送）。
      if (turnsRef.current.get(turn.sessionId) === turn) {
        turnsRef.current.delete(turn.sessionId);
        setRunningIds(prev => prev.filter(id => id !== turn.sessionId));
      }
    }
  }, [currentSession, currentSessionId, selectedModel, getAgent, updateSessionModel, setCurrentSessionId, setSessions, onModelResolved, resumePrompt]);

  /**
   * A33 重新生成：用这条 assistant 回复**之前**的最近一条 user 消息重跑一轮。
   *
   * 为什么从界面消息里重新取提问，而不是让调用方把 prompt 传进来：
   * 那条提问已经落库、也可能被折叠进历史里，界面上的这一份才是用户
   * 「刚刚看到的」；前端重发一遍内容即可，后端不会重复落库。
   */
  const regenerate = useCallback(
    async (message: Message) => {
      if (isLoading) return;
      const msgs = currentSession?.messages ?? [];
      const idx = msgs.findIndex(m => m.id === message.id);
      let prompt = '';
      for (let i = (idx < 0 ? msgs.length : idx) - 1; i >= 0; i--) {
        if (msgs[i].role === 'user') {
          prompt = msgs[i].content;
          break;
        }
      }
      if (!prompt) {
        MessagePlugin.warning('找不到这条回复对应的提问，无法重新生成');
        return;
      }
      await sendMessage(prompt, undefined, undefined, { replaceMessageId: message.id });
    },
    [currentSession, isLoading, sendMessage]
  );

  /**
   * 停止本轮（A122）。
   *
   * 这里原本只有一句 `setIsLoading(false)`：发送键变回可点，而 Agent 一个字没停 ——
   * SSE 还在读、气泡还在往下长字（A121 的匀速揭示还会继续吐），子进程还在改文件。
   * 用户看到的就是「点了停止，还在进行」。现在三处一起收：
   *   1. 让服务端**立刻**中止这一 run（不掐的话要等 20s 断线宽限）
   *   2. 掐掉本端这条 SSE，并靠 stopped 标记躲过断线重连
   *   3. 关掉这条气泡的流式态，别留一个永久转圈的它
   */
  const handleStop = useCallback(() => {
    // A142：停的是**当前会话**那一轮，不是「最后一次发送的那一轮」。
    // 单值 `turnRef` 时代这里没有会话概念，于是「在 B 里点停止」会把 A 掐掉 ——
    // 探针里就是这么复现的（B 的发送键当时还画着停止图标）。
    // A227：停止序列收进 stopActiveTurn（与「打断并追加」共用），这里只剩调度。
    if (!currentSessionId) return;
    stopActiveTurn(currentSessionId);
  }, [currentSessionId, stopActiveTurn]);

  /**
   * A207：处理「上一轮指令未完成」的确认结果。
   *
   * 确认后原样重发同一条消息，只是多带一个 `resumeChoice`；
   * 后端据此续接或清令牌，不再重复弹确认。
   */
  const resolveResumeConfirm = useCallback(async (choice: 'continue' | 'fresh' | 'skip' | 'cancel') => {
    const pending = resumePrompt;
    if (!pending) return;
    setResumePrompt(null);
    if (choice === 'cancel') {
      // 提问原文已在 409 分支放回输入框；重新生成没有输入框语义，到此为止
      return;
    }
    await sendMessage(
      pending.messageContent,
      pending.newChatOptions,
      pending.onNavigate,
      pending.regen,
      // 跳过 = 按安全默认（新建、不续接旧 CLI 会话）继续，假设已写在卡片上
      choice === 'skip' ? 'skip' : choice
    );
  }, [resumePrompt, sendMessage]);

  /**
   * V4 修复（2026-12-09 真机验收）：刷新 / 关窗重开后，接回**本会话**还在跑的那一轮。
   *
   * 修之前只有「发送链内部」的断线重连（见 sendMessage 里的 `stream?after=lastSeq`），
   * 而那个分支依赖闭包里的 `runId` / `lastSeq` —— 页面一刷新全部丢失。真机实测：
   * 正文到 429 字时按 F5，16 秒内界面停在 363 字不动、连停止键都没有；服务端
   * 其实还在跑（`/api/runs/active` 里 grok 那条 still running），跑完之后也要
   * **再手动刷一次**才看到完整历史。根因是前端挂载时从不问「我这个会话有没有
   * 在跑的 run」——`useBackgroundTasks` 的轮询恰好带着 `?exclude=<当前会话>`，
   * 等于自己的 run 永远查不到。
   *
   * 现在的路径：挂载 → 按 sessionId 查活跃 run → 挂占位气泡 → 订阅
   * `/api/runs/:id/stream?after=0` 从头回放 → run_end 后用服务端历史覆盖本地。
   * 走的是 v1 那个重放端点（方案决策 2：删 runHub 之前不切 v2 端点）。
   */
  const resumedRunsRef = useRef<Set<string>>(new Set());

  /**
   * A122：用户**主动停过**的 run 不许再接回。
   *
   * 竞速现场：点停止 → 发送链 finally 摘掉 turnsRef 里的 turn → 挂载/切会话
   * 的接回 effect 重跑 → `active?sessionId=` 赶在服务端 run_end 落 runHub 之前
   * 返回 → 把刚停的 run 当成「他处还在跑」，挂占位气泡、拉 `stream?after=0`
   * 重放 —— 界面表现是停止瞬间闪一个空占位气泡，闸门表现为「停止触发了断线
   * 重连」。刷新/断线的接回（这个 effect 的本职）不受影响：那条路用户没有停。
   */
  const userStoppedRunIds = useRef<Set<string>>(new Set());

  /**
   * 2026-12-14：把「重拉会话历史」钉成稳定引用。
   *
   * 它来自 `useSessions` 的 useCallback，上游一换身份，下面
   * `resumeActiveRun` 的 useCallback 就跟着换，而挂在 `[currentSessionId,
   * …, resumeActiveRun]` 上的「接回」effect 就会再跑一次；接回本身又
   * `setSessions` ⇒ effect 依赖漂移 ⇒ 请求风暴（实测 68 req/s）。
   * 只在这里读最新值，函数身份保持恒定。
   */
  const reloadMessagesRef = useRef(reloadSessionMessages);
  reloadMessagesRef.current = reloadSessionMessages;

  const resumeActiveRun = useCallback(async (sid: string) => {
    if (!sid) return;
    // 本会话已经有一轮在发（正常发送链）：不要抢，否则会出现两条流写同一条气泡
    if (turnsRef.current.has(sid)) return;

    try {
      const res = await api.get(`/api/runs/active?sessionId=${encodeURIComponent(sid)}`);
      if (!res.ok) return;
      const body = await res.json().catch(() => null);
    const run = Array.isArray(body?.runs) ? body.runs[0] : null;
    if (!run?.runId) return;
    // 用户刚主动停掉的 run：即便台账还没收尾，也不是「接回来」的对象
    if (userStoppedRunIds.current.has(run.runId)) return;

      const key = `${sid}:${run.runId}`;
      if (resumedRunsRef.current.has(key)) return;
      resumedRunsRef.current.add(key);

      // 再确认一次：上面那次 await 期间用户可能已经自己发了一条
      if (turnsRef.current.has(sid)) return;

      // 先等历史落定，再挂占位气泡（顺序反了会被后到的历史覆盖）
      await reloadMessagesRef.current?.(sid);
      if (turnsRef.current.has(sid)) return;

      const messageId = `resume-${run.runId}`;
      const placeholder: Message = {
        id: messageId,
        role: 'assistant',
        content: '',
        timestamp: new Date(),
        isStreaming: true,
        blocks: [],
      };
      setSessions(prev => prev.map(s => (
        s.id !== sid
          ? s
          : { ...s, messages: [...s.messages.filter(m => m.id !== messageId), placeholder] }
      )));

      const controller = new AbortController();
      const turn: Turn = {
        controller,
        runId: run.runId,
        stopped: false,
        sessionId: sid,
        messageId,
      };
      turnsRef.current.set(sid, turn);
      setRunningIds(prev => (prev.includes(sid) ? prev : [...prev, sid]));
      notifyRunsChanged();

      const blocks: Block[] = [];
      let rafId: number | null = null;
      const patch = (p: Partial<Message>) => {
        setSessions(prev => prev.map(s => (
          s.id !== sid
            ? s
            : { ...s, messages: s.messages.map(m => (m.id === messageId ? { ...m, ...p } : m)) }
        )));
      };
      const flush = () => {
        rafId = null;
        patch({
          blocks: [...blocks],
          content: textOfBlocks(blocks),
          toolCalls: toolCallsOfBlocks(blocks),
          thinking: thinkingOfBlocks(blocks) || undefined,
        });
      };
      const schedule = () => {
        if (rafId == null) rafId = requestAnimationFrame(flush);
      };
      // 停止键要能在接回来的这一轮上生效（stopActiveTurn → seal）
      turn.seal = () => {
        if (sealOpenBlocks(blocks)) flush();
      };

      const resp = await api.stream(
        `/api/runs/${encodeURIComponent(run.runId)}/stream?after=0`,
        { signal: controller.signal }
      );
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      await readSseStream(resp, (data: any) => {
        if (data?.type === 'run_end' || data?.type === 'done') {
          flush();
          patch({ isStreaming: false });
          return;
        }
        if (applyRunEvent(blocks, data as RunEvent)) schedule();
      }, { onChunk: () => {} });
      // 流自然结束（服务端在 run_end 后 end()）= 这一轮结束
      flush();
      patch({ isStreaming: false });
    } catch (error) {
      // 接不回（404 / 网络抖动）：静默退回「只看历史」，不贴错误气泡 ——
      // 用户没发起任何操作，弹一条失败只会吓人。下一次挂载会再试。
      console.warn('[Chat] 接回在跑的 run 失败：', error);
    } finally {
      const held = turnsRef.current.get(sid);
      if (held && held.messageId.startsWith('resume-')) {
        turnsRef.current.delete(sid);
        setRunningIds(prev => prev.filter(id => id !== sid));
      }
      // 2026-12-14：这里原有一次 `notifyRunsChanged()`。
      // 它是「后台任务清单变了」的广播，而接回路径**并没有改变** run 台账 ——
      // 真正的收尾广播在 `run_end` 处理链里已经发过。留着它的后果是：
      // 接回失败/无 run 时也会广播一次，两个 `useBackgroundTasks` 实例各 tick 两下
      // ⇒ 每次进入 finally 多出 4 次 `/api/runs/active`，把抖动放大成风暴。
      // 用服务端真值覆盖本地占位：这一轮结束后助手消息已落库，
      // 覆盖才能保证「正文不丢、不重复、块顺序对」。
      await reloadMessagesRef.current?.(sid);
    }
    // 依赖只留 `setSessions`（setState 身份恒定）：`reloadSessionMessages`
    // 已改走 `reloadMessagesRef` 读最新值，不再进依赖，避免身份漂移。
  }, [setSessions]);

  /**
   * 挂载 / 切会话时接一次。必须等历史消息落定（`isMessagesLoaded`），
   * 否则占位气泡会被随后返回的历史覆盖 —— 那正是「有 run 没气泡」的假象。
   *
   * 2026-12-14：这里原来写的是
   *   `if (isMessagesLoaded && !isMessagesLoaded(currentSessionId)) return;`
   * 靠「函数引用恒为真」才**碰巧**等价于 `if (!isMessagesLoaded(id)) return;`，
   * 语义完全不可读；更致命的是两个依赖每次渲染都换身份
   * （`isMessagesLoaded` 原来依赖 `[sessions, loadedSessions]`，
   * `resumeActiveRun` 原来依赖 `[reloadSessionMessages, setSessions]`），
   * 而 effect 体自己又经 `reloadSessionMessages → setSessions` 改自己的依赖
   * ⇒ 自激请求风暴（实测 68 req/s、堆涨到 2.5GB 后渲染进程被杀）。
   *
   * 现在：判据写成「还没落定就退出」的正向语义，依赖只留**布尔值**
   * （值不变就不重跑，值翻 false→true 时补跑一次，保留「等历史落定」的意图）
   * 和两个身份恒定的引用。
   */
  const currentMessagesLoaded = currentSessionId
    ? !!isMessagesLoaded?.(currentSessionId)
    : false;

  useEffect(() => {
    if (!currentSessionId) return;
    if (!currentMessagesLoaded) return;
    void resumeActiveRun(currentSessionId);
  }, [currentSessionId, currentMessagesLoaded, resumeActiveRun]);

  // A132：`resolvePermission` 与 `permissionRequest` 都搬走了。
  // 答复的唯一出口是 `permissionStore.answer()`（它做送达判定：只有 200 才摘卡），
  // 队列也由 store 统一持有 —— 这里不再需要对外暴露任何权限相关的东西。
  return {
    isLoading,
    /** 正在跑的会话 id 列表（a142）。会话列表用它派生「正在跑」粒子角标，
        派生口径与 isLoading（当前会话那份）完全同源，不另起轮询。 */
    runningIds,
    inputValue,
    setInputValue: saveInput,
    sendMessage,
    regenerate,
    handleStop,
    /**
     * M3：当前会话正在跑的 runId（没有则 undefined）。
     * 纠偏必须把它带回 `/api/chat`，服务端才能作废旧轮的收尾落库；
     * 不能由调用方自己猜——runId 是 `run_start` 帧才到达的运行态。
     */
    getActiveRunId: (sessionId: string): string | undefined =>
      turnsRef.current.get(sessionId)?.runId ?? undefined,
    /** A207：悬空回合确认（为空 = 消息流里不显示确认卡） */
    resumePrompt,
    resolveResumeConfirm,
  };
}
