/**
 * 模型通道「预设供应商」清单（纯数据，前后端 + 离线闸门共用）。
 *
 * ## 为什么单独一份
 *
 * 预设是「选一家 → 回填 base_url / 协议 / 默认名称」的纯数据，与协议资格判定
 * （shared/model-channel.ts）、地址归一化（shared/providerUrl.ts）同属前后端
 * 共享契约；放 shared/ 便于闸门静态校验，也让新增供应商只改数据、不改组件逻辑。
 * 只内置**官方文档已核实**的地址，不猜地址（设计文档 §六铁律），填到版本层。
 *
 * ## 两级联动（厂商 × 协议 → 地址）
 *
 * 一家厂商的不同协议可能对应不同官方端点（DeepSeek 的 Chat `api.deepseek.com`
 * 与 Anthropic `api.deepseek.com/anthropic`；智谱 GLM 的 Chat / Anthropic /
 * Responses 三址；Kimi 的 Chat `/v1` 与 Anthropic `/anthropic`）。`endpoints`
 * 按协议登记这些已核实地址，界面「选厂商 → 点协议 chip」时据此自动回填 base_url。
 * 一条通道仍只存单个 base_url + 一组协议，故官方预设下协议联动为单选、地址随
 * 之切换；自定义通道不受联动约束，可自由多选协议与手填地址。
 *
 * `baseUrl` 是首选协议 `chat` 的派生快照，供下拉 hint 与选中厂商默认回填；
 * 闸门校验它恒等于 `endpoints.chat`，避免双源分叉。
 *
 * ## 模型名不硬编码
 *
 * 模型统一走「获取模型」从 `{base}/models` 动态拉取 + 手动输入兜底，预设不含
 * 模型清单（历史教训：猜模型 ID 曾导致真实故障）。
 *
 * 新增供应商：在此追加一项，并在 src/i18n/{zh,en}.ts 补 labelKey 文案即可。
 */

import type { ChannelProtocol } from './model-channel';

/** 首选协议：下拉 hint 与选中厂商时的默认回填都取它 */
export const PRESET_DEFAULT_PROTOCOL: ChannelProtocol = 'chat';

/** 该厂商官方已核实的「协议 → base_url」映射 */
export type ChannelPresetEndpoints = Partial<Record<ChannelProtocol, string>>;

export interface ModelChannelPreset {
  /** 稳定标识，落库到 channel.preset */
  key: string;
  /** i18n 文案键（src/i18n/{zh,en}.ts） */
  labelKey: string;
  /** 下拉 hint 展示 / 选中厂商默认回填的地址，恒等于 endpoints[PRESET_DEFAULT_PROTOCOL] */
  baseUrl: string;
  /** 官方已核实的协议 → 地址 */
  endpoints: ChannelPresetEndpoints;
}

/**
 * 排列顺序 = 下拉展示顺序，按「国内主流常用度 → 国际聚合兜底」线性排列：
 * DeepSeek → 通义千问 → 智谱 GLM → Kimi → 火山方舟 → 商汤日日新 → OpenRouter，
 * 「自定义」由界面固定追加在末尾。落库按 `key` 而非下标，调序不影响已存通道。
 */
export const CHANNEL_PRESETS: readonly ModelChannelPreset[] = [
  {
    key: 'deepseek',
    labelKey: 'settings.channel.preset.deepseek',
    baseUrl: 'https://api.deepseek.com',
    endpoints: {
      chat: 'https://api.deepseek.com',
      anthropic: 'https://api.deepseek.com/anthropic',
    },
  },
  {
    key: 'dashscope',
    labelKey: 'settings.channel.preset.dashscope',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    endpoints: {
      chat: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    },
  },
  {
    key: 'zhipu',
    labelKey: 'settings.channel.preset.zhipu',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    endpoints: {
      chat: 'https://open.bigmodel.cn/api/paas/v4',
      anthropic: 'https://open.bigmodel.cn/api/anthropic',
      responses: 'https://open.bigmodel.cn/api/v1',
    },
  },
  {
    key: 'moonshot',
    labelKey: 'settings.channel.preset.moonshot',
    baseUrl: 'https://api.moonshot.cn/v1',
    endpoints: {
      chat: 'https://api.moonshot.cn/v1',
      anthropic: 'https://api.moonshot.cn/anthropic',
      responses: 'https://api.moonshot.cn/v1',
    },
  },
  {
    key: 'volcengine',
    labelKey: 'settings.channel.preset.volcengine',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    endpoints: {
      chat: 'https://ark.cn-beijing.volces.com/api/v3',
    },
  },
  {
    key: 'sensenova',
    labelKey: 'settings.channel.preset.sensenova',
    baseUrl: 'https://token.sensenova.cn/v1',
    endpoints: {
      chat: 'https://token.sensenova.cn/v1',
    },
  },
  {
    key: 'openrouter',
    labelKey: 'settings.channel.preset.openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    endpoints: {
      chat: 'https://openrouter.ai/api/v1',
    },
  },
];

export function findChannelPreset(key: string): ModelChannelPreset | undefined {
  return CHANNEL_PRESETS.find(p => p.key === key);
}

/** 该预设支持的协议集合（供界面协议芯片判断可用/置灰） */
export function presetProtocolsOf(preset: ModelChannelPreset): ChannelProtocol[] {
  return (Object.keys(preset.endpoints) as ChannelProtocol[]).filter(
    p => typeof preset.endpoints[p] === 'string'
  );
}

/** 选官方预设后点某协议应回填的地址；非官方预设或不支持该协议时返回 undefined */
export function presetEndpointFor(
  key: string,
  protocol: ChannelProtocol
): string | undefined {
  const preset = findChannelPreset(key);
  if (!preset || preset.key === 'custom') return undefined;
  return preset.endpoints[protocol];
}
