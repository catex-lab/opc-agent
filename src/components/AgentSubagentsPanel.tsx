import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, X, Bot } from 'lucide-react';
import { useTranslation } from '../i18n';
import { api } from '../api';
import { httpErrorText } from '../lib/http-error';
import {
  catalogUnreadable,
  type AgentSubagentCatalog,
} from '../../shared/agent-subagents';

/**
 * Agent 子代理目录（B6）—— 只读。
 *
 * ## 为什么是只读
 *
 * 本机实测 qwen 自带 4 个子代理，`--agents` 还能追加自定义项。但 OPC 现在
 * 没有「派发子代理」这个概念：子代理是 Agent 内部的事，我们从事件流里
 * 观测它（审批归因），不替用户决定派谁。先让用户**看见**真实清单，比
 * 画一个点了没反应的派发按钮诚实。
 *
 * ## 为什么不用对话里的 system/init
 *
 * 那份数据要动事件链 + 投影 + 落库才能呈现，而这是 Agent 侧的静态事实。
 * 服务端跑一次 `agents list` 就能拿到同一份清单，链路短得多。
 */

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ok'; catalog: AgentSubagentCatalog }
  | { kind: 'error'; message: string };

interface AgentSubagentsPanelProps {
  open: boolean;
  agentId?: string;
  agentName?: string;
  onClose: () => void;
}

export function AgentSubagentsPanel({
  open,
  agentId,
  agentName,
  onClose,
}: AgentSubagentsPanelProps) {
  const { t } = useTranslation();
  const [state, setState] = useState<LoadState>({ kind: 'loading' });

  /** 每次打开都重新读：Agent 可能刚升级，缓存会让面板说上一个版本的清单。 */
  useEffect(() => {
    if (!open || !agentId) return;
    let cancelled = false;
    setState({ kind: 'loading' });
    api
      .get(`/api/agents/${encodeURIComponent(agentId)}/subagents`)
      .then(async r => {
        const data = await r.json().catch(() => null);
        if (cancelled) return;
        if (!r.ok) {
          setState({ kind: 'error', message: data?.error || httpErrorText(r.status) });
          return;
        }
        setState({
          kind: 'ok',
          catalog: {
            // 后端已经把坏行计进 dropped；这里再挡一道形状，避免 null.name
            // 把整个面板打崩（用户至少还能看到好的那几条）。
            entries: Array.isArray(data?.entries)
              ? data.entries.filter(
                  (e: unknown): e is import('../../shared/agent-subagents').AgentSubagentEntry =>
                    !!e &&
                    typeof (e as { name?: unknown }).name === 'string' &&
                    !!(e as { name: string }).name.trim()
                )
              : [],
            reportedCount:
              typeof data?.reportedCount === 'number' ? data.reportedCount : null,
            dropped: typeof data?.dropped === 'number' ? data.dropped : 0,
            rawLines: typeof data?.rawLines === 'number' ? data.rawLines : 0,
          },
        });
      })
      .catch((e: any) => {
        if (!cancelled) setState({ kind: 'error', message: e?.message || t('subagents.error') });
      });
    return () => {
      cancelled = true;
    };
    // t 不稳定（切语言换引用），刻意不进依赖：否则每次切语言都重跑一次命令
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, agentId]);

  if (!open) return null;

  const catalog = state.kind === 'ok' ? state.catalog : null;
  const shown = catalog?.entries.length ?? 0;
  const reported = catalog?.reportedCount ?? null;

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
        aria-label={t('subagents.title')}
        data-subagents-panel
        className="tc-dialog tc-dialog-large flex w-full max-w-xl flex-col overflow-hidden rounded-2xl"
      >
        {/* 头部：与 B4 面板同一档关闭键几何（顶 12 / 右 16），不另写像素 */}
        <div className="tc-dialog-head flex items-center justify-between">
          <div className="flex min-w-0 items-center gap-2">
            <Bot size={16} style={{ color: 'var(--td-text-color-secondary)' }} />
            <span className="tc-section-title" style={{ color: 'var(--td-text-color-primary)' }}>
              {t('subagents.title')}
            </span>
            {agentName && (
              <span className="truncate text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                {agentName}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            data-subagents-close
            aria-label={t('acp.close')}
            className="tc-dialog-close"
          >
            <X size={16} />
          </button>
        </div>

        <div className="tc-scroll-fade min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <p className="mb-3 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            {t('subagents.desc')}
          </p>

          {state.kind === 'loading' && (
            <div
              className="flex items-center gap-2 py-3 text-caption"
              data-subagents-loading
              style={{ color: 'var(--td-text-color-placeholder)' }}
            >
              <Loader2 size={12} className="animate-spin" />
              {t('acp.probing')}
            </div>
          )}

          {state.kind === 'error' && (
            <p className="text-caption" data-subagents-error style={{ color: 'var(--tc-status-danger)' }}>
              {state.message}
            </p>
          )}

          {catalog && catalogUnreadable(catalog) && (
            <p className="text-caption" data-subagents-unreadable style={{ color: 'var(--tc-status-danger)' }}>
              {t('subagents.unreadable')}
            </p>
          )}

          {catalog && !catalogUnreadable(catalog) && (
            <>
              <p className="mb-2 text-caption" data-subagents-count style={{ color: 'var(--td-text-color-secondary)' }}>
                {t('subagents.count', { n: reported ?? shown })}
              </p>
              {reported !== null && reported !== shown && (
                <p className="mb-2 text-caption" data-subagents-mismatch style={{ color: 'var(--tc-status-warning)' }}>
                  {t('subagents.mismatch', { n: reported, m: shown })}
                </p>
              )}
              {shown === 0 ? (
                <p className="py-3 text-caption" data-subagents-empty style={{ color: 'var(--td-text-color-placeholder)' }}>
                  {t('subagents.empty')}
                </p>
              ) : (
                <ul className="space-y-1" data-subagents-list>
                  {catalog.entries.map(entry => (
                    <li
                      key={entry.name}
                      data-subagents-entry={entry.name}
                      className="flex items-center gap-2 rounded-lg px-2 py-1.5"
                      style={{ backgroundColor: 'var(--tc-fill-hover)' }}
                    >
                      <span
                        className="min-w-0 flex-1 truncate text-body"
                        style={{ color: 'var(--td-text-color-primary)' }}
                        title={entry.name}
                      >
                        {entry.name}
                      </span>
                      {entry.source && (
                        <span className="tc-chip-brand shrink-0">{entry.source}</span>
                      )}
                      {entry.model && (
                        <span
                          className="shrink-0 text-caption"
                          style={{ color: 'var(--td-text-color-placeholder)' }}
                        >
                          {entry.model}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {catalog.dropped > 0 && (
                <p className="mt-2 text-caption" data-subagents-dropped style={{ color: 'var(--td-text-color-placeholder)' }}>
                  {t('subagents.dropped', { n: catalog.dropped })}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
