const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 给 <select> 赋值并同步自定义下拉外观（.xsel-btn 的文字读的是 select 的当前值）。
// 直接 `el.value = x` 是 property 赋值，XSel 的 attribute 监听抓不到，按钮会停在旧文字；
// 但也不能用 XSel.setValue——它会派发 change，而 applySettings / renderBackups 这类
// 「把数据填进表单」的场景派发 change 会触发保存设置、打开快照浮层等副作用。
const setSel = (sel, v) => {
  const el = typeof sel === 'string' ? $(sel) : sel;
  if (!el) return;
  el.value = v;
  if (window.XSel) XSel.refresh(el);
};

const now0 = new Date();
const state = {
  view: 'today',        // today | week | backlog | done | all
  tag: null,
  layout: 'list',       // list | calendar
  sort: 'section',      // section | priority | due | created | manual
  due: '',              // 时间线附加筛选：overdue | none | YYYY-MM-DD
  calYear: now0.getFullYear(),
  calMonth: now0.getMonth(),
  calMode: 'month',     // month | week
  ganttOn: false,       // 周视图甘特覆盖层开关（默认关）
  calAnchor: null,      // 周模式下当前周的锚点日期 YYYY-MM-DD
  selectedDate: null,
  q: '',                // 全局搜索关键词
  tlMode: 'rail',       // 时间线：rail 索引轨 | overlay 浮动 | pinned 固定
};

const WD_EN = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const WD_ZH = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const taskById = {};   // 撤销 / 抽屉用的本地缓存
let refreshSeq = 0;    // 刷新序号：丢弃过期的并发响应
let latestExams = [];  // 考试安排缓存
let examByTask = {};   // task_id -> exam（任务行/日历里补充监考信息）
let latestSemesters = [];  // 学期缓存（start_date DESC）
let currentUser = null;    // 当前登录用户
let booted = false;        // 应用是否已完成首次启动

function diffDays(a, b) { return Math.round((Date.parse(b) - Date.parse(a)) / 86400000); }

// 某日期落在哪个学期、第几教学周（超出总周数也继续计数，如考试周）
function semesterForDate(ds) {
  let best = null;
  for (const s of latestSemesters) {
    if (ds >= s.start_date && (!best || s.start_date > best.start_date)) best = s;
  }
  if (!best) return null;
  return { sem: best, week: Math.floor(diffDays(best.start_date, ds) / 7) + 1 };
}

// ---------- 基础工具 ----------

const pad = (n) => String(n).padStart(2, '0');

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function addDaysStr(base, n) {
  const [y, m, d] = base.split('-').map(Number);
  const dt = new Date(y, m - 1, d + n);
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
}

// 本周日（周一为一周起点）
function weekEndStr() {
  const now = new Date();
  const dow = (now.getDay() + 6) % 7; // 0=周一
  return addDaysStr(todayStr(), 6 - dow);
}

function isoWeek(d) {
  const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  t.setDate(t.getDate() + 3 - ((t.getDay() + 6) % 7));
  const week1 = new Date(t.getFullYear(), 0, 4);
  return 1 + Math.round(((t - week1) / 86400000 - 3 + ((week1.getDay() + 6) % 7)) / 7);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function parseSubs(raw) {
  if (Array.isArray(raw)) return raw;
  try { const a = JSON.parse(raw || '[]'); return Array.isArray(a) ? a : []; } catch { return []; }
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (res.status === 401 && !/\/api\/auth\/(login|register|me|logout)/.test(url)) {
    showAuthScreen();
    throw new Error('登录已过期');
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error((data.errors || [data.error || res.statusText]).join('; '));
  }
  return res.status === 204 ? null : res.json();
}

// ---------- 主刷新 ----------

async function refresh() {
  const seq = ++refreshSeq;
  const isExams = state.view === 'exams' && !state.due;
  const params = new URLSearchParams();
  if (state.q) { params.set('view', 'all'); params.set('q', state.q); }
  else if (state.due) { params.set('view', 'all'); params.set('due', state.due); }
  else params.set('view', state.view);
  if (state.tag) params.set('tag', state.tag);
  params.set('sort', state.sort === 'section' ? 'priority' : state.sort);
  params.set('today', todayStr());   // 以浏览器日期为准，避免服务器时区差异导致「今天」漂移

  // 单请求拿全：列表 + 全部任务 + 垃圾桶 + 标签 + 字典 + 学期 + 考试
  // （原先此处并发 6 个接口，搜索时每敲一次都要全部重来）
  const data = await api('/api/bootstrap?' + params);
  if (seq !== refreshSeq) return;   // 已有更新的刷新在途/完成，丢弃过期响应，避免旧数据覆盖新状态
  const { list: tasks, tasks: allTasks, trash: trashTasks, tags, exams, semesters, options } = data;
  if (options) optCache = options;   // 顺带预热字典缓存，考试表单可少一次请求
  latestExams = exams;
  examByTask = {};
  for (const x of exams) if (x.task_id) examByTask[x.task_id] = x;
  latestSemesters = semesters;
  for (const k in taskById) delete taskById[k];   // 重建缓存，清除已彻底删除的任务
  for (const t of allTasks) taskById[t.id] = t;
  for (const t of trashTasks) taskById[t.id] = t;
  for (const t of tasks) taskById[t.id] = t;

  renderMasthead(allTasks);
  renderNav(allTasks, trashTasks.length);
  renderTags(tags);
  renderTimeline(allTasks);
  renderDueFilterBar();
  renderList(tasks);

  // 版面显隐：列表 / 考试 / 日历
  $('#list-view').hidden = state.layout === 'calendar' || isExams;
  $('#exams-view').hidden = state.layout !== 'list' || !isExams;
  $('#quick-add').hidden = state.layout === 'calendar' || isExams;
  if (isExams) renderExams();

  // 搜索结果计数（考试视图由 renderExams 自己更新）
  const sc = $('#search-count');
  if (state.q && !isExams) { sc.textContent = `${tasks.length} 条结果`; sc.hidden = false; }
  else if (!state.q) sc.hidden = true;

  // 快速录入标签下拉 + 抽屉 datalist（来自后端标签库；重建时保留当前选择）
  const qaTag = $('#qa-tag').value, qaPri = $('#qa-priority').value;
  const allTags = [...new Set(tags.map((t) => t.tag))];
  $('#qa-tag').innerHTML = '<option value="">无标签</option>' +
    allTags.map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
  $('#tag-list').innerHTML = allTags.map((t) => `<option value="${escapeHtml(t)}">`).join('');
  setSel('#qa-tag', allTags.includes(qaTag) ? qaTag : '');
  setSel('#qa-priority', qaPri || String(settings.defPriority));
  if (pendingQa) {
    if (pendingQa.tag && allTags.includes(pendingQa.tag)) setSel('#qa-tag', pendingQa.tag);
    if (pendingQa.priority) setSel('#qa-priority', pendingQa.priority);
    pendingQa = null;
  }

  savePrefs();
  if (window.XSel) XSel.enhance(document);   // 本轮重写了 options / 新渲染了 select，同步自定义下拉外观
  if (state.layout === 'calendar') await renderCalendar(allTasks);
}

// ---------- 刊头 ----------

function renderMasthead(allTasks) {
  const now = new Date();
  const today = todayStr();
  const cur = semesterForDate(today);
  $('#mast-issue').textContent = `ISSUE No.${isoWeek(now)} · ${now.getFullYear()}` +
    (cur ? ` · ${cur.sem.name} · 教学周 ${cur.week}` : '');
  $('#mast-date').textContent = `${pad(now.getMonth() + 1)}·${pad(now.getDate())}`;
  $('#mast-sub').textContent = `${WD_ZH[now.getDay()]} · ${WD_EN[now.getDay()]}`;

  const done = allTasks.filter((t) => t.done).length;
  const pct = allTasks.length ? Math.round((done / allTasks.length) * 100) : 0;
  $('#prog-text').textContent = `${done}/${allTasks.length} DONE · ${pct}%`;
  $('#prog-fill').style.width = `${pct}%`;

  const overdue = allTasks.filter((t) => !t.done && t.due_date && t.due_date < today).length;
  $('#prog-overdue').hidden = !overdue;
  $('#overdue-n').textContent = overdue;
}

// ---------- 侧栏导航 / 标签 ----------

function renderNav(allTasks, trashCount) {
  const today = todayStr();
  const wkEnd = weekEndStr();
  const pend = allTasks.filter((t) => !t.done);
  const counts = {
    today: pend.filter((t) => t.due_date && t.due_date <= today).length,
    week: pend.filter((t) => t.due_date && t.due_date > today && t.due_date <= wkEnd).length,
    backlog: pend.filter((t) => t.due_date && t.due_date < today).length,   // 与 server 的 view=backlog 同口径：只数过去未完成的
    done: allTasks.length - pend.length,
    trash: trashCount || 0,
    exams: latestExams.length,
    all: pend.length,
  };
  document.querySelectorAll('#view-nav .nav-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === state.view && !state.due && !state.q);
    const c = b.querySelector('.nav-count');
    c.textContent = counts[b.dataset.view];
    c.hidden = !counts[b.dataset.view];
  });
}

function renderTags(tags) {
  $('#tag-filters').innerHTML = tags.map((t) =>
    `<button class="tag-chip ${state.tag === t.tag ? 'active' : ''}${t.count ? '' : ' zero'}" data-tag="${escapeHtml(t.tag)}">#${escapeHtml(t.tag)} <b class="tabular">${t.count}</b></button>`
  ).join('') || '<span class="side-none">暂无标签</span>';
}

// ---------- 标签管理卡片 ----------

async function loadTagManager() {
  renderTagRows(await api('/api/tags'));
}

function renderTagRows(tags) {
  $('#tag-rows').innerHTML = tags.map((t) => `
    <li class="tag-row" data-tag="${escapeHtml(t.tag)}">
      <span class="tag-name">#${escapeHtml(t.tag)}</span>
      <span class="tag-count tabular">${t.count} 任务</span>
      <span class="tag-row-actions">
        <button type="button" class="txt-btn tag-rename">改名</button>
        <button type="button" class="txt-btn tag-del">删除</button>
      </span>
    </li>`).join('') || '<li class="tag-none">暂无标签，在上方添加</li>';
}

function openTagManager() {
  $('#tag-card').hidden = false;
  $('#tag-scrim').hidden = false;
  $('#tag-new-input').value = '';
  loadTagManager().catch((err) => alert(err.message));
}

function closeTagManager() {
  if (window.XSel) XSel.close();
  $('#tag-card').hidden = true;
  $('#tag-scrim').hidden = true;
  refresh().catch((err) => alert(err.message));
}

$('#tag-manage').addEventListener('click', openTagManager);
$('#tag-card-close').addEventListener('click', closeTagManager);
$('#tag-scrim').addEventListener('click', closeTagManager);

$('#tag-add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#tag-new-input').value.trim();
  if (!name) return;
  try {
    await api('/api/tags', { method: 'POST', body: JSON.stringify({ name }) });
    $('#tag-new-input').value = '';
    await loadTagManager();
    await refresh();
  } catch (err) { alert(err.message); }
});

$('#tag-rows').addEventListener('click', async (e) => {
  const row = e.target.closest('.tag-row');
  if (!row) return;
  const tag = row.dataset.tag;
  try {
    if (e.target.closest('.tag-rename')) {
      row.innerHTML = `
        <input type="text" class="tag-rename-input" maxlength="50" value="${escapeHtml(tag)}">
        <span class="tag-row-actions">
          <button type="button" class="txt-btn tag-rename-save">保存</button>
          <button type="button" class="txt-btn tag-rename-cancel">取消</button>
        </span>`;
      const input = row.querySelector('.tag-rename-input');
      input.focus();
      input.select();
    } else if (e.target.closest('.tag-rename-cancel')) {
      await loadTagManager();
    } else if (e.target.closest('.tag-rename-save')) {
      const name = row.querySelector('.tag-rename-input').value.trim();
      if (!name || name === tag) { await loadTagManager(); return; }
      await api(`/api/tags/${encodeURIComponent(tag)}`, { method: 'PUT', body: JSON.stringify({ name }) });
      if (state.tag === tag) state.tag = name;
      showToast(`标签已改为「${name}」`, async () => {
        await api(`/api/tags/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify({ name: tag }) });
        if (state.tag === name) state.tag = tag;
      });
      await loadTagManager();
      await refresh();
    } else if (e.target.closest('.tag-del')) {
      const affected = await api(`/api/tasks?tag=${encodeURIComponent(tag)}`);
      if (affected.length && !(await confirmCard('删除标签', `删除标签「${tag}」？${affected.length} 条任务的标签将被清空（可撤销）`))) return;
      await api(`/api/tags/${encodeURIComponent(tag)}`, { method: 'DELETE' });
      if (state.tag === tag) state.tag = null;
      showToast(`已删除标签「${tag}」`, async () => {
        await api('/api/tags', { method: 'POST', body: JSON.stringify({ name: tag }) }).catch(() => {});
        for (const t of affected) {
          await api(`/api/tasks/${t.id}`, { method: 'PUT', body: JSON.stringify({ tags: [tag] }) });
        }
      });
      await loadTagManager();
      await refresh();
    }
  } catch (err) { alert(err.message); loadTagManager(); }
});

$('#tag-rows').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.classList.contains('tag-rename-input')) {
    e.preventDefault();
    e.target.closest('.tag-row').querySelector('.tag-rename-save').click();
  }
});

$('#view-nav').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-view]');
  if (!btn) return;
  const v = btn.dataset.view;
  state.view = v;
  state.due = '';
  state.q = '';
  $('#search-input').value = '';
  $('#search-clear').hidden = true;
  if (v === 'week') {
    // WEEK → 日历模式的周视图
    state.calMode = 'week';
    state.calAnchor = state.selectedDate || todayStr();
    if (state.layout !== 'calendar') switchLayout('calendar');
    else refresh().catch((err) => alert(err.message));
  } else {
    // TODAY / BACKLOG / DONE / TRASH / ALL → 列表模式对应视图
    if (state.layout !== 'list') switchLayout('list');
    else refresh().catch((err) => alert(err.message));
  }
});

$('#tag-filters').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-tag]');
  if (!btn) return;
  state.tag = state.tag === btn.dataset.tag ? null : btn.dataset.tag;
  refresh().catch((err) => alert(err.message));
});

// ---------- 任务行 ----------

// 今天截止且设了时间的任务 → 剩余时间提示
function dueCountdown(t) {
  if (t.done || !t.due_time || t.due_date !== todayStr()) return null;
  const now = new Date();
  const [hh, mm] = t.due_time.split(':').map(Number);
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm);
  const mins = Math.round((target - now) / 60000);
  const fmt = (abs) => abs >= 60
    ? `${Math.floor(abs / 60)} 小时${abs % 60 ? ` ${abs % 60} 分` : ''}`
    : `${abs} 分钟`;
  if (mins > 0) return { text: `剩 ${fmt(mins)}`, urgent: mins <= 60 };
  if (mins === 0) return { text: '即将到时', urgent: true };
  return { text: `超时 ${fmt(-mins)}`, urgent: true };
}

function metaHtml(t) {
  const today = todayStr();
  const parts = [`<b class="m-p p${t.priority}">P${t.priority}</b>`];
  for (const tg of t.tags || []) parts.push(`<span class="m-tag">#${escapeHtml(tg)}</span>`);
  const ex = examByTask[t.id];
  if (ex) {
    const bits = [];
    const place = [ex.campus, ex.room].filter(Boolean).join(' · ');
    if (place) bits.push(place);
    bits.push(`${ex.start_time}–${ex.end_time}`);
    parts.push(`<span class="m-exam tabular">${escapeHtml(bits.join(' · '))}</span>`);
  }
  if (t.due_date) {
    const [, m, d] = t.due_date.split('-');
    let cls = 'm-due', label = `DUE ${m}/${d}`;
    if (!t.done && t.due_date < today) { cls = 'm-due overdue'; label = `OVERDUE ${m}/${d}`; }
    else if (!t.done && t.due_date === today) label = `DUE TODAY ${m}/${d}`;
    if (t.due_time) label += ` ${t.due_time}`;
    parts.push(`<span class="${cls} tabular">${label}</span>`);
    const cd = dueCountdown(t);
    if (cd) parts.push(`<span class="m-cd${cd.urgent ? ' urgent' : ''}">${cd.text}</span>`);
  }
  const subs = parseSubs(t.subtasks);
  if (subs.length) {
    const dn = subs.filter((s) => s.done).length;
    parts.push(`<span class="m-sub tabular">☰ ${dn}/${subs.length}</span>`);
  }
  if (t.notes) parts.push('<span class="m-note" title="有备注">¶</span>');
  return parts.join('<i class="m-dot">·</i>');
}

function rowHtml(t) {
  const manual = state.sort === 'manual' && state.layout === 'list';
  const draggable = manual ? ' draggable="true"' : '';
  const move = manual
    ? `<span class="row-move"><button type="button" class="mv-up" aria-label="上移" tabindex="-1">↑</button><button type="button" class="mv-down" aria-label="下移" tabindex="-1">↓</button></span>`
    : '';
  return `
    <li class="row ${t.done ? 'done' : ''}" data-id="${t.id}" tabindex="0"${draggable}>
      <button class="check" type="button" role="checkbox" aria-checked="${t.done ? 'true' : 'false'}" aria-label="标记完成" tabindex="-1">${t.done ? '✓' : ''}</button>
      <span class="row-title">${escapeHtml(t.title)}</span>
      <span class="row-meta">${metaHtml(t)}</span>
      ${move}
    </li>`;
}

function sectionHtml(tasks) {
  const today = todayStr();
  const wkEnd = weekEndStr();
  const pending = tasks.filter((t) => !t.done);
  const doneTasks = tasks.filter((t) => t.done);
  const overdue = pending.filter((t) => t.due_date && t.due_date < today);
  const todayT = pending.filter((t) => t.due_date === today);
  const weekDates = [...new Set(pending
    .filter((t) => t.due_date && t.due_date > today && t.due_date <= wkEnd)
    .map((t) => t.due_date))].sort();
  const later = pending.filter((t) => t.due_date && t.due_date > wkEnd);
  const unsched = pending.filter((t) => !t.due_date);

  const secs = [];
  const add = (en, zh, arr) => { if (arr.length) secs.push({ en, zh, arr }); };
  add('OVERDUE', '已逾期', overdue);
  add('TODAY', '今天截止', todayT);
  for (const ds of weekDates) {
    const [y, m, d] = ds.split('-').map(Number);
    add(`${WD_EN[new Date(y, m - 1, d).getDay()]} ${m}/${d}`, '本周', pending.filter((t) => t.due_date === ds));
  }
  add('LATER', '本周之后', later);
  add('UNSCHEDULED', '无日期', unsched);
  add('DONE', '已完成', doneTasks);

  let html = '', no = 0;
  for (const s of secs) {
    no++;
    const rows = [...s.arr].sort((a, b) => a.priority - b.priority || a.id - b.id);
    html += `<li class="sec">
      <div class="sec-head">
        <span class="sec-no tabular">${pad(no)}</span>
        <span class="sec-en">${s.en}</span>
        <span class="sec-zh">${s.zh}</span>
        <span class="sec-count tabular">${s.arr.length}</span>
      </div>
      <ul class="sec-rows">${rows.map(rowHtml).join('')}</ul>
    </li>`;
  }
  if ((state.view === 'done' || state.view === 'all') && doneTasks.length) {
    html += '<li class="list-tail"><button type="button" id="clear-done" class="txt-btn boxed">清理已完成 CLEAR DONE</button></li>';
  }
  return html;
}

function trashRowHtml(t) {
  const d = (t.deleted_at || '').slice(0, 16).replace('T', ' ');
  return `
    <li class="row trash-row" data-id="${t.id}">
      <span class="trash-mark" aria-hidden="true">✕</span>
      <span class="row-title">${escapeHtml(t.title)}</span>
      <span class="row-meta"><span class="m-due tabular">删除于 ${d || '—'} UTC</span></span>
      <span class="trash-actions">
        <button type="button" class="txt-btn boxed tr-restore">恢复 RESTORE</button>
        <button type="button" class="txt-btn boxed tr-del">彻底删除</button>
      </span>
    </li>`;
}

function renderList(tasks) {
  if (state.view === 'trash' && !state.due) {
    $('#task-list').innerHTML = tasks.map(trashRowHtml).join('') +
      (tasks.length ? '<li class="list-tail"><button type="button" id="empty-trash" class="txt-btn boxed danger-text">清空垃圾桶 EMPTY TRASH</button></li>' : '');
  } else {
    $('#task-list').innerHTML = state.sort === 'section' ? sectionHtml(tasks) : tasks.map(rowHtml).join('');
  }
  $('#empty').innerHTML = state.view === 'trash'
    ? '— EMPTY —<br>垃圾桶是空的'
    : '— END OF ISSUE —<br>此视图暂无任务';
  $('#empty').hidden = state.layout === 'calendar' || tasks.length > 0;
}

// ---------- 行交互：勾选（动画+撤销）/ 打开抽屉 / 清理 ----------

async function handleListClick(e) {
  // 垃圾桶视图：恢复 / 彻底删除 / 清空
  if (state.view === 'trash' && !state.due) {
    try {
      if (e.target.closest('#empty-trash')) {
        const n = document.querySelectorAll('#task-list .trash-row').length;
        if (!(await confirmCard('清空垃圾桶', `清空垃圾桶？${n} 条任务将被彻底删除，不可恢复`))) return;
        await api('/api/trash', { method: 'DELETE' });
        await refresh();
        return;
      }
      const row = e.target.closest('.trash-row');
      if (!row) return;
      const id = row.dataset.id;
      if (e.target.closest('.tr-restore')) {
        await api(`/api/tasks/${id}/restore`, { method: 'POST' });
        showToast('已恢复任务', () => api(`/api/tasks/${id}`, { method: 'DELETE' }));
        await refresh();
      } else if (e.target.closest('.tr-del')) {
        const t = taskById[id];
        if (!(await confirmCard('彻底删除', `彻底删除「${t ? t.title : '任务'}」？此操作不可恢复`))) return;
        await api(`/api/trash/${id}`, { method: 'DELETE' });
        await refresh();
      }
    } catch (err) { alert(err.message); refresh(); }
    return;
  }

  if (e.target.closest('#clear-done')) { clearDone(); return; }
  const row = e.target.closest('.row');
  if (!row) return;
  const id = row.dataset.id;
  if (e.target.closest('.check')) {
    const t = taskById[id];
    const done = t && t.done ? 0 : 1;
    try {
      if (done && settings.anim) { row.classList.add('checking'); await sleep(520); }
      await api(`/api/tasks/${id}`, { method: 'PUT', body: JSON.stringify({ done }) });
      showToast(done ? '已完成，即将归档' : '已恢复为未完成',
        () => api(`/api/tasks/${id}`, { method: 'PUT', body: JSON.stringify({ done: done ? 0 : 1 }) }));
      await refresh();
    } catch (err) { alert(err.message); refresh(); }
    return;
  }
  const mv = e.target.closest('.mv-up, .mv-down');
  if (mv) { moveTask(row, mv.classList.contains('mv-up') ? -1 : 1); return; }
  openInspector(id);
}

// 触摸友好的手动排序：上移/下移一位（拖拽在触摸设备无效时的替代）
async function moveTask(row, dir) {
  if (!canManualReorder()) { showToast('手动排序请在「全部」视图、且无标签/搜索/日期筛选时使用'); return; }
  const rows = [...document.querySelectorAll('#task-list .row')];
  const i = rows.indexOf(row);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= rows.length) return;
  const ids = rows.map((r) => r.dataset.id);
  [ids[i], ids[j]] = [ids[j], ids[i]];
  try {
    await api('/api/tasks/reorder', { method: 'POST', body: JSON.stringify({ ids }) });
    await refresh();
  } catch (err) { alert(err.message); refresh(); }
}

$('#task-list').addEventListener('click', handleListClick);
$('#day-tasks').addEventListener('click', handleListClick);

async function clearDone() {
  const doneTasks = await api('/api/tasks?status=done');
  if (!doneTasks.length) return;
  if (!(await confirmCard('清理已完成', `将 ${doneTasks.length} 条已完成任务移入垃圾桶？`))) return;
  await api('/api/tasks-done', { method: 'DELETE' });
  showToast(`已将 ${doneTasks.length} 条已完成任务移入垃圾桶`, async () => {
    for (const t of doneTasks) await api(`/api/tasks/${t.id}/restore`, { method: 'POST' });
  });
  await refresh();
}

// ---------- 撤销提示条 ----------

let toastTimer = null;
function showToast(msg, undoFn) {
  const el = $('#toast');
  $('#toast-msg').textContent = msg;
  const btn = $('#toast-undo');
  btn.hidden = !undoFn;
  if (undoFn) {
    btn.onclick = async () => {
      hideToast();
      try { await undoFn(); await refresh(); } catch (err) { alert(err.message); refresh(); }
    };
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, (typeof settings !== 'undefined' && settings.undoMs) || 5000);
}
function hideToast() { $('#toast').hidden = true; clearTimeout(toastTimer); }

// ---------- 快速录入 ----------

$('#quick-add').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = $('#qa-title').value.trim();
  if (!title) return;
  const startDate = $('#qa-start').value || null;
  let dueDate = $('#qa-due').value || null;
  if (startDate && !dueDate) dueDate = startDate;   // 只填开始日则视为单日
  if (startDate && dueDate && startDate > dueDate) { alert('开始日期不能晚于截止日期'); return; }
  // 截止日期已过 → 先弹「ARE KIDDING?」确认卡（设置里可关：默认值 → 逾期提醒 WARN）
  if (dueDate && dueDate < todayStr() && settings.warnPastDue !== false) {
    const act = await kiddingCard(title, dueDate);
    if (!act) return;                        // 酸辣：不创建，录入栏里的内容原样保留
    if (act === 'move') dueDate = todayStr();
  }
  try {
    await api('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({
        title,
        tags: $('#qa-tag').value ? [$('#qa-tag').value] : [],
        priority: Number($('#qa-priority').value),
        start_date: startDate,
        due_date: dueDate,
      }),
    });
    $('#qa-title').value = '';
    $('#qa-start').value = '';
    $('#qa-due').value = '';
    syncDateHints();
    pendingQa = null;
    try { localStorage.removeItem(QA_KEY); } catch {}
    await refresh();
  } catch (err) { alert(err.message); }
});

// 日期框占位提示：空值时显示「开始/截止日期」，有值时隐藏
function syncDateHints() {
  ['qa-start', 'qa-due'].forEach((id) => {
    const el = $('#' + id);
    el.closest('.qa-date-wrap').classList.toggle('has-value', !!el.value);
  });
}
['qa-start', 'qa-due'].forEach((id) => {
  const el = $('#' + id);
  el.addEventListener('input', syncDateHints);
  el.addEventListener('change', syncDateHints);
});

// ---------- 手动拖拽排序 ----------

let dragId = null;

// 手动排序仅在「全部」视图且无标签/搜索/日期筛选时才安全：
// 否则提交的是可见子集，后端按 1..n 重排会打乱未显示任务的全局顺序。
function canManualReorder() {
  return state.sort === 'manual' && state.view === 'all' && !state.tag && !state.due && !state.q;
}

$('#task-list').addEventListener('dragstart', (e) => {
  const row = e.target.closest('.row');
  if (!row || state.sort !== 'manual') return;
  if (!canManualReorder()) {
    e.preventDefault();
    showToast('手动排序请在「全部」视图、且无标签/搜索/日期筛选时使用');
    return;
  }
  dragId = row.dataset.id;
  row.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
});

$('#task-list').addEventListener('dragend', () => {
  dragId = null;
  document.querySelectorAll('.row.dragging, .row.drag-over')
    .forEach((el) => el.classList.remove('dragging', 'drag-over'));
});

$('#task-list').addEventListener('dragover', (e) => {
  if (!canManualReorder() || !dragId) return;
  e.preventDefault();
  const row = e.target.closest('.row');
  document.querySelectorAll('.row.drag-over').forEach((el) => el.classList.remove('drag-over'));
  if (row && row.dataset.id !== dragId) row.classList.add('drag-over');
});

$('#task-list').addEventListener('drop', async (e) => {
  if (!canManualReorder() || !dragId) return;
  e.preventDefault();
  const target = e.target.closest('.row');
  if (!target || target.dataset.id === dragId) return;
  const ids = [...document.querySelectorAll('#task-list .row')].map((r) => r.dataset.id);
  const from = ids.indexOf(dragId);
  const to = ids.indexOf(target.dataset.id);
  ids.splice(to, 0, ids.splice(from, 1)[0]);
  dragId = null;
  try {
    await api('/api/tasks/reorder', { method: 'POST', body: JSON.stringify({ ids }) });
    await refresh();
  } catch (err) { alert(err.message); refresh(); }
});

$('#sort-select').addEventListener('change', (e) => {
  state.sort = e.target.value;
  refresh().catch((err) => alert(err.message));
});

// ---------- 全局搜索 ----------

let searchTimer = null;
$('#search-input').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.q = $('#search-input').value.trim();
    $('#search-clear').hidden = !$('#search-input').value;
    refresh().catch((err) => alert(err.message));
  }, 250);
});

$('#search-clear').addEventListener('click', () => {
  $('#search-input').value = '';
  state.q = '';
  $('#search-clear').hidden = true;
  refresh().catch((err) => alert(err.message));
});

// ---------- 键盘快捷键 ----------

// 是否有任意弹窗/抽屉打开（后台静默刷新与快捷键守卫共用）
function anyDialogOpen() {
  return ['inspector', 'set-card', 'tag-card', 'day-panel', 'exam-card', 'opt-card', 'exdel-card', 'sem-card', 'admin-card', 'confirm-card', 'pwd-card', 'kidding-card']
    .some((id) => { const el = document.getElementById(id); return el && !el.hidden; });
}

document.addEventListener('keydown', (e) => {
  // Esc：Inspector → 字典卡片 → 学期卡片 → 考试卡片 → 删除选择 → 标签卡片 → 当天卡片 → 时间线浮层
  if (e.key === 'Escape') {
    if (!$('#confirm-card').hidden) { closeConfirmCard(false); return; }
    if (!$('#snap-card').hidden) { closeSnapCard(); return; }   // 快照浮层盖在设置卡上，先关它
    if (!$('#pwd-card').hidden) { closePwdModal(); return; }
    if (!$('#admin-card').hidden) { closeAdminPanel(); return; }
    if (!$('#inspector').hidden) closeInspector();
    else if (!$('#set-card').hidden) closeSettings();
    else if (!$('#opt-card').hidden) closeOptManager();
    else if (!$('#sem-card').hidden) closeSemCard();
    else if (!$('#exam-card').hidden) closeExamForm();
    else if (!$('#exdel-card').hidden) closeExdel();
    else if (!$('#tag-card').hidden) closeTagManager();
    else if (!$('#day-panel').hidden) closeDayPanel();
    else if (state.tlMode === 'overlay') setTlMode('rail');
    return;
  }
  // ⌘K / Ctrl+K → 聚焦搜索
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (state.layout !== 'list') switchLayout('list');
    setTimeout(() => $('#search-input').focus(), 60);
    return;
  }
  const tn = (e.target.tagName || '').toLowerCase();
  const typing = tn === 'input' || tn === 'textarea' || tn === 'select' || e.target.isContentEditable;
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (anyDialogOpen()) return;

  if (e.key === '/') { e.preventDefault(); $('#search-input').focus(); return; }
  const k = e.key.toLowerCase();
  if (k === 'n') {
    e.preventDefault();
    if (state.layout !== 'list') switchLayout('list');
    if (state.view === 'exams') document.querySelector('#view-nav [data-view="today"]').click();
    setTimeout(() => $('#qa-title').focus(), 60);
  } else if (e.key >= '1' && e.key <= '6') {
    const map = { 1: 'today', 2: 'week', 3: 'backlog', 4: 'done', 5: 'trash', 6: 'exams' };
    document.querySelector(`#view-nav [data-view="${map[e.key]}"]`).click();
  } else if (e.key === '0') {
    document.querySelector('#view-nav [data-view="all"]').click();
  } else if (k === 'l') {
    if (state.layout !== 'list') switchLayout('list');
  } else if (k === 'c') {
    if (state.layout !== 'calendar') switchLayout('calendar');
  } else if (k === 's') {
    e.preventDefault(); openSettings();
  }
});

// 列表行键盘导航：↑↓ 移动焦点，Space 完成，Enter 编辑
$('#task-list').addEventListener('keydown', (e) => {
  const row = e.target.closest('.row');
  if (!row || row.classList.contains('trash-row')) return;
  const rows = [...document.querySelectorAll('#task-list .row:not(.trash-row)')];
  const i = rows.indexOf(row);
  if (e.key === 'ArrowDown' && i >= 0 && i < rows.length - 1) { e.preventDefault(); rows[i + 1].focus(); }
  else if (e.key === 'ArrowUp' && i > 0) { e.preventDefault(); rows[i - 1].focus(); }
  else if (e.key === ' ') { e.preventDefault(); row.querySelector('.check').click(); }
  else if (e.key === 'Enter') { e.preventDefault(); openInspector(row.dataset.id); }
});

// ---------- 视图切换（列表 / 日历） ----------

function switchLayout(layout, skipRefresh) {
  state.layout = layout;
  const isCal = layout === 'calendar';
  if (!isCal) closeDayPanel();
  $('.main').classList.toggle('cal-week', isCal && state.calMode === 'week');
  $('#list-view').hidden = isCal;
  $('#exams-view').hidden = true;   // refresh 会按当前视图恢复
  $('#calendar-view').hidden = !isCal;
  $('#quick-add').hidden = isCal;
  $('#empty').hidden = true;
  document.querySelectorAll('#layout-toggle .txt-btn')
    .forEach((b) => b.classList.toggle('active', b.dataset.layout === layout));
  if (!skipRefresh) refresh().catch((err) => alert(err.message));
}

$('#layout-toggle').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-layout]');
  if (btn && btn.dataset.layout !== state.layout) switchLayout(btn.dataset.layout);
});

// ---------- 时间线侧栏 ----------

const TL_MAX_SHOW = 3;
const TL_NEAR_DAYS = 14;

function tlLabel(ds, today, tomorrow) {
  const [y, m, d] = ds.split('-').map(Number);
  if (ds === today) return `TODAY ${m}/${d}`;
  if (ds === tomorrow) return `TMR ${m}/${d}`;
  return `${WD_EN[new Date(y, m - 1, d).getDay()]} ${m}/${d}`;
}

function tlTaskBtn(t) {
  return `<button class="tl-task${t.done ? ' done' : ''}" data-id="${t.id}">${escapeHtml(t.title)}</button>`;
}

function tlNodeHtml(key, label, tasks) {
  tasks = [...tasks].sort((a, b) => a.done - b.done || a.priority - b.priority || a.id - b.id);
  const activeN = tasks.filter((t) => !t.done).length;
  const active = state.due === key ? ' active' : '';
  const first = tasks.slice(0, TL_MAX_SHOW).map(tlTaskBtn).join('');
  let rest = '';
  if (tasks.length > TL_MAX_SHOW) {
    rest = `<div class="tl-extra">${tasks.slice(TL_MAX_SHOW).map(tlTaskBtn).join('')}</div>
      <span class="tl-more" role="button" tabindex="0">+${tasks.length - TL_MAX_SHOW} 更多</span>`;
  }
  return `<div class="tl-node${active}" data-due="${key}">
    <span class="tl-dot"></span>
    <div class="tl-main">
      <button class="tl-head" type="button">
        <span class="tl-label">${label}</span>
        ${activeN ? `<span class="tl-count tabular">${activeN}</span>` : ''}
      </button>
      <div class="tl-tasks">${first}${rest}</div>
    </div>
  </div>`;
}

function renderTimeline(allTasks) {
  const today = todayStr();
  const tomorrow = addDaysStr(today, 1);
  const overdue = [], byDate = {}, noDate = [];
  for (const t of allTasks) {
    if (!t.due_date) { noDate.push(t); continue; }
    if (t.due_date < today) { overdue.push(t); continue; }
    (byDate[t.due_date] = byDate[t.due_date] || []).push(t);
  }
  const dates = Object.keys(byDate).sort();
  const limit = addDaysStr(today, TL_NEAR_DAYS);
  const near = dates.filter((d) => d <= limit);
  const far = dates.filter((d) => d > limit);

  let html = '';
  if (overdue.length) html += tlNodeHtml('overdue', 'OVERDUE · 已逾期', overdue);
  for (const ds of near) html += tlNodeHtml(ds, tlLabel(ds, today, tomorrow), byDate[ds]);
  if (far.length) {
    const farActive = far.reduce((n, d) => n + byDate[d].filter((t) => !t.done).length, 0);
    html += `<div class="tl-node tl-group" data-group="later">
      <span class="tl-dot"></span>
      <div class="tl-main">
        <button class="tl-head" type="button">
          <span class="tl-label">LATER · 更晚</span>
          ${farActive ? `<span class="tl-count tabular">${farActive}</span>` : ''}
        </button>
        <div class="tl-sub">${far.map((d) => tlNodeHtml(d, tlLabel(d, today, tomorrow), byDate[d])).join('')}</div>
      </div>
    </div>`;
  }
  if (noDate.length) html += tlNodeHtml('none', 'NO DATE · 无日期', noDate);
  $('#timeline').innerHTML = html || '<span class="side-none">暂无排期</span>';
  renderRailMarks(overdue, byDate, noDate, today);
}

// 索引轨上的日期小方块（逾期=蓝 / 今天=黑 / 未来=灰 / 无日期=空心虚线）
function renderRailMarks(overdue, byDate, noDate, today) {
  const dates = Object.keys(byDate).sort();
  const MAX_MARKS = 30;
  let html = '';
  if (overdue.length) {
    html += `<span class="tl-mark overdue" title="已逾期 · ${overdue.filter((t) => !t.done).length} 条待办"></span>`;
  }
  for (const ds of dates.slice(0, MAX_MARKS)) {
    const n = byDate[ds].filter((t) => !t.done).length;
    const [, m, d] = ds.split('-');
    html += `<span class="tl-mark ${ds === today ? 'today' : 'future'}" title="${Number(m)}/${Number(d)} · ${n} 条待办"></span>`;
  }
  if (noDate.length) {
    html += `<span class="tl-mark nodate" title="无日期 · ${noDate.filter((t) => !t.done).length} 条"></span>`;
  }
  $('#tl-marks').innerHTML = html;
  const more = $('#tl-rail-more');
  more.hidden = dates.length <= MAX_MARKS;
  more.textContent = `+${dates.length - MAX_MARKS}`;
}

// ---------- 时间线三态：索引轨 / 浮动 / 固定 ----------

function setTlMode(mode) {
  state.tlMode = mode;
  const shell = $('.shell');
  shell.classList.toggle('tl-pinned', mode === 'pinned');
  shell.classList.toggle('tl-overlay', mode === 'overlay');
  $('#tl-pin').classList.toggle('active', mode === 'pinned');
  savePrefs();
}

$('#tl-rail').addEventListener('click', () => setTlMode('overlay'));
$('#tl-rail').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setTlMode('overlay'); }
});
$('#tl-collapse').addEventListener('click', () => setTlMode('rail'));
$('#tl-pin').addEventListener('click', () => setTlMode(state.tlMode === 'pinned' ? 'rail' : 'pinned'));

// 收起态：鼠标移到右侧自动浮动展开，移开延时收回（固定态 / 抽屉打开时不触发）
const tlSide = $('.timeline-side');
let tlHoverTimer = null;
tlSide.addEventListener('mouseenter', () => {
  clearTimeout(tlHoverTimer);
  if (!settings.hoverOpen) return;
  if (state.tlMode !== 'rail' || !$('#inspector').hidden) return;
  setTlMode('overlay');
});
tlSide.addEventListener('mouseleave', () => {
  if (state.tlMode !== 'overlay') return;
  clearTimeout(tlHoverTimer);
  tlHoverTimer = setTimeout(() => {
    if (state.tlMode === 'overlay') setTlMode('rail');
  }, 200);
});

// 浮动模式：点面板外自动收回
document.addEventListener('click', (e) => {
  if (state.tlMode !== 'overlay') return;
  if (e.target.closest('#tl-panel') || e.target.closest('#tl-rail')) return;
  setTlMode('rail');
});

function renderDueFilterBar() {
  const bar = $('#due-filter-bar');
  if (!state.due && !state.q) { bar.hidden = true; return; }
  const labels = { overdue: '已逾期', none: '无日期', today: '今天截止', week: '本周' };
  const parts = [];
  if (state.q) parts.push(`SEARCH · “${state.q}”`);
  if (state.due) parts.push(`FILTER · ${labels[state.due] || state.due}`);
  if (state.tag) parts.push(`#${state.tag}`);
  $('#due-filter-label').textContent = parts.join(' · ');
  bar.hidden = false;
}

$('#due-filter-clear').addEventListener('click', () => {
  state.due = '';
  state.q = '';
  $('#search-input').value = '';
  $('#search-clear').hidden = true;
  refresh().catch((err) => alert(err.message));
});

$('#timeline').addEventListener('click', (e) => {
  const taskBtn = e.target.closest('.tl-task');
  if (taskBtn) { locateTask(taskBtn.dataset.id); return; }
  const more = e.target.closest('.tl-more');
  if (more) { more.closest('.tl-node').classList.add('expanded'); return; }
  const head = e.target.closest('.tl-head');
  if (!head) return;
  const node = head.closest('.tl-node');
  if (!node) return;
  if (node.dataset.due) {
    state.due = state.due === node.dataset.due ? '' : node.dataset.due;
    refresh().catch((err) => alert(err.message));
  } else {
    node.classList.toggle('open');
  }
});

// 时间线键盘可达：「+N 更多」支持 Enter/Space 展开
$('#timeline').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const more = e.target.closest('.tl-more');
  if (more) { e.preventDefault(); more.closest('.tl-node').classList.add('expanded'); }
});

async function locateTask(id) {
  state.view = 'all'; state.tag = null; state.due = ''; state.q = '';
  $('#search-input').value = '';
  $('#search-clear').hidden = true;
  if (state.tlMode === 'overlay') setTlMode('rail');   // 收起浮层，露出高亮行
  if (state.layout !== 'list') switchLayout('list', true);   // 跳过内部刷新，下面统一刷新一次
  await refresh();
  const row = document.querySelector(`#task-list .row[data-id="${id}"]`);
  if (!row) return;
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 1600);
}

// 悬停任务标题 → 预览卡（同一项跳过重复重建，减少 mouseover 高频开销）
let lastPvId = null;
$('#timeline').addEventListener('mouseover', (e) => {
  const pv = $('#tl-preview');
  const btn = e.target.closest('.tl-task');
  if (!btn) { if (!pv.hidden) { pv.hidden = true; lastPvId = null; } return; }
  const id = btn.dataset.id;
  if (id === lastPvId && !pv.hidden) return;
  const t = taskById[id];
  if (!t) { pv.hidden = true; lastPvId = null; return; }
  lastPvId = id;
  const subs = parseSubs(t.subtasks);
  pv.innerHTML = `
    <div class="pv-kicker">PREVIEW</div>
    <div class="pv-title">${escapeHtml(t.title)}</div>
    ${t.notes ? `<div class="pv-notes">${escapeHtml(t.notes)}</div>` : ''}
    <div class="pv-meta">P${escapeHtml(t.priority)}${(t.tags || []).length ? ` · ${(t.tags || []).map((x) => '#' + escapeHtml(x)).join(' ')}` : ''}${t.due_date ? ` · DUE ${escapeHtml(t.due_date)}${t.due_time ? ' ' + escapeHtml(t.due_time) : ''}` : ''}${subs.length ? ` · 子任务 ${subs.filter((s) => s.done).length}/${subs.length}` : ''}${t.done ? ' · 已完成' : ''}</div>`;
  const r = btn.getBoundingClientRect();
  const pr = $('#tl-panel').getBoundingClientRect();
  const PV_W = 250;
  // 时间线在右侧：预览卡优先放到面板左侧，避免被面板遮挡
  let left = pr.left - PV_W - 12;
  if (left < 8) left = Math.min(Math.max(8, r.right + 10), window.innerWidth - PV_W - 8);
  pv.style.left = `${left}px`;
  pv.style.top = `${Math.min(Math.max(8, r.top - 8), window.innerHeight - 170)}px`;
  pv.hidden = false;
});
$('#timeline').addEventListener('mouseleave', () => { $('#tl-preview').hidden = true; lastPvId = null; });

// ---------- 右侧编辑抽屉 Inspector ----------

let inspSubs = [];
let inspDirty = false;   // 抽屉里有未保存修改
let inspCloseTimer = null;   // 关闭动画定时器句柄，避免与重开竞态
let inspLastFocus = null;    // 打开前的焦点元素，关闭后归还

function renderInspSubs() {
  $('#sub-list').innerHTML = inspSubs.map((s, i) => `
    <li class="sub-item ${s.done ? 'done' : ''}" data-i="${i}">
      <button type="button" class="check sub-check" aria-label="切换完成">${s.done ? '✓' : ''}</button>
      <span class="sub-text">${escapeHtml(s.text)}</span>
      <button type="button" class="txt-btn sub-del" aria-label="删除子任务">✕</button>
    </li>`).join('') || '<li class="sub-none">暂无子任务</li>';
  $('#sub-progress').textContent = `${inspSubs.filter((s) => s.done).length}/${inspSubs.length}`;
}

// 抽屉里的标签输入框是「逗号分隔的多标签串」，提交前拆成数组
// （服务端 normalizeTags 会再去空、去重、限长，这里只负责拆分）
function splitTagInput(v) {
  return String(v || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean).slice(0, 20);
}

function openInspector(id) {
  const t = taskById[id];
  if (!t) return;
  $('#ed-id').value = t.id;
  $('#ed-title').value = t.title;
  $('#ed-notes').value = t.notes || '';
  $('#ed-tag').value = (t.tags || []).join(', ');
  setSel('#ed-priority', t.priority);
  $('#ed-start').value = t.start_date || '';
  $('#ed-due').value = t.due_date || '';
  $('#ed-time').value = t.due_time || '';
  inspSubs = parseSubs(t.subtasks).map((s) => ({ text: s.text, done: s.done ? 1 : 0 }));
  renderInspSubs();
  inspDirty = false;
  inspLastFocus = document.activeElement;
  clearTimeout(inspCloseTimer);   // 取消上一次未完成的关闭，避免把刚打开的抽屉重新隐藏
  $('#inspector').hidden = false;
  requestAnimationFrame(() => {
    $('#inspector').classList.add('open');
    $('#ed-title').focus();
  });
  $('#scrim').hidden = false;
}

async function closeInspector(force) {
  if (force !== true && inspDirty && !(await confirmCard('放弃修改', '抽屉中有未保存的修改，确定关闭？'))) return;
  inspDirty = false;
  $('#inspector').classList.remove('open');
  $('#scrim').hidden = true;
  clearTimeout(inspCloseTimer);
  inspCloseTimer = setTimeout(() => {
    $('#inspector').hidden = true;
    if (inspLastFocus && document.contains(inspLastFocus)) inspLastFocus.focus();
    inspLastFocus = null;
  }, 220);
}

$('#insp-form').addEventListener('input', () => { inspDirty = true; });

$('#insp-close').addEventListener('click', () => closeInspector());
$('#scrim').addEventListener('click', () => closeInspector());

$('#insp-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = $('#ed-id').value;
  const startDate = $('#ed-start').value || null;
  let dueDate = $('#ed-due').value || null;
  if (startDate && !dueDate) dueDate = startDate;   // 只填开始日则视为单日
  if (startDate && dueDate && startDate > dueDate) { alert('开始日期不能晚于截止日期'); return; }
  try {
    await api(`/api/tasks/${id}`, {
      method: 'PUT',
      body: JSON.stringify({
        title: $('#ed-title').value.trim(),
        notes: $('#ed-notes').value,
        tags: splitTagInput($('#ed-tag').value),
        priority: Number($('#ed-priority').value),
        start_date: startDate,
        due_date: dueDate,
        due_time: $('#ed-time').value || null,
        subtasks: inspSubs,
      }),
    });
    inspDirty = false;
    closeInspector();
    await refresh();
  } catch (err) { alert(err.message); }
});

$('#ed-delete').addEventListener('click', async () => {
  const id = $('#ed-id').value;
  const t = taskById[id];
  if (!(await confirmCard('删除任务', `删除任务「${t ? t.title : ''}」？\n删除后会移入垃圾桶，可随时找回。`))) return;
  try {
    await api(`/api/tasks/${id}`, { method: 'DELETE' });
    closeInspector(true);
    showToast(`已将「${t ? t.title : '任务'}」移入垃圾桶`,
      () => api(`/api/tasks/${id}/restore`, { method: 'POST' }));
    await refresh();
  } catch (err) { alert(err.message); }
});

$('#sub-list').addEventListener('click', (e) => {
  const item = e.target.closest('.sub-item');
  if (!item) return;
  const i = Number(item.dataset.i);
  if (e.target.closest('.sub-check')) { inspSubs[i].done = inspSubs[i].done ? 0 : 1; inspDirty = true; renderInspSubs(); }
  else if (e.target.closest('.sub-del')) { inspSubs.splice(i, 1); inspDirty = true; renderInspSubs(); }
});

function addSub() {
  const v = $('#sub-input').value.trim();
  if (!v || inspSubs.length >= 50) return;
  inspSubs.push({ text: v, done: 0 });
  $('#sub-input').value = '';
  inspDirty = true;
  renderInspSubs();
}
$('#sub-add-btn').addEventListener('click', addSub);
$('#sub-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); addSub(); }
});

// ---------- 考试安排模块 ----------

function addMinutesToTime(hhmm, mins) {
  const [h, m] = hhmm.split(':').map(Number);
  let t = h * 60 + m + mins;
  t = ((t % 1440) + 1440) % 1440;
  return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
}

function timeDiffMinutes(a, b) {
  const [ah, am] = a.split(':').map(Number);
  const [bh, bm] = b.split(':').map(Number);
  let d = (bh * 60 + bm) - (ah * 60 + am);
  if (d <= 0) d += 1440;   // 跨天按次日算
  return d;
}

function examRowHtml(x) {
  const invA = x.my_role === 'a' ? '我' : (x.inv_a || '');
  const invB = x.my_role === 'b' ? '我' : (x.inv_b || '');
  const invs = [invA, invB].filter(Boolean).join(' / ') || '待定';
  const place = [x.campus, x.room].filter(Boolean).join(' · ') || '地点待定';
  return `
    <li class="row exam-row" data-id="${x.id}">
      <span class="ex-time tabular">${x.start_time}–${x.end_time}</span>
      <span class="row-title">${escapeHtml(x.subject)}</span>
      <span class="row-meta">
        <span class="m-tag">${escapeHtml(place)}</span>
        <i class="m-dot">·</i><span class="m-inv">监考 ${escapeHtml(invs)}</span>
        ${x.department ? `<i class="m-dot">·</i><span class="m-dept">${escapeHtml(x.department)}</span>` : ''}
        ${x.teacher ? `<i class="m-dot">·</i><span class="m-teacher">任课 ${escapeHtml(x.teacher)}</span>` : ''}
        ${x.task_id ? `<button type="button" class="txt-btn boxed ex-locate" data-task="${x.task_id}">关联任务</button>` : ''}
      </span>
    </li>`;
}

function examTrashRowHtml(x) {
  return `
    <li class="row trash-row" data-id="${x.id}">
      <span class="trash-mark" aria-hidden="true">✕</span>
      <span class="row-title">${escapeHtml(x.subject)} <span class="m-due tabular">${x.exam_date} ${x.start_time}–${x.end_time}</span></span>
      <span class="trash-actions">
        <button type="button" class="txt-btn boxed exr-restore">恢复 RESTORE</button>
        <button type="button" class="txt-btn boxed exr-del">彻底删除</button>
      </span>
    </li>`;
}

function renderExams() {
  const q = state.q.toLowerCase();
  let exams = latestExams;
  if (q) {
    exams = exams.filter((x) => [x.subject, x.teacher, x.inv_a, x.inv_b, x.room, x.campus, x.department]
      .some((v) => (v || '').toLowerCase().includes(q)));
    const sc = $('#search-count');
    sc.textContent = `${exams.length} 场匹配`;
    sc.hidden = false;
  }
  const today = todayStr();
  const byDate = {};
  for (const x of exams) (byDate[x.exam_date] = byDate[x.exam_date] || []).push(x);
  const dates = Object.keys(byDate).sort();

  const cur = semesterForDate(todayStr());
  const semLabel = cur ? `${cur.sem.name} · 今天第 ${cur.week} 教学周` : '未设置学期';
  let html = `<div class="ex-toolbar">
      <span class="ex-kicker">EXAMS <i>/ 考试安排 · 共 ${latestExams.length} 场</i></span>
      <span class="ex-semester tabular">${escapeHtml(semLabel)}</span>
      <span class="ex-toolbar-actions">
        <button class="txt-btn boxed" id="sem-manage" type="button">学期设置</button>
        <button class="btn-solid sm" id="exam-add" type="button">＋ 新增考试</button>
      </span>
    </div>`;
  if (!dates.length) {
    html += '<div class="empty">— EMPTY —<br>暂无考试安排</div>';
  }
  let no = 0;
  for (const ds of dates) {
    no++;
    const [y, m, d] = ds.split('-').map(Number);
    const past = ds < today;
    const sw = semesterForDate(ds);
    html += `<div class="sec">
      <div class="sec-head${past ? ' past' : ''}">
        <span class="sec-no tabular">${pad(no)}</span>
        <span class="sec-en">${ds === today ? 'TODAY · ' : ''}${WD_EN[new Date(y, m - 1, d).getDay()]} ${m}/${d}</span>
        <span class="sec-zh">${sw ? `第 ${sw.week} 教学周 · ` : ''}${past ? '已结束' : '考试日'}</span>
        <span class="sec-count tabular">${byDate[ds].length} 场</span>
      </div>
      <ul class="sec-rows task-rows">${byDate[ds].map(examRowHtml).join('')}</ul>
    </div>`;
  }
  html += `<div class="list-tail"><button type="button" id="exam-trash-toggle" class="txt-btn boxed">考试垃圾桶 EXAM TRASH</button></div>
    <ul id="exam-trash-list" class="task-rows" hidden></ul>`;
  $('#exams-view').innerHTML = html;
  if (window.XSel) XSel.enhance($('#exams-view'));
}

let examTrashCache = {};

async function toggleExamTrash(forceOpen) {
  const list = $('#exam-trash-list');
  if (!list) return;
  if (!forceOpen && !list.hidden) { list.hidden = true; return; }
  const rows = await api('/api/exams?view=trash');
  examTrashCache = {};
  rows.forEach((x) => { examTrashCache[x.id] = x; });
  list.innerHTML = rows.map(examTrashRowHtml).join('') || '<li class="day-none">垃圾桶是空的</li>';
  list.hidden = false;
}

$('#exams-view').addEventListener('click', async (e) => {
  try {
    if (e.target.closest('#exam-add')) { openExamForm(null); return; }
    if (e.target.closest('#sem-manage')) { openSemCard(); return; }
    const loc = e.target.closest('.ex-locate');
    if (loc) { locateTask(loc.dataset.task); return; }
    const trRow = e.target.closest('#exam-trash-list .row');
    if (trRow) {
      const id = trRow.dataset.id;
      if (e.target.closest('.exr-restore')) {
        await api(`/api/exams/${id}/restore`, { method: 'POST' });
        showToast('已恢复考试', () => api(`/api/exams/${id}`, { method: 'DELETE' }));
        await refresh();
        await toggleExamTrash(true);
      } else if (e.target.closest('.exr-del')) {
        const x = examTrashCache[id];
        if (!(await confirmCard('彻底删除考试', `彻底删除考试「${x ? x.subject : ''}」？此操作不可恢复`))) return;
        await api(`/api/exams-trash/${id}`, { method: 'DELETE' });
        await toggleExamTrash(true);
      }
      return;
    }
    if (e.target.closest('#exam-trash-toggle')) { await toggleExamTrash(); return; }
    const row = e.target.closest('.exam-row');
    if (row) openExamForm(Number(row.dataset.id));
  } catch (err) { alert(err.message); refresh(); }
});

// ---------- 考试表单卡片 ----------

let optCache = [];   // 字典选项 [{kind,name,count}]

function fillOptionSelects() {
  for (const [sel, kind] of [['#ex-campus', 'campus'], ['#ex-dept', 'department']]) {
    const el = $(sel);
    const cur = el.value;
    const names = optCache.filter((o) => o.kind === kind).map((o) => o.name);
    el.innerHTML = '<option value="">未选择</option>' +
      names.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
    if (names.includes(cur)) el.value = cur;
    if (window.XSel) XSel.refresh(sel);   // options 变了，同步自定义下拉的列表
  }
}

function syncPartner() {
  const on = $('#ex-partner-is-teacher').checked;
  $('#ex-partner').disabled = on;
  if (on) $('#ex-partner').value = $('#ex-teacher').value;
}

function syncExamEnd() {
  const start = $('#ex-start').value;
  const dur = Number($('#ex-dur').value);
  if (start && dur > 0) $('#ex-end').value = addMinutesToTime(start, dur);
}

function updateExWeekHint() {
  const ds = $('#ex-date').value;
  const w = ds ? semesterForDate(ds) : null;
  $('#ex-week-hint').textContent = w ? `第 ${w.week} 教学周` : (ds ? '不在学期内' : '');
}

async function openExamForm(id) {
  const x = id ? latestExams.find((e) => e.id === Number(id)) : null;
  $('#exam-card-title').innerHTML = x ? 'EXAM <i>/ 编辑考试</i>' : 'EXAM <i>/ 新增考试</i>';
  $('#ex-delete').hidden = !x;
  $('#ex-id').value = x ? x.id : '';
  try { optCache = await api('/api/options'); } catch { optCache = []; }
  $('#ex-subject').value = x ? x.subject : '';
  $('#ex-teacher').value = x ? x.teacher : '';
  $('#ex-date').value = x ? x.exam_date : '';
  $('#ex-start').value = x ? x.start_time : '';
  $('#ex-dur').value = x ? x.duration_min : settings.examDuration;
  $('#ex-room').value = x ? x.room : '';
  const role = x && x.my_role === 'b' ? 'b' : 'a';
  setSel('#ex-my-role', role);
  // 我的槽位不存名字，搭档姓名在另一槽位
  $('#ex-partner').value = x ? (role === 'a' ? x.inv_b : x.inv_a) : '';
  $('#ex-partner-is-teacher').checked = x ? !!x.a_is_teacher : false;
  $('#ex-arrive').value = x ? x.arrive_min : settings.examArrive;
  setSel('#ex-priority', x ? x.priority : 2);
  $('#ex-notes').value = x ? x.notes : '';
  $('#ex-end').value = x ? x.end_time : '';
  fillOptionSelects();
  setSel('#ex-campus', x ? x.campus : '');
  setSel('#ex-dept', x ? x.department : '');
  $('#ex-task-link').textContent = x && x.task_id
    ? `已关联任务 #${x.task_id} · 保存后同步标题与时间`
    : '保存后自动生成监考任务（#考试 标签）';
  syncPartner();
  updateExWeekHint();
  $('#exam-card').hidden = false;
  $('#exam-scrim').hidden = false;
  if (window.XSel) XSel.enhance($('#exam-card'));   // 卡片此前隐藏时可能未被升级，这里补上
  $('#ex-subject').focus();
}

function closeExamForm() {
  if (window.XSel) XSel.close();
  $('#exam-card').hidden = true;
  $('#exam-scrim').hidden = true;
}

$('#exam-card-close').addEventListener('click', closeExamForm);
$('#exam-scrim').addEventListener('click', closeExamForm);
$('#ex-cancel').addEventListener('click', closeExamForm);
$('#ex-partner-is-teacher').addEventListener('change', syncPartner);
$('#ex-teacher').addEventListener('input', () => { if ($('#ex-partner-is-teacher').checked) syncPartner(); });
$('#ex-start').addEventListener('input', syncExamEnd);
$('#ex-dur').addEventListener('input', syncExamEnd);
$('#ex-date').addEventListener('input', updateExWeekHint);
$('#ex-end').addEventListener('input', () => {
  if ($('#ex-start').value && $('#ex-end').value) {
    $('#ex-dur').value = timeDiffMinutes($('#ex-start').value, $('#ex-end').value);
  }
});

$('#exam-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = $('#ex-id').value;
  const myRole = $('#ex-my-role').value === 'b' ? 'b' : 'a';
  const partner = $('#ex-partner-is-teacher').checked
    ? $('#ex-teacher').value.trim()
    : $('#ex-partner').value.trim();
  const body = {
    subject: $('#ex-subject').value.trim(),
    teacher: $('#ex-teacher').value.trim(),
    exam_date: $('#ex-date').value,
    start_time: $('#ex-start').value,
    duration_min: Number($('#ex-dur').value) || 110,
    end_time: $('#ex-end').value || null,
    campus: $('#ex-campus').value,
    room: $('#ex-room').value.trim(),
    department: $('#ex-dept').value,
    my_role: myRole,
    a_is_teacher: $('#ex-partner-is-teacher').checked ? 1 : 0,
    inv_a: myRole === 'a' ? '' : partner,
    inv_b: myRole === 'a' ? partner : '',
    arrive_min: Number($('#ex-arrive').value || 0),
    priority: Number($('#ex-priority').value),
    notes: $('#ex-notes').value,
  };
  if (!body.subject || !body.exam_date || !body.start_time) { alert('科目、考试日期、开始时间为必填'); return; }
  if (body.inv_a && body.inv_b && body.inv_a === body.inv_b
      && !(await confirmCard('确认保存', '监考甲和监考乙是同一人，确定保存？'))) return;
  try {
    if (id) await api(`/api/exams/${id}`, { method: 'PUT', body: JSON.stringify(body) });
    else await api('/api/exams', { method: 'POST', body: JSON.stringify(body) });
    closeExamForm();
    showToast(id ? '考试已更新，关联任务已同步' : '考试已保存，监考任务已生成');
    await refresh();
  } catch (err) { alert(err.message); }
});

// ---------- 删除考试（三选卡片） ----------

let deletingExam = null;

$('#ex-delete').addEventListener('click', () => {
  const x = latestExams.find((e) => e.id === Number($('#ex-id').value));
  if (!x) return;
  deletingExam = x;
  closeExamForm();
  $('#exdel-text').textContent = `将删除考试「${x.subject}」（${x.exam_date} ${x.start_time}–${x.end_time}）。关联任务如何处理？`;
  $('#exdel-both').hidden = !x.task_id;
  // 按设置的默认删除行为强调并聚焦对应按钮
  if (x.task_id) {
    const preferBoth = settings.examDelTask !== 'only';
    $('#exdel-both').className = preferBoth ? 'btn-solid' : 'btn-line';
    $('#exdel-only').className = preferBoth ? 'btn-line' : 'btn-solid';
  }
  $('#exdel-card').hidden = false;
  $('#exdel-scrim').hidden = false;
  requestAnimationFrame(() => {
    const primary = x.task_id
      ? (settings.examDelTask === 'only' ? $('#exdel-only') : $('#exdel-both'))
      : $('#exdel-cancel');
    primary.focus();
  });
});

function closeExdel() {
  if (window.XSel) XSel.close();
  $('#exdel-card').hidden = true;
  $('#exdel-scrim').hidden = true;
  deletingExam = null;
}

async function doExamDelete(alsoTask) {
  const x = deletingExam;
  if (!x) return;
  closeExdel();
  try {
    await api(`/api/exams/${x.id}?task=${alsoTask ? 1 : 0}`, { method: 'DELETE' });
    showToast(alsoTask && x.task_id ? '考试与关联任务已移入垃圾桶' : '考试已移入垃圾桶', async () => {
      await api(`/api/exams/${x.id}/restore`, { method: 'POST' });
      if (alsoTask && x.task_id) await api(`/api/tasks/${x.task_id}/restore`, { method: 'POST' }).catch(() => {});
    });
    await refresh();
  } catch (err) { alert(err.message); refresh(); }
}

$('#exdel-both').addEventListener('click', () => doExamDelete(true));
$('#exdel-only').addEventListener('click', () => doExamDelete(false));
$('#exdel-cancel').addEventListener('click', closeExdel);
$('#exdel-scrim').addEventListener('click', closeExdel);

// ---------- 字典管理（校区 / 开课院系） ----------

let optKind = 'campus';

$('#exam-card').addEventListener('click', (e) => {
  const btn = e.target.closest('.opt-manage');
  if (!btn) return;
  openOptManager(btn.dataset.kind);
});

function applyOptKind(kind) {
  optKind = kind;
  $('#opt-card-title').innerHTML = kind === 'campus'
    ? 'CAMPUS <i>/ 校区管理</i>'
    : 'DEPT <i>/ 开课院系管理</i>';
  document.querySelectorAll('#opt-kind .txt-btn')
    .forEach((b) => b.classList.toggle('active', b.dataset.kind === kind));
}

async function openOptManager(kind) {
  applyOptKind(kind);
  $('#opt-new-input').value = '';
  $('#opt-card').hidden = false;
  $('#opt-scrim').hidden = false;
  await loadOptManager();
}

$('#opt-kind').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-kind]');
  if (!btn || btn.dataset.kind === optKind) return;
  applyOptKind(btn.dataset.kind);
  try { await loadOptManager(); } catch (err) { alert(err.message); }
});

function closeOptManager() {
  if (window.XSel) XSel.close();
  $('#opt-card').hidden = true;
  $('#opt-scrim').hidden = true;
  fillOptionSelects();
}

async function loadOptManager() {
  const opts = await api(`/api/options?kind=${optKind}`);
  optCache = optCache.filter((o) => o.kind !== optKind).concat(opts);
  $('#opt-rows').innerHTML = opts.map((o) => `
    <li class="tag-row" data-name="${escapeHtml(o.name)}">
      <span class="tag-name">${escapeHtml(o.name)}</span>
      <span class="tag-count tabular">${o.count} 场在用</span>
      <span class="tag-row-actions">
        <button type="button" class="txt-btn opt-rename">改名</button>
        <button type="button" class="txt-btn opt-del">删除</button>
      </span>
    </li>`).join('') || '<li class="tag-none">暂无选项，在上方添加</li>';
  fillOptionSelects();
}

$('#opt-card-close').addEventListener('click', closeOptManager);
$('#opt-scrim').addEventListener('click', closeOptManager);

$('#opt-add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#opt-new-input').value.trim();
  if (!name) return;
  try {
    await api('/api/options', { method: 'POST', body: JSON.stringify({ kind: optKind, name }) });
    $('#opt-new-input').value = '';
    await loadOptManager();
  } catch (err) { alert(err.message); }
});

$('#opt-rows').addEventListener('click', async (e) => {
  const row = e.target.closest('.tag-row');
  if (!row) return;
  const name = row.dataset.name;
  try {
    if (e.target.closest('.opt-rename')) {
      row.innerHTML = `
        <input type="text" class="tag-rename-input" maxlength="50" value="${escapeHtml(name)}">
        <span class="tag-row-actions">
          <button type="button" class="txt-btn opt-rename-save">保存</button>
          <button type="button" class="txt-btn opt-rename-cancel">取消</button>
        </span>`;
      const input = row.querySelector('.tag-rename-input');
      input.focus();
      input.select();
    } else if (e.target.closest('.opt-rename-cancel')) {
      await loadOptManager();
    } else if (e.target.closest('.opt-rename-save')) {
      const newName = row.querySelector('.tag-rename-input').value.trim();
      if (!newName || newName === name) { await loadOptManager(); return; }
      await api(`/api/options/${optKind}/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify({ name: newName }) });
      showToast(`已改为「${newName}」，关联考试已同步`, async () => {
        await api(`/api/options/${optKind}/${encodeURIComponent(newName)}`, { method: 'PUT', body: JSON.stringify({ name }) });
      });
      await loadOptManager();
      await refresh();
    } else if (e.target.closest('.opt-del')) {
      const affected = latestExams.filter((x) => (optKind === 'campus' ? x.campus : x.department) === name);
      const msg = affected.length
        ? `删除该选项？${affected.length} 场考试的此字段将被清空（可撤销）`
        : '删除该选项？';
      if (!(await confirmCard('删除选项', msg))) return;
      await api(`/api/options/${optKind}/${encodeURIComponent(name)}`, { method: 'DELETE' });
      showToast(`已删除选项「${name}」`, async () => {
        await api('/api/options', { method: 'POST', body: JSON.stringify({ kind: optKind, name }) }).catch(() => {});
        for (const x of affected) {
          await api(`/api/exams/${x.id}`, { method: 'PUT', body: JSON.stringify(optKind === 'campus' ? { campus: name } : { department: name }) });
        }
      });
      await loadOptManager();
      await refresh();
    }
  } catch (err) { alert(err.message); loadOptManager(); }
});

$('#opt-rows').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.classList.contains('tag-rename-input')) {
    e.preventDefault();
    e.target.closest('.tag-row').querySelector('.opt-rename-save').click();
  }
});

// ---------- 学期设置 ----------

function mondayOfThisWeek() {
  const dow = (new Date().getDay() + 6) % 7;
  return addDaysStr(todayStr(), -dow);
}

function semesterNameClient(ds, weeks) {
  const [y, m] = ds.split('-').map(Number);
  const name = m >= 7 ? `${y}-${y + 1}学年第一学期` : `${y - 1}-${y}学年第二学期`;
  const end = addDaysStr(ds, weeks * 7 - 1);
  return { name, end };
}

function updateSemPreview() {
  const ds = $('#sem-new-start').value;
  const el = $('#sem-preview');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ds || '')) { el.textContent = ''; return; }
  const weeks = Number($('#sem-new-weeks').value) || 20;
  const { name, end } = semesterNameClient(ds, weeks);
  el.textContent = `→ ${name} · ${ds} 至 ${end} · 共 ${weeks} 周`;
}

function renderSemRows() {
  const cur = semesterForDate(todayStr());
  $('#sem-rows').innerHTML = latestSemesters.map((s) => {
    const { end } = semesterNameClient(s.start_date, s.weeks);
    const isCur = cur && cur.sem.id === s.id;
    return `<li class="tag-row sem-row ${isCur ? 'current' : ''}" data-id="${s.id}">
      <span class="tag-name">${escapeHtml(s.name)}${isCur ? '<b class="sem-cur">当前</b>' : ''}</span>
      <span class="tag-count tabular">${s.start_date} – ${end} · ${s.weeks} 周${isCur ? ` · 今天第 ${cur.week} 周` : ''}</span>
      <span class="tag-row-actions">
        <button type="button" class="txt-btn sem-edit">修改</button>
        <button type="button" class="txt-btn tag-del sem-del">删除</button>
      </span>
    </li>`;
  }).join('') || '<li class="tag-none">暂无学期，在上方添加</li>';
}

function openSemCard() {
  if (!$('#sem-new-start').value) $('#sem-new-start').value = mondayOfThisWeek();
  updateSemPreview();
  renderSemRows();
  $('#sem-card').hidden = false;
  $('#sem-scrim').hidden = false;
}

function closeSemCard() {
  if (window.XSel) XSel.close();
  $('#sem-card').hidden = true;
  $('#sem-scrim').hidden = true;
  refresh().catch((err) => alert(err.message));
}

$('#sem-card-close').addEventListener('click', closeSemCard);
$('#sem-scrim').addEventListener('click', closeSemCard);
$('#sem-new-start').addEventListener('input', updateSemPreview);
$('#sem-new-weeks').addEventListener('input', updateSemPreview);

$('#sem-add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/semesters', {
      method: 'POST',
      body: JSON.stringify({ start_date: $('#sem-new-start').value, weeks: Number($('#sem-new-weeks').value) || 20 }),
    });
    showToast('学期已添加');
    latestSemesters = await api('/api/semesters');
    renderSemRows();
    updateSemPreview();
  } catch (err) { alert(err.message); }
});

$('#sem-rows').addEventListener('click', async (e) => {
  const row = e.target.closest('.sem-row');
  if (!row) return;
  const id = row.dataset.id;
  const s = latestSemesters.find((x) => String(x.id) === String(id));
  if (!s) return;
  try {
    if (e.target.closest('.sem-edit')) {
      row.innerHTML = `
        <span class="sem-edit-fields">
          <input type="date" class="sem-edit-start" value="${s.start_date}">
          <input type="number" class="sem-edit-weeks" value="${s.weeks}" min="1" max="40">
        </span>
        <span class="tag-row-actions">
          <button type="button" class="txt-btn sem-save">保存</button>
          <button type="button" class="txt-btn sem-cancel">取消</button>
        </span>`;
    } else if (e.target.closest('.sem-cancel')) {
      renderSemRows();
    } else if (e.target.closest('.sem-save')) {
      const start = row.querySelector('.sem-edit-start').value;
      const weeks = Number(row.querySelector('.sem-edit-weeks').value) || 20;
      await api(`/api/semesters/${id}`, { method: 'PUT', body: JSON.stringify({ start_date: start, weeks }) });
      showToast('学期已更新');
      latestSemesters = await api('/api/semesters');
      renderSemRows();
    } else if (e.target.closest('.sem-del')) {
      const used = latestExams.filter((x) => {
        const w = semesterForDate(x.exam_date);
        return w && w.sem.id === s.id;
      }).length;
      const msg = used ? `删除「${s.name}」？${used} 场考试将不再显示教学周` : `删除「${s.name}」？`;
      if (!(await confirmCard('删除学期', msg))) return;
      await api(`/api/semesters/${id}`, { method: 'DELETE' });
      showToast(`已删除「${s.name}」`, async () => {
        await api('/api/semesters', { method: 'POST', body: JSON.stringify({ start_date: s.start_date, weeks: s.weeks }) });
      });
      latestSemesters = await api('/api/semesters');
      renderSemRows();
    }
  } catch (err) { alert(err.message); renderSemRows(); }
});

// ---------- 日历视图 ----------

function dateStr(y, m, d) {
  const dt = new Date(y, m, d);
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
}

// 日历里的任务 chip：监考任务额外显示 校区 · 教室 与考试时间
function examChipHtml(t, ex) {
  if (!ex) return `<span class="cal-task p${t.priority} ${t.done ? 'done' : ''}">${escapeHtml(t.title)}</span>`;
  const place = [ex.campus, ex.room].filter(Boolean).join(' · ');
  return `<span class="cal-task cal-exam p${t.priority} ${t.done ? 'done' : ''}">
    <span class="cal-exam-title">${escapeHtml(t.title)}</span>
    ${place ? `<span class="cal-exam-sub">${escapeHtml(place)}</span>` : ''}
    <span class="cal-exam-sub">${escapeHtml(ex.start_time)}–${escapeHtml(ex.end_time)}</span>
  </span>`;
}

// 周视图：跨日任务甘特覆盖层（悬浮在 7 列日格上，柱条跨开始~结束列）
function renderCalGantt(tasks) {
  const el = $('#cal-gantt');
  const body = $('#cal-week-body');
  const on = state.calMode === 'week' && state.ganttOn;
  if (!on) { body.classList.remove('gantt-on'); el.hidden = true; el.innerHTML = ''; return; }
  const spans = tasks.filter((t) => t.start_date && t.due_date && t.start_date < t.due_date);
  if (!spans.length) { body.classList.remove('gantt-on'); el.hidden = true; el.innerHTML = ''; return; }
  const anchor = state.calAnchor || state.selectedDate || todayStr();
  const [ay, am, ad] = anchor.split('-').map(Number);
  const a = new Date(ay, am - 1, ad);
  const ws = new Date(ay, am - 1, ad - ((a.getDay() + 6) % 7));   // 本周一
  const wsStr = dateStr(ws.getFullYear(), ws.getMonth(), ws.getDate());
  const weStr = addDaysStr(wsStr, 6);                             // 本周日

  const clipped = [];
  for (const t of spans) {
    const s = t.start_date > wsStr ? t.start_date : wsStr;
    const e = t.due_date < weStr ? t.due_date : weStr;
    if (s > e) continue;   // 与该周无交集
    clipped.push({ t, cs: diffDays(wsStr, s) + 1, ce: diffDays(wsStr, e) + 2 });
  }
  clipped.sort((p, q) => p.cs - q.cs || p.ce - q.ce);

  const rowEnds = [];   // 每行最后一个柱条的结束列，贪心分行（重叠的任务自动错行）
  const bars = clipped.map((p) => {
    let row = rowEnds.findIndex((end) => p.cs >= end);
    if (row === -1) { row = rowEnds.length; rowEnds.push(p.ce); }
    else rowEnds[row] = p.ce;
    return { ...p, row: row + 1 };
  });

  body.style.setProperty('--gantt-rows', String(rowEnds.length));
  el.innerHTML = bars.map((b) =>
    `<button type="button" class="gantt-bar p${b.t.priority}${b.t.done ? ' done' : ''}" data-id="${b.t.id}"
      style="grid-column:${b.cs} / ${b.ce}; grid-row:${b.row};" title="${escapeHtml(b.t.title)}">${escapeHtml(b.t.title)}</button>`
  ).join('');
  body.classList.add('gantt-on');
  el.hidden = false;
}

async function renderCalendar(preloaded) {
  const tasks = preloaded || await api('/api/tasks');
  for (const t of tasks) taskById[t.id] = t;

  const isWeek = state.calMode === 'week';
  const ganttActive = isWeek && state.ganttOn;
  const byDate = {};
  let noDue = 0;
  for (const t of tasks) {
    if (!t.due_date) { noDue++; continue; }
    if (ganttActive && t.start_date && t.start_date < t.due_date) continue;   // 已在甘特条中，不写进日格
    (byDate[t.due_date] = byDate[t.due_date] || []).push(t);
  }
  $('#cal-hint').textContent = noDue ? `${noDue} 条任务无截止日期` : '';

  const today = todayStr();
  const cells = [];
  if (isWeek) {
    const anchor = state.calAnchor || state.selectedDate || today;
    const [ay, am, ad] = anchor.split('-').map(Number);
    const a = new Date(ay, am - 1, ad);
    const start = new Date(ay, am - 1, ad - ((a.getDay() + 6) % 7)); // 周一
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
    $('#cal-title').textContent =
      `${start.getMonth() + 1}月${start.getDate()}日 – ${end.getMonth() + 1}月${end.getDate()}日 · WEEK ${isoWeek(start)}`;
    for (let i = 0; i < 7; i++) cells.push(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
  } else {
    const { calYear: y, calMonth: m } = state;
    $('#cal-title').textContent = `${y}年${m + 1}月 · ${y}.${pad(m + 1)}`;
    const startOffset = (new Date(y, m, 1).getDay() + 6) % 7; // 周一开头
    for (let i = 0; i < 42; i++) cells.push(new Date(y, m, 1 - startOffset + i));
  }

  const MAX_CHIPS = isWeek ? 5 : 3;
  let html = '';
  for (const d of cells) {
    const ds = dateStr(d.getFullYear(), d.getMonth(), d.getDate());
    const dayTasks = (byDate[ds] || []).sort((a, b) => a.priority - b.priority || a.done - b.done);
    const chips = dayTasks.slice(0, MAX_CHIPS).map((t) => examChipHtml(t, examByTask[t.id])).join('');
    const more = dayTasks.length > MAX_CHIPS
      ? `<span class="cal-more">+${dayTasks.length - MAX_CHIPS}</span>` : '';
    const otherMonth = !isWeek && d.getMonth() !== state.calMonth;
    html += `<div class="cal-cell ${otherMonth ? 'other-month' : ''} ${ds === today ? 'today' : ''} ${ds === state.selectedDate ? 'selected' : ''}" data-date="${ds}">
      <span class="day-num tabular">${pad(d.getDate())}</span>
      <div class="cal-tasks">${chips}${more}</div>
    </div>`;
  }
  $('#cal-grid').innerHTML = html;
  $('#cal-grid').classList.toggle('week-mode', isWeek);
  $('.main').classList.toggle('cal-week', isWeek);   // 周视图拉满视口高度
  document.querySelectorAll('#cal-mode .txt-btn')
    .forEach((b) => b.classList.toggle('active', b.dataset.mode === state.calMode));
  const gt = $('#cal-gantt-toggle');
  gt.hidden = !isWeek;
  gt.classList.toggle('active', state.ganttOn);

  renderCalGantt(tasks);
  if (state.selectedDate) renderDayPanel(tasks);
}

function renderDayPanel(tasks) {
  const ds = state.selectedDate;
  const [y, m, d] = ds.split('-').map(Number);
  $('#day-panel-title').textContent = `${m}月${d}日 · ${WD_ZH[new Date(y, m - 1, d).getDay()]} — ${ds}`;
  const dayTasks = tasks
    .filter((t) => t.due_date === ds)
    .sort((a, b) => a.done - b.done || a.priority - b.priority);
  $('#day-tasks').innerHTML = dayTasks.length
    ? dayTasks.map(rowHtml).join('')
    : '<li class="day-none">这一天还没有任务，在上面输入框添加</li>';
  $('#day-panel').hidden = false;
  $('#day-scrim').hidden = false;
}

function closeDayPanel() {
  state.selectedDate = null;
  $('#day-panel').hidden = true;
  $('#day-scrim').hidden = true;
  document.querySelectorAll('.cal-cell.selected').forEach((c) => c.classList.remove('selected'));
}

$('#cal-prev').addEventListener('click', () => {
  if (state.calMode === 'week') {
    state.calAnchor = addDaysStr(state.calAnchor || state.selectedDate || todayStr(), -7);
  } else {
    state.calMonth--;
    if (state.calMonth < 0) { state.calMonth = 11; state.calYear--; }
  }
  renderCalendar();
});
$('#cal-next').addEventListener('click', () => {
  if (state.calMode === 'week') {
    state.calAnchor = addDaysStr(state.calAnchor || state.selectedDate || todayStr(), 7);
  } else {
    state.calMonth++;
    if (state.calMonth > 11) { state.calMonth = 0; state.calYear++; }
  }
  renderCalendar();
});
$('#cal-today').addEventListener('click', () => {
  const t = new Date();
  state.calYear = t.getFullYear();
  state.calMonth = t.getMonth();
  state.calAnchor = todayStr();
  state.selectedDate = todayStr();
  renderCalendar();
});

$('#cal-mode').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-mode]');
  if (!btn || btn.dataset.mode === state.calMode) return;
  state.calMode = btn.dataset.mode;
  if (state.calMode === 'week') state.calAnchor = state.selectedDate || todayStr();
  document.querySelectorAll('#cal-mode .txt-btn')
    .forEach((b) => b.classList.toggle('active', b.dataset.mode === state.calMode));
  renderCalendar();
});

$('#cal-gantt-toggle').addEventListener('click', () => {
  state.ganttOn = !state.ganttOn;
  savePrefs();
  renderCalendar();
});

$('#cal-grid').addEventListener('click', (e) => {
  const cell = e.target.closest('.cal-cell');
  if (!cell) return;
  if (state.selectedDate === cell.dataset.date) { closeDayPanel(); return; }
  state.selectedDate = cell.dataset.date;
  if (state.calMode === 'week') state.calAnchor = cell.dataset.date;
  renderCalendar();
});

$('#cal-gantt').addEventListener('click', (e) => {
  const bar = e.target.closest('.gantt-bar');
  if (!bar) return;
  openInspector(Number(bar.dataset.id));
});

$('#day-panel-close').addEventListener('click', closeDayPanel);
$('#day-scrim').addEventListener('click', closeDayPanel);

$('#day-add').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = $('#da-title').value.trim();
  if (!title || !state.selectedDate) return;
  try {
    await api('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({ title, priority: Number($('#da-priority').value), due_date: state.selectedDate }),
    });
    $('#da-title').value = '';
    await refresh();
  } catch (err) { alert(err.message); }
});

// ---------- 草稿保护与偏好持久化 ----------

const QA_KEY = 'tasklist-quickadd-draft-v1';
const PREFS_KEY = 'tasklist-prefs-v1';
let pendingQa = null;   // 标签/优先级下拉在选项构建后再恢复

function saveQuickDraft() {
  try {
    localStorage.setItem(QA_KEY, JSON.stringify({
      title: $('#qa-title').value,
      start: $('#qa-start').value,
      due: $('#qa-due').value,
      tag: $('#qa-tag').value,
      priority: $('#qa-priority').value,
    }));
  } catch {}
}

function loadQuickDraft() {
  try {
    const d = JSON.parse(localStorage.getItem(QA_KEY) || 'null');
    if (!d || !d.title) return;
    $('#qa-title').value = d.title;
    if (d.start) $('#qa-start').value = d.start;
    if (d.due) $('#qa-due').value = d.due;
    syncDateHints();
    pendingQa = d;
  } catch {}
}

['input', 'change'].forEach((ev) => $('#quick-add').addEventListener(ev, saveQuickDraft));

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      view: state.view, layout: state.layout, sort: state.sort, calMode: state.calMode,
      ganttOn: state.ganttOn,
      tlMode: state.tlMode === 'pinned' ? 'pinned' : 'rail',   // 浮动态不持久化
    }));
  } catch {}
}

function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || 'null');
    if (!p) return;
    if (['today', 'week', 'backlog', 'done', 'trash', 'exams', 'all'].includes(p.view)) state.view = p.view;
    if (['list', 'calendar'].includes(p.layout)) state.layout = p.layout;
    if (['section', 'priority', 'due', 'created', 'manual'].includes(p.sort)) state.sort = p.sort;
    if (['month', 'week'].includes(p.calMode)) state.calMode = p.calMode;
    state.ganttOn = !!p.ganttOn;
    if (p.tlMode === 'pinned') state.tlMode = 'pinned';
  } catch {}
}

// ---------- 设置 ----------

const SETTINGS_KEY = 'tasklist-settings-v1';
const ACCENT_TINTS = {
  '#002FA7': '#EAEFFA',   // 克莱因蓝
  '#111111': '#EFEFEF',   // 墨黑
  '#B23A2E': '#F7ECEA',   // 砖红
  '#1F6B4A': '#E9F2ED',   // 森林绿
};
const settings = {
  accent: '#002FA7',
  density: 'cozy',        // cozy | compact
  tlDefault: 'rail',      // rail | pinned
  hoverOpen: true,
  startView: '',          // '' = 记住上次
  startLayout: '',
  startSort: '',
  defPriority: 2,
  undoMs: 5000,
  anim: true,
  examDuration: 110,      // 考试默认时长（分）
  examArrive: 20,         // 考试默认提前到场（分）
  examDelTask: 'both',    // 删除考试默认：both=连带任务 | only=仅删考试
  warnPastDue: true,      // 快速录入填了过去的截止日期时弹「ARE KIDDING?」确认卡
  lastTab: 'appearance',  // 设置面板上次停留的标签（appearance|defaults|exam|data|account）
};

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    if (s && typeof s === 'object') Object.assign(settings, s);
  } catch {}
}
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch {}
}

// 把 settings 应用到界面（强调色 / 密度 / 动画），并同步卡片内控件
function applySettings() {
  const tint = ACCENT_TINTS[settings.accent] || '#EAEFFA';
  document.documentElement.style.setProperty('--signal', settings.accent);
  document.documentElement.style.setProperty('--signal-tint', tint);
  document.body.classList.toggle('density-compact', settings.density === 'compact');
  document.body.classList.toggle('reduce-anim', !settings.anim);
  document.querySelectorAll('#set-accent .accent-dot')
    .forEach((d) => d.classList.toggle('active', d.dataset.accent === settings.accent));
  setSel('#set-density', settings.density);
  setSel('#set-tl', settings.tlDefault);
  $('#set-hover').checked = !!settings.hoverOpen;
  setSel('#set-view', settings.startView || '');
  setSel('#set-layout', settings.startLayout || '');
  setSel('#set-sort', settings.startSort || '');
  setSel('#set-pri', String(settings.defPriority));
  setSel('#set-undo', String(settings.undoMs));
  $('#set-anim').checked = !!settings.anim;
  $('#set-exam-dur').value = settings.examDuration;
  $('#set-exam-arrive').value = settings.examArrive;
  setSel('#set-exam-del', settings.examDelTask);
  $('#set-warn-past').checked = settings.warnPastDue !== false;
}

// 切换设置面板标签：.set-tab[data-set-tab] 与 .set-panel[data-set-panel] 按同名配对
function setSetTab(name) {
  const tabs = Array.from(document.querySelectorAll('.set-tab'));
  if (!tabs.length) return;
  const target = tabs.some((t) => t.dataset.setTab === name) ? name : 'appearance';
  if (settings.lastTab !== target) { settings.lastTab = target; saveSettings(); }
  tabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.setTab === target)));
  document.querySelectorAll('.set-panel')
    .forEach((p) => { p.hidden = p.dataset.setPanel !== target; });
}

let setLastFocus = null;
function openSettings() {
  applySettings();
  setSetTab(settings.lastTab);
  setLastFocus = document.activeElement;
  $('#set-card').hidden = false;
  $('#set-scrim').hidden = false;
  $('#set-card-close').focus();
  loadBackups();   // 异步填充快照列表，不阻塞面板打开
}
function closeSettings() {
  if (window.XSel) XSel.close();
  closeSnapCard();
  $('#set-card').hidden = true;
  $('#set-scrim').hidden = true;
  if (setLastFocus && document.contains(setLastFocus)) setLastFocus.focus();
  setLastFocus = null;
}

async function exportBackup() {
  try {
    const [tasks, trash, exams, examTrash, semesters, tags, options] = await Promise.all([
      api('/api/tasks'), api('/api/tasks?view=trash'), api('/api/exams'),
      api('/api/exams?view=trash'), api('/api/semesters'), api('/api/tags'), api('/api/options'),
    ]);
    const payload = {
      app: 'tasklist', version: 1, exported_at: new Date().toISOString(),
      tasks, trash, exams, examTrash, semesters, tags, options,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `tasklist-backup-${todayStr()}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('已导出备份 JSON');
  } catch (err) { alert('导出失败: ' + err.message); }
}

// ── 整库快照（P1.3 自动备份）：下拉选一份 → 浮层里改备注 / 下载 / 恢复 / 删除 ──

let backupList = [];          // 最近一次拉到的快照列表（按 mtime 倒序）
let backupSel = '';           // 当前选中的快照文件名
let snapLastFocus = null;     // 打开浮层前的焦点，关闭时归还

async function loadBackups() {
  if (!currentUser || currentUser.role !== 'admin') return;   // 快照是整库副本，接口已收口给管理员，非管理员不拉
  try {
    renderBackups(await api('/api/backups'));
  } catch { /* 拉不到只空着这一栏，不影响设置面板其余部分 */ }
}

function renderBackups(list) {
  backupList = Array.isArray(list) ? list : [];
  const sel = $('#backup-select');
  if (!sel) return;
  sel.innerHTML = backupList.length
    ? backupList.map((b) => `<option value="${escapeHtml(b.name)}">${escapeHtml(b.label)} · ${b.kind === 'auto' ? '自动' : '手动'} · ${(b.size / 1024).toFixed(1)} KB${b.note ? ' · ' + escapeHtml(b.note) : ''}</option>`).join('')
    : '<option value="">暂无快照，点「立即备份 .db」生成第一份</option>';
  sel.disabled = !backupList.length;
  // 尽量保持原选中项，否则选最新的一份
  if (!backupList.some((b) => b.name === backupSel)) backupSel = backupList.length ? backupList[0].name : '';
  setSel(sel, backupSel);
  if (!$('#snap-card').hidden) renderSnapCard();   // 浮层开着时同步刷新内容
}

function currentBackup() {
  return backupList.find((b) => b.name === backupSel) || null;
}

// 把选中快照的内容写进浮层（不控制开合）
function renderSnapCard() {
  const b = currentBackup();
  if (!b) { closeSnapCard(); return; }
  $('#snap-title').textContent = `${b.label} · ${b.kind === 'auto' ? '自动' : '手动'} · ${(b.size / 1024).toFixed(1)} KB`;
  const note = $('#snap-note');
  if (document.activeElement !== note) note.value = b.note || '';
  $('#snap-download').href = `/api/backups/${encodeURIComponent(b.name)}`;
}

function openSnapCard() {
  if (!currentBackup()) return;
  renderSnapCard();
  snapLastFocus = document.activeElement;
  $('#snap-card').hidden = false;
  $('#snap-close').focus();
}

function closeSnapCard() {
  const card = $('#snap-card');
  if (card.hidden) return;
  card.hidden = true;
  if (snapLastFocus && document.contains(snapLastFocus)) snapLastFocus.focus();
  snapLastFocus = null;
}

function selectBackup(name) {
  backupSel = String(name || '');
  renderBackups(backupList);   // 刷新选中态，浮层开着则一并更新
  if (backupSel) openSnapCard();
}

async function backupNow() {
  try {
    const r = await api('/api/backups', { method: 'POST' });
    showToast(`已备份 ${r.name}`);
    await loadBackups();
    backupSel = r.name;
    renderBackups(backupList);
    openSnapCard();            // 新快照通常紧接着要写备注，直接把浮层打开
    $('#snap-note').focus();
  } catch (err) { alert('备份失败: ' + err.message); }
}

async function saveBackupNote() {
  const b = currentBackup();
  if (!b) return;
  const v = $('#snap-note').value.trim();
  if (v === (b.note || '')) return;
  try {
    const r = await api(`/api/backups/${encodeURIComponent(b.name)}`, { method: 'PUT', body: JSON.stringify({ note: v }) });
    b.note = r.note;
    renderBackups(backupList);   // 下拉里的文字也要跟着带上备注
    showToast('备注已保存');
  } catch (err) { alert('保存备注失败: ' + err.message); }
}

async function deleteBackup() {
  const b = currentBackup();
  if (!b) return;
  if (!(await confirmCard('删除快照', `删除 ${b.label} 这份快照？\n\n快照文件不在数据库里，删掉后无法通过「恢复」找回。`))) return;
  try {
    await api(`/api/backups/${encodeURIComponent(b.name)}`, { method: 'DELETE' });
    showToast(`已删除 ${b.label}`);
    closeSnapCard();
    await loadBackups();
  } catch (err) { alert('删除失败: ' + err.message); }
}

async function restoreBackup(name) {
  const target = name || backupSel;
  if (!target) return;
  const label = backupLabelOf(target);
  if (!(await confirmCard('恢复数据', `用 ${label} 覆盖当前账号的全部数据？现有数据会先存为一份安全快照`))) return;
  try {
    await api(`/api/backups/${encodeURIComponent(target)}/restore`, { method: 'POST' });
    closeSnapCard();
    await refresh();
    await loadBackups();
    showToast(`已从 ${label} 恢复`);
  } catch (err) { alert('恢复失败: ' + err.message); }
}

// 下拉里显示的是「2026-12-25 14:30:21」这类展示名，弹确认框时优先用它
function backupLabelOf(name) {
  const hit = backupList.find((b) => b.name === name);
  return hit ? hit.label : name;
}

$('#settings-btn').addEventListener('click', openSettings);
$('#set-card-close').addEventListener('click', closeSettings);
$('#set-scrim').addEventListener('click', closeSettings);

$('#set-accent').addEventListener('click', (e) => {
  const dot = e.target.closest('.accent-dot');
  if (!dot) return;
  settings.accent = dot.dataset.accent;
  saveSettings(); applySettings();
});
$('#set-density').addEventListener('change', (e) => { settings.density = e.target.value; saveSettings(); applySettings(); });
$('#set-tl').addEventListener('change', (e) => { settings.tlDefault = e.target.value; saveSettings(); setTlMode(settings.tlDefault); });
$('#set-hover').addEventListener('change', (e) => { settings.hoverOpen = e.target.checked; saveSettings(); });
$('#set-view').addEventListener('change', (e) => { settings.startView = e.target.value; saveSettings(); });
$('#set-layout').addEventListener('change', (e) => { settings.startLayout = e.target.value; saveSettings(); });
$('#set-sort').addEventListener('change', (e) => { settings.startSort = e.target.value; saveSettings(); });
$('#set-pri').addEventListener('change', (e) => { settings.defPriority = Number(e.target.value); saveSettings(); });
$('#set-undo').addEventListener('change', (e) => { settings.undoMs = Number(e.target.value); saveSettings(); });
$('#set-anim').addEventListener('change', (e) => { settings.anim = e.target.checked; saveSettings(); applySettings(); });
$('#set-warn-past').addEventListener('change', (e) => { settings.warnPastDue = e.target.checked; saveSettings(); });
$('#set-exam-dur').addEventListener('change', (e) => {
  const v = Number(e.target.value);
  settings.examDuration = (v >= 10 && v <= 600) ? v : 110;
  e.target.value = settings.examDuration; saveSettings();
});
$('#set-exam-arrive').addEventListener('change', (e) => {
  const v = Number(e.target.value);
  settings.examArrive = (v >= 0 && v <= 240) ? v : 20;
  e.target.value = settings.examArrive; saveSettings();
});
$('#set-exam-del').addEventListener('change', (e) => { settings.examDelTask = e.target.value === 'only' ? 'only' : 'both'; saveSettings(); });

// 设置面板标签栏：点击切换，方向键左右移动焦点
$('.set-tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('.set-tab');
  if (tab) setSetTab(tab.dataset.setTab);
});
$('.set-tabs').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  const tabs = Array.from(document.querySelectorAll('.set-tab'));
  const i = tabs.indexOf(document.activeElement);
  if (i < 0) return;
  e.preventDefault();
  const n = e.key === 'ArrowRight' ? (i + 1) % tabs.length : (i - 1 + tabs.length) % tabs.length;
  tabs[n].focus();
  setSetTab(tabs[n].dataset.setTab);
});

// 数据管理入口：先关设置卡，再打开对应卡片
$('#set-goto-sem').addEventListener('click', () => { closeSettings(); openSemCard(); });
$('#set-goto-tag').addEventListener('click', () => { closeSettings(); openTagManager(); });
$('#set-goto-opt').addEventListener('click', () => { closeSettings(); openOptManager('campus'); });
$('#set-export').addEventListener('click', exportBackup);
$('#set-backup-now').addEventListener('click', backupNow);
$('#backup-select').addEventListener('change', (e) => selectBackup(e.target.value));
$('#snap-close').addEventListener('click', closeSnapCard);
$('#snap-save').addEventListener('click', saveBackupNote);
// 回车即保存（和「改完就走」的直觉一致）
$('#snap-note').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); saveBackupNote(); }
});
$('#snap-restore').addEventListener('click', () => restoreBackup());
$('#snap-delete').addEventListener('click', deleteBackup);
// 关设置卡时一并关掉快照浮层，避免留下一个孤立的浮层
const closeSettingsAll = () => closeSettings();
$('#set-card-close').removeEventListener('click', closeSettings);
$('#set-card-close').addEventListener('click', closeSettingsAll);
$('#set-scrim').removeEventListener('click', closeSettings);
$('#set-scrim').addEventListener('click', closeSettingsAll);
$('#set-import').addEventListener('click', () => $('#set-import-file').click());
$('#set-import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';   // 允许再次选择同一文件
  if (!file) return;
  let payload;
  try { payload = JSON.parse(await file.text()); }
  catch { alert('文件不是合法 JSON'); return; }
  if (!payload || payload.app !== 'tasklist') { alert('这不是本应用导出的备份文件'); return; }
  const nT = (payload.tasks || []).length + (payload.trash || []).length;
  const nE = (payload.exams || []).length + (payload.examTrash || []).length;
  const nS = (payload.semesters || []).length;
  if (!(await confirmCard('导入覆盖', `导入将【覆盖当前全部数据】！\n\n备份含：任务 ${nT} 条 · 考试 ${nE} 场 · 学期 ${nS} 个\n导出时间：${payload.exported_at || '未知'}\n\n建议先导出当前数据留底。确定继续导入？`))) return;
  try {
    await api('/api/import', { method: 'POST', body: JSON.stringify({ ...payload, replace: true }) });
    closeSettings();
    showToast('导入完成，数据已恢复');
    await refresh();
  } catch (err) { alert('导入失败: ' + err.message); }
});
$('#set-reset').addEventListener('click', async () => {
  if (!(await confirmCard('重置偏好', '重置所有偏好设置？（不影响任务数据，仅恢复界面默认）'))) return;
  try { localStorage.removeItem(SETTINGS_KEY); localStorage.removeItem(PREFS_KEY); } catch {}
  location.reload();
});

// ---------- 启动 ----------

// ---------- 登录态与门禁 ----------

function showAuthScreen() {
  currentUser = null;
  $('#auth-screen').hidden = false;
  $('#login-form').hidden = false;
  $('#register-form').hidden = true;
  $('#login-error').hidden = true;
  $('#reg-error').hidden = true;
  $('#login-password').value = '';
  $('#reg-password').value = '';
  $('#reg-invite').value = '';
}
function hideAuthScreen() { $('#auth-screen').hidden = true; }
function showAuthError(form, msg) {
  const el = $(`#${form}-error`);
  el.textContent = msg;
  el.hidden = false;
}

// 通用确认卡片（返回 Promise<boolean>）
let confirmResolve = null;
function confirmCard(title, text) {
  return new Promise((resolve) => {
    confirmResolve = resolve;
    $('#confirm-title').textContent = title;
    $('#confirm-text').textContent = text;
    $('#confirm-card').hidden = false;
    $('#confirm-scrim').hidden = false;
    setTimeout(() => $('#confirm-ok').focus(), 40);
  });
}
function closeConfirmCard(result) {
  $('#confirm-card').hidden = true;
  $('#confirm-scrim').hidden = true;
  if (confirmResolve) { confirmResolve(!!result); confirmResolve = null; }
}
$('#confirm-ok').addEventListener('click', () => closeConfirmCard(true));
$('#confirm-cancel').addEventListener('click', () => closeConfirmCard(false));
$('#confirm-scrim').addEventListener('click', () => closeConfirmCard(false));

// 逾期录入确认卡（ARE KIDDING?）：快速录入填了过去的截止日期时弹出。
// 返回 'move'（改到今天）| 'keep'（仍然创建）| null（酸辣，不创建、录入内容保留）。
// 勾了「以后别问了」会顺手写进 settings.warnPastDue = false，下次直接创建。
let kiddingResolve = null;
function kiddingCard(title, dueDate) {
  return new Promise((resolve) => {
    if (kiddingResolve) kiddingResolve(null);   // 理论上不会重入，兜底关掉上一张
    kiddingResolve = resolve;
    const days = Math.max(0, Math.round((new Date(todayStr()) - new Date(dueDate)) / 86400000));
    $('#kidding-text').innerHTML =
      `「${escapeHtml(title)}」的截止日期是 <em>${escapeHtml(dueDate)}</em>，已经过去 <em>${days}</em> 天了。这条任务确定不是用来怀念的？`;
    $('#kidding-mute').checked = false;
    $('#kidding-card').hidden = false;
    $('#kidding-scrim').hidden = false;
    setTimeout(() => $('#kidding-move').focus(), 40);
  });
}
function closeKidding(act) {
  $('#kidding-card').hidden = true;
  $('#kidding-scrim').hidden = true;
  if (!kiddingResolve) return;
  if ($('#kidding-mute').checked) { settings.warnPastDue = false; saveSettings(); }   // 无论选哪个动作，勾了就记住
  kiddingResolve(act || null);
  kiddingResolve = null;
}
$('#kidding-move').addEventListener('click', () => closeKidding('move'));
$('#kidding-keep').addEventListener('click', () => closeKidding('keep'));
$('#kidding-never').addEventListener('click', () => closeKidding(null));
$('#kidding-x').addEventListener('click', () => closeKidding(null));
$('#kidding-scrim').addEventListener('click', () => closeKidding(null));

// 修改密码卡片（self=改自己，admin=管理员改任意账号）
let pwdMode = 'self';
let pwdTargetId = null;
function openPwdSelf() {
  pwdMode = 'self';
  pwdTargetId = null;
  $('#pwd-title').innerHTML = 'PASSWORD <i>/ 修改密码</i>';
  $('#pwd-old').hidden = false;
  $('#pwd-old').value = '';
  $('#pwd-input').value = '';
  $('#pwd-input2').value = '';
  $('#pwd-error').hidden = true;
  $('#pwd-card').hidden = false;
  $('#pwd-scrim').hidden = false;
  setTimeout(() => $('#pwd-old').focus(), 40);
}
function openPwdAdmin(id, name) {
  pwdMode = 'admin';
  pwdTargetId = id;
  $('#pwd-title').innerHTML = `PASSWORD <i>/ 修改「${escapeHtml(name)}」密码</i>`;
  $('#pwd-old').hidden = true;
  $('#pwd-input').value = '';
  $('#pwd-input2').value = '';
  $('#pwd-error').hidden = true;
  $('#pwd-card').hidden = false;
  $('#pwd-scrim').hidden = false;
  setTimeout(() => $('#pwd-input').focus(), 40);
}
function closePwdModal() {
  if (window.XSel) XSel.close();
  $('#pwd-card').hidden = true;
  $('#pwd-scrim').hidden = true;
  pwdTargetId = null;
}
$('#pwd-cancel').addEventListener('click', closePwdModal);
$('#pwd-scrim').addEventListener('click', closePwdModal);
$('#pwd-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const p1 = $('#pwd-input').value;
  const p2 = $('#pwd-input2').value;
  if (p1.length < 6 || p1.length > 100) { $('#pwd-error').textContent = '密码需 6-100 位'; $('#pwd-error').hidden = false; return; }
  if (p1 !== p2) { $('#pwd-error').textContent = '两次输入不一致'; $('#pwd-error').hidden = false; return; }
  try {
    if (pwdMode === 'self') {
      await api('/api/auth/password', { method: 'PUT', body: JSON.stringify({ old_password: $('#pwd-old').value, password: p1 }) });
    } else {
      await api(`/api/admin/users/${pwdTargetId}/password`, { method: 'PUT', body: JSON.stringify({ password: p1 }) });
    }
    closePwdModal();
    showToast('密码已更新');
    if (pwdMode === 'admin') await loadAdminPanel();
  } catch (err) { $('#pwd-error').textContent = err.message; $('#pwd-error').hidden = false; }
});
async function checkAuth() {
  const res = await fetch('/api/auth/me', { headers: { 'Content-Type': 'application/json' } });
  if (!res.ok) return null;
  return res.json();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('#login-username').value.trim();
  const password = $('#login-password').value;
  if (!username || !password) { showAuthError('login', '请输入用户名和密码'); return; }
  try {
    const r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) });
    currentUser = r.user;
    bootApp();
  } catch (err) { showAuthError('login', err.message); }
});

$('#register-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('#reg-username').value.trim();
  const password = $('#reg-password').value;
  const invite = $('#reg-invite').value.trim();
  if (!username || !password) { showAuthError('reg', '请输入用户名和密码'); return; }
  if (!invite) { showAuthError('reg', '请输入邀请码'); return; }
  try {
    await api('/api/auth/register', { method: 'POST', body: JSON.stringify({ username, password, invite }) });
    const r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) });
    currentUser = r.user;
    bootApp();
  } catch (err) { showAuthError('reg', err.message); }
});

$('#goto-register').addEventListener('click', () => {
  $('#login-form').hidden = true;
  $('#register-form').hidden = false;
  $('#login-error').hidden = true;
  setTimeout(() => $('#reg-username').focus(), 40);
});
$('#goto-login').addEventListener('click', () => {
  $('#register-form').hidden = true;
  $('#login-form').hidden = false;
  $('#reg-error').hidden = true;
  setTimeout(() => $('#login-username').focus(), 40);
});

$('#set-logout').addEventListener('click', async () => {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
  showAuthScreen();
});

$('#set-pwd').addEventListener('click', () => { closeSettings(); openPwdSelf(); });

$('#set-delete-account').addEventListener('click', async () => {
  if (!(await confirmCard('注销账号', '注销账号将永久删除你的账号和全部数据，且不可恢复。确定注销？'))) return;
  try {
    await api('/api/auth/me', { method: 'DELETE' });
    showAuthScreen();
  } catch (err) { alert(err.message); }
});

$('#set-clear-data').addEventListener('click', async () => {
  if (!(await confirmCard('清空数据', '将删除当前账号的全部任务、考试、学期、标签与字典数据（账号保留）。确定？'))) return;
  if (!(await confirmCard('再次确认', '此操作不可恢复，再次确认清空全部数据？'))) return;
  try {
    await api('/api/me/data', { method: 'DELETE' });
    showToast('已清空全部数据');
    await refresh();
  } catch (err) { alert(err.message); }
});

// 管理员：账号管理与邀请码
function closeAdminPanel() {
  if (window.XSel) XSel.close();
  $('#admin-card').hidden = true;
  $('#admin-scrim').hidden = true;
}
async function openAdminPanel() {
  $('#admin-card').hidden = false;
  $('#admin-scrim').hidden = false;
  await loadAdminPanel();
}
async function loadAdminPanel() {
  try {
    const invite = await api('/api/admin/invite');
    $('#admin-invite-input').value = invite.invite || '';
    const users = await api('/api/admin/users');
    $('#admin-user-rows').innerHTML = users.map((u) => `
      <li class="tag-row" data-id="${u.id}" data-name="${escapeHtml(u.username)}">
        <span class="tag-name">${escapeHtml(u.username)}${u.role === 'admin' ? ' <b class="sem-cur">管理员</b>' : ''}</span>
        <span class="tag-count tabular">${escapeHtml(u.created_at || '')}</span>
        <span class="tag-row-actions">
          <button type="button" class="txt-btn admin-pwd">改密</button>
          ${u.id !== currentUser.id ? '<button type="button" class="txt-btn admin-del">删除</button>' : ''}
        </span>
      </li>`).join('');
  } catch (err) { alert(err.message); }
}
$('#set-admin-panel').addEventListener('click', () => { closeSettings(); openAdminPanel(); });
$('#admin-card-close').addEventListener('click', closeAdminPanel);
$('#admin-scrim').addEventListener('click', closeAdminPanel);
$('#admin-invite-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const invite = $('#admin-invite-input').value.trim();
  if (!invite) { alert('邀请码不能为空'); return; }
  try {
    await api('/api/admin/invite', { method: 'PUT', body: JSON.stringify({ invite }) });
    showToast('邀请码已更新');
  } catch (err) { alert(err.message); }
});
$('#admin-user-rows').addEventListener('click', async (e) => {
  const row = e.target.closest('.tag-row');
  if (!row) return;
  const id = Number(row.dataset.id);
  const name = row.dataset.name || row.querySelector('.tag-name').textContent;
  try {
    if (e.target.closest('.admin-del')) {
      if (!(await confirmCard('删除账号', `删除账号「${name}」？其全部数据将一并删除，不可恢复。`))) return;
      await api(`/api/admin/users/${id}`, { method: 'DELETE' });
      await loadAdminPanel();
    } else if (e.target.closest('.admin-pwd')) {
      openPwdAdmin(id, name);
    }
  } catch (err) { alert(err.message); }
});

// ---------- 启动 ----------

function init() {
  loadPrefs();
  loadSettings();
  if (window.XSel) XSel.enhance(document);   // 静态 select 先升级，动态渲染的由 afterRender 补
  checkAuth().then((user) => {
    if (!user) { showAuthScreen(); return; }
    currentUser = user;
    bootApp();
  }).catch(() => showAuthScreen());
}

function updateAccountUI() {
  $('#set-account-name').textContent = currentUser.role === 'admin'
    ? `${currentUser.username} · 管理员` : currentUser.username;
  $('#set-admin-panel').hidden = currentUser.role !== 'admin';
  $('#set-snap-block').hidden = currentUser.role !== 'admin';   // 「自动备份」区块同样只对管理员可见
  $('#set-delete-account').hidden = currentUser.role === 'admin';
}

function bootApp() {
  hideAuthScreen();
  updateAccountUI();
  if (booted) { refresh().catch(() => {}); return; }
  booted = true;
  // 设置里的启动默认优先于「记住上次」
  if (settings.startView) state.view = settings.startView;
  if (settings.startLayout) state.layout = settings.startLayout;
  if (settings.startSort) state.sort = settings.startSort;
  state.tlMode = settings.tlDefault === 'pinned' ? 'pinned' : 'rail';
  loadQuickDraft();
  setSel('#sort-select', state.sort);
  applySettings();   // 内部用 setSel 同步 #qa-priority 与设置面板的 8 个下拉（原来这里重复赋了一次 #qa-priority）
  setTlMode(state.tlMode);
  if (state.layout === 'calendar') {
    switchLayout('calendar');   // 内部会 refresh
  } else {
    document.querySelectorAll('#layout-toggle .txt-btn')
      .forEach((b) => b.classList.toggle('active', b.dataset.layout === 'list'));
    refresh().catch((err) => alert('加载失败: ' + err.message));
  }
  // 每分钟静默刷新，保持倒计时提示准确（页面隐藏或弹窗打开时跳过）
  setInterval(() => {
    if (document.hidden || anyDialogOpen()) return;
    refresh().catch(() => {});
  }, 60000);
}

init();
