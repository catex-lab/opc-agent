/**
 * 重做 P1：新执行层的注册入口与开关（方案 §6-P1）。
 *
 * 开关 `OPC_ENGINE=v2`，**默认关闭**。关闭时本模块不做任何事：不建表、不注册
 * 路由、不碰数据库，v1 路径的行为与现在完全一致（P5 才会删掉 v1 与这个开关）。
 *
 * 为什么不在这里 import `../db.js`：db.ts 一旦被 import 就会打开数据库、跑完整性
 * 检查、建全部表。闸门（verify-engine-skeleton）要能只测引擎、用 `:memory:` 库，
 * 所以句柄由调用方注入，本模块保持零副作用。
 */
import type { Express } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { registerEngineRoutes } from './routes.js';
import { RunStore } from './run-store.js';
import { RunService } from './service.js';
import type { SuperviseOptions } from './supervisor.js';

/** 环境变量名（登记在 shared/timing.ts 注释与 HANDOFF 里，改名要同步文档）。 */
export const ENGINE_SWITCH_ENV = 'OPC_ENGINE';

/** 只有显式写 `v2` 才算打开；`1` / `true` / 空串一律视为关闭（防误开）。 */
export function isEngineV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env[ENGINE_SWITCH_ENV] ?? '').trim().toLowerCase() === 'v2';
}

export interface EngineOptions {
  /** 复用 db.ts 的同一个 DatabaseSync（同一进程里两个连接会撞 SQLITE_BUSY） */
  db: DatabaseSync;
  /** 全局默认监管参数（空闲窗口、重试次数）；各 run 仍可单独覆盖 */
  defaults?: SuperviseOptions;
}

/**
 * 开关打开时注册 `/api/v2/*`，返回 RunService 供调用方持有；关闭时返回 null。
 * 幂等：重复调用只会再注册一遍路由（Express 允许，但调用方不该这么做）。
 */
export function registerEngine(app: Express, opts: EngineOptions): RunService | null {
  if (!isEngineV2Enabled()) return null;
  const store = new RunStore(opts.db);
  const service = new RunService(store, opts.defaults ?? {});
  registerEngineRoutes(app, { service });
  current = service;
  console.error(`[Engine] ${ENGINE_SWITCH_ENV}=v2 已启用：/api/v2/runs/*（Run 生命周期与界面连接无关）`);
  return service;
}

/**
 * 当前生效的引擎实例（开关关闭时为 null）。
 *
 * 给「通道已经切到 v2，但入口还在旧路由里」这段过渡期用：chat.ts 用它判断
 * 这条请求该走 v2 还是 registry。P5 删掉 v1 之后这个方法也会一起消失。
 */
let current: RunService | null = null;
export function getEngineService(): RunService | null {
  return current;
}
