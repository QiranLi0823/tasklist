const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const Database = require('better-sqlite3');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SESSION_DAYS = 30;
const SESSION_COOKIE = 'sid';

// 数据目录（存放 SQLite 文件，部署时挂载此目录即可持久化）
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'tasks.db'));
db.pragma('journal_mode = WAL');
// P1.5：开启外键约束。SQLite 默认不启用，exams.task_id → tasks.id 与 task_tags.task_id → tasks.id
// 必须显式打开才生效；整表迁移期间会临时关掉（PRAGMA 不能在事务内修改）。
db.pragma('foreign_keys = ON');

// ═══════════ 账号 / 会话 / 设置 ═══════════

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    salt          TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'user',   -- admin | user
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

// 密码哈希（scrypt，Node 内置，避免引入原生依赖）
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}
const newSalt = () => crypto.randomBytes(16).toString('hex');
function verifyPassword(password, salt, hash) {
  return hashPassword(password, salt) === hash;
}

// bootstrap 管理员：无 admin 时自动创建
function ensureAdmin() {
  if (db.prepare(`SELECT 1 FROM users WHERE role = 'admin' LIMIT 1`).get()) return;
  const username = (process.env.ADMIN_USERNAME || 'admin').trim() || 'admin';
  const password = process.env.ADMIN_PASSWORD || '123456';
  const salt = newSalt();
  db.prepare(`INSERT INTO users (username, password_hash, salt, role) VALUES (?, ?, ?, 'admin')`)
    .run(username, hashPassword(password, salt), salt);
  console.log(`[admin] 管理员账号已创建：用户名 ${username}，初始密码 ${password}（登录后请到「设置」修改密码）`);
}
ensureAdmin();
const adminId = db.prepare(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`).get().id;

// 清理过期会话：sessions 表只增不删，长期运行会无限堆积
// （expires_at 由 createSession 以 ISO 字符串写入，与 requireAuth 的比较口径一致）
db.prepare(`DELETE FROM sessions WHERE expires_at < ?`).run(new Date().toISOString());

// ═══════════ 业务表（含 user_id 迁移） ═══════════

db.exec(`
  CREATE TABLE IF NOT EXISTS tasks (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    title      TEXT NOT NULL,
    notes      TEXT NOT NULL DEFAULT '',
    tag        TEXT NOT NULL DEFAULT '',
    priority   INTEGER NOT NULL DEFAULT 2,   -- 1=高 2=中 3=低
    due_date   TEXT,                          -- YYYY-MM-DD 或 NULL
    done       INTEGER NOT NULL DEFAULT 0,    -- 0/1
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS exams (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    subject      TEXT NOT NULL,
    teacher      TEXT NOT NULL DEFAULT '',
    exam_date    TEXT NOT NULL,               -- YYYY-MM-DD
    start_time   TEXT NOT NULL,               -- HH:MM
    duration_min INTEGER NOT NULL DEFAULT 110,
    end_time     TEXT NOT NULL,               -- HH:MM（自动算，可改）
    campus       TEXT NOT NULL DEFAULT '',
    room         TEXT NOT NULL DEFAULT '',
    inv_a        TEXT NOT NULL DEFAULT '',    -- 监考甲
    inv_b        TEXT NOT NULL DEFAULT '',    -- 监考乙
    a_is_teacher INTEGER NOT NULL DEFAULT 0,  -- 监考甲=任课老师
    department   TEXT NOT NULL DEFAULT '',    -- 开课院系
    arrive_min   INTEGER NOT NULL DEFAULT 20, -- 任务提前量（分钟）
    priority     INTEGER NOT NULL DEFAULT 2,  -- 同步任务的优先级
    task_id      INTEGER,                     -- 关联任务
    notes        TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
    deleted_at   TEXT
  );
  CREATE TABLE IF NOT EXISTS tags (
    name       TEXT PRIMARY KEY,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS options (
    kind       TEXT NOT NULL,                 -- campus | department
    name       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (kind, name)
  );
  CREATE TABLE IF NOT EXISTS semesters (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,                 -- 由起始日自动推导
    start_date TEXT NOT NULL UNIQUE,          -- 教学周第 1 周的周一
    weeks      INTEGER NOT NULL DEFAULT 20,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// tasks 兼容旧库：补充新列（手动排序 / 截止时间 / 子任务 / 跨日 / 归属用户）
{
  const cols = db.prepare(`PRAGMA table_info(tasks)`).all().map((c) => c.name);
  if (!cols.includes('sort_order')) {
    db.exec(`ALTER TABLE tasks ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`);
    db.exec(`UPDATE tasks SET sort_order = id`);
  }
  if (!cols.includes('due_time')) db.exec(`ALTER TABLE tasks ADD COLUMN due_time TEXT`);
  if (!cols.includes('subtasks')) db.exec(`ALTER TABLE tasks ADD COLUMN subtasks TEXT NOT NULL DEFAULT '[]'`);
  if (!cols.includes('deleted_at')) db.exec(`ALTER TABLE tasks ADD COLUMN deleted_at TEXT`);
  if (!cols.includes('start_date')) db.exec(`ALTER TABLE tasks ADD COLUMN start_date TEXT`);
  if (!cols.includes('user_id')) {
    db.exec(`ALTER TABLE tasks ADD COLUMN user_id INTEGER`);
    db.prepare(`UPDATE tasks SET user_id = ? WHERE user_id IS NULL`).run(adminId);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id)`);
}

// exams 兼容旧库：my_role / 归属用户
{
  const cols = db.prepare(`PRAGMA table_info(exams)`).all().map((c) => c.name);
  if (!cols.includes('my_role')) db.exec(`ALTER TABLE exams ADD COLUMN my_role TEXT NOT NULL DEFAULT 'a'`);
  if (!cols.includes('user_id')) {
    db.exec(`ALTER TABLE exams ADD COLUMN user_id INTEGER`);
    db.prepare(`UPDATE exams SET user_id = ? WHERE user_id IS NULL`).run(adminId);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_exams_user ON exams(user_id)`);

  // 历史遗留：彻底删除任务后 exams.task_id 可能悬空，统一置空（幂等，每次启动校验一次）。
  // 必须排在后面的外键重建之前——否则悬空值会被原样复制进带外键的新表。
  db.prepare(`UPDATE exams SET task_id = NULL
              WHERE task_id IS NOT NULL AND task_id NOT IN (SELECT id FROM tasks)`).run();
}

// tags / options / semesters：改为按用户（重建表 + 迁移到管理员名下）
function migrateUserTable(table, createSql) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (cols.includes('user_id')) return;
  db.transaction(() => {
    db.exec(`ALTER TABLE ${table} RENAME TO ${table}_old`);
    db.exec(createSql);
    db.exec(`DROP TABLE ${table}_old`);
  })();
}

migrateUserTable('tags', `
  CREATE TABLE tags (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL,
    name       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(user_id, name)
  );
  INSERT INTO tags (user_id, name, created_at) SELECT ${adminId}, name, created_at FROM tags_old;
`);

migrateUserTable('options', `
  CREATE TABLE options (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL,
    kind       TEXT NOT NULL,
    name       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(user_id, kind, name)
  );
  INSERT INTO options (user_id, kind, name, created_at) SELECT ${adminId}, kind, name, created_at FROM options_old;
`);

migrateUserTable('semesters', `
  CREATE TABLE semesters (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL,
    name       TEXT NOT NULL,
    start_date TEXT NOT NULL,
    weeks      INTEGER NOT NULL DEFAULT 20,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(user_id, start_date)
  );
  INSERT INTO semesters (user_id, name, start_date, weeks, created_at) SELECT ${adminId}, name, start_date, weeks, created_at FROM semesters_old;
`);

// ═══════════ P1.5 表结构迁移（放在以上所有表定型之后） ═══════════
// 两条迁移都必须排在后面：ALTER TABLE RENAME 会把别表指向它的外键一起改名，
// 所以 tasks 重建必须早于任何引用 tasks(id) 的表（task_tags、exams）；
// 而 tasks 重建又要往 tags 里补登标签名，故必须晚于 migrateUserTable('tags')。

// (a) tasks.tag 单值 → task_tags 关联表（一个任务可有多个标签）。
//     SQLite 不支持直接 DROP COLUMN，沿用本仓库既有的 RENAME → CREATE → INSERT SELECT → DROP 整表重建。
{
  const cols = db.prepare(`PRAGMA table_info(tasks)`).all().map((c) => c.name);
  if (cols.includes('tag')) {
    db.pragma('foreign_keys = OFF');   // PRAGMA 不能在事务内修改，故在事务外开关
    db.transaction(() => {
      db.exec(`ALTER TABLE tasks RENAME TO tasks_old`);
      db.exec(`
        CREATE TABLE tasks (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id      INTEGER NOT NULL,
          title        TEXT NOT NULL,
          notes        TEXT NOT NULL DEFAULT '',
          priority     INTEGER NOT NULL DEFAULT 2,   -- 1=高 2=中 3=低
          due_date     TEXT,                          -- YYYY-MM-DD 或 NULL
          due_time     TEXT,                          -- HH:MM 或 NULL
          start_date   TEXT,                          -- YYYY-MM-DD 或 NULL
          subtasks     TEXT NOT NULL DEFAULT '[]',
          sort_order   INTEGER NOT NULL DEFAULT 0,
          done         INTEGER NOT NULL DEFAULT 0,    -- 0/1
          created_at   TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
          deleted_at   TEXT                           -- 软删除时间，NULL=正常
        );`);
      db.exec(`
        INSERT INTO tasks (id, user_id, title, notes, priority, due_date, due_time, start_date,
                           subtasks, sort_order, done, created_at, updated_at, deleted_at)
        SELECT id, user_id, title, notes, priority, due_date, due_time, start_date,
               subtasks, sort_order, done, created_at, updated_at, deleted_at
        FROM tasks_old`);
      db.exec(`
        CREATE TABLE task_tags (
          task_id  INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          tag_name TEXT NOT NULL,
          PRIMARY KEY (task_id, tag_name)
        );`);
      // 旧的单值标签灌进关联表与标签库（空标签不建关系）
      db.exec(`
        INSERT OR IGNORE INTO task_tags (task_id, tag_name)
        SELECT id, tag FROM tasks_old WHERE tag IS NOT NULL AND tag != ''`);
      db.exec(`
        INSERT OR IGNORE INTO tags (user_id, name)
        SELECT user_id, tag FROM tasks_old WHERE tag IS NOT NULL AND tag != ''`);
      db.exec(`DROP TABLE tasks_old`);   // 连带删掉挂在旧表上的索引
      db.exec(`CREATE INDEX idx_tasks_user ON tasks(user_id)`);
    })();
    db.pragma('foreign_keys = ON');
    console.log('[migrate] tasks.tag 单列已迁移为 task_tags 关联表');
  }
}

// (b) exams.task_id 补外键（P0-1.3 遗留项）：此后删任务由数据库自动置空，不再靠业务代码手工维护。
//     是否已迁移过，看建表语句里有没有 REFERENCES tasks。
{
  const cols = db.prepare(`PRAGMA table_info(exams)`).all().map((c) => c.name);
  const ddl = (db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'exams'`).get() || {}).sql || '';
  if (cols.length && !/REFERENCES\s+tasks/i.test(ddl)) {
    db.pragma('foreign_keys = OFF');
    db.transaction(() => {
      db.exec(`ALTER TABLE exams RENAME TO exams_old`);
      db.exec(`
        CREATE TABLE exams (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          subject      TEXT NOT NULL,
          teacher      TEXT NOT NULL DEFAULT '',
          exam_date    TEXT NOT NULL,               -- YYYY-MM-DD
          start_time   TEXT NOT NULL,               -- HH:MM
          duration_min INTEGER NOT NULL DEFAULT 110,
          end_time     TEXT NOT NULL,               -- HH:MM（自动算，可改）
          campus       TEXT NOT NULL DEFAULT '',
          room         TEXT NOT NULL DEFAULT '',
          inv_a        TEXT NOT NULL DEFAULT '',    -- 监考甲
          inv_b        TEXT NOT NULL DEFAULT '',    -- 监考乙
          a_is_teacher INTEGER NOT NULL DEFAULT 0,  -- 监考甲=任课老师
          department   TEXT NOT NULL DEFAULT '',    -- 开课院系
          arrive_min   INTEGER NOT NULL DEFAULT 20, -- 任务提前量（分钟）
          priority     INTEGER NOT NULL DEFAULT 2,  -- 同步任务的优先级
          task_id      INTEGER REFERENCES tasks(id) ON DELETE SET NULL,   -- 关联任务
          notes        TEXT NOT NULL DEFAULT '',
          created_at   TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
          deleted_at   TEXT,
          my_role      TEXT NOT NULL DEFAULT 'a',
          user_id      INTEGER
        );`);
      db.exec(`INSERT INTO exams (${cols.join(',')}) SELECT ${cols.join(',')} FROM exams_old`);
      db.exec(`DROP TABLE exams_old`);
      db.exec(`CREATE INDEX idx_exams_user ON exams(user_id)`);
    })();
    db.pragma('foreign_keys = ON');
    console.log('[migrate] exams.task_id 已补 REFERENCES tasks(id) ON DELETE SET NULL');
  }
}

// 默认标签 + 从管理员任务自动登记标签
{
  const insTag = db.prepare(`INSERT OR IGNORE INTO tags (user_id, name) VALUES (?, ?)`);
  ['工作', '学习', '生活'].forEach((t) => insTag.run(adminId, t));
  db.prepare(`SELECT DISTINCT tag_name AS tag FROM task_tags
              WHERE task_id IN (SELECT id FROM tasks WHERE user_id = ?)`).all(adminId)
    .forEach((r) => insTag.run(adminId, r.tag));
}

// ═══════════ 基础工具 ═══════════

// 子任务规范化：[{text, done}] JSON，最多 50 条
function normalizeSubtasks(raw) {
  let arr = raw;
  if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch { arr = []; } }
  if (!Array.isArray(arr)) arr = [];
  return arr
    .map((s) => ({ text: String((s && s.text) || '').trim(), done: s && s.done ? 1 : 0 }))
    .filter((s) => s.text)
    .slice(0, 50);
}

// 本地时区的日期字符串工具
const pad = (n) => String(n).padStart(2, '0');
const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
function localToday() { return fmtDate(new Date()); }
function weekRange(base = localToday()) {
  const [y, m, d] = base.split('-').map(Number);
  const dow = (new Date(y, m - 1, d).getDay() + 6) % 7; // 0=周一
  return {
    start: fmtDate(new Date(y, m - 1, d - dow)),
    end: fmtDate(new Date(y, m - 1, d - dow + 6)),
  };
}

// 「今天」以客户端为准：服务器与浏览器时区不同（容器跑 UTC、用户在 UTC+8）时，
// 08:00 前两边相差一天，会导致今日视图与逾期判定漂移。客户端传 ?today= 时优先采用。
function resolveToday(req) {
  const t = (req.query || {}).today;
  if (typeof t === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  return localToday();
}

// ═══════════ 认证辅助 ═══════════

const publicUser = (u) => ({ id: u.id, username: u.username, role: u.role, created_at: u.created_at });

function parseCookies(req) {
  const out = {};
  const h = req.headers.cookie || '';
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function sessionExpiry() {
  return new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
}
function setSessionCookie(res, token) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`);
}
function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}
function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare(`INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)`).run(token, userId, sessionExpiry());
  return token;
}
function requireAuth(req, res, next) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return res.status(401).json({ error: '未登录' });
  const sess = db.prepare(`SELECT * FROM sessions WHERE token = ?`).get(token);
  if (!sess || sess.expires_at < new Date().toISOString()) return res.status(401).json({ error: '登录已过期' });
  const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(sess.user_id);
  if (!user) return res.status(401).json({ error: '账号不存在' });
  req.user = user;
  req.token = token;
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: '需要管理员权限' });
  next();
}

const app = express();
// body 上限：默认 100kb 会让较大的 JSON 备份导入直接 413（导出为 2 空格缩进，体积近乎翻倍）
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ═══════════ 认证接口（公开） ═══════════

app.post('/api/auth/register', (req, res) => {
  const b = req.body || {};
  const username = String(b.username || '').trim();
  const password = String(b.password || '');
  const invite = String(b.invite || '').trim();
  if (!/^[\w\u4e00-\u9fa5-]{2,30}$/.test(username)) {
    return res.status(400).json({ error: '用户名需 2-30 字，仅限字母/数字/下划线/中文' });
  }
  if (password.length < 6 || password.length > 100) return res.status(400).json({ error: '密码需 6-100 位' });
  const currentInvite = (db.prepare(`SELECT value FROM settings WHERE key = 'invite_code'`).get() || {}).value || '';
  if (!currentInvite) return res.status(403).json({ error: '当前未开放注册（管理员尚未设置邀请码）' });
  if (invite !== currentInvite) return res.status(403).json({ error: '邀请码错误' });
  if (db.prepare(`SELECT 1 FROM users WHERE username = ?`).get(username)) {
    return res.status(409).json({ error: '用户名已存在' });
  }
  const salt = newSalt();
  const info = db.prepare(`INSERT INTO users (username, password_hash, salt, role) VALUES (?, ?, ?, 'user')`)
    .run(username, hashPassword(password, salt), salt);
  const uid = info.lastInsertRowid;
  const insTag = db.prepare(`INSERT OR IGNORE INTO tags (user_id, name) VALUES (?, ?)`);
  ['工作', '学习', '生活'].forEach((t) => insTag.run(uid, t));
  res.status(201).json({ ok: true, username });
});

app.post('/api/auth/login', (req, res) => {
  const b = req.body || {};
  const username = String(b.username || '').trim();
  const password = String(b.password || '');
  const user = db.prepare(`SELECT * FROM users WHERE username = ?`).get(username);
  if (!user || !verifyPassword(password, user.salt, user.password_hash)) {
    return res.status(401).json({ error: '用户名或密码错误' });
  }
  const token = createSession(user.id);
  setSessionCookie(res, token);
  res.json({ ok: true, user: publicUser(user) });
});

// 以下 /api 一律要求登录
app.use('/api', requireAuth);

app.post('/api/auth/logout', (req, res) => {
  db.prepare(`DELETE FROM sessions WHERE token = ?`).run(req.token);
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => res.json(publicUser(req.user)));

// 自助注销：删账号 + 级联删其全部数据（管理员不能注销）
app.delete('/api/auth/me', (req, res) => {
  if (req.user.role === 'admin') return res.status(403).json({ error: '管理员账号不能注销' });
  const uid = req.user.id;
  db.transaction(() => {
    db.prepare(`DELETE FROM tasks WHERE user_id = ?`).run(uid);
    db.prepare(`DELETE FROM exams WHERE user_id = ?`).run(uid);
    db.prepare(`DELETE FROM semesters WHERE user_id = ?`).run(uid);
    db.prepare(`DELETE FROM tags WHERE user_id = ?`).run(uid);
    db.prepare(`DELETE FROM options WHERE user_id = ?`).run(uid);
    db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(uid);
    db.prepare(`DELETE FROM users WHERE id = ?`).run(uid);
  })();
  clearSessionCookie(res);
  res.json({ ok: true });
});

// 清空当前账号的全部数据（保留账号）
app.delete('/api/me/data', (req, res) => {
  const uid = req.user.id;
  const info = db.transaction(() => ({
    tasks: db.prepare(`DELETE FROM tasks WHERE user_id = ?`).run(uid).changes,
    exams: db.prepare(`DELETE FROM exams WHERE user_id = ?`).run(uid).changes,
    semesters: db.prepare(`DELETE FROM semesters WHERE user_id = ?`).run(uid).changes,
    tags: db.prepare(`DELETE FROM tags WHERE user_id = ?`).run(uid).changes,
    options: db.prepare(`DELETE FROM options WHERE user_id = ?`).run(uid).changes,
  }))();
  res.json({ ok: true, deleted: info });
});

// 修改自己的密码（需当前密码）
app.put('/api/auth/password', (req, res) => {
  const b = req.body || {};
  const oldPassword = String(b.old_password || '');
  const password = String(b.password || '');
  if (!verifyPassword(oldPassword, req.user.salt, req.user.password_hash)) {
    return res.status(400).json({ error: '当前密码错误' });
  }
  if (password.length < 6 || password.length > 100) return res.status(400).json({ error: '密码需 6-100 位' });
  const salt = newSalt();
  db.prepare(`UPDATE users SET password_hash = ?, salt = ? WHERE id = ?`).run(hashPassword(password, salt), salt, req.user.id);
  // 改密后踢掉其他设备：仅保留当前会话，该账号其余 session 全部失效
  db.prepare(`DELETE FROM sessions WHERE user_id = ? AND token != ?`).run(req.user.id, req.token);
  res.json({ ok: true });
});

// ═══════════ 管理员接口 ═══════════

app.get('/api/admin/users', requireAdmin, (req, res) => {
  res.json(db.prepare(`SELECT id, username, role, created_at FROM users ORDER BY id`).all());
});

app.delete('/api/admin/users/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: '不能删除自己' });
  const u = db.prepare(`SELECT id FROM users WHERE id = ?`).get(id);
  if (!u) return res.status(404).json({ error: '账号不存在' });
  db.transaction(() => {
    db.prepare(`DELETE FROM tasks WHERE user_id = ?`).run(id);
    db.prepare(`DELETE FROM exams WHERE user_id = ?`).run(id);
    db.prepare(`DELETE FROM semesters WHERE user_id = ?`).run(id);
    db.prepare(`DELETE FROM tags WHERE user_id = ?`).run(id);
    db.prepare(`DELETE FROM options WHERE user_id = ?`).run(id);
    db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(id);
    db.prepare(`DELETE FROM users WHERE id = ?`).run(id);
  })();
  res.json({ ok: true });
});

// 管理员修改任意账号密码
app.put('/api/admin/users/:id/password', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare(`SELECT 1 FROM users WHERE id = ?`).get(id)) return res.status(404).json({ error: '账号不存在' });
  const password = String((req.body || {}).password || '');
  if (password.length < 6 || password.length > 100) return res.status(400).json({ error: '密码需 6-100 位' });
  const salt = newSalt();
  db.prepare(`UPDATE users SET password_hash = ?, salt = ? WHERE id = ?`).run(hashPassword(password, salt), salt, id);
  // 管理员代改：该账号全部会话失效，需重新登录
  db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(id);
  res.json({ ok: true });
});

app.get('/api/admin/invite', requireAdmin, (req, res) => {
  const v = (db.prepare(`SELECT value FROM settings WHERE key = 'invite_code'`).get() || {}).value || '';
  res.json({ invite: v });
});

app.put('/api/admin/invite', requireAdmin, (req, res) => {
  const invite = String((req.body || {}).invite || '').trim();
  if (!invite || invite.length > 50) return res.status(400).json({ error: '邀请码必填且 ≤50 字' });
  db.prepare(`INSERT INTO settings (key, value) VALUES ('invite_code', ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(invite);
  res.json({ ok: true, invite });
});

// ═══════════ 任务 ═══════════

// ── 标签读写：task_tags 是任务标签的唯一真相（tasks 表已无 tag 列） ──

// 归一化标签输入：接受数组，或逗号（中英文）分隔的字符串；去空、去重、单条 ≤50 字、最多 20 个。
// 兼容旧契约：老客户端 / 旧备份里的 tag:"xxx" 字符串同样接受（POST、PUT、import 取值时会回退到它）。
function normalizeTags(value) {
  let arr = [];
  if (Array.isArray(value)) arr = value;
  else if (typeof value === 'string') arr = value.split(/[,，]/);
  const out = [];
  for (const raw of arr) {
    const s = String(raw).trim();
    if (s && s.length <= 50 && !out.includes(s)) out.push(s);
  }
  return out.slice(0, 20);
}

// 单个任务的标签名列表（按名称排序，保证响应稳定）
function tagNamesOf(taskId) {
  return db.prepare(`SELECT tag_name FROM task_tags WHERE task_id = ? ORDER BY tag_name`).all(taskId)
    .map((r) => r.tag_name);
}

// 单行：任务 + 标签（POST / PUT / restore 返回任务时统一走它）
function taskWithTags(id) {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  return row ? { ...row, tags: tagNamesOf(row.id) } : null;
}

// 批量：一次查出该用户全部标签关系再分组，避免列表接口 N+1
function decorateTasks(uid, rows) {
  const map = {};
  for (const r of db.prepare(
    `SELECT tt.task_id AS task_id, tt.tag_name AS tag_name
     FROM task_tags tt JOIN tasks t ON t.id = tt.task_id
     WHERE t.user_id = ? ORDER BY tt.tag_name`).all(uid)) {
    (map[r.task_id] = map[r.task_id] || []).push(r.tag_name);
  }
  return rows.map((r) => ({ ...r, tags: map[r.id] || [] }));
}

// 覆盖式写入某任务的标签，同时把新名字登记进标签库
function setTaskTags(uid, taskId, tags) {
  db.prepare(`DELETE FROM task_tags WHERE task_id = ?`).run(taskId);
  const link = db.prepare(`INSERT OR IGNORE INTO task_tags (task_id, tag_name) VALUES (?, ?)`);
  const reg = db.prepare(`INSERT OR IGNORE INTO tags (user_id, name) VALUES (?, ?)`);
  for (const t of tags) { link.run(taskId, t); reg.run(uid, t); }
}

// 某标签是否被该用户的任务使用（含垃圾桶内的任务）
const tagInUse = (uid, name) => !!db.prepare(
  `SELECT 1 FROM task_tags tt JOIN tasks t ON t.id = tt.task_id
   WHERE t.user_id = ? AND tt.tag_name = ? LIMIT 1`).get(uid, name);

// 列表查询：?view=all|today|week|backlog|done|trash 或 ?status=&due=&tag=&sort=&q=&today=
// GET /api/tasks 与 GET /api/bootstrap 共用同一套查询，避免两处逻辑漂移
function taskQuery(uid, query = {}) {
  const { view = 'all', status = 'all', tag, due, sort = 'priority', q } = query;
  const where = ['user_id = @uid'];
  const params = { uid };
  const today = resolveToday({ query });
  const { start: wkStart, end: wkEnd } = weekRange(today);

  if (view === 'trash') {
    where.push('deleted_at IS NOT NULL');
  } else {
    where.push('deleted_at IS NULL');
    if (view === 'today') {
      where.push('done = 0 AND due_date IS NOT NULL AND due_date <= @today');
      params.today = today;
    } else if (view === 'week') {
      where.push('done = 0 AND due_date > @today AND due_date <= @wkEnd');
      params.today = today; params.wkEnd = wkEnd;
    } else if (view === 'backlog') {
      // 积压 = 过去没完成的任务（逾期）。原定义是「无日期 或 本周之后」，
      // 2026-12-25 按要求改成只看过去的：无日期与未来的任务不再算积压，只能在「全部」里看到。
      where.push('done = 0 AND due_date IS NOT NULL AND due_date < @today');
      params.today = today;
    } else if (view === 'done') {
      where.push('done = 1');
    } else {
      // done 过滤统一在此下发：显式 status 优先；只带 due 筛选而未指定 status 时默认只看未完成，
      // 与时间线节点上显示的「N 条待办」口径一致（原先 due=today/week/none 会连带返回已完成任务）
      const wantsActive = status === 'active' || (!!due && status === 'all');
      if (status === 'done') where.push('done = 1');
      else if (wantsActive) where.push('done = 0');

      if (due === 'today') { where.push('due_date = @today'); params.today = today; }
      else if (due === 'week') { where.push('due_date BETWEEN @wkStart AND @wkEnd'); params.wkStart = wkStart; params.wkEnd = wkEnd; }
      else if (due === 'overdue') { where.push('due_date IS NOT NULL AND due_date < @today'); params.today = today; }
      else if (due === 'none') where.push('due_date IS NULL');
      else if (/^\d{4}-\d{2}-\d{2}$/.test(due || '')) { where.push('due_date = @dueExact'); params.dueExact = due; }
    }
  }
  if (tag) {
    where.push(`EXISTS (SELECT 1 FROM task_tags tt WHERE tt.task_id = tasks.id AND tt.tag_name = @tag)`);
    params.tag = tag;
  }
  if (q && String(q).trim()) {
    const like = String(q).trim().replace(/[\\%_]/g, (c) => '\\' + c);
    where.push(`(title LIKE @q ESCAPE '\\' OR notes LIKE @q ESCAPE '\\'
       OR EXISTS (SELECT 1 FROM task_tags tt2 WHERE tt2.task_id = tasks.id AND tt2.tag_name LIKE @q ESCAPE '\\'))`);
    params.q = `%${like}%`;
  }

  const orders = {
    priority: `done ASC, priority ASC, CASE WHEN due_date IS NULL THEN 1 ELSE 0 END, due_date ASC, id DESC`,
    due: `done ASC, CASE WHEN due_date IS NULL THEN 1 ELSE 0 END, due_date ASC,
      CASE WHEN due_time IS NULL THEN 1 ELSE 0 END, due_time ASC, priority ASC, id DESC`,
    created: `id DESC`,
    manual: `done ASC, sort_order ASC, id ASC`,
  };
  const orderSql = view === 'trash' ? 'deleted_at DESC, id DESC' : (orders[sort] || orders.priority);
  const sql = `SELECT * FROM tasks WHERE ${where.join(' AND ')} ORDER BY ${orderSql}`;
  return decorateTasks(uid, db.prepare(sql).all(params));
}

app.get('/api/tasks', (req, res) => res.json(taskQuery(req.user.id, req.query)));

// 手动排序：按传入 id 顺序重排
app.post('/api/tasks/reorder', (req, res) => {
  const uid = req.user.id;
  const { ids } = req.body || {};
  if (!Array.isArray(ids) || !ids.length
      || !ids.every((x) => Number.isInteger(Number(x)))) {
    return res.status(400).json({ error: 'ids 须为整数数组' });
  }
  const upd = db.prepare(`UPDATE tasks SET sort_order = @order, updated_at = datetime('now') WHERE id = @id AND user_id = @uid AND deleted_at IS NULL`);
  db.transaction(() => {
    ids.forEach((id, i) => upd.run({ order: i + 1, id: Number(id), uid }));
  })();
  res.json({ ok: true });
});

// 标签库（含未使用的），附任务计数（不含垃圾桶内任务）
function listTags(uid) {
  return db.prepare(`
    SELECT u.tag AS tag, COALESCE(c.count, 0) AS count FROM (
      SELECT name AS tag FROM tags WHERE user_id = @uid
      UNION SELECT DISTINCT tt.tag_name FROM task_tags tt
        JOIN tasks t ON t.id = tt.task_id WHERE t.user_id = @uid AND t.deleted_at IS NULL
    ) u
    LEFT JOIN (
      SELECT tt.tag_name AS tag, COUNT(*) AS count FROM task_tags tt
        JOIN tasks t ON t.id = tt.task_id WHERE t.user_id = @uid AND t.deleted_at IS NULL
      GROUP BY tt.tag_name
    ) c ON c.tag = u.tag
    ORDER BY u.tag
  `).all({ uid });
}

app.get('/api/tags', (req, res) => res.json(listTags(req.user.id)));

function validTagName(name) {
  return typeof name === 'string' && name.trim() && name.trim().length <= 50;
}

// 新增标签
app.post('/api/tags', (req, res) => {
  const uid = req.user.id;
  const name = String((req.body || {}).name || '').trim();
  if (!validTagName(name)) return res.status(400).json({ error: 'name 必填且 ≤50 字' });
  const exists = db.prepare(`SELECT 1 FROM tags WHERE user_id = ? AND name = ?`).get(uid, name) || tagInUse(uid, name);
  if (exists) return res.status(409).json({ error: '标签已存在' });
  db.prepare(`INSERT INTO tags (user_id, name) VALUES (?, ?)`).run(uid, name);
  res.status(201).json({ ok: true, tag: name });
});

// 重命名标签（同步更新所有关联任务）
app.put('/api/tags/:name', (req, res) => {
  const uid = req.user.id;
  const old = req.params.name;
  const name = String((req.body || {}).name || '').trim();
  if (!validTagName(name)) return res.status(400).json({ error: 'name 必填且 ≤50 字' });
  if (name !== old) {
    const exists = db.prepare(`SELECT 1 FROM tags WHERE user_id = ? AND name = ?`).get(uid, name) || tagInUse(uid, name);
    if (exists) return res.status(409).json({ error: '目标标签已存在' });
  }
  const updated = db.transaction(() => {
    db.prepare(`DELETE FROM tags WHERE user_id = ? AND name = ?`).run(uid, old);
    db.prepare(`INSERT OR IGNORE INTO tags (user_id, name) VALUES (?, ?)`).run(uid, name);
    // 任务侧：把挂在 old 上的关系换成 name（任务若已挂着 name，靠主键去重，等于只删不增）
    const linked = db.prepare(
      `SELECT tt.task_id AS task_id FROM task_tags tt JOIN tasks t ON t.id = tt.task_id
       WHERE t.user_id = ? AND tt.tag_name = ?`).all(uid, old);
    db.prepare(`DELETE FROM task_tags WHERE tag_name = ? AND task_id IN (SELECT id FROM tasks WHERE user_id = ?)`)
      .run(old, uid);
    const ins = db.prepare(`INSERT OR IGNORE INTO task_tags (task_id, tag_name) VALUES (?, ?)`);
    for (const r of linked) ins.run(r.task_id, name);
    return linked.length;
  })();
  res.json({ ok: true, from: old, to: name, updated });
});

// 删除标签（关联任务清空该标签）
app.delete('/api/tags/:name', (req, res) => {
  const uid = req.user.id;
  const name = req.params.name;
  const cleared = db.transaction(() => {
    db.prepare(`DELETE FROM tags WHERE user_id = ? AND name = ?`).run(uid, name);
    return db.prepare(
      `DELETE FROM task_tags WHERE tag_name = ? AND task_id IN (SELECT id FROM tasks WHERE user_id = ?)`
    ).run(name, uid).changes;
  })();
  res.json({ ok: true, cleared });
});

function validate(body, partial = false) {
  const errors = [];
  const t = body;
  if (!partial || t.title !== undefined) {
    if (typeof t.title !== 'string' || !t.title.trim()) errors.push('title 必填');
    else if (t.title.trim().length > 200) errors.push('title 过长');
  }
  if (t.priority !== undefined && ![1, 2, 3].includes(Number(t.priority))) errors.push('priority 须为 1/2/3');
  if (t.due_date !== undefined && t.due_date !== null && t.due_date !== ''
      && !/^\d{4}-\d{2}-\d{2}$/.test(t.due_date)) errors.push('due_date 格式须为 YYYY-MM-DD');
  if (t.start_date !== undefined && t.start_date !== null && t.start_date !== ''
      && !/^\d{4}-\d{2}-\d{2}$/.test(t.start_date)) errors.push('start_date 格式须为 YYYY-MM-DD');
  if (t.done !== undefined && ![0, 1].includes(Number(t.done))) errors.push('done 须为 0/1');
  if (t.notes !== undefined && String(t.notes).length > 2000) errors.push('notes 过长（最多 2000 字）');
  // 标签：新契约是 tags 数组；tag 字符串仍校验（兼容旧客户端与旧备份）
  if (t.tag !== undefined && String(t.tag).trim().length > 50) errors.push('tag 过长（最多 50 字）');
  if (t.tags !== undefined && !Array.isArray(t.tags) && typeof t.tags !== 'string') {
    errors.push('tags 须为字符串数组');
  } else if (t.tags !== undefined) {
    const list = Array.isArray(t.tags) ? t.tags : String(t.tags).split(/[,，]/);
    if (list.length > 20) errors.push('tags 最多 20 个');
    if (list.some((x) => String(x).trim().length > 50)) errors.push('tag 过长（最多 50 字）');
  }
  if (t.due_time !== undefined && t.due_time !== null && t.due_time !== ''
      && !/^([01]\d|2[0-3]):[0-5]\d$/.test(t.due_time)) errors.push('due_time 格式须为 HH:MM');
  if (t.subtasks !== undefined && t.subtasks !== null) {
    const arr = t.subtasks;
    if (!Array.isArray(arr) || arr.length > 50
        || arr.some((s) => !s || typeof s !== 'object' || typeof s.text !== 'string'
                            || !s.text.trim() || s.text.trim().length > 200)) {
      errors.push('subtasks 须为 {text,done} 数组（≤50 条，单条 ≤200 字）');
    }
  }
  return errors;
}

// 新建
app.post('/api/tasks', (req, res) => {
  const uid = req.user.id;
  const errors = validate(req.body);
  if (errors.length) return res.status(400).json({ errors });
  const b = req.body;
  if (b.start_date && b.due_date && b.start_date > b.due_date) {
    return res.status(400).json({ errors: ['start_date 不能晚于 due_date'] });
  }
  const tags = normalizeTags(b.tags !== undefined ? b.tags : b.tag);   // b.tag 为旧契约回退
  const taskId = db.transaction(() => {
    const info = db.prepare(
      `INSERT INTO tasks (user_id, title, notes, priority, due_date, due_time, start_date, subtasks, done, sort_order)
       VALUES (@uid, @title, @notes, @priority, @due_date, @due_time, @start_date, @subtasks, @done,
               COALESCE((SELECT MAX(sort_order) FROM tasks WHERE user_id = @uid), 0) + 1)`
    ).run({
      uid,
      title: b.title.trim(),
      notes: (b.notes || '').toString(),
      priority: Number(b.priority || 2),
      done: Number(b.done || 0),   // validate() 一直在校验 done ∈ {0,1}，但 INSERT 漏了这一列，传 done:1 会被静默丢弃
      due_date: b.due_date || null,
      due_time: b.due_time || null,
      start_date: b.start_date || null,
      subtasks: JSON.stringify(normalizeSubtasks(b.subtasks)),
    });
    setTaskTags(uid, info.lastInsertRowid, tags);
    return info.lastInsertRowid;
  })();
  res.status(201).json(taskWithTags(taskId));
});

// 更新（含勾选完成）——只接受白名单字段；tags 不是列字段，单独走 task_tags
const EDITABLE_FIELDS = ['title', 'notes', 'tags', 'priority', 'due_date', 'due_time', 'start_date', 'subtasks', 'done'];

app.put('/api/tasks/:id', (req, res) => {
  const uid = req.user.id;
  const task = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?').get(req.params.id, uid);
  if (!task) return res.status(404).json({ error: '任务不存在' });
  const errors = validate(req.body, true);
  if (errors.length) return res.status(400).json({ errors });

  const merged = { ...task };
  for (const k of EDITABLE_FIELDS) {
    if (k === 'tags') continue;                       // 非列字段，下面单独取
    if (req.body[k] !== undefined) merged[k] = req.body[k];
  }
  // tags 优先；只给 tag（旧契约）时同样接受；两者都不给则保持原样
  merged.tags = req.body.tags !== undefined ? normalizeTags(req.body.tags)
    : req.body.tag !== undefined ? normalizeTags(req.body.tag)
    : tagNamesOf(task.id);
  merged.title = String(merged.title).trim();
  merged.priority = Number(merged.priority);
  merged.done = Number(merged.done);
  if (merged.due_date === '') merged.due_date = null;
  if (merged.due_time === '') merged.due_time = null;
  if (merged.start_date === '') merged.start_date = null;
  if (merged.start_date && merged.due_date && merged.start_date > merged.due_date) {
    return res.status(400).json({ errors: ['start_date 不能晚于 due_date'] });
  }
  merged.subtasks = JSON.stringify(normalizeSubtasks(merged.subtasks));

  db.transaction(() => {
    db.prepare(
      `UPDATE tasks SET title=@title, notes=@notes, priority=@priority,
         due_date=@due_date, due_time=@due_time, start_date=@start_date, subtasks=@subtasks, done=@done,
         updated_at=datetime('now')
       WHERE id=@id AND user_id=@uid`
    ).run({
      id: task.id,
      uid,
      title: merged.title,
      notes: merged.notes || '',
      priority: merged.priority,
      due_date: merged.due_date,
      due_time: merged.due_time,
      start_date: merged.start_date,
      subtasks: merged.subtasks,
      done: merged.done,
    });
    setTaskTags(uid, task.id, merged.tags);
  })();
  res.json(taskWithTags(task.id));
});

// 删除（软删除 → 移入垃圾桶）
app.delete('/api/tasks/:id', (req, res) => {
  const info = db.prepare(
    `UPDATE tasks SET deleted_at = datetime('now') WHERE id = ? AND user_id = ? AND deleted_at IS NULL`
  ).run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: '任务不存在' });
  res.json({ ok: true, trashed: true });
});

// 从垃圾桶恢复
app.post('/api/tasks/:id/restore', (req, res) => {
  const info = db.prepare(
    `UPDATE tasks SET deleted_at = NULL, updated_at = datetime('now') WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL`
  ).run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: '任务不在垃圾桶中' });
  res.json(taskWithTags(req.params.id));
});

// 清理已完成（软删除 → 移入垃圾桶）
app.delete('/api/tasks-done', (req, res) => {
  const info = db.prepare(
    `UPDATE tasks SET deleted_at = datetime('now') WHERE user_id = ? AND done = 1 AND deleted_at IS NULL`
  ).run(req.user.id);
  res.json({ ok: true, deleted: info.changes });
});

// 彻底删除单条（仅限垃圾桶内）
app.delete('/api/trash/:id', (req, res) => {
  const uid = req.user.id;
  // 外键已接管级联：task_tags 由 ON DELETE CASCADE 清除，exams.task_id 由 ON DELETE SET NULL 置空
  const info = db.prepare(`DELETE FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL`).run(req.params.id, uid);
  if (!info.changes) return res.status(404).json({ error: '任务不在垃圾桶中' });
  res.json({ ok: true });
});

// 清空垃圾桶
app.delete('/api/trash', (req, res) => {
  const uid = req.user.id;
  const info = db.prepare(`DELETE FROM tasks WHERE user_id = ? AND deleted_at IS NOT NULL`).run(uid);
  res.json({ ok: true, deleted: info.changes });
});

// ═══════════ 考试安排模块 ═══════════

function addDaysSrv(base, n) {
  const [y, m, d] = base.split('-').map(Number);
  return fmtDate(new Date(y, m - 1, d + n));
}
function timeToMin(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}
function minToTime(t) {
  t = ((t % 1440) + 1440) % 1440;
  return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
}
function examTaskTitle(x) {
  const a = x.my_role === 'a' ? '我' : (x.inv_a || '');
  const b = x.my_role === 'b' ? '我' : (x.inv_b || '');
  const invs = [a, b].filter(Boolean).join('/');
  return invs ? `监考（${invs}）：${x.subject}` : `监考：${x.subject}`;
}
function examTaskDue(x) {
  let t = timeToMin(x.start_time) - (Number(x.arrive_min) || 0);
  let date = x.exam_date;
  if (t < 0) { t += 1440; date = addDaysSrv(date, -1); }
  return { due_date: date, due_time: minToTime(t) };
}

// 同步关联任务：有则更新标题/时间/优先级，无则创建（打 #考试 标签）
function syncExamTask(x) {
  const title = examTaskTitle(x);
  const { due_date, due_time } = examTaskDue(x);
  let task = x.task_id ? db.prepare(`SELECT * FROM tasks WHERE id = ? AND user_id = ?`).get(x.task_id, x.user_id) : null;
  if (task && task.deleted_at) task = null;   // 任务在垃圾桶则不复活
  if (task) {
    db.prepare(
      `UPDATE tasks SET title=?, due_date=?, due_time=?, priority=?, updated_at=datetime('now') WHERE id=? AND user_id=?`
    ).run(title, due_date, due_time, x.priority, task.id, x.user_id);
    return task.id;
  }
  const info = db.prepare(
    `INSERT INTO tasks (user_id, title, priority, due_date, due_time, sort_order)
     VALUES (@uid, @title, @priority, @due_date, @due_time,
             COALESCE((SELECT MAX(sort_order) FROM tasks WHERE user_id = @uid), 0) + 1)`
  ).run({ uid: x.user_id, title, priority: x.priority, due_date, due_time });
  setTaskTags(x.user_id, info.lastInsertRowid, ['考试']);
  return info.lastInsertRowid;
}

function validateExam(b, partial) {
  const errors = [];
  if (!partial || b.subject !== undefined) {
    if (typeof b.subject !== 'string' || !b.subject.trim()) errors.push('subject 必填');
    else if (b.subject.trim().length > 100) errors.push('subject 过长（≤100）');
  }
  if (!partial || b.exam_date !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.exam_date || '')) errors.push('exam_date 格式须为 YYYY-MM-DD');
  }
  if (!partial || b.start_time !== undefined) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(b.start_time || '')) errors.push('start_time 格式须为 HH:MM');
  }
  if (b.end_time !== undefined && b.end_time !== null && b.end_time !== ''
      && !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.end_time)) errors.push('end_time 格式须为 HH:MM');
  if (b.duration_min !== undefined && (!Number.isInteger(Number(b.duration_min))
      || Number(b.duration_min) < 10 || Number(b.duration_min) > 600)) errors.push('duration_min 须为 10-600 整数');
  if (b.arrive_min !== undefined && (!Number.isInteger(Number(b.arrive_min))
      || Number(b.arrive_min) < 0 || Number(b.arrive_min) > 240)) errors.push('arrive_min 须为 0-240 整数');
  if (b.priority !== undefined && ![1, 2, 3].includes(Number(b.priority))) errors.push('priority 须为 1/2/3');
  for (const f of ['teacher', 'campus', 'room', 'inv_a', 'inv_b', 'department']) {
    if (b[f] !== undefined && String(b[f]).length > 50) errors.push(`${f} 过长（≤50）`);
  }
  if (b.notes !== undefined && String(b.notes).length > 2000) errors.push('notes 过长（≤2000）');
  return errors;
}

// 列表（?view=trash 取垃圾桶）
function listExams(uid, view) {
  return db.prepare(view === 'trash'
    ? `SELECT * FROM exams WHERE user_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC, id DESC`
    : `SELECT * FROM exams WHERE user_id = ? AND deleted_at IS NULL ORDER BY exam_date ASC, start_time ASC, id ASC`).all(uid);
}

app.get('/api/exams', (req, res) => res.json(listExams(req.user.id, req.query.view)));

// 新建考试（自动同步生成监考任务）
app.post('/api/exams', (req, res) => {
  const uid = req.user.id;
  const errors = validateExam(req.body, false);
  if (errors.length) return res.status(400).json({ errors });
  const b = req.body;
  const x = {
    user_id: uid,
    subject: b.subject.trim(),
    teacher: String(b.teacher || '').trim(),
    exam_date: b.exam_date,
    start_time: b.start_time,
    duration_min: Number(b.duration_min || 110),
    end_time: '',
    campus: String(b.campus || '').trim(),
    room: String(b.room || '').trim(),
    inv_a: String(b.inv_a || '').trim(),
    inv_b: String(b.inv_b || '').trim(),
    a_is_teacher: b.a_is_teacher ? 1 : 0,
    my_role: b.my_role === 'b' ? 'b' : 'a',
    department: String(b.department || '').trim(),
    arrive_min: b.arrive_min === undefined || b.arrive_min === '' ? 20 : Number(b.arrive_min),
    priority: Number(b.priority || 2),
    notes: String(b.notes || ''),
  };
  if (b.end_time) {
    x.end_time = b.end_time;
    let d = timeToMin(x.end_time) - timeToMin(x.start_time);
    if (d <= 0) d += 1440;
    x.duration_min = d;
  } else {
    x.end_time = minToTime(timeToMin(x.start_time) + x.duration_min);
  }
  const info = db.prepare(
    `INSERT INTO exams (user_id, subject,teacher,exam_date,start_time,duration_min,end_time,campus,room,
       inv_a,inv_b,a_is_teacher,my_role,department,arrive_min,priority,notes)
     VALUES (@user_id, @subject,@teacher,@exam_date,@start_time,@duration_min,@end_time,@campus,@room,
       @inv_a,@inv_b,@a_is_teacher,@my_role,@department,@arrive_min,@priority,@notes)`
  ).run(x);
  const exam = db.prepare('SELECT * FROM exams WHERE id = ?').get(info.lastInsertRowid);
  const taskId = db.transaction(() => syncExamTask(exam))();
  db.prepare('UPDATE exams SET task_id = ? WHERE id = ?').run(taskId, exam.id);
  res.status(201).json(db.prepare('SELECT * FROM exams WHERE id = ?').get(exam.id));
});

const EXAM_FIELDS = ['subject', 'teacher', 'exam_date', 'start_time', 'duration_min', 'end_time',
  'campus', 'room', 'inv_a', 'inv_b', 'a_is_teacher', 'my_role', 'department', 'arrive_min', 'priority', 'notes'];

// 更新考试（同步关联任务的标题/时间/优先级）
app.put('/api/exams/:id', (req, res) => {
  const uid = req.user.id;
  const ex = db.prepare('SELECT * FROM exams WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(req.params.id, uid);
  if (!ex) return res.status(404).json({ error: '考试不存在' });
  const errors = validateExam(req.body, true);
  if (errors.length) return res.status(400).json({ errors });
  const m = { ...ex };
  for (const f of EXAM_FIELDS) if (req.body[f] !== undefined) m[f] = req.body[f];
  m.subject = String(m.subject).trim();
  m.duration_min = Number(m.duration_min);
  m.arrive_min = Number(m.arrive_min);
  m.priority = Number(m.priority);
  m.a_is_teacher = m.a_is_teacher ? 1 : 0;
  m.my_role = m.my_role === 'b' ? 'b' : 'a';
  if (req.body.end_time !== undefined && req.body.end_time) {
    m.end_time = req.body.end_time;
    let d = timeToMin(m.end_time) - timeToMin(m.start_time);
    if (d <= 0) d += 1440;
    m.duration_min = d;
  } else if (req.body.start_time !== undefined || req.body.duration_min !== undefined) {
    m.end_time = minToTime(timeToMin(m.start_time) + m.duration_min);
  }
  // 三条写语句必须同事务：改考试 → 同步关联任务 → 回写 task_id。
  // 原来 PUT 把 syncExamTask 的返回值直接丢了（POST 有回写），于是 task_id 为 NULL 的考试
  // （关联任务被彻底删除触发 ON DELETE SET NULL，或被 943 行的垃圾桶逻辑置空）
  // 每次编辑都新建一个任务却永远不回填——实测连改 3 次，tasks 从 1 条涨到 3 条。
  const updated = db.transaction(() => {
    db.prepare(
      `UPDATE exams SET subject=@subject, teacher=@teacher, exam_date=@exam_date, start_time=@start_time,
         duration_min=@duration_min, end_time=@end_time, campus=@campus, room=@room, inv_a=@inv_a,
         inv_b=@inv_b, a_is_teacher=@a_is_teacher, my_role=@my_role, department=@department, arrive_min=@arrive_min,
         priority=@priority, notes=@notes, updated_at=datetime('now')
       WHERE id=@id AND user_id=@uid`
    ).run({ ...m, id: ex.id, uid });
    const exam = db.prepare('SELECT * FROM exams WHERE id = ? AND user_id = ?').get(ex.id, uid);
    const taskId = syncExamTask(exam);
    db.prepare('UPDATE exams SET task_id = ? WHERE id = ?').run(taskId, ex.id);
    return { ...exam, task_id: taskId };   // 原来这里又 SELECT 了一遍，其实可以直接返回
  })();
  res.json(updated);
});

// 删除考试（软删除；?task=1 默认一并把关联任务移入垃圾桶，task=0 保留任务）
app.delete('/api/exams/:id', (req, res) => {
  const uid = req.user.id;
  const ex = db.prepare('SELECT * FROM exams WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(req.params.id, uid);
  if (!ex) return res.status(404).json({ error: '考试不存在' });
  const alsoTask = req.query.task !== '0';
  let taskTrashed = false;
  db.transaction(() => {
    db.prepare(`UPDATE exams SET deleted_at = datetime('now') WHERE id = ? AND user_id = ?`).run(ex.id, uid);
    if (alsoTask && ex.task_id) {
      const info = db.prepare(
        `UPDATE tasks SET deleted_at = datetime('now') WHERE id = ? AND user_id = ? AND deleted_at IS NULL`
      ).run(ex.task_id, uid);
      taskTrashed = !!info.changes;
    }
  })();
  res.json({ ok: true, taskTrashed, taskId: ex.task_id });
});

// 恢复考试
app.post('/api/exams/:id/restore', (req, res) => {
  const info = db.prepare(
    `UPDATE exams SET deleted_at = NULL, updated_at = datetime('now') WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL`
  ).run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: '考试不在垃圾桶中' });
  res.json(db.prepare('SELECT * FROM exams WHERE id = ?').get(req.params.id));
});

// 彻底删除单条 / 清空考试垃圾桶
app.delete('/api/exams-trash/:id', (req, res) => {
  const info = db.prepare(`DELETE FROM exams WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL`).run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: '考试不在垃圾桶中' });
  res.json({ ok: true });
});
app.delete('/api/exams-trash', (req, res) => {
  const info = db.prepare(`DELETE FROM exams WHERE user_id = ? AND deleted_at IS NOT NULL`).run(req.user.id);
  res.json({ ok: true, deleted: info.changes });
});

// ═══════════ 字典（校区 / 开课院系） ═══════════

function listOptions(uid, kind) {
  const sql = `
    SELECT o.kind, o.name, (
      SELECT COUNT(*) FROM exams e
      WHERE e.user_id = @uid AND e.deleted_at IS NULL
        AND ((o.kind = 'campus' AND e.campus = o.name) OR (o.kind = 'department' AND e.department = o.name))
    ) AS count
    FROM options o
    WHERE o.user_id = @uid ${kind ? 'AND o.kind = @kind' : ''}
    ORDER BY o.kind, o.name`;
  return db.prepare(sql).all(kind ? { uid, kind } : { uid });
}

app.get('/api/options', (req, res) => {
  const kind = req.query.kind;
  if (kind && !['campus', 'department'].includes(kind)) {
    return res.status(400).json({ error: 'kind 须为 campus/department' });
  }
  res.json(listOptions(req.user.id, kind));
});

app.post('/api/options', (req, res) => {
  const uid = req.user.id;
  const b = req.body || {};
  const kind = b.kind;
  const name = String(b.name || '').trim();
  if (!['campus', 'department'].includes(kind)) return res.status(400).json({ error: 'kind 须为 campus/department' });
  if (!name || name.length > 50) return res.status(400).json({ error: 'name 必填且 ≤50 字' });
  if (db.prepare('SELECT 1 FROM options WHERE user_id = ? AND kind = ? AND name = ?').get(uid, kind, name)) {
    return res.status(409).json({ error: '选项已存在' });
  }
  db.prepare('INSERT INTO options (user_id, kind, name) VALUES (?, ?, ?)').run(uid, kind, name);
  res.status(201).json({ ok: true, kind, name });
});

const OPTION_COL = { campus: 'campus', department: 'department' };

app.put('/api/options/:kind/:name', (req, res) => {
  const uid = req.user.id;
  const { kind } = req.params;
  const old = req.params.name;
  const name = String((req.body || {}).name || '').trim();
  if (!OPTION_COL[kind]) return res.status(400).json({ error: 'kind 须为 campus/department' });
  if (!name || name.length > 50) return res.status(400).json({ error: 'name 必填且 ≤50 字' });
  if (name !== old && db.prepare('SELECT 1 FROM options WHERE user_id = ? AND kind = ? AND name = ?').get(uid, kind, name)) {
    return res.status(409).json({ error: '目标选项已存在' });
  }
  const col = OPTION_COL[kind];
  const updated = db.transaction(() => {
    db.prepare('DELETE FROM options WHERE user_id = ? AND kind = ? AND name = ?').run(uid, kind, old);
    db.prepare('INSERT OR IGNORE INTO options (user_id, kind, name) VALUES (?, ?, ?)').run(uid, kind, name);
    return db.prepare(`UPDATE exams SET ${col} = ?, updated_at = datetime('now') WHERE user_id = ? AND ${col} = ?`).run(name, uid, old).changes;
  })();
  res.json({ ok: true, from: old, to: name, updated });
});

app.delete('/api/options/:kind/:name', (req, res) => {
  const uid = req.user.id;
  const { kind } = req.params;
  const name = req.params.name;
  if (!OPTION_COL[kind]) return res.status(400).json({ error: 'kind 须为 campus/department' });
  const col = OPTION_COL[kind];
  const cleared = db.transaction(() => {
    db.prepare('DELETE FROM options WHERE user_id = ? AND kind = ? AND name = ?').run(uid, kind, name);
    return db.prepare(`UPDATE exams SET ${col} = '', updated_at = datetime('now') WHERE user_id = ? AND ${col} = ?`).run(uid, name).changes;
  })();
  res.json({ ok: true, cleared });
});

// ═══════════ 学期设置 ═══════════

// 命名规则：起始日在下半年(7-12月) → Y-(Y+1)学年第一学期；上半年(1-6月) → (Y-1)-Y学年第二学期
function semesterName(startDate) {
  const [y, m] = startDate.split('-').map(Number);
  return m >= 7 ? `${y}-${y + 1}学年第一学期` : `${y - 1}-${y}学年第二学期`;
}

// 检查 [start, start+weeks*7-1] 是否与已有学期区间重叠
function semesterOverlap(start, weeks, excludeId, uid) {
  const DAY = 86400000;
  const s1 = Date.parse(start);
  const e1 = s1 + (weeks * 7 - 1) * DAY;
  for (const s of db.prepare(`SELECT * FROM semesters WHERE user_id = ?`).all(uid)) {
    if (excludeId !== undefined && s.id === Number(excludeId)) continue;
    const s2 = Date.parse(s.start_date);
    const e2 = s2 + (s.weeks * 7 - 1) * DAY;
    if (s1 <= e2 && s2 <= e1) return s;
  }
  return null;
}

function listSemesters(uid) {
  return db.prepare(`SELECT * FROM semesters WHERE user_id = ? ORDER BY start_date DESC`).all(uid);
}

app.get('/api/semesters', (req, res) => res.json(listSemesters(req.user.id)));

app.post('/api/semesters', (req, res) => {
  const uid = req.user.id;
  const b = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.start_date || '')) {
    return res.status(400).json({ error: 'start_date 格式须为 YYYY-MM-DD' });
  }
  const weeks = b.weeks === undefined || b.weeks === '' ? 20 : Number(b.weeks);
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > 40) {
    return res.status(400).json({ error: 'weeks 须为 1-40 整数' });
  }
  const clash = semesterOverlap(b.start_date, weeks, undefined, uid);
  if (clash) return res.status(409).json({ error: `与「${clash.name}」（${clash.start_date} 起）时间重叠` });
  const info = db.prepare(`INSERT INTO semesters (user_id, name, start_date, weeks) VALUES (?, ?, ?, ?)`)
    .run(uid, semesterName(b.start_date), b.start_date, weeks);
  res.status(201).json(db.prepare('SELECT * FROM semesters WHERE id = ?').get(info.lastInsertRowid));
});

app.put('/api/semesters/:id', (req, res) => {
  const uid = req.user.id;
  const s = db.prepare('SELECT * FROM semesters WHERE id = ? AND user_id = ?').get(req.params.id, uid);
  if (!s) return res.status(404).json({ error: '学期不存在' });
  const b = req.body || {};
  const start = b.start_date !== undefined ? b.start_date : s.start_date;
  const weeks = b.weeks !== undefined && b.weeks !== '' ? Number(b.weeks) : s.weeks;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start || '')) {
    return res.status(400).json({ error: 'start_date 格式须为 YYYY-MM-DD' });
  }
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > 40) {
    return res.status(400).json({ error: 'weeks 须为 1-40 整数' });
  }
  const clash = semesterOverlap(start, weeks, s.id, uid);
  if (clash) return res.status(409).json({ error: `与「${clash.name}」（${clash.start_date} 起）时间重叠` });
  db.prepare('UPDATE semesters SET name = ?, start_date = ?, weeks = ? WHERE id = ? AND user_id = ?')
    .run(semesterName(start), start, weeks, s.id, uid);
  res.json(db.prepare('SELECT * FROM semesters WHERE id = ?').get(s.id));
});

app.delete('/api/semesters/:id', (req, res) => {
  const info = db.prepare('DELETE FROM semesters WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: '学期不存在' });
  res.json({ ok: true });
});

// ═══════════ 数据导入（全量恢复，覆盖当前用户数据） ═══════════

// 按表实际列插入：强制 user_id 为当前用户，不保留 id（避免与其它用户数据主键冲突）
function importRows(table, rows, uid) {
  if (!Array.isArray(rows) || !rows.length) return 0;
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name).filter((c) => c !== 'id');
  const cache = {};
  let n = 0;
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const obj = { ...r, user_id: uid };
    const use = cols.filter((c) => obj[c] !== undefined);
    if (!use.length) continue;
    const key = use.join(',');
    if (!cache[key]) {
      cache[key] = db.prepare(`INSERT INTO ${table} (${use.join(',')}) VALUES (${use.map((c) => '@' + c).join(',')})`);
    }
    const params = {};
    for (const c of use) params[c] = obj[c];
    cache[key].run(params);
    n++;
  }
  return n;
}

// 覆盖式写入一份载荷到该用户名下（POST /api/import 与快照恢复共用同一套逻辑）
function importPayload(uid, b) {
  return db.transaction(() => {
    db.prepare(`DELETE FROM tasks WHERE user_id = ?`).run(uid);
    db.prepare(`DELETE FROM exams WHERE user_id = ?`).run(uid);
    db.prepare(`DELETE FROM semesters WHERE user_id = ?`).run(uid);
    db.prepare(`DELETE FROM tags WHERE user_id = ?`).run(uid);
    db.prepare(`DELETE FROM options WHERE user_id = ?`).run(uid);

    // 标签：兼容导出格式 [{tag,count}] 与原始行 [{name}]
    const tagIns = db.prepare(`INSERT OR IGNORE INTO tags (user_id, name) VALUES (?, ?)`);
    let tn = 0;
    for (const t of (Array.isArray(b.tags) ? b.tags : [])) {
      const name = t && (t.name || t.tag);
      if (name) { tagIns.run(uid, String(name)); tn++; }
    }

    const options = importRows('options', b.options, uid);
    const semesters = importRows('semesters', b.semesters, uid);

    // 任务：不保留 id（重新分配），记录 old->new 映射，供考试 task_id 重映射
    const taskCols = db.prepare(`PRAGMA table_info(tasks)`).all().map((c) => c.name).filter((c) => c !== 'id');
    const taskCache = {};
    const tagLink = db.prepare(`INSERT OR IGNORE INTO task_tags (task_id, tag_name) VALUES (?, ?)`);
    const idMap = {};
    let taskN = 0;
    for (const r of [...(b.tasks || []), ...(b.trash || [])]) {
      if (!r || typeof r !== 'object') continue;
      const obj = { ...r, user_id: uid };
      const use = taskCols.filter((c) => obj[c] !== undefined);
      if (!use.length) continue;
      const key = use.join(',');
      if (!taskCache[key]) taskCache[key] = db.prepare(`INSERT INTO tasks (${use.join(',')}) VALUES (${use.map((c) => '@' + c).join(',')})`);
      const params = {};
      for (const c of use) params[c] = obj[c];
      const info = taskCache[key].run(params);
      if (r.id != null) idMap[r.id] = info.lastInsertRowid;
      // 标签：tasks 表已无 tag 列，新格式取 r.tags 数组，旧格式回退 r.tag 字符串
      for (const tn of normalizeTags(r.tags !== undefined ? r.tags : r.tag)) {
        tagIns.run(uid, tn);
        tagLink.run(info.lastInsertRowid, tn);
      }
      taskN++;
    }

    // 考试：不保留 id，task_id 重映射到新任务 id
    const examCols = db.prepare(`PRAGMA table_info(exams)`).all().map((c) => c.name).filter((c) => c !== 'id');
    const examCache = {};
    let examN = 0;
    for (const r of [...(b.exams || []), ...(b.examTrash || [])]) {
      if (!r || typeof r !== 'object') continue;
      const obj = { ...r, user_id: uid, task_id: (r.task_id != null && idMap[r.task_id]) ? idMap[r.task_id] : null };
      const use = examCols.filter((c) => obj[c] !== undefined);
      if (!use.length) continue;
      const key = use.join(',');
      if (!examCache[key]) examCache[key] = db.prepare(`INSERT INTO exams (${use.join(',')}) VALUES (${use.map((c) => '@' + c).join(',')})`);
      const params = {};
      for (const c of use) params[c] = obj[c];
      examCache[key].run(params);
      examN++;
    }

    return { tags: tn, options, semesters, tasks: taskN, exams: examN };
  })();
}

app.post('/api/import', (req, res) => {
  const b = req.body || {};
  if (b.replace !== true) {
    return res.status(400).json({ error: '需显式指定 replace:true（导入会覆盖当前全部数据）' });
  }
  res.json({ ok: true, imported: importPayload(req.user.id, b) });
});

// ═══════════ 自动备份（整库 .db 快照，区别于按用户的 JSON 导出） ═══════════

const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_KEEP = Math.max(1, Number(process.env.BACKUP_KEEP) || 30);   // 自动备份保留份数；手动备份不参与裁剪
// 自动备份触发：本地时刻过了 BACKUP_AT、且当天还没有 auto 快照时才补一份，每 BACKUP_POLL_MS 复查一次。
// 不用 setInterval(24h)：那样每重启一次就会立刻多备份一份，一天能攒出好几份。
const BACKUP_AT = /^\d{2}:\d{2}$/.test(process.env.BACKUP_AT || '') ? process.env.BACKUP_AT : '02:00';
const BACKUP_POLL_MS = 15 * 60 * 1000;
// 文件名白名单，前缀即来源（顺带挡住路径穿越）：
//   auto-YYYY-MM-DD[-HHMMSS[-N]].db   自动备份 → 参与 BACKUP_KEEP 滚动裁剪
//   tasks-YYYY-MM-DD[-HHMMSS[-N]].db  手动备份（含旧格式 tasks-YYYY-MM.db）→ 永不自动删，只能手动删
// 来源写进文件名而不是 meta.json：meta.json 损坏或丢失也不会丢来源，且不用给它做 schema 迁移。
const BACKUP_NAME_RE = /^(tasks|auto)-(\d{4}-\d{2}-\d{2})(?:-(\d{6}))?(?:-(\d{1,3}))?\.db$/;
const BACKUP_NOTE_MAX = 200;                       // 备注长度上限
const BACKUP_META = path.join(BACKUP_DIR, 'meta.json');   // 备注存侧车文件，不进库（快照本身是库的副本）

// 快照名后缀：YYYY-MM-DD-HHMMSS，日期与时间都取同一个本地时钟
// （原先 date 用本地、时间用 toISOString 的 UTC，在 UTC+8 的凌晨会拼出前一天的日期）
function backupStamp(d = new Date()) {
  const t = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join('');
  return `${fmtDate(d)}-${t}`;
}

// 来源与日期一律从文件名解析——原来 listBackups() 用 name.slice(6, 16) 取日期，
// 等于把 'tasks-' 这 6 个字符的长度写死了，加前缀就会错，所以统一走 BACKUP_NAME_RE。
function backupKindOf(file) { return path.basename(file).startsWith('auto-') ? 'auto' : 'manual'; }
function backupDateOf(file) { const m = BACKUP_NAME_RE.exec(path.basename(file)); return m ? m[2] : ''; }

function listBackupFiles() {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR)
    .filter((f) => BACKUP_NAME_RE.test(f))
    .map((f) => path.join(BACKUP_DIR, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
}

// 备注读写：{ "tasks-2026-12-25-143021.db": "期末考前留底" }；文件损坏或缺失一律当空处理
function readBackupMeta() {
  try {
    const j = JSON.parse(fs.readFileSync(BACKUP_META, 'utf8'));
    return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {};
  } catch { return {}; }
}
function writeBackupMeta(meta) {
  fs.writeFileSync(BACKUP_META, JSON.stringify(meta, null, 2) + '\n');
}
// 写入/清空某份快照的备注，返回落库后的值
function setBackupNote(name, note) {
  const meta = readBackupMeta();
  const v = String(note === undefined || note === null ? '' : note).trim().slice(0, BACKUP_NOTE_MAX);
  if (v) meta[name] = v; else delete meta[name];
  writeBackupMeta(meta);
  return v;
}

// 同一秒内连续备份两次（例如恢复前留底正好撞上刚生成的快照）时追加 -2/-3，避免盖掉旧文件
function uniqueBackupName(base) {
  if (!fs.existsSync(path.join(BACKUP_DIR, `${base}.db`))) return `${base}.db`;
  for (let n = 2; n < 1000; n++) {
    if (!fs.existsSync(path.join(BACKUP_DIR, `${base}-${n}.db`))) return `${base}-${n}.db`;
  }
  return `${base}-${Date.now()}.db`;
}

// 生成一份整库快照。用 better-sqlite3 的 backup()（SQLite 在线备份 API）而不是 fs 拷贝：
// WAL 模式下直接拷 .db 会漏掉 -wal 里尚未落盘的数据。
// opts.kind: 'manual'(默认，前缀 tasks-) | 'auto'(前缀 auto-)，只有 auto 参与 BACKUP_KEEP 裁剪。
// opts.tag 可指定日期段（兼容旧签名 createBackup('2026-12-25-143021')）；默认精确到秒，
// 所以每次备份都是独立一份，不会盖掉同一天的其它快照。
async function createBackup(opts = {}) {
  const o = typeof opts === 'string' ? { kind: 'manual', tag: opts } : (opts || {});
  const kind = o.kind === 'auto' ? 'auto' : 'manual';
  const prefix = kind === 'auto' ? 'auto' : 'tasks';
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const raw = String(o.tag === undefined || o.tag === null ? '' : o.tag).trim() || backupStamp();
  const base = /^(tasks|auto)-/.test(raw) ? raw : `${prefix}-${raw}`;   // 兼容传 'tasks-...' 或只传 '2026-12-25-143021'
  const name = uniqueBackupName(base);
  const file = path.join(BACKUP_DIR, name);
  await db.backup(file);
  // 裁剪只发生在 auto 池里：手动备份永不自动删（要删只能走 DELETE /api/backups/:name）
  if (kind === 'auto') {
    const meta = readBackupMeta();
    let pruned = false;
    for (const stale of listBackupFiles().filter((f) => backupKindOf(f) === 'auto').slice(BACKUP_KEEP)) {
      fs.unlinkSync(stale);
      if (Object.prototype.hasOwnProperty.call(meta, path.basename(stale))) { delete meta[path.basename(stale)]; pruned = true; }
    }
    if (pruned) writeBackupMeta(meta);
  }
  return file;
}

// 当天（本地日期）是否已有自动快照
function hasAutoBackupOn(dateStr) {
  return listBackupFiles().some((f) => backupKindOf(f) === 'auto' && backupDateOf(f) === dateStr);
}

// 每天一份的判定：现在已过 BACKUP_AT 且当天还没有 auto 快照 → 补一份。
// 幂等——同一天调用多少次都最多只有一份，所以「启动时查一次 + 15 分钟轮询」都不会重复备份。
async function ensureDailyBackup(now = new Date()) {
  const at = Number(BACKUP_AT.slice(0, 2)) * 60 + Number(BACKUP_AT.slice(3, 5));
  if (now.getHours() * 60 + now.getMinutes() < at) return null;   // 今天这个点还没到
  const today = fmtDate(now);
  if (hasAutoBackupOn(today)) return null;
  // 把 now 一路传给 createBackup，文件名里的日期才和刚查过的 today 一致；
  // 否则传非当前时间调用时会建出一个「日期对不上」的快照，下次查还是判定为缺失、又建一份。
  return createBackup({ kind: 'auto', tag: backupStamp(now) });
}

// 展示名：2026-12-25 14:30:21（旧格式无时间段时只显示日期；带 -N 后缀的标成 #N）
function backupLabel(name) {
  const m = BACKUP_NAME_RE.exec(name);
  if (!m) return name.replace(/^(tasks|auto)-/, '').replace(/\.db$/, '');
  const [, , date, hhmmss, seq] = m;
  const t = hhmmss ? ` ${hhmmss.slice(0, 2)}:${hhmmss.slice(2, 4)}:${hhmmss.slice(4, 6)}` : '';
  return `${date}${t}${seq ? ` #${seq}` : ''}`;
}

function listBackups() {
  const meta = readBackupMeta();
  return listBackupFiles().map((f) => {
    const st = fs.statSync(f);
    const name = path.basename(f);
    return {
      name, date: backupDateOf(f), kind: backupKindOf(f), label: backupLabel(name),
      size: st.size, mtime: new Date(st.mtimeMs).toISOString(),
      note: typeof meta[name] === 'string' ? meta[name] : '',
    };
  });
}

// 从 .db 快照里取出某用户的数据，组装成 importPayload 认得的载荷。
// 兼容旧 schema：快照里没有 task_tags 表时退回读 tasks.tag。
function payloadFromBackup(file, uid) {
  const src = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const tables = new Set(src.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((r) => r.name));
    const rows = (t) => (tables.has(t) ? src.prepare(`SELECT * FROM ${t} WHERE user_id = ?`).all(uid) : []);
    const tagRows = tables.has('task_tags')
      ? src.prepare(`SELECT tt.task_id AS id, tt.tag_name AS tag FROM task_tags tt
                     JOIN tasks t ON t.id = tt.task_id WHERE t.user_id = ?`).all(uid)
      : [];
    const tagOf = (id) => tagRows.filter((x) => x.id === id).map((x) => x.tag);
    const tasks = rows('tasks'), exams = rows('exams');
    return {
      tasks: tasks.filter((t) => !t.deleted_at).map((t) => ({ ...t, tags: tagOf(t.id) })),
      trash: tasks.filter((t) => t.deleted_at).map((t) => ({ ...t, tags: tagOf(t.id) })),
      exams: exams.filter((e) => !e.deleted_at),
      examTrash: exams.filter((e) => e.deleted_at),
      semesters: rows('semesters'),
      tags: rows('tags').map((r) => ({ name: r.name })),
      options: rows('options').map((r) => ({ kind: r.kind, name: r.name })),
    };
  } finally {
    src.close();
  }
}

// 快照是**整库**副本，不属于某个账号：非管理员能列出/下载，就等于读到别人的全部任务与账号；
// DELETE 还会删掉管理员建的快照（备份目录不在库里，删了无法恢复）。
// 所以整组 /api/backups 路由收口给管理员，前端同步隐藏「自动备份」区块（按 currentUser.role）。
app.get('/api/backups', requireAdmin, (req, res) => res.json(listBackups()));

// 手动备份一次（自动备份之外的兜底）；可带 note 给这份快照写备注
app.post('/api/backups', requireAdmin, async (req, res, next) => {
  try {
    const body = req.body || {};
    if (body.note !== undefined && typeof body.note !== 'string') {
      return res.status(400).json({ error: 'note 须为字符串' });
    }
    if (typeof body.note === 'string' && body.note.trim().length > BACKUP_NOTE_MAX) {
      return res.status(400).json({ error: `备注过长（最多 ${BACKUP_NOTE_MAX} 字）` });
    }
    const file = await createBackup({ kind: 'manual' });
    const name = path.basename(file);
    const note = setBackupNote(name, body.note || '');
    const info = listBackups().find((b) => b.name === name);
    if (!info) return res.status(500).json({ error: '备份创建后未能列出的异常状态' });
    res.status(201).json({ ok: true, ...info, note });
  } catch (err) { next(err); }
});

// 下载快照
app.get('/api/backups/:name', requireAdmin, (req, res, next) => {
  const name = String(req.params.name || '');
  if (!BACKUP_NAME_RE.test(name)) return res.status(400).json({ error: '备份文件名不合法' });
  const file = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(file)) return res.status(404).json({ error: '备份不存在' });
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  fs.createReadStream(file).on('error', next).pipe(res);
});

// 改备注
app.put('/api/backups/:name', requireAdmin, (req, res, next) => {
  const name = String(req.params.name || '');
  if (!BACKUP_NAME_RE.test(name)) return res.status(400).json({ error: '备份文件名不合法' });
  const file = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(file)) return res.status(404).json({ error: '备份不存在' });
  try {
    const body = req.body || {};
    if (body.note !== undefined && typeof body.note !== 'string') {
      return res.status(400).json({ error: 'note 须为字符串' });
    }
    if (typeof body.note === 'string' && body.note.trim().length > BACKUP_NOTE_MAX) {
      return res.status(400).json({ error: `备注过长（最多 ${BACKUP_NOTE_MAX} 字）` });
    }
    res.json({ ok: true, name, note: setBackupNote(name, body.note) });
  } catch (err) { next(err); }
});

// 删除某份快照（不可撤销；备份目录不在库里，恢复也救不回被删的快照文件）
app.delete('/api/backups/:name', requireAdmin, (req, res, next) => {
  const name = String(req.params.name || '');
  if (!BACKUP_NAME_RE.test(name)) return res.status(400).json({ error: '备份文件名不合法' });
  const file = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(file)) return res.status(404).json({ error: '备份不存在' });
  try {
    fs.unlinkSync(file);
    const meta = readBackupMeta();
    if (Object.prototype.hasOwnProperty.call(meta, name)) { delete meta[name]; writeBackupMeta(meta); }
    res.json({ ok: true, name });
  } catch (err) { next(err); }
});

// 用快照恢复当前用户的数据：先给现有状态留一份安全快照（失败可回退），再整体覆盖。
// 注意这是「按用户」恢复——快照是整库的，取其中属于当前用户的部分。
app.post('/api/backups/:name/restore', requireAdmin, async (req, res, next) => {
  const name = String(req.params.name || '');
  if (!BACKUP_NAME_RE.test(name)) return res.status(400).json({ error: '备份文件名不合法' });
  const file = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(file)) return res.status(404).json({ error: '备份不存在' });
  try {
    const uid = req.user.id;
    // 先读出快照内容，再给当前状态留底：留底名带秒级时间戳，不会盖掉被恢复的那份
    const payload = payloadFromBackup(file, uid);
    const safety = await createBackup({ kind: 'manual' });   // 用户触发的留底 → 算手动，不会被自动裁掉
    const counts = importPayload(uid, payload);
    res.json({ ok: true, restoredFrom: name, safetyBackup: path.basename(safety), imported: counts });
  } catch (err) { next(err); }
});

// ═══════════ 聚合接口（一次请求返回前端渲染所需的全部数据） ═══════════

// 替代此前每次刷新并发 6 个请求（tasks / tags / all / trash / exams / semesters / options）。
// list    = 按当前视图与筛选条件过滤后的列表（exams 视图为 []，trash 视图等于 trash）
// tasks   = 全部未删除任务，供刊头进度、侧栏计数、时间线、日历使用
// trash   = 垃圾桶内的任务
app.get('/api/bootstrap', (req, res) => {
  const uid = req.user.id;
  const query = req.query;
  const view = query.view || 'all';
  const isTrash = view === 'trash' && !query.due && !String(query.q || '').trim();
  const isExams = view === 'exams' && !query.due;

  const tasks = taskQuery(uid, {
    ...query,
    view: 'all', status: 'all', tag: undefined, due: undefined, q: undefined,
    sort: query.sort === 'section' ? 'priority' : (query.sort || 'priority'),
  });
  const trash = taskQuery(uid, { view: 'trash' });
  const plainAll = view === 'all' && !query.tag && !query.due && !String(query.q || '').trim();
  const list = isExams ? [] : isTrash ? trash : plainAll ? tasks : taskQuery(uid, query);

  res.json({
    list, tasks, trash,
    tags: listTags(uid),
    options: listOptions(uid),
    semesters: listSemesters(uid),
    exams: listExams(uid),
  });
});

// 未匹配的 /api 路由 → JSON 404（须放在所有 API 路由之后）
app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));

// 统一错误处理：把未捕获异常转成 JSON，避免前端收到 HTML 500 解析失败
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  // 保留真实状态码（body-parser 的 413、路由抛出的 4xx 等），无则回退 500
  const status = Number(err.status || err.statusCode) || 500;
  res.status(status).json({ error: err.message || '服务器内部错误' });
});

// 仅在直接 `node server.js` 时监听端口；被 require（如测试）时只导出 app，不占端口
let server = null;
if (require.main === module) {
  server = app.listen(PORT, () => {
    console.log(`Tasklist running at http://localhost:${PORT} (data: ${DATA_DIR})`);
  });
  server.on('error', (err) => {
    console.error(`启动失败（端口 ${PORT}）:`, err.message);
    process.exit(1);
  });

  // 优雅关闭：checkpoint 并关闭数据库，避免 -wal 文件持续增长
  function shutdown() {
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
    try { server.close(); } catch {}
    try { db.close(); } catch {}
    process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // 自动备份：每天 BACKUP_AT（默认 02:00）之后确保当天有一份 auto 快照，每 BACKUP_POLL_MS 复查一次。
  // 改成日期门控而不是原来的 setInterval(6h)：那样每重启一次就立刻多备份一份，一天能攒出好几份。
  // unref() 让定时器不阻止进程退出；失败只记日志，不能因为备份写不进去就把服务干掉。
  const ensure = () => ensureDailyBackup().catch((err) => console.error('[backup] 备份失败:', err.message));
  ensure();
  setInterval(ensure, BACKUP_POLL_MS).unref();
}

// 供测试与外部复用：导出 app、db 与内部工具函数（不改变原有行为）
module.exports = {
  app, db,
  // 认证 / 基础工具
  hashPassword, newSalt, verifyPassword, sessionExpiry, parseCookies, publicUser,
  pad, fmtDate, localToday, weekRange, resolveToday, normalizeSubtasks,
  // 校验与字段白名单
  validate, EDITABLE_FIELDS, validateExam, EXAM_FIELDS, validTagName,
  // 查询（路由与 /api/bootstrap 共用）
  taskQuery, listTags, listOptions, listExams, listSemesters,
  // 标签（P1.5 多标签）
  normalizeTags, tagNamesOf, taskWithTags, decorateTasks,
  // 日期 / 考试 / 学期
  addDaysSrv, timeToMin, minToTime, examTaskTitle, examTaskDue,
  semesterName, semesterOverlap, importRows, importPayload,
  // 备份（P1.3）
  createBackup, listBackups, payloadFromBackup, BACKUP_DIR, BACKUP_NAME_RE,
  BACKUP_KEEP, BACKUP_NOTE_MAX, readBackupMeta, setBackupNote, backupLabel, backupStamp,
  ensureDailyBackup, hasAutoBackupOn, backupKindOf, backupDateOf, BACKUP_AT, BACKUP_POLL_MS,
};
