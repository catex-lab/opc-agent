import { useEffect, useMemo, useState } from 'react';
import { Dialog, MessagePlugin } from 'tdesign-react';
import { TcButton } from './TcButton';
import { EnumSelect } from './EnumSelect';
import { Play, Trash2, Plus } from 'lucide-react';
import { useTranslation } from '../i18n';
import {
  compilePlanToScript,
  normalizePlanItems,
  seedPlanFromMembers,
  type PlanItem,
} from '../planCard';
import { DialogCloseButton } from './DialogCloseButton';

/**
 * 计划确认卡（期二）。
 *
 * ## 为什么在确认前不发任何请求
 * 计划草稿由 memberIds 在本地 seed，用户改标题/换 Agent/删条目也都在本地。
 * 只有点「确认执行」才编译成脚本交给 /api/workflow/run —— 取消连 worktree
 * 都不会产生（完成标准 2）。详情页塞不下长计划，所以公共聊天只会出现
 * 脚本执行时 ctx.note 的一条摘要，不刷屏每个工具的流式输出。
 *
 * ## 数据契约
 * 与 src/planCard.ts 共用一份 PlanItem，编译/校验是纯函数，闸门不启浏览器
 * 也能钉死语义；这个组件只是那份契约的可视化壳。
 */

interface PlanConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  sessionId: string | null;
  /** 可用成员 id 与显示名（顺序一致） */
  memberIds: string[];
  memberNames: string[];
  /** 用户发起计划时附的原始任务（作为草稿标题的种子） */
  task: string;
  /** 正在跑（跑起来就不能再确认） */
  running: boolean;
  /** 确认执行：拿到编译好的脚本，交给 useGroupChat.runWorkflowScript */
  onConfirm: (source: string) => void;
}

export function PlanConfirmDialog({
  open,
  onClose,
  sessionId,
  memberIds,
  memberNames,
  task,
  running,
  onConfirm,
}: PlanConfirmDialogProps) {
  const { t } = useTranslation();
  const [items, setItems] = useState<PlanItem[]>([]);

  // 每次打开都用当前成员重新 seed：会话成员可能在两次打开之间变过
  useEffect(() => {
    if (!open) return;
    setItems(seedPlanFromMembers(memberIds, task));
  }, [open, memberIds, task]);

  const nameOf = useMemo(() => {
    const map = new Map<string, string>();
    memberIds.forEach((id, i) => map.set(id, memberNames[i] ?? id));
    return (id: string) => map.get(id) ?? id;
  }, [memberIds, memberNames]);

  const patch = (index: number, next: Partial<PlanItem>) => {
    setItems(prev => prev.map((it, i) => (i === index ? { ...it, ...next } : it)));
  };

  const remove = (index: number) => {
    setItems(prev => prev.filter((_, i) => i !== index));
  };

  const confirm = () => {
    const clean = normalizePlanItems(items, memberIds);
    if (clean.length === 0) {
      MessagePlugin.warning(t('chat.planEmptyHint'));
      return;
    }
    const script = compilePlanToScript(clean);
    if (!script) {
      MessagePlugin.warning(t('chat.planEmptyHint'));
      return;
    }
    onConfirm(script);
    onClose();
  };

  // 已被删到空 / 会话无效 / 正在跑，都不能确认
  const canConfirm =
    !running && !!sessionId && memberIds.length > 0 && normalizePlanItems(items, memberIds).length > 0;

  return (
    <Dialog
      header={t('chat.planConfirmTitle')}
      visible={open}
      onClose={onClose}
      closeBtn={<DialogCloseButton label={t('dialog.close')} onClick={onClose} />}
      width={680}
      className="plan-confirm-dialog"
      data-plan-card
      footer={
        <div className="flex items-center justify-between gap-3">
          <span className="text-xs" style={{ color: 'var(--td-text-color-placeholder)' }}>
            {t('chat.planItemCount', { n: normalizePlanItems(items, memberIds).length })}
          </span>
          <div className="flex gap-2">
            <TcButton onClick={onClose} data-plan-cancel>
              {t('chat.planCancel')}
            </TcButton>
            <TcButton
              intent="primary"
              loading={running}
              disabled={!canConfirm}
              onClick={confirm}
              data-plan-confirm
            >
              <Play size={14} className="mr-1" aria-hidden="true" />
              {t('chat.planStart')}
            </TcButton>
          </div>
        </div>
      }
    >
      <div className="space-y-3">
        <p className="text-sm" style={{ color: 'var(--td-text-color-secondary)' }}>
          {t('chat.planIntro')}
        </p>

        <div className="space-y-2" data-plan-items>
          {items.map((item, index) => (
            <div
              key={`${item.agentId}-${index}`}
              className="tc-card--interactive rounded-lg border p-3"
              style={{ borderColor: 'var(--tc-edge)', backgroundColor: 'var(--tc-surface-raised)' }}
              data-plan-item
            >
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1 space-y-2">
                  <input
                    className="tc-input w-full px-3 py-2 text-body"
                    value={item.title}
                    onChange={e => patch(index, { title: e.target.value })}
                    placeholder={t('chat.planTitlePlaceholder')}
                    data-plan-title
                  />
                  <div className="flex items-center gap-2">
                    <div data-plan-agent style={{ width: 200 }}>
                      <EnumSelect
                        id={`plan-agent-${index}`}
                        labelledBy={`plan-agent-label-${index}`}
                        value={item.agentId}
                        options={memberIds.map((id, i) => ({
                          value: id, label: memberNames[i] ?? id,
                        }))}
                        onChange={v => patch(index, { agentId: String(v) })}
                      />
                    </div>
                    <span
                      id={`plan-agent-label-${index}`}
                      style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0, 0, 0, 0)' }}
                    >
                      {t('settings.modelRoute.pickAgent')}
                    </span>
                    {item.workDir && (
                      <span
                        className="truncate text-xs"
                        style={{ color: 'var(--td-text-color-placeholder)' }}
                        title={item.workDir}
                      >
                        {item.workDir}
                      </span>
                    )}
                  </div>
                  {item.note && (
                    <p className="text-xs" style={{ color: 'var(--td-text-color-secondary)' }}>
                      {item.note}
                    </p>
                  )}
                </div>
                <TcButton
                  intent="danger"
                  variant="text"
                  onClick={() => remove(index)}
                  aria-label={t('chat.planRemove')}
                  data-plan-remove
                >
                  <Trash2 size={15} />
                </TcButton>
              </div>
            </div>
          ))}
        </div>

        {items.length === 0 && (
          <div className="rounded-lg p-3 text-sm" style={{ color: 'var(--td-text-color-placeholder)' }}>
            {t('chat.planEmptyHint')}
          </div>
        )}

        <TcButton
          intent="default"
          variant="dashed"
          block
          onClick={() => {
            const nextAgent = memberIds.find(id => !items.some(it => it.agentId === id));
            if (!nextAgent) {
              MessagePlugin.info(t('chat.planNoMoreAgent'));
              return;
            }
            setItems(prev => [...prev, { title: '', agentId: nextAgent }]);
          }}
          data-plan-add
        >
          <Plus className="mr-1" />
          {t('chat.planAdd')}
        </TcButton>
      </div>
    </Dialog>
  );
}
