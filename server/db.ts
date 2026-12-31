import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import path from 'path';
import fs from 'fs';
import { dataDirPath } from './paths.js';
import { redactKnownSecrets } from './secret-registry.js';
// A98：项目路径归一与显示名。纯函数模块（只依赖 crypto / path），
// 不会反过来 import db.ts，所以这里引用它是安全的。
import { normalizeProjectPath, defaultProjectName } from './project-key.js';
// A131：「最近目录」的忽略清单。它只依赖 paths.ts 与 project-key.ts（两个都不
// import 本文件），所以这里引它不会绕成环。
import { isDismissed } from './dismissed-dirs.js';
// P1 知识库：消息落库后通知索引层。events.ts 零依赖，不会反向 import 本文件。
import { notifyKbPersist } from './kb/events.js';
import type {
  CapabilityKey,
  CapabilityProbe,
  CapabilityProfile,
  EventCapability,
} from '../shared/capabilities.js';
import { capabilityKeyString } from '../shared/capabilities.js';
// M2：编排预算类型（与 shared 同一份，re-export 给调用方）
import type { OrchestrationBudget } from '../shared/orchestration-budget.js';
// M3：消息来路（chat / steering / correction）。纯类型 + 纯函数，闸门可直接 import。
import type { MessageKind } from '../shared/message-kind.js';
// B1：完整性检查与损坏隔离。纯函数模块，闸门可直接 import。
import { checkIntegrity, listCorruptArchives, quarantineDatabase } from './db-safety.js';
// P0-07：自动备份（VACUUM INTO 一致性快照 + 轮转）。纯 fs/sqlite 模块。
import { backupDatabase, listBackups } from './db-backup.js';
// B1：删除回收站（软删除）。表结构、保留期、清理都在那个模块。
import * as trashStore from './trash.js';

// 路径推导已拆到 `paths.ts`（无副作用），这里只做 re-export：
// 既有 `import { dataDirPath } from './db.js'` 的调用点无需改动，
// 而只想读路径的模块（模型目录缓存等）可以 import `paths.ts`，
// 不会顺带把数据库打开。
export { dataDirPath, imagesDir } from './paths.js';

/** 本地别名：下面建库/建目录仍沿用原来的名字 */
const dataDir = dataDirPath;

const dbPath = path.join(dataDir, 'chat.db');

// 确保数据目录存在
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

// 必须走 stderr：本模块会被 kb 的 stdio MCP 子进程（server/kb/mcp-main.ts）
// 一并 import，stdout 是纯 JSON-RPC 通道，任何 stdout 日志都会污染协议
// （Hermes 日志里真实出现过 parse error）。
console.error(`[DB] 数据库文件: ${dbPath}`);

// ── B1：打开前先验完整性，坏了就隔离（绝不原地修）──────────────────────
//
// 用户数据的唯一事实来源就是这一个文件。SQLite 没有修复能力，任何"修"都是
// 在赌；所以策略是「原封不动搬走 + 用新库启动」：界面还能打开，用户还能用，
// 而旧数据完整躺在 data/corrupt-<时间戳>/ 里等他自己救。
//
// 只在**主文件已存在**时检查：首次启动不该被走一遍 PRAGMA。
//
// P0-07：检查之前先自动备份（迁移/建表前）。备份失败不阻断启动，只留日志 +
// 状态文件（设置页 / /api/health 可见）。本次启动发生隔离时记进 bootQuarantine，
// 供界面启动横幅提示（隔离目录与抢救指引）。
const hadDbAtBoot = fs.existsSync(dbPath);
let bootQuarantine: { dir: string; at: string; detail: string; moved: string[] } | null = null;

if (hadDbAtBoot) {
  // kb-mcp stdio 子进程每个会话都会拉起一个独立进程，此前每个都会做一遍
  // 52MB 级 VACUUM INTO 全量备份（canary/并发会话下几分钟内反复写盘）。
  // 只对子进程做 1 小时窗口去重：主进程启动与超过窗口的备份行为保持不变。
  const isKbMcpChild = process.env.OPC_KB_MCP_CHILD === '1';
  const recentStartupBackup =
    isKbMcpChild &&
    listBackups(dataDir).some(
      b => b.reason === 'startup' && Date.now() - Date.parse(b.at) < 60 * 60 * 1000
    );
  if (recentStartupBackup) {
    console.error('[DB] 1 小时内已有 startup 备份，kb-mcp 子进程跳过重复全量备份');
  } else {
    const backup = backupDatabase(dbPath, dataDir, 'startup');
    if (!backup.ok) {
      console.error(`[DB] 启动备份失败（不阻断启动）：${backup.error}`);
    } else {
      console.error(`[DB] 已自动备份到 ${backup.backup.file}`);
    }
  }
  const integrity = checkIntegrity(dbPath);
  if (!integrity.ok) {
    const q = quarantineDatabase(dbPath, dataDir);
    if (q.dir) {
      bootQuarantine = { dir: q.dir, at: new Date().toISOString(), detail: integrity.detail, moved: q.moved };
      // 用 stderr + 明显分隔：这条日志是用户唯一能看到的"数据还在哪儿"的线索
      console.error(
        [
          '',
          '════════════════════════════════════════════════════════',
          '[DB] ⚠️ 数据库文件损坏，已隔离（未做任何修复）',
          `[DB] 原因: ${integrity.detail}`,
          `[DB] 移出文件: ${q.moved.join('、')}`,
          `[DB] 隔离目录: ${q.dir}`,
          '[DB] 已用全新空库启动。旧数据完整保留在上述目录，',
          '[DB] 可自行用 sqlite3 .recover 等工具尝试抢救。',
          '════════════════════════════════════════════════════════',
          '',
        ].join('\n')
      );
    } else {
      // 搬不走（权限/被占用）：这一处必须显式抛，不能"带着坏库继续跑"——
      // 带着坏库跑的下场是所有写入静默失败，比启动失败难查得多。
      throw new Error(
        `数据库损坏且无法隔离（${q.error ?? '未知原因'}）：${dbPath}。` +
          '请关闭正在占用该文件的程序后重启应用。'
      );
    }
  } else {
    console.error(`[DB] 完整性检查通过（${integrity.detail}）`);
  }
}

/** 本次启动是否隔离过损坏库（界面启动横幅用）；没有则 null。 */
export function bootQuarantineInfo(): { dir: string; at: string; detail: string; moved: string[] } | null {
  return bootQuarantine;
}

// 创建数据库连接（Node 22 内置 SQLite，无需原生依赖）
const db = new DatabaseSync(dbPath);

/**
 * 重做 P1：把**同一个** DatabaseSync 句柄交给新执行层（`server/engine`）。
 *
 * 为什么必须复用而不是各开一个连接：node:sqlite 是同步 API，同一进程里两个
 * 连接对同一文件并发写会撞 `SQLITE_BUSY`；而 runs / run_events 与 sessions
 * 在同一个事务语义里（删会话要连事件一起删）。只暴露读句柄，写入仍走各模块
 * 自己的函数，避免有人绕过既有封装直接 exec。
 */
export function getDb(): DatabaseSync {
  return db;
}

// 启用 WAL 模式以提高性能
db.exec('PRAGMA journal_mode = WAL');
// 开启外键约束（SQLite 默认关闭）
db.exec('PRAGMA foreign_keys = ON');
// 并发写保护：多个连接（运行中服务 + 备份/更新前快照 + 知识库）撞锁时等一会儿，
// 而不是立刻抛 SQLITE_BUSY。
db.exec('PRAGMA busy_timeout = 5000');

// 初始化数据库表
db.exec(`
  -- 会话表
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    model TEXT NOT NULL,
    agent_id TEXT,
    sdk_session_id TEXT,
    -- 'direct' 一对一 | 'group' 群聊
    kind TEXT NOT NULL DEFAULT 'direct',
    -- 群聊成员 Agent id 的 JSON 数组（direct 会话存单个元素的数组或 NULL）
    agent_ids TEXT,
    -- 群聊编排模式：dispatch | broadcast | relay | debate | mention
    orchestration TEXT,
    -- 工作目录（场景/手动指定）。NULL = 用后端进程的 cwd
    cwd TEXT,
    -- A62：推理/思考强度档位值（如 low / xhigh）。NULL = 不显式传，
    -- 用 CLI 自己的默认。合法性由调用方按模型的 reasoning.levels 约束。
    reasoning_effort TEXT,
    -- 场景模板 id（P4 场景包）
    scenario_id TEXT,
    -- 会话级系统提示词（场景注入），发送时优先于 Agent 自带
    system_prompt TEXT,
    -- A123：会话级权限模式（default | acceptEdits | plan | bypassPermissions）。
    -- NULL = 没选过 → 按 'default' 跑。这一档以前**只活在内存里一个 useState**：
    -- 芯片显示「全放行」、发出去的却是 'default'，等于一个假控件。加这列来终结它。
    permission_mode TEXT,
    -- 置顶：1 = 钉在消息列表顶部。右键菜单切换
    pinned INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- 消息表
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    -- M3：这条 user 消息的来路（普通提问 / 运行中追加 / 纠偏重做）。
    -- NOT NULL DEFAULT 让老库迁移后自动落成 'chat'，读取侧无需区分「没有」。
    kind TEXT NOT NULL DEFAULT 'chat',
    content TEXT NOT NULL,
    model TEXT,
    -- 群聊里标识「这句话是哪个 Agent 说的」，前端据此渲染成独立气泡
    author_agent_id TEXT,
    created_at TEXT NOT NULL,
    tool_calls TEXT,
    -- 生图消息的图片块 JSON 数组（P4-4）。文本消息为 NULL
    images TEXT,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );

  -- 为会话 ID 创建索引
  CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);
  -- 消息分页：按 (session_id, created_at) 取最近 N 条 / before 游标翻页都走它
  CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages(session_id, created_at);

  -- 验证结果（A97）：一次命令执行 = 一行。
  --
  -- 为什么单独一张表而不是塞进 messages.blocks：验证是**事后**发生的
  -- （Agent 说完话之后用户才点「跑测试」），而 blocks 是流式过程中由
  -- Agent 事件投影出来的。混在一起会让「这条消息是不是还在流」的判断
  -- 变得含糊，也会让 blocks 的迁移逻辑多一种半结构化形态。
  --
  -- message_id 可以为 NULL —— 那是「针对整个会话」的验证（比如用户想
  -- 手动确认当前工作区还能不能编译），不挂在某条回答下面。
  CREATE TABLE IF NOT EXISTS verifications (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    message_id TEXT,
    command_id TEXT NOT NULL,
    command TEXT NOT NULL,
    kind TEXT NOT NULL,
    label TEXT,
    -- pass | fail | timeout | error
    status TEXT NOT NULL,
    exit_code INTEGER,
    duration_ms INTEGER,
    output TEXT,
    output_truncated INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_verifications_session
    ON verifications(session_id, created_at);

  -- 项目（A98）：一个「目录」就是一个项目。
  --
  -- 为什么必须补这一层：此前项目这个概念在库里根本不存在，只有
  -- sessions.cwd 一个字符串。于是「项目记忆 / 项目总览 / 任务面板」
  -- 三样东西都没有可挂载的锚点，而记忆只能全局存一份 —— 在两个仓库
  -- 之间切换时，同一份 MEMORY.md 会同时注入到两边，项目规范互相串味。
  --
  -- path 存的是**归一化后**的路径（小写 + 正斜杠 + 去尾斜杠），见
  -- project-key.ts。唯一约束落在它上面，保证「同一目录只有一个项目」。
  -- 展示用的原始路径由归一化函数可逆地还原（除大小写外），不需要另存。
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_opened_at TEXT NOT NULL
  );

  -- 项目任务（A119）：项目详情里那张「任务」面板的落点。
  --
  -- 为什么挂在**项目**上而不是会话上：任务是「这个仓库还要做什么」，
  -- 天然跨会话 —— 一条任务往往横跨好几轮对话。绑到会话上会随会话删除
  -- 一起消失，而且「同一个任务在两轮对话里各记一遍」几乎是必然的。
  --
  -- status 只有三档（todo / doing / done）。任务是「一眼看清还剩什么」，
  -- 档位一多就变成另一个待办 App，维护成本上去了、没人填。
  --
  -- 外键 ON DELETE CASCADE：删项目时任务跟着走（PRAGMA foreign_keys
  -- 在本文件开头已开），不留孤儿行。
  CREATE TABLE IF NOT EXISTS project_tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'todo',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_project_tasks_project
    ON project_tasks(project_id, created_at);

  -- 群聊工作区（C4 期一）：工作区是长期容器，不是一条会话的工作目录。
  --
  -- projects 仍是「路径唯一」的项目记录；workspaces 在它上面挂一个可演化的
  -- 工作区对象。一个项目当前只对应一个工作区（project_id UNIQUE），但把
  -- 容器独立成表后，将来要放共享资料 / 项目指令 / 默认成员集合时不必再
  -- 反复 ALTER projects，也不会把「目录」和「协作容器」混成一个概念。
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    -- 最近一次写入时用的原始路径写法；归一化键由 projects.path 负责
    cwd TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );

  -- 群聊任务（C4 期一）：一轮群聊 = 一条任务台账。
  --
  -- 为什么独立于 runs：runs 是「某个 Agent 跑了一次」的审计台账，group_tasks
  -- 是「用户交待的一件事」——它可能跨多个成员 run，也需要一个可供将来任务
  -- 面板展示 / 停止 / 恢复的稳定 id。两者不是同一层。
  CREATE TABLE IF NOT EXISTS group_tasks (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    title TEXT NOT NULL,
    orchestration TEXT,
    member_ids TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'pending_review', 'completed', 'blocked', 'stopped')),
    worktree_enabled INTEGER NOT NULL DEFAULT 0,
    auto_merge INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_group_tasks_session
    ON group_tasks(session_id, created_at);

  -- 群聊成员的持久隔离槽位（C4 期一）。
  --
  -- 与「一轮用完即弃」的旧 worktree 批次不同：这里一行代表某成员在某群里的
  -- 检出。active = 正在用；pending_review = 编排结束但用户还没决定汇合；
  -- merged / conflict / failed / abandoned 都是终态，但只有 merged/clean 才清，
  -- 其余保留现场（A244 不退化）。changes_json 存 git status 的文件清单，
  -- 让「待审查」有东西可看，而不是只留一句「有改动」。
  CREATE TABLE IF NOT EXISTS group_workspaces (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    task_id TEXT,
    workspace_id TEXT,
    agent_id TEXT NOT NULL,
    -- 二期：槽位 id（group_orchestration_members.id）。NULL = 老行 / 非编排路径，
    -- 那时「一个 Agent 一个检出」就是全部语义，用 agent_id 当键。
    member_id TEXT,
    dir TEXT NOT NULL,
    branch TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'pending_review', 'merged', 'conflict', 'failed', 'abandoned')),
    changes_json TEXT,
    -- M2 review：各评审员评分明细（JSON 数组）。最高分由读取方派生，不另存列。
    review_scores TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
    FOREIGN KEY (task_id) REFERENCES group_tasks(id) ON DELETE SET NULL,
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE SET NULL
  );
  -- 唯一键**不能写在这里**：老库的这张表还没有 member_id 列，建表语句里的索引
  -- 会当场报 no such column 把启动打挂。键的迁移与建立统一在
  -- migrateGroupWorkspaceSlotKey() 里做（先补列、必要时重建表、最后建索引）。
  CREATE INDEX IF NOT EXISTS idx_group_workspaces_session
    ON group_workspaces(session_id, status, created_at);

  -- 群聊自主编排（2026-12-05，一期：配置 + 预览）。
  --
  -- 槽位与 Agent 不是一回事：同一个 Agent 可以以「主控 / 审查」两个身份进同一个群，
  -- 各自的模型与职责都不同。所以身份主键是 member_id（槽位），不是 agent_id。
  -- 二期起 group_workspaces 也按槽位建键（见 migrateGroupWorkspaceSlotKey），
  -- 同一 Agent 的两个身份各拿一份检出。
  CREATE TABLE IF NOT EXISTS group_orchestration_members (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    role TEXT NOT NULL,
    model TEXT,
    role_prompt TEXT,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_group_orch_members_session
    ON group_orchestration_members(session_id, position);

  CREATE TABLE IF NOT EXISTS group_orchestration_stages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    name TEXT NOT NULL,
    execution TEXT NOT NULL DEFAULT 'sequential',
    member_ids TEXT NOT NULL,
    on_fail_target TEXT,
    max_retries INTEGER NOT NULL DEFAULT 2,
    failure_policy TEXT NOT NULL DEFAULT 'manual',
    -- 二期：本阶段的检查点补充（验收要点）。空串/NULL = 没写。
    -- 真实执行时逐字注入该阶段每个成员的 prompt —— 用户写在这里的东西
    -- 必须真的下去，否则又是一个「界面上配了、执行里没有」的假控件。
    checklist TEXT,
    -- M2 custom：自定义成员顺序（JSON 数组，槽位 id）。
    -- NULL/空 = 按 member_ids 原序；只有 execution='custom' 时被读取。
    member_order TEXT,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_group_orch_stages_session
    ON group_orchestration_stages(session_id, position);

  -- M2：编排预算（token / 金额双上限，都可空 = 不设限）。
  --
  -- 为什么单独一张表而不是塞进 sessions：预算是「这张编排图」的属性，
  -- 不是会话身份的一部分；会话可以被复制/换编排，预算不该跟着身份走。
  CREATE TABLE IF NOT EXISTS group_orchestration_settings (
    session_id TEXT PRIMARY KEY,
    budget_tokens INTEGER,
    budget_cost_usd REAL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );

  -- M2：编排台账 —— 每一棒一行（谁、哪个阶段、多少 token / 多少钱、成没成）。
  --
  -- 为什么落库而不是只放内存：用户问「这轮到底谁烧的钱」时，答案必须跨重启；
  -- 预算熔断也以它为准（进程重启后累计不能归零，否则熔断形同虚设）。
  -- 只记编排/工作流的棒：单聊有自己的成本行（messages.tokens / cost），
  -- 两边都记会让同一笔花费在统计里出现两次。
  CREATE TABLE IF NOT EXISTS group_orchestration_ledger (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    run_id TEXT,
    member_id TEXT,
    stage_id TEXT,
    agent_id TEXT NOT NULL,
    phase TEXT NOT NULL,
    status TEXT NOT NULL,
    tokens INTEGER,
    cost_usd REAL,
    duration_ms INTEGER,
    created_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_group_orch_ledger_session
    ON group_orchestration_ledger(session_id, created_at);

  -- M2 编排检查点：每一棒一个回滚点，与台账同一 id、同一事务落库。
  --
  -- 为什么不能只在内存里记 ref：回滚是跨重启的操作，进程一退就没了等于没有。
  -- 为什么 ledger_id 唯一：一棒两点会让「回到第 N 棒」有两个答案；一棒无点
  -- 则是「台账说跑过、回滚却找不到」——两种都必须靠唯一约束挡住。
  -- status=pending 的行也算有主：git 快照没做成时写 unsupported/failed 与原因，
  -- 而不是删行——用户至少要看到「这一棒没有回滚点，因为…」。
  CREATE TABLE IF NOT EXISTS group_orchestration_checkpoints (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    ledger_id TEXT NOT NULL UNIQUE,
    run_id TEXT,
    member_id TEXT,
    stage_id TEXT,
    agent_id TEXT NOT NULL,
    phase TEXT NOT NULL,
    seq INTEGER NOT NULL,
    status TEXT NOT NULL,
    ref TEXT,
    commit_sha TEXT,
    cwd TEXT,
    reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_group_orch_checkpoints_session
    ON group_orchestration_checkpoints(session_id, seq);

  -- 过程能力档的观测结果（P2）。
  --
  -- 为什么要落库而不是只放内存：这份数据的用途是回答「清单说它有思考，
  -- 那它实际给过吗」——答案必须跨越重启，否则每次开应用都退回「不知道」，
  -- 用户看到的永远只是那份可能撒谎的声明。
  --
  -- cap_key 是 (引擎|模型|网关) 的稳定字符串（见 shared/capabilities.ts）。
  -- 三元组做主键而不是 agent_id：同一个 Codex 接官方模型和接第三方网关
  -- 是两种事件形态，按 Agent 折叠就等于把后者的问题算到前者头上。
  --
  -- 只存最近一次：能力档是"当前事实"，不是审计日志。历史趋势没有第二个
  -- 消费方，存了只会让表无限长。
  CREATE TABLE IF NOT EXISTS agent_capabilities (
    cap_key TEXT PRIMARY KEY,
    engine TEXT NOT NULL,
    model TEXT,
    gateway TEXT NOT NULL,
    declared TEXT,
    observed TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  -- 真实 CLI 标定结果（P3）。
  --
  -- 为什么不复用上面那张表：observed 是「这一轮真的出现过」，probed 是
  -- 「专门跑一条标定任务得到的结论」。两者来源不同、时间点不同，塞进同一行
  -- 就会出现「用一个时间戳同时表示两件事」—— 那正是 P1/P2 一直在拆的假数据。
  -- 分表之后，观测只覆盖观测，标定只覆盖标定，互不擦除。
  CREATE TABLE IF NOT EXISTS agent_capability_probes (
    cap_key TEXT PRIMARY KEY,
    engine TEXT NOT NULL,
    model TEXT,
    gateway TEXT NOT NULL,
    capabilities TEXT NOT NULL,
    probed_at INTEGER NOT NULL
  );

  -- ── 扩展（A164）：技能与 MCP 的统一管理 ────────────────────────────
  --
  -- 三张表的分工见 PLAN-EXTENSIONS.md §6。这里只重复两条决策：
  --   1. 技能与 MCP **共用**主表，用 kind 区分 —— 用户要「一个入口两个分组」，
  --      共用一张表最省事；将来加「规则文件」只多一个 kind，不改表结构。
  --   2. 挂载状态**独立成表** —— 一个能力对 15 个 Agent 有 15 行状态，塞进主表
  --      就得存 JSON 数组，「哪些 Agent 支持 X」会退化成全表扫 JSON。
  --
  -- ⚠️ content_hash 是**源文件**的指纹，body_hash 是**本地正文**的指纹。
  --    两者分开才能判断「是源变了」还是「我改过」—— 合成一个字段，
  --    冲突处理就只能瞎猜。
  CREATE TABLE IF NOT EXISTS extension_item (
    id               TEXT PRIMARY KEY,
    -- 'skill' | 'mcp'
    kind             TEXT NOT NULL,
    -- 稳定键：技能目录名 / MCP 服务名
    name             TEXT NOT NULL,
    title            TEXT,
    description      TEXT,
    -- 技能正文（MCP 为 NULL）
    body             TEXT,
    -- MCP 配置 JSON（技能为 NULL）
    config_json      TEXT,
    content_hash     TEXT NOT NULL,
    body_hash        TEXT NOT NULL,
    revision         INTEGER NOT NULL DEFAULT 1,
    -- 1 = 用户在 OPC 里改过，重新导入时**不得自动覆盖**
    locally_modified INTEGER NOT NULL DEFAULT 0,
    -- 1 = 命中敏感内容，正文未落库
    blocked          INTEGER NOT NULL DEFAULT 0,
    blocked_reason   TEXT,
    enabled          INTEGER NOT NULL DEFAULT 1,
    created_at       TEXT,
    updated_at       TEXT,
    UNIQUE(kind, name)
  );

  CREATE TABLE IF NOT EXISTS extension_source (
    id           TEXT PRIMARY KEY,
    item_id      TEXT NOT NULL,
    agent_id     TEXT NOT NULL,
    path         TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    seen_at      TEXT,
    UNIQUE(item_id, agent_id, path)
  );

  CREATE TABLE IF NOT EXISTS extension_target (
    id         TEXT PRIMARY KEY,
    item_id    TEXT NOT NULL,
    agent_id   TEXT NOT NULL,
    -- native | flag | prompt | unsupported
    mode       TEXT NOT NULL,
    -- active | pending | error | unknown
    status     TEXT NOT NULL,
    -- 1 = 该 Agent 自己的目录里就有这份（事实，不是能力）
    present    INTEGER NOT NULL DEFAULT 0,
    detail     TEXT,
    checked_at TEXT,
    UNIQUE(item_id, agent_id)
  );

  CREATE INDEX IF NOT EXISTS idx_extension_source_item ON extension_source(item_id);
  CREATE INDEX IF NOT EXISTS idx_extension_target_item ON extension_target(item_id);

  -- M01（绞杀者第 1 期）：最小 run 台账。
  --
  -- 为什么必须落库：助手消息只在**回合收尾**时整条一次写入（见 chat.ts 落库
  -- 注释），harness 中途崩溃时回合既不会留下假完成（没有消息 = 没有伪装），
  -- 也不会留下任何「这一轮发生过」的痕迹。「进行中的回合记中断」要成立，
  -- 就得在回合**开始**时先落一行，收尾时更新；harness 下次启动把残留的
  -- running 清算成 interrupted（见 sweepInterruptedRuns）。
  --
  -- 为什么不外键到 sessions：runs 是**审计台账**不是会话附属数据 —— 会话
  -- 删除后这条 run 仍应可考（谁、何时、怎么结束的），跟随 CASCADE 删掉
  -- 反而丢事实。M03 的正式迁移机制上线后由它接管口径。
  CREATE TABLE IF NOT EXISTS runs (
    id          TEXT PRIMARY KEY,
    session_id  TEXT,
    agent_id    TEXT,
    -- running | finished | failed | stopped | interrupted
    status      TEXT NOT NULL DEFAULT 'running',
    started_at  TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
`);

// B1：删除回收站表 + 启动清理过期条目。
// 清理放这里（建表紧跟着）：回收站只在删除时增长，过期判定放宽到
// 「下次启动」对 30 天量级毫无影响，不需要额外定时器。
trashStore.createTrashTable(db);
try {
  const purged = trashStore.purgeExpired(db);
  if (purged > 0) console.error(`[DB] 回收站清理：${purged} 条过期记录已删除`);
} catch (e) {
  console.error('[DB] 回收站清理失败（不影响启动）:', (e as Error).message);
}

/**
 * 幂等加列：先 PRAGMA 探测再 ALTER。
 *
 * 之前 sdk_session_id / agent_id 两处各写了一遍 try/catch，这次群聊要再加
 * 4 个列，继续复制粘贴会变成 6 份几乎相同的代码。抽成一个函数，
 * 顺便把「静默吞掉错误」改成打印告警 —— 迁移失败却不出声是最难查的一类问题。
 */
function ensureColumn(table: string, column: string, ddl: string): void {
  try {
    const info = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!info.some(col => col.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      // stderr（同上：本模块会被 kb stdio MCP 子进程 import，stdout 是协议通道）
      console.error(`[DB] 迁移：已为 ${table} 添加列 ${column}`);
    }
  } catch (err) {
    console.warn(`[DB] 迁移 ${table}.${column} 失败（已跳过）:`, err);
  }
}

// 历史库迁移：以下列在老库里都不存在，逐个补齐（可安全重复执行）
ensureColumn('sessions', 'sdk_session_id', 'sdk_session_id TEXT');
ensureColumn('sessions', 'agent_id', 'agent_id TEXT');
// 群聊三列。kind 用 NOT NULL DEFAULT，老会话自动落成 'direct'，语义正确。
ensureColumn('sessions', 'kind', "kind TEXT NOT NULL DEFAULT 'direct'");
ensureColumn('sessions', 'agent_ids', 'agent_ids TEXT');
ensureColumn('sessions', 'orchestration', 'orchestration TEXT');
// P4：工作目录 + 场景绑定。老会话这三列不存在，补齐后为 NULL（= 未指定），语义正确。
ensureColumn('sessions', 'cwd', 'cwd TEXT');
// A62：思考强度档位。老会话为 NULL（= 用 CLI 默认），语义正确。
ensureColumn('sessions', 'reasoning_effort', 'reasoning_effort TEXT');
/**
 * M3：消息来路。老库没有这一列 —— 补上后老消息全部落成 'chat'，
 * 与迁移前的语义完全一致（迁移前所有 user 消息都是普通提问）。
 */
ensureColumn('messages', 'kind', "kind TEXT NOT NULL DEFAULT 'chat'");
ensureColumn('sessions', 'scenario_id', 'scenario_id TEXT');
ensureColumn('sessions', 'system_prompt', 'system_prompt TEXT');
/**
 * A123：会话级权限模式。老库里为 NULL = 「没选过」，读取侧按 'default' 处理，
 * 语义与迁移前完全一致（迁移前它本来每条消息都是 'default'）。
 *
 * 刻意用可空而不是 `NOT NULL DEFAULT 'default'`：这一档的「没设置过」和
 * 「显式选了 default」目前行为相同，但真到要区分「跟随 Agent 自带档位」时，
 * NULL 才有地方放。`pinned` 那种布尔位才需要 NOT NULL。
 */
ensureColumn('sessions', 'permission_mode', 'permission_mode TEXT');
/**
 * Codex 线程创建时的权限档。
 *
 * `codex exec resume` 没有 `--sandbox` 选项，续接只能沿用线程创建时定下的
 * 沙箱；而本应用允许每轮换权限档。不记住创建时的档位，就会出现「界面上
 * 写着全放行、实际仍跑在只读沙箱里」这种没有任何报错的静默错配。
 *
 * 老库为 NULL = 迁移前创建的线程，读取侧按 'default' 处理；与显式选择了
 * 非默认档位的本轮请求不一致时会丢掉续接令牌、强制新建线程（宁可丢一次
 * 上下文，也不让权限档位说谎）。
 */
ensureColumn('sessions', 'sdk_thread_permission', 'sdk_thread_permission TEXT');
ensureColumn('sessions', 'sdk_account_id', 'sdk_account_id TEXT');
// 单聊 Worktree 隔离（2026-12-30）：sessions.cwd 保持原始主仓路径，
// 运行时 effectiveCwd = worktree_enabled && worktree_dir ? worktree_dir : cwd。
ensureColumn('sessions', 'worktree_enabled', 'worktree_enabled INTEGER NOT NULL DEFAULT 0');
ensureColumn('sessions', 'worktree_dir', 'worktree_dir TEXT');
ensureColumn('sessions', 'worktree_branch', 'worktree_branch TEXT');
ensureColumn('sessions', 'worktree_base_sha', 'worktree_base_sha TEXT');
ensureColumn('sessions', 'worktree_status', 'worktree_status TEXT');
/**
 * B4：额外工作目录（JSON 数组字符串，绝对路径）。
 *
 * 为什么单独一列而不是塞进 cwd：`cwd` 是**主根**，决定相对路径基准、项目
 * 归属（`project_id`）、工作区面板的根 —— 一个会话只能有一个。额外根是
 * ACP 协议里的 `additionalDirectories`，只是让 Agent 能看见更多目录，
 * 不改变「这个会话属于哪个项目」。混成一个字段会让项目视图与工作区面板
 * 的根同时失真。
 *
 * 老库为 NULL = 没有额外根，语义与迁移前一致。
 */
ensureColumn('sessions', 'extra_dirs', 'extra_dirs TEXT');
ensureColumn('sessions', 'pinned', 'pinned INTEGER NOT NULL DEFAULT 0');
/**
 * A166（P1）：扩展的归一化前原文。
 *
 * `body` 是当前生效的正文（可能是归一化后 / 用户手改的），`body_original`
 * 只在「做过归一化」时非空，用来**一键回滚**。
 *
 * 为什么必须是单独一列而不是「再存一条 item」：归一化是可逆的视图变换，
 * 回滚要恢复的是同一行的同一个字段；拆成两条会让「来源数」「冲突判定」
 * 全部要重新定义（哪条算主？），代价远大于收益。
 *
 * 老库为 NULL = 从没归一化过，回滚按钮不出现，语义正确。
 */
ensureColumn('extension_item', 'body_original', 'body_original TEXT');
/**
 * A98：会话所属项目。
 *
 * 三个值各有含义（A131 起）：**NULL** = 从没算过，交给
 * `backfillSessionProjects()` 按 cwd 回填；**''** = 用户亲手把这个会话从
 * 项目里摘掉了，回填必须跳过；**其它** = 指向 `projects.id`。
 * 刻意**不加外键**：SQLite 不支持给已有表 ALTER 出外键约束，硬加要整表
 * 重建；而这张表是本机唯一的真实对话数据，为了一个可空外键去重建它
 * 风险不对等。代价是读取侧必须容忍「project_id 指向一个不存在的项目」，
 * 这一点在 `getSessionProject()` 里兜住。
 */
ensureColumn('sessions', 'project_id', 'project_id TEXT');
// A226：待消费的会话交接摘要（跨 Agent 转交）。NULL = 没有待交接内容。
// 语义是「一次性」：下一轮 /api/chat 把它前置进 prompt 后立刻清空，
// 不留在会话上反复注入（它描述的是「转交那一刻的历史」，不是长期人设）。
ensureColumn('sessions', 'handoff_context', 'handoff_context TEXT');
// A229：项目任务的指派人（Agent id）。NULL = 未指派。
// 刻意**不校验**名册：指给一个还没装的 Agent 是合法的排班，装好即生效。
ensureColumn('project_tasks', 'assignee_agent_id', 'assignee_agent_id TEXT');
/**
 * C4 期一：群聊的两项运行偏好落库。
 *
 * 两者都可空，语义不同：
 * - `group_worktree`：NULL = 用户没动过（服务端按并行模式 + git 自动判断），
 *   1 = 明确开，0 = 明确关。与旧 localStorage 三态逐字对应。
 * - `auto_merge`：NULL / 老库 = 采用新默认 false（暂停汇合、进待审查），
 *   1 = 老行为（结束即合并）；0 = 明确要求暂停。
 *
 * 不写 `NOT NULL DEFAULT`，因为「没设过」与「显式关」在当前产品里不是一回事；
 * 读取侧统一收敛，避免迁移值把历史用户的偏好悄悄改成另一种。
 */
ensureColumn('sessions', 'group_worktree', 'group_worktree INTEGER');
ensureColumn('sessions', 'auto_merge', 'auto_merge INTEGER');
/**
 * R-13：是否把主区 `.env*` 复制进成员检出（默认 0 / NULL = 不注入）。
 * 敏感信息默认不外流：只有用户在群设置里显式打开（PATCH groupEnvHydrate:true）
 * 才为 1。写读四步：本列 → 路由校验 → useSessions 映射 → 消费方读会话值。
 */
ensureColumn('sessions', 'group_env_hydrate', 'group_env_hydrate INTEGER');
/**
 * 群头像（2026-12-05）：预设 id 与自定义图片 URL 都落到会话行。
 *
 * 此前只写 localStorage，应用重装 / Chromium profile 重置后整张表消失，
 * 而服务端 group-avatars.json 只登记「图片引用」、没有可回读的快照接口，
 * 用户看到的就是「头像恢复默认」。两列都允许 NULL / 空串 = 没设过，
 * 与旧行为一致；localStorage 继续作为同一会话内的即时回显镜像。
 */
ensureColumn('sessions', 'group_avatar', 'group_avatar TEXT');
ensureColumn('sessions', 'group_avatar_image', 'group_avatar_image TEXT');
// 群聊消息来源。老消息为 NULL，前端按「无作者」渲染成单气泡，行为不变。
ensureColumn('messages', 'author_agent_id', 'author_agent_id TEXT');
// P4-4：生图消息的图片块。老消息为 NULL（纯文本），语义正确。
ensureColumn('messages', 'images', 'images TEXT');
// P6：成本统计三列。老消息为 NULL —— 前端按「无数据」不渲染，不会显示 0 秒/$0 冒充有数据。
ensureColumn('messages', 'duration_ms', 'duration_ms INTEGER');
ensureColumn('messages', 'cost', 'cost REAL');
ensureColumn('messages', 'tokens', 'tokens INTEGER');
/**
 * 有序块序列（E2）。JSON 数组字符串，形如 [{"type":"thinking",...},{"type":"text",...}]。
 *
 * 为什么单独一列而不是继续拼进 content：content 只能表达「一段连续文本」，
 * 而「思考 → 正文 → 工具 → 正文」这种交错顺序是它装不下的。老消息该列为
 * NULL，读取侧用 legacyToBlocks() 从旧字段还原，不需要数据迁移。
 */
ensureColumn('messages', 'blocks', 'blocks TEXT');
/**
 * B8：子代理归因。老消息为 NULL = 主 Agent 自己的回复，前端不画徽标，
 * 与迁移前完全一致。
 */
ensureColumn('messages', 'subagent_name', 'subagent_name TEXT');
/**
 * 真引用（2026-12-31）：消息上的独立引用 JSON（`QuoteRef`）。
 * 老消息为 NULL = 没有引用；与 `content` 分离，刷新后仍能点回原文。
 */
ensureColumn('messages', 'quote', 'quote TEXT');
/**
 * 多次引用（2026-12-31）：`QuoteRef[]` 的 JSON 数组，权威列。
 * 写入时同步把首条写进旧 `quote` 列（老读者不坏）；读取优先本列，为空回退旧列。
 */
ensureColumn('messages', 'quotes', 'quotes TEXT');
/**
 * 消息级结构化附件清单（2026-12-31）：`MessageAttachment[]` 的 JSON。
 * 图片附件发送前已上传到内容寻址图片库，这里记 `{ kind, name, path, size?, mime?, file? }`，
 * 刷新后气泡才能显示缩略图。老消息为 NULL = 没有结构化清单，前端退回解析正文。
 */
ensureColumn('messages', 'attachments', 'attachments TEXT');
// 二期：阶段检查点补充。老库为 NULL = 没写过，语义正确。
ensureColumn('group_orchestration_stages', 'checklist', 'checklist TEXT');
// M2 custom：自定义成员顺序。老库为 NULL = 按 member_ids 原序，语义正确。
ensureColumn('group_orchestration_stages', 'member_order', 'member_order TEXT');
// M2 review：评分明细。老库为 NULL = 还没人打分，语义正确。
ensureColumn('group_workspaces', 'review_scores', 'review_scores TEXT');

/**
 * 二期：把隔离槽位的唯一键从「Agent」搬到「槽位」。
 *
 * ## 为什么必须重建表
 *
 * 期一的 `group_workspaces` 带表级 `UNIQUE(session_id, agent_id)`，它挡着
 * 「同一个 Agent 以主控 / 审查两个身份进同一个群」这件事——第二个槽位写进去
 * 就把第一个的检出记录覆盖掉，两个槽位于是共用一个目录并行写，隔离等于没做。
 * SQLite 不支持 ALTER 掉表级约束，只能新建表 → 搬数据 → 换名。
 *
 * ## 为什么键是表达式而不是两列
 *
 * 老行（非编排路径）只有 agent_id，新行才有 member_id。若写成
 * `UNIQUE(session_id, member_id)`：SQLite 认为多个 NULL 互不相同，同一 Agent
 * 的两条老行都能进去 —— 老路径反而丢了「一个 Agent 一份检出」这个不变量。
 * `COALESCE(member_id, agent_id)` 用一条索引同时表达两种行，读侧也用同一个
 * 表达式查，口径不会分叉。
 *
 * ## 安全边界
 *
 * 只有 `PRAGMA index_list` 里还存在 `origin='u'` 的唯一索引（即老表级约束）
 * 时才重建；重建在事务里做，失败整体回滚，磁盘上的检出目录一个都不碰。
 */
function migrateGroupWorkspaceSlotKey(): void {
  ensureColumn('group_workspaces', 'member_id', 'member_id TEXT');
  let legacyUnique = false;
  try {
    const idx = db.prepare('PRAGMA index_list(group_workspaces)').all() as Array<{
      name: string;
      unique: number;
      origin: string;
    }>;
    // origin='u' = 表级 UNIQUE 自动索引；'c' = CREATE INDEX 建的；'pk' = 主键
    legacyUnique = idx.some(i => i.unique === 1 && i.origin === 'u');
  } catch (err) {
    console.warn('[DB] 迁移 group_workspaces 唯一键：读索引失败（已跳过）:', err);
    return;
  }
  if (legacyUnique) {
    // 外键在重建期间必须关掉：DROP 掉被引用的表名会让 SQLite 去检查子行。
    // 这条 PRAGMA 在事务内无效，所以必须在 BEGIN 之前。
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.exec('BEGIN');
      db.exec(`CREATE TABLE group_workspaces_rebuild (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        task_id TEXT,
        workspace_id TEXT,
        agent_id TEXT NOT NULL,
        member_id TEXT,
        dir TEXT NOT NULL,
        branch TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'pending_review', 'merged', 'conflict', 'failed', 'abandoned')),
        changes_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        FOREIGN KEY (task_id) REFERENCES group_tasks(id) ON DELETE SET NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE SET NULL
      )`);
      db.exec(`INSERT INTO group_workspaces_rebuild
        (id, session_id, task_id, workspace_id, agent_id, member_id, dir, branch, status,
         changes_json, created_at, updated_at)
        SELECT id, session_id, task_id, workspace_id, agent_id, member_id, dir, branch, status,
               changes_json, created_at, updated_at
        FROM group_workspaces`);
      db.exec('DROP TABLE group_workspaces');
      db.exec('ALTER TABLE group_workspaces_rebuild RENAME TO group_workspaces');
      db.exec('COMMIT');
      console.error('[DB] 迁移：group_workspaces 唯一键已从 agent 改为槽位');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* 已经回滚过或没有活动事务 */
      }
      console.warn('[DB] 迁移 group_workspaces 唯一键失败（保留原表，槽位级隔离退化为 Agent 级）:', err);
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_group_workspaces_slot
      ON group_workspaces(session_id, COALESCE(member_id, agent_id))`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_group_workspaces_session
      ON group_workspaces(session_id, status, created_at)`);
  } catch (err) {
    console.warn('[DB] 迁移 group_workspaces 索引失败（已跳过）:', err);
  }
}

migrateGroupWorkspaceSlotKey();

// P0-07：全新数据目录首次建表完成后留一份基线备份（老库在打开前已备过
// startup 那份）。用同一个连接做 VACUUM INTO，避免再开连接抢锁。
if (!hadDbAtBoot) {
  const backup = backupDatabase(dbPath, dataDir, 'init', { conn: db });
  if (!backup.ok) {
    console.error(`[DB] 初始化备份失败（不阻断启动）：${backup.error}`);
  }
}

/** node:sqlite 的 changes 在部分版本返回 BigInt，统一转成 number */
function toNumber(value: number | bigint): number {
  return typeof value === 'bigint' ? Number(value) : value;
}

/**
 * 参数归一化。
 *
 * better-sqlite3 会把 undefined / boolean 静默转换成 NULL / 0/1，
 * 而 node:sqlite 会直接抛 ERR_INVALID_ARG_TYPE。
 * 这里补回等价语义，使模板原有调用点无需逐个改造。
 */
type SqlValue = string | number | bigint | null | Uint8Array;

function bind(value: unknown): SqlValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint'
  ) {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  return String(value);
}

// 类型定义
export interface DbSession {
  id: string;
  title: string;
  model: string;
  /** 该会话绑定的 Agent id，用于前端反查注册表（头像/状态/能力）。群聊时为 NULL */
  agent_id: string | null;
  sdk_session_id: string | null;
  /** 'direct' 一对一 | 'group' 群聊 */
  kind: string;
  /** 群聊成员 Agent id 的 JSON 数组字符串 */
  agent_ids: string | null;
  /** 群聊编排模式 */
  orchestration: string | null;
  /** 工作目录。NULL = 用后端进程 cwd */
  cwd: string | null;
  /**
   * A62：推理/思考强度档位值（如 `low` / `xhigh`）。NULL = 不显式传参，
   * 用 CLI 自己的默认（等价 config.toml 里那一行）。
   *
   * 存的是**档位值**不是档位名：换语言、官方改译名都不影响已存的数据。
   */
  reasoning_effort: string | null;
  /** 场景模板 id（P4） */
  scenario_id: string | null;
  /** 会话级系统提示词（场景注入） */
  system_prompt: string | null;
  /**
   * A123：会话级权限模式（`'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'`）。
   *
   * NULL / undefined = 没选过 → 按 `'default'` 跑。存的是**枚举值本身**，
   * 不存中文标签（换语言不该让已存的数据失效）。
   *
   * 声明成可选是为了 `createSession()` 的调用点：绝大多数新建会话不指定档位，
   * 让每个调用点写一遍 `permission_mode: null` 只是噪音。
   */
  permission_mode?: string | null;
  /**
   * 创建 SDK 线程时实际生效的权限档（目前只有 Codex 用）。
   *
   * NULL = 迁移前创建的线程（当时没记录）。续接时与本轮档位不一致就强制
   * 新建线程，理由见 `ensureColumn('sessions', 'sdk_thread_permission', ...)`
   * 上方的注释。
   */
  sdk_thread_permission?: string | null;
  /** SDK 多账号切换：创建该会话线程时使用的账号 profile id */
  sdk_account_id?: string | null;
  /**
   * B4：额外工作目录（JSON 数组字符串）。NULL = 没有额外根。
   *
   * 只对 ACP 通道有原生落点（`additionalDirectories`），别的通道读到它
   * 什么也不做。存原始 JSON 而不是逗号拼接：路径里出现逗号是合法的，
   * 拼起来就再也拆不回来了。
   */
  extra_dirs?: string | null;
  /**
   * A98：所属项目 id。NULL = 会话没绑定工作目录，或来自回填之前的旧数据。
   *
   * 可选声明是为了 `createSession()` 的调用点：建会话时通常先落库、
   * 再由路由层按 cwd 关联项目。读取侧请走 `getSessionProject()`，
   * 它会同时处理「列为 NULL」和「指向已删除项目」两种情况。
   */
  project_id?: string | null;
  /**
   * 置顶标记。1 = 钉在消息列表顶部；老库迁移后为 0。
   *
   * 声明成可选是为了 `createSession()` 的调用点：新建会话一定是未置顶的，
   * 让每个调用点都写一遍 `pinned: 0` 只是噪音。读取时列上永远有值
   * （NOT NULL DEFAULT 0），所以 `s.pinned === 1` 判断是安全的。
   */
  pinned?: number | null;
  /**
   * A226：待消费的会话交接摘要（跨 Agent 转交）。NULL = 没有交接。
   * 由 `POST /api/sessions/:id/handoff` 写入、下一轮 /api/chat 消费后清空；
   * 存的是已经裁剪好的纯文本，读取侧不需要再碰消息表。
   */
  handoff_context?: string | null;
  /** C4 期一：群聊并行隔离三态。NULL = 自动，1 = 明确开，0 = 明确关 */
  group_worktree?: number | null;
  /** C4 期一：编排结束是否自动汇合。NULL = 新默认 false，1 = 老行为 */
  auto_merge?: number | null;
  /** R-13：是否把主区 .env* 复制进成员检出。NULL / 0 = 不注入（默认），1 = 注入 */
  group_env_hydrate?: number | null;
  /** 群头像预设 id；NULL / 空串 = 用成员拼贴兜底 */
  group_avatar?: string | null;
  /** 群自定义头像 URL（/api/avatars/<file>）；NULL / 空串 = 没上传 */
  group_avatar_image?: string | null;
  /** 单聊 Worktree 隔离：1 = 启用（Git 仓库新建单聊默认 1），0 = 关闭 */
  worktree_enabled?: number | null;
  /** 单聊 Worktree 检出目录绝对路径（sessions.cwd 保持原始主仓路径） */
  worktree_dir?: string | null;
  /** 单聊 Worktree 分支名（opc/session-<shortId>） */
  worktree_branch?: string | null;
  /** 创建单聊 Worktree 时的主仓 HEAD commit SHA（Diff 基准） */
  worktree_base_sha?: string | null;
  /** 单聊 Worktree 状态：'active' | 'merged' | 'conflict' | 'detached' */
  worktree_status?: string | null;
  created_at: string;
  updated_at: string;
}

export interface DbMessage {
  id: string;
  session_id: string;
  role: 'user' | 'assistant';
  /** M3：user 消息的来路。assistant 行恒为 'chat'（回复本身没有来路之分） */
  kind: MessageKind;
  content: string;
  model: string | null;
  /** 群聊里这条消息出自哪个 Agent */
  author_agent_id: string | null;
  created_at: string;
  tool_calls: string | null;
  /** 生图消息的图片块 JSON 数组字符串（P4-4）。纯文本消息为 NULL */
  images: string | null;
  /** 这一轮回复的耗时（毫秒）。P6 成本统计；老消息为 NULL */
  duration_ms: number | null;
  /** 这一轮的费用（美元）。只有平台真给了账单价才有值 */
  cost: number | null;
  /** 这一轮消耗的 token 数。ACP 只有这个，没有费用 */
  tokens: number | null;
  /**
   * 有序内容块（E2）。JSON 数组字符串；老消息为 NULL。
   * 读取侧优先用它，为空再退回 content / tool_calls / images。
   */
  blocks: string | null;
  /**
   * B8：这条回复是哪个子代理说的（派发入口）。
   *
   * 只在流里的 `run_start.subagent` 上挂着不够：刷新后归因就丢了，
   * 用户会以为主 Agent 自己说了那段话。落一列，历史消息也能标明身份。
   */
  subagent_name: string | null;
  /** 真引用的 JSON 字符串（`QuoteRef`）；无引用为 NULL（旧单引用列，兼容保留） */
  quote: string | null;
  /** 多次引用 JSON 数组（`QuoteRef[]`）；无引用为 NULL（权威列） */
  quotes: string | null;
  /** 结构化附件清单 JSON（`MessageAttachment[]`）；老消息为 NULL */
  attachments: string | null;
}

/**
 * 写入用的消息形态。
 *
 * `images` 是 P4-4 才加的列，绝大多数调用点写的是纯文本消息，不该被迫
 * 在每个 INSERT 处补一个 `images: null` —— 那是纯粹的噪音，而且将来再加
 * 一个可选列时会重演一遍。读取侧（`DbMessage`）仍保持严格，因为
 * `SELECT *` 出来的行里这些列一定存在。
 */
/**
 * 写入用的消息形态。
 *
 * `duration_ms` / `cost` / `tokens`（P6 成本统计）是**可选的**：用户消息
 * 和早期消息没有用量数据，缺省即 NULL。让它们必传只会逼着每个调用点
 * 写三个 null，把「没有数据」和「显式写 null」混为一谈。
 */
export type DbMessageInput = Omit<
  DbMessage,
  'images' | 'duration_ms' | 'cost' | 'tokens' | 'blocks' | 'subagent_name' | 'kind' | 'quote' | 'quotes' | 'attachments'
> & {
  /** M3：不传 = 'chat'（老调用点与 assistant 行都不必改） */
  kind?: MessageKind;
  images?: string | null;
  duration_ms?: number | null;
  cost?: number | null;
  tokens?: number | null;
  /** 有序内容块 JSON（E2）。不传 = NULL，读取侧退回旧字段 */
  blocks?: string | null;
  /** B8：子代理归因。不传 = NULL（主 Agent 自己的回复） */
  subagent_name?: string | null;
  /** 真引用 JSON（`QuoteRef`）。不传 = NULL（旧单引用列，兼容保留） */
  quote?: string | null;
  /** 多次引用 JSON（`QuoteRef[]`）。不传 = NULL（权威列） */
  quotes?: string | null;
  /** 结构化附件清单 JSON（`MessageAttachment[]`）。不传 = NULL */
  attachments?: string | null;
};

// ============= 项目操作（A98）=============

export interface DbProject {
  id: string;
  /** 归一化后的绝对路径（小写 + 正斜杠 + 无尾斜杠） */
  path: string;
  name: string;
  created_at: string;
  last_opened_at: string;
}

/**
 * 按归一化路径查项目。传进来的 `cwd` 会先归一化，
 * 所以调用方不需要关心 `E:\a\b` 和 `e:/a/b/` 的差异。
 */
export function getProjectByPath(cwd: string): DbProject | undefined {
  const normalized = normalizeProjectPath(cwd);
  if (!normalized) return undefined;
  const stmt = db.prepare('SELECT * FROM projects WHERE path = ?');
  return stmt.get(normalized) as unknown as DbProject | undefined;
}

export function getProject(id: string): DbProject | undefined {
  const stmt = db.prepare('SELECT * FROM projects WHERE id = ?');
  return stmt.get(id) as unknown as DbProject | undefined;
}

export function listProjects(): DbProject[] {
  return db
    .prepare('SELECT * FROM projects ORDER BY last_opened_at DESC')
    .all() as unknown as DbProject[];
}

/**
 * 取或建。**同一个目录永远只有一个项目** —— 靠 projects.path 的唯一约束
 * 兜底，而不是靠先查后插（并发下那有窗口期）。
 *
 * 这里用 `INSERT ... ON CONFLICT(path) DO UPDATE` 而不是
 * `INSERT OR IGNORE` + 再查：后者要两次往返，而且 ON CONFLICT 可以在
 * 同一条语句里顺手刷新 last_opened_at。
 */
export function getOrCreateProject(cwd: string, name?: string): DbProject | undefined {
  const normalized = normalizeProjectPath(cwd);
  if (!normalized) return undefined;
  const now = new Date().toISOString();
  // 显示名用**原始** cwd 推导（保留大小写），键和唯一约束才用归一化路径
  const displayName = (name ?? '').trim() || defaultProjectName(cwd) || normalized;

  db.prepare(
    `INSERT INTO projects (id, path, name, created_at, last_opened_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET last_opened_at = excluded.last_opened_at`
  ).run(crypto.randomUUID(), normalized, displayName, now, now);

  return getProjectByPath(normalized);
}

/** 刷新「最近打开」，用于项目列表排序 */
export function touchProject(id: string): void {
  db.prepare('UPDATE projects SET last_opened_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    id
  );
}

export function renameProject(id: string, name: string): boolean {
  const clean = String(name ?? '').trim();
  if (!clean) return false;
  const r = db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(clean, id);
  return toNumber(r.changes) > 0;
}

/**
 * 删除项目：先把会话标成「用户主动解除归属」再删行。
 *
 * 为什么手动解绑而不是靠外键级联：project_id 是 ALTER 出来的列，加不了
 * 外键（见上面 ensureColumn 的说明）。这里必须自己收拾干净，
 * 否则会留下指向不存在项目的 session，读取侧就得永远防着。
 *
 * A131：解绑写的是**空串**而不是 NULL，这两个值不是一回事 ——
 * NULL = 「从没算过」（存量数据，交给 `backfillSessionProjects()` 回填），
 * '' = 「算过，而且用户亲手把它从项目里摘掉了」（回填必须跳过）。
 * 以前这里写 NULL，于是启动回填照着还留着的 cwd 把项目**重新建回来**，
 * 用户看到的正是「删掉的项目每次打开又出现」。
 *
 * 读取侧不受影响：`getSessionProject()` 判的是真值，'' 与 NULL 一样会
 * 回落到「按 cwd 现算」，所以记忆分区仍按路径走 —— 摘掉分组不该把
 * 那个目录的记忆一起抹成全局。
 *
 * **不删记忆文件** —— 那是用户的真实内容，删项目行不等于想扔掉记忆。
 */
export function deleteProject(id: string): boolean {
  db.prepare(`UPDATE sessions SET project_id = '' WHERE project_id = ?`).run(id);
  const r = db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  return toNumber(r.changes) > 0;
}

// ── 项目任务（A119）──────────────────────────────────────────────────────

/** 任务状态三档。与 project_tasks.status 的取值一一对应。 */
export type ProjectTaskStatus = 'todo' | 'doing' | 'done';

export interface DbProjectTask {
  id: string;
  project_id: string;
  title: string;
  status: ProjectTaskStatus;
  /**
   * A229：指派的 Agent id。NULL = 未指派。
   * 票与成员解耦的落点：票不绑死某个人，改派只是改这个字段，
   * 状态机（todo/doing/done）跟着票走、不跟着人走。
   */
  assignee_agent_id?: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * 列表顺序：未完成在前、完成沉底，同档内按创建时间正序。
 *
 * 为什么在 SQL 里排而不是前端排：`status` 是文本，'doing' < 'done' < 'todo'
 * 的字典序恰好不是业务顺序。用 CASE 显式给出优先级，前端拿到的就是终态 ——
 * 否则「列表栏和详情页各排一次」迟早有一处漏改。
 */
const TASK_ORDER_SQL = `
  ORDER BY CASE status WHEN 'doing' THEN 0 WHEN 'todo' THEN 1 ELSE 2 END,
           created_at ASC
`;

export function listProjectTasks(projectId: string): DbProjectTask[] {
  return db
    .prepare(`SELECT * FROM project_tasks WHERE project_id = ? ${TASK_ORDER_SQL}`)
    .all(projectId) as unknown as DbProjectTask[];
}

export function getProjectTask(id: string): DbProjectTask | undefined {
  return db.prepare('SELECT * FROM project_tasks WHERE id = ?').get(id) as unknown as
    | DbProjectTask
    | undefined;
}

export function createProjectTask(projectId: string, title: string): DbProjectTask {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO project_tasks (id, project_id, title, status, created_at, updated_at)
     VALUES (?, ?, ?, 'todo', ?, ?)`
  ).run(id, projectId, title, now, now);
  return getProjectTask(id)!;
}

/**
 * 更新任务。只认 `title` / `status` 两个字段 —— 状态必须是那三档之一。
 *
 * 非法 status 一律**拒绝并返回 undefined**，而不是静默改成 'todo'：
 * 静默纠正会让前端一个写错的按钮看起来「点了有反应」，实际把任务
 * 重置了，最难查的那种。
 */
export function updateProjectTask(
  id: string,
  updates: { title?: string; status?: string; assignee?: string | null }
): DbProjectTask | undefined {
  const fields: string[] = [];
  // A229：assignee 可传 null（撤销指派），值列放宽成 string | null
  const values: Array<string | null> = [];

  if (typeof updates.title === 'string' && updates.title.trim()) {
    fields.push('title = ?');
    values.push(updates.title.trim());
  }
  if (updates.status !== undefined) {
    if (!isProjectTaskStatus(updates.status)) return undefined;
    fields.push('status = ?');
    values.push(updates.status);
  }
  // A229：指派。与 reasoning_effort 同构 —— null = 撤销指派（清成 NULL），
  // undefined = 这一项不动。
  if (updates.assignee !== undefined) {
    fields.push('assignee_agent_id = ?');
    values.push(updates.assignee);
  }
  if (fields.length === 0) return getProjectTask(id);

  fields.push('updated_at = ?');
  values.push(new Date().toISOString());
  values.push(id);

  const r = db.prepare(`UPDATE project_tasks SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  if (toNumber(r.changes) === 0) return undefined;
  return getProjectTask(id);
}

export function deleteProjectTask(id: string): boolean {
  const r = db.prepare('DELETE FROM project_tasks WHERE id = ?').run(id);
  return toNumber(r.changes) > 0;
}

export function isProjectTaskStatus(v: unknown): v is ProjectTaskStatus {
  return v === 'todo' || v === 'doing' || v === 'done';
}

// ============= 群聊工作区 / 任务（C4 期一）=============

export interface DbWorkspace {
  id: string;
  project_id: string;
  name: string;
  cwd: string;
  created_at: string;
  updated_at: string;
}

/**
 * 按工作目录取或建工作区。
 *
 * 唯一键落在 `project_id` 而不是 cwd 原样字符串：大小写/斜杠差异由
 * `projects.path` 的归一化收口，否则同一目录会出现多个工作区。
 * 已存在时只刷新 cwd 的**原样写法**与时间戳，不覆盖 name —— 将来用户改过
 * 工作区名，不该因为换了次路径写法就被抹回去。
 */
export function getOrCreateWorkspaceForCwd(cwd: string, name?: string): DbWorkspace | undefined {
  const project = getOrCreateProject(cwd);
  if (!project) return undefined;
  const now = new Date().toISOString();
  const displayName = (name ?? '').trim() || project.name;
  db.prepare(
    `INSERT INTO workspaces (id, project_id, name, cwd, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET cwd = excluded.cwd, updated_at = excluded.updated_at`
  ).run(crypto.randomUUID(), project.id, displayName, cwd, now, now);
  return db.prepare('SELECT * FROM workspaces WHERE project_id = ?').get(project.id) as unknown as
    | DbWorkspace
    | undefined;
}

export type GroupTaskStatus = 'running' | 'pending_review' | 'completed' | 'blocked' | 'stopped';
export const GROUP_TASK_STATUSES: readonly GroupTaskStatus[] = [
  'running',
  'pending_review',
  'completed',
  'blocked',
  'stopped',
];

export function isGroupTaskStatus(v: unknown): v is GroupTaskStatus {
  return typeof v === 'string' && (GROUP_TASK_STATUSES as readonly string[]).includes(v);
}

export interface DbGroupTask {
  id: string;
  session_id: string;
  title: string;
  orchestration: string | null;
  member_ids: string;
  status: GroupTaskStatus;
  worktree_enabled: number;
  auto_merge: number;
  created_at: string;
  updated_at: string;
}

export function getGroupTask(id: string): DbGroupTask | undefined {
  return db.prepare('SELECT * FROM group_tasks WHERE id = ?').get(id) as unknown as
    | DbGroupTask
    | undefined;
}

export function listGroupTasks(sessionId: string): DbGroupTask[] {
  return db
    .prepare('SELECT * FROM group_tasks WHERE session_id = ? ORDER BY created_at DESC')
    .all(sessionId) as unknown as DbGroupTask[];
}

export function createGroupTask(input: {
  sessionId: string;
  title: string;
  orchestration?: string | null;
  memberIds: string[];
  worktreeEnabled?: boolean;
  autoMerge?: boolean;
}): DbGroupTask {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO group_tasks
       (id, session_id, title, orchestration, member_ids, status,
        worktree_enabled, auto_merge, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)`
  ).run(
    id,
    input.sessionId,
    input.title,
    input.orchestration ?? null,
    JSON.stringify([...new Set(input.memberIds)]),
    input.worktreeEnabled ? 1 : 0,
    input.autoMerge ? 1 : 0,
    now,
    now
  );
  return getGroupTask(id)!;
}

/**
 * 更新任务状态。非法值拒绝并返回 undefined —— 不静默纠正成 running，
 * 否则一个写错的按钮会把「待审查」伪装成「还在跑」。
 */
export function updateGroupTaskStatus(id: string, status: GroupTaskStatus): DbGroupTask | undefined {
  if (!isGroupTaskStatus(status)) return undefined;
  const r = db
    .prepare('UPDATE group_tasks SET status = ?, updated_at = ? WHERE id = ?')
    .run(status, new Date().toISOString(), id);
  if (toNumber(r.changes) === 0) return undefined;
  return getGroupTask(id);
}

/** 建出检出后回填：任务台账不能一边写着「未隔离」一边真在隔离目录里跑 */
export function setGroupTaskWorktreeEnabled(id: string, enabled: boolean): DbGroupTask | undefined {
  const r = db
    .prepare('UPDATE group_tasks SET worktree_enabled = ?, updated_at = ? WHERE id = ?')
    .run(enabled ? 1 : 0, new Date().toISOString(), id);
  if (toNumber(r.changes) === 0) return undefined;
  return getGroupTask(id);
}

export type GroupWorkspaceStatus =
  | 'active'
  | 'pending_review'
  | 'merged'
  | 'conflict'
  | 'failed'
  | 'abandoned';

export const GROUP_WORKSPACE_STATUSES: readonly GroupWorkspaceStatus[] = [
  'active',
  'pending_review',
  'merged',
  'conflict',
  'failed',
  'abandoned',
];

export function isGroupWorkspaceStatus(v: unknown): v is GroupWorkspaceStatus {
  return typeof v === 'string' && (GROUP_WORKSPACE_STATUSES as readonly string[]).includes(v);
}

export interface DbGroupWorkspace {
  id: string;
  session_id: string;
  task_id: string | null;
  workspace_id: string | null;
  agent_id: string;
  /** 二期：槽位 id；NULL = 非编排路径，键退化到 agent_id */
  member_id: string | null;
  dir: string;
  branch: string;
  status: GroupWorkspaceStatus;
  /** git status 的文件清单 JSON 数组字符串；没有则为 NULL */
  changes_json: string | null;
  /**
   * M2 review：各评审员的评分（JSON 数组）。
   *
   * 只存**明细**，不存「最高分」—— 最高分是派生值，两处各存一份迟早
   * 出现「明细说 80、徽标显示 90」的不一致。
   */
  review_scores: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * 槽位键：有 member_id 就是槽位，没有就退化成 Agent。
 *
 * 读、写、唯一索引三处必须用**同一个**表达式（SQL 里是
 * `COALESCE(member_id, agent_id)`），否则会出现「写进去查不出来」或
 * 「两行同名」这类只在老数据上复现的问题。
 */
export function groupWorkspaceKey(row: { agent_id: string; member_id?: string | null }): string {
  return row.member_id || row.agent_id;
}

export function listGroupWorkspaces(sessionId: string): DbGroupWorkspace[] {
  return db
    .prepare('SELECT * FROM group_workspaces WHERE session_id = ? ORDER BY created_at ASC')
    .all(sessionId) as unknown as DbGroupWorkspace[];
}

/**
 * 按槽位键取一行。`slotKey` 是 member_id（编排路径）或 agent_id（老路径）。
 *
 * 用 COALESCE 而不是「先按 member_id 查、查不到再按 agent_id 查」：后者在
 * 「同一 Agent 既有老行又有新槽位行」时会命中错误的那条。
 */
export function getGroupWorkspace(sessionId: string, slotKey: string): DbGroupWorkspace | undefined {
  return db
    .prepare(
      'SELECT * FROM group_workspaces WHERE session_id = ? AND COALESCE(member_id, agent_id) = ?'
    )
    .get(sessionId, slotKey) as unknown as DbGroupWorkspace | undefined;
}

/**
 * 写入/复用一个隔离槽位。
 *
 * 键是**槽位**：同一 (session_id, 槽位) 只允许一行，第二次发消息必须回到
 * 同一个检出，而不是再建一个分支——那正是期一要修的「一轮用完即弃」。
 * 二期把键从 agent_id 换成 member_id 之后，「同一 Agent 两槽位」才会各自
 * 拿到独立的检出；不传 memberId 的调用点（非编排路径）行为与一期一致。
 */
/** 群自主编排的槽位行。id 是槽位 id，永不复用 Agent id 当身份。 */
export interface DbGroupOrchestrationMember {
  id: string;
  session_id: string;
  agent_id: string;
  role: string;
  model: string | null;
  role_prompt: string | null;
  position: number;
  created_at: string;
  updated_at: string;
}

/** 群自主编排的阶段行。member_ids 存槽位 id 的 JSON 数组。 */
export interface DbGroupOrchestrationStage {
  id: string;
  session_id: string;
  name: string;
  execution: string;
  member_ids: string;
  on_fail_target: string | null;
  max_retries: number;
  failure_policy: string;
  /** 二期：检查点补充（验收要点）。NULL = 没写过 */
  checklist: string | null;
  /** M2 custom：自定义成员顺序（JSON 数组）。NULL = 按 member_ids 原序 */
  member_order: string | null;
  position: number;
  created_at: string;
  updated_at: string;
}

export interface GroupOrchestrationInput {
  members: Array<{
    id: string;
    agentId: string;
    role: string;
    model?: string | null;
    rolePrompt?: string | null;
  }>;
  stages: Array<{
    id: string;
    name: string;
    execution: string;
    memberIds: string[];
    onFailTarget?: string | null;
    maxRetries: number;
    failurePolicy: string;
    /** 二期：检查点补充；缺省 = 没写 */
    checklist?: string | null;
    /** M2 custom：自定义成员顺序；缺省 = 按 memberIds 原序 */
    order?: string[];
  }>;
}

/**
 * M2：编排预算。`null` = 没设上限（不是 0 —— 0 会被理解成「一分都不许花」）。
 *
 * 类型与判据都定义在 `shared/orchestration-budget.ts`：路由、执行层、闸门
 * 共用一份。这里只做 re-export，避免出现第二个「长得差不多」的定义。
 */
export type { OrchestrationBudget } from '../shared/orchestration-budget.js';

export function getOrchestrationBudget(sessionId: string): OrchestrationBudget {
  const row = db
    .prepare('SELECT budget_tokens, budget_cost_usd FROM group_orchestration_settings WHERE session_id = ?')
    .get(bind(sessionId)) as { budget_tokens?: number | null; budget_cost_usd?: number | null } | undefined;
  return {
    budgetTokens: typeof row?.budget_tokens === 'number' ? row.budget_tokens : null,
    budgetCostUsd: typeof row?.budget_cost_usd === 'number' ? row.budget_cost_usd : null,
  };
}

export function saveOrchestrationBudget(sessionId: string, budget: OrchestrationBudget): void {
  db.prepare(
    `INSERT INTO group_orchestration_settings (session_id, budget_tokens, budget_cost_usd, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       budget_tokens = excluded.budget_tokens,
       budget_cost_usd = excluded.budget_cost_usd,
       updated_at = excluded.updated_at`
  ).run(
    bind(sessionId),
    bind(budget.budgetTokens),
    bind(budget.budgetCostUsd),
    bind(new Date().toISOString())
  );
}

export interface OrchestrationLedgerEntry {
  id: string;
  session_id: string;
  run_id: string | null;
  member_id: string | null;
  stage_id: string | null;
  agent_id: string;
  phase: string;
  /** ok / error / aborted —— 与 AgentTurnResult.status 同一套词 */
  status: string;
  tokens: number | null;
  cost_usd: number | null;
  duration_ms: number | null;
  created_at: string;
}

export type OrchestrationLedgerInput = Omit<OrchestrationLedgerEntry, 'created_at'> & {
  created_at?: string;
};

export function insertOrchestrationLedger(entry: OrchestrationLedgerInput): void {
  try {
    db.prepare(
      `INSERT INTO group_orchestration_ledger
        (id, session_id, run_id, member_id, stage_id, agent_id, phase, status, tokens, cost_usd, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      bind(entry.id),
      bind(entry.session_id),
      bind(entry.run_id),
      bind(entry.member_id),
      bind(entry.stage_id),
      bind(entry.agent_id),
      bind(entry.phase),
      bind(entry.status),
      bind(entry.tokens),
      bind(entry.cost_usd),
      bind(entry.duration_ms),
      bind(entry.created_at ?? new Date().toISOString())
    );
  } catch (e) {
    // 台账是观测面，写失败不该让已经跑完的一棒变成失败
    console.warn('[Orchestration] 台账落库失败（不影响执行）:', (e as Error)?.message);
  }
}

/** 本会话编排累计消耗。预算熔断以它为准（跨重启不归零） */
export function getOrchestrationSpend(sessionId: string): { tokens: number; costUsd: number } {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(tokens), 0) AS tokens, COALESCE(SUM(cost_usd), 0) AS cost
       FROM group_orchestration_ledger WHERE session_id = ?`
    )
    .get(bind(sessionId)) as { tokens?: number; cost?: number } | undefined;
  return {
    tokens: typeof row?.tokens === 'number' ? row.tokens : 0,
    costUsd: typeof row?.cost === 'number' ? row.cost : 0,
  };
}

/**
 * 会话最近「连续失败」的棒数（以台账为准，跨重启）。
 *
 * 为什么按会话而不是按 Agent：接力里连续两棒可能是两个不同成员失败，
 * 那也是「这条流水线连着两次没跑通」，按 Agent 拆开反而永远数不到 2。
 * 成功的任意一棒都会打断连败；replan 自己也是一棒，成功即打断。
 */
export function consecutiveFailedLedgerRuns(sessionId: string): number {
  const rows = db
    .prepare(
      `SELECT status FROM group_orchestration_ledger
        WHERE session_id = ? ORDER BY created_at DESC, rowid DESC`
    )
    .all(sessionId) as Array<{ status?: string }>;
  let n = 0;
  for (const row of rows) {
    if (row.status === 'ok') break;
    n += 1;
  }
  return n;
}

export function listOrchestrationLedger(sessionId: string, limit = 200): OrchestrationLedgerEntry[] {
  const rows = db
    .prepare(
      `SELECT * FROM group_orchestration_ledger
       WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`
    )
    .all(bind(sessionId), bind(Math.max(1, Math.min(1000, limit)))) as unknown as OrchestrationLedgerEntry[];
  return rows;
}

// ── M2 编排检查点 ──────────────────────────────────────────────────────
export type OrchestrationCheckpointStatus = 'pending' | 'ok' | 'unsupported' | 'failed';

export interface OrchestrationCheckpointEntry {
  id: string;
  session_id: string;
  /** 与台账行的 id 一一对应 */
  ledger_id: string;
  run_id: string | null;
  member_id: string | null;
  stage_id: string | null;
  agent_id: string;
  phase: string;
  seq: number;
  status: OrchestrationCheckpointStatus;
  ref: string | null;
  commit_sha: string | null;
  cwd: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface NewOrchestrationCheckpoint {
  id: string;
  session_id: string;
  ledger_id: string;
  run_id?: string | null;
  member_id?: string | null;
  stage_id?: string | null;
  agent_id: string;
  phase: string;
  /** 缺省 = 在事务里取本会话的下一个序号（并行棒不能各自在事务外算） */
  seq?: number;
  cwd?: string | null;
}

/**
 * 台账行与回滚点**同一事务**落库。
 *
 * 先写 checkpoint（pending）再写 ledger：万一进程在两步之间倒下，留下的是
 * 「有点无账」（无害，列表里多一行 pending），而不是「有账无点」（用户被
 * 告知这一棒能回滚，真点下去却找不到 ref）。任何一步失败都整体回滚。
 *
 * 观测面写失败不能让已经跑完的一棒变成失败，所以异常只告警不抛出。
 */
export function insertLedgerAndCheckpoint(
  ledger: OrchestrationLedgerInput,
  checkpoint: NewOrchestrationCheckpoint
): void {
  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    // 序号必须在事务内取：broadcast 一并行就是 N 棒，在事务外各自算会撞号
    const seqRow = db
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM group_orchestration_checkpoints WHERE session_id = ?')
      .get(checkpoint.session_id) as { n?: number } | undefined;
    const seq = checkpoint.seq ?? (typeof seqRow?.n === 'number' ? seqRow.n : 1);
    db.prepare(
      `INSERT INTO group_orchestration_checkpoints
        (id, session_id, ledger_id, run_id, member_id, stage_id, agent_id, phase,
         seq, status, ref, commit_sha, cwd, reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL, ?, ?)`
    ).run(
      bind(checkpoint.id), bind(checkpoint.session_id), bind(checkpoint.ledger_id),
      bind(checkpoint.run_id ?? null), bind(checkpoint.member_id ?? null),
      bind(checkpoint.stage_id ?? null), bind(checkpoint.agent_id), bind(checkpoint.phase),
      bind(seq), bind(checkpoint.cwd ?? null), bind(now), bind(now)
    );
    db.prepare(
      `INSERT INTO group_orchestration_ledger
        (id, session_id, run_id, member_id, stage_id, agent_id, phase, status, tokens, cost_usd, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      bind(ledger.id), bind(ledger.session_id), bind(ledger.run_id),
      bind(ledger.member_id), bind(ledger.stage_id), bind(ledger.agent_id),
      bind(ledger.phase), bind(ledger.status), bind(ledger.tokens),
      bind(ledger.cost_usd), bind(ledger.duration_ms), bind(ledger.created_at ?? now)
    );
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    console.warn('[Orchestration] 台账/检查点落库失败（不影响执行）:', (e as Error)?.message);
  }
}

/** git 快照异步完成后回填；只允许 pending → 终态，避免后来的失败覆盖先前成功 */
export function updateOrchestrationCheckpoint(
  id: string,
  patch: {
    status: OrchestrationCheckpointStatus;
    ref?: string | null;
    commitSha?: string | null;
    reason?: string | null;
  }
): boolean {
  const r = db.prepare(
    `UPDATE group_orchestration_checkpoints
        SET status = ?, ref = ?, commit_sha = ?, reason = ?, updated_at = ?
      WHERE id = ? AND status = 'pending'`
  ).run(
    bind(patch.status), bind(patch.ref ?? null), bind(patch.commitSha ?? null),
    bind(patch.reason ?? null), bind(new Date().toISOString()), bind(id)
  );
  return toNumber(r.changes) > 0;
}

export function getOrchestrationCheckpoint(
  sessionId: string,
  id: string
): OrchestrationCheckpointEntry | undefined {
  return db
    .prepare('SELECT * FROM group_orchestration_checkpoints WHERE session_id = ? AND id = ?')
    .get(sessionId, id) as unknown as OrchestrationCheckpointEntry | undefined;
}

export function listOrchestrationCheckpoints(
  sessionId: string,
  limit = 200
): OrchestrationCheckpointEntry[] {
  return db
    .prepare(
      `SELECT * FROM group_orchestration_checkpoints
        WHERE session_id = ? ORDER BY seq ASC, rowid ASC LIMIT ?`
    )
    .all(bind(sessionId), bind(Math.max(1, Math.min(1000, limit)))) as unknown as OrchestrationCheckpointEntry[];
}

export function getGroupOrchestration(sessionId: string): {
  members: DbGroupOrchestrationMember[];
  stages: DbGroupOrchestrationStage[];
} {
  const members = db
    .prepare('SELECT * FROM group_orchestration_members WHERE session_id = ? ORDER BY position ASC, created_at ASC')
    .all(sessionId) as unknown as DbGroupOrchestrationMember[];
  const stages = db
    .prepare('SELECT * FROM group_orchestration_stages WHERE session_id = ? ORDER BY position ASC, created_at ASC')
    .all(sessionId) as unknown as DbGroupOrchestrationStage[];
  return { members, stages };
}

/**
 * 整体替换一份编排配置。
 *
 * 整份换而不是逐行 patch：阶段与槽位是互相引用的图（阶段 member_ids、退回目标），
 * 逐行更新必然出现「中间态引用了不存在的槽位」。合法性由路由层校验，这里只负责
 * 原子落库 —— 不允许写一半。
 */
export function replaceGroupOrchestration(sessionId: string, input: GroupOrchestrationInput): void {
  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM group_orchestration_members WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM group_orchestration_stages WHERE session_id = ?').run(sessionId);
    const memberStmt = db.prepare(
      `INSERT INTO group_orchestration_members
        (id, session_id, agent_id, role, model, role_prompt, position, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    input.members.forEach((m, i) => {
      memberStmt.run(
        bind(m.id), bind(sessionId), bind(m.agentId), bind(m.role),
        bind(m.model || null), bind(m.rolePrompt || null), bind(i), bind(now), bind(now)
      );
    });
    const stageStmt = db.prepare(
      `INSERT INTO group_orchestration_stages
        (id, session_id, name, execution, member_ids, on_fail_target, max_retries,
         failure_policy, checklist, member_order, position, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    input.stages.forEach((s, i) => {
      stageStmt.run(
        bind(s.id), bind(sessionId), bind(s.name), bind(s.execution),
        bind(JSON.stringify(s.memberIds)), bind(s.onFailTarget || null),
        bind(s.maxRetries), bind(s.failurePolicy), bind(s.checklist || null),
        // 非 custom 模式不落 order：省得库里留一份「看起来生效、实际没人读」的顺序
        bind(s.execution === 'custom' && s.order?.length ? JSON.stringify(s.order) : null),
        bind(i), bind(now), bind(now)
      );
    });
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function clearGroupOrchestration(sessionId: string): void {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM group_orchestration_members WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM group_orchestration_stages WHERE session_id = ?').run(sessionId);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function upsertGroupWorkspaceSlot(input: {
  sessionId: string;
  agentId: string;
  /** 二期：槽位 id。缺省 = 非编排路径，键退化到 agentId */
  memberId?: string | null;
  dir: string;
  branch: string;
  taskId?: string | null;
  workspaceId?: string | null;
  status?: GroupWorkspaceStatus;
  changes?: string[] | null;
}): DbGroupWorkspace {
  const status = input.status ?? 'active';
  if (!isGroupWorkspaceStatus(status)) throw new Error(`非法隔离槽位状态：${status}`);
  const now = new Date().toISOString();
  const changesJson = input.changes === undefined || input.changes === null
    ? null
    : JSON.stringify(input.changes);
  const slotKey = input.memberId || input.agentId;
  const existing = getGroupWorkspace(input.sessionId, slotKey);
  if (existing) {
    db.prepare(
      `UPDATE group_workspaces
         SET dir = ?, branch = ?, status = ?, changes_json = ?,
             agent_id = ?, member_id = ?,
             task_id = COALESCE(?, task_id), workspace_id = COALESCE(?, workspace_id),
             updated_at = ?
       WHERE id = ?`
    ).run(
      input.dir,
      input.branch,
      status,
      changesJson,
      input.agentId,
      input.memberId ?? null,
      input.taskId ?? null,
      input.workspaceId ?? null,
      now,
      existing.id
    );
    return getGroupWorkspace(input.sessionId, slotKey)!;
  }
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO group_workspaces
       (id, session_id, task_id, workspace_id, agent_id, member_id, dir, branch, status,
        changes_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.sessionId,
    input.taskId ?? null,
    input.workspaceId ?? null,
    input.agentId,
    input.memberId ?? null,
    input.dir,
    input.branch,
    status,
    changesJson,
    now,
    now
  );
  return getGroupWorkspace(input.sessionId, slotKey)!;
}

/** 只更新状态与改动清单；undefined = 不动，null = 清空清单。键同 upsert：槽位，退化到 Agent */
export function updateGroupWorkspaceSlot(
  sessionId: string,
  slotKey: string,
  patch: {
    status?: GroupWorkspaceStatus;
    changes?: string[] | null;
    taskId?: string | null;
    workspaceId?: string | null;
    /** M2 review：评分明细（整份替换）。null = 清空 */
    reviewScores?: unknown[] | null;
  }
): DbGroupWorkspace | undefined {
  const fields: string[] = [];
  const values: Array<string | null> = [];
  if (patch.status !== undefined) {
    if (!isGroupWorkspaceStatus(patch.status)) return undefined;
    fields.push('status = ?');
    values.push(patch.status);
  }
  if (patch.changes !== undefined) {
    fields.push('changes_json = ?');
    values.push(patch.changes === null ? null : JSON.stringify(patch.changes));
  }
  if (patch.taskId !== undefined) {
    fields.push('task_id = ?');
    values.push(patch.taskId);
  }
  if (patch.workspaceId !== undefined) {
    fields.push('workspace_id = ?');
    values.push(patch.workspaceId);
  }
  if (patch.reviewScores !== undefined) {
    fields.push('review_scores = ?');
    values.push(patch.reviewScores === null ? null : JSON.stringify(patch.reviewScores));
  }
  if (fields.length === 0) return getGroupWorkspace(sessionId, slotKey);
  fields.push('updated_at = ?');
  values.push(new Date().toISOString(), sessionId, slotKey);
  const r = db
    .prepare(
      `UPDATE group_workspaces SET ${fields.join(', ')}
        WHERE session_id = ? AND COALESCE(member_id, agent_id) = ?`
    )
    .run(...values.map(bind));
  if (toNumber(r.changes) === 0) return undefined;
  return getGroupWorkspace(sessionId, slotKey);
}

/**
 * 取会话所属项目。**容忍三种残缺**：没绑目录、project_id 为空、
 * project_id 指向已删除的项目。三种都返回 undefined，调用方退化成全局记忆。
 */
export function getSessionProject(sessionId: string): DbProject | undefined {
  const session = getSession(sessionId);
  if (!session) return undefined;
  if (session.project_id) {
    const byId = getProject(session.project_id);
    if (byId) return byId;
  }
  // project_id 缺失或已失效：按 cwd 现算一个（不落库，避免读操作写库）
  if (session.cwd) return getProjectByPath(session.cwd);
  return undefined;
}

/**
 * 存量回填：把「从没算过项目归属」的老会话按 cwd 关联到项目。
 *
 * 只吃 `project_id IS NULL`。**空串是另一回事** —— 它表示用户亲手把这个
 * 会话从项目里摘掉了（见 `deleteProject`），回填必须跳过它，否则删除动作
 * 会在下一次启动时被完整撤销。
 *
 * `cwd` 为空的会话（纯问答、没指定目录）保持 NULL —— 它们本来就不属于任何
 * 项目，硬塞一个「当前进程目录」反而会让它们的记忆错误地共享到一个假项目里。
 *
 * A131：目录在磁盘上已经不存在的一律跳过，与 `POST /api/projects` 用**同一把
 * 尺子**（`validateDirectory`）。此前两条路口径不一致：手动建项目要校验存在，
 * 回填不校验 —— 于是用户删掉的文件夹反而每次启动都被复活成一个项目。
 * 跳过时保持 NULL，所以目录哪天回来（外接盘、重新 clone）还能正常关联上。
 */
export function backfillSessionProjects(): number {
  const rows = db
    .prepare(
      `SELECT id, cwd FROM sessions
       WHERE project_id IS NULL AND cwd IS NOT NULL AND cwd != ''`
    )
    .all() as unknown as Array<{ id: string; cwd: string }>;

  let linked = 0;
  let skipped = 0;
  for (const row of rows) {
    if (!fs.existsSync(row.cwd)) {
      skipped++;
      continue;
    }
    const project = getOrCreateProject(row.cwd);
    if (!project) continue;
    db.prepare('UPDATE sessions SET project_id = ? WHERE id = ?').run(project.id, row.id);
    linked++;
  }
  if (skipped > 0) {
    console.log(`[DB] 项目回填：${linked} 个会话已关联，${skipped} 个因目录已不存在而跳过`);
  }
  return linked;
}

// ============= 会话操作 =============

// 获取所有会话
export function getAllSessions(): DbSession[] {
  const stmt = db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC');
  return stmt.all() as unknown as DbSession[];
}

// 获取单个会话
export function getSession(id: string): DbSession | undefined {
  const stmt = db.prepare('SELECT * FROM sessions WHERE id = ?');
  return stmt.get(id) as unknown as DbSession | undefined;
}

/**
 * A63：最近用过的目录（工作区面板的「最近目录」列表）。
 *
 * 口径：**用过才算**——只从 sessions.cwd 里取，按这些会话的最后活跃时间倒序。
 * 不另建一张「最近目录表」：那样会出现「选过但从没在会话里用过」的幽灵条目，
 * 两份数据还会各说各话。目录被所有会话放弃（cwd 清空）后自然消失。
 *
 * `MAX(updated_at)` 而不是 `ORDER BY updated_at`：同一个目录可能被多个会话
 * 同时引用，GROUP BY 之后取它**最近一次被用到**的时间，才符合「最近」的语义。
 *
 * ## A131：分组键必须是归一化路径，不是原始字符串
 *
 * `sessions.cwd` 存的是用户当初怎么写就怎么落的原样字符串，所以同一个目录会有
 * 好几种写法。实测：`c:/users/me/downloads/ack-v1` 与
 * `C:\Users\me\Downloads\ACK-v1` 并存 —— 列表里于是出现「ack-v1 / ACK-v1」
 * 两条，点掉一条另一条照旧。这里按 `normalizeProjectPath` 归一之后再去重，
 * **代表值取该目录最近一次被使用时的那条原样写法**：显示成 `ack-v1` 还是
 * `ACK-v1` 由用户决定，不由小写化替他决定。
 *
 * 点过 × 的在这里剔除，清单见 `server/dismissed-dirs.ts`。
 */
export function getRecentDirectories(limit = 8): string[] {
  const rows = db
    .prepare(`
      SELECT cwd, MAX(updated_at) AS last_used
      FROM sessions
      WHERE cwd IS NOT NULL AND cwd != ''
      GROUP BY cwd
      ORDER BY last_used DESC
    `)
    .all() as unknown as Array<{ cwd: string }>;

  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    const key = normalizeProjectPath(row.cwd);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (isDismissed(row.cwd)) continue;
    out.push(row.cwd);
    if (out.length >= limit) break;
  }
  return out;
}

// 创建会话
export function createSession(session: DbSession): DbSession {
  const stmt = db.prepare(`
    INSERT INTO sessions (
      id, title, model, agent_id, sdk_session_id,
      kind, agent_ids, orchestration,
      cwd, reasoning_effort, scenario_id, system_prompt, permission_mode, pinned, project_id,
      group_worktree, auto_merge, group_env_hydrate,
      group_avatar, group_avatar_image, extra_dirs,
      worktree_enabled, worktree_dir, worktree_branch, worktree_base_sha, worktree_status,
      created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    bind(session.id),
    bind(session.title),
    bind(session.model),
    bind(session.agent_id),
    bind(session.sdk_session_id),
    bind(session.kind ?? 'direct'),
    bind(session.agent_ids),
    bind(session.orchestration),
    bind(session.cwd),
    bind(session.reasoning_effort),
    bind(session.scenario_id),
    bind(session.system_prompt),
    bind(session.permission_mode ?? null),
    bind(session.pinned ?? 0),
    bind(session.project_id),
    bind(session.group_worktree),
    bind(session.auto_merge),
    bind(session.group_env_hydrate ?? null),
    // 2026-12-05：群头像必须能随**首条消息**一起落库。从通讯录建的群是本地空壳，
    // 上传头像时 PATCH 会 404（会话行还不存在），头像只活在 localStorage 镜像里；
    // 首条消息建行时若不带这两个字段，下一次 hydrateGroupAvatars 就会按
    // 「库里没有」把镜像清掉 —— 用户看到的就是「上传了但没生效」。
    bind(session.group_avatar ?? null),
    bind(session.group_avatar_image ?? null),
    // B4：额外工作目录随会话一起落库。空数组存 null（「没有额外根」只有一种表示）
    bind(session.extra_dirs && session.extra_dirs !== '[]' ? session.extra_dirs : null),
    bind(session.worktree_enabled ?? 0),
    bind(session.worktree_dir ?? null),
    bind(session.worktree_branch ?? null),
    bind(session.worktree_base_sha ?? null),
    bind(session.worktree_status ?? null),
    bind(session.created_at),
    bind(session.updated_at)
  );
  return session;
}

// 更新会话
export function updateSession(
  id: string,
  updates: Partial<
    Pick<
      DbSession,
      | 'title'
      | 'model'
      | 'sdk_session_id'
      | 'agent_id'
      | 'kind'
      | 'agent_ids'
      | 'orchestration'
      | 'cwd'
      | 'reasoning_effort'
      | 'scenario_id'
      | 'system_prompt'
      | 'permission_mode'
      | 'sdk_thread_permission'
      | 'sdk_account_id'
      | 'pinned'
      | 'project_id'
      | 'handoff_context'
      | 'group_worktree'
      | 'auto_merge'
      | 'group_env_hydrate'
      | 'group_avatar'
      | 'group_avatar_image'
      | 'extra_dirs'
      | 'worktree_enabled'
      | 'worktree_dir'
      | 'worktree_branch'
      | 'worktree_base_sha'
      | 'worktree_status'
    >
  >
): boolean {
  const fields: string[] = [];
  const values: Array<string | number | null> = [];

  if (updates.title !== undefined) {
    fields.push('title = ?');
    values.push(updates.title);
  }
  if (updates.model !== undefined) {
    fields.push('model = ?');
    values.push(updates.model);
  }
  if (updates.sdk_session_id !== undefined) {
    fields.push('sdk_session_id = ?');
    values.push(updates.sdk_session_id);
  }
  if (updates.agent_id !== undefined) {
    fields.push('agent_id = ?');
    values.push(updates.agent_id);
  }
  if (updates.kind !== undefined) {
    fields.push('kind = ?');
    values.push(updates.kind);
  }
  if (updates.agent_ids !== undefined) {
    fields.push('agent_ids = ?');
    values.push(updates.agent_ids);
  }
  if (updates.orchestration !== undefined) {
    fields.push('orchestration = ?');
    values.push(updates.orchestration);
  }
  if (updates.cwd !== undefined) {
    fields.push('cwd = ?');
    values.push(updates.cwd);
  }
  // A62：与 cwd 同构 —— 传 null 是「清空档位回到 CLI 默认」，
  // 不能和 undefined（这一项不更新）混为一个语义。
  if (updates.reasoning_effort !== undefined) {
    fields.push('reasoning_effort = ?');
    values.push(updates.reasoning_effort);
  }
  if (updates.scenario_id !== undefined) {
    fields.push('scenario_id = ?');
    values.push(updates.scenario_id);
  }
  if (updates.system_prompt !== undefined) {
    fields.push('system_prompt = ?');
    values.push(updates.system_prompt);
  }
  // A123：与 reasoning_effort 同构 —— null = 清空（回到「没选过」），
  // undefined = 这一项不动。合法性由路由层校验，这里不认值只认列。
  if (updates.permission_mode !== undefined) {
    fields.push('permission_mode = ?');
    values.push(updates.permission_mode);
  }
  // 线程创建档位：与 permission_mode 同构，null = 清空（下次续接一律新建）。
  if (updates.sdk_thread_permission !== undefined) {
    fields.push('sdk_thread_permission = ?');
    values.push(updates.sdk_thread_permission);
  }
  if (updates.sdk_account_id !== undefined) {
    fields.push('sdk_account_id = ?');
    values.push(updates.sdk_account_id);
  }
  // A226：交接摘要。与上面两列同构 —— null = 消费完毕（清空），undefined = 不动。
  if (updates.handoff_context !== undefined) {
    fields.push('handoff_context = ?');
    values.push(updates.handoff_context);
  }
  if (updates.pinned !== undefined) {
    fields.push('pinned = ?');
    values.push(updates.pinned ? 1 : 0);
  }
  // A98：换工作目录时项目跟着换。传 null = 解除项目绑定（cwd 被清空）。
  if (updates.project_id !== undefined) {
    fields.push('project_id = ?');
    values.push(updates.project_id);
  }
  // C4 期一：两项群聊偏好。null = 清回「没设过」（隔离回到自动档，
  // 自动汇合回到新默认 false），undefined = 这一项不动。合法性由路由层校验。
  if (updates.group_worktree !== undefined) {
    fields.push('group_worktree = ?');
    values.push(updates.group_worktree);
  }
  if (updates.auto_merge !== undefined) {
    fields.push('auto_merge = ?');
    values.push(updates.auto_merge);
  }
  // R-13：`.env*` 注入授权。undefined = 不动；0/1 明确设置（合法性由路由层校验）。
  if (updates.group_env_hydrate !== undefined) {
    fields.push('group_env_hydrate = ?');
    values.push(updates.group_env_hydrate);
  }
  // 群头像两列：与上面同构 —— null / 空串 = 清回默认，undefined = 这一项不动。
  // 值合法性（只收短 id / /api/avatars/ 下的 URL）由路由层校验。
  if (updates.group_avatar !== undefined) {
    fields.push('group_avatar = ?');
    values.push(updates.group_avatar);
  }
  if (updates.group_avatar_image !== undefined) {
    fields.push('group_avatar_image = ?');
    values.push(updates.group_avatar_image);
  }
  // B4：额外工作目录。null = 清空（没有额外根），undefined = 这一项不动。
  // 「绝对路径 / 上限 / 去重」由路由层的 normalizeAdditionalDirectories 判，
  // 这里只负责把 JSON 串写进列 —— 判据不许有两份。
  if (updates.extra_dirs !== undefined) {
    fields.push('extra_dirs = ?');
    values.push(updates.extra_dirs);
  }
  if (updates.worktree_enabled !== undefined) {
    fields.push('worktree_enabled = ?');
    values.push(updates.worktree_enabled);
  }
  if (updates.worktree_dir !== undefined) {
    fields.push('worktree_dir = ?');
    values.push(updates.worktree_dir);
  }
  if (updates.worktree_branch !== undefined) {
    fields.push('worktree_branch = ?');
    values.push(updates.worktree_branch);
  }
  if (updates.worktree_base_sha !== undefined) {
    fields.push('worktree_base_sha = ?');
    values.push(updates.worktree_base_sha);
  }
  if (updates.worktree_status !== undefined) {
    fields.push('worktree_status = ?');
    values.push(updates.worktree_status);
  }

  if (fields.length === 0) return false;

  fields.push('updated_at = ?');
  values.push(new Date().toISOString());
  values.push(id);

  const stmt = db.prepare(`UPDATE sessions SET ${fields.join(', ')} WHERE id = ?`);
  const result = stmt.run(...values.map(bind));
  return toNumber(result.changes) > 0;
}

/**
 * A212：作废一个 Agent 全部会话的 CLI 续接令牌（`sdk_session_id` 置 null）。
 *
 * WorkBuddy 换数据根后，旧根时代发出的令牌指向旧根下的 CLI 会话 —— 在新根
 * 里读不到转录、后端也没登记，续接只会得到 `No conversation found`。这里
 * 一次性作废整批，代价是这些会话下轮起从全新 CLI 会话开始（聊天记录不动）。
 *
 * 只按 `agent_id` 精确匹配：群聊成员的令牌不落在 sessions 行上，workbuddy
 * 当前也没有群聊编排场景，故意不引入 `agent_ids LIKE` 模糊匹配去扩大打击面。
 */
export function invalidateAgentResumeTokens(agentId: string): number {
  const stmt = db.prepare(
    'UPDATE sessions SET sdk_session_id = NULL WHERE agent_id = ? AND sdk_session_id IS NOT NULL'
  );
  const result = stmt.run(bind(agentId));
  return toNumber(result.changes);
}

// 删除会话
//
// B1：删除前把会话行与它的全部消息序列化进回收站 —— 这个动作在界面上和
// 「收起面板」太像，误点代价却是永久丢数据。快照对读路径零侵入（见 trash.ts）。
//
// V30-DATA-3：级联删除的不止 messages/runs —— 外键 ON DELETE CASCADE 还会把
// 群聊任务 / 隔离槽位 / 编排成员·阶段·设置·台账·检查点 / 验证记录一起删掉。
// 快照必须把这些表全部收进去，否则「回收站 30 天可恢复」对群聊不成立。
//
// 带 `WithTrashId` 的版本给 HTTP 路由用：它要把刚写进去的回收站 id 回给前端，
// 前端才有东西可「撤销」。`deleteSession` 保持原签名（boolean），
// 既有调用点（App.tsx / 闸门 / 脚本）一行都不用改。
function collectSessionGraphSnapshot(session: Record<string, unknown>): Record<string, unknown> {
  const rowsOf = (table: string): unknown[] =>
    db.prepare(`SELECT * FROM ${table} WHERE session_id = ?`).all(bind(String(session.id))) as unknown[];
  return {
    session,
    messages: rowsOf('messages'),
    runs: rowsOf('runs'),
    verifications: rowsOf('verifications'),
    groupTasks: rowsOf('group_tasks'),
    groupWorkspaces: rowsOf('group_workspaces'),
    groupOrchestration: {
      members: rowsOf('group_orchestration_members'),
      stages: rowsOf('group_orchestration_stages'),
      settings: rowsOf('group_orchestration_settings'),
      ledger: rowsOf('group_orchestration_ledger'),
      checkpoints: rowsOf('group_orchestration_checkpoints'),
    },
  };
}

export function deleteSessionWithTrashId(id: string): { deleted: boolean; trashId: string | null } {
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  if (!session) return { deleted: false, trashId: null };
  const snapshot = collectSessionGraphSnapshot(session);

  // V25-P2-7：快照写入与删除必须在同一事务里 —— 先 put 后 DELETE 中间失败会
  // 留下「会话还在、回收站也有一条」的重复快照；反过来删了却没快照就是丢数据。
  db.exec('BEGIN');
  let trashId: string;
  let result: { changes: number | bigint };
  try {
    trashId = trashStore.put(db, {
      kind: 'session',
      sessionId: id,
      label: String(session.title ?? id),
      payload: snapshot,
    });
    result = db.prepare('DELETE FROM sessions WHERE id = ?').run(bind(id));
    // runs 的 session_id 没有外键（历史遗留），不显式删就会留下孤儿台账 ——
    // 表现为「会话没了，但 /api/runs/active 里还挂着它的中断记录」。
    db.prepare('DELETE FROM runs WHERE session_id = ?').run(bind(id));
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 回滚失败也继续抛原始错误 */
    }
    throw e;
  }
  const changed = toNumber(result.changes) > 0;
  if (changed) notifyKbPersist({ type: 'session-deleted', sessionId: id });
  return { deleted: changed, trashId: changed ? trashId : null };
}

export function deleteSession(id: string): boolean {
  return deleteSessionWithTrashId(id).deleted;
}

/**
 * 清空一个会话的所有消息，**保留会话本身**（P7「删除聊天记录」）。
 *
 * 与 `deleteSession` 的区别是意图：退出群聊/删除会话走 deleteSession
 * （整条记录消失，列表里再也看不到）；删除聊天记录走这里 ——
 * 群还在、成员还在、绑定场景还在，只是消息从头开始。
 * 外键是 ON DELETE CASCADE，所以别用 deleteSession 的 SQL 顺手做这件事。
 */
export function deleteMessagesBySession(sessionId: string): number {
  // B1：同 deleteSession，先快照再删。label 用条数 —— 界面上一眼能看出
  // 「这条恢复项是 37 条消息」而不是一个悬空的时间戳。
  const rows = db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC').all(sessionId) as unknown[];
  let changed = 0;
  // V25-P2-7：快照与删除同事务 —— 不能出现「消息删了、回收站里没快照」或反之。
  db.exec('BEGIN');
  try {
    if (rows.length > 0) {
      const title = (db.prepare('SELECT title FROM sessions WHERE id = ?').get(sessionId) as { title?: string } | undefined)?.title;
      trashStore.put(db, {
        kind: 'messages',
        sessionId,
        label: `${title ?? sessionId} · ${rows.length} 条消息`,
        payload: { messages: rows },
      });
    }
    const stmt = db.prepare('DELETE FROM messages WHERE session_id = ?');
    const result = stmt.run(bind(sessionId));
    changed = toNumber(result.changes);
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 回滚失败也继续抛原始错误 */
    }
    throw e;
  }
  if (changed > 0) notifyKbPersist({ type: 'messages-deleted', sessionId });
  return changed;
}

// ============= 消息操作 =============

// 获取会话的所有消息
export function getMessagesBySession(sessionId: string): DbMessage[] {
  const stmt = db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC');
  return stmt.all(sessionId) as unknown as DbMessage[];
}

/** 消息分页默认每页条数 / 上限（前端一次只渲染一屏，往上滑再取更早的） */
export const MESSAGE_PAGE_DEFAULT_LIMIT = 50;
export const MESSAGE_PAGE_MAX_LIMIT = 200;

export interface MessagePage {
  /** 按时间正序（旧 → 新）的当前页消息 */
  messages: DbMessage[];
  /** 更早的方向还有没有消息 */
  hasMore: boolean;
  /** 下一页（更早）游标：本页最旧一条消息的 id；没有更多为 null */
  nextCursor: string | null;
}

/**
 * 会话消息分页（最新一页 / 以 `before` 为游标往前翻）。
 *
 * 游标是消息 id：先定位它的 (created_at, rowid)，再取严格更早的 limit+1 条。
 * 排序统一用 `created_at, rowid` —— 同一毫秒写入的多条消息靠 rowid 保持稳定
 * 全序，否则翻页边界会重复或漏条（`getLatestUserMessageId` 也是同口径）。
 * 返回按正序排列，前端可直接 prepend。
 */
export function getMessagesPage(
  sessionId: string,
  opts: { before?: string; limit?: number } = {}
): MessagePage {
  const rawLimit = Number(opts.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(Math.floor(rawLimit), MESSAGE_PAGE_MAX_LIMIT)
    : MESSAGE_PAGE_DEFAULT_LIMIT;

  let beforeRow: { created_at: string; rid: number } | undefined;
  if (opts.before) {
    beforeRow = db
      .prepare(
        'SELECT created_at, rowid AS rid FROM messages WHERE session_id = ? AND id = ?'
      )
      .get(bind(sessionId), bind(opts.before)) as { created_at: string; rid: number } | undefined;
    // 游标不存在（消息被删 / 传错会话）：退化为取最新一页，不报 500
  }

  const rows = (
    beforeRow
      ? db
          .prepare(
            `SELECT * FROM messages
             WHERE session_id = ?
               AND (created_at < ? OR (created_at = ? AND rowid < ?))
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?`
          )
          .all(bind(sessionId), bind(beforeRow.created_at), bind(beforeRow.created_at), bind(beforeRow.rid), bind(limit + 1))
      : db
          .prepare(
            `SELECT * FROM messages
             WHERE session_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?`
          )
          .all(bind(sessionId), bind(limit + 1))
  ) as unknown as DbMessage[];

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  page.reverse();
  return {
    messages: page,
    hasMore,
    nextCursor: hasMore && page.length > 0 ? page[0].id : null,
  };
}

/** 会话里最新一条消息（只取判定 dangling 需要的三列） */
export function getLatestMessage(
  sessionId: string
): { id: string; role: string; created_at: string } | undefined {
  return db
    .prepare(
      `SELECT id, role, created_at FROM messages
       WHERE session_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(bind(sessionId)) as { id: string; role: string; created_at: string } | undefined;
}

/**
 * 每个会话的消息条数（一次 GROUP BY 取完，避免会话列表对每个会话全量拉消息）。
 * 没有任何消息的会话不在返回的 map 里，调用方按 0 处理。
 */
export function getMessageCountsBySession(): Map<string, number> {
  const rows = db
    .prepare('SELECT session_id, COUNT(*) AS n FROM messages GROUP BY session_id')
    .all() as unknown as Array<{ session_id: string; n: number }>;
  const map = new Map<string, number>();
  for (const row of rows) map.set(row.session_id, toNumber(row.n));
  return map;
}

/**
 * 会话里最近一条用户消息的 id。
 *
 * 知识库工具的「每轮上限」用它当轮次键：用户每发一条消息，键就变一次，
 * 计数自然重置；同一条用户消息触发的多次工具调用共享同一个额度。
 * 不按「进程启动」或「时间窗口」算，是因为 CLI/SDK 进程可能跨轮复用。
 */
export function getLatestUserMessageId(sessionId: string): string | null {
  const row = db
    .prepare(
      `SELECT id FROM messages
       WHERE session_id = ? AND role = 'user'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(bind(sessionId)) as { id?: string } | undefined;
  return row?.id ?? null;
}

/**
 * 按 id 取单条消息（A99）。
 *
 * 文件核对要拿的是**落库的那份 blocks**，不是前端传来的块 —— 前端那份
 * 可能还在流式、也可能被本地补丁改过。核对结论必须基于持久化的记录，
 * 否则「核对」本身就成了另一个不可信的来源。
 */
export function getMessage(id: string): DbMessage | undefined {
  const stmt = db.prepare('SELECT * FROM messages WHERE id = ?');
  return stmt.get(bind(id)) as unknown as DbMessage | undefined;
}

// 输出侧脱敏（设计文档 §五）：模型把已存的 Key 原样吐回正文 / 工具输出时，
// 落库前统一替换成掩码 —— 会话库会被导出、备份、发给别人看，不能带明文密钥。
function redactMessageInput(message: DbMessageInput): DbMessageInput {
  return {
    ...message,
    content: redactKnownSecrets(message.content),
    ...(typeof message.blocks === 'string' ? { blocks: redactKnownSecrets(message.blocks) } : {}),
    ...(typeof message.tool_calls === 'string' ? { tool_calls: redactKnownSecrets(message.tool_calls) } : {}),
    ...(typeof message.quote === 'string' ? { quote: redactKnownSecrets(message.quote) } : {}),
    ...(typeof message.quotes === 'string' ? { quotes: redactKnownSecrets(message.quotes) } : {}),
    ...(typeof message.attachments === 'string' ? { attachments: redactKnownSecrets(message.attachments) } : {}),
  };
}

// 创建消息
export function createMessage(input: DbMessageInput): DbMessage {
  const message = redactMessageInput(input);
  const stmt = db.prepare(`
    INSERT INTO messages (id, session_id, role, kind, content, model, author_agent_id, created_at, tool_calls, images, duration_ms, cost, tokens, blocks, subagent_name, quote, quotes, attachments)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    bind(message.id),
    bind(message.session_id),
    bind(message.role),
    bind(message.kind ?? 'chat'),
    bind(message.content),
    bind(message.model),
    bind(message.author_agent_id),
    bind(message.created_at),
    bind(message.tool_calls),
    bind(message.images),
    bind(message.duration_ms),
    bind(message.cost),
    bind(message.tokens),
    bind(message.blocks),
    bind(message.subagent_name),
    bind(message.quote),
    bind(message.quotes),
    bind(message.attachments)
  );

  // 更新会话的 updated_at
  const updateStmt = db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?');
  updateStmt.run(bind(new Date().toISOString()), bind(message.session_id));

  // 知识库增量索引：只在提交成功后通知
  notifyKbPersist({
    type: 'messages-upserted',
    sessionId: message.session_id,
    messageIds: [message.id],
  });

  // 返回值对齐 DbMessage：三个可选列没传就是 NULL，不是 undefined
  return {
    ...message,
    kind: message.kind ?? 'chat',
    images: message.images ?? null,
    duration_ms: message.duration_ms ?? null,
    cost: message.cost ?? null,
    tokens: message.tokens ?? null,
    blocks: message.blocks ?? null,
    subagent_name: message.subagent_name ?? null,
    quote: message.quote ?? null,
    quotes: message.quotes ?? null,
    attachments: message.attachments ?? null,
  };
}

// 更新消息内容
export function updateMessage(
  id: string,
  updates: Partial<Pick<DbMessage, 'content' | 'tool_calls' | 'images' | 'blocks'>>
): boolean {
  const existing = getMessage(id);
  const fields: string[] = [];
  const values: Array<string | null> = [];
  // 落库前脱敏：正文 / 工具输出 / 块里出现的已存 Key 一律换成掩码
  const safe = {
    ...updates,
    ...(typeof updates.content === 'string' ? { content: redactKnownSecrets(updates.content) } : {}),
    ...(typeof updates.tool_calls === 'string' ? { tool_calls: redactKnownSecrets(updates.tool_calls) } : {}),
    ...(typeof updates.blocks === 'string' ? { blocks: redactKnownSecrets(updates.blocks) } : {}),
  };

  if (safe.content !== undefined) {
    fields.push('content = ?');
    values.push(safe.content);
  }
  if (safe.tool_calls !== undefined) {
    fields.push('tool_calls = ?');
    values.push(safe.tool_calls);
  }
  if (safe.images !== undefined) {
    fields.push('images = ?');
    values.push(safe.images);
  }
  if (safe.blocks !== undefined) {
    fields.push('blocks = ?');
    values.push(safe.blocks);
  }

  if (fields.length === 0) return false;

  values.push(id);

  const stmt = db.prepare(`UPDATE messages SET ${fields.join(', ')} WHERE id = ?`);
  const result = stmt.run(...values.map(bind));
  const changed = toNumber(result.changes) > 0;
  // 图片/工具字段不影响正文索引；只有 content / blocks 变了才重建切片
  const affectsIndex = updates.content !== undefined || updates.blocks !== undefined;
  if (changed && affectsIndex && existing) {
    notifyKbPersist({ type: 'message-updated', sessionId: existing.session_id });
  }
  return changed;
}

// 删除消息
export function deleteMessage(id: string): boolean {
  const existing = getMessage(id);
  const stmt = db.prepare('DELETE FROM messages WHERE id = ?');
  const result = stmt.run(bind(id));
  const changed = toNumber(result.changes) > 0;
  if (changed && existing) {
    notifyKbPersist({ type: 'message-deleted', sessionId: existing.session_id });
  }
  return changed;
}

// 批量创建消息（用于保存对话）
export function createMessages(messages: DbMessageInput[]): void {
  const stmt = db.prepare(`
    INSERT INTO messages (id, session_id, role, kind, content, model, author_agent_id, created_at, tool_calls, images, duration_ms, cost, tokens, blocks, subagent_name, quote, quotes, attachments)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec('BEGIN');
  try {
    for (const rawMsg of messages) {
      const msg = redactMessageInput(rawMsg);
      stmt.run(
        bind(msg.id),
        bind(msg.session_id),
        bind(msg.role),
        bind(msg.kind ?? 'chat'),
        bind(msg.content),
        bind(msg.model),
        bind(msg.author_agent_id),
        bind(msg.created_at),
        bind(msg.tool_calls),
        bind(msg.images),
        bind(msg.duration_ms),
        bind(msg.cost),
        bind(msg.tokens),
        bind(msg.blocks),
        bind(msg.subagent_name),
        bind(msg.quote),
        bind(msg.quotes),
        bind(msg.attachments)
      );
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  // 提交成功后按会话增量索引（批写通常是分支/导入，可能跨多个会话）
  const bySession = new Map<string, string[]>();
  for (const msg of messages) {
    const ids = bySession.get(msg.session_id) ?? [];
    ids.push(msg.id);
    bySession.set(msg.session_id, ids);
  }
  for (const [sessionId, messageIds] of bySession) {
    notifyKbPersist({ type: 'messages-upserted', sessionId, messageIds });
  }
}

// 清空所有数据
//
// B1：以前只删 messages + sessions —— 靠外键 CASCADE 覆盖了 verifications，
// 但 **runs 的 session_id 没有外键**，于是清空后 /api/runs/active 依然能翻出
// 上一批会话的中断台账（「明明清空了，它还说我有个后台任务在跑」）。
// 这里显式补齐。回收站（trash）刻意**不清**：用户点「清空」是要清聊天数据，
// 不是要连后悔药一起扔掉 —— 30 天后自然过期。
export function clearAllData(): void {
  db.exec('DELETE FROM runs');
  db.exec('DELETE FROM messages');
  db.exec('DELETE FROM sessions');
  notifyKbPersist({ type: 'all-cleared' });
}

// ============= 回收站（B1）=============

/** 列出未过期的回收站条目，供「最近删除」界面展示。 */
export function listTrash(): trashStore.TrashRow[] {
  return trashStore.list(db);
}

/** 历史上被隔离的损坏库（B1）。启动时隔离过的目录能在这里查到。 */
export function corruptArchives() {
  return listCorruptArchives(dataDir);
}

export type TrashRestoreResult = 'ok' | 'ok-degraded' | 'not-found' | 'expired' | 'conflict';

/**
 * 从回收站恢复一条记录。
 *
 * 返回：
 *   · `ok` = 完整恢复；
 *   · `ok-degraded` = 数据已恢复，但快照由旧版本创建（缺少群聊编排图字段），
 *     编排配置/台账/隔离槽位无法恢复 —— 调用方必须如实提示，不能当完整成功；
 *   · `expired` = 已过保留期。**不能恢复成功**——列表里已经看不到它了，若还让
 *     恢复成功，用户会拿到「已恢复」却哪里都找不到，比直接说「已过期」更糟。
 *   · `conflict` = 同 id 的行已经存在（用户删了又重建了同名会话，或快照里的
 *     子行 id 被别的会话占用）。**不覆盖**：宁可让用户看到「恢复失败」，也不能
 *     静默冲掉新数据。
 */
export function restoreTrashItem(trashId: string): TrashRestoreResult {
  const row = trashStore.get(db, trashId);
  if (!row) return 'not-found';
  if (trashStore.isExpired(row)) return 'expired';

  let payload: {
    session?: Record<string, unknown>;
    messages?: Array<Record<string, unknown>>;
    runs?: Array<Record<string, unknown>>;
    verifications?: Array<Record<string, unknown>>;
    groupTasks?: Array<Record<string, unknown>>;
    groupWorkspaces?: Array<Record<string, unknown>>;
    groupOrchestration?: {
      members?: Array<Record<string, unknown>>;
      stages?: Array<Record<string, unknown>>;
      settings?: Array<Record<string, unknown>>;
      ledger?: Array<Record<string, unknown>>;
      checkpoints?: Array<Record<string, unknown>>;
    };
  };
  try {
    payload = JSON.parse(row.payload);
  } catch {
    return 'not-found';
  }

  const insertRow = (table: string, values: Record<string, unknown>): void => {
    const cols = Object.keys(values);
    const stmt = db.prepare(
      `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
    );
    stmt.run(...cols.map(c => bind(values[c])));
  };
  const idExists = (table: string, id: unknown): boolean =>
    !!db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(bind(String(id)));

  // 旧快照（1.0.30 之前）只有 session/messages/runs。群聊会话丢了编排图，
  // 恢复出来是个「空壳群」——必须降级提示，不能让用户以为完整恢复。
  const orch = payload.groupOrchestration;
  const hasGraphSnapshot = payload.groupTasks !== undefined && orch !== undefined;
  const agentIdsRaw = payload.session?.agent_ids;
  let agentIdsCount = 0;
  try {
    const parsed = typeof agentIdsRaw === 'string' ? JSON.parse(agentIdsRaw) : agentIdsRaw;
    if (Array.isArray(parsed)) agentIdsCount = parsed.length;
  } catch {
    /* 坏值按非群聊处理 */
  }
  const isGroupSession =
    payload.session?.kind === 'group' ||
    Boolean(payload.session?.orchestration) ||
    agentIdsCount > 1;
  const degraded = !!payload.session && !hasGraphSnapshot && isGroupSession;

  try {
    db.exec('BEGIN');
    if (payload.session) {
      if (idExists('sessions', payload.session.id)) {
        db.exec('ROLLBACK');
        return 'conflict';
      }
      // 子表主键冲突同样拒绝（不静默覆盖别的会话的行）——先全部查完再插
      const childTables: Array<[string, Array<Record<string, unknown>>]> = [
        ['messages', payload.messages ?? []],
        ['runs', payload.runs ?? []],
        ['verifications', payload.verifications ?? []],
        ['group_tasks', payload.groupTasks ?? []],
        ['group_workspaces', payload.groupWorkspaces ?? []],
        ['group_orchestration_members', orch?.members ?? []],
        ['group_orchestration_stages', orch?.stages ?? []],
        ['group_orchestration_ledger', orch?.ledger ?? []],
        ['group_orchestration_checkpoints', orch?.checkpoints ?? []],
      ];
      for (const [table, rows] of childTables) {
        if (rows.some(r => r.id != null && idExists(table, r.id))) {
          db.exec('ROLLBACK');
          return 'conflict';
        }
      }
      // 恢复顺序满足外键：sessions → 直接子表 → group_tasks → group_workspaces
      // → 编排成员/阶段/设置/台账/检查点。
      insertRow('sessions', payload.session);
      for (const m of payload.messages ?? []) insertRow('messages', m);
      for (const r of payload.runs ?? []) insertRow('runs', r);
      for (const v of payload.verifications ?? []) insertRow('verifications', v);
      for (const t of payload.groupTasks ?? []) insertRow('group_tasks', t);
      for (const w of payload.groupWorkspaces ?? []) {
        const restored = { ...w };
        // 外键本意是 ON DELETE SET NULL：引用的任务/工作区在恢复时已不存在就置空，
        // 否则 INSERT 会被外键拒绝，整个恢复失败。
        if (restored.task_id != null && !idExists('group_tasks', restored.task_id)) restored.task_id = null;
        if (restored.workspace_id != null && !idExists('workspaces', restored.workspace_id)) restored.workspace_id = null;
        insertRow('group_workspaces', restored);
      }
      for (const m of orch?.members ?? []) insertRow('group_orchestration_members', m);
      for (const s of orch?.stages ?? []) insertRow('group_orchestration_stages', s);
      for (const s of orch?.settings ?? []) insertRow('group_orchestration_settings', s);
      for (const l of orch?.ledger ?? []) insertRow('group_orchestration_ledger', l);
      for (const c of orch?.checkpoints ?? []) insertRow('group_orchestration_checkpoints', c);
    } else {
      for (const m of payload.messages ?? []) insertRow('messages', m);
    }
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 回滚失败也继续抛原始错误 */
    }
    console.error('[DB] 回收站恢复失败:', (e as Error).message);
    return 'not-found';
  }

  trashStore.drop(db, trashId);
  // 恢复的消息要重新进知识库索引（删的时候 indexer 已经把它们摘掉了）
  if (payload.session) {
    notifyKbPersist({
      type: 'messages-upserted',
      sessionId: String(payload.session.id),
      messageIds: (payload.messages ?? []).map(m => String(m.id)),
    });
  } else if (payload.messages?.length) {
    notifyKbPersist({
      type: 'messages-upserted',
      sessionId: row.session_id,
      messageIds: payload.messages.map(m => String(m.id)),
    });
  }
  return degraded ? 'ok-degraded' : 'ok';
}

// ============= Run 台账（M01）=============

export type RunRowStatus = 'running' | 'finished' | 'failed' | 'stopped' | 'interrupted';

export interface DbRunRow {
  id: string;
  session_id: string | null;
  agent_id: string | null;
  status: RunRowStatus;
  started_at: string;
  finished_at: string | null;
}

/**
 * 回合开始落一行台账。幂等（同一 runId 重复落忽略）：重连/重试路径可能
 * 重放 run_start，台账只关心「这一轮存在过」。
 *
 * 调用方包 try/catch：台账失败绝不能影响聊天主链路 —— 它是记账，不是闸门。
 */
export function markRunStarted(runId: string, sessionId: string | null, agentId: string | null): void {
  db.prepare(`
    INSERT INTO runs (id, session_id, agent_id, status, started_at, finished_at)
    VALUES (?, ?, ?, 'running', ?, NULL)
    ON CONFLICT(id) DO NOTHING
  `).run(bind(runId), bind(sessionId), bind(agentId), bind(new Date().toISOString()));
}

/** 回合收尾更新台账。status 映射：ok→finished、error→failed、aborted→stopped */
export function markRunFinished(
  runId: string,
  status: Exclude<RunRowStatus, 'running' | 'interrupted'>
): void {
  db.prepare('UPDATE runs SET status = ?, finished_at = ? WHERE id = ?').run(
    bind(status),
    bind(new Date().toISOString()),
    bind(runId)
  );
}

/**
 * harness 启动清算：上一代进程没来得及收尾的 run 一律记 interrupted。
 *
 * 这是「进行中的回合记中断、不假装完成」的落库终点 —— 崩溃的回合永远
 * 不会有一条假装跑完的助手消息（消息本就只在收尾时写），这里再把台账
 * 补成诚实状态。返回清算条数（诊断/闸门用）。
 */
export function sweepInterruptedRuns(): number {
  const info = db
    .prepare("UPDATE runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'")
    .run(bind(new Date().toISOString()));
  return Number(info.changes ?? 0);
}

export function listRuns(limit = 50): DbRunRow[] {
  return db
    .prepare('SELECT * FROM runs ORDER BY started_at DESC, rowid DESC LIMIT ?')
    .all(bind(limit)) as unknown as DbRunRow[];
}

// ============= 验证结果（A97）=============

export interface DbVerification {
  id: string;
  session_id: string;
  /** 挂在哪条回答下面；NULL = 会话级验证 */
  message_id: string | null;
  command_id: string;
  command: string;
  kind: string;
  label: string | null;
  /** pass | fail | timeout | error */
  status: string;
  exit_code: number | null;
  duration_ms: number | null;
  output: string | null;
  output_truncated: number;
  created_at: string;
}

/**
 * 写入一条验证结果。
 *
 * 同一 (session, message, command) 的旧结果会被**覆盖**而不是追加：
 * 用户改完代码重跑测试时，看到应该是「当前这次的结果」，而不是一串
 * 历史记录按时间排下来 —— 那样反而要自己判断哪条才是最新的。
 */
export function createVerification(v: DbVerification): DbVerification {
  db.prepare(
    'DELETE FROM verifications WHERE session_id = ? AND command_id = ? AND message_id IS ?'
  ).run(bind(v.session_id), bind(v.command_id), bind(v.message_id ?? null));

  db.prepare(`
    INSERT INTO verifications (
      id, session_id, message_id, command_id, command, kind, label,
      status, exit_code, duration_ms, output, output_truncated, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    bind(v.id),
    bind(v.session_id),
    bind(v.message_id ?? null),
    bind(v.command_id),
    bind(v.command),
    bind(v.kind),
    bind(v.label),
    bind(v.status),
    bind(v.exit_code),
    bind(v.duration_ms),
    bind(v.output),
    bind(v.output_truncated),
    bind(v.created_at)
  );

  return v;
}

/** 一个会话下的全部验证结果（按时间升序，前端自行按消息分组） */
export function getVerificationsBySession(sessionId: string): DbVerification[] {
  return db
    .prepare('SELECT * FROM verifications WHERE session_id = ? ORDER BY created_at ASC')
    .all(bind(sessionId)) as unknown as DbVerification[];
}

/** 删掉某条消息的验证结果（消息被删/重生成时用） */
export function deleteVerificationsByMessage(messageId: string): void {
  db.prepare('DELETE FROM verifications WHERE message_id = ?').run(bind(messageId));
}

// ============= 过程能力档（P2） =============

export interface StoredCapabilityProfile extends CapabilityProfile {
  /** run_end 一定给；这里显式收窄，消费方不必再判 undefined */
  observed: EventCapability[];
  updatedAt: number;
}

/**
 * 记下一次 run 的观测结果（按三元组覆盖）。
 *
 * 没有 `observed` 的档不写：那说明调用方在 run_start 阶段就调了，
 * 写进去等于把"声明"记成"事实"——正是这张表要防的事。
 */
export function saveCapabilityProfile(profile: CapabilityProfile): void {
  if (!profile.observed) return;
  const key = capabilityKeyString(profile.key);
  db.prepare(`
    INSERT INTO agent_capabilities (cap_key, engine, model, gateway, declared, observed, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(cap_key) DO UPDATE SET
      declared = excluded.declared,
      observed = excluded.observed,
      updated_at = excluded.updated_at
  `).run(
    bind(key),
    bind(profile.key.engine),
    bind(profile.key.model ?? null),
    bind(profile.key.gateway),
    bind(profile.declared ? JSON.stringify(profile.declared) : null),
    bind(JSON.stringify(profile.observed)),
    Date.now()
  );
}

/** 一个引擎最近一次被观测到的档（按 updatedAt 取最新） */
export function latestCapabilityProfileFor(engine: string): StoredCapabilityProfile | undefined {
  const row = db
    .prepare('SELECT * FROM agent_capabilities WHERE engine = ? ORDER BY updated_at DESC LIMIT 1')
    .get(bind(engine)) as Record<string, unknown> | undefined;
  return row ? parseCapabilityRow(row) : undefined;
}

function parseCapabilityRow(row: Record<string, unknown>): StoredCapabilityProfile {
  const parseList = (v: unknown): EventCapability[] | undefined => {
    if (typeof v !== 'string' || !v) return undefined;
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? (parsed as EventCapability[]) : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    key: {
      engine: String(row.engine ?? ''),
      ...(row.model ? { model: String(row.model) } : {}),
      gateway: String(row.gateway ?? ''),
    },
    ...(parseList(row.declared) ? { declared: parseList(row.declared) } : {}),
    observed: parseList(row.observed) ?? [],
    updatedAt: Number(row.updated_at) || 0,
  };
}

// ============= 真实标定结果（P3） =============

/**
 * 记下一次真实标定（按三元组覆盖）。
 *
 * 空能力清单也要写：标定跑成功了、一条过程事件都没给，这是一个**结论**，
 * 和「没标定过」（表里没有这一行）必须能分开。所以这里没有 `if (!length) return`。
 */
export function saveCapabilityProbe(key: CapabilityKey, probe: CapabilityProbe): void {
  db.prepare(`
    INSERT INTO agent_capability_probes
      (cap_key, engine, model, gateway, capabilities, probed_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(cap_key) DO UPDATE SET
      capabilities = excluded.capabilities,
      probed_at = excluded.probed_at
  `).run(
    bind(capabilityKeyString(key)),
    bind(key.engine),
    bind(key.model ?? null),
    bind(key.gateway),
    bind(JSON.stringify(probe.capabilities)),
    probe.at
  );
}

/** 某个三元组最近一次标定结果；没有就是 undefined（= 从没标定过） */
export function loadCapabilityProbe(key: CapabilityKey): CapabilityProbe | undefined {
  const row = db
    .prepare('SELECT capabilities, probed_at FROM agent_capability_probes WHERE cap_key = ?')
    .get(bind(capabilityKeyString(key))) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  let capabilities: EventCapability[];
  try {
    const parsed = JSON.parse(String(row.capabilities ?? ''));
    if (!Array.isArray(parsed)) return undefined;
    capabilities = parsed as EventCapability[];
  } catch {
    return undefined;
  }
  return { capabilities, at: Number(row.probed_at) || 0 };
}

export default db;
