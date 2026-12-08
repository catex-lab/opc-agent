/**
 * 输入区键盘契约（Phase 1 建立，Phase 3 扩展）。
 *
 *   Enter 发送 / Shift+Enter 换行 / 输入法组合中的 Enter 不发送 / Esc 中断。
 * Phase 3 新增两件事，但仍然只走这一个 onKeyDown 把手：
 *   · `sendShortcut = 'mod-enter'` 时改成 Ctrl/Cmd+Enter 发送，纯 Enter 换行；
 *   · 空输入框按 ↑ 回填上一条历史指令。
 */
import { useCallback, type KeyboardEvent } from 'react';

interface Options {
  /** 没有模型可选等场景下输入区被禁用 */
  disabled: boolean;
  /** 一轮正在进行：Esc 中断；Enter 仍可发（由父层改成排队） */
  isLoading: boolean;
  /** 缺键 = Enter 发送 */
  sendShortcut?: 'enter' | 'mod-enter';
  /** 当前会话最近的 user 指令（旧 → 新） */
  historyCommands?: string[];
  onSend: () => void;
  onStop: () => void;
  /** ↑ 回填：由父层负责写值 + 把光标送到末尾 */
  onRecall: (text: string) => void;
}

export function useComposerShortcuts({
  disabled,
  isLoading,
  sendShortcut = 'enter',
  historyCommands,
  onSend,
  onStop,
  onRecall,
}: Options) {
  return useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Escape' && isLoading) {
        e.preventDefault();
        onStop();
        return;
      }

      // ↑ 历史回填：只在空输入框里生效，否则会毁掉用户正在写的内容
      if (
        e.key === 'ArrowUp' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        historyCommands &&
        historyCommands.length > 0
      ) {
        const ta = e.currentTarget;
        if (ta.value.trim() === '') {
          e.preventDefault();
          onRecall(historyCommands[historyCommands.length - 1]);
        }
        return;
      }

      if (e.key !== 'Enter' || e.shiftKey || e.defaultPrevented) return;
      // 中文 / 日文输入法按 Enter 选字时 keyCode 是 229；这段必须挡住，
      // 否则用户「打字打到一半按回车」会把半句话发出去（TDesign 老组件也挡）。
      const native = e.nativeEvent;
      if (native.isComposing || native.keyCode === 229) return;

      const mod = e.ctrlKey || e.metaKey;
      const wantsMod = sendShortcut === 'mod-enter';
      // 模式不匹配就交回浏览器：Enter 照常换行，不偷偷发送
      if (wantsMod !== mod) return;
      // 运行中不再拦发送：父层会把这条消息放进队列（Queue），
      // 而不是像旧实现那样按了回车毫无反应。真正要打断走 Esc / 停止。
      if (disabled) return;
      e.preventDefault();
      onSend();
    },
    [disabled, isLoading, onRecall, onSend, onStop, historyCommands, sendShortcut]
  );
}
