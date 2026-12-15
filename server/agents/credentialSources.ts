/**
 * CLI 凭据入口解析（纯函数，不发起任何网络/子进程调用）。
 *
 * 解决的问题：`checkAuth()` 原来把「环境变量」和「凭据文件」两段逻辑写死在一起，
 * 凭据文件永远相对 home 拼路径 —— 像 Qoder 这种「配置根可被环境变量覆盖」
 * （`QODER_CONFIG_DIR`，默认 `~/.qoder`）的 CLI 就永远找不到用户真实登录态，
 * 或者反过来在自定义根目录下误报未登录。
 *
 * 这里把「声明 → 解析成绝对路径/环境变量 → 判定命中」抽成一份可注入
 * env/home/isFile 的纯函数，闸门可以直接用夹具断言（不跑 `qodercli status`，
 * 受限沙箱里的 qodercli 会污染真实凭据）。
 *
 * 优先级：默认 env-first；声明了 `authFileFirst` 的条目（Qoder CN 官方口径：
 * `/login` 本地凭据优先于 PAT）改为 file-first。命中顺序只影响先报哪个来源。
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AgentDefinition } from './definitions.js';

/** 参与解析的定义字段（测试可只传这几项） */
export type CredentialDecl = Pick<
  AgentDefinition,
  'authEnvs' | 'authFiles' | 'authFileBaseEnv' | 'authFileBaseDir' | 'authFileFirst'
>;

export interface CredentialSourceOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** 文件存在性判定（默认 statSync().isFile()）；测试可注入避免碰真实磁盘 */
  isFile?: (absPath: string) => boolean;
}

export interface ResolvedEnvSource {
  kind: 'env';
  name: string;
  /** 环境变量非空即视为已配置 */
  set: boolean;
}

export interface ResolvedFileSource {
  kind: 'file';
  /** 定义表里声明的原始相对路径 */
  declared: string;
  /** 解析后的绝对路径（供 stat 用，不直接展示） */
  absPath: string;
  /** 展示给用户的路径：`~/...` 或 `$QODER_CONFIG_DIR/...` */
  label: string;
  exists: boolean;
}

export type ResolvedCredentialSource = ResolvedEnvSource | ResolvedFileSource;

export interface CliCredentialSources {
  /** 按判定优先级排好序的全部来源 */
  sources: ResolvedCredentialSource[];
  /** 第一个命中的来源；一个都没命中为 null */
  hit: ResolvedCredentialSource | null;
  ok: boolean;
  /** 是否声明了任何可检测入口（env 或 file） */
  declared: boolean;
}

function defaultIsFile(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * 把定义表里的 `authFiles` 相对路径解析成绝对路径 + 展示标签。
 *
 * 仅当条目同时声明了 `authFileBaseEnv` 与 `authFileBaseDir`、环境变量非空、
 * 且该路径位于 `authFileBaseDir` 之下时才走覆盖根目录；其余情况仍相对 home。
 */
export function resolveAuthFilePath(
  decl: Pick<AgentDefinition, 'authFileBaseEnv' | 'authFileBaseDir'>,
  rel: string,
  opts: Pick<CredentialSourceOptions, 'env' | 'home'> = {}
): { absPath: string; label: string; fromEnvBase: boolean } {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const baseEnv = decl.authFileBaseEnv;
  const baseDir = decl.authFileBaseDir?.replace(/\\/g, '/').replace(/\/+$/, '');
  if (baseEnv && baseDir) {
    const rawRoot = env[baseEnv];
    const normalizedRel = rel.replace(/\\/g, '/');
    const prefix = `${baseDir}/`;
    if (isNonEmpty(rawRoot) && normalizedRel.startsWith(prefix)) {
      const rest = normalizedRel.slice(prefix.length);
      return {
        absPath: path.resolve(rawRoot.trim(), rest),
        label: `$${baseEnv}/${rest}`,
        fromEnvBase: true,
      };
    }
  }
  return { absPath: path.join(home, rel), label: `~/${rel}`, fromEnvBase: false };
}

/** 解析一个 Agent 声明的全部凭据来源并判定命中 */
export function resolveCliCredentialSources(
  decl: CredentialDecl,
  opts: CredentialSourceOptions = {}
): CliCredentialSources {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const isFile = opts.isFile ?? defaultIsFile;

  const envSources: ResolvedEnvSource[] = (decl.authEnvs ?? []).map(name => ({
    kind: 'env',
    name,
    set: isNonEmpty(env[name]),
  }));

  const fileSources: ResolvedFileSource[] = (decl.authFiles ?? []).map(rel => {
    const resolved = resolveAuthFilePath(decl, rel, { env, home });
    return {
      kind: 'file',
      declared: rel,
      absPath: resolved.absPath,
      label: resolved.label,
      exists: isFile(resolved.absPath),
    };
  });

  const sources: ResolvedCredentialSource[] = decl.authFileFirst
    ? [...fileSources, ...envSources]
    : [...envSources, ...fileSources];

  const hit =
    sources.find(s => (s.kind === 'env' ? s.set : s.exists)) ?? null;

  return {
    sources,
    hit,
    ok: hit !== null,
    declared: sources.length > 0,
  };
}
