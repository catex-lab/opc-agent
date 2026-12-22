/**
 * 「模型通道」与「工具 Key」的 REST 路由。
 *
 * 所有响应只回**掩码视图**（`listModelChannels` / `createChannel` 等返回的
 * `maskedKey`），明文 Key 永不出现在响应、日志或错误信息里。
 *
 * 端点：
 *   GET    /api/model-channels               列表（通道 + 工具 Key + 存储状态）
 *   POST   /api/model-channels               新建通道
 *   PUT    /api/model-channels/:id           编辑通道（apiKey 留空 = 保持原 Key）
 *   DELETE /api/model-channels/:id           删除通道
 *   POST   /api/model-channels/test          测试连接（逐个协议探 /models）
 *   POST   /api/model-channels/models        拉取模型清单（表单的模型下拉）
 *   POST   /api/model-channels/tool-keys     新建工具 Key
 *   PUT    /api/model-channels/tool-keys/:id 编辑工具 Key
 *   DELETE /api/model-channels/tool-keys/:id 删除工具 Key
 */

import type { Express } from 'express';
import {
  createChannel,
  createToolKey,
  deleteChannel,
  deleteToolKey,
  listModelChannels,
  rawChannelKeyOf,
  updateChannel,
  updateToolKey,
} from '../model-channels.js';
import { invalidateAllModelCaches } from '../model-cache.js';
import { modelsUrlOf, normalizeBaseUrl } from '../../shared/providerUrl.js';
import {
  CHANNEL_PROTOCOLS,
  isChannelProtocol,
  protocolLabel,
  type ChannelProtocol,
} from '../../shared/model-channel.js';

interface ProtocolProbe {
  protocol: ChannelProtocol;
  ok: boolean;
  status?: number;
  models: string[];
  error?: string;
}

const PROBE_TIMEOUT_MS = 15_000;

function extractModelIds(parsed: unknown): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (s && !out.includes(s)) out.push(s);
  };
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? ((parsed as Record<string, unknown>).data ?? (parsed as Record<string, unknown>).models)
      : null;
  if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item === 'string') push(item);
      else if (item && typeof item === 'object') {
        const o = item as Record<string, unknown>;
        push(o.id ?? o.name ?? o.model);
      }
    }
  }
  return out.slice(0, 200);
}

async function probeProtocol(
  baseUrl: string,
  protocol: ChannelProtocol,
  apiKey: string
): Promise<ProtocolProbe> {
  const url = modelsUrlOf(baseUrl);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (protocol === 'anthropic') {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* 非 JSON 响应：只看状态码 */
    }
    if (!res.ok) {
      return { protocol, ok: false, status: res.status, models: [], error: `HTTP ${res.status}` };
    }
    return { protocol, ok: true, status: res.status, models: extractModelIds(parsed) };
  } catch (err) {
    const name = (err as Error)?.name;
    return {
      protocol,
      ok: false,
      models: [],
      error: name === 'AbortError' ? `请求超时（${PROBE_TIMEOUT_MS / 1000}s）` : (err as Error)?.message || '请求失败',
    };
  } finally {
    clearTimeout(timer);
  }
}

interface ProbeInput {
  baseUrl: string;
  protocols: ChannelProtocol[];
  apiKey: string;
}

/** 从请求体 + 已存通道（编辑态留空 Key 时）解析出探测参数。 */
function resolveProbeInput(
  body: Record<string, unknown>,
  stored: { baseUrl: string; protocols: ChannelProtocol[]; apiKey: string } | null
): { ok: true; value: ProbeInput } | { ok: false; error: string } {
  const baseUrl = normalizeBaseUrl(String(body.baseUrl ?? stored?.baseUrl ?? ''));
  if (!baseUrl) return { ok: false, error: '缺少接口地址 base_url' };
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { ok: false, error: '接口地址只支持 http / https' };
    }
  } catch {
    return { ok: false, error: '接口地址不是合法 URL' };
  }
  const rawProtocols = Array.isArray(body.protocols) ? body.protocols : stored?.protocols ?? [];
  const protocols = CHANNEL_PROTOCOLS.filter(p => rawProtocols.includes(p));
  if (protocols.length === 0) return { ok: false, error: '协议至少选一个' };
  if (protocols.some(p => !isChannelProtocol(p))) return { ok: false, error: '协议取值不合法' };
  const apiKey = String(body.apiKey ?? '').trim() || stored?.apiKey || '';
  if (!apiKey) return { ok: false, error: '缺少 API Key' };
  return { ok: true, value: { baseUrl, protocols, apiKey } };
}

export function registerModelChannelRoutes(app: Express): void {
  app.get('/api/model-channels', (_req, res) => {
    try {
      res.json(listModelChannels());
    } catch (error: any) {
      console.error('[ModelChannels] list error:', error?.message || error);
      res.status(500).json({ error: error?.message || '读取模型通道失败' });
    }
  });

  app.post('/api/model-channels', (req, res) => {
    try {
      const channel = createChannel(req.body);
      invalidateAllModelCaches(`modelChannel(${channel.id})`);
      res.json({ channel });
    } catch (error: any) {
      console.error('[ModelChannels] create error:', error?.message || error);
      res.status(400).json({ error: error?.message || '保存模型通道失败' });
    }
  });

  app.put('/api/model-channels/:id', (req, res) => {
    try {
      const channel = updateChannel(req.params.id, req.body);
      if (!channel) return res.status(404).json({ error: '通道不存在' });
      invalidateAllModelCaches(`modelChannel(${channel.id})`);
      res.json({ channel });
    } catch (error: any) {
      console.error('[ModelChannels] update error:', error?.message || error);
      res.status(400).json({ error: error?.message || '更新模型通道失败' });
    }
  });

  app.delete('/api/model-channels/:id', (req, res) => {
    try {
      const removed = deleteChannel(req.params.id);
      if (!removed) return res.status(404).json({ error: '通道不存在' });
      invalidateAllModelCaches(`modelChannel(${req.params.id})`);
      res.json({ ok: true });
    } catch (error: any) {
      console.error('[ModelChannels] delete error:', error?.message || error);
      res.status(500).json({ error: error?.message || '删除模型通道失败' });
    }
  });

  app.post('/api/model-channels/test', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const id = typeof body.id === 'string' ? body.id : '';
      const stored = id
        ? listModelChannels().channels.find(c => c.id === id) ?? null
        : null;
      const rawStored = stored
        ? {
            baseUrl: stored.baseUrl,
            protocols: stored.protocols,
            apiKey: '',
          }
        : null;
      // 编辑态留空 Key：从存储里取回原 Key（只在本进程内使用，不回传）
      const storedKey = id ? rawChannelKeyOf(id) : '';
      const input = resolveProbeInput(body, rawStored ? { ...rawStored, apiKey: storedKey } : null);
      if (!input.ok) return res.status(400).json({ error: input.error });
      const results: ProtocolProbe[] = [];
      for (const protocol of input.value.protocols) {
        results.push(await probeProtocol(input.value.baseUrl, protocol, input.value.apiKey));
      }
      const models = Array.from(new Set(results.flatMap(r => r.models)));
      res.json({
        ok: results.some(r => r.ok),
        baseUrl: input.value.baseUrl,
        modelsUrl: modelsUrlOf(input.value.baseUrl),
        results,
        models,
      });
    } catch (error: any) {
      console.error('[ModelChannels] test error:', error?.message || error);
      res.status(500).json({ error: error?.message || '测试连接失败' });
    }
  });

  app.post('/api/model-channels/models', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const id = typeof body.id === 'string' ? body.id : '';
      const stored = id ? listModelChannels().channels.find(c => c.id === id) ?? null : null;
      const storedKey = id ? rawChannelKeyOf(id) : '';
      const input = resolveProbeInput(
        body,
        stored ? { baseUrl: stored.baseUrl, protocols: stored.protocols, apiKey: storedKey } : null
      );
      if (!input.ok) return res.status(400).json({ error: input.error });
      const results: ProtocolProbe[] = [];
      for (const protocol of input.value.protocols) {
        const probe = await probeProtocol(input.value.baseUrl, protocol, input.value.apiKey);
        results.push(probe);
        // 拉清单：第一个成功的协议就够（各协议 /models 形状一致）
        if (probe.ok) break;
      }
      const hit = results.find(r => r.ok);
      const failed = results.filter(r => !r.ok).map(r => `${protocolLabel(r.protocol)}：${r.error ?? '失败'}`);
      res.json({
        models: hit?.models ?? [],
        ...(hit ? {} : { error: failed.join('；') || '拉取模型清单失败' }),
      });
    } catch (error: any) {
      console.error('[ModelChannels] models error:', error?.message || error);
      res.status(500).json({ error: error?.message || '拉取模型清单失败' });
    }
  });

  app.post('/api/model-channels/tool-keys', (req, res) => {
    try {
      const toolKey = createToolKey(req.body);
      invalidateAllModelCaches(`toolKey(${toolKey.id})`);
      res.json({ toolKey });
    } catch (error: any) {
      console.error('[ModelChannels] create tool key error:', error?.message || error);
      res.status(400).json({ error: error?.message || '保存工具 Key 失败' });
    }
  });

  app.put('/api/model-channels/tool-keys/:id', (req, res) => {
    try {
      const toolKey = updateToolKey(req.params.id, req.body);
      if (!toolKey) return res.status(404).json({ error: '工具 Key 不存在' });
      invalidateAllModelCaches(`toolKey(${toolKey.id})`);
      res.json({ toolKey });
    } catch (error: any) {
      console.error('[ModelChannels] update tool key error:', error?.message || error);
      res.status(400).json({ error: error?.message || '更新工具 Key 失败' });
    }
  });

  app.delete('/api/model-channels/tool-keys/:id', (req, res) => {
    try {
      const removed = deleteToolKey(req.params.id);
      if (!removed) return res.status(404).json({ error: '工具 Key 不存在' });
      invalidateAllModelCaches(`toolKey(${req.params.id})`);
      res.json({ ok: true });
    } catch (error: any) {
      console.error('[ModelChannels] delete tool key error:', error?.message || error);
      res.status(500).json({ error: error?.message || '删除工具 Key 失败' });
    }
  });
}
