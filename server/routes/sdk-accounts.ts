/**
 * SDK 多账号管理路由（Claude Code / Codex / WorkBuddy）。
 *
 * 提供快捷列表、切换、新建（OAuth 隔离目录 / API Key）、触发隔离登录、删除接口；
 * 切换或变更账号后同步作废模型缓存并触发一次重探。
 */

import type { Express } from 'express';
import {
  createSdkAccount,
  deleteSdkAccount,
  listSdkAccounts,
  sdkAccountEnvFor,
  supportsSdkAccounts,
  switchSdkAccount,
} from '../sdk-accounts.js';
import { findDef } from '../agents/definitions.js';
import { startLogin } from '../agents/loginRunner.js';
import { registry } from '../agents/registry.js';
import { invalidateAllModelCaches } from '../model-cache.js';

export function registerSdkAccountRoutes(app: Express): void {
  app.get('/api/sdk-accounts/:agentId', (req, res) => {
    try {
      const { agentId } = req.params;
      if (!findDef(agentId)) return res.status(404).json({ error: '未知 Agent' });
      res.json(listSdkAccounts(agentId));
    } catch (error: any) {
      res.status(500).json({ error: error?.message || '读取 SDK 账号失败' });
    }
  });

  app.post('/api/sdk-accounts/:agentId', async (req, res) => {
    try {
      const { agentId } = req.params;
      if (!supportsSdkAccounts(agentId)) {
        return res.status(400).json({ error: '该 Agent 不支持 SDK 多账号' });
      }
      const { label, mode, apiKey, baseUrl } = req.body ?? {};
      if (typeof label !== 'string' || !label.trim()) {
        return res.status(400).json({ error: '缺少账号名称' });
      }
      const result = createSdkAccount(agentId, {
        label,
        mode: mode === 'apikey' ? 'apikey' : 'oauth',
        apiKey: typeof apiKey === 'string' ? apiKey : undefined,
        baseUrl: typeof baseUrl === 'string' ? baseUrl : undefined,
      });
      invalidateAllModelCaches(`createSdkAccount(${agentId})`);
      const agent = await registry.probeOne(agentId, true);
      res.json({ ...result, agent });
    } catch (error: any) {
      res.status(400).json({ error: error?.message || '创建账号失败' });
    }
  });

  app.post('/api/sdk-accounts/:agentId/switch', async (req, res) => {
    try {
      const { agentId } = req.params;
      if (!supportsSdkAccounts(agentId)) {
        return res.status(400).json({ error: '该 Agent 不支持 SDK 多账号' });
      }
      const accountId = req.body?.accountId;
      if (typeof accountId !== 'string' || !accountId.trim()) {
        return res.status(400).json({ error: '缺少 accountId' });
      }
      const result = switchSdkAccount(agentId, accountId.trim());
      invalidateAllModelCaches(`switchSdkAccount(${agentId})`);
      const agent = await registry.probeOne(agentId, true);
      res.json({ ...result, agent });
    } catch (error: any) {
      res.status(400).json({ error: error?.message || '切换账号失败' });
    }
  });

  app.post('/api/sdk-accounts/:agentId/login', (req, res) => {
    try {
      const { agentId } = req.params;
      if (!supportsSdkAccounts(agentId)) {
        return res.status(400).json({ error: '该 Agent 不支持 SDK 多账号' });
      }
      const accountId = typeof req.body?.accountId === 'string' ? req.body.accountId : undefined;
      const env = sdkAccountEnvFor(agentId, accountId);
      const started = startLogin(agentId, env);
      if ('error' in started) {
        return res.status(400).json({ error: started.error });
      }
      res.json(started);
    } catch (error: any) {
      res.status(500).json({ error: error?.message || '启动登录失败' });
    }
  });

  app.delete('/api/sdk-accounts/:agentId/:accountId', async (req, res) => {
    try {
      const { agentId, accountId } = req.params;
      if (!supportsSdkAccounts(agentId)) {
        return res.status(400).json({ error: '该 Agent 不支持 SDK 多账号' });
      }
      const result = deleteSdkAccount(agentId, accountId);
      invalidateAllModelCaches(`deleteSdkAccount(${agentId})`);
      const agent = await registry.probeOne(agentId, true);
      res.json({ ...result, agent });
    } catch (error: any) {
      res.status(400).json({ error: error?.message || '删除账号失败' });
    }
  });
}
