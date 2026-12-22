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

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------- API ----------

// 列表：支持 ?status=all|active|done&tag=xxx
app.get('/api/tasks', (req, res) => {
  const { status = 'all', tag } = req.query;
  const where = [];
  const params = {};
  if (status === 'active') where.push('done = 0');
  if (status === 'done') where.push('done = 1');
  if (tag) { where.push('tag = @tag'); params.tag = tag; }
  const sql = `SELECT * FROM tasks
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY done ASC, priority ASC,
      CASE WHEN due_date IS NULL THEN 1 ELSE 0 END, due_date ASC, id DESC`;
  res.json(db.prepare(sql).all(params));
});

// 所有已用标签（含数量）
app.get('/api/tags', (req, res) => {
  res.json(db.prepare(
    `SELECT tag, COUNT(*) AS count FROM tasks WHERE tag != '' GROUP BY tag ORDER BY tag`
  ).all());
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
  return errors;
}

// 新建
app.post('/api/tasks', (req, res) => {
  const errors = validate(req.body);
  if (errors.length) return res.status(400).json({ errors });
  const b = req.body;
  const info = db.prepare(
    `INSERT INTO tasks (title, notes, tag, priority, due_date)
     VALUES (@title, @notes, @tag, @priority, @due_date)`
  ).run({
    title: b.title.trim(),
    notes: (b.notes || '').toString(),
    tag: (b.tag || '').toString().trim(),
    priority: Number(b.priority || 2),
    due_date: b.due_date || null,
  });
  res.status(201).json(db.prepare('SELECT * FROM tasks WHERE id = ?').get(info.lastInsertRowid));
});

// 更新（含勾选完成）
app.put('/api/tasks/:id', (req, res) => {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: '任务不存在' });
  const errors = validate(req.body, true);
  if (errors.length) return res.status(400).json({ errors });

  const merged = { ...task, ...req.body, id: task.id };
  if (merged.title !== undefined) merged.title = String(merged.title).trim();
  if (merged.priority !== undefined) merged.priority = Number(merged.priority);
  if (merged.done !== undefined) merged.done = Number(merged.done);
  if (merged.due_date === '') merged.due_date = null;

  db.prepare(
    `UPDATE tasks SET title=@title, notes=@notes, tag=@tag, priority=@priority,
       due_date=@due_date, done=@done, updated_at=datetime('now')
     WHERE id=@id`
  ).run({
    id: task.id,
    title: merged.title,
    notes: merged.notes || '',
    tag: merged.tag || '',
    priority: merged.priority,
    due_date: merged.due_date,
    done: merged.done,
  });
  res.json(db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id));
});

// 删除
app.delete('/api/tasks/:id', (req, res) => {
  const info = db.prepare('DELETE FROM tasks WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: '任务不存在' });
  res.json({ ok: true });
});

// 清理已完成
app.delete('/api/tasks-done', (req, res) => {
  const info = db.prepare('DELETE FROM tasks WHERE done = 1').run();
  res.json({ ok: true, deleted: info.changes });
});

app.listen(PORT, () => {
  console.log(`Tasklist running at http://localhost:${PORT} (data: ${DATA_DIR})`);
});
