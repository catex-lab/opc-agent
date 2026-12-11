/**
 * ACP 会话管理路由（B4）—— 分支 / Agent 侧会话列表 / 接回。
 *
 * ## 为什么单独一个分区
 *
 * 这四条路由的共同点是：**它们都会起一个 Agent 子进程**。会话分区（
 * `sessions.ts`）里其余路由都是「读库 + 回 JSON」，最慢的一次是
 * `isGitWorkTree`。把「会拉起外部进程、可能超时 25 秒」的东西混进去，
 * 以后想给会话路由加缓存或批量接口时会一直踩到这四条。
 *
 * ## 三条共同的纪律
 *
 *   1. **能力没声明就 400 带原因**，不是「发出去等对方报错」——
 *      协议明写未声明 `additionalDirectories` 的 Agent 客户端 MUST NOT 发；
 *      分支同理：没声明 fork 的 Agent，我们连方法名都不发。
 *   2. **失败原因分类回状态码**（`AcpAdminError.code`），前端据此说人话。
 *      不许「一律 500」——那让「这个 Agent 不支持」和「Agent 崩了」长得一样。
 *   3. **不落半成品**：分支失败时库里不许留一条空会话（先 fork 成功，
 *      再建 OPC 行；顺序反过来就只能靠删库回滚）。
 */
import { v4 as uuidv4 } from 'uuid';
import type { Express } from 'express';
import * as db from '../db.js';
import { findDef } from '../agents/definitions.js';
import { AcpAdminError, closeAcpRemoteSession, deleteAcpRemoteSession, forkAcpRemoteSession, listAcpRemoteSessions, probeAcpSessionAdmin, resumeAcpRemoteSession } from '../acp-session-admin.js';
import { sessionAdditionalDirectories } from '../../shared/acp-session-admin.js';

/**
 * `AcpAdminError.code` → HTTP 状态码。
 *
 * 为什么不是一律 500：这几种失败对用户的意义完全不同 ——
 * 「这个 Agent 不是 ACP」是**配置问题**（换一个 Agent），
 * 「没声明能力」是**版本问题**（升级 Agent），
 * 「起不来」是**环境问题**（装没装、登录没登录），
 * 「协议错」才是**真故障**。混成 500，前端只能说「失败了」。
 */
function statusOfAcpError(err: AcpAdminError): { status: number; code: string } {
  switch (err.code) {
    case 'not-acp':
      return { status: 400, code: 'not-acp' };
    case 'unsupported':
      return { status: 400, code: 'unsupported' };
    case 'spawn':
      return { status: 409, code: 'agent-unavailable' };
    case 'timeout':
      return { status: 504, code: 'timeout' };
    case 'protocol':
    default:
      return { status: 502, code: 'agent-protocol' };
  }
}

/** 统一的错误出口：ACP 归类错误走状态码表，其它异常照旧 500。 */
function failAcp(res: import('express').Response, err: unknown, fallback: string): void {
  if (err instanceof AcpAdminError) {
    const { status, code } = statusOfAcpError(err);
    res.status(status).json({ error: err.message, code });
    return;
  }
  console.error(`[AcpSessions] ${fallback}:`, err);
  res.status(500).json({ error: (err as Error)?.message || fallback });
}

/** 分支出来的会话标题：看得出从哪儿来的，又不至于长到撑破列表。 */
function forkTitleOf(title: string): string {
  const base = (title || '未命名会话').trim();
  const prefix = '分支：';
  const room = 60 - prefix.length;
  return `${prefix}${base.length > room ? base.slice(0, room) : base}`;
}

export function registerAcpSessionRoutes(app: Express): void {
  /**
   * 协商一次，把六项能力原话报出来。
   *
   * 前端能力面板打开时调它。**每次都真起进程握手**（25s 预算）——
   * 不做进程级缓存是刻意的：Agent 升级后能力可能变，缓存会让面板显示
   * 上一个版本的结论，而用户正是为了确认「现在到底行不行」才点开它。
   */
  app.get('/api/agents/:agentId/acp/capabilities', async (req, res) => {
    try {
      const caps = await probeAcpSessionAdmin(req.params.agentId);
      res.json({ ok: true, capabilities: caps });
    } catch (err) {
      failAcp(res, err, '读取 ACP 能力失败');
    }
  });

  /**
   * 列 Agent 侧会话。
   *
   * `cwd` 只在传了的时候作为过滤条件 —— 不传就列全部（实测 kimi 的
   * `session/list {}` 会返回它记得的所有会话，跨目录）。
   * 前端默认按当前会话的 cwd 过滤，用户想看全部再取消勾选。
   */
  app.get('/api/agents/:agentId/acp/sessions', async (req, res) => {
    try {
      const cwd = typeof req.query.cwd === 'string' && req.query.cwd.trim() ? req.query.cwd.trim() : undefined;
      const cursor = typeof req.query.cursor === 'string' && req.query.cursor.trim() ? req.query.cursor.trim() : undefined;
      const page = await listAcpRemoteSessions(req.params.agentId, { cwd, cursor });
      res.json({ ok: true, ...page });
    } catch (err) {
      failAcp(res, err, '读取 Agent 会话列表失败');
    }
  });

  /**
   * 从当前会话分支出新会话。
   *
   * ## 为什么先 fork 再建行
   *
   * 反过来（先建 OPC 行再 fork）在 fork 失败时会留下一条空会话 —— 它出现在
   * 消息列表里、点进去什么都没有，用户只能自己删。而「先 fork 成功再建行」
   * 的最坏情况是「Agent 侧多了一条会话」，那条会话在 Agent 自己的列表里
   * 看得见、也能接回，不算垃圾。
   *
   * ## 为什么 mcpServers 传空
   *
   * 分支只复制上下文，不建立工具连接。真正的 MCP 接线发生在下一轮：
   * 端口用 `resumeToken` 走 `session/load`，那里会带上绑好**新**会话 id
   * 的知识库 MCP。在 fork 时就带，反而要在「OPC 行还没建」的前提下
   * 编一个 session id 出来。
   */
  app.post('/api/sessions/:sessionId/fork', async (req, res) => {
    try {
      const session = db.getSession(req.params.sessionId);
      if (!session) return res.status(404).json({ error: '会话不存在' });
      if ((session.kind ?? 'direct') !== 'direct') {
        return res.status(400).json({ error: '群聊没有单一 Agent 上下文，无法分支', code: 'group-unsupported' });
      }
      if (!session.agent_id) {
        return res.status(400).json({ error: '这个会话还没有绑定 Agent', code: 'no-agent' });
      }
      if (!session.sdk_session_id) {
        // 没有令牌 = Agent 侧还没有这条会话。硬要分支只能新建一条空会话，
        // 那和「新建对话」没有区别，却会让用户以为上下文被复制了。
        return res.status(400).json({
          error: '这个会话还没有在 Agent 侧建立上下文，先发一条消息再分支',
          code: 'no-context',
        });
      }

      const forked = await forkAcpRemoteSession(session.agent_id, {
        sessionId: session.sdk_session_id,
        cwd: session.cwd || process.cwd(),
        additionalDirectories: sessionAdditionalDirectories(session.extra_dirs),
      });

      const now = new Date().toISOString();
      const created = db.createSession({
        id: uuidv4(),
        title: forkTitleOf(session.title),
        model: session.model,
        agent_id: session.agent_id,
        // 新会话直接绑上分支出来的 Agent 会话 id：第一条消息就续接它，
        // 而不是从零开始（那正是「分支」的全部意义）。
        sdk_session_id: forked.sessionId,
        kind: 'direct',
        agent_ids: null,
        orchestration: null,
        cwd: session.cwd,
        reasoning_effort: session.reasoning_effort,
        scenario_id: session.scenario_id,
        system_prompt: session.system_prompt,
        permission_mode: session.permission_mode ?? null,
        project_id: session.project_id ?? null,
        // 额外根跟着分支走：分支的意义是「同一个上下文、换一条路继续」，
        // 少一个能看见的目录就不再是同一个上下文了。
        extra_dirs: session.extra_dirs ?? null,
        created_at: now,
        updated_at: now,
      });

      res.json({ session: created, forkedFrom: session.id, capabilities: forked.caps });
    } catch (err) {
      failAcp(res, err, '分支会话失败');
    }
  });

  /**
   * 接回一条 Agent 侧已有会话。
   *
   * 这是 `session/list` 的出口：用户在列表里看到一条历史会话，点「接回」，
   * 我们建一条 OPC 会话并把 `sdk_session_id` 指过去 —— 下一轮
   * `session/load` 就把上下文接上了。
   *
   * 刻意**不**复制消息：Agent 侧的历史在 Agent 手里，OPC 只负责接续。
   * 假装把历史搬过来（我们根本拿不到逐条消息）会是纯粹的编造。
   */
  app.post('/api/sessions/adopt', (req, res) => {
    try {
      const { agentId, remoteSessionId, cwd, title } = req.body ?? {};
      if (typeof agentId !== 'string' || !agentId.trim()) {
        return res.status(400).json({ error: 'agentId 必填' });
      }
      if (typeof remoteSessionId !== 'string' || !remoteSessionId.trim()) {
        return res.status(400).json({ error: 'remoteSessionId 必填' });
      }
      const def = findDef(agentId);
      if (!def) return res.status(400).json({ error: `未找到 Agent：${agentId}` });

      // 同一条 Agent 会话被接回两次会得到两条 OPC 会话，它们争同一个
      // 续接令牌 —— 谁发消息都会把另一条的上下文改掉。直接拒。
      const existing = db
        .getAllSessions()
        .find(s => s.agent_id === agentId && s.sdk_session_id === remoteSessionId);
      if (existing) {
        return res.status(409).json({
          error: '这条会话已经接回过了',
          code: 'already-adopted',
          sessionId: existing.id,
        });
      }

      const now = new Date().toISOString();
      const created = db.createSession({
        id: uuidv4(),
        title: (typeof title === 'string' && title.trim() ? title.trim() : '接回的会话').slice(0, 60),
        model: '',
        agent_id: agentId,
        sdk_session_id: remoteSessionId,
        kind: 'direct',
        agent_ids: null,
        orchestration: null,
        cwd: typeof cwd === 'string' && cwd.trim() ? cwd.trim() : null,
        reasoning_effort: null,
        scenario_id: null,
        system_prompt: null,
        created_at: now,
        updated_at: now,
      });
      res.json({ session: created });
    } catch (err) {
      console.error('[AcpSessions] 接回失败:', err);
      res.status(500).json({ error: (err as Error)?.message || '接回会话失败' });
    }
  });

  /* ────────────────────── B5：会话生命周期三动作 ────────────────────── */

  /** 找出「这条 Agent 侧会话已经被 OPC 接回」的那一行（没有就 undefined）。 */
  function adoptedBy(agentId: string, remoteSessionId: string): db.DbSession | undefined {
    return db
      .getAllSessions()
      .find(s => s.agent_id === agentId && s.sdk_session_id === remoteSessionId);
  }

  /**
   * 关闭一条 Agent 侧会话 —— 释放资源，**可恢复**。
   *
   * 实测 close 之后 `session/load` 与 `session/resume` 都仍成功，所以这不是
   * 破坏性操作：OPC 下次发消息走 load 会自动把它拉回来。前端文案不许写成
   * 「上下文将丢失」（`CLOSE_IS_RECOVERABLE` 就是这条事实的单一出口）。
   */
  app.post('/api/agents/:agentId/acp/sessions/:remoteSessionId/close', async (req, res) => {
    try {
      const { caps } = await closeAcpRemoteSession(req.params.agentId, {
        sessionId: req.params.remoteSessionId,
      });
      res.json({ ok: true, capabilities: caps });
    } catch (err) {
      failAcp(res, err, '关闭 Agent 会话失败');
    }
  });

  /**
   * 恢复一条被关闭的 Agent 侧会话。
   *
   * `cwd` 取值顺序：请求体 → 已接回那条 OPC 会话的 cwd → 进程 cwd。
   * 不取 Agent 列表里报的 cwd，是因为它可能是空串（kimi 实测有这种情况），
   * 而 resume 的 cwd 是必填的绝对路径。
   */
  app.post('/api/agents/:agentId/acp/sessions/:remoteSessionId/resume', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const bodyCwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
      const adopted = adoptedBy(req.params.agentId, req.params.remoteSessionId);
      const cwd = bodyCwd || adopted?.cwd || process.cwd();
      const { caps } = await resumeAcpRemoteSession(req.params.agentId, {
        sessionId: req.params.remoteSessionId,
        cwd,
        additionalDirectories: adopted ? sessionAdditionalDirectories(adopted.extra_dirs) : [],
      });
      res.json({ ok: true, capabilities: caps });
    } catch (err) {
      failAcp(res, err, '恢复 Agent 会话失败');
    }
  });

  /**
   * 删除一条 Agent 侧会话 —— **不可逆**。
   *
   * ## 为什么已接回的会话一律拒
   *
   * 删掉之后那条 OPC 会话的 `sdk_session_id` 就指向一个不存在的会话，下次
   * 发消息端口 `session/load` 失败会**静默降级到 session/new** —— 用户看到
   * 的是模型突然失忆，界面上没有任何提示。这个后果不能靠「提示一下」解决，
   * 只能靠 fail-closed：先删 OPC 里那条，再来删 Agent 侧这条。
   *
   * 回包里带上 `sessionId`，前端可以直接把用户送到那条会话去处理。
   */
  app.delete('/api/agents/:agentId/acp/sessions/:remoteSessionId', async (req, res) => {
    try {
      const adopted = adoptedBy(req.params.agentId, req.params.remoteSessionId);
      if (adopted) {
        return res.status(400).json({
          error: '这条会话已经接回，删掉它会让那条对话失去上下文。先删 OPC 里那条会话，再来删 Agent 侧这条',
          code: 'adopted',
          sessionId: adopted.id,
        });
      }
      const { caps } = await deleteAcpRemoteSession(req.params.agentId, {
        sessionId: req.params.remoteSessionId,
      });
      res.json({ ok: true, capabilities: caps });
    } catch (err) {
      failAcp(res, err, '删除 Agent 会话失败');
    }
  });
}
