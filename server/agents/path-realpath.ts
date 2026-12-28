/**
 * R-09：路径的 realpath containment（符号链接 / Windows Junction 之后的真实位置）。
 *
 * 为什么独立成模块：`permission-gate.ts` 的词法归一化（`escapesCwd`）只看字符串，
 * 工作区内的 `link/secret.txt` 若是指向工作区外的符号链接，字符串完全看不出越界。
 * OPC 自有 `/api/fs` 与附件链路（`server/fs.ts`）早已用 realpath 判 containment，
 * 这里把同一口径补到「交给 Agent 的工具调用审批门禁」上。
 *
 * 边界（如实声明，不做假保障）：
 *   · 目标不存在时，逐级向上找最近已存在父目录做 realpath，再拼回剩余段；
 *   · Windows Junction / Symbolic Link 由 Node `realpathSync.native` 原生解析；
 *   · 解析失败保守判越界；
 *   · **TOCTOU 无法在应用层根除**：检查与实际打开文件之间仍存在竞态窗口，
 *     真正的兜底是操作系统级沙箱，不是本函数。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface RealContainment {
  /** 解析后的真实路径；解析失败为 null */
  resolved: string | null;
  /** 真实位置是否越出 cwd（解析失败时保守按越界处理） */
  escaped: boolean;
}

/** 把路径解析到真实文件系统位置；不存在则取最近已存在父目录 + 剩余段 */
export function resolveReal(raw: string, cwd?: string): string | null {
  try {
    const abs = path.isAbsolute(raw) ? raw : path.resolve(cwd ?? process.cwd(), raw);
    let cur = abs;
    const rest: string[] = [];
    let hops = 0;
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur || ++hops > 128) return null;
      rest.unshift(path.basename(cur));
      cur = parent;
    }
    const real = fs.realpathSync.native(cur);
    return rest.length ? path.join(real, ...rest) : real;
  } catch {
    return null;
  }
}

function isInside(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function realContainment(raw: string, cwd: string | undefined): RealContainment {
  if (!cwd) return { escaped: false, resolved: null };
  const base = resolveReal(cwd);
  const target = resolveReal(raw, cwd);
  if (!base || !target) return { escaped: true, resolved: target };
  return { escaped: !isInside(base, target), resolved: target };
}
