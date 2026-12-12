/**
 * 群自主编排的纯逻辑：模板与校验。
 *
 * 放在组件外面是为了能被闸门直接单测 —— 「缺成员」「退回目标指向后面的阶段」
 * 这类坏配置如果只靠界面按钮兜，用户存进去后二期接上真实引擎就会在运行时炸。
 * 前端校验与服务端 parseOrchestrationConfig 是**同一份契约的两处实现**，
 * 故意各自独立：前端只为即时提示，服务端才是唯一可信的关口。
 */
import type {
  GroupFailurePolicy,
  GroupMemberRole,
  GroupOrchestrationConfig,
  GroupOrchestrationSlot,
  GroupOrchestrationStage,
  GroupStageExecution,
} from './types';
import type { MessageKey } from './i18n';

export const ORCH_ROLES: GroupMemberRole[] = ['controller', 'executor', 'tester', 'reviewer', 'custom'];
export const ORCH_EXECUTIONS: GroupStageExecution[] = ['sequential', 'parallel', 'custom'];
export const ORCH_FAILURE_POLICIES: GroupFailurePolicy[] = ['manual', 'auto', 'off'];

export const ROLE_LABEL_KEY: Record<GroupMemberRole, MessageKey> = {
  controller: 'orch.roleController',
  executor: 'orch.roleExecutor',
  tester: 'orch.roleTester',
  reviewer: 'orch.roleReviewer',
  custom: 'orch.roleCustom',
};

export const ROLE_PROMPT_KEY: Record<GroupMemberRole, MessageKey> = {
  controller: 'orch.promptController',
  executor: 'orch.promptExecutor',
  tester: 'orch.promptTester',
  reviewer: 'orch.promptReviewer',
  custom: 'orch.promptCustom',
};

/** 生成槽位 id：带前缀，避免与阶段 id 撞形，调试时也看得出是哪一类。 */
let seq = 0;
export function newSlotId(): string {
  seq += 1;
  return `slot_${Date.now().toString(36)}_${seq}`;
}
export function newStageId(): string {
  seq += 1;
  return `stage_${Date.now().toString(36)}_${seq}`;
}

export function makeSlot(
  agentId: string,
  role: GroupMemberRole,
  prompt: string,
  model = ''
): GroupOrchestrationSlot {
  return { id: newSlotId(), agentId, role, model, rolePrompt: prompt };
}

export function makeStage(name: string, memberIds: string[]): GroupOrchestrationStage {
  return {
    id: newStageId(),
    name,
    execution: 'sequential',
    memberIds,
    onFailTarget: '',
    maxRetries: 2,
    failurePolicy: 'manual',
    checklist: '',
    // custom 才有意义；默认空数组 = 没有自定义顺序
    order: [],
  };
}

/**
 * 校验整张编排图。返回 human-readable 错误，null = 通过。
 * 判据与服务端逐条对齐：槽位引用、退回目标必须更早、主控最多一位。
 */
export function validateOrchestration(config: GroupOrchestrationConfig): string | null {
  if (config.members.length < 1) return '至少保留一个成员槽位';
  if (config.members.length > 32) return '成员槽位最多 32 个';
  if (config.stages.length < 1) return '至少保留一个阶段';
  if (config.stages.length > 32) return '阶段最多 32 个';

  const ids = new Set<string>();
  let controllers = 0;
  for (const m of config.members) {
    if (!m.id || ids.has(m.id)) return '成员槽位 id 重复';
    if (!m.agentId) return '有成员槽位没有选 Agent';
    if (m.role === 'controller') controllers += 1;
    if (!ORCH_ROLES.includes(m.role)) return `未知角色：${m.role}`;
    if (m.model.length > 128) return '模型名过长';
    if (m.rolePrompt.length > 500) return '职责说明最多 500 字';
    ids.add(m.id);
  }
  if (controllers > 1) return '主控最多只能有一位';

  const stageIds = new Set<string>();
  for (const s of config.stages) {
    if (!s.id || stageIds.has(s.id)) return '阶段 id 重复';
    if (!s.name.trim()) return '阶段名称不能为空';
    if (s.memberIds.length < 1) return `阶段「${s.name}」还没选参与成员`;
    for (const mid of s.memberIds) {
      if (!ids.has(mid)) return `阶段「${s.name}」引用了已删除的成员槽位`;
    }
    if (s.onFailTarget && !stageIds.has(s.onFailTarget)) {
      return `阶段「${s.name}」的退回目标必须是一个更早的阶段`;
    }
    if (!Number.isInteger(s.maxRetries) || s.maxRetries < 1 || s.maxRetries > 5) {
      return `阶段「${s.name}」的重试次数要在 1～5 之间`;
    }
    if ((s.checklist ?? '').length > 1000) return `阶段「${s.name}」的检查点补充最多 1000 字`;
    if (!ORCH_FAILURE_POLICIES.includes(s.failurePolicy)) return `阶段「${s.name}」的失败判定策略非法`;
    /**
     * M2 custom：前端先挡一次，别等 PUT 回来 400 才发现。
     * 判据与服务端逐条一致：必须是 memberIds 的一个排列（不重不漏）。
     */
    if (s.execution === 'custom') {
      const order = s.order ?? [];
      if (new Set(order).size !== order.length) return `阶段「${s.name}」的执行顺序里有重复成员`;
      if (order.length !== s.memberIds.length || order.some(id => !s.memberIds.includes(id))) {
        return `阶段「${s.name}」的执行顺序必须恰好包含所有参与成员`;
      }
    }
    stageIds.add(s.id);
  }
  return null;
}

export type TemplateId = 'rd' | 'review' | 'full';

/** 模板只用真实 Agent id；模型一律留空（跟随默认），不硬编码会过期的模型名。 */
export function buildTemplate(
  id: TemplateId,
  t: (key: MessageKey) => string
): GroupOrchestrationConfig {
  const p = (role: GroupMemberRole) => t(ROLE_PROMPT_KEY[role]);
  if (id === 'review') {
    const a = makeSlot('claude', 'executor', p('executor'));
    const b = makeSlot('claude', 'reviewer', p('reviewer'));
    const s1 = makeStage(t('orch.tplReviewStage1'), [a.id]);
    const s2 = makeStage(t('orch.tplReviewStage2'), [b.id]);
    s2.onFailTarget = s1.id;
    return { members: [a, b], stages: [s1, s2] };
  }
  if (id === 'full') {
    const c = makeSlot('claude', 'controller', p('controller'));
    const back = makeSlot('codex', 'executor', p('executor'));
    const front = makeSlot('opencode', 'executor', p('executor'));
    const test = makeSlot('claude', 'tester', p('tester'));
    const s1 = makeStage(t('orch.tplFullStage1'), [c.id]);
    const s2 = makeStage(t('orch.tplFullStage2'), [back.id, front.id]);
    s2.execution = 'parallel';
    const s3 = makeStage(t('orch.tplFullStage3'), [test.id]);
    s3.onFailTarget = s2.id;
    const s4 = makeStage(t('orch.tplFullStage4'), [c.id]);
    return { members: [c, back, front, test], stages: [s1, s2, s3, s4] };
  }
  const c = makeSlot('claude', 'controller', p('controller'));
  const e = makeSlot('codex', 'executor', p('executor'));
  const q = makeSlot('claude', 'tester', p('tester'));
  const s1 = makeStage(t('orch.tplRdStage1'), [c.id]);
  const s2 = makeStage(t('orch.tplRdStage2'), [e.id]);
  s2.execution = 'parallel';
  const s3 = makeStage(t('orch.tplRdStage3'), [q.id]);
  s3.onFailTarget = s2.id;
  return { members: [c, e, q], stages: [s1, s2, s3] };
}
