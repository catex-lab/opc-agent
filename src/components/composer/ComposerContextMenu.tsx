/**
 * 输入框右键菜单（Phase 1）。
 *
 * 旧实现（src/senderEdit.ts）要穿透两层 shadow 才能找到 textarea，
 * 并且「清空」走 execCommand('cut') 会污染系统剪贴板、降级分支直接写
 * `ta.value` 会打碎撤销栈。现在 textarea 就在 light DOM 里，全部动作
 * 直接作用在它身上：
 *   · 撤销 / 重做 / 剪切 / 复制 / 全选 走 execCommand，保留浏览器撤销栈；
 *   · 清空 / 删除选中走 execCommand('insertText', false, '')，不碰剪贴板；
 *   · 粘贴优先读剪贴板图片（复用附件落盘链路），否则读文本插入。
 *
 * 没有选区时「剪切 / 复制 / 删除选中」置灰，而不是点了才报错。
 */
import { useCallback, type ReactNode } from 'react';
import { MessagePlugin } from 'tdesign-react';
import {
  ClipboardPaste,
  Copy,
  Eraser,
  ExternalLink,
  Redo2,
  Scissors,
  TextCursorInput,
  Trash2,
  Undo2,
} from 'lucide-react';
import { ContextMenu, type ContextMenuItem } from '../ContextMenu';
import { useTranslation } from '../../i18n';
import type { ComposerEditMenuInfo } from './ComposerTextarea';

interface ComposerContextMenuProps extends ComposerEditMenuInfo {
  onClose: () => void;
  onPasteImages: (files: File[]) => void;
}

export function ComposerContextMenu({
  x,
  y,
  hasSelection,
  url,
  onClose,
  onPasteImages,
}: ComposerContextMenuProps) {
  const { t } = useTranslation();

  const textarea = useCallback((): HTMLTextAreaElement | null => {
    const ta = document.querySelector<HTMLTextAreaElement>('[data-composer-input]');
    ta?.focus();
    return ta;
  }, []);

  const command = useCallback((cmd: 'undo' | 'redo' | 'cut' | 'copy' | 'selectAll') => {
    const ta = textarea();
    if (!ta) return;
    if (cmd === 'selectAll') {
      ta.select();
      return;
    }
    document.execCommand(cmd);
  }, [textarea]);

  /** 清空 / 删除选中都走 insertText，撤销栈由浏览器维护，剪贴板不受影响 */
  const erase = useCallback(
    (all: boolean) => {
      const ta = textarea();
      if (!ta) return;
      if (all) ta.select();
      document.execCommand('insertText', false, '');
    },
    [textarea]
  );

  const paste = useCallback(async () => {
    const ta = textarea();
    if (!ta) return;
    try {
      // read() 能拿到剪贴板里的图片；没有图片再退回纯文本
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const type = item.types.find(t => t.startsWith('image/'));
          if (!type) continue;
          const blob = await item.getType(type);
          const ext = type.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png';
          onPasteImages([new File([blob], `clipboard.${ext}`, { type })]);
          return;
        }
      }
      const text = await navigator.clipboard.readText();
      if (!text) return;
      ta.focus();
      document.execCommand('insertText', false, text);
    } catch {
      MessagePlugin.warning(t('chat.edit.pasteFailed'));
    }
  }, [onPasteImages, t, textarea]);

  const item = (
    key: string,
    label: string,
    icon: ReactNode,
    onSelect: () => void,
    opts: { divider?: boolean; danger?: boolean; disabled?: boolean } = {}
  ): ContextMenuItem => ({ key, label, icon, onSelect, ...opts });

  const items: ContextMenuItem[] = [
    ...(url
      ? [
          item('openurl', t('chat.edit.openLink'), <ExternalLink size={14} />, () => {
            const opc = (window as unknown as { opc?: { externalOpen?: (url: string) => Promise<unknown> } }).opc;
            void opc?.externalOpen?.(url);
          }, { divider: true }),
        ]
      : []),
    item('undo', t('chat.edit.undo'), <Undo2 size={14} />, () => command('undo')),
    item('redo', t('chat.edit.redo'), <Redo2 size={14} />, () => command('redo')),
    item('cut', t('chat.edit.cut'), <Scissors size={14} />, () => command('cut'), { divider: true, disabled: !hasSelection }),
    item('copy', t('chat.edit.copy'), <Copy size={14} />, () => command('copy'), { disabled: !hasSelection }),
    item('paste', t('chat.edit.paste'), <ClipboardPaste size={14} />, () => void paste()),
    item('selectall', t('chat.edit.selectAll'), <TextCursorInput size={14} />, () => command('selectAll'), { divider: true }),
    item('deleteSelected', t('chat.edit.deleteSelected'), <Trash2 size={14} />, () => erase(false), { disabled: !hasSelection }),
    item('clear', t('chat.edit.clear'), <Eraser size={14} />, () => erase(true), { danger: true }),
  ];

  return <ContextMenu x={x} y={y} items={items} onClose={onClose} />;
}
