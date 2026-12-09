/**
 * 已下架 Agent 的定义（从 `definitions.ts` 搬出）。
 *
 * ## 为什么搬出来而不是删掉
 *
 * 这 4 条按官方文档写过事件映射、argv 构造与安装说明，但：
 *   · `trae` 本机**从未实跑过一次**（真正的 `traecli` 要企业版旗舰套餐）；
 *   · `gemini` / `doubao` / `kimicode` 是用户明确不再接入的。
 *
 * 删掉定义等于把「将来要恢复时核对什么」的依据一起扔掉，所以保留在这里：
 * 主文件不再被这几百行死代码撑大，恢复方式也不变 —— 从 `RETIRED_AGENT_IDS`
 * 里删掉 id，再把对应条目搬回 `RAW_DEFS`。
 *
 * ## 依赖方向（重要）
 *
 * 本文件与 `definitions.ts` **互相 import**：本文件只用它的类型与四个纯
 * 映射函数（都是 `function` 声明，ESM 实例化阶段已提升）；`definitions.ts`
 * 用本文件让 `findDef` 解析历史会话里的下架 id。
 *
 * 这处循环是安全的，但有一条硬约束：**那四个函数不许改成 `const` 箭头**。
 * 箭头函数在求值阶段才初始化，循环 import 时会撞 TDZ。要改就先拆模块。
 *
 * 早先用过「registry 注入」方案避开循环，但那要求每个调用 `findDef` 的地方
 * 都先加载 registry —— `verify-event-model` 直接 import definitions 就红了。
 * 少一个隐式前提，比少一条 import 更重要。
 *
 * ## 一致性
 *
 * 这里的 id 集合必须与 `RETIRED_AGENT_IDS` 完全相同，由
 * `verify-a150-retire` 的 [5] 段断言（防止只改一边）。
 */
import type { AgentDefinition } from './definitions.js';
import {
  createCodexLineageMapper,
  geminiApproval,
  mapKimiLine,
  mapPiLine,
} from './definitions.js';

/** 下架的 4 条定义 */
export const RETIRED_RAW_DEFS: AgentDefinition[] = [
  {
    descriptor: {
      id: 'gemini',
      name: 'Gemini',
      vendor: 'Google',
      kind: 'cli',
      // 与 antigravity **同族同账号**（都是 Google 账号），差别是代际不是区域：
      // Google 官方在 Gemini CLI 文档里直接写「未针对最新模型优化，建议用 Antigravity CLI」。
      // 同族不等于同一形态：两条都是 CLI，所以是两个条目而不是一个。
      family: 'google',
      familyName: 'Google',
      surface: 'cli',
      region: 'intl',
      regionName: '国际站',
      authScope: 'google',
      authScopeName: 'Google 账号',
      capabilities: ['chat', 'code', 'write', 'search'],
      eventCapabilities: ['tool', 'usage'],
      description: 'Google 官方 CLI Agent，上下文窗口大，适合长文档分析与方案评审',
      icon: 'gemini',
      color: '#3C3489',
      command: 'gemini',
      installHint: 'npm i -g @google/gemini-cli，并设置 GEMINI_API_KEY',
    },
    cli: {
      bin: 'gemini',
      buildArgs: (prompt, ctx) => {
        // `-o stream-json`：JSONL 事件流（init / message / tool_use / tool_result / result）。
        // gemini 的 choices 是 text | json | stream-json，只有最后一个能给出过程事件。
        const args = [
          '-p',
          prompt,
          '--output-format',
          'stream-json',
          '--approval-mode',
          geminiApproval(ctx.permissionMode),
        ];
        if (ctx.model) args.push('-m', ctx.model);
        return args;
      },
      // A106：gemini **不接** resume，理由是本机 `gemini --help` 实测：
      // `-r, --resume` 只认 "latest" 或 `--list-sessions` 打出来的**序号**，
      // 不认 init 事件里的 session_id UUID。硬传 UUID 只会失败；要映射得
      // 先跑一次 --list-sessions 按项目反查序号，脆弱且 gemini 本机网络
      // 阻塞无法实测。宁可每轮新开会话，也不接一条跑不通的续接。
      parse: 'jsonl',
      extractResumeToken: (obj) => {
        const o = obj as { type?: string; session_id?: unknown };
        return o.type === 'init' && typeof o.session_id === 'string' ? o.session_id : null;
      },
      /**
       * gemini-cli 的 stream-json 行：
       *   {"type":"init","session_id":"...","model":"..."}
       *   {"type":"message","role":"assistant","content":"..."}
       *   {"type":"tool_use","tool_name":"...","tool_id":"...","parameters":{...}}
       *   {"type":"tool_result","tool_id":"...","status":"success","output":"..."}
       *   {"type":"result","status":"success","stats":{...}}
       *
       * 字段名做了多重兜底（content/delta、output/result）：这个格式仍在演进，
       * 少一个兜底就会在某个版本上整段静默 —— 那比报错更难查。
       */
      createMapper: () => (obj) => {
        const o = obj as any;
        if (!o || typeof o !== 'object') return null;

        switch (o.type) {
          case 'message': {
            if (o.role === 'user') return null;
            const text = typeof o.content === 'string' ? o.content : o.delta;
            return typeof text === 'string' && text ? { type: 'text', content: text } : null;
          }
          case 'tool_use':
            return {
              type: 'tool',
              id: String(o.tool_id ?? o.id ?? ''),
              name: String(o.tool_name ?? o.name ?? 'tool'),
              input: o.parameters ?? o.input,
            };
          case 'tool_result':
            return {
              type: 'tool_result',
              toolId: String(o.tool_id ?? o.id ?? ''),
              content:
                typeof o.output === 'string'
                  ? o.output
                  : typeof o.result === 'string'
                    ? o.result
                    : JSON.stringify(o.output ?? o.result ?? ''),
              isError: o.status === 'error' || o.status === 'failed',
            };
          case 'error':
            return { type: 'error', message: String(o.message ?? 'Gemini 错误') };
          case 'result': {
            const s = o.stats ?? {};
            const tokens =
              Number(s.total_tokens ?? 0) ||
              Number(s.input_tokens ?? 0) + Number(s.output_tokens ?? 0);
            return tokens > 0 ? { type: 'usage', tokens } : null;
          }
          default:
            return null;
        }
      },
    },
    // 实测：generativelanguage.googleapis.com 同样被代理 502 拒绝
    backendHosts: ['generativelanguage.googleapis.com'],
    // 若用户填了网关地址，可达性按网关判（否则填了也仍报「不可达」）
    backendHostOverrideEnv: 'GOOGLE_GEMINI_BASE_URL',
    // 本机实测：~/.gemini/settings.json 声明了 selectedType=gemini-api-key，
    // 但 GEMINI_API_KEY 未设置、也无 oauth_creds.json → 判定为未登录
    authEnvs: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    authFiles: ['.gemini/oauth_creds.json'],
    // A30：可在设置页填 Key（与 CLI 的 `export GEMINI_API_KEY=...` 等价），
    // 并可填 GOOGLE_GEMINI_BASE_URL 指向可达的 Gemini 兼容网关
    credential: {
      keyEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
      baseUrlEnv: 'GOOGLE_GEMINI_BASE_URL',
      // A105：gemini-cli 有两条登录路 —— API Key，或在终端跑 `gemini` 走
      // Google 账号 OAuth（凭据写 ~/.gemini/oauth_creds.json）。只写 Key
      // 那条，用户会以为「登录过 Google 账号」不算数，从而反复重登。
      hint: 'Google AI Studio 申请 API Key，或在终端运行 gemini 完成 Google 账号 OAuth 登录；若官方端点不可达，可在「接入地址」填兼容网关',
    },
  },
  {
    descriptor: {
      id: 'doubao',
      name: '豆包',
      vendor: 'ByteDance',
      kind: 'http',
      // 端点是 ark.cn-beijing.volces.com → 火山方舟（Volcengine Ark），
      // 账号是火山引擎账号。familyName 用平台官方名「火山方舟」而不是「豆包」：
      // 豆包是模型品牌，方舟才是我们实际接的那个开放平台。
      family: 'volcengine-ark',
      familyName: '火山方舟',
      surface: 'http',
      region: 'cn',
      regionName: '中国站',
      authScope: 'volcengine',
      authScopeName: '火山引擎账号',
      // ⚠️ 只能标 chat / write。HTTP 路径没有工具调用循环，标了 code / tools
      //    就是谎称能读写文件、能跑命令（详见 adapters/http.ts 的顶部说明）。
      capabilities: ['chat', 'write'],
      // 空数组 ≠ 没写。`undefined` 是「后端没声明，界面按未知处理」，
      // `[]` 是「确实一条过程能力都没有，界面把它们全部标成不支持」。
      // http 类只有一问一答，过程区永远是空的 —— 必须说清是「没有」而不是
      // 「我们没接」，否则用户会一直等一张不会出现的工具卡。
      eventCapabilities: [],
      description: '字节豆包大模型，经火山方舟 API 接入。一问一答，不读写本地文件',
      icon: 'doubao',
      color: '#B0479E',
      command: '火山方舟 API',
      // 模型名这一栏容易踩坑：方舟的「模型」既可以是模型名，也可以是你在
      // 控制台创建的**推理接入点 ID**（ep-xxxx）。用接入点才能带上你自己
      // 调的并发与计费配置，所以优先引导用户填 ep-。
      installHint: '设置环境变量 ARK_API_KEY（火山方舟控制台获取）。模型名填推理接入点 ID（ep-xxxx）或模型名，如 doubao-1.5-pro-32k',
    },
    http: {
      dialect: 'openai',
      url: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
      host: 'ark.cn-beijing.volces.com',
      defaultModel: 'doubao-1.5-pro-32k',
    },
    authEnvs: ['ARK_API_KEY', 'DOUBAO_API_KEY'],
    backendHosts: ['ark.cn-beijing.volces.com'],
    // A30：后端实测可达（无 Key 时 401），所以只要在设置页填上 Key 就能直接用
    credential: {
      keyEnv: ['ARK_API_KEY', 'DOUBAO_API_KEY'],
      // A105：同 Kimi —— 豆包桌面 App 的登录态与方舟 API Key 是两套东西，
      // 用户装了 App、登了号，看到「未登录」只会更困惑。
      hint: '火山方舟控制台创建 API Key（与豆包桌面 App 的登录态不通用）；模型可填推理接入点 ID（ep-xxxx）或 doubao-1.5-pro-32k',
    },
  },
  {
    descriptor: {
      id: 'kimicode',
      name: 'Kimi',
      vendor: 'Moonshot',
      kind: 'http',
      // 这是**开放平台**（api.moonshot.cn）那条链路，与下面的 kimicli（Kimi Code）
      // **不是重复**：Kimi 官方 FAQ 明确「开放平台 API Key 与 Kimi Code Key 不通用」，
      // 账号体系不同 → 按 R1 必须是两条（一个子进程只能持一份凭据）。
      // region 口径跟官方帮助中心走：中国站 platform.kimi.com / 国际站 platform.kimi.ai。
      family: 'kimi',
      familyName: 'Kimi',
      surface: 'http',
      region: 'cn',
      regionName: '中国站',
      authScope: 'kimi-open-platform',
      authScopeName: 'Kimi 开放平台 API Key',
      // 同上：没有工具循环，不标 code / tools。
      capabilities: ['chat', 'write'],
      // 理由同 doubao：`[]` 表示「确实没有过程能力」，不是「没声明」
      eventCapabilities: [],
      description: '月之暗面 Kimi，经 Moonshot API 接入。一问一答，不读写本地文件',
      icon: 'kimicode',
      color: '#26215C',
      command: 'Moonshot API',
      installHint: '设置环境变量 MOONSHOT_API_KEY（platform.moonshot.cn 获取）。默认模型 kimi-k2-0905-preview，可在会话中改',
    },
    http: {
      dialect: 'openai',
      url: 'https://api.moonshot.cn/v1/chat/completions',
      host: 'api.moonshot.cn',
      defaultModel: 'kimi-k2-0905-preview',
    },
    authEnvs: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'],
    backendHosts: ['api.moonshot.cn'],
    credential: {
      keyEnv: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'],
      // A105：用户在本机 Kimi 桌面 App / Kimi Code CLI 里登录过，名册这一条
      // 仍显示未登录 —— 官方 FAQ 明确「开放平台 API Key 与 Kimi Code Key 不
      // 通用」，桌面 App 的登录态更不是 Key。不写这一句，用户会反复去登录
      // 一个本来就登录着的 App，然后认定应用坏了。
      hint: 'Moonshot 开放平台申请 API Key（账户状态需正常）；注意与 Kimi 桌面 App / Kimi Code CLI 的登录态不通用',
    },
  },
  {
    descriptor: {
      id: 'trae',
      name: 'Trae',
      vendor: 'ByteDance',
      kind: 'cli',
      // Trae 有国内版（trae.com.cn）与国际版（trae.ai），模型池不同。目前能核到的
      // 官方 CLI 文档只有国内站 docs.trae.cn，所以先按 cn 记一条。
      // 若日后确认两版共用同一账号体系，也不要合成一条（一个子进程只能持一份
      // 凭据）—— 与 qoder / kimicode 的处理一致：同族不同账号 = 两条目。
      family: 'trae',
      familyName: 'Trae',
      surface: 'cli',
      region: 'cn',
      regionName: '国内站',
      authScope: 'trae',
      authScopeName: 'Trae 账号',
      capabilities: ['chat', 'code', 'write', 'tools', 'search'],
      eventCapabilities: ['tool', 'usage'],
      description:
        '字节 Trae 的官方终端 Agent（traecli），支持非交互 exec、JSONL 事件流与沙箱权限；与 IDE 共用同一账号',
      // A104：接上官方 logo（src/assets/agent-logos/trae.svg，取自 asvg.app，
      // 与 trae.com.cn 的 favicon 同色 #32F08C）。
      // 原先这里留空走「首字母色块」，注释写的是「没有官方 logo 素材」——
      // 那个理由现在已经不成立，素材已落地，故连同注释一起替换。
      icon: 'trae',
      command: 'traecli',
      installHint:
        'TraeCode CLI（traecli）由 Trae 官方分发，需企业版旗舰套餐；安装方式见 docs.trae.cn，装完运行 traecli login。注意：装了 Trae IDE 不等于装了它 —— IDE 附带的 `trae-cn` 只是 IDE 启动器，不能当 Agent 用',
    },
    cli: {
      /**
       * A119：**只列 `traecli`**，不再列 `trae-cn`。
       *
       * A105 曾经把 `trae-cn` 也列进来，理由是「国内版装出来就叫这个，
       * 只写文档名会把装好的用户判成未安装」。那个判断错了 ——
       * `trae-cn` 是 **Trae IDE 自带的 VS Code 官方垫片**，不是 agent CLI：
       *
       *   C:\Apps\Trae CN\bin\trae-cn.cmd
       *     @echo off
       *     set ELECTRON_RUN_AS_NODE=1
       *     "%~dp0..\Trae CN.exe" "%~dp0..\resources\app\out\cli.js" %*
       *
       * `resources/app/out/cli.js` 就是 VS Code 的 `code` 命令，只认
       * version / status / tunnel / serve-web / install-extension /
       * locate-extension / open-url —— **没有 `exec`**；它的参数语义是
       * 「要打开的路径」（`--help` 第一行就是
       * `Usage: trae-cn.exe [options] [paths...]`）。
       *
       * 于是 `trae-cn exec --json --skip-git-repo-check -C <dir> "hi"`
       * 不报错，而是把 `exec` 当成文件夹路径 **拉起 IDE 窗口**：
       * 子进程变成 GUI，stdout 永不产出，界面一直转圈到 8 分钟超时。
       * 用户看到的现象是「跟 Trae 对话会弹出 Trae 自己的应用」。
       *
       * 顺带纠正 A105 的另一处误判：`trae-cn --version` 返回的 `1.107.1`
       * 是 **Trae CN IDE 的版本**，不是 traecli 的。拿它当「CLI 已装好」
       * 的证据，等于用 IDE 的版本号证明 CLI 存在。
       *
       * 真正的 `traecli` 由 Trae 官方单独分发（企业版旗舰套餐），本机
       * 没有安装（`~/.trae` / `~/.trae-cn` 都是 IDE 配置目录，不含 CLI）。
       * 所以这条现在会如实显示「未安装」并给出安装指引 —— 比假装就绪、
       * 一调用就弹窗好得多。
       *
       * 另加一道保险：probe.ts 的 `isIdeLauncher()` 会在探测阶段拦住
       * 「ELECTRON_RUN_AS_NODE + resources/app/out/cli.js」这种 IDE 启动器
       * 形态，即便日后又有人把某个 IDE 的垫片名写进 bin，也接不进来。
       */
      bin: ['traecli'],
      /**
       * ⚠️ **没有任何一条是实跑验证过的** —— 本机没有 `traecli`，
       * 上面列的事件结构全部来自官方文档，不是实测。
       * （A105 曾写「本机装有 Trae CN、`--version` 返回 1.107.1」，
       *  那个结论在 A119 被推翻：返回版本号的是 IDE，不是 CLI。）
       *
       * 依据：docs.trae.cn/cli_command-line-parameters
       * （2026-10-22 实读），逐条对应：
       *   `traecli exec [选项] [PROMPT]`  非交互运行
       *   `--json`                        事件以 JSONL 流式打到 stdout
       *   `-C/--cd <DIR>`                 工作根目录
       *   `-m/--model <MODEL>`            指定模型
       *   `-s/--sandbox <MODE>`           read-only / workspace-write / danger-full-access
       *   `--permission-mode <MODE>`      default / auto / bypass_permissions
       *   `-y/--yolo`                     跳过全部确认且不沙箱（危险）
       *   `--skip-git-repo-check`         允许在非 git 仓库里跑
       * 装好之后第一件事：跑 `traecli exec --json "say hi"` 看真实事件结构，
       * 再回来核对 createMapper 是否对得上。
       * 别用 `trae-cn` 试 —— 那是 IDE 的垫片，只会弹窗口（见上面的 bin 注释）。
       */
      buildArgs: (prompt, ctx) => {
        const args = ['exec', '--json', '--skip-git-repo-check'];
        if (ctx.cwd) args.push('-C', ctx.cwd);
        if (ctx.model) args.push('-m', ctx.model);
        // 权限模式 → 沙箱 / 审批策略。
        // 「只读」必须真的只读（P4-5 的教训：不落地的权限承诺是假保障），
        // 所以 plan 走 read-only 沙箱，而不是只改一句提示文案。
        if (ctx.permissionMode === 'plan') args.push('-s', 'read-only');
        else if (ctx.permissionMode === 'bypassPermissions') args.push('-y');
        else if (ctx.permissionMode === 'acceptEdits') args.push('--permission-mode', 'auto');
        args.push(prompt);
        return args;
      },
      parse: 'jsonl',
      // 事件结构按同族（Codex 系）处理，理由见 createCodexLineageMapper 的文件头。
      // 与 codex 的差别：`--resume` 只写在**交互模式**的选项表里，exec 没有续接参数，
      // 所以这里不实现 extractResumeToken —— 多轮上下文由本应用自己带的历史消息负责。
      createMapper: () => createCodexLineageMapper('Trae'),
    },
  },
];
