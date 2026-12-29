# syntax=docker/dockerfile:1
# 构建上下文 = relay/ 目录：
#   docker build -f deploy/Dockerfile -t opc-relay .
FROM node:22-alpine

WORKDIR /app

# 唯一运行时依赖 ws（见 ../package.json）
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

COPY server.mjs ./
COPY lib ./lib

# 只存设备登记与远程端名单（不存消息内容 / 不存令牌明文）
ENV NODE_ENV=production \
    PORT=8787 \
    RELAY_HOST=0.0.0.0 \
    RELAY_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8787

RUN mkdir -p /data && chown -R node:node /app /data
USER node

CMD ["node", "server.mjs"]
