/**
 * 端口选择——「一个 Agent 定义该用哪个 AgentPort」的唯一出口。
 *
 * 为什么收敛成一处：P2/P3/P4 在 routes/chat.ts 里按 kind/provider 铺了六条
 * 分支，P5 群聊/工作流也要走同一套端口。两处各写一份必然漂移（新增通道时
 * 只改一处、另一处静默落回旧路径）。这里只做**选择**，OpenContext 的组装
 * 留在各调用方——单聊与群聊的 cwd / 续接令牌 / 历史来源本来就不同，强行
 * 统一组装会把差异抹平。
 *
 * 返回 null = 这个 Agent 还没有 v2 端口，调用方落回旧路径。判据必须明确，
 * 不许「猜一个端口」——那会让用户选的模型被静默换成默认。
 */
import type { AgentDefinition } from '../agents/definitions.js';
import type { ScenarioTool } from '../../shared/scenarios.js';
import type { AgentPort } from './types.js';
import { AcpPort } from './ports/acp.js';
import { CodexAppServerPort } from './ports/codex-appserver.js';
import { WorkbuddySdkPort } from './ports/sdk.js';
import { CliPort } from './ports/cli.js';
import { HttpPort } from './ports/http.js';

export function createPort(
  def: AgentDefinition,
  allowTools?: ScenarioTool[]
): AgentPort | null {
  if (def.descriptor.kind === 'acp') {
    return new AcpPort(def, { allowTools });
  }
  if (def.sdk?.provider === 'codex') {
    return new CodexAppServerPort(def, { allowTools });
  }
  if (def.sdk?.provider === 'tencent') {
    return new WorkbuddySdkPort(def);
  }
  if (def.descriptor.kind === 'http' && def.http) {
    return new HttpPort(def);
  }
  // 2026-12-27：Claude 改回 CLI 通道后，bidi 控制协议已迁入 CliPort，
  // 与其它 CLI 条目共用同一个端口（不再走 ClaudeSdkPort）。
  if (def.descriptor.kind === 'cli' && def.cli) {
    return new CliPort(def);
  }
  return null;
}
