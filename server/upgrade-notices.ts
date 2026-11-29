/**
 * 升级失败站内信（2026-11-29 夜，用户拍板「升级失败后左下角站内信提醒」）。
 *
 * ## 为什么单独一份，不塞进 preferences.json / chat.db
 *
 * 它是**追加式事件清单**（一次失败一条、带时间与已读标记），不是用户设置，
 * 也不是会话消息。与 `dismissed-directories.json` / `user-profile.json` 同一
 * 套路：全局单例小清单，落 `dataDir/upgrade-notices.json`，不建表、不迁移。
 * 静默升级失败时用户可能在别的页面，提醒必须跨页面保留到被读过为止。
 *
 * ## 隐私
 *
 * 只写 agentId / 标题 / 脱敏原因 / 时间，**不写命令输出**（可能含本机路径
 * 与令牌）、不写对话内容。文件随 dataDir 不进版本库。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataDirPath } from './paths.js';

export interface UpgradeNotice {
  id: string;
  agentId: string;
  /** 面向用户的结论，如「OpenCode 升级失败」 */
  title: string;
  /** 脱敏原因（退出码 / 无源等），不含输出尾巴 */
  body: string;
  createdAt: string;
  read: boolean;
}

const MAX_NOTICES = 50;

function noticeFile(): string {
  return path.join(dataDirPath, 'upgrade-notices.json');
}

function isNotice(value: unknown): value is UpgradeNotice {
  if (!value || typeof value !== 'object') return false;
  const n = value as Record<string, unknown>;
  return (
    typeof n.id === 'string' &&
    typeof n.agentId === 'string' &&
    typeof n.title === 'string' &&
    typeof n.body === 'string' &&
    typeof n.createdAt === 'string' &&
    typeof n.read === 'boolean'
  );
}

export function loadUpgradeNotices(): UpgradeNotice[] {
  try {
    const file = noticeFile();
    if (!existsSync(file)) return [];
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter(isNotice) : [];
  } catch {
    return [];
  }
}

function save(notices: UpgradeNotice[]): void {
  const dir = dataDirPath;
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(noticeFile(), JSON.stringify(notices.slice(-MAX_NOTICES), null, 2), 'utf8');
}

/** 写一条失败提醒（同 agent 连续失败各留一条，不合并——时间与原因不同） */
export function pushUpgradeNotice(input: {
  agentId: string;
  title: string;
  body: string;
}): UpgradeNotice {
  const notice: UpgradeNotice = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    agentId: input.agentId,
    title: input.title,
    body: input.body,
    createdAt: new Date().toISOString(),
    read: false,
  };
  const next = [...loadUpgradeNotices(), notice].slice(-MAX_NOTICES);
  save(next);
  return notice;
}

/** id 为空 = 全部标记已读；返回是否真的改动（供路由决定 200/404） */
export function markUpgradeNoticeRead(id: string | null): boolean {
  const notices = loadUpgradeNotices();
  const targets = notices.filter(n => (id == null ? true : n.id === id) && !n.read);
  if (targets.length === 0) return false;
  const wanted = new Set(targets.map(n => n.id));
  save(notices.map(n => (wanted.has(n.id) ? { ...n, read: true } : n)));
  return true;
}

export function clearUpgradeNotices(): void {
  save([]);
}

export function unreadUpgradeNoticeCount(): number {
  return loadUpgradeNotices().filter(n => !n.read).length;
}
