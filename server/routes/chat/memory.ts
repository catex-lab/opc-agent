/**
 * 记忆 API（从 chat.ts 原样迁出，行为零改动）。
 * 只搬运路由与专属 helper；全局记忆/项目记忆的读写仍在 server/memory.ts。
 */

import type { Express } from "express";
import { getProjectByPath } from "../../db.js";
import {
  deleteSkill,
  listSkills,
  memoryStats,
  projectMemoryStats,
  projectScope,
  readCoreMemory,
  readSkill,
  readUserProfile,
  searchMemory,
  writeCoreMemory,
  writeSkill,
  writeUserProfile,
} from "../../memory.js";

export function registerMemoryRoutes(app: Express): void {
/**
 * 记忆总览：MEMORY / USER / skills 列表 + 预算统计。
 *
 * A98：带 `?cwd=` 时额外返回 `project` 段（该项目的记忆与统计）。
 * **顶层字段仍然只表示全局层** —— 这样既有的设置页一行都不用改，
 * 新增的项目层由前端按需读取。
 */
app.get("/api/memory", (req, res) => {
  try {
    const cwd = typeof req.query.cwd === "string" ? req.query.cwd : "";
    const project = projectScope(cwd);
    res.json({
      core: readCoreMemory(),
      user: readUserProfile(),
      skills: listSkills().map(s => ({ name: s.name, title: s.title, tokens: s.tokens })),
      stats: memoryStats(),
      project: project
        ? {
            cwd,
            key: project.key,
            name: getProjectByPath(cwd)?.name ?? cwd,
            core: readCoreMemory(cwd),
            skills: listSkills(cwd)
              .filter(s => s.scope === "project")
              .map(s => ({ name: s.name, title: s.title, tokens: s.tokens })),
            stats: projectMemoryStats(cwd),
          }
        : null,
    });
  } catch (error: any) {
    console.error("[Memory] read error:", error);
    res.status(500).json({ error: error?.message || "读取记忆失败" });
  }
});

/**
 * 保存 MEMORY / USER。
 *
 * 超预算**照样保存**、只在注入时截断：在保存时就砍内容，
 * 用户会在编辑框里静默丢掉刚写的后半段（Hermes 也是冻结快照语义）。
 *
 * A98：`scope: 'project'` + `cwd` 时写项目层。**默认仍是 global** ——
 * 老前端不传 scope 的行为必须一字不差，否则用户在设置页存一次全局记忆
 * 会莫名其妙写进某个项目里。
 * `user`（画像）不接受项目作用域：它描述「这个人」，不随仓库变。
 */
app.put("/api/memory", (req, res) => {
  try {
    const { core, user, cwd, scope } = req.body ?? {};
    const isProject = scope === "project";
    if (isProject && (typeof cwd !== "string" || !cwd.trim())) {
      res.status(400).json({ error: "scope=project 时必须提供 cwd" });
      return;
    }
    const out: Record<string, unknown> = {};
    if (typeof core === "string") out.core = writeCoreMemory(core, isProject ? cwd : null);
    if (typeof user === "string") out.user = writeUserProfile(user);
    res.json({
      ok: true,
      ...out,
      stats: memoryStats(),
      projectStats: isProject ? projectMemoryStats(cwd) : null,
    });
  } catch (error: any) {
    console.error("[Memory] write error:", error);
    res.status(500).json({ error: error?.message || "保存记忆失败" });
  }
});

/** 全文检索（FTS5）。查询词做语法转义，输入减号也不会炸。 */
app.post("/api/memory/search", (req, res) => {
  try {
    const { query, limit, cwd } = req.body ?? {};
    if (typeof query !== "string" || !query.trim()) {
      res.status(400).json({ error: "query 不能为空" });
      return;
    }
    // 带 cwd 时搜「全局 + 该项目」；不带只搜全局（见 searchMemory 的说明）
    const hits = searchMemory(query, Math.min(Number(limit) || 10, 50), typeof cwd === "string" ? cwd : null);
    res.json({ hits });
  } catch (error: any) {
    console.error("[Memory] search error:", error);
    res.status(500).json({ error: error?.message || "检索失败" });
  }
});

const skillCwd = (req: { query: Record<string, unknown>; body?: any }): string | null => {
  const fromQuery = typeof req.query.cwd === "string" ? req.query.cwd : "";
  const fromBody = typeof req.body?.cwd === "string" ? req.body.cwd : "";
  return fromQuery || fromBody || null;
};

app.get("/api/memory/skills/:name", (req, res) => {
  const skill = readSkill(req.params.name, skillCwd(req));
  if (!skill) {
    res.status(404).json({ error: "技能不存在" });
    return;
  }
  res.json(skill);
});

app.put("/api/memory/skills/:name", (req, res) => {
  const { body } = req.body ?? {};
  if (typeof body !== "string") {
    res.status(400).json({ error: "body 不能为空" });
    return;
  }
  const r = writeSkill(req.params.name, body, skillCwd(req));
  if ("error" in r) {
    res.status(400).json({ error: r.error });
    return;
  }
  res.json({ ok: true, name: r.name, stats: memoryStats() });
});

app.delete("/api/memory/skills/:name", (req, res) => {
  if (!deleteSkill(req.params.name, skillCwd(req))) {
    res.status(404).json({ error: "技能不存在" });
    return;
  }
  res.json({ ok: true, stats: memoryStats() });
});
}
