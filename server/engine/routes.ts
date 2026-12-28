/**
 * 重做 P1：新执行层的 HTTP / SSE 接口（方案 §4.1）。
 *
 * 四条路由，全部挂在 `/api/v2` 前缀下，只有 `OPC_ENGINE=v2` 时才注册
 * （见 ./index.ts）——默认关闭，v1 行为不受任何影响。
 *
 *   GET  /api/v2/runs/:id                    运行台账（状态、事件序号、错误归类）
 *   GET  /api/v2/runs/:id/stream?after=N     SSE：先回放库里 seq > N，再接实时
 *   POST /api/v2/runs/:id/cancel             用户点停止
 *   POST /api/v2/runs/:id/permission         答复一条审批请求
 *
 * 两条与旧实现**语义相反**的约定（方案 §3-4）：
 *   1. 客户端断开 **只退订，不中止任务**。旧 chat.ts 有 20 秒断线宽限，
 *      超时就 abort —— 那是「一轮任务归 HTTP 请求所有」的直接后果。
 *   2. 回放不依赖内存缓冲的保留时长：事件按 seq 落在 run_events 表，
 *      断多久回来都能从 after 续上。
 */
import type { Express, Request, Response } from 'express';
import type { PermissionDecision } from '../../shared/permissions.js';
import { startSseHeartbeat } from '../sse-heartbeat.js';
import type { RunMessage, RunService } from './service.js';
import { isTerminal } from './run-machine.js';

export interface EngineRoutesDeps {
  service: RunService;
}

/** after 参数：只接受非负整数，其余一律当 0（宁可重放，不可漏帧）。 */
function parseAfter(raw: unknown): number {
  const n = Number.parseInt(String(raw ?? '0'), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export function registerEngineRoutes(app: Express, deps: EngineRoutesDeps): void {
  const { service } = deps;

  // ── 台账 ───────────────────────────────────────────────────────────────
  app.get('/api/v2/runs/:id', (req: Request, res: Response) => {
    const row = service.get(String(req.params.id ?? ''));
    if (!row) {
      res.status(404).json({ error: 'run 不存在' });
      return;
    }
    res.json({
      run: {
        id: row.id,
        sessionId: row.sessionId,
        agentId: row.agentId,
        state: row.state,
        legacyStatus: row.legacyStatus,
        attempts: row.attempts,
        lastEventSeq: row.lastEventSeq,
        lastActivityAt: row.lastActivityAt,
        resumeToken: row.resumeToken,
        errorClass: row.errorClass,
        errorMessage: row.errorMessage,
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
        live: service.isLive(row.id),
        subscribers: service.listenerCount(row.id),
      },
    });
  });

  // ── SSE：先回放，再接实时 ──────────────────────────────────────────────
  app.get('/api/v2/runs/:id/stream', (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    const after = parseAfter(req.query.after);
    if (!service.get(id)) {
      res.status(404).json({ error: 'run 不存在' });
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    // 隧道 / 反代场景：明确禁止缓冲，否则回放帧会被攒到最后一起发
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    // C8 心跳：静默期写 SSE 注释帧，唤醒前端 reader 的重连看门狗
    const stopHeartbeat = startSseHeartbeat(res);

    let closed = false;
    let unsubscribe: (() => void) | null = null;

    const write = (chunk: string): boolean => {
      if (closed || res.writableEnded || res.destroyed) return false;
      try {
        res.write(chunk);
        return true;
      } catch {
        return false;
      }
    };

    // 写失败（客户端已断）→ 立刻退订，别让死连接留在 listeners 里。
    // 返回 false 告诉 RunService 回放/派发都停下并自退订（回放阶段 unsubscribe
    // 还是 null，单靠下面这句挡不住死订阅被登记）。
    const send = (msg: RunMessage): boolean => {
      if (!write(sseFrame(msg))) {
        unsubscribe?.();
        return false;
      }
      return true;
    };

    try {
      unsubscribe = service.subscribe(id, after, send);
    } catch (err) {
      write(sseFrame({ kind: 'error', runId: id, message: (err as Error)?.message ?? '订阅失败' }));
      closed = true;
      stopHeartbeat();
      res.end();
      return;
    }

    // 已经结束的 run：回放完就收口。不 end 的话客户端会挂着等一个永不到来的
    // 事件，前端只能靠超时猜「是不是结束了」。
    if (!service.isLive(id)) {
      write('event: end\ndata: {"done":true}\n\n');
      closed = true;
      stopHeartbeat();
      res.end();
      return;
    }

    const onClose = (): void => {
      // 方案 §3-4：断开只影响「有没有人在看」，任务照常跑完
      closed = true;
      unsubscribe?.();
      stopHeartbeat();
    };
    res.on('close', onClose);
    res.on('error', onClose);
  });

  // ── 停止 ───────────────────────────────────────────────────────────────
  app.post('/api/v2/runs/:id/cancel', (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    const row = service.get(id);
    if (!row) {
      res.status(404).json({ error: 'run 不存在' });
      return;
    }
    const cancelled = service.cancel(id);
    res.json({
      cancelled,
      state: service.get(id)?.state ?? row.state,
      // 已经结束的 run 再点停止：不是错误，如实说「它本来就不在跑」。
      // R-17：interrupted 不是终态（将来可续跑）但也不在本进程内，单独给一句人话。
      ...(cancelled
        ? {}
        : {
            reason:
              row.state === 'interrupted'
                ? 'run 已中断（应用重启时未完成，不会自动继续）'
                : isTerminal(row.state)
                  ? 'run 已结束'
                  : 'run 不在本进程内（可能已重启）',
          }),
    });
  });

  // ── 审批答复 ───────────────────────────────────────────────────────────
  app.post('/api/v2/runs/:id/permission', (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    if (!service.get(id)) {
      res.status(404).json({ error: 'run 不存在' });
      return;
    }
    const body = (req.body ?? {}) as { requestId?: unknown; decision?: unknown };
    const requestId = typeof body.requestId === 'string' ? body.requestId : '';
    if (!requestId) {
      res.status(400).json({ error: 'requestId 必填' });
      return;
    }
    // 非法值一律 400，不静默纠正成 allow —— 审批是安全边界，猜错方向比报错严重
    const decision = body.decision as PermissionDecision | undefined;
    if (!decision || (decision.behavior !== 'allow' && decision.behavior !== 'deny')) {
      res.status(400).json({ error: 'decision.behavior 必须是 allow 或 deny' });
      return;
    }
    const ok = service.respondPermission(id, requestId, decision);
    if (!ok) {
      // R-19：区分「重启/收尾后已失效」与「已答复或已随任务结束」，不让人以为还能再点
      const ledger = service.getPermissionRequest(requestId);
      const invalidated = ledger?.status === 'interrupted';
      res.status(409).json({
        error: invalidated
          ? '该审批已因任务中断失效（应用重启或本轮已结束），请重新发起任务'
          : '没有待处理的审批请求（可能已答复或已随任务结束）',
      });
      return;
    }
    res.json({ ok: true });
  });
}
