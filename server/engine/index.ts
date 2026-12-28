/**
 * 重做 P1：新执行层的注册入口（方案 §6-P1）。
 *
 * P6（2026-12-09）起 v2 是**唯一执行路径**：开关 `OPC_ENGINE` 已退役，v1 执行链
 * 与它的兜底分支一并删除。本模块仍是零副作用导入——建表发生在 registerEngine()
 * 里，闸门可以用 `:memory:` 库只测引擎。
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

/*
 * P6（2026-12-09）：`OPC_ENGINE` 开关**已退役**。
 *
 * 迁移期留这个开关是为了「先迁后删、验完再删」；它同时也是最贵的一类缺陷来源——
 * 端口建不出来时静默落回 v1（`createPort()` 返回 null），日志里连一行 sdk 都没有，
 * 让人以为在验 v2。现在 v2 是唯一执行路径，**没有可回退的分支**：
 * 端口建不出来就是硬错，一眼能看见。
 *
 * 不要为了「临时退回旧路径」把这个开关加回来。
 */

export interface EngineOptions {
  /** 复用 db.ts 的同一个 DatabaseSync（同一进程里两个连接会撞 SQLITE_BUSY） */
  db: DatabaseSync;
  /** 全局默认监管参数（空闲窗口、重试次数、审批等待超时）；各 run 仍可单独覆盖 */
  defaults?: SuperviseOptions | (() => SuperviseOptions);
}

/**
 * 注册 `/api/v2/*` 并返回 RunService。**无条件注册**——v2 是唯一执行路径。
 *
 * 幂等：重复调用只会再注册一遍路由（Express 允许，但调用方不该这么做）。
 */
export function registerEngine(app: Express, opts: EngineOptions): RunService {
  const store = new RunStore(opts.db);
  const service = new RunService(store, opts.defaults ?? {});
  registerEngineRoutes(app, { service });
  current = service;
  console.error('[Engine] v2 执行层已启用（唯一执行路径）：/api/v2/runs/*');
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
