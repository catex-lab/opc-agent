#!/usr/bin/env node
/**
 * 假 Codex app-server（闸门专用）。
 *
 * 为什么要假的：真 app-server 要 OpenAI 凭据与真实额度，闸门不能依赖它；
 * 而且「审批往返」「turn/interrupt」「willRetry」这些分支在真机上很难稳定
 * 复现。这里按 `codex app-server generate-ts` 生成的协议绑定逐条对形状，
 * 线格式与真实服务一致（JSONL、响应只有 id/result、无 jsonrpc 字段）。
 *
 * 环境变量：
 *   FAKE_CODEX_DIR        收到的请求逐行 append 到 <dir>/requests.jsonl
 *   FAKE_CODEX_MODE       ok（默认）| fail | approval | hang | retry | resume-fail
 *   FAKE_CODEX_DELTA_MS   每个增量之间的间隔（默认 0）
 *
 * 只实现端口用到的那些方法；其余一律回 -32601，让「端口发了不该发的方法」
 * 在闸门里立刻暴露，而不是被假服务端默默容忍。
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const MODE = process.env.FAKE_CODEX_MODE || 'ok';
const DIR = process.env.FAKE_CODEX_DIR || '';
const DELTA_MS = Number(process.env.FAKE_CODEX_DELTA_MS || 0);

let threadSeq = 0;
const threadId = 'thread-fake-1';
const resumeThreadId = 'thread-resumed-1';
let activeThread = '';
let turnSeq = 0;
let pendingApproval = null;

function log(obj) {
  if (!DIR) return;
  try {
    fs.appendFileSync(path.join(DIR, 'requests.jsonl'), JSON.stringify(obj) + '\n');
  } catch {
    /* 目录没建好就算了 */
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function notify(method, params) {
  send({ method, params });
}

function requestFromServer(method, params) {
  const id = 9000 + Math.floor(Math.random() * 1000);
  return new Promise(resolve => {
    pendingApproval = { id, resolve };
    send({ id, method, params });
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try {
    msg = JSON.parse(t);
  } catch {
    return;
  }
  log(msg);
  // 客户端对我们的响应（审批答复）
  if (msg.id !== undefined && !msg.method) {
    if (pendingApproval && pendingApproval.id === msg.id) {
      const { resolve } = pendingApproval;
      pendingApproval = null;
      resolve(msg.result);
    }
    return;
  }
  void handle(msg);
});

async function handle(msg) {
  const { id, method, params = {} } = msg;
  switch (method) {
    case 'initialize':
      send({
        id,
        result: {
          userAgent: 'fake-codex/0.0.0 (test)',
          codexHome: DIR || process.cwd(),
          platformFamily: 'windows',
          platformOs: 'windows',
        },
      });
      return;

    case 'thread/start': {
      threadSeq += 1;
      activeThread = threadSeq === 1 ? threadId : `${threadId}-${threadSeq}`;
      send({
        id,
        result: {
          thread: { id: activeThread },
          model: params.model || 'fake-model',
          modelProvider: 'openai',
          serviceTier: null,
          disabledPluginIds: [],
          cwd: params.cwd || process.cwd(),
          instructionSources: [],
          approvalPolicy: params.approvalPolicy || 'never',
          approvalsReviewer: 'user',
          sandbox: { type: 'readOnly', networkAccess: false },
          reasoningEffort: null,
        },
      });
      notify('thread/started', { thread: { id: activeThread } });
      return;
    }

    case 'thread/resume': {
      if (MODE === 'resume-fail') {
        send({ id, error: { code: -32000, message: 'thread not found' } });
        return;
      }
      activeThread = params.threadId || resumeThreadId;
      send({
        id,
        result: {
          thread: { id: activeThread },
          model: params.model || 'fake-model',
          modelProvider: 'openai',
          serviceTier: null,
          disabledPluginIds: [],
          cwd: params.cwd || process.cwd(),
          instructionSources: [],
          approvalPolicy: params.approvalPolicy || 'never',
          approvalsReviewer: 'user',
          sandbox: { type: 'readOnly', networkAccess: false },
          reasoningEffort: null,
        },
      });
      return;
    }

    case 'turn/start': {
      turnSeq += 1;
      const turnId = `turn-${turnSeq}`;
      send({
        id,
        result: { turn: { id: turnId, status: 'inProgress', items: [] } },
      });
      void runTurn(turnId);
      return;
    }

    case 'turn/interrupt': {
      send({ id, result: {} });
      notify('turn/completed', {
        threadId: activeThread,
        turn: { id: params.turnId || 'turn-x', status: 'interrupted', error: null, durationMs: 1 },
      });
      return;
    }

    default:
      send({ id, error: { code: -32601, message: `未实现的方法：${method}` } });
  }
}

async function runTurn(turnId) {
  const base = { threadId: activeThread, turnId };

  notify('turn/started', { ...base, turn: { id: turnId, status: 'inProgress' } });

  if (MODE === 'hang') {
    // 什么都不发：端口必须一直等，由 Supervisor 的空闲窗口发现
    return;
  }

  if (MODE === 'retry') {
    notify('error', {
      ...base,
      error: { message: '限流，稍后重试', codexErrorInfo: null },
      willRetry: true,
    });
    // 重试之后正常结束
  }

  if (MODE === 'fail') {
    notify('error', {
      ...base,
      error: { message: '模拟失败：额度不足', codexErrorInfo: 'usageLimitExceeded' },
      willRetry: false,
    });
    notify('turn/completed', {
      ...base,
      turn: {
        id: turnId,
        status: 'failed',
        error: { message: '模拟失败：额度不足', codexErrorInfo: 'usageLimitExceeded' },
        durationMs: 5,
      },
    });
    return;
  }

  // 工具：命令执行（started → outputDelta → completed）
  notify('item/started', {
    ...base,
    startedAtMs: Date.now(),
    item: { type: 'commandExecution', id: 'item-cmd-1', command: 'echo hi', cwd: process.cwd(), status: 'inProgress' },
  });
  // no-delta：模拟老版本服务端不发增量，只靠 item/completed 里的整段兜底
  if (MODE !== 'no-delta') {
    notify('item/commandExecution/outputDelta', { ...base, itemId: 'item-cmd-1', delta: 'hi\n' });
  }
  notify('item/completed', {
    ...base,
    item: {
      type: 'commandExecution',
      id: 'item-cmd-1',
      command: 'echo hi',
      cwd: process.cwd(),
      status: 'completed',
      aggregatedOutput: 'hi\n',
      exitCode: 0,
    },
  });

  if (MODE === 'approval') {
    // 服务端 → 客户端审批请求：端口必须回 { decision }
    const res = await requestFromServer('item/commandExecution/requestApproval', {
      kind: 'command',
      threadId: activeThread,
      turnId,
      itemId: 'item-cmd-1',
      startedAtMs: Date.now(),
      environmentId: null,
      command: 'rm -rf build',
      cwd: process.cwd(),
      reason: '需要删除构建产物',
    });
    log({ approvalResult: res });
  }

  // 正文增量
  const chunks = ['你', '好', '，', '这是假服务端'];
  for (const delta of chunks) {
    notify('item/agentMessage/delta', { ...base, itemId: 'item-msg-1', delta });
    if (DELTA_MS > 0) await sleep(DELTA_MS);
  }

  // 思考摘要
  if (MODE !== 'no-delta') {
    notify('item/reasoning/summaryTextDelta', { ...base, itemId: 'item-r-1', delta: '先看一眼目录', contentIndex: 0 });
  }
  notify('item/completed', {
    ...base,
    item: { type: 'reasoning', id: 'item-r-1', summary: ['先看一眼目录'], content: [] },
  });

  notify('turn/completed', {
    ...base,
    turn: {
      id: turnId,
      status: 'completed',
      error: null,
      durationMs: 12,
      usage: { input_tokens: 100, output_tokens: 20 },
    },
  });
}
