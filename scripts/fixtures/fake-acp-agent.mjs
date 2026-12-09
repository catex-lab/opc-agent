/**
 * 假 ACP Agent（P2 闸门夹具）。
 *
 * 讲真实的换行分隔 JSON-RPC 2.0，行为由环境变量控制：
 *   FAKE_ACP_DIR         把收到的每一条报文追加到 <dir>/requests.jsonl（断言用）
 *   FAKE_ACP_CAPS        full（默认）| minimal —— 决定 loadSession / image /
 *                        embeddedContext 三项怎么声明
 *   FAKE_ACP_LOAD_FAIL   =1 时 session/load 回错误（验「接不回来就退回新建」）
 *   FAKE_ACP_PERMISSION  =1 时 session/prompt 里先发一条 session/request_permission，
 *                        等答复到达后才回 prompt 结果
 *
 * 刻意不实现 fs / terminal（我们声明为 false），收到就回 -32601。
 */
import fs from 'node:fs';

const dir = process.env.FAKE_ACP_DIR || process.cwd();
const logPath = `${dir}/requests.jsonl`;

const fullCaps = process.env.FAKE_ACP_CAPS !== 'minimal';
const loadFails = process.env.FAKE_ACP_LOAD_FAIL === '1';
const wantPermission = process.env.FAKE_ACP_PERMISSION === '1';
/** =1 时 prompt 只发一条 chunk 就永不回包（验「中止」路径） */
const hangPrompt = process.env.FAKE_ACP_HANG_PROMPT === '1';

const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const log = obj => {
  try {
    fs.appendFileSync(logPath, JSON.stringify(obj) + '\n');
  } catch {
    /* 目录不可写就静默：夹具不该因为日志失败而挂 */
  }
};

/** prompt 请求的 id：等审批答复到达后再回包 */
let pendingPromptId = null;

function notify(update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-sess-1', update } });
}

function answerPrompt(id) {
  send({
    jsonrpc: '2.0',
    id,
    result: { stopReason: 'end_turn', usage: { totalTokens: 7 } },
  });
}

function handle(msg) {
  log(msg);

  // 对端对我们发起的 request_permission 的答复
  if (msg.id !== undefined && !msg.method) {
    if (pendingPromptId !== null) {
      const pid = pendingPromptId;
      pendingPromptId = null;
      notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' after-approval' } });
      answerPrompt(pid);
    }
    return;
  }

  if (msg.id === undefined) {
    // 通知：session/cancel 之类，记日志即可
    return;
  }

  switch (msg.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: fullCaps,
            promptCapabilities: { image: fullCaps, embeddedContext: fullCaps },
          },
          agentInfo: { name: 'Fake ACP', version: '0.0.1' },
        },
      });
      return;

    case 'session/new':
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fake-sess-1' } });
      return;

    case 'session/load':
      if (loadFails) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'session not found' } });
        return;
      }
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;

    case 'session/prompt':
      notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello from fake acp' } });
      if (hangPrompt) return; // 永不回包：等对端 session/cancel
      if (wantPermission) {
        pendingPromptId = msg.id;
        send({
          jsonrpc: '2.0',
          id: 900,
          method: 'session/request_permission',
          params: {
            sessionId: 'fake-sess-1',
            toolCall: { toolCallId: 'tool-1', title: 'Bash', kind: 'execute', rawInput: { cmd: 'ls' } },
            options: [
              { optionId: 'opt-allow', name: '允许', kind: 'allow_once' },
              { optionId: 'opt-deny', name: '拒绝', kind: 'reject_once' },
            ],
          },
        });
        return;
      }
      answerPrompt(msg.id);
      return;

    default:
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `未实现：${msg.method}` } });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line));
    } catch {
      /* 非 JSON 行忽略 */
    }
  }
});
// 父进程关掉 stdin = 收工
process.stdin.on('end', () => process.exit(0));
