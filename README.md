# 我的任务清单（Tasklist）

个人任务管理网站：Express + SQLite（better-sqlite3），零构建步骤，单文件夹即可部署。

## 功能

- 任务增删改查、勾选完成、一键清理已完成
- 标签分类（自动聚合已有标签，可按标签筛选）
- 三级优先级（高/中/低），列表按优先级排序
- 截止日期，逾期/今天截止高亮提醒
- 按 全部 / 进行中 / 已完成 过滤
- 日历视图：月历展示每日任务（按优先级着色），点某天查看/快速添加当天任务，支持翻月和跳回今天
- 移动端自适应

## 目录结构

```
tasklist/
├── server.js          # Express 服务 + REST API + SQLite 初始化
├── package.json
├── public/            # 前端静态页面（无框架，原生 JS）
│   ├── index.html
│   ├── style.css
│   └── app.js
├── data/              # SQLite 数据文件（运行时自动创建，备份/迁移只需拷这个目录）
├── Dockerfile
├── docker-compose.yml
└── deploy/tasklist.service   # systemd 模板（裸机部署用）
```

## 本地运行

```bash
cd tasklist
npm install
npm start          # 等价于 node server.js
```

看到 `Tasklist listening on http://localhost:3000` 即启动成功，浏览器访问 http://localhost:3000，按 `Ctrl+C` 停止。

端口被占用时换个端口启动：

```bash
PORT=8080 npm start    # 访问 http://localhost:8080
```

环境变量：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | 3000 | 监听端口 |
| `DATA_DIR` | `./data` | SQLite 数据目录 |

## 部署方案 A：Docker（推荐）

把整个 `tasklist/` 目录传到服务器，然后：

```bash
cd tasklist
docker compose up -d --build
```

- 访问 `http://服务器IP:3000`（对外端口在 `docker-compose.yml` 里改）
- 数据持久化在宿主机 `./data`，容器重建不丢数据
- 更新代码后：`docker compose up -d --build`
- 备份：直接打包 `data/` 目录即可

## 部署方案 B：裸机（Node.js 直跑）

服务器要求 Node.js ≥ 18。

```bash
cd tasklist
npm install --omit=dev
PORT=3000 node server.js     # 前台试跑，确认没问题后配 systemd
```

用 systemd 常驻（模板在 `deploy/tasklist.service`）：

```bash
sudo cp deploy/tasklist.service /etc/systemd/system/
# 编辑其中的 User 和 WorkingDirectory 为实际路径
sudo systemctl daemon-reload
sudo systemctl enable --now tasklist
```

也可以不用 systemd，改用 pm2：

```bash
npm i -g pm2
pm2 start server.js --name tasklist
pm2 save && pm2 startup
```

## 反向代理 + HTTPS（可选）

对外服务建议用 Nginx 反代并加上 HTTPS：

```nginx
server {
    listen 443 ssl;
    server_name your-domain.com;
    # ssl_certificate ...; ssl_certificate_key ...;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

## API 一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/tasks?status=all\|active\|done&tag=xxx` | 任务列表 |
| POST | `/api/tasks` | 新建 `{title, notes?, tag?, priority?, due_date?}` |
| PUT | `/api/tasks/:id` | 更新（含勾选完成 `{done:1}`） |
| DELETE | `/api/tasks/:id` | 删除单条 |
| DELETE | `/api/tasks-done` | 清理所有已完成 |
| GET | `/api/tags` | 已用标签及数量 |

## 注意

- 当前为单用户、无登录鉴权，建议只在内网使用，或放到 Nginx Basic Auth / 防火墙白名单之后。
- 如果以后需要公网多设备访问并加账号体系，可以再扩展（如接入 session/JWT）。
