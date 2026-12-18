/**
 * 会话独立窗口 + 应用内分栏的接线闸门。
 *
 * 这里刻意只守「跨文件的契约」与不变量，不钉实现字面量：
 *   · 双击 / 拖拽入口与放置区使用同一个 MIME；
 *   · 主进程注册独立窗口 IPC，preload 暴露同名桥；
 *   · 独立窗口跑的是完整 `/chat/:id?popout=1` 路由，不是另一套精简页面；
 *   · 分栏状态不落盘（用户明确要求不跨重启）；
 *   · CI 与 Release 覆盖三系统。
 *
 * 反向探针：--probe=no-dnd / --probe=no-ipc / --probe=persist-layout
 *          / --probe=third-pane（把右栏改回标签数组，必须变红）
 * 注入违规后闸门必须变红，否则说明断言没打到真实契约。
 *
 * 运行：npx tsx scripts/verify-chat-layout.ts
 */
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const probeDnd = process.argv.includes('--probe=no-dnd');
const probeIpc = process.argv.includes('--probe=no-ipc');
const probePersist = process.argv.includes('--probe=persist-layout');
const probeThird = process.argv.includes('--probe=third-pane');

const failures: string[] = [];
let total = 0;
function ok(cond: boolean, label: string, detail?: string) {
  total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

/** 剥注释再判：注释里的旧写法不能把断言喂绿（项目断言纪律） */
function codeOf(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

let app = codeOf(read('src/App.tsx'));
let list = codeOf(read('src/components/ConversationList.tsx'));
const preload = codeOf(read('electron/preload.cjs'));
let main = codeOf(read('electron/main.ts'));
const manager = codeOf(read('electron/chat-windows.ts'));
let layoutHook = codeOf(read('src/hooks/useChatLayout.ts'));
const dnd = codeOf(read('src/lib/chatLayoutDnd.ts'));

if (probeDnd) {
  list = list
    .replace(/onDoubleClick=/g, '')
    .replace(/draggable/g, '')
    .replace(/onSessionPointerDrag/g, 'onNoDrag');
}
if (probeIpc) main = main.replace(/opc:chat-window-open/g, 'opc:unused-window-open');
if (probePersist) layoutHook += '\nlocalStorage.setItem("chatLayout", JSON.stringify(layout));\n';
if (probeThird) layoutHook = layoutHook.replace(
  'secondaryId: string | null;',
  'secondaryId: string | null;\n  tabs: string[];'
);

// 1. 触发入口：单击仍选会话，双击才弹窗；列表项可拖拽
ok(/onDoubleClick/.test(list), '会话列表项有双击处理器');
ok(/onDetach\?\.\(session\.id/.test(list), '双击把会话 id 交给弹窗回调（不是写死当前会话）');
ok(/draggable/.test(list), '会话列表项可拖拽');
ok(/setData\(OPC_SESSION_DND, session\.id\)/.test(list), '拖拽写入统一 MIME');
ok(/onSessionPointerDrag/.test(list) && /beginPointerDrag/.test(app), '长按指针拖拽与落点处理器已接线');
ok(/250/.test(list), '长按阈值存在（区分单击与按住不放）');
ok(/tc-split-empty-drop/.test(app), '首次拖拽时会出现右侧落点（否则无法创建第一组分栏）');
ok(/elementFromPoint/.test(app), '落点用真实命中判定，不靠坐标估算');
ok(/ghostRef\.current\.style\.transform/.test(app), '拖拽浮层直接改 DOM，不触发整树重渲染');
ok(/setProperty\('--tc-primary-width'/.test(app), '分隔条拖动中只改 CSS 变量，松手才写 state');
ok(/data-chat-overflow/.test(read('src/components/GroupChatHeader.tsx')), '群聊头部次要动作可收进溢出菜单');

// 2. MIME 契约：两侧都从同一个常量来，避免一边改字符串后静默失效
const mimeValue = dnd.match(/export const OPC_SESSION_DND = ['"]([^'"]+)['"]/)?.[1];
ok(!!mimeValue && mimeValue.startsWith('application/'), '拖拽 MIME 是自定义 application/* 类型');
ok(/OPC_SESSION_DND/.test(list) && /readDraggedSession|hasSessionDrag/.test(app), '放置区复用同一份拖拽契约');
ok(/data-split-drop="primary"/.test(app) && /data-split-drop="secondary"/.test(app), '左右两个放置区都在场');
ok(/ResizeObserver/.test(app) && /data-stage-narrow/.test(app), '按聊天容器实际宽度切换上下分栏（多屏口径）');
ok(!/max-width: 1100px/.test(read('src/index.css')), '响应式不再只看窗口视口宽度');

// 3. 分栏：永远是左右两格，右栏单会话、无标签栏；重复拖入只替换右栏；状态不落盘
const css = read('src/index.css');
ok(/secondaryId: string \| null/.test(layoutHook), '右栏是单一会话字段');
ok(!/tabs:\s*string\[\]|activeTab|activateTab|closeTab/.test(layoutHook), '布局状态里没有标签数组与标签操作');
ok(!/data-split-tabs|data-split-tab=|tc-split-tabs|tc-split-tab|tc-split-picker/.test(app), '右栏没有标签栏/溢出菜单');
ok(!/tc-split-tabs|tc-split-tab|tc-split-picker/.test(css), '样式表不再保留标签栏规则');
ok(/layout\.setSecondary\(id\)/.test(app), '拖入新会话只替换右栏（不会新增第三个窗格）');
ok(/layout\.closeSecondary/.test(app) && /data-split-close/.test(app), '右栏有一键收起出口');
ok(/sessionIdOverride=\{layout\.secondaryId\}/.test(app), '右栏只渲染当前右栏会话');
ok(/sessionIdOverride/.test(app) && /AppContent embedded/.test(app), '右栏复用完整聊天页面（不是精简版）');
ok(!/MemoryRouter/.test(app), '右栏不嵌套 Router（嵌套会直接渲染崩溃）');
ok(!/localStorage|sessionStorage/.test(layoutHook), '分栏状态不写浏览器存储（不跨重启）');

// 4. 独立窗口：主进程注册、preload 暴露、同会话单窗口、按会话记忆
for (const channel of ['opc:chat-window-open', 'opc:chat-window-toggle-pin', 'opc:chat-window-pinned', 'opc:chat-window-own']) {
  ok(main.includes(`'${channel}'`), `主进程注册 ${channel}`);
  ok(preload.includes(`'${channel}'`), `preload 暴露 ${channel}`);
}
ok(/\/chat\//.test(manager) && /\?popout=1/.test(manager), '独立窗口加载完整聊天路由并带 popout 标记');
ok(/chat-windows\.json/.test(manager), '按会话记忆窗口尺寸/位置/图钉');
ok(/if \(existing && !existing\.isDestroyed\(\)\)/.test(manager), '同一会话重复双击只聚焦已有窗口');
ok(/popout/.test(codeOf(read('src/components/TitleBar.tsx'))), '独立窗口标题栏有图钉入口');
ok(/isPopout\(\)/.test(app), '弹窗身份由主进程 IPC 判定（不只靠 URL query）');
ok(/!embedded && !popout && <NavRail/.test(app), '独立窗口不渲染左侧导航条');
ok(/!popout && !embedded && compact \? handleBackToList/.test(app), '独立窗口不渲染返回按钮');
ok(/chatWindows\.owns\(event\.sender\)/.test(main), '独立窗口与主窗口同享 IPC 信任白名单');

// 5. 生命周期：主窗口关闭不退出应用；只有最后一个窗口关闭才退出
ok(/chatWindows\.size === 0/.test(main), '主窗口关闭时仍保留独立窗口的终端资源');
ok(/!mainWindow \|\| mainWindow\.isDestroyed\(\)/.test(main), 'macOS Dock 激活恢复主窗口（不只看还有没有窗口）');

// 6. 多系统开发与发版
const ci = read('.github/workflows/ci.yml');
const release = read('.github/workflows/release-update.yml');
ok(/macos-latest/.test(ci) && /windows-latest/.test(ci) && /ubuntu-latest/.test(ci), 'CI 覆盖 Windows / macOS / Linux');
ok(/os: \[macos-latest, ubuntu-latest\]/.test(release), 'Release 在 macOS / Linux 上各产平台资产');
ok(fs.existsSync(path.join(root, 'electron-builder.unix.yml')), 'Unix 平台打包配置存在');

if (failures.length > 0) {
  console.error(`✗ verify-chat-layout: ${failures.length}/${total} 失败`);
  for (const item of failures) console.error(`  · ${item}`);
  process.exitCode = 1;
} else {
  console.log(`✓ verify-chat-layout: ${total}/${total} 通过`);
}
