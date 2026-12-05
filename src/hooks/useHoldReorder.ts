import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';

/**
 * 列表项的「长按 300ms 拖拽排序」。
 *
 * 为什么不用 HTML5 drag-and-drop：draggable 在卡片内的 `<input>` / `<select>`
 * 上会抢走文本选择与控件点击，而且触屏上行为不一致。这里只用 pointer 事件，
 * 手柄上按住 300ms 才进入拖拽态 —— 短按等价于什么都没发生，不会误触。
 *
 * 为什么定 300ms：够长到和普通点击区分开，又不到让人觉得「卡住了」。
 * 这是本项目群里拖拽排序的统一时长，改这个值要同步改闸门里的等待时间。
 *
 * 为什么松手才真正重排（拖拽中只画落点提示）：拖拽期间 ids 保持不变，
 * from 下标不会漂移；松手时一次性 onReorder(from, to)，提交的是用户看到的
 * 落点。实时重排会让「正在拖的项」下标一直变，既要处理自拖拽又要处理动画，
 * 得不偿失。
 */
const HOLD_MS = 300;

interface HoldReorderOptions<T extends string> {
  /** 当前顺序（id 数组）。重排时按新顺序回写。 */
  ids: readonly T[];
  /** 松开手、落到新位置后调用。from/to 都是重排**前**的下标。 */
  onReorder: (from: number, to: number) => void;
  /** 列表项上用来识别身份的 data 属性名（闸门也按它定位）。 */
  itemAttr?: string;
}

interface HoldReorderApi<T extends string> {
  /** 拖到一半的项 id；没在拖就是 null。 */
  draggingId: T | null;
  /** 当前鼠标下方的目标项下标；没有有效目标就是 null。 */
  overIndex: number | null;
  /**
   * 展开到**拖拽手柄**上的属性。手柄放在卡片里一个独立的位置，
   * 不要摊到整张卡片上 —— 卡片里有下拉和输入框，整卡长按会和它们打架。
   */
  handleProps: (id: T) => {
    'data-reorder-handle': string;
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  };
  /** 展开到**可拖列表项**上的属性。 */
  itemProps: (id: T) => Record<string, string | undefined>;
}

export function useHoldReorder<T extends string>({
  ids,
  onReorder,
  itemAttr = 'data-reorder-item',
}: HoldReorderOptions<T>): HoldReorderApi<T> {
  const [draggingId, setDraggingId] = useState<T | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const session = useRef<{ id: T; from: number; pointerId: number } | null>(null);
  /** 落点下标放 ref：pointerup 读到的一定是 pointermove 写进去的最新值，
   *  不受 React state 异步批更新影响，也不必因为改落点就重挂 document 监听。 */
  const overRef = useRef<number | null>(null);
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;

  const clear = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    session.current = null;
    overRef.current = null;
    setDraggingId(null);
    setOverIndex(null);
  }, []);

  // 拖拽期间的全局监听。只在真正进入拖拽态后挂 —— 未到 300ms 的
  // pointermove 不该产生任何副作用（用户可能只是想在输入框里拖选文字）。
  useEffect(() => {
    if (!draggingId) return;
    const move = (event: PointerEvent) => {
      const s = session.current;
      if (!s || event.pointerId !== s.pointerId) return;
      const target = document.elementFromPoint(event.clientX, event.clientY);
      const item = target?.closest<HTMLElement>(`[${itemAttr}]`);
      const id = item?.getAttribute(itemAttr);
      if (!id) return;
      const index = idsRef.current.indexOf(id as (typeof ids)[number]);
      if (index < 0) return;
      overRef.current = index;
      setOverIndex(index);
    };
    const up = (event: PointerEvent) => {
      const s = session.current;
      if (!s || event.pointerId !== s.pointerId) return;
      const to = overRef.current;
      clear();
      if (to !== null && to !== s.from) onReorderRef.current(s.from, to);
    };
    const cancel = () => clear();
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', cancel);
    // Esc 也是放弃拖拽：和弹窗自己的 Esc 不冲突，这里只清拖拽态，
    // 不 stopPropagation，弹窗仍可关闭。
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') clear(); };
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', cancel);
      document.removeEventListener('keydown', key);
    };
  }, [draggingId, itemAttr, clear]);

  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);

  const onPointerDown = useCallback((id: T, event: ReactPointerEvent<HTMLElement>) => {
    // 只响应主键（鼠标左键 / 触屏第一根手指），右键不该触发排序。
    if (event.button !== 0) return;
    if (timer.current !== null) clearTimeout(timer.current);
    const from = idsRef.current.indexOf(id);
    if (from < 0) return;
    event.preventDefault();
    session.current = { id, from, pointerId: event.pointerId };
    timer.current = setTimeout(() => {
      timer.current = null;
      if (session.current?.id === id) setDraggingId(id);
    }, HOLD_MS);
  }, []);

  const handleProps = useCallback((id: T) => ({
    'data-reorder-handle': '1',
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => onPointerDown(id, event),
  }), [onPointerDown]);

  const itemProps = useCallback((id: T) => ({
    [itemAttr]: id,
    'data-reorder-active': draggingId === id ? '1' : undefined,
    'data-reorder-over': overIndex !== null && idsRef.current[overIndex] === id ? '1' : undefined,
  }), [itemAttr, draggingId, overIndex]);

  return { draggingId, overIndex, handleProps, itemProps };
}
