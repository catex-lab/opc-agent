import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MessagePlugin } from 'tdesign-react';
import { ArrowDown, ArrowUp, GripVertical, Plus, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useTranslation, type MessageKey } from '../i18n';
import { useGroupOrchestration } from '../hooks/useGroupOrchestration';
import { useHoldReorder } from '../hooks/useHoldReorder';
import { EnumSelect, type EnumSelectOption } from './EnumSelect';
import { StatusDot } from './StatusDot';
import { AVAILABILITY_META, agentStatusViewOf } from '../types';
import {
  ORCH_EXECUTIONS,
  ORCH_FAILURE_POLICIES,
  ORCH_ROLES,
  ROLE_LABEL_KEY,
  ROLE_PROMPT_KEY,
  buildTemplate,
  makeSlot,
  makeStage,
  newStageId,
  validateOrchestration,
  type TemplateId,
} from '../groupOrchestration';
import { DialogCloseButton } from './DialogCloseButton';
import type {
  GroupMemberRole,
  GroupOrchestrationConfig,
  GroupOrchestrationSlot,
  GroupOrchestrationStage,
  RegisteredAgent,
} from '../types';

/**
 * 群自主编排配置弹窗（一期）。
 *
 * 两个视图照原型落：左「成员槽位 / 角色 / 专用模型」，右「阶段流水线」；
 * 第二个Tab 是运行态预览。预览只改本地 state：一期不接调度器，不能让人以为
 * 点「推进」真的派了活。文案里也如实写明「不发送消息、不改动文件」。
 *
 * 模型清单按 Agent 分开取 —— 模型名是各 Agent 私有命名空间，不能拿
 * /api/models 的 SDK 清单填进 codex / opencode 的槽位。只读清单（Hermes 的
 * ACP 发现、zcode 的本机配置）保留展示但禁止选择，否则又是一个假控件。
 */
interface Props {
  open: boolean;
  sessionId: string | null;
  agents: RegisteredAgent[];
  onClose: () => void;
  /**
   * 配置的读写状态由 ChatPage 持有并传入。
   *
   * 为什么上移：头部要在**没打开弹窗时**就知道「这个群配过编排」，
   * 否则模式下拉会继续显示一个本轮根本不生效的值（假控件）。
   * 两边各自 useGroupOrchestration 也能跑，但那是同一个端点拉两次，
   * 且保存后另一份不会刷新 —— 迟早出现「弹窗里改了、头部没变」。
   */
  orch: GroupOrchestrationController;
}

/** ChatPage 持有的配置状态（useGroupOrchestration 的返回值） */
export type GroupOrchestrationController = ReturnType<typeof useGroupOrchestration>;

interface ModelEntry { value: string; label: string }
interface Catalog {
  loading: boolean;
  options: ModelEntry[];
  selectable: boolean;
  manual: boolean;
  note?: string;
}
interface FeedItem {
  kind: 'note' | 'agent';
  text: string;
  agentId?: string;
  role?: GroupMemberRole;
  model?: string;
  worktree?: string;
}
interface Preview {
  stageIdx: number;
  retries: number;
  feed: FeedItem[];
}

export function GroupOrchestrationDialog({ open, sessionId, agents, onClose, orch }: Props) {
  const { t } = useTranslation();
  const { config, setConfig, load, save, clear } = orch;
  const [tab, setTab] = useState<'config' | 'preview'>('config');
  // 默认选中第一个「在线」的 Agent，而不是数组第一个：不可用的项在下拉里
  // 是 disabled 的，若默认值恰好是它，用户没得选却又能点「添加」，等于假控件。
  const [addAgent, setAddAgent] = useState(
    agents.find(a => a.status.availability === 'ready')?.id ?? agents[0]?.id ?? 'claude'
  );
  const [saving, setSaving] = useState(false);
  const [catalogs, setCatalogs] = useState<Record<string, Catalog>>({});
  const fetched = useRef(new Set<string>());
  const [preview, setPreview] = useState<Preview>({ stageIdx: 0, retries: 0, feed: [] });
  const [note, setNote] = useState('');

  const agentById = useMemo(() => new Map(agents.map(a => [a.id, a])), [agents]);
  const agentName = useCallback((id: string) => agentById.get(id)?.name || id, [agentById]);
  const problem = useMemo(() => validateOrchestration(config), [config]);

  /**
   * 「添加成员」下拉的选项：列全部 Agent（用户明确取消「只列群成员」限制），
   * 名后挂状态点，不可用的 disabled。状态口径与全应用一致 —— ready 实心、
   * 其余空心，具体原因写进 hint（浏览器 title + 读屏器都能拿到）。
   */
  const agentOptions = useMemo<EnumSelectOption<string>[]>(() => agents.map(a => {
    const online = a.status.availability === 'ready';
    const view = agentStatusViewOf(a);
    return {
      value: a.id,
      label: a.name,
      hint: view.label,
      disabled: !online,
      dot: (
        <StatusDot
          color={online ? AVAILABILITY_META.ready.dot : 'var(--tc-status-muted)'}
          shape={online ? 'solid' : 'hollow'}
          size={7}
          statusLabel={view.label}
        />
      ),
    };
  }), [agents]);

  useEffect(() => {
    if (!open || !sessionId) return;
    setTab('config');
    void load();
  }, [open, sessionId, load]);

  // 模型清单：每个 Agent 只取一次。ref 而不是 state 判重 —— state 更新是异步的，
  // 连续渲染会重复打同一个 /api/agents/:id/models。
  useEffect(() => {
    if (!open) return;
    const ids = [...new Set(config.members.map(m => m.agentId).filter(Boolean))];
    for (const id of ids) {
      if (fetched.current.has(id)) continue;
      fetched.current.add(id);
      setCatalogs(prev => ({
        ...prev,
        [id]: { loading: true, options: [], selectable: id === 'workbuddy', manual: false },
      }));
      const url = id === 'workbuddy'
        ? '/api/models'
        : `/api/agents/${encodeURIComponent(id)}/models`;
      api.get(url)
        .then(async res => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const body = await res.json() as {
            models?: Array<{ modelId?: string; name?: string; id?: string; label?: string }>;
            configured?: Array<{ id?: string; label?: string }>;
            selectable?: boolean;
            manual?: boolean;
            note?: string;
          };
          const options: ModelEntry[] = [];
          for (const m of body.models ?? []) {
            const value = m.modelId ?? m.id;
            if (value) options.push({ value, label: m.name ?? m.label ?? value });
          }
          for (const m of body.configured ?? []) {
            if (m.id && !options.some(o => o.value === m.id)) options.push({ value: m.id, label: m.label ?? m.id });
          }
          setCatalogs(prev => ({
            ...prev,
            [id]: {
              loading: false,
              options,
              selectable: id === 'workbuddy' || body.selectable === true,
              manual: body.manual === true,
              note: body.note,
            },
          }));
        })
        .catch(() => {
          setCatalogs(prev => ({
            ...prev,
            [id]: { loading: false, options: [], selectable: id === 'workbuddy', manual: false },
          }));
        });
    }
  }, [open, config.members]);

  const patch = useCallback((fn: (draft: GroupOrchestrationConfig) => void) => {
    setConfig(prev => {
      const draft: GroupOrchestrationConfig = {
        members: prev.members.map(m => ({ ...m })),
        stages: prev.stages.map(s => ({ ...s, memberIds: [...s.memberIds] })),
      };
      fn(draft);
      return draft;
    });
  }, [setConfig]);

  const updateSlot = (id: string, changes: Partial<GroupOrchestrationSlot>) =>
    patch(d => {
      const m = d.members.find(x => x.id === id);
      if (m) Object.assign(m, changes);
    });

  const updateStage = (id: string, changes: Partial<GroupOrchestrationStage>) =>
    patch(d => {
      const s = d.stages.find(x => x.id === id);
      if (s) Object.assign(s, changes);
    });

  const addMember = () => {
    if (!addAgent) return;
    // 下拉里 disabled 的项选不到，但初始默认值或外部状态变化仍可能让
    // addAgent 指向不可用 Agent；这里再挡一道，杜绝「假控件」漏进配置。
    if (agentById.get(addAgent)?.status.availability !== 'ready') return;
    const slot = makeSlot(addAgent, 'executor', t(ROLE_PROMPT_KEY.executor));
    patch(d => { d.members.push(slot); });
  };

  const removeMember = (id: string) =>
    patch(d => {
      d.members = d.members.filter(m => m.id !== id);
      d.stages.forEach(s => { s.memberIds = s.memberIds.filter(mid => mid !== id); });
    });

  const addStage = () =>
    patch(d => {
      const first = d.members[0]?.id;
      d.stages.push(makeStage(t('orch.stages') + ` ${d.stages.length + 1}`, first ? [first] : []));
    });

  const removeStage = (id: string) =>
    patch(d => {
      d.stages = d.stages.filter(s => s.id !== id);
      d.stages.forEach(s => { if (s.onFailTarget === id) s.onFailTarget = ''; });
    });

  const moveStage = (index: number, delta: number) =>
    patch(d => {
      const j = index + delta;
      if (j < 0 || j >= d.stages.length) return;
      [d.stages[index], d.stages[j]] = [d.stages[j], d.stages[index]];
      // 移动后原有退回关系可能指向「后面」的阶段，直接清掉，交给用户重选。
      d.stages.forEach((s, i) => {
        const target = d.stages.findIndex(x => x.id === s.onFailTarget);
        if (s.onFailTarget && (target === -1 || target >= i)) s.onFailTarget = '';
      });
    });

  /**
   * 成员槽位 / 阶段两套独立的长按拖拽；各自只重排自己的数组。
   * 放在这里（patch / moveStage 之后）是因为回写必须走 patch 的深拷贝口径。
   */
  const memberReorder = useHoldReorder({
    ids: config.members.map(m => m.id),
    onReorder: (from, to) => patch(d => {
      const [moved] = d.members.splice(from, 1);
      if (moved) d.members.splice(to, 0, moved);
    }),
  });
  const stageReorder = useHoldReorder({
    ids: config.stages.map(s => s.id),
    onReorder: (from, to) => patch(d => {
      const [moved] = d.stages.splice(from, 1);
      if (!moved) return;
      d.stages.splice(to, 0, moved);
      // 与 moveStage 同一条规则：退回目标不能指向自己或更后的阶段。
      d.stages.forEach((s, i) => {
        const target = d.stages.findIndex(x => x.id === s.onFailTarget);
        if (s.onFailTarget && (target === -1 || target >= i)) s.onFailTarget = '';
      });
    }),
  });

  const pushStageFeed = (feed: FeedItem[], index: number): FeedItem[] => {
    const stage = config.stages[index];
    if (!stage) return feed;
    const out = [...feed];
    for (const mid of stage.memberIds) {
      const m = config.members.find(x => x.id === mid);
      if (!m) continue;
      out.push({
        kind: 'agent',
        agentId: m.agentId,
        role: m.role,
        model: m.model,
        worktree: stage.execution === 'parallel' ? `worktree/${m.id}` : '',
        text: `${t(ROLE_LABEL_KEY[m.role])} · ${stage.name}`,
      });
    }
    return out;
  };

  const switchTab = (next: 'config' | 'preview') => {
    if (next === 'preview' && problem) {
      MessagePlugin.warning(problem);
      return;
    }
    if (next === 'preview') {
      setPreview({ stageIdx: 0, retries: 0, feed: pushStageFeed([{ kind: 'note', text: t('orch.previewHint') }], 0) });
    }
    setTab(next);
  };

  const advance = () => {
    setPreview(prev => {
      if (prev.stageIdx >= config.stages.length - 1) {
        return { ...prev, feed: [...prev.feed, { kind: 'note', text: t('orch.previewDone') }] };
      }
      const next = prev.stageIdx + 1;
      return { ...prev, stageIdx: next, retries: 0, feed: pushStageFeed(prev.feed, next) };
    });
  };

  const simulateFail = () => {
    setPreview(prev => {
      const stage = config.stages[prev.stageIdx];
      if (!stage?.onFailTarget) {
        return { ...prev, feed: [...prev.feed, { kind: 'note', text: t('orch.previewNoFallback') }] };
      }
      if (prev.retries >= stage.maxRetries) {
        return { ...prev, feed: [...prev.feed, { kind: 'note', text: t('orch.previewRetries') }] };
      }
      const target = config.stages.findIndex(s => s.id === stage.onFailTarget);
      if (target < 0) return prev;
      return {
        stageIdx: target,
        retries: prev.retries + 1,
        feed: pushStageFeed([
          ...prev.feed,
          { kind: 'note', text: `${stage.name} → ${config.stages[target].name}` },
        ], target),
      };
    });
  };

  const doSave = async () => {
    if (problem) {
      MessagePlugin.warning(problem);
      return;
    }
    setSaving(true);
    try {
      await save(config);
      MessagePlugin.success(t('orch.validationOk', { m: config.members.length, s: config.stages.length }));
      onClose();
    } catch (err) {
      MessagePlugin.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const doClear = async () => {
    if (!window.confirm(t('orch.clearConfirm'))) return;
    try {
      await clear();
      MessagePlugin.success(t('orch.clear'));
      onClose();
    } catch (err) {
      MessagePlugin.error(err instanceof Error ? err.message : String(err));
    }
  };

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4"
      style={{ backgroundColor: 'var(--tc-mask-soft)' }}
      onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('orch.title')}
        data-orch-dialog
        className="tc-dialog tc-dialog-large flex w-[min(900px,100%)] flex-col overflow-hidden rounded-2xl"
      >
        {/* 头部：标题 + 两个视图切换；关闭键绝对定位在弹窗右上角（见下方）。
            头部右侧有内容，所以挂 tc-dialog-head 给关闭键留位 —— 不留的话
            「运行态预览」Tab 会被关闭键压住。 */}
        <div
          className="tc-dialog-head flex shrink-0 items-start justify-between gap-3 py-3 pl-5"
          style={{ borderBottom: '1px solid var(--tc-divider)' }}
        >
          <div className="min-w-0">
            <h2 className="text-title-lg" style={{ color: 'var(--td-text-color-primary)' }}>{t('orch.title')}</h2>
            <p className="tc-hint mt-0.5">{t('orch.subtitle')}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <div className="inline-flex rounded-lg p-0.5" style={{ backgroundColor: 'var(--tc-surface-raised)' }}>
              <button
                type="button"
                data-orch-tab="config"
                aria-pressed={tab === 'config'}
                onClick={() => switchTab('config')}
                className="tc-btn-secondary"
                style={tab === 'config' ? { color: 'var(--td-brand-color)' } : undefined}
              >
                {t('orch.tabConfig')}
              </button>
              <button
                type="button"
                data-orch-tab="preview"
                aria-pressed={tab === 'preview'}
                onClick={() => switchTab('preview')}
                className="tc-btn-secondary"
                style={tab === 'preview' ? { color: 'var(--td-brand-color)' } : undefined}
              >
                {t('orch.tabPreview')}
              </button>
            </div>
          </div>
        </div>
        <DialogCloseButton label={t('dialog.close')} onClick={onClose} />

        {tab === 'config' ? (
          <div className="flex min-h-0 flex-1">
            {/* 左：成员槽位 */}
            <div className="flex w-[38%] min-w-0 flex-col" style={{ borderRight: '1px solid var(--tc-divider)' }}>
              <div className="px-4 pt-3">
                <div className="text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>{t('orch.members')}</div>
                <div className="tc-hint mb-2">{t('orch.membersHint')}</div>
                <div className="flex gap-1.5">
                  <span id="orch-add-agent-label" className="sr-only">{t('orch.fieldAgent')}</span>
                  <div className="orch-add-agent-select min-w-0 flex-1">
                    <EnumSelect
                      id="orch-add-agent"
                      labelledBy="orch-add-agent-label"
                      triggerAttrs={{ 'data-orch-add-agent': '' }}
                      optionAttrs={value => ({ 'data-orch-add-agent-option': value, 'data-agent-id': value })}
                      value={addAgent}
                      options={agentOptions.length ? agentOptions : [{ value: addAgent, label: agentName(addAgent) }]}
                      onChange={setAddAgent}
                    />
                  </div>
                  <button type="button" data-orch-add-member onClick={addMember} className="tc-btn-secondary shrink-0">
                    <Plus size={13} /> {t('orch.addMember')}
                  </button>
                </div>
              </div>
              <div className="tc-scroll-fade min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
                {config.members.map((m, i) => {
                  const cat = catalogs[m.agentId];
                  const options = [...(cat?.options ?? [])];
                  if (m.model && !options.some(o => o.value === m.model)) options.push({ value: m.model, label: m.model });
                  return (
                    <div
                      key={m.id}
                      data-orch-member={m.id}
                      {...memberReorder.itemProps(m.id)}
                      className={`orch-reorder-item rounded-lg p-2.5${memberReorder.draggingId === m.id ? ' orch-reorder-dragging' : ''}`}
                      style={{ backgroundColor: 'var(--tc-surface-raised)', border: '1px solid var(--tc-edge)' }}
                    >
                      <div className="mb-2 flex items-center gap-2">
                        <span
                          className="orch-reorder-handle inline-flex shrink-0 cursor-grab items-center text-[var(--td-text-color-placeholder)] hover:text-[var(--td-text-color-primary)]"
                          title={t('orch.dragHandle')}
                          aria-label={t('orch.dragHandle')}
                          {...memberReorder.handleProps(m.id)}
                        >
                          <GripVertical size={13} aria-hidden="true" />
                        </span>
                        <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>#{i + 1}</span>
                        <span className="min-w-0 flex-1 truncate text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                          {agentName(m.agentId)}
                        </span>
                        <button
                          type="button"
                          data-orch-member-remove={m.id}
                          title={t('orch.removeMember')}
                          aria-label={t('orch.removeMember')}
                          onClick={() => removeMember(m.id)}
                          className="tc-icon-btn h-6 w-6"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <label className="block">
                          <span className="tc-hint block">{t('orch.fieldRole')}</span>
                          <select
                            data-orch-member-role={m.id}
                            value={m.role}
                            onChange={e => {
                              const role = e.target.value as GroupMemberRole;
                              updateSlot(m.id, { role, rolePrompt: t(ROLE_PROMPT_KEY[role]) });
                            }}
                            className="mt-1 w-full rounded-lg px-2 py-1 text-caption"
                            style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-primary)', border: '1px solid var(--tc-edge-strong)' }}
                          >
                            {ORCH_ROLES.map(r => <option key={r} value={r}>{t(ROLE_LABEL_KEY[r])}</option>)}
                          </select>
                        </label>
                        <label className="block">
                          <span className="tc-hint block">{t('orch.fieldModel')}</span>
                          {cat?.manual ? (
                            <input
                              data-orch-member-model={m.id}
                              value={m.model}
                              onChange={e => updateSlot(m.id, { model: e.target.value })}
                              placeholder={t('orch.followDefault')}
                              className="mt-1 w-full rounded-lg px-2 py-1 text-caption"
                              style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-primary)', border: '1px solid var(--tc-edge-strong)' }}
                            />
                          ) : (
                            <select
                              data-orch-member-model={m.id}
                              data-model-readonly={cat && !cat.selectable ? 'true' : undefined}
                              disabled={!!cat && !cat.selectable}
                              value={m.model}
                              onChange={e => updateSlot(m.id, { model: e.target.value })}
                              className="mt-1 w-full rounded-lg px-2 py-1 text-caption"
                              style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-primary)', border: '1px solid var(--tc-edge-strong)' }}
                            >
                              <option value="">{t('orch.followDefault')}</option>
                              {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                            </select>
                          )}
                        </label>
                      </div>
                      <label className="mt-2 block">
                        <span className="tc-hint block">{t('orch.fieldPrompt')}</span>
                        <input
                          data-orch-member-prompt={m.id}
                          value={m.rolePrompt}
                          maxLength={500}
                          onChange={e => updateSlot(m.id, { rolePrompt: e.target.value })}
                          className="mt-1 w-full rounded-lg px-2 py-1 text-caption"
                          style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-primary)', border: '1px solid var(--tc-edge-strong)' }}
                        />
                      </label>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* 右：阶段流水线 */}
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="px-4 pt-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>{t('orch.stages')}</div>
                    <div className="tc-hint">{t('orch.stagesHint')}</div>
                  </div>
                  <button type="button" data-orch-add-stage onClick={addStage} className="tc-btn-secondary shrink-0">
                    <Plus size={13} /> {t('orch.addStage')}
                  </button>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1.5 border-b pb-2" style={{ borderColor: 'var(--tc-divider)' }}>
                  <span className="tc-hint">{t('orch.template')}</span>
                  {(['rd', 'review', 'full'] as TemplateId[]).map(id => (
                    <button
                      key={id}
                      type="button"
                      data-orch-template={id}
                      onClick={() => setConfig(buildTemplate(id, t))}
                      className="tc-btn-secondary"
                    >
                      {t(`orch.tpl${id.charAt(0).toUpperCase()}${id.slice(1)}` as MessageKey)}
                    </button>
                  ))}
                </div>
              </div>
              <div className="tc-scroll-fade min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
                {config.stages.length === 0 && <div className="tc-hint">{t('orch.empty')}</div>}
                {config.stages.map((s, i) => (
                  <div
                    key={s.id}
                    data-orch-stage={s.id}
                    {...stageReorder.itemProps(s.id)}
                    className={`orch-reorder-item rounded-lg p-2.5${stageReorder.draggingId === s.id ? ' orch-reorder-dragging' : ''}`}
                    style={{ backgroundColor: 'var(--tc-surface-raised)', border: '1px solid var(--tc-edge)' }}
                  >
                    <div className="flex items-center gap-1.5">
                      <span
                        className="orch-reorder-handle inline-flex shrink-0 cursor-grab items-center text-[var(--td-text-color-placeholder)] hover:text-[var(--td-text-color-primary)]"
                        title={t('orch.dragHandle')}
                        aria-label={t('orch.dragHandle')}
                        {...stageReorder.handleProps(s.id)}
                      >
                        <GripVertical size={13} aria-hidden="true" />
                      </span>
                      <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>{i + 1}</span>
                      <input
                        data-orch-stage-name={s.id}
                        aria-label={t('orch.stageName')}
                        value={s.name}
                        maxLength={80}
                        onChange={e => updateStage(s.id, { name: e.target.value })}
                        className="min-w-0 flex-1 rounded-lg px-2 py-1 text-body"
                        style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-primary)', border: '1px solid var(--tc-edge-strong)' }}
                      />
                      <select
                        data-orch-stage-exec={s.id}
                        aria-label={t('orch.stageExecution')}
                        value={s.execution}
                        onChange={e => updateStage(s.id, { execution: e.target.value as GroupOrchestrationStage['execution'] })}
                        className="rounded-lg px-1.5 py-1 text-caption"
                        style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-primary)', border: '1px solid var(--tc-edge-strong)' }}
                      >
                        {ORCH_EXECUTIONS.map(x => <option key={x} value={x}>{t(x === 'parallel' ? 'orch.execParallel' : 'orch.execSequential')}</option>)}
                      </select>
                      <button type="button" data-orch-stage-up={i} title={t('orch.moveUp')} aria-label={t('orch.moveUp')} onClick={() => moveStage(i, -1)} className="tc-icon-btn h-6 w-6" disabled={i === 0}><ArrowUp size={13} /></button>
                      <button type="button" data-orch-stage-down={i} title={t('orch.moveDown')} aria-label={t('orch.moveDown')} onClick={() => moveStage(i, 1)} className="tc-icon-btn h-6 w-6" disabled={i === config.stages.length - 1}><ArrowDown size={13} /></button>
                      <button type="button" data-orch-stage-remove={s.id} title={t('orch.removeStage')} aria-label={t('orch.removeStage')} onClick={() => removeStage(s.id)} className="tc-icon-btn h-6 w-6"><Trash2 size={13} /></button>
                    </div>
                    <div className="mt-2">
                      <span className="tc-hint block">{t('orch.stageMembers')}</span>
                      <div className="mt-1 flex flex-wrap gap-1">
                        {config.members.map(m => {
                          const on = s.memberIds.includes(m.id);
                          return (
                            <button
                              key={m.id}
                              type="button"
                              data-orch-stage-member={`${s.id}:${m.id}`}
                              aria-pressed={on}
                              onClick={() => updateStage(s.id, {
                                memberIds: on ? s.memberIds.filter(x => x !== m.id) : [...s.memberIds, m.id],
                              })}
                              className="tc-btn-secondary"
                              style={on ? { color: 'var(--td-brand-color)', borderColor: 'var(--td-brand-color)' } : undefined}
                            >
                              {agentName(m.agentId)} · {t(ROLE_LABEL_KEY[m.role])}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <div className="mt-2">
                      <span className="tc-hint block">{t('orch.stageChecklist')}</span>
                      <input
                        data-orch-stage-checklist={s.id}
                        aria-label={t('orch.stageChecklist')}
                        value={s.checklist ?? ''}
                        maxLength={1000}
                        placeholder={t('orch.stageChecklistHint')}
                        onChange={e => updateStage(s.id, { checklist: e.target.value })}
                        className="mt-1 w-full rounded-lg px-2 py-1 text-caption"
                        style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-primary)', border: '1px solid var(--tc-edge-strong)' }}
                      />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-2 border-t pt-2" style={{ borderColor: 'var(--tc-divider)' }}>
                      <span className="tc-hint">{t('orch.failPolicy')}</span>
                      <select
                        data-orch-stage-policy={s.id}
                        aria-label={t('orch.failPolicy')}
                        value={s.failurePolicy}
                        onChange={e => updateStage(s.id, { failurePolicy: e.target.value as GroupOrchestrationStage['failurePolicy'] })}
                        className="rounded-lg px-1.5 py-1 text-caption"
                        style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-primary)', border: '1px solid var(--tc-edge-strong)' }}
                      >
                        {ORCH_FAILURE_POLICIES.map(x => <option key={x} value={x}>{t(x === 'manual' ? 'orch.failManual' : x === 'auto' ? 'orch.failAuto' : 'orch.failOff')}</option>)}
                      </select>
                      {i > 0 && (
                        <>
                          <span className="tc-hint">{t('orch.failTarget')}</span>
                          <select
                            data-orch-stage-fail={s.id}
                            aria-label={t('orch.failTarget')}
                            value={s.onFailTarget}
                            onChange={e => updateStage(s.id, { onFailTarget: e.target.value })}
                            className="rounded-lg px-1.5 py-1 text-caption"
                            style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-primary)', border: '1px solid var(--tc-edge-strong)' }}
                          >
                            <option value="">{t('orch.noFallback')}</option>
                            {config.stages.slice(0, i).map(prev => <option key={prev.id} value={prev.id}>{prev.name}</option>)}
                          </select>
                          {s.onFailTarget && (
                            <label className="flex items-center gap-1 text-caption">
                              {t('orch.retries')}
                              <input
                                data-orch-stage-retries={s.id}
                                type="number"
                                min={1}
                                max={5}
                                value={s.maxRetries}
                                onChange={e => updateStage(s.id, { maxRetries: Math.max(1, Math.min(5, Number(e.target.value) || 1)) })}
                                className="w-12 rounded-lg px-1 py-1 text-center"
                                style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-primary)', border: '1px solid var(--tc-edge-strong)' }}
                              />
                              {t('orch.times')}
                            </label>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* 运行态：阶段胶囊 + 仿真控制 */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5" style={{ borderBottom: '1px solid var(--tc-divider)' }}>
              <div data-orch-preview-stages className="flex flex-wrap items-center gap-1">
                {config.stages.map((s, i) => {
                  const done = i < preview.stageIdx;
                  const active = i === preview.stageIdx;
                  return (
                    <span
                      key={s.id}
                      data-orch-preview-stage={i}
                      data-state={done ? 'done' : active ? 'active' : 'pending'}
                      className="rounded-lg px-2 py-1 text-caption"
                      style={{
                        backgroundColor: active ? 'var(--tc-fill-selected)' : 'var(--tc-surface-raised)',
                        color: active ? 'var(--td-brand-color)' : 'var(--td-text-color-secondary)',
                      }}
                    >
                      {done ? '✓' : active ? '●' : '○'} {i + 1}. {s.name}
                    </span>
                  );
                })}
              </div>
              <div className="flex gap-1.5">
                <button type="button" data-orch-preview-advance onClick={advance} className="tc-btn-brand">{t('orch.previewAdvance')}</button>
                <button type="button" data-orch-preview-fail onClick={simulateFail} className="tc-btn-secondary">{t('orch.previewFail')}</button>
                <button type="button" data-orch-preview-reset onClick={() => setPreview({ stageIdx: 0, retries: 0, feed: pushStageFeed([{ kind: 'note', text: t('orch.previewHint') }], 0) })} className="tc-btn-secondary">{t('orch.previewReset')}</button>
              </div>
            </div>
            <div className="flex min-h-0 flex-1">
              <div
                className="shrink-0 space-y-1.5 overflow-y-auto p-3"
                style={{ width: 'var(--tc-member-panel-width)', borderRight: '1px solid var(--tc-divider)' }}
              >
                {config.members.map((m, i) => (
                  <div key={m.id} className="rounded-lg p-2" style={{ backgroundColor: 'var(--tc-surface-raised)' }}>
                    <div className="truncate text-caption" style={{ color: 'var(--td-text-color-primary)' }}>
                      {agentName(m.agentId)} · {t(ROLE_LABEL_KEY[m.role])}
                    </div>
                    <div className="truncate text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                      {t('orch.previewModel')}：{m.model || t('orch.followDefault')}
                    </div>
                    <div className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>{t('orch.previewSlot')} #{i + 1}</div>
                  </div>
                ))}
              </div>
              <div data-orch-preview-feed className="tc-scroll-fade min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
                {preview.feed.map((item, i) => item.kind === 'note' ? (
                  <div key={i} data-orch-preview-note className="text-center text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>{item.text}</div>
                ) : (
                  <div key={i} data-orch-preview-message className="rounded-lg p-2.5" style={{ backgroundColor: 'var(--tc-surface-raised)' }}>
                    <div className="flex flex-wrap items-center gap-2 text-caption">
                      <span style={{ color: 'var(--td-text-color-primary)' }}>{agentName(item.agentId ?? '')}</span>
                      <span style={{ color: 'var(--td-brand-color)' }}>{item.role ? t(ROLE_LABEL_KEY[item.role]) : ''}</span>
                      <span style={{ color: 'var(--td-text-color-placeholder)' }}>{item.model || t('orch.followDefault')}</span>
                      {item.worktree && <span style={{ color: 'var(--td-success-color)' }}>{item.worktree}</span>}
                    </div>
                    <div className="mt-1 text-body" style={{ color: 'var(--td-text-color-primary)' }}>{item.text}</div>
                  </div>
                ))}
              </div>
            </div>
            <div className="shrink-0 px-4 py-2" style={{ borderTop: '1px solid var(--tc-divider)' }}>
              <div className="flex items-center gap-2">
                <input
                  data-orch-preview-note-input
                  value={note}
                  onChange={e => setNote(e.target.value)}
                  placeholder={t('orch.previewInjectHint')}
                  className="min-w-0 flex-1 rounded-lg px-2.5 py-1.5 text-caption"
                  style={{ backgroundColor: 'var(--tc-surface-raised)', color: 'var(--td-text-color-primary)', border: '1px solid var(--tc-edge-strong)' }}
                />
                <button
                  type="button"
                  data-orch-preview-inject
                  className="tc-btn-secondary"
                  onClick={() => {
                    if (!note.trim()) return;
                    setPreview(prev => ({ ...prev, feed: [...prev.feed, { kind: 'note', text: note.trim() }] }));
                    setNote('');
                  }}
                >
                  {t('orch.previewInject')}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 底部：校验反馈 + 保存 */}
        <div className="flex shrink-0 items-center justify-between gap-2 px-5 py-3" style={{ borderTop: '1px solid var(--tc-divider)' }}>
          {tab === 'config' ? (
            <>
              <span
                data-orch-validation
                data-ok={problem ? 'false' : 'true'}
                className="text-caption"
                style={{ color: problem ? 'var(--td-error-color)' : 'var(--td-success-color)' }}
              >
                {problem ?? t('orch.validationOk', { m: config.members.length, s: config.stages.length })}
              </span>
              <div className="flex gap-2">
                <button type="button" data-orch-clear onClick={() => void doClear()} className="tc-btn-secondary">{t('orch.clear')}</button>
                <button type="button" data-orch-save disabled={saving} onClick={() => void doSave()} className="tc-btn-brand">{saving ? t('orch.saving') : t('orch.save')}</button>
              </div>
            </>
          ) : (
            <span className="tc-hint">{t('orch.previewHint')}</span>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
