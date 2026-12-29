import { useState, useEffect, useCallback, type CSSProperties } from 'react';
import { useOverflowY } from '../hooks/useOverflowY';
import { PRESET_COLORS, TEMPLATE_COLORS, DEFAULT_AGENT_COLOR } from '../agentPalette';
import { emitEnvChanged } from '../lib/credentialEvents';
import { 
  Form, 
  Input, 
  Textarea,
  Tooltip,
  Popconfirm,
  MessagePlugin,
  Loading,
  Link,
  Tag,
  Select,
  Switch,
  Checkbox
} from 'tdesign-react';
import { Bot, Sparkles, Code, FileText, Globe, Lightbulb, Monitor, Sun, Moon, X, Brain, ShieldAlert, Layers, Info, UserRound, Plus, PencilLine, Trash2, Check, CircleCheck, CircleX, RefreshCw, Power, Minimize2, HelpCircle, Database, Network, Radio } from 'lucide-react';
import { EnumSelect, type EnumSelectOption } from './EnumSelect';
import { TcButton } from './TcButton';
import { EmptyState } from './EmptyState';
import '../settings-select.css';
import { PanelHeader } from './PanelHeader';
import { InfoHint } from './InfoHint';
import { AgentCredentialSettings } from './AgentCredentialSettings';
import { WorkbuddyProfileSettings } from './WorkbuddyProfileSettings';
import { type CloseBehavior, readCloseBehavior, saveCloseBehavior } from '../closeBehavior';
import { bootPref, pushPrefs } from '../prefs';
import type { PermissionWaitMs } from '../../shared/permission-wait';
import { type LinkOpenMode, readLinkOpenMode, saveLinkOpenMode } from '../answer/linkRouter';
import { readCdpEnabled, saveCdpEnabled } from '../cdpPref';
import { readMcpExitEnabled, saveMcpExitEnabled } from '../mcpExitPref';
import {
  readStartupModelCatalogRefresh,
  readStartupProbePref,
  saveStartupModelCatalogRefresh,
  saveStartupProbePref,
  type StartupProbePref,
} from '../startupProbePref';
import { type StartupProbeMode } from '../../shared/startup-probe';
import { agentReadyOf, sortAgents } from '../agentSort';
import { type AnswerLanguage, readAnswerLanguage, saveAnswerLanguage } from '../answerLanguage';
import {
  useTranslation,
  readInterfaceLanguage,
  saveInterfaceLanguage,
  type InterfaceLanguage,
  type MessageKey,
} from '../i18n';
import { ProviderSettings } from './ProviderSettings';
import { ModelCatalogSettings } from './ModelCatalogSettings';
import { ModelChannelSettings } from './ModelChannelSettings';
import { ModelRouteSettings } from './ModelRouteSettings';
import { MemoryPanel } from './MemoryPanel';
import { PermissionRulesPanel } from './PermissionRulesPanel';
import { ProfilePanel } from './ProfilePanel';
import { LoginTerminalDialog } from './LoginTerminalDialog';
import AboutPanel from './AboutPanel';
import { TrashPanel } from './TrashPanel';
import { DataSafetyPanel } from './DataSafetyPanel';
import { RemoteRelaySettings } from './RemoteRelaySettings';
import { AVAILABILITY_META, CustomAgent, PermissionMode, ThemePreference, RegisteredAgent } from '../types';
import {
  TRANSPARENCY_DEFAULT,
  TRANSPARENCY_MAX,
  TRANSPARENCY_MIN,
  readTransparency,
  saveTransparency,
  GLOW_SIZE_MIN,
  GLOW_SIZE_MAX,
  GLOW_BRIGHT_MIN,
  GLOW_BRIGHT_MAX,
  GLOW_BRIGHT_DEFAULT,
  readGlow,
  saveGlow,
  currentGlowSize,
  themeGlowSize,
  type GlowPrefs,
} from '../uiPrefs';
import { api } from '../api';

interface SettingsPageProps {
  agents: CustomAgent[];
  onAdd: (agent: Omit<CustomAgent, 'id' | 'createdAt' | 'updatedAt'>) => CustomAgent;
  onUpdate: (id: string, updates: Partial<Omit<CustomAgent, 'id' | 'createdAt'>>) => void;
  onDelete: (id: string) => void;
  /** 当前主题偏好（跟随系统 / 浅色 / 深色） */
  themePreference: ThemePreference;
  onThemePreferenceChange: (next: ThemePreference) => void;
  /**
   * Agent 凭据保存/清除后触发。
   *
   * 后端在保存时会立刻重探该 Agent，但名册数据在前端是**另一份**状态，
   * 不重新拉一次的话，通讯录里那个 Agent 还挂着「未登录」——用户会以为
   * 保存没生效。由 App 传 `registry.load` 进来。
   */
  onCredentialsSaved?: () => void;
  /**
   * 模型清单刷新成功后触发。
   *
   * 与 `onCredentialsSaved` 是两回事：那边刷的是「名册/登录态」，这边刷的是
   * 「模型菜单」。模型列表在 App 里是独立的一份 state（按 currentAgentId 拉），
   * 不通知它重取的话，用户点完刷新、关掉设置，菜单还是旧的 —— 那这个按钮
   * 就只是个安慰剂。
   */
  onModelsRefreshed?: () => void;
  /** 单栏（窄屏）模式下返回列表；宽屏不传 */
  onBack?: () => void;
  /**
   * A37：关闭设置弹窗。
   *
   * 设置页从「整页路由」改成「覆盖在会话之上的弹窗」之后，出口就从
   * PanelHeader 的返回键换成了右上角的关闭键 —— 弹窗必须有一个明确的
   * 「我完事了」的按钮，不能只靠点遮罩（那是次要出口）。
   */
  onClose?: () => void;
}

/** 主题偏好的三选一。文案要说清「跟随系统」和「固定」的区别，否则用户
 *  分不清前两栏到底会不会随系统变。 */
const THEME_OPTIONS: Array<{
  value: ThemePreference;
  labelKey: MessageKey;
  hintKey: MessageKey;
  Icon: typeof Monitor;
}> = [
  {
    value: 'system',
    labelKey: 'settings.appearance.themeSystem',
    hintKey: 'settings.appearance.themeSystemHint',
    Icon: Monitor,
  },
  {
    value: 'light',
    labelKey: 'settings.appearance.themeLight',
    hintKey: 'settings.appearance.themeLightHint',
    Icon: Sun,
  },
  {
    value: 'dark',
    labelKey: 'settings.appearance.themeDark',
    hintKey: 'settings.appearance.themeDarkHint',
    Icon: Moon,
  },
];

type LoginMethod = 'env' | 'cli' | 'none';

/**
 * A28：设置页从「一长条」改成「分区」。
 *
 * 之前三个分区（外观 / 登录配置 / Agent 配置）首尾相连堆在同一页里，
 * 加起来近 600 行高，找一个设置要从头滚到尾。现在左侧一条分区导航 +
 * 右侧只渲染当前分区 —— 一次只面对一组设置。
 *
 * ⚠️ 三个 key 是硬编码的三块内容，不是从数据生成的：它们各自依赖不同的
 * 后端数据（登录状态 / agents 列表），抽成数据驱动只会把条件渲染藏得更深。
 */
type SettingsSectionKey =
  | 'profile'
  | 'memory'
  | 'permission'
  | 'appearance'
  | 'startup'
  | 'connection'
  | 'remote'
  | 'agents'
  | 'trash'
  | 'data'
  | 'about';

/**
 * 方案 B：登录配置 / 模型通道 / 模型清单三合一为「模型与连接」，
 * 进入后用顶部分段在三者间切换。subTab 保留原三值语义 —— 深链
 * `?section=login|channel|models` 与内层 `[data-settings-panel]` 全部兼容。
 */
type ConnectionSubTab = 'login' | 'channel' | 'models';
const CONNECTION_SUB_TABS: ReadonlyArray<{
  key: ConnectionSubTab;
  labelKey: MessageKey;
  hintKey: MessageKey;
}> = [
  { key: 'login', labelKey: 'settings.section.login', hintKey: 'settings.section.loginHint' },
  { key: 'channel', labelKey: 'settings.section.channel', hintKey: 'settings.section.channelHint' },
  { key: 'models', labelKey: 'settings.section.models', hintKey: 'settings.section.modelsHint' },
];

const SETTINGS_SECTIONS: Array<{
  key: SettingsSectionKey;
  labelKey: MessageKey;
  hintKey: MessageKey;
  Icon: typeof Monitor;
}> = [
  // A115（需求「增加用户更换自己头像和昵称的功能」）：排第一。
  // 这是唯一一项「关于我而不是关于软件」的设置，放在最前面才找得到 ——
  // 设置页的通行做法是把个人资料摆在首位。
  {
    key: 'profile',
    labelKey: 'settings.section.profile',
    hintKey: 'settings.section.profileHint',
    Icon: UserRound,
  },
  { key: 'memory', labelKey: 'settings.section.memory', hintKey: 'settings.section.memoryHint', Icon: Brain },
  {
    key: 'permission',
    labelKey: 'settings.section.permission',
    hintKey: 'settings.section.permissionHint',
    Icon: ShieldAlert,
  },
  {
    key: 'appearance',
    labelKey: 'settings.section.appearance',
    hintKey: 'settings.section.appearanceHint',
    Icon: Monitor,
  },
  {
    // 启动期偏好不塞进「外观/高级」：它不是外观，也不是运行期窗口行为。
    // 只新增导航项，现有分区顺序与面板内部一律不动。
    key: 'startup',
    labelKey: 'settings.section.startup',
    hintKey: 'settings.section.startupHint',
    Icon: Power,
  },
  // 方案 B（2026-12-23）：登录配置 / 模型通道 / 模型清单三合一为「模型与连接」，
  // 进入后顶部分段按 ① 官方登录 → ② API 通道 → ③ 模型目录 切换，一处看懂全链路。
  // 旧深链 ?section=login|channel|models 仍兼容映射到本分区的对应分段。
  {
    key: 'connection',
    labelKey: 'settings.section.connection',
    hintKey: 'settings.section.connectionHint',
    Icon: Network,
  },
  // 远程访问（批次 2）：用自己的服务器中继，手机/远程端远程指挥本机 OPC。
  // 默认关闭、不新开端口；放在「模型与连接」之后，同属「外部怎么连进来」。
  {
    key: 'remote',
    labelKey: 'settings.section.remote',
    hintKey: 'settings.section.remoteHint',
    Icon: Radio,
  },
  { key: 'agents', labelKey: 'settings.section.agents', hintKey: 'settings.section.agentsHint', Icon: Bot },
  // B1：删除的东西去哪了。放在「关于」之前 —— 它是数据类设置，
  // 用户找「我删的会话还能不能救」时会往设置里翻，但平时不该占显眼位置。
  { key: 'trash', labelKey: 'settings.section.trash', hintKey: 'settings.section.trashHint', Icon: Trash2 },
  // P0-07 / P0-10：自动备份状态与损坏隔离记录（以前界面完全看不到）
  { key: 'data', labelKey: 'settings.section.data', hintKey: 'settings.section.dataHint', Icon: Database },
  // 排最后：这是「偶尔来一次」的分区，不该抢占前面几项的位置
  { key: 'about', labelKey: 'settings.section.about', hintKey: 'settings.section.aboutHint', Icon: Info },
];

interface LoginStatus {
  isLoggedIn: boolean;
  checking: boolean;
  method?: LoginMethod;
  envConfigured?: boolean;
  cliConfigured?: boolean;
  error?: string;
  apiKey?: string;
  envVars?: {
    apiKey?: string;
    authToken?: string;
    internetEnv?: string;
    baseUrl?: string;
  };
}

const PRESET_ICONS = [
  { name: 'Bot', icon: Bot },
  { name: 'Sparkles', icon: Sparkles },
  { name: 'Code', icon: Code },
  { name: 'FileText', icon: FileText },
  { name: 'Globe', icon: Globe },
  { name: 'Lightbulb', icon: Lightbulb },
];

// 预设色板统一从 agentPalette.ts 取，避免与 AgentConfigDialog 各存一份。
// 历史背景：原先混入了 Material Design 的 #a25eb5 / #5c6bc0 / #26a69a，
// 与相邻的腾讯蓝/绿放在一排时明显是两个体系，故统一替换为腾讯调色板。

// UI-审查 P1：选项名从英文原词改为中英一致的 label key（复用 ChatInput 的同一组文案），
// 避免把「全放行」这种危险档显示成英文原词 + 绿色（绿=安全的暗示是误导）。
const PERMISSION_MODES: {
  value: PermissionMode;
  labelKey: MessageKey;
  descKey: MessageKey;
  danger?: boolean;
}[] = [
  { value: 'default', labelKey: 'chat.permission.default', descKey: 'chat.permission.defaultDesc' },
  { value: 'acceptEdits', labelKey: 'chat.permission.acceptEdits', descKey: 'chat.permission.acceptEditsDesc' },
  { value: 'plan', labelKey: 'chat.permission.plan', descKey: 'chat.permission.planDesc' },
  {
    value: 'bypassPermissions',
    labelKey: 'chat.permission.bypass',
    descKey: 'chat.permission.bypassDesc',
    danger: true,
  },
];

const PRESET_TEMPLATES: Array<{
  nameKey: MessageKey;
  descKey: MessageKey;
  systemPrompt: string;
  icon: string;
  color: string;
}> = [
  {
    nameKey: 'settings.agents.template.codeName',
    descKey: 'settings.agents.template.codeDesc',
    systemPrompt: '你是一个专业的编程助手。你擅长编写、审查和解释代码。请提供清晰、高效且符合最佳实践的代码解决方案。在解释时，请考虑代码的可读性、性能和可维护性。',
    icon: 'Code',
    color: TEMPLATE_COLORS.code,
  },
  {
    nameKey: 'settings.agents.template.writeName',
    descKey: 'settings.agents.template.writeDesc',
    systemPrompt: '你是一个专业的写作助手。你擅长撰写、编辑和优化各类文档，包括文章、报告、邮件等。请帮助用户提升文字表达的清晰度、逻辑性和吸引力。',
    icon: 'FileText',
    color: TEMPLATE_COLORS.write,
  },
  {
    nameKey: 'settings.agents.template.translateName',
    descKey: 'settings.agents.template.translateDesc',
    systemPrompt: '你是一个专业的翻译助手。你精通多种语言，能够提供准确、自然、符合语境的翻译。请在翻译时保持原文的语气和风格，同时确保目标语言的地道表达。',
    icon: 'Globe',
    color: TEMPLATE_COLORS.translate,
  },
  {
    nameKey: 'settings.agents.template.creativeName',
    descKey: 'settings.agents.template.creativeDesc',
    systemPrompt: '你是一个富有创意的助手。你善于头脑风暴、提供创新想法和独特视角。请帮助用户突破思维定式，探索新的可能性，激发创造力。',
    icon: 'Lightbulb',
    color: TEMPLATE_COLORS.creative,
  },
];

/**
 * T3-1 / T4-1 / T5-1：组间通栏分割线。
 *
 * 拆组后「组与组的边界」不能再靠留白猜——效果图里是一条通栏细线 +
 * 下一组的组标题。颜色走导航同款 --tc-divider（比控件轮廓 --tc-edge-strong
 * 低一档：它分隔的是内容块，不是控件）。
 */
function GroupDivider() {
  return (
    <div
      role="separator"
      aria-hidden
      className="my-6"
      style={{ borderTop: '1px solid var(--tc-divider)' }}
    />
  );
}

export function SettingsPage({
  agents, 
  onAdd, 
  onUpdate, 
  onDelete,
  themePreference,
  onThemePreferenceChange,
  onCredentialsSaved,
  onModelsRefreshed,
  onBack,
  onClose
}: SettingsPageProps) {
  const { t } = useTranslation();
  const [editingAgent, setEditingAgent] = useState<CustomAgent | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [formData, setFormData] = useState({
    name: '',
    description: '',
    systemPrompt: '',
    icon: 'Bot',
    color: DEFAULT_AGENT_COLOR,
    permissionMode: 'default' as PermissionMode,
  });
  
  // 登录状态
  const [loginStatus, setLoginStatus] = useState<LoginStatus>({
    isLoggedIn: false,
    checking: true,
  });

  // T5-3：登录代管终端。非 null 时渲染对话框并自动拉起该 Agent 的登录命令。
  const [loginTerminalAgent, setLoginTerminalAgent] = useState<RegisteredAgent | null>(null);

  /**
   * A137：右侧内容区装不下时底边渐隐。
   *
   * 这不是新需求，是 DESIGN-SYSTEM §4 的 A134 硬规矩：**任何会被容器裁切的内容区
   * 都必须给出「还有更多」的信号** —— Windows 的 overlay 滚动条静止时完全不画，
   * 用户看到的不是「可以往下滚」，而是一行被硬切在字中间的文字。
   *
   * 触发点：A137 把自建厂商表单的输入框从 24 升到 32，内容高了约 32px，
   * 登录配置分区的 API Key 那一行正好被弹窗底边切断（截图实证）。
   * 之前 24px 时刚好卡在边缘，所以这个问题一直没被发现。
   */
  const {
    ref: panelScrollRef,
    el: panelScrollEl,
    overflowing: panelOverflowing,
  } = useOverflowY<HTMLDivElement>();
  
  // 环境变量配置
  const [showEnvConfig, setShowEnvConfig] = useState(false);
  const [envConfig, setEnvConfig] = useState({
    apiKey: '',
    authToken: '',
    internetEnv: '' as '' | 'internal' | 'iOA',
    baseUrl: '',
  });
  const [savingEnv, setSavingEnv] = useState(false);
  const [wbSwitching, setWbSwitching] = useState(false);
  const [wbCleaning, setWbCleaning] = useState(false);

  // 检查登录状态
  const checkLoginStatus = useCallback(async () => {
    setLoginStatus(prev => ({ ...prev, checking: true, error: undefined }));
    
    try {
      const response = await api.get('/api/check-login');
      const data = await response.json();
      
      setLoginStatus({
        isLoggedIn: data.isLoggedIn,
        checking: false,
        method: data.method,
        envConfigured: data.envConfigured,
        cliConfigured: data.cliConfigured,
        error: data.error,
        apiKey: data.apiKey,
        envVars: data.envVars,
      });
    } catch (error: any) {
      setLoginStatus({
        isLoggedIn: false,
        checking: false,
        error: error?.message || t('settings.login.checkFailed'),
      });
    }
  }, [t]);
  
  // 保存环境变量配置
  const saveEnvConfig = async () => {
    // 至少需要配置一个有效的值
    const hasAnyConfig = envConfig.apiKey.trim() || envConfig.authToken.trim();
    if (!hasAnyConfig) {
      MessagePlugin.warning(t('settings.login.needKey'));
      return;
    }
    
    setSavingEnv(true);
    try {
      const response = await api.post('/api/save-env-config', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey: envConfig.apiKey.trim() || undefined,
          authToken: envConfig.authToken.trim() || undefined,
          internetEnv: envConfig.internetEnv || undefined,
          baseUrl: envConfig.baseUrl.trim() || undefined,
        }),
      });
      
      const data = await response.json();
      
      if (data.success) {
        MessagePlugin.success(data.message);
        setShowEnvConfig(false);
        setEnvConfig({ apiKey: '', authToken: '', internetEnv: '', baseUrl: '' });
        // 重新检查登录状态
        checkLoginStatus();
        // #16：服务端已 invalidateAllModelCaches，前端清单/账号卡也要跟着重拉，
        // 否则界面还挂着旧环境变量推出来的模型清单。
        emitEnvChanged();
      } else {
        MessagePlugin.error(data.error || t('settings.login.saveFailed'));
      }
    } catch (error: any) {
      MessagePlugin.error(error?.message || t('settings.login.saveFailed'));
    } finally {
      setSavingEnv(false);
    }
  };

  // 官方 SDK 账号切换第一步先 logout 清缓存 token，再起登录流并打开一次性链接。
  const handleWorkbuddySwitchAccount = useCallback(async () => {
    setWbSwitching(true);
    try {
      const out = await api.post('/api/agents/workbuddy/logout', {
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!out.ok) {
        const body = await out.json().catch(() => ({}));
        throw new Error(body.error || '登出失败');
      }
      const res = await api.post('/api/agents/workbuddy/login/start', {
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!res.ok) throw new Error('启动登录失败');
      // 等最多 10 秒拿 authUrl；只在用户点过之后打开一次，避免旧 state 死链接
      for (let i = 0; i < 20; i++) {
        const status = await api.get('/api/agents/workbuddy/login/status', { cache: 'no-store' });
        if (!status.ok) break;
        const snap = await status.json();
        const url = typeof snap?.authUrl === 'string' ? snap.authUrl.trim() : '';
        if (/^https?:\/\//i.test(url)) {
          const bridge = (window as unknown as {
            opc?: { externalOpen?: (target: string) => Promise<boolean> };
          }).opc?.externalOpen;
          if (typeof bridge === 'function') void bridge(url);
          else window.open(url, '_blank', 'noopener');
          MessagePlugin.success(t('settings.login.wbLoginOpened'));
          break;
        }
        if (snap?.state === 'failed' || snap?.state === 'timed-out') {
          throw new Error(t('settings.login.wbLoginFailed'));
        }
        await new Promise(r => window.setTimeout(r, 500));
      }
      void checkLoginStatus();
    } catch (error: any) {
      MessagePlugin.error(error?.message || t('settings.login.wbLoginFailed'));
    } finally {
      setWbSwitching(false);
    }
  }, [checkLoginStatus, t]);

  // 一键清理通道端点残留（settings.json + 登录配置里误存的通道地址）
  const handleCleanChannelEndpoint = useCallback(async () => {
    setWbCleaning(true);
    try {
      const res = await api.post('/api/workbuddy/clean-channel-endpoint', {
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '清理失败');
      if (data.removedEndpoint || data.clearedSavedBaseUrl) {
        MessagePlugin.success(t('settings.login.wbCleaned'));
      } else {
        MessagePlugin.info(t('settings.login.wbCleanNothing'));
      }
      void checkLoginStatus();
    } catch (error: any) {
      MessagePlugin.error(error?.message || t('settings.login.wbCleanFailed'));
    } finally {
      setWbCleaning(false);
    }
  }, [checkLoginStatus, t]);

  // 初始化时检查登录状态
  useEffect(() => {
    checkLoginStatus();
  }, [checkLoginStatus]);

  /**
   * 从「获取」卡片跳过来时定位到那条凭据行（A71）。
   *
   * 入口是 `/settings?agent=doubao`。凭据列表是异步拉的，所以这里轮询找元素
   * （最多 2 秒），找到就滚到中间并展开那一行 —— 只把用户送到设置页、
   * 让他自己在几行里找，等于把「快捷」丢掉一半。
   *
   * 找不到就什么都不做：**不弹「找不到」的提示**。用户看到的仍是一个正常的
   * 设置页，而不是一条莫名其妙报错。
   */
  useEffect(() => {
    const target = new URLSearchParams(window.location.search).get('agent');
    if (!target) return;
    let tries = 0;
    let timer: number | undefined;
    const tryFind = () => {
      const row = document.querySelector<HTMLElement>(`[data-credential-row="${target}"]`);
      if (row) {
        row.scrollIntoView({ block: 'center', behavior: 'smooth' });
        const toggle = row.querySelector<HTMLElement>(`[data-credential-toggle="${target}"]`);
        if (toggle && toggle.getAttribute('aria-expanded') === 'false') toggle.click();
        return;
      }
      if (tries++ < 20) timer = window.setTimeout(tryFind, 100);
    };
    timer = window.setTimeout(tryFind, 120);
    return () => {
      if (timer) window.clearTimeout(timer);
    };
  }, []);

  /**
   * A73：从模型选择浮层的「添加模型」跳过来时，直接落到「模型清单」这一节。
   *
   * 入口是 `/settings?section=models`。设置页默认停在「外观」，
   * 用户得自己在左侧六节里找 —— 那一下就把「快捷」丢光了。
   *
   * 与上面的 `?agent=` 是两件独立的事：一个切节，一个在节内定位某一行。
   * 同时带两个参数时两条都会跑，互不干扰。
   *
   * 原先这里写死了 `if (sec !== 'models') return`，只有模型清单能吃这个参数。
   * 现在改成按 SETTINGS_SECTIONS 白名单匹配 —— 任意分区都能被 URL 直达
   * （关于页、权限门禁都需要这个能力），同时非法值仍会被忽略，
   * 不会出现 `?section=xxx` 把面板切成空白。
   */
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const sec = params.get('section');
    // 方案 B 深链兼容：旧 ?section=login|channel|models 落到「模型与连接」的对应分段
    if (sec === 'login' || sec === 'channel' || sec === 'models') {
      setSection('connection');
      setConnectionTab(sec);
      return;
    }
    if (sec && SETTINGS_SECTIONS.some(item => item.key === sec)) {
      setSection(sec as SettingsSectionKey);
      // ?section=connection&tab=channel 支持直达指定分段
      const tab = params.get('tab');
      if (tab === 'login' || tab === 'channel' || tab === 'models') setConnectionTab(tab);
    }
  }, []);

  const resetForm = () => {
    setFormData({
      name: '',
      description: '',
      systemPrompt: '',
      icon: 'Bot',
      color: DEFAULT_AGENT_COLOR,
      permissionMode: 'default',
    });
    setEditingAgent(null);
    setIsCreating(false);
  };

  const handleEdit = (agent: CustomAgent) => {
    if (agent.id === 'default') return;
    setEditingAgent(agent);
    setFormData({
      name: agent.name,
      description: agent.description || '',
      systemPrompt: agent.systemPrompt,
      icon: agent.icon || 'Bot',
      color: agent.color || DEFAULT_AGENT_COLOR,
      permissionMode: agent.permissionMode || 'default',
    });
    setIsCreating(true);
  };

  const handleSave = () => {
    if (!formData.name.trim() || !formData.systemPrompt.trim()) {
      MessagePlugin.warning(t('settings.agents.nameRequired'));
      return;
    }

    if (editingAgent) {
      onUpdate(editingAgent.id, formData);
      MessagePlugin.success(t('settings.agents.updated'));
    } else {
      onAdd(formData);
      MessagePlugin.success(t('settings.agents.created'));
    }
    resetForm();
  };

  const handleUseTemplate = (template: typeof PRESET_TEMPLATES[0]) => {
    setFormData({
      name: t(template.nameKey),
      description: t(template.descKey),
      systemPrompt: template.systemPrompt,
      icon: template.icon,
      color: template.color,
      // 模板里没有权限模式，沿用用户当前的选择，别把他刚改过的值重置掉
      permissionMode: formData.permissionMode,
    });
    setIsCreating(true);
  };

  const handleDelete = (id: string) => {
    onDelete(id);
    MessagePlugin.success(t('settings.agents.deleted'));
  };

  const getIconComponent = (iconName: string) => {
    const preset = PRESET_ICONS.find(p => p.name === iconName);
    return preset ? preset.icon : Bot;
  };

  const customAgents = agents.filter(a => a.id !== 'default');

  // A28：当前所在分区。默认「我的资料」—— 用户要改的默认值就动这里。
  const [section, setSection] = useState<SettingsSectionKey>('profile');
  // 方案 B：「模型与连接」内的分段，默认「官方登录」（登录配置）
  const [connectionTab, setConnectionTab] = useState<ConnectionSubTab>('login');

  /**
   * A138：切换分区时内容区回到顶部。
   *
   * 这是「弹窗固定高度」的配套，不是可选项。改成固定 700px 之后，短内容分区
   * 也会有一个固定高度的滚动容器：从「记忆」滚到一半切到「关于与隐私」，
   * 两边的内容都比容器高，浏览器**不会**帮你把 scrollTop 夹回来 ——
   * 用户会落在新分区的半截，看着像内容丢了。
   *
   * 用 `scrollTop = 0` 而不是 `scrollTo({ behavior:'smooth' })`：
   * 切分区是「换了一页」，不该有滚动动画抢在内容替换之前跑。
   */
  useEffect(() => {
    if (panelScrollEl) panelScrollEl.scrollTop = 0;
  }, [section, connectionTab, panelScrollEl]);

  // A129：通讯录「+ → 添加模型厂商」带 `provider=add` 过来时，厂商表单
  // 直接展开。不这么做的话，用户落在「登录配置」顶部还得自己往下找。
  const [autoOpenProvider] = useState(
    () => new URLSearchParams(window.location.search).get('provider') === 'add'
  );

  return (
    <div
      className="flex min-w-0 flex-1 flex-col"
      style={{ backgroundColor: 'var(--tc-surface-content)' }}
    >
      {/* 标题栏统一由 PanelHeader 提供，与通讯录、会话头部同一套规范。
          此前这里是自己写的 h1 + text-2xl（24px），比别处大 50%，
          且没有 header 容器与底边线，是全应用最显眼的标题栏不一致。 */}
      <PanelHeader
        title={t('settings.title')}
        // A116（反馈）：「设置页的红框位置上下占了太多空间，请缩小」。
        // dense 把垂直留白 20px→12px、整栏 88px→60px。设置是浮层，
        // 没有「与旁边一栏标题对齐」的约束，可以单独压。
        dense
        // A37：**不再传副标题**。需求「取消组件内的小字」——
        // 分区副标题（「主题、界面透明度、鼠标光斑」）与左侧导航里那行小字
        // 是同一句话说了两遍，而且它描述的正是下面三个分区按钮的内容，
        // 属于「导航能自解释」的重复信息。
        onBack={onBack}
        backLabel={t('settings.back')}
        // 双行标题栏：操作区跟标题行对齐，不跟着整条 84px 居中
        // （否则 × 会落在「设置」下方约 10px，看着像没对齐）。
        actionsAlign="title"
        actions={
          onClose ? (
            <button
              type="button"
              onClick={onClose}
              className="flex h-7 w-7 items-center justify-center rounded-lg transition-colors hover:bg-[var(--tc-hover-chrome)]"
              style={{
                color: 'var(--td-text-color-secondary)',
                // A114（反馈）：「设置页右上角的关闭按钮往右上角适当调整，
                // 现在的位置不协调」。实测原位置是距弹窗顶 22px、右侧 25px ——
                // 它跟着 `actionsAlign="title"` 与「设置」标题行对齐，结果是
                // 悬在标题旁边、离 16px 圆角还有一段距离：既不像「角落里的
                // 关闭键」，也没和任何东西真正对齐。
                // 弹窗圆角 16px，把按钮收进 (14, 16) 就落在圆角弧线的顺势位置。
                // 用 transform 而不是改 PanelHeader 的 padding：那个组件还有
                // 通讯录、会话头部两个消费方，它们的布局不该被设置弹窗带走。
                //
                // A116：标题栏压到 60px 后，上边距从 20px 变成 12px，原来
                // 那 -8px 会把按钮顶到距弹窗顶 3px —— 直接骑在 16px 圆角的
                // 弧线上。纵向位移归零后实测距顶 11px / 距右 15px，比基准
                // (12, 16) 各差 1px（actionsAlign="title" 的 -1px 与 sm:px-6
                // 的 24px 一起算进去就是 12/16）。2026-12-05 统一弹窗关闭键
                // token 时把位移细调成 (8px, 1px)，与其余 Dialog 的
                // --space-3 / --space-4 基准完全对齐。
                transform: 'translate(8px, 1px)',
              }}
              aria-label={t('settings.close')}
              data-dialog-close
              data-settings-close
            >
              <X size={16} />
            </button>
          ) : undefined
        }
      />

      <div className="flex min-h-0 flex-1">
        {/* 左侧分区导航。宽屏才占位，窄屏换成下面那条横向滚动条 ——
            mp 宽度下再切一条竖栏会把内容挤成一拃宽。 */}
        <nav
          /* i18n pilot：168px 是按「助手人设」「关于与隐私」这类四字中文量出来的；
             英文最长项 `Assistant personas`（17 字符）加上图标与内边距约 186px。
             固定栏宽放宽到 188px，避免英文标签被 ellipsis 吞掉。宽屏下内容区
             仍有 452px 以上，窄屏本来就换成横向药丸，不受影响。 */
          className="hidden w-[188px] shrink-0 flex-col gap-1 overflow-y-auto border-r py-4 pl-4 pr-2 sm:flex"
          /* 2026-12-22（设计走查·设置页）：左右分栏补一条可见 1px 细线。
             不用 --tc-divider —— 它是 a25 钉死的 transparent（板块分割线取消），
             这里要的是「控件轮廓档」的 --tc-edge（浅 4.5% / 深 7% 墨），
             与药丸、卡片描边同一档，不会把界面切成格子。 */
          style={{ borderColor: 'var(--tc-edge)' }}
          aria-label={t('settings.sections')}
        >
          {SETTINGS_SECTIONS.map(({ key, labelKey, hintKey, Icon }) => {
            const active = section === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setSection(key)}
                aria-current={active ? 'page' : undefined}
                // A37：每一项下面那行灰色小字去掉了（需求「取消组件内的小字」）。
                // 信息没有丢 —— 挂到 title 上，悬停仍能看到这一区管什么；
                // 常驻显示时它只是把三个按钮各撑高一行，读起来像目录。
                data-tip={t(hintKey)}
                className="relative flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--tc-fill-hover)]"
                style={{
                  backgroundColor: active ? 'var(--tc-fill-selected)' : 'transparent',
                  /* 2026-12-21（设计走查 P0）：去掉 A134 加的 1px 内嵌品牌色边框 ——
                     深色主题下品牌色是 #e5e5e5，选中项像套了一圈焦点框，与列表选中态
                     的「淡底无描边」语言打架。选中态只靠 --tc-fill-selected 底 + 品牌色
                     文字表达；仍不用 border，避免选中/取消时行宽跳动。 */
                  color: active ? 'var(--td-brand-color)' : 'var(--td-text-color-primary)',
                }}
                data-settings-section={key}
              >
                <Icon size={16} className="shrink-0" />
                {/* `text-body` 是本项目唯一一处 Tailwind 裸字号；换成 --text-body-lg(14px)，
                    与设置页其余文字同一刻度 */}
                <span className="text-body-lg">{t(labelKey)}</span>
              </button>
            );
          })}
        </nav>

        {/* 窄屏：分区变成横向滚动的药丸。只显示标签不显示 hint ——
            一屏要放三个，hint 会把每个药丸撑到两行。 */}
        <div
          className="scrollbar-none flex shrink-0 gap-2 overflow-x-auto border-b px-4 py-2 sm:hidden"
          style={{ borderColor: 'var(--tc-divider)' }}
        >
          {SETTINGS_SECTIONS.map(({ key, labelKey, Icon }) => {
            const active = section === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setSection(key)}
                aria-current={active ? 'page' : undefined}
                className="flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-secondary transition-colors"
                style={{
                  backgroundColor: active ? 'var(--td-brand-color-light)' : 'var(--td-bg-color-component)',
                  // A115：与宽屏那条导航同一套对比度口径（见上面对未选中项的说明）。
                  // 药丸上多一层 border：未选中态的底是 --td-bg-color-component，
                  // 和面板底只差一档，没有边线时三个药丸会糊成一片。
                  // A115 续：边线走 --tc-edge-strong（7% 墨，控件轮廓档）——
                  // 原来的 10% 是「把界面切成格子」的老语言，7% 在一排
                  // 小药丸上仍然立得住。
                  color: active ? 'var(--td-brand-color)' : 'var(--td-text-color-primary)',
                  border: active ? '1px solid transparent' : '1px solid var(--tc-edge-strong)',
                }}
              >
                <Icon size={14} />
                {t(labelKey)}
              </button>
            );
          })}
        </div>

        {/* 底部留白比顶部大一档：参考图的滚动区在裁切位置看不到底边，
            但「最后一行不贴边」是硬要求 —— 24px 在深色下仍会让末行文字
            贴着弹窗圆角，故取下 32 / 上 24。

            2026-11-26：[scrollbar-gutter:stable] 让滚动条从无到有时**不改变内容宽度**。
            模型清单那屏的内容高度正好卡在临界点，之前滚动条反复出现/消失，
            右对齐的数字列整块左右移动 6px（用户录屏实证）——与 ChatPage 同款手法。 */}
        <div
          ref={panelScrollRef}
          className="tc-scroll-fade min-w-0 flex-1 overflow-y-auto px-4 pb-8 pt-6 sm:px-6 [scrollbar-gutter:stable]"
          data-fade={panelOverflowing ? '1' : undefined}
        >
          {/* 方案 B：connection 分区的外层不再挂 data-settings-panel ——
              「模型与连接」的标题 + 分段条已由内层 `data-settings-panel="connection"`
              容器承载，三段子内容各自挂 login|channel|models。这样标题闸门量到
              的 connection 面板只含一个 h2，子面板断言也保持原值。 */}
          <div
            className="w-full space-y-8"
            data-settings-panel={section === 'connection' ? undefined : section}
          >

        {/* ── 我的资料（A115）────────────────────────────────────
            需求「增加用户更换自己头像和昵称的功能，昵称可以被 agent 识别」。
            昵称由服务端存（server/user-profile.ts）并在 registry.stream() 时
            注入 systemPrompt —— 所以这里的保存是一次 PUT，不是纯本地 state。
            头像只在本机界面上用，但和昵称放一起改，用户少一个入口。 */}
        {section === 'profile' && <ProfilePanel />}

        {/* ── 记忆（A38）────────────────────────────────────────
            导航里排第一，但**默认落点仍是外观**：一是指定默认分区会让
            一批按「进来就该看到主题卡」断言的探针失效；二是「外观」确实是
            用户调得最频繁的那一项。要改默认只需要动上面的 useState。 */}
        {section === 'memory' && <MemoryPanel />}

        {/* ── 权限门禁（A40）────────────────────────────────────
            紧挨着「记忆」：两者都是「跨会话的行为配置」，区别是
            记忆喂给模型，门禁管着模型**能不能动手**。
            2026-11-12 变体 A 追加「权限管理」：持久授权可查可撤销 ——
            「永久允许」一旦落库，必须有开关，否则就是一个没有开关的放大器。
            T3-1（P0）：拆为三个职责区（自定义规则 / 持久授权 / 通知渠道配置），
            组间通栏分割线 + 组标题；规则文件路径挪到分区页脚（T3-2）。 */}
        {section === 'permission' && (
          <div>
            <PermissionRulesPanel />
            <GroupDivider />
            <PermissionGrantsSection />
            <GroupDivider />
            {/* A228：远程审批。管的是同一件事的「人不在场」那一半 ——
                门禁决策仍走本机，这里只是把请求递到手机上 */}
            <RemoteApprovalSection />
            <GroupDivider />
            {/* R-16：审批等待超时（人离开多久算放弃等待） */}
            <h3 className="tc-settings-group-title">{t('settings.permissionWait.group')}</h3>
            <PermissionWaitSetting />
          </div>
        )}

        {/* ── 外观 ────────────────────────────────────────────────
            放在最前面：它是唯一一个「一进来就该看到」的设置，
            而且不依赖任何后端数据 —— 就算登录检查还在转圈，
            用户也已经能把界面调成自己喜欢的深浅色。
            T1-1：内容区大标题取消（弹窗标题 + 导航选中态已足够）。
            T4-1：退一步方案 —— 区内拆「界面 / 窗口行为」两个分组，
            通栏分割线 + 组标题，不再从头滚到尾找不到边界。 */}
        {section === 'appearance' && (
        <div>
          <h2 className="tc-settings-heading">{t('settings.section.appearance')}</h2>
          <h3 className="tc-settings-group-title">{t('settings.appearance.groupInterface')}</h3>

          {/* 语言区两项紧挨着（语义独立：一个管界面文案，一个管 Agent 回答正文）。
              界面语言排在前面：它决定这一页其余文案的语言，属于「先选语言再调外观」
              的阅读顺序。 */}
          <InterfaceLanguageSetting />
          <AnswerLanguageSetting />

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {THEME_OPTIONS.map(({ value, labelKey, hintKey, Icon }) => {
              const selected = themePreference === value;
              return (
                <button
                  key={value}
                  type="button"
                  onClick={() => onThemePreferenceChange(value)}
                  aria-pressed={selected}
                  // A37：给探针一个稳定锚点。原先脚本按「固定浅色」这句说明文字
                  // 定位按钮，而那行字本轮被删掉了 —— 用 data 属性定位不再受文案影响。
                  data-theme-option={value}
                  // A37：按钮里的灰色小字（「跟着 Windows 的深浅色设置走」等）
                  // 去掉 —— 三个按钮的标签本身已经说清了全部意思，
                  // 那行字只是把「跟随系统」四个字又解释了一遍。
                  // 需要时悬停仍能看到（title）。
                  data-tip={t(hintKey)}
                  className="relative flex items-center gap-3 rounded-lg p-3 text-left transition-all"
                  style={{
                    // 选中态用品牌色描边 + 淡底，不用实心填充：
                    // 三张卡片并排，填实心会让视觉重心全压在被选中的那张上。
                    backgroundColor: selected ? 'var(--td-brand-color-light)' : 'var(--td-bg-color-component)',
                    // A37：描边 1.5px → 1px（需求「选中按钮后的描边调整细一些」）。
                    // 1.5px 在 100% 不透明时像一圈实线，1px 才是「选中提示」的分量。
                    // 两态都占 1px（未选中透明），选中/切换时卡片不跳。
                    border: `1px solid ${selected ? 'var(--td-brand-color)' : 'transparent'}`,
                  }}
                >
                  {/* T4-5：选中主题卡加对勾角标。A37 的用户反馈把描边压到了 1px，
                      单靠 1px 描边 + 淡底在效果图口径下不够「一眼选中」——
                      角标把选中态抬回来，描边维持 1px 不与 A37 打架。 */}
                  {selected && (
                    <span
                      className="absolute -right-1.5 -top-1.5 flex h-[18px] w-[18px] items-center justify-center rounded-full"
                      /* 2026-12-01：深色主题下品牌色反转为浅灰（#e5e5e5），
                         写死 #fff 就是浅灰底 + 白对号 ⇒ 对号彻底看不见。
                         与 ErrorBoundary.tsx 同一口径，改走 --tc-on-brand
                         （浅色 #fff / 深色 #171717），让前景随底色一起翻。 */
                      style={{ backgroundColor: 'var(--td-brand-color)', color: 'var(--tc-on-brand)' }}
                      data-theme-check
                      aria-hidden
                    >
                      <Check size={11} />
                    </span>
                  )}
                  {/* 图标盒：三枚本来就是 lucide 的线性图标（Sun / Moon / Monitor，
                      路径 fill:none、stroke 2 → 18px 下有效描边 1.5px）。看起来「实心」
                      的是外面那圈 36×36 色块：选中态品牌色实心 + 反色图标，白色笔画
                      落在黑底上糊成一团。色块去掉、只留下尺寸与对齐用的空盒；选中态
                      仍由卡片描边 + 淡底表达，图标保持单色（不因选中加色或加粗）。 */}
                  <span
                    className="flex h-9 w-9 shrink-0 items-center justify-center"
                    style={{ color: 'var(--td-text-color-secondary)' }}
                  >
                    <Icon size={18} />
                  </span>
                  <span
                    className="min-w-0 text-body-lg font-medium"
                    style={{ color: 'var(--td-text-color-primary)' }}
                  >
                    {t(labelKey)}
                  </span>
                </button>
              );
            })}
          </div>

          {/* A35：三个滑杆 + 一个统一的「还原」（T4-4 改文案）。
              原来这里是 <TransparencySlider /> 与 <GlowSettings /> 各写一行，
              两个组件各自管自己的复位入口（透明度靠双击、光斑靠一颗小链接），
              用户找不到「一起还原」的办法。 */}
          <AppearanceSliders />

          <GroupDivider />

          <h3 className="tc-settings-group-title">{t('settings.appearance.groupWindow')}</h3>

          <CloseBehaviorSetting />

          <LinkOpenModeSetting />

          <SendShortcutSetting />

          {/* P0-01：远程调试端口默认关，需要人机同屏的用户显式开。
              放在窗口行为这一组的最后 —— 它与「关窗行为 / 外链打开方式」同属
              「影响本机与外部交互的开关」，不混进主题外观三张卡。 */}
          <GroupDivider />
          <h3 className="tc-settings-group-title">{t('settings.appearance.groupAdvanced')}</h3>
          <CdpSetting />
          <McpExitSetting />
        </div>
        )}

        {/* ── 启动与检测 ──────────────────────────────────────────
            新增分区。这里只放启动期探测配置，不搬外观里任何既有面板 ——
            用户要求「功能和 UI 不改」，所以外观/窗口行为/高级保持原样。 */}
        {section === 'startup' && <StartupProbeSetting />}

        {/* ── 模型与连接（方案 B：三合一 + 顶部分段）────────────────
            登录配置 / 模型通道 / 模型清单合并为一个导航分区，进入后顶部
            分段按 ① 官方登录 → ② API 通道 → ③ 模型目录 切换。
            内层 `data-settings-panel={connectionTab}` 保留三值语义，
            旧深链 ?section=login|channel|models 与面板断言全部兼容。 */}
        {section === 'connection' && (
        <div>
          <div data-settings-panel="connection">
          {/* 分区根：标题 + 分段条同层包裹，标题保持面板首行（标题闸门 above=0） */}
          <div>
          <h2 className="tc-settings-heading">{t('settings.section.connection')}</h2>
          <div
            className="flex gap-1 rounded-lg p-1"
            style={{ backgroundColor: 'var(--td-bg-color-secondarycontainer)' }}
            role="tablist"
            aria-label={t('settings.section.connection')}
            data-connection-tabs
          >
            {CONNECTION_SUB_TABS.map(({ key, labelKey }) => {
              const active = connectionTab === key;
              return (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setConnectionTab(key)}
                  data-connection-tab={key}
                  className="flex-1 rounded-md px-3 py-2 text-body-lg transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--td-bg-color-container)' : 'transparent',
                    color: active ? 'var(--td-text-color-primary)' : 'var(--td-text-color-secondary)',
                    fontWeight: active ? 600 : 400,
                  }}
                >
                  {t(labelKey)}
                </button>
              );
            })}
          </div>
          </div>
          </div>

          <div className="mt-6" data-settings-panel={connectionTab}>
        {/* ── 分段①：登录配置 ─────────────────────────────────────
            T1-1：内容区大标题取消。T5-1（P0）：去掉「方式 N」编号，改两组
            「WorkBuddy 登录 / 其他 Agent 凭据」，组间通栏分割线 + 组标题。
            T5-6：标题右侧不再单设「刷新」—— 登录态在进分区时自动检查，
            WorkBuddy 产品版本区自带的「重新检测」负责手动复检。 */}
        {connectionTab === 'login' && (
        <div>
          {/* T5-1 组一：WorkBuddy 登录 */}
          <h2 className="tc-settings-heading">{t('settings.section.login')}</h2>
          <h3 className="tc-settings-group-title">{t('settings.login.groupWorkbuddy')}</h3>

          {/* 当前状态（T5-2：状态行带上对象名「WorkBuddy」，不再是一句悬空的「未登录」） */}
          <div className="mb-2 flex items-center gap-3">
            {loginStatus.checking ? (
              <>
                <Loading size="small" />
                <span style={{ color: 'var(--td-text-color-secondary)' }}>
                  {t('settings.login.checking')}
                </span>
              </>
            ) : loginStatus.isLoggedIn ? (
              <>
                <CircleCheck
                  size={20}
                  style={{ color: 'var(--td-success-color)' }}
                />
                <span style={{ color: 'var(--td-text-color-primary)' }}>
                  {t('settings.login.statusLine', { status: t('settings.login.detected') })}
                </span>
                <Tag size="small" variant="outline">
                  {loginStatus.method === 'env' ? t('settings.login.methodEnv') : t('settings.login.methodCli')}
                </Tag>
                {loginStatus.method === 'env' && loginStatus.apiKey && (
                  <span
                    className="text-body font-mono"
                    style={{ color: 'var(--td-text-color-secondary)' }}
                  >
                    {loginStatus.apiKey}
                  </span>
                )}
              </>
            ) : (
              <>
                <CircleX
                  size={20}
                  style={{ color: 'var(--tc-type-help-color)' }}
                />
                <span style={{ color: 'var(--td-text-color-secondary)' }}>
                  {t('settings.login.statusLine', { status: t('settings.login.notLoggedIn') })}
                </span>
              </>
            )}
          </div>
          {/* 12-29：WorkBuddy 官方登录收敛为极简操作卡；手动环境变量 / 产品版本
              全部收进下方折叠区，避免与模型通道混在一起占满整页。 */}
          <div className="mt-4 flex items-center gap-2" data-wb-login-actions>
            <TcButton
              intent="primary"
              loading={wbSwitching}
              onClick={handleWorkbuddySwitchAccount}
            >
              {t('settings.login.wbSwitchAccount')}
            </TcButton>
            <TcButton
              intent="secondary"
              loading={wbCleaning}
              onClick={handleCleanChannelEndpoint}
            >
              {t('settings.login.wbCleanEndpoint')}
            </TcButton>
          </div>
          <p className="tc-hint mt-3" data-wb-quick-hint>
            {t('settings.login.wbQuickHint')}
          </p>

          {/* T5-2：其余 Agent 的登录态各有凭据行，这里只留一行摘要指向下方凭据组 */}
          <p className="tc-hint mb-6" data-login-others-summary>
            {t('settings.login.othersSummary')}
          </p>

          <details className="mb-6" data-wb-advanced>
            <summary className="tc-hint cursor-pointer">{t('settings.login.wbAdvanced')}</summary>
            <div className="mt-4">
          {/* 环境变量配置 */}
          <div className="mb-6">
            {/* A115（需求「设置页的菜单文字高亮、提高对比度」）：
                子标题原来是 secondary(#737373)，压在 #f5f5f5 上约 3.6:1，
                比正文虚一档。提到 primary，与分区标题同一刻度。 */}
            <h3 className="tc-settings-group-title tc-settings-group-title--strong">
              {t('settings.login.method1')}
            </h3>

            {showEnvConfig ? (
              <div className="space-y-3">
                {/* A137：这 4 个字段是**表单**（带 label、两列网格、要往里填东西），
                    走 32 档；原来 24，与同屏「模型清单」的 32 输入框并排时像没做完。
                    下面「保存/取消」是它们的伴生按钮，跟着输入框走同一档 ——
                    同一行里 32 输入 + 24 按钮是最容易被看成 bug 的组合。
                    列表行内的圆形「编辑/删除」不动（那是行内动作，24 是对的）。 */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      className="text-secondary block mb-1"
                      style={{ color: 'var(--tc-type-help-color)' }}
                    >
                      CODEBUDDY_API_KEY
                    </label>
                    <Input
                      type="password"
                      value={envConfig.apiKey}
                      onChange={(v) => setEnvConfig(prev => ({ ...prev, apiKey: v as string }))}
                      placeholder={t('settings.login.apiKeyPlaceholder')}
                    />
                  </div>
                  <div>
                    <label
                      className="text-secondary block mb-1"
                      style={{ color: 'var(--tc-type-help-color)' }}
                    >
                      CODEBUDDY_AUTH_TOKEN
                    </label>
                    <Input
                      type="password"
                      value={envConfig.authToken}
                      onChange={(v) => setEnvConfig(prev => ({ ...prev, authToken: v as string }))}
                      placeholder={t('settings.login.authTokenPlaceholder')}
                    />
                  </div>
                  <div>
                    <label
                      id="env-internet-label"
                      className="text-secondary block mb-1"
                      style={{ color: 'var(--tc-type-help-color)' }}
                    >
                      CODEBUDDY_INTERNET_ENVIRONMENT
                    </label>
                    <EnumSelect
                      id="env-internet"
                      labelledBy="env-internet-label"
                      value={envConfig.internetEnv}
                      placeholder={t('settings.login.internetEnvPlaceholder')}
                      clearable
                      options={[
                        { label: 'internal', value: 'internal' },
                        { label: 'iOA', value: 'iOA' },
                      ]}
                      onChange={v => setEnvConfig(prev => ({
                        ...prev, internetEnv: v as '' | 'internal' | 'iOA',
                      }))}
                    />
                  </div>
                  <div>
                    <label
                      className="text-secondary block mb-1"
                      style={{ color: 'var(--tc-type-help-color)' }}
                    >
                      CODEBUDDY_BASE_URL
                    </label>
                    <Input
                      value={envConfig.baseUrl}
                      onChange={(v) => setEnvConfig(prev => ({ ...prev, baseUrl: v as string }))}
                      placeholder={t('settings.login.baseUrlPlaceholder')}
                    />
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <TcButton
                    intent="primary"
                    onClick={saveEnvConfig}
                    loading={savingEnv}
                  >
                    {t('settings.login.save')}
                  </TcButton>
                  <TcButton
                    intent="text"
                    onClick={() => {
                      setShowEnvConfig(false);
                      setEnvConfig({ apiKey: '', authToken: '', internetEnv: '', baseUrl: '' });
                    }}
                  >
                    {t('settings.common.cancel')}
                  </TcButton>
                  <span
                    className="text-secondary"
                    style={{ color: 'var(--tc-type-help-color)' }}
                  >
                    {t('settings.login.processOnly')}
                  </span>
                </div>
              </div>
            ) : (
              <TcButton
                onClick={() => setShowEnvConfig(true)}
              >
                {t('settings.login.configureEnv')}
              </TcButton>
            )}
          </div>

          {/* CLI 登录（T5-3：加「打开登录终端」主按钮；文档链接降为次级文字链） */}
          <div>
            {/* A115：同「环境变量」，子标题提到 primary 提高对比度 */}
            <h3 className="tc-settings-group-title tc-settings-group-title--strong">
              {t('settings.login.method2')}
            </h3>
            <div className="flex items-center gap-3">
              <code
                className="px-3 py-1.5 rounded text-body"
                style={{
                  backgroundColor: 'var(--td-bg-color-component)',
                  color: 'var(--td-text-color-primary)'
                }}
              >
                codebuddy
              </code>
              <Link
                href="https://www.codebuddy.ai/docs/zh/cli/settings"
                target="_blank"
                theme="default"
                size="small"
              >
                {t('settings.login.viewDocs')}
              </Link>
            </div>
            <div className="mt-3">
              {/* T5-3 修正（2026-11-19 用户实测）：WorkBuddy 无已核实的 CLI 登录命令
                 （login 表仅收录 opencode）——对它开登录终端会回退 spawn opencode ENOENT，
                 且浏览器 OAuth 完成后 CLI keyblob 并不刷新（实测 keyblob 停留在 11-09）。
                 WorkBuddy 的登录路径 = 桌面客户端登录态共享，改为指引文案。 */}
              <div
                className="text-secondary leading-relaxed"
                style={{ color: 'var(--td-text-color-secondary)' }}
                data-wb-login-guide
              >
                {t('settings.login.workbuddyGuide')}
              </div>
            </div>
          </div>

          {loginStatus.error && !loginStatus.isLoggedIn && (
            <div
              className="text-secondary mt-4"
              style={{ color: 'var(--tc-type-help-color)' }}
            >
              {loginStatus.error}
            </div>
          )}

          {/* ── WorkBuddy 产品版本（A211）────────────────────────────
              官方把国内版 / 国际版安装程序合并后，活跃数据根会在
              .workbuddy 与 .workbuddy-ai 之间换；应用仍读旧目录就是 401，
              而「在桌面端重新登录」只刷新新目录，构成无效循环。
              它是排查登录问题的第一站，也是恢复话术指向的落点。
              T5-1：归入组一「WorkBuddy 登录」。 */}
          <div className="mt-8" data-workbuddy-profile-section>
            <h3 className="tc-settings-group-title tc-settings-group-title--strong flex items-center gap-1.5">
              {t('settings.wbProfile.title')}
              <InfoHint
                label={t('settings.wbProfile.hintLabel')}
                text={t('settings.wbProfile.hint')}
              />
            </h3>
            <WorkbuddyProfileSettings onChanged={onCredentialsSaved} />
          </div>
            </div>
          </details>

          <GroupDivider />

          {/* T5-1 组二：其他 Agent 凭据 */}
          <h3 className="tc-settings-group-title">{t('settings.login.groupOthers')}</h3>

          {/* ── Agent API Key（A30）─────────────────────────────────
              上面两节管的是 WorkBuddy（CodeBuddy SDK）。豆包 / Gemini / Kimi
              走的是各自的 Key，之前**只能靠进程环境变量** —— 打包版用户
              根本没有「设置环境变量」这个动作，于是名册上永远是「未登录」。
              这一节把那条路补上：填完即落盘、即重探。 */}
          <div className="mt-6" data-agent-credentials-section>
            <h3 className="tc-settings-group-title tc-settings-group-title--strong flex items-center gap-1.5">
              {t('settings.login.method3')}
              <InfoHint
                label={t('settings.login.method3HintLabel')}
                text={t('settings.login.method3Hint')}
              />
            </h3>
            <AgentCredentialSettings onSaved={onCredentialsSaved} />
          </div>

          {/* ── 自定义模型厂商（A129）────────────────────────────────
              原先这个入口在通讯录「+ → 自定义 Agent」，与这里的 Key 配置
              各存一半：那边存地址和模型，这边存 Key。合并到同一页之后，
              用户填完地址能立刻拉模型清单、测连通，再保存。 */}
          <div className="mt-8" data-provider-section>
            <h3 className="tc-settings-group-title tc-settings-group-title--strong flex items-center gap-1.5">
              {t('settings.login.method4')}
              <InfoHint
                label={t('settings.login.method4HintLabel')}
                text={t('settings.login.method4Hint')}
              />
            </h3>
            <ProviderSettings onChanged={onCredentialsSaved} autoOpen={autoOpenProvider} />
          </div>

          {/* T5-3：登录代管终端。进程退出后服务端自动复检，这里再刷一次
              顶部的 WorkBuddy 登录状态行，让「未登录 → 已登录」立刻可见。 */}
          {loginTerminalAgent && (
            <LoginTerminalDialog
              agent={loginTerminalAgent}
              onClose={() => {
                setLoginTerminalAgent(null);
                void checkLoginStatus();
              }}
            />
          )}
        </div>
        )}

        {/* ── 分段②：模型通道 ─────────────────────────────────────
            第三方厂商 API（地址 + Key + 模型名）的一次性配置，以及作用域
            （哪些 Agent 能拿到 Key）。独立存储（data/model-channels.json），
            与「登录配置」的官方登录凭据是两套东西。 */}
        {connectionTab === 'channel' && <ModelChannelSettings />}

        {/* ── 分段③：模型清单 ─────────────────────────────────────
            模型菜单是运行时枚举出来的（CLI / SDK），缓存 24 小时。这一节把
            「枚举到几条、上次什么时候、从哪来」摆出来，并给一个手动刷新 ——
            否则用户碰到「官方上新了但菜单里没有」时完全没有抓手。
            T1-1：内容区大标题取消；原挂在标题旁的 ⓘ 说明降为表格下方一行小字。 */}
        {connectionTab === 'models' && (
        <div>
          {/* 2026-12-23：补分区标题（= 导航标签）。此前首行是那颗「去模型通道」文字链，
              整页没有标题，与其余分区对不齐 —— 现在标题与跳转入口同一行。 */}
          <div className="tc-settings-heading-row">
            <h2 className="tc-settings-heading">{t('settings.section.models')}</h2>
            <TcButton intent="text" onClick={() => setConnectionTab('channel')}>
              {t('settings.channel.modelsLink')}
            </TcButton>
          </div>
          <div className="space-y-8">
            <ModelCatalogSettings onRefreshed={onModelsRefreshed} />
            {/* 用户登记的自定义 provider/model 路由。作为「模型清单」的子块，
                不新增导航分区（a28/a37 钉死了分区数量），保存/删除走事件总线
                让聊天模型菜单立即重取。 */}
            <ModelRouteSettings />
          </div>
        </div>
        )}

          </div>
        </div>
        )}

        {/* ── 远程访问（批次 2）────────────────────────────────────
            用自己的服务器中继，远程端（Muse / 3D 办公室 / 通用 bot）配对后
            按白名单命令远程指挥本机 OPC。默认关闭、不新开端口。 */}
        {section === 'remote' && <RemoteRelaySettings />}

        {/* ── 自定义助手（T7-1 改名：原「助手人设」，更早叫「自定义 Agent」） */}
        {section === 'agents' && (
        <div>
          {/* 2026-12-23：补分区标题（= 导航标签）。此前自定义助手是唯一一个连标题都没有的
              分区，进来直接是列表/表单。 */}
          <h2 className="tc-settings-heading">{t('settings.section.agents')}</h2>
          <div className="space-y-6">
              {/* 创建/编辑表单 */}
              {isCreating ? (
                <div 
                  className="p-5 rounded-xl border"
                  style={{ 
                    backgroundColor: 'var(--td-bg-color-container)',
                    borderColor: 'var(--td-component-border)'
                  }}
                >
                  <div className="space-y-4">
                    <div className="flex justify-between items-center mb-2">
                      <h4 className="text-base font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                        {editingAgent ? t('settings.agents.editTitle') : t('settings.agents.createTitle')}
                      </h4>
                      <TcButton intent="text" onClick={resetForm}>{t('settings.common.cancel')}</TcButton>
                    </div>
                    
                    <Form labelAlign="top">
                      <Form.FormItem label={t('settings.agents.nameLabel')} requiredMark>
                        <Input 
                          value={formData.name}
                          onChange={(v) => setFormData(prev => ({ ...prev, name: v as string }))}
                          placeholder={t('settings.agents.namePlaceholder')}
                        />
                      </Form.FormItem>
                      
                      <Form.FormItem label={t('settings.agents.descLabel')}>
                        <Input 
                          value={formData.description}
                          onChange={(v) => setFormData(prev => ({ ...prev, description: v as string }))}
                          placeholder={t('settings.agents.descPlaceholder')}
                        />
                      </Form.FormItem>
                      
                      <Form.FormItem label={t('settings.agents.iconColorLabel')}>
                        <div className="flex gap-4">
                          <div className="flex gap-2">
                            {PRESET_ICONS.map(({ name, icon: Icon }) => (
                              <button
                                key={name}
                                type="button"
                                className="w-9 h-9 rounded-lg flex items-center justify-center transition-all border-2"
                                style={{
                                  backgroundColor: formData.icon === name ? formData.color : 'transparent',
                                  color: formData.icon === name ? 'white' : 'var(--td-text-color-secondary)',
                                  borderColor: formData.icon === name ? formData.color : 'var(--td-component-border)',
                                }}
                                onClick={() => setFormData(prev => ({ ...prev, icon: name }))}
                              >
                                <Icon size={18} />
                              </button>
                            ))}
                          </div>
                          <div className="flex gap-1.5 items-center">
                            {PRESET_COLORS.map(color => (
                              <button
                                key={color}
                                type="button"
                                className="w-7 h-7 rounded-full flex items-center justify-center transition-transform hover:scale-110"
                                style={{ backgroundColor: color }}
                                onClick={() => setFormData(prev => ({ ...prev, color }))}
                              >
                                {formData.color === color && <Check style={{ color: 'white' }} size={14} />}
                              </button>
                            ))}
                          </div>
                        </div>
                      </Form.FormItem>
                      
                      <Form.FormItem label={t('settings.agents.permissionLabel')}>
                        <Select
                          value={formData.permissionMode}
                          onChange={(v) => setFormData(prev => ({ ...prev, permissionMode: v as PermissionMode }))}
                          style={{ width: '100%' }}
                        >
                          {PERMISSION_MODES.map(mode => (
                            <Select.Option
                              key={mode.value}
                              value={mode.value}
                              label={t(mode.labelKey)}
                              data-permission-mode={mode.value}
                            >
                              <div className="flex flex-col py-1">
                                <span
                                  className="text-body"
                                  style={{
                                    color: mode.danger
                                      ? 'var(--tc-status-danger)'
                                      : 'var(--td-text-color-primary)',
                                  }}
                                >
                                  {t(mode.labelKey)}
                                </span>
                                <span
                                  className="text-secondary"
                                  style={{
                                    color: mode.danger
                                      ? 'var(--tc-status-danger)'
                                      : 'var(--tc-type-help-color)',
                                  }}
                                >
                                  {t(mode.descKey)}
                                </span>
                              </div>
                            </Select.Option>
                          ))}
                        </Select>
                      </Form.FormItem>
                      
                      <Form.FormItem label={t('settings.agents.systemPromptLabel')} requiredMark>
                        <Textarea 
                          value={formData.systemPrompt}
                          onChange={(v) => setFormData(prev => ({ ...prev, systemPrompt: v as string }))}
                          placeholder={t('settings.agents.systemPromptPlaceholder')}
                          autosize={{ minRows: 4, maxRows: 8 }}
                        />
                      </Form.FormItem>
                    </Form>
                    
                    <div className="flex justify-end gap-2 pt-2">
                      <TcButton onClick={resetForm}>{t('settings.common.cancel')}</TcButton>
                      <TcButton intent="primary" onClick={handleSave}>
                        {editingAgent ? t('settings.agents.saveChanges') : t('settings.agents.create')}
                      </TcButton>
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  {/* 快速模板。
                      T7-2（UI 优化 2026-11-18）：模板卡补一行描述小字 + 右侧
                      「使用模板」—— 描述原是「选哪个」的决策依据，却只藏在
                      悬停 title 里；描述取自原悬停文案（settings.agents.template.*Desc）。
                      点击行为不变：整卡可点，直接进表单预填，「使用模板」只是
                      把这件事说出口。区说明见上方 intro；这里再区分一下
                      「模板（起点）」与「我的 Agent（成品）」。 */}
                  <div>
                    <h4 className="text-body font-medium mb-1" style={{ color: 'var(--td-text-color-secondary)' }}>
                      {t('settings.agents.quickCreate')}
                    </h4>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      {PRESET_TEMPLATES.map(template => {
                        const Icon = getIconComponent(template.icon);
                        return (
                          <div
                            key={template.nameKey}
                            data-agent-template
                            // A37：内置助手不再用彩色块（需求「不要彩色填充」）。
                            // 四个模板各一个高饱和色块，一屏看下来像四条色带，
                            // 而它们只是「快捷入口」—— 真正的身份色属于用户自己
                            // 创建的 Agent（下面「我的 Agent」里仍保留）。
                            data-tip={t(template.descKey)}
                            className="flex cursor-pointer items-center gap-3 rounded-lg p-3 transition-all hover:shadow-card"
                            style={{ backgroundColor: 'var(--td-bg-color-component)' }}
                            onClick={() => handleUseTemplate(template)}
                          >
                            <div
                              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
                              style={{
                                backgroundColor: 'var(--td-bg-color-container)',
                                color: 'var(--td-text-color-secondary)',
                              }}
                            >
                              <Icon size={18} />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div
                                className="truncate font-medium"
                                style={{ color: 'var(--td-text-color-primary)' }}
                              >
                                {t(template.nameKey)}
                              </div>
                              {/* T7-2：描述常驻可见（原仅悬停 title） */}
                              <div
                                className="truncate text-caption"
                                style={{ color: 'var(--td-text-color-secondary)' }}
                              >
                                {t(template.descKey)}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* 自定义创建按钮。
                      A37：① 文案「从头创建 Agent」→「创建 Agent」；
                      ② `variant="dashed" + block` 是一条横贯整栏的虚线大框，
                      比上面的模板卡片还显眼 —— 它只是一个入口，不该抢主位；
                      改成和「配置环境变量」同规格的 outline 小按钮，左对齐。 */}
                  <div>
                    {/* A137：分区级入口，与「配置环境变量」同档 —— A37 的注释里
                        就写明「改成和「配置环境变量」同规格的 outline 小按钮」，
                        所以这两颗必须一起动，不能只升一颗（那就破了 A37 的约定）。 */}
                    <TcButton
                      icon={<Plus />}
                      onClick={() => setIsCreating(true)}
                      data-create-agent
                    >
                      {t('settings.agents.create')}
                    </TcButton>
                  </div>

                  {/* 已有的自定义 Agent */}
                  {customAgents.length > 0 && (
                    <div>
                      <h4 className="text-body font-medium mb-3" style={{ color: 'var(--td-text-color-secondary)' }}>
                        {t('settings.agents.myAgents', { n: customAgents.length })}
                      </h4>
                      <div className="space-y-2">
                        {customAgents.map(agent => {
                          const Icon = getIconComponent(agent.icon || 'Bot');
                          return (
                            <div 
                              key={agent.id} 
                              className="p-3 rounded-lg"
                              style={{ backgroundColor: 'var(--td-bg-color-component)' }}
                            >
                              <div className="flex items-center gap-3">
                                <div 
                                  className="tc-tile w-10 h-10 rounded-lg flex items-center justify-center flex-shrink-0"
                                  style={{ '--tile': agent.color || DEFAULT_AGENT_COLOR } as CSSProperties}
                                >
                                  <Icon size={20} />
                                </div>
                                {/* A37：名称下那行描述去掉了（需求「取消 agent 下方的小字」）。
                                    描述仍在 title 里，悬停可见 —— 列表要的是「一眼扫完」，
                                    每行多一行小字会把行高翻倍、扫读反而更慢。 */}
                                <div
                                  className="min-w-0 flex-1 truncate font-medium"
                                  style={{ color: 'var(--td-text-color-primary)' }}
                                  data-tip={agent.description || agent.systemPrompt.slice(0, 50) + '...'}
                                >
                                  {agent.name}
                                </div>
                                <div className="flex gap-1">
                                  <Tooltip content={t('settings.agents.editTooltip')}>
                                    <TcButton
                                      intent="text"
                                      shape="circle"
                                      size="small"
                                      icon={<PencilLine />}
                                      onClick={() => handleEdit(agent)}
                                    />
                                  </Tooltip>
                                  <Popconfirm
                                    content={t('settings.agents.deleteConfirm')}
                                    onConfirm={() => handleDelete(agent.id)}
                                  >
                                    <Tooltip content={t('settings.agents.deleteTooltip')}>
                                      <TcButton
                                        intent="text"
                                        shape="circle"
                                        size="small"
                                        icon={<Trash2 />}
                                      />
                                    </Tooltip>
                                  </Popconfirm>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {/* ── 关于与隐私 ──────────────────────────────────────────
            A141：版本信息、隐私承诺、官网/源码/反馈入口与点星引导。
            遥测模块已整体删除，这一页不再有统计开关 —— 没有可关的东西，
            给一个灰着的开关反而是误导。
            放在最后：用户平时不会来，但报 issue 前会被指引到这里。 */}
        {/* B1：最近删除。放在「关于」之前 —— 用户找「删掉的会话还能不能救」
            会往设置里翻，但不该抢占常用分区的位置。 */}
        {section === 'trash' && <TrashPanel />}
        {section === 'data' && <DataSafetyPanel />}
        {section === 'about' && <AboutPanel />}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * 关闭窗口的行为（A154）。
 *
 * 三档与用户看到的现象一一对应，**默认直接退出** —— A154 之前这就是唯一
 * 行为，加设置不该顺带改老用户的习惯（见 `src/closeBehavior.ts`）。
 *
 * 值只写服务端偏好：主进程与 Express 同进程，下一次关窗口读到的就是新值，
 * 不需要额外 IPC（理由写在 `src/closeBehavior.ts` 顶部）。
 */
const CLOSE_BEHAVIOR_OPTIONS: Array<{
  value: CloseBehavior;
  labelKey: MessageKey;
  hintKey: MessageKey;
  Icon: typeof Monitor;
}> = [
  {
    value: 'quit',
    labelKey: 'settings.closeBehavior.quit',
    hintKey: 'settings.closeBehavior.quitHint',
    Icon: Power,
  },
  {
    value: 'tray',
    labelKey: 'settings.closeBehavior.tray',
    hintKey: 'settings.closeBehavior.trayHint',
    Icon: Minimize2,
  },
  {
    value: 'ask',
    labelKey: 'settings.closeBehavior.ask',
    hintKey: 'settings.closeBehavior.askHint',
    Icon: HelpCircle,
  },
];

function CloseBehaviorSetting() {
  const { t } = useTranslation();
  const [behavior, setBehavior] = useState<CloseBehavior>(readCloseBehavior);
  const options = CLOSE_BEHAVIOR_OPTIONS.map(o => ({
    ...o,
    label: t(o.labelKey),
    hint: t(o.hintKey),
  }));

  return (
    <div
      className="opc-enum-setting"
      data-close-behavior-setting
      // T4-1：本行是「窗口行为」组的第一行，组标题下不再画行分隔线（效果图口径）。
      style={{ borderTop: 'none' }}
    >
      {/* 标题与下拉同一行：标题占左侧、下拉用 margin-left:auto 贴该行右边缘，
          右边缘就是分组内容宽度的右边界，和上面的主题卡、下面的说明文字同一条线。 */}
      <div className="opc-enum-setting__row">
        {/* 参考图的左列是「标签 + 说明」两行、整体与右侧控件垂直居中，
            说明就在标签下 4px —— 所以说明放在左列里，而不是行外另起一段。 */}
        <div className="opc-enum-setting__text">
          <div className="opc-enum-setting__title">
            <label className="opc-enum-setting__label" id="opc-close-behavior-label">
              {t('settings.closeBehavior.label')}
            </label>
          </div>
          {/* A222：当前选项的说明不再常驻占两行 —— 选项名（直接退出 /
              最小化到托盘 / 每次询问）已经把意思说完了，需要细节时 info
              图标里带 note。四处 enum 设置同口径。 */}
        </div>
        {/* 自绘下拉：原生 select 的展开菜单由操作系统绘制、边线无法软化，
            换成自绘面板才能让弹层走设计令牌。键盘与朗读语义见 EnumSelect。 */}
        <EnumSelect
          id="opc-close-behavior"
          labelledBy="opc-close-behavior-label"
          triggerAttrs={{ 'data-close-behavior-select': '' }}
          optionAttrs={value => ({ 'data-close-behavior': value })}
          value={behavior}
          options={options}
          onChange={next => setBehavior(saveCloseBehavior(next))}
        />
      </div>
    </div>
  );
}

/**
 * Phase 3：发送快捷键。
 *
 * 默认仍是 Enter 发送 —— 加这个设置不能偷偷改老用户的肌肉记忆。
 * 切到 mod-enter 后纯粹把 Enter 交还给换行，Shift+Enter 与输入法保护不变。
 * 改动同时走偏好落盘（下次启动生效）与自定义事件（本会话立即生效）。
 */
function SendShortcutSetting() {
  const { t } = useTranslation();
  const [value, setValue] = useState<'enter' | 'mod-enter'>(
    () => bootPref('sendShortcut') ?? 'enter'
  );
  const options = [
    {
      value: 'enter' as const,
      label: t('settings.sendShortcut.enter'),
      hint: t('settings.sendShortcut.enterHint'),
    },
    {
      value: 'mod-enter' as const,
      label: t('settings.sendShortcut.modEnter'),
      hint: t('settings.sendShortcut.modEnterHint'),
    },
  ];
  return (
    <div className="opc-enum-setting" data-send-shortcut-setting>
      <div className="opc-enum-setting__row">
        <div className="opc-enum-setting__text">
          <div className="opc-enum-setting__title">
            <label className="opc-enum-setting__label" id="opc-send-shortcut-label">
              {t('settings.sendShortcut.label')}
            </label>
          </div>
        </div>
        <EnumSelect
          id="opc-send-shortcut"
          labelledBy="opc-send-shortcut-label"
          triggerAttrs={{ 'data-send-shortcut-select': '' }}
          optionAttrs={v => ({ 'data-send-shortcut': v })}
          value={value}
          options={options}
          onChange={next => {
            setValue(next);
            pushPrefs({ sendShortcut: next });
            window.dispatchEvent(new CustomEvent('opc:send-shortcut-change', { detail: next }));
          }}
        />
      </div>
    </div>
  );
}

/**
 * R-16：审批等待超时。
 *
 * 默认「不限时」——与加这个设置之前逐字节一致（等待审批期间空闲计时暂停）。
 * 可选 15 / 30 / 60 分钟：到点由引擎对挂起审批自动拒绝（reasonCode=timeout）
 * 并中止本轮（failed / permission_timeout）。仅对由引擎监管审批的通道生效。
 */
type PermissionWaitKey = 'off' | '15' | '30' | '60';
const PERMISSION_WAIT_MS: Record<PermissionWaitKey, PermissionWaitMs> = {
  off: 0,
  '15': 15 * 60_000,
  '30': 30 * 60_000,
  '60': 60 * 60_000,
};
const PERMISSION_WAIT_KEYS: readonly PermissionWaitKey[] = ['off', '15', '30', '60'];

function PermissionWaitSetting() {
  const { t } = useTranslation();
  const [value, setValue] = useState<PermissionWaitKey>(() => {
    const boot = bootPref('permissionWaitMs');
    return PERMISSION_WAIT_KEYS.find(key => PERMISSION_WAIT_MS[key] === boot) ?? 'off';
  });
  const options: Array<{ value: PermissionWaitKey; label: string; hint: string }> = [
    {
      value: 'off',
      label: t('settings.permissionWait.off'),
      hint: t('settings.permissionWait.offHint'),
    },
    { value: '15', label: t('settings.permissionWait.m15'), hint: t('settings.permissionWait.m15Hint') },
    { value: '30', label: t('settings.permissionWait.m30'), hint: t('settings.permissionWait.m30Hint') },
    { value: '60', label: t('settings.permissionWait.m60'), hint: t('settings.permissionWait.m60Hint') },
  ];
  return (
    <div className="opc-enum-setting" data-permission-wait-setting>
      <div className="opc-enum-setting__row">
        <div className="opc-enum-setting__text">
          <div className="opc-enum-setting__title">
            <label className="opc-enum-setting__label" id="opc-permission-wait-label">
              {t('settings.permissionWait.label')}
            </label>
          </div>
        </div>
        <EnumSelect
          id="opc-permission-wait"
          labelledBy="opc-permission-wait-label"
          triggerAttrs={{ 'data-permission-wait-select': '' }}
          optionAttrs={v => ({ 'data-permission-wait': v })}
          value={value}
          options={options}
          onChange={next => {
            setValue(next);
            pushPrefs({ permissionWaitMs: PERMISSION_WAIT_MS[next] });
          }}
        />
      </div>
      <p className="tc-hint mt-2" data-permission-wait-note>
        {t('settings.permissionWait.note')}
      </p>
    </div>
  );
}

/**
 * 正文外链的默认打开方式（A174）。
 *
 * 两档，默认**系统浏览器** —— 这是加这个设置之前唯一的行为，不能借
 * 「加个选项」把老用户的习惯改掉。
 *
 * 选中态**不用品牌色**：这一项表达的是「同一件事的两种打开位置」，
 * 没有一个比另一个更「主推」；用描边 + 微底色表达足以说明，也避免和
 * 上面的关闭行为三档在视觉上抢注意力。
 */
const LINK_OPEN_OPTIONS: Array<{
  value: LinkOpenMode;
  labelKey: MessageKey;
  hintKey: MessageKey;
  Icon: typeof Globe;
}> = [
  {
    value: 'system',
    labelKey: 'settings.linkOpen.system',
    hintKey: 'settings.linkOpen.systemHint',
    Icon: Globe,
  },
  {
    value: 'in-app',
    labelKey: 'settings.linkOpen.inApp',
    hintKey: 'settings.linkOpen.inAppHint',
    Icon: Layers,
  },
];

/**
 * 「远程调试端口」（CDP / 人机同屏）开关（P0-01）。
 *
 * 默认关是安全默认：端口一开，本机任何进程都能驱动应用的所有页面。
 * 需要「Agent 点哪、用户看哪」的人显式打开。⚠️ 必须重启才生效 ——
 * Chromium 的调试开关只能在 app ready 前追加，这条限制不能藏在文档里。
 * data-cdp-setting / data-cdp-switch 是给闸门用的稳定锚点。
 */
function CdpSetting() {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState<boolean>(readCdpEnabled);

  return (
    <div className="opc-enum-setting" data-cdp-setting>
      <div className="opc-enum-setting__row">
        <div className="opc-enum-setting__text">
          <div className="opc-enum-setting__title">
            <label className="opc-enum-setting__label" id="opc-cdp-label">
              {t('settings.cdp.label')}
            </label>
          </div>
          <p className="tc-hint mt-1">{t('settings.cdp.hint')}</p>
        </div>
        <span data-cdp-switch>
          <Switch
            value={enabled}
            onChange={v => setEnabled(saveCdpEnabled(!!v))}
            aria-label={t('settings.cdp.switch')}
          />
        </span>
      </div>
      <p className="tc-hint mt-2" data-cdp-restart-note>
        {t('settings.cdp.restartNote')}
      </p>
      {enabled && (
        <p className="tc-hint mt-1" data-cdp-active-warning style={{ color: 'var(--tc-status-danger)' }}>
          {t('settings.cdp.activeWarning')}
        </p>
      )}
    </div>
  );
}

/**
 * C6 外部委派出口：默认关。打开后本机其它程序可用 harness token 通过
 * 127.0.0.1 上的 MCP 把任务委派给 OPC；这不是让应用监听公网。
 */
function McpExitSetting() {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState<boolean>(readMcpExitEnabled);
  return (
    <div className="opc-enum-setting" data-mcp-exit-setting>
      <div className="opc-enum-setting__row">
        <div className="opc-enum-setting__text">
          <div className="opc-enum-setting__title">
            <label className="opc-enum-setting__label" id="opc-mcp-exit-label">
              {t('settings.mcpExit.label')}
            </label>
          </div>
          <p className="tc-hint mt-1">{t('settings.mcpExit.hint')}</p>
        </div>
        <span data-mcp-exit-switch>
          <Switch
            value={enabled}
            onChange={v => setEnabled(saveMcpExitEnabled(!!v))}
            aria-label={t('settings.mcpExit.switch')}
          />
        </span>
      </div>
    </div>
  );
}

/**
 * 启动探测（2026-12-19）。
 *
 * 三档语义固定：关闭 / 全部 / 自定义。默认值是「开启 + 全部」——
 * 缺键用户的行为与加这个功能之前逐字节一致。手动重新探测与单 Agent
 * 探测不读这个开关，界面文案必须说清，否则用户会以为关掉后什么都探不了。
 */
interface StartupProbeAgentOption {
  id: string;
  name: string;
  /** 状态词是否为「在线」—— 排序键，与通讯录 / 模型清单同一口径 */
  ready: boolean;
}

function StartupProbeSetting() {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState<StartupProbePref>(readStartupProbePref);
  const [catalogRefresh, setCatalogRefresh] = useState<boolean>(readStartupModelCatalogRefresh);
  const [agents, setAgents] = useState<StartupProbeAgentOption[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    void api
      .get('/api/agents')
      .then(r => r.json())
      .then(payload => {
        if (!alive) return;
        const list: unknown = payload?.agents;
        if (!Array.isArray(list)) return;
        const options: StartupProbeAgentOption[] = list
          .filter((a: unknown): a is Record<string, unknown> => {
            return !!a && typeof a === 'object' && typeof (a as Record<string, unknown>).id === 'string';
          })
          .map(a => {
            const raw = a as unknown as Partial<RegisteredAgent>;
            const availability = raw.status?.availability;
            const ready =
              !!raw.status &&
              typeof raw.kind === 'string' &&
              typeof availability === 'string' &&
              availability in AVAILABILITY_META
                ? agentReadyOf(raw as RegisteredAgent)
                : false;
            return {
              id: a.id as string,
              name: typeof a.name === 'string' && a.name.trim() ? a.name : (a.id as string),
              ready,
            };
          });
        // 2026-12-21（设计走查 P1）：与通讯录 / 模型清单共用同一排序（就绪优先 → 名称 A–Z）。
        setAgents(
          sortAgents(options, {
            nameOf: o => o.name,
            readyOf: o => o.ready,
            idOf: o => o.id,
          })
        );
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  /** selected + 空名单不落盘：服务端也会 400，先在这里把用户挡住 */
  const apply = (patch: Partial<StartupProbePref>) => {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    if (next.mode === 'selected' && next.agentIds.length === 0) return;
    saveStartupProbePref(next);
  };

  const toggleAgent = (id: string, checked: boolean) => {
    const agentIds = checked
      ? [...new Set([...prefs.agentIds, id])]
      : prefs.agentIds.filter(existing => existing !== id);
    apply({ agentIds });
  };

  const modeOptions: Array<EnumSelectOption<StartupProbeMode>> = [
    {
      value: 'all',
      label: t('settings.startupProbe.modeAll'),
      hint: t('settings.startupProbe.modeAllHint'),
    },
    {
      value: 'selected',
      label: t('settings.startupProbe.modeSelected'),
      hint: t('settings.startupProbe.modeSelectedHint'),
    },
  ];

  return (
    <div className="opc-settings-stack" data-startup-probe-setting>
      {/* 2026-12-23：根节点不再复用 .opc-enum-setting（那是单行设置项的类，
          自带 padding:16px 0 + border-top）—— 整页复用它会让页顶多出一条通栏
          横线、标题比别的分区低一截。标题也改成分区标题 = 导航标签。 */}
      <h2 className="tc-settings-heading">{t('settings.section.startup')}</h2>
      {/* 启动页只有两项配置，原先把这段说明藏在 InfoHint 里，页面显得空。
          文案沿用既有 i18n 键，不改口径，只把它变成常驻的一行说明。 */}
      <p className="tc-hint" style={{ color: 'var(--tc-type-help-color)' }}>
        {t('settings.startupProbe.desc')}
      </p>

      <div className="opc-enum-setting__row mt-4">
        <div className="opc-enum-setting__text">
          <div className="opc-enum-setting__title">
            <label className="opc-enum-setting__label" id="opc-startup-probe-enabled-label">
              {t('settings.startupProbe.enabledLabel')}
            </label>
          </div>
          <p className="tc-hint mt-1">{t('settings.startupProbe.enabledHint')}</p>
        </div>
        <span data-startup-probe-switch>
          <Switch
            value={prefs.enabled}
            onChange={v => apply({ enabled: !!v })}
            aria-label={t('settings.startupProbe.switch')}
          />
        </span>
      </div>

      <div className="opc-enum-setting__row mt-4" data-startup-model-catalog-refresh-row>
        <div className="opc-enum-setting__text">
          <div className="opc-enum-setting__title">
            <label
              className="opc-enum-setting__label"
              id="opc-startup-model-catalog-refresh-label"
            >
              {t('settings.startupProbe.modelRefreshLabel')}
            </label>
          </div>
          <p className="tc-hint mt-1">{t('settings.startupProbe.modelRefreshHint')}</p>
        </div>
        <span data-startup-model-catalog-refresh-switch>
          <Switch
            value={catalogRefresh}
            onChange={v => {
              const next = !!v;
              setCatalogRefresh(next);
              saveStartupModelCatalogRefresh(next);
            }}
            aria-label={t('settings.startupProbe.modelRefreshSwitch')}
          />
        </span>
      </div>

      <div className="opc-enum-setting__row mt-4">
        <div className="opc-enum-setting__text">
          <div className="opc-enum-setting__title">
            <label className="opc-enum-setting__label" id="opc-startup-probe-mode-label">
              {t('settings.startupProbe.modeLabel')}
            </label>
          </div>
          <p className="tc-hint mt-1">{t('settings.startupProbe.modeHint')}</p>
        </div>
        <EnumSelect
          id="opc-startup-probe-mode"
          labelledBy="opc-startup-probe-mode-label"
          triggerAttrs={{ 'data-startup-probe-mode-select': '' }}
          optionAttrs={value => ({ 'data-startup-probe-mode': value })}
          value={prefs.mode}
          options={modeOptions}
          onChange={next => apply({ mode: next })}
        />
      </div>

      {prefs.enabled && prefs.mode === 'selected' && (
        <div className="mt-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-body-lg" style={{ color: 'var(--td-text-color-primary)' }}>
                {t('settings.startupProbe.agentTitle')}
              </div>
              <p className="tc-hint mt-1">{t('settings.startupProbe.agentHint')}</p>
            </div>
            <span
              className="shrink-0 text-secondary"
              data-startup-probe-count
              style={{ color: 'var(--td-text-color-secondary)' }}
            >
              {t('settings.startupProbe.selectedCount', { n: prefs.agentIds.length })}
            </span>
          </div>

          {loading ? (
            <div className="py-4 text-center"><Loading size="small" /></div>
          ) : agents.length === 0 ? (
            <p className="tc-hint mt-2">{t('settings.startupProbe.noAgents')}</p>
          ) : (
            <div
              /* 2026-12-21（设计走查 P0）：去掉内层 max-h-60 + overflow-y-auto ——
                 设置面板本身已是滚动区，再套一个限高滚动容器会出现双层滚动条。
                 改为两列紧凑网格铺开，内容随面板一起滚。 */
              className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 rounded p-2"
              style={{ backgroundColor: 'var(--td-bg-color-container)' }}
              data-startup-probe-agent-list
            >
              {agents.map(agent => (
                <Checkbox
                  key={agent.id}
                  className="tc-startup-agent-checkbox"
                  checked={prefs.agentIds.includes(agent.id)}
                  onChange={checked => toggleAgent(agent.id, checked)}
                  data-startup-probe-agent={agent.id}
                >
                  <span className="text-body-lg" style={{ color: 'var(--td-text-color-primary)' }}>
                    {agent.name}
                  </span>
                </Checkbox>
              ))}
            </div>
          )}

          {prefs.agentIds.length === 0 && (
            <p
              className="tc-hint mt-2"
              data-startup-probe-need-one
              style={{ color: 'var(--td-warning-color)' }}
            >
              {t('settings.startupProbe.needOne')}
            </p>
          )}
        </div>
      )}

      <p className="tc-hint mt-4" data-startup-probe-restart-note>
        {t('settings.startupProbe.restartNote')}
      </p>
    </div>
  );
}

function LinkOpenModeSetting() {
  const { t } = useTranslation();
  const [mode, setMode] = useState<LinkOpenMode>(readLinkOpenMode);
  const options = LINK_OPEN_OPTIONS.map(o => ({
    ...o,
    label: t(o.labelKey),
    hint: t(o.hintKey),
  }));

  return (
    <div className="opc-enum-setting" data-link-open-setting>
      <div className="opc-enum-setting__row">
        <div className="opc-enum-setting__text">
          <div className="opc-enum-setting__title">
            <label className="opc-enum-setting__label" id="opc-link-open-mode-label">
              {t('settings.linkOpen.label')}
            </label>
          </div>
        </div>
        <EnumSelect
          id="opc-link-open-mode"
          labelledBy="opc-link-open-mode-label"
          triggerAttrs={{ 'data-link-open-select': '' }}
          optionAttrs={value => ({ 'data-link-open-option': value })}
          value={mode}
          options={options}
          onChange={next => setMode(saveLinkOpenMode(next))}
        />
      </div>
    </div>
  );
}

/**
 * 「界面语言」设置（i18n pilot）。
 *
 * 三档：
 *   system  跟随系统 locale；系统不是中文或英文时回落中文（默认）
 *   zh      固定简体中文
 *   en      固定英文
 *
 * 切换即时生效、不需要重启：`saveInterfaceLanguage()` 改的是 i18n 模块单例，
 * 四个 pilot 区域的组件通过 `useTranslation()` 订阅重渲染。
 *
 * 持久化沿用偏好链路（localStorage 镜像 + PATCH `/api/preferences`），
 * 不新建存储。`data-interface-language-*` 是给闸门用的稳定锚点，不随文案变。
 */
const INTERFACE_LANGUAGE_OPTIONS: Array<{
  value: InterfaceLanguage;
  labelKey: MessageKey;
  hintKey: MessageKey;
}> = [
  {
    value: 'system',
    labelKey: 'settings.interfaceLanguage.optionSystem',
    hintKey: 'settings.interfaceLanguage.hintSystem',
  },
  {
    value: 'zh',
    labelKey: 'settings.interfaceLanguage.optionZh',
    hintKey: 'settings.interfaceLanguage.hintZh',
  },
  {
    value: 'en',
    labelKey: 'settings.interfaceLanguage.optionEn',
    hintKey: 'settings.interfaceLanguage.hintEn',
  },
];

function InterfaceLanguageSetting() {
  const { t } = useTranslation();
  const [language, setLanguage] = useState<InterfaceLanguage>(readInterfaceLanguage);
  const options = INTERFACE_LANGUAGE_OPTIONS.map(o => ({
    value: o.value,
    label: t(o.labelKey),
    hint: t(o.hintKey),
  }));

  return (
    <div
      className="opc-enum-setting"
      data-interface-language-setting
      // T4-1：本行是「界面」组的第一行，组标题下不再画行分隔线（效果图口径）。
      style={{ borderTop: 'none' }}
    >
      <div className="opc-enum-setting__row">
        <div className="opc-enum-setting__text">
          <div className="opc-enum-setting__title">
            <label className="opc-enum-setting__label" id="opc-interface-language-label">
              {t('settings.interfaceLanguage.label')}
            </label>
          </div>
        </div>
        <EnumSelect
          id="opc-interface-language"
          labelledBy="opc-interface-language-label"
          triggerAttrs={{ 'data-interface-language-select': '' }}
          optionAttrs={value => ({ 'data-interface-language-option': value })}
          value={language}
          options={options}
          onChange={next => setLanguage(saveInterfaceLanguage(next))}
        />
      </div>
    </div>
  );
}

/**
 * 「回答语言」设置（A209）。
 *
 * 与「链接打开方式」同一套 enum-setting 版式（容器查询负责窄窗折行），
 * 所以不放任何固定宽度。三档语义：
 *   auto  不注入任何指令，模型跟随用户来信的语言（默认，等同旧行为）
 *   zh    始终用简体中文回答
 *   en    始终用英文回答
 *
 * 这一项**不影响界面文案**；界面语言是上面另一项。
 */
const ANSWER_LANGUAGE_OPTIONS: Array<{
  value: AnswerLanguage;
  labelKey: MessageKey;
  hintKey: MessageKey;
}> = [
  {
    value: 'auto',
    labelKey: 'settings.answerLanguage.optionAuto',
    hintKey: 'settings.answerLanguage.hintAuto',
  },
  {
    value: 'zh',
    labelKey: 'settings.answerLanguage.optionZh',
    hintKey: 'settings.answerLanguage.hintZh',
  },
  {
    value: 'en',
    labelKey: 'settings.answerLanguage.optionEn',
    hintKey: 'settings.answerLanguage.hintEn',
  },
];

function AnswerLanguageSetting() {
  const { t } = useTranslation();
  const [language, setLanguage] = useState<AnswerLanguage>(readAnswerLanguage);
  const options = ANSWER_LANGUAGE_OPTIONS.map(o => ({
    value: o.value,
    label: t(o.labelKey),
    hint: t(o.hintKey),
  }));

  return (
    <div className="opc-enum-setting" data-answer-language-setting>
      <div className="opc-enum-setting__row">
        <div className="opc-enum-setting__text">
          <div className="opc-enum-setting__title">
            <label className="opc-enum-setting__label" id="opc-answer-language-label">
              {t('settings.answerLanguage.label')}
            </label>
          </div>
        </div>
        <EnumSelect
          id="opc-answer-language"
          labelledBy="opc-answer-language-label"
          triggerAttrs={{ 'data-answer-language-select': '' }}
          optionAttrs={value => ({ 'data-answer-language-option': value })}
          value={language}
          options={options}
          onChange={next => setLanguage(saveAnswerLanguage(next))}
        />
      </div>
    </div>
  );
}

/**
 * 界面透明度滑动条。
 *
 * ## 一个数字，管整块界面
 *
 * 用户的原话是「要将标题栏和主内容纳入统一管理，不能只单独控制标题栏的
 * 透明度」。所以这里只暴露**一个**值：拖动它，标题条（含三个窗口按钮）、
 * 导航条、列表栏、内容区、各种浮层一起变（三个 CSS 变量由
 * `applyTransparency` 一次写入，见 `src/uiPrefs.ts`）。
 *
 * A23 时标题条还被排除在外（必须实色，否则和系统画的三个按钮差一块补丁）；
 * A24 把按钮改成自绘之后，这条例外没有了，滑动条的范围也从 0–45 放到
 * 0–100 —— 拉到底是一块纯毛玻璃（系统 acrylic），不是「窗口消失」。
 *
 * ## 为什么不用 TDesign 的 Slider
 *
 * 需要两个原生 range 给不了、TDesign 也不好摆的东西：
 *   1. **默认刻度**。轨道上要有一个钉在默认值处的短竖线，让用户知道
 *      「原来是多少」——这是用户明确提的要求（「滑动条上有默认节点」）。
 *   2. **自绘轨道**。原生 range 的 track 没法按当前值分段填色，只能
 *      在底下垫一层自己画的轨道，把 input 做成「只有滑块可见」。
 * 自己画 12 行 CSS 比给组件库打补丁更可控。
 *
 * ## A44（反馈）：不画圆形滑块
 *
 * 轨道上那颗圆点去掉了（`.tc-range--flat`，见 index.css）—— 现在靠
 * 「已选段到哪儿结束」读数。input 本身和 14px 的滑块都还在，只是透明，
 * 拖动命中区与两端 7px 的几何一律不变。
 *
 * 默认刻度下方原本写的是「默认 28%」，现在只写「默认」：刻度已经钉在
 * 那个位置上了，数字既多余又容易和右上角的实时值混淆。
 */
function TransparencySlider({ resetToken = 0 }: { resetToken?: number }) {
  const { t } = useTranslation();
  const [value, setValue] = useState(readTransparency);
  /**
   * 拖动中：在滑块正上方浮出**精确数值**气泡（A35 反馈）。
   *
   * 标题行右侧本来就有 `{value}%`，但那是视线之外的一行小字 —— 手指按在
   * 滑块上拖动时，眼睛盯着的是滑块，不会抬头去读右上角。气泡跟着滑块走，
   * 拖到哪读到哪。
   */
  const [dragging, setDragging] = useState(false);

  /** A35：统一「恢复默认」—— 由 AppearanceSliders 发令牌，三个滑杆各自归位 */
  useEffect(() => {
    if (!resetToken) return;
    setValue(saveTransparency(TRANSPARENCY_DEFAULT));
  }, [resetToken]);

  // 玻璃不可用（浏览器开发态 / Win10 / Win11 21H2）时这条滑动条没有作用对象：
  // 表面色根本不会变半透明。与其让它看起来能用，不如禁用并说明原因。
  const glassOn = document.documentElement.dataset.opcGlass === '1';

  // 滑块中心在轨道上的位置：两端各留半个滑块（14px / 2 = 7px）
  const posOf = (v: number) =>
    `calc(7px + (100% - 14px) * ${(v - TRANSPARENCY_MIN) / (TRANSPARENCY_MAX - TRANSPARENCY_MIN)})`;

  return (
    <div className="mt-6">
      <div className="mb-3 flex items-baseline justify-between">
        <span className="flex items-center gap-1.5">
          <span className="text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
            {t('settings.transparency.label')}
          </span>
          {/* A37：原来这里是三行说明文字，现在收进一个 i 图标。
              玻璃不可用时图标转警示色 —— 那时滑杆是禁用的，
              用户需要一个「为什么不能拖」的入口。 */}
        </span>
        <span className="text-body tabular-nums" style={{ color: 'var(--td-text-color-secondary)' }}>
          {value}%
        </span>
      </div>

      {/* 几何：容器 22px 高；轨道压在 7~11px；滑块 14px 居中于 18px 的
          input（2~16px）；默认刻度在 18~22px —— 正好落在滑块下沿之外，
          所以默认值处也看得见。改任何一处尺寸都要重算这条链。 */}
      <div className="relative h-[22px]">
        {/* 轨道：底色 + 已选段 */}
        <div
          className="absolute inset-x-0 top-[7px] h-1 rounded-full"
          style={{ backgroundColor: 'var(--tc-hover-chrome)' }}
        />
        <div
          className="absolute left-0 top-[7px] h-1 rounded-full"
          style={{ width: posOf(value), backgroundColor: 'var(--td-brand-color)' }}
        />
        {/* 默认节点：钉在 TRANSPARENCY_DEFAULT 处的一小段竖线（当前 0）。
            放在**轨道下方**而不是轨道上 —— 默认值正好是滑块所在的位置，
            刻度画在轨道上会被滑块整个盖住，等于没有（第一版就是这么错的）。
            放在下面，任何取值下都看得见「原来在哪儿」。 */}
        <div
          className="pointer-events-none absolute bottom-0 w-0.5 -translate-x-1/2 rounded-full"
          style={{
            left: posOf(TRANSPARENCY_DEFAULT),
            height: 4,
            backgroundColor: 'var(--td-text-color-placeholder)',
          }}
          data-transparency-default
          aria-hidden
        />
        <input
          type="range"
          className="tc-range tc-range--flat absolute inset-x-0 top-0"
          min={TRANSPARENCY_MIN}
          max={TRANSPARENCY_MAX}
          step={1}
          value={value}
          disabled={!glassOn}
          aria-label={t('settings.transparency.label')}
          aria-valuetext={`${value}%`}
          onChange={e => {
            const next = saveTransparency(Number(e.target.value));
            setValue(next);
          }}
          // A35：拖动 / 键盘调值时浮出数值气泡
          onPointerDown={() => setDragging(true)}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
          onFocus={() => setDragging(true)}
          onBlur={() => setDragging(false)}
          // 双击复位到默认节点：拖到一个别扭的值之后有个「回去」的快捷方式
          onDoubleClick={() => setValue(saveTransparency(TRANSPARENCY_DEFAULT))}
        />
        {dragging && (
          <div className="tc-range-bubble" style={{ left: posOf(value) }} data-range-bubble="transparency">
            {value}%
          </div>
        )}
      </div>
      {/* 三个标签：两端钉在轨道两端，「默认」钉在**刻度**上。
          不能用 justify-between 摆三个 —— 它会把中间项放到整行正中，
          与刻度位置对不上（用户报过「文案在中间，不匹配」）。所以第三个
          标签用绝对定位，left 复用轨道那套 posOf()，刻度挪文案就跟着挪。
          2026-11-27 默认值改 0：刻度落在最左端，左端「不透明」标签会与
          「默认 · 0%」重叠 —— 此时留一个空 span 占位（保持右端靠右），
          默认标签改用左对齐，两个标签不再叠在一起。 */}
      <div className="relative mt-1 flex justify-between text-caption" style={{ color: 'var(--tc-type-help-color)' }}>
        <span>{Number(TRANSPARENCY_DEFAULT) === TRANSPARENCY_MIN ? '' : t('settings.transparency.opaque')}</span>
        <span>{t('settings.transparency.frosted')}</span>
        <span
          className={`absolute top-0 whitespace-nowrap${Number(TRANSPARENCY_DEFAULT) === TRANSPARENCY_MIN ? '' : ' -translate-x-1/2'}`}
          style={{ left: posOf(TRANSPARENCY_DEFAULT) }}
          data-transparency-default-label
        >
          {t('settings.transparency.defaultPercent', { n: TRANSPARENCY_DEFAULT })}
        </span>
      </div>
    </div>
  );
}

/* ── 鼠标光斑（A28）────────────────────────────────────────────────
 *
 * 光斑本身是 A25 做的（`.tc-cursor-glow`，跟着鼠标走的一块玻璃反光）。
 * 这里补的是**用户控制**：开关 + 大小 + 亮度。三者都直接落到 CSS 变量
 * （见 uiPrefs.applyGlow），不经过 React 重渲染 —— 拖动时跟手，而且
 * 光斑这层不该被组件的渲染周期牵着走。
 *
 * ## 为什么关掉开关后连滑动条一起藏
 *
 * 亮度 0 与「关闭」在视觉上不是一回事：brightness 的倍率
 * 乘的是 backdrop-filter，倍率给到 0 时那层 backdrop 仍在，
 * 只是不再提亮 —— 元素还挂着、还在吃一次合成。关闭是 `display:none`，
 * 整层不参与渲染。所以开关优先，关了就不要再让用户调一个无效的参数。
 */
function GlowSettings({ resetToken = 0 }: { resetToken?: number }) {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState<GlowPrefs>(readGlow);
  // size 为 null 表示「没动过，跟随主题」—— 这时显示的是主题自己的设计值
  // （浅色 440 / 深色 380），从计算样式读，避免在 JS 里再抄一份主题常量。
  const [sizeValue, setSizeValue] = useState(() => prefs.size ?? currentGlowSize());
  const [brightValue, setBrightValue] = useState(() => prefs.brightness ?? GLOW_BRIGHT_DEFAULT);

  const patch = (next: Partial<GlowPrefs>) => setPrefs(saveGlow({ ...prefs, ...next }));

  /**
   * A35：统一「恢复默认」。
   *
   * 令牌来自 AppearanceSliders（那个按钮现在同时管界面透明度与两个光斑参数）。
   * 这里只做自己那一份：把两个值清成 null，让 CSS 的主题设计值重新生效。
   * **开关不动** —— 用户关掉光斑是「我不想看见它」，不是一个需要被复位的参数。
   *
   * 用 `readGlow()` 而不是闭包里的 `prefs`：effect 只依赖 resetToken，
   * 闭包里的 prefs 可能是上一轮的（开关刚被切过就会读到旧值）。
   */
  useEffect(() => {
    if (!resetToken) return;
    setPrefs(saveGlow({ ...readGlow(), size: null, brightness: null }));
    setSizeValue(currentGlowSize());
    setBrightValue(GLOW_BRIGHT_DEFAULT);
  }, [resetToken]);

  /** 滑杆上的「默认刻度」位置：主题设计值，不随当前值移动 */
  const sizeDefault = themeGlowSize();

  return (
    <div className="mt-5 space-y-4">
      {/* 开关 */}
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
            {t('settings.glow.label')}
          </span>
        </div>
        <Switch
          value={prefs.enabled}
          onChange={v => patch({ enabled: !!v })}
          aria-label={t('settings.glow.switch')}
        />
      </div>

      {prefs.enabled && (
        <>
          <GlowRange
            label={t('settings.glow.size')}
            dataId="glow-size"
            value={sizeValue}
            min={GLOW_SIZE_MIN}
            max={GLOW_SIZE_MAX}
            unit="px"
            defaultValue={sizeDefault}
            hint={t('settings.glow.sizeHint', { px: sizeDefault })}
            onChange={n => {
              setSizeValue(n);
              patch({ size: n });
            }}
          />
          <GlowRange
            label={t('settings.glow.brightness')}
            dataId="glow-brightness"
            value={brightValue}
            min={GLOW_BRIGHT_MIN}
            max={GLOW_BRIGHT_MAX}
            unit="%"
            defaultValue={GLOW_BRIGHT_DEFAULT}
            hint={t('settings.glow.brightnessHint')}
            onChange={n => {
              setBrightValue(n);
              patch({ brightness: n });
            }}
          />
        </>
      )}
    </div>
  );
}

/**
 * 外观区的三个滑杆 + 一个**统一**的「恢复默认」（A35）。
 *
 * 原话：「恢复默认按钮的控制要将界面透明度也纳入统一恢复默认管理」。
 *
 * 改前：透明度只能靠双击滑杆复位，而光斑那颗「恢复默认」只清光斑两个参数，
 * 还藏在 `prefs.enabled` 里面 —— 关掉光斑之后连按钮都看不见，用户没有任何
 * 入口把透明度调回去。
 *
 * 改后：按钮提到这一层，恒定可见；点击时把 `resetToken` 加一，两个子组件
 * 各自监听这个令牌并复位自己那份状态。为什么用令牌而不是把三个值提到父级：
 * 每个滑杆的状态都是「输入 + 立即落盘 + 写 CSS 变量」的闭环，提到父级会把
 * 三套互不相干的逻辑搅在一起，而令牌只是「现在该复位了」这一个信号。
 */
function AppearanceSliders() {
  const { t } = useTranslation();
  const [resetToken, setResetToken] = useState(0);

  return (
    <>
      <TransparencySlider resetToken={resetToken} />
      <GlowSettings resetToken={resetToken} />

      <div className="mt-6 flex items-center justify-end gap-4">
        {/* A37：原来按钮左边还有一行「恢复默认会同时还原…」的说明。
            它是这一区最后一句常驻小字，去掉后整列只剩「标签 + 控件」；
            说明挂到按钮的 title 上，需要时悬停即见。 */}
        <button
          type="button"
          onClick={() => setResetToken(t => t + 1)}
          // data-glow-reset 保留：verify-a28 用它定位这颗按钮，断言的仍是
          // 「两个光斑内联值被清掉」。语义从「只重置光斑」扩成「统一重置」，
          // 那条断言依旧成立。
          data-glow-reset
          data-ui-prefs-reset
          data-tip={t('settings.glow.resetTitle')}
          className="flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-caption transition-colors hover:bg-[var(--tc-hover-chrome)]"
          style={{
            color: 'var(--td-text-color-secondary)',
            // A115 续：控件轮廓 --tc-edge-strong（7% 墨）—— 这是一颗
            // 按钮，轮廓要比内容卡片明确一档；原来的 10% 在三个滑杆
            // 旁边太抢。
            border: '1px solid var(--tc-edge-strong)',
          }}
        >
          <RefreshCw size={13} />
          {t('settings.glow.reset')}
        </button>
      </div>
    </>
  );
}

/** 光斑的两档滑杆。与透明度滑杆同一条几何链（见 TransparencySlider 的注释）。 */
function GlowRange({
  label,
  dataId,
  value,
  min,
  max,
  unit,
  hint,
  defaultValue,
  onChange,
}: {
  label: string;
  /** 稳定锚点（`glow-size` / `glow-brightness`），给闸门用，不随文案翻译变 */
  dataId: string;
  value: number;
  min: number;
  max: number;
  unit: string;
  hint?: string;
  /** 默认刻度落在哪个值上（A35）。不传就不画刻度 */
  defaultValue?: number;
  onChange: (n: number) => void;
}) {
  const { t } = useTranslation();
  /** 与透明度滑杆同一套「滑块中心」几何：两端各留半个滑块（7px） */
  const posOf = (v: number) => `calc(7px + (100% - 14px) * ${(v - min) / (max - min)})`;
  /** 刻度容器本身已经 inset 7px，所以刻度用裸百分比就落在滑块中心 */
  const pctOf = (v: number) => `${((v - min) / (max - min)) * 100}%`;
  /** 拖动中浮出的精确数值气泡（A35） */
  const [dragging, setDragging] = useState(false);

  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between">
        <span className="flex items-center gap-1.5">
          <span className="text-body" style={{ color: 'var(--td-text-color-primary)' }}>
            {label}
          </span>
          {/* A37：`hint` 不再渲染成标签下方的小字，收进 i 图标 */}
          {hint && (
            <InfoHint
              label={t('settings.common.about', { label })}
              text={hint}
            />
          )}
        </span>
        <span className="text-caption tabular-nums" style={{ color: 'var(--td-text-color-secondary)' }}>
          {value}
          {unit}
        </span>
      </div>
      <div className="relative h-[16px]">
        <div
          className="absolute inset-x-0 top-[6px] h-1 rounded-full"
          style={{ backgroundColor: 'var(--tc-hover-chrome)' }}
        />
        <div
          className="absolute left-0 top-[6px] h-1 rounded-full"
          style={{ width: posOf(value), backgroundColor: 'var(--td-brand-color)' }}
        />
        {/* 默认刻度：钉在主题设计值处的一小段竖线，落在轨道下方。
            画在轨道上会被已选段吃掉 —— 取值正好等于默认值时，品牌色一直
            盖到刻度位置，那根线就看不见了（透明度滑杆第一版就是这么错的）。 */}
        {defaultValue !== undefined && (
          <div className="tc-range-ticks" style={{ height: 3 }}>
            <span
              className="tc-range-tick"
              style={{ left: pctOf(defaultValue), height: 3 }}
              data-tip={`${t('settings.common.default')} ${defaultValue}${unit}`}
              data-range-tick={dataId}
            />
          </div>
        )}
        <input
          type="range"
          className="tc-range tc-range--flat absolute inset-x-0 top-0"
          min={min}
          max={max}
          step={1}
          value={value}
          aria-label={label}
          aria-valuetext={`${value}${unit}`}
          onChange={e => onChange(Number(e.target.value))}
          onPointerDown={() => setDragging(true)}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
          onFocus={() => setDragging(true)}
          onBlur={() => setDragging(false)}
        />
        {dragging && (
          <div
            className="tc-range-bubble"
            style={{ left: posOf(value) }}
            data-range-bubble={dataId}
          >
            {value}
            {unit}
          </div>
        )}
      </div>
      {/* A44（反馈）：默认刻度下方补一个「默认」字样。
          原先只有一根 3px 的短竖线，不解释就只是轨道上的一个杂点 ——
          用户看不出那是「默认值在这儿」。位置复用 posOf()，与刻度同源，
          刻度挪了文案跟着挪，不会各写一份公式。

          第一行那个 `invisible` 的占位是为了撑出行高：定位元素不占流，
          只留绝对定位的话这一行高度为 0，下一个滑杆会直接压上来。 */}
      {defaultValue !== undefined && (
        <div
          className="relative mt-1 text-caption"
          style={{ color: 'var(--tc-type-help-color)' }}
        >
          <span className="invisible" aria-hidden>
            {t('settings.common.default')}
          </span>
          <span
            className="absolute top-0 -translate-x-1/2 whitespace-nowrap"
            style={{ left: posOf(defaultValue) }}
            data-range-default-label={dataId}
          >
            {t('settings.common.default')}
          </span>
        </div>
      )}
    </div>
  );
}

// ============= 权限管理（2026-11-12 变体 A）=============
//
// 「该 Agent 永久」授权的清单与撤销。数据只有两个来源口：
// GET /api/permission-grants 列表、DELETE 撤销（服务端同时清缓存）。
//
// 如实呈现的边界：会话级授权（现有 allow_always 的语义）存在适配器内存里，
// 应用重启后失效 —— 这里**列不了也不装能列**，分区底部一句话说明。
// 「永久允许」一旦落库就必须有开关，否则就是一个没有开关的放大器。

interface PermissionGrant {
  id: number;
  agent_id: string;
  tool_name: string;
  created_at: string;
}

/** 授权时间：服务端 ISO 串取到分钟，不做时区戏法 */
function grantTimeOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function PermissionGrantsSection() {
  const { t } = useTranslation();
  const [grants, setGrants] = useState<PermissionGrant[]>([]);
  /** agentId → 显示名（通讯录名册）；查不到就退回 id 本身，不编名字 */
  const [agentNames, setAgentNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [revoking, setRevoking] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [gr, ar] = await Promise.all([
        api.get('/api/permission-grants').then(r => r.json()).catch(() => null),
        api.get('/api/agents').then(r => r.json()).catch(() => null),
      ]);
      setGrants(Array.isArray(gr?.grants) ? gr.grants : []);
      const list = Array.isArray(ar?.agents) ? ar.agents : [];
      const names: Record<string, string> = {};
      for (const a of list) {
        if (a && typeof a.id === 'string') names[a.id] = (a.name as string) || a.id;
      }
      setAgentNames(names);
    } catch {
      MessagePlugin.error(t('settings.permissionMgr.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const revoke = async (grant: PermissionGrant) => {
    const key = `${grant.agent_id}\u0000${grant.tool_name}`;
    setRevoking(key);
    try {
      const r = await api.delete('/api/permission-grants', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: grant.agent_id, toolName: grant.tool_name }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || t('settings.permissionMgr.revokeFailed'));
      MessagePlugin.success(t('settings.permissionMgr.revoked'));
      await refresh();
    } catch (e) {
      MessagePlugin.error((e as Error).message || t('settings.permissionMgr.revokeFailed'));
    } finally {
      setRevoking(null);
    }
  };

  return (
    <section data-permission-mgr>
      {/* A222：分区说明不再常驻。表格的「范围 / 授权时间 / 操作」三列已经
          说明了授权跨会话与可撤销，需要时才从 info 图标读原文。 */}
      <div className="mb-2 flex items-center gap-1.5">
        <h3 className="tc-settings-group-title tc-settings-group-title--inline">
          {t('settings.permissionMgr.title')}
        </h3>
        <InfoHint
          label={t('settings.common.about', { label: t('settings.permissionMgr.title') })}
          text={t('settings.permissionMgr.desc')}
        />
      </div>

      {loading ? (
        <div className="flex justify-center py-6"><Loading size="small" /></div>
      ) : grants.length === 0 ? (
        /* 2026-12-22（整改单 2.5）：灰底盒一行灰字改为统一 EmptyState（紧凑变体）；
           锚点 data-permission-mgr-empty 与文案保持不变。 */
        <div data-permission-mgr-empty>
          <EmptyState
            compact
            icon={ShieldAlert}
            title={t('settings.permissionMgr.empty')}
          />
        </div>
      ) : (
        <table
          data-permission-mgr-table
          className="w-full text-secondary"
          style={{ borderCollapse: 'collapse', marginTop: 8 }}
        >
          <thead>
            <tr>
              {(['colAgent', 'colTool', 'colScope', 'colTime'] as const).map(col => (
                <th
                  key={col}
                  style={{
                    textAlign: 'left',
                    fontWeight: 600,
                    color: 'var(--td-text-color-secondary)',
                    padding: '6px 8px',
                    borderBottom: '1px solid var(--td-component-stroke)',
                  }}
                >
                  {t(`settings.permissionMgr.${col}` as MessageKey)}
                </th>
              ))}
              <th style={{ width: 72 }} />
            </tr>
          </thead>
          <tbody>
            {grants.map(grant => {
              const key = `${grant.agent_id}\u0000${grant.tool_name}`;
              return (
                <tr key={grant.id} data-permission-grant-row={grant.id}>
                  <td style={{ padding: 8, borderBottom: '1px solid var(--tc-edge)' }}>
                    {agentNames[grant.agent_id] ?? grant.agent_id}
                  </td>
                  <td style={{ padding: 8, borderBottom: '1px solid var(--tc-edge)' }}>
                    {grant.tool_name}
                  </td>
                  <td style={{ padding: 8, borderBottom: '1px solid var(--tc-edge)' }}>
                    {/* 范围 pill：目前唯一落库的档是「该 Agent 永久」。
                        会话级授权不落库，也不画一颗「会话内」的假 pill ——
                        看不到就是看不到，说明文字在分区底部。 */}
                    <span
                      className="inline-flex items-center"
                      style={{
                        height: 18,
                        padding: '0 8px',
                        borderRadius: 9,
                        fontSize: 'var(--text-caption)',
                        fontWeight: 600,
                        backgroundColor: 'color-mix(in srgb, var(--td-success-color) 12%, transparent)',
                        color: 'var(--td-success-color)',
                      }}
                    >
                      {t('settings.permissionMgr.scopeAgent')}
                    </span>
                  </td>
                  <td
                    className="tabular-nums"
                    style={{
                      padding: 8,
                      borderBottom: '1px solid var(--tc-edge)',
                      color: 'var(--td-text-color-secondary)',
                    }}
                  >
                    {grantTimeOf(grant.created_at)}
                  </td>
                  <td style={{ padding: 8, borderBottom: '1px solid var(--tc-edge)', textAlign: 'right' }}>
                    {/* 撤销 = 行内图标动作，与本分区权限规则行的删除按钮同一形态
                        （circle + danger + text，lucide 14px）—— 不走 size="small"
                        裸按钮，uiux-tokens 的 [F] 组棘轮管着这件事。 */}
                    <TcButton
                      intent="danger"
                      shape="circle"
                      variant="text"
                      disabled={revoking === key}
                      onClick={() => void revoke(grant)}
                      data-tip={t('settings.permissionMgr.revoke')}
                      data-permission-revoke={grant.id}
                      data-permission-revoke-agent={grant.agent_id}
                      data-permission-revoke-tool={grant.tool_name}
                    >
                      <Trash2 size={14} />
                    </TcButton>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      <p className="tc-hint" data-permission-mgr-hint style={{ marginTop: 8 }}>
      </p>
    </section>
  );
}

// ============= 远程审批（A228）=============
//
// 人不在电脑前时，越权请求外发成 IM 卡片，手机上点链接放行/拒绝。
// 通道由用户自配 webhook（应用不做云端中继——local-first 的边界），
// 审批链接的基址默认本机局域网 IP，配了反代就填自己的地址。

const NOTIFY_KINDS: Array<{ key: 'lark' | 'wecom' | 'dingtalk' | 'generic'; labelKey: MessageKey }> = [
  { key: 'lark', labelKey: 'settings.remote.kindLark' },
  { key: 'wecom', labelKey: 'settings.remote.kindWecom' },
  { key: 'dingtalk', labelKey: 'settings.remote.kindDingtalk' },
  { key: 'generic', labelKey: 'settings.remote.kindGeneric' },
];

function RemoteApprovalSection() {
  const { t } = useTranslation();
  const [kind, setKind] = useState<'lark' | 'wecom' | 'dingtalk' | 'generic'>('lark');
  const [url, setUrl] = useState('');
  const [hasUrl, setHasUrl] = useState(false);
  // T3-5：已配置态掩码展示（urlTail 为服务端脱敏尾段）+ 更换态开关
  const [urlTail, setUrlTail] = useState<string | null>(null);
  const [editingUrl, setEditingUrl] = useState(false);
  const [externalBaseUrl, setExternalBaseUrl] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [approvalBase, setApprovalBase] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.get('/api/notify/config')
      .then(r => r.json())
      .then(d => {
        if (cancelled) return;
        setKind(d.kind ?? 'lark');
        setHasUrl(d.hasUrl === true);
        setUrlTail(typeof d.urlTail === 'string' && d.urlTail ? d.urlTail : null);
        setExternalBaseUrl(d.externalBaseUrl ?? '');
        setEnabled(d.enabled === true);
        setApprovalBase(d.approvalBase ?? null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const save = async (nextEnabled?: boolean) => {
    setSaving(true);
    try {
      const r = await api.put('/api/notify/config', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind,
          // 留空 = 不改已保存的地址（改渠道/开关时不必重贴密钥 URL）
          ...(url.trim() ? { url: url.trim() } : {}),
          externalBaseUrl: externalBaseUrl.trim(),
          enabled: nextEnabled ?? enabled,
        }),
      });
      const d = await r.json();
      if (!r.ok) {
        MessagePlugin.error(String(d.error ?? t('settings.remote.saveFailed')));
        return false;
      }
      setHasUrl(hasUrl || !!url.trim());
      setUrl('');
      const cfg = await api.get('/api/notify/config').then(x => x.json());
      setApprovalBase(cfg.approvalBase ?? null);
      setUrlTail(typeof cfg.urlTail === 'string' && cfg.urlTail ? cfg.urlTail : null);
      setEditingUrl(false);
      return true;
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    try {
      const r = await api.post('/api/notify/test', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...(url.trim() ? { url: url.trim() } : {}), kind }),
      });
      const d = await r.json();
      if (!r.ok) MessagePlugin.error(String(d.error ?? t('settings.remote.testFailed')));
      else MessagePlugin.success(String(d.message ?? t('settings.remote.testSent')));
    } catch {
      MessagePlugin.error(t('settings.remote.testFailed'));
    } finally {
      setTesting(false);
    }
  };

  return (
    <section data-remote-approval>
      {/* T3-1：组三标题与「自定义规则 / 持久授权」同一刻度（组标题） */}
      <h3 className="tc-settings-group-title">{t('settings.remote.title')}</h3>
      <p className="tc-hint" style={{ marginBottom: 12 }}>
      </p>

      {/* 渠道：四个等权选项，统一走 .tc-chip（整改单 2.3，与知识库筛选芯片同形） */}
      <div className="mb-3 flex flex-wrap gap-2" data-remote-kind>
        {NOTIFY_KINDS.map(k => {
          const selected = kind === k.key;
          return (
            <button
              key={k.key}
              type="button"
              onClick={() => setKind(k.key)}
              aria-pressed={selected}
              className={`tc-chip${selected ? ' is-active' : ''}`}
            >
              {t(k.labelKey)}
            </button>
          );
        })}
      </div>

      <div className="mb-3">
        <label className="mb-1 block text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
          {t('settings.remote.webhookUrl')}
        </label>
        {/* T3-5（2026-11-19）：已配置态显示掩码值（urlTail，服务端只回尾段）+「更换」按钮，
            与未配置态（placeholder https://…）可区分；点「更换」才进入可编辑。
            不改数据：urlTail 是 API 已有的脱敏字段，不含完整密钥 URL。 */}
        {hasUrl && !editingUrl ? (
          <div className="flex items-center gap-2" data-remote-url-masked>
            <code
              className="h-9 flex-1 rounded-lg px-3 font-mono text-body leading-9 truncate"
              style={{ backgroundColor: 'var(--td-bg-color-component)', color: 'var(--td-text-color-secondary)' }}
            >
              {urlTail || t('settings.remote.urlSaved')}
            </code>
            <TcButton
              theme="default"
              onClick={() => setEditingUrl(true)}
              data-remote-url-change
            >
              {t('settings.remote.changeUrl')}
            </TcButton>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <input
              value={url}
              onChange={e => setUrl(e.target.value)}
              placeholder={hasUrl ? t('settings.remote.urlSaved') : 'https://…'}
              spellCheck={false}
              data-remote-url
              className="tc-input h-8 flex-1 px-3 font-mono text-body"
            />
            {hasUrl && (
              <TcButton
                theme="default"
                onClick={() => { setEditingUrl(false); setUrl(''); }}
                data-remote-url-cancel
              >
                {t('settings.remote.cancelChange')}
              </TcButton>
            )}
          </div>
        )}
      </div>

      <div className="mb-3">
        <label className="mb-1 block text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
          {t('settings.remote.externalBase')}
        </label>
        <input
          value={externalBaseUrl}
          onChange={e => setExternalBaseUrl(e.target.value)}
          placeholder={t('settings.remote.externalBasePlaceholder')}
          spellCheck={false}
          data-remote-external
          className="tc-input h-8 w-full px-3 font-mono text-body"
        />
        <p
          className="tc-hint"
          style={{ marginTop: 4 }}
          data-remote-base-status
        >
          {/* T3-6：hint 拆两行。第一行是状态（基址找到了没有），第二行是
              「手机怎么才能打开链接」的行动指引 —— 一句话塞两件事时，
              用户找不到自己要的那半句。 */}
          {t('settings.remote.baseStatus', { base: approvalBase ?? t('settings.remote.externalBaseNone') })}
        </p>
        <p className="tc-hint" style={{ marginTop: 2 }} data-remote-base-guide>
          {t('settings.remote.baseGuide')}
        </p>
      </div>

      <div className="flex items-center gap-2">
        <TcButton
          intent="primary"
          onClick={() => void save(!enabled).then(ok => ok && setEnabled(!enabled))}
          disabled={saving}
          data-remote-toggle
        >
          {enabled ? t('settings.remote.disable') : t('settings.remote.enable')}
        </TcButton>
        <TcButton onClick={test} disabled={testing} data-remote-test>
          {t('settings.remote.test')}
        </TcButton>
        {enabled && (
          <span className="text-caption" style={{ color: 'var(--tc-status-ok)' }} data-remote-state>
            {t('settings.remote.on')}
          </span>
        )}
      </div>
      <p className="tc-hint" style={{ marginTop: 8 }}>
      </p>
    </section>
  );
}
