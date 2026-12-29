# 部署模板（opc-relay）

中继是**你自己的服务器上**跑的一个 Node 小程序：只做配对、转发、限流、离线队列，不存文件 / Key / 消息内容。
所有模板都要求 HTTPS/WSS（证书由 Caddy 或平台提供），**不要把明文 `ws://` 暴露到公网**。

## 环境变量

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `RELAY_ADMIN_TOKEN` | ✅ | — | 中继管理员令牌，只用于登记 OPC 设备 / 吊销远程端 / 查名单。建议 32 位以上随机串，存服务器环境变量，**不进 OPC 客户端配置** |
| `PORT` | | `8787` | 监听端口（`RELAY_PORT` 亦可） |
| `RELAY_HOST` | | `0.0.0.0` | 监听地址；裸机放 Caddy/Nginx 后面建议 `127.0.0.1` |
| `RELAY_DATA_DIR` | | `./data` | 只存 `devices.json`（设备登记）与 `clients.json`（远程端名单，令牌只存摘要） |
| `RELAY_MAX_QUEUE` | | `100` | OPC 离线时最多排队的命令数 |
| `RELAY_QUEUE_TTL_MS` | | `1800000` | 离线队列有效期（30 分钟） |
| `RELAY_COMMAND_TIMEOUT_MS` | | `30000` | OPC 在线时等待回应的超时 |
| `RELAY_RATE_LIMIT_MAX` | | `60` | 每个远程端每分钟命令上限 |

数据目录只有两份小 JSON：断电重启后设备登记与远程端名单不丢；配对码、会话票据、离线队列都在内存里，重启即清空（方案允许）。

## 方式一：Docker Compose + Caddy（推荐，自动 HTTPS）

```bash
cd relay/deploy
# 把 relay.example.com 解析到服务器后：
printf 'RELAY_DOMAIN=relay.example.com\nRELAY_ADMIN_TOKEN=%s\n' "$(openssl rand -hex 24)" > .env
docker compose --env-file .env up -d
curl -s https://relay.example.com/healthz
```

- `Caddyfile` 只做一件事：给 `${RELAY_DOMAIN}` 自动申请证书并反代到 `relay:8787`（WebSocket 自动透传）。
- 更新：`docker compose --env-file .env up -d --build`。
- OPC 设置页里填的中继地址：`https://relay.example.com`。

## 方式二：裸 VPS + systemd + Caddy/Nginx

```bash
# 1) 装程序（Node ≥22）
sudo useradd --system --home /var/lib/opc-relay --shell /usr/sbin/nologin opc-relay
sudo mkdir -p /opt/opc-relay /var/lib/opc-relay && sudo chown -R opc-relay:opc-relay /var/lib/opc-relay
sudo cp -r relay/* /opt/opc-relay/
cd /opt/opc-relay && sudo npm install --omit=dev --no-audit --no-fund

# 2) 写管理令牌（600 权限）
echo "RELAY_ADMIN_TOKEN=$(openssl rand -hex 24)" | sudo tee /etc/opc-relay.env
sudo chmod 600 /etc/opc-relay.env

# 3) systemd
sudo cp /opt/opc-relay/deploy/opc-relay.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now opc-relay
curl -s http://127.0.0.1:8787/healthz
```

反代示例（Caddy，自动 HTTPS）：

```
relay.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Nginx 记得给 `/opc`、`/client` 加 WebSocket 升级头（`proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`），并把 `client_max_body_size` 设为 `300k` 以上。

## 方式三：Railway（平台自带 HTTPS 域名）

1. 新建服务，仓库指向本目录（或把 `relay/` 推到自己的 Git 仓库）。
2. Railway 自动识别 Dockerfile：把 `deploy/Dockerfile` 作为构建文件（Build → Dockerfile Path = `relay/deploy/Dockerfile`，Context = `relay/`）。
3. 环境变量：`RELAY_ADMIN_TOKEN=<随机串>`、`RELAY_DATA_DIR=/data`（如需持久化卷，挂载 `/data`）。
4. 域名用 Railway 分配的 `https://<name>.up.railway.app` 即可（或绑定自定义域名）。

注意免费额度/休眠策略：休眠期间远程端连不上中继属正常，OPC 会在下次上线时自动重连。

## 方式四：Altare（单端口进程托管）

- 语言选 Node，启动命令 `node server.mjs`，工作目录指向 `relay/`，端口取平台注入的 `PORT`（中继已读 `PORT`）。
- 环境变量里配 `RELAY_ADMIN_TOKEN`；`RELAY_DATA_DIR` 指到平台允许持久化的目录（没有持久盘就接受「重启后重新登记设备」）。
- **边界**：Altare 条款禁止拿它当公共代理 / VPN 用。本中继是**自用转发**（只有你自己的 OPC 和你的远程端），不要把它当通用代理开放给别人；平台可能有闲置归档与每日签到保活，按平台要求操作。
- 平台若只给 HTTP 域名，请确认它同时支持 WebSocket 升级（`/opc` 需要）。

## 方式五：serv00（FreeBSD，无 Docker）

- serv00 是 FreeBSD，没有 Docker：直接上传 `relay/` 目录（至少 `server.mjs`、`lib/`、`package.json`），`npm install --omit=dev` 装 `ws`。
- 用平台给的 Node ≥22（`node -v` 确认）；`PORT` 用平台分配的端口，`RELAY_HOST=0.0.0.0`。
- 进程保活按 serv00 惯例（cron / 面板守护），**90 天未登录会回收账号**，记得定期登录保活。
- **边界**：serv00 条款禁止代理 / VPN 用途，同样只做自用中继；平台自带 HTTPS 入口时直接填 `https://<你的域名>`。

## 上线后自检

```bash
curl -s https://<你的中继>/healthz
# {"ok":true,"name":"opc-relay","version":"0.1.0","protocolVersion":1,...}

curl -s -o /dev/null -w '%{http_code}\n' https://<你的中继>/devices
# 401（没有管理员令牌）—— 正常

# 登记 OPC 设备（公钥由 OPC 生成，见 MUSE-CONNECT / 设置页说明）
curl -s -X POST https://<你的中继>/devices \
  -H "Authorization: Bearer $RELAY_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"deviceId":"my-opc","name":"家里的电脑","publicKey":"<OPC 公钥 base64>"}'
# {"ok":true,"device":{...}}
```

日志只记元数据（启动、连接、吊销、错误），**不记消息正文、不打印令牌**。
