import { useEffect, useState } from 'react';
import { Pin, PinOff } from 'lucide-react';
import { AppLogo } from './AppLogo';
import { useTranslation } from '../i18n';

/**
 * 自绘标题栏 —— 窗口最顶上那 40px，**连同三个窗口按钮**。
 *
 * ## 为什么需要它
 *
 * 窗口用的是 `frame: false`（见 electron/main.ts）：系统标题栏整条去掉，
 * 页面从窗口第 0 行开始铺满。代价是「标题栏」这件事没人做了 ——
 * 没有应用标识、没有拖动把手、双击也不能最大化。这条横条把那三件事补回来。
 *
 * 好处是它终于**是应用自己画的了**：字体、字号、色板、高度全部走本项目的
 * 令牌。A94 起它的底色是 `--tc-surface-rail`（与导航条同一档），于是
 * 「标题条 + 导航条」合成一个 L 形的框架块，内容面（列表栏 / 消息区）
 * 嵌在这个 L 里面。原来它走 `--tc-surface-chrome`，和列表栏同色 ——
 * 顶部那 56px 的导航条因此成了贴在标题条上的一块灰条，边界只有色阶、
 * 没有任何线或形状交代它。
 *
 * ## 三个按钮为什么也自己画（A24）
 *
 * A23 之前它们由系统画（`titleBarOverlay`），换来 Win11 贴靠布局等原生行为。
 * 但实测发现**控件区那块底色永远是实色**：系统侧背板 ≈ 240，页面侧 ≈ 226，
 * 同一个 alpha 必然合成出两种颜色，只有 alpha = 1 才同色。也就是说
 * 「标题条必须不透明」，透明度的 0–100 永远拉不到标题条上。
 *
 * 自己画之后，标题条与按钮同属一个 DOM、同一套令牌、同一个 alpha，
 * 整窗（含标题条）才能一起透。丢掉的只有「悬停最大化按钮弹出的贴靠布局
 * 面板」—— 贴靠本身（拖到屏幕边缘、Win+方向键、双击标题栏）仍在，
 * 因为那些走的是 `-webkit-app-region: drag`（HTCAPTION）的系统行为，
 * 不是按钮提供的。
 *
 * ## 最大化状态必须问主进程
 *
 * 用户可能双击标题栏、Win+↑、拖到屏幕顶部来最大化 —— 这些都不经过这里的
 * 按钮。所以状态有两个来源：挂载时 `query()` 拉一次初值（Electron 会记住
 * 上次的窗口状态，首帧就是最大化时事件推送等不到），之后靠 `onStateChange`
 * 推。少了任何一条，字形都会与实际状态分叉。
 *
 * ## 浏览器里也照常渲染
 *
 * 本项目坚持「前端不依赖任何 Electron API」，这里也没有 `if (isElectron)`：
 * 没有 `window.opc` 时三个按钮点下去是空操作，DOM 与打包态**完全一致** ——
 * 打靶脚本（跑在浏览器里）量到的标题栏高度、按钮尺寸、列偏移，
 * 跟用户真正看到的一致。
 */

/** preload 暴露的桥。浏览器开发态是 undefined，所有调用都要可选 */
interface WindowBridge {
  windowControl?: {
    send(action: 'minimize' | 'maximize' | 'close'): void;
    query(): Promise<{ maximized: boolean }>;
    onStateChange(cb: (state: { maximized: boolean }) => void): () => void;
  };
  chatWindow?: {
    togglePin(): Promise<boolean | null>;
    isPinned(): Promise<boolean>;
  };
}

const opcBridge = (window as unknown as { opc?: WindowBridge }).opc;
const bridge = opcBridge?.windowControl;
const chatWindowBridge = opcBridge?.chatWindow;

/**
 * 三个按钮的字形。
 *
 * 用 10×10 的 viewBox + 1px 描边，是为了跟 Windows 自带的控件字形同一个
 * 视觉重量：lucide 的图标是 24 网格、2px 描边，缩到 10px 会糊成一团灰。
 * `shape-rendering: crispEdges` 让 1px 的横竖线落在整像素上，不出现半像素
 * 的灰边 —— 这条横条上只有 1px 的线，糊了非常明显。
 */
function Glyph({ d, rect }: { d?: string; rect?: boolean }) {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 10 10"
      fill="none"
      aria-hidden="true"
      style={{ shapeRendering: 'crispEdges', display: 'block' }}
    >
      {rect ? (
        <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" strokeWidth="1" />
      ) : (
        <path d={d} stroke="currentColor" strokeWidth="1" />
      )}
    </svg>
  );
}

function CaptionButton({
  action,
  label,
  danger = false,
  children,
}: {
  action: 'minimize' | 'maximize' | 'close';
  label: string;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      // 无边框窗口里没有系统按钮，这三个就是全部的窗口控制入口
      onClick={() => bridge?.send(action)}
      data-caption-button={action}
      aria-label={label}
      data-tip={label}
      className="tc-caption-btn flex items-center justify-center"
      data-danger={danger ? '1' : undefined}
    >
      {children}
    </button>
  );
}

export function TitleBar({
  compact = false,
  sidebarCollapsed = false,
  canCollapseSidebar = false,
  onToggleSidebar,
  popout = false,
}: {
  compact?: boolean;
  /** 二级栏当前是否收起（开关的 aria-expanded 与底片「亮着」状态取它） */
  sidebarCollapsed?: boolean;
  /** 当前页是否允许收起：没有选中项的页面点了也不收起（见 App 的守卫） */
  canCollapseSidebar?: boolean;
  /** 切换二级栏。整格 56×39 都是点击区，键盘走 Enter / 空格 */
  onToggleSidebar?: () => void;
  /** 当前标题栏属于独立聊天窗：多显示一枚图钉按钮 */
  popout?: boolean;
}) {
  const { t } = useTranslation();
  // 左侧第一格与导航条**同宽**，应用标记在这一格里居中 ——
  // 于是「标题栏标记 / 导航图标」落在同一条竖轴上。
  // 早先直接 px-4 起排：18px 的标记左边缘落在 16px，中心在 25px，
  // 与导航图标的中轴对不上（差 7px），放大看是能看出来的错位。
  // 宽度跟着 compact 一起收，窄屏也不歪。
  // ⚠️ 必须与 NavRail 同宽：两边都读 --tc-rail-width(-compact) 这一对令牌。
  //    改成各写一份数字，标记就会歪到图标左边去。
  const railWidth = compact ? 'var(--tc-rail-width-compact)' : 'var(--tc-rail-width)';

  /**
   * logo 格的开关契约（紧凑模式整块不挂）。
   *
   * 不用原生 <button>：外面这层 span 同时承担「logo 定位格」和打靶脚本里
   * `[data-titlebar] > span > span` 闸门的既有结构，换标签会连带改一串脚本；
   * role=button + 手动键盘处理与原生的语义等价。
   */
  const switchProps: React.HTMLAttributes<HTMLSpanElement> = compact
    ? {}
    : {
        role: 'button',
        tabIndex: 0,
        'aria-label': sidebarCollapsed ? t('nav.expandSidebar') : t('nav.collapseSidebar'),
        // 辅助技术据此知道二级栏现在是展开还是收起
        'aria-expanded': !sidebarCollapsed,
        // 当前页没有可看内容时不收起，但保留可聚焦与可读的状态
        'aria-disabled': canCollapseSidebar ? undefined : true,
        title: canCollapseSidebar
          ? sidebarCollapsed
            ? t('nav.expandSidebar')
            : t('nav.collapseSidebar')
          : t('nav.collapseUnavailable'),
        onClick: () => {
          if (canCollapseSidebar) onToggleSidebar?.();
        },
        onKeyDown: e => {
          // role=button 的原生键盘契约：Enter / 空格都要触发，空格要拦掉滚动
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (canCollapseSidebar) onToggleSidebar?.();
          }
        },
      };

  const [maximized, setMaximized] = useState(false);
  const [pinned, setPinned] = useState(false);

  useEffect(() => {
    if (!popout || !chatWindowBridge) return;
    let alive = true;
    // 主进程才是图钉状态的持有者（重启后按会话恢复），首帧必须问它。
    void chatWindowBridge.isPinned().then(value => {
      if (alive) setPinned(value === true);
    }).catch(() => { /* 开发态没有桥，按未置顶画 */ });
    return () => { alive = false; };
  }, [popout]);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    // 初值：窗口可能是以最大化状态被恢复的，那时不会再有 maximize 事件
    void bridge
      .query()
      .then(s => {
        if (alive) setMaximized(!!s?.maximized);
      })
      .catch(() => {
        /* 拉不到就按未最大化画，点一次按钮即可自愈 */
      });
    const off = bridge.onStateChange(s => setMaximized(!!s?.maximized));
    return () => {
      alive = false;
      off();
    };
  }, []);

  return (
    <div
      // role=banner：等价于顶层 <header> 的语义，但**不能真用 <header>** ——
      // 各打靶脚本用 `document.querySelectorAll('header')` 的**下标**定位
      // 列表栏 / 主区标题栏，多一个 header 会让那些下标整体错位一格。
      role="banner"
      data-titlebar
      data-maximized={maximized ? '1' : undefined}
      aria-label={t('titleBar.label')}
      className="tc-drag flex shrink-0 items-center"
      style={{
        height: 'var(--tc-titlebar-height)',
        backgroundColor: 'var(--tc-titlebar-surface)',
        // 底边线把「应用框架」和「栏目」分开：没有它，左侧导航条 + 列表栏
        // 和这条横条会连成一整片灰，「OPC Agent」就成了悬在「消息」上面的
        // 一行孤零零的字。
        borderBottom: '1px solid var(--tc-divider)',
      }}
    >
      {/* 应用标记兼二级栏开关（方案 A 的「合二为一」版）。
          整格 56×39 就是开关本尊：格子内只有一个图形 —— logo，没有第二枚
          图标、没有箭头占位。标题栏本身是 `-webkit-app-region: drag`，
          index.css 里的 `.tc-drag [role='button']` 会把这一格翻成 no-drag，
          所以点击不会被拖拽层吞掉；代价是这一小段的窗口拖动与双击最大化
          失效 —— 方案 A 已知且接受，其余拖拽区不受影响。
          状态不靠附加图标表达：
            · 展开时 logo 底下那圈 36×32 底片带一档极淡底色（开关「亮着」）；
            · 收起时底片透明，hover 才浮现；
            · hover 在两种状态下都再加深一档，focus-visible 走品牌色 ring；
            · 当前页不可收起时 logo 置灰（grayscale + 降透明）且没有 hover。
          紧凑模式不渲染开关：没有 role / tabIndex / aria，只留一枚静态 logo。 */}
      <span
        {...switchProps}
        data-app-logo-toggle={compact ? undefined : ''}
        className={`
          group relative flex h-full shrink-0 items-center justify-center rounded-md
          transition-colors duration-150
          focus-visible:outline-none focus-visible:ring-2
          focus-visible:ring-[var(--td-brand-color)] focus-visible:ring-offset-1
          before:pointer-events-none before:absolute before:left-1/2 before:top-1/2
          before:h-[32px] before:w-[36px] before:-translate-x-1/2 before:-translate-y-1/2
          before:rounded-lg before:transition-colors before:duration-150
          before:content-['']
          ${compact
            ? ''
            : canCollapseSidebar
              ? `cursor-pointer hover:before:bg-[var(--tc-fill-selected)] ${
                  sidebarCollapsed ? 'before:bg-transparent' : 'before:bg-[var(--tc-fill-hover)]'
                }`
              : 'cursor-default'}
        `}
        // A103：导航条被 6px 内缩之后，应用标记这一格要跟着右移同样的量，
        // 否则「标记 / 导航图标」的中轴会错开 6px。窗口按钮仍在右上角
        // 顶格 —— 控件属于窗口而不是属于栏目。
        style={{ width: railWidth, marginLeft: 'var(--tc-column-gap)' }}
      >

        {/* A94：这里原本铺了一层 `--tc-surface-rail` 的绝对定位色块（A92 加的），
            为的是让导航条从窗口顶端贯到底、不在标题条高度内断开。现在整条标题条
            本身就等于 rail（`--tc-titlebar-surface` → `var(--tc-surface-rail)`），
            再铺一层等于 rail 盖 rail —— 纯冗余，已删。
            删掉之后这 56px 仍是应用标记的定位格：宽度与 NavRail 同宽，
            标记居中，于是「标记 / 导航图标」落在同一条竖轴上。 */}
        {/* 应用标记：银灰金属猫咪徽章（2026-10-29 由「同人卦」换成设计稿位图）。
            与任务栏 / 桌面 / 安装包图标是同一枚设计（都由 build/icon.ico 出）。
            不再铺 `--tc-logo-tile` 底色：位图自带金属亮环与深色内衬，轮廓不依赖底色，
            铺了等于在图上压一个黑白方块。也正因为不用底色，才不再需要
            「界面里随主题反转」那套（旧方案黑底白爻 ↔ 白底黑爻）。
            18px 定位格保持不变 —— 标记与导航图标的中轴对齐依赖它；
            图取 16px 居中，这是这套位图还能辨出「亮环 + 猫脸轮廓」的下限。 */}
        <span
          data-app-logo
          className={`relative flex h-[18px] w-[18px] items-center justify-center transition-[filter,opacity] duration-150 ${
            compact || canCollapseSidebar ? '' : 'opacity-50 grayscale'
          }`}
        >
          <AppLogo size={16} />
        </span>
      </span>
      {/* pl-4 让应用名与左栏标题（PanelHeader 的 px-4）落在同一条竖线上。
          应用名走语义层级第 3 档（14 / 20 / 500）；颜色保持次级 —— 参考图的
          「标题」是弹窗标题，窗口外壳没有应用名可比，只取字号/字重、不取亮度，
          免得窗口顶栏抢走内容的注意力。 */}
      <span
        className="tc-type-item truncate pl-4"
        style={{ color: 'var(--td-text-color-secondary)' }}
      >
        OPC Agent
      </span>

      {/* 三个窗口按钮贴右上角，占满标题条高度 —— 与 Windows 自带控件的
          落点一致（用户不必重新学一个位置）。`ml-auto` 把它们推到最右，
          标题文字再长也不会把按钮挤走。 */}
      <div className="ml-auto flex h-full shrink-0 items-stretch" data-caption-group>
        {popout && chatWindowBridge && (
          <button
            type="button"
            data-popout-pin
            aria-label={pinned ? '取消置顶' : '置顶窗口'}
            aria-pressed={pinned}
            data-tip={pinned ? '取消置顶' : '置顶窗口'}
            onClick={() => {
              void chatWindowBridge.togglePin?.().then(value => {
                if (typeof value === 'boolean') setPinned(value);
              });
            }}
            className="tc-caption-btn flex items-center justify-center"
            style={{ color: pinned ? 'var(--td-brand-color)' : undefined }}
          >
            {pinned ? <PinOff size={13} /> : <Pin size={13} />}
          </button>
        )}
        <CaptionButton action="minimize" label={t('window.minimize')}>
          <Glyph d="M0 5h10" />
        </CaptionButton>
        <CaptionButton action="maximize" label={maximized ? t('window.restore') : t('window.maximize')}>
          {maximized ? (
            // 还原：前面一个实心框 + 后面一个只露左上两笔的框
            <Glyph d="M2.5 2.5H9.5V9.5H2.5V2.5ZM0.5 6.5V0.5H6.5V2.5" />
          ) : (
            <Glyph rect />
          )}
        </CaptionButton>
        <CaptionButton action="close" label={t('window.close')} danger>
          <Glyph d="M0.5 0.5L9.5 9.5M9.5 0.5L0.5 9.5" />
        </CaptionButton>
      </div>
    </div>
  );
}
