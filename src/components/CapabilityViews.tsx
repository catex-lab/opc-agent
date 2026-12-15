/**
 * 原生能力块的统一渲染入口（B1）。
 *
 * 为什么是一个文件 + 一个按 kind 分派的组件：
 * 15 条通道吐出的 plan / mode / commands / compaction / terminal / diff
 * 都是同一种「原生旁流」语义，共用 `capability` 事件与 `CapabilityBlock`。
 * 若每种能力各造一个块型、一个渲染分支，就是用户明令禁止的碎片化。
 *
 * 三类例外：
 *   · `contextUsage` —— 已并入气泡底部元信息行，这里返回 null（同一事实一个出口）
 *   · `subagent` / `checkpoint` —— 有自己的旁流轨迹组件，但仍保留小胶囊：
 *     C2/C3 闸门钉的是 `[data-capability-block]`，且胶囊本身也是可查的落库证据
 *
 * 纪律：不画假控件。计划项只展示状态不供勾选，命令表只展示不供点击 ——
 * 它们都不是宿主能执行的动作（见 DESIGN-SYSTEM §6）。
 */
import type { CapabilityBlock } from '../../shared/blocks';

const INLINE =
  'rounded-full px-3 py-1 text-caption';
const CARD = 'tc-card my-2 px-3 py-2';

function planeOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function statusOf(raw: unknown): { label: string; mark: string } {
  const v = String(raw ?? '').toLowerCase();
  if (v === 'completed' || v === 'complete' || v === 'done') return { label: '已完成', mark: '✓' };
  // Codex app-server 的 StepStatus 是驼峰 `inProgress`，lowercase 后是 inprogress
  if (v === 'in_progress' || v === 'in-progress' || v === 'inprogress' || v === 'running') {
    return { label: '进行中', mark: '›' };
  }
  if (v === 'cancelled' || v === 'canceled') return { label: '已取消', mark: '×' };
  return { label: '待办', mark: '·' };
}

function PlanCard({ data }: { data: Record<string, unknown> }) {
  // 同一个「计划」语义的三种原生形状都要接：
  //   · ACP：`entries: [{ content, status }]`
  //   · Codex `turn/plan/updated`：`steps: [{ step, status }]`（2026-12-15 前只读
  //     entries ⇒ Codex 的计划卡恒为空，只显示「（原生未给出条目）」）
  //   · Codex `item/completed`(plan)：单条 `text`
  const rawEntries = Array.isArray(data.entries)
    ? data.entries
    : Array.isArray(data.steps)
      ? data.steps
      : [];
  const entries = rawEntries.map(e => (typeof e === 'string' ? { content: e } : planeOf(e)));
  const plainText = typeof data.text === 'string' ? data.text : '';
  const explanation = typeof data.explanation === 'string' && data.explanation.trim()
    ? data.explanation.trim()
    : '';
  return (
    <div className={CARD} data-capability-view="plan">
      <div className="text-caption text-secondary mb-1">计划{entries.length ? ` · ${entries.length} 项` : ''}</div>
      {entries.length > 0 ? (
        <ul className="space-y-1">
          {entries.map((entry, i) => {
            const label = String(entry.content ?? entry.text ?? entry.title ?? entry.step ?? '');
            const s = statusOf(entry.status);
            return (
              <li key={i} className="text-body flex items-start gap-2" data-plan-status={s.label}>
                <span className="text-secondary shrink-0" aria-hidden="true">{s.mark}</span>
                <span>{label || s.label}</span>
                <span className="text-caption text-secondary shrink-0">{s.label}</span>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="text-body">{plainText || '（原生未给出条目）'}</div>
      )}
      {explanation && <div className="text-caption text-secondary mt-1">{explanation}</div>}
    </div>
  );
}

function ModeChip({ data }: { data: Record<string, unknown> }) {
  const mode = typeof data.mode === 'string' && data.mode ? data.mode : '未知模式';
  return (
    <div className="my-1 flex justify-center" data-capability-view="mode">
      <span
        className={INLINE}
        style={{
          backgroundColor: 'var(--td-bg-color-secondarycontainer)',
          color: 'var(--td-text-color-secondary)',
        }}
      >
        模式 · {mode}
      </span>
    </div>
  );
}

function SlashPalette({ data }: { data: Record<string, unknown> }) {
  const commands = Array.isArray(data.commands) ? data.commands.map(planeOf) : [];
  // 空命令表不画卡片（调用方已先判空，这里兜底保持组件自洽）
  if (commands.length === 0) return null;
  return (
    <div className={CARD} data-capability-view="commands">
      <div className="text-caption text-secondary mb-1">可用命令 · {commands.length}</div>
      {commands.map((cmd, i) => {
        const name = String(cmd.name ?? '');
        const desc = String(cmd.description ?? '');
        return (
          <div key={i} className="text-body" data-slash-command={name}>
            <span className="text-secondary">{name}</span>
            {desc ? <span> — {desc}</span> : null}
          </div>
        );
      })}
    </div>
  );
}

function CompactionNote({ data }: { data: Record<string, unknown> }) {
  // trigger 是 ACP compaction_update 的原生字段；没有就只说事实，不猜触发原因。
  const trigger = typeof data.trigger === 'string' ? data.trigger : '';
  const text = trigger === 'threshold'
    ? '上下文达到上限，已自动压缩'
    : trigger === 'manual'
      ? '上下文已手动压缩'
      : '上下文已压缩';
  return (
    <div className="my-2 flex justify-center" data-capability-view="compaction">
      <span
        className={INLINE}
        style={{
          backgroundColor: 'var(--td-bg-color-secondarycontainer)',
          color: 'var(--td-text-color-secondary)',
        }}
      >
        {text}
      </span>
    </div>
  );
}

function TerminalPane({ block }: { block: CapabilityBlock }) {
  const d = block.data;
  const command = typeof d.command === 'string' ? d.command : '';
  const output = typeof d.output === 'string' ? d.output : '';
  const exitCode = typeof d.exitCode === 'number' ? d.exitCode : null;
  const running = block.state === 'streaming' || block.state === undefined;
  const interrupted = block.state === 'interrupted' || block.state === 'cancelled';
  const status = running
    ? '运行中'
    : exitCode !== null
      ? `退出码 ${exitCode}`
      : interrupted
        ? '已中止'
        : '已结束';
  return (
    <div className={CARD} data-capability-view="terminal" data-terminal-state={block.state ?? 'done'}>
      <div className="text-caption text-secondary mb-1">
        终端{command ? ` · ${command}` : ''} · {status}
      </div>
      {output ? (
        <pre className="text-body whitespace-pre-wrap break-all font-mono">{output}</pre>
      ) : (
        <div className="text-body text-secondary">（暂无输出）</div>
      )}
    </div>
  );
}

function DiffView({ data }: { data: Record<string, unknown> }) {
  const patch = typeof data.patch === 'string' ? data.patch : '';
  const file = typeof data.file === 'string' ? data.file : '';
  const lines = patch ? patch.split('\n') : [];
  return (
    <div className={CARD} data-capability-view="diff">
      <div className="text-caption text-secondary mb-1">改动{file ? ` · ${file}` : ''}</div>
      {lines.length > 0 ? (
        <div className="text-body font-mono whitespace-pre-wrap break-all">
          {lines.map((line, i) => {
            const add = line.startsWith('+') && !line.startsWith('+++');
            const del = line.startsWith('-') && !line.startsWith('---');
            return (
              <div
                key={i}
                data-diff-line={add ? 'add' : del ? 'del' : 'ctx'}
                style={
                  add
                    ? { color: 'var(--td-success-color)', backgroundColor: 'color-mix(in srgb, var(--td-success-color) 10%, transparent)' }
                    : del
                      ? { color: 'var(--td-error-color)', backgroundColor: 'color-mix(in srgb, var(--td-error-color) 10%, transparent)' }
                      : undefined
                }
              >
                {line}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="text-body text-secondary">（原生未给出统一 diff）</div>
      )}
    </div>
  );
}

/** 保留的小胶囊：旁流轨迹的落库证据 + C2/C3 闸门锚点 */
function LegacyPill({ block }: { block: CapabilityBlock }) {
  return (
    <div className="my-2 flex justify-center">
      <span
        className={INLINE}
        style={{
          backgroundColor: 'var(--td-bg-color-secondarycontainer)',
          color: 'var(--td-text-color-placeholder)',
        }}
      >
        {block.kind} · {typeof block.data.id === 'string' ? block.data.id : '1'}
      </span>
    </div>
  );
}

export function CapabilityView({ block }: { block: CapabilityBlock }) {
  // 同一事实一个出口：占用已在气泡元信息行里，这里不再画胶囊
  if (block.kind === 'contextUsage') return null;
  // 原生没有给出任何命令时不画空卡片（旧实现会显示「可用命令 · 0（原生未给出命令）」）：
  // 没有可展示的事实就不占版面，和 contextUsage 同一个原则。
  if (
    block.kind === 'commands' &&
    !(Array.isArray(block.data.commands) && block.data.commands.length > 0)
  ) {
    return null;
  }

  const body = (() => {
    switch (block.kind) {
      case 'plan': return <PlanCard data={block.data} />;
      case 'mode': return <ModeChip data={block.data} />;
      case 'commands': return <SlashPalette data={block.data} />;
      case 'compaction': return <CompactionNote data={block.data} />;
      case 'terminal': return <TerminalPane block={block} />;
      case 'diff': return <DiffView data={block.data} />;
      default: return <LegacyPill block={block} />;
    }
  })();

  return <div data-capability-block={block.kind}>{body}</div>;
}
