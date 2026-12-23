# 我的任务清单（Tasklist）

个人任务管理网站：Express + SQLite（better-sqlite3），零构建步骤，单文件夹即可部署。
编辑部（Editorial）风格 UI：白纸黑墨 + 克莱因蓝信号色，直角网格排版。

## 功能

- 侧栏视图导航：今日 / 本周 / 积压 / 已完成 / 垃圾桶 / 考试安排 / 全部（带实时计数）；点 WEEK 自动切到日历周视图，其余自动切到列表视图
- 学期设置：配置学期第一天（教学周第 1 周的周一）与总周数（默认 20），学期名自动推导（起始日在上半年 → 上一学年第二学期，下半年 → 当学年第一学期）；刊头显示当前学期与教学周，考试视图按日期标注「第 N 教学周」，考试表单实时提示所选日期的周次；支持多学期并存（区间重叠校验）
- 考试安排模块：科目 / 任课老师 / 日期时间（默认 110 分钟，结束时间自动算，可反推时长）/ 校区与开课院系（可管理字典）/ 教室 / 监考身份（选「我是监考甲/乙」，只填另一位搭档姓名，可勾选「搭档是任课老师」自动带入）/ 提前到场分钟数；保存后自动同步生成监考任务（标题「监考（我/搭档）：科目」、截止=开考前 N 分钟、#考试 标签），改考试时间任务跟着改；删除考试可选是否连带任务进垃圾桶（均可撤销）
- 垃圾桶：删除任务先弹确认防误触，删除后进垃圾桶可恢复；彻底删除单条或清空垃圾桶均需二次确认；「清理已完成」同样移入垃圾桶（均可撤销）
- 刊头：期号与大字日期、细线完成率进度条、逾期计数
- 分节任务版面：按 逾期 / 今天 / 本周各日 / 更晚 / 无日期 / 已完成 分节，节内按优先级排序；也可切换 优先级 / 截止时间 / 创建时间 / 手动拖拽 平铺排序
- 快速录入栏：回车即添加，顺手选标签与优先级（标签库可在侧栏「管理 MANAGE」卡片中新增/重命名/删除，重命名与删除同步更新关联任务且可撤销）
- 任务行：直角复选框，勾选触发删除线 + 45% 透明度归档动画，5 秒撤销；单行元数据（P1 / #标签 / DUE 12/24 18:00 / 子任务进度）
- 右侧编辑抽屉（Inspector）：点击任务行滑出，可编辑标题、备注、标签、优先级、截止日期与时间、子任务清单，或删除任务（可撤销）
- 左侧日期时间线：逾期/日期/无日期分组导航，点日期筛选、点任务定位高亮、悬停预览详情
- 日历视图：月历（周一开头）展示每日任务，点某天查看/快速添加，支持翻月与跳回今天
- 标签筛选、一键清理已完成（均可撤销）
- 全局搜索：标题 / 备注 / 标签模糊匹配（`/` 或 `⌘K` 聚焦，250ms 防抖，实时结果计数）
- 键盘快捷键：`N` 新任务、`1-6`/`0` 切视图、`L`/`C` 切列表/日历、`S` 设置、`↑↓` 选择、`Space` 完成、`Enter` 编辑、`Esc` 逐层关闭弹窗
- 剩余时间提示：今天截止且设了时间的任务显示「剩 N 小时 / N 分钟 / 超时 N」（1 小时内蓝色加粗），每分钟自动刷新
- 草稿保护：快速录入内容存 localStorage，误刷新自动恢复；Inspector 有未保存修改时关闭需确认；视图/排序等偏好跨会话记忆
- 设置卡片（刊头「设置 SETTINGS」或按 `S`，屏幕居中弹出）：强调色（克莱因蓝/墨黑/砖红/森林绿）、界面密度（舒适/紧凑）、时间线默认态与悬停自动展开开关、启动视图/布局/排序、新任务默认优先级、撤销提示时长、归档动画开关、考试默认值（时长/提前到场/删除考试默认行为）；数据管理入口（学期/标签/校区院系字典）、导出与导入 JSON 备份（导入为全量覆盖恢复，保留 id 与考试-任务关联）、重置偏好；除导入外均存于本机 localStorage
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
| GET | `/api/tasks?status=all\|active\|done&tag=xxx&due=today\|week\|overdue\|none\|YYYY-MM-DD&sort=priority\|due\|created\|manual&q=关键词` | 细粒度筛选与排序（q 模糊匹配标题/备注/标签） |
| POST | `/api/tasks` | 新建 `{title, notes?, tag?, priority?, due_date?, due_time?, subtasks?}` |
| PUT | `/api/tasks/:id` | 更新（含勾选完成 `{done:1}`，仅接受白名单字段；`subtasks` 为 `[{text,done}]`） |
| POST | `/api/tasks/reorder` | 手动排序 `{ids:[...]}` |
| DELETE | `/api/tasks/:id` | 删除单条（软删除，移入垃圾桶） |
| POST | `/api/tasks/:id/restore` | 从垃圾桶恢复 |
| DELETE | `/api/tasks-done` | 清理所有已完成（移入垃圾桶） |
| DELETE | `/api/trash/:id` | 彻底删除单条（仅限垃圾桶内） |
| DELETE | `/api/trash` | 清空垃圾桶 |
| GET | `/api/exams?view=trash` | 考试列表（按日期时间排序） |
| POST | `/api/exams` | 新建考试（自动生成关联监考任务） |
| PUT | `/api/exams/:id` | 更新考试（同步任务标题/时间/优先级） |
| DELETE | `/api/exams/:id?task=1\|0` | 删除考试（软删除；task=1 连带任务进垃圾桶） |
| POST | `/api/exams/:id/restore` | 恢复考试 |
| DELETE | `/api/exams-trash/:id` · `/api/exams-trash` | 彻底删除单条 / 清空考试垃圾桶 |
| GET | `/api/options?kind=campus\|department` | 字典选项（含在用考试数） |
| POST | `/api/options` | 新增选项 `{kind,name}` |
| PUT | `/api/options/:kind/:name` | 重命名选项（同步关联考试） |
| DELETE | `/api/options/:kind/:name` | 删除选项（关联考试字段清空） |
| GET | `/api/semesters` | 学期列表（start_date 倒序） |
| POST | `/api/semesters` | 新增学期 `{start_date, weeks?}`（名称自动推导，区间重叠返回 409） |
| PUT | `/api/semesters/:id` | 修改学期起始日/周数（名称重算） |
| DELETE | `/api/semesters/:id` | 删除学期 |
| GET | `/api/tags` | 标签库（含未使用）及任务计数 |
| POST | `/api/tags` | 新增标签 `{name}`（重复返回 409） |
| PUT | `/api/tags/:name` | 重命名标签 `{name}`，同步更新关联任务 |
| DELETE | `/api/tags/:name` | 删除标签，关联任务标签清空 |
| POST | `/api/import` | 全量导入恢复：body 需含 `replace:true` 及导出的各表数据；事务内清空后按原 id 重插，保留考试-任务关联（缺失 `replace:true` 返回 400） |

## 注意

- 当前为单用户、无登录鉴权，建议只在内网使用，或放到 Nginx Basic Auth / 防火墙白名单之后。
- 如果以后需要公网多设备访问并加账号体系，可以再扩展（如接入 session/JWT）。
