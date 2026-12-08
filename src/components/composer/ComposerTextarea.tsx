/**
 * 原生输入区：light DOM 里的一个真 <textarea>。
 *
 * 这里没有 shadow root、没有镜像文字、没有 100ms 轮询注入样式表 ——
 * 那些都是 TDesign<ChatSender> 两层 shadow 时代的补丁（见 PLAN-COMPOSER-REFACTOR §1）。
 * 现在字号 / 行高 / 聚焦反馈全部直接走 index.css 的令牌。
 *
 * URL 高亮只画「下划线 + 淡底」装饰，文字本身仍是 textarea 的原生文字：
 * 装饰层几何对不齐时最坏是下划线歪一点，不会像旧版那样把字整个弄丢。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, type ClipboardEvent, type KeyboardEvent, type MouseEvent, type UIEvent } from 'react';

export interface ComposerEditMenuInfo {
  x: number;
  y: number;
  /** 右键时 textarea 里是否真有选区（决定剪切/复制/删除是否置灰） */
  hasSelection: boolean;
  /** 光标所在或紧邻其右的 URL */
  url: string | null;
}

interface ComposerTextareaProps {
  value: string;
  placeholder: string;
  disabled: boolean;
  onChange: (value: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPasteImages: (files: File[]) => void;
  onOpenEditMenu: (info: ComposerEditMenuInfo) => void;
}

/** http(s):// 与裸 www. 两类；遇到空白/引号收尾 */
const URL_RE = /https?:\/\/[^\s<>"]+|(?:^|[\s(])www\.[^\s<>"]+/gi;

/** 找光标（selectionStart）所在或紧邻其右的 URL；没有返回 null */
export function findUrlAt(value: string, index: number): string | null {
  URL_RE.lastIndex = 0;
  for (const m of value.matchAll(URL_RE)) {
    const start = m.index ?? 0;
    if (index >= start && index <= start + m[0].length) return m[0];
  }
  return null;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 镜像层只给 URL 画装饰，自己的文字全透明；textarea 的字始终可见 */
function renderMirror(value: string): string {
  URL_RE.lastIndex = 0;
  return escapeHtml(value).replace(URL_RE, m => `<span class="opc-url-wash">${m}</span>`);
}

export function ComposerTextarea({
  value,
  placeholder,
  disabled,
  onChange,
  onKeyDown,
  onPasteImages,
  onOpenEditMenu,
}: ComposerTextareaProps) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);

  /** 自适应高度：minRows=1，上限 min(32vh, 260px)（替换原 autosize.maxRows=6） */
  const resize = useCallback(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    const max = Math.min(window.innerHeight * 0.32, 260);
    ta.style.height = `${Math.min(Math.max(ta.scrollHeight, 22), max)}px`;
  }, []);

  useLayoutEffect(resize, [resize, value]);
  useEffect(() => {
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [resize]);

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData?.items ?? [])) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    // 纯文字粘贴保持浏览器默认行为；只拦真正带图片的那一次
    if (files.length === 0) return;
    e.preventDefault();
    onPasteImages(files);
  };

  const handleContextMenu = (e: MouseEvent<HTMLTextAreaElement>) => {
    if (disabled) return;
    e.preventDefault();
    const ta = e.currentTarget;
    const caret = ta.selectionStart ?? ta.value.length;
    onOpenEditMenu({
      x: e.clientX,
      y: e.clientY,
      hasSelection: ta.selectionStart !== ta.selectionEnd,
      url: findUrlAt(ta.value, caret),
    });
  };

  const syncScroll = (e: UIEvent<HTMLTextAreaElement>) => {
    if (mirrorRef.current) mirrorRef.current.scrollTop = e.currentTarget.scrollTop;
  };

  return (
    <div className="opc-composer-textarea-wrap">
      <div
        ref={mirrorRef}
        className="opc-composer-url-mirror"
        aria-hidden="true"
        dangerouslySetInnerHTML={{ __html: renderMirror(value) }}
      />
      <textarea
        ref={taRef}
        data-composer-input
        className="opc-composer-textarea"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        rows={1}
        spellCheck={false}
        onChange={e => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={handlePaste}
        onContextMenu={handleContextMenu}
        onScroll={syncScroll}
      />
    </div>
  );
}
