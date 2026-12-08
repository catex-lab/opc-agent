/**
 * 光标处补全浮层（Phase 3）：`@成员` 与 `/` 命令共用一套外壳。
 *
 * 键盘事件留在 textarea 那一份 onKeyDown 里处理 —— 浮层不抢焦点，
 * 否则「打字 → 浮层出现 → 焦点跳走」会让连续输入直接断掉。
 */
import { createPortal } from 'react-dom';

export interface CompletionItem {
  id: string;
  label: string;
  hint?: string;
}

interface ComposerCompletionsProps {
  kind: 'mention' | 'command';
  items: CompletionItem[];
  cursor: number;
  /** textarea 的视口几何：浮层贴在它上沿 */
  rect: { left: number; bottom: number };
  onPick: (item: CompletionItem) => void;
}

export function ComposerCompletions({
  kind,
  items,
  cursor,
  rect,
  onPick,
}: ComposerCompletionsProps) {
  if (items.length === 0) return null;
  return createPortal(
    <div
      data-composer-completions
      data-completion-kind={kind}
      role="listbox"
      className="opc-choice-panel opc-completion-panel fixed flex flex-col overflow-y-auto rounded-xl p-1 shadow-popup"
      style={{
        left: Math.max(12, Math.min(rect.left, window.innerWidth - 332)),
        bottom: Math.max(12, window.innerHeight - rect.bottom + 6),
        border: '1px solid var(--tc-edge-strong)',
      }}
    >
      {items.map((item, i) => (
        <button
          key={item.id}
          type="button"
          role="option"
          aria-selected={i === cursor}
          data-completion-item={item.id}
          // mousedown 而不是 click：click 前 textarea 会失焦、浮层先被关掉
          onMouseDown={e => {
            e.preventDefault();
            onPick(item);
          }}
          className="mx-0.5 flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors"
          style={{
            backgroundColor: i === cursor ? 'var(--tc-fill-selected)' : 'transparent',
            color: 'var(--td-text-color-primary)',
          }}
        >
          <span className="shrink-0 text-body">{item.label}</span>
          {item.hint && (
            <span
              className="min-w-0 flex-1 truncate text-caption"
              style={{ color: 'var(--td-text-color-placeholder)' }}
            >
              {item.hint}
            </span>
          )}
        </button>
      ))}
    </div>,
    document.body
  );
}
