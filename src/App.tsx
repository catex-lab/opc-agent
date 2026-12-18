/**
 * 应用外壳与路由（批次 3.2）：状态在 hooks/useAppState.ts，空态在 components/MainEmptyState.tsx。
 */

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Routes, Route } from "react-router-dom";
import { Plus, X, GripVertical } from "lucide-react";
import {  } from "./hooks/useSessions";
import {  } from "./hooks/useModels";
import { emitCredentialsChanged } from "./lib/credentialEvents";
import { NavRail } from "./components/NavRail";
import { KnowledgeBasePanel } from "./components/kb/KnowledgeBasePanel";
import { TitleBar } from "./components/TitleBar";
import { CursorGlow } from "./components/CursorGlow";
import { UpdateReminder } from "./components/UpdateReminder";
import { DataSafetyBanner } from "./components/DataSafetyBanner";
import { UpgradeNoticePanel } from "./components/UpgradeNoticePanel";
import { ConversationList } from "./components/ConversationList";
import { ContactsPanel } from "./components/ContactsPanel";
import { ProjectPanel } from "./components/ProjectPanel";
import { ProjectDetail } from "./components/ProjectDetail";
import { ExtensionPanel } from "./components/ExtensionPanel";
import { ExtensionDetail } from "./components/ExtensionDetail";
import { SidebarResizer } from "./components/SidebarResizer";
import { AgentDetailPanel } from "./components/AgentDetailPanel";
import { ChatHeader } from "./components/ChatHeader";
import { WorkspacePanel } from "./components/WorkspacePanel";
import { SettingsPage } from "./components/SettingsPage";
import {  } from "./utils/formatUsage";
import {  } from "./utils/messageBlocks";
import { api } from "./api";
import { useAppState } from './hooks/useAppState';
import { useChatLayout } from './hooks/useChatLayout';
import { hasSessionDrag, readDraggedSession } from './lib/chatLayoutDnd';
import { headerContextUsageOf } from './utils/contextUsage';
import { MainEmptyState } from './components/MainEmptyState';

/**
 * ChatPage 按需加载。
 *
 * 它连带引入 ChatMessages → ChatMarkdown → cherry-markdown，
 * 而 cherry-markdown 又把 mermaid / katex / highlight.js 一起拖进来，
 * 实测这条链占整个 bundle 的 **2 MB 以上**（gzip 后约 600 kB）。
 *
 * 但这些只有「真的在看消息」时才需要。用户打开应用先看到的是
 * 空态页或新建对话页 —— 那时候花 2 MB 去加载一个 markdown 渲染器是纯浪费。
 *
 * 打包态由 Electron 用 `http://127.0.0.1` 托管 dist，chunk 就是普通 HTTP
 * 请求，本地回环下延迟可忽略，所以这次拆分不会让用户感到「点了要等一下」。
 */
const ChatPage = lazy(() =>
  import('./pages/ChatPage').then(m => ({ default: m.ChatPage }))
);

function App() {
  return (
    <Routes>
      <Route path="/" element={<AppContent />} />
      <Route path="/chat/:sessionId" element={<AppContent />} />
      {/* A119：项目视图的深链。`/projects` = 只开列表栏、没选项目；
          `/projects/:projectId` = 连详情一起打开。刷新与前进/后退都能还原。 */}
      <Route path="/projects" element={<AppContent />} />
      <Route path="/projects/:projectId" element={<AppContent />} />
      {/* A164：扩展视图的深链。`/extensions` = 只开列表栏；
          `/extensions/skill/:name` / `/extensions/mcp/:name` = 连详情一起打开。
          kind 放在路径里而不是 query：它和 name 一起才唯一确定一条扩展
          （技能与 MCP 是两个命名空间，同名不冲突）。 */}
      <Route path="/extensions" element={<AppContent />} />
      <Route path="/extensions/:extKind/:extName" element={<AppContent />} />
      <Route path="/settings" element={<AppContent />} />
    </Routes>
  );
}

function AppContent({
  embedded = false,
  sessionIdOverride = null,
}: {
  embedded?: boolean;
  /** 分栏右栏用：不嵌套 Router，直接指定这一栏要看的会话 */
  sessionIdOverride?: string | null;
}) {
  const {
    navigate,
    isSettingsPage,
    nav,
    setNav,
    projects,
    projectsLoading,
    projectsError,
    selectedProjectId,
    fetchProjects,
    setDetailAgentId,
    orchestrationAutoOpen,
    contactsKeyword,
    setContactsKeyword,
    contactsNoMatch,
    setContactsNoMatch,
    ext,
    selectedExt,
    setSelectedExt,
    extDetail,
    reloadExtDetail,
    reloadExtList,
    toggleExtEnabled,
    toggleExtKindEnabled,
    workspaceOpen,
    toggleWorkspace,
    toggleSidebarCollapsed,
    preference,
    setPreference,
    compact,
    customAgents,
    addAgent,
    updateAgent,
    deleteAgent,
    selectedModel,
    fetchModels,
    registry,
    upgradeStatus,
    handleProbeAgent,
    handleCheckUpdate,
    kbOpen,
    setKbOpen,
    kbGlobalScope,
    setKbGlobalScope,
    kbAnchorSession,
    openKnowledgeBase,
    legacyAgents,
    updateState,
    updateReminderOpen,
    setUpdateReminderOpen,
    updateVisible,
    updateBlocked,
    currentAgent,
    detailAgent,
    currentScenario,
    configuredModels,
    setModelsEpoch,
    activeModels,
    activeModelSource,
    handleProbeModel,
    updateCurrentSessionModel,
    handleDeleteSession,
    handleExportSession,
    handleSelectSession,
    handleSelectProject,
    handleSelectExtension,
    handleDeleteExtension,
    handleBackToExtensions,
    handleImportExtensions,
    handleAddProject,
    handleNewSessionInProject,
    handleRenameProject,
    handleDeleteProject,
    handleBranch,
    handleCheckpointRollback,
    handleCreateCheckpoint,
    handleForkSession,
    handleAdoptSession,
    handleAddContacts,
    handleStartChatWith,
    handleRebindAgent,
    handleNavigate,
    handleOpenSettings,
    handleOpenCredential,
    handleCloseSettings,
    handleAddProvider,
    handleDeleteCustomAgent,
    handleHideBuiltinAgent,
    handleShowBuiltinAgent,
    upsertGroupMessage,
    handleOrchestrationChange,
    handleMembersChange,
    handleRenameGroup,
    handleRenameGroupById,
    getAgentPinForContacts,
    handleCreateGroup,
    permissionMode,
    setPermissionMode,
    showContent,
    showColumn,
    drawerWorkspace,
    showWorkspace,
    handleBackToList,
    selectedProject,
    projectSessions,
    canCollapseSidebar,
    collapsedSidebar,
    clearSessionMessages,
    currentSession,
    currentSessionId,
    getActiveRunId,
    handleStop,
    inputValue,
    isLoading,
    isMessagesLoaded,
    loadOlderMessages,
    regenerate,
    resolveResumeConfirm,
    resumePrompt,
    runningIds,
    sendMessage,
    sessions,
    setInputValue,
    setSessionAdditionalDirectories,
    setSessionCwd,
    setSessionPinned,
    setSessionReasoningEffort,
    setSessions,
  } = useAppState(sessionIdOverride);

  /**
   * 应用内分栏状态（不跨重启）。独立聊天窗里的那一整份 AppContent 不会用到
   * 分栏，但 hook 规则要求无条件调用 —— 它只是几个 useState，没有副作用。
   */
  const layout = useChatLayout();
  const [dragOverPane, setDragOverPane] = useState<'primary' | 'secondary' | null>(null);
  const [splitPickerOpen, setSplitPickerOpen] = useState(false);
  const [splitTabMenuOpen, setSplitTabMenuOpen] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);
  /** 最近一次由本组件主动指定的左栏会话，用来区分「URL 变了」与「我们正在改 URL」 */
  const primaryIntent = useRef<string | null>(null);
  const [popoutByIpc, setPopoutByIpc] = useState(false);
  const [stageNarrow, setStageNarrow] = useState(false);
  // 只存「在拖谁」，不存坐标。坐标每帧走 DOM ref 直接改 transform，
  // 避免 pointermove 每次都重渲染两个 ChatPage（那正是拖动闪动的来源）。
  const [pointerDrag, setPointerDrag] = useState<{ id: string; title: string } | null>(null);
  const dragStartPointRef = useRef({ x: 0, y: 0 });
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const endPointerDragRef = useRef<(() => void) | null>(null);

  /**
   * 弹窗身份以主进程注册表为准，URL 上的 ?popout=1 只用于首帧。
   * 只认 URL 会在路由/服务器把 query 丢掉时把弹窗误判成主窗口 —— 现象正是
   * 「弹出来的窗口仍有导航条，也没有图钉按钮」。
   */
  useEffect(() => {
    if (embedded) return;
    const bridge = (window as unknown as {
      opc?: { chatWindow?: { isPopout(): Promise<boolean> } };
    }).opc?.chatWindow;
    if (!bridge?.isPopout) return;
    void bridge.isPopout().then(value => {
      if (value === true) setPopoutByIpc(true);
    }).catch(() => { /* 浏览器开发态没有桥，按 URL 判断即可 */ });
  }, [embedded]);

  const popout = !embedded && (
    (typeof window !== 'undefined'
      && new URLSearchParams(window.location.search).has('popout'))
    || popoutByIpc
  );

  // 多屏场景下 CSS 视口宽度不等于聊天区宽度：用容器自己的宽度决定横/纵分栏。
  useEffect(() => {
    if (embedded) return;
    const el = stageRef.current;
    if (!el) return;
    // 1080 窗口里聊天区仍有 ~780px，足够左右各一条会话；只有真的窄到
    // 两栏都放不下输入框时（<760px）才改成上下排列。
    const update = () => setStageNarrow(el.clientWidth < 760);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [embedded, currentSession?.id, layout.split]);

  const selectAsPrimary = useCallback((id: string) => {
    primaryIntent.current = id;
    layout.setPrimary(id);
    layout.focusPane('primary');
  }, [layout.setPrimary, layout.focusPane]);

  // URL 是左栏的真相来源：浏览器前进/后退、列表单击都会改它，左栏必须跟上。
  // 但「拖到左栏」是我们先改 state 再改 URL，若不留意图标记，这个 effect
  // 会在导航落地前把左栏拉回旧会话 —— 现象是拖过去又弹回来。
  useEffect(() => {
    if (embedded || !currentSessionId) return;
    if (primaryIntent.current === currentSessionId) return;
    primaryIntent.current = currentSessionId;
    layout.setPrimary(currentSessionId);
    layout.focusPane('primary');
  }, [embedded, currentSessionId, layout.setPrimary, layout.focusPane]);

  // 会话被删掉时把分栏里的引用一起摘掉，否则右栏会停在一条已消失的会话上。
  useEffect(() => {
    if (embedded) return;
    const alive = new Set(sessions.map(session => session.id));
    const stale = [layout.primaryId, ...layout.tabs].filter(
      (id): id is string => !!id && !alive.has(id)
    );
    if (stale.length > 0) layout.removeSessions(stale);
  }, [embedded, sessions, layout.primaryId, layout.tabs, layout.removeSessions]);

  const detachSession = useCallback((sessionId: string, title?: string) => {
    const bridge = (window as unknown as {
      opc?: { chatWindow?: { open(id: string, name?: string): Promise<{ ok: boolean }> } };
    }).opc?.chatWindow;
    if (!bridge?.open) return;
    void bridge.open(sessionId, title).then(result => {
      if (!result?.ok) console.warn('[ChatWindow] 打开独立窗口失败', sessionId);
    });
  }, []);

  /**
   * 两种拖法（原生拖放 / 长按指针）共用的落点执行路径。
   *
   * 用户的心智模型是「把会话拖进聊天区 = 并列」，不是「拖到某个精确的小条」。
   * 所以只要落在整个聊天舞台内（无论命中左栏还是右侧提示区），都新增右栏标签；
   * 只有拖的正是当前左栏会话时才什么都不做（避免自己并列自己）。
   */
  const dropSession = useCallback((_pane: 'primary' | 'secondary', id: string) => {
    setDragOverPane(null);
    if (id === layout.primaryId) {
      layout.focusPane('primary');
      return;
    }
    layout.addTab(id);
  }, [layout.addTab, layout.primaryId, layout.focusPane]);

  const onStageDragOver = useCallback((pane: 'primary' | 'secondary', e: React.DragEvent) => {
    if (!hasSessionDrag(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (dragOverPane !== pane) setDragOverPane(pane);
  }, [dragOverPane]);

  const onStageDrop = useCallback((pane: 'primary' | 'secondary', e: React.DragEvent) => {
    if (!hasSessionDrag(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    const id = readDraggedSession(e.dataTransfer);
    if (id) dropSession(pane, id);
  }, [dropSession]);

  /**
   * 长按/指针拖拽：原生 HTML5 拖放在触摸板与某些无边框窗口里不稳定，
   * 用户「按住会话不放」时必须有反馈并能落进右栏。落点用 elementFromPoint
   * 实测命中，不靠坐标估算 —— 多屏 / 不同 DPI 下像素换算并不可靠。
   */
  const beginPointerDrag = useCallback((
    id: string,
    title: string,
    point: { x: number; y: number }
  ) => {
    endPointerDragRef.current?.();
    dragStartPointRef.current = point;
    setPointerDrag({ id, title });

    const move = (event: PointerEvent) => {
      // 跟手浮层直接改 DOM，不进 React state：两个 ChatPage 不会跟着重渲染。
      if (ghostRef.current) {
        ghostRef.current.style.transform =
          `translate3d(${event.clientX + 12}px, ${event.clientY + 12}px, 0)`;
      }
      const target = document.elementFromPoint(event.clientX, event.clientY);
      const zone = target?.closest('[data-split-drop]') as HTMLElement | null;
      const pane = zone?.dataset.splitDrop === 'primary' || zone?.dataset.splitDrop === 'secondary'
        ? zone.dataset.splitDrop
        : null;
      setDragOverPane(pane);
    };
    const up = (event: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      endPointerDragRef.current = null;
      setPointerDrag(null);
      setDragOverPane(null);
      const target = document.elementFromPoint(event.clientX, event.clientY);
      const zone = target?.closest('[data-split-drop]') as HTMLElement | null;
      if (zone?.dataset.splitDrop === 'primary' || zone?.dataset.splitDrop === 'secondary') {
        dropSession(zone.dataset.splitDrop as 'primary' | 'secondary', id);
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    endPointerDragRef.current = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      endPointerDragRef.current = null;
    };
  }, [dropSession]);

  useEffect(() => () => endPointerDragRef.current?.(), []);

  const startResize = useCallback((e: React.PointerEvent) => {
    if (!stageRef.current) return;
    e.preventDefault();
    const rect = stageRef.current.getBoundingClientRect();
    let lastPercent = layout.primaryWidth;
    const move = (event: PointerEvent) => {
      lastPercent = ((event.clientX - rect.left) / rect.width) * 100;
      // 拖动中只改 CSS 变量，不触发 React 重渲染；松手才写回 state。
      stageRef.current?.style.setProperty('--tc-primary-width', `${lastPercent}%`);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      layout.setPrimaryWidth(lastPercent);
    };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }, [layout.primaryWidth, layout.setPrimaryWidth]);

  return (
    /*
     * 纵向两段：自绘标题栏（40px 固定）+ 三栏主体。
     *
     * 标题栏**不在**三栏里，而是压在它们上面横贯整窗 —— 这样它才能盖住
     * 系统画的那三个窗口控件（`titleBarOverlay` 画在页面之上、右上角），
     * 而左侧的导航条与列表栏从它下面开始。见 TitleBar.tsx 的注释。
     *
     * 主体必须 `min-h-0 flex-1`：flex 子项默认 `min-height: auto`，
     * 消息列表一旦变长就会把整行撑出视口，`h-screen` 也拦不住。
     */
    <div className={embedded ? 'flex h-full w-full flex-col overflow-hidden' : 'flex h-screen w-screen flex-col overflow-hidden'}>
      {!embedded && (
        <TitleBar
          compact={compact}
          sidebarCollapsed={collapsedSidebar}
          canCollapseSidebar={canCollapseSidebar}
          onToggleSidebar={toggleSidebarCollapsed}
          popout={popout}
        />
      )}
      {/* 启动发现 chat.db 损坏被隔离时的横幅（P0-10）：只在本次启动隔离过时出现 */}
      {!embedded && <DataSafetyBanner onOpenSettings={handleOpenSettings} />}
      {/* 跟随鼠标的玻璃反光。固定定位 + `pointer-events: none`，不参与布局；
          只在窗口真有 acrylic 材质时（`data-opc-glass=1`）才亮，见组件注释。 */}
      {!embedded && <CursorGlow />}

      <div
        className="relative flex min-h-0 flex-1 overflow-hidden"
        style={{
          backgroundColor: 'var(--tc-surface-content)',
          // A103（需求）：全局各栏微圆角。两件事必须一起做才看得见圆角 ——
          //   ① 这一层加 6px 内缩：最左/最右的栏不再顶到窗口边，圆角处露出的
          //      是这块画布（内容面白）而不是被窗口裁掉；
          //   ② `gap` 让栏与栏之间留缝：紧贴的两块圆角只会拼出一个梭形缺口。
          // 画布沿用内容面白，不引入第五种表面色 —— 消息区本来就是这块白，
          // 栏目是浮在它上面的几张圆角卡片。
          padding: embedded ? 0 : 'var(--tc-column-gap)',
          gap: embedded ? 0 : 'var(--tc-column-gap)',
        }}
      >
        {/* 最左：功能导航条。嵌入分栏的那一整份应用只需要聊天列 */}
        {!embedded && !popout && <NavRail
          active={isSettingsPage ? 'settings' : nav}
          onNavigate={handleNavigate}
          onOpenSettings={handleOpenSettings}
          onOpenKnowledge={openKnowledgeBase}
          knowledgeDisabled={!kbAnchorSession}
          compact={compact}
          updatePhase={updateVisible ? updateState.phase : undefined}
          onOpenUpdateReminder={() => setUpdateReminderOpen(true)}
          noticeUnread={upgradeStatus.unreadCount}
          onOpenNotices={() => upgradeStatus.setNoticePanelOpen(true)}
        />}

        {/* C1：全局知识库面板。与会话头里的入口共用一套组件与状态语义，
            区别只在于锚点会话由 App 决定。 */}
        {!embedded && kbAnchorSession && (
          <KnowledgeBasePanel
            open={kbOpen}
            sessionId={kbAnchorSession.id}
            sessionTitle={kbAnchorSession.title || '新对话'}
            scope={kbGlobalScope}
            onScopeChange={setKbGlobalScope}
            onClose={() => setKbOpen(false)}
          />
        )}

        {/* A37：设置不再替换主内容，而是浮在它上面（见下面的弹窗）。
            主界面继续渲染 —— 遮罩后面能看见原来的会话，关掉就接着看。 */}
        <>
          {/* 中间：会话列表 / 项目 / 通讯录。单栏模式下与内容区互斥；
              收起二级栏后整块不渲染，主区 flex-1 自动补位（图标栏 56px 不动）。 */}
            {!embedded && !popout && showColumn && !collapsedSidebar && (nav === 'chats' ? (
              <ConversationList
                sessions={sessions}
                currentSessionId={currentSessionId}
                runningIds={runningIds}
                getAgent={registry.getAgent}
                onAddContacts={handleAddContacts}
                onSelect={id => {
                  selectAsPrimary(id);
                  handleSelectSession(id);
                }}
                onDetach={detachSession}
                onSessionPointerDrag={beginPointerDrag}
                onDelete={handleDeleteSession}
                onTogglePin={setSessionPinned}
                onExport={handleExportSession}
                compact={compact}
                agents={registry.agents}
                groups={sessions.filter(s => s.kind === 'group')}
                onCreateGroup={handleCreateGroup}
                onSelectGroup={handleSelectSession}
              />
            ) : nav === 'projects' ? (
              <ProjectPanel
                projects={projects}
                loading={projectsLoading}
                error={projectsError}
                selectedId={selectedProjectId}
                onSelect={handleSelectProject}
                onAdd={handleAddProject}
                onRefresh={fetchProjects}
                compact={compact}
              />
            ) : nav === 'extensions' ? (
              <ExtensionPanel
                items={ext.items}
                stats={ext.stats}
                loading={ext.loading}
                importing={ext.importing}
                error={ext.error}
                selected={selectedExt}
                onSelect={handleSelectExtension}
                onImport={() => void handleImportExtensions()}
                onRefresh={() => void reloadExtList()}
                onToggleEnabled={(kind, name, enabled) => void toggleExtEnabled(kind, name, enabled)}
                onToggleKindEnabled={(kind, enabled) => void toggleExtKindEnabled(kind, enabled)}
                compact={compact}
              />
            ) : (
              <ContactsPanel
                agents={registry.agents}
                hiddenAgents={registry.hiddenAgents}
                comingSoon={registry.comingSoon}
                loading={registry.loading}
                probing={registry.probing}
                error={registry.error}
                onProbe={registry.probe}
                onHideAgent={handleHideBuiltinAgent}
                onShowAgent={handleShowBuiltinAgent}
                onCanary={registry.canaryAll}
                onCreateGroup={handleCreateGroup}
                onViewDetail={setDetailAgentId}
                getAgent={registry.getAgent}
                groups={sessions.filter(s => s.kind === 'group')}
                onSelectGroup={handleSelectSession}
                getAgentPin={getAgentPinForContacts}
                onTogglePinGroup={setSessionPinned}
                onRenameGroup={handleRenameGroupById}
                onDeleteGroup={handleDeleteSession}
                compact={compact}
                onOpenCredential={handleOpenCredential}
                onAddProvider={handleAddProvider}
                keyword={contactsKeyword}
                onKeywordChange={setContactsKeyword}
                onNoMatchChange={setContactsNoMatch}
              />
            ))}

            {/* 列表栏与内容区之间的宽度拖拽手柄。
                只在宽屏、且列表栏真的在场时渲染 —— 单栏模式下两栏互斥，
                中间没有缝可拖。手柄自己用负边距把 5px 的占位抵掉，所以
                渲染它不会让主内容右移、也不会在接缝处露一条异色竖带
                （见 SidebarResizer.tsx 的「手柄不占布局宽度」）。 */}
            {!embedded && !popout && showColumn && !compact && !collapsedSidebar && <SidebarResizer />}

            {/* 右侧：会话内容。
                A103：这一层**不再自己铺底色** —— 底色交给里面的聊天列，
                这样「聊天列 / 工作区」之间才能露出 6px 缝（露的是外层画布的白），
                两块的圆角才都看得见。main 只是定位容器。 */}
            {showContent || !compact ? (
              <main
                className="flex min-w-0 flex-1 flex-col"
                data-embedded={embedded ? '1' : undefined}
              >
                {nav === 'projects' ? (
                  selectedProject ? (
                    <ProjectDetail
                      project={selectedProject}
                      sessions={projectSessions}
                      agents={registry.agents}
                      onOpenSession={handleSelectSession}
                      onNewSession={handleNewSessionInProject}
                      onRename={handleRenameProject}
                      onDelete={handleDeleteProject}
                      onBack={compact ? () => handleSelectProject(null) : undefined}
                      compact={compact}
                    />
                  ) : (
                    /* 项目栏但一个都没选中：列表栏已经在说「还没有项目」，
                       这里只交代一句「右边是什么」，不留一整块纯白。
                       S4-1（审查报告）：零项目时右栏不再重复一遍空态，
                       只留一句前瞻引导；有项目后这句话换回「选一个项目」。 */
                    <div
                      className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2"
                      style={{
                        backgroundColor: 'var(--tc-surface-content)',
                        borderRadius: 'var(--tc-column-radius)',
                      }}
                      data-project-detail-empty
                    >
                      <p className="text-body-lg" style={{ color: 'var(--td-text-color-secondary)' }}>
                        {projects.length === 0 ? '选一个目录后，这里会显示它的会话' : '选一个项目'}
                      </p>
                      {projects.length > 0 && (
                        <p className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                          左侧点一个项目，这里会显示它的记忆与全部会话
                        </p>
                      )}
                    </div>
                  )
                ) : nav === 'extensions' ? (
                  /* A164：扩展详情。**不判 selectedExt 是否为空** —— 组件自己
                     会渲染空态（「选一个扩展」），比在这里再写一份空态少一处漂移。
                     窄屏下 showContent 为 false 时这块整段不渲染，所以空态
                     不会把列表栏顶掉。 */
                  <ExtensionDetail
                    item={extDetail.item}
                    targets={extDetail.targets}
                    allTargets={ext.targets}
                    matrixStates={ext.matrixStates}
                    agents={registry.agents}
                    loading={extDetail.loading}
                    error={extDetail.error}
                    /* S5-1：零条目时右栏不再说「选一个扩展」（左侧一条都没有，
                       没得选），改说前瞻引导。列表是否有货由这里递下去。 */
                    hasItems={ext.items.length > 0}
                    onReload={() => void reloadExtDetail()}
                    onBack={compact ? handleBackToExtensions : undefined}
                    onSaved={() => void reloadExtList()}
                    onDeleted={() => {
                      setSelectedExt(null);
                      navigate('/extensions', { replace: true });
                    }}
                    onDelete={handleDeleteExtension}
                  />
                ) : detailAgent ? (
                  // 资料页自带的 onBack 清掉 detailAgent，单栏模式下这就等于
                  // 「回到通讯录列表」（showContent 变 false），无需另开一个返回口。
                  <AgentDetailPanel
                    agent={detailAgent}
                    onBack={() => setDetailAgentId(null)}
                    onStartChat={handleStartChatWith}
                    // A68：同族关系里的名字可直接跳到那条资料（例如 Kimi ⇄ Kimi Code CLI）。
                    // 只换 detailAgentId，不碰会话 —— 资料页是只读的，跳转无副作用。
                    onSelectAgent={setDetailAgentId}
                    onReprobe={handleProbeAgent}
                    probing={registry.probingIds.has(detailAgent.id)}
                    probeFeedback={registry.probeFeedback[detailAgent.id]}
                    onCheckUpdate={handleCheckUpdate}
                    checkingUpdate={registry.checkingIds.has(detailAgent.id)}
                    onOpenCredential={handleOpenCredential}
                    onDeleteCustom={handleDeleteCustomAgent}
                    onHideBuiltin={handleHideBuiltinAgent}
                    onAvatarChanged={registry.load}
                    onRequestRefresh={registry.load}
                    upgrading={upgradeStatus.isUpgrading(detailAgent.id)}
                    onUpgradeStarted={upgradeStatus.refresh}
                  />
                ) : currentSession ? (
                  /* A103：gap 让「聊天列 / 工作区」之间留缝；两块各自圆角，
                     缝里露出的是外层画布（内容面白）。
                     min-w-0 不可省 —— 长标题/长行文本会把 flex 子项顶宽，
                     聊天列不会收缩，面板会被挤出视口。 */
                  <div
                    ref={stageRef}
                    className="tc-chat-stage relative flex min-h-0 min-w-0 flex-1 flex-row"
                    data-stage-narrow={stageNarrow ? '1' : undefined}
                    style={{
                      gap: layout.split ? 8 : 'var(--tc-column-gap)',
                      '--tc-primary-width': `${layout.primaryWidth}%`,
                    } as React.CSSProperties}
                  >
                    {/* 左栏。它跟 URL 同源；拖会话到这里会替换左栏并清掉右栏同名标签。 */}
                    <div
                      className="tc-chat-primary tc-split-drop flex min-h-0 min-w-0 flex-col"
                      data-split-drop="primary"
                      data-drop-active={dragOverPane === 'primary' ? '1' : undefined}
                      style={{ flex: layout.split ? '0 0 var(--tc-primary-width, 52%)' : '1 1 0%' }}
                      onDragOver={e => onStageDragOver('primary', e)}
                      onDragLeave={() => setDragOverPane(null)}
                      onDrop={e => onStageDrop('primary', e)}
                      onPointerDown={() => layout.focusPane('primary')}
                    >
                    {/* 聊天列。单独套一层而不是让 header/ChatPage 直接当 main 的子节点：
                        右侧工作区面板要作为**兄弟列**并排，横向容器必须在这一层。 */}
                    <div
                      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                      data-tc-column="chat"
                      style={{
                        // A103：聊天列自己扛内容面底色 + 圆角。它现在是浮在白色
                        // 画布上的一张圆角卡片 —— 顶上的会话头部（chrome 灰）
                        // 因此有了可见的圆角上沿，消息区保持纯白。
                        backgroundColor: 'var(--tc-surface-content)',
                        borderRadius: 'var(--tc-column-radius)',
                      }}
                    >
                      {/*
                        群聊用自己的头部（成员堆叠 + 编排模式），由 ChatPage 内部渲染；
                        一对一才用 ChatHeader。两套头部都基于同一个 PanelHeader，
                        规格统一，差别只在往槽位里填什么。
                      */}
                      {currentSession.kind !== 'group' && (
                        <ChatHeader
                          agent={currentAgent}
                          fallbackTitle={currentSession.title || '新对话'}
                          isLoading={isLoading}
                          // N-1（审查报告）：新建会话页顶栏不再预选 Agent ——
                          // 空壳会话虽然建时就绑了默认 Agent，但用户还没选，
                          // 顶栏顶着「Codex ● 在线」而正文却说「选择一个 Agent」，
                          // 自相矛盾。只改**初始显示态**（消息仍为空时显示「新会话」），
                          // 不改选择逻辑：首条消息发出后恢复正常头部。
                          isNewChatShell={
                            isMessagesLoaded(currentSession.id) &&
                            currentSession.messages.length === 0
                          }
                          scenario={currentScenario}
                          // M5：上下文占用条。数据与消息流同源（messageBlocks →
                          // lastContextUsage），拿不到分母时头部不画条。
                          contextUsage={headerContextUsageOf(currentSession.messages ?? [])}
                          // A63：工作区徽标（方案二）。群聊有自己的头部，
                          // 那里不放工作区 —— 群成员各有各的 cwd，单个徽标
                          // 会谎报一个不存在的「共同工作目录」。
                          cwd={currentSession.cwd}
                          onCwdChange={cwd => void setSessionCwd(currentSession.id, cwd)}
                          // C4 补口：打检查点。这个头部本身只在非群聊时渲染
                          // （群聊有自己的头部，且群聊没有单一 cwd 语义，
                          // 与回滚同一道闸）；再要求已绑工作目录 —— 没绑目录
                          // 时后端必然 400，摆一个点了必报错的按钮就是假控件。
                          onCreateCheckpoint={
                            currentSession.cwd
                              ? () => void handleCreateCheckpoint()
                              : undefined
                          }
                          // A77：工作区面板开关。窄屏（≤900）下它是一个浮层
                          // 抽屉（C2），不再是「点了没反应的假控件」。
                          workspaceOpen={workspaceOpen}
                          onToggleWorkspace={toggleWorkspace}
                          onDelete={() => handleDeleteSession(currentSession.id)}
                          onBack={!popout && !embedded && compact ? handleBackToList : undefined}
                          sessionId={currentSession.id}
                          sessionTitle={currentSession.title || '新对话'}
                          // A226：跨 Agent 转交。成功后在本地把会话归属改掉 ——
                          // 头像与状态立刻换人，不必等下一轮名册轮询。
                          onHandoff={async targetAgentId => {
                            try {
                              const res = await api.post(`/api/sessions/${currentSession.id}/handoff`, {
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ targetAgentId }),
                              });
                              const data = await res.json();
                              if (!res.ok) return { ok: false, error: String(data.error ?? '') };
                              setSessions(p =>
                                p.map(s =>
                                  s.id === currentSession.id ? { ...s, agentId: targetAgentId } : s
                                )
                              );
                              return { ok: true, targetName: String(data.targetName ?? '') };
                            } catch (e: any) {
                              return { ok: false, error: e?.message || '转交失败' };
                            }
                          }}
                          // B8：把任务派给子代理 —— 走正常一轮对话（不另开执行路径），
                          // 服务端据此加人设、给回复打归因，气泡落在本会话里。
                          // 本地空壳会话还没有服务端行，后端会 400，故不给入口；
                          // 正在跑一轮时也不给（同一会话不允许两路并发写气泡）。
                          onSubagentDispatch={
                            !currentSession.isLocal && !isLoading
                              ? (target, task) => void sendMessage(task, { subagent: target })
                              : undefined
                          }
                          canDispatchSubagent={!currentSession.isLocal && !isLoading}
                          // B4：ACP 原生会话能力（分支 / 额外目录 / Agent 侧会话）。
                          // 只在已落库的会话上给入口：本地空壳会话后端查不到，
                          // 分支与接回都无从谈起（ChatHeader 内部还会再按
                          // agent.kind === 'acp' 挡一道）。
                          acp={
                            !currentSession.isLocal
                              ? {
                                  additionalDirectories: currentSession.additionalDirectories ?? [],
                                  hasRemoteContext: currentSession.hasRemoteContext,
                                  onDirsChange: dirs =>
                                    setSessionAdditionalDirectories(currentSession.id, dirs),
                                  onFork: handleForkSession,
                                  onAdopt: handleAdoptSession,
                                }
                              : undefined
                          }
                        />
                      )}
                      <Suspense
                        fallback={
                          <div
                            className="flex flex-1 items-center justify-center text-body"
                            style={{ color: 'var(--td-text-color-placeholder)' }}
                          >
                            正在加载会话…
                          </div>
                        }
                      >
                      <ChatPage
                        currentSession={currentSession}
                        // C4：群设置里的工作区徽标与单聊头部共用同一条 PATCH 链
                        onGroupWorkspaceChange={cwd => void setSessionCwd(currentSession.id, cwd)}
                        currentSessionId={currentSessionId}
                        // 二期⑤：建群勾了「直接进编排」→ 计数器变化即打开编排弹窗
                        orchestrationAutoOpen={orchestrationAutoOpen}
                        messagesLoaded={isMessagesLoaded(currentSession.id)}
                        hasMoreMessages={!!currentSession.hasMoreMessages}
                        onLoadOlderMessages={() => loadOlderMessages(currentSession.id)}
                        models={activeModels}
                        modelSource={activeModelSource}
                        configuredModels={configuredModels}
                        // A151 / P2：「未验证」模型被点中时先标定一次
                        onProbeModel={handleProbeModel}
                        selectedModel={selectedModel}
                        agents={legacyAgents}
                        currentAgent={currentAgent}
                        getAgent={registry.getAgent}
                        allAgents={registry.agents}
                        upsertGroupMessage={upsertGroupMessage}
                        isLoading={isLoading}
                        inputValue={inputValue}
                        permissionMode={permissionMode}
                        onSendMessage={sendMessage}
                        getActiveRunId={getActiveRunId}
                        onStop={handleStop}
                        onInputChange={setInputValue}
                        onModelChange={updateCurrentSessionModel}
                        onPermissionModeChange={setPermissionMode}
                        onOrchestrationChange={handleOrchestrationChange}
                        onMembersChange={handleMembersChange}
                        onRenameGroup={handleRenameGroup}
                        onTogglePin={pinned => setSessionPinned(currentSession.id, pinned)}
                        // A62：改当前会话的思考强度档位（useSessions 里 PATCH 落库）
                        onReasoningEffortChange={setSessionReasoningEffort}
                        onClearMessages={clearSessionMessages}
                        onDelete={() => handleDeleteSession(currentSession.id)}
                        onBack={!popout && !embedded && compact ? handleBackToList : undefined}
                        // A33：消息底部操作行的「重新生成」「分支」。
                        // 群聊不让用：一条消息里多个作者，重跑该找谁的上下文、
                        // 分支该切到哪都说不清（如实隐藏而不是给个含糊的动作）。
                        onRegenerate={!(currentSession?.kind === 'group') ? regenerate : undefined}
                        onBranch={!(currentSession?.kind === 'group') ? handleBranch : undefined}
                        // C4：检查点「回到这一步」。群聊不让用（回滚动的是
                        // 会话绑定的工作目录，群聊没有单一 cwd 语义）
                        onCheckpointRollback={
                          !(currentSession?.kind === 'group') ? handleCheckpointRollback : undefined
                        }
                        // A119：空壳会话换 Agent（新建页的 Agent 卡片）
                        onRebindAgent={handleRebindAgent}
                        // A207 补充（方案 C）：悬空回合只有一条流内状态行，
                        // 决策与全文在「查看处理」弹层里（见 ResumeNotice）。
                        // 只在这个确认所属的会话里显示：切到别的会话不该挂着它。
                        resumeConfirm={
                          resumePrompt && resumePrompt.sessionId === currentSession.id
                            ? resumePrompt.info
                            : null
                        }
                        onResolveResume={choice => void resolveResumeConfirm(choice)}
                      />
                    </Suspense>
                    </div>

                    {/* A77：工作区面板（右侧兄弟列）。
                        C2：窄窗时它不是一列，而是浮在聊天列上方的抽屉 ——
                        先铺一层遮罩（点它即关闭），再把面板抬到 z-30。 */}
                    {showWorkspace && drawerWorkspace && (
                      <div
                        className="absolute inset-0 z-20"
                        data-workspace-scrim
                        style={{ backgroundColor: 'var(--tc-scrim)' }}
                        onClick={toggleWorkspace}
                      />
                    )}
                    {showWorkspace && (
                      <WorkspacePanel
                        sessionId={currentSession.id}
                        cwd={currentSession.cwd}
                        drawer={drawerWorkspace}
                        onClose={toggleWorkspace}
                      />
                    )}
                    </div>

                    {layout.split && (
                      <div
                        className="tc-split-divider"
                        role="separator"
                        aria-orientation="vertical"
                        data-split-divider
                        onPointerDown={startResize}
                      >
                        <GripVertical size={12} aria-hidden="true" />
                      </div>
                    )}

                    {/* 第一次分栏也需要落点：右栏平时不渲染，拖拽时才出现，
                        否则「拖到右侧」永远没有目标，分栏根本无从开始。 */}
                    {!layout.split && (pointerDrag || dragOverPane) && (
                      <section
                        className="tc-split-empty-drop tc-split-drop flex min-h-0 min-w-0 flex-col items-center justify-center"
                        data-split-drop="secondary"
                        data-drop-active={dragOverPane === 'secondary' ? '1' : undefined}
                        onDragOver={e => onStageDragOver('secondary', e)}
                        onDragLeave={() => setDragOverPane(null)}
                        onDrop={e => onStageDrop('secondary', e)}
                      >
                        <span className="tc-split-empty-hint">松手放这里，并列两个会话</span>
                        <span className="text-caption">也可以继续拖入更多会话，作为上方标签切换</span>
                      </section>
                    )}

                    {layout.split && layout.activeTab && (
                      <section
                        className="tc-chat-secondary tc-split-drop flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                        data-split-drop="secondary"
                        data-drop-active={dragOverPane === 'secondary' ? '1' : undefined}
                        onDragOver={e => onStageDragOver('secondary', e)}
                        onDragLeave={() => setDragOverPane(null)}
                        onDrop={e => onStageDrop('secondary', e)}
                        onPointerDown={() => layout.focusPane('secondary')}
                      >
                        <div className="tc-split-tabs flex shrink-0 items-center gap-1" data-split-tabs>
                          {layout.tabs.map(id => {
                            const session = sessions.find(item => item.id === id);
                            const label = session?.title || '新对话';
                            return (
                              <div
                                key={id}
                                className={`tc-split-tab ${id === layout.activeTab ? 'is-active' : ''}`}
                                data-split-tab={id}
                              >
                                <button
                                  type="button"
                                  className="tc-split-tab-label"
                                  title={label}
                                  onClick={() => {
                                    layout.activateTab(id);
                                    layout.focusPane('secondary');
                                  }}
                                >
                                  {label}
                                </button>
                                <button
                                  type="button"
                                  className="tc-split-tab-close"
                                  aria-label={`关闭 ${label}`}
                                  data-split-tab-close={id}
                                  onClick={() => layout.closeTab(id)}
                                >
                                  <X size={12} />
                                </button>
                              </div>
                            );
                          })}
                          {/* 标签过多时：只留当前标签 + 溢出菜单，避免横向滚动 */}
                          <div className="relative shrink-0">
                            <button
                              type="button"
                              className="tc-split-tabs-more"
                              data-split-tabs-more
                              aria-label="更多标签"
                              aria-expanded={splitTabMenuOpen}
                              onClick={() => setSplitTabMenuOpen(open => !open)}
                            >
                              ···
                            </button>
                            {splitTabMenuOpen && (
                              <div className="tc-glass tc-pop-in tc-split-picker" data-split-tabs-menu>
                                {layout.tabs.map(id => {
                                  const session = sessions.find(item => item.id === id);
                                  return (
                                    <button
                                      key={id}
                                      type="button"
                                      className="tc-split-picker-item"
                                      onClick={() => {
                                        layout.activateTab(id);
                                        setSplitTabMenuOpen(false);
                                      }}
                                    >
                                      {session?.title || '新对话'}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                          <div className="relative ml-auto shrink-0">
                            <button
                              type="button"
                              className="tc-split-add"
                              aria-label="在右侧添加会话"
                              data-split-add
                              onClick={() => setSplitPickerOpen(open => !open)}
                            >
                              <Plus size={14} />
                            </button>
                            {splitPickerOpen && (
                              <div className="tc-glass tc-pop-in tc-split-picker" data-split-picker>
                                {sessions
                                  .filter(item => item.id !== layout.primaryId && !layout.tabs.includes(item.id))
                                  .map(item => (
                                    <button
                                      key={item.id}
                                      type="button"
                                      className="tc-split-picker-item"
                                      onClick={() => {
                                        layout.addTab(item.id);
                                        setSplitPickerOpen(false);
                                      }}
                                    >
                                      {item.title || '新对话'}
                                    </button>
                                  ))}
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="tc-split-pane-body min-h-0 flex-1 overflow-hidden">
                          <AppContent embedded sessionIdOverride={layout.activeTab} />
                        </div>
                      </section>
                    )}
                  </div>
                ) : (
                  <MainEmptyState
                    onGoContacts={() => setNav('contacts')}
                    nav={nav}
                    contactsNoMatch={contactsNoMatch}
                    onClearContactsSearch={() => setContactsKeyword('')}
                    onStartChat={
                      registry.agents.some(a => a.status.availability === 'ready')
                        ? () => {
                            const first = registry.agents.find(
                              a => a.status.availability === 'ready'
                            );
                            if (first) handleStartChatWith(first.id);
                          }
                        : undefined
                    }
                  />
                )}
              </main>
          ) : null}
        </>

        {/* 设置弹窗（A37）。
            · 定位在标题栏**下方**（父级是标题栏之外的那一行），所以三个
              窗口按钮和拖动区仍然可用 —— 全屏 fixed 会把它们盖住。
            · 遮罩点击 = 关闭（次要出口），右上角 × 是主出口（Esc 也行）。
            · 尺寸用 min() 夹住：窗口再大也不会把弹窗撑成第二块全屏页面。 */}
        {!embedded && isSettingsPage && (
          <div
            className="absolute inset-0 z-40 flex items-center justify-center p-3 sm:p-6"
            data-settings-modal
          >
            <div
              className="absolute inset-0"
              /* A115 续：遮罩换到 --tc-mask-soft。设置弹窗现在是半透明玻璃
                 （.tc-dialog），再压 38% 的黑会让整块比周围暗一圈，
                 立体感反而没了 —— 与 A115 给 workflow-dialog 换遮罩同因。 */
              style={{ backgroundColor: 'var(--tc-mask-soft)' }}
              onClick={handleCloseSettings}
              data-settings-backdrop
            />
            {/* 尺寸：`min()` 夹住 —— 窄窗口时铺满可用宽度，宽窗口时收在 900px。
                反馈「宽度太大、与整体不协调」：1080 在 1080 的窗口里几乎
                等于第二块全屏页面；900 之后两侧能看见遮罩与背后的会话，
                「浮层」这层语义才成立。 */}
            <div
              /* A115 续：改挂 .tc-dialog —— 与其余六个业务弹窗同一套
                 「玻璃 + 四层立体影 + 两条厚度边」。改之前这里是内联
                 实色底 + 1px 10% 墨描边 + --shadow-float 两段影：
                 整个应用里最后一块「旧语言」的面，而它恰恰是用户最常
                 打开的一块。⚠️ 内联的 backgroundColor / border / boxShadow
                 必须一并删掉 —— 内联优先级高于 class，留着任何一个都会
                 把玻璃底盖回实色，那种失效没有报错，只是「看起来没变」。
                 A130（定稿）：弹窗固定在窗口内、不许拖动。A120 接的
                 拖拽已摘 —— DOM 浮层出不了视口，拖到边上只会被裁成半截文字。 */
              /* A138（反馈）：**高度固定，不再跟内容走**。
                 原来是 `h-auto max-h-[…]`，于是切换分区时整块弹窗在 419 ~ 700px
                 之间弹跳（实测极差 281px：「我的资料 / 权限门禁 / 外观 / 模型清单 /
                 助手人设」都是 419，「记忆 / 关于与隐私」顶到 700）。用户的原话是
                 「每打开一个设置页的选项，窗口大小都会重新变化」。
                 设置浮层是**同一块面板换内容**，不是每次开一个新窗口 ——
                 外框跟着内容伸缩，读起来就像每次都重新开了一个窗口。
                 固定后高度恒定：内容多的分区自己滚（滚动容器本来就有
                 `overflow-y-auto` + `.tc-scroll-fade`），少的分区下方留白。
                 ⚠️ 别再改回 `h-auto`，那是这个问题的直接成因。
                 `100%` 相对的是 `absolute inset-0` 那一层（高度确定），
                 所以窗口矮时自动退成「铺满可用高度」，不会顶出视口。 */
              className="tc-dialog tc-dialog-large relative flex w-[min(900px,100%)] overflow-hidden rounded-2xl [&_header]:select-none"
              data-settings-panel
            >
              <SettingsPage
                agents={customAgents}
                onAdd={addAgent}
                onUpdate={updateAgent}
                onDelete={deleteAgent}
                themePreference={preference}
                onThemePreferenceChange={setPreference}
                onCredentialsSaved={() => {
                  void registry.load();
                  // #16：别只刷名册 —— 平台模型清单与当前 Agent 清单都要重拉。
                  // 统一走事件总线（useModels 与上面的 modelsEpoch effect 各订阅一次），
                  // 不再直接调 onModelsRefreshed，避免同一动作打两轮 /api/models。
                  emitCredentialsChanged();
                }}
                onModelsRefreshed={() => {
                  // 两条来源都要重取：SDK 类走 useModels 那份，其余走下面那个 effect
                  setModelsEpoch(v => v + 1);
                  void fetchModels();
                }}
                onClose={handleCloseSettings}
              />
            </div>
          </div>
        )}

        {/* 全局更新提醒：portal 到 body，关闭弹窗只改这一个 open，
            左下角图标由 updateVisible 独立派生，不跟着弹窗一起消失。 */}
        {/* 长按拖拽的跟手提示。pointer-events:none，绝不能挡住 elementFromPoint 的命中判定。 */}
        {!embedded && pointerDrag && (
          <div
            ref={ghostRef}
            className="tc-session-drag-ghost"
            data-session-drag-ghost={pointerDrag.id}
            style={{
              left: 0,
              top: 0,
              transform: `translate3d(${dragStartPointRef.current.x + 12}px, ${dragStartPointRef.current.y + 12}px, 0)`,
            }}
          >
            {pointerDrag.title || '会话'}
          </div>
        )}

        {!embedded && <UpdateReminder
          open={updateReminderOpen}
          onOpenChange={setUpdateReminderOpen}
          blocked={updateBlocked}
        />}

        {/* 升级失败站内信（左下角铃铛）：有未读才出现，打开即全部已读 */}
        {!embedded && <UpgradeNoticePanel
          open={upgradeStatus.noticePanelOpen}
          notices={upgradeStatus.notices}
          onClose={() => upgradeStatus.setNoticePanelOpen(false)}
          onMarkRead={id => void upgradeStatus.markRead(id)}
          onClearAll={() => void upgradeStatus.clearAll()}
        />}

        {/* 审批卡已内嵌进消息流（2026-11-18，ui-review P-1）：不再在 App 层挂
            浮层。数据源仍是全局 permissionStore，挂载点见 ChatMessages 里的
            PermissionDock；切走的会话由列表角标与「等待授权」预览提醒。 */}
      </div>
    </div>
  );
}

export default App;
