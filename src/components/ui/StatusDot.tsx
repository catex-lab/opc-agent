import type { CSSProperties } from 'react';

/**
 * 状态圆点（DESIGN-SYSTEM.md §5 状态）。
 *
 * 与旧 `src/components/StatusDot.tsx`（接收裸 color + shape）不同，这里
 * **只接受语义状态键**，颜色与形状由 `UI_STATUS_META` 唯一映射，调用方
 * 无法再传任意色值 —— 从类型上杜绝「文字写未安装、圆点却亮绿」。
 *
 * 视觉：8px 圆点 + 2px 与父容器底色一致的 cutout ring（默认取
 * `--ui-bg-surface`，在别的面上使用时用 `style={{ '--ui-status-ring': '...' }}`
 * 覆盖）。
 */
export type UiStatusKey =
  | 'online'
  | 'ready'
  | 'enabled'
  | 'unauthenticated'
  | 'network_error'
  | 'error'
  | 'unverified'
  | 'local_only'
  | 'uninstalled'
  | 'unsupported';

export type UiStatusTone = 'ok' | 'warn' | 'error' | 'idle' | 'off';

export interface UiStatusMeta {
  tone: UiStatusTone;
  shape: 'solid' | 'hollow';
  /** 令牌引用（不是裸色值） */
  token: string;
}

/** 严格映射表：禁止在业务里另造状态色。 */
export const UI_STATUS_META: Record<UiStatusKey, UiStatusMeta> = {
  online: { tone: 'ok', shape: 'solid', token: 'var(--ui-status-ok)' },
  ready: { tone: 'ok', shape: 'solid', token: 'var(--ui-status-ok)' },
  enabled: { tone: 'ok', shape: 'solid', token: 'var(--ui-status-ok)' },
  unauthenticated: { tone: 'warn', shape: 'solid', token: 'var(--ui-status-warn)' },
  network_error: { tone: 'warn', shape: 'solid', token: 'var(--ui-status-warn)' },
  error: { tone: 'error', shape: 'solid', token: 'var(--ui-status-error)' },
  unverified: { tone: 'idle', shape: 'solid', token: 'var(--ui-status-idle)' },
  local_only: { tone: 'idle', shape: 'solid', token: 'var(--ui-status-idle)' },
  uninstalled: { tone: 'off', shape: 'hollow', token: 'var(--ui-status-off)' },
  unsupported: { tone: 'off', shape: 'hollow', token: 'var(--ui-status-off)' },
};

export interface UiStatusDotProps {
  /** 语义状态键（唯一入口） */
  status: UiStatusKey;
  /** 状态文字（可选，供读屏 / 悬浮提示） */
  label?: string;
  className?: string;
  style?: CSSProperties;
}

export function StatusDot({ status, label, className, style }: UiStatusDotProps) {
  const meta = UI_STATUS_META[status];
  return (
    <span
      data-ui-status-dot
      data-ui-status={status}
      data-status-tone={meta.tone}
      data-status-shape={meta.shape}
      className={['ui-status-dot', className].filter(Boolean).join(' ')}
      style={{ '--ui-status-color': meta.token, ...style } as CSSProperties}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-tip={label}
    />
  );
}
