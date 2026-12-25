// 前端 DOM 一致性检查
// 目的：app.js 顶部一旦有 `$('#x').addEventListener(...)` 落在 null 上，整页脚本会一次性挂掉，
//       而报错信息（Cannot read properties of null）和真正的原因（HTML 里那个 id 被改名/漏搬）隔得很远。
//       这类错误在设置面板这种「一处改动搬动几十个 id」的重构里最容易发生，所以在这里立一道静态闸门。
// 做法：把 app.js 里静态写出的选择器（$('#x') / querySelector('#x …') / getElementById('x')）全部抽出来，
//       逐个断言该 id 存在于 index.html；由 app.js 运行时自己插入 DOM 的 id 走白名单。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');

// index.html 中声明的全部 id（含重复，用于重复检查）
const htmlIdList = [...indexHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
const htmlIds = new Set(htmlIdList);

// app.js 中静态写出的选择器字符串
const SELECTOR_RE = /(?:querySelectorAll|querySelector|getElementById|\$\$|\$)\(\s*(['"])([^'"]+)\1/g;

// 从选择器里取出所有 id 段：'#a .b' → a；'#a, #b' → a、b
function idsInSelector(sel) {
  if (!sel.startsWith('#')) return [];
  return (sel.match(/#[A-Za-z][\w-]*/g) || []).map((t) => t.slice(1));
}

const jsIds = new Set();
for (const m of appJs.matchAll(SELECTOR_RE)) {
  for (const id of idsInSelector(m[2])) jsIds.add(id);
}

// app.js 用模板字符串生成、运行时才插入 DOM 的 id（不在 index.html 里，但确实存在）
const DYNAMIC_IDS = new Set(
  [...appJs.matchAll(/\bid="([A-Za-z][\w-]*)"/g)].map((m) => m[1]),
);

test('index.html 中没有重复的 id', () => {
  const dupes = [...new Set(htmlIdList.filter((v, i) => htmlIdList.indexOf(v) !== i))];
  assert.deepStrictEqual(dupes, [], `index.html 存在重复 id: ${dupes.join(', ')}`);
});

test('app.js 引用的每个静态 id 都能在 index.html 找到（或属于运行时生成白名单）', () => {
  const missing = [...jsIds]
    .filter((id) => !htmlIds.has(id) && !DYNAMIC_IDS.has(id))
    .sort();
  assert.deepStrictEqual(
    missing,
    [],
    `app.js 选择了 index.html 中不存在的 id: ${missing.join(', ')}\n` +
      '→ 这会让 addEventListener 在 null 上抛错，整页 JS 挂掉。请补回该 id 或修正选择器。',
  );
});

test('设置面板的每个标签都有同名面板，且每个面板都有同名标签', () => {
  const tabs = [...indexHtml.matchAll(/data-set-tab="([^"]+)"/g)].map((m) => m[1]);
  const panels = [...indexHtml.matchAll(/data-set-panel="([^"]+)"/g)].map((m) => m[1]);
  assert.deepStrictEqual([...new Set(tabs)].sort(), [...new Set(panels)].sort(),
    '.set-tab[data-set-tab] 与 .set-panel[data-set-panel] 的取值必须一一对应');
  assert.ok(tabs.length >= 5, '设置面板至少应有 5 个标签');
});

test('设置面板默认只展开第一个标签，其余面板带 hidden', () => {
  const first = /data-set-tab="([^"]+)"[^>]*aria-selected="true"/.exec(indexHtml);
  assert.ok(first, '应有一个标签标记 aria-selected="true"');
  const hiddenPanels = [...indexHtml.matchAll(/<section class="set-panel"[^>]*\bhidden\b/g)]
    .map((m) => /data-set-panel="([^"]+)"/.exec(m[0])[1]);
  const visible = [...indexHtml.matchAll(/<section class="set-panel"([^>]*)>/g)]
    .map((m) => ({ id: /data-set-panel="([^"]+)"/.exec(m[1])[1], hidden: /\bhidden\b/.test(m[1]) }))
    .filter((p) => !p.hidden);
  assert.deepStrictEqual(visible.map((p) => p.id), [first[1]],
    '可见面板必须正好是 aria-selected="true" 的那个标签对应的面板');
  assert.strictEqual(hiddenPanels.length, 4, '其余 4 个面板都应带 hidden');
});

// 这次的教训：app.js 调了 XSel.refresh(sel)，但 select.js 只导出了 enhance，
// 结果整页报「加载失败: XSel.refresh is not a function」。同类问题（调了没导出的方法）在这里拦住。
test('app.js 用到的 XSel 方法都在 select.js 的导出列表里', () => {
  const selectJs = fs.readFileSync(path.join(PUBLIC_DIR, 'select.js'), 'utf8');
  const exported = /global\.XSel\s*=\s*\{([^}]*)\}/.exec(selectJs);
  assert.ok(exported, 'select.js 应导出 global.XSel = { ... }');
  const names = new Set([...exported[1].matchAll(/(\w+)\s*:/g)].map((m) => m[1]));
  const used = [...new Set([...appJs.matchAll(/XSel\.(\w+)/g)].map((m) => m[1]))];
  const missing = used.filter((u) => !names.has(u)).sort();
  assert.deepStrictEqual(missing, [],
    `app.js 调用了未导出的 XSel 方法: ${missing.join(', ')}（已导出: ${[...names].join(', ')}）`);
});
