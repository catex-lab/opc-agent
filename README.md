# OPC Agent

> **语言 / Language**：简体中文 | [English](./README.en.md)
>
> **官网 / Website**：[opcagent.dev](https://opcagent.dev) · [opcagent.download](https://opcagent.download) · [下载最新版](https://github.com/catex-lab/opc-agent/releases/latest)

[![CI](https://github.com/catex-lab/opc-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/catex-lab/opc-agent/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/catex-lab/opc-agent?color=blue)](https://github.com/catex-lab/opc-agent/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/catex-lab/opc-agent/total?color=brightgreen)](https://github.com/catex-lab/opc-agent/releases)
[![Stars](https://img.shields.io/github/stars/catex-lab/opc-agent?color=yellow)](https://github.com/catex-lab/opc-agent/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-orange.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](https://opcagent.download)
[![Website](https://img.shields.io/badge/website-opcagent.download-purple)](https://opcagent.download)
[![Website](https://img.shields.io/badge/website-opcagent.dev-blueviolet)](https://opcagent.dev)

本机多 Agent 团队协作桌面应用 —— 把本机安装的各类 Agent 添加为好友，可以单聊，也可以拉群分派任务。

![单聊界面](docs/screenshots/02-chat.png)

*执行轨迹收在答案上方，正文按结论 / 建议分段，右上角标着一轮的处理耗时。*

## 它解决什么问题

本机往往同时装着好几个 Agent CLI（Claude Code、Codex、Cursor……），每个都有自己的会话与上下文。想让它们在同一个人物里接力或分工，过去只能手动复制粘贴结果。

OPC Agent 把它们收进一个 IM 界面：每个 Agent 都是好友列表里的一位好友，左边选人、右边干活，需要协作时把几个拉进一个群，任务按人分派。Agent 的读取、执行、搜索过程折叠成一行，点开是全部细节。

## 功能

- **多 Agent 编排** —— 单聊与群聊分派，统一事件协议与块模型
- **模型通道** —— 内置 6 家常用服务商预设，接入自己的模型服务；授权后自动写入对应 CLI 配置，模型菜单直接选用（覆盖 21 家 Agent）
- **首条更快** —— 打开会话即后台预热对应 Agent 的 CLI，首条指令不用再等冷启动
- **跨 Agent 知识库** —— 按本会话 / 本工作区 / 本项目 / 全部范围检索历史会话，来源卡可回到原对话；每个 Agent 的主动检索可单独开关
- **执行轨迹** —— 消息流里一条过程摘要写明结果与整轮耗时，点开是按事件顺序排列的逐行步骤；工具调用与思考过程原生交错，文件改动展开成行级 diff
- **验证闭环** —— Agent 说「完成了」之后，真的去跑一遍再回报
- **权限门** —— 全局审批中心，越权操作必须人工放行，通知只提醒不代替批准
- **运行续传** —— 断线重连按 `seq` 续上，不丢已产出的内容
- **工作区面板** —— 文件树、浏览器预览与终端三个面板，与对话同屏；html 预览在严格 CSP 沙箱里渲染（零网络请求），窄窗下以浮层抽屉打开
- **答案渲染** —— 正文、链接与推测内容分级呈现；正文外链可选系统浏览器或应用内打开
- **应用内更新** —— 检查、下载、验签后在退出时替换；运行时版本不一致时提供完整包
- **思考过程展示** —— 按 Agent 能力开关，三态视觉区分
- **项目视图** —— 任务面板与项目维度归档
- **四层记忆** —— 会话 / 用户 / 项目 / 全局，各自独立作用域
- **账号与权益** —— 只读本机 Agent 自己的登录态，显示当前账号与套餐；登录在应用内真终端完成，不保存、不上传凭据
- **登录终端** —— 应用内真终端登录窗口，支持 6 家 Agent 重新登录换号，并自动识别登录完成
- **后台任务** —— 侧栏会话行显示「运行中」与耗时，窄窗收进顶部胶囊
- **头像与外观** —— 用户头像与 Agent Logo 可自定义，图片按内容哈希落盘、服务端嗅探校验
- **界面细节** —— 设置页按参考图重排（行文法、分区标题、填充式控件），设置项下拉为自绘面板并补齐键盘与读屏；亮暗两套色阶统一框架面，标题栏 / 导航 / 列表同底；排版收口为四档语义令牌，聚焦统一为 2px 中性环；导航栏 56px、图标 20px，边缘用 `non-scaling-stroke` 保住锐度

![群聊界面](docs/screenshots/03-group.png)

*把几个 Agent 拉进同一个群，任务按人分派，各自带着自己的模型与耗时回复。*

## 内置 Agent

当前可选 21 条内置 Agent：

| Agent | Agent | Agent | Agent |
|---|---|---|---|
| WorkBuddy | Codex | OpenCode | Claude Code |
| Hermes | DeepSeek Harness | Cursor | Qoder |
| Qoder CN | ZCode | Kimi Code CLI | Pi |
| Antigravity CLI | DevEco Code | Qwen Code | Grok Build |
| Devin CLI | Copilot CLI | CodeBuddy Code | MiMo Code |
| MiniMax Code |  |  |  |

接入以**写死的白名单**为准，不做自由发现：CLI 探测只认定义里写死的命令名，在 `PATH` 与各自约定目录里查找；另有官方 SDK 直连（WorkBuddy / Claude Code / Codex，3 家）与 ACP 原生会话（Hermes / DeepSeek Harness / Kimi Code CLI / Devin CLI / Copilot CLI / CodeBuddy Code / MiMo Code / MiniMax Code，8 家）两类。名单外的 CLI 即使装了也不会被自动发现 —— 这是刻意的，避免把 IDE 的图形启动器误判成 CLI。SDK 自带平台二进制，不依赖本机 `PATH`；Claude / Codex 的本体改为按需安装，不随包分发（见 [THIRD-PARTY.md](./docs/THIRD-PARTY.md)）。

![通讯录](docs/screenshots/01-contacts.png)

*通讯录是一条平铺名单，在线的排在最前；头像角标与行尾状态词都是探测出来的真实结果，不是配置项。*

## 快速开始

两个前提：

1. **Node.js 22+** —— 数据库用的是 `node:sqlite`，低版本没有这个内置模块。
2. **本机至少装一个 Agent CLI**。这个应用本身不含任何模型，它只是把你自己装好的 Agent 收进一个界面。一个 CLI 都没装的话，打开会是空通讯录。

> **本仓库提供源码，GitHub Releases 另提供预编译完整包**：Windows 为 `OPC-Agent-<版本>-windows-x64.zip`（可直接运行，也用于应用内更新）；macOS / Linux 为 `OPC-Agent-<版本>-macos.tar.gz`、`OPC-Agent-<版本>-linux.tar.gz`（CI 构建，未真机验证）。
> 随包组件的许可与署名见 [THIRD-PARTY.md](./docs/THIRD-PARTY.md)；Claude Code、Codex 等组件不随包分发，
> 改为首次使用时自行下载。也可自行 `npm run electron:build` 打包。
>
> **安装包未做代码签名**（2026-11-26 的决定：不购买证书）。Windows SmartScreen 可能提示
> "未知发布者"，macOS 首次打开需右键 → 打开。应用内更新清单 `latest.json` 仍做签名验签，
> 与安装包签名是两回事。请只从本仓库的 GitHub Releases 下载，不要装第三方转发的包。

```bash
git clone https://github.com/catex-lab/opc-agent.git
cd opc-agent
npm install
npm run dev            # 开发态：前端 5173 + 后端 3000
```

打包成安装程序：

```bash
npm run electron:build # 产物在 release/
```

## 技术栈

| 层 | 选型 |
|---|---|
| 桌面壳 | Electron |
| 前端 | React 18 + TypeScript + Vite + TDesign |
| 后端 | Express，构建时内联进主进程 |
| 数据库 | `node:sqlite`（Node 22 内置模块，**不是** better-sqlite3） |
| Agent 接入 | 厂商 SDK（`@tencent-ai/agent-sdk` / `@anthropic-ai/claude-agent-sdk` / `@openai/codex-sdk`）、各 Agent 自有 CLI 与 ACP 原生会话三条通道 |
| 终端 | `node-pty` |

## 目录结构

```
opc-agent/
├── electron/          主进程：窗口、托盘、CDP、终端、更新
├── server/            内联后端：路由、Agent 注册表、数据库、运行中枢
│   └── agents/        21 条 Agent 定义与探测逻辑
├── shared/            前后端共用的类型与事件协议
├── src/               渲染进程（React）
│   ├── components/    界面组件
│   ├── hooks/         数据与状态钩子
│   └── assets/        图标等静态资源
├── scripts/           构建、打包与验证脚本（见下）
├── build/             打包资源（图标源图与 ICO）
└── patches/           依赖补丁
```

## 开发

```bash
npm run build          # 构建前端与主进程，产物在 dist/ 与 dist-electron/
npm run dev            # 热重载开发态（同时起前端 5173 与后端 3000）
npm run screenshots    # 重新生成 README 里的截图（离线夹具，不碰真实数据）
```

更细的构建、打包与验证说明见 [DEVELOPMENT.md](./docs/DEVELOPMENT.md)。

## 验证

仓库里有一套自建的验证链，不是单元测试，而是**在真实界面里断言可观测行为**：用 Playwright 驱动本机 Chrome 打开真实页面，必要时用真实鼠标坐标点击并自证命中。

```bash
npm run verify:ui      # 主链（段数以 package.json 为准）
npm run verify:logo    # 图标资产与界面标记的一致性
npm run verify:package # 打包产物逐字节核对
```

仓库提供一套 `verify:*` 脚本：主链挂在 `verify:ui`，部分进 CI，其余按 `scripts/gate-registry.json`
逐条登记链外原因，由 `verify:gate-registry` 守着「新增脚本不许漏挂」。覆盖并发、主题、密度、
深链、停止链路等易回归点。脚本条数与段数以 `package.json` 为准。

### 双语发布说明

发版时 `.github/workflows/release-update.yml` 调用 `scripts/build-release-notes.mjs` 生成一份
中英双段的 `release-notes.md`，同时用于 GitHub Release 正文与签名后的 `latest.json.notes`。
英文来源按优先级取：`workflow_dispatch` 的 `notes_en` → `release-notes/v<version>.en.md` →
中文说明里用 `<!-- OPC-I18N:EN -->`（或 `## English`）分栏 → 提交标题尾缀 `[EN: ...]`。
若都未提供，英文段会如实提示缺译而不伪造翻译。本地可用 `npm run verify:release-notes-i18n` 校验这条契约。

## 数据与隐私

运行时数据全部落在 `data/` 目录，**不进版本库**（`.gitignore` 已挡）：

| 文件 | 内容 |
|---|---|
| `chat.db` | 会话与消息，真实对话内容 |
| `agent-credentials.json` | 各 Agent 的 API Key / 访问令牌 |
| `permission-rules.json` | 自定义权限规则 |
| `images/` | 生成的图片 |

应用内不收集统计、不埋点、不做崩溃上报，也没有安装 ID —— 代码里不存在遥测模块。密钥一律从环境变量或本地凭据文件读取，不写进源码。

**自定义模型路由的凭据引用**（`credentialRef`）只认本进程可见的环境变量名。ACP 类 Agent（如 DeepSeek Harness）若有自己的 profile 配置（例如 `~/.dsh/profiles/acp/*.patch.yml`），其中写的密钥**不会**被 OPC 读取 —— 我们刻意不跨边界解析第三方配置文件。要在 OPC 里用带凭据的自定义路由，请把密钥导出为环境变量（如 `SENSENOVA_API_KEY`），或在 OPC 的设置页保存对应凭据。

越权的操作会被拦下来问你：

![权限门禁](docs/screenshots/04-settings.png)

*CLI 通道内置 23 类危险命令 + 14 条需确认，`rm -rf`、强推主分支这类直接拒绝；SDK 通道按各自协议弹审批卡；ACP 通道在未声明工具白名单时默认放行。越权操作必须人工放行。*

## 许可

[MIT](./LICENSE) —— 可自由使用、修改、分发、商用，保留版权声明即可。

`src/assets/agent-logos/` 下的图标是各 Agent 厂商的商标，**不在 MIT 范围内**，
详见 [TRADEMARKS.md](./docs/TRADEMARKS.md)。

安装包里打进去的第三方组件（Electron、express、node-pty 等）各自适用自己的许可，
完整清单见 [THIRD-PARTY-LICENSES.txt](./THIRD-PARTY-LICENSES.txt)，
应用内「设置 → 关于与隐私 → 第三方许可」也能看到主要组件。说明见 [THIRD-PARTY.md](./docs/THIRD-PARTY.md)。

## 安全

漏洞请走私密报告通道，不要开公开 issue。详见 [SECURITY.md](./SECURITY.md)。

仓库自带提交前密钥扫描：clone 后跑一次 `npm run hooks:install`，之后每次提交都会检查
暂存区里有没有疑似密钥。规则与验收见 `scripts/secret-scan.mjs` 与 `npm run verify:hooks`。

## 参与

本仓库暂不接收外部 PR。问题与建议请开 issue，安全漏洞走上面的私密通道，
具体说明见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 状态

最新版本见 [GitHub Releases](https://github.com/catex-lab/opc-agent/releases)，变化见 [CHANGELOG.md](./CHANGELOG.md)。
