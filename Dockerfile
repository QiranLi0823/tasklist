FROM node:20-alpine

WORKDIR /app

# 先装依赖，利用构建缓存
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY server.js ./
COPY public ./public

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/app/data \
    TZ=Asia/Shanghai

VOLUME ["/app/data"]
EXPOSE 3000

CMD ["node", "server.js"]
