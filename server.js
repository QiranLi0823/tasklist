const path = require('path');
const fs = require('fs');
const express = require('express');
const Database = require('better-sqlite3');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

// 数据目录（存放 SQLite 文件，部署时挂载此目录即可持久化）
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'tasks.db'));
db.pragma('journal_mode = WAL');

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
`);

// 兼容旧库：补充新列（手动排序 / 截止时间 / 子任务）
const cols = db.prepare(`PRAGMA table_info(tasks)`).all().map((c) => c.name);
if (!cols.includes('sort_order')) {
  db.exec(`ALTER TABLE tasks ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`);
  db.exec(`UPDATE tasks SET sort_order = id`);
}
if (!cols.includes('due_time')) db.exec(`ALTER TABLE tasks ADD COLUMN due_time TEXT`);
if (!cols.includes('subtasks')) db.exec(`ALTER TABLE tasks ADD COLUMN subtasks TEXT NOT NULL DEFAULT '[]'`);
if (!cols.includes('deleted_at')) db.exec(`ALTER TABLE tasks ADD COLUMN deleted_at TEXT`);   // 非空 = 在垃圾桶
if (!cols.includes('start_date')) db.exec(`ALTER TABLE tasks ADD COLUMN start_date TEXT`);   // 跨日任务的开始日（可空，空=单日）

// 标签表（可管理的标签库；任务上的自由标签会自动登记进来）
db.exec(`
  CREATE TABLE IF NOT EXISTS tags (
    name       TEXT PRIMARY KEY,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
{
  const insTag = db.prepare(`INSERT OR IGNORE INTO tags (name) VALUES (?)`);
  ['工作', '学习', '生活'].forEach((t) => insTag.run(t));
  db.prepare(`SELECT DISTINCT tag FROM tasks WHERE tag != ''`).all().forEach((r) => insTag.run(r.tag));
}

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
function weekRange() {
  const now = new Date();
  const dow = (now.getDay() + 6) % 7; // 0=周一
  return {
    start: fmtDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow)),
    end: fmtDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow + 6)),
  };
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------- API ----------

// 列表：?view=all|today|week|backlog|done 或 ?status=&due= & tag=xxx & sort=priority|due|created|manual
app.get('/api/tasks', (req, res) => {
  const { status = 'all', tag, due, sort = 'priority', view, q } = req.query;
  const where = [];
  const params = {};
  const today = localToday();
  const { start: wkStart, end: wkEnd } = weekRange();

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
      where.push('done = 0 AND (due_date IS NULL OR due_date > @wkEnd)');
      params.wkEnd = wkEnd;
    } else if (view === 'done') {
      where.push('done = 1');
    } else {
      if (status === 'active') where.push('done = 0');
      if (status === 'done') where.push('done = 1');
      if (due === 'today') { where.push('due_date = @today'); params.today = today; }
      else if (due === 'week') { where.push('due_date BETWEEN @wkStart AND @wkEnd'); params.wkStart = wkStart; params.wkEnd = wkEnd; }
      else if (due === 'overdue') { where.push('due_date IS NOT NULL AND due_date < @today AND done = 0'); params.today = today; }
      else if (due === 'none') where.push('due_date IS NULL');
      else if (/^\d{4}-\d{2}-\d{2}$/.test(due || '')) { where.push('due_date = @dueExact'); params.dueExact = due; }
    }
  }
  if (tag) { where.push('tag = @tag'); params.tag = tag; }
  if (q && String(q).trim()) {
    // 转义 LIKE 通配符（% _ \），避免用户输入被当作通配符
    const like = String(q).trim().replace(/[\\%_]/g, (c) => '\\' + c);
    where.push(`(title LIKE @q ESCAPE '\\' OR notes LIKE @q ESCAPE '\\' OR tag LIKE @q ESCAPE '\\')`);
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
  const sql = `SELECT * FROM tasks
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY ${orderSql}`;
  res.json(db.prepare(sql).all(params));
});

// 手动排序：按传入 id 顺序重排
app.post('/api/tasks/reorder', (req, res) => {
  const { ids } = req.body || {};
  if (!Array.isArray(ids) || !ids.length
      || !ids.every((x) => Number.isInteger(Number(x)))) {
    return res.status(400).json({ error: 'ids 须为整数数组' });
  }
  const upd = db.prepare(`UPDATE tasks SET sort_order = @order, updated_at = datetime('now') WHERE id = @id AND deleted_at IS NULL`);
  db.transaction(() => {
    ids.forEach((id, i) => upd.run({ order: i + 1, id: Number(id) }));
  })();
  res.json({ ok: true });
});

// 标签库（含未使用的），附任务计数（不含垃圾桶内任务）
app.get('/api/tags', (req, res) => {
  res.json(db.prepare(`
    SELECT u.tag AS tag, COALESCE(c.count, 0) AS count FROM (
      SELECT name AS tag FROM tags
      UNION SELECT DISTINCT tag FROM tasks WHERE tag != '' AND deleted_at IS NULL
    ) u
    LEFT JOIN (SELECT tag, COUNT(*) AS count FROM tasks WHERE tag != '' AND deleted_at IS NULL GROUP BY tag) c
      ON c.tag = u.tag
    ORDER BY u.tag
  `).all());
});

function validTagName(name) {
  return typeof name === 'string' && name.trim() && name.trim().length <= 50;
}

// 新增标签
app.post('/api/tags', (req, res) => {
  const name = String((req.body || {}).name || '').trim();
  if (!validTagName(name)) return res.status(400).json({ error: 'name 必填且 ≤50 字' });
  const exists = db.prepare(`SELECT 1 FROM tags WHERE name = ?`).get(name)
    || db.prepare(`SELECT 1 FROM tasks WHERE tag = ? LIMIT 1`).get(name);
  if (exists) return res.status(409).json({ error: '标签已存在' });
  db.prepare(`INSERT INTO tags (name) VALUES (?)`).run(name);
  res.status(201).json({ ok: true, tag: name });
});

// 重命名标签（同步更新所有关联任务）
app.put('/api/tags/:name', (req, res) => {
  const old = req.params.name;
  const name = String((req.body || {}).name || '').trim();
  if (!validTagName(name)) return res.status(400).json({ error: 'name 必填且 ≤50 字' });
  if (name !== old) {
    const exists = db.prepare(`SELECT 1 FROM tags WHERE name = ?`).get(name)
      || db.prepare(`SELECT 1 FROM tasks WHERE tag = ? LIMIT 1`).get(name);
    if (exists) return res.status(409).json({ error: '目标标签已存在' });
  }
  const updated = db.transaction(() => {
    db.prepare(`DELETE FROM tags WHERE name = ?`).run(old);
    db.prepare(`INSERT OR IGNORE INTO tags (name) VALUES (?)`).run(name);
    return db.prepare(`UPDATE tasks SET tag = ?, updated_at = datetime('now') WHERE tag = ?`).run(name, old).changes;
  })();
  res.json({ ok: true, from: old, to: name, updated });
});

// 删除标签（关联任务清空标签）
app.delete('/api/tags/:name', (req, res) => {
  const name = req.params.name;
  const cleared = db.transaction(() => {
    db.prepare(`DELETE FROM tags WHERE name = ?`).run(name);
    return db.prepare(`UPDATE tasks SET tag = '', updated_at = datetime('now') WHERE tag = ?`).run(name).changes;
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
  if (t.tag !== undefined && String(t.tag).trim().length > 50) errors.push('tag 过长（最多 50 字）');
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
  const errors = validate(req.body);
  if (errors.length) return res.status(400).json({ errors });
  const b = req.body;
  if (b.start_date && b.due_date && b.start_date > b.due_date) {
    return res.status(400).json({ errors: ['start_date 不能晚于 due_date'] });
  }
  const info = db.prepare(
    `INSERT INTO tasks (title, notes, tag, priority, due_date, due_time, start_date, subtasks, sort_order)
     VALUES (@title, @notes, @tag, @priority, @due_date, @due_time, @start_date, @subtasks,
             COALESCE((SELECT MAX(sort_order) FROM tasks), 0) + 1)`
  ).run({
    title: b.title.trim(),
    notes: (b.notes || '').toString(),
    tag: (b.tag || '').toString().trim(),
    priority: Number(b.priority || 2),
    due_date: b.due_date || null,
    due_time: b.due_time || null,
    start_date: b.start_date || null,
    subtasks: JSON.stringify(normalizeSubtasks(b.subtasks)),
  });
  if (b.tag && String(b.tag).trim()) {
    db.prepare(`INSERT OR IGNORE INTO tags (name) VALUES (?)`).run(String(b.tag).trim());
  }
  res.status(201).json(db.prepare('SELECT * FROM tasks WHERE id = ?').get(info.lastInsertRowid));
});

// 更新（含勾选完成）——只接受白名单字段
const EDITABLE_FIELDS = ['title', 'notes', 'tag', 'priority', 'due_date', 'due_time', 'start_date', 'subtasks', 'done'];

app.put('/api/tasks/:id', (req, res) => {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: '任务不存在' });
  const errors = validate(req.body, true);
  if (errors.length) return res.status(400).json({ errors });

  const merged = { ...task };
  for (const k of EDITABLE_FIELDS) {
    if (req.body[k] !== undefined) merged[k] = req.body[k];
  }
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

  db.prepare(
    `UPDATE tasks SET title=@title, notes=@notes, tag=@tag, priority=@priority,
       due_date=@due_date, due_time=@due_time, start_date=@start_date, subtasks=@subtasks, done=@done,
       updated_at=datetime('now')
     WHERE id=@id`
  ).run({
    id: task.id,
    title: merged.title,
    notes: merged.notes || '',
    tag: merged.tag || '',
    priority: merged.priority,
    due_date: merged.due_date,
    due_time: merged.due_time,
    start_date: merged.start_date,
    subtasks: merged.subtasks,
    done: merged.done,
  });
  if (merged.tag) db.prepare(`INSERT OR IGNORE INTO tags (name) VALUES (?)`).run(merged.tag);
  res.json(db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id));
});

// 删除（软删除 → 移入垃圾桶）
app.delete('/api/tasks/:id', (req, res) => {
  const info = db.prepare(
    `UPDATE tasks SET deleted_at = datetime('now') WHERE id = ? AND deleted_at IS NULL`
  ).run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: '任务不存在' });
  res.json({ ok: true, trashed: true });
});

// 从垃圾桶恢复
app.post('/api/tasks/:id/restore', (req, res) => {
  const info = db.prepare(
    `UPDATE tasks SET deleted_at = NULL, updated_at = datetime('now') WHERE id = ? AND deleted_at IS NOT NULL`
  ).run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: '任务不在垃圾桶中' });
  res.json(db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id));
});

// 清理已完成（软删除 → 移入垃圾桶）
app.delete('/api/tasks-done', (req, res) => {
  const info = db.prepare(
    `UPDATE tasks SET deleted_at = datetime('now') WHERE done = 1 AND deleted_at IS NULL`
  ).run();
  res.json({ ok: true, deleted: info.changes });
});

// 彻底删除单条（仅限垃圾桶内）
app.delete('/api/trash/:id', (req, res) => {
  const info = db.prepare(`DELETE FROM tasks WHERE id = ? AND deleted_at IS NOT NULL`).run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: '任务不在垃圾桶中' });
  res.json({ ok: true });
});

// 清空垃圾桶
app.delete('/api/trash', (req, res) => {
  const info = db.prepare(`DELETE FROM tasks WHERE deleted_at IS NOT NULL`).run();
  res.json({ ok: true, deleted: info.changes });
});

// ═══════════ 考试安排模块 ═══════════

db.exec(`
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
  CREATE TABLE IF NOT EXISTS options (
    kind       TEXT NOT NULL,                 -- campus | department
    name       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (kind, name)
  );
`);

// 兼容旧库：补充 my_role（我的监考身份：'a'=监考甲 / 'b'=监考乙）
// 该槽位不存名字、渲染为"我"，搭档姓名存到另一槽位
const examCols = db.prepare(`PRAGMA table_info(exams)`).all().map((c) => c.name);
if (!examCols.includes('my_role')) {
  db.exec(`ALTER TABLE exams ADD COLUMN my_role TEXT NOT NULL DEFAULT 'a'`);
}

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
  // my_role 槽位是"我"（不存名字），另一槽位是搭档姓名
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
  let task = x.task_id ? db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(x.task_id) : null;
  if (task && task.deleted_at) task = null;   // 任务在垃圾桶则不复活
  if (task) {
    db.prepare(
      `UPDATE tasks SET title=?, due_date=?, due_time=?, priority=?, updated_at=datetime('now') WHERE id=?`
    ).run(title, due_date, due_time, x.priority, task.id);
    return task.id;
  }
  const info = db.prepare(
    `INSERT INTO tasks (title, tag, priority, due_date, due_time, sort_order)
     VALUES (@title, '考试', @priority, @due_date, @due_time,
             COALESCE((SELECT MAX(sort_order) FROM tasks), 0) + 1)`
  ).run({ title, priority: x.priority, due_date, due_time });
  db.prepare(`INSERT OR IGNORE INTO tags (name) VALUES ('考试')`).run();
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
app.get('/api/exams', (req, res) => {
  const sql = req.query.view === 'trash'
    ? `SELECT * FROM exams WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, id DESC`
    : `SELECT * FROM exams WHERE deleted_at IS NULL ORDER BY exam_date ASC, start_time ASC, id ASC`;
  res.json(db.prepare(sql).all());
});

// 新建考试（自动同步生成监考任务）
app.post('/api/exams', (req, res) => {
  const errors = validateExam(req.body, false);
  if (errors.length) return res.status(400).json({ errors });
  const b = req.body;
  const x = {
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
    a_is_teacher: b.a_is_teacher ? 1 : 0,   // 复用为"搭档是任课老师"标记
    my_role: b.my_role === 'b' ? 'b' : 'a', // 我的监考身份槽位（该槽不存名字）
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
    `INSERT INTO exams (subject,teacher,exam_date,start_time,duration_min,end_time,campus,room,
       inv_a,inv_b,a_is_teacher,my_role,department,arrive_min,priority,notes)
     VALUES (@subject,@teacher,@exam_date,@start_time,@duration_min,@end_time,@campus,@room,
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
  const ex = db.prepare('SELECT * FROM exams WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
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
  db.prepare(
    `UPDATE exams SET subject=@subject, teacher=@teacher, exam_date=@exam_date, start_time=@start_time,
       duration_min=@duration_min, end_time=@end_time, campus=@campus, room=@room, inv_a=@inv_a,
       inv_b=@inv_b, a_is_teacher=@a_is_teacher, my_role=@my_role, department=@department, arrive_min=@arrive_min,
       priority=@priority, notes=@notes, updated_at=datetime('now')
     WHERE id=@id`
  ).run({ ...m, id: ex.id });
  const updated = db.prepare('SELECT * FROM exams WHERE id = ?').get(ex.id);
  db.transaction(() => syncExamTask(updated))();
  res.json(db.prepare('SELECT * FROM exams WHERE id = ?').get(ex.id));
});

// 删除考试（软删除；?task=1 默认一并把关联任务移入垃圾桶，task=0 保留任务）
app.delete('/api/exams/:id', (req, res) => {
  const ex = db.prepare('SELECT * FROM exams WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!ex) return res.status(404).json({ error: '考试不存在' });
  const alsoTask = req.query.task !== '0';
  let taskTrashed = false;
  db.transaction(() => {
    db.prepare(`UPDATE exams SET deleted_at = datetime('now') WHERE id = ?`).run(ex.id);
    if (alsoTask && ex.task_id) {
      const info = db.prepare(
        `UPDATE tasks SET deleted_at = datetime('now') WHERE id = ? AND deleted_at IS NULL`
      ).run(ex.task_id);
      taskTrashed = !!info.changes;
    }
  })();
  res.json({ ok: true, taskTrashed, taskId: ex.task_id });
});

// 恢复考试（关联任务由前端按需单独恢复）
app.post('/api/exams/:id/restore', (req, res) => {
  const info = db.prepare(
    `UPDATE exams SET deleted_at = NULL, updated_at = datetime('now') WHERE id = ? AND deleted_at IS NOT NULL`
  ).run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: '考试不在垃圾桶中' });
  res.json(db.prepare('SELECT * FROM exams WHERE id = ?').get(req.params.id));
});

// 彻底删除单条 / 清空考试垃圾桶
app.delete('/api/exams-trash/:id', (req, res) => {
  const info = db.prepare(`DELETE FROM exams WHERE id = ? AND deleted_at IS NOT NULL`).run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: '考试不在垃圾桶中' });
  res.json({ ok: true });
});
app.delete('/api/exams-trash', (req, res) => {
  const info = db.prepare(`DELETE FROM exams WHERE deleted_at IS NOT NULL`).run();
  res.json({ ok: true, deleted: info.changes });
});

// ---------- 字典（校区 / 开课院系） ----------

app.get('/api/options', (req, res) => {
  const kind = req.query.kind;
  if (kind && !['campus', 'department'].includes(kind)) {
    return res.status(400).json({ error: 'kind 须为 campus/department' });
  }
  const sql = `
    SELECT o.kind, o.name, (
      SELECT COUNT(*) FROM exams e
      WHERE e.deleted_at IS NULL
        AND ((o.kind = 'campus' AND e.campus = o.name) OR (o.kind = 'department' AND e.department = o.name))
    ) AS count
    FROM options o
    ${kind ? 'WHERE o.kind = @kind' : ''}
    ORDER BY o.kind, o.name`;
  res.json(db.prepare(sql).all(kind ? { kind } : {}));
});

app.post('/api/options', (req, res) => {
  const b = req.body || {};
  const kind = b.kind;
  const name = String(b.name || '').trim();
  if (!['campus', 'department'].includes(kind)) return res.status(400).json({ error: 'kind 须为 campus/department' });
  if (!name || name.length > 50) return res.status(400).json({ error: 'name 必填且 ≤50 字' });
  if (db.prepare('SELECT 1 FROM options WHERE kind = ? AND name = ?').get(kind, name)) {
    return res.status(409).json({ error: '选项已存在' });
  }
  db.prepare('INSERT INTO options (kind, name) VALUES (?, ?)').run(kind, name);
  res.status(201).json({ ok: true, kind, name });
});

const OPTION_COL = { campus: 'campus', department: 'department' };

app.put('/api/options/:kind/:name', (req, res) => {
  const { kind } = req.params;
  const old = req.params.name;
  const name = String((req.body || {}).name || '').trim();
  if (!OPTION_COL[kind]) return res.status(400).json({ error: 'kind 须为 campus/department' });
  if (!name || name.length > 50) return res.status(400).json({ error: 'name 必填且 ≤50 字' });
  if (name !== old && db.prepare('SELECT 1 FROM options WHERE kind = ? AND name = ?').get(kind, name)) {
    return res.status(409).json({ error: '目标选项已存在' });
  }
  const col = OPTION_COL[kind];
  const updated = db.transaction(() => {
    db.prepare('DELETE FROM options WHERE kind = ? AND name = ?').run(kind, old);
    db.prepare('INSERT OR IGNORE INTO options (kind, name) VALUES (?, ?)').run(kind, name);
    return db.prepare(`UPDATE exams SET ${col} = ?, updated_at = datetime('now') WHERE ${col} = ?`).run(name, old).changes;
  })();
  res.json({ ok: true, from: old, to: name, updated });
});

app.delete('/api/options/:kind/:name', (req, res) => {
  const { kind } = req.params;
  const name = req.params.name;
  if (!OPTION_COL[kind]) return res.status(400).json({ error: 'kind 须为 campus/department' });
  const col = OPTION_COL[kind];
  const cleared = db.transaction(() => {
    db.prepare('DELETE FROM options WHERE kind = ? AND name = ?').run(kind, name);
    return db.prepare(`UPDATE exams SET ${col} = '', updated_at = datetime('now') WHERE ${col} = ?`).run(name).changes;
  })();
  res.json({ ok: true, cleared });
});

// ═══════════ 学期设置 ═══════════

db.exec(`
  CREATE TABLE IF NOT EXISTS semesters (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,                 -- 由起始日自动推导
    start_date TEXT NOT NULL UNIQUE,          -- 教学周第 1 周的周一
    weeks      INTEGER NOT NULL DEFAULT 20,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// 命名规则：起始日在下半年(7-12月) → Y-(Y+1)学年第一学期；上半年(1-6月) → (Y-1)-Y学年第二学期
function semesterName(startDate) {
  const [y, m] = startDate.split('-').map(Number);
  return m >= 7 ? `${y}-${y + 1}学年第一学期` : `${y - 1}-${y}学年第二学期`;
}

// 检查 [start, start+weeks*7-1] 是否与已有学期区间重叠
function semesterOverlap(start, weeks, excludeId) {
  const DAY = 86400000;
  const s1 = Date.parse(start);
  const e1 = s1 + (weeks * 7 - 1) * DAY;
  for (const s of db.prepare(`SELECT * FROM semesters`).all()) {
    if (excludeId !== undefined && s.id === Number(excludeId)) continue;
    const s2 = Date.parse(s.start_date);
    const e2 = s2 + (s.weeks * 7 - 1) * DAY;
    if (s1 <= e2 && s2 <= e1) return s;
  }
  return null;
}

app.get('/api/semesters', (req, res) => {
  res.json(db.prepare(`SELECT * FROM semesters ORDER BY start_date DESC`).all());
});

app.post('/api/semesters', (req, res) => {
  const b = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.start_date || '')) {
    return res.status(400).json({ error: 'start_date 格式须为 YYYY-MM-DD' });
  }
  const weeks = b.weeks === undefined || b.weeks === '' ? 20 : Number(b.weeks);
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > 40) {
    return res.status(400).json({ error: 'weeks 须为 1-40 整数' });
  }
  const clash = semesterOverlap(b.start_date, weeks);
  if (clash) return res.status(409).json({ error: `与「${clash.name}」（${clash.start_date} 起）时间重叠` });
  const info = db.prepare(`INSERT INTO semesters (name, start_date, weeks) VALUES (?, ?, ?)`)
    .run(semesterName(b.start_date), b.start_date, weeks);
  res.status(201).json(db.prepare('SELECT * FROM semesters WHERE id = ?').get(info.lastInsertRowid));
});

app.put('/api/semesters/:id', (req, res) => {
  const s = db.prepare('SELECT * FROM semesters WHERE id = ?').get(req.params.id);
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
  const clash = semesterOverlap(start, weeks, s.id);
  if (clash) return res.status(409).json({ error: `与「${clash.name}」（${clash.start_date} 起）时间重叠` });
  db.prepare('UPDATE semesters SET name = ?, start_date = ?, weeks = ? WHERE id = ?')
    .run(semesterName(start), start, weeks, s.id);
  res.json(db.prepare('SELECT * FROM semesters WHERE id = ?').get(s.id));
});

app.delete('/api/semesters/:id', (req, res) => {
  const info = db.prepare('DELETE FROM semesters WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: '学期不存在' });
  res.json({ ok: true });
});

// ═══════════ 数据导入（全量恢复，覆盖当前数据） ═══════════

// 按表实际列插入：只用行里存在的列，缺失列走 DEFAULT；保留 id 以维持 exam.task_id 关联
function importRows(table, rows) {
  if (!Array.isArray(rows) || !rows.length) return 0;
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  const cache = {};
  let n = 0;
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const use = cols.filter((c) => r[c] !== undefined);
    if (!use.length) continue;
    const key = use.join(',');
    if (!cache[key]) {
      cache[key] = db.prepare(`INSERT INTO ${table} (${use.join(',')}) VALUES (${use.map((c) => '@' + c).join(',')})`);
    }
    const obj = {};
    for (const c of use) obj[c] = r[c];
    cache[key].run(obj);
    n++;
  }
  return n;
}

app.post('/api/import', (req, res) => {
  const b = req.body || {};
  if (b.replace !== true) {
    return res.status(400).json({ error: '需显式指定 replace:true（导入会覆盖当前全部数据）' });
  }
  const counts = db.transaction(() => {
    db.exec(`DELETE FROM tasks; DELETE FROM exams; DELETE FROM semesters; DELETE FROM tags; DELETE FROM options;
             DELETE FROM sqlite_sequence WHERE name IN ('tasks','exams','semesters');`);
    // 标签：兼容导出格式 [{tag,count}] 与原始行 [{name}]
    const tagIns = db.prepare(`INSERT OR IGNORE INTO tags (name) VALUES (?)`);
    let tn = 0;
    for (const t of (Array.isArray(b.tags) ? b.tags : [])) {
      const name = t && (t.name || t.tag);
      if (name) { tagIns.run(String(name)); tn++; }
    }
    return {
      tags: tn,
      options: importRows('options', b.options),
      semesters: importRows('semesters', b.semesters),
      tasks: importRows('tasks', [...(b.tasks || []), ...(b.trash || [])]),
      exams: importRows('exams', [...(b.exams || []), ...(b.examTrash || [])]),
    };
  })();
  res.json({ ok: true, imported: counts });
});

// 未匹配的 /api 路由 → JSON 404（须放在所有 API 路由之后）
app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));

// 统一错误处理：把未捕获异常转成 JSON，避免前端收到 HTML 500 解析失败
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: err.message || '服务器内部错误' });
});

const server = app.listen(PORT, () => {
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
