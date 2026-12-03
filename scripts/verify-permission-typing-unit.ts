/**
 * P0-1：权限审批快捷键的「打字让路」判据 —— 纯函数闸门。
 *
 * ## 为什么要单独一层
 *
 * `verify:a132-permission-dock.mjs` 的 [4b] 用 `page.locator('textarea').focus()`
 * 真聚焦后按 Enter。反探针实测：把 isTyping 退回「只看 e.target」的旧判据，
 * [4b] **仍然绿** —— 浏览器在这条路径上把 target 保留了 textarea，没暴露
 * 宿主重定。也就是说那条 UI 断言盖不到审计指出的真正场景：
 *
 *   键盘事件从 `t-chat-sender` 的两层 Shadow DOM 冒泡跨越边界后，
 *   `e.target` 被重定为宿主 `T-CHAT-SENDER`，真实焦点节点只在 composedPath 里。
 *
 * 真浏览器在跨 shadow 边界时是否重定取决于组件库版本与事件路径，不能靠
 * 「当前这版没复现」就认为安全。本闸门用合成事件精确构造那一格：
 *   target = T-CHAT-SENDER（宿主），composedPath = [textarea, host, body, document]
 * 旧判据必红、新判据必绿 —— 这是纯函数层能钉住、UI 层钉不住的契约。
 *
 * ## 反向探针
 *
 * 把 isTyping 改成 `return false`（或退回只看 tagName）重跑，前两组全红。
 */
import { isTyping } from '../src/components/PermissionDock.js';

let pass = 0;
let fail = 0;
const failures: string[] = [];
function ok(cond: boolean, label: string): void {
  if (cond) {
    pass++;
    console.log(`  ✓ ${label}`);
  } else {
    fail++;
    failures.push(label);
    console.log(`  ✗ ${label}`);
  }
}

/** 合成一个事件：target 是宿主，composedPath 给出跨 shadow 的真实节点链。 */
function event(targetTag: string, pathTags: string[], contentEditable = false): KeyboardEvent {
  const nodes = pathTags.map(tag => ({ tagName: tag, isContentEditable: contentEditable }));
  return {
    target: { tagName: targetTag, isContentEditable: false },
    composedPath: () => nodes,
  } as unknown as KeyboardEvent;
}

console.log('\n[1] 跨 Shadow DOM 边界：target 是宿主，焦点在 path 里的 textarea');
{
  // 审计原文场景：t-chat-sender 内两层 shadow，textarea 在 path 里
  ok(isTyping(event('T-CHAT-SENDER', ['TEXTAREA', 'T-CHAT-SENDER', 'BODY', 'DIV'])),
    '宿主 T-CHAT-SENDER + path 内有 TEXTAREA → 判为正在打字');
  ok(isTyping(event('T-CHAT-SENDER', ['INPUT', 'T-CHAT-SENDER', 'BODY'])),
    'path 内有 INPUT → 判为正在打字');
  ok(isTyping(event('T-CHAT-SENDER', ['DIV', 'T-CHAT-SENDER', 'BODY'], true)),
    'path 内有 contentEditable → 判为正在打字');
  ok(isTyping(event('T-CHAT-SENDER', ['SELECT', 'T-CHAT-SENDER', 'BODY'])),
    'path 内有 SELECT → 判为正在打字');
}

console.log('\n[2] 无 composedPath 时退回 target（能力降级，不把功能关掉）');
{
  const legacy = {
    target: { tagName: 'TEXTAREA', isContentEditable: false },
  } as KeyboardEvent; // 没有 composedPath
  ok(isTyping(legacy), '老环境只有 e.target 且是 TEXTAREA → 仍判为正在打字');
  const notTyping = { target: { tagName: 'DIV', isContentEditable: false } } as KeyboardEvent;
  ok(!isTyping(notTyping), 'target 是普通 DIV → 不判为打字');
}

console.log('\n[3] 肯定式反向：没有可编辑节点时绝不让路');
{
  ok(!isTyping(event('BODY', ['BODY', 'HTML', 'DIV'])),
    'path 里没有任何可编辑节点 → 不阻止审批快捷键');
  ok(!isTyping(event('T-CHAT-SENDER', ['T-CHAT-SENDER', 'BODY'])),
    'path 只有宿主本身 → 不误判为打字（旧判据会在这里假阴性）');
}

console.log(`\n=== P0-1 打字让路判据：${pass}/${pass + fail} 通过 ===`);
if (fail) {
  console.log(`失败项：\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
