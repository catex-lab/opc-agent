/**
 * B1：「最近删除」回收站面板（设置 → 最近删除）。
 *
 * ## 为什么必须有这个入口
 *
 * B1 的删除改成了「先快照再删、保留 30 天」。但恢复接口存在 ≠ 用户找得到：
 * 删除确认框写着「30 天内可恢复」，如果界面上没有任何地方能恢复，
 * 这句话就是**对用户说谎**。所以这个面板不是锦上添花，是 B1 的收尾。
 *
 * ## 为什么只做「恢复」，不做「永久删除」
 *
 * 用户点删除时的意图已经表达过了；这里再多一个「彻底删除」按钮，
 * 只会多一次误点机会。条目 30 天后自然过期，不需要人管。
 *
 * ## 数据来源
 *
 * `GET /api/trash` 返回 `{ items: [{ id, kind, sessionId, label, messageCount, deletedAt, expiresAt }] }`。
 * `label` 是**干净的标题**（消息类原本拼在后面的「· N 条消息」由服务端拆成
 * `messageCount`，见 `server/trash.ts` 的 `viewOf`）；剩余天数一律按服务端
 * 给的 `expiresAt` 算 —— 前端不自己算保留期，否则改了
 * `OPC_TRASH_RETENTION_DAYS` 界面就会说谎（页头「保留 N 天」也是从条目的
 * `deletedAt → expiresAt` 反推的，不是写死 30）。
 *
 * ## 版面（2026-12-14 改版）
 *
 * 页头（标题 + 数量 + 保留期）→ 说明 → 工具条（搜索 / 类型分段 / 排序）→
 * 列表 / 空态 / 无结果态。样式在 TrashPanel.css，只服务这一个面板。
 * 行内元信息 = `删除于 MM-DD HH:mm · 还剩 N 天`：3 天以内转警示色并加圆点，
 * 不足一天改文案「今天到期」转危险色 —— 不只靠颜色表达紧迫度。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loading, MessagePlugin } from 'tdesign-react';
import { TcButton } from './TcButton';
import { Trash2, RotateCcw, Search, X, ArrowDownUp, CircleCheck } from 'lucide-react';
import { api } from '../api';
import { httpErrorText } from '../lib/http-error';
import { useTranslation } from '../i18n';
import './TrashPanel.css';

interface TrashItem {
  id: string;
  kind: 'session' | 'messages';
  sessionId: string;
  /** 干净标题（不含「· N 条消息」后缀） */
  label: string;
  /** 仅 kind === 'messages' 有值：那次删掉的消息条数 */
  messageCount?: number | null;
  deletedAt: string;
  expiresAt: string;
}

type Urgency = 'normal' | 'warn' | 'danger';
type KindFilter = 'all' | 'session' | 'messages';
type SortMode = 'recent' | 'expiring';

const DAY_MS = 86_400_000;
/** 剩余不足一天 = 「今天到期」（danger）；≤3 天 = warn；其余 normal。 */
export function expiryOf(expiresAt: string, now = Date.now()): { days: number; urgency: Urgency } {
  const ms = new Date(expiresAt).getTime() - now;
  if (!Number.isFinite(ms)) return { days: 0, urgency: 'danger' };
  if (ms <= DAY_MS) return { days: 0, urgency: 'danger' };
  const days = Math.ceil(ms / DAY_MS);
  return { days, urgency: days <= 3 ? 'warn' : 'normal' };
}

/** 删除时间显示成「MM-DD HH:mm」（本地时区）。保留期内不会跨年太久，不显示年份。 */
export function formatDeletedAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 保留天数从条目的 deletedAt → expiresAt 反推（服务端按同一保留期写）。 */
function retentionOf(items: TrashItem[]): number | null {
  const first = items[0];
  if (!first) return null;
  const ms = new Date(first.expiresAt).getTime() - new Date(first.deletedAt).getTime();
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.round(ms / DAY_MS);
}

const KINDS: Array<{ key: KindFilter; labelKey: 'settings.trash.filterAll' | 'settings.trash.filterSession' | 'settings.trash.filterMessages' }> = [
  { key: 'all', labelKey: 'settings.trash.filterAll' },
  { key: 'session', labelKey: 'settings.trash.filterSession' },
  { key: 'messages', labelKey: 'settings.trash.filterMessages' },
];

export function TrashPanel() {
  const { t } = useTranslation();
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<KindFilter>('all');
  const [sort, setSort] = useState<SortMode>('recent');
  const [notice, setNotice] = useState<{ id: number; title: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.get('/api/trash');
      if (!res.ok) {
        setError(httpErrorText(res.status));
        setItems([]);
        return;
      }
      const data = (await res.json()) as { items?: TrashItem[] };
      setItems(Array.isArray(data.items) ? data.items : []);
      setError(null);
    } catch {
      setError(httpErrorText(500));
      setItems([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 成功反馈 2.6s 后自动消失。连续恢复时重置计时（notice 换了 id）。
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const restore = useCallback(
    async (item: TrashItem) => {
      setBusy(item.id);
      try {
        const res = await api.post(`/api/trash/${item.id}/restore`);
        if (res.ok) {
          // 旧快照可能只恢复了会话本体（编排配置丢了）——服务端带 degraded 标记，
          // 必须如实提示，不能只报「已恢复」让用户以为完整回来了。
          const data = (await res.json().catch(() => ({}))) as { degraded?: boolean };
          // 先从本地列表移除这一行（用户立刻看到「救回来了」），再以服务端为准重拉。
          setItems(prev => (prev ? prev.filter(i => i.id !== item.id) : prev));
          if (data.degraded) {
            MessagePlugin.warning(t('settings.trash.degraded'));
          } else {
            setNotice({ id: Date.now(), title: item.label });
          }
          // 恢复后会话列表要重拉才有这条 —— 用一个显式事件通知外层，
          // 不在这里直接 import 会话 hook（设置页不该依赖聊天状态）。
          window.dispatchEvent(new CustomEvent('opc:sessions-changed'));
          await load();
          return;
        }
        if (res.status === 409) {
          // 业务冲突：同名会话已被重建。这不是故障，措辞不能像报错。
          MessagePlugin.warning(t('settings.trash.conflict'));
          await load();
          return;
        }
        if (res.status === 410) {
          // 已过保留期（服务端按 expires_at 判的）。说明「为什么没了」，
          // 别让用户以为是 bug；同时重拉列表让这条从界面上消失。
          MessagePlugin.warning(t('settings.trash.expired'));
          await load();
          return;
        }
        MessagePlugin.error(httpErrorText(res.status));
        await load();
      } catch {
        MessagePlugin.error(httpErrorText(500));
      } finally {
        setBusy(null);
      }
    },
    [load, t]
  );

  const trimmedQuery = query.trim();
  const hasFilter = trimmedQuery.length > 0 || kind !== 'all';

  const filtered = useMemo(() => {
    if (!items) return [];
    const q = trimmedQuery.toLowerCase();
    const next = items.filter(item => {
      if (kind !== 'all' && item.kind !== kind) return false;
      if (q && !item.label.toLowerCase().includes(q)) return false;
      return true;
    });
    // 按最近删除 = deletedAt 降序（与服务端默认一致）；按即将到期 = expiresAt 升序
    next.sort((a, b) => {
      const ta = new Date(sort === 'recent' ? a.deletedAt : a.expiresAt).getTime();
      const tb = new Date(sort === 'recent' ? b.deletedAt : b.expiresAt).getTime();
      return sort === 'recent' ? tb - ta : ta - tb;
    });
    return next;
  }, [items, trimmedQuery, kind, sort]);

  if (items === null) {
    /* 2026-12-23：加载态/错误态也挂分区标题 —— 与其余分区一致，不出现「先空白再跳出标题」。 */
    return (
      <div>
        <h2 className="tc-settings-heading">{t('settings.section.trash')}</h2>
        <div className="flex items-center justify-center py-10">
          <Loading size="small" />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div>
        <h2 className="tc-settings-heading">{t('settings.section.trash')}</h2>
        <p data-trash-error style={{ color: 'var(--td-error-color)' }}>
          {error}
        </p>
      </div>
    );
  }

  const total = items.length;
  const countText = hasFilter
    ? t('settings.trash.countFiltered', { m: filtered.length, n: total })
    : t('settings.trash.count', { n: total });
  const retention = retentionOf(items);

  return (
    <div className="tc-trash" data-trash-root>
      <div className="tc-trash-head">
        <div className="tc-trash-head-main">
          <h2 className="tc-settings-heading tc-settings-heading--inline">{t('settings.section.trash')}</h2>
          <span className="tc-trash-count" data-trash-count>
            {countText}
          </span>
        </div>
        {retention !== null && (
          <span className="tc-trash-retention" data-trash-retention>
            {t('settings.trash.retention', { n: retention })}
          </span>
        )}
      </div>

      <p className="tc-trash-hint">{t('settings.trash.hint')}</p>

      {items.length > 0 && (
        <div className="tc-trash-tools">
          <div className="tc-trash-search-wrap">
            <Search size={14} className="tc-trash-search-icon" aria-hidden />
            <input
              data-trash-search
              type="text"
              className="tc-input tc-trash-search"
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key !== 'Escape' || !query) return;
                // 搜索框里的 Esc 只清搜索词，不顺手把整个设置页关掉（App 的 Esc 是关页面）
                e.stopPropagation();
                e.preventDefault();
                setQuery('');
              }}
              placeholder={t('settings.trash.searchPlaceholder')}
              aria-label={t('settings.trash.searchPlaceholder')}
            />
            {query.length > 0 && (
              <button
                type="button"
                data-trash-search-clear
                className="tc-trash-search-clear"
                onClick={() => setQuery('')}
                data-tip={t('settings.trash.searchClear')}
                aria-label={t('settings.trash.searchClear')}
              >
                <X size={12} aria-hidden />
              </button>
            )}
          </div>

          <div className="tc-trash-seg" role="group" aria-label={t('settings.trash.filterLabel')}>
            {KINDS.map(({ key, labelKey }) => (
              <button
                key={key}
                type="button"
                data-trash-filter={key}
                className="tc-trash-seg-btn"
                aria-pressed={kind === key}
                onClick={() => setKind(key)}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>

          <TcButton
            intent="secondary"
            data-trash-sort
            data-tip={t('settings.trash.sortHint')}
            icon={<ArrowDownUp size={14} aria-hidden />}
            onClick={() => setSort(s => (s === 'recent' ? 'expiring' : 'recent'))}
          >
            {sort === 'recent' ? t('settings.trash.sortRecent') : t('settings.trash.sortExpiring')}
          </TcButton>
        </div>
      )}

      {notice && (
        <div className="tc-trash-notice" role="status" data-trash-notice>
          <CircleCheck size={14} className="tc-trash-notice-icon" aria-hidden />
          <span>{t('settings.trash.restoredTitle', { title: notice.title })}</span>
        </div>
      )}

      {items.length === 0 ? (
        // 空态要说明「删除的东西会来这里」，否则用户以为功能不存在
        <div className="tc-trash-state" data-trash-empty>
          <Trash2 size={28} className="tc-trash-state-icon" aria-hidden />
          <p className="tc-trash-state-text">{t('settings.trash.empty')}</p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="tc-trash-state" data-trash-no-results>
          <Search size={28} className="tc-trash-state-icon" aria-hidden />
          <p className="tc-trash-state-text">
            {trimmedQuery
              ? t('settings.trash.noResults', { query: trimmedQuery })
              : t('settings.trash.noResultsPlain')}
          </p>
          <TcButton
            intent="secondary"
            data-trash-clear-filters
            onClick={() => {
              setQuery('');
              setKind('all');
            }}
          >
            {t('settings.trash.clearFilters')}
          </TcButton>
        </div>
      ) : (
        <div className="tc-trash-list" data-trash-list>
          {filtered.map(item => {
            const exp = expiryOf(item.expiresAt);
            const deletedAtText = formatDeletedAt(item.deletedAt);
            const expiryText =
              exp.days === 0 ? t('settings.trash.today') : t('settings.trash.daysLeft', { n: exp.days });
            const metaText = [deletedAtText ? t('settings.trash.deletedAt', { time: deletedAtText }) : '', expiryText]
              .filter(Boolean)
              .join(' · ');
            return (
              <div
                key={item.id}
                data-trash-item
                data-trash-kind={item.kind}
                className="tc-trash-row"
              >
                <div className="tc-trash-row-main">
                  <div className="tc-trash-row-titleline">
                    <span className="tc-trash-row-title" data-tip={item.label}>
                      {item.label}
                    </span>
                    {item.kind === 'messages' && typeof item.messageCount === 'number' && (
                      <span className="tc-trash-badge" data-trash-badge>
                        {t('settings.trash.messageCount', { n: item.messageCount })}
                      </span>
                    )}
                  </div>
                  <div className="tc-trash-meta" data-urgency={exp.urgency}>
                    {exp.urgency !== 'normal' && <span className="tc-trash-dot" aria-hidden />}
                    <span>{metaText}</span>
                  </div>
                </div>
                <TcButton
                  intent="secondary"
                  className="tc-trash-row-action"
                  data-trash-restore={item.id}
                  loading={busy === item.id}
                  disabled={busy !== null && busy !== item.id}
                  icon={<RotateCcw size={14} aria-hidden />}
                  onClick={() => void restore(item)}
                >
                  {t('settings.trash.restore')}
                </TcButton>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
