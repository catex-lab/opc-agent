/**
 * 扩展 API（从 chat.ts 原样迁出，行为零改动）。
 * 只读用户目录、只写自己的库；删除只删 OPC 副本，源文件不动。
 */

import type { Express } from "express";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionKind } from "../../extensions/store.js";
import {
  acceptSource as extAcceptSource,
  applyNormalized as extApplyNormalized,
  deleteItem as extDeleteItem,
  findItem as extFindItem,
  listItems as extListItems,
  listSources as extListSources,
  listTargets as extListTargets,
  revertNormalized as extRevertNormalized,
  stats as extStats,
  toggleEnabled as extToggleEnabled,
  toggleKindEnabled as extToggleKindEnabled,
  updateLocal as extUpdateLocal,
} from "../../extensions/store.js";
import { runImport as extRunImport, refreshItem as extRefreshItem, redactConfig, scanAllMcp } from "../../extensions/import.js";
import { applyHits as extApplyHits } from "../../extensions/normalize.js";
import { buildMcpConfig, safeAgentId } from "../../extensions/distribute.js";
import { applyDrift as extApplyDrift, scanDrift as extScanDrift } from "../../extensions/drift.js";
import {
  distributableTargetCount as extDistributableTargetCount,
  MATRIX_STATES as EXT_MATRIX_STATES,
  MODE_LABEL as EXT_MODE_LABEL,
  TARGETS as EXT_TARGETS,
} from "../../extensions/targets.js";
import { normalizeSkillBody } from "../../extensions/normalize.js";
import { scanSensitive } from "../../extensions/safety.js";

export function registerExtensionRoutes(app: Express): void {
// ── 扩展（A164）──────────────────────────────────────────────────────────
//
// 只读用户目录、只写自己的库。**删除只删 OPC 的副本，源文件一律不动。**
// kind 只认 skill / mcp，非法值一律 400 —— 不静默纠正（见 AGENTS.md §2 的四步法）。

function parseExtKind(raw: string): ExtensionKind | null {
  return raw === "skill" || raw === "mcp" ? raw : null;
}

app.get("/api/extensions", (_req, res) => {
  const items = extListItems().map(it => {
    const sources = extListSources(it.id);
    /* 「还有几个 Agent 真的能收到」：通道 × 本机实存目录 × 差集（不由自己持有）。
       0 ⇒ 开关置灰。口径见 server/extensions/targets.ts 的 distributableTargetCount。 */
    const targetCount = extDistributableTargetCount({
      kind: it.kind,
      presentAgentIds: sources.map(s => s.agentId),
    });
    return {
      ...it,
      sources,
      sourceCount: sources.length,
      targetCount,
      distributable: targetCount > 0,
    };
  });
  res.json({
    items,
    stats: extStats(),
    // 15 个 Agent 的完整清单（含没有技能目录的），前端按它渲染矩阵
    targets: EXT_TARGETS,
    modeLabel: EXT_MODE_LABEL,
    /* 六档状态的 label / rank / available / tone / hint。
       **排序键只在数据层定义一处**：前端按 rank 分组，不自己写状态顺序。 */
    matrixStates: EXT_MATRIX_STATES,
  });
});

/* 分发预览（P2）：告诉界面「这条会被送进哪些 Agent、以什么形态」。
   只读 —— 真正的配置文件在发消息时生成（见 distribute.ts）。

   ⚠️ 必须注册在 `/api/extensions/:kind/:name` **之前**：否则 Express 会把它
   当成 kind='distribute' / name='preview' 匹配走，parseExtKind 直接 400。 */
app.get("/api/extensions/distribute/preview", (req, res) => {
  const agentId = safeAgentId(req.query.agentId);
  if (!agentId) {
    res.status(400).json({ error: "缺少或非法 agentId" });
    return;
  }
  try {
    /* 预览会实际生成 `data/extensions/mcp-<agentId>.json` —— 调用方（qoder 启动）
       需要这个文件路径，而不仅仅是 servers 映射。写盘路径由 `safeAgentId` 约束
       只能落在 dataDir 内（原来的路径穿越缺陷已修）。 */
    const r = buildMcpConfig(agentId);
    res.json(r);
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "生成分发预览失败" });
  }
});

/* ══════════ A168 / P4：差异检测（本机源文件 vs OPC 库）══════════
 *
 * `GET` 只读扫描，`POST /apply` 逐条应用（走与全量导入同一套判定）。
 *
 * ⚠️ 两条都**必须注册在 `/api/extensions/:kind/:name` 之前**：否则 `drift`
 * 会被当成 `kind` 匹配走，`parseExtKind` 直接 400 —— 表现为「差异接口永远
 * 返回 400，看着像参数写错了」。（`distribute/preview` 踩过同一个坑。）
 */
app.get("/api/extensions/drift", (_req, res) => {
  try {
    res.json(extScanDrift());
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "扫描差异失败" });
  }
});

app.post("/api/extensions/drift/apply", (req, res) => {
  const raw = (req.body ?? {}).entries;
  if (!Array.isArray(raw) || raw.length === 0) {
    res.status(400).json({ error: "entries 必须是非空数组" });
    return;
  }
  if (raw.length > 200) {
    res.status(400).json({ error: "一次最多应用 200 条" });
    return;
  }
  const entries: Array<{ kind: "skill" | "mcp"; name: string }> = [];
  for (const e of raw as Array<Record<string, unknown>>) {
    const kind = parseExtKind(typeof e?.kind === "string" ? e.kind : "");
    if (!kind) {
      res.status(400).json({ error: `kind 只能是 skill 或 mcp：${String(e?.kind)}` });
      return;
    }
    const name = typeof e?.name === "string" ? e.name.trim() : "";
    if (!name) {
      res.status(400).json({ error: "name 不能为空" });
      return;
    }
    entries.push({ kind, name });
  }
  try {
    res.json(extApplyDrift(entries));
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "应用差异失败" });
  }
});

app.get("/api/extensions/:kind/:name", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  const item = extFindItem(kind, req.params.name);
  if (!item) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  res.json({
    item,
    sources: extListSources(item.id),
    targets: extListTargets(item.id),
    modeLabel: EXT_MODE_LABEL,
  });
});

app.put("/api/extensions/:kind/:name", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  const b = req.body ?? {};
  const patch: { body?: string; title?: string; description?: string; configJson?: string } = {};
  // 逐字段判存在：`undefined` = 不动，传空串 = 明确清空（与 updateSession 同一口径）
  if (typeof b.body === "string") {
    /* 正文（技能）过敏感扫描：命中则置空并带 blockedReason，与导入时的口径一致。
       PUT 编辑是用户主动写副本，但副本也不能存密钥 —— 否则本地数据库就是密钥库。
       接口响应里也必须把命中情况告诉用户，不然他会以为保存成功、实则内容被清了。 */
    const hits = scanSensitive(b.body);
    if (hits.length > 0) {
      patch.body = ""; // 置空，不存原文
      // 同时 title/description 如果也带敏感内容一并清（与 skillPayload blocked 口径对齐）
      if (typeof b.title === "string" && scanSensitive(b.title).length > 0) patch.title = "";
      if (typeof b.description === "string" && scanSensitive(b.description).length > 0) patch.description = "";
      const updated = extUpdateLocal(kind, req.params.name, patch);
      res.status(400).json({
        error: "正文命中敏感内容，已拒绝落库",
        hits,
        item: updated,
      });
      return;
    }
    patch.body = b.body;
  }
  if (typeof b.title === "string") patch.title = b.title;
  if (typeof b.description === "string") patch.description = b.description;
  if (typeof b.configJson === "string") {
    // MCP 配置必须是合法 JSON，否则存进去界面就打不开了
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(b.configJson);
    } catch {
      res.status(400).json({ error: "configJson 不是合法 JSON" });
      return;
    }
    /* MCP 配置走 redactConfig 深度脱敏：value 命中敏感规则换成 `***`（不是拒绝），
       与导入口径一致——MCP 结构需要保留才能用，只是密钥不能明文存库。 */
    const { config, hits } = redactConfig(parsed);
    patch.configJson = JSON.stringify(config, null, 2);
    if (hits.length > 0) {
      const updated = extUpdateLocal(kind, req.params.name, patch);
      res.json({ ok: true, item: updated, redacted: true, hits });
      return;
    }
  }
  if (Object.keys(patch).length === 0) {
    res.status(400).json({ error: "没有可更新的字段" });
    return;
  }
  const updated = extUpdateLocal(kind, req.params.name, patch);
  if (!updated) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  res.json({ ok: true, item: updated });
});

app.delete("/api/extensions/:kind/:name", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  if (!extDeleteItem(kind, req.params.name)) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  res.json({ ok: true, stats: extStats() });
});

/* ══════════ B：enabled 开关（单条 + 整批）══════════
 *
 * 关闭后：
 * - 技能：`skillsForAgent()` 遍历条目时会跳过 `!enabled` 的（注入层已实现）
 * - MCP：`buildMcpConfig()` 遍历条目时会跳过 `!enabled` 的（分发层已实现）
 * - 会话启动时 argv / systemPrompt 里不会出现这条，省 token、省运行开销
 *
 * 两个路由同时支持 `PATCH /.../enabled`（单条）和 `PATCH /.../kind-enabled`（整批），
 * 前者在详情页的单条开关触发，后者在列表页的 kind 级开关触发。 */
app.patch("/api/extensions/:kind/:name/enabled", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  const on = !!(req.body && req.body.enabled);
  const updated = extToggleEnabled(kind, req.params.name, on);
  if (!updated) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  res.json({ ok: true, item: updated });
});

app.patch("/api/extensions/:kind/kind-enabled", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  const on = !!(req.body && req.body.enabled);
  /* 只改有分发目标的条目；`skipped` 是无目标被跳过的数量，
     由前端翻译成「已跳过 N 条无可分发」——静默跳过等于假装改过了。 */
  const { changed, skipped } = extToggleKindEnabled(kind, on);
  res.json({ ok: true, kind, enabled: on, changed, skipped, stats: extStats() });
});

app.post("/api/extensions/import", (_req, res) => {
  try {
    res.json(extRunImport());
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "导入失败" });
  }
});

app.post("/api/extensions/:kind/:name/refresh", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  const r = extRefreshItem(kind, req.params.name);
  const item = extFindItem(kind, req.params.name);
  res.json({ ...r, item, targets: item ? extListTargets(item.id) : [] });
});

// 冲突三选一里的「用源的覆盖」
app.post("/api/extensions/:kind/:name/accept-source", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  /* 顺序：先**只读**确认源还在磁盘上 → 清 locally_modified → refreshItem。
     旧顺序是 accept → refresh：accept 先清标志，refresh 再换正文。但如果 refresh
     因「源没了」返回 missing，用户的本地编辑已经丢了。
     新顺序必须分三步：
     1. 先只查源文件在不在（读盘，不写库）；
     2. 源不在 → 409，保留本地编辑让用户自己决定；
     3. 源在 → 清 locally_modified → refreshItem 把正文换成源的样子。
     这样 importOne 就不会因 locally_modified=1 返回 conflict 了。 */
  const item = extFindItem(kind, req.params.name);
  if (!item) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  const sources = extListSources(item.id);
  if (sources.length === 0) {
    res.status(409).json({ ok: false, error: '没有来源记录' });
    return;
  }
  // 只读验证源还在（不碰库）
  let sourcePresent = false;
  try {
    if (kind === 'skill') {
      for (const s of sources) {
        const fp = path.join(s.path, 'SKILL.md');
        if (fs.existsSync(fp)) { sourcePresent = true; break; }
      }
    } else {
      // MCP：重扫一遍配置文件看这条名字还在不在
      const all = scanAllMcp();
      sourcePresent = all.some(m => m.name === req.params.name);
    }
  } catch { /* 异常算源不在，保守点 */ }
  if (!sourcePresent) {
    res.status(409).json({ ok: false, error: '源文件已不在磁盘上，无法接受源覆盖' });
    return;
  }
  if (!extAcceptSource(kind, req.params.name)) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  const r = extRefreshItem(kind, req.params.name);
  const updated = extFindItem(kind, req.params.name);
  res.json({ ok: true, ...r, item: updated });
});

/* ══════════ A166 / P1：归一化（预览 → 逐条确认 → 回滚）══════════
 *
 * 三步分开是刻意的：**归一化绝不自动应用**（PLAN-EXTENSIONS.md §8.3）。
 * 预览是纯函数，不碰库；应用要用户明确传 `accepted`；
 * 回滚靠 `body_original` 这一列。
 *
 * 只有技能有正文，MCP 是配置（归一化对它没有意义）—— 对 mcp 一律 400，
 * 不静默返回空 diff（那会让前端以为「这条不需要归一化」）。
 */
app.get("/api/extensions/:kind/:name/normalize", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  if (kind !== "skill") {
    res.status(400).json({ error: "只有技能正文可以归一化，MCP 是配置不是正文" });
    return;
  }
  const item = extFindItem(kind, req.params.name);
  if (!item) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  if (item.body == null) {
    res.status(409).json({
      error: "这条没有正文可归一化",
      reason: item.blocked ? "命中敏感内容，正文未落库" : "正文为空",
    });
    return;
  }
  const r = normalizeSkillBody(item.body, item.name);
  res.json({
    changed: r.changed,
    hits: r.hits,
    summary: r.summary,
    // 全文预览（前端可以直接铺 diff 视图）
    preview: r.text,
    // 已经归一化过的话告诉前端「能回滚」
    hasOriginal: item.bodyOriginal != null,
  });
});

app.post("/api/extensions/:kind/:name/normalize", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  if (kind !== "skill") {
    res.status(400).json({ error: "只有技能正文可以归一化，MCP 是配置不是正文" });
    return;
  }
  const item = extFindItem(kind, req.params.name);
  if (!item) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  if (item.body == null) {
    res.status(409).json({ error: "这条没有正文可归一化" });
    return;
  }
  const r = normalizeSkillBody(item.body, item.name);
  if (!r.changed) {
    res.status(409).json({ error: "没有可归一化的内容", summary: r.summary });
    return;
  }
  /* `accepted` 是 hit 的下标数组（「逐条确认」）；不传 = 全部接受。
     传了空数组是明确错误 —— 那等于「点了接受但一条都不选」，
     静默写回原文会让用户以为操作成功。 */
  const body = req.body ?? {};
  let selected: number[] | undefined;
  if (Array.isArray(body.accepted)) {
    const list: number[] = body.accepted
      .filter((n: unknown) => Number.isInteger(n))
      .map(Number);
    if (list.length === 0) {
      res.status(400).json({ error: "accepted 为空数组：没有选中任何一条" });
      return;
    }
    const bad = list.find((n: number) => n < 0 || n >= r.hits.length);
    if (bad !== undefined) {
      res.status(400).json({ error: `accepted 下标越界：${bad}（共 ${r.hits.length} 条）` });
      return;
    }
    /* 去重：`accepted: [0,0]` 只改 1 条，`applied` 也必须报 1。
       报数字比实际做的多是「撒谎」，用户会以为漏改了。 */
    selected = [...new Set(list)];
  }
  const nextBody = extApplyHits(item.body, r.hits, selected);
  const updated = extApplyNormalized(kind, req.params.name, nextBody);
  res.json({ ok: true, applied: selected ? selected.length : r.hits.length, item: updated });
});

app.post("/api/extensions/:kind/:name/revert-normalize", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  const item = extFindItem(kind, req.params.name);
  if (!item) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  if (item.bodyOriginal == null) {
    res.status(409).json({ error: "这条没有归一化记录，无可回滚" });
    return;
  }
  res.json({ ok: true, item: extRevertNormalized(kind, req.params.name) });
});
}
