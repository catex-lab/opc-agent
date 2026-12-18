/**
 * 会话拖拽 / 双击弹窗的跨组件契约。
 *
 * 用自定义 MIME 而不是 `text/plain`：列表项内部有标题、预览文字，浏览器默认
 * 拖选文本时会带 text/plain；只认自定义类型才能把「拖会话」和「拖一段文字」
 * 分开。两个组件（ConversationList 与 App 的分栏放置区）共用这一份常量，
 * 避免一处写错字符串造成「拖了没反应」且没有任何报错。
 */
export const OPC_SESSION_DND = 'application/x-opc-session';

export function hasSessionDrag(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  return Array.from(dataTransfer.types).includes(OPC_SESSION_DND);
}

export function readDraggedSession(dataTransfer: DataTransfer | null): string | null {
  if (!hasSessionDrag(dataTransfer)) return null;
  const value = dataTransfer?.getData(OPC_SESSION_DND);
  return value && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
}
