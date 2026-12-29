import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROTOCOL,
  validateFrame,
  exceedsFrameLimit,
  permissionForCommand,
  commandAllowed,
  normalizePermissions,
  isValidPermissions,
  normalizePairCode,
  isPairCodeFormat,
  opcHelloSigningString,
  makeResponseFrame,
  makeErrorResponseFrame,
  httpStatusForError,
} from '../lib/protocol.mjs';

test('协议常量：版本/白名单/权限/错误码自洽', () => {
  assert.equal(PROTOCOL.version, 1);
  assert.deepEqual([...PROTOCOL.kinds], ['command', 'event', 'response', 'ping', 'pong']);
  // 方案 §6 的 8 条白名单命令一条不多一条不少
  assert.deepEqual(Object.keys(PROTOCOL.commands).sort(), [
    'agents.list',
    'approval.respond',
    'chat.send',
    'group.send',
    'ping',
    'run.status',
    'run.stop',
    'runs.active',
  ]);
  for (const [type, need] of Object.entries(PROTOCOL.commands)) {
    assert.ok(PROTOCOL.permissions.includes(need), `${type} 的权限级 ${need} 必须在 permissions 里`);
  }
  assert.equal(PROTOCOL.commands['approval.respond'], 'approve');
  assert.equal(PROTOCOL.commands['chat.send'], 'dispatch');
  assert.equal(PROTOCOL.commands['agents.list'], 'read');
  // 配对码字母表 32 字符、去重、排除易混字符
  assert.equal(PROTOCOL.pairCodeAlphabet.length, 32);
  assert.equal(new Set(PROTOCOL.pairCodeAlphabet).size, 32);
  for (const ch of '01IO') assert.ok(!PROTOCOL.pairCodeAlphabet.includes(ch));
  for (const k of Object.keys(PROTOCOL.limits)) {
    assert.ok(typeof PROTOCOL.limits[k] === 'number' && PROTOCOL.limits[k] > 0, `limits.${k} 必须是正数`);
  }
  assert.equal(PROTOCOL.limits.queueTtlMs, 30 * 60_000);
  assert.equal(PROTOCOL.limits.pairCodeTtlMs, 10 * 60_000);
  assert.equal(PROTOCOL.limits.pairLockMs, 15 * 60_000);
  assert.equal(PROTOCOL.limits.ticketTtlMs, 60 * 60_000);
  assert.equal(PROTOCOL.limits.maxFrameBytes, 256 * 1024);
});

test('validateFrame：合法帧归一化（enc=null、payload 缺省为 {}）', () => {
  const ok = validateFrame({ v: 1, id: 'a1', kind: 'command', type: 'ping', ts: 1000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.frame.enc, null);
  assert.deepEqual(ok.frame.payload, {});
  assert.equal(ok.frame.v, 1);
});

test('validateFrame：版本不兼容明确报 unsupported_version，不静默降级', () => {
  const r = validateFrame({ v: 2, id: 'a1', kind: 'command', type: 'ping', ts: 1000, enc: null, payload: {} });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'unsupported_version');
  assert.match(r.message, /v2/);
  assert.match(r.message, /v1/);
});

test('validateFrame：各类坏帧都归到 bad_frame 且带人话原因', () => {
  const base = { v: 1, id: 'a1', kind: 'command', type: 'ping', ts: 1000, enc: null, payload: {} };
  const cases = [
    [null, 'null'],
    [[], 'array'],
    [{ ...base, v: '1' }, 'v 非整数'],
    [{ ...base, id: '' }, 'id 空'],
    [{ ...base, id: 'x'.repeat(65) }, 'id 过长'],
    [{ ...base, kind: 'bogus' }, 'kind 非法'],
    [{ ...base, type: '' }, 'type 空'],
    [{ ...base, ts: 0 }, 'ts 非正'],
    [{ ...base, enc: 'x25519' }, 'v1 enc 必须 null'],
    [{ ...base, payload: [] }, 'payload 非对象'],
    [{ ...base, replyTo: 123 }, 'replyTo 类型错'],
  ];
  for (const [raw, label] of cases) {
    const r = validateFrame(raw);
    assert.equal(r.ok, false, label);
    assert.equal(r.error, 'bad_frame', label);
    assert.ok(r.message.length > 0, label);
  }
});

test('validateFrame：保留未知扩展字段（为二期 enc 等演进留余地）', () => {
  const r = validateFrame({ v: 1, id: 'a1', kind: 'event', type: 'run.started', ts: 1000, enc: null, payload: {}, extraField: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.frame.extraField, 1);
});

test('命令白名单与权限映射：越权命令不放过', () => {
  assert.equal(permissionForCommand('chat.send'), 'dispatch');
  assert.equal(permissionForCommand('rm -rf'), null);
  const readOnly = { read: true, dispatch: false, approve: false };
  assert.equal(commandAllowed(readOnly, 'agents.list'), true);
  assert.equal(commandAllowed(readOnly, 'runs.active'), true);
  assert.equal(commandAllowed(readOnly, 'run.status'), true);
  assert.equal(commandAllowed(readOnly, 'ping'), true);
  assert.equal(commandAllowed(readOnly, 'chat.send'), false);
  assert.equal(commandAllowed(readOnly, 'group.send'), false);
  assert.equal(commandAllowed(readOnly, 'run.stop'), false);
  assert.equal(commandAllowed(readOnly, 'approval.respond'), false);

  const dispatch = { read: true, dispatch: true, approve: false };
  assert.equal(commandAllowed(dispatch, 'chat.send'), true);
  assert.equal(commandAllowed(dispatch, 'group.send'), true);
  assert.equal(commandAllowed(dispatch, 'run.stop'), true);
  assert.equal(commandAllowed(dispatch, 'approval.respond'), false);

  const approve = { read: true, dispatch: true, approve: true };
  assert.equal(commandAllowed(approve, 'approval.respond'), true);
  // 不在白名单里的 type 即使权限全开也拒绝
  assert.equal(commandAllowed(approve, 'fs.read'), false);
  assert.equal(commandAllowed(approve, 'shell.exec'), false);
  // 权限对象缺失 / 非布尔 true 一律不认
  assert.equal(commandAllowed(null, 'agents.list'), false);
  assert.equal(commandAllowed({ read: 'yes' }, 'agents.list'), false);
});

test('权限对象归一化与合法性', () => {
  assert.deepEqual(normalizePermissions({ read: true }), { read: true, dispatch: false, approve: false });
  assert.deepEqual(normalizePermissions(null), { read: false, dispatch: false, approve: false });
  assert.equal(isValidPermissions({ read: true, dispatch: false, approve: false }), true);
  assert.equal(isValidPermissions({ read: true, dispatch: false }), false);
  assert.equal(isValidPermissions({ read: 1, dispatch: false, approve: false }), false);
  assert.equal(isValidPermissions([]), false);
});

test('配对码归一化与格式校验', () => {
  assert.equal(normalizePairCode('abcd-efgh'), 'ABCDEFGH');
  assert.equal(normalizePairCode(' AB CD EF GH '), 'ABCDEFGH');
  assert.equal(normalizePairCode(null), '');
  assert.equal(isPairCodeFormat('ABCDEFGH'), true);
  assert.equal(isPairCodeFormat('ABCDEFG'), false);
  assert.equal(isPairCodeFormat('ABCDEFG0'), false, '0 不在字母表');
  assert.equal(isPairCodeFormat('ABCDEFGI'), false, 'I 不在字母表');
  assert.equal(isPairCodeFormat('ABCDEFGO'), false, 'O 不在字母表');
  assert.equal(isPairCodeFormat('abcdefgh'), false, '必须已归一化为大写');
  assert.equal(isPairCodeFormat(123), false);
});

test('握手签名串：格式固定，任何字段变化都会改变签名原文', () => {
  const s = opcHelloSigningString({ deviceId: 'dev-1', ts: 1700000000000, nonce: 'n-12345678' });
  assert.equal(s, 'opc-hello-v1\ndev-1\n1700000000000\nn-12345678');
  assert.notEqual(s, opcHelloSigningString({ deviceId: 'dev-2', ts: 1700000000000, nonce: 'n-12345678' }));
  assert.notEqual(s, opcHelloSigningString({ deviceId: 'dev-1', ts: 1700000000001, nonce: 'n-12345678' }));
  assert.notEqual(s, opcHelloSigningString({ deviceId: 'dev-1', ts: 1700000000000, nonce: 'n-12345679' }));
});

test('帧大小上限按 UTF-8 字节算', () => {
  assert.equal(exceedsFrameLimit('a'.repeat(100)), false);
  assert.equal(exceedsFrameLimit('a'.repeat(PROTOCOL.limits.maxFrameBytes)), false);
  assert.equal(exceedsFrameLimit('a'.repeat(PROTOCOL.limits.maxFrameBytes + 1)), true);
  // 多字节字符按字节计：每个汉字 3 字节
  assert.equal(exceedsFrameLimit('汉'.repeat(Math.ceil(PROTOCOL.limits.maxFrameBytes / 3))), true);
});

test('响应帧构造与错误码 → HTTP 状态码', () => {
  const ok = makeResponseFrame({ replyTo: 'req-1', type: 'ping', payload: { ok: true } });
  assert.equal(ok.kind, 'response');
  assert.equal(ok.replyTo, 'req-1');
  assert.equal(ok.enc, null);
  assert.equal(ok.v, 1);
  assert.ok(typeof ok.id === 'string' && ok.id.length > 0);

  const err = makeErrorResponseFrame({ replyTo: 'req-2', type: 'chat.send', error: 'forbidden_command', message: '无权限' });
  assert.deepEqual(err.payload, { ok: false, error: 'forbidden_command', message: '无权限' });
  assert.equal(validateFrame(err).ok, true, '错误响应帧本身也是合法帧');

  assert.equal(httpStatusForError('unauthorized'), 401);
  assert.equal(httpStatusForError('forbidden_command'), 403);
  assert.equal(httpStatusForError('not_found'), 404);
  assert.equal(httpStatusForError('pair_expired'), 410);
  assert.equal(httpStatusForError('rate_limited'), 429);
  assert.equal(httpStatusForError('pair_locked'), 429);
  assert.equal(httpStatusForError('frame_too_large'), 413);
  assert.equal(httpStatusForError('queue_full'), 503);
  assert.equal(httpStatusForError('opc_timeout'), 504);
  assert.equal(httpStatusForError('unsupported_version'), 400);
  assert.equal(httpStatusForError('unsupported'), 400);
  assert.equal(httpStatusForError('internal_error'), 500);
  // 所有错误码都在表里
  for (const code of PROTOCOL.errors) {
    assert.ok(typeof httpStatusForError(code) === 'number');
  }
});
