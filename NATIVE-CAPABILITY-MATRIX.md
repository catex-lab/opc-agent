# 原生能力对齐清单（19 个 Agent）

> 目的：把每个 Agent **自己就有的**能力逐条对照 OPC 实际用了哪些，找出「被我们限制住」的地方。
> 原则：**只写有证据的**。每条都标证据来源；没查到的写「未核实」，不推断。

## 证据分级

| 级别 | 含义 | 本次来源 |
|---|---|---|
| **A 实测** | 本机跑 `--help` / `--version` 拿到的原文 | 2026-12-09 本机（见 §1） |
| **B 官方文档** | 厂商文档页原文 | 见 §6 链接 |
| **C 未核实** | 没有拿到一手证据 | 明确标注，**不作为结论** |

⚠️ 反例先记下：`docs` 页与 `--help` 会不一致。例如 Gemini CLI 文档页的
`--output-format` 只写 `text|json`，而 `definitions.ts` 的注释记的是
`text|json|stream-json`（当时实测）。**两者冲突时以本机 `--help` 为准**，
文档页可能滞后。

## 1 本机可执行情况（2026-12-09 实测）

```
gemini      /c/Users/83510/AppData/Local/hermes/node/gemini   ← 垫片坏了（见 G7）
opencode    /c/Users/83510/AppData/Local/hermes/node/opencode  → 1.19.6 可用
claude      /c/Users/83510/AppData/Local/hermes/node/claude    ← 垫片坏（EXIT=127）
codex       /c/Users/83510/AppData/Local/hermes/node/codex     ← 垫片坏（MODULE_NOT_FOUND）
qwen        /c/Users/83510/.qwen/bin/qwen/qwen                 → 可用
qodercli    /c/Users/83510/.qoder/bin/qodercli/qodercli        → 可用（A 级证据已取）
kimi        /c/Users/83510/.kimi-code/bin/kimi                  → 可用
pi          /c/Users/83510/AppData/Local/hermes/node/pi         → 可用
grok        /c/Users/83510/.grok/bin/grok                       → 可用（未登录）
hermes      /c/Users/83510/AppData/Local/hermes/bin/hermes      → 可用
未安装：cursor-agent / zcode / antigravity / trae

⚠️ **判错过一次，记下来**：`command -v qoder` 命中的是
`/e/AI/Qoder IDE/bin/qoder`（VS Code 内核的 **IDE 启动器**，`--help` 打的是
`qoder.exe [options] [paths...]`），不是 CLI。真正的 CLI 是 `qodercli`，
在 `~/.qoder/bin/qodercli/`。**「命令能解析」≠「这是对的那个程序」**。
```

## 2 通道与原生协议

| # | Agent | 通道 | 原生协议 | 说明 |
|---|---|---|---|---|
| 1 | WorkBuddy | sdk | `@tencent-ai/agent-sdk` v2 有状态会话 | 每轮 `send()`+`stream()` |
| 2 | Codex | sdk | **codex app-server**（JSON-RPC/stdio） | 已用原生协议，非 CLI 降级（`ports/codex-appserver.ts`，739 行） |
| 3 | Claude Code | sdk | `@anthropic-ai/claude-agent-sdk` `query()` | 已开 `includePartialMessages` |
| 4 | Hermes | acp | ACP JSON-RPC | |
| 5 | DeepSeek Harness | acp | ACP JSON-RPC | |
| 6 | Gemini | cli | `gemini -p -o stream-json` | |
| 7 | OpenCode | cli | `opencode run` | 共享后台 server 持有会话；**B3 试过 `serve`+`--attach`，本机 1.19.6 会截断流，未采纳** |
| 8 | Cursor | cli | `cursor-agent` | 未安装，未实测 |
| 9 | Qoder | cli | `qodercli` | `~/.qoder/bin/qodercli`（PATH 上的 `qoder` 是 IDE 启动器） |
| 10 | Qoder CN | cli | `qoderclicn` | 12-10 实测真 CLI 在 `~/.qoder-cn/bin/qoderclicn/`，`--help` 与国际版同构；未登录 |
| 11 | ZCode | cli | `zcode --json`（整段 JSON） | |
| 12 | Pi | cli | `pi -p --mode json` | |
| 13 | Antigravity | cli | `agy` | 本机已装 1.1.20：`--effort` 五档（low\|medium\|high\|xhigh\|max）、另有 `agy acp`（未用） |
| 14 | Kimi Code CLI | acp | `kimi acp`（stdio JSON-RPC） | **B3 已切 ACP**：模型/思考/模式走 configOptions，CLI `-p` 那条与 --plan/--yolo 互斥 |
| 15 | Trae | cli | `traecli`/`trae-cn` | 未安装 |
| 16 | Qwen Code | cli | `qwen -p -o stream-json` | 另有 `--input-format`（G4） |
| 17 | Grok Build | cli | `grok -p --output-format streaming-json` | `streaming-json` = 一行一条 ACP session update；`--include-partial-messages` 只作用于 `streaming-messages-json`（G1 已纠偏） |
| 18 | 豆包 | http | 方舟 `/chat/completions` SSE | |
| 19 | Kimi（HTTP） | http | Moonshot SSE | |

## 3 逐项对齐（只列有证据的格）

图例：✅ 已用原生能力 ／ ⚠️ 部分用（有降级） ／ ❌ 有原生能力但没用 ／ — 该 Agent 没有这项

| 能力 | Claude | Codex | WB | ACP×2 | Grok | Qwen | Kimi | Pi | Gemini | HTTP×2 |
|---|---|---|---|---|---|---|---|---|---|---|
| 增量文本流 | ✅ | ✅ | ✅ | ✅ | **❌ G1** | ⚠️ 整条 | ⚠️ 整条 | ⚠️ 整条 | ⚠️ 整条 | ✅ SSE |
| 思考流 | ✅ | ✅ | ✅ | ✅ | **❌ G1** | ✅ | ❌ | ✅ | — | — |
| 工具调用事件 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | — |
| 逐次审批 | ✅ | ✅ | ✅ | ✅ | ❌ G6 | ❌ G6 | ❌ G6 | ❌ G6 | ❌ G6 | — |
| 会话续接 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ 刻意 | — |
| 图片输入 | ❌ **G3** | ❌ **G3** | ❌ G3 | ❌ G3 | ❌ **G3** | ❌ **G3** | ❌ G3 | ❌ **G3** | ❌ G3 | ❌ **G3** |
| 追加系统提示 | ✅ | ✅ | ✅ | ✅ | ✅ B2 `--rules` | ✅ B2 | ❌ | ✅ B2 | ❌ | ✅ |
| MCP | ✅ | ✅ | ✅ | ✅ | ❌ G4 | ✅ B2 `--mcp-config` | ❌ G4 | ❌ G4 | ❌ | — |
| 推理强度 | ✅ | ✅ | ✅ | ✅ | ✅ B2 `--reasoning-effort` | ✅ B2 | ❌ | ✅ | ❌ | ❌ |
| 进程树清理 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | — |
| 错误归类 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |

## 4 已确认的缺口

### G1 Grok 没开增量 delta —— **B2 纠偏：这条不成立**
- **12-10 复核（A，`grok help` 详细版）**：
  `--include-partial-messages` 原文写着
  `Only affects --output-format streaming-messages-json`。
- 我们用的 `streaming-json` 是 **ACP session update**（一条一行，agent 原生格式），
  `text` / `thought` 行本来就是增量 —— `createGrokMapper` 按 `type:'text'`
  增量消费，与该 flag 无关。加了是空转参数，还会让人误以为已开增量。
- **结论**：不传。旧调查只看了 `--help` 概览行，漏了 `grok help` 详细版里的
  格式限定；教训已写进 `verify:cli-native-args`（grok 不许出现该 flag）。
  `assistant` 行只取 `tool_use`、`result` 行用 `!sawText` 兜底 —— **不会双份**。
- **遗留**：本机 Grok 未登录，成功流仍**无法实测**（未核实清单第 1 条不变）。

### G2 Kimi Code CLI 有原生 ACP，我们只用最简 `-p` —— **B3 已结案**
- **证据（A）**：`kimi --help` → `acp [options]  Run kimi-code as an Agent Client Protocol (ACP) server over stdio`
- **原现状**：`kimicli` 是 `kind: 'cli'`，走 `-p --output-format stream-json`。
- **影响**：ACP 才有的能力全丢——逐次审批、plan 模式、`session/load`、
  plan/notice/compaction 等 `session/update` 子类型。
- **另一个证据（A）**：`-p` 与 `--plan/--yolo/--auto` 互斥（`definitions.ts` 注释已记），
  所以旧通道**权限完全不可控**，固定 auto 跑。
- **2026-12-10 已改**：`kimicli` → `kind: 'acp'` + `acp: { args: ['acp'] }` +
  `modelSelection: 'client'`。实测（本机 2.5.3）：`initialize` 回
  `sessionCapabilities {list,resume,close,delete,fork,additionalDirectories}`、
  `promptCapabilities {image, embeddedContext}`；`session/new` 回 3 个 configOption
  （model 12 项 / thinking off-low-medium-high / mode default-plan-auto-yolo）；
  `session/prompt` 5.5s 回 `end_turn`，`agent_thought_chunk` ×11 + `agent_message_chunk` ×1。
- **权限模式（12-10 已接）**：`mode` 与 OPC 的 permissionMode 已接线 ——
  `plan→plan`、`acceptEdits→auto`（自动批准安全操作）、`bypassPermissions→yolo`
  （全批准）、`default→default`；只在对方**列出来**的取值里选，找不到就一个
  参数都不发（`pickAcpModeValue` 返回 null），绝不拿 default 顶替。
  实测：四个值 `session/set_config_option` 都确认回包，非法值报
  `-32602 Unknown modeId`。v1 适配器与 v2 端口同一份映射（`shared/model-route.ts`）。
- **仍未做**：`usage` 实测为 null，故未声明。
- **B4 已接（2026-12-10）**：`fork` / `session/list` / `additionalDirectories`
  三项从「协议里有、前端没入口」变成可用，见下面 §4.1。

### 4.1 B4：ACP 会话管理三件套（2026-12-10 落地）

**证据（A，本机 kimi 2.5.3 `acp` 实测）**：
`initialize` 回 `sessionCapabilities: {list:{}, resume:{}, close:{}, delete:{}, fork:{}, additionalDirectories:{}}`
（六项**全是空对象**，不是布尔；`agentCapabilities.loadSession` 另为 `true`）。

| 方法 | 报文 | 实测结果 |
|---|---|---|
| `session/list` | `{cwd?, cursor?}` → `{sessions:[{sessionId,cwd,title,updatedAt}], nextCursor}` | ✅ `title` 回 `null`；**`nextCursor` 回 `null` 而不是缺字段** |
| `session/fork` | `{sessionId,cwd,mcpServers,additionalDirectories?}` → `{sessionId,configOptions,modes}` | ✅ 新会话标题自动为 `Fork: <原id>` |
| `session/duplicate` | — | ❌ `-32601 Method not found`（证明不是随便哪个名字都行） |
| `session/close` | `{sessionId}` → `{}` | ✅ |
| `session/new` + `additionalDirectories` | 额外根列表 | ✅ 接受；协议要求「有效根 = [cwd, ...extra]」 |

**两条从实测里换来的判据**（已写进闸门）：
1. `nextCursor: null` 必须读成「没有下一页」。只判「字段缺失」会把 null 当有效游标，永远翻不完。
2. 六项是**空对象**不是布尔。判据 = `对象/true → 声明了`，`false/null/缺 → 没声明`。
   把 `false` 读成「有」就是假控件；把「缺」读成「有」更糟（老实现根本没有这些方法）。

**落地形状**：
- 协商层 `shared/acp-session-admin.ts`（纯函数，前端也 import，所以不许有 `node:` 导入）
  + `server/acp-session-admin.ts`（一次性进程：initialize → 一次方法 → 收进程树，25s 预算）。
  **放在 `server/` 根而不是 `engine/`**：引擎那条「端口零计时器」是硬规矩
  （`verify:engine-skeleton` 静态扫），而 HTTP 请求必须有上限。
- `additionalDirectories` 全链路：`sessions.extra_dirs`（JSON 串）→ POST/PATCH 校验
  （绝对路径 / 上限 8 / 去重 / 存在性，非法值 400 不静默纠正）→ `OpenContext.additionalDirectories`
  → ACP 端口在 `session/new` 与 `session/load` 里**按声明**下发（未声明一个字段都不发）。
- 三条路由：`GET /api/agents/:id/acp/capabilities`、`GET /api/agents/:id/acp/sessions`、
  `POST /api/sessions/:id/fork`、`POST /api/sessions/adopt`。
  分支**先 fork 成功再建 OPC 行**：反过来的话失败会在列表里留一条空会话。
- 前端入口：会话「⋯」→「原生会话能力」（只对 `kind === 'acp'` 的 Agent 出现）。
- 闸门：`verify:acp-session-admin`（85 项：纯函数 + 假 ACP 服务端 + **真端口跑一次**看请求流水）、
  `verify:acp-session-panel`（42 项：真实鼠标点击、能力门控、真点击不发请求）。

**后续**：`resume` / `close` / `delete` 当时只做到「能力可读」，已在 B5 补上前端入口（见 §4.2）。

### 4.2 B5：ACP 会话生命周期三动作（2026-12-10 落地）

**证据（A，本机 kimi 2.5.3 `acp` 实测；只读探测，只操作自己新建并删除的会话）**：

| 方法 | 报文 | 实测结果 |
|---|---|---|
| `session/close` | `{sessionId}` → `{}` | ✅ **对不存在的 sessionId 也回 `{}`**（幂等，不能拿它探存在性） |
| `session/resume` | `{sessionId,cwd,mcpServers}` → `{configOptions,modes}` | ✅ **不回 sessionId、不回放历史**；不要求先 close |
| `session/delete` | `{sessionId}` → `{}` | ✅ 但**不幂等**：第二次回 `-32602 Unknown sessionId` |
| resume / delete 对不存在会话 | — | ❌ `-32602`（可用于区分「没有」与「坏了」） |
| `session/load` 在 close 之后 | 同上 | ✅ **仍成功** —— 所以 close 是「放开资源」，不是「毁掉上下文」 |

**三条从实测里换来的判据**（已写进闸门）：
1. `close` 幂等、`delete` 不幂等 ⇒ 只有 delete 要二次确认，且成功后必须把行移除。
2. `resume` 不回放历史 ⇒ 适合「重新挂上」；OPC 自己存着消息，不消费回放。
3. close 之后 load 仍可用 ⇒ UI 文案不许写「关闭后上下文将丢失」。这条事实的单一出口是
   `CLOSE_IS_RECOVERABLE`；「要不要确认」的单一出口是 `isIrreversibleAction()`。

**落地形状**：
- `server/acp-session-admin.ts` 加三函数（close / resume / delete），都按同名能力位门控，
  未声明 ⇒ 抛 `unsupported`，**连方法名都不发**（协议 MUST NOT）。
- 三条路由（close / resume POST、delete DELETE）。**delete 一律拒「已接回」的会话**：
  端口的 `session/load` 失败会静默降级到 `session/new`（模型失忆且无人知晓），
  这道闸只能设在知道库的路由层，回 400 + `code:'adopted'` + 那条 OPC 会话 id。
- 面板每行「关闭 / 恢复」二选一 + 删除（两步确认）。关闭状态只在本次面板内跟踪 ——
  `session/list` 不回「关没关」，刷新后一律显示可用，面板底部明写这条边界。
- 闸门：`verify:acp-session-admin` 85 → **104 项**（新 [7] 段 19 项，含参数流水自证），
  `verify:acp-session-panel` 42 → **76 项**（新 [G] 段 34 项：真实鼠标 + 两步确认 + 失败行不消失）。

**反向探针（三条，真改坏 → 精确红 → 逐字节还原 sha 一致 → 复绿）**：
`isIrreversibleAction()` 恒 false ⇒ admin 1 红 / UI 7 红（全在删除确认链）；
去掉 close 能力门 ⇒ 7-16/7-17 二红；去掉 delete 的 adopted 闸 ⇒ 7-18 一红。

### B3 试过但**未采纳**：opencode `serve` + `--attach`
- **动机**：`opencode run --attach <url>` 能挂到常驻 server 上（help 原文
  `attach to a running opencode server`），看起来能省掉每轮冷启动、并把会话
  留在 server 侧。
- **实测（A，本机 1.19.6）**：自起 `opencode serve --port 45991` 成功
  （日志 `opencode server listening on http://127.0.0.1:45991`，端口 LISTENING），
  但 `run --attach` 的 JSON 流**被截断**：
  - 不带 `--attach`：`step_start` / `reasoning`×2 / `text`×2 / `step_finish`（完整）
  - 带 `--attach`：只有 `step_start`（+1 条 `reasoning`），进程就退出了
  - 补 `--dir`、开 `--print-logs --log-level INFO` 都一样，server 侧日志无报错
- **结论**：本机版本上这条通道会**静默丢正文**——比「慢一点」严重得多。
  保持每次 `run` 自起 server，不切共享 server。等上游修好或改用它的 HTTP API
  再评估；闸门里不写任何 `--attach` 相关断言（没有可依赖的行为）。

### G3 图片在**所有**通道都被丢弃
- **证据（代码）**：`ports/cli.ts:109`、`ports/http.ts`、`ports/sdk.ts:87`
  三处都把图片块替换成 `[图片已省略]`，且 `capabilities().images` 一律 `false`。
- **反证（有原生能力）**：
  - `grok --help` → `--prompt-json <JSON>  Single-turn prompt as JSON content blocks`（A）
  - `pi --help` → `Usage: pi [options] [--] [@files...]`（A，文件参数）
  - 豆包（方舟）/ Kimi（Moonshot）走 OpenAI 兼容 `image_url` content part（B）
- **影响**：多模态是这批 Agent 的标配，现在等于全部降级成纯文本。
- **修法**：按通道分三处——CLI 用各家的文件/JSON 块参数；HTTP 拼 content parts；
  SDK 用原生图片块。**逐条要单独验证，不能一把梭。**

### G4 一批原生参数没接（`--help` 里有、`buildArgs` 里没有）
- **证据（A）**：
  - `qwen --help`：`--input-format`（双向）、`--append-system-prompt`、`--mcp-config`、`--agents`
  - `grok --help`：`--rules`、`--system-prompt-override`、`--reasoning-effort`、`--max-turns`、`--json-schema`、`--allow/--deny`
  - `pi --help`：`--mode rpc`（双向）、`--append-system-prompt`、`pi mcp`
  - `kimi --help`：`--agent`、`--agent-file`、`--skills-dir`、`--add-dir`
- **影响**：MCP 与推理强度在 CLI 通道基本不可用；OPC 的 KB 工具（`kbMcpServerSpec`）
  只给了 SDK 通道。
- **B2 已接（2026-12-10）**：`--append-system-prompt`（qoder/qoder-cn/pi/qwen，grok 走
  `--rules`）、`--reasoning-effort`（qwen/grok）、`--variant`（opencode）、
  `--mcp-config`（qwen）。仍未接的诚实边界：`--agents`（自定义定义**未下发**，见下）、
  `--max-turns` / `--json-schema` / `--allow/--deny`（无对应输入）、qwen `--input-format` /
  pi `--mode rpc`（属 B3 双向协议）、kimi 全部（B3 ACP 改造）。
  闸门：`verify:cli-native-args`（手写 A 级 flag 契约）。

**B6 观测面（2026-12-10 实测纠正）**：`--agents <json>` 是**内联 JSON 对象**，不是配置文件路径。
实测 `qwen -p ... --agents '{"probe":{"description":"…","prompt":"…"}}'` 时
`system/init.agents` 从 4 项变成 5 项（多出 `probe`）⇒ schema 证实为 `{名字:{description,prompt}}`。
而 `qwen agents list` 本机直接列出 **4 个内置子代理**（Explore / general-purpose /
Plan / statusline-setup）—— 所以旧结论「无子代理定义来源」**不成立**：Agent 自己有定义，
只是 OPC 没读。本批只做**只读目录**：会话 ⋯ →「Agent 子代理」，服务端起一次性进程跑
`agents list`（白名单只收有 A 级证据的 qwen，前后端共用一份），坏行计数不静默吞。
闸门：`verify:agent-subagents` 33 项 + `verify:agent-subagents-ui` 22 项。

**B7 写入侧（2026-12-11 落地，`--agents` 下发 + 编辑界面）**：上面 B6 留的「自定义定义未下发」
缺口已补。实测 schema 为 `--agents '{"名字":{"description":...,"prompt":...}}'`（内联 JSON 对象，
不是文件路径），`system/init.agents` 随定义增加。链路：`data/subagent-defs.json`（全局小清单，
按 agentId 分组）→ `GET/PUT /api/agents/:id/subagents/defs` → `chat.ts openForPort.customSubagents`
→ v2 CLI 端口 → qwen `CliSpec.buildArgs`（**能力声明** `customSubagents:true`，非空才发 flag，
空定义时 argv 与旧版逐字节一致）。前端在同一面板里增删改名字/描述/提示词，先本地草稿、
点保存才 PUT，失败回滚；名字校验与内置名碰撞都在前端先拦（重名会覆盖原生定义）。
只做下发，**不做派发入口** —— 子代理仍由 CLI 内建 Task 工具自主调用，OPC 不替用户决定派谁。
闸门：`verify:agent-subagents` 33→64 项 + `verify:agent-subagents-ui` 22→41 项。
三条反向探针闭环：序列化去排序（红 4-14）、去能力声明（红 6-3/6-4）、去前端碰撞检查（红 E-15/E-16）。

**B8 派发入口（2026-12-11 落地）**：B7 那句「不做派发入口」的边界这次往前挪了一格，但**没有**变成
「自研子代理编排」（PLAN-P0 §0 的硬边界）。做法是把派发落成**一次正常对话轮**，不新开执行路径：

- 入口：子代理面板每条（目录项 / 自定义定义）→「派发」→ 写一句话任务。
- 人设：`shared/agent-subagents.ts subagentPersona()` 生成，拼进 `open.systemAppend`
  （CLI 走 `--append-system-prompt`，ACP 走系统提示追加），**不塞进用户这句话** —— 与 G5 同一口径。
  自定义定义用库里的 `prompt`；目录项只有名字与分组，描述由前端回传并按 240 截断，**不伪造提示词**。
- 归因：`run_start.subagent = {name, source}` + `messages.subagent_name` 落一列（老库 `ensureColumn` 补）。
  刷新后气泡上的「子代理 · 名字」仍在；普通对话该列为 NULL，行为不变。
- 审批链：因为走的是 `/api/chat`，`permission_request` 进的是既有的全局待授权队列
  （`permissionStore` + App 层 Dock），按 `requestId` 答复 —— 没有第二套审批通道。
- 线程模型：一次派发 = 一个 run（`runId` 独立、可单独停止/重连），不共享主对话的块序列。
- 诚实边界：**不实现多级 fan-out**（子代理再派子代理）、不改写会话归属、不替模型决定派谁；
  CLI 内建 Task 工具的自主调用仍然存在，两条路并存。
- 闸门：`verify:agent-subagents` 64→89 项（[7] 段）+ `verify:attachments-structured`（同批的附件结构化）。

**B8 附件结构化（群聊 / 工作流）**：`server/attachments.ts parseAttachmentRefs()` 成为三个入口
（单聊 / 群聊 / 工作流）共用的一份归一化（trim / 按路径去重 / 上限 10）。群聊把清单带进
`turn-runner` 的每一棒，**只在该端口自己声明 `images` 时**内联成原生图片块，跳过的图在正文里
留一行原因；工作流把清单交给脚本（`ctx.attachments`），由脚本显式转发给需要它的那一棒，
不给默认值 —— 给默认值等于替脚本决定「每个成员都该看这张图」。

同批补上**资源块**：文本类附件（md/json/csv/代码…）在端口声明 `resources`（ACP 的
`embeddedContext`）时按原生 `resource` 块下发内容，`file:///C:/…` 三斜杠 URI；单份 256KB、
单轮 1MB 上限，超限留原因。**PDF/docx/xlsx 这类二进制容器不按文本读**（UTF-8 读出来是乱码，
比只给路径更糟），仍走路径。图片与资源两条通道互斥：同一个文件只会走其中一条。
闸门：`verify:attachments-structured` 31→48 项（[5] 段），反向探针去掉文本类过滤 ⇒ 5-8 红。

### G5 追加系统提示走了「塞进用户轮」
- **证据（代码）**：`ports/cli.ts:81` `appendSystemPrompt: false`，
  改用 `withAnswerLanguagePrefix(text, …)` 把回答语言拼进 **prompt 正文**。
- **影响**：记忆/扩展/语言约束混进用户这句话里。原生参数（`--append-system-prompt`
  / `--rules`）才是正确位置，且不会污染本轮提问。
- **B2 已修（2026-12-10）**：`CliSpec.appendSystemPrompt` 声明原生追加通道，
  `CliPort` 把 `ctx.systemAppend` 传进 `buildArgs`，能力声明从 spec 派生。
  回答语言仍走 prompt 前缀（各家无统一语言参数），两条通道不冲突。

### G6 CLI 通道没有逐次审批
- **证据（代码）**：`ports/cli.ts:83` `approval: 'none'`，`respondPermission()` 恒 `false`。
- **性质**：**不全是缺陷**。非 bidi CLI 本来就没有审批回调通道，只能靠
  `--permission-mode` 预授权。真正的解法是走 ACP/双向（G2）。

### G7 本机 gemini / codex / claude 的垫片指向不存在的包
- **证据（A）**：`gemini --help` → `Cannot find module …@google/gemini-cli/bundle/gemini.js`；
  `codex --help` → `Cannot find module …@openai/codex/bin/codex.js`；`claude` → `EXIT=127`。
- **性质**：**环境问题，不是产品缺陷**。但正好印证既有教训
  「能定位 ≠ 能执行」——探测到垫片存在，不代表跑得起来。
- **已验证不是假绿**：`probeVersion()` 跑 `--version`，非零退出「不采信」；
  随后 `adapters/cli.ts` 走 `!version && raw` 分支 → `availability: 'needs-setup'`，
  文案「命令存在但无法正常获取版本：…」。**这条探测是诚实的**。

## 5 本次已修

**「按了回车，自己那句话也不显示」** —— 前端竞态，已修（`src/hooks/useSessions.ts`）。

机制：`loadSessionMessages` 原来是**整表替换** `messages`。新建会话时
`POST /api/sessions` 建壳 → 导航 → 本函数的 GET 发出 → `sendMessage` 同步补
乐观气泡 → **GET 先返回**（服务端 `/api/chat` 还没跑到落库）→ 空快照把气泡
整片覆盖。随后 SSE 按旧 id patch 找不到节点，只能等下一次整表刷新 → 表现为
「指令不见了，过一会儿答案突然吐出来」。

修法：以服务端快照为历史基准，只保留「快照里没有、且位于本地最后一条已知
消息之后」的尾部；服务端自己生成的 user 消息 id 与前端临时 id 不同，故按
`role+content` 去重，避免合并后连问两遍。

## 6 未核实清单（不下结论）

| 项 | 缺什么 |
|---|---|
| Grok 成功流的真实事件名 | 本机未登录，只有 `error` 事件可观察 |
| Qwen `-o` 的 choices | `--help` 不打印可选值，只知代码注释记的 `text\|json\|stream-json` |
| Qwen 有无隐藏的 `--include-partial-messages` | `--help` 未列出，不能断言「没有」 |
| Cursor CLI 全量参数 | 本机未安装；`docs.cursor.com/en/cli/reference` 抓到的是 Grok 文档（错内容） |
| Qoder / Qoder CN / ZCode / Trae / Antigravity | 本机未安装，官方文档未取到 |
| OpenCode HTTP API | `opencode.ai/docs/build/api` 抓取失败 |
| Codex app-server 协议细节 | 官方标 Experimental，未逐方法核对 |

## 7 官方文档（本次取到的一手页）

- Claude Code CLI：`docs.claude.com/en/docs/claude-code/cli-reference`
- Codex CLI：`developers.openai.com/codex/cli/reference`
- ACP 协议 v1：`agentclientprotocol.com/protocol/v1/overview`
- Gemini CLI headless：`google-gemini.github.io/gemini-cli/docs/cli/headless.html`
- OpenCode CLI：`opencode.ai/docs/cli/`
- Grok Build headless：`docs.grok.com/build/cli/headless-scripting`
- Qwen Code：`github.com/QwenLM/qwen-code`

## 8 结论

**不是「今天重做把项目搞崩了」，是「重做时只搬了主干，各通道的原生细节没搬全」。**
证据：19 条里 11 条已用原生能力，剩下 8 条集中在三类——
① 增量流式（G1）② 多模态（G3）③ 各 CLI 的独有参数（G4/G5）。
这三类都不会让程序崩溃，只会让体验「像隔了一层」，也就是用户说的「不跟原生一样快」。

优先级建议：**G1（一行参数，收益最大）→ G7（判真绿）→ G3（分通道做）→ G2/G4（排期）**。
