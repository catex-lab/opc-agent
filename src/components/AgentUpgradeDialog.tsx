import { useCallback, useEffect, useState } from 'react';
import { useModalA11y } from '../hooks/useModalA11y';
import { createPortal } from 'react-dom';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { useTranslation } from '../i18n';
import type { RegisteredAgent } from '../types';
import { api } from '../api';
import { TcButton } from './TcButton';

/**
 * 静默升级确认框（2026-11-29，用户拍板「确认后弹窗消失、后台自动升级」）。
 *
 * ## 交互模型
 *
 * 点「有更新」徽标 → 本框展示**命令原文**（服务端从定义表拼出，不是前端
 * 传的）→ 用户点「确认升级」→ POST start → **立即关窗**，升级在后台继续，
 * 版本行显示闪烁箭头。点「跳过」= 取消，徽标原样，下次点还会再问。
 *
 * 不再有终端页：输出由服务端留存，失败走左下角站内信，成功由版本行徽标
 * 翻绿。本框卸载**不**调 stop——静默升级不绑对话框生命周期。
 */
interface AgentUpgradeDialogProps {
  agent: RegisteredAgent;
  onClose: () => void;
  /** 确认升级后由调用方触发状态轮询（版本行闪烁） */
  onStarted?: () => void;
}

export function AgentUpgradeDialog({ agent, onClose, onStarted }: AgentUpgradeDialogProps) {
  const { t } = useTranslation();
  const dialogRef = useModalA11y({ open: true, onClose });
  const [command, setCommand] = useState('');
  const [confirmToken, setConfirmToken] = useState('');
  const [installPrefix, setInstallPrefix] = useState('');
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);

  // 打开即取真实命令原文（服务端从定义表拼出）——先展示再执行
  useEffect(() => {
    let cancelled = false;
    void api
      .get(`/api/agents/upgrade-terminal/preview?agentId=${encodeURIComponent(agent.id)}`)
      .then(async r => {
        const d = (await r.json().catch(() => ({}))) as {
          command?: string;
          confirmToken?: string;
          installPrefix?: string;
          error?: string;
        };
        if (cancelled) return;
        if (!r.ok) setError(String(d.error ?? '取升级命令失败'));
        else {
          setCommand(String(d.command ?? ''));
          setConfirmToken(String(d.confirmToken ?? ''));
          setInstallPrefix(String(d.installPrefix ?? ''));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [agent.id]);

  const begin = useCallback(async () => {
    setStarting(true);
    setError('');
    try {
      const r = await api.post('/api/agents/upgrade-terminal/start', {
        headers: { 'Content-Type': 'application/json' },
        // 服务端确认令牌：绑定 agentId + 命令原文 + 短时过期（一次性）
        body: JSON.stringify({ agentId: agent.id, confirmToken }),
      });
      const d = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!r.ok) {
        setError(String(d.error ?? '启动失败'));
        setStarting(false);
        return;
      }
      onStarted?.();
      onClose();
    } catch (err) {
      setError((err as Error).message || '启动失败');
      setStarting(false);
    }
  }, [agent.id, confirmToken, onClose, onStarted]);

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4 sm:p-6"
      style={{ backgroundColor: 'var(--tc-mask-soft)' }}
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('upgrade.terminal.title', { name: agent.name })}
        data-upgrade-confirm
        ref={dialogRef}
        className="tc-dialog tc-dialog-large flex w-[min(640px,100%)] flex-col overflow-hidden rounded-2xl"
      >
        <div
          className="flex h-[64px] shrink-0 items-center justify-between px-5"
          style={{ borderBottom: '1px solid var(--tc-divider)' }}
        >
          <div className="min-w-0">
            <h3 className="truncate text-body-lg font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
              {t('upgrade.terminal.title', { name: agent.name })}
            </h3>
            <p className="truncate text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              {t('upgrade.terminal.subtitle')}
            </p>
          </div>
          <button
            ref={el => el?.focus()}
            type="button"
            onClick={onClose}
            aria-label={t('agentDetail.close')}
            data-dialog-close
            className="tc-icon-btn -mr-1 h-8 w-8 shrink-0"
            style={{ color: 'var(--td-text-color-secondary)' }}
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
          <p className="text-body leading-relaxed" style={{ color: 'var(--td-text-color-primary)' }}>
            {t('upgrade.terminal.confirmIntro', { name: agent.name })}
          </p>
          <pre
            className="overflow-x-auto rounded-lg px-3 py-2 text-caption"
            style={{
              backgroundColor: 'var(--td-bg-color-secondarycontainer)',
              color: 'var(--td-text-color-secondary)',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            }}
          >
{command || 'npm i -g <pkg>@<version>'}
          </pre>
          {installPrefix && (
            <p
              className="break-all text-caption"
              style={{ color: 'var(--td-text-color-placeholder)' }}
              data-upgrade-prefix
            >
              {t('upgrade.terminal.prefix', { path: installPrefix })}
            </p>
          )}
          <p className="flex items-start gap-1.5 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            <AlertTriangle size={13} className="mt-0.5 shrink-0" style={{ color: 'var(--td-warning-color)' }} />
            {t('upgrade.terminal.confirmNoteSilent')}
          </p>
          {error && (
            <p className="text-caption" style={{ color: 'var(--td-error-color)' }} data-upgrade-error>
              {error}
            </p>
          )}
          <div className="mt-1 flex justify-end gap-2">
            <TcButton onClick={onClose} data-upgrade-skip>
              {t('upgrade.terminal.skip')}
            </TcButton>
            <TcButton
              intent="primary"
              onClick={() => void begin()}
              disabled={starting}
              aria-busy={starting}
              data-upgrade-begin
            >
              {starting ? <Loader2 size={14} className="animate-spin" /> : null}
              {starting ? t('upgrade.terminal.starting') : t('upgrade.terminal.begin')}
            </TcButton>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
