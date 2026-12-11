/**
 * 自定义子代理定义（B7）—— `--agents <json>` 的写入侧数据源。
 *
 * ## 为什么是全局单文件，不进 preferences.json / chat.db
 *
 * 与 `custom-agents.json` / `dismissed-directories.json` 同一套路：一份**全局
 * 小清单**，按 agentId 分组（qwen 的定义不能发给别的 CLI），不按会话/项目变。
 * 塞进 preferences.json 会让首帧注入的那份变大且职责混乱；建表要迁移。
 *
 * ## 写盘失败必须报给调用方
 *
 * 这里**刻意不像 dismissed-dirs 那样静默吞写入错误**：用户点了「保存子代理」，
 * 必须当场知道有没有存进去。返回成功但下次启动就没了，是最坏的那种假绿。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataDirPath } from './paths.js';
import {
  normalizeCustomSubagentDefs,
  type CustomSubagentDef,
} from '../shared/agent-subagents.js';

const STORE_NAME = 'subagent-defs.json';

function filePath(): string {
  return path.join(dataDirPath, STORE_NAME);
}

/** 磁盘形状：`{ [agentId]: CustomSubagentDef[] }`。坏条目整组丢弃，不让一份坏数据挡住别的 Agent。 */
type StoreShape = Record<string, CustomSubagentDef[]>;

function readFromDisk(): StoreShape {
  try {
    if (!existsSync(filePath())) return {};
    const parsed = JSON.parse(readFileSync(filePath(), 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: StoreShape = {};
    for (const [agentId, raw] of Object.entries(parsed as Record<string, unknown>)) {
      if (!/^[a-z0-9_-]{1,64}$/.test(agentId)) continue;
      const checked = normalizeCustomSubagentDefs(raw);
      if (checked.ok) out[agentId] = checked.value;
    }
    return out;
  } catch {
    // 文件损坏：当「没有自定义定义」，不让整个服务端起不来
    return {};
  }
}

let cached: StoreShape | null = null;

function current(): StoreShape {
  if (!cached) cached = readFromDisk();
  return cached;
}

/** 给某个 Agent 取定义。永远是新数组，调用方改动不会污染缓存。 */
export function listCustomSubagents(agentId: string): CustomSubagentDef[] {
  return (current()[agentId] ?? []).map(d => ({ ...d }));
}

/**
 * 整组替换某个 Agent 的定义。校验失败返回 error；写盘失败**抛错**，
 * 由路由转成 500 —— 不留下「界面说保存了、磁盘上没有」的假象。
 */
export function saveCustomSubagents(
  agentId: string,
  raw: unknown,
): { ok: true; value: CustomSubagentDef[] } | { ok: false; error: string } {
  if (!/^[a-z0-9_-]{1,64}$/.test(agentId)) return { ok: false, error: 'Agent id 不合法' };
  const checked = normalizeCustomSubagentDefs(raw);
  if (!checked.ok) return checked;

  const next: StoreShape = { ...current(), [agentId]: checked.value };
  mkdirSync(dataDirPath, { recursive: true });
  writeFileSync(filePath(), JSON.stringify(next, null, 2), 'utf-8');
  cached = next;
  return { ok: true, value: checked.value.map(d => ({ ...d })) };
}
