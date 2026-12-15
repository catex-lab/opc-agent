/**
 * 项目与任务 API（从 chat.ts 原样迁出，行为零改动）。
 */

import type { Express } from "express";
import * as db from "../../db.js";
import { projectMemoryStats } from "../../memory.js";
import { validateDirectory } from "../../workspaceDir.js";
import {
  createProjectTask,
  deleteProject,
  deleteProjectTask,
  getOrCreateProject,
  getProject,
  isProjectTaskStatus,
  listProjectTasks,
  listProjects,
  renameProject,
  updateProjectTask,
} from "../../db.js";

export function registerProjectRoutes(app: Express): void {
// ── 项目（A98）──────────────────────────────────────────────────────────
//
// 项目由「目录」唯一确定：path 存归一化后的路径，同一个目录永远只有一行。
// 前端不需要先建项目再用 —— POST 一个路径就会「取或建」。

app.get("/api/projects", (_req, res) => {
  try {
    const projects = listProjects();
    // 顺带带上每个项目的会话数，前端分组时不用再逐个项目查一遍
    const counts = new Map<string, number>();
    for (const s of db.getAllSessions()) {
      if (s.project_id) counts.set(s.project_id, (counts.get(s.project_id) ?? 0) + 1);
    }
    res.json({
      projects: projects.map(p => ({
        ...p,
        sessionCount: counts.get(p.id) ?? 0,
        memory: projectMemoryStats(p.path),
      })),
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "读取项目失败" });
  }
});

app.post("/api/projects", (req, res) => {
  const { cwd, name } = req.body ?? {};
  if (typeof cwd !== "string" || !cwd.trim()) {
    res.status(400).json({ error: "cwd 不能为空" });
    return;
  }
  // 与建会话时同一把尺子：不存在的目录不落库
  if (validateDirectory(cwd) === "not-found") {
    res.status(400).json({ error: `工作目录不存在：${cwd}` });
    return;
  }
  const project = getOrCreateProject(cwd, typeof name === "string" ? name : undefined);
  if (!project) {
    res.status(400).json({ error: "无法从该路径推导项目" });
    return;
  }
  res.json({ project });
});

app.patch("/api/projects/:id", (req, res) => {
  const { name } = req.body ?? {};
  if (typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name 不能为空" });
    return;
  }
  if (!renameProject(req.params.id, name)) {
    res.status(404).json({ error: "项目不存在" });
    return;
  }
  res.json({ ok: true, project: getProject(req.params.id) });
});

app.delete("/api/projects/:id", (req, res) => {
  // 只删项目行并解绑会话，**不删记忆文件** —— 那是用户的真实内容。
  // 项目任务会被外键级联删掉（PRAGMA foreign_keys 已开）：任务是「这个项目
  // 还要做什么」，项目没了它就没有归属，留着只会变成查不到的孤儿行。
  if (!deleteProject(req.params.id)) {
    res.status(404).json({ error: "项目不存在" });
    return;
  }
  res.json({ ok: true });
});

// ── 项目任务（A119）──────────────────────────────────────────────────────
//
// 挂在项目下而不是会话下：任务跨会话存在，绑会话会随会话删除一起消失。
// 状态三档 todo / doing / done，非法值一律 400 —— 见 updateProjectTask 的注释。

app.get("/api/projects/:id/tasks", (req, res) => {
  // 项目不存在时给 404 而不是空数组：空数组会让界面显示「还没有任务」，
  // 用户以为自己删光了，实际是深链指向了一个已删的项目。
  if (!getProject(req.params.id)) {
    res.status(404).json({ error: "项目不存在" });
    return;
  }
  res.json({ tasks: listProjectTasks(req.params.id) });
});

app.post("/api/projects/:id/tasks", (req, res) => {
  const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
  if (!title) {
    res.status(400).json({ error: "任务内容不能为空" });
    return;
  }
  if (!getProject(req.params.id)) {
    res.status(404).json({ error: "项目不存在" });
    return;
  }
  res.json({ task: createProjectTask(req.params.id, title) });
});

app.patch("/api/tasks/:taskId", (req, res) => {
  const { title, status } = req.body ?? {};
  if (status !== undefined && !isProjectTaskStatus(status)) {
    res.status(400).json({ error: `无效的任务状态：${String(status)}` });
    return;
  }
  // A229：指派 / 改派。**不校验** agentId 是否在名册里——名册是动态的，
  // 指给一个「还没装」的 Agent 是合法的排班动作，装好即生效。
  const assignee =
    req.body?.assigneeAgentId === null
      ? null // 明确传 null = 撤销指派
      : typeof req.body?.assigneeAgentId === "string" && req.body.assigneeAgentId.trim()
        ? req.body.assigneeAgentId.trim()
        : undefined; // 不传 = 不动
  const task = updateProjectTask(req.params.taskId, {
    title: typeof title === "string" ? title : undefined,
    status,
    assignee,
  });
  if (!task) {
    res.status(404).json({ error: "任务不存在" });
    return;
  }
  res.json({ task });
});

app.delete("/api/tasks/:taskId", (req, res) => {
  if (!deleteProjectTask(req.params.taskId)) {
    res.status(404).json({ error: "任务不存在" });
    return;
  }
  res.json({ ok: true });
});
}
