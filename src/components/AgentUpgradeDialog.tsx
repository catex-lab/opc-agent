import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { useTranslation } from '../i18n';
import type { RegisteredAgent } from '../types';
import { api } from '../api';

/**
 * 升级代管终端（2026-11-29，用户拍板「一键代跑升级」）。
 *
 * ## 交互模型
 *
 * 点「有更新」徽标 → 确认区展示**命令原文**（服务端从定义表拼出，不是前端
 * 传的）→ 用户确认后代跑 `npm i -g <pkg>@latest`，输出全程可见、可中止。
 * 进程退出码 0 时**服务端自动重新探测 + 强制重查版本结论**——对话框只展示，
 * 成败以重新探测的结果为准（不解析 npm 输出猜「升级成功」）。
 *
 * ## 与登录终端的复用关系
 *
 * 进程编排复用 loginRunner 的同构管线（upgradeRunner），本组件复用它的
 * 「<pre> 输出 + 轮询 state + 关闭即停止」交互模型；npm 无交互输入，
 * 所以没有输入行。
 */

interface AgentUpgradeDialogProps {
  agent: RegisteredAgent;
  onClose: () => void;
  /** 会话结束（无论成败）后刷新名册——徽标与版本号由服务端复检结果更新 */
  onFinished?: () => void;
}

interface UpgradeState {
  agentId: string | null;
  command: string | null;
  running: boolean;
  pty: boolean;
  startedAt: string | null;
  exitCode: number | null;
  output: string;
}

export function AgentUpgradeDialog({ agent, onClose, onFinished }: AgentUpgradeDialogProps) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<'confirm' | 'session'>('confirm');
  const [command, setCommand] = useState('');
  const [output, setOutput] = useState('');
  const [running, setRunning] = useState(false);
  const [pty, setPty] = useState(true);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);

  const stop = useCallback(() => {
    void api.post('/api/agents/upgrade-terminal/stop').catch(() => undefined);
  }, []);

  const begin = useCallback(async () => {
    setStarting(true);
    setError('');
    try {
      const r = await api.post('/api/agents/upgrade-terminal/start', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: agent.id }),
      });
      const d = (await r.json().catch(() => ({}))) as { command?: string; error?: string };
      if (!r.ok) {
        setError(String(d.error ?? '启动失败'));
        setStarting(false);
        return;
      }
      setCommand(String(d.command ?? ''));
      setPhase('session');
    } catch (err) {
      setError((err as Error).message || '启动失败');
    }
    setStarting(false);
  }, [agent.id]);

  // 轮询状态（输出/退出码）。退出后再多轮询几拍，把「复检提示」收进来
  useEffect(() => {
    if (phase !== 'session') return;
    let cancelled = false;
    let afterExitPolls = 0;
    const tick = async () => {
      try {
        const r = await api.get('/api/agents/upgrade-terminal/state');
        const s = (await r.json()) as UpgradeState;
        if (cancelled) return;
        setOutput(s.output ?? '');
        setPty(s.pty);
        setRunning(s.running);
        setExitCode(s.exitCode);
        if (!s.running) {
          afterExitPolls += 1;
          if (afterExitPolls > 10) return; // 复检已触发，停止轮询
        }
      } catch {
        /* 下轮再取 */
      }
      if (!cancelled) timer = setTimeout(tick, 600);
    };
    let timer = setTimeout(tick, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      // 卸载 = 明确停止升级（不做后台继续升级的隐式行为）
      stop();
    };
  }, [phase, stop]);

  // 输出自动滚底
  useEffect(() => {
    const el = preRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [output]);

  // 确认区打开即取**真实命令原文**（服务端从定义表拼出）——先展示再执行，
  // 占位符骗人等于没展示。
  useEffect(() => {
    if (phase !== 'confirm') return;
    let cancelled = false;
    void api
      .get(`/api/agents/upgrade-terminal/preview?agentId=${encodeURIComponent(agent.id)}`)
      .then(async r => {
        const d = (await r.json().catch(() => ({}))) as { command?: string; error?: string };
        if (cancelled) return;
        if (!r.ok) setError(String(d.error ?? '取升级命令失败'));
        else setCommand(String(d.command ?? ''));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [phase, agent.id]);

  const close = () => {
    // 任何路径关闭都明确停止：升级不该有「后台继续跑」的隐式行为；
    // 空闲时 stop 是无害 no-op。成功结束后的结论刷新由 onFinished 走名册。
    stop();
    onClose();
    onFinished?.();
  };

  const succeeded = phase === 'session' && !running && exitCode === 0;

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4 sm:p-6"
      style={{ backgroundColor: 'var(--tc-mask-soft)' }}
      onMouseDown={e => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('upgrade.terminal.title', { name: agent.name })}
        data-upgrade-terminal
        className="tc-dialog flex max-h-[min(640px,100%)] w-[min(640px,100%)] flex-col overflow-hidden rounded-2xl"
      >
        <div
          className="flex h-[64px] shrink-0 items-center justify-between px-5"
          style={{ borderBottom: '1px solid var(--tc-divider)' }}
        >
          <div className="min-w-0">
            <h3 className="truncate text-body-lg font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
              {t('upgrade.terminal.title', { name: agent.name })}
            </h3>
            <p className="truncate text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              {phase === 'session' && command ? command : t('upgrade.terminal.subtitle')}
              {phase === 'session' && !pty ? ` · ${t('upgrade.terminal.pipe')}` : ''}
            </p>
          </div>
          <button
            ref={el => {
              // Esc 依赖焦点在对话框内：打开时把关闭键设为焦点锚（与登录终端同款）
              el?.focus();
            }}
            type="button"
            onClick={close}
            aria-label={t('agentDetail.close')}
            className="tc-icon-btn -mr-1 h-8 w-8 shrink-0"
            style={{ color: 'var(--td-text-color-secondary)' }}
          >
            <X size={16} />
          </button>
        </div>

        {phase === 'confirm' ? (
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4" data-upgrade-confirm>
            <p className="text-body leading-relaxed" style={{ color: 'var(--td-text-color-primary)' }}>
              {t('upgrade.terminal.confirmIntro', { name: agent.name })}
            </p>
            <pre
              className="overflow-x-auto rounded-lg px-3 py-2 text-caption"
              style={{
                backgroundColor: 'var(--td-bg-color-secondarycontainer)',
                color: 'var(--td-text-color-secondary)',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              }}
            >
{command || 'npm i -g <pkg>@latest'}
            </pre>
            <p className="flex items-start gap-1.5 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              <AlertTriangle size={13} className="mt-0.5 shrink-0" style={{ color: 'var(--td-warning-color)' }} />
              {t('upgrade.terminal.confirmNote')}
            </p>
            {error && (
              <p className="text-caption" style={{ color: 'var(--td-error-color)' }} data-upgrade-error>
                {error}
              </p>
            )}
            <div className="mt-1 flex justify-end gap-2">
              <button type="button" className="tc-btn-secondary" onClick={close}>
                {t('upgrade.terminal.cancel')}
              </button>
              <button
                type="button"
                className="tc-btn-brand"
                onClick={() => void begin()}
                disabled={starting}
                aria-busy={starting}
                data-upgrade-begin
              >
                {starting ? <Loader2 size={14} className="animate-spin" /> : null}
                {starting ? t('upgrade.terminal.starting') : t('upgrade.terminal.begin')}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {!running && exitCode != null && (
              <div
                className="px-5 py-2 text-caption"
                style={{ color: succeeded ? 'var(--td-success-color)' : 'var(--td-error-color)' }}
                data-upgrade-result={succeeded ? 'ok' : 'failed'}
              >
                {succeeded
                  ? t('upgrade.terminal.rechecking')
                  : t('upgrade.terminal.failed', { code: String(exitCode) })}
              </div>
            )}
            <pre
              ref={preRef}
              className="min-h-0 flex-1 overflow-auto px-4 py-3 text-caption"
              style={{
                backgroundColor: 'var(--td-bg-color-secondarycontainer)',
                color: 'var(--td-text-color-secondary)',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-all',
              }}
              data-upgrade-output
            >
{output || t('upgrade.terminal.waiting')}
            </pre>
            <div
              className="flex shrink-0 items-center justify-between px-5 py-3"
              style={{ borderTop: '1px solid var(--tc-divider)' }}
            >
              <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                {running ? t('upgrade.terminal.running') : t('upgrade.terminal.canClose')}
              </span>
              {running && (
                <button type="button" className="tc-btn-secondary" onClick={stop} data-upgrade-stop>
                  {t('upgrade.terminal.stop')}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}
