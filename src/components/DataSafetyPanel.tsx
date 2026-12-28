/**
 * 设置 → 数据与备份（P0-07 / P0-10 / V25-P1-1）。
 *
 * ## 这一页解决什么
 *
 * 1. **自动备份看不见**：`data/backups/` 里有没有备份、最近一次什么时候、
 *    保留几份、上次备份有没有失败 —— 以前全靠猜。这里从 `/api/db-safety`
 *    读真实状态展示，不写死数字（保留份数由服务端 `BACKUP_RETENTION` 给出）。
 * 2. **隔离坏库完全不可见**：B1 早就实现了「损坏就隔离 + 新库启动」，
 *    但隔离目录只有 stderr 日志里提一句，用户在界面上看不到任何痕迹。
 *    这里列出全部隔离目录、时间、文件与抢救指引。
 *
 * 文案口径：只说事实（备份在哪、保留几份、隔离了什么），不承诺「已修复」——
 * 隔离策略本身就是「绝不原地修」。
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { TcButton } from './TcButton';
import { Button as UiButton } from './ui';
import { PathRow } from './PathRow';
import { RefreshCw, Database, ShieldAlert } from 'lucide-react';

interface BackupRecord {
  name: string;
  file: string;
  size: number;
  at: string;
  reason: string;
}

interface BackupStatus {
  retention: number;
  dir: string;
  backups: BackupRecord[];
  lastBackupAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

interface CorruptArchive {
  dir: string;
  at: string;
  files: string[];
}

interface SafetyData {
  corruptArchives: CorruptArchive[];
  bootQuarantine: { dir: string; at: string; detail: string; moved: string[] } | null;
  backup: BackupStatus;
}

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function DataSafetyPanel() {
  const { t } = useTranslation();
  const [data, setData] = useState<SafetyData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const res = await api.get('/api/db-safety');
      if (!res.ok) {
        setError(`HTTP ${res.status}`);
        return;
      }
      const json = (await res.json()) as SafetyData;
      // 形状校验：缺 backup/corruptArchives 时走错误态，不让一个空对象把整个设置页炸进 ErrorBoundary
      if (
        !json ||
        typeof json !== 'object' ||
        !json.backup ||
        !Array.isArray(json.corruptArchives) ||
        !Array.isArray(json.backup.backups)
      ) {
        setError('invalid-response');
        return;
      }
      setData(json);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (error) {
    return (
      <div data-datasafety-root>
        <h2 className="tc-settings-heading">{t('settings.section.data')}</h2>
        {/* 2026-12-22（整改单 2.5）：裸红字改为统一错误态（状态色图标 + 一句人话 + 重试按钮）。 */}
        <div className="tc-error-state" data-datasafety-load-error>
          <ShieldAlert size={18} strokeWidth={1.8} aria-hidden="true" />
          <div className="tc-error-state-body">
            <p className="tc-error-state-msg">{t('settings.data.loadError')}</p>
            <TcButton intent="secondary" icon={<RefreshCw size={14} />} onClick={() => void load()}>
              {t('settings.data.refresh')}
            </TcButton>
          </div>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div data-datasafety-root>
        <h2 className="tc-settings-heading">{t('settings.section.data')}</h2>
        <p className="tc-about-quiet">{t('settings.data.loading')}</p>
      </div>
    );
  }

  const { backup, corruptArchives, bootQuarantine } = data;

  return (
    <div className="tc-about-v3" data-datasafety-root>
      <div className="tc-settings-heading-row">
        <h2 className="tc-settings-heading">{t('settings.section.data')}</h2>
        {/* 2026-12-22（设计走查·设置页）：右上刷新走 UI Kit 的 ghost 档 ——
            无底无框、图标文字固定 6px，替代原先的 TDesign 文字档按钮。
            点击仍调用同一个 load()，禁用态与 busy 语义不变。 */}
        <UiButton variant="ghost" disabled={busy} onClick={() => void load()}>
          <RefreshCw size={14} className={busy ? 'tc-update-spin' : undefined} />
          {t('settings.data.refresh')}
        </UiButton>
      </div>

      {bootQuarantine && (
        <section className="tc-about-zone" data-datasafety-boot-quarantine>
          <div className="tc-about-eyebrow">
            <ShieldAlert size={14} aria-hidden />
            {t('settings.data.bootQuarantineTitle')}
          </div>
          <p className="tc-about-quiet">{t('settings.data.bootQuarantineBody').replace('{dir}', bootQuarantine.dir)}</p>
        </section>
      )}

      <section className="tc-about-zone" data-datasafety-backup>
        <div className="tc-about-eyebrow">
          <Database size={14} aria-hidden />
          {t('settings.data.backupTitle')}
        </div>
        <p className="tc-about-quiet">
          {t('settings.data.backupHint').replace('{n}', String(backup.retention))}
        </p>
        <div className="tc-about-rows">
          <div className="tc-about-row" data-datasafety-last-backup>
            <span className="tc-about-row-label">{t('settings.data.lastBackup')}</span>
            <span className="tc-about-row-meta">
              {backup.lastBackupAt ? fmtTime(backup.lastBackupAt) : t('settings.data.neverBackedUp')}
            </span>
          </div>
          <PathRow
            className="tc-about-row"
            data-datasafety-backup-dir=""
            label={t('settings.data.backupDir')}
            path={backup.dir}
          />
          {backup.lastError && (
            <div className="tc-about-row" data-datasafety-backup-error>
              <span className="tc-about-row-label" style={{ color: 'var(--td-error-color)' }}>
                {t('settings.data.lastError')}
              </span>
              <span className="tc-about-row-meta" style={{ color: 'var(--td-error-color)' }}>
                {backup.lastError}
                {backup.lastErrorAt ? ` · ${fmtTime(backup.lastErrorAt)}` : ''}
              </span>
            </div>
          )}
        </div>

        <div data-datasafety-backup-list>
          {backup.backups.length === 0 ? (
            <p className="tc-about-empty" data-datasafety-backup-empty>
              {t('settings.data.noBackups')}
            </p>
          ) : (
            backup.backups.map(b => (
              /* 2026-12-21（设计走查 P1）：主次翻转 —— 时间与文件名是主信息，
                 触发原因降级成一枚徽标，大小固定右对齐、等宽数字。 */
              <div className="tc-about-row" key={b.name} data-backup-item={b.name}>
                <span className="tc-about-row-label shrink-0 tabular-nums">{fmtTime(b.at)}</span>
                <span
                  className="min-w-0 flex-1 truncate font-mono text-caption"
                  style={{ color: 'var(--tc-text-caption)' }}
                  data-tip={b.name}
                >
                  {b.name}
                </span>
                <span
                  className="shrink-0 rounded px-1.5 py-0.5 text-caption"
                  style={{
                    color: 'var(--td-text-color-secondary)',
                    backgroundColor: 'var(--tc-fill-selected)',
                  }}
                >
                  {t(`settings.data.reason.${b.reason}` as Parameters<typeof t>[0])}
                </span>
                <span
                  className="w-16 shrink-0 text-right text-caption tabular-nums"
                  style={{ color: 'var(--tc-text-caption)' }}
                >
                  {fmtSize(b.size)}
                </span>
              </div>
            ))
          )}
        </div>
      </section>

      <section className="tc-about-zone" data-datasafety-corrupt>
        <div className="tc-about-eyebrow">
          <ShieldAlert size={14} aria-hidden />
          {t('settings.data.corruptTitle')}
        </div>
        <p className="tc-about-quiet">{t('settings.data.corruptHint')}</p>
        {corruptArchives.length === 0 ? (
          <p className="tc-about-empty" data-datasafety-corrupt-empty>
            {t('settings.data.corruptNone')}
          </p>
        ) : (
          <div data-datasafety-corrupt-list>
            {corruptArchives.map(a => (
              <div className="tc-about-row" key={a.dir} data-corrupt-item={a.dir}>
                <span className="tc-about-row-label">{fmtTime(a.at)}</span>
                <span className="tc-about-row-meta">
                  {a.dir}
                  {a.files.length > 0 ? ` · ${a.files.join(', ')}` : ''}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
