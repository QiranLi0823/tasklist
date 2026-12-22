const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  calAnchor: null,      // 周模式下当前周的锚点日期 YYYY-MM-DD
  selectedDate: null,
};

const PRESET_TAGS = [];   // 预设已迁移到后端 tags 表（工作/学习/生活 自动种子）
const WD_EN = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const WD_ZH = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const taskById = {};   // 撤销 / 抽屉用的本地缓存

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
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error((data.errors || [data.error || res.statusText]).join('; '));
  }
  return res.status === 204 ? null : res.json();
}

// ---------- 主刷新 ----------

async function refresh() {
  const isTrash = state.view === 'trash' && !state.due;
  const params = new URLSearchParams();
  if (state.due) { params.set('view', 'all'); params.set('due', state.due); }
  else params.set('view', state.view);
  if (state.tag) params.set('tag', state.tag);
  params.set('sort', state.sort === 'section' ? 'priority' : state.sort);

  const [tasksOpt, tags, allTasks, trashTasks] = await Promise.all([
    isTrash ? Promise.resolve(null) : api('/api/tasks?' + params),
    api('/api/tags'),
    api('/api/tasks'),
    api('/api/tasks?view=trash'),
  ]);
  const tasks = tasksOpt || trashTasks;
  for (const t of allTasks) taskById[t.id] = t;
  for (const t of tasks) taskById[t.id] = t;

  renderMasthead(allTasks);
  renderNav(allTasks, trashTasks.length);
  renderTags(tags);
  renderTimeline(allTasks);
  renderDueFilterBar();
  renderList(tasks);

  // 快速录入标签下拉 + 抽屉 datalist（来自后端标签库）
  const allTags = [...new Set([...PRESET_TAGS, ...tags.map((t) => t.tag)])];
  $('#qa-tag').innerHTML = '<option value="">无标签</option>' +
    allTags.map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
  $('#tag-list').innerHTML = allTags.map((t) => `<option value="${escapeHtml(t)}">`).join('');

  if (state.layout === 'calendar') await renderCalendar();
}

// ---------- 刊头 ----------

function renderMasthead(allTasks) {
  const now = new Date();
  const today = todayStr();
  $('#mast-issue').textContent = `ISSUE No.${isoWeek(now)} · ${now.getFullYear()}`;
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
    backlog: pend.filter((t) => !t.due_date || t.due_date > wkEnd).length,
    done: allTasks.length - pend.length,
    trash: trashCount || 0,
    all: allTasks.length,
  };
  document.querySelectorAll('#view-nav .nav-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === state.view && !state.due);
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
      if (affected.length && !confirm(`删除标签「${tag}」？${affected.length} 条任务的标签将被清空（可撤销）`)) return;
      await api(`/api/tags/${encodeURIComponent(tag)}`, { method: 'DELETE' });
      if (state.tag === tag) state.tag = null;
      showToast(`已删除标签「${tag}」`, async () => {
        await api('/api/tags', { method: 'POST', body: JSON.stringify({ name: tag }) }).catch(() => {});
        for (const t of affected) {
          await api(`/api/tasks/${t.id}`, { method: 'PUT', body: JSON.stringify({ tag }) });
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

function metaHtml(t) {
  const today = todayStr();
  const parts = [`<b class="m-p p${t.priority}">P${t.priority}</b>`];
  if (t.tag) parts.push(`<span class="m-tag">#${escapeHtml(t.tag)}</span>`);
  if (t.due_date) {
    const [, m, d] = t.due_date.split('-');
    let cls = 'm-due', label = `DUE ${m}/${d}`;
    if (!t.done && t.due_date < today) { cls = 'm-due overdue'; label = `OVERDUE ${m}/${d}`; }
    else if (!t.done && t.due_date === today) label = `DUE TODAY ${m}/${d}`;
    if (t.due_time) label += ` ${t.due_time}`;
    parts.push(`<span class="${cls} tabular">${label}</span>`);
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
  const draggable = (state.sort === 'manual' && state.layout === 'list') ? ' draggable="true"' : '';
  return `
    <li class="row ${t.done ? 'done' : ''}" data-id="${t.id}"${draggable}>
      <button class="check" type="button" role="checkbox" aria-checked="${t.done ? 'true' : 'false'}" aria-label="标记完成">${t.done ? '✓' : ''}</button>
      <span class="row-title">${escapeHtml(t.title)}</span>
      <span class="row-meta">${metaHtml(t)}</span>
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
        if (!confirm(`清空垃圾桶？${n} 条任务将被彻底删除，不可恢复`)) return;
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
        if (!confirm(`彻底删除「${t ? t.title : '任务'}」？此操作不可恢复`)) return;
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
      if (done) { row.classList.add('checking'); await sleep(520); }
      await api(`/api/tasks/${id}`, { method: 'PUT', body: JSON.stringify({ done }) });
      showToast(done ? '已完成，即将归档' : '已恢复为未完成',
        () => api(`/api/tasks/${id}`, { method: 'PUT', body: JSON.stringify({ done: done ? 0 : 1 }) }));
      await refresh();
    } catch (err) { alert(err.message); refresh(); }
    return;
  }
  openInspector(id);
}

$('#task-list').addEventListener('click', handleListClick);
$('#day-tasks').addEventListener('click', handleListClick);

async function clearDone() {
  const doneTasks = await api('/api/tasks?status=done');
  if (!doneTasks.length) return;
  if (!confirm(`将 ${doneTasks.length} 条已完成任务移入垃圾桶？`)) return;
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
  $('#toast-undo').onclick = async () => {
    hideToast();
    try { await undoFn(); await refresh(); } catch (err) { alert(err.message); refresh(); }
  };
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 5000);
}
function hideToast() { $('#toast').hidden = true; clearTimeout(toastTimer); }

// ---------- 快速录入 ----------

$('#quick-add').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = $('#qa-title').value.trim();
  if (!title) return;
  try {
    await api('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({
        title,
        tag: $('#qa-tag').value,
        priority: Number($('#qa-priority').value),
        due_date: $('#qa-due').value || null,
      }),
    });
    $('#qa-title').value = '';
    $('#qa-due').value = '';
    await refresh();
  } catch (err) { alert(err.message); }
});

// ---------- 手动拖拽排序 ----------

let dragId = null;

$('#task-list').addEventListener('dragstart', (e) => {
  const row = e.target.closest('.row');
  if (!row || state.sort !== 'manual') return;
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
  if (state.sort !== 'manual' || !dragId) return;
  e.preventDefault();
  const row = e.target.closest('.row');
  document.querySelectorAll('.row.drag-over').forEach((el) => el.classList.remove('drag-over'));
  if (row && row.dataset.id !== dragId) row.classList.add('drag-over');
});

$('#task-list').addEventListener('drop', async (e) => {
  if (state.sort !== 'manual' || !dragId) return;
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

// ---------- 视图切换（列表 / 日历） ----------

function switchLayout(layout) {
  state.layout = layout;
  const isCal = layout === 'calendar';
  if (!isCal) closeDayPanel();
  $('.main').classList.toggle('cal-week', isCal && state.calMode === 'week');
  $('#list-view').hidden = isCal;
  $('#calendar-view').hidden = !isCal;
  $('#quick-add').hidden = isCal;
  $('#empty').hidden = true;
  document.querySelectorAll('#layout-toggle .txt-btn')
    .forEach((b) => b.classList.toggle('active', b.dataset.layout === layout));
  refresh().catch((err) => alert(err.message));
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
}

function renderDueFilterBar() {
  const bar = $('#due-filter-bar');
  if (!state.due) { bar.hidden = true; return; }
  const labels = { overdue: '已逾期', none: '无日期', today: '今天截止', week: '本周' };
  $('#due-filter-label').textContent = `FILTER · ${labels[state.due] || state.due}${state.tag ? ` · #${state.tag}` : ''}`;
  bar.hidden = false;
}

$('#due-filter-clear').addEventListener('click', () => {
  state.due = '';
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

async function locateTask(id) {
  state.view = 'all'; state.tag = null; state.due = '';
  if (state.layout !== 'list') switchLayout('list');
  await refresh();
  const row = document.querySelector(`#task-list .row[data-id="${id}"]`);
  if (!row) return;
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 1600);
}

// 悬停任务标题 → 预览卡
$('#timeline').addEventListener('mouseover', (e) => {
  const pv = $('#tl-preview');
  const btn = e.target.closest('.tl-task');
  if (!btn) { pv.hidden = true; return; }
  const t = taskById[btn.dataset.id];
  if (!t) { pv.hidden = true; return; }
  const subs = parseSubs(t.subtasks);
  pv.innerHTML = `
    <div class="pv-kicker">PREVIEW</div>
    <div class="pv-title">${escapeHtml(t.title)}</div>
    ${t.notes ? `<div class="pv-notes">${escapeHtml(t.notes)}</div>` : ''}
    <div class="pv-meta">P${t.priority}${t.tag ? ` · #${escapeHtml(t.tag)}` : ''}${t.due_date ? ` · DUE ${t.due_date}${t.due_time ? ' ' + t.due_time : ''}` : ''}${subs.length ? ` · 子任务 ${subs.filter((s) => s.done).length}/${subs.length}` : ''}${t.done ? ' · 已完成' : ''}</div>`;
  const r = btn.getBoundingClientRect();
  const PV_W = 250;
  let left = r.right + 10;
  if (left + PV_W > window.innerWidth - 8) left = Math.max(8, r.left - PV_W - 10);
  pv.style.left = `${left}px`;
  pv.style.top = `${Math.min(Math.max(8, r.top - 8), window.innerHeight - 170)}px`;
  pv.hidden = false;
});
$('#timeline').addEventListener('mouseleave', () => { $('#tl-preview').hidden = true; });

// ---------- 右侧编辑抽屉 Inspector ----------

let inspSubs = [];

function renderInspSubs() {
  $('#sub-list').innerHTML = inspSubs.map((s, i) => `
    <li class="sub-item ${s.done ? 'done' : ''}" data-i="${i}">
      <button type="button" class="check sub-check" aria-label="切换完成">${s.done ? '✓' : ''}</button>
      <span class="sub-text">${escapeHtml(s.text)}</span>
      <button type="button" class="txt-btn sub-del" aria-label="删除子任务">✕</button>
    </li>`).join('') || '<li class="sub-none">暂无子任务</li>';
  $('#sub-progress').textContent = `${inspSubs.filter((s) => s.done).length}/${inspSubs.length}`;
}

function openInspector(id) {
  const t = taskById[id];
  if (!t) return;
  $('#ed-id').value = t.id;
  $('#ed-title').value = t.title;
  $('#ed-notes').value = t.notes || '';
  $('#ed-tag').value = t.tag || '';
  $('#ed-priority').value = t.priority;
  $('#ed-due').value = t.due_date || '';
  $('#ed-time').value = t.due_time || '';
  inspSubs = parseSubs(t.subtasks).map((s) => ({ text: s.text, done: s.done ? 1 : 0 }));
  renderInspSubs();
  $('#inspector').hidden = false;
  requestAnimationFrame(() => $('#inspector').classList.add('open'));
  $('#scrim').hidden = false;
}

function closeInspector() {
  $('#inspector').classList.remove('open');
  $('#scrim').hidden = true;
  setTimeout(() => { $('#inspector').hidden = true; }, 220);
}

$('#insp-close').addEventListener('click', closeInspector);
$('#scrim').addEventListener('click', closeInspector);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('#inspector').hidden) closeInspector();
  else if (!$('#tag-card').hidden) closeTagManager();
  else if (!$('#day-panel').hidden) closeDayPanel();
});

$('#insp-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = $('#ed-id').value;
  try {
    await api(`/api/tasks/${id}`, {
      method: 'PUT',
      body: JSON.stringify({
        title: $('#ed-title').value.trim(),
        notes: $('#ed-notes').value,
        tag: $('#ed-tag').value.trim(),
        priority: Number($('#ed-priority').value),
        due_date: $('#ed-due').value || null,
        due_time: $('#ed-time').value || null,
        subtasks: inspSubs,
      }),
    });
    closeInspector();
    await refresh();
  } catch (err) { alert(err.message); }
});

$('#ed-delete').addEventListener('click', async () => {
  const id = $('#ed-id').value;
  const t = taskById[id];
  if (!confirm(`删除任务「${t ? t.title : ''}」？\n删除后会移入垃圾桶，可随时找回。`)) return;
  try {
    await api(`/api/tasks/${id}`, { method: 'DELETE' });
    closeInspector();
    showToast(`已将「${t ? t.title : '任务'}」移入垃圾桶`,
      () => api(`/api/tasks/${id}/restore`, { method: 'POST' }));
    await refresh();
  } catch (err) { alert(err.message); }
});

$('#sub-list').addEventListener('click', (e) => {
  const item = e.target.closest('.sub-item');
  if (!item) return;
  const i = Number(item.dataset.i);
  if (e.target.closest('.sub-check')) { inspSubs[i].done = inspSubs[i].done ? 0 : 1; renderInspSubs(); }
  else if (e.target.closest('.sub-del')) { inspSubs.splice(i, 1); renderInspSubs(); }
});

function addSub() {
  const v = $('#sub-input').value.trim();
  if (!v || inspSubs.length >= 50) return;
  inspSubs.push({ text: v, done: 0 });
  $('#sub-input').value = '';
  renderInspSubs();
}
$('#sub-add-btn').addEventListener('click', addSub);
$('#sub-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); addSub(); }
});

// ---------- 日历视图 ----------

function dateStr(y, m, d) {
  const dt = new Date(y, m, d);
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
}

async function renderCalendar() {
  const tasks = await api('/api/tasks');
  for (const t of tasks) taskById[t.id] = t;

  const byDate = {};
  let noDue = 0;
  for (const t of tasks) {
    if (!t.due_date) { noDue++; continue; }
    (byDate[t.due_date] = byDate[t.due_date] || []).push(t);
  }
  $('#cal-hint').textContent = noDue ? `${noDue} 条任务无截止日期` : '';

  const today = todayStr();
  const isWeek = state.calMode === 'week';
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
    const chips = dayTasks.slice(0, MAX_CHIPS).map((t) =>
      `<span class="cal-task p${t.priority} ${t.done ? 'done' : ''}">${escapeHtml(t.title)}</span>`).join('');
    const more = dayTasks.length > MAX_CHIPS
      ? `<span class="cal-more">+${dayTasks.length - MAX_CHIPS}</span>` : '';
    const otherMonth = !isWeek && d.getMonth() !== state.calMonth;
    html += `<div class="cal-cell ${otherMonth ? 'other-month' : ''} ${ds === today ? 'today' : ''} ${ds === state.selectedDate ? 'selected' : ''}" data-date="${ds}">
      <span class="day-num tabular">${pad(d.getDate())}</span>${chips}${more}</div>`;
  }
  $('#cal-grid').innerHTML = html;
  $('#cal-grid').classList.toggle('week-mode', isWeek);
  $('.main').classList.toggle('cal-week', isWeek);   // 周视图拉满视口高度
  document.querySelectorAll('#cal-mode .txt-btn')
    .forEach((b) => b.classList.toggle('active', b.dataset.mode === state.calMode));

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

$('#cal-grid').addEventListener('click', (e) => {
  const cell = e.target.closest('.cal-cell');
  if (!cell) return;
  if (state.selectedDate === cell.dataset.date) { closeDayPanel(); return; }
  state.selectedDate = cell.dataset.date;
  if (state.calMode === 'week') state.calAnchor = cell.dataset.date;
  renderCalendar();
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

refresh().catch((err) => alert('加载失败: ' + err.message));
