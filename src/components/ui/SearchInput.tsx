import { Search } from 'lucide-react';

/**
 * 统一搜索框（DESIGN-SYSTEM.md §4 控件清单）。
 *
 * 唯一形态：暗底 + 1px 弱描边 + 8px 圆角 + 左侧放大镜。
 * 回车即触发 `onSearch(value)`（无外置「检索」大按钮时也能搜）。
 */
export interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  /** 回车触发（可选） */
  onSearch?: (value: string) => void;
  placeholder?: string;
  'aria-label'?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  className?: string;
}

export function SearchInput({
  value,
  onChange,
  onSearch,
  placeholder,
  'aria-label': ariaLabel,
  autoFocus,
  disabled,
  className,
}: SearchInputProps) {
  return (
    <div
      data-ui-search-input
      className={['ui-search-input', className].filter(Boolean).join(' ')}
    >
      <Search className="ui-search-input-icon" size={14} strokeWidth={1.8} aria-hidden="true" />
      <input
        type="text"
        className="ui-search-input-field"
        value={value}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onSearch?.(value);
          }
        }}
        placeholder={placeholder}
        aria-label={ariaLabel ?? placeholder}
        autoFocus={autoFocus}
        disabled={disabled}
      />
    </div>
  );
}
