import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { GitBranch, FolderPlus, ListTree, Loader2, RefreshCw, X, Check, Power, RotateCcw, Trash2 } from 'lucide-react';
import { TcButton } from './TcButton';
import { useOverflowY } from '../hooks/useOverflowY';
import { useTranslation, type MessageKey } from '../i18n';
import { api } from '../api';
import { httpErrorText } from '../lib/http-error';
import type { AcpRemoteSession, AcpSessionAdminCaps } from '../../shared/acp-session-admin';
import { isAbsoluteDirPath, isIrreversibleAction } from '../../shared/acp-session-admin';

/**
 * ACP 原生会话能力面板（B4）—— 分支 / 额外目录 / Agent 侧会话。
 *
 * ## 为什么三件事挤在一个弹窗里
 *
 * 它们都要**先和 Agent 握一次手**才知道能不能用（`sessionCapabilities`）。
 * 拆成三个入口就是三次冷启动（kimi ≈1s，DSH 更久），而且用户会在三个地方
 * 分别看到「不可用」，却看不出原因其实同一个。合成一处：一次协商，
 * 三个分区各自按协商结果决定可不可点。
 *
 * ## 「不可用」必须说出为什么
 *
 * 每个分区都有一条 `state`：已声明 / 未声明（+ 原因）。未声明时按钮禁用，
 * 下面一行灰字说明是「这个 Agent 没这个能力」而不是「坏了」——
 * 这两件事对用户的意义完全不同（一个要换 Agent，一个要等我们修）。
 *
 * ## 不做乐观 UI
 *
 * 分支和接回都要等后端真跑完才改界面：失败时用户看到的必须是**没发生**，
 * 而不是「先建了一条空会话再回滚」。
 */

interface AcpSessionPanelProps {
  open: boolean;
  agentId?: string;
  agentName?: string;
  /** 当前会话 id；本地空壳会话（还没落库）传 undefined */
  sessionId?: string;
  /** 主工作目录，用于「当前目录」标记 */
  cwd?: string;
  /** 当前会话的额外工作目录（来自会话行，不另存本地状态） */
  additionalDirectories: string[];
  /** Agent 侧有没有上下文（没有就不能分支） */
  hasRemoteContext?: boolean;
  onClose: () => void;
  /** 保存额外目录。返回 ok:false 时面板显示错误且列表已回滚 */
  onDirsChange: (dirs: string[]) => Promise<{ ok: boolean; error?: string }>;
  /** 分支。成功时上层负责把新会话切到前台 */
  onFork: () => Promise<{ ok: boolean; error?: string; title?: string }>;
  /** 接回一条 Agent 侧会话 */
  onAdopt: (remote: { sessionId: string; cwd: string; title: string }) => Promise<{ ok: boolean; error?: string }>;
}

type ProbeState =
  | { kind: 'loading' }
  | { kind: 'ok'; caps: AcpSessionAdminCaps }
  | { kind: 'error'; message: string };

/** 六项能力的键。单独收窄成布尔键，避免把 agentName/agentVersion 混进芯片行。 */
type CapKey = 'fork' | 'list' | 'additionalDirectories' | 'resume' | 'close' | 'delete';

/**
 * 能力行：中文短名 + 协议原话。
 *
 * 原话（fork/list/…）留在 title 里供排查，界面只给中文名 —— 用户关心的是
 * 「能不能分支」，不是 Agent 在协议里把它叫什么。六个键与 i18n 的
 * `acp.cap.*` 一一对应，MessageKey 保证漏翻译在编译期就红。
 */
const CAP_ROWS: Array<{ key: CapKey }> = [
  { key: 'fork' },
  { key: 'list' },
  { key: 'additionalDirectories' },
  { key: 'resume' },
  { key: 'close' },
  { key: 'delete' },
];

export function AcpSessionPanel({
  open,
  agentId,
  agentName,
  sessionId: _sessionId,
  cwd,
  additionalDirectories,
  hasRemoteContext,
  onClose,
  onDirsChange,
  onFork,
  onAdopt,
}: AcpSessionPanelProps) {
  const { t } = useTranslation();
  const { ref: scrollRef, overflowing } = useOverflowY<HTMLDivElement>();

  const [probe, setProbe] = useState<ProbeState>({ kind: 'loading' });
  /** 「重新协商」只改这个计数；effect 依赖它重跑，不复制一遍协商代码。 */
  const [probeNonce, setProbeNonce] = useState(0);
  const [dirInput, setDirInput] = useState('');
  const [dirError, setDirError] = useState('');
  const [dirBusy, setDirBusy] = useState(false);
  const [forkBusy, setForkBusy] = useState(false);
  const [forkNote, setForkNote] = useState('');
  const [forkError, setForkError] = useState('');
  const [listBusy, setListBusy] = useState(false);
  const [listError, setListError] = useState('');
  const [list, setList] = useState<{ sessions: AcpRemoteSession[]; dropped: number } | null>(null);
  const [adoptingId, setAdoptingId] = useState('');
  const [adoptError, setAdoptError] = useState('');
  /* ── B5：生命周期动作 ──
     关闭状态只在本面板内跟踪：`session/list` 不回「这条关没关」，刷新后
     一律回到「可用」。这是**诚实的边界**，面板底部有一行说明，别让用户
     以为刷新后看到的「可用」等于「一定没关过」。 */
  const [closedIds, setClosedIds] = useState<Set<string>>(new Set());
  const [rowBusy, setRowBusy] = useState('');
  const [rowError, setRowError] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState('');

  /** 每次打开都重新协商：Agent 可能刚升级过，缓存会让面板说谎。 */
  useEffect(() => {
    if (!open || !agentId) return;
    let cancelled = false;
    setProbe({ kind: 'loading' });
    setForkNote('');
    setForkError('');
    setList(null);
    setListError('');
    setAdoptError('');
    setDirError('');
    setDirInput('');
    setClosedIds(new Set());
    setRowBusy('');
    setRowError('');
    setConfirmDeleteId('');
    api
      .get(`/api/agents/${encodeURIComponent(agentId)}/acp/capabilities`)
      .then(async r => {
        const data = await r.json().catch(() => null);
        if (cancelled) return;
        if (!r.ok) {
          setProbe({ kind: 'error', message: data?.error || httpErrorText(r.status) });
          return;
        }
        setProbe({ kind: 'ok', caps: data.capabilities as AcpSessionAdminCaps });
      })
      .catch((e: any) => {
        if (!cancelled) setProbe({ kind: 'error', message: e?.message || t('acp.probeFailed') });
      });
    return () => {
      cancelled = true;
    };
    // t 不稳定（语言切换会换引用），刻意不进依赖：进了会让每次切语言都重启一次协商
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, agentId, probeNonce]);

  const caps = probe.kind === 'ok' ? probe.caps : null;

  /** 拉 Agent 侧会话。不传 cwd：一次拿全，本地按当前目录排序与标记。 */
  const loadList = useCallback(async () => {
    if (!agentId) return;
    setListBusy(true);
    setListError('');
    try {
      const r = await api.get(`/api/agents/${encodeURIComponent(agentId)}/acp/sessions`);
      const data = await r.json().catch(() => null);
      if (!r.ok) throw new Error(data?.error || httpErrorText(r.status));
      setList({
        sessions: Array.isArray(data.sessions) ? data.sessions : [],
        dropped: typeof data.dropped === 'number' ? data.dropped : 0,
      });
    } catch (e: any) {
      setListError(e?.message || t('acp.probeFailed'));
    } finally {
      setListBusy(false);
    }
  }, [agentId, t]);

  /** 协商出 list 能力后自动拉一次：用户点开面板就是想看列表。 */
  useEffect(() => {
    if (!open || !caps?.list) return;
    if (list !== null || listBusy) return;
    void loadList();
  }, [open, caps?.list, list, listBusy, loadList]);

  const orderedList = useMemo(() => {
    const rows = list?.sessions ?? [];
    const key = (p?: string) => (p ?? '').replace(/[\\/]+$/, '').toLowerCase();
    const here = key(cwd);
    return [...rows].sort((a, b) => {
      const aHere = here && key(a.cwd) === here ? 0 : 1;
      const bHere = here && key(b.cwd) === here ? 0 : 1;
      if (aHere !== bHere) return aHere - bHere;
      return (b.updatedAt || '').localeCompare(a.updatedAt || '');
    });
  }, [list, cwd]);

  const addDir = async () => {
    const value = dirInput.trim();
    if (!value || dirBusy) return;
    if (!isAbsoluteDirPath(value)) {
      setDirError(t('acp.dirsPlaceholder'));
      return;
    }
    if (additionalDirectories.some(d => d.toLowerCase() === value.toLowerCase())) {
      setDirError(t('acp.dirsDuplicate'));
      return;
    }
    setDirBusy(true);
    setDirError('');
    const res = await onDirsChange([...additionalDirectories, value]);
    setDirBusy(false);
    if (!res.ok) {
      setDirError(res.error || t('acp.probeFailed'));
      return;
    }
    setDirInput('');
  };

  const removeDir = async (dir: string) => {
    if (dirBusy) return;
    setDirBusy(true);
    setDirError('');
    const res = await onDirsChange(additionalDirectories.filter(d => d !== dir));
    setDirBusy(false);
    if (!res.ok) setDirError(res.error || t('acp.probeFailed'));
  };

  const doFork = async () => {
    if (forkBusy) return;
    setForkBusy(true);
    setForkError('');
    setForkNote('');
    const res = await onFork();
    setForkBusy(false);
    if (res.ok) setForkNote(t('acp.forkDone', { title: res.title || '' }));
    else setForkError(res.error || t('acp.probeFailed'));
  };

  const doAdopt = async (row: AcpRemoteSession) => {
    if (adoptingId) return;
    setAdoptingId(row.sessionId);
    setAdoptError('');
    const res = await onAdopt({ sessionId: row.sessionId, cwd: row.cwd, title: row.title });
    setAdoptingId('');
    if (res.ok) onClose();
    else setAdoptError(res.error || t('acp.probeFailed'));
  };

  /**
   * 三个生命周期动作的统一执行器。
   *
   * 成功后界面变化各不相同，所以刻意不抽象成一个通用回调：
   *   · delete → 从列表移除（不可逆，留着会让人以为还能再删一次）
   *   · close  → 行标记为已释放，按钮换成「恢复」
   *   · resume → 清掉标记
   *
   * 不做乐观 UI：失败时界面必须看起来「没发生」。删除尤其如此 ——
   * 先移除行再报错，用户会以为删成功了。
   */
  const runLifecycle = async (row: AcpRemoteSession, action: 'close' | 'resume' | 'delete') => {
    if (rowBusy || !agentId) return;
    // 「要不要二次确认」只有一个出口：shared 的 isIrreversibleAction。
    // 在这里再硬编码一次「delete 要确认」，这条事实就有两份，改一处另一处说谎。
    if (isIrreversibleAction(action) && confirmDeleteId !== row.sessionId) {
      setConfirmDeleteId(row.sessionId);
      return;
    }
    setRowBusy(row.sessionId);
    setRowError('');
    try {
      const base = `/api/agents/${encodeURIComponent(agentId)}/acp/sessions/${encodeURIComponent(row.sessionId)}`;
      const r =
        action === 'delete'
          ? await api.delete(base)
          : await api.post(`${base}/${action}`, {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(action === 'resume' ? { cwd: row.cwd } : {}),
            });
      const data = await r.json().catch(() => null);
      if (!r.ok) throw new Error(data?.error || httpErrorText(r.status));
      if (action === 'delete') {
        setList(prev =>
          prev ? { ...prev, sessions: prev.sessions.filter(s => s.sessionId !== row.sessionId) } : prev
        );
        setClosedIds(prev => {
          const next = new Set(prev);
          next.delete(row.sessionId);
          return next;
        });
      } else if (action === 'close') {
        setClosedIds(prev => new Set(prev).add(row.sessionId));
      } else {
        setClosedIds(prev => {
          const next = new Set(prev);
          next.delete(row.sessionId);
          return next;
        });
      }
      setConfirmDeleteId('');
    } catch (e: any) {
      setRowError(e?.message || t('acp.probeFailed'));
      setConfirmDeleteId('');
    } finally {
      setRowBusy('');
    }
  };

  if (!open) return null;
  /**
   * 分区标题：序号 + 图标 + 名称 + 能力状态。三处共用，保证「不可用」说法一致。
   *
   * 「已声明」走成功语义淡底，不再借用 `.tc-chip-brand`（那是品牌实底选中态，
   * 用在浅色弹窗里就是一块黑补丁）。未声明原因用 secondary 色而不是
   * placeholder —— 后者在白底只有约 2.5:1，不能承担解释文本。
   */
  const sectionHead = (
    index: string,
    icon: ReactNode,
    title: string,
    declared: boolean | null,
    unsupportedHint: string
  ) => (
    <div className="mb-2 flex items-center gap-2">
      <span className="tc-acp-index">{index}</span>
      <span style={{ color: 'var(--td-text-color-secondary)' }}>{icon}</span>
      <span className="text-title font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
        {title}
      </span>
      {declared === null ? null : declared ? (
        <span className="tc-acp-status" data-acp-status="declared">
          <Check size={11} />
          {t('acp.declared')}
        </span>
      ) : (
        <span
          className="text-secondary"
          data-acp-unsupported={title}
          style={{ color: 'var(--td-text-color-secondary)' }}
        >
          {unsupportedHint}
        </span>
      )}
    </div>
  );

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4 sm:p-6"
      style={{ backgroundColor: 'var(--tc-mask-soft)' }}
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* A138：尺寸不跟内容走 —— 三个分区高度差很大，弹窗跟着变会让整个界面跳。
          高度复用 `.tc-dialog-large`（min(700px,100%)），宽度复用设置页已有的
          min(900px,100%) 档：会话行要同时放标题、目录标记和三个动作，
          600px 会把它们挤成一团。Tailwind 几何任意值是棘轮项，不新增档。 */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('acp.title')}
        data-acp-panel
        className="tc-dialog tc-dialog-large flex w-[min(900px,100%)] flex-col overflow-hidden rounded-2xl"
      >
        <div
          className="flex shrink-0 items-center justify-between px-5 py-3"
          style={{ borderBottom: '1px solid var(--tc-divider)' }}
        >
          <div className="min-w-0">
            <h3 className="text-title-lg font-semibold" style={{ color: 'var(--td-text-color-primary)' }}>
              {t('acp.title')}
              {agentName ? (
                <span className="ml-2 text-secondary font-normal" style={{ color: 'var(--td-text-color-secondary)' }}>
                  {agentName}
                  {caps?.agentVersion ? ` · ${caps.agentVersion}` : ''}
                </span>
              ) : null}
            </h3>
            <p className="truncate text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
              {t('acp.subtitle')}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('acp.close')}
            data-dialog-close
            className="flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-[var(--tc-hover-chrome)]"
            style={{ color: 'var(--td-text-color-secondary)' }}
          >
            <X size={16} />
          </button>
        </div>

        <div
          ref={scrollRef}
          data-fade={overflowing ? '1' : undefined}
          className="tc-scroll-fade min-h-0 flex-1 overflow-y-auto px-5 py-4"
        >
          {probe.kind === 'loading' && (
            <div className="flex items-center gap-2 py-6 text-body" style={{ color: 'var(--td-text-color-secondary)' }}>
              <Loader2 size={14} className="animate-spin" />
              {t('acp.probing')}
            </div>
          )}

          {probe.kind === 'error' && (
            <div className="py-6" data-acp-probe-error>
              <p className="text-body" style={{ color: 'var(--tc-status-danger)' }}>
                {t('acp.probeFailed')}
              </p>
              <p className="mt-1 text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
                {probe.message}
              </p>
            </div>
          )}

          {probe.kind === 'ok' && (
            <>
              {/* 握手声明条：中文短名给用户看，协议原话留在 title 供排查。
                  状态语义只用成功色/中性色，不用品牌黑实底芯片。 */}
              <div className="tc-acp-cap-strip mb-4" data-acp-caps>
                <span className="tc-acp-index shrink-0">{t('acp.capsLabel')}</span>
                <div className="tc-acp-cap-chips" data-acp-cap-list>
                  {CAP_ROWS.map(row => {
                    const on = probe.caps[row.key] === true;
                    return (
                      <span
                        key={String(row.key)}
                        data-acp-cap={`${String(row.key)}:${on ? 'on' : 'off'}`}
                        data-on={on ? '1' : '0'}
                        data-tip={`${String(row.key)} · ${t(on ? 'acp.declared' : 'acp.undeclared')}`}
                        className="tc-acp-cap-chip"
                      >
                        <i className="tc-acp-cap-dot" aria-hidden="true" />
                        {t(`acp.cap.${row.key}` as MessageKey)}
                      </span>
                    );
                  })}
                </div>
                <button
                  type="button"
                  data-acp-reprobe
                  onClick={() => setProbeNonce(n => n + 1)}
                  className="shrink-0 text-secondary disabled:opacity-40"
                  style={{ color: 'var(--td-text-color-secondary)' }}
                >
                  {t('acp.reprobe')}
                </button>
              </div>

              {/* ① 分支 */}
              <section className="mb-5">
                {sectionHead('01', <GitBranch size={14} />, t('acp.forkSection'), probe.caps.fork, t('acp.listUnsupported'))}
                <p className="mb-2 text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
                  {t('acp.forkDesc')}
                </p>
                <div className="flex items-center gap-2">
                  <TcButton
                    intent="secondary"
                    disabled={!probe.caps.fork || !hasRemoteContext || forkBusy}
                    onClick={() => void doFork()}
                    data-acp-fork
                  >
                    {forkBusy ? t('acp.forking') : t('acp.forkAction')}
                  </TcButton>
                  {!hasRemoteContext && (
                    <span className="text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
                      {t('acp.forkNeedContext')}
                    </span>
                  )}
                </div>
                {forkNote && (
                  <p className="mt-2 text-secondary" data-acp-fork-note style={{ color: 'var(--td-success-color)' }}>
                    {forkNote}
                  </p>
                )}
                {forkError && (
                  <p className="mt-2 text-secondary" data-acp-fork-error style={{ color: 'var(--tc-status-danger)' }}>
                    {forkError}
                  </p>
                )}
              </section>

              {/* ② 额外工作目录 */}
              <section className="mb-5">
                {sectionHead(
                  '02',
                  <FolderPlus size={14} />,
                  t('acp.dirsSection'),
                  probe.caps.additionalDirectories,
                  t('acp.dirsUnsupported')
                )}
                <p className="mb-2 text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
                  {t('acp.dirsDesc')}
                </p>
                {additionalDirectories.length === 0 ? (
                  <p className="mb-2 text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
                    {t('acp.dirsEmpty')}
                  </p>
                ) : (
                  <ul className="mb-2 space-y-1" data-acp-dirs>
                    {additionalDirectories.map(dir => (
                      <li
                        key={dir}
                        className="flex items-center gap-2 rounded-lg px-3 py-2"
                        style={{ border: '1px solid var(--tc-edge)' }}
                      >
                        <span className="min-w-0 flex-1 truncate text-body" data-tip={dir} style={{ color: 'var(--td-text-color-primary)' }}>
                          {dir}
                        </span>
                        <button
                          type="button"
                          disabled={dirBusy || !probe.caps.additionalDirectories}
                          onClick={() => void removeDir(dir)}
                          aria-label={t('acp.dirsRemove')}
                          className="shrink-0 text-secondary disabled:opacity-40"
                          style={{ color: 'var(--td-text-color-secondary)' }}
                        >
                          {t('acp.dirsRemove')}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="flex items-center gap-2">
                  <input
                    value={dirInput}
                    onChange={e => setDirInput(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') void addDir();
                    }}
                    placeholder={t('acp.dirsPlaceholder')}
                    disabled={!probe.caps.additionalDirectories || dirBusy}
                    data-acp-dir-input
                    className="tc-input min-w-0 flex-1"
                  />
                  <TcButton
                    intent="secondary"
                    disabled={!probe.caps.additionalDirectories || dirBusy || !dirInput.trim()}
                    onClick={() => void addDir()}
                    data-acp-dir-add
                  >
                    {t('acp.dirsAdd')}
                  </TcButton>
                </div>
                {dirError && (
                  <p className="mt-2 text-secondary" data-acp-dir-error style={{ color: 'var(--tc-status-danger)' }}>
                    {dirError}
                  </p>
                )}
              </section>

              {/* ③ Agent 侧会话 */}
              <section>
                <div className="mb-2 flex items-center justify-between">
                  {sectionHead('03', <ListTree size={14} />, t('acp.listSection'), probe.caps.list, t('acp.listUnsupported'))}
                  <button
                    type="button"
                    disabled={!probe.caps.list || listBusy}
                    onClick={() => void loadList()}
                    className="flex items-center gap-1 text-secondary disabled:opacity-40"
                    style={{ color: 'var(--td-text-color-secondary)' }}
                    data-acp-list-refresh
                  >
                    <RefreshCw size={12} className={listBusy ? 'animate-spin' : undefined} />
                    {t('acp.listRefresh')}
                  </button>
                </div>
                <p className="mb-2 text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
                  {t('acp.listDesc')}
                </p>
                {listError && (
                  <p className="mb-2 text-secondary" data-acp-list-error style={{ color: 'var(--tc-status-danger)' }}>
                    {listError}
                  </p>
                )}
                {listBusy && !list && (
                  <div className="flex items-center gap-2 py-3 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                    <Loader2 size={12} className="animate-spin" />
                    {t('acp.probing')}
                  </div>
                )}
                {list && orderedList.length === 0 && (
                  <p className="py-3 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                    {t('acp.listEmpty')}
                  </p>
                )}
                {list && orderedList.length > 0 && (
                  <ul className="space-y-1" data-acp-list>
                    {orderedList.map(row => {
                      const here =
                        !!cwd && row.cwd.replace(/[\\/]+$/, '').toLowerCase() === cwd.replace(/[\\/]+$/, '').toLowerCase();
                      const isClosed = closedIds.has(row.sessionId);
                      return (
                        <li
                          key={row.sessionId}
                          data-acp-session={row.sessionId}
                          className="flex items-center gap-3 rounded-lg px-3 py-2"
                          style={{ border: '1px solid var(--tc-edge)' }}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                                {row.title || row.sessionId}
                              </span>
                              {here && (
                                <span className="tc-acp-meta-chip shrink-0" data-acp-cwd-chip>
                                  {t('acp.listFilterCwd')}
                                </span>
                              )}
                            </div>
                            <div className="truncate text-secondary" data-tip={row.cwd} style={{ color: 'var(--td-text-color-secondary)' }}>
                              {row.cwd || '—'}
                              {row.updatedAt ? ` · ${row.updatedAt.slice(0, 16).replace('T', ' ')}` : ''}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <TcButton
                              intent="secondary"
                              disabled={!!adoptingId || !!rowBusy}
                              onClick={() => void doAdopt(row)}
                              data-acp-adopt={row.sessionId}
                            >
                              {adoptingId === row.sessionId ? t('acp.adopting') : t('acp.adopt')}
                            </TcButton>

                            {/* 关闭与恢复二选一：关闭可逆（实测 load 仍能拉回来），所以文案不吓人 */}
                            {isClosed ? (
                              <button
                                type="button"
                                disabled={!probe.caps.resume || !!rowBusy}
                                onClick={() => void runLifecycle(row, 'resume')}
                                data-acp-resume={row.sessionId}
                                data-tip={t('acp.sessionResumeHint')}
                                className="flex items-center gap-1 text-secondary disabled:opacity-40"
                                style={{ color: 'var(--td-text-color-secondary)' }}
                              >
                                <RotateCcw size={12} />
                                {t('acp.sessionResume')}
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={!probe.caps.close || !!rowBusy}
                                onClick={() => void runLifecycle(row, 'close')}
                                data-acp-close={row.sessionId}
                                data-tip={t('acp.sessionCloseHint')}
                                className="flex items-center gap-1 text-secondary disabled:opacity-40"
                                style={{ color: 'var(--td-text-color-secondary)' }}
                              >
                                <Power size={12} />
                                {t('acp.sessionClose')}
                              </button>
                            )}

                            {/* 删除不可逆（实测第二次回 -32602），所以有一步确认 */}
                            {confirmDeleteId === row.sessionId ? (
                              <>
                                <button
                                  type="button"
                                  disabled={!!rowBusy}
                                  onClick={() => void runLifecycle(row, 'delete')}
                                  data-acp-delete-confirm={row.sessionId}
                                  className="text-secondary disabled:opacity-40"
                                  style={{ color: 'var(--tc-status-danger)' }}
                                >
                                  {t('acp.sessionDeleteConfirm')}
                                </button>
                                <button
                                  type="button"
                                  disabled={!!rowBusy}
                                  onClick={() => setConfirmDeleteId('')}
                                  data-acp-delete-cancel=""
                                  className="text-secondary disabled:opacity-40"
                                  style={{ color: 'var(--td-text-color-secondary)' }}
                                >
                                  {t('acp.cancel')}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={!probe.caps.delete || !!rowBusy}
                                onClick={() => void runLifecycle(row, 'delete')}
                                data-acp-delete={row.sessionId}
                                aria-label={t('acp.sessionDelete')}
                                data-tip={t('acp.sessionDelete')}
                                className="disabled:opacity-40"
                                style={{ color: 'var(--td-text-color-secondary)' }}
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {list && list.dropped > 0 && (
                  <p className="mt-2 text-secondary" data-acp-list-dropped style={{ color: 'var(--td-text-color-secondary)' }}>
                    {t('acp.listDropped', { n: list.dropped })}
                  </p>
                )}
                {adoptError && (
                  <p className="mt-2 text-secondary" data-acp-adopt-error style={{ color: 'var(--tc-status-danger)' }}>
                    {adoptError}
                  </p>
                )}
                {rowError && (
                  <p className="mt-2 text-secondary" data-acp-row-error style={{ color: 'var(--tc-status-danger)' }}>
                    {rowError}
                  </p>
                )}
                {(probe.caps.close || probe.caps.delete) && (
                  <p
                    className="mt-2 text-secondary"
                    data-acp-lifecycle-note
                    style={{ color: 'var(--td-text-color-secondary)' }}
                  >
                    {t('acp.lifecycleNote')}
                  </p>
                )}
              </section>
            </>
          )}
        </div>

        <footer className="tc-acp-foot">
          <span className="tc-acp-foot-note">{t('acp.footNote')}</span>
          <TcButton intent="primary" data-acp-done onClick={onClose}>
            {t('acp.done')}
          </TcButton>
        </footer>
      </div>
    </div>,
    document.body
  );
}
