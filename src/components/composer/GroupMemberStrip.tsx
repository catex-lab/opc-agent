import { useEffect, useRef, useState } from 'react';
import { MoreHorizontal, Search, X } from 'lucide-react';
import { AVAILABILITY_META, type RegisteredAgent } from '../../types';
import { StatusDot } from '../StatusDot';
import { AgentAvatar } from '../AgentAvatar';

/**
 * 群聊成员单行横排头像（输入框上方）。
 *
 * 替代原先 `flex-wrap` 的「@ 成员」chip 行：成员一多会折成多行、把消息区挤矮。
 * 现在永远是一行 40px：左侧「@ 成员」提示、中间 28px 头像铺满并横向滚动、
 * 右侧固定三点图标展开完整成员清单（搜索 + 全名 + 状态 + @ 开关）。
 *
 * 右缘与 `[data-composer-card]` 同源：两者都在 `.tc-chat-column` 内、宽度 100%，
 * 因此不会越过输入框右侧边沿。
 *
 * 保留既有契约：头像按钮带 `data-mention-name` / `data-mention-presence` /
 * `aria-pressed` 与 `StatusDot`（绿实心=在线、灰空心=其余），点击切换 @提及。
 */
interface GroupMemberStripProps {
  members: RegisteredAgent[];
  isUsed: (member: RegisteredAgent) => boolean;
  presenceOf: (member: RegisteredAgent) => { online: boolean; label: string };
  onToggle: (member: RegisteredAgent) => void;
  caption: string;
  expandLabel: string;
  collapseLabel: string;
  searchPlaceholder: string;
  noMatchLabel: string;
}

const AVATAR_SIZE = 28;
const DOT_SIZE = 6;

export function GroupMemberStrip({
  members,
  isUsed,
  presenceOf,
  onToggle,
  caption,
  expandLabel,
  collapseLabel,
  searchPlaceholder,
  noMatchLabel,
}: GroupMemberStripProps) {
  const [open, setOpen] = useState(false);
  const [keyword, setKeyword] = useState('');
  const viewportRef = useRef<HTMLDivElement>(null);
  const suppressClickRef = useRef(false);
  const dragRef = useRef<{ x: number; left: number } | null>(null);

  // 悬浮时把纵向滚轮映射为横向滑动；非 passive 才能阻止页面跟着滚。
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      const el = viewportRef.current;
      if (!drag || !el) return;
      if (Math.abs(e.clientX - drag.x) > 4) suppressClickRef.current = true;
      el.scrollLeft = drag.left - (e.clientX - drag.x);
    };
    const onUp = () => { dragRef.current = null; };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, []);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = viewportRef.current;
    if (!el || e.button !== 0) return;
    suppressClickRef.current = false;
    dragRef.current = { x: e.clientX, left: el.scrollLeft };
  };

  const onViewportClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    suppressClickRef.current = false;
  };

  const filtered = members.filter(m =>
    !keyword.trim() || m.name.toLowerCase().includes(keyword.trim().toLowerCase())
  );

  const avatarButton = (m: RegisteredAgent, keyPrefix: string) => {
    const used = isUsed(m);
    const { online, label } = presenceOf(m);
    return (
      <button
        key={`${keyPrefix}-${m.id}`}
        type="button"
        onClick={() => onToggle(m)}
        aria-pressed={used}
        data-mention-name={m.name}
        data-mention-presence={online ? 'online' : 'offline'}
        data-group-member-avatar={m.id}
        title={`${used ? '取消 @' : '@'}${m.name} · ${label}`}
        className="opc-member-strip-avatar"
        style={{ backgroundColor: used ? 'var(--td-brand-color-light)' : undefined }}
      >
        <AgentAvatar
          id={m.id}
          name={m.name}
          icon={m.icon}
          src={m.logoUrl}
          color={m.color}
          size={AVATAR_SIZE}
          showStatus={false}
        />
        <StatusDot
          color={online ? AVAILABILITY_META.ready.dot : 'var(--tc-status-muted)'}
          shape={online ? 'solid' : 'hollow'}
          size={DOT_SIZE}
          statusLabel={label}
          className="opc-member-strip-dot"
        />
      </button>
    );
  };

  return (
    <div className="opc-member-strip" data-group-member-strip>
      <span className="opc-member-strip-caption">{caption}</span>
      <div
        ref={viewportRef}
        className="opc-member-strip-viewport"
        data-group-member-viewport
        onPointerDown={onPointerDown}
        onClickCapture={onViewportClick}
      >
        {members.map(m => avatarButton(m, 'strip'))}
      </div>
      <button
        type="button"
        className="opc-member-strip-more"
        data-group-member-expand
        aria-label={open ? collapseLabel : expandLabel}
        aria-expanded={open}
        title={open ? collapseLabel : expandLabel}
        onClick={() => setOpen(v => !v)}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      {open && (
        <div className="opc-member-strip-popover tc-pop-in" data-group-member-popover>
          <div className="opc-member-strip-pop-head">
            <span>{caption}</span>
            <span className="opc-member-strip-pop-count">{members.length}</span>
            <button
              type="button"
              className="opc-member-strip-pop-close"
              onClick={() => setOpen(false)}
            >
              <X size={13} aria-hidden="true" />
              {collapseLabel}
            </button>
          </div>
          <div className="opc-member-strip-pop-search">
            <Search size={12} aria-hidden="true" />
            <input
              autoFocus
              value={keyword}
              onChange={e => setKeyword(e.target.value)}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              data-group-member-search
            />
          </div>
          <div className="opc-member-strip-pop-list">
            {filtered.length === 0 ? (
              <div className="opc-member-strip-pop-empty">{noMatchLabel}</div>
            ) : (
              filtered.map(m => {
                const used = isUsed(m);
                const { online, label } = presenceOf(m);
                return (
                  <button
                    key={`chip-${m.id}`}
                    type="button"
                    onClick={() => onToggle(m)}
                    aria-pressed={used}
                    data-group-member-chip={m.id}
                    title={`${used ? '取消 @' : '@'}${m.name} · ${label}`}
                    className="opc-member-strip-chip"
                    style={{
                      backgroundColor: used ? 'var(--td-brand-color-light)' : 'var(--td-bg-color-secondarycontainer)',
                      color: used ? 'var(--td-brand-color)' : 'var(--td-text-color-secondary)',
                    }}
                  >
                    <StatusDot
                      color={online ? AVAILABILITY_META.ready.dot : 'var(--tc-status-muted)'}
                      shape={online ? 'solid' : 'hollow'}
                      size={6}
                      statusLabel={label}
                    />
                    {m.name}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
