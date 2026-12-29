/**
 * 设置 → 远程访问（方案 §8.2 / 批次 2）。
 *
 * 管四件事：中继配置与连接状态、配对码与权限三开关、已配对远程端（吊销）、
 * 审计日志；外加首次登记设备公钥的命令与四种部署方式速查。
 *
 * 边界（方案 §1）：这里不接收中继管理员令牌（只留在用户自己的服务器上），
 * 不展示设备私钥，不新开任何本地端口（只有出站 WSS 由服务端发起）。
 */
import { useEffect, useState } from 'react';
import { MessagePlugin, Popconfirm, Switch } from 'tdesign-react';
import { Check, ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { TcButton } from './TcButton';
import { useTranslation, type MessageKey } from '../i18n';
import { api } from '../api';
import {
  EMPTY_REMOTE_RELAY_STATE,
  formatRelayTime,
  notifyRemoteRelayChanged,
  permissionLabels,
  useRemoteRelaySnapshot,
  type RelayConnectionStatus,
  type RelayPermissionsView,
  type RemoteRelayStateView,
} from '../remoteRelayState';

const STATUS_META: Record<RelayConnectionStatus, { key: MessageKey; color: string }> = {
  unconfigured: { key: 'settings.remoteRelay.statusUnconfigured', color: 'var(--td-text-color-placeholder)' },
  disabled: { key: 'settings.remoteRelay.statusDisabled', color: 'var(--td-text-color-placeholder)' },
  connecting: { key: 'settings.remoteRelay.statusConnecting', color: 'var(--td-warning-color)' },
  connected: { key: 'settings.remoteRelay.statusConnected', color: 'var(--td-success-color)' },
  reconnecting: { key: 'settings.remoteRelay.statusReconnecting', color: 'var(--td-warning-color)' },
  error: { key: 'settings.remoteRelay.statusError', color: 'var(--td-error-color)' },
};

const PERM_ROWS: Array<{
  key: keyof RelayPermissionsView;
  labelKey: MessageKey;
  descKey: MessageKey;
}> = [
  { key: 'read', labelKey: 'settings.remoteRelay.permRead', descKey: 'settings.remoteRelay.permReadDesc' },
  { key: 'dispatch', labelKey: 'settings.remoteRelay.permDispatch', descKey: 'settings.remoteRelay.permDispatchDesc' },
  { key: 'approve', labelKey: 'settings.remoteRelay.permApprove', descKey: 'settings.remoteRelay.permApproveDesc' },
];

const DEPLOY_ROWS: Array<{ titleKey: MessageKey; descKey: MessageKey }> = [
  { titleKey: 'settings.remoteRelay.deployDocker', descKey: 'settings.remoteRelay.deployDockerDesc' },
  { titleKey: 'settings.remoteRelay.deployVps', descKey: 'settings.remoteRelay.deployVpsDesc' },
  { titleKey: 'settings.remoteRelay.deployRailway', descKey: 'settings.remoteRelay.deployRailwayDesc' },
  { titleKey: 'settings.remoteRelay.deployAltare', descKey: 'settings.remoteRelay.deployAltareDesc' },
  { titleKey: 'settings.remoteRelay.deployServ00', descKey: 'settings.remoteRelay.deployServ00Desc' }, // secret-scan:ignore i18n 键名（部署平台名），不是密钥
];

const SECURITY_KEYS: MessageKey[] = [
  'settings.remoteRelay.securityOwnServer',
  'settings.remoteRelay.securityNoCloud',
  'settings.remoteRelay.securityPcOff',
  'settings.remoteRelay.securityCode',
];

const CARD_STYLE = {
  backgroundColor: 'var(--td-bg-color-container)',
  border: '1px solid var(--tc-edge)',
};

const CARD = 'rounded-lg px-3 py-2';

function typeLabelKey(type: string): MessageKey {
  const t = (type || '').toLowerCase();
  if (t === 'muse') return 'settings.remoteRelay.typeMuse';
  if (t === 'office' || t === '3d-office' || t === '3doffice') return 'settings.remoteRelay.typeOffice';
  return 'settings.remoteRelay.typeGeneric';
}

function formatPairCode(code: string): string {
  const clean = code.replace(/[^A-Za-z0-9]/g, '');
  if (clean.length === 8) return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  return code;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  return false;
}

export function RemoteRelaySettings() {
  const { t } = useTranslation();
  const { state, loading, error, refresh, applySnapshot } = useRemoteRelaySnapshot(4000);

  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [pairRelayId, setPairRelayId] = useState('');
  const [now, setNow] = useState(() => Date.now());

  // 配对码倒计时：只在这一秒的刷新里重渲染，不依赖轮询
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const applyServerState = (data: Record<string, unknown>) => {
    if (data && typeof data === 'object' && data.state) applySnapshot(data.state);
    notifyRemoteRelayChanged();
  };

  /** 写操作统一出口：校验 res.ok、套用返回的 state、出错弹提示 */
  const runAction = async (
    key: string,
    request: () => Promise<Response>,
    okMessage?: string,
    failKey: MessageKey = 'settings.remoteRelay.actionFailed'
  ): Promise<Record<string, unknown> | null> => {
    setBusy(key);
    try {
      const res = await request();
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        const msg = typeof data.error === 'string' && data.error ? data.error : t(failKey);
        MessagePlugin.error(msg);
        return null;
      }
      applyServerState(data);
      if (okMessage) MessagePlugin.success(okMessage);
      return data;
    } catch {
      MessagePlugin.error(t(failKey));
      return null;
    } finally {
      setBusy(null);
    }
  };

  const handleSaveRelay = async () => {
    const target = url.trim();
    if (!target) {
      MessagePlugin.warning(t('settings.remoteRelay.relayUrlRequired'));
      return;
    }
    const data = await runAction(
      'save-relay',
      () =>
        api.post('/api/remote-relay/relays', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: target,
            ...(name.trim() ? { name: name.trim() } : {}),
          }),
        }),
      t('settings.remoteRelay.added'),
      'settings.remoteRelay.addFailed'
    );
    if (data) {
      setName('');
      setUrl('');
      setTestResult(null);
    }
  };

  const handleTest = async () => {
    const target = url.trim() || state.relay?.url || '';
    if (!target) {
      MessagePlugin.warning(t('settings.remoteRelay.testUrlRequired'));
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.post('/api/remote-relay/test', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: target }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
      const ok = res.ok && data.ok === true;
      setTestResult({
        ok,
        text: typeof data.message === 'string' && data.message ? data.message : t(ok ? 'settings.remoteRelay.testOk' : 'settings.remoteRelay.testFailed'),
      });
    } catch {
      setTestResult({ ok: false, text: t('settings.remoteRelay.testFailed') });
    } finally {
      setTesting(false);
    }
  };

  const handleToggleEnabled = async (next: boolean) => {
    if (!state.configured) {
      MessagePlugin.warning(t('settings.remoteRelay.switchNoRelay'));
      return;
    }
    await runAction(
      'toggle-enabled',
      () =>
        api.put('/api/remote-relay/enabled', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: next }),
        }),
      t(next ? 'settings.remoteRelay.enabledOn' : 'settings.remoteRelay.enabledOff')
    );
  };

  /** 单条中继启停：多条已启用的中继并行在线（方案 §14.2） */
  const handleToggleRelay = async (relayId: string, next: boolean) => {
    await runAction(
      `toggle-relay-${relayId}`,
      () =>
        api.patch(`/api/remote-relay/relays/${encodeURIComponent(relayId)}`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: next }),
        }),
      t(next ? 'settings.remoteRelay.enabledOn' : 'settings.remoteRelay.enabledOff')
    );
  };

  const handleActivate = async (relayId: string) => {
    await runAction(
      `activate-${relayId}`,
      () => api.post(`/api/remote-relay/relays/${encodeURIComponent(relayId)}/activate`, {}),
      t('settings.remoteRelay.activated'),
      'settings.remoteRelay.activateFailed'
    );
  };

  const handleDeleteRelay = async (relayId: string) => {
    await runAction(
      `delete-${relayId}`,
      () => api.delete(`/api/remote-relay/relays/${encodeURIComponent(relayId)}`),
      t('settings.remoteRelay.deleted'),
      'settings.remoteRelay.deleteFailed'
    );
  };

  const handlePermToggle = async (key: keyof RelayPermissionsView, next: boolean) => {
    const permissions: RelayPermissionsView = { ...state.pairPermissions, [key]: next };
    const data = await runAction(
      `perm-${key}`,
      () =>
        api.put('/api/remote-relay/pair-permissions', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(permissions),
        }),
      t('settings.remoteRelay.permSaved'),
      'settings.remoteRelay.permSaveFailed'
    );
    if (data && key === 'approve' && next) {
      MessagePlugin.warning(t('settings.remoteRelay.permApproveWarn'));
    }
  };

  const handleGenerateCode = async (relayId = '') => {
    if (!state.pairPermissions.read && !state.pairPermissions.dispatch && !state.pairPermissions.approve) {
      MessagePlugin.warning(t('settings.remoteRelay.pairNeedPerm'));
      return;
    }
    setBusy('pair-code');
    try {
      const res = await api.post('/api/remote-relay/pair-code', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(relayId ? { relayId } : {}),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || data.ok !== true) {
        const msg = typeof data.error === 'string' && data.error ? data.error : t('settings.remoteRelay.pairFailed');
        MessagePlugin.error(msg);
        return;
      }
      await refresh();
      notifyRemoteRelayChanged();
    } catch {
      MessagePlugin.error(t('settings.remoteRelay.pairFailed'));
    } finally {
      setBusy(null);
    }
  };

  const handleRevoke = async (clientId: string) => {
    await runAction(
      `revoke-${clientId}`,
      () => api.post(`/api/remote-relay/clients/${encodeURIComponent(clientId)}/revoke`, {}),
      t('settings.remoteRelay.revoked'),
      'settings.remoteRelay.revokeFailed'
    );
  };

  const handleCopy = async (text: string, tag: string) => {
    const ok = await copyToClipboard(text);
    if (!ok) {
      MessagePlugin.error(t('settings.remoteRelay.copyFailed'));
      return;
    }
    setCopied(tag);
    window.setTimeout(() => {
      setCopied(current => (current === tag ? null : current));
    }, 1500);
  };

  const statusMeta = STATUS_META[state.status] ?? STATUS_META.unconfigured;
  const pairCode = state.pairCode && state.pairCode.expiresAt > now ? state.pairCode : null;
  const remainSec = pairCode ? Math.max(0, Math.ceil((pairCode.expiresAt - now) / 1000)) : 0;
  const remainText = t('settings.remoteRelay.pairExpiresIn', {
    n: Math.floor(remainSec / 60),
    s: String(remainSec % 60).padStart(2, '0'),
  });

  const permLabels = {
    read: t('settings.remoteRelay.permRead'),
    dispatch: t('settings.remoteRelay.permDispatch'),
    approve: t('settings.remoteRelay.permApprove'),
  };
  const permText = (permissions: RelayPermissionsView): string => {
    const parts = permissionLabels(permissions, permLabels);
    return parts.length ? parts.join(' / ') : t('settings.remoteRelay.permNone');
  };

  const keyProtectionText =
    state.keyProtection === 'encrypted'
      ? t('settings.remoteRelay.keyEncrypted')
      : state.keyProtection === 'plaintext'
        ? t('settings.remoteRelay.keyPlaintext')
        : t('settings.remoteRelay.keyNone');

  const connectedRelays = state.relays.filter(r => r.enabled && r.status === 'connected');
  const canGenerateCode = state.enabled && connectedRelays.length > 0;
  const pairTargetId = connectedRelays.some(r => r.id === pairRelayId) ? pairRelayId : '';

  return (
    <section data-remote-relay-settings>
      <h2 className="tc-settings-heading">{t('settings.section.remote')}</h2>

      <div className="space-y-8">
        {/* ── 中继连接 ───────────────────────────────────────────── */}
        <div>
          <h3 className="tc-settings-group-title">{t('settings.remoteRelay.groupConnection')}</h3>

          <div
            className="mb-2 flex items-center justify-between gap-3 rounded-lg px-3 py-2"
            style={{ backgroundColor: 'var(--td-bg-color-secondarycontainer)' }}
            data-remote-status
            data-remote-status-state={state.status}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ backgroundColor: statusMeta.color }}
                data-remote-status-dot
              />
              <div className="min-w-0">
                <div className="text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                  {t(statusMeta.key)}
                </div>
                <div className="tc-hint break-words">
                  {state.detail || t('settings.remoteRelay.switchHint')}
                </div>
              </div>
            </div>
            <Switch
              value={state.enabled}
              disabled={!state.configured || busy !== null}
              onChange={v => void handleToggleEnabled(v === true)}
              aria-label={t('settings.remoteRelay.switchLabel')}
            />
          </div>
          <p className="tc-hint mb-3">{t('settings.remoteRelay.switchHint')}</p>

          {/* 新增中继 */}
          <div className="mb-2">
            <label className="mb-1 block text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              {t('settings.remoteRelay.relayName')}
            </label>
            <input
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder={t('settings.remoteRelay.relayNamePlaceholder')}
              spellCheck={false}
              data-remote-name
              className="tc-input h-8 w-full px-3 text-body"
            />
          </div>
          <div className="mb-2">
            <label className="mb-1 block text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              {t('settings.remoteRelay.relayUrl')}
            </label>
            <div className="flex items-center gap-2">
              <input
                value={url}
                onChange={e => setUrl(e.target.value)}
                placeholder={t('settings.remoteRelay.relayUrlPlaceholder')}
                spellCheck={false}
                data-remote-url
                className="tc-input h-8 min-w-0 flex-1 px-3 font-mono text-body"
              />
              <TcButton onClick={() => void handleTest()} disabled={testing} data-remote-test>
                {testing ? t('settings.remoteRelay.testing') : t('settings.remoteRelay.test')}
              </TcButton>
              <TcButton
                intent="primary"
                onClick={() => void handleSaveRelay()}
                disabled={busy !== null}
                data-remote-save
              >
                {t('settings.remoteRelay.add')}
              </TcButton>
            </div>
            <p className="tc-hint mt-1">{t('settings.remoteRelay.relayUrlHint')}</p>
            {testResult && (
              <p
                className="tc-hint mt-1"
                style={{ color: testResult.ok ? 'var(--td-success-color)' : 'var(--td-error-color)' }}
                data-remote-test-result={testResult.ok ? 'ok' : 'fail'}
              >
                {testResult.text}
              </p>
            )}
          </div>

          {/* 已保存的中继（多条并行在线，逐条启停） */}
          <div data-remote-relays>
            {state.relays.length === 0 ? (
              <p className="tc-hint">{t('settings.remoteRelay.relaysEmpty')}</p>
            ) : (
              <>
                <p className="tc-hint mb-1">{t('settings.remoteRelay.multiRelayHint')}</p>
                <div className="flex flex-col gap-1">
                  {state.relays.map(relay => {
                    const rMeta = STATUS_META[relay.status] ?? STATUS_META.unconfigured;
                    return (
                      <div
                        key={relay.id}
                        className={`${CARD} flex flex-col gap-2`}
                        style={CARD_STYLE}
                        data-remote-relay-row={relay.id}
                      >
                        <div className="flex items-center gap-2">
                          <span
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{ backgroundColor: rMeta.color }}
                            data-remote-relay-dot={relay.id}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                                {relay.name}
                              </span>
                              {relay.active && (
                                <span className="tc-chip is-active" data-remote-relay-active>
                                  {t('settings.remoteRelay.activeBadge')}
                                </span>
                              )}
                              {relay.keyProtection === 'plaintext' && (
                                <span className="tc-chip">{t('settings.remoteRelay.relayKeyPlaintext')}</span>
                              )}
                            </div>
                            <div
                              className="truncate font-mono text-caption"
                              style={{ color: 'var(--td-text-color-secondary)' }}
                            >
                              {relay.url}
                            </div>
                            <div className="tc-hint">
                              {t(rMeta.key)}
                              {relay.detail ? ` · ${relay.detail}` : ''}
                            </div>
                          </div>
                          <Switch
                            value={relay.enabled}
                            disabled={busy !== null}
                            onChange={v => void handleToggleRelay(relay.id, v === true)}
                            aria-label={t('settings.remoteRelay.relayToggle')}
                            data-remote-relay-toggle={relay.id}
                          />
                          {!relay.active && (
                            <TcButton
                              onClick={() => void handleActivate(relay.id)}
                              disabled={busy !== null}
                              data-remote-activate={relay.id}
                            >
                              {t('settings.remoteRelay.activate')}
                            </TcButton>
                          )}
                          <Popconfirm
                            content={t('settings.remoteRelay.deleteConfirm')}
                            onConfirm={() => void handleDeleteRelay(relay.id)}
                          >
                            <TcButton intent="danger" disabled={busy !== null} data-remote-delete={relay.id}>
                              {t('settings.remoteRelay.delete')}
                            </TcButton>
                          </Popconfirm>
                        </div>
                        {relay.registerCommand && (
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="truncate font-mono text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                              {t('settings.remoteRelay.deviceId')}: {relay.deviceId}
                            </span>
                            <TcButton
                              intent="text"
                              onClick={() => void handleCopy(relay.registerCommand, `register-${relay.id}`)}
                              data-remote-relay-copy-register={relay.id}
                            >
                              {copied === `register-${relay.id}`
                                ? t('settings.remoteRelay.copied')
                                : t('settings.remoteRelay.relayCopyRegister')}
                            </TcButton>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>

          {/* 首次登记设备公钥：命令只给用户自己复制到中继服务器执行 */}
          {state.registerHint && (
            <div className={`${CARD} mt-3`} style={CARD_STYLE} data-remote-register-hint>
              <div className="flex items-center justify-between gap-2">
                <div className="text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                  {t('settings.remoteRelay.registerTitle')}
                </div>
                <TcButton
                  intent="text"
                  onClick={() => void handleCopy(state.registerHint!.command, 'register')}
                  data-remote-copy-register
                >
                  {copied === 'register' ? t('settings.remoteRelay.copied') : t('settings.remoteRelay.copy')}
                </TcButton>
              </div>
              <p className="tc-hint mb-1">{t('settings.remoteRelay.registerHint')}</p>
              <div className="mb-1 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                {t('settings.remoteRelay.deviceId')}:{' '}
                <code className="font-mono" data-remote-device-id>
                  {state.registerHint.deviceId}
                </code>
              </div>
              <code
                className="block whitespace-pre-wrap break-all rounded-md p-2 font-mono text-caption"
                style={{ backgroundColor: 'var(--td-bg-color-component)', color: 'var(--td-text-color-primary)' }}
                data-remote-register-command
              >
                {state.registerHint.command}
              </code>
            </div>
          )}
        </div>

        {/* ── 配对与权限 ─────────────────────────────────────────── */}
        <div>
          <h3 className="tc-settings-group-title">{t('settings.remoteRelay.groupPairing')}</h3>
          <p className="tc-hint mb-2">{t('settings.remoteRelay.permHint')}</p>

          <div className="flex flex-col gap-1">
            {PERM_ROWS.map(row => (
              <div
                key={row.key}
                className={`${CARD} flex items-center justify-between gap-3`}
                style={CARD_STYLE}
                data-remote-perm={row.key}
              >
                <div className="min-w-0">
                  <div className="text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                    {t(row.labelKey)}
                  </div>
                  <div className="tc-hint">{t(row.descKey)}</div>
                </div>
                <Switch
                  value={state.pairPermissions[row.key]}
                  disabled={busy !== null}
                  onChange={v => void handlePermToggle(row.key, v === true)}
                  aria-label={t(row.labelKey)}
                />
              </div>
            ))}
          </div>

          {state.pairPermissions.approve && (
            <p
              className="mt-2 rounded-lg px-3 py-2 text-caption"
              style={{
                border: '1px solid var(--td-warning-color)',
                color: 'var(--td-text-color-primary)',
              }}
              data-remote-approve-warning
            >
              {t('settings.remoteRelay.permApproveWarn')}
            </p>
          )}

          {connectedRelays.length > 1 && (
            <div className="mt-3 flex items-center gap-2">
              <label className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                {t('settings.remoteRelay.pairRelayLabel')}
              </label>
              <select
                value={pairTargetId}
                onChange={e => setPairRelayId(e.target.value)}
                className="tc-input h-8 px-2 text-body"
                data-remote-pair-relay
              >
                <option value="">{connectedRelays[0]?.name}{connectedRelays.length > 1 ? ` +${connectedRelays.length - 1}` : ''}</option>
                {connectedRelays.map(r => (
                  <option key={r.id} value={r.id}>{r.name}（{r.url}）</option>
                ))}
              </select>
            </div>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <TcButton
              intent="primary"
              onClick={() => void handleGenerateCode(pairTargetId)}
              disabled={busy !== null || !canGenerateCode}
              data-remote-pair-code-btn
            >
              {busy === 'pair-code'
                ? t('settings.remoteRelay.pairGenerating')
                : t('settings.remoteRelay.pairGenerate')}
            </TcButton>
            {pairCode && (
              <div className="flex items-center gap-2" data-remote-pair-code>
                <code
                  className="rounded-lg px-3 py-1 font-mono text-title tracking-widest"
                  style={{ backgroundColor: 'var(--td-bg-color-component)', color: 'var(--td-text-color-primary)' }}
                  data-remote-pair-code-value
                >
                  {formatPairCode(pairCode.code)}
                </code>
                <span
                  className="text-caption tabular-nums"
                  style={{ color: 'var(--td-text-color-secondary)' }}
                  data-remote-pair-code-countdown
                >
                  {remainText}
                </span>
                <TcButton
                  intent="text"
                  onClick={() => void handleCopy(pairCode.code, 'pair')}
                  data-remote-copy-pair
                >
                  {copied === 'pair' ? t('settings.remoteRelay.copied') : t('settings.remoteRelay.copy')}
                </TcButton>
              </div>
            )}
          </div>
          <p className="tc-hint mt-1">
            {canGenerateCode
              ? t('settings.remoteRelay.pairCodeHint')
              : t('settings.remoteRelay.pairNeedConnected')}
          </p>
          {pairCode && (
            <p className="tc-hint mt-1" data-remote-pair-code-label>
              {pairCode.relayName ? `${t('settings.remoteRelay.pairCodeFor', { name: pairCode.relayName })} · ` : ''}
              {t('settings.remoteRelay.pairCodeLabel')}
            </p>
          )}
        </div>

        {/* ── 已配对远程端 ───────────────────────────────────────── */}
        <div>
          <h3 className="tc-settings-group-title">{t('settings.remoteRelay.groupClients')}</h3>
          {state.clients.length === 0 ? (
            <p className="tc-hint">{t('settings.remoteRelay.clientsEmpty')}</p>
          ) : (
            <div className="flex flex-col gap-1" data-remote-clients>
              {state.clients.map(client => {
                const revoked = client.revokedAt !== null;
                const stateColor = revoked
                  ? 'var(--td-text-color-placeholder)'
                  : client.online
                    ? 'var(--td-success-color)'
                    : 'var(--td-warning-color)';
                return (
                  <div
                    key={client.clientId}
                    className={`${CARD} flex items-center gap-2`}
                    style={CARD_STYLE}
                    data-remote-client={client.clientId}
                  >
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: stateColor }} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                          {client.name || client.clientId}
                        </span>
                        <span className="tc-chip">{t(typeLabelKey(client.type))}</span>
                      </div>
                      <div className="tc-hint break-words">
                        {revoked
                          ? t('settings.remoteRelay.clientRevoked')
                          : client.online
                            ? t('settings.remoteRelay.clientOnline')
                            : t('settings.remoteRelay.clientOffline')}
                        {' · '}
                        {permText(client.permissions)}
                        {' · '}
                        {t('settings.remoteRelay.clientLastSeen', { time: formatRelayTime(client.lastSeenAt, now) })}
                      </div>
                    </div>
                    {!revoked && (
                      <Popconfirm
                        content={t('settings.remoteRelay.revokeConfirm')}
                        onConfirm={() => void handleRevoke(client.clientId)}
                      >
                        <TcButton intent="danger" disabled={busy !== null} data-remote-revoke={client.clientId}>
                          {t('settings.remoteRelay.revoke')}
                        </TcButton>
                      </Popconfirm>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* ── 部署中继（折叠） ───────────────────────────────────── */}
        <div>
          <h3 className="tc-settings-group-title">{t('settings.remoteRelay.groupDeploy')}</h3>
          <p className="tc-hint mb-2">{t('settings.remoteRelay.deployIntro')}</p>
          <button
            type="button"
            onClick={() => setGuideOpen(v => !v)}
            aria-expanded={guideOpen}
            className="flex items-center gap-1 text-body"
            style={{ color: 'var(--td-brand-color)' }}
            data-remote-deploy-toggle
          >
            {guideOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            {t('settings.remoteRelay.deployToggle')}
          </button>
          {guideOpen && (
            <div className="mt-2 flex flex-col gap-2" data-remote-deploy-guide>
              {DEPLOY_ROWS.map(row => (
                <div key={row.titleKey} className={CARD} style={CARD_STYLE}>
                  <div className="text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                    {t(row.titleKey)}
                  </div>
                  <p className="tc-hint">{t(row.descKey)}</p>
                </div>
              ))}
              <p className="tc-hint">{t('settings.remoteRelay.deployBoundary')}</p>
            </div>
          )}
        </div>

        {/* ── 操作记录（最近 100 条，不含消息正文） ───────────────── */}
        <div>
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="tc-settings-group-title tc-settings-group-title--inline">
              {t('settings.remoteRelay.groupAudit')}
            </h3>
            <TcButton intent="text" onClick={() => void refresh()} data-remote-audit-refresh>
              <span className="flex items-center gap-1">
                <RefreshCw size={12} />
                {t('settings.remoteRelay.auditRefresh')}
              </span>
            </TcButton>
          </div>
          <p className="tc-hint mb-2">{t('settings.remoteRelay.auditNoBody')}</p>
          {error && (
            <p className="tc-hint mb-2" style={{ color: 'var(--td-error-color)' }} data-remote-load-error>
              {t('settings.remoteRelay.loadFailed')}
            </p>
          )}
          {state.audit.length === 0 ? (
            <p className="tc-hint">{loading ? t('settings.remoteRelay.statusConnecting') : t('settings.remoteRelay.auditEmpty')}</p>
          ) : (
            <div className="flex flex-col gap-1" data-remote-audit-list>
              {state.audit.slice(0, 100).map((entry, index) => (
                <div
                  key={`${entry.ts}-${index}`}
                  className={`${CARD} flex items-start gap-2`}
                  style={CARD_STYLE}
                  data-remote-audit-row={entry.command}
                >
                  <span
                    className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: entry.ok ? 'var(--td-success-color)' : 'var(--td-error-color)' }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2">
                      <span className="text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                        {entry.clientName}
                      </span>
                      <code className="font-mono text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                        {entry.command}
                      </code>
                      <span
                        className="text-caption"
                        style={{ color: entry.ok ? 'var(--td-success-color)' : 'var(--td-error-color)' }}
                      >
                        {entry.ok ? t('settings.remoteRelay.auditOk') : t('settings.remoteRelay.auditFail')}
                      </span>
                    </div>
                    <div className="tc-hint break-all">{entry.summary}</div>
                  </div>
                  <span
                    className="shrink-0 tabular-nums text-caption"
                    style={{ color: 'var(--td-text-color-secondary)' }}
                  >
                    {formatRelayTime(entry.ts, now)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* ── 安全提示（固定文案） ───────────────────────────────── */}
        <div>
          <h3 className="tc-settings-group-title">{t('settings.remoteRelay.groupSecurity')}</h3>
          <ul className="flex flex-col gap-1" data-remote-security>
            {SECURITY_KEYS.map(key => (
              <li
                key={key}
                className="flex items-start gap-2 text-body"
                style={{ color: 'var(--td-text-color-secondary)' }}
              >
                <Check size={14} className="mt-0.5 shrink-0" style={{ color: 'var(--td-success-color)' }} />
                <span>{t(key)}</span>
              </li>
            ))}
          </ul>
          <p className="tc-hint mt-2" data-remote-key-protection={state.keyProtection}>
            {keyProtectionText}
          </p>
        </div>
      </div>
    </section>
  );
}

export default RemoteRelaySettings;

/** 供测试/诊断读取默认值（保持与 Hook 初值一致） */
export const REMOTE_RELAY_EMPTY_STATE: RemoteRelayStateView = EMPTY_REMOTE_RELAY_STATE;
