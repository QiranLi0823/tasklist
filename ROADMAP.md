# TASKLIST 迭代路线图（ROADMAP）

> **当前版本** v0.2.0（beta） ｜ **文档更新** 2026-12-25 ｜ **代码基线** `cfb740b`（main）
> 本文件用于记录后续迭代计划与完成进度。每完成一项，把 `[ ]` 改成 `[x]` 并在文末「已完成记录」补一行。

---

## 进度总览

| 阶段 | 范围 | 条目 | 已完成 | 进度 | 状态 |
|---|---|---:|---:|---:|---|
| P0 | 缺陷修复（数据正确性） | 6 | 6 | 100% | ✅ 已完成 2026-12-24 |
| P1 | 工程护栏 + 高杠杆改造 | 6 | 4 | 67% | 🔧 进行中 |
| P2 | 结构性还债 | 5 | 0 | 0% | ⏳ 未开始 |
| P3 | 产品功能 | 7 | 0 | 0% | ⏳ 未开始 |

**总体判断：** 项目已过「能用」阶段。当前最该做的不是加功能，而是先修缺陷、补测试护栏，再谈功能扩展。
**如果只做三件事：** ~~P0 全部（1 天）~~ ✅ → ~~后端测试 + CI（2 天）~~ ✅ → ~~/api/bootstrap 聚合接口（1 天）~~ ✅。

---

## 一、P0 · 缺陷修复（1 周内） ✅ 已完成 2026-12-24

小成本、高确定性，且多数属于「数据会出错」而非「体验不好」。

### 1.1 JSON body 上限导致大备份导入失败 `S` ✅

- [x] `server.js:272` → `express.json({ limit: '10mb' })`
- [x] 错误处理改用 `res.status(Number(err.status || err.statusCode) || 500)`，保留 413/404 等真实状态码

**问题：** `express.json()` 默认 body 上限 100kb；导出用 `JSON.stringify(payload, null, 2)`（缩进使体积近乎翻倍），`data/tasks.db` 现已 90KB，数据一多导入必然 413。且错误中间件写死 500，前端只看到一句 `request entity too large` 的 500。

### 1.2 前后端「今天」相差一天 `S` ✅

- [x] `Dockerfile` 增加 `ENV TZ=Asia/Shanghai`；`docker-compose.yml` 增加 `TZ=${TZ:-Asia/Shanghai}`（可覆盖）
- [x] 根治方案：`/api/tasks` 接受可选 `?today=YYYY-MM-DD`（正则校验后优先采用），`weekRange(base)` 参数化；前端 `refresh()` 始终带上浏览器日期

**问题：** `localToday()` 用**服务器**时区，Docker 默认 UTC；前端 `todayStr()` 用**浏览器**时区（UTC+8）。北京时间 08:00 之前两者相差一天 → 今日视图、逾期判定、周区间（`weekRange()` vs `weekEndStr()`）全部漂移。
**实现：** 新增 `resolveToday(req)`，`/api/tasks` 的 `today` 与周区间改由它推导；非法值（如 `?today=garbage`）自动回退服务器日期，不进 SQL 拼接。

### 1.3 `exams.task_id` 悬空引用 `S` ✅（外键推迟至 2.5）

- [x] `DELETE /api/trash/:id`、`DELETE /api/trash` 改为事务：删任务的同时把指向它的 `exams.task_id` 置空
- [x] 迁移块补一条幂等清理，修掉历史遗留的悬空引用（实测清掉 2 条）
- [x] `exams.task_id` 加外键 `REFERENCES tasks(id) ON DELETE SET NULL` + `PRAGMA foreign_keys = ON` —— 已于 2026-12-25 随 2.5 一并完成（两次表重建合并成一次）

**问题：** 表间无外键，全靠代码维护。彻底删除任务后，考试表单仍显示「已关联任务 #123」，点「关联任务」静默无反应（`app.js` 直接 `return`）。

### 1.4 改密码不踢掉其他设备 `S` ✅

- [x] 自助改密：`DELETE FROM sessions WHERE user_id = ? AND token != ?` —— 保留当前设备，踢掉其他所有设备
- [x] 管理员代改（`PUT /api/admin/users/:id/password`）：`DELETE FROM sessions WHERE user_id = ?` —— 该账号全部会话失效，需重新登录

**问题：** 只更新 hash 与 salt，旧 token 在 30 天内依然有效。而改密码最常见的动机恰恰是「怀疑别人登录过」。

### 1.5 「今日」计数口径不一致 `S` ✅

- [x] 把 `done` 过滤从各 `due` 分支抽出、统一一处下发：显式 `status` 优先，只带 `due` 而未指定 `status` 时默认 `done = 0`

**问题：** 根因比预想的小 —— `due=today` / `due=week` / `due=none` 三个分支都漏了 `done = 0`，只有 `due=overdue` 有。所以点时间线「今天」节点会把已完成任务一起返回，而节点上显示的是待办数。本次一并修掉 `due=week`、`due=none` 两个同源问题。

### 1.6 `sessions` 过期行永久堆积 `S` ✅

- [x] 建表块补 `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`
- [x] `ensureAdmin()` 之后清理 `expires_at < now` 的行（`expires_at` 由 `createSession` 以 ISO 串写入，与 `requireAuth` 的比较口径一致）

### 验证记录（2026-12-24）

改动无法在本机直接跑（项目 `node_modules` 里是 macOS 版 better-sqlite3，Linux 沙箱加载会 `invalid ELF header`），因此把项目复制到沙箱 `/tmp` 装依赖、用**真实 `tasks.db` 的副本**起服务，测完销毁副本，未污染项目目录。

| 验证项 | 结果 |
|---|---|
| `node --check server.js` / `public/app.js` | 通过 |
| 200KB body 上传 | 修复前 413 → 修复后 **201**；同名再建返回 409（证明真的写进去了） |
| 11MB body 上传 | **413**（证明 10mb 上限生效，不是无限放行） |
| `POST {}` / `GET /api/nope` / 无 cookie | 400 / 404 / 401，状态码均真实（不再一律 500） |
| `?today=2030-06-06` vs 不带参数 | 14 条 vs 5 条 → 参数被采用；`?today=garbage` → 5 条（回退正确） |
| `?view=week&today=2020-01-01` vs `2020-03-01` | 1 条 vs 0 条 → 周区间随 `today` 正确推导 |
| `due=2020-01-02` 标记完成后 | 修复前 1 条 → 修复后 **0 条**；`status=done&due=...` 仍返回 1 条 |
| 考试关联任务被彻底删除 | `exam.task_id` → **null** |
| 历史悬空引用 | 2 条 → **0 条** |
| 改密后 cookie A / cookie B | 200 / **401**（当前设备保留，其他设备被踢） |
| `sessions` 索引 | `idx_sessions_user` 已创建 |

---

## 二、P1 · 工程护栏 + 高杠杆改造（1–2 周）

### 2.1 后端单元测试 + CI `M` ⭐ 最优先 ✅ 已完成 2026-12-24

- [x] 用 `node:test` 覆盖纯函数：`validate()`、`validateExam()`、`examTaskDue()`、`examTaskTitle()`、`semesterName()`、`semesterOverlap()`、`normalizeSubtasks()`、`addDaysSrv()`、`timeToMin()`/`minToTime()`、`weekRange()`、`resolveToday()`、`hashPassword()`、`validTagName()`、`publicUser()`、`parseCookies()`、字段白名单常量
- [x] API 层集成测试：注册/登录/登出、管理员权限、任务与考试的 CRUD、软删除与恢复、手动排序、搜索转义、标签/字典/学期、导入覆盖、管理员删账号
- [x] P0 六项修复全部钉成回归用例（`[P0-1.1]`~`[P0-1.5]` 命名的 5 个用例）
- [x] `package.json` 加 `test` 脚本；`.github/workflows/ci.yml` 在 push/PR 跑 `npm ci` + `npm test`（Node 20.x / 22.x 矩阵）
- [ ] ESLint 纳入 CI —— 归入 2.2 一起做

**实现要点：**
- `server.js` 末尾加 `module.exports`（导出 `app`、`db` 与全部工具函数），并把 `app.listen` 包进 `if (require.main === module)` —— `npm start` 行为不变，测试可 `require` 而不占端口。
- 测试用 `process.env.DATA_DIR = fs.mkdtempSync(...)` 指向临时库，**不碰真实 `data/tasks.db`**；服务用 `app.listen(0)` 抢随机端口，无 supertest 依赖。
- 结果：**39 个用例全绿**（`tests/unit.test.js` 15 个 + `tests/api.test.js` 24 个）。
- 踩坑：`node --test tests/` 与 `node --test tests` 在 Node 22 下会把目录当模块报 `MODULE_NOT_FOUND`，脚本改用 `node --test tests/*.test.js`。
- 顺带修掉一处：`resolveToday` 原来直接取 `req.query.today`，`req.query` 为 undefined 时会抛错，改为 `(req.query || {}).today`。

**理由：** 上述函数零 mock 成本，十几个用例即可锁住核心逻辑。当前迭代速度快且无测试，回归风险完全靠手点。

### 2.2 `GET /api/bootstrap` 聚合接口 `M` ✅ 已完成 2026-12-25

- [x] 新增 `GET /api/bootstrap`，返回 `{ list, tasks, trash, tags, options, semesters, exams }` 单一响应
- [x] `app.js` 的 `refresh()` 由 6 个并发请求收敛为 1 个
- [x] 3 个 `[P1.2]` 用例钉住契约（字段齐全、`list` 与 `/api/tasks` 逐字节一致、视图/筛选行为、账号隔离、未登录 401）

**实现要点：**
- `server.js` 里把 `GET /api/tasks` 的查询体抽成 `taskQuery(uid, query)`，`/api/tags`、`/api/options`、`/api/exams`、`/api/semesters` 各抽成 `listTags` / `listOptions` / `listExams` / `listSemesters`；路由变成一行薄壳，聚合接口与单接口**共用同一套 SQL**，不会出现两处口径漂移。
- `list` 由服务端按 `view` / `tag` / `due` / `q` 判定，规则与原前端一致：`view=exams` → `[]`（考试视图由 `exams` 渲染）、`view=trash` → 等于 `trash`、其余 → 按条件查询；`view=all` 且无筛选时直接复用 `tasks`，不多打一次查询。
- **与原计划的偏差**：原写「列表筛选/搜索改为前端本地过滤 + 专用搜索接口」。实际改为**服务端下发 `list`**——筛选逻辑已在 `taskQuery` 里，前端再实现一遍反而制造第二份口径；一次响应同时带回 `list` 与全量 `tasks`，请求数与本地过滤方案完全相同（1 个），且搜索时不必再等 `/api/tasks`。
- `refresh()` 顺带用响应里的 `options` 预热 `optCache`，打开考试表单时可省掉一次 `/api/options`。
- 请求数：每次刷新 **6 → 1**；搜索时每敲一次（250ms debounce）也是 **6 → 1**。
- 结果：`npm test` **42 个用例全绿**（原 39 + 新增 3）。

### 2.3 自动备份 `S` ✅ 已完成 2026-12-25

- [x] 每日定时 `db.backup()` 到 `data/backups/`，自动快照保留最近 30 份（原 7 份，2026-12-25 调整）
- [x] 设置面板增加「备份列表 / 恢复」入口

**实现要点：**
- 快照用 `db.backup()`（SQLite 在线备份 API）而不是 `fs` 拷贝——WAL 模式下直接拷 `.db` 会漏掉 `-wal` 里尚未落盘的数据。
- 命名按来源分前缀：`auto-YYYY-MM-DD-HHMMSS.db`（自动，参与滚动裁剪）/ `tasks-YYYY-MM-DD-HHMMSS.db`（手动，含旧格式 `tasks-YYYY-MM.db`，**永不自动删**，只能手动删）。来源写进文件名而非 `meta.json`，这样 meta 损坏或丢失也不会丢来源。
- 触发方式：2026-12-25 从「启动即备份 + 每 6 小时一次」改成**日期门控**——过了 `BACKUP_AT`（默认 `02:00`）且当天还没有 auto 快照才补一份，每 15 分钟复查一次。旧写法的问题是 `setInterval` 每重启一次就立刻多备份一份，一天能攒出好几份。`BACKUP_INTERVAL_HOURS` 随之移除，`BACKUP_KEEP` 默认 7 → 30。
- 接口：`GET /api/backups`、`POST /api/backups`（手动一次）、`GET /api/backups/:name`（下载）、`POST /api/backups/:name/restore`（恢复）。文件名走白名单正则，顺带挡住路径穿越。
- **恢复的语义**：快照是整库的，但恢复按「当前账号」进行——从 `.db` 里取出属于当前用户的行，走与 JSON 导入完全相同的那条路径（`POST /api/import` 的事务体抽成 `importPayload` 供两端共用），不引入第二套导入逻辑；同时兼容旧 schema 的快照（没有 `task_tags` 表时退回读 `tasks.tag`）。
- 恢复前先用带 `HHMMSS` 的文件名给当前状态留一份留底快照（算**手动**快照，不会被自动裁掉）——既不会盖掉被恢复的那份，也留了回退余地。
- 定时器 `unref()` 且只在 `require.main` 时启动，测试 `require('../server.js')` 不会多出后台任务。
- 结果：`npm test` **46 个用例全绿**（新增 2 个 `[P1.3]`：快照→列表→下载→恢复全链路，以及 400/404/401）。

### 2.4 PWA 化 `S`

- [ ] `manifest.webmanifest` + 图标（沿用 `T/L` 方块视觉）
- [ ] 极简 service worker（离线壳）
- [ ] iOS 主屏添加体验验证（`viewport-fit=cover` 已就位）

### 2.5 多标签改造 `M`（宜早不宜迟） ✅ 已完成 2026-12-25

- [x] 新增 `task_tags(task_id, tag_name)` 关联表，按既有 `RENAME → CREATE → INSERT SELECT → DROP` 套路迁移
- [x] `tasks.tag` 单值 → 多值：API 契约、`/api/tags` 计数、快速录入下拉、抽屉输入、`metaHtml` 渲染同步改造
- [x] 顺带完成 1.3 推迟的 `exams.task_id` 外键 + `PRAGMA foreign_keys = ON`（两次表重建合并成一次）

**实现要点：**
- **迁移顺序是这次最容易踩坑的地方**：`ALTER TABLE RENAME` 会把指向该表的其它外键一起改名。所以 `tasks` 的重建必须早于任何引用 `tasks(id)` 的表（`task_tags`、`exams`）；而 `tasks` 重建又要往 `tags` 里补登标签名，必须晚于 `migrateUserTable('tags')`。最终两条迁移统一放到所有 `migrateUserTable` 之后，并在事务外开关 `foreign_keys`（PRAGMA 不能在事务内修改）。
- 重建后必须手工重建索引：`DROP TABLE xxx_old` 会连带删掉挂在旧表上的 `idx_tasks_user` / `idx_exams_user`，新表要补 `CREATE INDEX`。
- **真实库副本实测**：15 条任务、13 条标签关系（`考试` 8 + `学校` 5）无损迁移，`PRAGMA foreign_key_check` 为空，两个索引都在。
- API 契约是破坏性变更：任务对象 `tag:"x"` → `tags:["x",…]`。`POST`/`PUT` 仍接受旧的 `tag` 字符串作为回退（导入旧备份、老客户端不至于丢标签），`normalizeTags()` 统一负责 trim / 去重 / 单条 ≤50 字 / 最多 20 个。
- `?tag=x` 筛选改用 `EXISTS (SELECT 1 FROM task_tags …)`；搜索的标签匹配同样走子查询，因此现在能搜到任务上的**所有**标签（以前只有那一个）。
- `/api/trash/:id`、`/api/trash` 里手写的 `UPDATE exams SET task_id = NULL` 删掉了——外键已接管，留着就是看着有用实际不干活死代码。`[P0-1.3]` 回归用例仍然通过，证明外键确实替代了原逻辑。
- 前端：`metaHtml` 与预览 meta 渲染全部标签；抽屉标签输入改成逗号分隔（新增 `splitTagInput()`，输入框 `maxlength` 50→400）；快速录入保持单选下拉，提交时包成单元素数组——不在这次动它的 UI。
- 结果：`npm test` **44 个用例全绿**（新增 `normalizeTags` 单测 + `[P1.5]` 多标签接口用例）。

### 2.6 补 `tasks.completed_at` 字段 `S`

- [ ] `ALTER TABLE tasks ADD COLUMN completed_at TEXT`，勾选完成时写入，取消完成时清空
- [ ] 「已完成」视图按 `completed_at` 排序；设置面板可显示「本周完成 N 条」

**理由：** 现在只有 `done` 和 `updated_at`，无法回答「我这周完成了什么」。

### 2.7 ICS 导出 `M`

- [ ] `GET /api/export.ics` 输出任务（含 `due_date`/`due_time`）与考试（含时长、地点、监考人）
- [ ] 设置面板增加「下载日历 .ics」

**理由：** 考务场景刚需，纯文本生成、零依赖。

---

## 三、P2 · 结构性还债（1–2 月）

### 3.1 `app.js` 拆模块 `L`

- [ ] 拆为 `state.js` / `api.js` / `render-list.js` / `render-calendar.js` / `render-exams.js` / `render-timeline.js` / `settings.js` / `auth.js`
- [ ] 用原生 ES modules（`<script type="module">`），**不引入打包器**，保住「零构建」优点
- [ ] 顺带消灭 `app.js:576` 的 `typeof settings !== 'undefined'` 兜底（函数定义在 `const settings` 之前的 TDZ 遗留问题）

**理由：** 2378 行、99 个函数、125 个 `addEventListener` 全在单文件内，已开始出现顺序耦合问题。做完后所有后续迭代都会变快。

### 3.2 ESLint + Prettier `S`

- [ ] 引入 `.eslintrc`（`no-unused-vars`、`no-undef` 优先）+ `format` 脚本
- [ ] 纳入 CI

### 3.3 列表分页 `M`

- [ ] `GET /api/tasks` 支持 `limit`/`offset`（或游标）
- [ ] 前端配合虚拟列表或分段加载

### 3.4 `sort_order` 改为留间隔索引 `M`

- [ ] 新建任务用 `MAX+1000` 而非 `MAX+1`（`server.js:586`）
- [ ] `POST /api/tasks/reorder`（`server.js:472-484`）支持单条移动，避免每次拖拽重写 N 行
- [ ] 定期压缩重排（间隔耗尽时）

### 3.5 子任务独立成表 `M`

- [ ] `subtasks` JSON blob（`server.js:126`）→ `subtasks(id, task_id, text, done, sort_order)`
- [ ] 支持跨任务查询「所有未完成子任务」与单子任务级撤销

### 附：Docker 收尾 `S`

- [ ] `Dockerfile` 加 `USER node`（`node:20-alpine` 当前以 root 运行）
- [ ] `docker-compose.yml` 加 `healthcheck`（配合 `/healthz` 端点）

---

## 四、P3 · 产品功能（按使用场景价值排序）

### 4.1 监考冲突检测 `S` ⭐ 性价比最高

- [ ] `POST /api/exams`（`server.js:774-816`）检查同一时段是否已有另一场考试 → 返回 409 + 冲突详情
- [ ] 前端弹确认「与《XXX》时间重叠，仍要保存？」，允许强制保存

**理由：** 目前完全没有冲突校验，而「同一人同一时间两场考试」是考务最常见事故。成本一个查询。

### 4.2 其余功能

- [ ] **重复任务**：简化版 RRULE（每天 / 每周 / 每月 / 每学期），覆盖周报、月报、周期性监考
- [ ] **提醒通道**：浏览器 Notification（PWA 化后顺手）或企业微信/钉钉 webhook，替代目前仅有的 UI 倒计时
- [ ] **学期看板**：本学期监考总时长、各校区分布、按周统计（数据已全在，只缺视图）
- [ ] **管理员改角色**：`PUT /api/admin/users/:id/role` 支持 promote/demote
- [ ] **深色模式**：设置面板已有 4 个强调色，补 dark 主题不破坏「白纸黑墨」调性
- [ ] **搜索补全**：后端搜索目前只覆盖 title/notes/tag，不含子任务；考试视图另有一套前端过滤逻辑（`app.js:1186-1194`），应统一到后端
- [ ] **任务附件/链接字段**：`link` 字段优先，附件次之

---

## 五、待决策（影响后续所有工程迭代方式）

> **单文件零构建 vs Vite + 组件化？**
>
> - **A. 继续零构建**：`app.js` 拆 ES modules，不引入打包器/框架。保住部署简单（`COPY server.js + public`）与代码可读性。
> - **B. 转向 Vite + 组件化**：换来状态管理与组件复用，代价是构建步骤、Dockerfile 改造、心智负担上升。
>
> 倾向 **A**（与项目「轻依赖」取向一致），但这是项目口味问题而非技术问题，需你拍板。

- [ ] 决策结果：＿＿＿＿＿＿＿（待定）
- [ ] 决策日期：＿＿＿＿＿＿＿

---

## 六、已完成记录（Changelog）

> 格式：`日期 | 阶段编号 | 一句话说明 | commit/PR`

| 日期 | 编号 | 说明 | 参考 |
|---|---|---|---|
| 2026-12-24 | — | 建立本 ROADMAP，基于 `2634460` 代码基线完成全量分析 | — |
| 2026-12-24 | P0 全部 | 六项缺陷修复完成（body 上限 / 时区 / 悬空引用 / 改密踢会话 / 计数口径 / session 清理），沙箱冒烟测试全绿 | `a791922` |
| 2026-12-24 | P1.1 | 后端测试 + CI：39 个用例（15 单元 + 24 接口）全绿，含 P0 回归；server.js 加 module.exports，新增 GitHub Actions 矩阵流水线 | `a4bf63e` |
| 2026-12-25 | P1.2 | `/api/bootstrap` 聚合接口：单次请求返回 list/tasks/trash/tags/options/semesters/exams，前端 `refresh()` 请求数 6 → 1；查询逻辑抽成 `taskQuery` 等函数供两端共用；新增 3 个用例，42 个全绿 | `89c78b6` |
| 2026-12-25 | P1.5 | 多标签改造：`tasks.tag` 单值 → `task_tags` 关联表，API 契约改为 `tags` 数组（旧 `tag` 字段仍兼容）；顺带完成 1.3 推迟的 `exams.task_id` 外键 + 全局 `foreign_keys = ON`；真实库副本实测无损迁移，44 个用例全绿 | `5860bfd` |
| 2026-12-25 | P1.3 | 自动备份：`db.backup()` 每日整库快照存 `data/backups/`（保留 7 份）+ 备份增删查下载接口 + 设置面板快照区块；恢复复用 `importPayload`，按当前账号覆盖并先留底 | `f937946` |
| 2026-12-25 | 附加 | 设置面板标签化：8 个纵向分组收进 5 个标签页（外观/默认值/考试/数据/账号），「关于」改为常驻页脚；27 个 `#set-*` id 全部原样保留，既有绑定零改动；新增 `tests/dom.test.js` 静态校验 app.js 引用的 195 个 id 均存在于 index.html，用例 46 → 50 | `9a74e8f` |
| 2026-12-25 | 附加 | 快照改造：命名精确到秒（同秒冲突加 `-N`，日期与时间统一取本地时钟）、`meta.json` 存备注 + `PUT`/`DELETE` 接口、前端 N 行列表改为下拉选择；新增「备注与删除」用例，50 → 51 | `6424e04` |
| 2026-12-25 | 附加 | 快照改为「下拉选中 → 弹出详情浮层」：数据页只留立即备份 + 下拉，备注/下载/恢复/删除收进 `.snap-card` 浮层；删除按钮改红底红边 `.btn-danger`；随后去掉多余的「查看」按钮 | `4dfecf2`→`dc30d01` |
| 2026-12-25 | 附加 | 自定义下拉控件 `public/select.js`：替换系统渲染的 select（直角 + 1px 细线 + 自绘箭头 + 硬阴影弹层），原生 select 保留在 DOM 内仅隐藏，`.value` 与 change 监听器行为不变；弹层挂 body 用 fixed 定位避开 overflow 裁切；修复 `XSel.refresh` 未导出（`e04a901`）、`.xsel` 宽度塌陷（`70beeaf`）、`setValue` 缺失与失效的 MutationObserver（`cfb740b`，另用 jsdom 跑通 8 项行为验证） | `0edceb4`→`cfb740b` |
---

## 七、如何维护本文件

1. **开工前**：在对应条目下方补一行 `> 开始：YYYY-MM-DD`。
2. **完成后**：把 `- [ ]` 改成 `- [x]`，更新「进度总览」表的已完成数与百分比，并在「已完成记录」加一行。
3. **发现新工作**：归入对应阶段；确实不属于任何阶段的，新开 `## 五.x` 或加入「待决策」。
4. **阶段状态标记**：⏳ 未开始 / 🔧 进行中 / ✅ 已完成 / 🚫 已取消（取消需写明原因）。
5. **版本发布**：每累计完成一个阶段或一批 P0，打 git tag 并同步 `package.json` 版本号（当前 0.2.0 beta，尚无 tag）。

---

## 附：代码规模基线（2026-12-25）

| 文件 | 行数 | 备注 |
|---|---:|---|
| `server.js` | 1652 | 53 个路由/中间件，单文件（P0 +42，P1.1 +17，P1.2 +41，P1.5 +186，P1.3 备份 +116，快照备注/删除 +102） |
| `public/app.js` | 2561 | 112 个函数、136 个 `addEventListener`、75 处 `api()` 调用 |
| `public/select.js` | 185 | 自定义下拉组件 `XSel.enhance/refresh/close/setValue`：包装原生 select，弹层挂 body 用 fixed 定位 |
| `public/index.html` | 634 | 14 个弹层/抽屉/卡片（含快照详情浮层 `.snap-card`） |
| `public/style.css` | 1533 | 编辑部设计系统；4 组媒体查询（900px / 480px / hover:none / prefers-reduced-motion） |
| `tests/unit.test.js` | 225 | 16 个纯函数用例 |
| `tests/api.test.js` | 525 | 31 个接口用例（含 P0 六项 + P1.2 三项 + P1.5 一项 + P1.3 三项回归） |
| `tests/dom.test.js` | 89 | 5 个前端 DOM 一致性用例（id 唯一性 / 选择器可达 / 标签与面板配对 / XSel 导出完整性） |
| `.github/workflows/ci.yml` | 28 | push/PR 触发，Node 20.x / 22.x 矩阵 |
| `ROADMAP.md` | 本文件 | 迭代计划与进度记录 |
| **合计** | **7654** | 依赖仅 `express` + `better-sqlite3`，无 devDependency |
