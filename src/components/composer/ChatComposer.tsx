/**
 * 自研输入区顶层容器（Phase 1）。
 *
 * 对外 Props 与原 ChatInput 完全一致，聊天页只换 import 不改调用。
 * 底层不再有 <ChatSender> / <t-chat-sender> / 两层 shadow DOM：
 * textarea、工具栏、右键菜单都在 light DOM 里，历史补丁全部移除。
 * Phase 2/3 的新能力（附件预览、引用卡、队列、补全）挂在同一底座上。
 */
import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { ImageViewer } from 'tdesign-react';
import { ListOrdered, X } from 'lucide-react';
import {
  AVAILABILITY_META,
  type AgentModelSource,
  type CliConfiguredModel,
  type Model,
  type PermissionMode,
  type RegisteredAgent,
} from '../../types';
import { PermissionGapNotice } from '../PermissionGapNotice';
import { useTranslation } from '../../i18n';
import { GroupMemberStrip } from './GroupMemberStrip';
import { ComposerTextarea, type ComposerEditMenuInfo } from './ComposerTextarea';
import { ComposerContextMenu } from './ComposerContextMenu';
import { ComposerFooter, type ComposerFooterHandle } from './ComposerFooter';
import { ComposerAttachments } from './ComposerAttachments';
import { ComposerQuoteBar } from './ComposerQuoteBar';
import { ComposerSnippets } from './ComposerSnippets';
import {
  MAX_ATTACHMENTS,
  PREVIEW_TEXT_BYTES,
  attachmentRefsOf,
  buildMessage,
  filePathOf,
  isTextLikeName,
  kindOf,
  snippetName,
  type Attachment,
  type ComposerAttachmentRef,
  type ComposerQuote,
} from './composerModel';
import { uploadAttachmentImages } from '../../lib/uploadAttachments';
import { useComposerShortcuts } from './useComposerShortcuts';

export interface ChatComposerProps {
  agentId?: string;
  inputValue: string;
  selectedModel: string;
  models: Model[];
  /** 模型清单来源与可切换性（A151）：selectable:false 时是只读清单 */
  modelSource?: AgentModelSource;
  configuredModels?: CliConfiguredModel[];
  onSelectUnverified?: (modelId: string) => Promise<{ ok: boolean; message?: string }>;
  isLoading: boolean;
  permissionMode: PermissionMode;
  /**
   * B3：第二个参数是结构化附件。路径仍然写在 message 正文里（老链路照旧），
   * 这份清单只给「声明了 image 能力」的端口用来内联原生图片块。
   */
  onSend: (
    message: string,
    attachments?: ComposerAttachmentRef[],
    quotes?: ComposerQuote[]
  ) => void;
  onStop: () => void;
  onChange: (value: string) => void;
  onModelChange: (modelId: string) => void;
  onPermissionModeChange: (mode: PermissionMode) => void;
  reasoningEffort?: string;
  onReasoningEffortChange?: (value: string) => void;
  mentionMembers?: RegisteredAgent[];
  mentionHint?: string;
  permissionGap?: string | null;
  imageMode?: boolean;
  imageSize?: string;
  imageModel?: string;
  onImageSizeChange?: (size: string) => void;
  onImageModelChange?: (model: string) => void;
  onAddModel?: () => void;
  /** Phase 2：消息选区引用卡（来源 + 原文），发送时拼进正文 */
  /** 2026-12-31 多次引用：引用列表与逐条操作（activeIndex 由父层维护，高亮是单例） */
  quotes?: ComposerQuote[];
  activeQuoteIndex?: number | null;
  onQuoteClear?: () => void;
  onQuoteRemove?: (index: number) => void;
  /** 点击某颗引文定位原文（active=false 表示取消定位） */
  onQuoteLocate?: (index: number, active: boolean) => void;
  /** Phase 3：Enter / Ctrl(Cmd)+Enter 发送；缺键 = Enter */
  sendShortcut?: 'enter' | 'mod-enter';
  /** Phase 3：当前会话最近的 user 指令，空输入框按 ↑ 回填最近一条 */
  historyCommands?: string[];
  /** Phase 3：/ 命令执行（plan / workflow / clear / model） */
  onCommand?: (command: string) => void;
  /** Phase 3：本轮运行中排队待发的消息（旧 → 新） */
  queued?: string[];
  /** Phase 3：运行中按发送 / 回车 → 入队，不打断当前这一轮 */
  onQueue?: (message: string) => void;
  onQueueRemove?: (index: number) => void;
  /** M3：运行态「立即发送」= 纠偏当前这一轮（与「停止」是两颗不同的按钮） */
  onSteerSend?: () => void;
  /** Phase 3：停止当前一轮并立刻发出队首（Steer） */
  onSteer?: () => void;
}

/** 名字和 id 都认 —— 后端 extractMentioned 也是两者都认 */
const mentionRe = (member: { id: string; name: string }, flags = 'i') => {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alts = member.id === member.name ? [member.name] : [member.name, member.id];
  return new RegExp(`@\\s*(?:${alts.map(esc).join('|')})(?![\\w-])`, flags);
};

export function ChatComposer({
  agentId,
  inputValue,
  selectedModel,
  models,
  modelSource,
  configuredModels,
  onSelectUnverified,
  isLoading,
  permissionMode,
  onSend,
  onStop,
  onChange,
  onModelChange,
  onPermissionModeChange,
  reasoningEffort,
  onReasoningEffortChange,
  mentionMembers,
  mentionHint,
  permissionGap,
  imageMode = false,
  imageSize,
  imageModel,
  onImageSizeChange,
  onImageModelChange,
  onAddModel,
  quotes = [],
  activeQuoteIndex,
  onQuoteClear,
  onQuoteRemove,
  onQuoteLocate,
  sendShortcut,
  historyCommands,
  onCommand,
  queued,
  onQueue,
  onQueueRemove,
  onSteer,
  onSteerSend,
}: ChatComposerProps) {
  const { t } = useTranslation();
  const isGroup = !!mentionMembers;

  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [previewing, setPreviewing] = useState<string | null>(null);
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const [editMenu, setEditMenu] = useState<ComposerEditMenuInfo | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  const snippetSeq = useRef(0);
  /** 图片上传在途时的发送互斥：避免连按回车把同一批附件传两遍、发两条 */
  const sendingRef = useRef(false);
  const footerRef = useRef<ComposerFooterHandle>(null);

  /** 超限只提示一次，不静默截断 —— 静默截断是 Phase 1 之前的旧病 */
  const noteLimit = useCallback(() => {
    // mergeAttachments 在 setAttachments 的 updater 里跑（渲染阶段），
    // 直接 setState 会撞 React 的「render 中更新」告警；挪到微任务里安全。
    queueMicrotask(() => setPasteNote(t('chat.input.attachLimit', { max: MAX_ATTACHMENTS })));
  }, [t]);

  const mergeAttachments = useCallback(
    (prev: Attachment[], picked: Attachment[]) => {
      const seen = new Set(prev.map(a => a.path));
      const merged = [...prev];
      let dropped = false;
      for (const a of picked) {
        if (seen.has(a.path)) continue;
        if (merged.length >= MAX_ATTACHMENTS) {
          dropped = true;
          break;
        }
        seen.add(a.path);
        merged.push(a);
      }
      if (dropped) noteLimit();
      return merged;
    },
    [noteLimit]
  );

  const revokePreview = useCallback((a?: Attachment) => {
    if (a?.previewUrl) {
      try {
        URL.revokeObjectURL(a.previewUrl);
      } catch {
        /* 已撤销 */
      }
    }
  }, []);
  const attachmentsRef = useRef<Attachment[]>([]);
  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);
  useEffect(
    () => () => {
      for (const a of attachmentsRef.current) revokePreview(a);
    },
    [revokePreview]
  );

  useEffect(() => {
    if (!pasteNote) return;
    const timer = window.setTimeout(() => setPasteNote(null), 4000);
    return () => window.clearTimeout(timer);
  }, [pasteNote]);

  const addAttachments = useCallback(
    (files: ArrayLike<File> | File[] | null, fromDir = false) => {
      if (!files || files.length === 0) return;
      const picked: Attachment[] = [];
      if (fromDir) {
        const first = files[0] as File & { webkitRelativePath?: string };
        const full = filePathOf(first);
        const rel = first.webkitRelativePath || '';
        const relDepth = rel ? rel.split('/').length : 1;
        const sep = full.includes('\\') ? '\\' : '/';
        const parts = full.split(/[\\/]/);
        const folderPath =
          parts.length > relDepth ? parts.slice(0, parts.length - relDepth).join(sep) : full;
        const name = rel ? rel.split('/')[0] : parts[parts.length - 1] || t('chat.input.folder');
        let total = 0;
        for (let i = 0; i < files.length; i++) total += files[i].size;
        picked.push({ path: folderPath, name, size: total, kind: 'folder' });
      } else {
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const kind = kindOf(file);
          const path = filePathOf(file);
          picked.push({
            path,
            name: file.name,
            size: file.size,
            kind,
            previewUrl: kind === 'image' ? URL.createObjectURL(file) : undefined,
            // 图片发送前要上传字节换内容寻址文件名（气泡缩略图刷新后还在）
            sourceFile: kind === 'image' ? file : undefined,
          });
          // 文本/代码类读一段进内存供预览；读不到就保持「用系统程序打开」降级，
          // 不拿一个空壳弹窗假装预览成功。
          if (kind === 'file' && isTextLikeName(file.name)) {
            void file
              .slice(0, PREVIEW_TEXT_BYTES)
              .text()
              .then(content => {
                setAttachments(prev =>
                  prev.map(x =>
                    x.path === path
                      ? {
                          ...x,
                          textPreview: content,
                          textTruncated: file.size > PREVIEW_TEXT_BYTES,
                        }
                      : x
                  )
                );
              })
              .catch(() => undefined);
          }
        }
      }
      setAttachments(prev => mergeAttachments(prev, picked));
    },
    [mergeAttachments, t]
  );

  /** 剪贴板图片：先交给主进程落成临时文件，再当普通附件挂上 */
  const pasteImages = useCallback(
    async (files: File[]) => {
      const bridge = (
        window as unknown as {
          opc?: { savePastedImage?: (bytes: Uint8Array, ext: string) => Promise<string | null> };
        }
      ).opc;
      if (!bridge?.savePastedImage) {
        setPasteNote(t('chat.input.pasteUnsupported'));
        return;
      }
      const picked: Attachment[] = [];
      for (const file of files) {
        if (picked.length >= MAX_ATTACHMENTS) break;
        const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
        let path: string | null = null;
        try {
          path = await bridge.savePastedImage(new Uint8Array(await file.arrayBuffer()), ext);
        } catch {
          path = null;
        }
        if (!path) {
          setPasteNote(t('chat.input.pasteSaveFailed'));
          continue;
        }
        picked.push({
          path,
          name: file.name && file.name !== 'image.png' ? file.name : t('chat.input.pastedImageName', { ext }),
          size: file.size,
          kind: 'image',
          previewUrl: URL.createObjectURL(file),
          sourceFile: file,
        });
      }
      if (picked.length === 0) return;
      setAttachments(prev => mergeAttachments(prev, picked));
    },
    [mergeAttachments, t]
  );

  /** 剪贴板文件：图片先落盘，其他文件直接当附件挂上（路径取自 bridge） */
  const pasteFiles = useCallback(
    (files: File[]) => {
      const images = files.filter(f => f.type.startsWith('image/'));
      const others = files.filter(f => !f.type.startsWith('image/'));
      if (images.length) void pasteImages(images);
      if (others.length) addAttachments(others);
    },
    [addAttachments, pasteImages]
  );

  /** 超长纯文本：折叠成片段卡，不撑满输入框 */
  const addSnippet = useCallback(
    (text: string) => {
      snippetSeq.current += 1;
      const name = snippetName(text, snippetSeq.current);
      const a: Attachment = {
        path: `snippet:${Date.now()}:${snippetSeq.current}`,
        name,
        size: text.length,
        kind: 'snippet',
        text,
      };
      setAttachments(prev => mergeAttachments(prev, [a]));
    },
    [mergeAttachments]
  );

  /** 展开片段回正文：回填全文 + 聚焦，并摘掉卡片，避免发送时重复 */
  const expandSnippet = useCallback(
    (a: Attachment) => {
      if (!a.text) return;
      const base = inputValue.replace(/\s+$/, '');
      onChange(base ? `${base}\n\n${a.text}` : a.text);
      setAttachments(prev => prev.filter(x => x.path !== a.path));
      requestAnimationFrame(() => {
        document.querySelector<HTMLTextAreaElement>('[data-composer-input]')?.focus();
      });
    },
    [inputValue, onChange]
  );

  /** 工作区文件树拖进来的路径（不读盘，只把路径交给 Agent） */
  const addPaths = useCallback(
    (raw: string, kind: 'file' | 'folder') => {
      const picked: Attachment[] = raw
        .split('\n')
        .map(s => s.trim())
        .filter(Boolean)
        .map(path => ({
          path,
          name: path.split(/[\\/]/).pop() || path,
          size: 0,
          kind,
        }));
      setAttachments(prev => mergeAttachments(prev, picked));
    },
    [mergeAttachments]
  );

  const droppable = (dt: DataTransfer | null) =>
    !!dt && (Array.from(dt.types).includes('Files') || dt.types.includes('application/x-opc-workspace-path'));

  const onDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!droppable(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragOver(true);
  };
  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!droppable(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragOver(false);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!droppable(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragOver(false);
    const raw = e.dataTransfer.getData('application/x-opc-workspace-path');
    if (raw) {
      const kind = e.dataTransfer.getData('application/x-opc-workspace-kind') === 'folder' ? 'folder' : 'file';
      addPaths(raw, kind);
      return;
    }
    if (e.dataTransfer.files.length) addAttachments(e.dataTransfer.files);
  };

  const canPickModel = models.length > 0 && (modelSource?.selectable ?? true);
  const modelRequired = !isGroup && !imageMode && canPickModel;
  const disabled = modelRequired && !selectedModel;

  const handleSend = useCallback(() => {
    // 上一批图片还在上传时忽略重复触发（上传本地很快，不需要禁用按钮）
    if (sendingRef.current) return;
    const text = inputValue.trim();
    if ((!text && attachments.length === 0) || disabled) return;
    // 真引用（多次引用 2026-12-31）：正文保持干净，quotes 数组单独作为结构化字段
    // 随请求发送，由服务端落库到 messages.quotes，只在构造模型输入时拼 [引用] 框架。
    const message = buildMessage(text, attachments);
    // 发出去就清场：附件与引用卡都是「这一条消息的」，留到下一轮会重复拼进正文
    const clear = () => {
      setAttachments(prev => {
        for (const a of prev) revokePreview(a);
        return [];
      });
      onQuoteClear?.();
    };
    // 运行中不打断当前这一轮，也不静默丢弃 —— 进队列等本轮结束
    if (isLoading) {
      if (!onQueue) return;
      // 正文得自己清：正常发送那条链由 useChat 收尾，排队不经过它，
      // 不清就会「已排队但字还在框里」，用户再按一次回车就排了两条。
      onChange('');
      // 队列只存文本，没有结构化 quotes 通道：带引用时沿用旧的 `[引用]` 文本拼装，
      // 避免静默丢掉用户的引用（正常发送走结构化字段）。
      onQueue(quotes.length ? buildMessage(text, attachments, quotes) : message);
      clear();
      return;
    }
    const refsBase = attachmentRefsOf(attachments);
    // 没有要上传的图片 → 走同步路径，与旧行为逐字一致（不引入异步延迟）
    const hasImageToUpload = attachments.some(a => a.kind === 'image' && a.sourceFile);
    if (!hasImageToUpload) {
      onSend(message, refsBase, quotes);
      clear();
      return;
    }
    // 2026-12-31：先把图片字节传进内容寻址图片库，再把 `file` 带进结构化清单；
    // 上传失败只降级为无缩略图（不带 file），不阻断发送。
    sendingRef.current = true;
    void (async () => {
      try {
        const uploaded = await uploadAttachmentImages(attachments);
        const refs: ComposerAttachmentRef[] = refsBase.map(r => {
          const file = uploaded.get(r.path);
          return file ? { ...r, file } : r;
        });
        onSend(message, refs, quotes);
        clear();
      } finally {
        sendingRef.current = false;
      }
    })();
  }, [attachments, disabled, inputValue, isLoading, onChange, onQueue, onQuoteClear, onSend, quotes, revokePreview]);

  const recall = useCallback(
    (text: string) => {
      onChange(text);
      requestAnimationFrame(() => {
        const ta = document.querySelector<HTMLTextAreaElement>('[data-composer-input]');
        ta?.focus();
        ta?.setSelectionRange(ta.value.length, ta.value.length);
      });
    },
    [onChange]
  );

  /**
   * `/` 命令分发：`model` 与 `clear` 属于输入区自己的状态，就地处理；
   * 其余（plan / workflow）交给上层开面板 —— 输入区不该知道面板怎么开。
   */
  const handleCommand = useCallback(
    (command: string) => {
      if (command === 'model') {
        footerRef.current?.openModelPopup();
        return;
      }
      if (command === 'clear') {
        onChange('');
        setAttachments(prev => {
          for (const a of prev) revokePreview(a);
          return [];
        });
        onQuoteClear?.();
        return;
      }
      onCommand?.(command);
    },
    [onChange, onCommand, onQuoteClear, revokePreview]
  );

  const onKeyDown = useComposerShortcuts({
    disabled,
    isLoading,
    sendShortcut,
    historyCommands,
    onSend: handleSend,
    onStop,
    onRecall: recall,
  });

  const toggleMention = useCallback(
    (member: { id: string; name: string }) => {
      if (mentionRe(member).test(inputValue)) {
        onChange(
          inputValue
            .replace(mentionRe(member, 'gi'), ' ')
            .replace(/[ \t]{2,}/g, ' ')
            .trim()
        );
        return;
      }
      const at = `@${member.name} `;
      const base = inputValue.length && !inputValue.endsWith(' ') ? `${inputValue} ` : inputValue;
      onChange(`${base}${at}`);
    },
    [inputValue, onChange]
  );

  return (
    <div
      data-chat-composer
      data-drag-over={dragOver ? 'true' : undefined}
      className="tcv2-inputwrap relative px-4 pb-3 pt-2"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragOver && (
        <div data-composer-drop-overlay className="opc-composer-drop-overlay" aria-hidden="true">
          {t('chat.input.dropHint')}
        </div>
      )}
      <div className="tc-chat-column">
        {isGroup && (
          <div className="mb-2">
            <GroupMemberStrip
              members={mentionMembers!}
              isUsed={m => mentionRe(m).test(inputValue)}
              presenceOf={m => {
                const availability = m.status?.availability;
                return {
                  online: availability === 'ready',
                  label: availability
                    ? AVAILABILITY_META[availability].label
                    : AVAILABILITY_META.unknown.label,
                };
              }}
              onToggle={toggleMention}
              caption={t('chat.input.mentionMembers')}
              expandLabel={t('chat.input.memberStripExpand')}
              collapseLabel={t('chat.input.memberStripCollapse')}
              searchPlaceholder={t('chat.input.memberStripSearch')}
              noMatchLabel={t('chat.input.memberStripNoMatch')}
            />
          </div>
        )}

        {!imageMode && (
          <PermissionGapNotice message={permissionGap} testId="live-permission-gap" />
        )}

        {isGroup && mentionHint && (
          <div
            className="mb-2 rounded-lg px-2.5 py-1.5 text-caption"
            style={{
              backgroundColor: 'var(--td-bg-color-secondarycontainer)',
              color: 'var(--td-text-color-secondary)',
            }}
          >
            {mentionHint}
          </div>
        )}

        {pasteNote && (
          <div
            data-paste-note
            className="mb-2 rounded-lg px-2.5 py-1.5 text-caption"
            style={{
              backgroundColor: 'var(--td-bg-color-secondarycontainer)',
              color: 'var(--td-text-color-secondary)',
            }}
          >
            {pasteNote}
          </div>
        )}

        {queued && queued.length > 0 && (
          <div
            data-composer-queue
            className="mb-2 rounded-lg px-2.5 py-1.5"
            style={{ backgroundColor: 'var(--td-bg-color-secondarycontainer)' }}
          >
            <div
              className="flex items-center gap-1.5 text-caption"
              style={{ color: 'var(--td-text-color-secondary)' }}
            >
              <ListOrdered size={12} />
              <span data-queue-count>{t('chat.input.queueTitle', { n: queued.length })}</span>
              {isLoading && (
                <span style={{ color: 'var(--td-text-color-placeholder)' }}>
                  · {t('chat.input.queueHint')}
                </span>
              )}
              {onSteer && (
                <button
                  type="button"
                  data-queue-steer
                  onClick={onSteer}
                  className="ml-auto shrink-0 rounded px-1.5 py-0.5 transition-opacity hover:opacity-80"
                  style={{ color: 'var(--td-brand-color)' }}
                >
                  {isLoading ? t('chat.input.queueNow') : t('chat.input.send')}
                </button>
              )}
            </div>
            <ul className="mt-1 flex flex-col">
              {queued.map((item, i) => (
                <li
                  key={`${i}:${item.slice(0, 16)}`}
                  data-queue-item={i}
                  className="flex items-center gap-1.5 py-0.5 text-caption"
                  style={{ color: 'var(--td-text-color-secondary)' }}
                >
                  <span className="min-w-0 flex-1 truncate">{item}</span>
                  {onQueueRemove && (
                    <button
                      type="button"
                      data-queue-remove={i}
                      aria-label={t('chat.input.queueRemove')}
                      data-tip={t('chat.input.queueRemove')}
                      onClick={() => onQueueRemove(i)}
                      className="shrink-0 rounded p-0.5 transition-opacity hover:opacity-70"
                      style={{ color: 'var(--td-text-color-placeholder)' }}
                    >
                      <X size={12} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div data-composer-card className="opc-composer-card">
          {(quotes.length > 0 || attachments.some(a => a.kind === 'snippet')) && (
            <div className="opc-ctx" data-composer-context>
              {quotes.length > 0 && (
                <ComposerQuoteBar
                  quotes={quotes}
                  activeIndex={activeQuoteIndex ?? null}
                  onRemove={index => onQuoteRemove?.(index)}
                  onLocate={onQuoteLocate}
                />
              )}
              <ComposerSnippets
                snippets={attachments.filter(a => a.kind === 'snippet')}
                onRemove={path =>
                  setAttachments(prev => {
                    revokePreview(prev.find(a => a.path === path));
                    return prev.filter(a => a.path !== path);
                  })
                }
                onExpand={expandSnippet}
              />
            </div>
          )}

          <ComposerAttachments
            attachments={attachments}
            onRemove={path =>
              setAttachments(prev => {
                revokePreview(prev.find(a => a.path === path));
                return prev.filter(a => a.path !== path);
              })
            }
            onClear={() =>
              setAttachments(prev => {
                for (const a of prev) revokePreview(a);
                return [];
              })
            }
            onExpandSnippet={expandSnippet}
            onPreviewImage={url => setPreviewing(url ?? null)}
          />

          <ComposerTextarea
            value={inputValue}
            placeholder={
              imageMode
                ? t('chat.input.imagePlaceholder')
                : isLoading && onQueue
                  ? t('chat.input.queuePlaceholder')
                  : t('chat.input.placeholder')
            }
            disabled={disabled}
            onChange={onChange}
            onKeyDown={onKeyDown}
            onPasteFiles={pasteFiles}
            onPasteSnippet={addSnippet}
            onOpenEditMenu={setEditMenu}
            urlHint={t('chat.input.urlHint')}
            mentionMembers={mentionMembers}
            onCommand={handleCommand}
          />
          <ComposerFooter
            ref={footerRef}
            agentId={isGroup ? undefined : agentId}
            selectedModel={selectedModel}
            models={models}
            modelSource={modelSource}
            configuredModels={configuredModels}
            onSelectUnverified={onSelectUnverified}
            isGroup={isGroup}
            isLoading={isLoading}
            permissionMode={permissionMode}
            onPermissionModeChange={onPermissionModeChange}
            onModelChange={onModelChange}
            onSend={handleSend}
            onStop={onStop}
            onSteerSend={onSteerSend}
            canSend={!!inputValue.trim() || attachments.length > 0}
            reasoningEffort={reasoningEffort}
            onReasoningEffortChange={onReasoningEffortChange}
            imageMode={imageMode}
            imageSize={imageSize}
            imageModel={imageModel}
            onImageSizeChange={onImageSizeChange}
            onImageModelChange={onImageModelChange}
            onAddModel={onAddModel}
            attachmentsCount={attachments.length}
            onAddFiles={addAttachments}
          />
        </div>
      </div>

      {editMenu && (
        <ComposerContextMenu
          {...editMenu}
          onClose={() => setEditMenu(null)}
          onPasteImages={files => void pasteImages(files)}
        />
      )}

      <ImageViewer
        images={previewing ? [previewing] : []}
        visible={!!previewing}
        onClose={() => setPreviewing(null)}
      />
    </div>
  );
}
