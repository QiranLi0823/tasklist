/**
 * 纯函数单元测试：只测 server.js 导出的工具与校验逻辑，不发 HTTP 请求。
 * 运行：npm test
 */
const { test } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

// require server.js 之前先指定临时数据目录，避免污染真实的 data/tasks.db
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tasklist-unit-'));
process.env.ADMIN_PASSWORD = 'unit-test-pw';

const S = require('../server.js');

// ---------- 日期工具 ----------

test('pad / fmtDate / localToday：补零与日期格式化', () => {
  assert.strictEqual(S.pad(5), '05');
  assert.strictEqual(S.pad(0), '00');
  assert.strictEqual(S.pad(12), '12');
  assert.strictEqual(S.fmtDate(new Date(2026, 0, 5)), '2026-01-05');
  assert.strictEqual(S.fmtDate(new Date(2026, 11, 24)), '2026-12-24');
  assert.match(S.localToday(), /^\d{4}-\d{2}-\d{2}$/);
});

test('weekRange：以周一为周起点，含跨年', () => {
  assert.deepStrictEqual(S.weekRange('2026-12-24'), { start: '2026-12-21', end: '2026-12-27' }); // 周四
  assert.deepStrictEqual(S.weekRange('2026-12-21'), { start: '2026-12-21', end: '2026-12-27' }); // 周一
  assert.deepStrictEqual(S.weekRange('2026-12-27'), { start: '2026-12-21', end: '2026-12-27' }); // 周日
  assert.deepStrictEqual(S.weekRange('2026-01-01'), { start: '2025-12-29', end: '2026-01-04' }); // 跨年
});

test('resolveToday：合法 ?today= 优先采用，非法值回退服务器日期', () => {
  assert.strictEqual(S.resolveToday({ query: { today: '2020-02-29' } }), '2020-02-29');
  assert.strictEqual(S.resolveToday({ query: { today: 'garbage' } }), S.localToday());
  assert.strictEqual(S.resolveToday({ query: { today: 20260101 } }), S.localToday(), '非字符串不采用');
  assert.strictEqual(S.resolveToday({ query: {} }), S.localToday());
  assert.strictEqual(S.resolveToday({}), S.localToday(), '缺 query 不抛错');
});

test('addDaysSrv / timeToMin / minToTime：日期与时间换算', () => {
  assert.strictEqual(S.addDaysSrv('2026-01-01', -1), '2025-12-31');
  assert.strictEqual(S.addDaysSrv('2026-12-31', 1), '2027-01-01');
  assert.strictEqual(S.addDaysSrv('2024-02-28', 1), '2024-02-29', '闰年 2 月有 29 日');
  assert.strictEqual(S.addDaysSrv('2026-02-28', 1), '2026-03-01', '平年直接进 3 月');
  assert.strictEqual(S.timeToMin('00:00'), 0);
  assert.strictEqual(S.timeToMin('09:30'), 570);
  assert.strictEqual(S.timeToMin('23:59'), 1439);
  assert.strictEqual(S.minToTime(570), '09:30');
  assert.strictEqual(S.minToTime(1440), '00:00', '跨天回绕');
  assert.strictEqual(S.minToTime(-60), '23:00', '负数回绕');
  for (let h = 0; h < 24; h++) assert.strictEqual(S.minToTime(h * 60), `${S.pad(h)}:00`);
});

// ---------- 认证 ----------

test('hashPassword / verifyPassword / sessionExpiry', () => {
  const salt = S.newSalt();
  const hash = S.hashPassword('secret123', salt);
  assert.match(hash, /^[0-9a-f]{128}$/, 'scrypt 64 字节 → 128 位十六进制');
  assert.strictEqual(S.hashPassword('secret123', salt), hash, '同盐同密码应得同一哈希');
  assert.notStrictEqual(S.hashPassword('secret123', S.newSalt()), hash, '不同盐应得不同哈希');
  assert.strictEqual(S.verifyPassword('secret123', salt, hash), true);
  assert.strictEqual(S.verifyPassword('secret124', salt, hash), false);
  assert.ok(Date.parse(S.sessionExpiry()) > Date.now() + 29 * 86400000, '会话有效期约 30 天');
});

test('publicUser 不泄露密码字段；parseCookies 解析 cookie 头', () => {
  const u = { id: 7, username: 'x', role: 'user', created_at: '2026-01-01 00:00:00', password_hash: 'h', salt: 's' };
  assert.deepStrictEqual(S.publicUser(u), { id: 7, username: 'x', role: 'user', created_at: '2026-01-01 00:00:00' });
  assert.deepStrictEqual(S.parseCookies({ headers: { cookie: 'sid=abc; x=1' } }), { sid: 'abc', x: '1' });
  assert.deepStrictEqual(S.parseCookies({ headers: {} }), {});
  assert.deepStrictEqual(S.parseCookies({ headers: { cookie: 'a=b%20c' } }), { a: 'b c' });
});

// ---------- 校验 ----------

test('validate：任务字段校验', () => {
  assert.deepStrictEqual(S.validate({ title: 'x' }), []);
  assert.deepStrictEqual(S.validate({}), ['title 必填']);
  assert.deepStrictEqual(S.validate({ title: '   ' }), ['title 必填']);
  assert.deepStrictEqual(S.validate({ title: 'a'.repeat(201) }), ['title 过长']);
  assert.deepStrictEqual(S.validate({}, true), [], 'partial 模式缺 title 不报错');

  assert.deepStrictEqual(S.validate({ title: 'x', priority: 1 }), []);
  assert.deepStrictEqual(S.validate({ title: 'x', priority: '3' }), [], '字符串数字可接受');
  assert.deepStrictEqual(S.validate({ title: 'x', priority: 4 }), ['priority 须为 1/2/3']);

  assert.deepStrictEqual(S.validate({ title: 'x', due_date: '2026-01-01' }), []);
  assert.deepStrictEqual(S.validate({ title: 'x', due_date: '' }), [], '空串视为未填');
  assert.deepStrictEqual(S.validate({ title: 'x', due_date: null }), []);
  assert.deepStrictEqual(S.validate({ title: 'x', due_date: '2026-1-1' }), ['due_date 格式须为 YYYY-MM-DD']);
  assert.deepStrictEqual(S.validate({ title: 'x', start_date: 'x' }), ['start_date 格式须为 YYYY-MM-DD']);

  assert.deepStrictEqual(S.validate({ title: 'x', due_time: '09:00' }), []);
  assert.deepStrictEqual(S.validate({ title: 'x', due_time: '9:00' }), ['due_time 格式须为 HH:MM']);
  assert.deepStrictEqual(S.validate({ title: 'x', due_time: '25:00' }), ['due_time 格式须为 HH:MM']);

  assert.deepStrictEqual(S.validate({ title: 'x', done: 0 }), []);
  assert.deepStrictEqual(S.validate({ title: 'x', done: 2 }), ['done 须为 0/1']);
  assert.deepStrictEqual(S.validate({ title: 'x', notes: 'a'.repeat(2001) }), ['notes 过长（最多 2000 字）']);
  assert.deepStrictEqual(S.validate({ title: 'x', tag: 'a'.repeat(51) }), ['tag 过长（最多 50 字）']);
  assert.deepStrictEqual(S.validate({ title: 'x', tags: ['a'.repeat(51)] }), ['tag 过长（最多 50 字）']);
  assert.deepStrictEqual(S.validate({ title: 'x', tags: '工作,学习' }), [], 'tags 也接受逗号字符串');
  assert.deepStrictEqual(S.validate({ title: 'x', tags: 42 }), ['tags 须为字符串数组']);
  assert.deepStrictEqual(S.validate({ title: 'x', tags: Array(21).fill('t') }), ['tags 最多 20 个']);

  const subErr = 'subtasks 须为 {text,done} 数组（≤50 条，单条 ≤200 字）';
  assert.deepStrictEqual(S.validate({ title: 'x', subtasks: [{ text: 'a', done: 1 }] }), []);
  assert.deepStrictEqual(S.validate({ title: 'x', subtasks: [{ text: '' }] }), [subErr]);
  assert.deepStrictEqual(S.validate({ title: 'x', subtasks: Array(51).fill({ text: 'a' }) }), [subErr]);
  assert.deepStrictEqual(S.validate({ title: 'x', subtasks: [{ text: 'a'.repeat(201) }] }), [subErr]);
});

test('normalizeTags：数组 / 逗号字符串 / 旧 tag 字段统一成去重数组', () => {
  assert.deepStrictEqual(S.normalizeTags(['工作', '学习']), ['工作', '学习']);
  assert.deepStrictEqual(S.normalizeTags([' 工作 ', '工作', '', '学习']), ['工作', '学习'], 'trim + 去重 + 去空');
  assert.deepStrictEqual(S.normalizeTags('工作, 学习，生活'), ['工作', '学习', '生活'], '中英文逗号都能分隔');
  assert.deepStrictEqual(S.normalizeTags('工作'), ['工作'], '兼容旧契约：单个字符串');
  assert.deepStrictEqual(S.normalizeTags(['a'.repeat(51), 'ok']), ['ok'], '超长的丢弃');
  assert.strictEqual(S.normalizeTags(Array(25).fill(0).map((_, i) => `t${i}`)).length, 20, '最多 20 个');
  assert.deepStrictEqual(S.normalizeTags(undefined), []);
  assert.deepStrictEqual(S.normalizeTags(null), []);
  assert.deepStrictEqual(S.normalizeTags(42), [], '非数组非字符串 → 空');
});

test('validateExam：考试字段校验', () => {
  const ok = { subject: '数学', exam_date: '2026-01-01', start_time: '09:00' };
  assert.deepStrictEqual(S.validateExam(ok, false), []);
  assert.deepStrictEqual(S.validateExam({}, true), [], 'partial 模式全字段可缺省');
  assert.deepStrictEqual(S.validateExam({}, false),
    ['subject 必填', 'exam_date 格式须为 YYYY-MM-DD', 'start_time 格式须为 HH:MM']);
  assert.deepStrictEqual(S.validateExam({ ...ok, subject: '' }), ['subject 必填']);
  assert.deepStrictEqual(S.validateExam({ ...ok, subject: 'a'.repeat(101) }), ['subject 过长（≤100）']);
  assert.deepStrictEqual(S.validateExam({ ...ok, end_time: '' }), [], '空串视为未填');
  assert.deepStrictEqual(S.validateExam({ ...ok, end_time: '25:00' }), ['end_time 格式须为 HH:MM']);
  assert.deepStrictEqual(S.validateExam({ ...ok, duration_min: 9 }), ['duration_min 须为 10-600 整数']);
  assert.deepStrictEqual(S.validateExam({ ...ok, duration_min: 110.5 }), ['duration_min 须为 10-600 整数']);
  assert.deepStrictEqual(S.validateExam({ ...ok, duration_min: 601 }), ['duration_min 须为 10-600 整数']);
  assert.deepStrictEqual(S.validateExam({ ...ok, arrive_min: 0 }), []);
  assert.deepStrictEqual(S.validateExam({ ...ok, arrive_min: 241 }), ['arrive_min 须为 0-240 整数']);
  assert.deepStrictEqual(S.validateExam({ ...ok, priority: 5 }), ['priority 须为 1/2/3']);
  assert.deepStrictEqual(S.validateExam({ ...ok, teacher: 'a'.repeat(51) }), ['teacher 过长（≤50）']);
  assert.deepStrictEqual(S.validateExam({ ...ok, room: 'a'.repeat(51) }), ['room 过长（≤50）']);
  assert.deepStrictEqual(S.validateExam({ ...ok, notes: 'a'.repeat(2001) }), ['notes 过长（≤2000）']);
});

test('validTagName：非空且 ≤50 字', () => {
  assert.ok(S.validTagName('a'));
  assert.ok(S.validTagName('a'.repeat(50)));
  assert.ok(!S.validTagName('a'.repeat(51)));
  assert.ok(!S.validTagName(''));
  assert.ok(!S.validTagName('   '));
  assert.ok(!S.validTagName(123));
  assert.ok(!S.validTagName(null));
});

test('EDITABLE_FIELDS / EXAM_FIELDS 字段白名单', () => {
  assert.deepStrictEqual(S.EDITABLE_FIELDS,
    ['title', 'notes', 'tags', 'priority', 'due_date', 'due_time', 'start_date', 'subtasks', 'done']);
  assert.deepStrictEqual(S.EXAM_FIELDS,
    ['subject', 'teacher', 'exam_date', 'start_time', 'duration_min', 'end_time',
      'campus', 'room', 'inv_a', 'inv_b', 'a_is_teacher', 'my_role', 'department', 'arrive_min', 'priority', 'notes']);
});

test('normalizeSubtasks：解析、清洗、截断到 50 条', () => {
  assert.deepStrictEqual(S.normalizeSubtasks('[{"text":" a ","done":true}]'), [{ text: 'a', done: 1 }]);
  assert.deepStrictEqual(S.normalizeSubtasks([{ text: 'a' }, { text: ' ' }, { text: 'b', done: 1 }]),
    [{ text: 'a', done: 0 }, { text: 'b', done: 1 }]);
  assert.deepStrictEqual(S.normalizeSubtasks('not json'), []);
  assert.deepStrictEqual(S.normalizeSubtasks('[1,2]'), [], '非对象元素被过滤');
  assert.deepStrictEqual(S.normalizeSubtasks({}), []);
  assert.deepStrictEqual(S.normalizeSubtasks(null), []);
  assert.deepStrictEqual(S.normalizeSubtasks(undefined), []);
  assert.strictEqual(S.normalizeSubtasks(Array(60).fill({ text: 'x' })).length, 50);
});

// ---------- 考试 → 任务同步 ----------

test('examTaskTitle：按 my_role 把「我」放到正确槽位', () => {
  const base = { subject: '数学' };
  assert.strictEqual(S.examTaskTitle({ ...base, my_role: 'a', inv_a: '', inv_b: '王老师' }), '监考（我/王老师）：数学');
  assert.strictEqual(S.examTaskTitle({ ...base, my_role: 'b', inv_a: '王老师', inv_b: '' }), '监考（王老师/我）：数学');
  assert.strictEqual(S.examTaskTitle({ ...base, my_role: 'a', inv_a: '李老师', inv_b: '王老师' }), '监考（我/王老师）：数学');
  assert.strictEqual(S.examTaskTitle({ ...base, my_role: 'b', inv_a: '', inv_b: '李老师' }), '监考（我）：数学');
  assert.strictEqual(S.examTaskTitle({ ...base, my_role: 'a', inv_a: '', inv_b: '' }), '监考（我）：数学');
  assert.strictEqual(S.examTaskTitle({ ...base, my_role: 'b', inv_a: '', inv_b: '' }), '监考（我）：数学');
});

test('examTaskDue：提前到场会跨到前一天', () => {
  assert.deepStrictEqual(S.examTaskDue({ exam_date: '2026-01-01', start_time: '09:00', arrive_min: 20 }),
    { due_date: '2026-01-01', due_time: '08:40' });
  assert.deepStrictEqual(S.examTaskDue({ exam_date: '2026-01-01', start_time: '00:10', arrive_min: 20 }),
    { due_date: '2025-12-31', due_time: '23:50' }, '00:10 提前 20 分钟应落到前一天 23:50');
  assert.deepStrictEqual(S.examTaskDue({ exam_date: '2026-03-01', start_time: '00:00', arrive_min: 0 }),
    { due_date: '2026-03-01', due_time: '00:00' });
  assert.deepStrictEqual(S.examTaskDue({ exam_date: '2026-03-01', start_time: '00:00', arrive_min: 1 }),
    { due_date: '2026-02-28', due_time: '23:59' });
});

// ---------- 学期 ----------

test('semesterName：按起始月推导学年与学期', () => {
  assert.strictEqual(S.semesterName('2026-09-01'), '2026-2027学年第一学期');
  assert.strictEqual(S.semesterName('2026-07-01'), '2026-2027学年第一学期');
  assert.strictEqual(S.semesterName('2026-06-30'), '2025-2026学年第二学期');
  assert.strictEqual(S.semesterName('2026-03-01'), '2025-2026学年第二学期');
  assert.strictEqual(S.semesterName('2026-01-01'), '2025-2026学年第二学期');
});

test('semesterOverlap：重叠判定 / 相邻不算重叠 / excludeId 生效 / 跨用户隔离', () => {
  const adminId = S.db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
  const sid = Number(S.db
    .prepare("INSERT INTO semesters (user_id, name, start_date, weeks) VALUES (?, '测试学期', '2026-09-01', 20)")
    .run(adminId).lastInsertRowid);
  // 2026-09-01 起 20 周 → 结束于 2027-01-18
  assert.strictEqual(S.semesterOverlap('2026-09-01', 20, undefined, adminId).id, sid, '完全相同 → 重叠');
  assert.strictEqual(S.semesterOverlap('2027-01-18', 1, undefined, adminId).id, sid, '末日压线 → 重叠');
  assert.strictEqual(S.semesterOverlap('2027-01-19', 1, undefined, adminId), null, '后移一天 → 不重叠');
  assert.strictEqual(S.semesterOverlap('2026-02-01', 1, undefined, adminId), null, '在之前 → 不重叠');
  assert.strictEqual(S.semesterOverlap('2026-09-01', 20, sid, adminId), null, 'excludeId 应排除自身');
  assert.strictEqual(S.semesterOverlap('2026-09-01', 20, undefined, adminId + 1), null, '其他用户不冲突');
});
