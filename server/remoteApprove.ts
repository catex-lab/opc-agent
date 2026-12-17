/**
 * A228 远程审批：把一次性链接的兑现逻辑从 express 路由里拆出来。
 *
 * 两个入口共用这一份实现：
 *   · 主服务 `GET /api/remote-approve/:token` —— 配了 externalBaseUrl（反代 /
 *     隧道）时，外部请求经代理转到主服务的回环端口；
 *   · 局域网审批小监听（remoteApproveListener.ts）—— 默认路径：主 API 只绑
 *     127.0.0.1，手机连不上，所以另开一个只认审批路径的极简监听。
 *
 * 返回 `{ status, html }` 而不是直接写 res：调用方各自决定怎么发响应。
 */

import { consumeRemoteToken, isRemoteTestToken } from './notify.js';
import { getEngineService } from './engine/index.js';

export type RemoteApproveDecision = 'allow' | 'deny';

export interface RemoteApproveOutcome {
  status: number;
  html: string;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 极小的结果页：手机浏览器 / IM 内置 WebView 打开要给人看一个明确结论 */
export function renderRemoteApprovePage(title: string, detail: string): string {
  return (
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="referrer" content="no-referrer">` +
    `<title>${escapeHtml(title)} · OPC Agent</title></head>` +
    `<body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f5f5f5">` +
    `<div style="text-align:center;padding:32px;border-radius:16px;background:#fff;box-shadow:0 2px 12px rgba(0,0,0,.08);max-width:320px">` +
    `<h2 style="margin:0 0 8px">${escapeHtml(title)}</h2>` +
    `<p style="margin:0;color:#666;line-height:1.6">${escapeHtml(detail)}</p></div></body></html>`
  );
}

/**
 * 兑现一条远程审批 token（或测试 ping token）。
 * 幂等性由 token 的一次性消费保证：同一条链接第二次打开 → 404「链接已失效」。
 */
export function handleRemoteApprove(token: string, explicit: RemoteApproveDecision | null): RemoteApproveOutcome {
  try {
    // 「发送测试」的 ping token：只证明手机能打开审批链接，不碰任何审批请求
    if (isRemoteTestToken(token)) {
      return {
        status: 200,
        html: renderRemoteApprovePage('通道正常', '手机可以打开审批链接，审批时点「放行 / 拒绝」即可生效'),
      };
    }
    const hit = consumeRemoteToken(token);
    if (!hit) {
      return { status: 404, html: renderRemoteApprovePage('链接已失效', '这条审批链接已被使用或已过期，请回应用内处理') };
    }
    // token 与 decision 是成对铸造的：allow 链接只允许 allow——防止「点错链接前改参数」
    const decision = hit.decision;
    if (explicit && explicit !== decision) {
      return { status: 400, html: renderRemoteApprovePage('链接与操作不符', '这条链接只对应一种操作，请使用卡片里的对应按钮') };
    }
    const remoteDecision = {
      behavior: decision,
      ...(decision === 'deny' ? { reasonCode: 'user_rejected' as const } : {}),
    };
    // P6：审批只有一个出口 —— v2 的 run（registry 兜底已删除）
    const hitAgent = getEngineService()?.respondPermissionAnywhere(hit.requestId, remoteDecision);
    if (!hitAgent) {
      return {
        status: 404,
        html: renderRemoteApprovePage('请求已处理', '这条审批请求已被答复（本机应用内或另一条链接），无需重复处理'),
      };
    }
    console.log(`[Permission] Remote approve: requestId=${hit.requestId} → ${decision}（${hitAgent}）`);
    return {
      status: 200,
      html: renderRemoteApprovePage(decision === 'allow' ? '已放行' : '已拒绝', '可以关闭这个页面，回到应用继续查看'),
    };
  } catch (error: any) {
    console.error('[Notify] Approve error:', error);
    return { status: 500, html: renderRemoteApprovePage('处理失败', error?.message || '服务端错误，请回应用内处理') };
  }
}
