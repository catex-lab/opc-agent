import { useEffect, useState } from 'react';
import { useModalA11y } from '../hooks/useModalA11y';
import { createPortal } from 'react-dom';
import { Loader2, X, Bot, Plus, Trash2, Save, RotateCcw, Send } from 'lucide-react';
import { useTranslation } from '../i18n';
import { api } from '../api';
import { httpErrorText } from '../lib/http-error';
import { TcButton } from './TcButton';
import {
  catalogUnreadable,
  defsCollideWithCatalog,
  normalizeCustomSubagentDefs,
  type AgentSubagentCatalog,
  type CustomSubagentDef,
} from '../../shared/agent-subagents';

/**
 * Agent 子代理目录（B6）+ 自定义定义（B7）+ 派发入口（B8）。
 *
 * ## 派发为什么在这里、又为什么不在这里
 *
 * 面板只负责「选谁 + 写任务」；真正的一轮对话由上层（ChatPage/App）发起。
 * 理由：派发要的停止、断线重连、落库、审批答复，全都已经长在 `/api/chat`
 * 那条链上。在这里另写一条 SSE 消费，等于把同一件事实现两遍，且必然与
 * 主对话漂移（A142 的教训：状态机复制一份就是并发缺陷的温床）。
 *
 * ## 为什么先读目录再谈派发
 *
 * 本机实测 qwen 自带 4 个子代理，`--agents` 还能追加自定义项。目录是
 * Agent 侧的静态事实，跑一次 `agents list` 就能拿到 —— 先让用户**看见**
 * 真实清单，再谈派给谁；读不出来时明说「读不出来」，不画假列表。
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
  /**
   * B8：派发入口。不传 = 不渲染派发按钮。
   *
   * 由上层实现而不是本组件自己发请求：派发是一次**正常对话轮**（走 /api/chat），
   * 气泡要落在当前会话里、要能被停止/重连/刷新 —— 那些都是 ChatPage 的职责。
   * 面板只负责「选谁 + 写任务」。
   */
  onDispatch?: (target: { name: string; description?: string }, task: string) => void;
  /** 派发需要挂在已有会话上；没有会话时按钮禁用并说明原因 */
  canDispatch?: boolean;
  onClose: () => void;
}

export function AgentSubagentsPanel({
  open,
  agentId,
  agentName,
  onDispatch,
  canDispatch = true,
  onClose,
}: AgentSubagentsPanelProps) {
  const { t } = useTranslation();
  const dialogRef = useModalA11y({ open, onClose });
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  // B7：自定义定义的草稿。savedDefs 是上次成功落盘的值，用于失败回滚。
  const [draft, setDraft] = useState<CustomSubagentDef[]>([]);
  const [saved, setSaved] = useState<CustomSubagentDef[]>([]);
  const [defsError, setDefsError] = useState('');
  const [saving, setSaving] = useState(false);
  const [defsDirty, setDefsDirty] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [savedNote, setSavedNote] = useState(false);
  /** B8：派发弹窗的目标与任务草稿。null = 弹窗关着 */
  const [dispatchTarget, setDispatchTarget] = useState<{ name: string; description?: string } | null>(null);
  const dispatchRef = useModalA11y<HTMLDivElement>({
    open: !!dispatchTarget,
    onClose: () => setDispatchTarget(null),
  });
  const [dispatchTask, setDispatchTask] = useState('');

  /** 每次打开都重新读：Agent 可能刚升级，缓存会让面板说上一个版本的清单。 */
  useEffect(() => {
    if (!open || !agentId) return;
    let cancelled = false;
    setState({ kind: 'loading' });
    setDefsError('');
    setDefsDirty(false);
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

  /** 自定义定义与目录分开读：目录起进程失败时，定义编辑仍可用。 */
  useEffect(() => {
    if (!open || !agentId) return;
    let cancelled = false;
    api
      .get(`/api/agents/${encodeURIComponent(agentId)}/subagents/defs`)
      .then(async r => {
        const data = await r.json().catch(() => null);
        if (cancelled) return;
        if (!r.ok) {
          setDefsError(data?.error || httpErrorText(r.status));
          return;
        }
        const incoming: CustomSubagentDef[] = Array.isArray(data?.defs)
          ? data.defs.filter(
              (d: unknown): d is CustomSubagentDef =>
                !!d &&
                typeof (d as { name?: unknown }).name === 'string' &&
                typeof (d as { description?: unknown }).description === 'string' &&
                typeof (d as { prompt?: unknown }).prompt === 'string'
            )
          : [];
        setSaved(incoming);
        setDraft(incoming.map(d => ({ ...d })));
      })
      .catch((e: any) => {
        if (!cancelled) setDefsError(e?.message || t('subagents.error'));
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, agentId]);

  if (!open) return null;

  const catalog = state.kind === 'ok' ? state.catalog : null;
  const shown = catalog?.entries.length ?? 0;
  const reported = catalog?.reportedCount ?? null;

  // B7：草稿编辑。**先改本地、点保存才 PUT**；失败回滚到上次成功的值。
  const patchDraft = (index: number, field: keyof CustomSubagentDef, value: string) => {
    setDraft(prev => prev.map((d, i) => (i === index ? { ...d, [field]: value } : d)));
    setDefsDirty(true);
    setSavedNote(false);
  };
  const addDraft = () => {
    setDraft(prev => [...prev, { name: '', description: '', prompt: '' }]);
    setDefsDirty(true);
    setSavedNote(false);
  };
  const removeDraft = (index: number) => {
    setDraft(prev => prev.filter((_, i) => i !== index));
    setDefsDirty(true);
    setSavedNote(false);
  };
  const doSave = async () => {
    if (saving || !agentId) return;
    const checked = normalizeCustomSubagentDefs(draft);
    if (!checked.ok) {
      setSaveError(checked.error);
      return;
    }
    // 与 Agent 自带的子代理重名会覆盖原生定义 —— 编辑期拦，不下发
    const collide = defsCollideWithCatalog(
      checked.value,
      catalog?.entries.map(e => e.name) ?? []
    );
    if (collide.length) {
      setSaveError(t('subagents.nameCollision', { n: collide.join(', ') }));
      return;
    }
    setSaving(true);
    setSaveError('');
    try {
      const res = await api.put(
        `/api/agents/${encodeURIComponent(agentId)}/subagents/defs`,
        {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ defs: checked.value }),
        }
      );
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setSaveError(data?.error || httpErrorText(res.status));
        return;
      }
      const accepted: CustomSubagentDef[] = Array.isArray(data?.defs) ? data.defs : checked.value;
      setDraft(accepted.map(d => ({ ...d })));
      setSaved(accepted);
      setDefsDirty(false);
      setSavedNote(true);
    } catch (e: any) {
      setSaveError(e?.message || t('subagents.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <>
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
        ref={dialogRef}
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
                      {onDispatch && (
                        <TcButton
                          intent="text"
                          data-subagents-dispatch={entry.name}
                          disabled={!canDispatch}
                          title={canDispatch ? undefined : t('subagents.dispatchNoSession')}
                          onClick={() => {
                            setDispatchTask('');
                            /* 目录项只有名字与分组：描述留空，人设按名字写 ——
                               不替 Agent 编一段它自己的提示词。 */
                            setDispatchTarget({ name: entry.name });
                          }}
                        >
                          <Send size={13} />
                          {t('subagents.dispatch')}
                        </TcButton>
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

          {/* B7：自定义子代理定义。与只读目录分开，失败互不影响。 */}
          <div className="mt-5 border-t pt-4" style={{ borderColor: 'var(--td-component-stroke)' }}>
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="tc-section-title" style={{ color: 'var(--td-text-color-primary)' }}>
                {t('subagents.customTitle')}
              </span>
              <TcButton
                intent="secondary"
                onClick={addDraft}
                data-subagents-add
                disabled={saving}
              >
                <Plus size={14} />
                {t('subagents.add')}
              </TcButton>
            </div>
            <p className="mb-3 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              {t('subagents.customDesc')}
            </p>

            {defsError && (
              <p className="mb-2 text-caption" data-subagents-defs-error style={{ color: 'var(--tc-status-danger)' }}>
                {defsError}
              </p>
            )}

            {draft.length === 0 && (
              <p className="py-2 text-caption" data-subagents-custom-empty style={{ color: 'var(--td-text-color-placeholder)' }}>
                {t('subagents.customEmpty')}
              </p>
            )}

            <div className="space-y-3" data-subagents-custom-list>
              {draft.map((d, i) => (
                <div
                  key={i}
                  data-subagents-custom-row={d.name || `new-${i}`}
                  className="rounded-lg p-3"
                  style={{ backgroundColor: 'var(--tc-fill-hover)' }}
                >
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                      #{i + 1}
                    </span>
                    <div className="flex items-center gap-1">
                      {/* B8：自定义定义有完整提示词，派发时人设取库里的那份 */}
                      {onDispatch && (
                        <TcButton
                          intent="text"
                          data-subagents-dispatch-custom={d.name || `new-${i}`}
                          disabled={!canDispatch || !/^[a-z][a-z0-9_-]{0,39}$/.test(d.name)}
                          title={canDispatch ? undefined : t('subagents.dispatchNoSession')}
                          onClick={() => {
                            setDispatchTask('');
                            setDispatchTarget({ name: d.name, description: d.description });
                          }}
                        >
                          <Send size={13} />
                          {t('subagents.dispatch')}
                        </TcButton>
                      )}
                      <TcButton
                        intent="text"
                        onClick={() => removeDraft(i)}
                        data-subagents-remove={i}
                        aria-label={t('subagents.remove')}
                        disabled={saving}
                      >
                        <Trash2 size={14} />
                      </TcButton>
                    </div>
                  </div>
                  <label className="mb-1.5 block">
                    <span className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                      {t('subagents.fieldName')}
                    </span>
                    <input
                      type="text"
                      value={d.name}
                      onChange={e => patchDraft(i, 'name', e.target.value)}
                      data-subagents-field-name={i}
                      placeholder="my-reviewer"
                      className="tc-input mt-0.5 w-full"
                      disabled={saving}
                    />
                  </label>
                  <label className="mb-1.5 block">
                    <span className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                      {t('subagents.fieldDesc')}
                    </span>
                    <input
                      type="text"
                      value={d.description}
                      onChange={e => patchDraft(i, 'description', e.target.value)}
                      data-subagents-field-desc={i}
                      className="tc-input mt-0.5 w-full"
                      disabled={saving}
                    />
                  </label>
                  <label className="block">
                    <span className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                      {t('subagents.fieldPrompt')}
                    </span>
                    <textarea
                      value={d.prompt}
                      onChange={e => patchDraft(i, 'prompt', e.target.value)}
                      data-subagents-field-prompt={i}
                      rows={3}
                      className="tc-input mt-0.5 w-full resize-y"
                      disabled={saving}
                    />
                  </label>
                </div>
              ))}
            </div>

            {saveError && (
              <p className="mt-2 text-caption" data-subagents-save-error style={{ color: 'var(--tc-status-danger)' }}>
                {saveError}
              </p>
            )}
            {savedNote && (
              <p className="mt-2 text-caption" data-subagents-saved style={{ color: 'var(--tc-status-success)' }}>
                {t('subagents.saved')}
              </p>
            )}

            <div className="mt-3 flex items-center gap-2">
              <TcButton
                intent="primary"
                onClick={() => void doSave()}
                data-subagents-save
                disabled={!defsDirty || saving || draft.length === 0}
              >
                {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                {t('subagents.save')}
              </TcButton>
              <TcButton
                intent="secondary"
                onClick={() => {
                  setDraft(saved.map(d => ({ ...d })));
                  setDefsDirty(false);
                  setSaveError('');
                }}
                data-subagents-revert
                disabled={!defsDirty || saving}
              >
                <RotateCcw size={14} />
                {t('subagents.revert')}
              </TcButton>
            </div>
          </div>
        </div>
      </div>
    </div>

    {/* B8：派发弹窗。只收「派给谁 + 要它做什么」两件事，
        真正的一轮对话由上层走 /api/chat 发起（停止/重连/落库都是现成的）。 */}
    {dispatchTarget && (
      <div
        className="fixed inset-0 z-[70] flex items-center justify-center p-4 sm:p-6"
        style={{ backgroundColor: 'var(--tc-mask-soft)' }}
        onMouseDown={e => {
          if (e.target === e.currentTarget) setDispatchTarget(null);
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t('subagents.dispatchTitle')}
          data-subagents-dispatch-dialog={dispatchTarget.name}
          ref={dispatchRef}
          className="tc-dialog flex w-full max-w-md flex-col overflow-hidden rounded-2xl"
        >
          <div className="tc-dialog-head flex items-center justify-between">
            <span className="tc-section-title" style={{ color: 'var(--td-text-color-primary)' }}>
              {t('subagents.dispatchTitle')}
            </span>
            <button
              type="button"
              onClick={() => setDispatchTarget(null)}
              data-subagents-dispatch-close
              aria-label={t('acp.close')}
              className="tc-dialog-close"
            >
              <X size={16} />
            </button>
          </div>
          <div className="px-5 py-4">
            <p className="mb-3 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              {t('subagents.dispatchDesc', { n: dispatchTarget.name })}
            </p>
            <label className="block">
              <span className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                {t('subagents.dispatchTask')}
              </span>
              <textarea
                value={dispatchTask}
                onChange={e => setDispatchTask(e.target.value)}
                data-subagents-dispatch-task
                rows={3}
                autoFocus
                placeholder={t('subagents.dispatchPlaceholder')}
                className="tc-input mt-0.5 w-full resize-y"
              />
            </label>
            {!canDispatch && (
              <p className="mt-2 text-caption" style={{ color: 'var(--tc-status-warning)' }}>
                {t('subagents.dispatchNoSession')}
              </p>
            )}
          </div>
          <div className="flex items-center justify-end gap-2 px-5 pb-4">
            <TcButton intent="secondary" onClick={() => setDispatchTarget(null)}>
              {t('acp.close')}
            </TcButton>
            <TcButton
              intent="primary"
              data-subagents-dispatch-run
              disabled={!canDispatch || !dispatchTask.trim()}
              onClick={() => {
                const task = dispatchTask.trim();
                if (!task) return;
                onDispatch?.(dispatchTarget, task);
                setDispatchTarget(null);
                setDispatchTask('');
                onClose();
              }}
            >
              <Send size={14} className="mr-1" aria-hidden="true" />
              {t('subagents.dispatchRun')}
            </TcButton>
          </div>
        </div>
      </div>
    )}
    </>,
    document.body
  );
}
