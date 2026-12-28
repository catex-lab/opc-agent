import {
  MessageCircle,
  Users,
  Menu,
  FolderKanban,
  Boxes,
  Database,
  RefreshCw,
  Bell,
} from 'lucide-react';
import { isUpdateReminderPhase, type UpdatePhase } from '../../shared/update';
import { useTranslation } from '../i18n';

export type NavKey = 'chats' | 'projects' | 'contacts' | 'extensions';

interface NavRailProps {
  /** 2026-12-21：知识库页面化后也可成为当前「页」，与其它栏目同一套 active 语义 */
  active: NavKey | 'settings' | 'knowledge';
  onNavigate: (key: NavKey) => void;
  onOpenSettings: () => void;
  /** C1：全局知识库入口 —— 跨会话检索与索引维护，不属于任何一栏内页 */
  onOpenKnowledge: () => void;
  /** 没有任何会话时没有可锚定的范围，入口置灰并说明原因 */
  knowledgeDisabled?: boolean;
  /** 窄屏（单栏模式）下收窄，把像素让给内容 */
  compact?: boolean;
  /**
   * 有未装完的更新时才出现的**通知图标**（不是第二个常驻功能入口）。
   * `available` / `downloading` / `ready` 三态由 shared/update.ts 统一裁定，
   * 这里不再自己列一遍，免得弹窗说有更新、图标却没出现。
   */
  updatePhase?: UpdatePhase | null;
  /** 点图标重新打开全局更新提醒；「本次不弹」只关自动弹窗，不摘这个图标 */
  onOpenUpdateReminder?: () => void;
  /**
   * 升级失败站内信未读数。>0 才渲染铃铛（a141 钉死导航条默认六入口，
   * 通知图标与更新图标同理：有事才出现，不是常驻功能开关）。
   */
  noticeUnread?: number;
  onOpenNotices?: () => void;
}

/**
 * 最左侧的窄导航栏 —— 社交应用里那一条「功能切换条」。
 * 只放最高频的几个入口，不承载任何业务内容。
 *
 * 设计要点：
 *   • 按钮 40×44（窄屏 44×44）+ 20px 图标，节奏一致
 *     尺寸取自参考图（DeepSeek Harness 设置弹窗，150% 截图像素 /1.5）：
 *     选中胶囊 40 高、图标盒 20、图标到文字 10、胶囊左右内边距各 12。
 *     我们的栏没有文字，44 宽 = 12 + 20 + 12，与参考图的胶囊内边距同口径。
 *   • 图标 20px：真机第二轮反馈「图标还是太宽」，从 24 再收一档。
 *     盒子缩小必然让 viewBox(24) 的缩放系数变成 0.8333（非整数），所以描边
 *     改用 `vector-effect: non-scaling-stroke`（见 index.css 里
 *     `[data-nav-rail] svg > *`），描边按 CSS px 落屏、不跟着缩放。
 *     实测四种缩放下的边缘过渡都比 24 盒 / 1.75 描边更小，不是「拿模糊换小」。
 *     ⚠️ 不要删那条 CSS：删掉之后描边会折成 1.67px 并落在小数设备像素，
 *        边缘重新发虚（verify:a141 会断言 vector-effect）。
 *   • 选中态 = 中性填充胶囊 + 图标提亮到主文字色，**不用品牌色**。
 *     参考图的选中行没有左侧色条、没有彩色，图标粗细也不变（实测选中/未选中
 *     的图标亮度差 0.008、笔画都在 2px），区分完全靠一块中性胶囊。
 *     我们此前用「左侧 3px 品牌色指示条 + 选中加粗到 2.5」——两处都比参考图重，
 *     已去掉：加粗让选中项比其它项显大，色条又把中性色阶变成了彩色强调。
 *     ⚠️ 不要把色条或加粗加回来：选中态的可断言标识是 aria-current + 胶囊底色。
 *   • hover 有微妙的背景色抬升，交互反馈即时
 *   • focus-visible 带品牌色 ring，键盘导航友好
 *   • 角标 18px/11px，确保两位数清晰可读
 *
 * ⚠️ 主题切换按钮**不在这里**。
 * 深浅色是一个「设置」，不是「高频操作」—— 放在导航条上等于每天都要看到
 * 一个几乎不用的按钮，还占掉了唯一一个「无标签图标位」。已移到设置页的
 * 「外观」分区（跟随系统 / 浅色 / 深色）。
 */
export function NavRail({
  active,
  onNavigate,
  onOpenSettings,
  onOpenKnowledge,
  knowledgeDisabled = false,
  compact = false,
  updatePhase,
  onOpenUpdateReminder,
  noticeUnread = 0,
  onOpenNotices,
}: NavRailProps) {
  const { t } = useTranslation();
  /**
   * 导航项**不带角标**。
   *
   * 原先通讯录图标右上角挂「在线 Agent 数」。问题有三层：
   *   1. 这个数字不表达「有事找我」—— 它是**存量**（本机装了 3 个 Agent），
   *      不是**待处理**。角标在 IM 里是「有 N 条没看」的语义，用错了位置；
   *   2. 它几乎永远不变，于是变成一个永远亮着的装饰，反而抢走图标的注意力；
   *   3. 通讯录里已经按「在线优先」排好序，在线人数在打开后一眼就能数出来。
   * 所以角标整块去掉（`badge` 字段一起删掉，避免又有人把它接回来）。
   */
  const navItems: Array<{
    key: NavKey;
    icon: typeof MessageCircle;
    label: string;
  }> = [
    { key: 'chats', icon: MessageCircle, label: t('nav.chats') },
    /* A117：「项目」夹在聊天与通讯录之间，不是排在最后。
       它和「聊天」是同族的 —— 项目是「按目录把会话归堆」，点进去看到的
       还是会话；通讯录是 Agent 名录，属于另一类东西。把项目放到通讯录之后
       会让人以为它是「又一个通讯录」，而它其实更接近「聊天的另一种组织方式」。 */
    { key: 'projects', icon: FolderKanban, label: t('nav.projects') },
    { key: 'contacts', icon: Users, label: t('nav.contacts') },
    /* A164：「扩展」排在通讯录之后。
       前三项都是「去哪干活」——聊天是会话、项目是会话的归堆、通讯录是找哪个
       Agent 干。扩展不是干活的地方，是「给 Agent 装了哪些能力」的清单，属于
       配置类，放最后不打断「聊天 → 项目 → 通讯录」这条主路径。

       名字定为「扩展」而不是「工具集」：仓里「工具」已有 86 处，全指 Agent 的
       工具调用（AgentTrace / toolPolicy），再叫工具集会让人以为是看调用日志的；
       「技能」也有 24 处（MemoryPanel 的 L3 技能记忆）。详见 PLAN-EXTENSIONS.md §4.2。 */
    { key: 'extensions', icon: Boxes, label: t('nav.extensions') },
  ];

  const isActive = (key: string) => active === key;
  const showUpdate = !!updatePhase && isUpdateReminderPhase(updatePhase);
  const updateLabel = updatePhase === 'ready'
    ? t('nav.updateReady')
    : updatePhase === 'downloading'
      ? t('nav.updateDownloading')
      : t('nav.update');

  return (
    <nav
      data-nav-rail
      // 宽度：56px（窄屏 48px）。这里只做纯图标栏 —— 图标下方不再放文字
      // 标签（用户看真机后要求去掉）。可读性由按钮自身的 aria-label + title
      // 承担，鼠标悬停有原生提示，辅助技术读到的仍是「聊天 / 项目 / 通讯录 /
      // 扩展 / 知识库 / 设置」。
      // 56 = 按钮 44 + 两侧各 6px 呼吸位。图标 24 → 20 后按钮同比例收回
      // （52 → 44），栏宽跟着 64 → 56；呼吸位始终 6px，不随图标变。
      // 窄屏 48 不动：那里按钮已是 44×44、两侧只有 2px，再收就压到按钮；
      // 图标 20 在 44 的盒子里左右各 12px，本来就不挤。
      // ⚠️ 宽度已收敛到 --tc-rail-width / --tc-rail-width-compact；TitleBar
      //    的 railWidth 读同一对令牌（靠同宽把应用标记对准导航图标中轴），
      //    只改一处标记就会歪。按钮尺寸同理走 --tc-rail-button-*。
      className="flex shrink-0 flex-col items-center gap-1.5 py-3"
      style={{
        // 宽度走内联令牌：Tailwind 在本组件里只生成了 compact 那张
        // w-[var(...)] 类，非紧凑那张没进产物（实测导航条 56 → 44）。
        // 这里和下面的 backgroundColor 一样直接写 style，两态都稳。
        width: compact ? 'var(--tc-rail-width-compact)' : 'var(--tc-rail-width)',
        // A92：导航条从「框架面」里再拆出一档（--tc-surface-rail），是外框的
        // 最外层。原来它和会话列表共用 chrome，两栏 ΔL* = 0，只靠一条 1px
        // 分隔线撑着，读起来是「一整块灰」而不是两层。
        // 现在四档：rail → 列表(chrome) → 内容(content) → 浮起(raised)。
        // 取值与边界见 index.css 的 --tc-surface-rail 注释。
        backgroundColor: 'var(--tc-surface-rail)',
        // A103：微圆角。栏不再顶到窗口左缘（父级有 6px 内缩），四个角都看得见。
        // 右边框原本是 1px `--tc-divider`（值为 transparent），现在有缝了，
        // 留着不影响视觉，但会实打实占 1px 布局宽度 —— 一并去掉。
        borderRadius: 'var(--tc-column-radius)',
      }}
    >
      {/* 主导航。
          原先这里有个品牌色「OP」方块，与窗口标题栏、通讯录头部重复表达
          「这是哪个应用」，且把第一个导航项往下顶 —— 去掉后导航条从顶部
          直接开始，视觉更干净。应用名由窗口标题承担。 */}
      <div className="flex flex-col items-center gap-1">
        {navItems.map(({ key, icon: Icon, label }) => {
          const active = isActive(key);
          return (
            <button
              key={key}
              type="button"
              onClick={() => onNavigate(key)}
              data-tip={label}
              aria-label={label}
              /* A84：把「当前在哪一栏」显式暴露给辅助技术。
                 原先选中态只由底色 + 左侧那条 3px 指示条表达 —— 纯视觉。
                 `aria-current="page"` 既是无障碍信息，也让「选中回显态」
                 变成一个可断言的属性（verify:a84 靠它区分「该有底色的」和
                 「不该有底色的」按钮，而不是靠维护一份页面名单）。 */
              aria-current={active ? 'page' : undefined}
              className={`
                relative flex items-center justify-center rounded-lg
                transition-all duration-200 ease-out
                focus-visible:outline-none focus-visible:ring-2
                focus-visible:ring-[var(--td-brand-color)] focus-visible:ring-offset-1
                ${compact ? 'h-11 w-11' : 'h-[var(--tc-rail-button-height)] w-[var(--tc-rail-button-size)]'}
                ${active
                  ? 'text-[var(--td-text-color-primary)]'
                  : 'text-[var(--td-text-color-secondary)] hover:text-[var(--td-text-color-primary)] hover:bg-[var(--tc-hover-chrome)]'
                }
              `}
              /* A75：只在选中时写内联底色。非选中项**不能**写
                 `backgroundColor: 'transparent'` —— 内联样式优先级高于
                 Tailwind 的 hover:bg-[...]，会把上面那句悬停反馈整个压死
                 （实测：导航里除当前项外，鼠标划过一颗都不会变色）。
                 这条教训与 GroupChatHeader 的编排菜单同源，见那里的注释。 */
              style={
                active ? { backgroundColor: 'var(--tc-fill-selected)' } : undefined
              }
            >
              {/* 20 盒 + 描边 2（选中态**不加粗**）：盒子缩小后缩放系数是
                  0.8333，靠 index.css 的 non-scaling-stroke 让描边仍按 2 CSS px
                  落屏。参考图里选中项与其它项笔画一致，加粗会让它显大一号。
                  ⚠️ 不要用 opacity 压重量 —— 那会让边缘又被抗锯齿抹开。 */}
              <Icon size={20} strokeWidth={2} />
            </button>
          );
        })}

        {/* C1：全局知识库入口。知识库不属于某一栏内页，它跨会话检索，
            原先只能先打开一条会话、再从会话头的芯片进去 —— 没有会话时
            根本找不到入口。这里给一个常驻入口，用最近一条会话作为锚点。

            2026-12-21：知识库改为 /knowledge 原生页面后，它和四个主导航项
            是同一层的「页」，active 态也套用同一套规则（aria-current +
            中性胶囊底色），让用户一眼看出现在就在知识库里。 */}
        <button
          type="button"
          onClick={onOpenKnowledge}
          disabled={knowledgeDisabled}
          data-tip={knowledgeDisabled ? t('nav.knowledgeDisabled') : t('nav.knowledge')}
          aria-label={t('nav.knowledge')}
          aria-current={isActive('knowledge') ? 'page' : undefined}
          data-nav-knowledge
          className={`
            relative flex items-center justify-center rounded-lg
            transition-all duration-200 ease-out
            focus-visible:outline-none focus-visible:ring-2
            focus-visible:ring-[var(--td-brand-color)] focus-visible:ring-offset-1
            ${compact ? 'h-11 w-11' : 'h-[var(--tc-rail-button-height)] w-[var(--tc-rail-button-size)]'}
            ${knowledgeDisabled
              ? 'cursor-not-allowed text-[var(--td-text-color-secondary)] opacity-40'
              : isActive('knowledge')
                ? 'text-[var(--td-text-color-primary)]'
                : 'text-[var(--td-text-color-secondary)] hover:text-[var(--td-text-color-primary)] hover:bg-[var(--tc-hover-chrome)]'
            }
          `}
          style={
            isActive('knowledge') && !knowledgeDisabled
              ? { backgroundColor: 'var(--tc-fill-selected)' }
              : undefined
          }
        >
          <Database size={20} strokeWidth={2} />
        </button>
      </div>

      <div className="flex-1" />

      {/* 底部工具按钮：常驻的只有「设置」—— 主题切换已移入设置页，
          二级栏折叠钮在标题栏左侧的 logo 格。
          ⚠️ 这里原则上不要再放第二个常驻入口；下面那颗更新图标是例外：
          它只在 available/downloading/ready 三态出现，是「有事找你」的通知，
          不是与设置并列的功能开关。用户关掉弹窗、甚至点「本次不弹」，
          图标仍要留着，直到装完新版本后自动消失。 */}
      <div className="flex flex-col items-center gap-1 pb-1">
        {noticeUnread > 0 && onOpenNotices && (
          <button
            type="button"
            onClick={onOpenNotices}
            data-tip={t('upgrade.notice.navLabel')}
            aria-label={t('upgrade.notice.navLabel')}
            data-nav-notice
            className={`
              relative flex items-center justify-center rounded-lg
              text-[var(--td-text-color-primary)]
              transition-all duration-200 ease-out
              hover:bg-[var(--tc-hover-chrome)]
              focus-visible:outline-none focus-visible:ring-2
              focus-visible:ring-[var(--td-brand-color)] focus-visible:ring-offset-1
              ${compact ? 'h-11 w-11' : 'h-[var(--tc-rail-button-height)] w-[var(--tc-rail-button-size)]'}
            `}
          >
            <Bell size={20} strokeWidth={2} />
            <span className="tc-nav-notice-dot" aria-hidden="true">
              {noticeUnread > 9 ? '9+' : noticeUnread}
            </span>
          </button>
        )}
        {showUpdate && (
          <button
            type="button"
            onClick={onOpenUpdateReminder}
            data-tip={updateLabel}
            aria-label={updateLabel}
            data-nav-update
            data-nav-update-phase={updatePhase ?? undefined}
            className={`
              relative flex items-center justify-center rounded-lg
              text-[var(--td-text-color-primary)]
              transition-all duration-200 ease-out
              hover:bg-[var(--tc-hover-chrome)]
              focus-visible:outline-none focus-visible:ring-2
              focus-visible:ring-[var(--td-brand-color)] focus-visible:ring-offset-1
              ${compact ? 'h-11 w-11' : 'h-[var(--tc-rail-button-height)] w-[var(--tc-rail-button-size)]'}
            `}
          >
            <RefreshCw
              size={20}
              strokeWidth={2}
              className={updatePhase === 'downloading' ? 'tc-update-spin' : undefined}
            />
            <span className="tc-nav-update-dot" aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          onClick={onOpenSettings}
          data-tip={t('nav.settings')}
          aria-label={t('nav.settings')}
          aria-current={isActive('settings') ? 'page' : undefined}
          className={`
            relative flex items-center justify-center rounded-lg
            transition-all duration-200
            focus-visible:outline-none focus-visible:ring-2
            focus-visible:ring-[var(--td-brand-color)] focus-visible:ring-offset-1
            ${compact ? 'h-11 w-11' : 'h-[var(--tc-rail-button-height)] w-[var(--tc-rail-button-size)]'}
            ${isActive('settings')
              ? 'text-[var(--td-text-color-primary)]'
              : 'text-[var(--td-text-color-secondary)] hover:text-[var(--td-text-color-primary)] hover:bg-[var(--tc-hover-chrome)]'
            }
          `}
          /* A75：同上 —— 未选中时不写内联底色，否则 hover 反馈被压死。 */
          style={
            isActive('settings')
              ? { backgroundColor: 'var(--tc-fill-selected)' }
              : undefined
          }
        >
          {/* 三条横线（Menu）而非齿轮：设置已经从「一个图标位」变成一组
              分区，汉堡菜单更贴近「展开一列菜单」的语义；齿轮则更像
              「调参数」，与这个入口实际承载的内容不一致。 */}
          <Menu size={20} strokeWidth={2} />
        </button>
      </div>
    </nav>
  );
}
