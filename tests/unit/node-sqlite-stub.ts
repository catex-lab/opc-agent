/**
 * Vite 5 / Vitest 2 的兼容垫片。
 *
 * Node 22.5+ 把 sqlite 做成了内置模块 `node:sqlite`，但 Vite 5 的 SSR 解析器
 * 还不认识这个前缀，会把它当成裸包 `sqlite` 去找文件，于是 `vitest run` 在
 * 加载 server/db.ts 时报 "Failed to load url sqlite"。
 *
 * 这里用 createRequire 直接向 Node 原生取同一个类，不模拟、不改行为；
 * 项目运行时代码仍 import 'node:sqlite'，只有单测环境经 alias 走到这份垫片。
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const DatabaseSync = require('node:sqlite').DatabaseSync;
