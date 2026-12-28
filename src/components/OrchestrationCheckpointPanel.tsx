/**
 * 编排回滚点面板（M2 ⑦b）。
 *
 * 每一棒一个点，与台账逐行对应。这里只负责「看得见、点得到、问清楚」：
 * 能否回滚、回到哪个 ref、是否动对话，判定全在服务端，UI 不复制。
 *
 * 锚点契约：`data-panel-checkpoints` / `data-ckpt-row` / `data-ckpt-status`
 * / `data-ckpt-rollback` / `data-ckpt-confirm` / `data-ckpt-cancel`
 * / `data-ckpt-empty` / `data-ckpt-refresh`。
 */
import { useState } from 'react';
import { Dialog, MessagePlugin } from 'tdesign-react';
import { RotateCcw, History } from 'lucide-react';
import { TcButton } from './TcButton';
import { DialogCloseButton } from './DialogCloseButton';
import { useTranslation, type MessageKey } from '../i18n';
import type { OrchestrationCheckpoint, CheckpointRollbackResult } from '../hooks/useOrchestrationCheckpoints';
import '../trace/orchestrationCheckpointPanel.css';

interface OrchestrationCheckpointPanelProps {
  entries: readonly OrchestrationCheckpoint[];
  loading: boolean;
  onRefresh: () => void;
  onRollback: (checkpointId: string) => Promise<CheckpointRollbackResult>;
}

/** 文案键写死成映射而不是拼字符串：t 的入参是字面量联合类型 */
const STATUS_LABEL: Record<OrchestrationCheckpoint['status'], MessageKey> = {
  pending: 'chat.ckpt.status.pending',
  ok: 'chat.ckpt.status.ok',
  unsupported: 'chat.ckpt.status.unsupported',
  failed: 'chat.ckpt.status.failed',
};

export function OrchestrationCheckpointPanel({
  entries,
  loading,
  onRefresh,
  onRollback,
}: OrchestrationCheckpointPanelProps) {
  const { t } = useTranslation();
  const [target, setTarget] = useState<OrchestrationCheckpoint | null>(null);
  const [saving, setSaving] = useState(false);

  const canRollback = (cp: OrchestrationCheckpoint) => cp.status === 'ok' && !!cp.ref;

  const runRollback = async () => {
    if (!target) return;
    const picked = target;
    setSaving(true);
    try {
      const result = await onRollback(picked.id);
      if (!result.ok) {
        MessagePlugin.warning(result.error || t('chat.ckpt.failed'));
        return;
      }
      MessagePlugin.success(t('chat.ckpt.done'));
      setTarget(null);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="ckp" data-panel-checkpoints>
      <div className="ckp-hd">
        <History size={13} aria-hidden="true" />
        <span className="ckp-title">{t('chat.ckpt.title')}</span>
        <span className="ckp-count" data-ckpt-count>{entries.length}</span>
        <button
          type="button"
          className="ckp-refresh"
          data-ckpt-refresh
          onClick={onRefresh}
          disabled={loading}
          aria-label={t('chat.ckpt.refresh')}
        >
          {t('chat.ckpt.refresh')}
        </button>
      </div>

      {entries.length === 0 ? (
        <div className="ckp-empty" data-ckpt-empty>
          {t('chat.ckpt.empty')}
        </div>
      ) : (
        <div className="ckp-list">
          {entries.map(cp => (
            <div className="ckp-row" key={cp.id} data-ckpt-row={cp.id}>
              <div className="ckp-line">
                <span className="ckp-seq" data-ckpt-seq={cp.seq}>#{cp.seq || '—'}</span>
                <span className="ckp-agent" data-tip={`${cp.agent_id}${cp.stage_id ? ` / ${cp.stage_id}` : ''}`}>
                  {cp.agent_id}
                </span>
                {cp.phase && <span className="ckp-phase">{cp.phase}</span>}
                <span
                  className={`ckp-state is-${cp.status}`}
                  data-ckpt-status={cp.status}
                  data-tip={cp.reason ?? undefined}
                >
                  {t(STATUS_LABEL[cp.status])}
                </span>
              </div>
              {/* 没有回滚点的那一棒必须说出原因，空白会被读成「还没生成」 */}
              {!canRollback(cp) && cp.reason && (
                <div className="ckp-reason" data-ckpt-reason={cp.id}>{cp.reason}</div>
              )}
              <button
                type="button"
                className="ckp-rollback"
                data-ckpt-rollback={cp.id}
                disabled={!canRollback(cp)}
                aria-label={
                  canRollback(cp)
                    ? t('chat.ckpt.rollback', { n: cp.seq })
                    : t('chat.ckpt.unavailable', { reason: cp.reason ?? t(STATUS_LABEL[cp.status]) })
                }
                onClick={() => setTarget(cp)}
              >
                <RotateCcw size={11} aria-hidden="true" />
                {t('chat.ckpt.rollback', { n: cp.seq })}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 二次确认：恢复会覆盖工作区文件，和 discard 同一档不可逆操作 */}
      <Dialog
        visible={!!target}
        header={t('chat.ckpt.confirmTitle', { n: target?.seq ?? 0 })}
        onClose={() => setTarget(null)}
        closeBtn={<DialogCloseButton label={t('dialog.close')} onClick={() => setTarget(null)} />}
        footer={
          <div className="flex justify-end gap-2">
            <TcButton disabled={saving} data-ckpt-cancel onClick={() => setTarget(null)}>
              {t('chat.ckpt.cancel')}
            </TcButton>
            <TcButton intent="primary" loading={saving} disabled={saving} data-ckpt-confirm onClick={() => void runRollback()}>
              {t('chat.ckpt.confirm')}
            </TcButton>
          </div>
        }
      >
        <p className="text-sm" style={{ color: 'var(--td-text-color-secondary)' }}>
          {t('chat.ckpt.confirmBody', { agent: target?.agent_id ?? '' })}
        </p>
      </Dialog>
    </div>
  );
}
