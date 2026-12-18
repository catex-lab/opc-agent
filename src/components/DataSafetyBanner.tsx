/**
 * 启动隔离横幅（P0-10）。
 *
 * 启动时发现 chat.db 损坏并隔离后，旧数据被完整搬进 `data/corrupt-<时间戳>/`，
 * 应用用新空库继续运行 —— 如果没有横幅，用户只会看到「聊天记录全没了」，
 * 以为数据被删了。横幅在应用顶部提示隔离事实、目录位置与抢救指引，
 * 并提供「查看数据与备份」入口；可手动关闭（本次会话内不再出现）。
 */
import { useEffect, useState } from 'react';
import { ShieldAlert, X } from 'lucide-react';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { TcButton } from './TcButton';

interface BootQuarantine {
  dir: string;
  at: string;
  detail: string;
  moved: string[];
}

export function DataSafetyBanner({ onOpenSettings }: { onOpenSettings: () => void }) {
  const { t } = useTranslation();
  const [info, setInfo] = useState<BootQuarantine | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await api.get('/api/db-safety');
        if (!res.ok) return;
        const data = (await res.json()) as { bootQuarantine?: BootQuarantine | null };
        if (!cancelled && data.bootQuarantine) setInfo(data.bootQuarantine);
      } catch {
        /* 横幅失败不影响主流程 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (!info || dismissed) return null;

  return (
    <div
      role="alert"
      data-datasafety-banner
      className="flex items-center gap-2 px-3 py-2 text-body"
      style={{
        backgroundColor: 'var(--td-warning-color-1, var(--tc-surface-chrome))',
        borderBottom: '1px solid var(--td-warning-color, var(--tc-border))',
        color: 'var(--td-text-color-primary)',
      }}
    >
      <ShieldAlert size={16} aria-hidden style={{ color: 'var(--td-warning-color)' }} />
      <div className="min-w-0 flex-1">
        <div style={{ fontWeight: 'var(--tc-fw-bold)' }}>{t('settings.data.bannerTitle')}</div>
        <div className="text-secondary" data-datasafety-banner-dir>
          {t('settings.data.bannerBody').replace('{dir}', info.dir)}
        </div>
      </div>
      <TcButton
        intent="secondary"
        onClick={() => {
          setDismissed(true);
          onOpenSettings();
        }}
      >
        {t('settings.data.bannerAction')}
      </TcButton>
      <TcButton
        intent="text"
        shape="circle"
        aria-label={t('settings.data.bannerDismiss')}
        icon={<X size={14} />}
        onClick={() => setDismissed(true)}
      />
    </div>
  );
}
