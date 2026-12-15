/**
 * 升级失败站内信面板（2026-11-29 夜）。
 *
 * 左下角铃铛只在有未读时出现；点开列出失败条目（标题 + 脱敏原因 + 时间），
 * 每条可单条已读、底部「全部已读 / 清空」。面板只负责展示与调用 hook 暴露的
 * 动作，不自己抓取数据（见 useUpgradeStatus）。
 *
 * 打开面板即把当前所有未读标记已读 —— 站内信是「看过即处理」，不需要像
 * 权限审批那样逐条答复。关闭面板不撤销已读。
 */
import { useEffect, useRef } from 'react';
import { useModalA11y } from '../hooks/useModalA11y';
import { createPortal } from 'react-dom';
import { Bell, CheckCheck, Trash2, X } from 'lucide-react';
import { useTranslation } from '../i18n';
import type { UpgradeNotice } from '../hooks/useUpgradeStatus';
import { TcButton } from './TcButton';

interface UpgradeNoticePanelProps {
  open: boolean;
  notices: UpgradeNotice[];
  onClose: () => void;
  onMarkRead: (id?: string) => void;
  onClearAll: () => void;
}

function ago(iso: string, now: number): string {
  const diff = Math.max(0, now - new Date(iso).getTime());
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  return `${Math.floor(hour / 24)} 天前`;
}

export function UpgradeNoticePanel({
  open,
  notices,
  onClose,
  onMarkRead,
  onClearAll,
}: UpgradeNoticePanelProps) {
  const { t } = useTranslation();
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalA11y({ open, onClose, initialFocus: '[data-dialog-close]' });
  const now = Date.now();

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    // 打开即全部已读（看过即处理）
    if (notices.some(n => !n.read)) onMarkRead();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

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
        aria-label={t('upgrade.notice.title')}
        data-upgrade-notice-panel
        ref={dialogRef}
        className="tc-dialog tc-dialog-large flex w-[min(520px,100%)] flex-col overflow-hidden rounded-2xl"
      >
        <div
          className="flex h-[64px] shrink-0 items-center justify-between px-5"
          style={{ borderBottom: '1px solid var(--tc-divider)' }}
        >
          <div className="flex items-center gap-2">
            <Bell size={18} style={{ color: 'var(--td-text-color-primary)' }} />
            <h3 className="text-body-lg font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
              {t('upgrade.notice.title')}
            </h3>
          </div>
          <button
            ref={closeRef}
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

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3" data-upgrade-notice-list>
          {notices.length === 0 ? (
            <p className="py-8 text-center text-body" style={{ color: 'var(--td-text-color-placeholder)' }}>
              {t('upgrade.notice.empty')}
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {notices.map(n => (
                <li
                  key={n.id}
                  className="rounded-lg px-3 py-2.5"
                  style={{
                    backgroundColor: 'var(--td-bg-color-secondarycontainer)',
                    borderLeft: n.read ? '2px solid transparent' : '2px solid var(--td-warning-color)',
                  }}
                  data-upgrade-notice={n.id}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                      {n.title}
                    </span>
                    <span className="shrink-0 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                      {ago(n.createdAt, now)}
                    </span>
                  </div>
                  <p className="mt-1 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                    {n.body}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>

        {notices.length > 0 && (
          <div
            className="flex shrink-0 items-center justify-end gap-2 px-5 py-3"
            style={{ borderTop: '1px solid var(--tc-divider)' }}
          >
            <TcButton onClick={onClearAll} data-upgrade-notice-clear>
              <Trash2 size={14} className="mr-1 inline" />
              {t('upgrade.notice.clear')}
            </TcButton>
            <TcButton onClick={() => onMarkRead()} data-upgrade-notice-readall>
              <CheckCheck size={14} className="mr-1 inline" />
              {t('upgrade.notice.readAll')}
            </TcButton>
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}
