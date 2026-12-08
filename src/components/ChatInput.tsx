/**
 * 历史入口：输入区已整体迁到 `composer/ChatComposer.tsx`。
 *
 * 这里只做重导出，不再保留第二份实现；新代码请直接 import ChatComposer。
 * 迁移原因与清理清单见 PLAN-COMPOSER-REFACTOR.md §1/§3。
 */
export { ChatComposer as ChatInput, type ChatComposerProps as ChatInputProps } from './composer/ChatComposer';
