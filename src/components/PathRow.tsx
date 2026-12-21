/**
 * 一行路径：等宽路径 + 复制 + 打开所在目录（2026-12-21 设计走查 P1）。
 *
 * ## 为什么收成公共件
 *
 * 「展示一个本机路径」在数据与备份（备份目录）和扩展详情（来源路径）
 * 两处各写了一遍，能力不一致：前者是纯文本（不能复制、不能打开），
 * 后者只有打开按钮。统一到这里，两处都拿到同一套交互：
 *   · 路径用等宽字体、单行省略，悬停 `title` 看全文；
 *   · 复制走 `copyText()`（带 execCommand 兜底），成功后在按钮上换成
 *     勾号 1.5 秒；失败给 toast —— 静默失败会让人粘出上一次的旧值；
 *   · 「在文件夹中显示」只在真有原生桥时出现（浏览器开发态没有
 *     `window.opc`，摆一颗点了没反应的按钮就是假控件）。
 *
 * `leading` 给扩展来源那种「前面还有一枚 Agent 徽标」的场景用；
 * 根节点接受 `data-*` 透传，闸门可以继续按原锚点定位整行。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Copy, FolderOpen } from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { copyText } from '../clipboard';
import { hasNativeDialogs, revealInFolder } from '../workspace';

type DataAttrs = { [key: `data-${string}`]: string | undefined };

export interface PathRowProps extends DataAttrs {
  path: string;
  /** 路径前的可选前缀（例如 Agent 徽标） */
  leading?: ReactNode;
  /** 路径左侧的标签（例如「备份目录」） */
  label?: ReactNode;
  /** 额外的根节点类名（例如 `tc-about-row`） */
  className?: string;
  /** 是否显示复制按钮，默认显示 */
  copyable?: boolean;
  /** 是否显示「在文件夹中显示」按钮，默认显示（仍受原生桥可用性约束） */
  revealable?: boolean;
  /** 复制按钮上的 data 属性（闸门锚点） */
  copyData?: DataAttrs;
  /** 打开目录按钮上的 data 属性（闸门锚点） */
  revealData?: DataAttrs;
}

const ICON_BTN =
  'flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-[var(--tc-hover-chrome)]';

export function PathRow({
  path,
  leading,
  label,
  className,
  copyable = true,
  revealable = true,
  copyData,
  revealData,
  ...rest
}: PathRowProps) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current);
    },
    []
  );

  const onCopy = useCallback(async () => {
    const done = await copyText(path);
    if (!done) {
      MessagePlugin.warning('复制失败：剪贴板不可用');
      return;
    }
    setCopied(true);
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  }, [path]);

  const native = hasNativeDialogs();
  const rootClass = ['flex min-w-0 items-center gap-2', className].filter(Boolean).join(' ');

  return (
    <div className={rootClass} {...rest}>
      {label ? <span className="tc-about-row-label shrink-0">{label}</span> : null}
      {leading}
      <span
        className="min-w-0 flex-1 truncate font-mono text-caption"
        style={{ color: 'var(--td-text-color-secondary)' }}
        title={path}
      >
        {path}
      </span>
      {copyable ? (
        <button
          type="button"
          onClick={() => void onCopy()}
          title={copied ? '已复制路径' : '复制路径'}
          aria-label={copied ? '已复制路径' : '复制路径'}
          className={ICON_BTN}
          style={{ color: copied ? 'var(--tc-status-ok)' : 'var(--td-text-color-secondary)' }}
          {...(copyData ?? { 'data-path-copy': '' })}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
        </button>
      ) : null}
      {revealable && native ? (
        <button
          type="button"
          onClick={() => revealInFolder(path)}
          title="在文件夹中显示"
          aria-label="在文件夹中显示"
          className={ICON_BTN}
          style={{ color: 'var(--td-text-color-secondary)' }}
          {...(revealData ?? { 'data-path-reveal': '' })}
        >
          <FolderOpen size={12} />
        </button>
      ) : null}
    </div>
  );
}
