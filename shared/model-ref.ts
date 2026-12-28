/**
 * 模型引用解码与通道归属判定（前后端共用的纯函数，零运行时依赖）。
 *
 * 背景：模型通道的写配置路各家 CLI 接受的是「完整模型引用」，格式逐家不同
 * （单一事实源在 `server/channel-writers.ts` 的 `channelModelRefOf`）：
 *   - `opc-<channelId>/<model>`（opencode / deveco / kimicli / qwen / copilot-cli / mimo-code）
 *   - `opc-<channelId>-<model>`（grok）
 *   - `custom-local:<model>`（codebuddy-code）
 *   - `m:<provider>:<model>:u`（minimax-code，provider = `opc-<channelId>`）
 * 早期版本还落过 JSON 数组 `["opc-ch-xxx","model"]`（DSH / Kimi 的 config 值原样入库）。
 * 注入类（claude / workbuddy / codex）下发裸模型名。
 *
 * 这些值是「传输给 CLI 的引用」，直接展示在消息头部 logo 后面就会是一串
 * 带通道 id 的「乱码」；而服务端判断「本轮模型是否属于某条通道」也必须把
 * 这些编码还原成裸模型名再比对。两边共用这一份解析，避免正则各写一套再次分叉。
 */

export interface ParsedModelRef {
  /** 原始输入（trim 后） */
  raw: string;
  /** 解码后的裸模型名（用于展示与「是否属于通道」比对） */
  model: string;
  /** provider 段（没有时 undefined） */
  provider?: string;
  /** 受管通道 id（形如 `ch-fae2ae557a07`）；非受管前缀 undefined */
  channelId?: string;
  /** 是否通道受管编码（含 custom-local） */
  isChannelRef: boolean;
}

const PROVIDER_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const CHANNEL_ID = /^ch-[A-Za-z0-9]+$/;

/** 受管 provider 键 → 通道 id；非 `opc-<ch-...>` 返回 undefined。 */
export function channelIdFromManagedKey(provider: string | undefined): string | undefined {
  if (!provider) return undefined;
  const m = /^opc-([A-Za-z0-9-]+)$/.exec(provider.trim());
  if (!m) return undefined;
  const id = m[1];
  return CHANNEL_ID.test(id) ? id : undefined;
}

export function parseModelRef(value: unknown): ParsedModelRef {
  if (typeof value !== 'string') {
    return { raw: '', model: '', isChannelRef: false };
  }
  const raw = value.trim();
  if (!raw) return { raw: '', model: '', isChannelRef: false };

  const build = (model: string, provider?: string): ParsedModelRef => {
    const m = model.trim();
    const p = provider?.trim();
    const channelId = channelIdFromManagedKey(p);
    return {
      raw,
      model: m || raw,
      ...(p ? { provider: p } : {}),
      ...(channelId ? { channelId } : {}),
      isChannelRef: Boolean(channelId),
    };
  };

  // ① JSON 数组 / 对象（DSH / Kimi 的 configOptions 原值）
  if (raw.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const [p, m] = parsed as unknown[];
        if (typeof p === 'string' && typeof m === 'string' && p.trim() && m.trim()) {
          return build(m, p);
        }
      }
    } catch {
      /* 不是合法 JSON 数组：继续按普通字符串处理 */
    }
  }

  // ② MiniMax Code：`m:<provider>:<model>:u`（model 自身含冒号时取中间全部）
  if (raw.startsWith('m:') && raw.endsWith(':u')) {
    const body = raw.slice(2, -2);
    const colon = body.indexOf(':');
    if (colon > 0 && colon < body.length - 1) {
      const provider = body.slice(0, colon);
      const model = body.slice(colon + 1);
      return { ...build(model, provider), isChannelRef: true };
    }
  }

  // ③ CodeBuddy Code：`custom-local:<model>`（裸 id 无法反推通道，但它是受管编码）
  if (raw.startsWith('custom-local:')) {
    const model = raw.slice('custom-local:'.length).trim();
    if (model) {
      return { raw, model, isChannelRef: true };
    }
  }

  // ④ `provider/model`（opencode / kimicli / copilot 等；provider 受管时即通道引用）
  const slash = raw.indexOf('/');
  if (slash > 0 && slash < raw.length - 1) {
    const provider = raw.slice(0, slash);
    if (PROVIDER_SEGMENT.test(provider)) {
      return build(raw.slice(slash + 1), provider);
    }
  }

  // ⑤ Grok：`opc-ch-xxx-<model>`（provider 键含连字符，斜杠解析接不到，按通道 id 边界切）
  const dashMatch = /^(opc-(ch-[A-Za-z0-9]+))-(.+)$/.exec(raw);
  if (dashMatch) {
    return build(dashMatch[3], dashMatch[1]);
  }

  return { raw, model: raw, isChannelRef: false };
}

/**
 * 这条通道是否拥有该模型值（用于「本轮模型属于通道才注入通道地址/Key」）。
 *
 * 判据：
 *   1. 裸模型名 / `custom-local:<model>`：解码后的裸名在 `channel.models` 里即算；
 *   2. 带受管 provider 前缀（`opc-<channelId>/…`、`opc-<channelId>-…`、`m:opc-<channelId>:…:u`、
 *      JSON 数组首段为受管键）：除了裸名在清单里，**还要求通道 id 与这条通道一致** ——
 *      旧会话引用的 A 通道模型不能拿 B 通道的地址去发。
 */
export function channelOwnsModel(
  channel: { id: string; models: readonly string[] },
  model: unknown
): boolean {
  const parsed = parseModelRef(model);
  if (!parsed.model || !channel.models.includes(parsed.model)) return false;
  if (parsed.channelId && parsed.channelId !== channel.id) return false;
  return true;
}

/** 从 configured 条目的 `source`（`模型通道 · <名称>`）解析通道名；非通道条目返回 undefined。 */
export function channelNameFromSource(source: string | undefined): string | undefined {
  const prefix = '模型通道 · ';
  const s = String(source ?? '').trim();
  if (!s.startsWith(prefix)) return undefined;
  const name = s.slice(prefix.length).trim();
  return name || undefined;
}
