# scripts/ 说明

本目录是构建、打包、资源生成与验证脚本的唯一存放处。**只放脚本与它们的数据**，
不放业务源码、不放文档（本文件除外）、不放截图产物（截图写到 `.render-check/` 等忽略目录）。

## 文件分类

| 类别 | 命名 | 用途 |
|---|---|---|
| 闸门（verify） | `verify-*.mjs` / `verify-*.ts` | 断言脚本。在 `package.json` 的 `verify:*` 下注册，可单独运行 |
| 构建与打包 | `build-*.mjs` / `build-*.ts` | 构建主进程、安装包、更新产物 |
| 资源生成 | `make-icons.mjs`、`make-screenshots.mjs`、`gen-third-party.mjs`、`update-keygen.mjs`、`sync-opencode-catalog.mjs` | 生成图标、README 截图、许可清单、更新签名密钥、模型目录 |
| 采集与预览 | `capture-*.mjs`、`shot-preview*.mjs`、`render-check.mjs` | 截图、DOM 预览与渲染检查 |
| 清理与维护 | `clean-builds.mjs`、`clean-old-packages.mjs`、`install-git-hooks.mjs`、`handoff-status.mjs` | 清理产物、装钩子、交接状态 |
| 密钥与安全 | `secret-scan.mjs` | 提交前 / CI 密钥扫描（pre-commit 与 CI 共用） |
| 探针与诊断 | `probe-*.ts` / `probe-*.mjs`、`audit-diff-truth.ts`、`check-answer-codelist-regression.ts`、`golden-lib.ts`、`record-golden.ts` | 能力/权限探测、审计核对、golden 录制与回放 |
| 闸门编排 | `gate.mjs`、`gates.json`、`gate-registry.json` | 分档 runner 与链外登记（见下） |
| 公共代码 | `lib/`、`fixtures/` | 脚本共用的工具函数与夹具数据 |

## 命名规则

- **`verify-*` 一律是闸门**：文件头部写清断言什么、属于哪条链；入口是 `package.json` 里对应的
  `verify:<name>` 脚本（`verify-<name>.mjs` ↔ `verify:<name>`）。
- **编号（`verify-aNNN-*`）是历史任务编号**（A100、A124、A173…），来自当时的任务/审计记录，
  **不代表执行顺序，也不保证连续**。不要为了「补号」新建编号脚本；新闸门优先用语义名
  （如 `verify-kb-graph-ui`、`verify-stream-pacing`）。
- `.mjs` 用于独立脚本、浏览器/端到端断言（Playwright）；`.ts` 多用于纯函数与源码级断言，经 `tsx` 运行。
- 非闸门脚本用「动词-对象」：`build-*`、`make-*`、`clean-*`、`capture-*`、`probe-*`、`gen-*`、`sync-*`。

## 新增脚本必须做的事

1. **放在 `scripts/`**（不要放仓库根目录）；临时分析脚本不进仓库。
2. **闸门必须登记**，否则 `verify:gate-registry` 判红：
   - 在 `package.json` 增加 `verify:<name>`；
   - 要么挂进 `verify:ui` 主链或 CI（`.github/workflows/ci.yml`），
   - 要么在 `scripts/gate-registry.json` 的 `entries` 里写明 `category` 与 `reason`（链外原因）；
   - 需要进入分档 runner 的，再补 `scripts/gates.json`。
3. **在本文件登记一行**（文件名、用途、是否闸门）。`verify-*` 闸门的权威清单是
   `package.json` + `gate-registry.json`；非闸门脚本请在下方登记表追加。

## 非闸门脚本登记表

| 文件 | 用途 |
|---|---|
| `build-electron.mjs` | 构建 Electron 主进程（dist-electron） |
| `build-installer.mjs` | 构建安装包（setup / portable） |
| `build-update.ts` | 构建应用内更新产物与清单 |
| `clean-builds.mjs` | 清理构建产物 |
| `clean-old-packages.mjs` | 清理旧版本安装包 |
| `make-icons.mjs` | 由 `build/logo-source.png` 生成应用图标资产 |
| `make-screenshots.mjs` | 生成 README 截图（离线夹具） |
| `gen-third-party.mjs` | 生成 `THIRD-PARTY-LICENSES.txt` |
| `update-keygen.mjs` | 生成更新清单签名密钥 |
| `sync-opencode-catalog.mjs` | 同步 OpenCode 模型目录 |
| `capture-browser-panel.mjs` | 采集浏览器面板截图 |
| `capture-terminal-panel.mjs` | 采集终端面板截图 |
| `capture-window.mjs` | 采集窗口截图 |
| `shot-preview.mjs` | 设计预览页截图 |
| `shot-preview-sections.mjs` | 设计预览页分段截图 |
| `render-check.mjs` | 渲染与布局检查 |
| `install-git-hooks.mjs` | 安装本地 git hooks（密钥扫描） |
| `secret-scan.mjs` | 密钥扫描（pre-commit / CI） |
| `handoff-status.mjs` | 交接状态汇总 |
| `probe-capability.ts` | 能力探测 |
| `probe-permission-scope.mjs` | 权限范围探测 |
| `audit-diff-truth.ts` | 审计 diff 真值核对 |
| `check-answer-codelist-regression.ts` | 答案代码清单回归检查 |
| `golden-lib.ts` | golden 回放公共库 |
| `record-golden.ts` | 录制 golden 数据 |
| `gate.mjs` | 分档闸门 runner |
| `gates.json` | 分档 runner 的清单配置 |
| `gate-registry.json` | 链外闸门登记与分类 |
