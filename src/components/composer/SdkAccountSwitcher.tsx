/**
 * SDK 快捷账号切换胶囊（Claude Code / Codex / WorkBuddy）。
 *
 * 只在当前单聊 Agent 支持 SDK 多账号时渲染：
 *   - 一键切换已保存的 OAuth 隔离账号或 API Key 账号；
 *   - 支持新增账号（OAuth 独立目录登录 / API Key + BaseURL）；
 *   - 切换或登录完成后触发模型与状态重探。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, KeyRound, LogIn, Plus, Trash2, User } from 'lucide-react';
import { api } from '../../api';
import { emitProfilesChanged } from '../../lib/credentialEvents';

interface SdkAccountView {
  id: string;
  label: string;
  mode: 'oauth' | 'apikey';
  isDefault: boolean;
  authenticated: boolean;
  maskedKey?: string;
  baseUrl?: string;
}

interface SdkAccountsResponse {
  supported: boolean;
  supportsApiKey: boolean;
  supportsOAuthLogin: boolean;
  active: string;
  accounts: SdkAccountView[];
}

export interface SdkAccountSwitcherProps {
  agentId?: string;
  disabled?: boolean;
}

/** 浮层宽度，与 ModelSelectPopup 的 PANEL_WIDTH 同值（300px）。 */
const PANEL_WIDTH = 300;

export function SdkAccountSwitcher({ agentId, disabled = false }: SdkAccountSwitcherProps) {
  const [data, setData] = useState<SdkAccountsResponse | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [newLabel, setNewLabel] = useState('');
  const [newMode, setNewMode] = useState<'oauth' | 'apikey'>('oauth');
  const [newKey, setNewKey] = useState('');
  const [newBaseUrl, setNewBaseUrl] = useState('');
  const [loginNote, setLoginNote] = useState<string | null>(null);

  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; bottom: number }>({ left: 0, bottom: 0 });

  const refresh = useCallback(async () => {
    if (!agentId) {
      setData(null);
      return;
    }
    try {
      const r = await api.get(`/api/sdk-accounts/${encodeURIComponent(agentId)}`);
      if (!r.ok) {
        setData(null);
        return;
      }
      const res = (await r.json()) as SdkAccountsResponse;
      if (res?.supported) {
        setData(res);
        setNewMode(res.supportsOAuthLogin ? 'oauth' : 'apikey');
      } else {
        setData(null);
      }
    } catch {
      setData(null);
    }
  }, [agentId]);

  useEffect(() => {
    setOpen(false);
    setAdding(false);
    setError(null);
    setLoginNote(null);
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (btnRef.current?.contains(t) || popRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!agentId || !data?.supported) return null;

  const activeAccount = data.accounts.find(a => a.id === data.active) ?? data.accounts[0];

  const toggleOpen = () => {
    if (disabled) return;
    if (!open && btnRef.current) {
      const rect = btnRef.current.getBoundingClientRect();
      setPos({
        left: Math.max(8, Math.min(rect.left, window.innerWidth - 310)),
        bottom: window.innerHeight - rect.top + 8,
      });
    }
    setOpen(v => !v);
    setError(null);
  };

  const handleSwitch = async (accountId: string) => {
    if (busy || accountId === data.active) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.post(`/api/sdk-accounts/${encodeURIComponent(agentId)}/switch`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId }),
      });
      const res = (await r.json()) as SdkAccountsResponse & { error?: string };
      if (!r.ok) throw new Error(res?.error || `HTTP ${r.status}`);
      setData(prev => (prev ? { ...prev, active: res.active, accounts: res.accounts } : prev));
      emitProfilesChanged(agentId);
      setOpen(false);
    } catch (err: any) {
      setError(err?.message || '切换账号失败');
    } finally {
      setBusy(false);
    }
  };

  const handleLogin = async (accountId: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setLoginNote(null);
    try {
      const r = await api.post(`/api/sdk-accounts/${encodeURIComponent(agentId)}/login`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId }),
      });
      if (!r.ok) {
        const body = (await r.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error || `HTTP ${r.status}`);
      }
      setLoginNote('已拉起独立登录进程，请在弹出的终端/浏览器中完成授权，完成后刷新状态。');
    } catch (err: any) {
      setError(err?.message || '启动登录失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCreate = async () => {
    if (busy) return;
    if (!newLabel.trim()) {
      setError('请输入账号名称');
      return;
    }
    if (newMode === 'apikey' && !newKey.trim()) {
      setError('请输入 API Key');
      return;
    }
    setBusy(true);
    setError(null);
    setLoginNote(null);
    try {
      const r = await api.post(`/api/sdk-accounts/${encodeURIComponent(agentId)}`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: newLabel.trim(),
          mode: newMode,
          ...(newMode === 'apikey'
            ? { apiKey: newKey.trim(), ...(newBaseUrl.trim() ? { baseUrl: newBaseUrl.trim() } : {}) }
            : {}),
        }),
      });
      const res = (await r.json()) as {
        active: string;
        account: SdkAccountView;
        accounts: SdkAccountView[];
        error?: string;
      };
      if (!r.ok) throw new Error(res?.error || `HTTP ${r.status}`);
      setData(prev => (prev ? { ...prev, active: res.active, accounts: res.accounts } : prev));
      emitProfilesChanged(agentId);
      setAdding(false);
      setNewLabel('');
      setNewKey('');
      setNewBaseUrl('');
      if (newMode === 'oauth' && data.supportsOAuthLogin) {
        const lr = await api.post(`/api/sdk-accounts/${encodeURIComponent(agentId)}/login`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: res.account.id }),
        });
        if (!lr.ok) {
          const lb = (await lr.json().catch(() => null)) as { error?: string } | null;
          throw new Error(lb?.error || `HTTP ${lr.status}`);
        }
        setLoginNote('已创建隔离账号并拉起登录，请完成授权后点击刷新。');
      }
    } catch (err: any) {
      setError(err?.message || '创建账号失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (accountId: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.delete(
        `/api/sdk-accounts/${encodeURIComponent(agentId)}/${encodeURIComponent(accountId)}`
      );
      const res = (await r.json()) as { active: string; accounts: SdkAccountView[]; error?: string };
      if (!r.ok) throw new Error(res?.error || `HTTP ${r.status}`);
      setData(prev => (prev ? { ...prev, active: res.active, accounts: res.accounts } : prev));
      emitProfilesChanged(agentId);
    } catch (err: any) {
      setError(err?.message || '删除账号失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={toggleOpen}
        disabled={disabled}
        data-tip="切换 SDK 账号"
        data-sdk-account-trigger
        className="flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs transition-colors hover:bg-black/5 dark:hover:bg-white/5 disabled:opacity-50"
        style={{ color: 'var(--td-text-color-secondary)' }}
      >
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{
            backgroundColor: activeAccount?.authenticated
              ? 'var(--td-success-color)'
              : 'var(--td-warning-color)',
          }}
        />
        <User size={13} />
        <span className="max-w-[84px] truncate">{activeAccount?.label ?? '默认账号'}</span>
        <ChevronDown size={12} />
      </button>

      {open &&
        createPortal(
          <div
            ref={popRef}
            className="tc-glass fixed z-[65] rounded-xl p-2.5 shadow-popup"
            style={{
              // 宽度与 ModelSelectPopup 同一口径（PANEL_WIDTH），走内联值而不是
              // Tailwind 任意值 —— 设计闸门 [J] 对几何任意值是棘轮，只许减不许增。
              width: PANEL_WIDTH,
              left: pos.left,
              bottom: pos.bottom,
              border: '1px solid var(--tc-glass-border)',
              color: 'var(--td-text-color-primary)',
            }}
            data-sdk-account-popover
          >
            <div className="mb-2 flex items-center justify-between px-1">
              <span className="text-xs font-medium" style={{ color: 'var(--td-text-color-secondary)' }}>
                账号切换（{data.accounts.length}）
              </span>
              <button
                type="button"
                onClick={() => void refresh()}
                className="text-caption hover:underline"
                style={{ color: 'var(--td-brand-color)' }}
              >
                刷新状态
              </button>
            </div>

            <div className="max-h-52 space-y-1 overflow-y-auto">
              {data.accounts.map(acc => {
                const isActive = acc.id === data.active;
                return (
                  <div
                    key={acc.id}
                    className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-black/5 dark:hover:bg-white/5"
                    style={isActive ? { backgroundColor: 'var(--td-brand-color-light)' } : undefined}
                  >
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleSwitch(acc.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{
                          backgroundColor: acc.authenticated
                            ? 'var(--td-success-color)'
                            : 'var(--td-warning-color)',
                        }}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 text-xs font-medium">
                          <span className="truncate">{acc.label}</span>
                          {acc.mode === 'apikey' && <KeyRound size={11} className="shrink-0 opacity-70" />}
                        </div>
              <div className="truncate text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                          {acc.mode === 'apikey'
                            ? `${acc.maskedKey || 'API Key'}${acc.baseUrl ? ` · ${acc.baseUrl}` : ''}`
                            : acc.authenticated
                              ? 'OAuth 已登录'
                              : '未登录'}
                        </div>
                      </div>
                      {isActive && <Check size={14} style={{ color: 'var(--td-brand-color)' }} />}
                    </button>

                    <div className="flex shrink-0 items-center gap-1">
                      {acc.mode === 'oauth' && data.supportsOAuthLogin && !acc.authenticated && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleLogin(acc.id)}
                          data-tip="登录此账号" aria-label="登录此账号"
                          className="rounded p-1 hover:bg-black/10 dark:hover:bg-white/10"
                          style={{ color: 'var(--td-brand-color)' }}
                        >
                          <LogIn size={13} />
                        </button>
                      )}
                      {!acc.isDefault && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleDelete(acc.id)}
                          data-tip="删除账号" aria-label="删除账号"
                          className="rounded p-1 opacity-60 hover:opacity-100"
                          style={{ color: 'var(--td-error-color)' }}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {error && (
            <div className="mt-2 rounded-md px-2 py-1 text-caption" style={{ color: 'var(--td-error-color)' }}>
                {error}
              </div>
            )}
            {loginNote && (
            <div className="mt-2 rounded-md px-2 py-1 text-caption" style={{ color: 'var(--td-brand-color)' }}>
                {loginNote}
              </div>
            )}

            {adding ? (
              <div
                className="mt-2 space-y-2 border-t pt-2"
                style={{ borderColor: 'var(--td-component-border)' }}
              >
                <input
                  type="text"
                  value={newLabel}
                  onChange={e => setNewLabel(e.target.value)}
                  placeholder="账号备注（如：工作号 / 中转Key）"
                  className="w-full rounded-md border px-2 py-1 text-xs outline-none"
                  style={{
                    borderColor: 'var(--td-component-border)',
                    backgroundColor: 'transparent',
                  }}
                />
                {data.supportsApiKey && data.supportsOAuthLogin && (
              <div className="flex gap-1.5 text-caption">
                    <button
                      type="button"
                      onClick={() => setNewMode('oauth')}
                      className="flex-1 rounded-md border px-2 py-1"
                      style={{
                        borderColor: newMode === 'oauth' ? 'var(--td-brand-color)' : 'var(--td-component-border)',
                        color: newMode === 'oauth' ? 'var(--td-brand-color)' : 'var(--td-text-color-secondary)',
                      }}
                    >
                      OAuth 独立登录
                    </button>
                    <button
                      type="button"
                      onClick={() => setNewMode('apikey')}
                      className="flex-1 rounded-md border px-2 py-1"
                      style={{
                        borderColor: newMode === 'apikey' ? 'var(--td-brand-color)' : 'var(--td-component-border)',
                        color: newMode === 'apikey' ? 'var(--td-brand-color)' : 'var(--td-text-color-secondary)',
                      }}
                    >
                      API Key 模式
                    </button>
                  </div>
                )}
                {newMode === 'apikey' && (
                  <>
                    <input
                      type="password"
                      value={newKey}
                      onChange={e => setNewKey(e.target.value)}
                      placeholder="API Key"
                      className="w-full rounded-md border px-2 py-1 text-xs outline-none"
                      style={{
                        borderColor: 'var(--td-component-border)',
                        backgroundColor: 'transparent',
                      }}
                    />
                    <input
                      type="text"
                      value={newBaseUrl}
                      onChange={e => setNewBaseUrl(e.target.value)}
                      placeholder="Base URL（可选，中转站地址）"
                      className="w-full rounded-md border px-2 py-1 text-xs outline-none"
                      style={{
                        borderColor: 'var(--td-component-border)',
                        backgroundColor: 'transparent',
                      }}
                    />
                  </>
                )}
                <div className="flex justify-end gap-1.5">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setAdding(false)}
                    className="rounded-md px-2.5 py-1 text-xs"
                    style={{ color: 'var(--td-text-color-secondary)' }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleCreate()}
                    className="rounded-md px-2.5 py-1 text-xs text-white"
                    style={{ backgroundColor: 'var(--td-brand-color)' }}
                  >
                    {newMode === 'oauth' && data.supportsOAuthLogin ? '创建并登录' : '保存并切换'}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setAdding(true);
                  setError(null);
                }}
                className="mt-2 flex w-full items-center justify-center gap-1 rounded-lg border-t pt-2 text-xs hover:opacity-80"
                style={{
                  borderColor: 'var(--td-component-border)',
                  color: 'var(--td-brand-color)',
                }}
              >
                <Plus size={13} />
                添加账号
              </button>
            )}
          </div>,
          document.body
        )}
    </>
  );
}
