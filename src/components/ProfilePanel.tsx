import { useEffect, useRef, useState } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { useUserProfile, saveUserProfile } from '../userProfile';
import { removeUserAvatar, uploadUserAvatar } from '../avatarApi';
import { AvatarPickerGrid, UserAvatar } from './UserAvatar';
import { InfoHint } from './InfoHint';
import { AvatarCropDialog } from './AvatarCropDialog';
import { useTranslation } from '../i18n';
import { TcButton } from './TcButton';

/**
 * 「我的资料」分区（A115）。
 *
 * 原话：「增加用户更换自己头像和昵称的功能，昵称可以被 agent 识别」。
 *
 * ## 为什么昵称走服务端
 *
 * Agent 跑在服务端子进程里，前端存什么都不够 —— 必须在拼 systemPrompt 时
 * 注入。所以这里是 PUT `/api/user-profile`，保存成功后由
 * `registry.stream()` 在**下一轮对话**带上。当前正在跑的那一轮不会变
 * （它的 prompt 已经发出去了），这也是为什么保存后没有「立即生效」的提示。
 *
 * ## 保存策略
 *
 * 失焦/回车即存，不设「保存」按钮。两个字段都是一改就该生效的东西，
 * 让用户先按保存等于多一次无意义操作。失败时 MessagePlugin 报错并回滚
 * （回滚在 userProfile.ts 里做，这里只管提示）。
 */
export function ProfilePanel() {
  const { t } = useTranslation();
  const profile = useUserProfile();
  const [draft, setDraft] = useState(profile.nickname);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  // A160：上传图片头像。待裁剪的文件放这里，null = 对话框关闭
  const [cropFile, setCropFile] = useState<File | null>(null);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 外部变化（比如另一处入口改了昵称）要能反映到输入框里
  useEffect(() => {
    setDraft(profile.nickname);
  }, [profile.nickname]);

  // 「已保存」提示 1.5 秒后自动消失
  useEffect(() => {
    if (!savedAt) return;
    const t = setTimeout(() => setSavedAt(null), 1500);
    return () => clearTimeout(t);
  }, [savedAt]);

  const commit = async (next: string) => {
    const trimmed = next.trim().slice(0, 24);
    if (trimmed === profile.nickname) {
      setDraft(trimmed);
      return;
    }
    setSaving(true);
    try {
      await saveUserProfile({ nickname: trimmed });
      setDraft(trimmed);
      if (!trimmed) {
        MessagePlugin.success(t('settings.profile.nicknameCleared'));
      } else {
        setSavedAt(Date.now());
      }
    } catch (err) {
      setDraft(profile.nickname);
      MessagePlugin.error(
        t('settings.profile.saveFailed', {
          error: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-settings-panel="profile">
      {/* A160：待裁剪的图片。选完文件先弹裁剪，再上传 */}
      <AvatarCropDialog
        file={cropFile}
        title={t('settings.profile.changeMyAvatar')}
        onCancel={() => setCropFile(null)}
        onConfirm={dataUrl => {
          setCropFile(null);
          setUploadingAvatar(true);
          void uploadUserAvatar(dataUrl)
            .catch(err =>
              MessagePlugin.error(
                t('settings.profile.avatarUploadFailed', {
                  error: err instanceof Error ? err.message : String(err),
                })
              )
            )
            .finally(() => setUploadingAvatar(false));
        }}
      />

      <div className="mb-4">
        <h2 className="text-lg font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
          {t('settings.profile.title')}
        </h2>
      </div>

      {/* 头像 + 昵称一行：左边一颗大头像，右边昵称输入框。
          不用卡片包起来 —— 这个分区只有两项，包卡片会显得很空。
          T1-2（UI 优化 2026-11-18）：换头像的入口不再拆两处 —— 左栏只留
          大头像预览与「这就是 Agent 看到的你」，「上传图片」移到右侧预设
          网格下方（同一组内，越相关越靠近）。 */}
      <div className="flex flex-col gap-5 sm:flex-row sm:items-start">
        <div className="flex flex-col items-center gap-2">
          <UserAvatar
            nickname={profile.nickname}
            avatar={profile.avatar}
            image={profile.avatarImage}
            size={72}
          />
        </div>

        <div className="min-w-0 flex-1 space-y-4">
          {/* 2026-12-21（设计走查 P2）：昵称区限宽 max-w-xs（320px）。
              原先输入框 w-full 会随设置弹窗拉成整行，和头像网格左对齐但
              视觉上过宽；限宽后「已保存」与字数提示也跟着收在输入框右缘。 */}
          <div className="max-w-xs">
            <label
              htmlFor="opc-user-nickname"
              className="mb-1.5 flex items-center justify-between text-body font-medium"
              style={{ color: 'var(--td-text-color-primary)' }}
            >
              <span className="flex items-center gap-1.5">
                {t('settings.profile.nickname')}
                <InfoHint
                  label={t('settings.profile.nicknameHintLabel')}
                  text={t('settings.profile.nicknameHint')}
                />
              </span>
              {savedAt && (
                <span className="text-caption" style={{ color: 'var(--td-brand-color)' }}>
                  {t('settings.profile.saved')}
                </span>
              )}
            </label>
            {/* 2026-12-22（设计走查·设置页）：字数统计收进输入框内部右侧 ——
                放在框外会与下一条「头像」标题争垂直空间，也让人误以为它是
                独立的校验提示。计数层 pointer-events-none，不挡输入与光标；
                输入框右侧留 56px（14 × 4px 网格）给计数。 */}
            <div className="relative">
              <input
                id="opc-user-nickname"
                value={draft}
                disabled={saving}
                onChange={e => setDraft(e.target.value)}
                onBlur={() => void commit(draft)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void commit(draft);
                    (e.target as HTMLInputElement).blur();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setDraft(profile.nickname);
                  }
                }}
                placeholder={t('settings.profile.nicknamePlaceholder')}
                maxLength={24}
                data-user-nickname-input
                /* A115 续：改挂 .tc-input —— 描边走 --tc-edge、聚焦态由
                   --tc-focus-shadow 抬起来。原来这里是内联实色底 + 10% 墨描边，
                   聚焦时没有任何反馈（outline-none 把 TDesign 默认环也杀了）。 */
                className="tc-input w-full py-2 pl-3 pr-14 text-body"
              />
              <span
                className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-caption tabular-nums"
                style={{ color: 'var(--tc-text-caption)' }}
                data-profile-nickname-count
              >
                {draft.length} / 24
              </span>
            </div>
          </div>

          <div>
            <div
              className="mb-1.5 flex items-center gap-1.5 text-body font-medium"
              style={{ color: 'var(--td-text-color-primary)' }}
            >
              {t('settings.profile.avatar')}
              <InfoHint
                label={t('settings.profile.avatarHintLabel')}
                text={t('settings.profile.avatarHint')}
              />
            </div>
            {/* 2026-12-21（设计走查 P2）：上传了自定义图片时清空预设选中环 ——
                图片是覆盖层（优先级 图片 > 预设），此时高亮某个预设会让人
                以为「同时选中了两张」。移除图片后 avatar 仍在，选中环自动回来。 */}
            <AvatarPickerGrid
              value={profile.avatarImage ? '' : profile.avatar}
              onChange={id =>
                void saveUserProfile({ avatar: id, avatarImage: '' }).catch(err =>
                  MessagePlugin.error(
                    t('settings.profile.avatarSaveFailed', {
                      error: err instanceof Error ? err.message : String(err),
                    })
                  )
                )
              }
            />
            {/* T1-2：上传入口归到预设网格下方（同一组）。图片是覆盖层，
                移除后回到上面的预设。 */}
            <div className="mt-2 flex items-center gap-2">
              <TcButton
                disabled={uploadingAvatar}
                data-user-avatar-upload
                onClick={() => fileInputRef.current?.click()}
              >
                {uploadingAvatar ? t('settings.profile.uploading') : t('settings.profile.uploadImage')}
              </TcButton>
              {profile.avatarImage && (
                /* 2026-12-21（设计走查 P1）：裸下划线文字链接改成文字档按钮
                   （TcButton intent="text"），保留 data-user-avatar-remove 锚点。 */
                <TcButton
                  intent="text"
                  data-user-avatar-remove
                  onClick={() => {
                    void removeUserAvatar().catch(err =>
                      MessagePlugin.error(
                        t('settings.profile.avatarRemoveFailed', {
                          error: err instanceof Error ? err.message : String(err),
                        })
                      )
                    );
                  }}
                >
                  {t('settings.profile.removeImage')}
                </TcButton>
              )}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              data-user-avatar-file
              onChange={e => {
                const f = e.target.files?.[0] ?? null;
                // 清空 value：同一张图再选一次也要能触发 onChange
                e.target.value = '';
                if (f) setCropFile(f);
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
