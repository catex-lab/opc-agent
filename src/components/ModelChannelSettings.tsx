import { useCallback, useEffect, useMemo, useState } from 'react';
import { Checkbox, Input, MessagePlugin, Switch } from 'tdesign-react';
import { Plus, RefreshCw, X, Zap } from 'lucide-react';
import { TcButton } from './TcButton';
import { EnumSelect } from './EnumSelect';
import { useTranslation, type MessageKey, type Translate } from '../i18n';
import { api } from '../api';
import { httpErrorText } from '../lib/http-error';
import { emitCredentialsChanged } from '../lib/credentialEvents';
import {
  CHANNEL_AGENT_TARGETS,
  CHANNEL_PROTOCOLS,
  CURRENT_CHANNEL_PHASE,
  agentChannelEligibility,
  protocolLabel,
  type ChannelAgentTarget,
  type ChannelMethod,
  type ChannelNote,
  type ChannelProtocol,
  type ChannelReason,
  type ChannelScope,
} from '../../shared/model-channel';
import {
  CHANNEL_PRESETS,
  PRESET_DEFAULT_PROTOCOL,
  findChannelPreset,
  presetEndpointFor,
  presetProtocolsOf,
} from '../../shared/model-channel-presets';

/**
 * 「模型通道」设置分区（设计文档 V2 §三）。
 *
 * 四块结构：
 *   1. 页头：标题 + 说明 + 右上角主按钮「+ 添加通道」；
 *   2. 我的通道：每条一张卡（名称 / 协议 / 地址 / Key 掩码 / 模型 / 已选 Agent 数），
 *      逐家同步状态徽标（成功绿 / 不支持橙并写明原因），操作：测试连接 / 编辑 / 删除；
 *   3. 添加/编辑表单：预设 + 自定义、名称、base_url、API Key、协议多选、模型；
 *   4. 作用域选择器：21 家勾选卡片（不能同步的置灰写明原因，协议不匹配实时置灰）、
 *      「全部 Agent」开关（默认关，打开先警示）、底部橙色警示横幅 + 取消 / 测试连接 / 保存并同步。
 *
 * 同页下方单独一区「工具 Key」：与模型通道分开建模、分开文案。
 *
 * 视觉只走既有设计令牌与控件类（TcButton / EnumSelect / tc-chip / tc-channel-*），
 * 不写死色值、不造新字号档；浅色深色共用同一套语义令牌。
 */

interface ChannelSyncEntry {
  agentId: string;
  status: 'synced' | 'unsupported';
  reason?: ChannelReason;
  scope?: 'opc-only' | 'opc-and-cli';
  via?: ChannelMethod;
  note?: ChannelNote;
  env?: string[];
  write?: {
    status: 'planned' | 'written' | 'restored' | 'failed';
    file?: string;
    backup?: string;
    verified?: boolean;
    error?: string;
  };
}

interface ChannelView {
  id: string;
  name: string;
  preset?: string;
  protocols: ChannelProtocol[];
  baseUrl: string;
  maskedKey: string;
  hasKey: boolean;
  models: string[];
  scope: ChannelScope;
  createdAt: number;
  updatedAt: number;
  effectiveAgents: string[];
  sync: ChannelSyncEntry[];
}

interface ToolKeyView {
  id: string;
  name: string;
  envName: string;
  maskedKey: string;
  hasKey: boolean;
  scope: ChannelScope;
  createdAt: number;
  updatedAt: number;
}

interface StorageStatus {
  mode: 'encrypted' | 'plaintext-degraded' | 'locked';
  encrypted: boolean;
  backend: string;
  reason: string | null;
  migrationError: string | null;
}

interface StoreView {
  channels: ChannelView[];
  toolKeys: ToolKeyView[];
  storage: StorageStatus;
}

interface ChannelDraft {
  id: string | null;
  name: string;
  /** 名称是否仍为「选预设自动回填、未被用户手改」；换供应商时可跟随更新 */
  nameAutoFilled: boolean;
  preset: string;
  baseUrl: string;
  apiKey: string;
  protocols: ChannelProtocol[];
  models: string[];
  manualModel: string;
  scopeMode: 'all' | 'selected';
  agents: string[];
}

interface ToolKeyDraft {
  id: string | null;
  name: string;
  envName: string;
  apiKey: string;
  scopeMode: 'all' | 'selected';
  agents: string[];
}

interface WritePlanView {
  channelId: string;
  refEnvName: string;
  targets: Array<{
    agentId: string;
    file: string;
    format: string;
    exists: boolean;
    protocol: ChannelProtocol;
    refEnvName: string;
  }>;
}

interface ProbeResult {
  ok: boolean;
  baseUrl?: string;
  modelsUrl?: string;
  models?: string[];
  results?: Array<{ protocol: ChannelProtocol; ok: boolean; status?: number; error?: string; models: string[] }>;
  error?: string;
}

const EMPTY_CHANNEL_DRAFT = (): ChannelDraft => ({
  id: null,
  name: '',
  nameAutoFilled: false,
  preset: 'custom',
  baseUrl: '',
  apiKey: '',
  protocols: ['chat'],
  models: [],
  manualModel: '',
  scopeMode: 'selected',
  agents: [],
});

const EMPTY_TOOL_DRAFT = (): ToolKeyDraft => ({
  id: null,
  name: '',
  envName: '',
  apiKey: '',
  scopeMode: 'selected',
  agents: [],
});

function targetOf(agentId: string): ChannelAgentTarget | undefined {
  return CHANNEL_AGENT_TARGETS.find(t => t.agentId === agentId);
}

function agentName(agentId: string): string {
  return targetOf(agentId)?.name ?? agentId;
}

function methodLabel(t: Translate, target: ChannelAgentTarget): string {
  if (target.method === 'unsupported') return t('settings.channel.method.unsupported');
  if (target.method === 'inject') return t('settings.channel.method.inject');
  if (target.method === 'launch-arg') return t('settings.channel.method.launch-arg');
  return t('settings.channel.method.write-file');
}

function reasonText(t: Translate, reason: ChannelReason | undefined, target?: ChannelAgentTarget): string {
  const r: ChannelReason = reason ?? 'protocol-mismatch';
  if (r === 'protocol-mismatch') {
    const need = (target?.protocols ?? []).map(p => protocolLabel(p)).join(' / ');
    return t('settings.channel.reason.protocol-mismatch', { protocols: need || '—' });
  }
  return t(`settings.channel.reason.${r}` as MessageKey);
}

function syncLabel(t: Translate, entry: ChannelSyncEntry): string {
  if (entry.write?.status === 'planned') return t('settings.channel.syncedWritePlanned');
  if (entry.write?.status === 'failed') return t('settings.channel.syncedWriteFailed');
  if (entry.write?.status === 'written') return t('settings.channel.syncedCli');
  if (entry.note === 'unverified-env') return t('settings.channel.syncedUnverified');
  if (entry.note === 'launch-arg-phase2') return t('settings.channel.syncedLaunchArg');
  return entry.scope === 'opc-and-cli'
    ? t('settings.channel.syncedCli')
    : t('settings.channel.syncedOpcOnly');
}

export function ModelChannelSettings() {
  const { t } = useTranslation();
  const [data, setData] = useState<StoreView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [draft, setDraft] = useState<ChannelDraft | null>(null);
  const [fetched, setFetched] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [formTest, setFormTest] = useState<ProbeResult | null>(null);
  const [cardTest, setCardTest] = useState<Record<string, ProbeResult>>({});
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [toolDraft, setToolDraft] = useState<ToolKeyDraft | null>(null);
  const [confirmToolDelete, setConfirmToolDelete] = useState<string | null>(null);
  const [writePlan, setWritePlan] = useState<WritePlanView | null>(null);
  const [pendingSave, setPendingSave] = useState<Record<string, unknown> | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.get('/api/model-channels');
      if (!res.ok) throw new Error(httpErrorText(res.status));
      const json = (await res.json()) as StoreView;
      setData({
        channels: Array.isArray(json.channels) ? json.channels : [],
        toolKeys: Array.isArray(json.toolKeys) ? json.toolKeys : [],
        storage: json.storage ?? { mode: 'plaintext-degraded', encrypted: false, backend: 'none', reason: null, migrationError: null },
      });
    } catch (err) {
      setError((err as Error).message || t('settings.channel.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const channels = data?.channels ?? [];
  const toolKeys = data?.toolKeys ?? [];

  /* ── 通道草稿 ─────────────────────────────────────────────────── */

  const openCreate = () => {
    setDraft(EMPTY_CHANNEL_DRAFT());
    setFetched([]);
    setNotice(null);
    setFormTest(null);
    setWritePlan(null);
    setPendingSave(null);
    setError(null);
  };

  const openEdit = (ch: ChannelView) => {
    setDraft({
      id: ch.id,
      name: ch.name,
      // 编辑已有通道：名称是用户已保存的值，换预设不自动覆盖
      nameAutoFilled: false,
      preset: ch.preset ?? 'custom',
      baseUrl: ch.baseUrl,
      apiKey: '',
      protocols: [...ch.protocols],
      models: [...ch.models],
      manualModel: '',
      scopeMode: ch.scope.mode,
      agents: [...ch.scope.agents],
    });
    setFetched([]);
    setNotice(null);
    setFormTest(null);
    setWritePlan(null);
    setPendingSave(null);
    setError(null);
  };

  const closeEditor = () => {
    setDraft(null);
    setFetched([]);
    setNotice(null);
    setFormTest(null);
    setWritePlan(null);
    setPendingSave(null);
    setError(null);
  };

  const patch = (next: Partial<ChannelDraft>) => {
    setDraft(prev => (prev ? { ...prev, ...next } : prev));
    if (next.baseUrl !== undefined || next.protocols !== undefined || next.apiKey !== undefined) {
      setFetched([]);
      setFormTest(null);
    }
  };

  const applyPreset = (key: string) => {
    if (!draft) return;
    const preset = CHANNEL_PRESETS.find(p => p.key === key);
    if (preset) {
      // 选厂商 → 回填首选协议与其官方地址；再点协议 chip 走两级联动
      // 名称为空或仍是「自动回填、未被手改」时，跟随新供应商更新
      const followName = !draft.name.trim() || draft.nameAutoFilled;
      setDraft({
        ...draft,
        preset: key,
        baseUrl: preset.baseUrl,
        protocols: [PRESET_DEFAULT_PROTOCOL],
        ...(followName
          ? { name: t(preset.labelKey as MessageKey), nameAutoFilled: true }
          : {}),
      });
      setFetched([]);
      setFormTest(null);
    } else {
      setDraft({ ...draft, preset: 'custom' });
    }
  };

  const toggleProtocol = (p: ChannelProtocol) => {
    if (!draft) return;
    // 官方预设：协议单选联动地址（一条通道只存单 base_url，不同协议不同端点）
    const linkedUrl = presetEndpointFor(draft.preset, p);
    if (linkedUrl !== undefined) {
      const next: ChannelProtocol[] = [p];
      const eligible = new Set(
        CHANNEL_AGENT_TARGETS.filter(tg => agentChannelEligibility(tg, next, CURRENT_CHANNEL_PHASE).selectable).map(tg => tg.agentId)
      );
      patch({
        protocols: next,
        baseUrl: linkedUrl,
        agents: draft.agents.filter(a => eligible.has(a)),
      });
      return;
    }
    // 自定义通道：保持原有自由多选语义
    const has = draft.protocols.includes(p);
    const next = has ? draft.protocols.filter(x => x !== p) : [...draft.protocols, p];
    // 协议变化后，把已经不再可选的 Agent 从勾选里摘掉（不静默保留无效选择）
    const eligible = new Set(
      CHANNEL_AGENT_TARGETS.filter(tg => agentChannelEligibility(tg, next, CURRENT_CHANNEL_PHASE).selectable).map(tg => tg.agentId)
    );
    patch({ protocols: next, agents: draft.agents.filter(a => eligible.has(a)) });
  };

  const toggleAgent = (agentId: string, checked: boolean) => {
    if (!draft) return;
    patch({
      agents: checked ? [...new Set([...draft.agents, agentId])] : draft.agents.filter(a => a !== agentId),
    });
  };

  /** 选了官方预设时，按厂商限制可用协议（两级联动）；自定义通道不限制 */
  const linkedPreset = draft ? findChannelPreset(draft.preset) ?? null : null;
  const linkedPresetProtocols = linkedPreset ? presetProtocolsOf(linkedPreset) : [];

  const availableModels = useMemo(() => {
    if (!draft) return [];
    return Array.from(new Set([...fetched, ...draft.models]));
  }, [draft, fetched]);

  const toggleModel = (model: string, checked: boolean) => {
    if (!draft) return;
    patch({
      models: checked ? [...new Set([...draft.models, model])] : draft.models.filter(m => m !== model),
    });
  };

  const addManualModel = () => {
    if (!draft) return;
    const v = draft.manualModel.trim();
    if (!v) return;
    if (!draft.models.includes(v)) patch({ models: [...draft.models, v], manualModel: '' });
    else patch({ manualModel: '' });
  };

  const fetchModels = async () => {
    if (!draft) return;
    setBusy('fetch');
    setError(null);
    setNotice(null);
    try {
      const res = await api.post('/api/model-channels/models', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(draft.id ? { id: draft.id } : {}),
          baseUrl: draft.baseUrl.trim(),
          protocols: draft.protocols,
          ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
        }),
      });
      const json = (await res.json()) as { models?: string[]; error?: string };
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      const list = Array.isArray(json.models) ? json.models : [];
      setFetched(list);
      if (list.length === 0) setNotice(t('settings.channel.fetchEmpty'));
      else if (draft.models.length === 0) patch({ models: list.slice(0, 50) });
    } catch (err) {
      setError((err as Error).message || t('settings.channel.fetchFailed'));
    } finally {
      setBusy(null);
    }
  };

  const testChannel = async (body: Record<string, unknown>, key: string) => {
    setBusy(key);
    setError(null);
    try {
      const res = await api.post('/api/model-channels/test', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as ProbeResult & { error?: string };
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      return json;
    } finally {
      setBusy(null);
    }
  };

  const testDraft = async () => {
    if (!draft) return;
    if (!draft.baseUrl.trim()) return setError(t('settings.channel.needBaseUrl'));
    if (!draft.id && !draft.apiKey.trim()) return setError(t('settings.channel.needKey'));
    setFormTest(null);
    try {
      const result = await testChannel(
        {
          ...(draft.id ? { id: draft.id } : {}),
          baseUrl: draft.baseUrl.trim(),
          protocols: draft.protocols,
          ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
        },
        'test-draft'
      );
      setFormTest(result);
      if (result.ok) {
        MessagePlugin.success(
          result.models && result.models.length > 0
            ? `${t('settings.channel.testOk')} · ${t('settings.channel.testModels', { n: result.models.length })}`
            : t('settings.channel.testOk')
        );
      } else {
        MessagePlugin.error(t('settings.channel.testFail'));
      }
    } catch (err) {
      setError((err as Error).message || t('settings.channel.testFail'));
    }
  };

  const testSaved = async (ch: ChannelView) => {
    try {
      const result = await testChannel({ id: ch.id }, `test-${ch.id}`);
      setCardTest(prev => ({ ...prev, [ch.id]: result }));
      if (result.ok) MessagePlugin.success(t('settings.channel.testOk'));
      else MessagePlugin.error(t('settings.channel.testFail'));
    } catch (err) {
      setCardTest(prev => ({ ...prev, [ch.id]: { ok: false, error: (err as Error).message } }));
      MessagePlugin.error(t('settings.channel.testFail'));
    }
  };

  /** 真正的保存出口：带授权标志时走独立确认端点，普通保存不带任何写文件授权。 */
  const commitChannel = async (payload: Record<string, unknown>) => {
    setBusy('save');
    setError(null);
    try {
      const authorized = payload.authorizeWriteFiles === true;
      const id = typeof payload.id === 'string' ? payload.id : '';
      const init = { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) };
      const res = authorized
        ? await api.post('/api/model-channels/write-plan/confirm', init)
        : id
          ? await api.put(`/api/model-channels/${encodeURIComponent(id)}`, init)
          : await api.post('/api/model-channels', init);
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      MessagePlugin.success(t('settings.channel.saved'));
      closeEditor();
      await load();
      emitCredentialsChanged();
    } catch (err) {
      setError((err as Error).message || t('settings.channel.saveFailed'));
    } finally {
      setBusy(null);
    }
  };

  const saveChannel = async () => {
    if (!draft) return;
    const name = draft.name.trim();
    const baseUrl = draft.baseUrl.trim();
    if (!name) return setError(t('settings.channel.needName'));
    if (!baseUrl) return setError(t('settings.channel.needBaseUrl'));
    if (!draft.id && !draft.apiKey.trim()) return setError(t('settings.channel.needKey'));
    if (draft.protocols.length === 0) return setError(t('settings.channel.needProtocol'));
    if (draft.models.length === 0) return setError(t('settings.channel.needModel'));

    const eligible = new Set(
      CHANNEL_AGENT_TARGETS.filter(tg => agentChannelEligibility(tg, draft.protocols, CURRENT_CHANNEL_PHASE).selectable).map(tg => tg.agentId)
    );
    const scope: ChannelScope =
      draft.scopeMode === 'all'
        ? { mode: 'all', agents: [] }
        : { mode: 'selected', agents: draft.agents.filter(a => eligible.has(a)) };
    if (scope.mode === 'selected' && scope.agents.length === 0) {
      return setError(t('settings.channel.needAgent'));
    }

    const payload: Record<string, unknown> = {
      ...(draft.id ? { id: draft.id } : {}),
      name,
      ...(draft.preset && draft.preset !== 'custom' ? { preset: draft.preset } : {}),
      baseUrl,
      protocols: draft.protocols,
      models: draft.models,
      scope,
      ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
    };
    // 写配置类目标必须按「最终生效作用域」算，不能只看 scope.agents：
    // 「全部 Agent」时 scope.agents 是空数组（mode=all 的约定），旧写法会算出
    // 空列表 ⇒ 不弹授权确认面板、不传 authorizeWriteFiles，写配置类一家都没写
    // （用户以为已同步，实际对方 CLI 配置里根本没有受管 provider）。
    const writeTargets = CHANNEL_AGENT_TARGETS.filter(tg => {
      const e = agentChannelEligibility(tg, draft.protocols, CURRENT_CHANNEL_PHASE);
      if (!e.selectable) return false;
      if (!(tg.method === 'write-file' || tg.writeFile === true)) return false;
      return scope.mode === 'all' || scope.agents.includes(tg.agentId);
    }).map(tg => tg.agentId);
    const existing = draft.id ? channels.find(c => c.id === draft.id) : undefined;
    const alreadyWritten =
      writeTargets.length > 0 &&
      writeTargets.every(
        id => existing?.sync.find(s => s.agentId === id)?.write?.status === 'written'
      );

    // 有新目标或作用域扩大了才弹确认；只是编辑名称不会反复打断用户。
    if (writeTargets.length > 0 && !alreadyWritten) {
      setBusy('plan');
      setError(null);
      try {
        const res = await api.post('/api/model-channels/write-plan', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const json = (await res.json()) as WritePlanView & { error?: string };
        if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
        setWritePlan(json);
        setPendingSave({ ...payload, authorizeWriteFiles: true, writeTargets });
        return;
      } catch (err) {
        setError((err as Error).message || t('settings.channel.writePlanFailed'));
      } finally {
        setBusy(null);
      }
      return;
    }
    await commitChannel(payload);
  };

  const removeChannel = async (id: string) => {
    setBusy(`del-${id}`);
    setError(null);
    try {
      const res = await api.delete(`/api/model-channels/${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error(httpErrorText(res.status));
      MessagePlugin.success(t('settings.channel.deleted'));
      setConfirmDelete(null);
      await load();
      emitCredentialsChanged();
    } catch (err) {
      setError((err as Error).message || t('settings.channel.saveFailed'));
    } finally {
      setBusy(null);
    }
  };

  /* ── 工具 Key ─────────────────────────────────────────────────── */

  const openToolCreate = () => {
    setToolDraft(EMPTY_TOOL_DRAFT());
    setError(null);
  };

  const openToolEdit = (tk: ToolKeyView) => {
    setToolDraft({
      id: tk.id,
      name: tk.name,
      envName: tk.envName,
      apiKey: '',
      scopeMode: tk.scope.mode,
      agents: [...tk.scope.agents],
    });
    setError(null);
  };

  const saveToolKey = async () => {
    if (!toolDraft) return;
    if (!toolDraft.name.trim()) return setError(t('settings.channel.needName'));
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(toolDraft.envName.trim())) {
      return setError(t('settings.channel.toolEnvInvalid'));
    }
    if (!toolDraft.id && !toolDraft.apiKey.trim()) return setError(t('settings.channel.needKey'));
    const scope: ChannelScope =
      toolDraft.scopeMode === 'all'
        ? { mode: 'all', agents: [] }
        : { mode: 'selected', agents: toolDraft.agents };
    if (scope.mode === 'selected' && scope.agents.length === 0) {
      return setError(t('settings.channel.needAgent'));
    }
    setBusy('save-tool');
    setError(null);
    try {
      const payload = {
        name: toolDraft.name.trim(),
        envName: toolDraft.envName.trim(),
        scope,
        ...(toolDraft.apiKey.trim() ? { apiKey: toolDraft.apiKey.trim() } : {}),
      };
      const res = toolDraft.id
        ? await api.put(`/api/model-channels/tool-keys/${encodeURIComponent(toolDraft.id)}`, {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
        : await api.post('/api/model-channels/tool-keys', {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      MessagePlugin.success(t('settings.channel.toolSaved'));
      setToolDraft(null);
      await load();
      emitCredentialsChanged();
    } catch (err) {
      setError((err as Error).message || t('settings.channel.saveFailed'));
    } finally {
      setBusy(null);
    }
  };

  const removeToolKey = async (id: string) => {
    setBusy(`del-tool-${id}`);
    setError(null);
    try {
      const res = await api.delete(`/api/model-channels/tool-keys/${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error(httpErrorText(res.status));
      MessagePlugin.success(t('settings.channel.toolDeleted'));
      setConfirmToolDelete(null);
      await load();
      emitCredentialsChanged();
    } catch (err) {
      setError((err as Error).message || t('settings.channel.saveFailed'));
    } finally {
      setBusy(null);
    }
  };

  /* ── 渲染 ─────────────────────────────────────────────────────── */

  return (
    <div className="space-y-6" data-model-channels>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="tc-settings-heading">{t('settings.channel.title')}</h2>
          <p className="tc-hint">{t('settings.channel.desc')}</p>
        </div>
        <TcButton
          className="shrink-0"
          intent="secondary"
          icon={<Plus size={16} />}
          onClick={openCreate}
          data-channel-add
        >
          {t('settings.channel.add')}
        </TcButton>
      </div>

      {data && (
        <p
          className="tc-hint"
          style={{
            color:
              data.storage.mode === 'encrypted'
                ? 'var(--tc-type-help-color)'
                : 'var(--td-warning-color)',
          }}
          data-channel-storage={data.storage.mode}
        >
          {data.storage.mode === 'encrypted'
            ? t('settings.channel.storageEncrypted')
            : data.storage.mode === 'locked'
              ? t('settings.channel.storageLocked')
              : t('settings.channel.storageDegraded')}
        </p>
      )}

      {error && (
        <div className="tc-channel-warn" data-channel-error>
          {error}
        </div>
      )}

      {/* ── 我的通道 ─────────────────────────────────────────── */}
      {loading && !data ? (
        <p className="tc-hint">{t('settings.channel.loading')}</p>
      ) : channels.length === 0 ? (
        <div className="tc-card p-5" data-channel-empty>
          <div className="tc-type-item">{t('settings.channel.empty')}</div>
          <p className="tc-hint mt-1">{t('settings.channel.emptyHint')}</p>
        </div>
      ) : (
        <div className="space-y-3" data-channel-list>
          {channels.map(ch => {
            const test = cardTest[ch.id];
            return (
              <div key={ch.id} className="tc-card p-4 space-y-3" data-channel-card={ch.id}>
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className="text-body-lg font-medium"
                    style={{ color: 'var(--td-text-color-primary)' }}
                  >
                    {ch.name}
                  </span>
                  <span className="tc-acp-meta-chip">{t('settings.channel.purposeModel')}</span>
                  {ch.protocols.map(p => (
                    <span key={p} className="tc-acp-meta-chip" data-channel-protocol={p}>
                      {protocolLabel(p)}
                    </span>
                  ))}
                </div>

                <div className="grid grid-cols-1 gap-1 text-body sm:grid-cols-2">
                  <div className="min-w-0 truncate" style={{ color: 'var(--td-text-color-secondary)' }}>
                    {t('settings.channel.baseUrl')}：<span className="font-mono">{ch.baseUrl}</span>
                  </div>
                  <div className="min-w-0 truncate" style={{ color: 'var(--td-text-color-secondary)' }}>
                    {t('settings.channel.key')}：<span className="font-mono">{ch.maskedKey || '—'}</span>
                  </div>
                  <div className="min-w-0 truncate" style={{ color: 'var(--td-text-color-secondary)' }}>
                    {t('settings.channel.models')}：
                    {ch.models.length > 0 ? ch.models.join('、') : t('settings.channel.modelsNone')}
                  </div>
                  <div style={{ color: 'var(--td-text-color-secondary)' }}>
                    {ch.effectiveAgents.length > 0
                      ? t('settings.channel.agentsSelected', { n: ch.effectiveAgents.length })
                      : t('settings.channel.agentsNone')}
                  </div>
                </div>

                <div className="flex flex-wrap gap-1.5" data-channel-sync>
                  {ch.sync.map(entry => {
                    const target = targetOf(entry.agentId);
                    const synced = entry.status === 'synced';
                    return (
                      <span
                        key={entry.agentId}
                        className={`tc-channel-badge ${synced ? 'tc-channel-badge--ok' : 'tc-channel-badge--warn'}`}
                        data-channel-sync-agent={entry.agentId}
                        data-sync-status={entry.status}
                        data-tip={
                          entry.write?.file
                            ? `${entry.write.file}${entry.write.error ? ` · ${entry.write.error}` : ''}`
                            : entry.env && entry.env.length > 0
                              ? entry.env.join(', ')
                              : undefined
                        }
                      >
                        {agentName(entry.agentId)}
                        {' · '}
                        {synced
                          ? syncLabel(t, entry)
                          : t('settings.channel.notSynced', {
                              reason: reasonText(t, entry.reason, target),
                            })}
                      </span>
                    );
                  })}
                </div>

                {test && (
                  <div
                    className={`tc-channel-badge ${test.ok ? 'tc-channel-badge--ok' : 'tc-channel-badge--warn'}`}
                    data-channel-test-result={ch.id}
                  >
                    {test.ok
                      ? `${t('settings.channel.testOk')}${test.models && test.models.length > 0 ? ` · ${t('settings.channel.testModels', { n: test.models.length })}` : ''}`
                      : `${t('settings.channel.testFail')}${test.error ? ` · ${test.error}` : ''}`}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1">
                  <TcButton
                    intent="text"
                    icon={<Zap size={14} />}
                    loading={busy === `test-${ch.id}`}
                    disabled={busy !== null && busy !== `test-${ch.id}`}
                    onClick={() => void testSaved(ch)}
                    data-channel-test={ch.id}
                  >
                    {t('settings.channel.test')}
                  </TcButton>
                  <TcButton
                    intent="text"
                    onClick={() => openEdit(ch)}
                    disabled={busy !== null}
                    data-channel-edit={ch.id}
                  >
                    {t('settings.channel.edit')}
                  </TcButton>
                  {confirmDelete === ch.id ? (
                    <>
                      <TcButton
                        intent="danger"
                        variant="text"
                        loading={busy === `del-${ch.id}`}
                        onClick={() => void removeChannel(ch.id)}
                        data-channel-delete-confirm={ch.id}
                      >
                        {t('settings.channel.deleteConfirm')}
                      </TcButton>
                      <TcButton intent="text" onClick={() => setConfirmDelete(null)}>
                        {t('settings.channel.cancel')}
                      </TcButton>
                    </>
                  ) : (
                    <TcButton
                      intent="danger"
                      variant="text"
                      disabled={busy !== null}
                      onClick={() => setConfirmDelete(ch.id)}
                      data-channel-delete={ch.id}
                    >
                      {t('settings.channel.delete')}
                    </TcButton>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* ── 添加 / 编辑表单 ──────────────────────────────────── */}
      {draft && (
        <div className="tc-card tc-card--lg p-5 space-y-5" data-channel-form>
          <div className="flex items-center justify-between">
            <h3 className="tc-type-item">
              {draft.id ? t('settings.channel.form.edit') : t('settings.channel.form.new')}
            </h3>
            <TcButton intent="text" onClick={closeEditor} aria-label={t('settings.channel.cancel')}>
              <X size={16} />
            </TcButton>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div data-channel-field="preset">
              <label id="channel-preset-label" className="mb-1 block text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                {t('settings.channel.field.preset')}
              </label>
              <EnumSelect
                id="channel-preset"
                labelledBy="channel-preset-label"
                value={draft.preset}
                options={[
                  ...CHANNEL_PRESETS.map(p => ({
                    value: p.key,
                    label: t(p.labelKey as MessageKey),
                    hint: p.baseUrl,
                  })),
                  { value: 'custom', label: t('settings.channel.preset.custom') },
                ]}
                onChange={v => applyPreset(v)}
              />
            </div>
            <div data-channel-field="name">
              <label className="mb-1 block text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                {t('settings.channel.field.name')}
              </label>
              <Input
                value={draft.name}
                onChange={v => patch({ name: String(v), nameAutoFilled: false })}
                placeholder={t('settings.channel.field.namePlaceholder')}
                data-channel-name
              />
            </div>
          </div>

          <div data-channel-field="baseUrl">
            <label className="mb-1 block text-body" style={{ color: 'var(--td-text-color-primary)' }}>
              {t('settings.channel.field.baseUrl')}
            </label>
            <Input
              value={draft.baseUrl}
              onChange={v => patch({ baseUrl: String(v) })}
              placeholder={t('settings.channel.field.baseUrlPlaceholder')}
              data-channel-base-url
            />
          </div>

          <div data-channel-field="apiKey">
            <label className="mb-1 block text-body" style={{ color: 'var(--td-text-color-primary)' }}>
              {t('settings.channel.field.key')}
              {draft.id ? ` · ${t('settings.channel.field.keyKeep')}` : ''}
            </label>
            <Input
              type="password"
              value={draft.apiKey}
              onChange={v => patch({ apiKey: String(v) })}
              placeholder={t('settings.channel.field.keyPlaceholder')}
              data-channel-api-key
            />
          </div>

          <div data-channel-field="protocols">
            <label className="mb-1 block text-body" style={{ color: 'var(--td-text-color-primary)' }}>
              {t('settings.channel.field.protocols')}
            </label>
            {linkedPreset && (
              <p className="tc-hint mb-1">{t('settings.channel.field.protocolsLinkedHint')}</p>
            )}
            <div className="flex flex-wrap gap-2">
              {CHANNEL_PROTOCOLS.map(p => {
                const active = draft.protocols.includes(p);
                // 官方预设下：不支持的协议置灰（该厂商无对应官方地址），避免点出空地址
                const unavailable = linkedPreset !== null && !linkedPresetProtocols.includes(p);
                return (
                  <button
                    key={p}
                    type="button"
                    className={`tc-chip ${active ? 'is-active' : ''}`}
                    aria-pressed={active}
                    disabled={unavailable}
                    data-tip={unavailable ? t('settings.channel.field.protocolNotInPreset') : undefined}
                    style={unavailable ? { opacity: 0.4, cursor: 'not-allowed' } : undefined}
                    data-channel-protocol-toggle={p}
                    data-protocol-unavailable={unavailable ? '1' : '0'}
                    onClick={() => toggleProtocol(p)}
                  >
                    {protocolLabel(p)}
                  </button>
                );
              })}
            </div>
          </div>

          <div data-channel-field="models">
            <div className="mb-1 flex items-center justify-between">
              <label className="text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                {t('settings.channel.field.models')}
                {draft.models.length > 0 ? `（${draft.models.length}）` : ''}
              </label>
              <TcButton
                intent="text"
                icon={<RefreshCw size={12} />}
                loading={busy === 'fetch'}
                disabled={!draft.baseUrl.trim() || (busy !== null && busy !== 'fetch')}
                onClick={() => void fetchModels()}
                data-channel-fetch-models
              >
                {busy === 'fetch' ? t('settings.channel.fetching') : t('settings.channel.fetchModels')}
              </TcButton>
            </div>
            <p className="tc-hint mb-2">{t('settings.channel.field.modelsHint')}</p>
            {notice && <p className="tc-hint mb-2">{notice}</p>}
            {availableModels.length > 0 && (
              <div
                className="mb-2 flex max-h-40 flex-col gap-1 overflow-y-auto rounded p-2"
                style={{ backgroundColor: 'var(--td-bg-color-container)' }}
              >
                {availableModels.map(m => (
                  <Checkbox
                    key={m}
                    checked={draft.models.includes(m)}
                    onChange={(checked: boolean) => toggleModel(m, Boolean(checked))}
                    data-channel-model={m}
                  >
                    <span style={{ color: 'var(--td-text-color-primary)' }}>{m}</span>
                  </Checkbox>
                ))}
              </div>
            )}
            <div className="flex items-center gap-2">
              <Input
                value={draft.manualModel}
                onChange={v => patch({ manualModel: String(v) })}
                placeholder={t('settings.channel.modelManualPlaceholder')}
                data-channel-manual-model
              />
              <TcButton
                className="shrink-0"
                intent="secondary"
                onClick={addManualModel}
                data-channel-add-model
              >
                {t('settings.channel.modelAdd')}
              </TcButton>
            </div>
          </div>

          {/* ── 作用域选择器 ─────────────────────────────────── */}
          <div data-channel-field="scope" className="space-y-3">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h4 className="tc-type-item">{t('settings.channel.scopeTitle')}</h4>
                <p className="tc-hint mt-1">{t('settings.channel.scopeHint')}</p>
              </div>
              <label className="flex shrink-0 items-center gap-2">
                <span className="text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                  {t('settings.channel.scopeAll')}
                </span>
                <Switch
                  value={draft.scopeMode === 'all'}
                  onChange={v => patch({ scopeMode: v ? 'all' : 'selected' })}
                  data-channel-scope-all
                />
              </label>
            </div>
            {draft.scopeMode === 'all' && (
              <div className="tc-channel-warn" data-channel-scope-warn>
                {t('settings.channel.scopeAllWarn')}
              </div>
            )}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {CHANNEL_AGENT_TARGETS.map(target => {
                const eligibility = agentChannelEligibility(target, draft.protocols, CURRENT_CHANNEL_PHASE);
                const selected =
                  draft.scopeMode === 'all'
                    ? eligibility.selectable
                    : draft.agents.includes(target.agentId) && eligibility.selectable;
                const disabled = draft.scopeMode === 'all' ? true : !eligibility.selectable;
                return (
                  <div
                    key={target.agentId}
                    className="tc-channel-agent"
                    data-channel-agent={target.agentId}
                    data-selected={selected ? '1' : '0'}
                    data-disabled={disabled ? '1' : '0'}
                  >
                    <Checkbox
                      checked={selected}
                      disabled={disabled}
                      onChange={(checked: boolean) => toggleAgent(target.agentId, Boolean(checked))}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="tc-channel-agent-name">{target.name}</div>
                      <div className="tc-hint">{methodLabel(t, target)}</div>
                      {!eligibility.selectable && (
                        <div className="tc-hint" data-channel-reason={target.agentId}>
                          {reasonText(t, eligibility.reason, target)}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="tc-channel-warn space-y-1" data-channel-warn>
            <div>{t('settings.channel.warnBilling')}</div>
            <div>{t('settings.channel.warnWriteFile')}</div>
          </div>

          {formTest && (
            <div
              className={`tc-channel-badge ${formTest.ok ? 'tc-channel-badge--ok' : 'tc-channel-badge--warn'}`}
              data-channel-form-test
            >
              {formTest.ok
                ? `${t('settings.channel.testOk')}${formTest.models && formTest.models.length > 0 ? ` · ${t('settings.channel.testModels', { n: formTest.models.length })}` : ''}`
                : `${t('settings.channel.testFail')}${formTest.results?.find(r => !r.ok)?.error ? ` · ${formTest.results.find(r => !r.ok)?.error}` : ''}`}
            </div>
          )}

          {writePlan && pendingSave && (
            <div className="tc-channel-warn space-y-2" data-channel-write-confirm>
              <div className="text-body-lg font-medium">{t('settings.channel.writeConfirmTitle')}</div>
              <div className="text-body">{t('settings.channel.writeConfirmDesc')}</div>
              <div className="flex flex-col gap-1">
                {writePlan.targets.map(target => (
                  <div key={target.agentId} className="text-body" data-channel-write-target={target.agentId}>
                    {agentName(target.agentId)} · <span className="font-mono">{target.file}</span>
                    {' · '}
                    {t('settings.channel.writeRef')} <span className="font-mono">{target.refEnvName}</span>
                    {target.exists ? ` · ${t('settings.channel.writeBackup')}` : ''}
                  </div>
                ))}
              </div>
              <div className="text-body">{t('settings.channel.writeRestoreNote')}</div>
              <div className="flex items-center justify-end gap-2">
                <TcButton
                  intent="secondary"
                  onClick={() => {
                    setWritePlan(null);
                    setPendingSave(null);
                  }}
                  disabled={busy !== null}
                >
                  {t('settings.channel.cancel')}
                </TcButton>
                <TcButton
                  intent="primary"
                  loading={busy === 'save'}
                  disabled={busy !== null && busy !== 'save'}
                  onClick={() => void commitChannel(pendingSave)}
                  data-channel-write-confirm-save
                >
                  {t('settings.channel.writeConfirm')}
                </TcButton>
              </div>
            </div>
          )}

          <div className="flex items-center justify-end gap-2">
            <TcButton intent="secondary" onClick={closeEditor} disabled={busy !== null} data-channel-cancel>
              {t('settings.channel.cancel')}
            </TcButton>
            <TcButton
              intent="secondary"
              icon={<Zap size={14} />}
              loading={busy === 'test-draft'}
              disabled={busy !== null && busy !== 'test-draft'}
              onClick={() => void testDraft()}
              data-channel-test-draft
            >
              {t('settings.channel.test')}
            </TcButton>
            <TcButton
              intent="primary"
              loading={busy === 'save'}
              disabled={(busy !== null && busy !== 'save') || writePlan !== null}
              onClick={() => void saveChannel()}
              data-channel-save
            >
              {busy === 'save' ? t('settings.channel.saving') : t('settings.channel.save')}
            </TcButton>
          </div>
        </div>
      )}

      {/* ── 工具 Key ─────────────────────────────────────────── */}
      <div className="space-y-3" data-tool-keys>
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h3 className="tc-settings-group-title">{t('settings.channel.toolTitle')}</h3>
            <p className="tc-hint">{t('settings.channel.toolDesc')}</p>
          </div>
          <TcButton
            className="shrink-0"
            intent="secondary"
            icon={<Plus size={16} />}
            onClick={openToolCreate}
            data-tool-key-add
          >
            {t('settings.channel.toolAdd')}
          </TcButton>
        </div>

        {toolKeys.length === 0 && !toolDraft ? (
          <p className="tc-hint" data-tool-key-empty>
            {t('settings.channel.toolEmpty')}
          </p>
        ) : (
          <div className="space-y-2">
            {toolKeys.map(tk => (
              <div key={tk.id} className="tc-card p-4 space-y-2" data-tool-key-card={tk.id}>
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className="text-body-lg font-medium"
                    style={{ color: 'var(--td-text-color-primary)' }}
                  >
                    {tk.name}
                  </span>
                  <span className="tc-acp-meta-chip">{t('settings.channel.purposeTool')}</span>
                  <span className="tc-acp-meta-chip font-mono" data-tool-key-env>
                    {tk.envName}
                  </span>
                </div>
                <div className="flex flex-wrap gap-3 text-body" style={{ color: 'var(--td-text-color-secondary)' }}>
                  <span>
                    {t('settings.channel.toolKey')}：<span className="font-mono">{tk.maskedKey || '—'}</span>
                  </span>
                  <span>
                    {tk.scope.mode === 'all'
                      ? t('settings.channel.agentsAll')
                      : t('settings.channel.agentsSelected', { n: tk.scope.agents.length })}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <TcButton
                    intent="text"
                    onClick={() => openToolEdit(tk)}
                    disabled={busy !== null}
                    data-tool-key-edit={tk.id}
                  >
                    {t('settings.channel.edit')}
                  </TcButton>
                  {confirmToolDelete === tk.id ? (
                    <>
                      <TcButton
                        intent="danger"
                        variant="text"
                        loading={busy === `del-tool-${tk.id}`}
                        onClick={() => void removeToolKey(tk.id)}
                        data-tool-key-delete-confirm={tk.id}
                      >
                        {t('settings.channel.toolDeleteConfirm')}
                      </TcButton>
                      <TcButton intent="text" onClick={() => setConfirmToolDelete(null)}>
                        {t('settings.channel.cancel')}
                      </TcButton>
                    </>
                  ) : (
                    <TcButton
                      intent="danger"
                      variant="text"
                      disabled={busy !== null}
                      onClick={() => setConfirmToolDelete(tk.id)}
                      data-tool-key-delete={tk.id}
                    >
                      {t('settings.channel.delete')}
                    </TcButton>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {toolDraft && (
          <div className="tc-card p-5 space-y-4" data-tool-key-form>
            <h4 className="tc-type-item">
              {toolDraft.id ? t('settings.channel.form.edit') : t('settings.channel.toolAdd')}
            </h4>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                  {t('settings.channel.toolName')}
                </label>
                <Input
                  value={toolDraft.name}
                  onChange={v => setToolDraft({ ...toolDraft, name: String(v) })}
                  placeholder={t('settings.channel.toolNamePlaceholder')}
                  data-tool-key-name
                />
              </div>
              <div>
                <label className="mb-1 block text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                  {t('settings.channel.toolEnv')}
                </label>
                <Input
                  value={toolDraft.envName}
                  onChange={v => setToolDraft({ ...toolDraft, envName: String(v) })}
                  placeholder={t('settings.channel.toolEnvPlaceholder')}
                  data-tool-key-env-input
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                {t('settings.channel.toolKey')}
                {toolDraft.id ? ` · ${t('settings.channel.toolKeyKeep')}` : ''}
              </label>
              <Input
                type="password"
                value={toolDraft.apiKey}
                onChange={v => setToolDraft({ ...toolDraft, apiKey: String(v) })}
                placeholder={t('settings.channel.field.keyPlaceholder')}
                data-tool-key-api-key
              />
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                  {t('settings.channel.scopeTitle')}
                </span>
                <label className="flex items-center gap-2">
                  <span className="text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                    {t('settings.channel.scopeAll')}
                  </span>
                  <Switch
                    value={toolDraft.scopeMode === 'all'}
                    onChange={v => setToolDraft({ ...toolDraft, scopeMode: v ? 'all' : 'selected' })}
                    data-tool-key-scope-all
                  />
                </label>
              </div>
              {toolDraft.scopeMode === 'all' && (
                <div className="tc-channel-warn">{t('settings.channel.scopeAllWarn')}</div>
              )}
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {CHANNEL_AGENT_TARGETS.map(target => {
                  const selected =
                    toolDraft.scopeMode === 'all'
                      ? true
                      : toolDraft.agents.includes(target.agentId);
                  return (
                    <div
                      key={target.agentId}
                      className="tc-channel-agent"
                      data-tool-key-agent={target.agentId}
                      data-selected={selected ? '1' : '0'}
                      data-disabled={toolDraft.scopeMode === 'all' ? '1' : '0'}
                    >
                      <Checkbox
                        checked={selected}
                        disabled={toolDraft.scopeMode === 'all'}
                        onChange={(checked: boolean) =>
                          setToolDraft({
                            ...toolDraft,
                            agents: checked
                              ? [...new Set([...toolDraft.agents, target.agentId])]
                              : toolDraft.agents.filter(a => a !== target.agentId),
                          })
                        }
                      />
                      <span className="tc-channel-agent-name">{target.name}</span>
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <TcButton intent="secondary" onClick={() => setToolDraft(null)} disabled={busy !== null}>
                {t('settings.channel.cancel')}
              </TcButton>
              <TcButton
                intent="primary"
                loading={busy === 'save-tool'}
                disabled={busy !== null && busy !== 'save-tool'}
                onClick={() => void saveToolKey()}
                data-tool-key-save
              >
                {t('settings.channel.save')}
              </TcButton>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
