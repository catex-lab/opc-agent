/**
 * M2 custom：按用户给的顺序重排成员。
 *
 * 单独一个纯模块，只为可测：`pipeline.ts` 一 import 就会把 orchestrator、
 * agent 适配器一起拉起来，脱机闸门没法只测这一段排序。
 *
 * ## 容错方向：宁可顺序不完美，也不能少跑一个人
 *
 *   · order 为空 / 没给 → 原序返回
 *   · order 里有不存在的 id → 跳过（校验层已挡，这里是脏数据兜底）
 *   · order 没提到的成员 → 按原序补在后面
 *
 * 反过来（只跑 order 里列出的）会让一条脏数据静默吞掉整个成员的产出，
 * 而界面上只会显示「阶段通过」—— 这是最不该出现的静默失败。
 */
export function orderMembers<T extends { id: string }>(
  members: readonly T[],
  order: readonly string[] | undefined,
): T[] {
  if (!order || order.length === 0) return [...members];
  const byId = new Map(members.map(m => [m.id, m]));
  const out: T[] = [];
  for (const id of order) {
    const m = byId.get(id);
    if (!m) continue;
    out.push(m);
    byId.delete(id);
  }
  for (const m of members) {
    if (byId.has(m.id)) out.push(m);
  }
  return out;
}
