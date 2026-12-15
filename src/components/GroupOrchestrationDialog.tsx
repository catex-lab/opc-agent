import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useModalA11y } from '../hooks/useModalA11y';
import { createPortal } from 'react-dom';
import { MessagePlugin } from 'tdesign-react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useTranslation, type MessageKey } from '../i18n';
import { useGroupOrchestration } from '../hooks/useGroupOrchestration';
import { SortableList } from './SortableList';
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
import { TcButton } from './TcButton';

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
  const dialogRef = useModalA11y({ open, onClose });
  const { config, setConfig, load, save, clear } = orch;
  const [tab, setTab] = useState<'config' | 'preview' | 'ledger'>('config');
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

  /**
   * 实时拖拽 onCommit 在 pointerup 当场要读最新顺序，不能等 React 提交 state。
   * patch 会同步写这个 ref，render 时也同步一次（覆盖 load / 模板等非 patch 更新）。
   */
  const configRef = useRef(config);
  configRef.current = config;
  const beforeDragRef = useRef<GroupOrchestrationConfig | null>(null);

  /**
   * 配置草稿更新。深拷贝后 fn(draft)。
   * 同步写 configRef：拖拽 onCommit 在 pointerup 当场读它拿最新顺序，
   * 不能等 React 提交 state（那一帧可能还没到）。
   */
  const patch = useCallback((fn: (draft: GroupOrchestrationConfig) => void) => {
    setConfig(prev => {
      const draft: GroupOrchestrationConfig = {
        members: prev.members.map(m => ({ ...m })),
        stages: prev.stages.map(s => ({ ...s, memberIds: [...s.memberIds] })),
      };
      fn(draft);
      configRef.current = draft;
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

  /** M2：预算只改这两项，其余配置原样保留（整份 PUT 时一起发） */
  const updateBudget = (changes: { budgetTokens?: number | null; budgetCostUsd?: number | null }) =>
    setConfig(prev => ({
      ...prev,
      budget: {
        budgetTokens: prev.budget?.budgetTokens ?? null,
        budgetCostUsd: prev.budget?.budgetCostUsd ?? null,
        ...changes,
      },
    }));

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
   * 成员 / 阶段两套拖拽迁到通用 SortableList（实时让位）。
   *
   * onChange 只重排本地 draft（走 patch 的深拷贝口径）；onCommit 在松手时
   * 校验 + 整份 PUT。三处不能省：
   *  - 用 configRef 读最新 config：onCommit 的闭包会锁住旧 config，
   *    而实时让位期间 onChange 已连改多次 state；
   *  - 不能复用 doSave：那个成功后 onClose，拖拽会每拖一次关一次弹窗；
   *  - 失败回滚到拖拽前快照：校验失败（如阶段没成员）或 PUT 失败时，
   *    本地顺序必须退回，否则界面显示的顺序和库里不一致。
   */
  const reorderDraft = useCallback((kind: 'members' | 'stages', nextIds: string[]) => {
    if (!beforeDragRef.current) {
      const cur = configRef.current;
      beforeDragRef.current = {
        members: cur.members.map(m => ({ ...m })),
        stages: cur.stages.map(s => ({ ...s, memberIds: [...s.memberIds] })),
      };
    }
    patch(d => {
      const list = kind === 'members' ? d.members : d.stages;
      const byId = new Map(list.map(x => [x.id, x]));
      const reordered = nextIds.map(id => byId.get(id)).filter((x): x is NonNullable<typeof x> => !!x);
      if (kind === 'members') d.members = reordered as typeof d.members;
      else {
        d.stages = reordered as typeof d.stages;
        // 与 moveStage 同一条规则：退回目标不能指向自己或更后的阶段。
        d.stages.forEach((s, i) => {
          const target = d.stages.findIndex(x => x.id === s.onFailTarget);
          if (s.onFailTarget && (target === -1 || target >= i)) s.onFailTarget = '';
        });
      }
    });
  }, [patch]);

  const commitReorder = useCallback(async () => {
    const snapshot = beforeDragRef.current;
    beforeDragRef.current = null;
    // 用 ref 取实时让位后的最新 config（闭包里的 config 是旧的）。
    const candidate = configRef.current;
    const problem = validateOrchestration(candidate);
    if (problem) {
      if (snapshot) setConfig(snapshot);
      MessagePlugin.warning(problem);
      return;
    }
    try {
      await save(candidate);
    } catch (err) {
      if (snapshot) setConfig(snapshot);
      MessagePlugin.error(err instanceof Error ? err.message : String(err));
    }
  }, [save]);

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

  const switchTab = (next: 'config' | 'preview' | 'ledger') => {
    // M2：台账是只读的运行数据，不依赖当前草稿是否合法 —— 配置有错也能看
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
        ref={dialogRef}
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
              <button
                type="button"
                data-orch-tab="ledger"
                aria-pressed={tab === 'ledger'}
                onClick={() => switchTab('ledger')}
                className="tc-btn-secondary"
                style={tab === 'ledger' ? { color: 'var(--td-brand-color)' } : undefined}
              >
                {t('orch.tabLedger')}
              </button>
            </div>
          </div>
        </div>
        <DialogCloseButton label={t('dialog.close')} onClick={onClose} />

        {tab === 'config' ? (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* M2：编排预算。两项都空 = 不设上限；任一触顶即停止派发。 */}
            <div
              className="flex shrink-0 flex-wrap items-center gap-2 px-4 py-2"
              style={{ borderBottom: '1px solid var(--tc-divider)' }}
            >
              <span className="text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                {t('orch.budget')}
              </span>
              <input
                data-orch-budget-tokens
                type="number"
                min={1}
                step={1000}
                inputMode="numeric"
                aria-label={t('orch.budgetTokens')}
                placeholder={t('orch.budgetTokens')}
                value={config.budget?.budgetTokens ?? ''}
                onChange={e => {
                  const v = e.target.value.trim();
                  updateBudget({ budgetTokens: v === '' ? null : Number(v) });
                }}
                className="w-28 rounded-lg px-2 py-1 text-body"
                style={{
                  backgroundColor: 'var(--tc-surface-content)',
                  color: 'var(--td-text-color-primary)',
                  border: '1px solid var(--tc-edge-strong)',
                }}
              />
              <span className="tc-hint">tokens</span>
              <input
                data-orch-budget-cost
                type="number"
                min={0.01}
                step={0.1}
                inputMode="decimal"
                aria-label={t('orch.budgetCost')}
                placeholder={t('orch.budgetCost')}
                value={config.budget?.budgetCostUsd ?? ''}
                onChange={e => {
                  const v = e.target.value.trim();
                  updateBudget({ budgetCostUsd: v === '' ? null : Number(v) });
                }}
                className="w-28 rounded-lg px-2 py-1 text-body"
                style={{
                  backgroundColor: 'var(--tc-surface-content)',
                  color: 'var(--td-text-color-primary)',
                  border: '1px solid var(--tc-edge-strong)',
                }}
              />
              <span className="tc-hint">USD</span>
              <span className="tc-hint">{t('orch.budgetHint')}</span>
            </div>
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
                  <TcButton data-orch-add-member onClick={addMember} className="shrink-0">
                    <Plus size={13} /> {t('orch.addMember')}
                  </TcButton>
                </div>
              </div>
              <div className="tc-scroll-fade min-h-0 flex-1 overflow-y-auto p-3">
                <SortableList
                  items={config.members.map(m => m.id)}
                  onChange={nextIds => reorderDraft('members', nextIds)}
                  onCommit={() => void commitReorder()}
                  handleLabel={t('orch.dragHandle')}
                  itemAttrs={id => ({ 'data-orch-member': id })}
                  emptyPlaceholder={<span className="tc-hint">{t('orch.empty')}</span>}
                  renderItem={(id, i) => {
                    const m = config.members.find(x => x.id === id)!;
                    const cat = catalogs[m.agentId];
                    const options = [...(cat?.options ?? [])];
                    if (m.model && !options.some(o => o.value === m.model)) options.push({ value: m.model, label: m.model });
                    return (
                      <div className="min-w-0 flex-1">
                        <div className="mb-2 flex items-center gap-2">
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
                  }}
                />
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
                  <TcButton data-orch-add-stage onClick={addStage} className="shrink-0">
                    <Plus size={13} /> {t('orch.addStage')}
                  </TcButton>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1.5 border-b pb-2" style={{ borderColor: 'var(--tc-divider)' }}>
                  <span className="tc-hint">{t('orch.template')}</span>
                  {(['rd', 'review', 'full'] as TemplateId[]).map(id => (
                    <TcButton
                      key={id}
                      data-orch-template={id}
                      onClick={() => setConfig(buildTemplate(id, t))}
                    >
                      {t(`orch.tpl${id.charAt(0).toUpperCase()}${id.slice(1)}` as MessageKey)}
                    </TcButton>
                  ))}
                </div>
              </div>
              <div className="tc-scroll-fade min-h-0 flex-1 overflow-y-auto p-3">
                <SortableList
                  items={config.stages.map(s => s.id)}
                  onChange={nextIds => reorderDraft('stages', nextIds)}
                  onCommit={() => void commitReorder()}
                  handleLabel={t('orch.dragHandle')}
                  itemAttrs={id => ({ 'data-orch-stage': id })}
                  emptyPlaceholder={<span className="tc-hint">{t('orch.empty')}</span>}
                  renderItem={(id, i) => {
                    const s = config.stages.find(x => x.id === id)!;
                    return (
                    <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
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
                        onChange={e => {
                          const execution = e.target.value as GroupOrchestrationStage['execution'];
                          updateStage(s.id, {
                            execution,
                            // 切到 custom 时用当前成员顺序做初值 —— 否则
                            // 「选了自定义顺序但 order 是空的」会被服务端 400 挡回。
                            // 切走时清空：非 custom 模式留着一份没人读的顺序，
                            // 下次切回来会看到一份过期顺序。
                            order: execution === 'custom' ? [...s.memberIds] : [],
                          });
                        }}
                        className="rounded-lg px-1.5 py-1 text-caption"
                        style={{ backgroundColor: 'var(--tc-surface-content)', color: 'var(--td-text-color-primary)', border: '1px solid var(--tc-edge-strong)' }}
                      >
                        {ORCH_EXECUTIONS.map(x => (
                          <option key={x} value={x}>
                            {t(
                              x === 'parallel'
                                ? 'orch.execParallel'
                                : x === 'custom'
                                  ? 'orch.execCustom'
                                  : 'orch.execSequential'
                            )}
                          </option>
                        ))}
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
                              onClick={() => {
                                const memberIds = on
                                  ? s.memberIds.filter(x => x !== m.id)
                                  : [...s.memberIds, m.id];
                                // custom：order 必须与 memberIds 保持同一集合
                                // （不重不漏），否则服务端 400。增删成员时同步维护。
                                const order =
                                  s.execution === 'custom'
                                    ? on
                                      ? (s.order ?? []).filter(x => x !== m.id)
                                      : [...(s.order ?? []), m.id]
                                    : s.order;
                                updateStage(s.id, { memberIds, ...(order ? { order } : {}) });
                              }}
                              className="tc-btn-secondary"
                              style={on ? { color: 'var(--td-brand-color)', borderColor: 'var(--td-brand-color)' } : undefined}
                            >
                              {agentName(m.agentId)} · {t(ROLE_LABEL_KEY[m.role])}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    {s.execution === 'custom' && (
                      <div className="mt-2" data-orch-order={s.id}>
                        <span className="tc-hint block">{t('orch.customOrder')}</span>
                        <ol className="mt-1 flex flex-col gap-1">
                          {(s.order && s.order.length ? s.order : s.memberIds).map((mid, k, arr) => {
                            const slot = config.members.find(x => x.id === mid);
                            const move = (delta: number) => {
                              const next = [...arr];
                              const j = k + delta;
                              if (j < 0 || j >= next.length) return;
                              [next[k], next[j]] = [next[j], next[k]];
                              updateStage(s.id, { order: next });
                            };
                            return (
                              <li
                                key={mid}
                                className="flex items-center gap-1"
                                data-orch-order-item={mid}
                              >
                                <span
                                  className="min-w-0 flex-1 truncate text-caption"
                                  style={{ color: 'var(--td-text-color-primary)' }}
                                >
                                  {k + 1}. {slot ? agentName(slot.agentId) : mid}
                                </span>
                                <button
                                  type="button"
                                  className="tc-icon-btn h-6 w-6"
                                  disabled={k === 0}
                                  title={t('orch.moveUp')}
                                  aria-label={t('orch.moveUp')}
                                  onClick={() => move(-1)}
                                >
                                  <ArrowUp size={13} />
                                </button>
                                <button
                                  type="button"
                                  className="tc-icon-btn h-6 w-6"
                                  disabled={k === arr.length - 1}
                                  title={t('orch.moveDown')}
                                  aria-label={t('orch.moveDown')}
                                  onClick={() => move(1)}
                                >
                                  <ArrowDown size={13} />
                                </button>
                              </li>
                            );
                          })}
                        </ol>
                      </div>
                    )}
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
                    );
                  }}
                />
              </div>
            </div>
            </div>
          </div>
        ) : tab === 'preview' ? (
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
                <TcButton intent="primary" data-orch-preview-advance onClick={advance}>{t('orch.previewAdvance')}</TcButton>
                <TcButton data-orch-preview-fail onClick={simulateFail}>{t('orch.previewFail')}</TcButton>
                <TcButton data-orch-preview-reset onClick={() => setPreview({ stageIdx: 0, retries: 0, feed: pushStageFeed([{ kind: 'note', text: t('orch.previewHint') }], 0) })}>{t('orch.previewReset')}</TcButton>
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
                <TcButton
                  data-orch-preview-inject
                  onClick={() => {
                    if (!note.trim()) return;
                    setPreview(prev => ({ ...prev, feed: [...prev.feed, { kind: 'note', text: note.trim() }] }));
                    setNote('');
                  }}
                >
                  {t('orch.previewInject')}
                </TcButton>
              </div>
            </div>
          </div>
        ) : (
          <OrchestrationLedgerPanel sessionId={sessionId ?? ''} />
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
                <TcButton data-orch-clear onClick={() => void doClear()}>{t('orch.clear')}</TcButton>
                <TcButton intent="primary" data-orch-save disabled={saving} onClick={() => void doSave()}>{saving ? t('orch.saving') : t('orch.save')}</TcButton>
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

/**
 * M2：编排台账面板（只读）。
 *
 * 数据来自 `GET /api/sessions/:id/orchestration-ledger`，与预算熔断用的是
 * **同一份累计数**（SUM 台账），所以用户看到的余额和引擎判定不会打架。
 *
 * 为什么单独一个组件而不是塞进配置区：台账是「跑过什么」的运行数据，
 * 与「将要怎么跑」的草稿互不影响 —— 配置有错时也应该能看历史。
 */
interface LedgerRow {
  id: string;
  agent_id: string;
  phase: string;
  status: string;
  tokens: number | null;
  cost_usd: number | null;
  duration_ms: number | null;
  created_at: string;
  member_id: string | null;
  stage_id: string | null;
}

function OrchestrationLedgerPanel({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<LedgerRow[] | null>(null);
  const [spend, setSpend] = useState<{ tokens: number; costUsd: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!sessionId) return;
    let alive = true;
    (async () => {
      try {
        const res = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/orchestration-ledger`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as {
          entries?: LedgerRow[];
          spend?: { tokens?: number; costUsd?: number };
        };
        if (!alive) return;
        setRows(Array.isArray(body.entries) ? body.entries : []);
        setSpend({
          tokens: typeof body.spend?.tokens === 'number' ? body.spend.tokens : 0,
          costUsd: typeof body.spend?.costUsd === 'number' ? body.spend.costUsd : 0,
        });
        setError(null);
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [sessionId]);

  const dash = '—';
  return (
    <div data-orch-ledger className="flex min-h-0 flex-1 flex-col">
      <div
        className="flex shrink-0 flex-wrap items-center gap-3 px-4 py-2"
        style={{ borderBottom: '1px solid var(--tc-divider)' }}
      >
        <span className="text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
          {t('orch.ledgerTitle')}
        </span>
        {spend && (
          <span className="tc-hint" data-orch-ledger-spend>
            {t('orch.ledgerSpend', {
              tokens: spend.tokens.toLocaleString('en-US'),
              cost: spend.costUsd.toFixed(4),
            })}
          </span>
        )}
      </div>
      {error ? (
        <div className="p-4 text-caption" style={{ color: 'var(--td-error-color)' }}>{error}</div>
      ) : !rows ? (
        <div className="p-4 tc-hint">{t('orch.ledgerLoading')}</div>
      ) : rows.length === 0 ? (
        <div className="p-4 tc-hint">{t('orch.ledgerEmpty')}</div>
      ) : (
        <div className="tc-scroll-fade min-h-0 flex-1 overflow-y-auto p-3">
          <table className="w-full text-caption">
            <thead>
              <tr style={{ color: 'var(--td-text-color-placeholder)' }}>
                <th className="py-1 text-left font-normal">{t('orch.ledgerAgent')}</th>
                <th className="py-1 text-left font-normal">{t('orch.ledgerPhase')}</th>
                <th className="py-1 text-left font-normal">{t('orch.ledgerStatus')}</th>
                <th className="py-1 text-right font-normal">{t('orch.ledgerTokens')}</th>
                <th className="py-1 text-right font-normal">{t('orch.ledgerCost')}</th>
                <th className="py-1 text-right font-normal">{t('orch.ledgerDuration')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.id} data-orch-ledger-row style={{ borderTop: '1px solid var(--tc-divider)' }}>
                  <td className="py-1" style={{ color: 'var(--td-text-color-primary)' }}>{r.agent_id}</td>
                  <td className="py-1">{r.phase}</td>
                  <td className="py-1">{r.status}</td>
                  <td className="py-1 text-right">{r.tokens == null ? dash : r.tokens.toLocaleString('en-US')}</td>
                  <td className="py-1 text-right">{r.cost_usd == null ? dash : `$${r.cost_usd.toFixed(4)}`}</td>
                  <td className="py-1 text-right">{r.duration_ms == null ? dash : `${(r.duration_ms / 1000).toFixed(1)}s`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
