/**
 * 模型通道「预设供应商」清单（纯数据，前后端 + 离线闸门共用）。
 *
 * 为什么单独一份：
 *   1. 预设是「选一家 → 自动回填 base_url / 协议 / 默认名称」的纯数据，
 *      与协议资格判定（shared/model-channel.ts）、地址归一化
 *      （shared/providerUrl.ts）同属前后端共享契约；放 shared/ 便于闸门静态校验，
 *      也让新增供应商只改数据、不改组件逻辑。
 *   2. 只内置**官方文档已核实**的 base_url，不猜地址（设计文档 §六铁律）。
 *      地址填到「版本层」（如 /v1），不带 /chat/completions —— normalizeBaseUrl
 *      会剥端点后缀，探测统一 GET {base}/models。
 *
 * 通用性设计（一家一协议 / 单地址）：
 *   每个预设是一组「同一地址 + 该地址实际支持的协议」。当前通道数据模型是
 *   单 baseUrl + protocols 数组，探测时对同一个 baseUrl 逐个协议发请求；
 *   因此像 DeepSeek（OpenAI `api.deepseek.com` / Anthropic
 *   `api.deepseek.com/anthropic`）、火山方舟（通用 `/api/v3` / Coding Plan
 *   `/api/coding/v3`）这种「不同协议不同端点」的情况，只内置其通用主地址 +
 *   `['chat']`，其它端点由用户走「自定义」填写对应 base_url，避免同一地址按
 *   多协议探测必然失败。
 *
 * 模型名不硬编码：
 *   按市场通用做法，模型统一由界面「获取模型」按钮从 `{base}/models` 动态拉取，
 *   并保留手动输入兜底；历史上「猜模型 ID」曾导致真实故障，故预设不含模型清单。
 *
 * 新增供应商：在此追加一项，并在 src/i18n/{zh,en}.ts 补对应 labelKey 文案即可。
 */

import type { ChannelProtocol } from './model-channel';

export interface ModelChannelPreset {
  /** 稳定标识，落库到 channel.preset */
  key: string;
  /** i18n 文案键（src/i18n/{zh,en}.ts） */
  labelKey: string;
  /** 官方 OpenAI 兼容接口地址，归一化到版本层 */
  baseUrl: string;
  /** 该地址实际支持、可回填的协议 */
  protocols: ChannelProtocol[];
}

export const CHANNEL_PRESETS: readonly ModelChannelPreset[] = [
  {
    key: 'sensenova',
    labelKey: 'settings.channel.preset.sensenova',
    baseUrl: 'https://token.sensenova.cn/v1',
    protocols: ['chat'],
  },
  {
    key: 'deepseek',
    labelKey: 'settings.channel.preset.deepseek',
    baseUrl: 'https://api.deepseek.com',
    protocols: ['chat'],
  },
  {
    key: 'zhipu',
    labelKey: 'settings.channel.preset.zhipu',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    protocols: ['chat'],
  },
  {
    key: 'dashscope',
    labelKey: 'settings.channel.preset.dashscope',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    protocols: ['chat'],
  },
  {
    key: 'moonshot',
    labelKey: 'settings.channel.preset.moonshot',
    baseUrl: 'https://api.moonshot.cn/v1',
    protocols: ['chat'],
  },
  {
    key: 'volcengine',
    labelKey: 'settings.channel.preset.volcengine',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    protocols: ['chat'],
  },
  {
    key: 'openrouter',
    labelKey: 'settings.channel.preset.openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    protocols: ['chat'],
  },
];

export function findChannelPreset(key: string): ModelChannelPreset | undefined {
  return CHANNEL_PRESETS.find(p => p.key === key);
}
