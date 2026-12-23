# 我的任务清单（Tasklist）

个人任务管理网站：Express + SQLite（better-sqlite3），零构建，单文件夹即可部署。编辑部风格 UI：白纸黑墨 + 克莱因蓝信号色。

![网页样例](picture/overframe.png)

## 功能

- 任务管理：优先级、标签、截止日期/时间、子任务、备注；按 逾期 / 今天 / 本周 / 更晚 / 无日期 / 已完成 分节，支持手动拖拽排序
- 跨日任务：可设开始与截止日期，日历周视图以甘特条展示（可开关）
- 考试安排：录入考试自动生成监考任务，同步显示校区 / 教室 / 考试时间；支持学期与教学周
- 日历视图：月历 + 周历，点某天查看或快速添加
- 其他：全局搜索、键盘快捷键、垃圾桶可撤销、草稿保护、设置（强调色 / 偏好 / 数据导入导出）

## 目录结构

```
tasklist/
├── server.js          # Express 服务 + SQLite
├── public/            # 前端静态页面（原生 JS，无框架）
├── data/              # SQLite 数据（运行时自动创建，备份只需拷此目录）
├── Dockerfile
├── docker-compose.yml
└── deploy/tasklist.service
```

## 本地运行

```bash
cd tasklist
npm install
npm start          # 访问 http://localhost:3000
```

端口被占用时换端口：`PORT=8080 npm start`。环境变量：`PORT`（默认 3000）、`DATA_DIR`（默认 `./data`）。

## 部署

### Docker（推荐）

把整个 `tasklist/` 目录传到服务器，然后：

```bash
cd tasklist
docker compose up -d --build
```

- 访问 `http://服务器IP:3000`（对外端口在 `docker-compose.yml` 里改）
- 数据持久化在宿主机 `./data`，容器重建不丢数据
- 更新代码：`docker compose up -d --build`
- 开机自启：容器已设 `restart: unless-stopped`，再确保 Docker 服务自启：`sudo systemctl enable --now docker`

### 裸机（Node.js 直跑）

要求 Node.js ≥ 18：

```bash
cd tasklist
npm install --omit=dev
PORT=3000 node server.js   # 前台试跑，确认无误后配常驻
```

用 systemd 常驻（模板 `deploy/tasklist.service`）：

```bash
sudo cp deploy/tasklist.service /etc/systemd/system/
# 编辑其中的 User 和 WorkingDirectory 为实际路径
sudo systemctl daemon-reload
sudo systemctl enable --now tasklist   # enable = 开机自启
```

也可以改用 pm2：

```bash
npm i -g pm2
pm2 start server.js --name tasklist
pm2 save && pm2 startup   # 按提示执行输出的命令
```

### 反向代理 + HTTPS（可选）

对外服务建议用 Nginx 反代并加 HTTPS：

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

备份：无论哪种部署，数据都在 `data/` 目录，直接打包它即可。

## 注意

内置账号体系：注册需管理员设置的邀请码，数据按账号隔离。首次启动会自动创建管理员（默认用户名 `admin`、初始密码 `123456`，登录后请在「设置」中修改；可用 `ADMIN_USERNAME`/`ADMIN_PASSWORD` 环境变量覆盖）。建议只在内网使用，或放到 HTTPS / 防火墙白名单之后。
