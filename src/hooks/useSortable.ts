import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';

/**
 * 通用可拖拽排序内核：`SortableList` 用，与旧 `useHoldReorder` 并存。
 *
 * 与 useHoldReorder 的分水岭：那个是「松手才重排，拖拽中只画落点线」，
 * 这个是「pointermove 命中目标就当场 splice 换位并 onChange(nextIds)」——
 * 用户要的实时让位。因此 from/to 一律按 **id** 追踪，不按下标：
 * 换位后下标会漂，按 id 才拿得稳。
 *
 * 提交时序：拖拽中每次换位只 onChange（本地 state），松手 pointerup 才
 * onCommit 一次 —— 父组件据此决定何时写后端，避免每一帧让位都打一次 PUT。
 * Esc / pointercancel 回滚到拖拽前顺序，不提交。
 */
const HOLD_MS = 300;

export interface UseSortableOptions<T extends string> {
  /** 当前顺序；拖拽中父组件应把 onChange 的 nextIds 回写到它。 */
  items: readonly T[];
  /** 拖拽中每次实时让位后调用，nextIds 是新顺序。 */
  onChange: (nextIds: T[]) => void;
  /** 松手提交一次；Esc 放弃时不调用。 */
  onCommit?: (nextIds: T[]) => void;
  /** 列表项上的身份 data 属性名。闸门按它定位。 */
  itemAttr?: string;
}

export interface SortableApi<T extends string> {
  draggingId: T | null;
  overId: T | null;
  /** 展开到拖拽手柄：只绑手柄，不摊到整项（项里有输入框/下拉会打架）。 */
  handleProps: (id: T) => {
    'data-sortable-handle': string;
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  };
  /** 展开到列表项：身份 + active/over 状态锚点。 */
  itemProps: (id: T) => Record<string, string | undefined>;
}

interface Session<T> {
  id: T;
  pointerId: number;
}

export function useSortable<T extends string>({
  items,
  onChange,
  onCommit,
  itemAttr = 'data-sortable-item',
}: UseSortableOptions<T>): SortableApi<T> {
  const [draggingId, setDragging] = useState<T | null>(null);
  const [overId, setOver] = useState<T | null>(null);
  /** working 是拖拽期间的真相源：父组件回写 items 是异步的，不能拿 props 当当前顺序。 */
  const working = useRef<T[]>([...items]);
  const origin = useRef<T[]>([...items]);
  const session = useRef<Session<T> | null>(null);
  const overRef = useRef<T | null>(null);
  const draggingRef = useRef<T | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;

  // 父组件从外部改顺序（如点模板）时同步；拖拽中不覆盖 working。
  useEffect(() => {
    if (!draggingRef.current) working.current = [...items];
  }, [items]);

  const clear = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    session.current = null;
    overRef.current = null;
    draggingRef.current = null;
    setDragging(null);
    setOver(null);
  }, []);

  const rollback = useCallback(() => {
    working.current = [...origin.current];
    changeRef.current([...origin.current]);
    clear();
  }, [clear]);

  // 全局监听只在真正进入拖拽态后挂 —— 未到 300ms 的 move 不该有副作用
  // （用户可能只是在手柄上犹豫，或在旁边的输入框里拖选文字）。
  useEffect(() => {
    if (!draggingId) return;
    const move = (event: PointerEvent) => {
      const s = session.current;
      if (!s || event.pointerId !== s.pointerId) return;
      const target = document.elementFromPoint(event.clientX, event.clientY);
      const el = target?.closest<HTMLElement>(`[${itemAttr}]`);
      const id = el?.getAttribute(itemAttr) as T | null;
      if (!id || id === draggingRef.current) return;
      const from = working.current.indexOf(draggingRef.current as T);
      const to = working.current.indexOf(id);
      if (from < 0 || to < 0) return;
      const next = [...working.current];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      working.current = next;
      overRef.current = id;
      setOver(id);
      changeRef.current([...next]);
    };
    const up = (event: PointerEvent) => {
      const s = session.current;
      if (!s || event.pointerId !== s.pointerId) return;
      const final = [...working.current];
      clear();
      commitRef.current?.(final);
    };
    const cancel = () => rollback();
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') rollback(); };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', cancel);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', cancel);
      document.removeEventListener('keydown', key);
    };
  }, [draggingId, itemAttr, clear, rollback]);

  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);

  const onPointerDown = useCallback((id: T, event: ReactPointerEvent<HTMLElement>) => {
    // 只响应主键（鼠标左键 / 触屏第一根手指）。
    if (event.button !== 0) return;
    const from = working.current.indexOf(id);
    if (from < 0) return;
    event.preventDefault();
    session.current = { id, pointerId: event.pointerId };
    origin.current = [...working.current];
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      draggingRef.current = id;
      setDragging(id);
    }, HOLD_MS);
  }, []);

  const handleProps = useCallback((id: T) => ({
    'data-sortable-handle': '1',
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => onPointerDown(id, event),
  }), [onPointerDown]);

  const itemProps = useCallback((id: T) => ({
    [itemAttr]: id,
    'data-sortable-active': draggingId === id ? '1' : undefined,
    'data-sortable-over': overId === id ? '1' : undefined,
  }), [itemAttr, draggingId, overId]);

  return { draggingId, overId, handleProps, itemProps };
}
