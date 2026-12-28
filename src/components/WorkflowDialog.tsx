import { useEffect, useRef, useState } from 'react';
import { Dialog, MessagePlugin } from 'tdesign-react';
import { TcButton } from './TcButton';
import { Play, AlignLeft, Paperclip, X } from 'lucide-react';
import { api } from '../api';
import { DialogCloseButton } from './DialogCloseButton';
import { filePathOf, MAX_ATTACHMENTS } from './composer/composerModel';

/**
 * 动态工作流入口（A41）。
 *
 * 为什么是弹窗而不是输入框里的一种消息：脚本动辄十几行、有语法（缩进、
 * await、类型注解），塞进聊天输入框既不好写也不好读。放进弹窗还有一层
 * 好处：**发送按钮就是「运行」**，用户不会误把一段脚本当成普通消息发出去。
 *
 * 运行结果不在这里渲染：脚本里每一次 assign/broadcast 都会以正常气泡
 * 出现在会话里（走的是同一套 SSE 事件），这里只负责「写脚本 + 发起」，
 * 以及把错误原样摆出来。
 *
 * ## 排版（A243）
 *
 * 原来打开就是一大段说明 + 一个被示例撑满的输入框，用户第一眼会以为
 * 那 20 行是「教程」。改造后：
 *
 *   · 顶部只留一行引导，8 个原语收进「API 参考」tab；
 *   · 代码区换成双层：下层 <pre> 画行号与高亮，上层透明 <textarea> 收输入；
 *   · 可用成员从 footer 挪到代码区下方，点一下就在光标处插一条 assign；
 *   · 内容仍是服务端模板时挂「示例 · 可自由修改」，一改动就消失。
 *
 * ⚠️ 双层对齐的度量要求写在 index.css 的 `.opc-wf__layer` 上，
 * 改字体/内边距必须两层一起改，否则折行会错位。
 *
 * ⚠️ 本组件文案尚未走 i18n（改造前就是硬编码中文），与文件现状保持一致。
 */

interface WorkflowDialogProps {
  open: boolean;
  onClose: () => void;
  /** 群会话 id：工作流必须挂在既有会话上 */
  sessionId: string | null;
  /** 可用成员 id（脚本里 assign 的第一个参数只能从这里选） */
  memberIds: string[];
  memberNames: string[];
  /** 是否正在跑（发送中就不能再发起） */
  running: boolean;
  /**
   * 发起。第二个参数是**结构化附件**（B8）：脚本里通过 `ctx.attachments`
   * 看到它们，需要哪一棒看图就显式转发给那一棒。
   */
  onRun: (source: string, attachments?: Array<{ name?: string; path: string }>) => void;
}

const FALLBACK_TEMPLATE = `export default async function run(ctx) {
  const first = await ctx.assign(ctx.members()[0], '把这个需求拆成两个子任务');
  ctx.log('第一棒完成', first.text.length);
  return { chars: first.text.length };
}
`;

/** 原语清单：原来挤在说明卡里的一句话，拆成可查的表 */
const PRIMITIVES: Array<[string, string]> = [
  ['ctx.assign(id, 任务)', '派给某一个人，等它做完'],
  ['ctx.broadcast(任务)', '全员并行，收齐所有结果'],
  ['ctx.relay(任务)', '依次传递，后一棒接前一棒'],
  ['ctx.debate(议题)', '多方辩论，收各自立场'],
  ['ctx.attachments', '这次运行挂的附件（只读）'],
  ['ctx.assign(id, 任务, { attachments })', '把附件显式带给这一棒'],
  ['ctx.memorySearch(词)', '检索本会话历史'],
  ['ctx.log(…)', '在会话里留一条过程记录'],
  ['ctx.note(…)', '写一条备注，不产生气泡'],
  ['ctx.members()', '可用成员的 id 列表'],
];

const KEYWORDS = new Set([
  'export', 'default', 'async', 'await', 'function', 'const', 'let', 'var',
  'return', 'new', 'true', 'false', 'null', 'undefined', 'if', 'else', 'for',
  'of', 'in', 'while', 'try', 'catch', 'finally', 'throw', 'typeof', 'instanceof',
  'class', 'extends', 'import', 'from', 'this',
]);

/**
 * 一行代码的分词。顺序要紧：注释 → 字符串 → `ctx.xxx` → 关键字 → 数字。
 * 反过来先匹关键字，会把 `'export'` 这种字符串里的词染成紫色。
 */
const TOKEN_RE =
  /(\/\/[^\n]*)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)|\b(ctx)\.([A-Za-z_$][\w$]*)|\b([A-Za-z_$][\w$]*)\b|(\d+)/g;

function highlight(line: string) {
  if (!line) return null;
  const out: React.ReactNode[] = [];
  TOKEN_RE.lastIndex = 0;
  let last = 0;
  let seq = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(line)) !== null) {
    if (m.index > last) out.push(line.slice(last, m.index));
    const [, com, str, ctxObj, ctxFn, word, num] = m;
    if (com) {
      out.push(<span key={seq++} className="opc-wf__tok-com">{com}</span>);
    } else if (str) {
      out.push(<span key={seq++} className="opc-wf__tok-str">{str}</span>);
    } else if (ctxObj) {
      out.push(<span key={seq++} className="opc-wf__tok-obj">{ctxObj}</span>);
      out.push(<span key={seq++}>.</span>);
      out.push(<span key={seq++} className="opc-wf__tok-fn">{ctxFn}</span>);
    } else if (word) {
      out.push(
        KEYWORDS.has(word)
          ? <span key={seq++} className="opc-wf__tok-kw">{word}</span>
          : word
      );
    } else if (num) {
      out.push(<span key={seq++} className="opc-wf__tok-num">{num}</span>);
    } else {
      out.push(m[0]);
    }
    last = m.index + m[0].length;
  }
  if (last < line.length) out.push(line.slice(last));
  return out;
}

export function WorkflowDialog({
  open,
  onClose,
  sessionId,
  memberIds,
  memberNames,
  running,
  onRun,
}: WorkflowDialogProps) {
  const [source, setSource] = useState('');
  const [template, setTemplate] = useState('');
  const [templateLoaded, setTemplateLoaded] = useState(false);
  const [tab, setTab] = useState<'script' | 'api'>('script');
  /**
   * B8：这一轮工作流挂的附件。
   *
   * 只存路径与名字（不需要预览）：脚本拿到的就是这份清单，服务端按成员
   * 各自的能力决定内联成图片块还是只读路径。发出去就清场 —— 附件属于
   * 「这一次运行」，留到下一次会重复带给别人。
   */
  const [files, setFiles] = useState<Array<{ name: string; path: string }>>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  // 打开时取服务端示例：示例要和原语签名一起演进，写死在前端会烂掉
  useEffect(() => {
    if (!open || templateLoaded) return;
    let alive = true;
    api.get('/api/workflow/template')
      .then(r => r.json())
      .then(j => {
        if (!alive) return;
        const tpl = j?.template || FALLBACK_TEMPLATE;
        setTemplate(tpl);
        setSource(tpl);
        setTemplateLoaded(true);
      })
      .catch(() => {
        if (!alive) return;
        setTemplate(FALLBACK_TEMPLATE);
        setSource(FALLBACK_TEMPLATE);
        setTemplateLoaded(true);
        MessagePlugin.warning('示例拉取失败，已用本地简版示例');
      });
    return () => {
      alive = false;
    };
  }, [open, templateLoaded]);

  /** 内容仍是模板 → 挂「示例」徽标；用户改一个字就不是示例了 */
  const isSample = !!template && source === template;
  const lines = source.split('\n');

  /** 两层共用一个滚动位置：高亮层是被动的，跟着 textarea 走 */
  const syncScroll = (e: React.UIEvent<HTMLTextAreaElement>) => {
    const pre = preRef.current;
    if (!pre) return;
    pre.scrollTop = e.currentTarget.scrollTop;
    pre.scrollLeft = e.currentTarget.scrollLeft;
  };

  /* 代码区「下面还有」的渐隐开关。
   *
   * 不用 `useOverflowY`：它靠 MutationObserver 看子节点变化，而 <textarea>
   * 的内容是 value 属性、不是 DOM 子节点 —— 打字一个字都不会触发它，
   * 遮罩永远出不来（假阴性）。这里在内容/分区变化后自己量一次，再挂
   * 一个 resize 兜住窗口缩放（弹窗高度跟着视口走）。
   *
   * 判据是 scrollHeight > clientHeight：只有真的溢出才画，短内容末尾
   * 不会莫名其妙变虚。 */
  const [codeFade, setCodeFade] = useState(false);
  useEffect(() => {
    const measure = () => {
      const ta = taRef.current;
      if (ta) setCodeFade(ta.scrollHeight > ta.clientHeight + 2);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [source, tab]);

  /** 点成员 chip：在光标处插一条 assign，光标落在两个引号中间 */
  const insertAssign = (id: string) => {
    const ta = taRef.current;
    const snippet = `ctx.assign('${id}', '')`;
    if (!ta) {
      setSource(s => s + snippet);
      return;
    }
    const start = ta.selectionStart ?? source.length;
    const end = ta.selectionEnd ?? source.length;
    setSource(source.slice(0, start) + snippet + source.slice(end));
    requestAnimationFrame(() => {
      ta.focus();
      const caret = start + snippet.length - 2;
      ta.setSelectionRange(caret, caret);
    });
  };

  /** 选文件：只取路径。拿不到真实路径的（浏览器开发态）就按文件名记，不编造目录 */
  const addFiles = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    setFiles(prev => {
      const out = [...prev];
      for (const f of Array.from(list)) {
        const p = filePathOf(f);
        if (!p || out.some(x => x.path === p)) continue;
        if (out.length >= MAX_ATTACHMENTS) break;
        out.push({ name: f.name, path: p });
      }
      if (out.length === prev.length && list.length > 0 && prev.length >= MAX_ATTACHMENTS) {
        MessagePlugin.warning(`最多 ${MAX_ATTACHMENTS} 个附件`);
      }
      return out;
    });
  };

  const run = () => {
    if (!source.trim()) {
      MessagePlugin.warning('脚本不能为空');
      return;
    }
    onRun(source, files.length ? files : undefined);
    // 与输入区同一口径：发出去就清场
    setFiles([]);
  };

  return (
    <Dialog
      header="动态工作流"
      visible={open}
      onClose={onClose}
      closeBtn={<DialogCloseButton onClick={onClose} />}
      width={620}
      className="workflow-dialog"
      footer={
        <div className="flex items-center justify-between gap-3">
          <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            入口 <code className="opc-wf__file">export default async function run(ctx)</code>
          </span>
          <div className="flex gap-2">
            <TcButton onClick={onClose}>关闭</TcButton>
            <TcButton
              intent="primary"
              loading={running}
              disabled={!sessionId || memberIds.length === 0}
              onClick={run}
            >
              <Play size={14} className="mr-1" aria-hidden="true" />
              运行
            </TcButton>
          </div>
        </div>
      }
    >
      <div className="opc-wf" data-wf-root>
        <div className="opc-wf__lede">
          <AlignLeft size={14} aria-hidden="true" />
          <span>写一段脚本编排成员</span>
          <span className="opc-wf__dot">·</span>
          <span>每次调用都会以气泡出现在会话里</span>
        </div>

        <div className="opc-wf__tabs" role="tablist" aria-label="工作流面板">
          <button
            type="button"
            role="tab"
            className="opc-wf__tab"
            aria-selected={tab === 'script'}
            data-wf-tab="script"
            onClick={() => setTab('script')}
          >
            脚本
          </button>
          <button
            type="button"
            role="tab"
            className="opc-wf__tab"
            aria-selected={tab === 'api'}
            data-wf-tab="api"
            onClick={() => setTab('api')}
          >
            API 参考
          </button>
        </div>

        {tab === 'script' ? (
          <>
            <div className="opc-wf__editor">
              <div className="opc-wf__bar">
                <span className="opc-wf__file">run.ts</span>
                {isSample && (
                  <span className="opc-wf__sample" data-wf-sample>
                    示例 · 可自由修改
                  </span>
                )}
                <span className="opc-wf__spacer" />
                <button
                  type="button"
                  className="opc-wf__minibtn"
                  data-wf-clear
                  onClick={() => {
                    setSource('');
                    taRef.current?.focus();
                  }}
                >
                  清空
                </button>
                <button
                  type="button"
                  className="opc-wf__minibtn"
                  data-wf-sample-insert
                  disabled={!template}
                  onClick={() => {
                    setSource(template);
                    taRef.current?.focus();
                  }}
                >
                  插入示例
                </button>
              </div>

              <div className="opc-wf__code tc-scroll-fade" data-fade={codeFade ? '1' : '0'}>
                <pre ref={preRef} className="opc-wf__layer opc-wf__hi" aria-hidden="true" data-wf-highlight>
                  {lines.map((line, i) => (
                    <div className="opc-wf__cl" key={i}>
                      <span className="opc-wf__ln">{i + 1}</span>
                      <span className="opc-wf__tx">{line ? highlight(line) : '\u00a0'}</span>
                    </div>
                  ))}
                </pre>
                <textarea
                  ref={taRef}
                  className="opc-wf__layer opc-wf__ta"
                  data-wf-input
                  aria-label="工作流脚本"
                  spellCheck={false}
                  value={source}
                  placeholder="export default async function run(ctx) { … }"
                  onChange={e => setSource(e.target.value)}
                  onScroll={syncScroll}
                />
              </div>
            </div>

            <div className="opc-wf__chips">
              <span>可用成员</span>
              {memberIds.length === 0 && <span>（无）</span>}
              {memberIds.map((id, i) => (
                <button
                  key={id}
                  type="button"
                  className="opc-wf__chip"
                  data-wf-member={id}
                  data-tip={`在光标处插入 ctx.assign('${id}', '')`}
                  onClick={() => insertAssign(id)}
                >
                  {memberNames[i] || id}
                </button>
              ))}
            </div>

            {/* B8：附件。脚本用 ctx.attachments 看到它们，转发写法见 API 参考 */}
            <div className="opc-wf__chips" data-wf-attachments>
              <span>附件</span>
              <button
                type="button"
                className="opc-wf__chip"
                data-wf-attach-pick
                onClick={() => fileInputRef.current?.click()}
                data-tip="选择要带进这次运行的文件"
              >
                <Paperclip size={12} aria-hidden="true" />
                <span>选择文件</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={e => {
                  addFiles(e.target.files);
                  e.target.value = '';
                }}
                data-wf-attach-input
              />
              {files.map(f => (
                <span key={f.path} className="opc-wf__chip" data-wf-attachment={f.path}>
                  <span>{f.name}</span>
                  <button
                    type="button"
                    aria-label={`移除 ${f.name}`}
                    data-tip="移除"
                    onClick={() => setFiles(prev => prev.filter(x => x.path !== f.path))}
                    className="opc-wf__chipx"
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </span>
              ))}
              {files.length === 0 && <span>（可选）</span>}
            </div>
          </>
        ) : (
          <div className="opc-wf__api" data-wf-api>
            <table>
              <thead>
                <tr>
                  <th>原语</th>
                  <th>作用</th>
                </tr>
              </thead>
              <tbody>
                {PRIMITIVES.map(([sig, desc]) => (
                  <tr key={sig}>
                    <td>{sig}</td>
                    <td>{desc}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="opc-wf__api-foot">
              入口是 <code className="opc-wf__file">export default async function run(ctx)</code>。
              沙箱里没有 process / require / Buffer；每次调用有独立超时，整体的看门狗会兜底。
            </div>
          </div>
        )}
      </div>
    </Dialog>
  );
}
