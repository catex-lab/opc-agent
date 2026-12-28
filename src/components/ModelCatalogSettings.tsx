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
 * ## 行数 = 接入的 Agent 数（统一设计，2026-12-27）
 *
 * 后端 `/api/model-catalog` 的 `agents` 字段直接取自定义表（内置 + 自建、排除下架），
 * 本组件**只按这份名单渲染行**，不再维护任何 `CATALOG_AGENTS` / `ACP_CATALOG_AGENTS`
 * 硬编码表。以后每接入一个 Agent，清单自动多一行，不需要再改这里。
 *
 * ## 排序口径
 *
 * **已取到模型（count > 0）→ 尚未枚举 / 手动填 / 需登录 → 枚举失败 / 探测不到**，
 * 每一档内按显示名 A–Z（与通讯录、启动探测共用 `sortAgents`）。
 * 用户明确要求「探测不到、枚举不出来的放在下方」。
 *
 * ## 其它既有契约
 *
 * - 模型菜单是运行时枚举出来的（CLI / SDK / ACP），缓存 24 小时；这一屏把
 *   「枚举到几条、上次什么时候、从哪来」摆出来，并给一个手动刷新。
 * - 打开不触发枚举：`GET /api/model-catalog` 只读内存状态；真枚举只在点按钮时发生。
 * - 展开行时走与聊天菜单同源的只读接口 `/api/agents/:id/models`（WorkBuddy 走
 *   `/api/models`），连没有枚举命令的 Agent 也能看到本机配置 / 模型通道里的模型。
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
  /** 接入的全部 Agent（id + 显示名 + 枚举来源），单一事实源 = definitions.ts */
  agents?: Array<{ id: string; name: string; source?: 'cli' | 'sdk' | 'acp' | 'manual' }>;
  /** WorkBuddy 的 SDK 清单条数（0 表示还没取过，不是「没有模型」） */
  workbuddyCount?: number;
  /** ACP 现场发现：与 CLI 目录平级，打开本页不触发会话 */
  acpDiscovery?: Record<string, AcpDiscoveryView>;
  /** 仅刷新接口返回：WorkBuddy 重取的结果 */
  workbuddy?: { count: number; error?: string };
  /** 仅刷新接口返回：本次耗时 */
  tookMs?: number;
}

/** 仅在后端没下发 agents 时用于美化 id（老夹具兼容），**不是行名单**。 */
const FALLBACK_LABELS: Record<string, string> = {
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

function fallbackLabel(id: string): string {
  return FALLBACK_LABELS[id] ?? id;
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

interface CatalogRow {
  id: string;
  label: string;
  count?: number;
  issue?: { reason: string; at: number };
  needsLogin: boolean;
  source: string;
  sourceKey: MessageKey;
}

/** 已取到 → 尚未枚举/手动填 → 枚举失败/探测不到；同档内 A–Z */
function catalogTier(row: CatalogRow): number {
  if (typeof row.count === 'number' && row.count > 0) return 0;
  if (row.issue || row.needsLogin) return 2;
  return 1;
}

/** 从后端概况里拼出每一行的状态，不预设任何 Agent 名单 */
function buildRows(data: CatalogSummary | null): CatalogRow[] {
  const names = new Map<string, string>();
  const sources = new Map<string, 'cli' | 'sdk' | 'acp' | 'manual'>();
  if (data?.agents?.length) {
    for (const a of data.agents) {
      names.set(a.id, a.name || a.id);
      if (a.source) sources.set(a.id, a.source);
    }
  } else {
    // 老夹具没下发 agents 时，仍从目录结果里反推行，保证既有闸门可用
    const ids = new Set([
      ...Object.keys(data?.counts ?? {}),
      ...Object.keys(data?.issues ?? {}),
      ...Object.keys(data?.acpDiscovery ?? {}),
    ]);
    if (data?.workbuddyCount || data?.workbuddy) ids.add('workbuddy');
    for (const id of ids) names.set(id, fallbackLabel(id));
  }

  return [...names].map(([id, label]): CatalogRow => {
    const acp = data?.acpDiscovery?.[id];
    const declaredSource = sources.get(id);
    if (id === 'workbuddy') {
      const wb = data?.workbuddy;
      return {
        id, label,
        count: wb ? (wb.error ? undefined : wb.count) : data?.workbuddyCount,
        issue: wb?.error ? { reason: wb.error, at: data?.fetchedAt ?? 0 } : undefined,
        needsLogin: false,
        source: 'SDK getAvailableModelsRaw()',
        sourceKey: 'settings.models.sourceSdk',
      };
    }
    if (acp) {
      const needsLogin = acp.state === 'auth_required';
      return {
        id, label,
        count: acp.state === 'not-yet' || needsLogin ? undefined : acp.count,
        issue:
          acp.state === 'error' || acp.state === 'empty'
            ? { reason: acp.note ?? acp.state, at: acp.probedAt }
            : undefined,
        needsLogin,
        source: acp.source,
        sourceKey: 'settings.models.sourceAcp',
      };
    }
    if (declaredSource === 'cli' || id in (data?.counts ?? {}) || id in (data?.issues ?? {})) {
      return {
        id, label,
        count: data?.counts?.[id],
        issue: data?.issues?.[id],
        needsLogin: false,
        source: 'CLI 枚举',
        sourceKey: 'settings.models.sourceCli',
      };
    }
    return {
      id, label,
      count: undefined,
      issue: undefined,
      needsLogin: false,
      source: '手动填写 / 固定清单',
      sourceKey: 'settings.models.sourceManual',
    };
  });
}

export function ModelCatalogSettings({ onRefreshed }: ModelCatalogSettingsProps) {
  const { t } = useTranslation();
  const [data, setData] = useState<CatalogSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // T6-1（b 方案）：行可展开。展开的行 id（null = 全部收起）。
  const [expanded, setExpanded] = useState<string | null>(null);
  // 目录接口只报条数，模型名走与聊天菜单同源的接口；展开时才拉一次，
  // 刷新后整块作废；epoch 防止刷新后旧请求写回新状态。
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
        ([id, n]) => `${FALLBACK_LABELS[id] ?? id} ${n}`
      );
      if (json.workbuddy && !json.workbuddy.error) {
        parts.push(`WorkBuddy ${json.workbuddy.count}`);
      }
      // 失败项必须进 toast：只把「没取到」显示成 0 个，用户会以为刷新成功。
      const failed = Object.entries(json.issues ?? {}).map(
        ([id, issue]) => `${FALLBACK_LABELS[id] ?? id}：${issue.reason}`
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

  const rows = sortAgents(buildRows(data), {
    nameOf: row => row.label,
    rankOf: catalogTier,
    idOf: row => row.id,
  });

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
          /** 手填 / 固定清单 / 模型通道 / 本机配置提供的模型（平级可选组） */
          configured?: Array<{ id?: string; label?: string; name?: string; source?: string }>;
        };
        // ACP 行优先读 discovery.models：Hermes 的 models 数组刻意为空（不可切），
        // 直接读它会把「Agent 看到了 60 条」错显示成「尚未枚举」。
        // 都没有枚举清单时，退回聊天菜单同源的配置模型（Claude / DevEco 等）。
        const sourceModels =
          json.discovery?.models ??
          (json.models?.length ? json.models : undefined) ??
          (json.configured ?? []).map(m => ({
            modelId: m.id ?? '',
            name: m.label ?? m.name ?? m.id ?? '',
          }));
        const list: ModelNameEntry[] = Array.isArray(sourceModels)
          ? sourceModels
              .filter(
                (m): m is { modelId: string; name?: string; verified?: boolean } =>
                  !!m && typeof m.modelId === 'string' && !!m.modelId.trim()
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
          [agentId]: { loading: false, error: false, models: list.length ? list : [] },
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

  // 展开哪一行才拉哪一行的名字，连「没有枚举命令」的 Agent 也能看配置模型
  useEffect(() => {
    if (!expanded || details[expanded]) return;
    loadDetail(expanded);
  }, [expanded, details, loadDetail]);

  return (
    <div className="space-y-3" data-model-catalog>
      {/* 2026-12-22（设计走查剩余项）：刷新模型清单与「上次枚举」移到表格上方右侧 ——
          原来丢在表格左下角，读者要扫完整张表才看见这一屏唯一的操作。
          不另加「模型清单」大标题：T1-1 已取消设置页内容区大标题，分区名由左侧菜单承担。 */}
      <div className="flex items-center justify-end gap-3" data-model-catalog-toolbar>
        <span className="text-secondary" style={{ color: 'var(--tc-type-help-color)' }}>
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
        <div className="text-secondary" style={{ color: 'var(--tc-type-help-color)' }}>
          {t('settings.models.loading')}
        </div>
      ) : error ? (
        <div className="text-secondary" style={{ color: 'var(--td-error-color)' }}>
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
          {/* 表头两列：Agent 名 + 模型状态；枚举来源折叠在展开区。末格留出展开箭头。 */}
          <div
            className="flex items-center gap-3 px-3 py-2"
            data-catalog-header
            style={{
              borderBottom: '1px solid var(--tc-edge)',
              backgroundColor: 'var(--td-bg-color-component)',
            }}
          >
            <span
              className="w-44 shrink-0 text-caption"
              style={{ color: 'var(--td-text-color-secondary)' }}
            >
              {t('settings.models.colAgent')}
            </span>
            {/* 错误摘要独占中间弹性列，状态列固定定宽右对齐 —— 各行落在同一条竖线上 */}
            <span className="min-w-0 flex-1" aria-hidden />
            <span
              className="w-36 shrink-0 text-right text-caption"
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
                data-catalog-tier={catalogTier(row)}
              >
                {/* 整行可点展开。展开只是「看」，不改任何枚举行为 ——
                    T6-1 的 (b) 方案：让用户在这里就能看到模型明细。 */}
                <button
                  type="button"
                  className="flex w-full items-center gap-3 px-3 py-2.5 text-left"
                  aria-expanded={isExpanded}
                  onClick={() => setExpanded(prev => (prev === row.id ? null : row.id))}
                >
                  <span
                    className="w-44 shrink-0 truncate text-body"
                    style={{ color: 'var(--td-text-color-primary)' }}
                    data-tip={row.label}
                    data-catalog-agent={row.id}
                  >
                    {row.label}
                  </span>
                  {/* 枚举失败就地可见：失败原因脱敏后来自服务端，不猜、不吞。 */}
                  {row.issue ? (
                    <span
                      className="min-w-0 flex-1 truncate text-right text-caption"
                      style={{ color: 'var(--td-error-color)' }}
                      data-tip={row.issue.reason}
                      data-catalog-issue={row.id}
                    >
                      {row.issue.reason}
                    </span>
                  ) : (
                    <span className="min-w-0 flex-1" aria-hidden />
                  )}
                  <span
                    className="w-36 shrink-0 truncate text-right text-body tabular-nums"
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
                        : row.sourceKey === 'settings.models.sourceManual'
                          ? t('settings.models.manualEntry')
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
                      data-tip={row.source}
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
                    {(() => {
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
                      if (detail.models.length === 0) {
                        return <p className="tc-hint">{t('settings.models.noModels')}</p>;
                      }
                      return (
                        <ul className="m-0 list-none p-0">
                          {detail.models.map(m => (
                            <li
                              key={m.modelId}
                              className="flex items-center gap-2 truncate py-1 text-body"
                              style={{ color: 'var(--td-text-color-primary)' }}
                              data-tip={m.modelId}
                              data-catalog-model={m.modelId}
                            >
                              <span className="truncate">{m.name}</span>
                              {m.verified === false && (
                                <span
                                  className="shrink-0 text-caption"
                                  style={{ color: 'var(--tc-type-help-color)' }}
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
