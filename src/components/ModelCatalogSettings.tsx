import { useCallback, useEffect, useRef, useState } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { TcButton } from './TcButton';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { useTranslation, type MessageKey, type Translate } from '../i18n';
import { api } from '../api';
import { httpErrorText } from '../lib/http-error';
import { sortAgents } from '../agentSort';

/**
 * 「模型清单」设置分区。
 *
 * ## 为什么需要这个入口
 *
 * 模型菜单不是一张内置表 —— 它是运行时从各 Agent 自己的 CLI/SDK 枚举出来的，
 * 结果在内存 + `data/model-catalog.json` 里缓存 **24 小时**。
 * 官方上新模型后，最坏情况下用户要等一天才能看见，而界面上**没有任何地方**
 * 能说明这件事、也没有任何办法催它一下。
 *
 * 这一屏补三件事：
 *   1. **可见** —— 每个 Agent 枚举到几条、上次是什么时候枚举的；
 *   2. **可看** —— 行可展开：所有 Agent 都显示与聊天菜单同源的模型名
 *      （WorkBuddy 走 /api/models，其余走 /api/agents/:id/models，只读），
 *      枚举来源折在展开区，不占主表列；
 *   3. **可催** —— 一个「刷新」按钮，作废两套缓存后重新枚举。
 *
 * ## 交互取舍
 *
 * - **打开不触发枚举**：`GET /api/model-catalog` 只读内存状态。设置页一打开
 *   就跑一遍 `qodercli`（7.5s）会让人以为界面卡死。真枚举只在点按钮时发生。
 * - **必须给 loading**：刷新要跑三个 CLI + 建一次 SDK 会话，实测 10~15s。
 *   没有 loading 的话用户会连点，或者以为按钮坏了。
 * - **如实显示「尚未枚举」**：WorkBuddy 走 SDK，没取过就是「尚未枚举」，
 *   不写成「0 个模型」——那会被读成「这个 Agent 没有模型」。
 */

interface AcpDiscoveryView {
  /** auth_required：还没登录（不是没模型，也不是枚举失败） */
  state: 'not-yet' | 'ok' | 'empty' | 'error' | 'auth_required';
  source: string;
  count: number;
  probedAt: number;
  note?: string;
  /** 只读展示用：Hermes 有清单但客户端不可切，不能混进聊天菜单 */
  models?: Array<{ modelId?: string; name?: string; verified?: boolean }>;
}

interface CatalogSummary {
  /** 这轮枚举完成的时间戳（0 = 还没枚举过） */
  fetchedAt: number;
  /** agentId → 枚举到几条 */
  counts: Record<string, number>;
  /** agentId → 本轮枚举失败原因（脱敏后的展示文本；成功重试后为空） */
  issues?: Record<string, { reason: string; at: number }>;
  /** WorkBuddy 的 SDK 清单条数（0 表示还没取过，不是「没有模型」） */
  workbuddyCount?: number;
  /** ACP 现场发现：与 CLI 目录平级，打开本页不触发会话 */
  acpDiscovery?: Record<string, AcpDiscoveryView>;
  /** 仅刷新接口返回：WorkBuddy 重取的结果 */
  workbuddy?: { count: number; error?: string };
  /** 仅刷新接口返回：本次耗时 */
  tookMs?: number;
}

/** 固定顺序。来源原文（命令行 / SDK 方法名）不占主表列 —— 收进展开区的
 * 悬停 title，界面只显示人话（sourceKey）。 */
const CATALOG_AGENTS: Array<{
  id: string;
  label: string;
  source: string;
  sourceKey: MessageKey;
}> = [
  { id: 'opencode', label: 'OpenCode', source: 'opencode models', sourceKey: 'settings.models.sourceCli' },
  { id: 'qoder', label: 'Qoder', source: 'qodercli --list-models', sourceKey: 'settings.models.sourceCli' },
  { id: 'qoder-cn', label: 'Qoder CN', source: 'qoderclicn --list-models', sourceKey: 'settings.models.sourceCli' },
  { id: 'codex', label: 'Codex', source: 'codex debug models', sourceKey: 'settings.models.sourceCli' },
  { id: 'cursor', label: 'Cursor', source: 'cursor-agent models', sourceKey: 'settings.models.sourceCli' },
  { id: 'pi', label: 'Pi', source: 'pi --list-models', sourceKey: 'settings.models.sourceCli' },
];

/**
 * ACP 现场发现不是 CLI 枚举：清单来自真实 session/new / config_option_update，
 * 所以打开本页不会为它起进程；没建立过会话时如实显示「尚未枚举」。
 */
const ACP_CATALOG_AGENTS: Array<{
  id: string;
  label: string;
  source: string;
  sourceKey: MessageKey;
}> = [
  {
    id: 'hermes',
    label: 'Hermes',
    source: 'ACP session/new / config_option_update（只读展示）',
    sourceKey: 'settings.models.sourceAcp',
  },
  {
    id: 'deepseek-harness',
    label: 'DeepSeek Harness',
    source: 'ACP session/new / config_option_update（可切换）',
    sourceKey: 'settings.models.sourceAcp',
  },
];

const LABELS: Record<string, string> = {
  opencode: 'OpenCode',
  qoder: 'Qoder',
  'qoder-cn': 'Qoder CN',
  codex: 'Codex',
  cursor: 'Cursor',
  pi: 'Pi',
  workbuddy: 'WorkBuddy',
  hermes: 'Hermes',
  'deepseek-harness': 'DeepSeek Harness',
};

function labelOf(id: string): string {
  return LABELS[id] ?? id;
}

/** 相对时间：只说到「分钟/小时/天」，不显示精确时刻（那需要时区与格式化的取舍） */
function relTime(ts: number, t: Translate): string {
  if (!ts) return t('settings.models.never');
  const diff = Date.now() - ts;
  if (diff < 60_000) return t('settings.models.justNow');
  if (diff < 3_600_000) return t('settings.models.minAgo', { n: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return t('settings.models.hourAgo', { n: Math.floor(diff / 3_600_000) });
  return t('settings.models.dayAgo', { n: Math.floor(diff / 86_400_000) });
}

interface ModelCatalogSettingsProps {
  /** 刷新成功后通知父级重取模型列表（否则模型菜单还是旧的） */
  onRefreshed?: () => void;
}

interface ModelNameEntry {
  modelId: string;
  name: string;
  verified?: boolean;
}

interface DetailState {
  loading: boolean;
  error: boolean;
  models: ModelNameEntry[] | null;
}

export function ModelCatalogSettings({ onRefreshed }: ModelCatalogSettingsProps) {
  const { t } = useTranslation();
  const [data, setData] = useState<CatalogSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // T6-1（b 方案）：行可展开。展开的行 id（null = 全部收起）。
  const [expanded, setExpanded] = useState<string | null>(null);
  // 目录接口只报条数，模型名走与聊天菜单同源的接口：WorkBuddy 用 /api/models，
  // 其余 Agent 用 /api/agents/:id/models（都是只读，不会触发枚举）。
  // 展开时才拉一次，刷新后整块作废；epoch 防止刷新后旧请求写回新状态。
  const [details, setDetails] = useState<Record<string, DetailState>>({});
  const detailEpoch = useRef(0);

  const load = useCallback(async () => {
    try {
      const res = await api.get('/api/model-catalog');
      if (!res.ok) throw new Error(httpErrorText(res.status));
      setData((await res.json()) as CatalogSummary);
      setError(null);
    } catch (err) {
      setError((err as Error).message || t('settings.models.loadFailedShort'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = async () => {
    setRefreshing(true);
    try {
      const res = await api.post('/api/model-catalog/refresh');
      const json = (await res.json()) as CatalogSummary & { error?: string };
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      setData(json);
      setError(null);
      // 刷新后目录重算过，展开区缓存的模型名也作废，下次展开重新拉
      detailEpoch.current += 1;
      setDetails({});

      const parts = Object.entries(json.counts ?? {}).map(
        ([id, n]) => `${labelOf(id)} ${n}`
      );
      if (json.workbuddy && !json.workbuddy.error) {
        parts.push(`WorkBuddy ${json.workbuddy.count}`);
      }
      // 失败项必须进 toast：只把「没取到」显示成 0 个，用户会以为刷新成功。
      const failed = Object.entries(json.issues ?? {}).map(
        ([id, issue]) => `${labelOf(id)}：${issue.reason}`
      );
      MessagePlugin.success(
        failed.length
          ? t('settings.models.refreshedWithIssues', {
              parts: parts.join(' · '),
              issues: failed.join(' · '),
            })
          : parts.length
            ? t('settings.models.refreshedWith', { parts: parts.join(' · ') })
            : t('settings.models.refreshed')
      );
      onRefreshed?.();
    } catch (err) {
      MessagePlugin.error((err as Error).message || t('settings.models.refreshFailed'));
    } finally {
      setRefreshing(false);
    }
  };

  /**
   * WorkBuddy 的条数有两种来源，字段名不一样：
   *   - `GET  /api/model-catalog`         → `workbuddyCount`（只报缓存里已有的）
   *   - `POST /api/model-catalog/refresh` → `workbuddy: { count }`（真的重取了）
   * 只认前一个的话，点完刷新这一行会从「30 个」变成「—」，看起来像刷新把数据弄丢了。
   */
  const workbuddyCount = data?.workbuddy
    ? data.workbuddy.error
      ? undefined
      : data.workbuddy.count
    : data?.workbuddyCount;

  const acpRows = ACP_CATALOG_AGENTS.map(a => {
    const info = data?.acpDiscovery?.[a.id];
    // "尚未建立会话" / "需要登录" 都不能显示成 "0 个模型"：
    // 前者是没聊过，后者是没登录，只有真上报了空清单才是 0。
    const count =
      info?.state === 'not-yet' || info?.state === 'auth_required' ? undefined : info?.count;
    const issue =
      info && (info.state === 'error' || info.state === 'empty')
        ? { reason: info.note ?? info.state, at: info.probedAt }
        : undefined;
    // auth_required 单独一档：它不是失败，是「差一步登录」——
    // 和「枚举失败」共用红色会让用户去查网络，方向完全错。
    const needsLogin = info?.state === 'auth_required';
    return { ...a, count, issue, needsLogin };
  });

  /* 2026-12-21（设计走查 P1）：行顺序不再沿用硬编码表序，与通讯录 / 启动探测
     共用同一套排序口径（就绪优先 → 名称 A–Z）。这里没有可用性字段，
     全部落在同一档，实际按显示名 A–Z 排。 */
  const rows = sortAgents(
    [
      ...CATALOG_AGENTS.map(a => ({
        ...a,
        count: data?.counts?.[a.id],
        issue: data?.issues?.[a.id],
        needsLogin: false,
      })),
      // WorkBuddy 不走 CLI 枚举，走 SDK（官方接口）；0 = 还没取过，不是「没有模型」
      {
        id: 'workbuddy',
        label: 'WorkBuddy',
        source: 'SDK getAvailableModelsRaw()',
        sourceKey: 'settings.models.sourceSdk' as MessageKey,
        count: workbuddyCount,
        // WorkBuddy 走 SDK，不参与 CLI 枚举；它的失败另走 workbuddy.error。
        issue: undefined,
        needsLogin: false,
      },
      ...acpRows,
    ],
    {
      nameOf: row => row.label,
      readyOf: () => false,
      idOf: row => row.id,
    }
  );

  const loadDetail = useCallback((agentId: string) => {
    const epoch = detailEpoch.current;
    setDetails(prev =>
      prev[agentId] ? prev : { ...prev, [agentId]: { loading: true, error: false, models: null } }
    );
    const url =
      agentId === 'workbuddy'
        ? '/api/models'
        : `/api/agents/${encodeURIComponent(agentId)}/models`;
    api
      .get(url)
      .then(async res => {
        if (!res.ok) throw new Error(httpErrorText(res.status));
        const json = (await res.json()) as {
          models?: Array<{ modelId?: string; name?: string; verified?: boolean }>;
          /** ACP 只读发现：Hermes 不会把它放进聊天可选菜单，但设置页要看得到 */
          discovery?: { models?: Array<{ modelId?: string; name?: string; verified?: boolean }> };
        };
        // ACP 行优先读 discovery.models：Hermes 的 models 数组刻意为空（不可切），
        // 直接读它会把「Agent 看到了 60 条」错显示成「尚未枚举」。
        const sourceModels = json.discovery?.models ?? json.models;
        const list: ModelNameEntry[] = Array.isArray(sourceModels)
          ? sourceModels
              .filter(
                (m): m is { modelId: string; name?: string; verified?: boolean } =>
                  !!m && typeof m.modelId === 'string'
              )
              .map(m => ({
                modelId: m.modelId,
                name: typeof m.name === 'string' && m.name ? m.name : m.modelId,
                verified: m.verified,
              }))
          : [];
        if (epoch !== detailEpoch.current) return;
        setDetails(prev => ({
          ...prev,
          [agentId]: { loading: false, error: list.length === 0, models: list.length ? list : null },
        }));
      })
      .catch(() => {
        if (epoch !== detailEpoch.current) return;
        setDetails(prev => ({
          ...prev,
          [agentId]: { loading: false, error: true, models: null },
        }));
      });
  }, []);

  // 展开哪一行才拉哪一行的名字；尚未枚举过就不发无意义的请求。
  useEffect(() => {
    if (!expanded || details[expanded]) return;
    const count =
      expanded === 'workbuddy'
        ? workbuddyCount
        : (data?.counts?.[expanded] ?? data?.acpDiscovery?.[expanded]?.count);
    if (!count) return;
    loadDetail(expanded);
  }, [expanded, details, data, workbuddyCount, loadDetail]);

  return (
    <div className="space-y-3" data-model-catalog>
      {/* 2026-12-22（设计走查剩余项）：刷新模型清单与「上次枚举」移到表格上方右侧 ——
          原来丢在表格左下角，读者要扫完整张表才看见这一屏唯一的操作。
          不另加「模型清单」大标题：T1-1 已取消设置页内容区大标题，分区名由左侧菜单承担。 */}
      <div className="flex items-center justify-end gap-3" data-model-catalog-toolbar>
        <span className="text-xs" style={{ color: 'var(--td-text-color-placeholder)' }}>
          {t('settings.models.lastFetched', { time: relTime(data?.fetchedAt ?? 0, t) })}
        </span>
        {/* A137：分区级动作（整块模型清单的唯一操作），与「配置环境变量」
            「添加厂商」同档走 32。它原来 24，同屏下面就是 32 的输入框。 */}
        <TcButton
          loading={refreshing}
          onClick={() => void refresh()}
          data-model-catalog-refresh
        >
          <span className="flex items-center gap-1.5">
            {!refreshing && <RefreshCw size={13} />}
            {t('settings.models.refresh')}
          </span>
        </TcButton>
      </div>
      {loading ? (
        <div className="text-xs" style={{ color: 'var(--td-text-color-placeholder)' }}>
          {t('settings.models.loading')}
        </div>
      ) : error ? (
        <div className="text-xs" style={{ color: 'var(--td-error-color)' }}>
          {t('settings.models.loadFailed', { error })}
        </div>
      ) : (
        <div
          className="overflow-hidden rounded-lg"
          style={{
            backgroundColor: 'var(--tc-surface-raised)',
            // A115 续：容器描边 --tc-edge（4.5% 墨）。行与行之间那条
            // 分隔线同理 —— 它们是「列表里的行」，不是栏目的边界。
            border: '1px solid var(--tc-edge)',
          }}
        >
          {/* 表头两列：Agent 名 + 模型数；枚举来源折叠在展开明细里。末格留出展开箭头。 */}
          <div
            className="flex items-center gap-3 px-3 py-2"
            data-catalog-header
            style={{
              borderBottom: '1px solid var(--tc-edge)',
              backgroundColor: 'var(--td-bg-color-component)',
            }}
          >
            <span
              className="w-32 shrink-0 text-caption"
              style={{ color: 'var(--td-text-color-secondary)' }}
            >
              {t('settings.models.colAgent')}
            </span>
            {/* 2026-12-21：错误摘要独占中间弹性列，条数固定定宽右对齐 —— 各行的
                「N 个」落在同一条竖线上，不再被长报错推来推去。 */}
            <span className="min-w-0 flex-1" aria-hidden />
            <span
              className="w-32 shrink-0 text-right text-caption"
              style={{ color: 'var(--td-text-color-secondary)' }}
            >
              {t('settings.models.colModels')}
            </span>
            <span aria-hidden style={{ width: 14 }} />
          </div>

          {rows.map((row, i) => {
            const isExpanded = expanded === row.id;
            const discoveryState = data?.acpDiscovery?.[row.id]?.state;
            return (
              <div
                key={row.id}
                style={i > 0 ? { borderTop: '1px solid var(--tc-edge)' } : undefined}
                data-catalog-row={row.id}
                data-catalog-discovery={discoveryState}
              >
                {/* 整行可点展开。展开只是「看」，不改任何枚举行为 ——
                    T6-1 的 (b) 方案：让用户在这里就能看到模型明细。 */}
                <button
                  type="button"
                  className="flex w-full items-center gap-3 px-3 py-2.5 text-left"
                  aria-expanded={isExpanded}
                  onClick={() => setExpanded(prev => (prev === row.id ? null : row.id))}
                >
                  {/* 列宽按最长的内置名（DeepSeek Harness 实测 106px）留足；
                      万一将来加入更长的名字，悬停仍能看到全文。 */}
                  <span
                    className="w-32 shrink-0 truncate text-body"
                    style={{ color: 'var(--td-text-color-primary)' }}
                    title={row.label}
                    data-catalog-agent={row.id}
                  >
                    {row.label}
                  </span>
                  {/* 枚举失败就地可见：失败原因脱敏后来自服务端，不猜、不吞。
                      「0 个 / 尚未枚举」不等于「没有模型」，旁边必须说清失败。
                      2026-12-21（设计走查 P0）：错误摘要挪到独立的中间弹性列（超出省略，
                      title 可看全；完整原因展开区也有），条数改成固定定宽列 ——
                      不再出现长报错把「0 个」挤歪、各行数字列对不齐的问题。 */}
                  {row.issue ? (
                    <span
                      className="min-w-0 flex-1 truncate text-right text-caption"
                      style={{ color: 'var(--td-error-color)' }}
                      title={row.issue.reason}
                      data-catalog-issue={row.id}
                    >
                      {row.issue.reason}
                    </span>
                  ) : (
                    <span className="min-w-0 flex-1" aria-hidden />
                  )}
                  <span
                    className="w-32 shrink-0 truncate text-right text-body tabular-nums"
                    style={{
                      color: row.needsLogin
                        ? 'var(--td-warning-color)'
                        : 'var(--td-text-color-secondary)',
                    }}
                    data-catalog-count={row.id}
                    {...(row.needsLogin
                      ? {
                          'data-catalog-auth-required': row.id,
                          title: t('settings.models.authRequiredHint'),
                        }
                      : {})}
                  >
                    {row.needsLogin
                      ? t('settings.models.authRequired')
                      : typeof row.count === 'number'
                        ? t('settings.models.count', { n: row.count })
                        : t('settings.models.never')}
                  </span>
                  <ChevronDown
                    size={14}
                    aria-hidden
                    style={{
                      flexShrink: 0,
                      color: 'var(--td-text-color-placeholder)',
                      transition: 'transform var(--duration-fast) var(--ease-tencent)',
                      transform: isExpanded ? 'rotate(180deg)' : undefined,
                    }}
                  />
                </button>

                {/* 展开明细：所有 Agent 都显示与聊天菜单同源的模型名。
                    目录接口只报条数，名字走只读的模型接口，刷新后重新拉。 */}
                {isExpanded && (
                  <div className="px-3 pb-3" data-catalog-detail={row.id}>
                    {/* 来源不占主表列；展开后才显示，命令原文留在悬停 title。 */}
                    <div
                      className="mb-2 flex min-w-0 items-center gap-1.5 text-caption"
                      style={{ color: 'var(--td-text-color-secondary)' }}
                      title={row.source}
                      data-catalog-source={row.id}
                    >
                      <span className="shrink-0">{t('settings.models.colSource')}</span>
                      <span aria-hidden>·</span>
                      <span className="truncate">{t(row.sourceKey)}</span>
                    </div>
                    {row.issue && (
                      <p
                        className="tc-hint mb-2"
                        style={{ color: 'var(--td-error-color)' }}
                        data-catalog-issue-detail={row.id}
                      >
                        {t('settings.models.enumFailed', { reason: row.issue.reason })}
                      </p>
                    )}
                    {typeof row.count !== 'number' || row.count === 0 ? (
                      <p className="tc-hint">{t('settings.models.never')}</p>
                    ) : (() => {
                      const detail = details[row.id];
                      if (!detail || detail.loading) {
                        return <p className="tc-hint">{t('settings.models.loading')}</p>;
                      }
                      if (detail.error || !detail.models) {
                        return (
                          <p className="tc-hint" style={{ color: 'var(--td-error-color)' }}>
                            {t('settings.models.loadFailedShort')}
                          </p>
                        );
                      }
                      return (
                        <ul className="m-0 list-none p-0">
                          {detail.models.map(m => (
                            <li
                              key={m.modelId}
                              className="flex items-center gap-2 truncate py-1 text-body"
                              style={{ color: 'var(--td-text-color-primary)' }}
                              title={m.modelId}
                              data-catalog-model={m.modelId}
                            >
                              <span className="truncate">{m.name}</span>
                              {m.verified === false && (
                                <span
                                  className="shrink-0 text-caption"
                                  style={{ color: 'var(--td-text-color-placeholder)' }}
                                >
                                  {t('settings.models.unverified')}
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                      );
                    })()}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
