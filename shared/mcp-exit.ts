/**
 * C6：OPC 对外 MCP 出口的纯协议层。
 *
 * 这里只做 JSON-RPC 分发与工具声明，不监听端口、不鉴权、不碰数据库：
 * 路由层负责 token 与偏好开关，委派函数由路由层注入并复用现有聊天 API。
 * 这样闸门能用注入的假出口直接断言「工具真被调用」，而真服务端断言
 * 握手 / 鉴权 / 开关 / 失败原因，两层互不冒充。
 *
 * 红线：只暴露已被用户显式打开的出口；不引入 OAuth、不开公网监听、
 * 不在这里自研 Agent 编排。
 */

export interface McpExitDelegateResult {
  text: string;
  isError?: boolean;
}

export interface McpExitContext {
  enabled: boolean;
  delegate: (name: string, args: Record<string, unknown>) => Promise<McpExitDelegateResult>;
}

export interface McpExitRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown> | null;
}

export const MCP_EXIT_TOOLS = [
  {
    name: 'delegate_task',
    description:
      '把一段任务交给 OPC 里的某个 Agent 执行。会新建一条「外部委派」会话；' +
      '不替你决定用哪个 Agent，agentId 必须由调用方明确指定。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        agentId: { type: 'string', description: 'OPC 名册里的 Agent id' },
        message: { type: 'string', description: '交给它的任务正文' },
        cwd: { type: 'string', description: '可选工作目录；必须真实存在' },
      },
      required: ['agentId', 'message'],
    },
  },
  {
    name: 'opc_thread_send',
    description: '在已有的 OPC 会话里继续发一条消息。sessionId 必须是真实存在的会话。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: 'OPC 会话 id' },
        message: { type: 'string', description: '本轮消息正文' },
      },
      required: ['sessionId', 'message'],
    },
  },
] as const;

const okReply = (id: number | string | null, result: unknown) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  result,
});

const errorReply = (id: number | string | null, code: number, message: string) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message },
});

export async function handleMcpExitRpc(
  req: McpExitRequest | null | undefined,
  ctx: McpExitContext
): Promise<Record<string, unknown> | null> {
  if (!req || typeof req !== 'object') return null;
  // 通知（无 id）不回包，与 kb MCP 的 stdio 实现同口径。
  if (req.id == null) return null;
  const id = req.id;
  const params = (req.params ?? {}) as Record<string, unknown>;

  switch (req.method) {
    case 'initialize':
      return okReply(id, {
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'opc-exit', version: '1.0.0' },
      });

    case 'ping':
      return okReply(id, {});

    case 'tools/list':
      return okReply(id, { tools: MCP_EXIT_TOOLS });

    case 'tools/call': {
      if (!ctx.enabled) {
        return errorReply(id, -32000, '外部委派出口未开启：请先在设置里打开，并确认 token 正确');
      }
      const name = typeof params.name === 'string' ? params.name : '';
      const args = params.arguments && typeof params.arguments === 'object'
        ? params.arguments as Record<string, unknown>
        : {};
      if (!MCP_EXIT_TOOLS.some(t => t.name === name)) {
        return okReply(id, {
          content: [{ type: 'text', text: `未知工具：${name || '(空)'}` }],
          isError: true,
        });
      }
      // 必填参数在这里挡住：不能让「缺 sessionId」流到委派出口再新建会话，
      // 也不能让纯协议层的闸门依赖某个具体 delegate 实现才测得出来。
      const missing: string[] = [];
      if (typeof args.message !== 'string' || !args.message.trim()) missing.push('message');
      if (name === 'delegate_task' && (typeof args.agentId !== 'string' || !args.agentId)) missing.push('agentId');
      if (name === 'opc_thread_send' && (typeof args.sessionId !== 'string' || !args.sessionId)) missing.push('sessionId');
      if (missing.length) {
        return okReply(id, {
          content: [{ type: 'text', text: `缺少必填参数：${missing.join('、')}（不会新建会话）` }],
          isError: true,
        });
      }
      try {
        const out = await ctx.delegate(name, args);
        return okReply(id, {
          content: [{ type: 'text', text: out.text }],
          ...(out.isError ? { isError: true } : {}),
        });
      } catch (error) {
        // 参数错误 / 下游失败回给模型自己纠错，协议层仍是 200（与 kb MCP 同口径）。
        const message = error instanceof Error ? error.message : String(error);
        return okReply(id, { content: [{ type: 'text', text: message }], isError: true });
      }
    }

    default:
      return errorReply(id, -32601, `不支持的方法：${String(req.method ?? '')}`);
  }
}
