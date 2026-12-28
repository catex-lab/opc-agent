/**
 * 输入区底部工具栏：附件 / 模型 / 思考强度 / 权限模式 / 生图选项 / 发送·停止。
 *
 * 这里曾经是 <ChatSender slot="footer-prefix"> 里的 light DOM 节点，
 * 宿主会吞掉 slotted 节点的兼容性鼠标事件，于是每颗按钮都得用
 * onPointerDown + createPortal 绕路。换成原生 DOM 后这些补丁全部消失：
 * 按钮直接用 onClick，弹层 portal 只为了不被输入卡裁切。
 */
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Select, Tooltip } from 'tdesign-react';
import {
  Brain,
  ChevronDown,
  FileUp,
  FolderOpen,
  ListChecks,
  Lock,
  Paperclip,
  PencilLine,
  Send,
  Square,
  Unlock,
} from 'lucide-react';
import { IMAGE_MODELS, IMAGE_SIZES } from '../../imageOptions';
import { ModelSelectPopup } from '../ModelSelectPopup';
import { SdkAccountSwitcher } from './SdkAccountSwitcher';
import { MENU_ITEM_SM_CLASS } from '../menuItem';
import { useTranslation, type MessageKey } from '../../i18n';
import type { AgentModelSource, CliConfiguredModel, Model, PermissionMode } from '../../types';
import { parseModelRef } from '../../../shared/model-ref';

export interface ComposerFooterProps {
  agentId?: string;
  selectedModel: string;
  models: Model[];
  modelSource?: AgentModelSource;
  configuredModels?: CliConfiguredModel[];
  onSelectUnverified?: (modelId: string) => Promise<{ ok: boolean; message?: string }>;
  isGroup: boolean;
  isLoading: boolean;
  permissionMode: PermissionMode;
  onPermissionModeChange: (mode: PermissionMode) => void;
  onModelChange: (modelId: string) => void;
  onSend: () => void;
  onStop: () => void;
  onSteerSend?: () => void;
  canSend: boolean;
  reasoningEffort?: string;
  onReasoningEffortChange?: (value: string) => void;
  imageMode: boolean;
  imageSize?: string;
  imageModel?: string;
  onImageSizeChange?: (size: string) => void;
  onImageModelChange?: (model: string) => void;
  onAddModel?: () => void;
  attachmentsCount: number;
  onAddFiles: (files: FileList | null, fromDir?: boolean) => void;
}

/** 同一时刻只允许一个弹层展开（旧实现的「点另一个前一个不关」） */
type OpenSelect = 'model' | 'permission' | 'reasoning' | 'imageModel' | 'imageSize';

/**
 * 对外句柄：`/model` 命令要和点「模型」那颗按钮走同一条打开路径。
 * 只暴露这一个动作 —— 让上层直接改 openSelect 会绕开锚点计算，浮层会飘到左上角。
 */
export interface ComposerFooterHandle {
  openModelPopup: () => void;
}

/** 权限模式：颜色只走 --tc-perm-* 中性阶，四档只靠形状区分 */
const PERMISSION_MODE_CONFIG: Record<PermissionMode, {
  shortKey: MessageKey;
  descKey: MessageKey;
  icon: React.ReactNode;
  color: string;
}> = {
  default: {
    shortKey: 'chat.permission.default',
    descKey: 'chat.permission.defaultDesc',
    icon: <Lock size={14} />,
    color: 'var(--tc-perm-default)',
  },
  acceptEdits: {
    shortKey: 'chat.permission.acceptEdits',
    descKey: 'chat.permission.acceptEditsDesc',
    icon: <PencilLine size={14} />,
    color: 'var(--tc-perm-accept)',
  },
  plan: {
    shortKey: 'chat.permission.plan',
    descKey: 'chat.permission.planDesc',
    icon: <ListChecks size={14} />,
    color: 'var(--tc-perm-plan)',
  },
  bypassPermissions: {
    shortKey: 'chat.permission.bypass',
    descKey: 'chat.permission.bypassDesc',
    icon: <Unlock size={14} />,
    color: 'var(--tc-perm-bypass)',
  },
};

const IMAGE_SIZE_KEY: Record<string, MessageKey> = {
  '1024x1024': 'chat.imageSize.square',
  '1344x768': 'chat.imageSize.landscape',
  '768x1344': 'chat.imageSize.portrait',
  '1440x720': 'chat.imageSize.wide',
  '1024x1536': 'chat.imageSize.tall',
};

const IMAGE_MODEL_NOTE_KEY: Record<string, MessageKey> = {
  'cogview-3-flash': 'chat.imageModel.free',
  'cogview-4': 'chat.imageModel.quality',
  'cogview-3-plus': 'chat.imageModel.quota',
};

export const ComposerFooter = forwardRef<ComposerFooterHandle, ComposerFooterProps>(function ComposerFooter({
  agentId,
  selectedModel,
  models,
  modelSource,
  configuredModels,
  onSelectUnverified,
  isGroup,
  isLoading,
  permissionMode,
  onPermissionModeChange,
  onModelChange,
  onSend,
  onStop,
  onSteerSend,
  canSend,
  reasoningEffort = '',
  onReasoningEffortChange,
  imageMode,
  imageSize,
  imageModel,
  onImageSizeChange,
  onImageModelChange,
  onAddModel,
  attachmentsCount,
  onAddFiles,
}: ComposerFooterProps, ref) {
  const { t, locale } = useTranslation();
  const en = locale === 'en';

  const [openSelect, setOpenSelect] = useState<OpenSelect | null>(null);
  const [permTipVisible, setPermTipVisible] = useState(false);
  const [modelAnchor, setModelAnchor] = useState<{ left: number; top: number; width: number } | null>(null);
  const [attachMenu, setAttachMenu] = useState<{ left: number; bottom: number } | null>(null);
  const attachBoxRef = useRef<HTMLDivElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const attachMenuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dirInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!attachMenu) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (attachBoxRef.current?.contains(target)) return;
      if (attachMenuRef.current?.contains(target)) return;
      setAttachMenu(null);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [attachMenu]);

  const canPickModel = models.length > 0 && (modelSource?.selectable ?? true);
  const manualModel = !!modelSource?.manual && !isGroup && !imageMode;
  const modelRequired = !isGroup && !imageMode && canPickModel;

  const reasoningOfSelectedModel =
    !isGroup && selectedModel
      ? models.find(m => m.modelId === selectedModel)?.reasoning
      : undefined;
  const reasoningLevels =
    reasoningOfSelectedModel && reasoningOfSelectedModel.levels.length > 0
      ? reasoningOfSelectedModel.levels
      : null;
  /**
   * A62：切模型后，会话里存的旧档位可能不在新模型的档位表里。
   * 原样塞给 Select 会让界面显示一个 CLI 根本不认的值（假控件）；
   * 一律回落到空值 = 「默认」，由 CLI 自己决定。
   */
  const reasoningEffortValue =
    reasoningLevels?.some(l => l.value === reasoningEffort) ? reasoningEffort : '';
  const selectedModelName = manualModel
    ? selectedModel || t('chat.input.manualModel')
    : !canPickModel
      ? t('chat.input.modelByAgent')
      : models.find(m => m.modelId === selectedModel)?.name
        || configuredModels?.find(m => m.id === selectedModel)?.label
        // 清单没刷新出来时也不把 `opc-ch-…` / `m:…` 传输引用原样摆上按钮：解码回裸模型名
        || parseModelRef(selectedModel).model
        || t('chat.input.chooseModel');

  const currentModeConfig = PERMISSION_MODE_CONFIG[permissionMode];

  const toggleAttachMenu = () => {
    if (attachMenu) {
      setAttachMenu(null);
      return;
    }
    const r = attachBoxRef.current?.getBoundingClientRect();
    if (!r) return;
    setAttachMenu({ left: r.left, bottom: window.innerHeight - r.top + 6 });
  };

  const openModelPopup = () => {
    if (openSelect === 'model') {
      setOpenSelect(null);
      setModelAnchor(null);
      return;
    }
    const r = modelTriggerRef.current?.getBoundingClientRect();
    if (!r) return;
    setOpenSelect('model');
    setModelAnchor({ left: r.left, top: r.top, width: r.width });
  };

  useImperativeHandle(ref, () => ({ openModelPopup }), [openModelPopup]);

  return (
    <div data-composer-footer className="opc-composer-footer">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        {/* 附件：与 IM 的「+」同位置，先选东西再打字 */}
        <div ref={attachBoxRef} className="relative">
          <button
            type="button"
            onClick={toggleAttachMenu}
            data-tip={t('chat.input.addAttachment')}
            aria-label={t('chat.input.addAttachment')}
            aria-expanded={!!attachMenu}
            aria-haspopup="menu"
            data-attach-toggle
            data-has-attachment={attachmentsCount ? '1' : '0'}
            className="flex h-8 w-8 items-center justify-center rounded-lg transition-colors"
            style={{ color: attachmentsCount ? 'var(--td-brand-color)' : 'var(--td-text-color-secondary)' }}
          >
            <Paperclip size={15} />
          </button>

          {attachMenu &&
            createPortal(
              <div
                ref={attachMenuRef}
                role="menu"
                className="tc-glass fixed z-[60] overflow-hidden rounded-lg py-1 shadow-popup"
                style={{
                  width: en ? 210 : 184,
                  left: attachMenu.left,
                  bottom: attachMenu.bottom,
                  border: '1px solid var(--tc-glass-border)',
                }}
                data-attach-menu
              >
                <button
                  type="button"
                  role="menuitem"
                  data-attach-kind="file"
                  onClick={() => {
                    setAttachMenu(null);
                    fileInputRef.current?.click();
                  }}
                  className={MENU_ITEM_SM_CLASS}
                  style={{ color: 'var(--td-text-color-primary)' }}
                >
                  <FileUp size={14} style={{ color: 'var(--td-text-color-secondary)' }} />
                  {t('chat.input.attachFile')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-attach-kind="folder"
                  onClick={() => {
                    setAttachMenu(null);
                    dirInputRef.current?.click();
                  }}
                  className={MENU_ITEM_SM_CLASS}
                  style={{ color: 'var(--td-text-color-primary)' }}
                >
                  <FolderOpen size={14} style={{ color: 'var(--td-text-color-secondary)' }} />
                  {t('chat.input.attachFolder')}
                </button>
              </div>,
              document.body
            )}

          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            accept="image/*,video/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.md,.json,.csv,.log,.zip"
            onChange={e => {
              // 用 setInputFiles / 系统对话框选完文件后，菜单不能在附件条上继续挡着
              setAttachMenu(null);
              onAddFiles(e.target.files);
              e.target.value = '';
            }}
            data-attach-input="file"
          />
          <input
            ref={dirInputRef}
            type="file"
            multiple
            hidden
            {...({ webkitdirectory: '' } as Record<string, string>)}
            onChange={e => {
              setAttachMenu(null);
              onAddFiles(e.target.files, true);
              e.target.value = '';
            }}
            data-attach-input="folder"
          />
        </div>

        <div
          className="h-5 w-px rounded-full"
          style={{ backgroundColor: 'var(--td-component-stroke)' }}
        />

        {imageMode ? (
          <>
            <Select
              value={imageModel}
              onChange={value => onImageModelChange?.(value as string)}
              placeholder={t('chat.input.imageModel')}
              size="medium"
              style={{ width: en ? 210 : 190 }}
              suffixIcon={<ChevronDown size={14} />}
              popupVisible={openSelect === 'imageModel'}
              onPopupVisibleChange={v => setOpenSelect(v ? 'imageModel' : null)}
              popupProps={{
                overlayClassName: 'image-model-select-popup',
                overlayInnerStyle: { width: en ? 280 : 250, padding: '6px 4px' },
              }}
            >
              {IMAGE_MODELS.map(m => (
                <Select.Option key={m.id} value={m.id} label={m.name}>
                  <div className="flex flex-col py-0.5">
                    <span className="text-body font-medium leading-5">{m.name}</span>
                    {m.note && (
                      <span
                        className="text-caption leading-4 truncate"
                        style={{ color: 'var(--td-text-color-secondary)' }}
                      >
                        {t(IMAGE_MODEL_NOTE_KEY[m.id])}
                      </span>
                    )}
                  </div>
                </Select.Option>
              ))}
            </Select>

            <div
              className="h-5 w-px rounded-full"
              style={{ backgroundColor: 'var(--td-component-stroke)' }}
            />

            <Select
              value={imageSize}
              onChange={value => onImageSizeChange?.(value as string)}
              placeholder={t('chat.input.imageSize')}
              size="medium"
              style={{ width: en ? 200 : 170 }}
              suffixIcon={<ChevronDown size={14} />}
              popupVisible={openSelect === 'imageSize'}
              onPopupVisibleChange={v => setOpenSelect(v ? 'imageSize' : null)}
              popupProps={{
                overlayClassName: 'image-size-select-popup',
                overlayInnerStyle: { width: en ? 230 : 200, padding: '6px 4px' },
              }}
            >
              {IMAGE_SIZES.map(s => (
                <Select.Option key={s} value={s} label={t(IMAGE_SIZE_KEY[s])} />
              ))}
            </Select>
          </>
        ) : (
          <>
            {models.length > 0 || manualModel ? (
              <>
                <button
                  ref={modelTriggerRef}
                  type="button"
                  data-model-trigger
                  aria-haspopup="dialog"
                  aria-expanded={openSelect === 'model'}
                  data-tip={selectedModelName}
                  onClick={openModelPopup}
                  className="opc-chip flex h-8 max-w-[208px] min-w-[56px] shrink-0 items-center justify-between gap-1 rounded-lg px-2 text-body"
                  style={{
                    color: selectedModel && (canPickModel || manualModel)
                      ? 'var(--td-text-color-primary)'
                      : 'var(--td-text-color-placeholder)',
                  }}
                >
                  <span className="min-w-0 truncate">{selectedModelName}</span>
                  <ChevronDown size={14} style={{ color: 'var(--td-text-color-secondary)' }} />
                </button>
                {openSelect === 'model' && modelAnchor && (
                  <ModelSelectPopup
                    models={models}
                    value={selectedModel}
                    configuredModels={configuredModels}
                    readonly={!canPickModel && !manualModel}
                    manual={manualModel}
                    note={modelSource?.note}
                    currentId={modelSource?.currentModel}
                    onSelectUnverified={onSelectUnverified}
                    onChange={v => {
                      onModelChange(v);
                      setOpenSelect(null);
                      setModelAnchor(null);
                    }}
                    onClose={() => {
                      setOpenSelect(null);
                      setModelAnchor(null);
                    }}
                    onAddModel={() => {
                      setOpenSelect(null);
                      setModelAnchor(null);
                      onAddModel?.();
                    }}
                    anchor={modelAnchor}
                  />
                )}
              </>
            ) : (
              <span
                className="flex items-center rounded-lg px-2.5 py-1.5 text-caption"
                style={{
                  backgroundColor: 'var(--td-bg-color-secondarycontainer)',
                  color: 'var(--td-text-color-placeholder)',
                }}
                data-tip={t('chat.input.modelByAgentHint')}
              >
                {t('chat.input.modelByAgent')}
              </span>
            )}

            <div
              className="h-5 w-px rounded-full"
              style={{ backgroundColor: 'var(--td-component-stroke)' }}
            />

            {reasoningLevels && (
              <div data-reasoning-select>
                <Tooltip
                  content={
                    reasoningOfSelectedModel?.defaultLevel
                      ? t('chat.input.reasoningDefaultLevel', {
                          level: reasoningLevels.find(l => l.value === reasoningOfSelectedModel.defaultLevel)?.label ?? reasoningOfSelectedModel.defaultLevel,
                        })
                      : t('chat.input.reasoningDefaultHint')
                  }
                  placement="top"
                >
                  <Select
                    borderless
                    className="opc-chip-select"
                    value={reasoningEffortValue}
                    onChange={value => onReasoningEffortChange?.(value as string)}
                    size="medium"
                    style={{ width: en ? 118 : 100 }}
                    suffixIcon={<ChevronDown size={14} />}
                    popupVisible={openSelect === 'reasoning'}
                    onPopupVisibleChange={v => setOpenSelect(v ? 'reasoning' : null)}
                    prefixIcon={<Brain size={14} />}
                    popupProps={{
                      overlayClassName: 'opc-choice-popup reasoning-select-popup',
                      overlayInnerStyle: { width: en ? 210 : 180, padding: '6px 4px' },
                    }}
                  >
                    <Select.Option value="" label={t('chat.input.default')}>
                      <div className="flex items-center gap-2 py-0.5">
                        <span className="text-body leading-5">{t('chat.input.default')}</span>
                        <span
                          className="text-caption leading-4"
                          style={{ color: 'var(--td-text-color-placeholder)' }}
                        >
                          {t('chat.input.defaultOptionHint')}
                        </span>
                      </div>
                    </Select.Option>
                    {reasoningLevels.map(level => (
                      <Select.Option key={level.value} value={level.value} label={level.label}>
                        <div className="flex w-full min-w-0 flex-col py-0.5">
                          <span className="text-body leading-5">{level.label}</span>
                          {level.description && (
                            <span
                              className="text-caption leading-4 truncate"
                              style={{ color: 'var(--td-text-color-secondary)' }}
                            >
                              {level.description}
                            </span>
                          )}
                        </div>
                      </Select.Option>
                    ))}
                  </Select>
                </Tooltip>
              </div>
            )}

            <div data-permission-mode-select>
              <Tooltip
                content={t(currentModeConfig.descKey)}
                placement="top"
                visible={permTipVisible && openSelect !== 'permission'}
                onVisibleChange={setPermTipVisible}
              >
                <Select
                  borderless
                  className="opc-chip-select"
                  value={permissionMode}
                  onChange={value => onPermissionModeChange(value as PermissionMode)}
                  size="medium"
                  style={{ width: en ? 128 : 112 }}
                  suffixIcon={<ChevronDown size={14} />}
                  popupVisible={openSelect === 'permission'}
                  onPopupVisibleChange={v => setOpenSelect(v ? 'permission' : null)}
                  prefixIcon={
                    <span
                      className="flex h-5 w-5 items-center justify-center"
                      style={{ color: currentModeConfig.color }}
                    >
                      {currentModeConfig.icon}
                    </span>
                  }
                  popupProps={{
                    overlayClassName: 'opc-choice-popup permission-select-popup',
                    overlayInnerStyle: { width: en ? 190 : 160, padding: '6px 4px' },
                  }}
                >
                  {(Object.keys(PERMISSION_MODE_CONFIG) as PermissionMode[]).map(mode => {
                    const config = PERMISSION_MODE_CONFIG[mode];
                    return (
                      <Select.Option key={mode} value={mode} label={t(config.shortKey)}>
                        <div className="flex items-center gap-2 py-0.5">
                          <span
                            className="flex h-5 w-5 shrink-0 items-center justify-center"
                            style={{ color: config.color }}
                          >
                            {config.icon}
                          </span>
                          <span className="text-body leading-5">{t(config.shortKey)}</span>
                        </div>
                      </Select.Option>
                    );
                  })}
                </Select>
              </Tooltip>
            </div>

            <SdkAccountSwitcher agentId={agentId} disabled={isLoading} />
          </>
        )}
      </div>

      {/* 发送 / 停止：原生按钮，不需要穿透 shadow，也不需要 pointerdown 补丁 */}
      {isLoading ? (
        <>
        {onSteerSend && (
          <button
            type="button"
            data-composer-steer
            aria-label={t('chat.input.steerNow')}
            data-tip={t('chat.input.steerHint')}
            disabled={!canSend}
            className="opc-composer-steer flex shrink-0 items-center gap-1 rounded-lg text-body"
            onClick={onSteerSend}
          >
            {t('chat.input.steerNow')}
          </button>
        )}
        <button
          type="button"
          data-composer-stop
          aria-label={t('chat.input.stop')}
          data-tip={t('chat.input.stop')}
          className="opc-composer-stop flex shrink-0 items-center gap-1 rounded-lg text-body"
          onClick={onStop}
        >
          <Square size={12} fill="currentColor" />
          {t('chat.input.stop')}
        </button>
        </>
      ) : (
        <button
          type="button"
          data-composer-send
          aria-label={t('chat.input.send')}
          data-tip={t('chat.input.send')}
          disabled={!canSend || modelRequired === true && !selectedModel}
          className="opc-composer-send flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
          onClick={onSend}
        >
          <Send size={15} />
        </button>
      )}
    </div>
  );
});
