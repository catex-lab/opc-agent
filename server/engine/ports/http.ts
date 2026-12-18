/**
 * 重做 P4：HttpPort —— 模型直连（openai / anthropic / gemini SSE）的端口。
 *
 * ## 与旧 `agents/adapters/http.ts` 的差异
 *
 * 只搬「协议翻译」：prompt 装配（记忆 → 扩展 → 回答语言，全部走 system
 * 通道，因为直连模型的 system 消息完全由我们给）、SSE 方言解析、非 SSE
 * 整段 JSON 兜底。
 *
 * 删掉的是旧 send() 里的 `setTimeout(…, DEFAULT_TIMEOUT_MS=5min)`：新引擎
 * 没有总时长，活性由 RunSupervisor 按空闲判断。`abort` 只 destroy 请求，
 * 不再装定时器。
 *
 * ## 无状态
 *
 * HTTP 没有会话句柄：open() 得到一个空壳，resumeToken() 恒为 null。
 * 历史由上游按 token 预算截好后放在 OpenContext.history 里。
 */
import http from 'node:http';
import { credentialLookupEnv } from '../../agent-credentials.js';
import https from 'node:https';
import type { AgentEvent } from '../../agents/types.js';
import type { AgentDefinition, HttpSpec } from '../../agents/definitions.js';
import {
  openaiSse,
  anthropicSse,
  geminiSse,
  extractWholeText,
  proxyUrl,
  tunneledTls,
} from '../../agents/adapters/http.js';
import { withMemoryContext } from '../../memory.js';
import { withExtensionsContext } from '../../extensions/inject.js';
import { withAnswerLanguage } from '../../answer-language.js';
import { appendFailureAdvice } from '../../agents/recovery.js';
import { chatUrlOf } from '../../../shared/providerUrl.js';
import {
  PortError,
  type AgentPort,
  type OpenContext,
  type PortCapabilities,
  type PortSession,
  type PromptBlock,
} from '../types.js';

export interface HttpPortOptions {
  /**
   * 测试接缝：替换真实 HTTP 请求。返回 true 表示请求已自行处理，
   * 通过 emit 推事件并在结束时 resolve。
   */
  requestFactory?: (args: {
    url: string;
    headers: Record<string, string>;
    payload: string;
    signal: AbortSignal;
    emit: (ev: AgentEvent) => void;
  }) => Promise<void>;
}

export class HttpPort implements AgentPort {
  readonly agentId: string;
  private readonly def: AgentDefinition;
  private readonly spec: HttpSpec;
  private readonly opts: HttpPortOptions;

  constructor(def: AgentDefinition, opts: HttpPortOptions = {}) {
    if (!def.http) throw new PortError(`Agent ${def.descriptor.id} 没有 HTTP 规格`, false);
    this.agentId = def.descriptor.id;
    this.def = def;
    this.spec = def.http;
    this.opts = opts;
  }

  capabilities(): PortCapabilities {
    return {
      loadSession: false,
      images: false,
      resources: false,
      // 直连模型没有原生系统提示，完全由我们给 —— 但仍是「追加」语义：
      // 不覆盖用户人设/记忆/扩展的拼装顺序
      appendSystemPrompt: true,
      approval: 'none',
      mcp: false,
    };
  }

  async open(ctx: OpenContext): Promise<PortSession> {
    const port = this;
    let current: http.ClientRequest | null = null;
    let closed = false;

    return {
      async *send(input: PromptBlock[], signal: AbortSignal): AsyncIterable<AgentEvent> {
        if (closed) throw new PortError('HTTP 端口已关闭', false);
        const q = new EventQueue();
        const startedAt = Date.now();
        const emit = (ev: AgentEvent): void => q.push(ev);

        const lookup = credentialLookupEnv(port.agentId);
        const keyName = port.def.authEnvs?.find(n => (lookup[n] ?? '').trim().length > 0);
        if (!keyName) {
          q.push({ type: 'error', message: '未配置 API Key' });
          q.close();
          return (yield* q);
        }
        const key = lookup[keyName]!.trim();
        const model = ctx.model ?? port.spec.defaultModel ?? '';
        const text = input
          .map(b => (b.type === 'text' ? b.text : b.type === 'image' ? '[图片已省略]' : `[资源已省略：${b.uri}]`))
          .join('\n');
        q.push({ type: 'init', sessionId: ctx.sessionId, model: model || undefined, source: 'native' });

        const systemPrompt = withAnswerLanguage(
          withExtensionsContext(withMemoryContext(ctx.systemAppend || '', ctx.memoryCwd), port.agentId),
          ctx.answerLanguage
        );
        const history = ctx.history ?? [];
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          accept: 'text/event-stream',
        };
        let body: Record<string, unknown> = {};
        if (port.spec.dialect === 'openai') {
          headers.authorization = `Bearer ${key}`;
          const messages = [
            ...history.map(h => ({ role: h.role, content: h.content })),
            { role: 'user', content: text },
          ];
          if (systemPrompt) messages.unshift({ role: 'system', content: systemPrompt });
          body = { model, messages, stream: true };
          if (port.spec.temperature !== undefined) body.temperature = port.spec.temperature;
        } else if (port.spec.dialect === 'anthropic') {
          headers['x-api-key'] = key;
          headers['anthropic-version'] = '2023-06-01';
          body = {
            model,
            max_tokens: port.spec.maxTokens ?? 8192,
            messages: [...history.map(h => ({ role: h.role, content: h.content })), { role: 'user', content: text }],
            stream: true,
          };
          if (systemPrompt) body.system = systemPrompt;
        } else {
          headers['x-goog-api-key'] = key;
          body = {
            contents: [
              ...history.map(h => ({
                role: h.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: h.content }],
              })),
              { role: 'user', parts: [{ text }] },
            ],
          };
          if (systemPrompt) body.systemInstruction = { parts: [{ text: systemPrompt }] };
        }

        const url = port.spec.baseUrl
          ? chatUrlOf(port.spec.baseUrl, port.spec.dialect, model, true)
          : port.spec.url;
        const payload = JSON.stringify(body);
        headers['content-length'] = String(Buffer.byteLength(payload));

        const handler =
          port.spec.dialect === 'openai'
            ? openaiSse
            : port.spec.dialect === 'anthropic'
              ? anthropicSse
              : geminiSse;
        let cancelled = false;
        const onAbort = (): void => {
          cancelled = true;
          current?.destroy(new Error('已取消'));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });

        void (async () => {
          try {
            if (port.opts.requestFactory) {
              await port.opts.requestFactory({ url, headers, payload, signal, emit });
            } else {
              await port.request(url, headers, payload, handler, emit, req => {
                current = req;
              });
            }
            if (!cancelled) emit({ type: 'done', durationMs: Date.now() - startedAt });
          } catch (err) {
            if (!cancelled) {
              emit({
                type: 'error',
                message: appendFailureAdvice(port.agentId, (err as Error).message || String(err)),
              });
              emit({ type: 'done', durationMs: Date.now() - startedAt });
            }
          } finally {
            current = null;
            q.close();
          }
        })();

        try {
          for await (const ev of q) yield ev;
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      },

      respondPermission(): boolean {
        return false;
      },

      async cancel(): Promise<void> {
        current?.destroy(new Error('已取消'));
      },

      resumeToken: () => null,

      async close(): Promise<void> {
        closed = true;
        current?.destroy();
      },
    };
  }

  /** 真实 HTTP 请求：不带总时长定时器，中止只 destroy 请求 */
  private async request(
    urlText: string,
    headers: Record<string, string>,
    payload: string,
    handler: (payload: unknown, emit: (ev: AgentEvent) => void) => void,
    emit: (ev: AgentEvent) => void,
    onRequest: (req: http.ClientRequest) => void
  ): Promise<void> {
    const parsed = new URL(urlText);
    const isHttps = parsed.protocol === 'https:';
    const port = Number(parsed.port) || (isHttps ? 443 : 80);
    const proxy = proxyUrl();
    const opts: https.RequestOptions = {
      hostname: parsed.hostname,
      port,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'POST',
      headers,
    };
    if (isHttps && proxy) {
      const agent = new https.Agent({ keepAlive: false });
      (agent as unknown as { createConnection: unknown }).createConnection = (
        _o: unknown,
        cb: (e: Error | null, s?: unknown) => void
      ) => {
        void tunneledTls(proxy, parsed.hostname, port, 15_000)
          .then(sock => cb(null, sock))
          .catch(err => cb(err as Error));
      };
      (opts as { agent?: unknown }).agent = agent;
    } else {
      (opts as { agent?: unknown }).agent = isHttps
        ? new https.Agent({ keepAlive: false })
        : new http.Agent({ keepAlive: false });
    }
    await new Promise<void>((resolve, reject) => {
      const transport = isHttps ? https : http;
      const req = transport.request(opts, res => {
        const code = res.statusCode ?? 0;
        res.setEncoding('utf8');
        if (code < 200 || code >= 300) {
          let buf = '';
          res.on('data', c => (buf += c));
          res.on('end', () => reject(new Error(`HTTP ${code}：${buf.slice(0, 400) || res.statusMessage}`)));
          res.on('error', reject);
          return;
        }
        if (!String(res.headers['content-type'] ?? '').includes('text/event-stream')) {
          let raw = '';
          res.on('data', c => (raw += c));
          res.on('end', () => {
            try {
              const text = extractWholeText(JSON.parse(raw), this.spec.dialect);
              if (text) emit({ type: 'text', content: text });
              resolve();
            } catch (err) {
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          });
          res.on('error', reject);
          return;
        }
        let lineBuf = '';
        const onLine = (line: string): void => {
          const s = line.trim();
          if (!s.startsWith('data:')) return;
          const data = s.slice(5).trim();
          if (!data || data === '[DONE]') return;
          try {
            handler(JSON.parse(data), emit);
          } catch {
            /* SSE 心跳/注释行，不中断整条流 */
          }
        };
        res.on('data', chunk => {
          lineBuf += chunk;
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? '';
          for (const l of lines) onLine(l);
        });
        res.on('end', () => {
          if (lineBuf.trim()) onLine(lineBuf);
          resolve();
        });
        res.on('error', reject);
      });
      onRequest(req);
      req.on('error', reject);
      req.end(payload);
    });
  }

}

/** 极简事件队列：close 之后 push 一律丢弃 */
class EventQueue implements AsyncIterable<AgentEvent> {
  private readonly items: AgentEvent[] = [];
  private waiter: (() => void) | null = null;
  private closed = false;

  push(ev: AgentEvent): void {
    if (this.closed) return;
    this.items.push(ev);
    this.wake();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.wake();
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    for (;;) {
      if (this.items.length) {
        yield this.items.shift()!;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>(resolve => {
        this.waiter = resolve;
      });
    }
  }
}
