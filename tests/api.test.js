/**
 * 接口集成测试：起一个临时服务（随机端口 + 临时数据库），走真实 HTTP 验证路由行为，
 * 并把 P0 六项缺陷修复钉成回归用例。
 * 运行：npm test
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

// require server.js 之前先指定临时数据目录，避免污染真实的 data/tasks.db
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tasklist-api-'));
process.env.ADMIN_PASSWORD = 'test-admin-pw';

const {
  app, backupLabel: backupLabelOf, createBackup, listBackups, BACKUP_DIR, BACKUP_KEEP,
  ensureDailyBackup, hasAutoBackupOn, backupDateOf,
} = require('../server.js');

let server;
let BASE;
let adminCookie;
let u1; // 普通用户 u1 的会话 cookie

/** 发一个请求，返回 { status, data, setCookie } */
async function api(url, { method = 'GET', body, cookie = '' } = {}) {
  const res = await fetch(BASE + url, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
  });
  const txt = await res.text();
  let data;
  try { data = JSON.parse(txt); } catch { data = txt; }
  return { status: res.status, data, setCookie: res.headers.get('set-cookie') };
}
/** 从 Set-Cookie 头还原成请求用的 cookie 字符串 */
const cookieOf = (setCookie) => (setCookie ? 'sid=' + /sid=([^;]+)/.exec(setCookie)[1] : '');
/** 登录并拿到 cookie */
const login = async (username, password) =>
  cookieOf((await api('/api/auth/login', { method: 'POST', body: { username, password } })).setCookie);
/** 注册新用户（邀请码固定为 TEST-INVITE）并返回其 cookie */
async function register(username, password = 'secret123') {
  const r = await api('/api/auth/register', { method: 'POST', body: { username, password, invite: 'TEST-INVITE' } });
  assert.strictEqual(r.status, 201, `注册 ${username} 失败：${JSON.stringify(r.data)}`);
  return login(username, password);
}
/** 列出某账号的全部任务 */
const listTasks = async (cookie, qs = 'view=all') => (await api(`/api/tasks?${qs}`, { cookie })).data;

before(async () => {
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  BASE = `http://127.0.0.1:${server.address().port}`;
  adminCookie = await login('admin', 'test-admin-pw');
  assert.ok(adminCookie, '管理员应能登录');
});
after(() => server.close());

// ---------- 认证与权限 ----------

test('未登录访问受保护接口返回 401', async () => {
  const r = await api('/api/tasks');
  assert.strictEqual(r.status, 401);
  assert.strictEqual(r.data.error, '未登录');
});

test('未知 /api 路由返回 JSON 404（而不是 HTML）', async () => {
  const r = await api('/api/nope', { cookie: adminCookie });
  assert.strictEqual(r.status, 404);
  assert.strictEqual(r.data.error, '接口不存在');
});

test('邀请码：未设置时拒绝注册，设置后校验并拒绝重名/短用户名/短密码', async () => {
  assert.strictEqual((await api('/api/auth/register',
    { method: 'POST', body: { username: 'u1', password: 'secret123', invite: 'X' } })).status, 403, '未设邀请码应拒绝');
  assert.strictEqual((await api('/api/auth/register',
    { method: 'POST', body: { username: 'u1', password: 'secret123', invite: 'WRONG' } })).status, 403, '邀请码为空时任何值都算错');

  assert.strictEqual((await api('/api/admin/invite', { method: 'PUT', body: { invite: 'TEST-INVITE' }, cookie: adminCookie })).status, 200);
  assert.strictEqual((await api('/api/admin/invite', { cookie: adminCookie })).data.invite, 'TEST-INVITE');
  assert.strictEqual((await api('/api/auth/register',
    { method: 'POST', body: { username: 'u1', password: 'secret123', invite: 'WRONG' } })).status, 403, '邀请码错误');
  assert.strictEqual((await api('/api/auth/register',
    { method: 'POST', body: { username: 'a', password: 'secret123', invite: 'TEST-INVITE' } })).status, 400, '用户名过短');
  assert.strictEqual((await api('/api/auth/register',
    { method: 'POST', body: { username: 'u1', password: '123', invite: 'TEST-INVITE' } })).status, 400, '密码过短');

  u1 = await register('u1');
  assert.strictEqual((await api('/api/auth/register',
    { method: 'POST', body: { username: 'u1', password: 'secret123', invite: 'TEST-INVITE' } })).status, 409, '用户名重复');
  assert.strictEqual((await api('/api/auth/login', { method: 'POST', body: { username: 'u1', password: 'bad' } })).status, 401);
});

test('普通用户访问管理员接口返回 403', async () => {
  assert.strictEqual((await api('/api/admin/users', { cookie: u1 })).status, 403);
  assert.strictEqual((await api('/api/admin/invite', { cookie: u1 })).status, 403);
  assert.strictEqual((await api('/api/admin/users/999999', { method: 'DELETE', cookie: u1 })).status, 403);
});

test('登出后 cookie 立即失效', async () => {
  const c = await register('u4');
  assert.strictEqual((await api('/api/auth/me', { cookie: c })).status, 200);
  assert.strictEqual((await api('/api/auth/logout', { method: 'POST', cookie: c })).status, 200);
  assert.strictEqual((await api('/api/auth/me', { cookie: c })).status, 401);
});

// ---------- P0 回归 ----------

test('[P0-1.1] 200KB 请求体被接受，11MB 返回 413（而不是 500）', async () => {
  const ok = await api('/api/tags', { method: 'POST', body: { name: 'big-tag-probe', pad: 'x'.repeat(200 * 1024) }, cookie: u1 });
  assert.strictEqual(ok.status, 201, '修复前：body-parser 默认 100kb 上限会返回 413');
  assert.strictEqual((await api('/api/tags', { method: 'POST', body: { name: 'big-tag-probe' }, cookie: u1 })).status, 409, '证明上一步真的写入了');
  const tooBig = await api('/api/tags', { method: 'POST', body: { name: 'huge', pad: 'x'.repeat(11 * 1024 * 1024) }, cookie: u1 });
  assert.strictEqual(tooBig.status, 413, '超过 10mb 应返回真实的 413，修复前被错误中间件改写成 500');
});

test('[P0-1.2] ?today= 覆盖服务器日期，非法值回退', async () => {
  const far = await api('/api/tasks', { method: 'POST', body: { title: '2030 的任务', priority: 2, due_date: '2030-06-06' }, cookie: u1 });
  assert.strictEqual(far.status, 201);
  const withToday = await api('/api/tasks?view=today&today=2030-06-06', { cookie: u1 });
  assert.ok(withToday.data.some((t) => t.id === far.data.id), '传入 today 时应包含该任务');
  const without = await api('/api/tasks?view=today', { cookie: u1 });
  assert.ok(!without.data.some((t) => t.id === far.data.id), '默认用服务器日期时不应包含');
  const garbage = await api('/api/tasks?view=today&today=not-a-date', { cookie: u1 });
  assert.deepStrictEqual(garbage.data.map((t) => t.id), without.data.map((t) => t.id), '非法 today 应回退到服务器日期');
  // 周区间同样随 today 推导
  assert.strictEqual((await api('/api/tasks?view=week&today=2030-06-06', { cookie: u1 })).data.length, 0, '2030-06-06 当周不含当天任务');
  assert.strictEqual((await api('/api/tasks?view=week&today=2030-06-03', { cookie: u1 })).data.length, 1, '周一视角应包含 06-06');
});

test('[P0-1.5] due= 筛选默认只返回未完成任务，显式 status 优先', async () => {
  const t = await api('/api/tasks', { method: 'POST', body: { title: '待完成', priority: 1, due_date: '2020-05-05' }, cookie: u1 });
  assert.strictEqual((await api('/api/tasks?view=all&due=2020-05-05', { cookie: u1 })).data.length, 1);
  await api(`/api/tasks/${t.data.id}`, { method: 'PUT', body: { done: 1 }, cookie: u1 });
  assert.strictEqual((await api('/api/tasks?view=all&due=2020-05-05', { cookie: u1 })).data.length, 0,
    '修复前会连带返回已完成任务');
  assert.strictEqual((await api('/api/tasks?status=done&due=2020-05-05', { cookie: u1 })).data.length, 1, '显式 status=done 时仍应返回');
  assert.strictEqual((await api('/api/tasks?status=active&due=2020-05-05', { cookie: u1 })).data.length, 0);

  const t2 = await api('/api/tasks', { method: 'POST', body: { title: '无日期', priority: 3 }, cookie: u1 });
  await api(`/api/tasks/${t2.data.id}`, { method: 'PUT', body: { done: 1 }, cookie: u1 });
  assert.strictEqual((await api('/api/tasks?view=all&due=none', { cookie: u1 })).data.length, 0, 'due=none 同源问题');
  assert.strictEqual((await api('/api/tasks?status=done&due=none', { cookie: u1 })).data.length, 1);
});

test('[P0-1.4] 改密后当前设备保留、其他设备被踢下线', async () => {
  const c = await register('u3');
  const other = await login('u3', 'secret123');
  assert.strictEqual((await api('/api/auth/me', { cookie: c })).status, 200);
  assert.strictEqual((await api('/api/auth/me', { cookie: other })).status, 200);

  assert.strictEqual((await api('/api/auth/password',
    { method: 'PUT', body: { old_password: 'nope', password: 'secret456' }, cookie: c })).status, 400, '旧密码错误');
  assert.strictEqual((await api('/api/auth/password',
    { method: 'PUT', body: { old_password: 'secret123', password: '123' }, cookie: c })).status, 400, '新密码过短');

  assert.strictEqual((await api('/api/auth/password',
    { method: 'PUT', body: { old_password: 'secret123', password: 'secret456' }, cookie: c })).status, 200);
  assert.strictEqual((await api('/api/auth/me', { cookie: c })).status, 200, '当前设备应仍在线');
  assert.strictEqual((await api('/api/auth/me', { cookie: other })).status, 401, '修复前：其他设备 session 仍有效');
  assert.strictEqual((await api('/api/auth/login', { method: 'POST', body: { username: 'u3', password: 'secret456' } })).status, 200);
  assert.strictEqual((await api('/api/auth/login', { method: 'POST', body: { username: 'u3', password: 'secret123' } })).status, 401);
});

// ---------- 任务 CRUD 与隔离 ----------

test('任务按账号隔离：非本人任务不可见、不可改、不可删', async () => {
  const mine = await api('/api/tasks', { method: 'POST', body: { title: 'u1 的任务', priority: 1 }, cookie: u1 });
  assert.strictEqual(mine.status, 201);
  const theirs = await api('/api/tasks', { method: 'POST', body: { title: 'admin 的任务', priority: 2 }, cookie: adminCookie });
  assert.strictEqual(theirs.status, 201);

  const ids = (await listTasks(u1)).map((t) => t.id);
  assert.ok(ids.includes(mine.data.id), '应看到自己的任务');
  assert.ok(!ids.includes(theirs.data.id), '不应看到别人的任务');
  assert.strictEqual((await api(`/api/tasks/${theirs.data.id}`, { method: 'PUT', body: { title: 'x' }, cookie: u1 })).status, 404);
  assert.strictEqual((await api(`/api/tasks/${theirs.data.id}`, { method: 'DELETE', cookie: u1 })).status, 404);
  assert.strictEqual((await api(`/api/tasks/${mine.data.id}`, { method: 'PUT', body: { title: '改过了' }, cookie: u1 })).data.title, '改过了');
  assert.strictEqual((await api('/api/tasks', { method: 'POST', body: {}, cookie: u1 })).status, 400, '缺 title 应 400');
  assert.strictEqual((await api('/api/tasks', { method: 'POST', body: { title: 'x', due_date: 'bad' }, cookie: u1 })).status, 400);
  assert.strictEqual((await api('/api/tasks', { method: 'POST', body: { title: 'x', start_date: '2030-01-01', due_date: '2020-01-01' }, cookie: u1 })).status, 400,
    'start_date 晚于 due_date 应 400');
});

test('软删除 → 垃圾桶 → 恢复 / 彻底删除', async () => {
  const t = await api('/api/tasks', { method: 'POST', body: { title: '临时任务', priority: 2 }, cookie: u1 });
  assert.strictEqual((await api(`/api/tasks/${t.data.id}`, { method: 'DELETE', cookie: u1 })).status, 200);
  assert.ok((await api('/api/tasks?view=trash', { cookie: u1 })).data.some((x) => x.id === t.data.id));
  assert.ok(!(await listTasks(u1)).some((x) => x.id === t.data.id), '软删除后不在正常列表');
  assert.strictEqual((await api(`/api/tasks/${t.data.id}/restore`, { method: 'POST', cookie: u1 })).status, 200);
  assert.strictEqual((await api(`/api/tasks/${t.data.id}/restore`, { method: 'POST', cookie: u1 })).status, 404, '不在垃圾桶中应 404');
  await api(`/api/tasks/${t.data.id}`, { method: 'DELETE', cookie: u1 });
  assert.strictEqual((await api(`/api/trash/${t.data.id}`, { method: 'DELETE', cookie: u1 })).status, 200);
  assert.strictEqual((await api(`/api/trash/${t.data.id}`, { method: 'DELETE', cookie: u1 })).status, 404, '已彻底删除再删应 404');
});

test('清理已完成：批量移入垃圾桶，可逐条恢复', async () => {
  const t = await api('/api/tasks', { method: 'POST', body: { title: '要清理的', priority: 3 }, cookie: u1 });
  await api(`/api/tasks/${t.data.id}`, { method: 'PUT', body: { done: 1 }, cookie: u1 });
  const r = await api('/api/tasks-done', { method: 'DELETE', cookie: u1 });
  assert.strictEqual(r.status, 200);
  assert.ok(r.data.deleted >= 1);
  assert.ok((await api('/api/tasks?view=trash', { cookie: u1 })).data.some((x) => x.id === t.data.id));
  assert.strictEqual((await api(`/api/tasks/${t.data.id}/restore`, { method: 'POST', cookie: u1 })).status, 200);
});

test('手动排序：reorder 校验 ids，并按给定顺序返回', async () => {
  assert.strictEqual((await api('/api/tasks/reorder', { method: 'POST', body: {}, cookie: u1 })).status, 400);
  assert.strictEqual((await api('/api/tasks/reorder', { method: 'POST', body: { ids: [] }, cookie: u1 })).status, 400);
  assert.strictEqual((await api('/api/tasks/reorder', { method: 'POST', body: { ids: ['x'] }, cookie: u1 })).status, 400);
  const ids = (await listTasks(u1, 'view=all&status=active&sort=manual')).map((t) => t.id);
  const reversed = [...ids].reverse();
  assert.strictEqual((await api('/api/tasks/reorder', { method: 'POST', body: { ids: reversed }, cookie: u1 })).status, 200);
  assert.deepStrictEqual((await listTasks(u1, 'view=all&status=active&sort=manual')).map((t) => t.id), reversed);
});

test('搜索：命中标题/备注/标签，LIKE 通配符被转义', async () => {
  const t = await api('/api/tasks', { method: 'POST', body: { title: '独一无二的标题', notes: 'abc123 备注', priority: 2 }, cookie: u1 });
  assert.strictEqual(t.status, 201);
  assert.ok((await api('/api/tasks?q=' + encodeURIComponent('独一无二'), { cookie: u1 })).data.some((x) => x.id === t.data.id));
  assert.ok((await api('/api/tasks?q=' + encodeURIComponent('abc123'), { cookie: u1 })).data.some((x) => x.id === t.data.id), '按备注搜索');
  assert.strictEqual((await api('/api/tasks?q=' + encodeURIComponent('不存在的东西'), { cookie: u1 })).data.length, 0);
  assert.ok((await api('/api/tasks?q=' + encodeURIComponent('%'), { cookie: u1 })).data.length === 0, '裸 % 不应匹配全部');
});

// ---------- 考试 ----------

test('考试：新建自动生成关联任务，更新会同步标题与时间', async () => {
  const ex = await api('/api/exams', {
    method: 'POST',
    body: { subject: '概率论', exam_date: '2020-09-09', start_time: '10:00', duration_min: 90, my_role: 'b', inv_a: '王老师' },
    cookie: u1,
  });
  assert.strictEqual(ex.status, 201);
  assert.strictEqual(ex.data.end_time, '11:30', 'end_time 由 start_time + duration 推导');
  assert.ok(ex.data.task_id, '应自动生成关联任务');
  assert.strictEqual((await listTasks(u1)).find((t) => t.id === ex.data.task_id).title, '监考（王老师/我）：概率论');
  assert.deepStrictEqual((await listTasks(u1)).find((t) => t.id === ex.data.task_id).tags, ['考试']);

  const upd = await api(`/api/exams/${ex.data.id}`, { method: 'PUT', body: { subject: '随机过程', start_time: '14:00' }, cookie: u1 });
  assert.strictEqual(upd.status, 200);
  assert.strictEqual(upd.data.end_time, '15:30');
  const synced = (await listTasks(u1)).find((t) => t.id === ex.data.task_id);
  assert.strictEqual(synced.title, '监考（王老师/我）：随机过程');
  assert.strictEqual(synced.due_time, '13:40', '默认提前 20 分钟到场');
  assert.strictEqual((await api('/api/exams/999999', { method: 'PUT', body: { subject: 'x' }, cookie: u1 })).status, 404);
  assert.strictEqual((await api('/api/exams', { method: 'POST', body: {}, cookie: u1 })).status, 400);
});

test('考试删除：task=0 保留关联任务，task=1 连带进垃圾桶，且可恢复', async () => {
  const ex = await api('/api/exams', { method: 'POST', body: { subject: '高等数学', exam_date: '2020-08-08', start_time: '09:00', duration_min: 120 }, cookie: u1 });
  const taskId = ex.data.task_id;

  const keep = await api(`/api/exams/${ex.data.id}?task=0`, { method: 'DELETE', cookie: u1 });
  assert.strictEqual(keep.status, 200);
  assert.strictEqual(keep.data.taskTrashed, false);
  assert.ok((await listTasks(u1)).some((t) => t.id === taskId), 'task=0 时任务应保留');

  assert.strictEqual((await api(`/api/exams/${ex.data.id}/restore`, { method: 'POST', cookie: u1 })).status, 200);
  assert.strictEqual((await api(`/api/exams/${ex.data.id}/restore`, { method: 'POST', cookie: u1 })).status, 404, '不在垃圾桶应 404');

  const both = await api(`/api/exams/${ex.data.id}?task=1`, { method: 'DELETE', cookie: u1 });
  assert.strictEqual(both.data.taskTrashed, true);
  assert.ok((await api('/api/tasks?view=trash', { cookie: u1 })).data.some((t) => t.id === taskId), 'task=1 时任务应进垃圾桶');
  assert.strictEqual((await api('/api/exams/999999', { method: 'DELETE', cookie: u1 })).status, 404);
});

test('[P0-1.3] 彻底删除任务后，考试的 task_id 被置空', async () => {
  const ex = await api('/api/exams', { method: 'POST', body: { subject: '线性代数', exam_date: '2020-06-06', start_time: '09:00', duration_min: 110 }, cookie: u1 });
  assert.strictEqual(ex.status, 201);
  const taskId = ex.data.task_id;
  await api(`/api/tasks/${taskId}`, { method: 'DELETE', cookie: u1 });
  assert.strictEqual((await api(`/api/trash/${taskId}`, { method: 'DELETE', cookie: u1 })).status, 200);
  const found = (await api('/api/exams', { cookie: u1 })).data.find((x) => x.id === ex.data.id);
  assert.strictEqual(found.task_id, null, '修复前 task_id 会悬空指向已删除的任务');
});

test('考试垃圾桶：彻底删除单条与清空', async () => {
  const ex = await api('/api/exams', { method: 'POST', body: { subject: '离散数学', exam_date: '2020-10-10', start_time: '09:00' }, cookie: u1 });
  await api(`/api/exams/${ex.data.id}?task=0`, { method: 'DELETE', cookie: u1 });
  assert.ok((await api('/api/exams?view=trash', { cookie: u1 })).data.some((x) => x.id === ex.data.id));
  assert.strictEqual((await api(`/api/exams-trash/${ex.data.id}`, { method: 'DELETE', cookie: u1 })).status, 200);
  assert.ok(!(await api('/api/exams?view=trash', { cookie: u1 })).data.some((x) => x.id === ex.data.id));
  const ex2 = await api('/api/exams', { method: 'POST', body: { subject: '复变函数', exam_date: '2020-11-11', start_time: '09:00' }, cookie: u1 });
  await api(`/api/exams/${ex2.data.id}?task=0`, { method: 'DELETE', cookie: u1 });
  assert.ok((await api('/api/exams-trash', { method: 'DELETE', cookie: u1 })).data.deleted >= 1);
});

// ---------- 标签 / 字典 / 学期 ----------

test('标签：新建即入库，重命名同步任务，删除清空任务标签', async () => {
  const t = await api('/api/tasks', { method: 'POST', body: { title: '打标签的任务', tag: '临时标签', priority: 2 }, cookie: u1 });
  assert.ok((await api('/api/tags', { cookie: u1 })).data.some((x) => x.tag === '临时标签'), '建任务时自动登记标签');
  const ren = await api('/api/tags/' + encodeURIComponent('临时标签'), { method: 'PUT', body: { name: '改名后' }, cookie: u1 });
  assert.strictEqual(ren.status, 200);
  assert.strictEqual(ren.data.updated, 1);
  assert.deepStrictEqual((await listTasks(u1)).find((x) => x.id === t.data.id).tags, ['改名后']);
  assert.strictEqual((await api('/api/tags', { method: 'POST', body: { name: '改名后' }, cookie: u1 })).status, 409);
  assert.strictEqual((await api('/api/tags', { method: 'POST', body: { name: '' }, cookie: u1 })).status, 400);
  const del = await api('/api/tags/' + encodeURIComponent('改名后'), { method: 'DELETE', cookie: u1 });
  assert.strictEqual(del.status, 200);
  assert.strictEqual(del.data.cleared, 1);
  assert.deepStrictEqual((await listTasks(u1)).find((x) => x.id === t.data.id).tags, []);
});

test('[P1.5] 多标签：建 3 个（含重复）/ 按每个标签筛选 / 改成 1 个 / 彻底删除后级联清除', async () => {
  const t = await api('/api/tasks', {
    method: 'POST',
    body: { title: '多标签任务', priority: 2, tags: ['期末', '监考', '期末'] },
    cookie: u1,
  });
  assert.strictEqual(t.status, 201);
  assert.deepStrictEqual([...t.data.tags].sort(), ['监考', '期末'].sort(), '返回去重后的标签集合');

  for (const name of ['期末', '监考']) {
    const r = await api(`/api/tasks?view=all&tag=${encodeURIComponent(name)}`, { cookie: u1 });
    assert.ok(r.data.some((x) => x.id === t.data.id), `按「${name}」筛选应命中同一任务`);
  }
  assert.ok((await api('/api/tags', { cookie: u1 })).data.some((x) => x.tag === '期末' && x.count === 1),
    '新标签自动登记进标签库并计数');

  const upd = await api(`/api/tasks/${t.data.id}`, { method: 'PUT', body: { tags: ['监考'] }, cookie: u1 });
  assert.deepStrictEqual(upd.data.tags, ['监考'], 'PUT 是覆盖式更新，不是追加');
  assert.strictEqual((await api('/api/tags', { cookie: u1 })).data.find((x) => x.tag === '期末').count, 0,
    '摘掉后标签库仍保留该名字，计数归零');

  await api(`/api/tasks/${t.data.id}`, { method: 'DELETE', cookie: u1 });
  await api(`/api/trash/${t.data.id}`, { method: 'DELETE', cookie: u1 });
  assert.strictEqual((await api('/api/tags', { cookie: u1 })).data.find((x) => x.tag === '监考').count, 0,
    '任务被彻底删除后 task_tags 由外键级联清除');
});

test('字典：新建 / 重命名同步考试 / 删除清空字段 / kind 校验', async () => {
  const ex = await api('/api/exams', { method: 'POST', body: { subject: '大学物理', exam_date: '2020-07-07', start_time: '14:00', campus: '老校区' }, cookie: u1 });
  assert.strictEqual(ex.status, 201);
  assert.strictEqual((await api('/api/options', { method: 'POST', body: { kind: 'wrong', name: 'x' }, cookie: u1 })).status, 400);
  assert.strictEqual((await api('/api/options', { method: 'POST', body: { kind: 'campus', name: '新校区' }, cookie: u1 })).status, 201);
  assert.strictEqual((await api('/api/options', { method: 'POST', body: { kind: 'campus', name: '新校区' }, cookie: u1 })).status, 409);
  assert.strictEqual((await api('/api/options', { method: 'POST', body: { kind: 'campus', name: '' }, cookie: u1 })).status, 400);

  const ren1 = await api('/api/options/campus/' + encodeURIComponent('新校区'), { method: 'PUT', body: { name: '新校区B' }, cookie: u1 });
  assert.strictEqual(ren1.status, 200);
  assert.strictEqual(ren1.data.updated, 0, '没有考试用这个校区，同步 0 条');
  const ren2 = await api('/api/options/campus/' + encodeURIComponent('老校区'), { method: 'PUT', body: { name: '老校区A' }, cookie: u1 });
  assert.strictEqual(ren2.data.updated, 1, '重命名应同步考试字段');
  assert.strictEqual((await api('/api/exams', { cookie: u1 })).data.find((x) => x.id === ex.data.id).campus, '老校区A');
  const del = await api('/api/options/campus/' + encodeURIComponent('老校区A'), { method: 'DELETE', cookie: u1 });
  assert.strictEqual(del.data.cleared, 1);
  assert.strictEqual((await api('/api/exams', { cookie: u1 })).data.find((x) => x.id === ex.data.id).campus, '');
  assert.strictEqual((await api('/api/options?kind=wrong', { cookie: u1 })).status, 400);
});

test('学期：校验 / 命名推导 / 重叠拒绝 / 修改 / 删除 / 404', async () => {
  assert.strictEqual((await api('/api/semesters', { method: 'POST', body: { start_date: 'x' }, cookie: u1 })).status, 400);
  assert.strictEqual((await api('/api/semesters', { method: 'POST', body: { start_date: '2026-09-01', weeks: 99 }, cookie: u1 })).status, 400);
  const ok = await api('/api/semesters', { method: 'POST', body: { start_date: '2026-09-01', weeks: 20 }, cookie: u1 });
  assert.strictEqual(ok.status, 201);
  assert.strictEqual(ok.data.name, '2026-2027学年第一学期');
  assert.strictEqual((await api('/api/semesters', { method: 'POST', body: { start_date: '2026-09-08', weeks: 10 }, cookie: u1 })).status, 409);
  const upd = await api(`/api/semesters/${ok.data.id}`, { method: 'PUT', body: { weeks: 18 }, cookie: u1 });
  assert.strictEqual(upd.status, 200);
  assert.strictEqual(upd.data.weeks, 18);
  assert.strictEqual((await api('/api/semesters/999999', { method: 'PUT', body: { weeks: 10 }, cookie: u1 })).status, 404);
  assert.strictEqual((await api('/api/semesters/999999', { method: 'DELETE', cookie: u1 })).status, 404);
  assert.strictEqual((await api(`/api/semesters/${ok.data.id}`, { method: 'DELETE', cookie: u1 })).status, 200);
});

// ---------- 数据导入导出 ----------

test('导入：必须显式 replace:true，导入后覆盖该账号全部数据', async () => {
  const c = await register('u5');
  await api('/api/tasks', { method: 'POST', body: { title: '将被覆盖', priority: 1 }, cookie: c });
  assert.strictEqual((await api('/api/import', { method: 'POST', body: { tasks: [] }, cookie: c })).status, 400, '缺 replace 应拒绝');
  const imp = await api('/api/import', {
    method: 'POST',
    cookie: c,
    body: { replace: true, tasks: [{ title: '导入的任务', priority: 1, tag: '工作' }], tags: [{ name: '导入标签' }] },
  });
  assert.strictEqual(imp.status, 200);
  assert.strictEqual(imp.data.imported.tasks, 1);
  const list = await listTasks(c);
  assert.strictEqual(list.length, 1, '旧数据应被覆盖');
  assert.strictEqual(list[0].title, '导入的任务');
  assert.deepStrictEqual(list[0].tags, ['工作'], '旧备份的 tag 字符串应转成 tags 数组');
  assert.ok((await api('/api/tags', { cookie: c })).data.some((x) => x.tag === '导入标签'));
});

test('管理员：账号列表 / 不能删自己 / 删除账号级联清数据', async () => {
  const users = await api('/api/admin/users', { cookie: adminCookie });
  assert.strictEqual(users.status, 200);
  const adminId = users.data.find((u) => u.role === 'admin').id;
  assert.strictEqual((await api(`/api/admin/users/${adminId}`, { method: 'DELETE', cookie: adminCookie })).status, 400, '不能删除自己');
  assert.strictEqual((await api('/api/admin/users/999999', { method: 'DELETE', cookie: adminCookie })).status, 404);

  const c = await register('u6');
  await api('/api/tasks', { method: 'POST', body: { title: 'u6 的任务', priority: 1 }, cookie: c });
  const uid = (await api('/api/admin/users', { cookie: adminCookie })).data.find((u) => u.username === 'u6').id;
  assert.strictEqual((await api(`/api/admin/users/${uid}/password`, { method: 'PUT', body: { password: 'newpw123' }, cookie: adminCookie })).status, 200);
  assert.strictEqual((await api('/api/auth/me', { cookie: c })).status, 401, '管理员代改后该账号需重新登录');
  assert.strictEqual((await api('/api/auth/login', { method: 'POST', body: { username: 'u6', password: 'newpw123' } })).status, 200);
  assert.strictEqual((await api(`/api/admin/users/${uid}`, { method: 'DELETE', cookie: adminCookie })).status, 200);
  assert.strictEqual((await api('/api/auth/login', { method: 'POST', body: { username: 'u6', password: 'newpw123' } })).status, 401, '账号已删除');
});

test('普通用户不能删除管理员账号', async () => {
  const users = await api('/api/admin/users', { cookie: adminCookie });
  const adminId = users.data.find((u) => u.role === 'admin').id;
  assert.strictEqual((await api(`/api/admin/users/${adminId}`, { method: 'DELETE', cookie: u1 })).status, 403);
});

// ---------- 聚合接口 /api/bootstrap（P1.2） ----------

test('[P1.2] 聚合接口一次返回 list/tasks/trash/tags/options/semesters/exams，且受账号隔离', async () => {
  const r = await api('/api/bootstrap?view=all&sort=priority&today=2026-12-25', { cookie: u1 });
  assert.strictEqual(r.status, 200);
  for (const k of ['list', 'tasks', 'trash', 'tags', 'options', 'semesters', 'exams']) {
    assert.ok(Array.isArray(r.data[k]), `${k} 应为数组`);
  }
  // list 与直接调 /api/tasks 完全一致：两者共用同一套查询，杜绝两处逻辑漂移
  assert.deepStrictEqual(r.data.list, await listTasks(u1, 'view=all&sort=priority&today=2026-12-25'));
  assert.ok(r.data.tasks.every((t) => t.deleted_at === null), 'tasks 不应含垃圾桶内的任务');
  assert.deepStrictEqual(r.data.trash, await listTasks(u1, 'view=trash'));
  const adminIds = new Set((await listTasks(adminCookie)).map((t) => t.id));
  assert.ok(!r.data.tasks.some((t) => adminIds.has(t.id)), '不应混入他人的任务');
});

test('[P1.2] 聚合接口：view=exams 时 list 为空但 exams 有值；view=trash 时 list 等于 trash', async () => {
  const exView = await api('/api/bootstrap?view=exams', { cookie: u1 });
  assert.strictEqual(exView.status, 200);
  assert.deepStrictEqual(exView.data.list, [], '考试视图由 exams 渲染，list 应为空');
  assert.ok(exView.data.exams.length > 0, '前面的用例已建过考试');

  const trashView = await api('/api/bootstrap?view=trash', { cookie: u1 });
  assert.strictEqual(trashView.status, 200);
  assert.deepStrictEqual(trashView.data.list, trashView.data.trash, '垃圾桶视图下 list 即 trash');
});

test('[P1.2] 聚合接口：q/tag 只筛 list，tasks 仍是全量；未登录返回 401', async () => {
  const t = await api('/api/tasks', { method: 'POST', body: { title: '聚合筛选命中项', tag: '聚合标签', priority: 1 }, cookie: u1 });
  const byQ = await api('/api/bootstrap?view=all&q=' + encodeURIComponent('聚合筛选命中'), { cookie: u1 });
  assert.strictEqual(byQ.status, 200);
  assert.deepStrictEqual(byQ.data.list.map((x) => x.id), [t.data.id], 'q 只作用于 list');
  assert.ok(byQ.data.tasks.length > 1, 'tasks 仍是全量');

  const byTag = await api('/api/bootstrap?view=all&tag=' + encodeURIComponent('聚合标签'), { cookie: u1 });
  assert.deepStrictEqual(byTag.data.list.map((x) => x.id), [t.data.id], 'tag 只作用于 list');

  assert.strictEqual((await api('/api/bootstrap')).status, 401, '未登录应 401');
});

// ---------- 自动备份（P1.3） ----------
// 2026-12-25：快照是**整库**副本，/api/backups 整组路由收口给管理员（见文件末尾的 403 用例）。
// restore 作用于「请求者」，所以这一节的建任务 / 查任务也一并换成 adminCookie，否则恢复的是 admin 的数据。

test('[P1.3] 备份：手动快照 → 列表 → 下载 → 恢复当前账号数据', async () => {
  await api('/api/tasks', { method: 'POST', body: { title: '快照里的任务', priority: 1 }, cookie: adminCookie });
  const mk = await api('/api/backups', { method: 'POST', body: { note: '  期末考前留底  ' }, cookie: adminCookie });
  assert.strictEqual(mk.status, 201);
  assert.match(mk.data.name, /^tasks-\d{4}-\d{2}-\d{2}-\d{6}(?:-\d{1,3})?\.db$/, '快照名精确到秒 tasks-YYYY-MM-DD-HHMMSS.db');
  assert.ok(mk.data.size > 0, '快照非空');
  assert.strictEqual(mk.data.note, '期末考前留底', '建快照时可写备注，前后空白应被裁掉');
  assert.strictEqual(mk.data.label, backupLabelOf(mk.data.name), 'label 由文件名派生（2026-12-25 14:30:21）');

  const list = await api('/api/backups', { cookie: adminCookie });
  assert.strictEqual(list.status, 200);
  const row = list.data.find((b) => b.name === mk.data.name);
  assert.ok(row && row.size === mk.data.size, '列表含刚建的快照');
  assert.strictEqual(row.note, '期末考前留底', '列表里应带出备注');

  const dl = await api('/api/backups/' + mk.data.name, { cookie: adminCookie });
  assert.strictEqual(dl.status, 200, '可下载');

  // 快照之后再建一条，然后恢复 → 新那条被覆盖掉，快照里的仍在
  await api('/api/tasks', { method: 'POST', body: { title: '快照之后的任务', priority: 2 }, cookie: adminCookie });
  const rs = await api(`/api/backups/${encodeURIComponent(mk.data.name)}/restore`, { method: 'POST', cookie: adminCookie });
  assert.strictEqual(rs.status, 200);
  assert.ok(rs.data.imported.tasks >= 1, '恢复报告里应有任务数');
  assert.notStrictEqual(rs.data.safetyBackup, mk.data.name, '留底快照是另一个文件，不会盖掉被恢复的那份');

  const titles = (await listTasks(adminCookie)).map((x) => x.title);
  assert.ok(titles.includes('快照里的任务'), '快照里的任务应回来');
  assert.ok(!titles.includes('快照之后的任务'), '快照之后的改动应被覆盖掉');
});

test('[P1.3] 备份接口：非法文件名 400 / 不存在 404 / 未登录 401', async () => {
  assert.strictEqual((await api('/api/backups/..%2F..%2Fetc%2Fpasswd', { cookie: adminCookie })).status, 400, '路径穿越应被文件名白名单挡住');
  assert.strictEqual((await api('/api/backups/tasks-1999-01-01.db', { cookie: adminCookie })).status, 404, '不存在的快照');
  assert.strictEqual((await api('/api/backups/tasks-1999-01-01.db', { method: 'POST' })).status, 401, '未登录');
  assert.strictEqual((await api('/api/backups', { cookie: adminCookie })).status, 200);
  // 新增的 PUT / DELETE 同样要过文件名白名单与存在性检查
  assert.strictEqual((await api('/api/backups/..%2Fsecret', { method: 'PUT', body: { note: 'x' }, cookie: adminCookie })).status, 400, 'PUT 路径穿越');
  assert.strictEqual((await api('/api/backups/tasks-1999-01-01.db', { method: 'PUT', body: { note: 'x' }, cookie: adminCookie })).status, 404, 'PUT 不存在的快照');
  assert.strictEqual((await api('/api/backups/tasks-1999-01-01.db', { method: 'DELETE', cookie: adminCookie })).status, 404, 'DELETE 不存在的快照');
  assert.strictEqual((await api('/api/backups/tasks-1999-01-01.db', { method: 'PUT', body: { note: 'x' } })).status, 401, 'PUT 未登录');
  assert.strictEqual((await api('/api/backups/tasks-1999-01-01.db', { method: 'DELETE' })).status, 401, 'DELETE 未登录');
});

test('[P1.3] 备注与删除：改备注 / 清空备注 / 超长 400 / 类型错 400 / 删除后从列表消失', async () => {
  const mk = await api('/api/backups', { method: 'POST', cookie: adminCookie });
  assert.strictEqual(mk.status, 201);
  const url = `/api/backups/${encodeURIComponent(mk.data.name)}`;
  // 单条 GET 返回的是 .db 文件流，取备注一律走列表接口
  const noteOf = async () => {
    const l = await api('/api/backups', { cookie: adminCookie });
    const hit = l.data.find((b) => b.name === mk.data.name);
    return hit ? hit.note : null;
  };

  assert.strictEqual(mk.data.note, '', '不带 note 时默认为空');
  const put = await api(url, { method: 'PUT', body: { note: '改考前的最后一版' }, cookie: adminCookie });
  assert.strictEqual(put.status, 200);
  assert.strictEqual(put.data.note, '改考前的最后一版', 'PUT 应回写并回显');
  assert.strictEqual(await noteOf(), '改考前的最后一版', '列表应带出备注');

  const long = await api(url, { method: 'PUT', body: { note: 'x'.repeat(201) }, cookie: adminCookie });
  assert.strictEqual(long.status, 400, '超过 200 字应 400');
  assert.strictEqual((await api(url, { method: 'PUT', body: { note: 42 }, cookie: adminCookie })).status, 400, 'note 非字符串应 400');
  assert.strictEqual(await noteOf(), '改考前的最后一版', '失败的 PUT 不应改动原值');

  const cleared = await api(url, { method: 'PUT', body: { note: '   ' }, cookie: adminCookie });
  assert.strictEqual(cleared.status, 200);
  assert.strictEqual(cleared.data.note, '', '全空白视为清空');
  assert.strictEqual(await noteOf(), '', '清空后列表里也应为空');

  const del = await api(url, { method: 'DELETE', cookie: adminCookie });
  assert.strictEqual(del.status, 200);
  assert.ok(!(await api('/api/backups', { cookie: adminCookie })).data.some((b) => b.name === mk.data.name), '删除后不应再出现在列表');
  assert.strictEqual((await api(url, { cookie: adminCookie })).status, 404, '删除后不可再下载');
});

// ---------- 备份来源与保留策略（2026-12-25 改造：每天一次 / 自动留 30 份 / 手动永不自动删） ----------

test('[备份] 来源写进文件名：HTTP 建的是 tasks-(manual)，自动建的是 auto-(auto)', async () => {
  const mk = await api('/api/backups', { method: 'POST', body: { note: '手动留底' }, cookie: adminCookie });
  assert.strictEqual(mk.status, 201);
  assert.match(mk.data.name, /^tasks-\d{4}-\d{2}-\d{2}-\d{6}(?:-\d{1,3})?\.db$/);
  assert.strictEqual(mk.data.kind, 'manual', '走 HTTP 建的快照一律算手动');

  const autoFile = await createBackup({ kind: 'auto' });
  const autoName = path.basename(autoFile);
  assert.match(autoName, /^auto-\d{4}-\d{2}-\d{2}-\d{6}(?:-\d{1,3})?\.db$/, '自动快照前缀是 auto-');
  const row = (await api('/api/backups', { cookie: adminCookie })).data.find((b) => b.name === autoName);
  assert.ok(row, '自动快照也要出现在列表里');
  assert.strictEqual(row.kind, 'auto');
  assert.strictEqual(row.date, backupDateOf(autoFile), 'date 由文件名正则取，不再依赖 "tasks-" 的长度');
});

test('[备份] 旧格式 tasks-YYYY-MM.db（无时间段）仍兼容：能列出、算手动、date 正确', async () => {
  const file = await createBackup({ kind: 'manual' });
  const legacy = path.join(BACKUP_DIR, 'tasks-1999-01-01.db');
  fs.copyFileSync(file, legacy);
  const row = (await api('/api/backups', { cookie: adminCookie })).data.find((b) => b.name === 'tasks-1999-01-01.db');
  assert.ok(row, '旧格式快照应仍被列出');
  assert.strictEqual(row.date, '1999-01-01', '旧格式没有时间段，date 也不能错');
  assert.strictEqual(row.kind, 'manual', '旧格式一律算手动 → 不会被自动删');
  assert.strictEqual(row.label, '1999-01-01', '无时间段时 label 只有日期');
  fs.unlinkSync(legacy);
});

test(`[备份] 自动快照超过 BACKUP_KEEP(${BACKUP_KEEP}) 份只留最新的，手动快照一份都不删`, async () => {
  const manualBefore = listBackups().filter((b) => b.kind === 'manual').length;
  for (let i = 0; i < BACKUP_KEEP + 1; i++) await createBackup({ kind: 'auto' });
  const after = listBackups();
  assert.strictEqual(after.filter((b) => b.kind === 'auto').length, BACKUP_KEEP, '自动快照应裁到 BACKUP_KEEP 份');
  assert.strictEqual(after.filter((b) => b.kind === 'manual').length, manualBefore, '手动快照不参与自动裁剪');
});

test('[备份] ensureDailyBackup：未到 BACKUP_AT 不建；同一天重复调用只建一份', async () => {
  const before = listBackups().filter((b) => b.kind === 'auto').length;
  // 01:00 < BACKUP_AT(02:00) → 不建
  assert.strictEqual(await ensureDailyBackup(new Date(2001, 0, 2, 1, 0, 0)), null, '还没到点不应备份');
  assert.strictEqual(listBackups().filter((b) => b.kind === 'auto').length, before, '没到点时不该多出快照');

  const at = new Date(2001, 0, 2, 23, 59, 0);
  const made = await ensureDailyBackup(at);
  assert.ok(made, '过了 BACKUP_AT 且当天没有快照 → 补一份');
  assert.strictEqual(path.basename(made), 'auto-2001-01-02-235900.db', '文件名日期须与所查的那天一致');
  assert.ok(hasAutoBackupOn('2001-01-02'), '建完后当天应查得到 auto 快照');
  assert.strictEqual(await ensureDailyBackup(at), null, '同一天再查不应重复建');
});

// ---------- 2026-12-25 整体审查修复的回归 ----------

test('[任务] POST 接受 done:1（原来 validate 校验了 done，INSERT 却没这一列，静默丢成 0）', async () => {
  const r = await api('/api/tasks', { method: 'POST', body: { title: '建就是已完成', priority: 3, done: 1 }, cookie: u1 });
  assert.strictEqual(r.status, 201);
  assert.strictEqual(r.data.done, 1, '响应应回显 done=1');
  assert.ok((await api('/api/tasks?status=done', { cookie: u1 })).data.some((t) => t.id === r.data.id), '应能在「已完成」里查到');
  assert.strictEqual((await api('/api/tasks', { method: 'POST', body: { title: '不传 done' }, cookie: u1 })).data.done, 0, '不传时默认未完成');
});

test('[考试] PUT 回写 task_id：task_id 为 NULL 的考试连续编辑只建一个任务（原来每次都新建且永不回填）', async () => {
  const ex = await api('/api/exams', { method: 'POST', body: { subject: '概率论', exam_date: '2020-05-05', start_time: '10:00', duration_min: 90 }, cookie: u1 });
  assert.strictEqual(ex.status, 201);
  await api(`/api/tasks/${ex.data.task_id}`, { method: 'DELETE', cookie: u1 });
  await api(`/api/trash/${ex.data.task_id}`, { method: 'DELETE', cookie: u1 });   // 彻底删除 → 外键把 task_id 置空
  const before = (await api('/api/tasks?view=all', { cookie: u1 })).data.length;

  const put1 = await api(`/api/exams/${ex.data.id}`, { method: 'PUT', body: { subject: '概率论（补考）' }, cookie: u1 });
  assert.strictEqual(put1.status, 200);
  assert.ok(put1.data.task_id, 'PUT 必须把 syncExamTask 建出的任务回写到 exams.task_id（POST 一直有，PUT 漏了）');
  assert.strictEqual((await api('/api/tasks?view=all', { cookie: u1 })).data.length, before + 1, '只该新建 1 个任务');

  const put2 = await api(`/api/exams/${ex.data.id}`, { method: 'PUT', body: { subject: '概率论（再改）' }, cookie: u1 });
  assert.strictEqual(put2.data.task_id, put1.data.task_id, '第二次编辑应复用同一个任务');
  assert.strictEqual((await api('/api/tasks?view=all', { cookie: u1 })).data.length, before + 1, '第二次编辑不该再多出任务');
});

test('[备份] 整库快照收口给管理员：普通用户 list / 下载 / 删除 / 恢复一律 403', async () => {
  const name = (await api('/api/backups', { cookie: adminCookie })).data[0].name;
  assert.strictEqual((await api('/api/backups', { cookie: u1 })).status, 403, '普通用户不该看到别人的整库快照列表');
  assert.strictEqual((await api(`/api/backups/${encodeURIComponent(name)}`, { cookie: u1 })).status, 403, '不该能下载别人的整库副本');
  assert.strictEqual((await api('/api/backups', { method: 'POST', cookie: u1 })).status, 403, '不该能替全库建快照');
  assert.strictEqual((await api(`/api/backups/${encodeURIComponent(name)}`, { method: 'DELETE', cookie: u1 })).status, 403, '不该能删掉管理员的快照');
  assert.strictEqual((await api(`/api/backups/${encodeURIComponent(name)}/restore`, { method: 'POST', cookie: u1 })).status, 403);
  assert.strictEqual((await api('/api/backups', { cookie: adminCookie })).status, 200, '管理员照常可访问');
});

test('[视图] view=backlog 只返回「过去未完成」的任务（无日期与未来的都不算积压）', async () => {
  const T = '2021-03-10';
  const mk = async (title, body = {}) => (await api('/api/tasks', { method: 'POST', body: { title, ...body }, cookie: u1 })).data;
  const past = await mk('积压-昨天', { due_date: '2021-03-09' });
  const sameDay = await mk('今天到期', { due_date: T });
  const future = await mk('本周之后', { due_date: '2021-03-20' });
  const undated = await mk('无日期');
  const donePast = await mk('过去已完成', { due_date: '2021-03-01', done: 1 });

  const ids = (await api(`/api/tasks?view=backlog&today=${T}`, { cookie: u1 })).data.map((t) => t.id);
  assert.ok(ids.includes(past.id), '过去未完成 → 属于积压');
  assert.ok(!ids.includes(sameDay.id), '今天到期不算「过去」');
  assert.ok(!ids.includes(future.id), '未来的任务不算积压');
  assert.ok(!ids.includes(undated.id), '无日期的任务不算积压');
  assert.ok(!ids.includes(donePast.id), '已完成的任务不算积压');
});
