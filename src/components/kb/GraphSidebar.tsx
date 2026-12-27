/**
 * 知识库关系图谱 —— 左栏筛选（GraphSidebar）与右栏检查器（GraphInspector）。
 *
 * P0 两个面板合并在同一文件（P1 拆检查器细节）；全部交互通过 props 回调，
 * 不直接发请求。样式在 `src/kb-graph.css`，颜色/字号全部走令牌。
 */

import { useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  LocateFixed,
  Pencil,
  RotateCcw,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type {
  KbGraphChunk,
  KbGraphEdge,
  KbGraphNode,
  KbGraphResponse,
  KbGraphSessionNode,
  KbGraphTopicNode,
} from '../../../shared/kb-graph';
import { formatShortTime } from './format';
import {
  DEFAULT_LAYOUT_PARAMS,
  type LayoutParams,
} from './graph/graphLayout';
import type {
  FilteredGraph,
  GraphAgentFacet,
  GraphRelations,
  GraphViewStats,
  ParsedGraphQuery,
} from './graph/graphFilter';
import {
  agentDisplayName,
  citationCountBadge,
  edgeKindLabel,
  nodeLabel,
  sessionKindLabel,
  sessionTopicNames,
  topicColorVar,
} from './graph/graphModel';

/* ══════════════ 左栏 ══════════════ */

const RELATION_ROWS: Array<{ kind: keyof GraphRelations; label: string }> = [
  { kind: 'topic', label: '主题归属' },
  { kind: 'semantic', label: '语义相近' },
  { kind: 'citation', label: '引用溯源' },
];

/* ══════════════ 图谱设置面板（左栏 / 右上角浮层共用） ══════════════ */

export interface GraphSettingsPanelProps {
  params: LayoutParams;
  onParamsChange: (params: LayoutParams) => void;
  labelFade: number;
  onLabelFadeChange: (value: number) => void;
  showOrphans: boolean;
  onShowOrphansChange: (value: boolean) => void;
  showArrows: boolean;
  onShowArrowsChange: (value: boolean) => void;
  showParticles: boolean;
  onShowParticlesChange: (value: boolean) => void;
  breathe: boolean;
  onBreatheChange: (value: boolean) => void;
  smartLabels: boolean;
  onSmartLabelsChange: (value: boolean) => void;
  relations?: GraphRelations;
  onToggleRelation?: (kind: keyof GraphRelations, next: boolean) => void;
  onResetSettings: () => void;
  onClose?: () => void;
  /** 右上角浮层样式（带独立滚动与最大高度） */
  floating?: boolean;
}

export function GraphSettingsPanel(props: GraphSettingsPanelProps): JSX.Element {
  const {
    params,
    onParamsChange,
    labelFade,
    onLabelFadeChange,
    showOrphans,
    onShowOrphansChange,
    showArrows,
    onShowArrowsChange,
    showParticles,
    onShowParticlesChange,
    breathe,
    onBreatheChange,
    smartLabels,
    onSmartLabelsChange,
    relations,
    onToggleRelation,
    onResetSettings,
    onClose,
    floating,
  } = props;
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const toggle = (key: string) => setClosed(prev => ({ ...prev, [key]: !prev[key] }));
  const gravity = params.gravity ?? 1;
  const boundaryK = params.boundaryK ?? 1;

  const section = (
    key: string,
    title: string,
    children: ReactNode
  ): JSX.Element => (
    <section className="kb-graph-set-sec" data-kb-graph-set-sec={key}>
      <button
        type="button"
        className="kb-graph-set-sec-head"
        aria-expanded={!closed[key]}
        data-kb-graph-set-sec-toggle={key}
        onClick={() => toggle(key)}
      >
        <ChevronDown
          size={12}
          strokeWidth={1.8}
          aria-hidden="true"
          className={`kb-graph-set-sec-chevron${closed[key] ? ' is-closed' : ''}`}
        />
        {title}
      </button>
      {closed[key] ? null : <div className="kb-graph-set-sec-body">{children}</div>}
    </section>
  );

  return (
    <div
      className={`kb-graph-settings${floating ? ' kb-graph-settings-float' : ''}`}
      data-kb-graph-settings
    >
      <div className="kb-graph-settings-head">
        <h4>图谱设置</h4>
        <span className="kb-graph-settings-head-actions">
          <button
            type="button"
            className="kb-graph-settings-icon-btn"
            data-kb-graph-settings-reset
            aria-label="恢复默认设置"
            title="恢复默认设置"
            onClick={onResetSettings}
          >
            <RotateCcw size={13} strokeWidth={1.7} aria-hidden="true" />
          </button>
          {onClose ? (
            <button
              type="button"
              className="kb-graph-settings-icon-btn kb-graph-settings-close"
              data-kb-graph-settings-close
              aria-label="关闭图谱设置"
              title="关闭"
              onClick={onClose}
            >
              <X size={13} strokeWidth={1.7} aria-hidden="true" />
            </button>
          ) : null}
        </span>
      </div>

      {section(
        'filter',
        '筛选',
        <>
          {relations && onToggleRelation
            ? RELATION_ROWS.map(row => (
                <label className="kb-graph-set-toggle" key={row.kind}>
                  <input
                    type="checkbox"
                    checked={relations[row.kind]}
                    data-kb-graph-rel-toggle={row.kind}
                    onChange={event => onToggleRelation(row.kind, event.target.checked)}
                  />
                  {row.label}
                </label>
              ))
            : null}
          <label className="kb-graph-set-toggle">
            <input
              type="checkbox"
              checked={showOrphans}
              data-kb-graph-knob="orphans"
              onChange={event => onShowOrphansChange(event.target.checked)}
            />
            显示孤立会话
          </label>
        </>
      )}

      {section(
        'appearance',
        '外观',
        <>
          <label className="kb-graph-set-toggle">
            <input
              type="checkbox"
              checked={showArrows}
              data-kb-graph-knob="arrows"
              onChange={event => onShowArrowsChange(event.target.checked)}
            />
            引用边显示箭头
          </label>
          <label className="kb-graph-set-row">
            <span>标签淡出</span>
            <input
              type="range"
              min={20}
              max={140}
              step={5}
              value={Math.round(labelFade * 100)}
              data-kb-graph-knob="labelFade"
              onChange={event => onLabelFadeChange(Number(event.target.value) / 100)}
            />
            <em>{labelFade.toFixed(2)}</em>
          </label>
          <label className="kb-graph-set-toggle">
            <input
              type="checkbox"
              checked={smartLabels}
              data-kb-graph-smart-labels
              onChange={event => onSmartLabelsChange(event.target.checked)}
            />
            标签碰撞避让
          </label>
          <label className="kb-graph-set-toggle">
            <input
              type="checkbox"
              checked={showParticles}
              data-kb-graph-particles
              onChange={event => onShowParticlesChange(event.target.checked)}
            />
            连线光粒流动
          </label>
          <label className="kb-graph-set-toggle">
            <input
              type="checkbox"
              checked={breathe}
              data-kb-graph-breathe
              onChange={event => onBreatheChange(event.target.checked)}
            />
            主题中心呼吸光晕
          </label>
        </>
      )}

      {section(
        'force',
        '力度',
        <>
          <label className="kb-graph-set-row">
            <span>节点斥力</span>
            <input
              type="range"
              min={60}
              max={260}
              step={5}
              value={params.repel}
              data-kb-graph-knob="repel"
              onChange={event =>
                onParamsChange({
                  ...DEFAULT_LAYOUT_PARAMS,
                  ...params,
                  repel: Number(event.target.value),
                })
              }
            />
            <em>{params.repel}</em>
          </label>
          <label className="kb-graph-set-row">
            <span>连线长度</span>
            <input
              type="range"
              min={50}
              max={140}
              step={2}
              value={params.linkDist}
              data-kb-graph-knob="linkDist"
              onChange={event =>
                onParamsChange({
                  ...DEFAULT_LAYOUT_PARAMS,
                  ...params,
                  linkDist: Number(event.target.value),
                })
              }
            />
            <em>{params.linkDist}</em>
          </label>
          <label className="kb-graph-set-row">
            <span>圆盘向心</span>
            <input
              type="range"
              min={40}
              max={200}
              step={5}
              value={Math.round(gravity * 100)}
              data-kb-graph-disk-knob="gravity"
              onChange={event =>
                onParamsChange({
                  ...DEFAULT_LAYOUT_PARAMS,
                  ...params,
                  gravity: Number(event.target.value) / 100,
                })
              }
            />
            <em>{gravity.toFixed(2)}</em>
          </label>
          <label className="kb-graph-set-row">
            <span>边界刚度</span>
            <input
              type="range"
              min={40}
              max={250}
              step={5}
              value={Math.round(boundaryK * 100)}
              data-kb-graph-disk-knob="boundaryK"
              onChange={event =>
                onParamsChange({
                  ...DEFAULT_LAYOUT_PARAMS,
                  ...params,
                  boundaryK: Number(event.target.value) / 100,
                })
              }
            />
            <em>{boundaryK.toFixed(2)}</em>
          </label>
        </>
      )}
    </div>
  );
}

export interface GraphSidebarProps {
  query: string;
  onQueryChange: (query: string) => void;
  parsedQuery: ParsedGraphQuery;
  stats: GraphViewStats;
  relations: GraphRelations;
  onToggleRelation: (kind: keyof GraphRelations, next: boolean) => void;
  topics: KbGraphTopicNode[];
  topicId: string | null;
  onSelectTopic: (topicId: string | null) => void;
  agents: GraphAgentFacet[];
  agentNames: Record<string, string>;
  agentId: string | null;
  onSelectAgent: (agentId: string | null) => void;
  settingsOpen: boolean;
  onToggleSettings: () => void;
  showOrphans: boolean;
  onShowOrphansChange: (value: boolean) => void;
  showArrows: boolean;
  onShowArrowsChange: (value: boolean) => void;
  showParticles: boolean;
  onShowParticlesChange: (value: boolean) => void;
  breathe: boolean;
  onBreatheChange: (value: boolean) => void;
  smartLabels: boolean;
  onSmartLabelsChange: (value: boolean) => void;
  params: LayoutParams;
  onParamsChange: (params: LayoutParams) => void;
  labelFade: number;
  onLabelFadeChange: (value: number) => void;
  onResetSettings: () => void;
  focusActive: boolean;
  focusDepth: number;
  onToggleFocus: () => void;
  onFocusDepthChange: (depth: number) => void;
  onOpenTrace: () => void;
  timelineActive: boolean;
  onToggleTimeline: () => void;
  topicNames: Record<string, string>;
  onRenameTopic: (sourceName: string, value: string) => void;
  onResetTopicNames: () => void;
}

export function GraphSidebar(props: GraphSidebarProps): JSX.Element {
  const {
    query,
    onQueryChange,
    parsedQuery,
    stats,
    relations,
    onToggleRelation,
    topics,
    topicId,
    onSelectTopic,
    agents,
    agentNames,
    agentId,
    onSelectAgent,
    settingsOpen,
    onToggleSettings,
    showOrphans,
    onShowOrphansChange,
    showArrows,
    onShowArrowsChange,
    showParticles,
    onShowParticlesChange,
    breathe,
    onBreatheChange,
    smartLabels,
    onSmartLabelsChange,
    params,
    onParamsChange,
    labelFade,
    onLabelFadeChange,
    onResetSettings,
    focusActive,
    focusDepth,
    onToggleFocus,
    onFocusDepthChange,
    onOpenTrace,
    timelineActive,
    onToggleTimeline,
    topicNames,
    onRenameTopic,
    onResetTopicNames,
  } = props;

  const [renameTopic, setRenameTopic] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const relationCount = (kind: keyof GraphRelations): number => {
    if (kind === 'topic') return stats.topicEdges;
    if (kind === 'semantic') return stats.semanticEdges;
    return stats.citationEdges;
  };

  return (
    <aside className="kb-graph-left" data-kb-graph-sidebar>
      <div className="kb-graph-left-scroll">
        {/* 2026-12-21（设计走查 P1）：范围控件统一收在页头下拉（`data-kb-scope-picker`），
            左栏不再放第二套 2×2 范围按钮；待确认提示改由页面在画布上方渲染。 */}
        <section className="kb-graph-block">
          <div className="kb-graph-label">
            筛选
            <span className="kb-graph-count" data-kb-graph-match-count>
              {query.trim() ? `${stats.matched} 个命中` : ''}
            </span>
          </div>
          <div className="kb-graph-search">
            <Search size={14} strokeWidth={1.6} aria-hidden="true" />
            <input
              className="kb-graph-search-input"
              data-kb-graph-search-input
              type="text"
              value={query}
              onChange={event => onQueryChange(event.target.value)}
              placeholder="搜索会话、主题或参与者"
              aria-label="搜索图谱"
              autoComplete="off"
              spellCheck={false}
            />
            {query ? (
              <button
                type="button"
                className="kb-graph-search-clear"
                data-kb-graph-search-clear
                aria-label="清空搜索"
                onClick={() => onQueryChange('')}
              >
                <X size={12} strokeWidth={1.6} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          <p className="kb-graph-search-help">
            试试 <code>agent:codex</code> <code>topic:流式</code> <code>is:orphan</code>
          </p>
          {parsedQuery.fallback.length > 0 ? (
            <p className="kb-graph-search-warn" data-kb-graph-search-fallback>
              「{parsedQuery.fallback.join('、')}」语法无法识别，已按纯文本搜索
            </p>
          ) : null}
        </section>

        <section className="kb-graph-block">
          <div className="kb-graph-label">
            关系类型
            <span className="kb-graph-count">{stats.edges} 条</span>
          </div>
          {RELATION_ROWS.map(row => (
            <label className="kb-graph-rel-row" key={row.kind}>
              <input
                type="checkbox"
                checked={relations[row.kind]}
                data-kb-graph-relation={row.kind}
                onChange={event => onToggleRelation(row.kind, event.target.checked)}
              />
              <span className={`kb-graph-swatch is-${row.kind}`} aria-hidden="true" />
              <span className="kb-graph-rel-name">{row.label}</span>
              <em>{relationCount(row.kind)}</em>
            </label>
          ))}
        </section>

        <section className="kb-graph-block" data-kb-graph-focus-block>
          <div className="kb-graph-label">聚焦</div>
          <label className="kb-graph-set-toggle">
            <input
              type="checkbox"
              checked={focusActive}
              data-kb-graph-focus-toggle
              onChange={onToggleFocus}
            />
            只看选中节点周围
          </label>
          <div className="kb-graph-focus-depths" role="radiogroup" aria-label="聚焦深度">
            {[1, 2, 3].map(depth => (
              <button
                key={depth}
                type="button"
                role="radio"
                aria-checked={focusDepth === depth}
                className={`kb-graph-focus-depth${focusDepth === depth ? ' is-active' : ''}`}
                data-kb-graph-focus-depth={depth}
                disabled={!focusActive}
                onClick={() => onFocusDepthChange(depth)}
              >
                {depth} 跳
              </button>
            ))}
          </div>
          <p className="kb-graph-hint-text">聚焦时单击节点即以它为中心重定图。</p>
          <label className="kb-graph-set-toggle">
            <input
              type="checkbox"
              checked={timelineActive}
              data-kb-graph-timeline-toggle
              onChange={onToggleTimeline}
            />
            按时间轴回放
          </label>
          <button
            type="button"
            className="kb-graph-link-btn"
            data-kb-graph-trace-open
            onClick={onOpenTrace}
          >
            查看引用溯源
          </button>
        </section>

        <section className="kb-graph-block">
          <div className="kb-graph-label">
            主题
            <span className="kb-graph-count">{topics.length} 个</span>
          </div>
          <div className="kb-graph-topic-list">
            {topics.map(topic => {
              const sourceName = topic.sourceName ?? topic.name;
              return (
                <div className="kb-graph-topic-item" key={topic.id}>
                  <button
                    type="button"
                    className={`kb-graph-topic-row${topicId === topic.id ? ' is-active' : ''}`}
                    data-kb-graph-topic={topic.id}
                    onClick={() => onSelectTopic(topicId === topic.id ? null : topic.id)}
                  >
                    <span
                      className="kb-graph-topic-dot"
                      style={{ background: `var(${topicColorVar(topic.colorIndex)})` }}
                      aria-hidden="true"
                    />
                    <span className="kb-graph-topic-name">{topic.name || '未命名主题'}</span>
                    <span className="kb-graph-topic-n">{topic.sessionCount}</span>
                  </button>
                  <button
                    type="button"
                    className="kb-graph-topic-edit"
                    aria-label={`重命名主题 ${topic.name}`}
                    title={topicNames[sourceName] ? '已重命名，可继续修改' : '重命名主题'}
                    data-kb-graph-topic-rename={sourceName}
                    onClick={() => {
                      setRenameTopic(sourceName);
                      setRenameDraft(topic.name);
                    }}
                  >
                    <Pencil size={12} strokeWidth={1.6} aria-hidden="true" />
                  </button>
                  {renameTopic === sourceName ? (
                    <div className="kb-graph-topic-rename">
                      <input
                        data-kb-graph-topic-rename-input
                        value={renameDraft}
                        maxLength={40}
                        aria-label="新主题名"
                        onChange={event => setRenameDraft(event.target.value)}
                        onKeyDown={event => {
                          if (event.key === 'Enter') {
                            onRenameTopic(sourceName, renameDraft.trim());
                            setRenameTopic(null);
                          }
                        }}
                      />
                      <button
                        type="button"
                        data-kb-graph-topic-rename-save
                        onClick={() => {
                          onRenameTopic(sourceName, renameDraft.trim());
                          setRenameTopic(null);
                        }}
                      >
                        保存
                      </button>
                      <button
                        type="button"
                        data-kb-graph-topic-rename-cancel
                        onClick={() => setRenameTopic(null)}
                      >
                        取消
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
            {topics.length === 0 ? (
              <p className="kb-graph-hint-text">
                当前范围还没有形成主题（至少两个语义相近的会话才会聚成主题）。
              </p>
            ) : null}
          </div>
          {topics.length > 0 ? (
            <button
              type="button"
              className="kb-graph-link-btn"
              data-kb-graph-topic-names-reset
              onClick={onResetTopicNames}
            >
              恢复默认主题名
            </button>
          ) : null}
          {topicId ? (
            <button
              type="button"
              className="kb-graph-link-btn"
              data-kb-graph-topic-reset
              onClick={() => onSelectTopic(null)}
            >
              显示全部主题
            </button>
          ) : null}
        </section>

        <section className="kb-graph-block">
          <div className="kb-graph-label">参与者</div>
          <div className="kb-graph-agent-chips">
            {agents.map(agent => (
              <button
                key={agent.id}
                type="button"
                className={`kb-graph-agent-chip${agentId === agent.id ? ' is-active' : ''}`}
                data-kb-graph-agent={agent.id}
                onClick={() => onSelectAgent(agentId === agent.id ? null : agent.id)}
              >
                {agentDisplayName(agent.id, agentNames)}
                <span className="kb-graph-agent-n">{agent.count}</span>
              </button>
            ))}
            {agents.length === 0 ? <p className="kb-graph-hint-text">暂无参与者信息</p> : null}
          </div>
        </section>
      </div>

      <div className="kb-graph-left-foot">
        <button
          type="button"
          className="kb-graph-settings-toggle"
          data-kb-graph-settings-toggle
          aria-expanded={settingsOpen}
          onClick={onToggleSettings}
        >
          <SlidersHorizontal size={13} strokeWidth={1.6} aria-hidden="true" />
          图谱设置
        </button>
        <div className="kb-graph-legend" aria-hidden="true">
          <span>
            <i className="kb-graph-lg is-session" />
            会话
          </span>
          <span>
            <i className="kb-graph-lg is-topic" />
            主题
          </span>
        </div>
        {settingsOpen ? (
          <GraphSettingsPanel
            params={params}
            onParamsChange={onParamsChange}
            labelFade={labelFade}
            onLabelFadeChange={onLabelFadeChange}
            showOrphans={showOrphans}
            onShowOrphansChange={onShowOrphansChange}
            showArrows={showArrows}
            onShowArrowsChange={onShowArrowsChange}
            showParticles={showParticles}
            onShowParticlesChange={onShowParticlesChange}
            breathe={breathe}
            onBreatheChange={onBreatheChange}
            smartLabels={smartLabels}
            onSmartLabelsChange={onSmartLabelsChange}
            relations={relations}
            onToggleRelation={onToggleRelation}
            onResetSettings={onResetSettings}
          />
        ) : null}
      </div>
    </aside>
  );
}

/* ══════════════ 右栏检查器 ══════════════ */

export interface GraphInspectorProps {
  graph: KbGraphResponse | null;
  filtered: FilteredGraph;
  selectedId: string | null;
  onSelect: (nodeId: string | null) => void;
  onOpenSession: (sessionId: string) => void;
  onCenter: (nodeId: string) => void;
  onClose: () => void;
  agentNames: Record<string, string>;
  chunks: KbGraphChunk[] | null;
  chunksLoading: boolean;
  onFocusChunk: (sessionId: string) => void;
}

function otherEndpoint(edge: KbGraphEdge, nodeId: string): string {
  return edge.source === nodeId ? edge.target : edge.source;
}

export function GraphInspector(props: GraphInspectorProps): JSX.Element {
  const {
    graph,
    filtered,
    selectedId,
    onSelect,
    onOpenSession,
    onCenter,
    onClose,
    agentNames,
    chunks,
    chunksLoading,
    onFocusChunk,
  } = props;
  const allNodes = graph?.nodes ?? [];
  const nodeById = new Map<string, KbGraphNode>(allNodes.map(node => [node.id, node]));
  const topicNameById = new Map<string, string>();
  for (const node of allNodes) {
    if (node.type === 'topic') topicNameById.set(node.id, node.name);
  }
  const selected = selectedId ? (nodeById.get(selectedId) ?? null) : null;
  const stats = filtered.stats;

  if (!selected) {
    return (
      <aside
        className="kb-graph-right"
        data-kb-graph-inspector
        data-inspector-node=""
        aria-live="polite"
      >
        <div className="kb-graph-insp-overview" data-kb-graph-inspector-overview>
          <h3 className="kb-graph-insp-title">图谱概览</h3>
          <p className="kb-graph-insp-sub">
            知识库的只读投影：只展示脱敏标题与摘要，不改聊天记录与索引。
          </p>
          <div className="kb-graph-insp-stats">
            <div>
              <span>会话</span>
              <b>{stats.sessions}</b>
            </div>
            <div>
              <span>主题</span>
              <b>{stats.topics}</b>
            </div>
            <div>
              <span>关系</span>
              <b>{stats.edges}</b>
            </div>
            <div>
              <span>孤立会话</span>
              <b>{stats.orphans}</b>
            </div>
          </div>
          {graph && graph.stats.droppedCitations > 0 ? (
            <p className="kb-graph-insp-note" data-kb-graph-dropped>
              有 {graph.stats.droppedCitations} 条引用指向已不存在的切片，已从图中省略。
            </p>
          ) : null}
          <div className="kb-graph-insp-legend">
            <p>
              <i className="kb-graph-legend-line is-topic" aria-hidden="true" />
              {edgeKindLabel('topic')}归属：会话属于哪个主题星团
            </p>
            <p>
              <i className="kb-graph-legend-line is-semantic" aria-hidden="true" />
              {edgeKindLabel('semantic')}：会话摘要向量的余弦相似度
            </p>
            <p>
              <i className="kb-graph-legend-line is-citation" aria-hidden="true" />
              {edgeKindLabel('citation')}溯源：回答引用了历史会话的片段
            </p>
          </div>
          <p className="kb-graph-insp-hint">
            单击节点查看详情与证据摘要；双击会话打开原对话。
          </p>
        </div>
      </aside>
    );
  }

  const edges = graph?.edges ?? [];
  const closeButton = (
    <button
      type="button"
      className="kb-graph-inspector-close"
      data-kb-graph-inspector-close
      aria-label="关闭详情"
      onClick={onClose}
    >
      <X size={14} strokeWidth={1.6} aria-hidden="true" />
    </button>
  );

  if (selected.type === 'topic') {
    const members = allNodes.filter(
      (node): node is KbGraphSessionNode =>
        node.type === 'session' && node.topics.some(topic => topic.id === selected.id)
    );
    return (
      <aside
        className="kb-graph-right"
        data-kb-graph-inspector
        data-inspector-node={selected.id}
        aria-live="polite"
      >
        <div className="kb-graph-insp-head">
          <span className="kb-graph-type-badge">
            <i
              className="kb-graph-type-dot"
              style={{ background: `var(${topicColorVar(selected.colorIndex)})` }}
              aria-hidden="true"
            />
            主题
          </span>
          {closeButton}
        </div>
        <h3 className="kb-graph-insp-title">{nodeLabel(selected)}</h3>
        <p className="kb-graph-insp-sub">
          {members.length} 个会话指向这个主题 · 颜色槽 {selected.colorIndex + 1} / 6
        </p>
        <div className="kb-graph-insp-actions">
          <button
            type="button"
            className="kb-btn"
            data-kb-graph-center-node
            onClick={() => onCenter(selected.id)}
          >
            <LocateFixed size={13} strokeWidth={1.6} aria-hidden="true" />
            以它为中心
          </button>
        </div>

        <section className="kb-graph-insp-section">
          <div className="kb-graph-insp-label">
            成员会话 <span>{members.length}</span>
          </div>
          {members.length === 0 ? (
            <p className="kb-graph-insp-empty">这个主题暂时没有可见的成员会话。</p>
          ) : (
            <div className="kb-graph-rel-list">
              {members.map(member => (
                <button
                  key={member.id}
                  type="button"
                  className="kb-graph-rel-item"
                  data-kb-graph-member={member.id}
                  onClick={() => onSelect(member.id)}
                >
                  <span className="kb-graph-rel-item-main">
                    <span className="kb-graph-rel-item-title">{nodeLabel(member)}</span>
                    <span className="kb-graph-rel-item-sub">
                      {member.chunkCount} 个片段 · {member.citedBy} 次被引用
                    </span>
                  </span>
                  <ChevronRight size={13} strokeWidth={1.6} aria-hidden="true" />
                </button>
              ))}
            </div>
          )}
        </section>
      </aside>
    );
  }

  const session: KbGraphSessionNode = selected;
  const topicNames = sessionTopicNames(session, topicNameById);
  const semanticEdges = edges.filter(
    edge =>
      edge.kind === 'semantic' && (edge.source === session.id || edge.target === session.id)
  );
  const citationEdges = edges.filter(
    edge =>
      edge.kind === 'citation' && (edge.source === session.id || edge.target === session.id)
  );
  const incomingCitations = citationEdges.filter(edge => edge.target === session.id);
  const outgoingCitations = citationEdges.filter(edge => edge.source === session.id);
  const evidenceEdges = citationEdges.filter(edge => !!edge.reason && edge.reason.trim().length > 0);

  return (
    <aside
      className="kb-graph-right"
      data-kb-graph-inspector
      data-inspector-node={session.id}
      aria-live="polite"
    >
      <div className="kb-graph-insp-head">
        <span className="kb-graph-type-badge">
          <i
            className="kb-graph-type-dot"
            style={{
              background:
                session.topics.length > 0
                  ? `var(${topicColorVar(
                      (nodeById.get(session.topics[0]!.id) as KbGraphTopicNode | undefined)
                        ?.colorIndex ?? 0
                    )})`
                  : 'var(--td-text-color-secondary)',
            }}
            aria-hidden="true"
          />
          会话 · {sessionKindLabel(session.kind)}
        </span>
        {session.orphan ? <span className="kb-graph-tag-warn">孤立会话</span> : null}
        {closeButton}
      </div>
      <h3 className="kb-graph-insp-title">{nodeLabel(session)}</h3>
      <p className="kb-graph-insp-sub">
        {topicNames.length > 0 ? topicNames.join(' / ') : '未归属主题'}
      </p>

      <div className="kb-graph-insp-stats">
        <div>
          <span>切片数</span>
          <b>{session.chunkCount}</b>
        </div>
        <div>
          <span>被引用</span>
          <b>{session.citedBy}</b>
        </div>
        <div>
          <span>语义关联</span>
          <b>{semanticEdges.length}</b>
        </div>
        <div>
          <span>引用关系</span>
          <b>{citationEdges.length}</b>
        </div>
      </div>

      <div className="kb-graph-insp-meta">
        <span>
          时间 {formatShortTime(session.timeStart)} – {formatShortTime(session.timeEnd)}
        </span>
        {session.agents.length > 0 ? (
          <div className="kb-graph-insp-chips">
            {session.agents.map(agent => (
              <span className="kb-graph-insp-chip" key={agent}>
                {agentDisplayName(agent, agentNames)}
              </span>
            ))}
          </div>
        ) : null}
      </div>

      <div className="kb-graph-insp-actions">
        <button
          type="button"
          className="kb-btn kb-btn-primary"
          data-kb-graph-open-session
          onClick={() => onOpenSession(session.sessionId)}
        >
          打开会话
        </button>
        <button
          type="button"
          className="kb-btn"
          data-kb-graph-center-node
          onClick={() => onCenter(session.id)}
        >
          <LocateFixed size={13} strokeWidth={1.6} aria-hidden="true" />
          以它为中心
        </button>
      </div>

      <section className="kb-graph-insp-section">
        <div className="kb-graph-insp-label">
          主题归属 <span>{session.topics.length}</span>
        </div>
        {session.topics.length === 0 ? (
          <p className="kb-graph-insp-empty">未归属任何主题（向量层不可用或未聚成团）。</p>
        ) : (
          <div className="kb-graph-insp-chips">
            {session.topics.map(topicRef => {
              const topicNode = nodeById.get(topicRef.id);
              const name =
                topicNode && topicNode.type === 'topic' ? topicNode.name : topicRef.id;
              const colorIndex =
                topicNode && topicNode.type === 'topic' ? topicNode.colorIndex : 0;
              return (
                <button
                  key={topicRef.id}
                  type="button"
                  className="kb-graph-topic-chip"
                  data-kb-graph-topic-chip={topicRef.id}
                  onClick={() => onSelect(topicRef.id)}
                >
                  <i
                    className="kb-graph-type-dot"
                    style={{ background: `var(${topicColorVar(colorIndex)})` }}
                    aria-hidden="true"
                  />
                  {name}
                  {topicRef.weight < 0.999 ? (
                    <em>{Math.round(topicRef.weight * 100)}%</em>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </section>

      <section className="kb-graph-insp-section" data-kb-graph-semantic-section>
        <div className="kb-graph-insp-label">
          语义相近 <span>{semanticEdges.length}</span>
        </div>
        {semanticEdges.length === 0 ? (
          <p className="kb-graph-insp-empty">暂无高于阈值的语义相近会话。</p>
        ) : (
          <div className="kb-graph-rel-list">
            {semanticEdges.map(edge => {
              const otherId = otherEndpoint(edge, session.id);
              const other = nodeById.get(otherId);
              return (
                <button
                  key={edge.id}
                  type="button"
                  className="kb-graph-rel-item"
                  data-kb-graph-rel-item="semantic"
                  onClick={() => other && onSelect(other.id)}
                >
                  <span className="kb-graph-rel-item-main">
                    <span className="kb-graph-rel-item-title">
                      {other ? nodeLabel(other) : otherId}
                    </span>
                    <span className="kb-graph-rel-item-sub">
                      余弦相似度 {edge.weight.toFixed(2)}
                    </span>
                  </span>
                  <ChevronRight size={13} strokeWidth={1.6} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        )}
      </section>

      <section className="kb-graph-insp-section" data-kb-graph-citation-section>
        <div className="kb-graph-insp-label">
          引用关系 <span>{citationEdges.length}</span>
        </div>
        {citationEdges.length === 0 ? (
          <p className="kb-graph-insp-empty">没有与其他会话形成引用关系。</p>
        ) : (
          <>
            {incomingCitations.length > 0 ? (
              <div className="kb-graph-rel-group" data-kb-graph-citation="incoming">
                <p className="kb-graph-rel-group-title">被这些会话引用</p>
                <div className="kb-graph-rel-list">
                  {incomingCitations.map(edge => {
                    const other = nodeById.get(edge.source);
                    const badge = citationCountBadge(edge.count);
                    return (
                      <button
                        key={edge.id}
                        type="button"
                        className="kb-graph-rel-item"
                        data-kb-graph-citation-item={edge.id}
                        onClick={() => other && onSelect(other.id)}
                      >
                        <span className="kb-graph-rel-item-main">
                          <span className="kb-graph-rel-item-title">
                            {other ? nodeLabel(other) : edge.source}
                            {badge ? <em className="kb-graph-cite-badge">{badge}</em> : null}
                          </span>
                          <span className="kb-graph-rel-item-sub">引用本会话的片段</span>
                        </span>
                        <ChevronRight size={13} strokeWidth={1.6} aria-hidden="true" />
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
            {outgoingCitations.length > 0 ? (
              <div className="kb-graph-rel-group" data-kb-graph-citation="outgoing">
                <p className="kb-graph-rel-group-title">本会话引用了</p>
                <div className="kb-graph-rel-list">
                  {outgoingCitations.map(edge => {
                    const other = nodeById.get(edge.target);
                    const badge = citationCountBadge(edge.count);
                    return (
                      <button
                        key={edge.id}
                        type="button"
                        className="kb-graph-rel-item"
                        data-kb-graph-citation-item={edge.id}
                        onClick={() => other && onSelect(other.id)}
                      >
                        <span className="kb-graph-rel-item-main">
                          <span className="kb-graph-rel-item-title">
                            {other ? nodeLabel(other) : edge.target}
                            {badge ? <em className="kb-graph-cite-badge">{badge}</em> : null}
                          </span>
                          <span className="kb-graph-rel-item-sub">被引用的历史会话</span>
                        </span>
                        <ChevronRight size={13} strokeWidth={1.6} aria-hidden="true" />
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </>
        )}
      </section>

      <section className="kb-graph-insp-section" data-kb-graph-evidence-section>
        <div className="kb-graph-insp-label">
          证据摘要 <span>{evidenceEdges.length}</span>
        </div>
        {evidenceEdges.length === 0 ? (
          <p className="kb-graph-insp-empty">
            {citationEdges.length > 0
              ? '引用事件未携带可展示的摘要。'
              : '暂无引用证据。'}
          </p>
        ) : (
          <div className="kb-graph-evidence-list">
            {evidenceEdges.map(edge => {
              const outgoing = edge.source === session.id;
              const other = nodeById.get(otherEndpoint(edge, session.id));
              return (
                <div className="kb-graph-evidence" key={edge.id} data-kb-graph-evidence={edge.id}>
                  <div className="kb-graph-evidence-head">
                    <AlertTriangle size={12} strokeWidth={1.6} aria-hidden="true" />
                    {outgoing ? '引用' : '被'}{' '}
                    {other ? nodeLabel(other) : otherEndpoint(edge, session.id)}
                    {outgoing ? '' : ' 引用'}
                    {edge.count && edge.count > 1 ? ` · 共 ${edge.count} 次` : ''}
                  </div>
                  <p className="kb-graph-evidence-text">{edge.reason}</p>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="kb-graph-insp-section" data-kb-graph-chunks-section>
        <div className="kb-graph-insp-label">
          片段时序 <span>{chunks?.length ?? 0}</span>
        </div>
        {chunksLoading ? (
          <p className="kb-graph-insp-empty">正在读取切片…</p>
        ) : !chunks || chunks.length === 0 ? (
          <p className="kb-graph-insp-empty">暂无可展示的切片。</p>
        ) : (
          <div className="kb-graph-chunk-list" data-kb-graph-chunks>
            {chunks.map(chunk => (
              <button
                key={chunk.id}
                type="button"
                className="kb-graph-chunk"
                data-kb-graph-chunk={chunk.id}
                onClick={() => onFocusChunk(session.sessionId)}
              >
                <span className="kb-graph-chunk-time">{formatShortTime(chunk.timeStart)}</span>
                <span className="kb-graph-chunk-summary">{chunk.summary}</span>
              </button>
            ))}
          </div>
        )}
      </section>
    </aside>
  );
}
