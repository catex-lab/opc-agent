import { useCallback, useEffect, useState } from 'react';
import { Input, MessagePlugin } from 'tdesign-react';
import { TcButton } from './TcButton';
import { EnumSelect } from './EnumSelect';
import { AlertTriangle, Plus, Trash2 } from 'lucide-react';
import { useTranslation, type MessageKey } from '../i18n';
import { InfoHint } from './InfoHint';
import { api } from '../api';

/**
 * 权限门禁规则（A40）。
 *
 * 面板只是 `data/permission-rules.json` 的编辑器：裁决在服务端
 * `server/agents/permission-gate.ts`，内置分类器改不了，这里只能追加。
 * 边界要说清：只作用在**回到本应用代码的回调**上（SDK `canUseTool`、CLI
 * 双向 `can_use_tool`、ACP `session/request_permission`）—— 不发起这些回调的
 * 工具与子进程内部行为我们拦不到，各 Agent 的具体边界见能力矩阵三指标。
 *
 * T3-1（P0）：本面板是权限分区三组里的**第一组「自定义规则」**。
 * 机制说明缩成一行 intro，deny/scope 全文收进 ⓘ（T3-2/T3-3）；
 * 「保存」在无改动时渲染为禁用态（T3-4）。
 */

interface PermissionRule {
  tool: string;
  match?: string;
  decision: 'allow' | 'deny';
  note?: string;
}

const DECISION_KEY: Record<PermissionRule['decision'], MessageKey> = {
  allow: 'settings.permission.allow',
  deny: 'settings.permission.deny',
};
/** 下拉里的顺序：先拒绝后允许，与原来两段 <Select.Option> 一致 */
const DECISION_ORDER: PermissionRule['decision'][] = ['deny', 'allow'];

const EMPTY_ROW: PermissionRule = { tool: '', decision: 'deny', match: '', note: '' };

export function PermissionRulesPanel() {
  const { t } = useTranslation();
  const [rules, setRules] = useState<PermissionRule[]>([]);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  /**
   * T3-4：上次保存（或本次载入）时服务端返回的规则快照。
   * 与当前编辑内容逐字节对比，得出「有没有改动」—— 保存按钮只在真的
   * 改过的时候才可点，否则它是一颗会引发误导的假按钮。
   */
  const [snapshot, setSnapshot] = useState<string | null>(null);
  /** R-11：配置损坏不是「没有规则」——单独呈现异常态与恢复入口 */
  const [loadStatus, setLoadStatus] = useState<'missing' | 'ok' | 'error'>('ok');
  const [loadError, setLoadError] = useState('');
  const [backupAvailable, setBackupAvailable] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const r = await api.get('/api/permission-rules');
      const j = await r.json();
      setRules(j.rules ?? []);
      setNote(j.note ?? '');
      setSnapshot(JSON.stringify(j.rules ?? []));
      setLoadStatus(j.loadStatus ?? 'ok');
      setLoadError(j.error ?? '');
      setBackupAvailable(!!j.backupAvailable);
    } catch {
      MessagePlugin.error(t('settings.permission.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  const restore = async () => {
    setRestoring(true);
    try {
      const r = await api.post('/api/permission-rules/restore');
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || t('settings.permission.restoreFailed'));
      MessagePlugin.success(t('settings.permission.restored'));
      await refresh();
    } catch (e) {
      MessagePlugin.error((e as Error).message);
    } finally {
      setRestoring(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const save = async () => {
    setSaving(true);
    try {
      const r = await api.put('/api/permission-rules', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          rules: rules
            .filter(x => x.tool.trim())
            .map(x => ({
              tool: x.tool.trim(),
              decision: x.decision,
              match: x.match?.trim() || undefined,
              note: x.note?.trim() || undefined,
            })),
        }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || t('settings.permission.saveFailedShort'));
      setRules(j.rules ?? []);
      setSnapshot(JSON.stringify(j.rules ?? []));
      MessagePlugin.success(t('settings.permission.saved'));
    } catch (e) {
      MessagePlugin.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const patch = (i: number, p: Partial<PermissionRule>) =>
    setRules(prev => prev.map((r, idx) => (idx === i ? { ...r, ...p } : r)));

  // T3-4：无规则、无改动 → 禁用。快照在首次载入成功前是 null，同样按禁用处理。
  const dirty = !loading && snapshot !== null && JSON.stringify(rules) !== snapshot;

  // T3-3：机制说明收进 ⓘ。服务端附言（note）存在时并入同一段，不再单独占一行。
  const introDetail = `${t('settings.permission.introDetail')}${note ? ` ${note}` : ''}`;

  return (
    <div data-permission-rules-panel>
      {/* 2026-12-23：分区标题 = 导航标签；「自定义规则」降为组标题（次级）。
          间距不再靠 space-y-4 一把梭：标题自带 12px 下边距。 */}
      <h2 className="tc-settings-heading">{t('settings.section.permission')}</h2>

      {/* T3-2：三段机制说明缩成一行 intro；全文（deny 优先级 + 适用范围 + 服务端附言）
          收进同一枚 ⓘ —— 这些是「第一次配置才需要」的背景，不值得常驻占四行。 */}
      <div className="mb-4 flex items-start gap-1.5">
        <p className="text-body" style={{ color: 'var(--td-text-color-secondary)' }}>
          {t('settings.permission.intro')}
        </p>
        <InfoHint
          label={t('settings.common.about', { label: t('settings.permission.title') })}
          text={introDetail}
        />
      </div>

      {/* R-11：配置损坏要有明确的异常态，不能退化成「还没有规则」 */}
      {loadStatus === 'error' && (
        <div
          data-permission-rules-error
          className="mb-3 flex items-start gap-1.5 rounded-lg px-3 py-2 text-caption"
          style={{
            backgroundColor: 'var(--td-warning-color-1)',
            color: 'var(--tc-warning-text)',
            border: '1px solid var(--td-warning-color-2)',
          }}
        >
          <AlertTriangle size={14} className="mt-[1px] flex-shrink-0" />
          <div className="min-w-0 flex-1">
            <div>{t('settings.permission.loadErrorBanner')}</div>
            {loadError && <div className="mt-1">{loadError}</div>}
            {backupAvailable && (
              <TcButton
                className="mt-2"
                loading={restoring}
                data-permission-rules-restore
                onClick={() => void restore()}
              >
                {t('settings.permission.restore')}
              </TcButton>
            )}
          </div>
        </div>
      )}

      {/* T3-1：组一标题。 */}
      <h3 className="tc-settings-group-title">{t('settings.permission.groupRules')}</h3>

      <div className="space-y-3">
        {rules.length === 0 && !loading && loadStatus !== 'error' && (
          <p className="text-body" style={{ color: 'var(--tc-type-help-color)' }}>
            {t('settings.permission.empty')}
          </p>
        )}

        {rules.map((rule, i) => (
          <div
            key={i}
            className="tc-permission-rule rounded-lg p-3"
            data-permission-rule={i}
            style={{ backgroundColor: 'var(--td-bg-color-container)' }}
          >
            {/* 两行卡片：第一行「命中什么 + 删除」，第二行「怎么处理 + 理由」。
                2026-12-05：原来四个控件 flex-wrap 挤在一行，窄面板必然把
                删除键甩到第二行、理由框压到 140px。改成显式两行后，
                每个字段都有标题，不再靠 placeholder 当标签。 */}
            <div className="flex items-start gap-2">
              <div className="grid min-w-0 flex-1 grid-cols-2 gap-2">
                <label className="space-y-1" data-permission-field="tool">
                  <span className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                    {t('settings.permission.labelTool')}
                  </span>
                  <Input
                    value={rule.tool}
                    onChange={v => patch(i, { tool: v })}
                    placeholder={t('settings.permission.toolPlaceholder')}
                    className="w-full"
                    style={{ width: '100%' }}
                  />
                </label>
                <label className="space-y-1" data-permission-field="match">
                  <span className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                    {t('settings.permission.labelMatch')}
                  </span>
                  <Input
                    value={rule.match ?? ''}
                    onChange={v => patch(i, { match: v })}
                    placeholder={t('settings.permission.matchPlaceholder')}
                    className="w-full"
                    style={{ width: '100%' }}
                  />
                </label>
              </div>
              <TcButton
                intent="danger"
                shape="circle"
                variant="text"
                className="tc-permission-rule-remove"
                data-permission-rule-remove={i}
                aria-label={t('settings.permission.removeRule')}
                onClick={() => setRules(prev => prev.filter((_, idx) => idx !== i))}
              >
                <Trash2 size={14} />
              </TcButton>
            </div>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <label className="space-y-1" data-permission-field="decision">
                <span
                  id={`permission-decision-label-${i}`}
                  className="text-caption"
                  style={{ color: 'var(--td-text-color-secondary)' }}
                >
                  {t('settings.permission.labelDecision')}
                </span>
                {/* F 段：迁到全局唯一自绘下拉。外层 data-permission-field 锚点保留，
                    role=combobox 由 EnumSelect 自带；style 宽度搬到这里（EnumSelect
                    根容器是 div，不接 style，故包一层而非透传）。 */}
                <div style={{ width: '100%' }}>
                  <EnumSelect
                    id={`permission-decision-${i}`}
                    labelledBy={`permission-decision-label-${i}`}
                    value={rule.decision}
                    options={DECISION_ORDER.map(v => ({ value: v, label: t(DECISION_KEY[v]) }))}
                    onChange={v => patch(i, { decision: v as PermissionRule['decision'] })}
                  />
                </div>
              </label>
              <label className="space-y-1" data-permission-field="note">
                <span className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                  {t('settings.permission.labelNote')}
                </span>
                <Input
                  value={rule.note ?? ''}
                  onChange={v => patch(i, { note: v })}
                  placeholder={t('settings.permission.notePlaceholder')}
                  className="w-full"
                  style={{ width: '100%' }}
                />
              </label>
            </div>
            <p className="mt-2 text-caption" style={{ color: 'var(--tc-type-help-color)' }}>
              {t('settings.permission.toolTips')}
            </p>
          </div>
        ))}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        {/* A124：加号原来写成裸 svg + mr-1，落在文字基线上，实测比按钮中心高 3px。
            改走 TDesign 的 icon 插槽 —— 对齐由组件负责，不再靠手写 margin 猜。 */}
        <TcButton
          icon={<Plus size={14} />}
          onClick={() => setRules(prev => [...prev, { ...EMPTY_ROW }])}
        >
          {t('settings.permission.add')}
        </TcButton>
        {/* T3-4：保存是「提交改动」的动作，没改动时禁用 —— 与效果图一致，
            也避免用户在没改任何东西时误点一遍全量写盘。 */}
        <TcButton intent="primary" loading={saving} disabled={!dirty} onClick={() => void save()}>
          {t('settings.permission.save')}
        </TcButton>
      </div>
    </div>
  );
}
