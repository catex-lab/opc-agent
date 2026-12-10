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
 *   FAKE_ACP_CONFIG_MODELS =1 时 session/new 回一份带 provider 分组的 configOptions
 *                        （模拟 DSH 现场发现的路由），验端口的显式下发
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
const configModels = process.env.FAKE_ACP_CONFIG_MODELS === '1';
/** B4：=1 时在 initialize 里声明会话管理六项（默认不声明，与真实老实现一致） */
const sessionCaps = process.env.FAKE_ACP_SESSION_CAPS === '1';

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
            /* B4：`FAKE_ACP_SESSION_CAPS=1` 时声明会话管理六项（形状同 kimi 实测：
               空对象 = 有）。默认不声明 —— 「没声明」是绝大多数 ACP 实现的真实状态，
               而端口对未声明的 Agent 不许发 additionalDirectories（协议 MUST NOT）。 */
            ...(sessionCaps
              ? {
                  sessionCapabilities: {
                    list: {},
                    resume: {},
                    close: {},
                    delete: {},
                    fork: {},
                    additionalDirectories: {},
                  },
                }
              : {}),
          },
          agentInfo: { name: 'Fake ACP', version: '0.0.1' },
        },
      });
      return;

    case 'session/new': {
      const result = { sessionId: 'fake-sess-1' };
      if (configModels) {
        // DSH 实测形状：model 配置项下按 provider 分组，叶子 value 是
        // ["providerId","modelId"] 的 JSON 数组字符串。
        result.configOptions = [{
          id: 'model',
          name: 'model',
          options: [{
            group: 'sensenova',
            options: [{ name: 'deepseek-v4-flash', value: JSON.stringify(['sensenova', 'deepseek-v4-flash']) }],
          }],
        }];
      }
      send({ jsonrpc: '2.0', id: msg.id, result });
      return;
    }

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

    case 'session/set_config_option':
      // 真实 ACP Agent（DSH）确认模型切换成功；回显参数便于断言下发内容
      send({ jsonrpc: '2.0', id: msg.id, result: { configId: msg.params?.configId, value: msg.params?.value } });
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
