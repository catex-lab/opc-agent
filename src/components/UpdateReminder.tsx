/**
 * 全局更新提醒。
 *
 * 用户确认的口径（2026-11-28）：
 *   • 打开应用后若已有可用更新，**等空闲**再弹一次（正在跑回合/设置页/知识库
 *     开着时不硬弹），避免把一整轮工作打断；
 *   • 关掉弹窗只是关弹窗，**左下角图标继续留着**，直到更新完成、下一次
 *     检查回到 `latest`；
 *   • 「本次不弹」只取消**自动弹窗**，不隐藏图标。它是本次进程内的选择，
 *     重启后重新允许自动弹窗；想再看时随时点图标；
 *   • 复用主进程的 `UpdateState`，渲染层不自己检查版本、不自己记「已读」。
 *
 * 组件常挂载（不可见时返回 null），所以 `suppressRef` / `promptedRef` 能跨
 * 状态变化保留；只有 `latest` 之后才清空「这一版已经提示过」的标记。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Download, RefreshCw, RotateCcw, X } from 'lucide-react';
import { isUpdateReminderPhase, UPDATE_RELEASES_PAGE, type UpdateState } from '../../shared/update';
import { useUpdateState } from '../hooks/useUpdateState';
import { UpdateNotes } from './UpdateCard';
import { useTranslation } from '../i18n';

interface UpdateReminderProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 自动弹窗的门控：有回合在跑 / 其它浮层开着时为 true */
  blocked: boolean;
}

function formatSize(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '—';
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

function targetVersion(state: UpdateState): string {
  return state.release?.version || state.stagedVersion || '';
}

export function UpdateReminder({ open, onOpenChange, blocked }: UpdateReminderProps) {
  const { t } = useTranslation();
  const { api, state } = useUpdateState();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  /** 本次进程内是否跳过自动弹窗（点图标仍可打开） */
  const suppressRef = useRef(false);
  /** 已经为哪个版本弹过；防止 available → downloading → ready 反复弹 */
  const promptedRef = useRef<string | null>(null);

  const visible = state.supported && isUpdateReminderPhase(state.phase);
  const version = targetVersion(state);
  const { phase, release, progress, error } = state;

  useEffect(() => {
    if (!visible) {
      onOpenChange(false);
      promptedRef.current = null;
      return;
    }
    if (!version) return;
    // 用户手动从图标打开也算「这一版已经提示过」，关掉后不再自动弹第二次
    if (open) {
      promptedRef.current = version;
      return;
    }
    if (suppressRef.current || promptedRef.current === version) return;
    // 正忙时不弹；blocked 变回 false 后这个 effect 会重跑并补上那一次。
    if (blocked) return;
    promptedRef.current = version;
    onOpenChange(true);
  }, [visible, version, open, blocked, onOpenChange]);

  const close = useCallback(() => onOpenChange(false), [onOpenChange]);

  const closeForNow = useCallback(() => {
    suppressRef.current = true;
    onOpenChange(false);
  }, [onOpenChange]);

  useEffect(() => {
    if (!open || !visible) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusables = () => Array.from(
      dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
      ) ?? []
    );
    focusables()[0]?.focus();

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // 捕获阶段拦下：设置弹层也监听 Esc，不能让一次 Esc 关掉两层
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusables();
      if (!items.length) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialogRef.current?.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !dialogRef.current?.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      previous?.focus();
    };
  }, [open, visible, close]);

  const run = useCallback(async (fn: () => Promise<unknown>) => {
    setActionError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : t('settings.update.actionFailed'));
    } finally {
      setBusy(false);
    }
  }, [t]);

  const download = useCallback(() => {
    if (!api) return;
    void run(() => api.download());
  }, [api, run]);

  const install = useCallback(() => {
    if (!api) return;
    void run(async () => {
      const result = await api.quitAndInstall();
      if (!result?.ok) setActionError(result?.error ?? t('settings.update.cannotStart'));
    });
  }, [api, run, t]);

  if (!visible || !open) return null;

  return createPortal(
    <div
      className="tc-update-reminder-scrim"
      data-update-reminder-overlay
      onMouseDown={event => {
        event.stopPropagation();
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('updateReminder.title')}
        className="tc-dialog tc-update-reminder"
        data-update-reminder
        data-update-reminder-phase={phase}
      >
        <div className="tc-update-reminder-head">
          <span className="tc-update-reminder-icon" aria-hidden="true">
            <RefreshCw size={18} strokeWidth={2} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="tc-update-reminder-title">{t('updateReminder.title')}</p>
            <p className="tc-update-reminder-sub" data-update-reminder-version>
              {t('updateReminder.subtitle', { version: version || state.currentVersion })}
            </p>
          </div>
          <button
            type="button"
            className="tc-update-notes-close"
            aria-label={t('updateReminder.close')}
            title={t('updateReminder.close')}
            onClick={close}
            data-update-reminder-close
            data-dialog-close
          >
            <X size={16} strokeWidth={1.5} />
          </button>
        </div>

        <div className="tc-update-reminder-body tc-scroll-fade">
          {phase === 'downloading' && (
            <div className="tc-update-progress" data-update-reminder-progress>
              <div className="tc-update-text">
                <Download size={14} />
                {t('settings.update.downloading', { percent: progress?.percent ?? 0 })}
                <span className="tc-update-dim">
                  {formatSize(progress?.received)} / {formatSize(progress?.total)}
                </span>
              </div>
              <div className="tc-update-bar">
                <span style={{ width: `${progress?.percent ?? 0}%` }} />
              </div>
            </div>
          )}

          {phase === 'ready' && (
            <p className="tc-update-text" data-update-reminder-ready>
              <RotateCcw size={14} />
              {t('settings.update.ready', { version: version })}
            </p>
          )}

          {phase === 'available' && release && (
            <p className="tc-update-reminder-size">
              {release.requiresFull
                ? t('settings.update.fullPackage', { size: formatSize(release.fullSize) })
                : t('settings.update.codeLayer', { size: formatSize(release.size) })}
            </p>
          )}

          {error ? (
            <p className="tc-update-note tc-update-note--error">
              <AlertCircle size={14} />
              {error.message}
            </p>
          ) : null}

          {actionError ? <p className="tc-update-note tc-update-note--error">{actionError}</p> : null}

          {release?.notes ? (
            <div className="tc-update-reminder-notes" data-update-reminder-notes>
              <UpdateNotes markdown={release.notes} />
            </div>
          ) : null}
        </div>

        <div className="tc-update-reminder-actions">
          {phase === 'available' && release?.requiresFull ? (
            <a
              href={release.fullUrl || UPDATE_RELEASES_PAGE}
              target="_blank"
              rel="noreferrer"
              className="tc-btn-brand"
              data-update-reminder-full
            >
              <Download size={14} />
              {t('settings.update.downloadFull')}
            </a>
          ) : phase === 'available' ? (
            <button
              type="button"
              className="tc-btn-brand"
              onClick={download}
              disabled={busy || !api}
              data-update-reminder-download
            >
              <Download size={14} />
              {t('settings.update.download')}
            </button>
          ) : null}

          {phase === 'ready' && (
            <button
              type="button"
              className="tc-btn-brand"
              onClick={install}
              disabled={busy || !api}
              data-update-reminder-install
            >
              <RotateCcw size={14} />
              {t('settings.update.restart')}
            </button>
          )}

          <button
            type="button"
            className="tc-btn-secondary"
            onClick={closeForNow}
            data-update-reminder-later
          >
            {t('updateReminder.later')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default UpdateReminder;
