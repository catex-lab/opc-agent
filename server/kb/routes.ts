/**
 * 知识库后端接口（P1，不含界面）。
 *
 * 所有范围参数只接受四档枚举；工作区/项目由 `sessionId` 在服务端解析，
 * 不接受客户端传路径 —— 这样调用方无法把检索范围“指”到别的目录。
 */

import type { Express } from 'express';
import {
  KbSearchError,
  KbScopeDeniedError,
  searchKnowledge,
  type KbScope,
} from './search.js';
import {
  clearGraphCache,
  getGraphChunks,
  getGraphTrace,
  getKnowledgeGraph,
} from './graph-store.js';
import {
  KB_TOPIC_NAME_MAX,
  readTopicNames,
  resetTopicNames,
  writeTopicNames,
} from './topic-names.js';
import {
  KB_GRAPH_CHUNK_LIMIT,
  KB_GRAPH_ERROR_CODES,
  KB_GRAPH_MAX_LIMIT,
} from '../../shared/kb-graph.js';
import {
  backfillAll,
  backfillRecent,
  bootKnowledgeBase,
  knowledgeBaseStatus,
  rebuildKnowledgeBase,
  setSessionIndexed,
} from './indexer.js';
import { setScopePolicy, getScopePolicy, getSessionState, pruneKnowledgeBase } from './store.js';
import { allAgentDefs, findDef } from '../agents/definitions.js';
import { listKbToolEnabled, setKbToolEnabled, KB_TOOL_MAX_PER_TURN } from './optout.js';
import { kbToolSupported } from './tool.js';

const SCOPES: KbScope[] = ['session', 'workspace', 'project', 'all'];

function asScope(value: unknown): KbScope | undefined {
  return typeof value === 'string' && (SCOPES as string[]).includes(value)
    ? (value as KbScope)
    : undefined;
}

export function registerKbRoutes(app: Express): void {
  app.get('/api/kb/status', (_req, res) => {
    try {
      res.json(knowledgeBaseStatus());
    } catch (err) {
      res.status(500).json({ error: '知识库不可用', detail: String(err) });
    }
  });

  app.post('/api/kb/search', (req, res) => {
    const query = req.body?.query;
    const sessionId = req.body?.sessionId;
    const scope = req.body?.scope === undefined ? undefined : asScope(req.body.scope);

    if (typeof query !== 'string' || !query.trim()) {
      res.status(400).json({ error: 'query 不能为空', code: 'empty_query' });
      return;
    }
    if (typeof sessionId !== 'string' || !sessionId) {
      res.status(400).json({ error: 'sessionId 必填', code: 'missing_session' });
      return;
    }
    if (req.body?.scope !== undefined && scope === undefined) {
      res.status(400).json({ error: 'scope 必须是 session/workspace/project/all' });
      return;
    }

    try {
      const result = searchKnowledge({
        query,
        sessionId,
        scope,
        topK: typeof req.body?.topK === 'number' ? req.body.topK : undefined,
        maxTokens: typeof req.body?.maxTokens === 'number' ? req.body.maxTokens : undefined,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof KbScopeDeniedError) {
        res.status(403).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof KbSearchError) {
        res.status(400).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: '检索失败', detail: String(err) });
    }
  });

  /** 主题重命名（P2）：只存「自动名 → 自定义名」，空值表示恢复该项默认。 */
  app.get('/api/kb/graph/topic-names', (_req, res) => {
    try {
      res.json({ names: readTopicNames() });
    } catch (err) {
      res.status(500).json({ error: '读取主题名称失败', detail: String(err) });
    }
  });

  app.put('/api/kb/graph/topic-names', (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const value = typeof req.body?.value === 'string' ? req.body.value.trim() : '';
    if (!name || name.length > KB_TOPIC_NAME_MAX || value.length > KB_TOPIC_NAME_MAX) {
      res.status(400).json({ error: '主题名不合法', code: KB_GRAPH_ERROR_CODES.badParam });
      return;
    }
    try {
      const next = readTopicNames();
      if (value) next[name] = value;
      else delete next[name];
      const names = writeTopicNames(next);
      clearGraphCache();
      res.json({ names });
    } catch (err) {
      res.status(500).json({ error: '保存主题名称失败', detail: String(err) });
    }
  });

  app.post('/api/kb/graph/topic-names/reset', (_req, res) => {
    try {
      resetTopicNames();
      clearGraphCache();
      res.json({ names: {} });
    } catch (err) {
      res.status(500).json({ error: '恢复默认主题名失败', detail: String(err) });
    }
  });

  /**
   * 引用溯源回放（P1）：固定五拍，只返回脱敏元数据，不返回正文。
   */
  app.get('/api/kb/graph/trace', (req, res) => {
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
    if (!sessionId) {
      res.status(400).json({ error: 'sessionId 必填', code: KB_GRAPH_ERROR_CODES.badParam });
      return;
    }
    const scope = asScope(req.query.scope);
    if (req.query.scope !== undefined && scope === undefined) {
      res.status(400).json({
        error: 'scope 必须是 session/workspace/project/all',
        code: KB_GRAPH_ERROR_CODES.badParam,
      });
      return;
    }
    try {
      res.json(getGraphTrace({ sessionId, scope }));
    } catch (err) {
      if (err instanceof KbScopeDeniedError) {
        res.status(403).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof KbSearchError && err.code === 'unknown_session') {
        res.status(404).json({ error: '会话不存在', code: KB_GRAPH_ERROR_CODES.sessionNotFound });
        return;
      }
      if (err instanceof KbSearchError) {
        res.status(400).json({ error: err.message, code: KB_GRAPH_ERROR_CODES.badParam });
        return;
      }
      res.status(500).json({ error: '溯源链读取失败', code: KB_GRAPH_ERROR_CODES.failed });
    }
  });

  /**
   * 聚焦视图的切片时序链（P1）：只返回脱敏 summary，不返回 content。
   * 范围口径与 /api/kb/graph 一致；target 只是范围内的二次过滤。
   */
  app.get('/api/kb/graph/chunks', (req, res) => {
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
    if (!sessionId) {
      res.status(400).json({ error: 'sessionId 必填', code: KB_GRAPH_ERROR_CODES.badParam });
      return;
    }
    const scope = asScope(req.query.scope);
    if (req.query.scope !== undefined && scope === undefined) {
      res.status(400).json({
        error: 'scope 必须是 session/workspace/project/all',
        code: KB_GRAPH_ERROR_CODES.badParam,
      });
      return;
    }
    const target = typeof req.query.target === 'string' ? req.query.target : undefined;
    if (req.query.target !== undefined && (!target || !target.trim())) {
      res.status(400).json({ error: 'target 不能为空', code: KB_GRAPH_ERROR_CODES.badParam });
      return;
    }
    let limit: number | undefined;
    if (req.query.limit !== undefined) {
      const parsed = Number(req.query.limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > KB_GRAPH_CHUNK_LIMIT) {
        res.status(400).json({
          error: `limit 必须是 1-${KB_GRAPH_CHUNK_LIMIT} 的整数`,
          code: KB_GRAPH_ERROR_CODES.badParam,
        });
        return;
      }
      limit = parsed;
    }
    try {
      res.json(getGraphChunks({ sessionId, scope, target, limit }));
    } catch (err) {
      if (err instanceof KbScopeDeniedError) {
        res.status(403).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof KbSearchError && err.code === 'unknown_session') {
        res.status(404).json({ error: '会话不存在', code: KB_GRAPH_ERROR_CODES.sessionNotFound });
        return;
      }
      if (err instanceof KbSearchError) {
        res.status(400).json({ error: err.message, code: KB_GRAPH_ERROR_CODES.badParam });
        return;
      }
      res.status(500).json({ error: '切片链读取失败', code: KB_GRAPH_ERROR_CODES.failed });
    }
  });

  /**
   * 关系图谱（P0）：只读投影，字段契约见 `shared/kb-graph.ts`。
   *
   * 错误口径：范围越权 403 与 `/api/kb/search` 同码（knowledge_base_scope_denied）；
   * 会话不存在 404；参数非法 400；响应不含 content 全文。
   */
  app.get('/api/kb/graph', (req, res) => {
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
    if (!sessionId) {
      res.status(400).json({ error: 'sessionId 必填', code: KB_GRAPH_ERROR_CODES.badParam });
      return;
    }
    const scopeRaw = req.query.scope;
    const scope = scopeRaw === undefined ? undefined : asScope(scopeRaw);
    if (scopeRaw !== undefined && scope === undefined) {
      res.status(400).json({
        error: 'scope 必须是 session/workspace/project/all',
        code: KB_GRAPH_ERROR_CODES.badParam,
      });
      return;
    }
    let limit: number | undefined;
    if (req.query.limit !== undefined) {
      const parsed = Number(req.query.limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > KB_GRAPH_MAX_LIMIT) {
        res.status(400).json({
          error: `limit 必须是 1-${KB_GRAPH_MAX_LIMIT} 的整数`,
          code: KB_GRAPH_ERROR_CODES.badParam,
        });
        return;
      }
      limit = parsed;
    }

    try {
      res.json(getKnowledgeGraph({ sessionId, scope, limit }));
    } catch (err) {
      if (err instanceof KbScopeDeniedError) {
        res.status(403).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof KbSearchError && err.code === 'unknown_session') {
        res.status(404).json({ error: '会话不存在', code: KB_GRAPH_ERROR_CODES.sessionNotFound });
        return;
      }
      if (err instanceof KbSearchError) {
        res.status(400).json({ error: err.message, code: KB_GRAPH_ERROR_CODES.badParam });
        return;
      }
      res.status(500).json({
        error: '图谱生成失败',
        code: KB_GRAPH_ERROR_CODES.failed,
        detail: String(err),
      });
    }
  });

  app.post('/api/kb/backfill', (req, res) => {
    const mode = req.body?.mode === 'full' ? 'full' : 'recent';
    const days = typeof req.body?.days === 'number' ? req.body.days : 90;
    try {
      const result = mode === 'full' ? backfillAll() : backfillRecent(days);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: '回填失败', detail: String(err) });
    }
  });

  /**
   * 整库重建：清空索引 schema 后全量回填。同时是「连续失败自动停索引」的
   * 粗暴恢复入口 —— 重建会清掉所有会话的停索引标记（`kb-optout.json`
   * 里的用户「不索引」选择仍然生效）。
   */
  app.post('/api/kb/rebuild', (_req, res) => {
    try {
      res.json(rebuildKnowledgeBase());
    } catch (err) {
      res.status(500).json({ error: '重建失败', detail: String(err) });
    }
  });

  /**
   * 会话索引开关。
   *
   * `indexed: false` → `disabled_reason='user'`（界面提示「你已关闭该会话的索引」）。
   * `indexed: true` 是「连续失败自动停索引」（`disabled_reason='auto_failure'`）
   * 的精确恢复入口：清零 `consecutive_failures`、清除 `last_error` 与停用原因，
   * 并强制重建该会话切片。返回体里附带 `state`（含 `disabled_reason`）。
   */
  app.patch('/api/kb/sessions/:sessionId', (req, res) => {
    const sessionId = req.params.sessionId;
    const indexed = req.body?.indexed;
    if (typeof indexed !== 'boolean') {
      res.status(400).json({ error: 'indexed 必须是布尔值' });
      return;
    }
    try {
      const result = setSessionIndexed(sessionId, indexed);
      res.json({ ...result, state: getSessionState(sessionId) ?? null });
    } catch (err) {
      res.status(500).json({ error: '更新索引开关失败', detail: String(err) });
    }
  });

  app.get('/api/kb/policy', (_req, res) => {
    res.json(getScopePolicy());
  });

  app.patch('/api/kb/policy', (req, res) => {
    const patch: { allowProject?: boolean; allowAll?: boolean } = {};
    if (typeof req.body?.allowProject === 'boolean') patch.allowProject = req.body.allowProject;
    if (typeof req.body?.allowAll === 'boolean') patch.allowAll = req.body.allowAll;
    if (Object.keys(patch).length === 0) {
      res.status(400).json({ error: '至少提供 allowProject 或 allowAll' });
      return;
    }
    res.json(setScopePolicy(patch));
  });

  /**
   * 逐 Agent 的工具开关（默认关闭）。
   *
   * `supported=false` 表示该通道没有 MCP 工具面（HTTP / Codex SDK），
   * 只享受首轮自动注入 —— 界面据此禁用开关，不给出假控件。
   */
  app.get('/api/kb/tool-policy', (_req, res) => {
    res.json(kbToolPolicyPayload());
  });

  app.patch('/api/kb/tool-policy', (req, res) => {
    const agentId = req.body?.agentId;
    const enabled = req.body?.enabled;
    if (typeof agentId !== 'string' || !agentId) {
      res.status(400).json({ error: 'agentId 必填' });
      return;
    }
    if (typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'enabled 必须是布尔值' });
      return;
    }
    const def = findDef(agentId);
    if (!def) {
      res.status(400).json({ error: `未知 Agent：${agentId}` });
      return;
    }
    if (enabled && !kbToolSupported(def)) {
      res.status(400).json({
        error: '该 Agent 通道不支持主动检索工具（只享受首轮自动注入）',
        code: 'kb_tool_unsupported',
      });
      return;
    }
    try {
      setKbToolEnabled(agentId, enabled);
      res.json(kbToolPolicyPayload());
    } catch (err) {
      res.status(500).json({ error: '保存工具策略失败', detail: String(err) });
    }
  });

  /**
   * 体积清理（P3）：按会话 / 按时间 / 按大小三种口径，可 dryRun 预演。
   * 阈值说明见 `store.ts` 的 `KB_MAX_CHUNKS` / `KB_MAX_DB_BYTES`。
   */
  app.post('/api/kb/prune', (req, res) => {
    const sessionIds = Array.isArray(req.body?.sessionIds)
      ? req.body.sessionIds.filter((v: unknown): v is string => typeof v === 'string')
      : undefined;
    const olderThanDays =
      typeof req.body?.olderThanDays === 'number' ? req.body.olderThanDays : undefined;
    const maxBytes = typeof req.body?.maxBytes === 'number' ? req.body.maxBytes : undefined;
    const maxChunks = typeof req.body?.maxChunks === 'number' ? req.body.maxChunks : undefined;
    try {
      res.json(
        pruneKnowledgeBase({
          sessionIds,
          olderThanDays,
          maxBytes,
          maxChunks,
          dryRun: req.body?.dryRun === true,
        })
      );
    } catch (err) {
      res.status(500).json({ error: '清理失败', detail: String(err) });
    }
  });

  // 兼容启动路径：允许外部显式触发一次初始化（默认后台回填 90 天）
  app.post('/api/kb/init', (req, res) => {
    const backfill = req.body?.backfill === false ? false : true;
    res.json(bootKnowledgeBase({ backfill }));
  });
}

function kbToolPolicyPayload(): {
  maxPerTurn: number;
  agents: Array<{ id: string; name: string; supported: boolean; enabled: boolean }>;
} {
  const enabledAgentIds = listKbToolEnabled();
  return {
    maxPerTurn: KB_TOOL_MAX_PER_TURN,
    agents: allAgentDefs().map(def => ({
      id: def.descriptor.id,
      name: def.descriptor.name,
      supported: kbToolSupported(def),
      enabled: enabledAgentIds[def.descriptor.id] === true,
    })),
  };
}
