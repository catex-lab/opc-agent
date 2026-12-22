import { useCallback, useEffect, useState } from 'react';
import { Tag } from 'tdesign-react';
import { Check, ChevronDown, KeyRound } from 'lucide-react';
import { AgentCredentialEditor } from './AgentCredentialEditor';
import { useTranslation } from '../i18n';
import { api } from '../api';
import { httpErrorText } from '../lib/http-error';

/**
 * 「Agent API Key」列表 —— 设置页的批量管理视图。
 *
 * 单行的**编辑表单**已经抽到 `AgentCredentialEditor` 里（详情页也用同一份），
 * 这里只负责：列出行、收起/展开、把展开后的那一行交给 Editor。
 *
 * 这样「设置 → 登录配置」与「Agent 详情页 → 填写 API Key」是同一块代码、
 * 同一份数据（都打 `/api/agent-credentials`），改一个等于改两个。
 */

interface CredentialView {
  agentId: string;
  name: string;
  keyEnvs: string[];
  configured: boolean;
  masked: string;
  fromEnv: boolean;
}

interface CredentialStorageStatus {
  mode: 'encrypted' | 'plaintext-degraded' | 'locked';
  encrypted: boolean;
  backend: string;
  reason: string | null;
  migrationError: string | null;
}

type Translate = ReturnType<typeof useTranslation>['t'];

/** 加密不可用/解不开的原因码 → 人话（未知码原样展示，不吞信息） */
function storageReasonText(t: Translate, reason: string | null): string {
  switch (reason) {
    case 'not-electron':
      return t('settings.credential.storage.reason.notElectron');
    case 'no-parent-channel':
      return t('settings.credential.storage.reason.noParentChannel');
    case 'key-timeout':
      return t('settings.credential.storage.reason.keyTimeout');
    case 'key-request-failed':
      return t('settings.credential.storage.reason.keyRequestFailed');
    case 'safe-storage-unavailable':
      return t('settings.credential.storage.reason.safeStorageUnavailable');
    case 'basic-text-backend':
      return t('settings.credential.storage.reason.basicTextBackend');
    case 'decrypt-failed':
      return t('settings.credential.storage.reason.decryptFailed');
    case 'key-file-error':
      return t('settings.credential.storage.reason.keyFileError');
    case 'key-file-invalid':
      return t('settings.credential.storage.reason.keyFileInvalid');
    case 'no-key':
      return t('settings.credential.storage.reason.noKey');
    case 'invalid-key':
      return t('settings.credential.storage.reason.invalidKey');
    default:
      return reason ?? t('settings.credential.storage.reason.unknown');
  }
}

interface AgentCredentialSettingsProps {
  onSaved?: () => void;
}

export function AgentCredentialSettings({ onSaved }: AgentCredentialSettingsProps) {
  const { t } = useTranslation();
  const [list, setList] = useState<CredentialView[]>([]);
  const [storage, setStorage] = useState<CredentialStorageStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.get('/api/agent-credentials');
      if (!res.ok) throw new Error(httpErrorText(res.status));
      const data = await res.json();
      setList(Array.isArray(data.credentials) ? data.credentials : []);
      setStorage(
        data.storage && typeof data.storage === 'object'
          ? (data.storage as CredentialStorageStatus)
          : null
      );
    } catch (err) {
      setError((err as Error).message || t('settings.credential.loadFailedShort'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) {
    return (
      <div className="text-secondary" style={{ color: 'var(--tc-type-help-color)' }}>
        {t('settings.credential.loading')}
      </div>
    );
  }
  if (error) {
    return (
      <div className="text-secondary" style={{ color: 'var(--td-error-color)' }}>
        {t('settings.credential.loadFailed', { error })}
      </div>
    );
  }

  const storageNote = storage ? (
    <div
      data-credential-storage={storage.mode}
      className="rounded-md px-3 py-2 text-secondary"
      style={{
        backgroundColor: 'var(--tc-surface-raised)',
        border: '1px solid var(--tc-edge)',
        color:
          storage.mode === 'locked'
            ? 'var(--td-error-color)'
            : storage.mode === 'plaintext-degraded'
              ? 'var(--td-warning-color)'
              : 'var(--td-text-color-secondary)',
      }}
    >
      <div>
        {storage.mode === 'encrypted'
          ? t('settings.credential.storage.encrypted')
          : storage.mode === 'locked'
            ? t('settings.credential.storage.locked', {
                reason: storageReasonText(t, storage.reason),
              })
            : t('settings.credential.storage.degraded', {
                reason: storageReasonText(t, storage.reason),
              })}
      </div>
      {storage.migrationError && (
        <div className="mt-1" style={{ color: 'var(--td-warning-color)' }}>
          {t('settings.credential.storage.migrationError', { error: storage.migrationError })}
        </div>
      )}
    </div>
  ) : null;

  if (list.length === 0 && !storageNote) return null;

  return (
    <div className="space-y-2" data-agent-credentials>
      {storageNote}
      {list.map(item => {
        const isEditing = editing === item.agentId;
        return (
          <div
            key={item.agentId}
            className="rounded-lg"
            style={{
              backgroundColor: 'var(--tc-surface-raised)',
              border: '1px solid var(--tc-edge)',
            }}
            data-credential-row={item.agentId}
          >
            <button
              type="button"
              onClick={() => setEditing(isEditing ? null : item.agentId)}
              aria-expanded={isEditing}
              className="flex w-full items-center gap-2 px-3 py-2.5 text-left"
              data-credential-toggle={item.agentId}
            >
              <KeyRound size={14} style={{ color: 'var(--td-text-color-secondary)' }} />
              <span
                className="min-w-0 flex-1 truncate text-body"
                style={{ color: 'var(--td-text-color-primary)' }}
              >
                {item.name}
              </span>
              {item.configured ? (
                <Tag size="small" variant="light" theme="success" icon={<Check size={11} />}>
                  {item.masked}
                </Tag>
              ) : item.fromEnv ? (
                <Tag size="small" variant="light" theme="primary">
                  {t('settings.credential.fromEnv')}
                </Tag>
              ) : (
                <Tag size="small" variant="light">
                  {t('settings.credential.notConfigured')}
                </Tag>
              )}
              <ChevronDown
                size={14}
                style={{
                  color: 'var(--td-text-color-placeholder)',
                  transform: isEditing ? 'rotate(180deg)' : 'none',
                  transition: 'transform 150ms',
                }}
              />
            </button>

            {isEditing && (
              <div className="px-3 pb-3">
                <AgentCredentialEditor
                  agentId={item.agentId}
                  onSaved={() => {
                    onSaved?.();
                    void load();
                  }}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
