import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * 纯函数单元测试（批次 3.4）。
 *
 * 这里的测试刻意**不进** `verify:ui`：那条链是本机端到端（真实浏览器 + 真 Agent
 * 凭据），CI 不能跑；而这些模块的契约（状态机边、cron 语义、权限规则校验、
 * 轨迹分类、run 投影）是纯内存可判的，应该每次 push 都在 CI 里过一遍。
 *
 * 只包含 tests/unit 下的 .test.ts；现有 verify:* 闸门原样保留，不推倒重写。
 */
export default defineConfig({
  resolve: {
    alias: {
      // Vite 5 SSR 解析器不认识 Node 22 的 node:sqlite，转给原生 require 垫片
      'node:sqlite': fileURLToPath(new URL('./tests/unit/node-sqlite-stub.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.test.ts'],
    testTimeout: 15_000,
    clearMocks: true,
    // projector 的传递依赖链会碰到 Node 22 的 node:sqlite；交给 Node 原生加载，
    // 不让 Vite 把它当普通模块解析（否则报 "Failed to load url sqlite"）。
    server: { deps: { external: ['node:sqlite', 'sqlite'] } },
  },
});
