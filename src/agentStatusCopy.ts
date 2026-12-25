/**
 * Agent 详情页状态文案的统一出口（状态 token）。
 *
 * 以前每个适配器把「结论 + 限制 + 文件时间」拼成一句 message，详情页原样显示，
 * 于是 WorkBuddy 显示 keyblob 时间、ACP 显示握手限制，换个 Agent 又冒出新长句。
 * 这里收成唯一契约：
 *   - 主行只放结论（label + summary）
 *   - 解释性内容只在「没有真实检测结论」时作为最小提示出现
 *   - 新 Agent 即使只写了旧 message，也会在这里被拆句，长解释不会渗进主行
 */
import { availabilityLabelOf, type AgentKind, type AgentStatus } from './types';
import { formatErrorDetailForUser, type Diagnostic, type DiagnosticClass } from '../shared/diagnostics';

function splitLegacy(message?: string): { summary: string; detail?: string } {
  if (!message) return { summary: '' };
  const cut = message.search(/[（(：:。]/);
  if (cut < 0) return { summary: message.trim() };
  const summary = message.slice(0, cut).trim();
  const detail = message
    .slice(cut)
    .replace(/^[（(：:。\s]+/, '')
    .replace(/[）)]\s*[：:]?\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { summary, detail: detail || undefined };
}

export function agentStatusCopy(agent: {
  kind: AgentKind;
  status: AgentStatus;
  diagnostic?: Diagnostic;
}): { primary: string; detail?: string } {
  const status = agent.status;

  // 真实检测失败是「已经测过且没通过」的事实：必须露出厂商原始报错与对应动作，
  // 不能显示成探针态的「已检测到凭据 / 未校验」或含糊的「未验证」。
  if (status.lastCanary?.state === 'failed') {
    const rawDetail = status.lastCanary.diagnostic?.detail ?? agent.diagnostic?.detail ?? '';
    const cls: DiagnosticClass = status.lastCanary.diagnostic?.class ?? agent.diagnostic?.class ?? 'unknown';
    const labelByClass: Partial<Record<DiagnosticClass, string>> = {
      model_unavailable: '模型不可用',
      quota: '额度受限',
      auth_expired: '登录态失效',
      auth_missing: '未登录',
      network: '网络不通',
      binary_broken: '需要修复',
      not_installed: '未安装',
      degraded: '部分受限',
      // 超时 / 上游重试这类没有结论的情况：中性措辞，不冒充「检测未通过」
      unknown: '未得出结论',
    };
    // 上游重试是厂商正常行为，直接说清楚，不让用户以为是自己的配置坏了
    const label = /上游正在重试|上游重试/.test(rawDetail)
      ? '上游重试中'
      : (labelByClass[cls] ?? '检测未通过');
    const adviceByClass: Partial<Record<DiagnosticClass, string>> = {
      model_unavailable: '到「设置 → 模型通道」为该通道更换已开通的默认模型后再试',
      quota: '到「模型通道」换模型或补充额度后再试',
      auth_expired: '重新登录或更新 API Key 后再试',
      auth_missing: '先完成登录或配置 API Key 后再试',
      network: '检查网络/代理对该服务商接口的连通性',
      unknown: '稍后可再点「真实检测」重试；若持续无回复，检查该 Agent 的默认模型或上游服务',
    };
    const detailText = rawDetail ? formatErrorDetailForUser(rawDetail) : '真实检测未通过（未返回具体原因）';
    const advice = adviceByClass[cls];
    const fullDetail = advice && !detailText.includes(advice) ? `${detailText}；${advice}` : detailText;
    return { primary: label, detail: fullDetail.slice(0, 420) };
  }

  // 启动只做探测：探测 ready 即「在线」。真实 ping（canary）默认不自动跑，
  // 用户手动点「真实检测」后的结论才作为附加事实覆盖展示。
  const label = availabilityLabelOf(agent);
  const legacy = splitLegacy(status.message);
  const summary = (status.statusSummary ?? legacy.summary).trim();

  // 真实检测通过 => 探测期的「未校验 / 文件时间」一律不再是事实，统一收起。
  const canaryOk = status.lastCanary?.state === 'ok';
  const detail = canaryOk ? undefined : status.statusDetail ?? legacy.detail;

  const primary =
    label && summary && !summary.includes(label)
      ? `${label} · ${summary}`
      : summary || label;

  return { primary, detail: detail ? detail.trim() : undefined };
}
