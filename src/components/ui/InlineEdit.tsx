/**
 * 全站统一的行内单字段编辑（InlineEdit）。
 *
 * 交互契约（与全站主流做法一致）：
 *   - Enter 或点击输入框外（blur）提交；
 *   - Esc 或点 ✕ 取消并恢复原值，不提交；
 *   - 不设「保存」按钮：自动保存与显式保存按钮并存会让人疑惑「到底存没存」。
 *
 * 实现要点：
 *   - `finishingRef` 防止 Enter 提交后紧随的 blur 二次提交；
 *   - 取消按钮 `onMouseDown preventDefault` 阻止焦点先移走触发 blur 保存；
 *   - Esc 阻止冒泡，避免关掉外层弹窗；中文输入法组合中的 Enter 不当提交；
 *   - 几何/颜色全部走 `--tc-*` 令牌（见 `src/index.css` 的 `.tc-inline-edit`）。
 */

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';

export interface InlineEditProps {
  value: string;
  onCommit: (value: string) => void;
  onCancel: () => void;
  ariaLabel?: string;
  placeholder?: string;
  maxLength?: number;
  /** compact=24px 紧凑重命名；field=32px 表单式行内编辑 */
  variant?: 'compact' | 'field';
  className?: string;
  inputClassName?: string;
  /** 提交前校验；返回 false 时留在编辑态 */
  validate?: (value: string) => boolean;
  /** 默认 trim 两端空白 */
  trim?: boolean;
  /** 默认失焦即提交 */
  commitOnBlur?: boolean;
  /** 取消按钮的无障碍名 / 悬停提示 */
  cancelLabel?: string;
  inputAttrs?: Record<string, string>;
  cancelAttrs?: Record<string, string>;
}

export function InlineEdit({
  value,
  onCommit,
  onCancel,
  ariaLabel,
  placeholder,
  maxLength,
  variant = 'compact',
  className,
  inputClassName,
  validate,
  trim = true,
  commitOnBlur = true,
  cancelLabel = '取消编辑',
  inputAttrs,
  cancelAttrs,
}: InlineEditProps): JSX.Element {
  const [draft, setDraft] = useState(value);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const finishingRef = useRef(false);
  const focusedRef = useRef(false);

  // 延迟一帧再 focus：点触发按钮时浏览器的焦点转移会覆盖挂载瞬间的 autoFocus
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, []);

  const commit = () => {
    if (finishingRef.current) return;
    const next = trim ? draft.trim() : draft;
    if (validate && !validate(next)) return;
    finishingRef.current = true;
    onCommit(next);
  };

  const cancel = () => {
    if (finishingRef.current) return;
    finishingRef.current = true;
    onCancel();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      commit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }
  };

  return (
    <div className={`tc-inline-edit tc-inline-edit--${variant}${className ? ` ${className}` : ''}`}>
      <input
        ref={inputRef}
        value={draft}
        maxLength={maxLength}
        placeholder={placeholder}
        aria-label={ariaLabel}
        onChange={event => setDraft(event.target.value)}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onKeyDown={onKeyDown}
        onBlur={
          commitOnBlur
            ? () => {
                if (focusedRef.current) commit();
              }
            : undefined
        }
        className={`tc-inline-edit-input${inputClassName ? ` ${inputClassName}` : ''}`}
        {...inputAttrs}
      />
      <button
        type="button"
        className="tc-icon-btn tc-inline-edit-cancel"
        data-tip={cancelLabel}
        aria-label={cancelLabel}
        onMouseDown={event => event.preventDefault()}
        onClick={cancel}
        {...cancelAttrs}
      >
        <X size={13} strokeWidth={1.7} aria-hidden="true" />
      </button>
    </div>
  );
}
