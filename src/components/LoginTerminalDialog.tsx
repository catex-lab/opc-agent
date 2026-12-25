import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { TerminalSquare, X } from 'lucide-react';
import { Button } from 'tdesign-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { TcButton } from './TcButton';
import { useTranslation } from '../i18n';
import type { RegisteredAgent } from '../types';
import { api } from '../api';
import { readSseStream } from '../lib/sse-parse';

/**
 * 登录代管终端（xterm.js 真终端版）。
 *
 * ## 交互模型
 *
 * 「打开登录」= 把**厂商自己的登录命令**拉起在一个可见会话里（node-pty 优先）。
 * 终端输出走 SSE 原始流（不剥 ANSI），键盘按键（方向键 / 回车 / Esc / Ctrl+C /
 * 粘贴）由 xterm `onData` 原样经 `/write {raw:true}` 写进 PTY——在终端里选菜单
 * 与在 PowerShell 里跑 `mimo auth login` 一致。
 *
 * ## 为什么还要保留下方输入行
 *
 * 终端本体可以直接打字，但输入区曾被反馈隐蔽、看不出能操作；且贴一长串 Key
 * 时，输入框里能看到整行明文再确认更安心。因此：
 *   · 上方 xterm 可直接交互（点击聚焦、聚焦时有描边 + 焦点晕），方向键 / 回车 /
 *     Esc / Ctrl+C / 粘贴都走真实键盘，不摆重复的键帽按钮；
 *   · 下方只留一行输入行（`--tc-term-input-bg` 下沉底 + `--tc-edge-strong` 描边 +
 *     `--tc-focus-shadow` 焦点态 + 实心主按钮「发送」），不摆标签行与说明文字，
 *     把高度全部留给终端。输入框的 `aria-label` 仍保留，读屏可用。
 */

interface LoginTerminalDialogProps {
  agent: RegisteredAgent;
  onClose: () => void;
}

interface AutoNavState {
  phase: 'running' | 'done' | 'abandoned' | 'cancelled';
  stepIndex: number;
  totalSteps: number;
  currentLabel?: string;
}

interface LoginState {
  agentId: string | null;
  running: boolean;
  pty: boolean;
  startedAt: string | null;
  exitCode: number | null;
  output: string;
  auto?: AutoNavState;
}

function readTerminalTheme() {
  const s = getComputedStyle(document.documentElement);
  const v = (name: string) => s.getPropertyValue(name).trim();
  return {
    background: v('--tc-term-bg'),
    foreground: v('--tc-term-fg'),
    cursor: v('--tc-term-cursor'),
    selectionBackground: v('--tc-term-selection'),
    black: v('--tc-term-black'),
    red: v('--tc-term-red'),
    green: v('--tc-term-green'),
    yellow: v('--tc-term-yellow'),
    blue: v('--tc-term-blue'),
    magenta: v('--tc-term-magenta'),
    cyan: v('--tc-term-cyan'),
    white: v('--tc-term-white'),
    brightBlack: v('--tc-term-bright-black'),
    brightRed: v('--tc-term-bright-red'),
    brightGreen: v('--tc-term-bright-green'),
    brightYellow: v('--tc-term-bright-yellow'),
    brightBlue: v('--tc-term-bright-blue'),
    brightMagenta: v('--tc-term-bright-magenta'),
    brightCyan: v('--tc-term-bright-cyan'),
    brightWhite: v('--tc-term-bright-white'),
  };
}

function readMonoFontFamily(): string {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim();
  // xterm 最终把 fontFamily 写进 canvas 上下文，canvas 不解析 var(...)，传解析后的字体栈
  return raw || 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
}

function readTermFontSize(): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--text-secondary').trim();
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n >= 10 ? n : 12;
}

export function LoginTerminalDialog({ agent, onClose }: LoginTerminalDialogProps) {
  const { t } = useTranslation();
  const [running, setRunning] = useState(true);
  const [pty, setPty] = useState(true);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [input, setInput] = useState('');
  const [auto, setAuto] = useState<AutoNavState | undefined>(undefined);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const writeChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closedRef = useRef(false);
  const runningRef = useRef(true);

  const stop = useCallback(() => {
    void api.post('/api/agents/login-terminal/stop').catch(() => undefined);
  }, []);

  /** 用户显式接管输入：停发自动导航键，不杀登录进程 */
  const takeOver = useCallback(() => {
    void api.post('/api/agents/login-terminal/auto-cancel').catch(() => undefined);
    setAuto(undefined);
    termRef.current?.focus();
  }, []);

  /** 所有写入串行排队：HTTP 并发不保证到达顺序，方向键连按必须保序。 */
  const sendRaw = useCallback((data: string, raw: boolean) => {
    writeChainRef.current = writeChainRef.current
      .then(() =>
        api.post('/api/agents/login-terminal/write', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(raw ? { data, raw: true } : { data }),
        })
      )
      .catch(() => undefined);
    return writeChainRef.current;
  }, []);

  const resizePty = useCallback((cols: number, rows: number) => {
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 10 || rows < 4) return;
    if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
    resizeTimerRef.current = setTimeout(() => {
      void api.post('/api/agents/login-terminal/resize', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cols, rows }),
      }).catch(() => undefined);
    }, 80);
  }, []);

  // xterm 挂载（同步建好 termRef，随后的启动/SSE effect 才能直接写入）
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      fontSize: readTermFontSize(),
      fontFamily: readMonoFontFamily(),
      cursorBlink: true,
      cursorInactiveStyle: 'outline',
      scrollback: 5000,
      convertEol: true,
      minimumContrastRatio: 4.5,
      theme: readTerminalTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    try {
      fit.fit();
    } catch {
      /* 容器未布局好时 fit 可能抛，ResizeObserver 会再调 */
    }
    termRef.current = term;

    const sub = term.onData(data => {
      if (runningRef.current) void sendRaw(data, true);
    });
    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        return;
      }
      resizePty(term.cols, term.rows);
    });
    ro.observe(host);
    const themeObserver = new MutationObserver(() => {
      term.options.theme = readTerminalTheme();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme'],
    });

    return () => {
      themeObserver.disconnect();
      ro.disconnect();
      sub.dispose();
      termRef.current = null;
      term.dispose();
    };
  }, [sendRaw, resizePty]);

  // 启动登录 + 订阅 SSE 原始流 + 轻量状态轮询（只更新运行态按钮，不渲染终端文本）
  useEffect(() => {
    let cancelled = false;
    let afterExitPolls = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ctrl = new AbortController();

    const poll = async () => {
      try {
        const r = await api.get('/api/agents/login-terminal/state');
        const s = (await r.json()) as LoginState;
        if (cancelled) return;
        runningRef.current = s.running;
        setPty(s.pty);
        setRunning(s.running);
        setExitCode(s.exitCode);
        setAuto(s.auto);
        if (!s.running) {
          afterExitPolls += 1;
          if (afterExitPolls > 10) return;
        }
      } catch {
        /* 下轮再取 */
      }
      if (!cancelled) timer = setTimeout(poll, 1000);
    };

    void (async () => {
      try {
        const res = await api.post('/api/agents/login-terminal/start', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId: agent.id }),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok && !cancelled) setError(String(d.error ?? '启动失败'));
      } catch {
        /* 启动请求异常由后续流/轮询如实反映 */
      }
      if (cancelled) return;
      // /start 已在服务端清空本轮缓冲；清一次屏幕后从 SSE 快照完整回放，既不漏也不重
      termRef.current?.reset();
      termRef.current?.focus();

      try {
        const resp = await api.stream('/api/agents/login-terminal/stream', {
          signal: ctrl.signal,
        });
        if (!resp.ok || cancelled) return;
        await readSseStream(resp, payload => {
          if (cancelled) return;
          const term = termRef.current;
          if (!term) return;
          if (payload?.type === 'snapshot') {
            term.reset();
            if (payload.data) term.write(String(payload.data));
            if (payload.state) {
              runningRef.current = Boolean(payload.state.running);
              setPty(Boolean(payload.state.pty));
              setRunning(Boolean(payload.state.running));
              setAuto(payload.state.auto);
            }
          } else if (payload?.type === 'data' && payload.data) {
            term.write(String(payload.data));
          }
        });
      } catch {
        /* ctrl.abort() 主动断开属正常卸载 */
      }
    })();

    void poll();

    return () => {
      cancelled = true;
      ctrl.abort();
      if (timer) clearTimeout(timer);
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
      // 关对话框 = 明确停止登录；StrictMode / agent.id 重跑不掐新会话
      if (closedRef.current) stop();
    };
  }, [agent.id, stop]);

  // 行式发送（底部输入框 / 发送键）：空串也发，服务端补 \r 等价于回车确认默认项
  const sendLine = () => {
    const line = input.trim();
    void sendRaw(line, false);
    setInput('');
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4 sm:p-6"
      style={{ backgroundColor: 'var(--tc-mask-soft)' }}
      onMouseDown={e => {
        if (e.target === e.currentTarget) {
          closedRef.current = true;
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('login.terminal.title', { name: agent.name })}
        data-login-terminal
        className="tc-dialog tc-dialog-large flex w-[min(760px,100%)] flex-col overflow-hidden rounded-2xl"
      >
        <div
          className="flex h-16 shrink-0 items-center justify-between px-5"
          style={{ borderBottom: '1px solid var(--tc-divider)' }}
        >
          <div className="min-w-0">
            <h3 className="truncate text-body-lg font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
              {t('login.terminal.title', { name: agent.name })}
            </h3>
            <p className="truncate text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              {agent.login?.command} {agent.login?.note ?? ''}
              {agent.login?.ptyRequired ? ` · ${t('login.terminal.ptyRequired')}` : ''}
              {pty ? '' : ` · ${t('login.terminal.pipe')}`}
              {agent.status.availability === 'ready' ? ` · ${t('login.terminal.reopenHint')}` : ''}
            </p>
          </div>
          <Button
            variant="text"
            shape="circle"
            icon={<X />}
            onClick={() => {
              closedRef.current = true;
              onClose();
            }}
            aria-label={t('login.terminal.close')}
            data-dialog-close
          />
        </div>

        <div className="flex min-h-0 flex-1 flex-col px-5 py-3">
          <div className="mb-2 flex h-5 shrink-0 items-center gap-2 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
            <TerminalSquare size={13} aria-hidden="true" />
            <span className="truncate">
              {running
                ? t('login.terminal.running')
                : t('login.terminal.exited', { code: String(exitCode ?? '-') })}
            </span>
            {running && auto?.phase === 'running' && (
              <>
                <span className="truncate" data-login-auto-nav>
                  {t('login.terminal.autoNav', {
                    step: String(auto.stepIndex + 1),
                    total: String(auto.totalSteps),
                  })}
                  {auto.currentLabel ? ` · ${auto.currentLabel}` : ''}
                </span>
                <button
                  type="button"
                  className="ml-auto shrink-0 underline underline-offset-2"
                  style={{ color: 'var(--td-brand-color)' }}
                  onClick={takeOver}
                  data-login-auto-takeover
                >
                  {t('login.terminal.takeOver')}
                </button>
              </>
            )}
          </div>
          <div
            ref={hostRef}
            data-login-terminal-output
            data-terminal-host
            className="tc-term-host min-h-0 flex-1 overflow-hidden p-2"
            style={{ backgroundColor: 'var(--tc-term-bg)' }}
            onClick={() => termRef.current?.focus()}
          />
        </div>

        {error && (
          <p className="px-5 pb-2 text-caption" style={{ color: 'var(--tc-status-danger)' }} data-login-terminal-error>
            {error}
          </p>
        )}
        {!running && exitCode !== null && !error && (
          <p className="sr-only" data-login-terminal-exited>
            {t('login.terminal.exited', { code: String(exitCode) })}
          </p>
        )}

        <div
          className="shrink-0 px-5 pb-4 pt-3"
          style={{ borderTop: '1px solid var(--tc-divider)' }}
          data-login-terminal-footer
        >
          <div className="flex items-center gap-2">
            <div className="tc-term-input-shell flex h-9 min-w-0 flex-1 items-center gap-2 px-3">
              <span
                className="shrink-0 font-mono text-body font-medium"
                style={{ color: 'var(--td-text-color-secondary)' }}
                aria-hidden="true"
              >
                &gt;
              </span>
              <input
                value={input}
                onChange={e => setInput(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    sendLine();
                  }
                }}
                placeholder={t('login.terminal.input')}
                aria-label={t('login.terminal.inputLabel')}
                data-login-terminal-input
                disabled={!running}
                spellCheck={false}
                autoComplete="off"
                className="min-w-0 flex-1 font-mono text-body"
                style={{ color: 'var(--td-text-color-primary)' }}
              />
            </div>
            <TcButton intent="primary" onClick={sendLine} disabled={!running} data-login-terminal-send>
              {t('login.terminal.send')}
            </TcButton>
            <TcButton
              intent="secondary"
              onClick={() => {
                closedRef.current = true;
                onClose();
              }}
            >
              {t('login.terminal.close')}
            </TcButton>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
