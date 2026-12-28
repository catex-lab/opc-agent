/**
 * R-10 权限能力三指标面板。
 *
 * 把「支持权限控制」拆成三件互不蕴含的事，逐项展示并逐项给出边界说明：
 *   ① 工具白名单：能否按场景类别裁剪工具；
 *   ② 逐次审批：每次工具调用能否回到本应用审批；
 *   ③ 文件系统沙箱：有无真实 OS/CLI 级文件系统隔离。
 *
 * 依据统一来自 `shared/scenarios.ts` 的 `permissionCapabilities()` ——
 * 缺省 / false 一律按「不支持」展示并附最保守说明（宁可少承诺）。
 */
import { Check, X } from 'lucide-react';
import { permissionCapabilities, type PermissionCapabilityKey } from '../../shared/scenarios';
import type { PermissionSupport } from '../../shared/types';
import { useTranslation, type MessageKey } from '../i18n';

const CAPABILITY_LABEL: Record<PermissionCapabilityKey, MessageKey> = {
  toolWhitelist: 'chat.new.capabilityToolWhitelist',
  perCallApproval: 'chat.new.capabilityPerCallApproval',
  fsSandbox: 'chat.new.capabilityFsSandbox',
};

export function PermissionCapabilities({ support }: { support?: PermissionSupport }) {
  const { t } = useTranslation();
  const items = permissionCapabilities(support);

  return (
    <div
      data-permission-capabilities
      className="mb-4 rounded-lg px-3 py-2.5"
      style={{
        backgroundColor: 'var(--td-bg-color-secondarycontainer)',
        border: '1px solid var(--tc-edge)',
      }}
    >
      <div
        className="text-caption font-medium mb-2"
        style={{ color: 'var(--td-text-color-primary)' }}
      >
        {t('chat.new.permissionCapabilities')}
      </div>
      <div className="flex flex-col gap-1.5">
        {items.map(item => (
          <div
            key={item.key}
            data-permission-capability={item.key}
            data-enforced={String(item.enforced)}
            className="flex items-start gap-1.5 text-caption"
          >
            <span
              className="flex-shrink-0 inline-flex items-center justify-center rounded"
              style={{
                color: item.enforced ? 'var(--td-success-color)' : 'var(--td-error-color)',
                backgroundColor: item.enforced
                  ? 'color-mix(in srgb, var(--td-success-color) 12%, transparent)'
                  : 'color-mix(in srgb, var(--td-error-color) 12%, transparent)',
              }}
            >
              {item.enforced ? <Check size={12} /> : <X size={12} />}
            </span>
            <div className="min-w-0">
              <span style={{ color: 'var(--td-text-color-primary)' }}>
                {t(CAPABILITY_LABEL[item.key])}
              </span>
              <span style={{ color: 'var(--td-text-color-placeholder)' }}>
                {' · '}{item.enforced ? t('chat.new.capabilityYes') : t('chat.new.capabilityNo')}
              </span>
              {!item.enforced && item.limitation && (
                <div
                  className="leading-snug mt-0.5"
                  style={{ color: 'var(--td-text-color-secondary)' }}
                >
                  {item.limitation}
                </div>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
