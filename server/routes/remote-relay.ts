/**
 * 远程访问本地管理 API（方案 §8.1 / §8.2）。
 *
 * 只挂在既有 Express 进程上（默认只监听 127.0.0.1），不新开端口；
 * 鉴权复用 `/api` 守卫（打包态带 `x-opc-token`）。
 *
 * 这里**不返回**设备私钥，也不接收中继管理员令牌（管理员令牌只留在用户
 * 自己的中继服务器上，首次登记设备公钥由用户复制设置页的命令去执行）。
 */
import type { Express, Request, Response } from 'express';
import { getRemoteRelayService } from '../remote-relay/service.js';

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {};
}

function hasOwn(o: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, key);
}

export function registerRemoteRelayRoutes(app: Express): void {
  const svc = () => getRemoteRelayService();

  app.get('/api/remote-relay/state', (_req: Request, res: Response) => {
    try {
      res.json(svc().snapshot());
    } catch (error) {
      console.error('[RemoteRelay] state error:', (error as Error)?.message);
      res.status(500).json({ error: '读取远程访问状态失败' });
    }
  });

  app.post('/api/remote-relay/relays', (req: Request, res: Response) => {
    try {
      const body = bodyOf(req);
      if (typeof body.url !== 'string' || !body.url.trim()) {
        res.status(400).json({ error: '请填写中继地址' });
        return;
      }
      if (hasOwn(body, 'enabled') && typeof body.enabled !== 'boolean') {
        res.status(400).json({ error: 'enabled 只能是布尔值' });
        return;
      }
      if (hasOwn(body, 'name') && typeof body.name !== 'string') {
        res.status(400).json({ error: 'name 只能是字符串' });
        return;
      }
      const r = svc().createRelay({
        url: body.url,
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      });
      if (!r.ok) {
        res.status(400).json({ error: r.error });
        return;
      }
      res.json({ ok: true, relayId: r.relayId, state: svc().snapshot() });
    } catch (error) {
      console.error('[RemoteRelay] create relay error:', (error as Error)?.message);
      res.status(500).json({ error: (error as Error)?.message || '保存中继配置失败' });
    }
  });

  app.patch('/api/remote-relay/relays/:id', (req: Request, res: Response) => {
    try {
      const body = bodyOf(req);
      const patch: { name?: string; url?: string; enabled?: boolean } = {};
      if (hasOwn(body, 'name')) {
        if (typeof body.name !== 'string') {
          res.status(400).json({ error: 'name 只能是字符串' });
          return;
        }
        patch.name = body.name;
      }
      if (hasOwn(body, 'url')) {
        if (typeof body.url !== 'string' || !body.url.trim()) {
          res.status(400).json({ error: '请填写中继地址' });
          return;
        }
        patch.url = body.url;
      }
      if (hasOwn(body, 'enabled')) {
        if (typeof body.enabled !== 'boolean') {
          res.status(400).json({ error: 'enabled 只能是布尔值' });
          return;
        }
        patch.enabled = body.enabled;
      }
      if (Object.keys(patch).length === 0) {
        res.status(400).json({ error: '没有可更新的字段（name / url / enabled）' });
        return;
      }
      const r = svc().updateRelay(req.params.id, patch);
      if (!r.ok) {
        res.status(r.notFound ? 404 : 400).json({ error: r.error });
        return;
      }
      res.json({ ok: true, state: svc().snapshot() });
    } catch (error) {
      console.error('[RemoteRelay] update relay error:', (error as Error)?.message);
      res.status(500).json({ error: (error as Error)?.message || '更新中继配置失败' });
    }
  });

  app.delete('/api/remote-relay/relays/:id', (req: Request, res: Response) => {
    try {
      const r = svc().deleteRelay(req.params.id);
      if (!r.ok) {
        res.status(404).json({ error: '中继配置不存在' });
        return;
      }
      res.json({ ok: true, state: svc().snapshot() });
    } catch (error) {
      console.error('[RemoteRelay] delete relay error:', (error as Error)?.message);
      res.status(500).json({ error: '删除中继配置失败' });
    }
  });

  app.post('/api/remote-relay/relays/:id/activate', (req: Request, res: Response) => {
    try {
      const r = svc().activateRelay(req.params.id);
      if (!r.ok) {
        res.status(404).json({ error: '中继配置不存在' });
        return;
      }
      res.json({ ok: true, state: svc().snapshot() });
    } catch (error) {
      console.error('[RemoteRelay] activate relay error:', (error as Error)?.message);
      res.status(500).json({ error: '切换中继失败' });
    }
  });

  app.put('/api/remote-relay/pair-permissions', (req: Request, res: Response) => {
    try {
      const body = bodyOf(req);
      const r = svc().setPairPermissions({
        read: body.read,
        dispatch: body.dispatch,
        approve: body.approve,
      });
      if (!r.ok) {
        res.status(400).json({ error: r.error });
        return;
      }
      res.json({ ok: true, state: svc().snapshot() });
    } catch (error) {
      console.error('[RemoteRelay] pair permissions error:', (error as Error)?.message);
      res.status(500).json({ error: '保存权限设置失败' });
    }
  });

  app.post('/api/remote-relay/test', async (req: Request, res: Response) => {
    try {
      const body = bodyOf(req);
      const result = await svc().testConnection(body.url);
      res.json(result);
    } catch (error) {
      console.error('[RemoteRelay] test connection error:', (error as Error)?.message);
      res.status(500).json({ ok: false, reachable: false, message: '测试连接失败' });
    }
  });

  app.put('/api/remote-relay/enabled', (req: Request, res: Response) => {
    try {
      const body = bodyOf(req);
      if (typeof body.enabled !== 'boolean') {
        res.status(400).json({ error: 'enabled 只能是布尔值' });
        return;
      }
      const r = svc().setAllEnabled(body.enabled);
      if (!r.ok) {
        res.status(400).json({ error: r.error });
        return;
      }
      res.json({ ok: true, state: svc().snapshot() });
    } catch (error) {
      console.error('[RemoteRelay] set all enabled error:', (error as Error)?.message);
      res.status(500).json({ error: '切换远程访问总开关失败' });
    }
  });

  app.post('/api/remote-relay/pair-code', async (req: Request, res: Response) => {
    try {
      const body = bodyOf(req);
      const relayId = typeof body.relayId === 'string' && body.relayId.trim() ? body.relayId.trim() : undefined;
      const r = await svc().createPairCode(relayId);
      if (!r.ok) {
        res.status(409).json({ error: r.error });
        return;
      }
      res.json({
        ok: true,
        code: r.code,
        expiresAt: r.expiresAt,
        permissions: r.permissions,
        relayId: r.relayId,
        relayName: r.relayName,
      });
    } catch (error) {
      console.error('[RemoteRelay] pair code error:', (error as Error)?.message);
      res.status(500).json({ error: '生成配对码失败' });
    }
  });

  app.post('/api/remote-relay/clients/:clientId/revoke', async (req: Request, res: Response) => {
    try {
      const r = await svc().revokeClient(req.params.clientId);
      if (!r.ok) {
        const status = /不存在/.test(r.error) ? 404 : 409;
        res.status(status).json({ error: r.error });
        return;
      }
      res.json({ ok: true, state: svc().snapshot() });
    } catch (error) {
      console.error('[RemoteRelay] revoke client error:', (error as Error)?.message);
      res.status(500).json({ error: '吊销远程端失败' });
    }
  });
}
