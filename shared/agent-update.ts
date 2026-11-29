/**
 * Agent 版本更新检查的结论契约（2026-11-29）。
 *
 * 前后端共用同一份（防手抄镜像漂移，与 diagnostics/provenance 同一纪律）。
 * 服务端产出（server/agents/versionCheck.ts），随 `/api/agents` 下发，
 * 前端详情页「版本」行消费。
 *
 * ## 「真检查」的设计底线（为什么是五态而不是三态）
 *
 * - **无源不假装**：定义表没声明 updateSource 的 Agent（脚本安装无版本 feed、
 *   宿主应用分发、自定义接入）→ `no-source`。绝不把它们渲染成「已是最新」
 *   —— 没查过就说最新，就是装饰品假检查。
 * - **失败不假装**：抓取超时 / 非 200 / 解析失败 → `check-failed`，带脱敏原因
 *   与 `lastGood`（上次成功的缓存）。旧的好消息不能冒充刚查的。
 * - **比对不拍脑袋**：semver 逐段比较；已装主版本 **大于** 官方 latest 主版本
 *   → `line-mismatch`（官方 latest 不可能比已装还旧，只会是查错了分发线，
 *   如 opencode 1.x / 2.x 双包并行 —— 宁可「不判定」也不误报「落后」）。
 */

/** 检查结论。UI 按五态渲染徽标，缺任何一态都必须能解释。 */
export type AgentUpdateVerdict =
  /** 本机版本落后于官方 latest */
  | 'update-available'
  /** 本机版本与官方 latest 一致（本次检查真实完成过才允许出现） */
  | 'up-to-date'
  /** 本次检查失败（网络 / 超时 / 非 200 / 本机版本未知）；lastGood 保留上次成功 */
  | 'check-failed'
  /** 已装主版本比官方 latest 还新 —— 分发线存疑，不判定 */
  | 'line-mismatch'
  /** 定义表未声明检查来源；UI 如实说明，绝不显示「已是最新」 */
  | 'no-source';

/** 随 `/api/agents` 条目下发的版本更新检查结果（顶层字段 `update`）。 */
export interface AgentUpdateCheck {
  verdict: AgentUpdateVerdict;
  /**
   * 检查通道：`npm` = 用户装的包，更新动作方是用户；
   * `vendor` = 应用内置组件（codex），更新随 OPC 发版走。UI 文案据此分流——
   * vendor 型必须说「随 OPC 发版升级」，不诱导用户自行升级 CLI 伴生件。
   */
  mode?: 'npm' | 'vendor';
  /** 本机已装版本。vendor 型 = 内置组件钉住的版本；no-source 时缺省 */
  installedVersion?: string;
  /** 官方最新版本（check-failed / line-mismatch 视情况缺省） */
  latestVersion?: string;
  /** 来源标签，如 `npm @earendil-works/pi-coding-agent` */
  source?: string;
  /** 检查完成时间（ISO）。no-source 没有检查行为 → 缺省 */
  checkedAt?: string;
  /** check-failed：已脱敏的失败原因（不含本机路径与凭据） */
  error?: string;
  /** check-failed 时保留的**上次成功**结果（宁可达观地展示缓存年龄，不冒充新查） */
  lastGood?: {
    latestVersion: string;
    checkedAt: string;
  };
}
