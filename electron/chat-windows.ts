/**
 * 独立聊天窗口（会话弹窗）管理器。
 *
 * 需求边界：
 *   · 只由会话列表的**双击**触发，单击仍走原来的选会话；
 *   · 同一会话严格一个窗口 —— 重复双击只聚焦已有窗口，不新建；
 *   · 每个会话记住自己的尺寸 / 位置 / 图钉状态，重启后恢复；
 *   · 主窗口关闭 / 最小化时独立窗口照常存在；只有用户显式退出应用才一起退出；
 *   · 窗口加载的是**同一个前端路由** `/chat/:id?popout=1`，因此聊天功能完整复用，
 *     这里不做任何「精简版」页面。
 *
 * 为什么单独成文件：main.ts 已经是 1400 行的启动/生命周期中心，窗口注册表、
 * 落盘格式、边界归一化都是可独立测试的纯逻辑，放这里能避免 main.ts 继续膨胀。
 */

import { BrowserWindow, screen, shell, type WebContents } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dataDirPath } from '../server/paths.js';

/** 每个会话一条，按 sessionId 索引。分栏状态刻意不写这里（需求：不跨重启）。 */
interface SavedChatWindow {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  pinned: boolean;
}

interface ChatWindowDeps {
  /** 带端口的应用根地址，形如 http://127.0.0.1:3000 */
  origin: string;
  /** 打包态窗口图标路径（可为空） */
  icon?: string;
  /** preload 的绝对路径 */
  preload: string;
  /** 当前主题下的窗口底色 */
  backgroundColor: string;
  /** 玻璃开启时的透明底色 */
  transparentBackground: string;
  transparent: boolean;
  appIsGlass: boolean;
}

const STORE_PATH = join(dataDirPath, 'chat-windows.json');
const DEFAULT_WIDTH = 820;
const DEFAULT_HEIGHT = 640;
const MIN_WIDTH = 480;
const MIN_HEIGHT = 400;

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readStore(): Map<string, SavedChatWindow> {
  const result = new Map<string, SavedChatWindow>();
  try {
    if (!existsSync(STORE_PATH)) return result;
    const parsed = JSON.parse(readFileSync(STORE_PATH, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) return result;
    for (const raw of parsed) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Partial<SavedChatWindow>;
      if (typeof item.id !== 'string' || !item.id) continue;
      result.set(item.id, {
        id: item.id,
        x: finiteNumber(item.x, NaN),
        y: finiteNumber(item.y, NaN),
        width: Math.max(MIN_WIDTH, finiteNumber(item.width, DEFAULT_WIDTH)),
        height: Math.max(MIN_HEIGHT, finiteNumber(item.height, DEFAULT_HEIGHT)),
        pinned: item.pinned === true,
      });
    }
  } catch {
    /* 坏文件不能挡住开窗：按默认几何继续，下次保存时自然覆盖 */
  }
  return result;
}

class ChatWindowManager {
  private readonly windows = new Map<string, BrowserWindow>();
  private readonly saved = readStore();
  private deps: ChatWindowDeps | null = null;
  private saveTimer: NodeJS.Timeout | null = null;

  configure(deps: ChatWindowDeps): void {
    this.deps = deps;
  }

  /** 只有主窗口和已登记的独立窗口才拿得到 IPC 能力 */
  owns(contents: WebContents | null | undefined): boolean {
    if (!contents) return false;
    for (const win of this.windows.values()) {
      if (!win.isDestroyed() && win.webContents === contents) return true;
    }
    return false;
  }

  /** 找出这个 webContents 对应的会话 id（图钉按钮只管自己那个窗口） */
  sessionIdOf(contents: WebContents | null | undefined): string | null {
    if (!contents) return null;
    for (const [id, win] of this.windows) {
      if (!win.isDestroyed() && win.webContents === contents) return id;
    }
    return null;
  }

  windowOf(contents: WebContents | null | undefined): BrowserWindow | null {
    if (!contents) return null;
    for (const win of this.windows.values()) {
      if (!win.isDestroyed() && win.webContents === contents) return win;
    }
    return null;
  }

  /** 当前仍活着的独立窗口数 */
  get size(): number {
    let count = 0;
    for (const win of this.windows.values()) if (!win.isDestroyed()) count += 1;
    return count;
  }

  has(sessionId: string): boolean {
    const win = this.windows.get(sessionId);
    return !!win && !win.isDestroyed();
  }

  /**
   * 打开（或聚焦）某个会话的独立窗口。
   *
   * sessionId 做白名单校验：它会被拼进 URL，不能让任意字符串（含 `../`、
   * `?`、`#`）改变加载目标。会话 id 是 uuid，这里放宽到常见的 uuid / 短横线
   * 组合，但不允许路径分隔符和查询符。
   */
  open(sessionId: string, title?: string): { ok: boolean; reason?: string } {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
      return { ok: false, reason: 'invalid-session-id' };
    }
    if (!this.deps) return { ok: false, reason: 'not-ready' };

    const existing = this.windows.get(sessionId);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.focus();
      return { ok: true };
    }

    const state = this.saved.get(sessionId);
    const geometry = this.fitGeometry(state);
    const deps = this.deps;
    const win = new BrowserWindow({
      ...geometry,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      // 独立窗口与主窗口用同一套标题栏契约：macOS 保留原生红绿灯，
      // Windows/Linux 用自绘标题条（TitleBar.tsx）。
      frame: process.platform === 'darwin',
      ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const } : {}),
      backgroundColor: deps.transparent ? deps.transparentBackground : deps.backgroundColor,
      ...(deps.appIsGlass && deps.transparent ? { backgroundMaterial: 'acrylic' as const } : {}),
      ...(deps.icon ? { icon: deps.icon } : {}),
      title: typeof title === 'string' && title.trim() ? title.trim() : 'OPC Agent',
      alwaysOnTop: state?.pinned === true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        preload: deps.preload,
      },
    });

    // 独立窗口不是浏览器：外链一律交系统浏览器，内部导航只认本应用 origin。
    win.webContents.setWindowOpenHandler(details => {
      if (/^https?:\/\//i.test(details.url)) void shell.openExternal(details.url);
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, url) => {
      try {
        if (new URL(url).origin !== new URL(deps.origin).origin) event.preventDefault();
      } catch {
        event.preventDefault();
      }
    });

    const persist = () => this.scheduleSave();
    win.on('moved', persist);
    win.on('resized', persist);
    // 与 main.ts 的 pushWindowState 同源：标题栏的 maximize/restore 字形靠它切换。
    const pushState = () => {
      if (!win.isDestroyed()) {
        win.webContents.send('opc:window-state', { maximized: win.isMaximized() });
      }
    };
    win.on('maximize', pushState);
    win.on('unmaximize', pushState);
    win.on('enter-full-screen', pushState);
    win.on('leave-full-screen', pushState);
    win.on('close', () => {
      this.capture(win, sessionId);
      this.scheduleSave();
    });
    win.on('closed', () => {
      this.windows.delete(sessionId);
    });

    this.windows.set(sessionId, win);
    const url = `${deps.origin.replace(/\/$/, '')}/chat/${encodeURIComponent(sessionId)}?popout=1`;
    void win.loadURL(url);
    return { ok: true };
  }

  /** 切图钉：返回切换后的状态。找不到窗口返回 null。 */
  togglePin(sessionId: string): boolean | null {
    const win = this.windows.get(sessionId);
    if (!win || win.isDestroyed()) return null;
    const next = !win.isAlwaysOnTop();
    win.setAlwaysOnTop(next);
    const saved = this.saved.get(sessionId) ?? {
      id: sessionId,
      x: NaN,
      y: NaN,
      width: DEFAULT_WIDTH,
      height: DEFAULT_HEIGHT,
      pinned: false,
    };
    saved.pinned = next;
    this.saved.set(sessionId, saved);
    this.scheduleSave();
    return next;
  }

  isPinned(sessionId: string): boolean {
    const win = this.windows.get(sessionId);
    if (win && !win.isDestroyed()) return win.isAlwaysOnTop();
    return this.saved.get(sessionId)?.pinned === true;
  }

  /** 主题切换时同步所有独立窗口的底色 */
  setBackgroundColor(color: string): void {
    if (!this.deps) return;
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) win.setBackgroundColor(this.deps.transparent ? this.deps.transparentBackground : color);
    }
  }

  /** 把所有窗口的几何/图钉同步推送给渲染层（标题栏按钮状态用） */
  broadcastWindowState(): void {
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) {
        win.webContents.send('opc:window-state', { maximized: win.isMaximized() });
      }
    }
  }

  /** 应用退出时立即落盘，不等待 debounce */
  saveAll(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    for (const [id, win] of this.windows) {
      if (!win.isDestroyed()) this.capture(win, id);
    }
    try {
      mkdirSync(dirname(STORE_PATH), { recursive: true });
      const items = Array.from(this.saved.values());
      writeFileSync(STORE_PATH, `${JSON.stringify(items, null, 2)}\n`, 'utf8');
    } catch (err) {
      console.error('[ChatWindows] 保存窗口状态失败:', (err as Error).message);
    }
  }

  closeAll(): void {
    this.saveAll();
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) win.close();
    }
  }

  private capture(win: BrowserWindow, sessionId: string): void {
    if (win.isDestroyed()) return;
    const bounds = win.getBounds();
    const state = this.saved.get(sessionId) ?? {
      id: sessionId,
      x: NaN,
      y: NaN,
      width: DEFAULT_WIDTH,
      height: DEFAULT_HEIGHT,
      pinned: false,
    };
    state.x = bounds.x;
    state.y = bounds.y;
    state.width = Math.max(MIN_WIDTH, bounds.width);
    state.height = Math.max(MIN_HEIGHT, bounds.height);
    state.pinned = win.isAlwaysOnTop();
    this.saved.set(sessionId, state);
  }

  /** 记住的位置可能已接了外接屏又拔掉 —— 不在任何屏幕上的窗口要拉回主屏。 */
  private fitGeometry(state: SavedChatWindow | undefined): Electron.Rectangle {
    const width = Math.max(MIN_WIDTH, state?.width ?? DEFAULT_WIDTH);
    const height = Math.max(MIN_HEIGHT, state?.height ?? DEFAULT_HEIGHT);
    const displays = screen.getAllDisplays();
    const candidate = {
      x: finiteNumber(state?.x, NaN),
      y: finiteNumber(state?.y, NaN),
      width,
      height,
    };
    const visible = displays.some(d => {
      const area = d.workArea;
      return candidate.x + 80 < area.x + area.width
        && candidate.x + candidate.width - 80 > area.x
        && candidate.y + 40 < area.y + area.height
        && candidate.y + candidate.height - 40 > area.y;
    });
    if (visible && Number.isFinite(candidate.x) && Number.isFinite(candidate.y)) return candidate;

    const work = screen.getPrimaryDisplay().workArea;
    return {
      x: Math.round(work.x + (work.width - width) / 2),
      y: Math.round(work.y + (work.height - height) / 2),
      width,
      height,
    };
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      // 只写状态，不关窗口 —— 拖动过程中频繁落盘没必要。
      try {
        mkdirSync(dirname(STORE_PATH), { recursive: true });
        writeFileSync(STORE_PATH, `${JSON.stringify(Array.from(this.saved.values()), null, 2)}\n`, 'utf8');
      } catch (err) {
        console.error('[ChatWindows] 保存窗口状态失败:', (err as Error).message);
      }
    }, 300);
  }
}

export const chatWindows = new ChatWindowManager();
