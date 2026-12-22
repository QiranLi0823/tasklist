# 我的任务清单（Tasklist）

个人任务管理网站：Express + SQLite（better-sqlite3），零构建步骤，单文件夹即可部署。
编辑部（Editorial）风格 UI：白纸黑墨 + 克莱因蓝信号色，直角网格排版。

## 功能

- 侧栏视图导航：今日 / 本周 / 积压 / 已完成 / 垃圾桶 / 全部（带实时计数）；点 WEEK 自动切到日历周视图，其余自动切到列表视图
- 垃圾桶：删除任务先弹确认防误触，删除后进垃圾桶可恢复；彻底删除单条或清空垃圾桶均需二次确认；「清理已完成」同样移入垃圾桶（均可撤销）
- 刊头：期号与大字日期、细线完成率进度条、逾期计数
- 分节任务版面：按 逾期 / 今天 / 本周各日 / 更晚 / 无日期 / 已完成 分节，节内按优先级排序；也可切换 优先级 / 截止时间 / 创建时间 / 手动拖拽 平铺排序
- 快速录入栏：回车即添加，顺手选标签与优先级（标签库可在侧栏「管理 MANAGE」卡片中新增/重命名/删除，重命名与删除同步更新关联任务且可撤销）
- 任务行：直角复选框，勾选触发删除线 + 45% 透明度归档动画，5 秒撤销；单行元数据（P1 / #标签 / DUE 12/24 18:00 / 子任务进度）
- 右侧编辑抽屉（Inspector）：点击任务行滑出，可编辑标题、备注、标签、优先级、截止日期与时间、子任务清单，或删除任务（可撤销）
- 左侧日期时间线：逾期/日期/无日期分组导航，点日期筛选、点任务定位高亮、悬停预览详情
- 日历视图：月历（周一开头）展示每日任务，点某天查看/快速添加，支持翻月与跳回今天
- 标签筛选、一键清理已完成（均可撤销）
- 移动端：侧栏折叠为顶部栏目条，行高 ≥48px，抽屉全屏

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
| GET | `/api/tasks?view=all\|today\|week\|backlog\|done\|trash` | 按视图取任务列表 |
| GET | `/api/tasks?status=all\|active\|done&tag=xxx&due=today\|week\|overdue\|none\|YYYY-MM-DD&sort=priority\|due\|created\|manual` | 细粒度筛选与排序 |
| POST | `/api/tasks` | 新建 `{title, notes?, tag?, priority?, due_date?, due_time?, subtasks?}` |
| PUT | `/api/tasks/:id` | 更新（含勾选完成 `{done:1}`，仅接受白名单字段；`subtasks` 为 `[{text,done}]`） |
| POST | `/api/tasks/reorder` | 手动排序 `{ids:[...]}` |
| DELETE | `/api/tasks/:id` | 删除单条（软删除，移入垃圾桶） |
| POST | `/api/tasks/:id/restore` | 从垃圾桶恢复 |
| DELETE | `/api/tasks-done` | 清理所有已完成（移入垃圾桶） |
| DELETE | `/api/trash/:id` | 彻底删除单条（仅限垃圾桶内） |
| DELETE | `/api/trash` | 清空垃圾桶 |
| GET | `/api/tags` | 标签库（含未使用）及任务计数 |
| POST | `/api/tags` | 新增标签 `{name}`（重复返回 409） |
| PUT | `/api/tags/:name` | 重命名标签 `{name}`，同步更新关联任务 |
| DELETE | `/api/tags/:name` | 删除标签，关联任务标签清空 |

## 注意

- 当前为单用户、无登录鉴权，建议只在内网使用，或放到 Nginx Basic Auth / 防火墙白名单之后。
- 如果以后需要公网多设备访问并加账号体系，可以再扩展（如接入 session/JWT）。
