/**
 * 原生输入区：light DOM 里的一个真 <textarea>。
 *
 * 这里没有 shadow root、没有镜像文字、没有 100ms 轮询注入样式表 ——
 * 那些都是 TDesign<ChatSender> 两层 shadow 时代的补丁（见 PLAN-COMPOSER-REFACTOR §1）。
 * 现在字号 / 行高 / 聚焦反馈全部直接走 index.css 的令牌。
 *
 * URL 高亮只画「下划线 + 淡底」装饰，文字本身仍是 textarea 的原生文字：
 * 装饰层几何对不齐时最坏是下划线歪一点，不会像旧版那样把字整个弄丢。
 *
 * Phase 3：`@成员` / `/` 补全浮层不抢焦点，键盘仍由本组件这一处 onKeyDown 统管。
 */
import {
  useCallback,
  type ChangeEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
  type UIEvent,
} from 'react';
import { isLongPaste } from './composerModel';
import { ComposerCompletions, type CompletionItem } from './ComposerCompletions';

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
  /** 剪贴板里的文件（图片与非图片都由父层决定怎么落盘） */
  onPasteFiles: (files: File[]) => void;
  /** 超长纯文本粘贴 → 折叠成片段卡，不塞进正文 */
  onPasteSnippet: (text: string) => void;
  onOpenEditMenu: (info: ComposerEditMenuInfo) => void;
  urlHint: string;
  /** Phase 3：光标处 @ 成员候选 */
  mentionMembers?: Array<{ id: string; name: string }>;
  /** Phase 3：/ 命令执行（命令文本由本组件从正文里摘掉） */
  onCommand?: (command: string) => void;
}

/** http(s):// 与裸 www. 两类；遇到空白/引号收尾 */
const URL_RE = /https?:\/\/[^\s<>"]+|(?:^|[\s(])www\.[^\s<>"]+/gi;

/**
 * Phase 3 命令清单：只列真有动作的四条。
 * `/compact` 没有后端上下文压缩实现，列出来就是假控件 —— 不列。
 */
const COMMANDS: CompletionItem[] = [
  { id: 'plan', label: '/plan', hint: '打开计划面板' },
  { id: 'workflow', label: '/workflow', hint: '打开工作流面板' },
  { id: 'clear', label: '/clear', hint: '清空输入框' },
  { id: 'model', label: '/model', hint: '打开模型选择' },
];

/** 找光标（selectionStart）所在或紧邻其右的 URL；没有返回 null */
export function findUrlAt(value: string, index: number): string | null {
  URL_RE.lastIndex = 0;
  for (const m of value.matchAll(URL_RE)) {
    const start = m.index ?? 0;
    // 裸 www. 的分支把前导空白也吞进了匹配；交给浏览器打开前必须剥掉
    if (index >= start && index <= start + m[0].length) return m[0].trim();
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

interface CompletionState {
  kind: 'mention' | 'command';
  query: string;
  /** `@` / `/` 在正文里的下标 */
  start: number;
  caret: number;
  rect: { left: number; bottom: number };
}

/** 只认光标紧左侧的模式，不在正文中段乱弹浮层 */
function detectCompletion(text: string, caret: number): Omit<CompletionState, 'rect'> | null {
  const before = text.slice(0, caret);
  const cmd = before.match(/(?:^|\n)\/([a-z-]*)$/i);
  if (cmd) {
    const query = cmd[1];
    return { kind: 'command', query, start: caret - query.length - 1, caret };
  }
  const men = before.match(/@([^\s@/]*)$/);
  if (men) {
    const query = men[1];
    return { kind: 'mention', query, start: caret - query.length - 1, caret };
  }
  return null;
}

export function ComposerTextarea({
  value,
  placeholder,
  disabled,
  onChange,
  onKeyDown,
  onPasteFiles,
  onPasteSnippet,
  onOpenEditMenu,
  urlHint,
  mentionMembers,
  onCommand,
}: ComposerTextareaProps) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const [completion, setCompletion] = useState<CompletionState | null>(null);
  const [completionCursor, setCompletionCursor] = useState(0);

  /** 自适应高度：minRows=1，上限 min(32vh, 260px)（替换原 autosize.maxRows=6）。
   *  最小高度取当前档位的 computed line-height，不再写死 22px —— D 方案下行高
   *  会随卡片宽度在 22–25px 之间切换，写死会让窄档多出一截空白。 */
  const resize = useCallback(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    const lineHeight = parseFloat(window.getComputedStyle(ta).lineHeight);
    const minHeight = Number.isFinite(lineHeight) ? lineHeight : 22;
    const max = Math.min(window.innerHeight * 0.32, 260);
    ta.style.height = `${Math.min(Math.max(ta.scrollHeight, minHeight), max)}px`;
  }, []);

  useLayoutEffect(resize, [resize, value]);
  useEffect(() => {
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [resize]);
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || typeof ResizeObserver === 'undefined') return;
    let lastWidth = wrap.getBoundingClientRect().width;
    // 只认宽度变化：高度变化是自增高自己造成的，认了会自激。
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width ?? lastWidth;
      if (Math.abs(width - lastWidth) < 0.5) return;
      lastWidth = width;
      resize();
    });
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [resize]);

  const completionItems = useMemo(() => {
    if (!completion) return [];
    const q = completion.query.toLowerCase();
    if (completion.kind === 'command') return COMMANDS.filter(c => c.id.startsWith(q));
    return (mentionMembers ?? [])
      .filter(m => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q))
      .map(m => ({ id: m.id, label: `@${m.name}`, hint: m.id }));
  }, [completion, mentionMembers]);

  const handleChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const next = e.target.value;
    onChange(next);
    const caret = e.target.selectionStart ?? next.length;
    const detected = detectCompletion(next, caret);
    if (!detected || disabled) {
      setCompletion(null);
      return;
    }
    const ta = taRef.current;
    if (!ta) return;
    const r = ta.getBoundingClientRect();
    // 浮层底边落在输入框上沿再往上 6px
    setCompletion({ ...detected, rect: { left: r.left, bottom: r.top - 6 } });
    setCompletionCursor(0);
  };

  const pickCompletion = (item: CompletionItem) => {
    if (!completion) return;
    const before = value.slice(0, completion.start);
    const after = value.slice(completion.caret);
    if (completion.kind === 'mention') {
      const inserted = `${item.label} `;
      onChange(`${before}${inserted}${after}`);
      const pos = before.length + inserted.length;
      requestAnimationFrame(() => {
        taRef.current?.focus();
        taRef.current?.setSelectionRange(pos, pos);
      });
    } else {
      // 命令文本不在正文里留痕：执行完就把它摘掉
      onChange(`${before}${after}`);
      requestAnimationFrame(() => {
        taRef.current?.focus();
        taRef.current?.setSelectionRange(before.length, before.length);
      });
      onCommand?.(item.id);
    }
    setCompletion(null);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!completion || completionItems.length === 0) {
      onKeyDown(e);
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setCompletionCursor(c => (c + step + completionItems.length) % completionItems.length);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      setCompletion(null);
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      pickCompletion(completionItems[completionCursor]);
      return;
    }
    onKeyDown(e);
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData?.items ?? [])) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (files.length > 0) {
      e.preventDefault();
      onPasteFiles(files);
      return;
    }
    // 纯文字：短文本保持浏览器默认行为；长日志/长代码折叠成片段卡
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (text && isLongPaste(text)) {
      e.preventDefault();
      onPasteSnippet(text);
    }
  };

  /**
   * Ctrl/Cmd + 单击：直接打开光标下的 URL。
   *
   * 用 textarea.selectionStart 而不是镜像层几何 —— 浏览器点击后已经把 caret
   * 放到真实字符位置，findUrlAt 拿它去匹配最可靠；镜像层只负责画装饰。
   * 桌面端走 bridge.externalOpen（协议白名单在主进程再做一遍），
   * 浏览器开发态退回 window.open。
   */
  const handleClick = (e: MouseEvent<HTMLTextAreaElement>) => {
    if (!e.ctrlKey && !e.metaKey) return;
    const ta = e.currentTarget;
    const url = findUrlAt(ta.value, ta.selectionStart ?? 0);
    if (!url) return;
    e.preventDefault();
    const bridge = (
      window as unknown as { opc?: { externalOpen?: (url: string) => Promise<boolean> } }
    ).opc;
    if (bridge?.externalOpen) void bridge.externalOpen(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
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
    <>
      <div ref={wrapRef} className="opc-composer-textarea-wrap">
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
          title={urlHint}
          aria-autocomplete={completion ? 'list' : undefined}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onClick={handleClick}
          onPaste={handlePaste}
          onContextMenu={handleContextMenu}
          onScroll={syncScroll}
        />
      </div>
      {completion && (
        <ComposerCompletions
          kind={completion.kind}
          items={completionItems}
          cursor={completionCursor}
          rect={completion.rect}
          onPick={pickCompletion}
        />
      )}
    </>
  );
}
