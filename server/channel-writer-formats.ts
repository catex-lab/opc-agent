/**
 * 写配置文件的纯文本原语：标记段、受管键、JSONC 解析、备份/还原判定。
 *
 * 为什么单独一个无 IO 模块：写配置是「结果错了但全程不报错」的高发区 ——
 * 标记段没闭合、JSONC 尾逗号没处理、TOML 顶层键插错位置、删除时误删用户
 * 自己的 provider。把这些做成可离线断言的纯函数，闸门能逐条钉住。
 *
 * 策略（按格式）：
 *   · TOML：行注释标记段 `# >>> OPC MODEL CHANNEL <id> BEGIN` ... `END`，
 *     段内是独立的 `[table]` 定义；删除时正则精确摘除整段。
 *   · YAML / JSON / JSONC：**受管键 + 元数据**——解析后只增改以
 *     `opc-<id>` 命名的独有键，并在 `__opcChannels[id]` 记录归属；删除时
 *     只删这些键，其余内容原样保留。写前整文件备份，未被用户改动时删除
 *     可直接整文件还原备份（一字节不动）。
 */

/** OPC 标记段头尾（TOML / YAML 注释行），含 channelId 精确定位 */
export function beginMark(channelId: string): string {
  return `# >>> OPC MODEL CHANNEL ${channelId} BEGIN`;
}
export function endMark(channelId: string): string {
  return `# <<< OPC MODEL CHANNEL ${channelId} END`;
}

/** 受管键名：通道 id 唯一，不碰用户自己的 provider / model */
export function managedKey(channelId: string): string {
  return `opc-${channelId}`;
}

/** 记录受管键归属的元数据键（JSON / YAML 顶层） */
export const META_KEY = '__opcChannels';

const MARK_RE = (id: string) =>
  new RegExp(`^[ \\t]*# >>> OPC MODEL CHANNEL ${escapeRe(id)} BEGIN[ \\t]*\\r?\\n[\\s\\S]*?^[ \\t]*# <<< OPC MODEL CHANNEL ${escapeRe(id)} END[ \\t]*\\r?\\n?`, 'gm');

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 摘除某个通道的标记段（段外一字节不动）。 */
export function stripMarkedSection(text: string, channelId: string): string {
  return text.replace(MARK_RE(channelId), '');
}

/** 摘除全部 OPC 标记段（用于判断文件里是否还有受管内容）。 */
export function hasMarkedSection(text: string, channelId?: string): boolean {
  return channelId
    ? MARK_RE(channelId).test(text)
    : /# >>> OPC MODEL CHANNEL [A-Za-z0-9_-]+ BEGIN/.test(text);
}

export type MarkPlacement = 'start' | 'end';

/**
 * TOML 顶层键区（第一个 `[table]` / `[[array]]` 表头之前）的结束偏移。
 * 顶层键只能出现在任何表头之前；若把带表头的块拼到文件最前面，原文件的顶层键
 * 会被解析成该表的子键（Codex 2026-12-28 实锤：用户 model / notify 被吞）。
 */
function tomlPreambleEnd(text: string): number {
  const re = /[^\n]*(?:\n|$)/g;
  let end = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) && m[0] !== '') {
    const trimmed = m[0].trim();
    if (trimmed.startsWith('[')) break;
    end = m.index + m[0].length;
  }
  return end;
}

/**
 * 在 TOML 文件里插入/替换某通道的标记段。
 * `start`：插在**原文件顶层键区之后、第一个表头之前**（没有表头就追加到末尾）——
 *   块里若带顶层键，它们仍留在顶层；块里若带表头，也不会吞掉用户原有顶层键。
 *   注意：调用方不得写出与用户原有顶层键同名的键（TOML 重复键会解析失败）。
 * `end`：追加到文件末尾，用于纯表定义（Codex / Kimi / Grok）。
 * 幂等：同 id 段已存在时先摘除再插入。
 */
export function upsertMarkedSection(
  original: string,
  channelId: string,
  body: string,
  placement: MarkPlacement = 'end'
): string {
  const base = stripMarkedSection(original, channelId);
  const cleanBody = body.replace(/\r?\n$/, '');
  const block = `${beginMark(channelId)}\n${cleanBody}\n${endMark(channelId)}\n`;
  const eol = base.includes('\r\n') ? '\r\n' : '\n';
  const normalizedBlock = eol === '\r\n' ? block.replace(/\n/g, '\r\n') : block;
  if (placement === 'start') {
    const at = tomlPreambleEnd(base);
    const head = base.slice(0, at);
    const tail = base.slice(at);
    const sep = head && !head.endsWith('\n') ? eol : '';
    return head + sep + normalizedBlock + tail;
  }
  const trimmed = base.replace(/\s*$/, '');
  return trimmed ? `${trimmed}${eol}${eol}${normalizedBlock}` : normalizedBlock;
}

/**
 * 剥离 JSONC 注释与尾逗号，得到可 `JSON.parse` 的纯 JSON。
 * 只处理字符串字面量之外的 `//` 与 `/* * /`，不误伤 URL 里的 `//`。
 */
export function stripJsonc(text: string): string {
  let out = '';
  let inStr = false;
  let quote = '';
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (lineComment) {
      if (ch === '\n' || ch === '\r') {
        lineComment = false;
        out += ch;
      }
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false;
        i++;
      } else if (ch === '\n' || ch === '\r') {
        out += ch;
      }
      continue;
    }
    if (inStr) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      lineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockComment = true;
      i++;
      continue;
    }
    out += ch;
  }
  // 去掉 `,}` / `,]` 尾逗号
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/** 解析 JSON / JSONC，返回普通对象；空文件当空对象。 */
export function parseJsonConfig(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  const parsed = JSON.parse(stripJsonc(trimmed));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('配置文件根节点必须是对象');
  }
  return parsed as Record<string, unknown>;
}

export type OpcMeta = Record<string, { refEnvName: string; file: string; updatedAt: number }>;

/** 读取 `__opcChannels` 元数据（不存在返回空对象）。 */
export function readOpcMeta(obj: Record<string, unknown>): OpcMeta {
  const raw = obj[META_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as OpcMeta;
}

/** 在对象上写回 `__opcChannels[id]`，无条目时删除该元数据键。 */
export function writeOpcMeta(
  obj: Record<string, unknown>,
  channelId: string,
  entry: OpcMeta[string] | null
): void {
  const meta: OpcMeta = { ...readOpcMeta(obj) };
  if (entry) meta[channelId] = entry;
  else delete meta[channelId];
  if (Object.keys(meta).length > 0) obj[META_KEY] = meta;
  else delete obj[META_KEY];
}

/** 从 JSON/JSONC 对象里精确摘除某通道的受管键与元数据。 */
export function stripManagedFromJson(obj: Record<string, unknown>, channelId: string): void {
  const key = managedKey(channelId);
  delete obj[key];
  for (const container of ['provider', 'providers', 'customModelsConfig']) {
    const node = obj[container];
    if (node && typeof node === 'object' && !Array.isArray(node)) {
      const rec = node as Record<string, unknown>;
      delete rec[key];
      delete rec[`${key}-${channelId}`];
      // Pi 的 models 数组按 id 过滤
    }
  }
  // Pi providers.opc-<id> 已在上面删；受管 model 别名（Grok / Kimi）以 `opc-<id>-` 或 `opc-<id>/` 开头
  const models = obj.models;
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    for (const k of Object.keys(models as Record<string, unknown>)) {
      if (k.startsWith(`${key}-`) || k.startsWith(`${key}/`)) delete (models as Record<string, unknown>)[k];
    }
  }
  // 2026-12-24 数组型受管条目（Copilot providers/models 数组、CodeBuddy models 数组）：
  // Copilot 按 provider.name / model.provider === opc-<id> 摘除；CodeBuddy 按条目上的 opcChannel 标记摘除。
  const arrProviders = obj.providers;
  if (Array.isArray(arrProviders)) {
    obj.providers = arrProviders.filter(
      p => !(p && typeof p === 'object' && (p as Record<string, unknown>).name === key)
    );
  }
  if (Array.isArray(models)) {
    const removedCustomRefs = new Set<string>();
    const kept = (models as Array<Record<string, unknown>>).filter(m => {
      if (!m || typeof m !== 'object') return true;
      const byProvider = m.provider === key;
      const byChannel = m.opcChannel === channelId;
      if (byChannel && m.id !== undefined) removedCustomRefs.add(`custom-local:${String(m.id)}`);
      return !(byProvider || byChannel);
    });
    obj.models = kept;
    if (removedCustomRefs.size > 0 && Array.isArray(obj.availableModels)) {
      obj.availableModels = (obj.availableModels as unknown[]).filter(
        v => typeof v !== 'string' || !removedCustomRefs.has(v)
      );
    }
  }
  // MiniMax Code 的 defaultModel 指向被摘除的受管 provider 时必须一并清掉，避免留下悬空默认模型
  if (typeof obj.defaultModel === 'string' && obj.defaultModel.startsWith(`${key}/`)) {
    delete obj.defaultModel;
  }
  // Qwen Code 的默认模型 model.name 若指向受管 provider 的模型引用（`opc-<id>/...`），摘除时一并清掉
  const modelCfg = obj.model;
  if (modelCfg && typeof modelCfg === 'object' && !Array.isArray(modelCfg)) {
    const name = (modelCfg as Record<string, unknown>).name;
    if (typeof name === 'string' && name.startsWith(`${key}/`)) {
      delete (modelCfg as Record<string, unknown>).name;
    }
  }
  // DeepSeek Harness 的 provider 藏在 `llm-pi-ai.providers` 下
  const llm = obj['llm-pi-ai'];
  if (llm && typeof llm === 'object' && !Array.isArray(llm)) {
    const llmProviders = (llm as Record<string, unknown>).providers;
    if (llmProviders && typeof llmProviders === 'object' && !Array.isArray(llmProviders)) {
      delete (llmProviders as Record<string, unknown>)[key];
    }
  }
  const custom = obj.customModelsConfig;
  if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
    const cm = (custom as Record<string, unknown>).customModels;
    if (cm && typeof cm === 'object' && !Array.isArray(cm)) {
      for (const k of Object.keys(cm as Record<string, unknown>)) {
        if (k.startsWith(key)) delete (cm as Record<string, unknown>)[k];
      }
    }
  }
  writeOpcMeta(obj, channelId, null);
}

/** 去掉文件里的 `__opcChannels` 元数据（还原用）。 */
export function stripOpcMeta(obj: Record<string, unknown>, channelId: string): void {
  writeOpcMeta(obj, channelId, null);
}

/** 统一的行尾与序列化（2 空格缩进，末尾换行）。 */
export function stringifyJsonConfig(obj: Record<string, unknown>, eol = '\n'): string {
  return JSON.stringify(obj, null, 2).replace(/\n/g, eol) + eol;
}
