/**
 * H-04：护栏时序常量的唯一登记处（SOLUTION-PLAN 1.1c④ / DESIGN-CONSTRAINTS C3）。
 *
 * ## 为什么这些常量要放 shared
 *
 * 护栏四件套跨端耦合：server 的 SSE 心跳必须**短于**前端的静默看门狗阈值，
 * 否则前端会在「对方认真思考」时误判断线；首字护栏（120s）是 canary SDK
 * 预算对齐的锚（canary.ts budgetFor('sdk') 刻意取同一值防误报）。
 * 分散在三个层（server/sse-heartbeat、src/lib/sse-watchdog、server/agents/firstTokenGuard）
 * 时，这层关系只活在注释里；集中到这里，耦合变成编译期可见。
 *
 * ## 纪律（H-04 任务定义）
 *
 * - **只搬家、不改值**：这里的每个值与搬家前逐字一致；调参走 env 覆盖口，
 *   不许就地改默认值。
 * - **闸门兼容**：原文件保留 re-export（verify:sse-heartbeat / verify:sse-watchdog
 *   等闸门从原路径 import，不感知搬家）。
 * - 其余 ~60 条超时/TTL 常量（探测族、适配器族、调度族）暂留原处，
 *   搬家清单见 E:\aiapp\opc\.local-notes\H04-timeout-inventory.md，分批搬。
 */

/** SSE 心跳间隔：server 每 20s 写注释帧唤醒前端 reader.read()。必须 < SILENCE_TIMEOUT_MS。 */
export const DEFAULT_HEARTBEAT_MS = 20_000;

/** 前端静默看门狗：60s 无任何帧（含心跳）→ abort 走 seq 重连。必须 > DEFAULT_HEARTBEAT_MS。 */
export const SILENCE_TIMEOUT_MS = 60_000;

/** 静默看门狗的周期检查间隔。 */
export const DEFAULT_CHECK_INTERVAL_MS = 5_000;

/** 首字护栏默认值：SDK/全通道 120s（env OPC_SDK_FIRST_TOKEN_TIMEOUT_MS 可覆盖，下限 15s）。 */
export const FIRST_TOKEN_TIMEOUT_DEFAULT_MS = 120_000;

/** 首字护栏下限：env 调参不许低于此值（防止把护栏调没）。 */
export const FIRST_TOKEN_TIMEOUT_FLOOR_MS = 15_000;

/**
 * 首内容等待提示（P6，**只提示、不判死**）。
 *
 * v2 不再按首字判死（活性只归 Supervisor 的空闲窗口），但模型侧不返回时
 * 界面会长时间一个字都没有。这个预算到了就往流里推一条灰色说明，
 * 让用户知道「还在等、不是卡死了」——不中止任何东西。
 */
export const FIRST_CONTENT_NOTE_MS = 60_000;

/** E5 断线宽限窗：客户端断开后留 20s 供 /api/runs/:id/stream?after=N 接回，超窗才 abort。 */
export const REATTACH_GRACE_MS = 20_000;

/**
 * A244 群聊闸门：单棒空闲超时。一棒超过这么久**没有任何事件**就中止它——
 * 没有它，broadcast 里一个挂死的成员会让整轮编排永远不结束（Promise.all 等齐），
 * 群互斥锁也会一直占着。取 15 分钟与全局静默上限（abece2e 放宽值）对齐：
 * CLI 长构建期间也常无事件，卡到这个点才认为是真挂死。
 * env `OPC_GROUP_IDLE_TIMEOUT_MS` 可覆盖——**读 env 的动作在消费方**
 * （routes/chat.ts）：本文件被客户端watchdog一起打包，浏览器里没有 process，
 * 在这里读 env 等于把前端打死（实测：dev 下 ReferenceError 全页白屏）。
 */
export const GROUP_TURN_IDLE_TIMEOUT_MS = 15 * 60_000;

// ── 重做 P1：新执行层（server/engine）唯一的活性 / 重试时序 ─────────────────
//
// 原则（重做方案 §3/§4.2）：只按**空闲**判死；**等待审批期间暂停计时**；默认
// **没有总时长上限**（定时任务自带预算，由调用方传入）。可恢复错误先指数退避
// 重试。P2 起各通道散落的计时器逐个删除，改由这里的值统一驱动。
// 只放常量，不读 env（本文件会被前端打包，理由同上）。

/** 引擎空闲窗口：这么久没有任何 Agent 事件才判死。沿用 11-21 拍板的 15 分钟。 */
export const ENGINE_IDLE_TIMEOUT_MS = 15 * 60_000;

/** 可恢复错误（网络类、端口声明可重试）的最大重试次数（不含首次）。 */
export const ENGINE_RETRY_MAX = 3;

/** 重试退避基数：第 n 次重试等待 base × 2^(n-1)。 */
export const ENGINE_RETRY_BASE_MS = 2_000;

/** 重试退避上限。 */
export const ENGINE_RETRY_MAX_DELAY_MS = 30_000;

/**
 * 启动卡死看门狗：端口可声明 `startupStallMs`（当前只有 WorkBuddy SDK 端口用）。
 *
 * 2026-12-22 实测：WorkBuddy CLI 偶发在启动期卡死 —— `[AuthRefresh] started`
 * 与 `[PluginRuntime] refresh started (startup)` 之后永远没有完成日志，CLI 内部
 * 的认证刷新与产品配置刷新互相等待且没有任何超时，整轮一个实质事件都不出，
 * 只能等 15 分钟空闲窗口兜底。正常启动 8–16 秒就有首个实质事件（SDK init / raw /
 * text），所以超过这个上限仍只有 init / capability / note 就判定「这个进程没起来」，
 * 由 Supervisor 关掉它、换一个新进程按原续接令牌重来（可重试错误，走既有退避）。
 */
export const ENGINE_STARTUP_STALL_MS = 45_000;
