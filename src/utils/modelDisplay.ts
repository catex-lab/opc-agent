/**
 * 消息头部「模型名」展示的唯一格式化出口。
 *
 * 输入可能是：
 *   - 目录里的 modelId（能查到可读 `name`）；
 *   - 平级可选组的 id（`configuredModels`，含模型通道模型，label 就是裸模型名、
 *     source 是 `模型通道 · <通道名>`）；
 *   - 落库的原始模型引用（`opc-ch-xxx/model`、`opc-ch-xxx-model`、
 *     `custom-local:model`、`m:opc-ch-xxx:model:u`、JSON 数组 `["provider","model"]`）。
 *
 * 通道模型统一显示**裸模型名**（与模型选择菜单里那一行一致），并把通道归属
 * 单独作为徽标/提示信息返回 —— 不把 `opc-ch-…` 这类传输引用直接摆到 logo 后面。
 */

import type { CliConfiguredModel, Model } from '../types';
import { channelNameFromSource, parseModelRef } from '../../shared/model-ref';

export interface ModelDisplayView {
  /** 展示主名（裸模型名或目录 name 的精简形） */
  label: string;
  /** 是否来自模型通道（带受管编码，或命中通道来源的 configured 条目） */
  isChannel: boolean;
  /** 通道显示名（仅在 configured 条目还在时拿得到；旧消息可能只有 isChannel） */
  channelName?: string;
}

/** 目录/非通道回退的旧口径：去厂商品牌词前缀、连字符转空格。 */
function prettyFallback(name: string): string {
  return (
    name
      .replace(/^(Claude|GPT|Gemini|Kimi|DeepSeek|Qwen|GLM)\s*/i, '')
      .replace(/-/g, ' ')
      .trim() || name
  );
}

export function describeModelForDisplay(
  modelValue: string,
  models: readonly Model[] = [],
  configuredModels: readonly CliConfiguredModel[] = []
): ModelDisplayView {
  const raw = String(modelValue ?? '').trim();
  if (!raw) return { label: '', isChannel: false };

  const catalog = models.find(m => m.modelId === raw);
  if (catalog?.name) {
    return { label: prettyFallback(catalog.name), isChannel: false };
  }

  const cfg = configuredModels.find(m => m.id === raw);
  const parsed = parseModelRef(raw);
  if (cfg) {
    const channelName = channelNameFromSource(cfg.source);
    const isChannel = Boolean(channelName) || parsed.isChannelRef;
    // 通道 label 已是裸模型名（如 sensenova-6.8-flash-lite），与菜单逐字一致，不再改连字符
    return {
      label: cfg.label || parsed.model || raw,
      isChannel,
      ...(channelName ? { channelName } : {}),
    };
  }

  if (parsed.isChannelRef) {
    return { label: parsed.model || raw, isChannel: true };
  }
  const label = prettyFallback(parsed.model || raw);
  return { label: label || raw, isChannel: false };
}
