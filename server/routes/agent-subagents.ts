/**
 * Agent 子代理目录路由（B6）。
 *
 * 单一出口：`GET /api/agents/:agentId/subagents`。
 *
 * ## 为什么先查白名单再起进程
 *
 * 没接这个能力的 Agent 直接 400，不去 spawn 任何东西。否则「不支持」会
 * 变成「命令不存在 / 输出看不懂」，用户看到的是故障而不是能力边界。
 *
 * ## 错误分档
 *
 * 与 ACP 会话管理路由同一套口径：「没接」是配置问题、「起不来」是环境问题、
 * 「超时」是性能问题、「协议错」才是故障。混成 500，前端只能说「失败了」。
 */
import type { Express } from 'express';
import {
  agentSupportsSubagentCatalog,
  listAgentSubagents,
  SubagentCatalogError,
} from '../agent-subagents.js';
import {
  listCustomSubagents,
  saveCustomSubagents,
} from '../subagent-defs.js';

function statusOf(err: SubagentCatalogError): { status: number; code: string } {
  switch (err.code) {
    case 'not-supported':
      return { status: 400, code: 'not-supported' };
    case 'spawn':
      return { status: 409, code: 'agent-unavailable' };
    case 'timeout':
      return { status: 504, code: 'timeout' };
    case 'protocol':
    default:
      return { status: 502, code: 'agent-protocol' };
  }
}

export function registerAgentSubagentRoutes(app: Express): void {
  app.get('/api/agents/:agentId/subagents', async (req, res) => {
    const agentId = req.params.agentId;
    if (!agentSupportsSubagentCatalog(agentId)) {
      return res.status(400).json({
        error: '这个 Agent 未接子代理目录',
        code: 'not-supported',
      });
    }
    try {
      const catalog = await listAgentSubagents(agentId);
      res.json({ ok: true, ...catalog });
    } catch (err) {
      if (err instanceof SubagentCatalogError) {
        const { status, code } = statusOf(err);
        return res.status(status).json({ error: err.message, code });
      }
      console.error('[AgentSubagents] 读取失败:', err);
      res.status(500).json({ error: (err as Error)?.message || '读取子代理目录失败' });
    }
  });

  // B7：自定义子代理定义。白名单与目录同一份 —— 不支持的 Agent 连定义都不收。
  app.get('/api/agents/:agentId/subagents/defs', (req, res) => {
    const agentId = req.params.agentId;
    if (!agentSupportsSubagentCatalog(agentId)) {
      return res.status(400).json({ error: '这个 Agent 未接子代理能力', code: 'not-supported' });
    }
    res.json({ ok: true, defs: listCustomSubagents(agentId) });
  });

  app.put('/api/agents/:agentId/subagents/defs', (req, res) => {
    const agentId = req.params.agentId;
    if (!agentSupportsSubagentCatalog(agentId)) {
      return res.status(400).json({ error: '这个 Agent 未接子代理能力', code: 'not-supported' });
    }
    const raw = Array.isArray(req.body?.defs) ? req.body.defs : req.body;
    try {
      const saved = saveCustomSubagents(agentId, raw);
      if (!saved.ok) return res.status(400).json({ error: saved.error, code: 'invalid' });
      res.json({ ok: true, defs: saved.value });
    } catch (err) {
      // 写盘失败必须报出来：用户点了保存却没存进去，是最坏的假绿
      console.error('[AgentSubagents] 定义写盘失败:', err);
      res.status(500).json({ error: (err as Error)?.message || '保存失败，请重试' });
    }
  });
}
