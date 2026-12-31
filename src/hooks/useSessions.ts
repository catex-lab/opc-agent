import { useState, useEffect, useCallback, useRef } from 'react';
import { Session, Message, PermissionMode } from '../types';
import { api } from '../api';
import { httpErrorText } from '../lib/http-error';
import { hydrateGroupAvatars } from '../sessionFlags';
import { sessionAdditionalDirectories } from '../../shared/acp-session-admin';
import { parseQuoteColumn, parseQuotesColumn } from '../../shared/quote';
import { parseMessageAttachments } from '../../shared/messageAttachments';

const STORAGE_KEYS = {
  sessionModels: 'sessionModels',
};

/**
 * 解析 DB 里以 JSON 字符串存的群成员列表。
 * 数据可能是历史遗留的坏值（空串、非 JSON），所以整个解析过程要兜住，
 * 宁可退化成空数组也不要让会话列表整体加载失败。
 */
function parseAgentIds(raw: unknown): string[] | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const ids = parsed.filter((v): v is string => typeof v === 'string');
    return ids.length > 0 ? ids : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 把服务端消息行映射成前端 `Message`。
 * 首屏加载与向上翻页共用这一份，避免两处字段映射漂移。
 */
function mapServerMessage(m: any): Message {
  return {
    id: m.id,
    role: m.role,
    // M3：来路。老消息该列为 NULL / 'chat' → undefined，渲染层按普通提问处理。
    kind: typeof m.kind === 'string' && m.kind !== 'chat' ? m.kind : undefined,
    content: m.content,
    model: m.model,
    // 群聊里这句话是哪个 Agent 说的，前端据此渲染独立气泡
    agentId: m.author_agent_id ?? undefined,
    timestamp: new Date(m.created_at),
    toolCalls: m.tool_calls || undefined,
    // 有序块序列（E2）。新消息只有它，老消息为 undefined → 渲染层退回旧字段
    blocks: Array.isArray(m.blocks) && m.blocks.length > 0 ? m.blocks : undefined,
    // P4-4：生图消息的图片块。后端已解析成数组；这里再兜一层，
    // 只有确实是数组且非空才带上（坏值不该让整条消息渲染失败）
    images: Array.isArray(m.images) && m.images.length > 0 ? m.images : undefined,
    // P6 成本统计：库里有才带。老消息这三列是 NULL，还原成 undefined，
    // 前端据此不渲染统计行 —— 而不是显示 0 秒 / $0 冒充「这次没花钱」
    durationMs: typeof m.duration_ms === 'number' ? m.duration_ms : undefined,
    cost: typeof m.cost === 'number' ? m.cost : undefined,
    tokens: typeof m.tokens === 'number' ? m.tokens : undefined,
    // 群聊编排叙述（不落库，但夹具/内存中可能携带）
    note: m.note || undefined,
    // B8：子代理归因。老消息该列为 NULL → undefined，不画徽标
    subagentName: typeof m.subagent_name === 'string' && m.subagent_name ? m.subagent_name : undefined,
    // 真引用：结构化 QuoteRef；老消息该列为 NULL → undefined
    quote: parseQuoteColumn(m.quote) ?? undefined,
    // 多次引用（2026-12-31）：权威数组；老消息只有 quote 时归一成单元素数组
    quotes: (() => {
      const parsed = parseQuotesColumn(m.quotes);
      if (parsed && parsed.length > 0) return parsed;
      const legacy = parseQuoteColumn(m.quote);
      return legacy ? [legacy] : undefined;
    })(),
    // 结构化附件清单（2026-12-31）：老消息该列为 NULL → undefined（退回正文解析）
    attachments: parseMessageAttachments(m.attachments) ?? undefined,
  };
}

export function useSessions() {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  
  // 每个会话的模型选择缓存
  const [sessionModels, setSessionModels] = useState<Record<string, string>>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.sessionModels);
      return saved ? JSON.parse(saved) : {};
    } catch {
      return {};
    }
  });

  // 获取当前会话
  const currentSession = sessions.find(s => s.id === currentSessionId);

  /** 已尝试过从后端拉取消息的会话 id，避免重复请求（详见 loadSessionMessages） */
  const attemptedLoads = useRef<Set<string>>(new Set());

  /**
   * 消息**已经拉过一轮**的会话 id（成功、404 都算）。
   *
   * 为什么要单独一个 state：`messages.length === 0` 无法区分
   * 「这个会话真的没有消息」和「消息还在路上」。前端曾用后者判断要不要
   * 显示新建对话页 —— 于是每次打开一个已有会话，先闪一屏「场景卡片 /
   * 新建对话」，等消息到了再切成聊天记录。用户报的「打开聊天记录屏闪」
   * 就是这一下。
   *
   * 现在：拉过一轮之后才允许「空 = 新对话」这个推论成立；
   * 没拉过就渲染骨架，界面不会再换一整屏。
   */
  const [loadedSessions, setLoadedSessions] = useState<Set<string>>(() => new Set());

  const markLoaded = useCallback((sessionId: string) => {
    setLoadedSessions(prev => {
      if (prev.has(sessionId)) return prev;
      const next = new Set(prev);
      next.add(sessionId);
      return next;
    });
  }, []);

  // 从 API 加载会话列表
  const fetchSessions = useCallback(async () => {
    try {
      const res = await api.get('/api/sessions');
      const data = await res.json();
      
      if (data.sessions) {
        const loadedSessions: Session[] = data.sessions.map((s: any) => ({
          id: s.id,
          title: s.title,
          model: s.model,
          // 必须带上 agentId：会话列表头像、会话头部名称与在线状态、
          // 消息流里的 Agent 头像全靠它反查注册表。漏掉这一行会让
          // 整个 IM 身份层失效（头像退化成首字母、头部只剩标题）。
          agentId: s.agent_id ?? undefined,
          // 群聊三件套同样必须带上，否则刷新后群成员和编排模式全丢，
          // 群聊会退化成一个没有成员的普通会话。
          kind: s.kind === 'group' ? 'group' : 'direct',
          agentIds: parseAgentIds(s.agent_ids),
          orchestration: s.orchestration ?? undefined,
          // P4：工作目录与场景绑定必须一并还原，否则刷新后 cwd 丢失、
          // 场景标签消失（这正是 P4-1 要修的问题）。
          cwd: s.cwd ?? undefined,
          // A62：思考强度档位。刷新后必须还原，否则用户每次重开
          // 都得重新选一遍档位（那等于这个设置不存在）
          reasoningEffort: s.reasoning_effort ?? undefined,
          // A123：权限档位必须一并还原。漏掉这一行的后果不是「界面少个字段」，
          // 而是芯片显示的值和发出去的值来自两个地方 —— 用户选了全放行、
          // 下一轮还在弹窗问授权，而且重启后看起来还是「全放行」。
          permissionMode: s.permission_mode ?? undefined,
          // B4：额外工作目录必须一并还原。漏这一行的后果不是「界面少几行」，
          // 而是面板显示空、Agent 却还带着上一轮的额外根 —— 用户改不动也看不出来。
          // 解析走 shared 那一份（库里存的是 JSON 串，坏值退化成空数组），
          // 不在这里再写一套 try/catch —— 判据只能有一处。
          additionalDirectories: sessionAdditionalDirectories(s.extra_dirs),
          // B4：Agent 侧有没有上下文。分支入口据此可点/不可点。
          hasRemoteContext: !!s.sdk_session_id,
          // C4 期一：两项群聊偏好必须从库里还原。漏映射会让界面显示本地旧值、
          // 后端却按另一个值跑——这正是「会话级设置四步」里最容易漏的一步。
          groupWorktree: s.group_worktree === null || s.group_worktree === undefined
            ? undefined
            : !!s.group_worktree,
          autoMerge: s.auto_merge === null || s.auto_merge === undefined ? false : !!s.auto_merge,
          // R-13：.env 注入授权（默认关）。漏映射会让刷新后开关显示关、后端却仍按开跑。
          groupEnvHydrate: s.group_env_hydrate === 1,
          // 群头像：库是事实来源。空值还原成空串（= 成员拼贴兜底），
          // 漏映射会让重装后头像又变回默认，正是这次要修的现象。
          groupAvatar: s.group_avatar ?? '',
          groupAvatarImage: s.group_avatar_image ?? '',
          scenarioId: s.scenario_id ?? undefined,
          systemPrompt: s.system_prompt ?? undefined,
          // 置顶是持久状态，刷新后必须还原，否则「钉住的会话」每次重开都掉下来
          pinned: s.pinned === 1 || s.pinned === true,
          // A117：所属项目。漏掉这一行，项目视图按 project_id 分会话会
          // 一个都分不出来（全部落到「未归属」），而列表页看起来完全正常 ——
          // 是那种「只有一个页面空着」的静默失效。
          projectId: s.project_id ?? undefined,
          createdAt: new Date(s.created_at),
          messages: []
        }));
        setSessions(loadedSessions);
        // 群头像：库是事实来源，拉到会话后重建 localStorage 即时镜像。
        // 不这么做的话，重装后库里有头像、镜像却是空的，界面仍回默认。
        hydrateGroupAvatars(loadedSessions);
        // 列表重建后所有会话的 messages 都被清空，之前的「已尝试拉取」
        // 记录必须一并作废，否则消息会再也加载不出来。
        attemptedLoads.current.clear();
        setLoadedSessions(new Set());
      }
    } catch (error) {
      console.error('Failed to fetch sessions:', error);
    }
  }, []);

  // 加载单个会话的消息
  //
  // ★ 这里必须容忍 404：从通讯录发起的会话是**纯本地对象**（App.tsx 里用
  //   uuidv4() 造的），只有等首条消息发出、后端按同一个 id 落库之后才存在。
  //   在那之前切到该会话，GET 必然 404。这属于正常时序，不是错误 ——
  //   以前没判断 res.ok，于是每次发起新对话控制台都会多一条红色 404，
  //   把真正需要关注的报错淹没掉。
  const loadSessionMessages = useCallback(async (sessionId: string) => {
    // 去重：同一会话只尝试拉一次。既避免 StrictMode 下的重复请求，
    // 也防止「404 后 messages 仍为空 → effect 再次触发」的重复打点。
    if (attemptedLoads.current.has(sessionId)) return;
    attemptedLoads.current.add(sessionId);

    try {
      const res = await api.get(`/api/sessions/${sessionId}`);
      // 尚未落库（404）或其它非 2xx：静默跳过，保留本地已有的消息。
      // **但要标记为已拉取** —— 否则界面会一直停在骨架屏上等一个永远
      // 不会来的响应（404 是「确实没有」而不是「还没到」）。
      if (!res.ok) {
        markLoaded(sessionId);
        return;
      }
      const data = await res.json();

      if (data.messages) {
        const messages: Message[] = data.messages.map(mapServerMessage);

        setSessions(prev => prev.map(s => {
          if (s.id !== sessionId) return s;

          /* 服务端返回的是「已落库的历史」，不等于「用户此刻应该看到的全部」。
             本地尾部还可能挂着服务端还不知道的消息：刚发出去的提问 + 正在流的
             那条回答（`sendMessage` 的乐观气泡）。

             这里原来是**整表替换**，于是出现一条竞态：新建会话时
             `POST /api/sessions` 建完壳 → 导航 → 本函数的 GET 发出 →
             `sendMessage` 同步补上乐观气泡 → **GET 先返回**（服务端此时
             还没跑完 `/api/chat` 的落库）→ 空/旧快照把气泡整片覆盖。
             用户看到的就是「按了回车，连自己那句话都不见了，过一会儿答案
             才突然吐出来」；而且随后 SSE 是按旧 id patch 的，节点已不存在，
             只能等下一次整表刷新才显示。

             修法：以服务端快照为历史基准，只把「快照里没有、且位于本地
             最后一条已知消息之后」的尾部保留下来。真正的历史仍以服务端为准
             （删掉的消息不会赖着），在飞的那一轮不会被抹掉。 */
          const known = new Set(messages.map(m => m.id));
          let lastKnown = -1;
          for (let i = s.messages.length - 1; i >= 0; i -= 1) {
            if (known.has(s.messages[i].id)) {
              lastKnown = i;
              break;
            }
          }
          const tail = s.messages.slice(lastKnown + 1).filter(m => {
            /* 服务端自己生成 user 消息 id（不是前端那个临时 id），所以同一条
               提问会在两边各有一份。内容相同就不再重复渲染 —— 否则合并之后
               用户会看到自己连问了两遍。 */
            if (m.role !== 'user') return true;
            return !messages.some(sm => sm.role === 'user' && sm.content === m.content);
          });

          return {
            ...s,
            messages: tail.length ? [...messages, ...tail] : messages,
            // 分页：这一页是最新一页，hasMore 决定还能不能往上翻
            hasMoreMessages: data.hasMore === true,
            messageCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
            // A100：后端算好的「上一轮没有产出回复」。只在拿到响应时更新，
            // 不做本地推断 —— 前端看不到别的标签页是否正在跑这一轮。
            dangling: data.dangling ?? null,
            cwdIsGit: typeof data.cwdIsGit === 'boolean' ? data.cwdIsGit : s.cwdIsGit,
          };
        }));
        markLoaded(sessionId);
      } else {
        markLoaded(sessionId);
      }
    } catch (error) {
      // 只有网络层失败才值得报错；同时撤销去重标记，允许后续重试
      attemptedLoads.current.delete(sessionId);
      console.error('Failed to load session messages:', error);
    }
  }, [markLoaded]);

  /**
   * 消息分页：向上翻页（加载更早的一页）。
   *
   * 游标是当前已加载最旧一条消息的 id；服务端按 (created_at, rowid) 严格更早
   * 取一页并按正序返回。这里只做「去重后 prepend + 更新游标」，不动当前滚动
   * 位置（滚动补偿在 ChatPage 里按 scrollHeight 差值做）。
   */
  const loadingOlderRef = useRef<Set<string>>(new Set());
  const sessionsForOlderRef = useRef<Session[]>(sessions);
  sessionsForOlderRef.current = sessions;

  const loadOlderMessages = useCallback(async (sessionId: string): Promise<boolean> => {
    if (loadingOlderRef.current.has(sessionId)) return false;
    const session = sessionsForOlderRef.current.find(s => s.id === sessionId);
    const cursor = session?.messageCursor;
    if (!session || !session.hasMoreMessages || !cursor) return false;
    loadingOlderRef.current.add(sessionId);
    try {
      const res = await api.get(
        `/api/sessions/${sessionId}?before=${encodeURIComponent(cursor)}`
      );
      if (!res.ok) return false;
      const data = await res.json();
      if (!Array.isArray(data.messages)) return false;
      const older: Message[] = data.messages.map(mapServerMessage);
      setSessions(prev =>
        prev.map(s => {
          if (s.id !== sessionId) return s;
          const existing = new Set(s.messages.map(m => m.id));
          const fresh = older.filter(m => !existing.has(m.id));
          return {
            ...s,
            messages: fresh.length ? [...fresh, ...s.messages] : s.messages,
            hasMoreMessages: data.hasMore === true && typeof data.nextCursor === 'string',
            messageCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
          };
        })
      );
      return true;
    } catch (error) {
      console.error('Failed to load older messages:', error);
      return false;
    } finally {
      loadingOlderRef.current.delete(sessionId);
    }
  }, []);

  /**
   * C4 补口（2026-11-30）：写操作后强制重拉当前会话消息。
   *
   * `loadSessionMessages` 按 `attemptedLoads` 去重 —— 每个会话默认只拉一次，
   * 这对「切会话」是对的，但对「会话内容在服务端刚刚被改写」是错的：
   * 打完检查点后 checkpoint 块已经落库，界面必须重拉才能看到卡片。
   * 做法：先撤销去重标记，再走标准加载路径（映射逻辑不复制，免得两处漂移）。
   */
  const reloadSessionMessages = useCallback(async (sessionId: string) => {
    attemptedLoads.current.delete(sessionId);
    await loadSessionMessages(sessionId);
  }, [loadSessionMessages]);

  // 删除会话
  //
  // B1：返回 `trashId` —— 后端删除时留了一份快照进回收站，前端据此给出
  // 「撤销」。不是可选项：没有这个 id 就撤不回来，回收站等于对用户不可见。
  const deleteSession = useCallback(async (sessionId: string): Promise<{ navigateTo: string | null; trashId: string | null }> => {
    try {
      const res = await api.delete(`/api/sessions/${sessionId}`);
      // api.delete 返回的是 Response（不是解析后的 JSON）——必须自己读 body，
      // 否则 trashId 永远是 undefined，撤销入口静默失效。
      const body = res.ok
        ? ((await res.json().catch(() => null)) as { trashId?: unknown } | null)
        : null;
      const trashId = typeof body?.trashId === 'string' ? body.trashId : null;

      let navigateTo: string | null = null;

      setSessions(prev => {
        const filtered = prev.filter(s => s.id !== sessionId);
        return filtered;
      });

      // 返回需要导航到的位置
      const remaining = sessions.filter(s => s.id !== sessionId);
      if (currentSessionId === sessionId) {
        if (remaining.length > 0) {
          navigateTo = `/chat/${remaining[0].id}`;
          setCurrentSessionId(remaining[0].id);
        } else {
          navigateTo = '/';
          setCurrentSessionId(null);
        }
      }

      return { navigateTo, trashId };
    } catch (error) {
      console.error('Failed to delete session:', error);
      return { navigateTo: null, trashId: null };
    }
  }, [sessions, currentSessionId]);

  /**
   * 清空聊天记录，**保留会话**（P7 群设置「删除聊天记录」）。
   *
   * 与 deleteSession 的分工见 server 的 DELETE /api/sessions/:id/messages 注释。
   * 本地只把内存里的 messages 清空，不重新拉取 —— 后端已经删干净了，
   * 再拉一次只会得到同样的空数组，白费一次往返。
   *
   * **不要**顺手 `attemptedLoads.current.delete(sessionId)`（这里踩过）：
   * 「加载消息」的 effect 依赖 `sessions`，而清空本身就改了 `sessions`，
   * 于是 effect 会立刻再跑一遍；此时 `messages.length === 0` 正好满足它的
   * 触发条件，标记一被收回就会**马上重新 GET** 一次。后端真删干净时它只是
   * 白跑一趟，但只要消息还能被取回来（离线缓存 / 接口还没提交 / 验证夹具），
   * 用户就会看到「确认删除 → 消息全回来了」。
   * 保留标记 = 清空后界面就停在新对话态，这是用户点「删除」时预期的结果。
   */
  const clearSessionMessages = useCallback(
    async (sessionId: string): Promise<number> => {
      try {
        const res = await api.delete(`/api/sessions/${sessionId}/messages`);
        if (!res.ok) throw new Error(httpErrorText(res.status));
        const data = await res.json();
        const deleted: number = typeof data.deleted === 'number' ? data.deleted : 0;
        setSessions(prev =>
          prev.map(s => (s.id === sessionId ? { ...s, messages: [] } : s))
        );
        // 清空是**已拉取**状态下的空，不是「还在路上」——
        // 不标记的话界面会退回骨架屏，等一个不会来的加载
        markLoaded(sessionId);
        return deleted;
      } catch (error) {
        console.error('Failed to clear session messages:', error);
        return -1;
      }
    },
    [markLoaded]
  );

  // 保存每个会话的模型选择到 localStorage
  const updateSessionModel = useCallback((sessionId: string, modelId: string) => {
    setSessionModels(prev => {
      const updated = { ...prev, [sessionId]: modelId };
      localStorage.setItem(STORAGE_KEYS.sessionModels, JSON.stringify(updated));
      return updated;
    });
    setSessions(prev => prev.map(s => 
      s.id === sessionId ? { ...s, model: modelId } : s
    ));
  }, []);

  // 添加新会话
  const addSession = useCallback((session: Session) => {
    setSessions(prev => [session, ...prev]);
    setCurrentSessionId(session.id);
  }, []);

  // 更新会话
  const updateSession = useCallback((sessionId: string, updates: Partial<Session>) => {
    setSessions(prev => prev.map(s => 
      s.id === sessionId ? { ...s, ...updates } : s
    ));
  }, []);

  // 更新会话消息
  const updateSessionMessages = useCallback((sessionId: string, updater: (messages: Message[]) => Message[]) => {
    setSessions(prev => prev.map(s => 
      s.id === sessionId ? { ...s, messages: updater(s.messages) } : s
    ));
  }, []);

  /**
   * 置顶 / 取消置顶（消息列表右键菜单）。
   *
   * 乐观更新：先改本地让列表立刻重排，再落库。置顶是个「点了就该立刻看到」
   * 的动作，等一个来回的网络再重排会明显发木。
   *
   * 失败时回滚，但 **404 不算失败** —— 从通讯录发起、还没发首条消息的会话
   * 是纯本地对象，后端根本没有这条记录，此时 PATCH 必然 404。
   * 本地置顶状态先留着，等首条消息落库后由后续 PATCH 补上。
   */
  const setSessionPinned = useCallback(
    async (sessionId: string, pinned: boolean) => {
      const prev = sessions.find(s => s.id === sessionId)?.pinned ?? false;
      setSessions(p => p.map(s => (s.id === sessionId ? { ...s, pinned } : s)));

      try {
        const res = await api.patch(`/api/sessions/${sessionId}`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pinned }),
        });
        if (!res.ok && res.status !== 404) throw new Error(httpErrorText(res.status));
      } catch (error) {
        console.warn('[Sessions] 置顶落库失败，已回滚:', error);
        setSessions(p => p.map(s => (s.id === sessionId ? { ...s, pinned: prev } : s)));
      }
    },
    [sessions]
  );

  /**
   * A62：改会话的思考强度档位（输入框里那颗下拉）。
   *
   * 与 setSessionPinned 同构：先本地改（界面立刻响应），再 PATCH 落库，
   * 失败回滚。**不静默失败** —— 用户改了档位、下一轮却没生效，
   * 比报错更难查。
   *
   * `value` 传 `''` 表示「回到 CLI 自己的默认」，后端把它存成 NULL。
   * 本地空壳会话（isLocal，还没落库）不发请求：值留在内存里，
   * 首条消息发出时由 /api/chat 一次性带过去。
   */
  const setSessionReasoningEffort = useCallback(
    async (sessionId: string, value: string) => {
      const prev = sessions.find(s => s.id === sessionId)?.reasoningEffort ?? undefined;
      setSessions(p => p.map(s => (s.id === sessionId ? { ...s, reasoningEffort: value } : s)));

      const target = sessions.find(s => s.id === sessionId);
      if (target?.isLocal) return;

      try {
        const res = await api.patch(`/api/sessions/${sessionId}`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reasoningEffort: value || null }),
        });
        if (!res.ok && res.status !== 404) throw new Error(httpErrorText(res.status));
      } catch (error) {
        console.warn('[Sessions] 思考强度落库失败，已回滚:', error);
        setSessions(p => p.map(s => (s.id === sessionId ? { ...s, reasoningEffort: prev } : s)));
      }
    },
    [sessions]
  );

  /**
   * A123：改会话的权限模式（输入框里那颗权限芯片）。
   *
   * 与 setSessionReasoningEffort 完全同构：先本地改（芯片立刻响应），再 PATCH 落库，
   * 失败回滚并出声。这一档以前**根本没有这条链** —— 芯片写的是 App 里一个全局
   * useState，发消息读的是 session 对象，于是「选了全放行、下一轮还是弹窗问授权」，
   * 而且芯片上看不出错（它显示的确实是自己刚设的值）。
   *
   * 后端对非法值回 400（不静默纠正成 default），所以这里必须处理失败回滚：
   * 不回滚的话芯片会停在一个适配器从来没收到的值上。
   *
   * 本地空壳会话（isLocal）不发请求：值留在内存里，首条消息由 /api/chat 带过去。
   */
  const setSessionPermissionMode = useCallback(
    async (sessionId: string, value: PermissionMode) => {
      const prev = sessions.find(s => s.id === sessionId)?.permissionMode;
      setSessions(p => p.map(s => (s.id === sessionId ? { ...s, permissionMode: value } : s)));

      const target = sessions.find(s => s.id === sessionId);
      if (target?.isLocal) return;

      try {
        const res = await api.patch(`/api/sessions/${sessionId}`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ permissionMode: value }),
        });
        if (!res.ok) throw new Error(httpErrorText(res.status));
      } catch (error) {
        console.warn('[Sessions] 权限模式落库失败，已回滚:', error);
        setSessions(p =>
          p.map(s => (s.id === sessionId ? { ...s, permissionMode: prev } : s))
        );
      }
    },
    [sessions]
  );

  /**
   * A63：改会话的工作目录（会话栏头的工作区徽标）。
   *
   * 与 setSessionReasoningEffort 同构：先本地改（界面立刻响应），再 PATCH
   * 落库，失败回滚。**不静默失败** —— 用户换了目录、下一轮却还在老地方
   * 干活，比报错更难查。
   *
   * 与档位的两点差别：
   *   1. `value` 传 `''` 表示清空（回到后端进程目录），后端存 null；
   *   2. 后端对非空值做**目录存在性校验**，400 时同样回滚 —— 坏值不进库，
   *      也不等发消息时才 spawn ENOENT。
   *
   * 本地空壳会话（isLocal，还没落库）不发请求：值留在内存里，首条消息
   * 发出时由 /api/chat 一次性带过去。
   */
  const setSessionCwd = useCallback(
    async (sessionId: string, value: string) => {
      const target = sessions.find(s => s.id === sessionId);
      const prev = target?.cwd;
      const prevCwdIsGit = target?.cwdIsGit;
      setSessions(p =>
        p.map(s =>
          s.id === sessionId
            ? { ...s, cwd: value || undefined, cwdIsGit: value ? undefined : false }
            : s
        )
      );

      if (target?.isLocal) return;

      try {
        const res = await api.patch(`/api/sessions/${sessionId}`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cwd: value || null }),
        });
        if (!res.ok && res.status !== 404) {
          // 400 = 目录不存在（后端校验）。错误信息原样带给调用方，
          // 由 UI 决定怎么呈现 —— 这里只负责回滚到原值。
          const detail = await res.json().catch(() => null);
          throw new Error(detail?.error || `HTTP ${res.status}`);
        }
        const detail = (await res.json().catch(() => null)) as { cwdIsGit?: unknown } | null;
        if (typeof detail?.cwdIsGit === 'boolean') {
          setSessions(p =>
            p.map(s => (s.id === sessionId ? { ...s, cwdIsGit: detail.cwdIsGit as boolean } : s))
          );
        }
      } catch (error) {
        console.warn('[Sessions] 工作目录落库失败，已回滚:', error);
        setSessions(p =>
          p.map(s => (s.id === sessionId ? { ...s, cwd: prev, cwdIsGit: prevCwdIsGit } : s))
        );
      }
    },
    [sessions]
  );

  /**
   * B4：改额外工作目录。
   *
   * 与 `setSessionCwd` 同构（先本地改、再 PATCH、失败回滚），但**把错误返回给
   * 调用方** —— cwd 那次只打 console.warn 是因为改目录的入口在头部徽标里，
   * 没有地方显示错误；额外目录改在能力面板里，面板有错误行，静默回滚会让
   * 用户看到「点添加、列表没变、也没有任何解释」。
   *
   * `isLocal` 的会话不发请求：值留在内存里，首条消息落库时由后端按会话行
   * 读取（与 cwd 同一套时序）。
   */
  const setSessionAdditionalDirectories = useCallback(
    async (sessionId: string, dirs: string[]): Promise<{ ok: boolean; error?: string }> => {
      const target = sessions.find(s => s.id === sessionId);
      const prev = target?.additionalDirectories;
      setSessions(p => p.map(s => (s.id === sessionId ? { ...s, additionalDirectories: dirs } : s)));
      if (target?.isLocal) return { ok: true };

      try {
        const res = await api.patch(`/api/sessions/${sessionId}`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ extraDirs: dirs }),
        });
        if (!res.ok && res.status !== 404) {
          const detail = await res.json().catch(() => null);
          throw new Error(detail?.error || httpErrorText(res.status));
        }
        return { ok: true };
      } catch (error: any) {
        setSessions(p => p.map(s => (s.id === sessionId ? { ...s, additionalDirectories: prev } : s)));
        return { ok: false, error: error?.message || '保存额外工作目录失败' };
      }
    },
    [sessions]
  );

  // 当切换会话时，加载该会话的消息
  useEffect(() => {
    if (currentSessionId) {
      const session = sessions.find(s => s.id === currentSessionId);
      // isLocal 的会话还没落库，后端查不到，不发请求（否则控制台会留下 404）
      if (session && !session.isLocal && session.messages.length === 0) {
        loadSessionMessages(currentSessionId);
      }
    }
  }, [currentSessionId, sessions, loadSessionMessages]);

  /**
   * 这个会话的消息是否已经拉过一轮。
   *
   * 未落库的本地空壳会话（isLocal）永远是「已就绪」—— 它本来就没有消息，
   * 后端也查不到，不该让界面等一个不存在的请求。
   *
   * 2026-12-14：内部判据改读「此刻值」镜像，函数身份**恒定**。
   *
   * 为什么必须身份恒定：`useChat` 里「接回还在跑的 run」那个 effect 把
   * `isMessagesLoaded` 放进了依赖数组。它原来是
   * `useCallback(..., [sessions, loadedSessions])` —— 每来一条消息、每标一次
   * loaded 都换一个新身份，于是那个 effect 跟着重跑；而 effect 体自己又会
   * `setSessions`（经 reloadSessionMessages）⇒ **effect 改自己的依赖** ⇒
   * 自持循环。打包态实测 68 req/s、堆 +2MB/s，最终渲染进程被撑死。
   *
   * 判据只读「此刻」的值，不需要参与依赖比较：渲染期同步镜像，
   * 对外暴露的函数身份永远是同一个。
   */
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const loadedSessionsRef = useRef(loadedSessions);
  loadedSessionsRef.current = loadedSessions;

  const isMessagesLoaded = useCallback(
    (sessionId: string | null | undefined): boolean => {
      if (!sessionId) return false;
      const session = sessionsRef.current.find(s => s.id === sessionId);
      if (session?.isLocal) return true;
      return loadedSessionsRef.current.has(sessionId);
    },
    []
  );

  return {
    sessions,
    setSessions,
    currentSessionId,
    setCurrentSessionId,
    currentSession,
    sessionModels,
    fetchSessions,
    loadSessionMessages,
    loadOlderMessages,
    reloadSessionMessages,
    isMessagesLoaded,
    deleteSession,
    updateSessionModel,
    addSession,
    updateSession,
    updateSessionMessages,
    setSessionPinned,
    setSessionReasoningEffort,
    setSessionPermissionMode,
    setSessionCwd,
    setSessionAdditionalDirectories,
    clearSessionMessages,
  };
}
