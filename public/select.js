/* 自定义下拉（.xsel）
 * 目标：把系统渲染的 <select> 换成符合编辑部设计语言的控件（直角、1px 细线、自绘箭头、
 *       弹层带硬阴影），同时**不改动任何既有 JS**——原生 <select> 仍留在 DOM 里（只是隐藏），
 *       自定义按钮从它读选项、点击时回写 value 并派发 change，
 *       所以 `$('#x').value` 与所有 `addEventListener('change')` 照常工作。
 * 用法：页面底部引入本文件后调用 XSel.enhance(root)；root 省略时为整个 document。
 *       动态插入新 select 后再调一次即可（已升级过的会被跳过）。
 *
 * 弹层（.xsel-list）为什么必须是「全局单例 + 常驻 body」：
 *   .tag-card / .snap-card 这类弹层卡片写着 transform: translate(-50%, -50%)，而 transform 会让
 *   该元素成为其所有 fixed 后代的**包含块**。弹层若留在 .xsel 内部，place() 算出来的是视口坐标，
 *   浏览器却按「距卡片左上角多少像素」来摆放——结果是弹层跑到卡片右下角之外并被 overflow 裁掉，
 *   表现为「设置卡/标签卡里的下拉点了没反应、看不见列表」（2026-12-25 的显示 bug）。
 *   挂到 body 上后 fixed 重新以视口为基准，任何带 transform / filter / will-change 的祖先都不再影响它。
 */
(function (global) {
  'use strict';

  var CHEV = '<svg class="xsel-chev" viewBox="0 0 12 8" aria-hidden="true">'
    + '<path d="M1 1.5 6 6.5 11 1.5" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';
  var FLOAT_ID = 'xsel-float'; // 全局唯一弹层的固定 id，供所有 .xsel-btn 的 aria-controls 指向
  var openBox = null;          // 当前展开的 .xsel-btn（全局只允许一个）
  var seq = 0;                 // 给没有 id 的 select 生成稳定标识，供 label[for] 使用
  var floatList = null;        // 唯一的 .xsel-list 元素，常驻 document.body

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // 创建（并返回）全局弹层。只创建一次，之后靠 is-open 类与内容切换。
  function ensureFloat() {
    if (floatList) return floatList;
    floatList = document.createElement('div');
    floatList.className = 'xsel-list';
    floatList.id = FLOAT_ID;
    floatList.setAttribute('role', 'listbox');
    floatList.addEventListener('click', function (e) {
      var opt = e.target.closest('.xsel-opt');
      if (!opt || !openBox) return;
      e.stopPropagation();          // 别让 document 上的 closeOpen 先把它关掉
      pick(openBox, opt);
    });
    (document.body || document.documentElement).appendChild(floatList);
    return floatList;
  }

  // 用视口坐标摆放弹层（元素必须在 body 上，见文件头注释）
  function place(box, list) {
    var r = box.getBoundingClientRect();
    var vw = document.documentElement.clientWidth;
    var vh = document.documentElement.clientHeight;
    list.style.top = '0px';
    list.style.left = '0px';
    list.style.minWidth = Math.round(r.width) + 'px';
    var h = list.offsetHeight;
    var below = r.bottom + 1;
    // 下方放不下就翻到上方
    var top = (below + h <= vh - 4) ? below : Math.max(4, r.top - h - 1);
    // 右侧溢出时向左挪，保证不超出视口
    var w = Math.max(r.width, list.offsetWidth);
    var left = r.left;
    if (left + w > vw - 4) left = Math.max(4, vw - 4 - w);
    list.style.top = Math.round(top) + 'px';
    list.style.left = Math.round(left) + 'px';
  }

  function closeOpen() {
    if (!openBox) return;
    var box = openBox;
    openBox = null;
    box.classList.remove('is-open');
    if (floatList) {
      floatList.classList.remove('is-open');
      floatList.innerHTML = '';     // 关闭即清空，避免下次打开前残留上一个下拉的列表
    }
  }

  function listHtml(opts, value) {
    if (!opts.length) {
      return '<div class="xsel-opt" role="option"><span class="xsel-mark"></span><span>无可选项</span></div>';
    }
    return opts.map(function (o) {
      var on = value === o.v || (!o.t && !value);
      return '<div class="xsel-opt' + (on ? ' is-sel' : '') + '" role="option" data-v="' + esc(o.v) + '"'
        + (o.d ? ' data-d="1"' : '') + '><span class="xsel-mark">✓</span><span>' + esc(o.t) + '</span></div>';
    }).join('');
  }

  // 依据原生 select 重建显示值与（展开中的）弹层内容。
  // 入参既可以是包装好的 .xsel 容器，也可以是原生 <select> 本身（后者更常用：
  // 业务代码手里拿的是 select，改完 options 直接 XSel.refresh(sel) 即可）。
  function sync(target) {
    var sel = target && target.tagName === 'SELECT' ? target : (target && target.querySelector('select'));
    var box = sel && sel.closest('.xsel');
    var btn = box && box.querySelector('.xsel-btn');
    if (!sel || !btn) return;
    var opts = Array.prototype.map.call(sel.options, function (o) {
      return { v: o.value, t: o.textContent.trim(), d: o.disabled };
    });
    btn.querySelector('.xsel-val').textContent =
      (sel.selectedIndex >= 0 && opts[sel.selectedIndex]) ? opts[sel.selectedIndex].t : '';
    btn.classList.toggle('is-disabled', !!sel.disabled);
    // 弹层是全局单例：只有「当前展开的就是这个 box」时才写它，否则会串到别的下拉上
    if (openBox === box && floatList) floatList.innerHTML = listHtml(opts, sel.value);
  }

  function open(box) {
    closeOpen();
    var list = ensureFloat();
    openBox = box;                       // 先认领，sync 才会把选项写进弹层
    box.classList.add('is-open');
    sync(box);
    // 尺寸修饰类（xsel-sm）随宿主一起带上，弹层脱离 .xsel 后靠它继承小尺寸样式
    list.className = 'xsel-list is-open' + (box.classList.contains('xsel-sm') ? ' xsel-sm' : '');
    list.style.visibility = 'hidden';    // 定位期间不可见，避免在旧位置闪一帧
    place(box, list);
    list.style.visibility = '';
  }

  function pick(box, opt) {
    var sel = box.querySelector('select');
    if (!sel || opt.hasAttribute('data-d')) return;
    closeOpen();
    setValue(sel, opt.getAttribute('data-v'));   // 先关再改值：改值会触发业务 change，可能重渲染
  }

  function enhanceOne(sel) {
    if (sel.dataset.xselDone === '1') return;
    if (sel.tagName !== 'SELECT') return;
    sel.dataset.xselDone = '1';
    ensureFloat();                       // 让 aria-controls 指向的目标始终存在
    var box = document.createElement('span');
    // 尺寸类（select.sm / .set-ctl）与宽度类（select.set-ctl 的固定宽）都转交给 .xsel 承担
    var cls = (sel.className || '').split(/\s+/).filter(function (c) {
      return c && c !== 'xsel-native' && c !== 'sm';
    }).join(' ');
    box.className = 'xsel' + (/sm/.test(sel.className) ? ' xsel-sm' : '') + (cls ? ' ' + cls : '');
    if (!sel.id) sel.id = 'xsel-auto-' + (++seq);
    box.innerHTML = '<button type="button" class="xsel-btn">'
      + '<span class="xsel-val"></span>' + CHEV + '</button>';
    sel.parentNode.insertBefore(box, sel);
    box.appendChild(sel);
    sel.classList.add('xsel-native');

    var btn = box.querySelector('.xsel-btn');
    btn.setAttribute('aria-controls', FLOAT_ID);
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (sel.disabled) return;
      if (box.classList.contains('is-open')) closeOpen(); else open(box);
    });
    // 外部代码改了 value（如 applySettings）时同步外观。
    // 注意：value 是以 property 形式赋值的（el.value = x），attributeFilter 监听不到，
    // 所以由 setValue 在派发 change 时主动刷新（见下方）。
    sync(box);
  }

  // 统一的"改原生 select 的值"入口：改完立刻刷新外观，再派发 change。
  // 这样无论调用方是自定义下拉的 pick()，还是业务代码直接 XSel.setValue(sel, v)，
  // 按钮上的文字都会同步，不会出现"值变了、显示还是旧值"。
  function setValue(target, value) {
    var sel = target && target.tagName === 'SELECT' ? target : (target && target.querySelector('select'));
    if (!sel) return;
    if (sel.value !== String(value)) {
      sel.value = String(value);
      var box = sel.closest('.xsel');
      if (box) sync(box);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      var b2 = sel.closest('.xsel');
      if (b2) sync(b2);
    }
  }

  // 升级单个 select；已经是 .xsel-native 的直接返回它的容器（这样 refresh 与 enhance 可共用入口）
  function ensure(target) {
    if (!target) return null;
    if (target.classList && target.classList.contains('xsel')) return target;
    if (target.tagName !== 'SELECT') return null;
    if (target.dataset.xselDone !== '1') enhanceOne(target);
    return target.closest('.xsel');
  }

  function enhance(root) {
    var scope = root || document;
    Array.prototype.forEach.call(scope.querySelectorAll('select:not(.xsel-native)'), enhanceOne);
    // 已升级过的 select 内容变了（innerHTML 被重写）也要重刷一次面板
    Array.prototype.forEach.call(scope.querySelectorAll('select.xsel-native'), function (sel) {
      var box = sel.closest('.xsel');
      if (box && box.classList.contains('is-open')) sync(box);
    });
  }

  // 业务代码改完 options 后调用：XSel.refresh(sel) 或 XSel.refresh('.xsel 容器')
  function refresh(target) {
    if (typeof target === 'string') target = document.querySelector(target);
    var box = ensure(target);
    if (box) sync(box);
  }

  document.addEventListener('click', closeOpen);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && openBox) { var b = openBox; closeOpen(); b.querySelector('.xsel-btn').focus(); }
  });
  global.addEventListener('resize', closeOpen);
  // 弹层是 fixed 定位，宿主容器滚动时直接收起，避免浮层与控件脱开。
  // 但 capture 阶段会收到**任何**元素的 scroll 事件，包括 .xsel-list 自己（它是
  // max-height:214px + overflow-y:auto 的可滚容器，一屏约 6 项）——不排掉它的话，
  // 选项超过 6 个的下拉一滚就关，第 7 项之后永远点不到（#backup-select 必现）。
  global.addEventListener('scroll', function (e) {
    if (floatList && e.target === floatList) return;
    closeOpen();
  }, true);

  global.XSel = { enhance: enhance, refresh: refresh, close: closeOpen, setValue: setValue };
})(window);
