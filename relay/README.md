# opc-relay —— OPC 远程中继（用户自带服务器）

方案原文：`E:/aiapp/opc/REMOTE-RELAY-BYOS-DESIGN-2026-12-28.md`（批次 1 交付物）。

用户在**自己的服务器**（Altare / serv00 / Railway / VPS / 家里小主机，免费付费不限）上跑这个中继程序；
本地 OPC 主动外连中继保持长连接；手机 Muse（或 3D 办公室页面）连中继发指令；指令转发到本地 OPC 执行，
文件、Key、登录态全部留在本地，结果原路返回。

```
手机 Muse ──HTTPS/WSS──▶ 用户的中继服务器 ──WSS 长连接──▶ 本地 OPC ──▶ 本地 Agent
   ▲                        （只转发，不存文件/Key）              │
   └──────────────────── 结果 / 进度 / 审批卡 ◀───────────────────┘
```

**边界**（方案 §1）：不做官方云、不做账号体系、不做计费、不做云端运行器、不开放任意文件读写 / 任意 shell。
远程能力只有方案 §6 的白名单命令（见下）。

## 1. WS 选型（方案 §12.1）

| 端 | 选型 | 理由 |
|---|---|---|
| 中继 `relay/` | **`ws`（唯一运行时依赖，零传递依赖）** | Node 22 没有内置 WebSocket 服务端；不自研 RFC 6455（分片/背压/关闭码容易出坑）。`ws` 成熟、帧语义清晰、体积小，部署时 `npm install --omit=dev` 即可 |
| 本地 OPC 客户端（批次 2） | **Node 22 内置全局 `WebSocket`（undici）** | 主仓库**零新增依赖**：不动 `package-lock` / `THIRD-PARTY-LICENSES.txt` / asar 打包清单；认证走首帧 `opc.hello` 签名（不依赖自定义请求头），内置客户端够用 |

## 2. 目录

```
relay/
  server.mjs          入口：HTTP 路由 + WSS /opc + WSS /client + 心跳 + 清理定时器
  lib/
    protocol.mjs      帧协议 v1（常量 / 校验 / 权限映射 / 签名串 / 配对码格式）
    store.mjs         devices.json + clients.json 持久化（令牌只存 sha256 摘要）
    pairing.mjs       配对码（摘要）、锁定、访问令牌、1 小时会话票据、吊销
    queue.mjs         离线队列 + 幂等缓存（按 clientId + frame.id）
    ratelimit.mjs     滑动窗口限流（默认 60 命令/分钟/远程端）
    hub.mjs           OPC 连接登记、每设备事件环（seq）、长轮询、/client 推送
  deploy/             Dockerfile / docker-compose+Caddy / systemd / 各平台说明
  test/               node:test 自动化测试（47 项：协议/配对/队列/端到端）
```

协议在两边各有一份镜像：`relay/lib/protocol.mjs`（本目录，JS）与主仓库 `shared/remote-relay.ts`（TS）。
`scripts/verify-remote-relay.ts` 逐字段比对两者并跑本目录测试，改一边忘改另一边会判红。

## 3. 帧协议 v1（方案 §5）

```json
{
  "v": 1,
  "id": "uuid",
  "kind": "command | event | response | ping | pong",
  "type": "agents.list | chat.send | group.send | run.status | run.stop | approval.respond | ...",
  "ts": 1767000000000,
  "enc": null,
  "payload": {},
  "replyTo": "（仅 response：被回应帧的 id）"
}
```

- `id` 全局唯一；重复 `id` 在**中继与 OPC 双侧幂等去重**（中继按 `clientId + id` 缓存结果 30 分钟）。
- `v` 不兼容：握手阶段明确回 `unsupported_version` 并断开，不静默降级。
- 未知 `type`：回 `unsupported`，不崩连接、不转发。
- 帧大小上限 256KB；`enc` 字段为二期端到端加密预留，v1 必须为 `null`。
- 事件帧：`run.started / run.progress / run.finished / approval.requested / agent.status`（OPC → 远程端）；
  `pair.created / client.revoked` 是中继 → OPC 的管理通知（同走 event 帧）。**不转发 SSE 原帧**。

### 白名单命令（方案 §6，全部能力）

| 命令 | 权限级 | 说明 |
|---|---|---|
| `agents.list` | read | Agent 名册精简字段 |
| `runs.active` | read | 活跃 run 快照 |
| `run.status` | read | 状态 / 进度摘要 / 最终答复 |
| `ping` | read | 连通性与版本协商 |
| `chat.send` | dispatch | 单聊派活（返回 sessionId + runId，异步） |
| `group.send` | dispatch | 群聊派活 |
| `run.stop` | dispatch | 按 runId 中止 |
| `approval.respond` | approve | 放行 / 拒绝权限请求 |

明确**不开放**：文件读写、任意 shell、改设置、改模型通道/Key、装卸 Agent、读历史会话全文。

## 4. 配对与安全模型（方案 §4）

1. **登记设备**：部署时设 `RELAY_ADMIN_TOKEN`；管理员令牌调 `POST /devices` 登记 OPC 的 Ed25519 公钥（`deviceId` + `publicKey`）。管理员令牌只存中继环境变量，**不进 OPC 配置**。
2. **OPC 长连接**：`WSS /opc`，首帧必须是 `opc.hello`：`{deviceId, ts, nonce, sig}`，`sig = Ed25519("opc-hello-v1\n<deviceId>\n<ts>\n<nonce>")`。中继校验：设备已登记、公钥匹配、时间戳偏差 ≤5 分钟、nonce 未用过（防重放）、签名正确；10 秒内未完成握手断开（4400）。
3. **配对码**：OPC 设置页生成 8 位码（字母表去掉 `0/O/1/I`，10 分钟过期、单次使用），**只把 sha256 摘要**通过 `pair.create` 发给中继；中继内存态保存，成功配对即删，过期回 `pair_expired`。
4. **换令牌**：远程端 `POST /pair {code, clientName, clientType}` → 长期访问令牌（可吊销；中继只存摘要，**明文只在响应里出现一次**）。
5. **换票据**：`POST /session`（Bearer 访问令牌）→ 1 小时会话票据；`/command`、`/events`、`WSS /client` 都认票据。
6. **吊销**：管理员 `POST /clients/:id/revoke`，或 OPC 经长连接发 `client.revoke`；立即删票据、关 `/client` 连接、通知 OPC（`client.revoked` 事件）。
7. **防滥用**：同来源 IP 连续 5 次配对失败 → 锁 15 分钟（锁定期内正确码也拒，`pair_locked`）；单远程端 60 命令/分钟（`rate_limited`）；帧 ≤256KB（`frame_too_large`）；离线队列有上限（`queue_full`）。
8. **不落盘消息内容**：`RELAY_DATA_DIR` 只有 `devices.json` 与 `clients.json`（令牌摘要、权限、吊销态）；配对码 / 票据 / 队列都在内存。

> 权限三开关（read / dispatch / approve）默认全关、逐项开启；中继严格按位校验，不隐含升级
> （例如只有 dispatch 没有 read 时 `chat.send` 可用、`agents.list` 不可用——OPC 设置页应在开启派活时一并勾上只读）。

## 5. 接口一览

| 方法与路径 | 鉴权 | 说明 |
|---|---|---|
| `GET /healthz` | 无 | `{ok, name:"opc-relay", version, protocolVersion:1, time}` |
| `POST /devices` | 管理员 | 登记 / 更新 OPC 设备公钥 |
| `GET /devices` | 管理员 | 设备列表 |
| `GET /clients` | 管理员 | 远程端列表（不含令牌） |
| `POST /clients/:id/revoke` | 管理员 | 吊销远程端（幂等） |
| `POST /pair` | 配对码 | `{code, clientName, clientType}` → `{accessToken, clientId, permissions, deviceId, client}` |
| `POST /session` | 访问令牌 | → `{ticket, expiresAt, clientId, deviceId, permissions}` |
| `POST /command` | 票据 | 请求体 = command 帧。在线：200 + response 帧；离线：202 `{ok:true, queued:true, id, expiresAt}` |
| `GET /command/:id` | 票据 | `{ok:true, status:"pending"|"done", response?}`（完成结果保留 30 分钟） |
| `GET /events?after=<seq>&wait=<ms≤25000>` | 票据 | 长轮询：`{ok, events:[{seq, frame}], nextSeq, reset}` |
| `WSS /opc` | `opc.hello` 首帧 | OPC 长连接：收 command 帧、回 response 帧、推 event 帧；中继每 25s 发 ping |
| `WSS /client?ticket=...` | 票据 | 远程端长连接（办公室页面）：收 event 帧、发 command 帧、收 response 帧 |

事件过滤：`approval.requested` 只发给有 `approve` 权限的远程端，其余事件要 `read`；设备之间事件隔离。

## 6. 离线与队列（方案 §5.4）

- OPC 离线时远程命令入队（TTL 30 分钟，默认上限 100 条），`POST /command` 返回 202；远程端用 `GET /command/:id` 轮询。
- OPC 重连并完成握手后，按入队顺序投递；OPC 断线时已发出未回应的命令放回队列（保持原顺序）重投，靠 `id` 幂等去重。
- 过期条目回 `opc_offline_expired`；在线等待回应超时回 `opc_timeout`（HTTP 504）。

## 7. 运行与测试

```bash
# 本地跑中继（开发/自测）
cd relay
RELAY_ADMIN_TOKEN=<你的管理令牌> RELAY_DATA_DIR=./data node server.mjs

# 自动化测试（47 项：协议校验 / 配对锁定过期 / 队列 / 端到端）
node --test "test/*.test.mjs"
```

部署模板见 [`deploy/README.md`](deploy/README.md)（Docker Compose + Caddy / 裸 VPS systemd / Railway / Altare / serv00）。

## 8. 批次状态

- **批次 1（本目录）**：中继程序 + 帧协议 + 配对/令牌/票据/锁定 + 离线队列 + 限流 + 部署模板 + 自动化测试。✅
- 批次 2：主仓库 `server/remote-relay/` 客户端 + 管理 API + 设置页「远程访问」+ 审计日志（待开工）。
- 批次 3：`approval.respond` / `group.send` / 事件推送联调 + 办公室协议文档。
- 批次 4：Muse 接入包 `docs/remote-relay/MUSE-CONNECT.md` + 各平台模板实测记录。
