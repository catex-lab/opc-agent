/**
 * 轨迹动作词 → i18n 键（**唯一一份**）。
 *
 * 为什么单独成文件：改造前 `ProcessFlow` / `ProcessPanel` / `AgentTrace` 各抄了
 * 一份同样的映射表，新增一个动词就要改三处、漏一处就出现「摘要中文、明细英文」。
 * Phase 3 删掉那三个组件后，这里就是唯一入口。
 *
 * `shared/trace` 产出的动词是**中文常量**（门禁、导出 Markdown、Skill 沉淀也在用），
 * 所以界面层只做翻译，不改数据层：`data-tool-verb` 上写的仍是原值，判定不受语言影响。
 */

import type { MessageKey } from '../i18n';

export const VERB_KEY: Record<string, MessageKey> = {
  写入: 'chat.trace.verb.write',
  编辑: 'chat.trace.verb.edit',
  已读取: 'chat.trace.verb.readDone',
  删除: 'chat.trace.verb.delete',
  检查: 'chat.trace.verb.check',
  执行: 'chat.trace.verb.run',
  搜索: 'chat.trace.verb.search',
  获取: 'chat.trace.verb.fetch',
  查看: 'chat.trace.verb.view',
  使用技能: 'chat.trace.verb.skill',
  生成图像: 'chat.trace.verb.image',
  调用: 'chat.trace.verb.call',
  深度思考: 'chat.trace.verb.thinking',
};
