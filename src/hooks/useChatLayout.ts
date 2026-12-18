import { useCallback, useState } from 'react';

/**
 * 应用内分栏布局（不持久化）。
 *
 * 布局语义（用户 2026-12-17 定版）：
 *   · **永远是左右两个会话窗格**：左栏 primaryId 跟 URL `/chat/:id` 同源，
 *     右栏 secondaryId 是单个会话，没有标签栏、没有第三个窗格；
 *   · 从会话列表再拖一个进来，只会**替换右栏**，不会新增窗格；
 *   · 把右栏会话拖到左栏 = 左右互换（各自仍在场），拖左栏会话到右栏 = 原位不动；
 *   · 右栏有自己的关闭出口，关掉即回到单栏；
 *   · 刷新应用整块状态回到单栏 —— 这是用户明确要求，不写 localStorage。
 *
 * 不做「独立桌面窗口」的互斥：一个会话可以同时出现在弹窗和分栏里，
 * 用户明确说过「已弹成独立窗口的会话还能拖进分栏」。
 */
export type ChatPane = 'primary' | 'secondary';

export interface ChatLayoutState {
  primaryId: string | null;
  /** 右栏只装一个会话；null = 未分栏。没有 tabs 数组，所以不可能出现第三个窗格。 */
  secondaryId: string | null;
  activePane: ChatPane;
  primaryWidth: number;
  split: boolean;
  setPrimaryWidth: (width: number) => void;
  focusPane: (pane: ChatPane) => void;
  setPrimary: (id: string) => void;
  setSecondary: (id: string) => void;
  placeInActivePane: (id: string) => void;
  closeSecondary: () => void;
  removeSessions: (ids: string[]) => void;
}

const MIN_WIDTH = 30;
const MAX_WIDTH = 70;

export function useChatLayout(): ChatLayoutState {
  const [primaryId, setPrimaryId] = useState<string | null>(null);
  const [secondaryId, setSecondaryId] = useState<string | null>(null);
  const [activePane, setActivePane] = useState<ChatPane>('primary');
  const [primaryWidth, setPrimaryWidthRaw] = useState(52);

  /** 拖到左栏。如果拖的正是右栏那个会话，就左右互换而不是复制成两份。 */
  const setPrimary = useCallback((id: string) => {
    if (id === primaryId) return;
    if (id === secondaryId) setSecondaryId(primaryId);
    setPrimaryId(id);
    setActivePane('primary');
  }, [primaryId, secondaryId]);

  /** 拖到右栏。无论之前右栏装的是谁，都只替换它 —— 窗格数恒定为 2。 */
  const setSecondary = useCallback((id: string) => {
    if (id === primaryId) {
      setActivePane('primary');
      return;
    }
    if (id !== secondaryId) setSecondaryId(id);
    setActivePane('secondary');
  }, [primaryId, secondaryId]);

  const placeInActivePane = useCallback((id: string) => {
    if (activePane === 'secondary') setSecondary(id);
    else setPrimary(id);
  }, [activePane, setPrimary, setSecondary]);

  const closeSecondary = useCallback(() => {
    setSecondaryId(null);
    setActivePane('primary');
  }, []);

  const removeSessions = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    const removed = new Set(ids);
    setPrimaryId(current => (current && removed.has(current) ? null : current));
    setSecondaryId(current => (current && removed.has(current) ? null : current));
  }, []);

  const setPrimaryWidth = useCallback((width: number) => {
    // 夹到 [30,70]：超出后另一栏会窄到放不下输入框，视觉上等于「没分栏」。
    setPrimaryWidthRaw(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, width)));
  }, []);

  return {
    primaryId,
    secondaryId,
    activePane,
    primaryWidth,
    split: secondaryId !== null,
    setPrimaryWidth,
    focusPane: setActivePane,
    setPrimary,
    setSecondary,
    placeInActivePane,
    closeSecondary,
    removeSessions,
  };
}
