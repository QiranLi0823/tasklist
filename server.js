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
  const { status = 'all', tag, due, sort = 'priority', view } = req.query;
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
  const upd = db.prepare(`UPDATE tasks SET sort_order = @order, updated_at = datetime('now') WHERE id = @id`);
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
  const info = db.prepare(
    `INSERT INTO tasks (title, notes, tag, priority, due_date, due_time, subtasks, sort_order)
     VALUES (@title, @notes, @tag, @priority, @due_date, @due_time, @subtasks,
             COALESCE((SELECT MAX(sort_order) FROM tasks), 0) + 1)`
  ).run({
    title: b.title.trim(),
    notes: (b.notes || '').toString(),
    tag: (b.tag || '').toString().trim(),
    priority: Number(b.priority || 2),
    due_date: b.due_date || null,
    due_time: b.due_time || null,
    subtasks: JSON.stringify(normalizeSubtasks(b.subtasks)),
  });
  if (b.tag && String(b.tag).trim()) {
    db.prepare(`INSERT OR IGNORE INTO tags (name) VALUES (?)`).run(String(b.tag).trim());
  }
  res.status(201).json(db.prepare('SELECT * FROM tasks WHERE id = ?').get(info.lastInsertRowid));
});

// 更新（含勾选完成）——只接受白名单字段
const EDITABLE_FIELDS = ['title', 'notes', 'tag', 'priority', 'due_date', 'due_time', 'subtasks', 'done'];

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
  merged.subtasks = JSON.stringify(normalizeSubtasks(merged.subtasks));

  db.prepare(
    `UPDATE tasks SET title=@title, notes=@notes, tag=@tag, priority=@priority,
       due_date=@due_date, due_time=@due_time, subtasks=@subtasks, done=@done,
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

app.listen(PORT, () => {
  console.log(`Tasklist running at http://localhost:${PORT} (data: ${DATA_DIR})`);
});
