import { useCallback, useState } from 'react';

/**
 * 应用内分栏布局（不持久化）。
 *
 * 布局语义：
 *   · 左栏永远只有一个会话（primaryId），跟 URL `/chat/:id` 同源；
 *   · 右栏是一个标签容器，第三个及更多会话都进这里，点标签切换；
 *   · 拖到左栏会把该会话从右栏标签里摘掉，拖到右栏则新增/激活标签；
 *   · 刷新应用整块状态回到单栏 —— 这是用户明确要求，不写 localStorage。
 *
 * 不做「独立桌面窗口」的互斥：一个会话可以同时出现在弹窗和分栏里，
 * 用户明确说过「已弹成独立窗口的会话还能拖进分栏」。
 */
export type ChatPane = 'primary' | 'secondary';

export interface ChatLayoutState {
  primaryId: string | null;
  tabs: string[];
  activeTab: string | null;
  activePane: ChatPane;
  primaryWidth: number;
  split: boolean;
  setPrimaryWidth: (width: number) => void;
  focusPane: (pane: ChatPane) => void;
  setPrimary: (id: string) => void;
  placeInActivePane: (id: string) => void;
  addTab: (id: string) => void;
  activateTab: (id: string) => void;
  closeTab: (id: string) => void;
  removeSessions: (ids: string[]) => void;
}

const MIN_WIDTH = 30;
const MAX_WIDTH = 70;

export function useChatLayout(): ChatLayoutState {
  const [primaryId, setPrimaryId] = useState<string | null>(null);
  const [tabs, setTabs] = useState<string[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const [activePane, setActivePane] = useState<ChatPane>('primary');
  const [primaryWidth, setPrimaryWidthRaw] = useState(52);

  const setPrimary = useCallback((id: string) => {
    setPrimaryId(id);
    // 被拖到左栏的会话不能同时留在右栏标签里。若它正是当前标签，
    // 右栏还有别的标签就切到相邻那个；只有全摘完才收起分栏。
    setTabs(prev => {
      const next = prev.filter(item => item !== id);
      setActiveTab(current => {
        if (current !== id) return current;
        const index = prev.indexOf(id);
        return next[Math.min(index, next.length - 1)] ?? null;
      });
      return next;
    });
  }, []);

  const addTab = useCallback((id: string) => {
    if (id === primaryId) {
      setActivePane('primary');
      return;
    }
    setTabs(prev => (prev.includes(id) ? prev : [...prev, id]));
    setActiveTab(id);
    setActivePane('secondary');
  }, [primaryId]);

  const placeInActivePane = useCallback((id: string) => {
    if (activePane === 'secondary') addTab(id);
    else {
      setPrimary(id);
      setActivePane('primary');
    }
  }, [activePane, addTab, setPrimary]);

  const activateTab = useCallback((id: string) => {
    setTabs(prev => (prev.includes(id) ? prev : [...prev, id]));
    setActiveTab(id);
    setActivePane('secondary');
  }, []);

  const closeTab = useCallback((id: string) => {
    setTabs(prev => {
      const next = prev.filter(item => item !== id);
      setActiveTab(current => {
        if (current !== id) return current;
        const index = prev.indexOf(id);
        return next[Math.min(index, next.length - 1)] ?? null;
      });
      return next;
    });
  }, []);

  const removeSessions = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    const removed = new Set(ids);
    setPrimaryId(current => (current && removed.has(current) ? null : current));
    setTabs(prev => {
      const next = prev.filter(id => !removed.has(id));
      setActiveTab(current => (current && removed.has(current) ? (next[0] ?? null) : current));
      return next;
    });
  }, []);

  const setPrimaryWidth = useCallback((width: number) => {
    // 夹到 [30,70]：超出后另一栏会窄到放不下输入框，视觉上等于「没分栏」。
    setPrimaryWidthRaw(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, width)));
  }, []);

  return {
    primaryId,
    tabs,
    activeTab,
    activePane,
    primaryWidth,
    split: tabs.length > 0 && activeTab !== null,
    setPrimaryWidth,
    focusPane: setActivePane,
    setPrimary,
    placeInActivePane,
    addTab,
    activateTab,
    closeTab,
    removeSessions,
  };
}
