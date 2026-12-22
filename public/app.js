const $ = (s) => document.querySelector(s);

const now0 = new Date();
const state = {
  status: 'all', tag: null, tags: [],
  view: 'list',
  calYear: now0.getFullYear(),
  calMonth: now0.getMonth(),   // 0-11
  selectedDate: null,          // YYYY-MM-DD
};

const PRIORITY_LABEL = { 1: '高', 2: '中', 3: '低' };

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

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function dueBadge(task) {
  if (!task.due_date) return '';
  const today = todayStr();
  let cls = 'due', text = `截止 ${task.due_date}`;
  if (!task.done) {
    if (task.due_date < today) { cls += ' overdue'; text = `已逾期 ${task.due_date}`; }
    else if (task.due_date === today) { cls += ' today'; text = '今天截止'; }
  }
  return `<span class="badge ${cls}">${text}</span>`;
}

function taskHtml(t) {
  const notes = t.notes ? `<div class="notes">${escapeHtml(t.notes)}</div>` : '';
  const tag = t.tag ? `<span class="badge tag">#${escapeHtml(t.tag)}</span>` : '';
  return `
    <li class="task ${t.done ? 'done' : ''}" data-id="${t.id}">
      <input type="checkbox" ${t.done ? 'checked' : ''} title="标记完成">
      <div class="body">
        <div class="title">${escapeHtml(t.title)}</div>
        ${notes}
        <div class="meta">
          <span class="badge p${t.priority}">${PRIORITY_LABEL[t.priority]}优先级</span>
          ${tag}${dueBadge(t)}
        </div>
      </div>
      <div class="actions">
        <button class="icon-btn edit" title="编辑" aria-label="编辑"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>
        <button class="icon-btn del" title="删除" aria-label="删除"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg></button>
      </div>
    </li>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

async function refresh() {
  const params = new URLSearchParams({ status: state.status });
  if (state.tag) params.set('tag', state.tag);
  const [tasks, tags] = await Promise.all([
    api('/api/tasks?' + params),
    api('/api/tags'),
  ]);
  state.tags = tags;

  $('#task-list').innerHTML = tasks.map(taskHtml).join('');
  $('#empty').hidden = state.view === 'calendar' || tasks.length > 0;

  // 统计
  const all = state.status === 'all' && !state.tag ? tasks : null;
  if (all) {
    const done = all.filter((t) => t.done).length;
    $('#stats').textContent = `${done} / ${all.length} 已完成`;
  } else {
    $('#stats').textContent = `${tasks.length} 条`;
  }

  // 标签筛选条
  $('#tag-filters').innerHTML = tags.map((t) =>
    `<button class="chip ${state.tag === t.tag ? 'active' : ''}" data-tag="${escapeHtml(t.tag)}">#${escapeHtml(t.tag)} (${t.count})</button>`
  ).join('');

  // 快捷添加里的标签下拉 + 编辑弹窗 datalist
  const opts = '<option value="">无标签</option>' +
    tags.map((t) => `<option value="${escapeHtml(t.tag)}">${escapeHtml(t.tag)}</option>`).join('');
  $('#qa-tag').innerHTML = opts;
  $('#tag-list').innerHTML = tags.map((t) => `<option value="${escapeHtml(t.tag)}">`).join('');

  if (state.view === 'calendar') await renderCalendar();
}

// ---------- 事件 ----------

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

$('#status-filters').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-status]');
  if (!btn) return;
  state.status = btn.dataset.status;
  document.querySelectorAll('#status-filters .chip').forEach((c) => c.classList.toggle('active', c === btn));
  refresh();
});

$('#tag-filters').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-tag]');
  if (!btn) return;
  state.tag = state.tag === btn.dataset.tag ? null : btn.dataset.tag;
  refresh();
});

async function handleTaskClick(e) {
  const li = e.target.closest('.task');
  if (!li) return;
  const id = li.dataset.id;
  try {
    if (e.target.matches('input[type="checkbox"]')) {
      await api(`/api/tasks/${id}`, { method: 'PUT', body: JSON.stringify({ done: e.target.checked ? 1 : 0 }) });
      await refresh();
    } else if (e.target.closest('.del')) {
      if (confirm('确定删除这条任务？')) {
        await api(`/api/tasks/${id}`, { method: 'DELETE' });
        await refresh();
      }
    } else if (e.target.closest('.edit')) {
      openEdit(id);
    }
  } catch (err) { alert(err.message); refresh(); }
}

$('#task-list').addEventListener('click', handleTaskClick);
$('#day-tasks').addEventListener('click', handleTaskClick);

$('#clear-done').addEventListener('click', async () => {
  if (!confirm('删除所有已完成任务？')) return;
  await api('/api/tasks-done', { method: 'DELETE' });
  await refresh();
});

// ---------- 编辑弹窗 ----------

async function openEdit(id) {
  const t = (await api('/api/tasks')).find((x) => String(x.id) === String(id));
  if (!t) return;
  $('#ed-id').value = t.id;
  $('#ed-title').value = t.title;
  $('#ed-notes').value = t.notes || '';
  $('#ed-tag').value = t.tag || '';
  $('#ed-priority').value = t.priority;
  $('#ed-due').value = t.due_date || '';
  $('#edit-dialog').showModal();
}

$('#ed-cancel').addEventListener('click', () => $('#edit-dialog').close());

$('#edit-form').addEventListener('submit', async (e) => {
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
      }),
    });
    $('#edit-dialog').close();
    await refresh();
  } catch (err) { alert(err.message); }
});

// ---------- 日历视图 ----------

const WEEKDAY_NAMES = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

function dateStr(y, m, d) {
  const dt = new Date(y, m, d);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

async function renderCalendar() {
  const tasks = await api('/api/tasks');
  const { calYear: y, calMonth: m } = state;
  $('#cal-title').textContent = `${y}年${m + 1}月`;

  const byDate = {};
  let noDue = 0;
  for (const t of tasks) {
    if (!t.due_date) { noDue++; continue; }
    (byDate[t.due_date] = byDate[t.due_date] || []).push(t);
  }
  $('#cal-hint').textContent = noDue ? `${noDue} 条任务无截止日期` : '';

  const startOffset = new Date(y, m, 1).getDay(); // 0=周日
  const today = todayStr();
  const MAX_CHIPS = 3;
  let html = '';
  for (let i = 0; i < 42; i++) {
    const d = new Date(y, m, 1 - startOffset + i);
    const ds = dateStr(d.getFullYear(), d.getMonth(), d.getDate());
    const dayTasks = (byDate[ds] || []).sort((a, b) => a.priority - b.priority || a.done - b.done);
    const chips = dayTasks.slice(0, MAX_CHIPS).map((t) =>
      `<span class="cal-task p${t.priority} ${t.done ? 'done' : ''}">${escapeHtml(t.title)}</span>`).join('');
    const more = dayTasks.length > MAX_CHIPS
      ? `<span class="cal-more">+${dayTasks.length - MAX_CHIPS} 更多</span>` : '';
    html += `<div class="cal-cell ${d.getMonth() === m ? '' : 'other-month'} ${ds === today ? 'today' : ''} ${ds === state.selectedDate ? 'selected' : ''}" data-date="${ds}">
      <span class="day-num">${d.getDate()}</span>${chips}${more}</div>`;
  }
  $('#cal-grid').innerHTML = html;

  if (state.selectedDate) renderDayPanel(tasks);
}

function renderDayPanel(tasks) {
  const ds = state.selectedDate;
  const [y, m, d] = ds.split('-').map(Number);
  $('#day-panel-title').textContent = `${m}月${d}日 · ${WEEKDAY_NAMES[new Date(y, m - 1, d).getDay()]}`;
  const dayTasks = tasks
    .filter((t) => t.due_date === ds)
    .sort((a, b) => a.done - b.done || a.priority - b.priority);
  $('#day-tasks').innerHTML = dayTasks.length
    ? dayTasks.map(taskHtml).join('')
    : '<li class="day-none">这一天还没有任务，在上面输入框添加</li>';
  $('#day-panel').hidden = false;
}

function switchView(view) {
  state.view = view;
  const isCal = view === 'calendar';
  $('#quick-add').hidden = isCal;
  document.querySelector('.toolbar').hidden = isCal;
  $('#task-list').hidden = isCal;
  if (isCal) $('#empty').hidden = true;
  $('#calendar-view').hidden = !isCal;
  if (isCal) $('#day-panel').hidden = state.selectedDate === null;
  document.querySelectorAll('#view-toggle .chip')
    .forEach((c) => c.classList.toggle('active', c.dataset.view === view));
  refresh().catch((err) => alert(err.message));
}

$('#view-toggle').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-view]');
  if (btn && btn.dataset.view !== state.view) switchView(btn.dataset.view);
});

$('#cal-prev').addEventListener('click', () => {
  state.calMonth--;
  if (state.calMonth < 0) { state.calMonth = 11; state.calYear--; }
  renderCalendar();
});
$('#cal-next').addEventListener('click', () => {
  state.calMonth++;
  if (state.calMonth > 11) { state.calMonth = 0; state.calYear++; }
  renderCalendar();
});
$('#cal-today').addEventListener('click', () => {
  const t = new Date();
  state.calYear = t.getFullYear();
  state.calMonth = t.getMonth();
  state.selectedDate = todayStr();
  renderCalendar();
});

$('#cal-grid').addEventListener('click', (e) => {
  const cell = e.target.closest('.cal-cell');
  if (!cell) return;
  state.selectedDate = state.selectedDate === cell.dataset.date ? null : cell.dataset.date;
  if (state.selectedDate === null) $('#day-panel').hidden = true;
  renderCalendar();
});

$('#day-panel-close').addEventListener('click', () => {
  state.selectedDate = null;
  $('#day-panel').hidden = true;
  document.querySelectorAll('.cal-cell.selected').forEach((c) => c.classList.remove('selected'));
});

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
