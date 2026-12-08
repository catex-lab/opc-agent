/**
 * 自研输入区顶层容器（Phase 1）。
 *
 * 对外 Props 与原 ChatInput 完全一致，聊天页只换 import 不改调用。
 * 底层不再有 <ChatSender> / <t-chat-sender> / 两层 shadow DOM：
 * textarea、工具栏、右键菜单都在 light DOM 里，历史补丁全部移除。
 * Phase 2/3 的新能力（附件预览、引用卡、队列、补全）挂在同一底座上。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ImageViewer } from 'tdesign-react';
import { FileText, FileVideo, FolderOpen, Image as ImageIcon, X } from 'lucide-react';
import {
  AVAILABILITY_META,
  type AgentModelSource,
  type CliConfiguredModel,
  type Model,
  type PermissionMode,
  type RegisteredAgent,
} from '../../types';
import { StatusDot } from '../StatusDot';
import { PermissionGapNotice } from '../PermissionGapNotice';
import { useTranslation } from '../../i18n';
import { ComposerTextarea, type ComposerEditMenuInfo } from './ComposerTextarea';
import { ComposerContextMenu } from './ComposerContextMenu';
import { ComposerFooter } from './ComposerFooter';
import { useComposerShortcuts } from './useComposerShortcuts';

export interface ChatComposerProps {
  inputValue: string;
  selectedModel: string;
  models: Model[];
  /** 模型清单来源与可切换性（A151）：selectable:false 时是只读清单 */
  modelSource?: AgentModelSource;
  configuredModels?: CliConfiguredModel[];
  onSelectUnverified?: (modelId: string) => Promise<{ ok: boolean; message?: string }>;
  isLoading: boolean;
  permissionMode: PermissionMode;
  onSend: (message: string) => void;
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
}

type AttachmentKind = 'image' | 'video' | 'file' | 'folder';

interface Attachment {
  /** 绝对路径（浏览器开发态退化为文件名）—— 同时用作去重键 */
  path: string;
  name: string;
  size: number;
  kind: AttachmentKind;
  /** 图片缩略 / 点击预览用的 blob URL，随附件移除/清空/发送撤销 */
  previewUrl?: string;
}

const MAX_ATTACHMENTS = 10;

function kindOf(file: File): AttachmentKind {
  const type = file.type || '';
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  return 'file';
}

function formatSize(bytes: number): string {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/** File → 磁盘绝对路径（拿不到就用文件名，绝不编造路径） */
function filePathOf(file: File): string {
  const bridge = (window as unknown as { opc?: { getFilePath?: (f: File) => string } }).opc;
  return bridge?.getFilePath?.(file) || file.name;
}

function iconOf(kind: AttachmentKind) {
  if (kind === 'image') return ImageIcon;
  if (kind === 'video') return FileVideo;
  if (kind === 'folder') return FolderOpen;
  return FileText;
}

/** 名字和 id 都认 —— 后端 extractMentioned 也是两者都认 */
const mentionRe = (member: { id: string; name: string }, flags = 'i') => {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alts = member.id === member.name ? [member.name] : [member.name, member.id];
  return new RegExp(`@\\s*(?:${alts.map(esc).join('|')})(?![\\w-])`, flags);
};

export function ChatComposer({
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
}: ChatComposerProps) {
  const { t } = useTranslation();
  const isGroup = !!mentionMembers;

  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [previewing, setPreviewing] = useState<string | null>(null);
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const [editMenu, setEditMenu] = useState<ComposerEditMenuInfo | null>(null);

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
    (files: FileList | null, fromDir = false) => {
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
          picked.push({
            path: filePathOf(file),
            name: file.name,
            size: file.size,
            kind,
            previewUrl: kind === 'image' ? URL.createObjectURL(file) : undefined,
          });
        }
      }
      setAttachments(prev => {
        const seen = new Set(prev.map(a => a.path));
        const merged = [...prev];
        for (const a of picked) {
          if (merged.length >= MAX_ATTACHMENTS) break;
          if (seen.has(a.path)) continue;
          seen.add(a.path);
          merged.push(a);
        }
        return merged;
      });
    },
    [t]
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
        });
      }
      if (picked.length === 0) return;
      setAttachments(prev => {
        const seen = new Set(prev.map(a => a.path));
        const merged = [...prev];
        for (const a of picked) {
          if (merged.length >= MAX_ATTACHMENTS) break;
          if (seen.has(a.path)) continue;
          seen.add(a.path);
          merged.push(a);
        }
        return merged;
      });
    },
    [t]
  );

  const withAttachments = useCallback(
    (text: string) => {
      if (attachments.length === 0) return text;
      const lines = attachments.map(a => `- ${a.path}`).join('\n');
      return `${text || '请查看以下附件'}\n\n[附件]\n${lines}`;
    },
    [attachments]
  );

  const canPickModel = models.length > 0 && (modelSource?.selectable ?? true);
  const modelRequired = !isGroup && !imageMode && canPickModel;
  const disabled = modelRequired && !selectedModel;

  const handleSend = useCallback(() => {
    const text = inputValue.trim();
    if ((!text && attachments.length === 0) || disabled) return;
    onSend(withAttachments(text));
    setAttachments(prev => {
      for (const a of prev) revokePreview(a);
      return [];
    });
  }, [attachments.length, disabled, inputValue, onSend, revokePreview, withAttachments]);

  const onKeyDown = useComposerShortcuts({
    disabled,
    isLoading,
    onSend: handleSend,
    onStop,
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
    <div data-chat-composer className="tcv2-inputwrap px-4 pb-3 pt-2">
      <div className="tc-chat-column">
        {isGroup && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              {t('chat.input.mentionMembers')}
            </span>
            {mentionMembers!.map(m => {
              const used = mentionRe(m).test(inputValue);
              const availability = m.status?.availability;
              const online = availability === 'ready';
              const presenceLabel = availability
                ? AVAILABILITY_META[availability].label
                : AVAILABILITY_META.unknown.label;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => toggleMention(m)}
                  title={`${used ? t('chat.input.mentionRemove', { name: m.name }) : t('chat.input.mentionAdd', { name: m.name })} · ${presenceLabel}`}
                  aria-pressed={used}
                  data-mention-name={m.name}
                  data-mention-presence={online ? 'online' : 'offline'}
                  className="flex items-center gap-1 rounded-full px-2 py-[3px] text-caption transition-opacity hover:opacity-80"
                  style={{
                    backgroundColor: used ? 'var(--td-brand-color-light)' : 'var(--td-bg-color-secondarycontainer)',
                    color: used ? 'var(--td-brand-color)' : 'var(--td-text-color-secondary)',
                  }}
                >
                  <StatusDot
                    color={online ? AVAILABILITY_META.ready.dot : 'var(--tc-status-muted)'}
                    shape={online ? 'solid' : 'hollow'}
                    size={6}
                    statusLabel={presenceLabel}
                  />
                  {m.name}
                </button>
              );
            })}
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

        {attachments.length > 0 && (
          <div className="tcv2-glassrow mb-2 flex flex-wrap items-center gap-1.5 px-3 py-2" data-attachments>
            {attachments.map(a => {
              if (a.kind === 'image' && a.previewUrl) {
                return (
                  <span
                    key={a.path}
                    title={a.path}
                    data-attachment={a.path}
                    data-attachment-kind={a.kind}
                    className="group relative h-14 w-14 overflow-hidden rounded-lg border"
                    style={{ borderColor: 'var(--td-component-border)' }}
                  >
                    <button
                      type="button"
                      onClick={() => setPreviewing(a.previewUrl ?? null)}
                      title={t('chat.input.previewImage', { name: a.name })}
                      aria-label={t('chat.input.previewImage', { name: a.name })}
                      className="h-full w-full"
                    >
                      <img src={a.previewUrl} alt={a.name} className="h-full w-full object-cover" />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setAttachments(prev => {
                          revokePreview(prev.find(x => x.path === a.path));
                          return prev.filter(x => x.path !== a.path);
                        })
                      }
                      title={t('chat.input.removeAttachment')}
                      aria-label={t('chat.input.removeAttachmentNamed', { name: a.name })}
                      className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full transition-opacity hover:bg-[var(--tc-hover-chrome)] sm:opacity-0 sm:group-hover:opacity-100"
                      style={{ backgroundColor: 'var(--td-bg-color-secondarycontainer)' }}
                    >
                      <X size={10} />
                    </button>
                  </span>
                );
              }
              const Icon = iconOf(a.kind);
              return (
                <span
                  key={a.path}
                  title={a.path}
                  data-attachment={a.path}
                  data-attachment-kind={a.kind}
                  className="flex max-w-[260px] items-center gap-1.5 rounded-lg px-2 py-1 text-caption"
                  style={{
                    backgroundColor: 'var(--td-bg-color-secondarycontainer)',
                    color: 'var(--td-text-color-secondary)',
                  }}
                >
                  <Icon size={12} className="shrink-0" />
                  <span className="min-w-0 truncate">{a.name}</span>
                  {a.size > 0 && (
                    <span className="shrink-0 tabular-nums opacity-60">{formatSize(a.size)}</span>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      setAttachments(prev => {
                        revokePreview(prev.find(x => x.path === a.path));
                        return prev.filter(x => x.path !== a.path);
                      })
                    }
                    title={t('chat.input.removeAttachment')}
                    aria-label={t('chat.input.removeAttachmentNamed', { name: a.name })}
                    className="ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--tc-hover-chrome)]"
                  >
                    <X size={10} />
                  </button>
                </span>
              );
            })}
            <button
              type="button"
              onClick={() =>
                setAttachments(prev => {
                  for (const a of prev) revokePreview(a);
                  return [];
                })
              }
              className="text-caption underline-offset-2 hover:underline"
              style={{ color: 'var(--td-text-color-placeholder)' }}
              data-attach-clear
            >
              {t('chat.input.clear')}
            </button>
          </div>
        )}

        <div data-composer-card className="opc-composer-card">
          <ComposerTextarea
            value={inputValue}
            placeholder={imageMode ? t('chat.input.imagePlaceholder') : t('chat.input.placeholder')}
            disabled={disabled}
            onChange={onChange}
            onKeyDown={onKeyDown}
            onPasteImages={files => void pasteImages(files)}
            onOpenEditMenu={setEditMenu}
          />
          <ComposerFooter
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
