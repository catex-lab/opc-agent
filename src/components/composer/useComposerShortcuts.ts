/**
 * 输入区键盘契约（Phase 1）。
 *
 * Phase 1 与 ChatSender 的行为保持 100% 一致：
 *   Enter 发送 / Shift+Enter 换行 / 输入法组合中的 Enter 不发送 / Esc 中断。
 * Phase 3 会在这里加「↑ 回填历史」与「Enter / Ctrl+Enter 可切换」，
 * 但新增分支必须继续走同一个把手，不能在 textarea 上再接一份 onKeyDown。
 */
import { useCallback, type KeyboardEvent } from 'react';

interface Options {
  /** 没有模型可选等场景下输入区被禁用 */
  disabled: boolean;
  /** 一轮正在进行：Enter 不发送，Esc 中断 */
  isLoading: boolean;
  onSend: () => void;
  onStop: () => void;
}

export function useComposerShortcuts({ disabled, isLoading, onSend, onStop }: Options) {
  return useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Escape' && isLoading) {
        e.preventDefault();
        onStop();
        return;
      }
      if (e.key !== 'Enter' || e.shiftKey || e.defaultPrevented) return;
      // 中文 / 日文输入法按 Enter 选字时 keyCode 是 229；这段必须挡住，
      // 否则用户「打字打到一半按回车」会把半句话发出去（TDesign 老组件也挡）。
      const native = e.nativeEvent;
      if (native.isComposing || native.keyCode === 229) return;
      if (disabled || isLoading) return;
      e.preventDefault();
      onSend();
    },
    [disabled, isLoading, onSend, onStop]
  );
}
