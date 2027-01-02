// ===== 小家庭 · 主页渲染 =====
// 依赖：js/lib/lunar.js（Solar/Lunar 类）、host.js（XJ）、weather.js（XJWeather）
(function () {
  const WEEK = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

  function $(id) { return document.getElementById(id); }

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => t.classList.add('hidden'), 1800);
  }

  // ---------- 日期与农历 ----------
  function renderDate() {
    const now = new Date();
    const y = now.getFullYear(), m = now.getMonth() + 1, d = now.getDate();
    $('date-big').textContent = m + '月' + d + '日';
    $('date-week').textContent = WEEK[now.getDay()];
    $('lunar-txt').textContent = lunarLine(y, m, d);
  }

  // 丙午年(马) 冬月初三 · 大雪（无节气则用农历节日/公历节日，再无则省略）
  function lunarLine(y, m, d) {
    if (typeof Solar === 'undefined') return '';
    try {
      const solar = Solar.fromYmd(y, m, d);
      const lunar = solar.getLunar();
      const gz = lunar.getYearInGanZhi();
      const sx = lunar.getYearShengXiao();
      const mCn = lunar.getMonthInChinese();
      const monthTxt = (lunar.getMonth() < 0 ? '闰' : '') + (mCn.endsWith('月') ? mCn : mCn + '月');
      const dayTxt = lunar.getDayInChinese();
      const fest = lunar.getFestivals().concat(solar.getFestivals());
      const jieqi = lunar.getJieQi();
      const tail = jieqi || (fest && fest[0]) || '';
      return gz + '年(' + sx + ') ' + monthTxt + dayTxt + (tail ? ' · ' + tail : '');
    } catch (e) {
      return '';
    }
  }

  // ---------- 黄历宜忌 ----------
  function renderAlmanac() {
    const now = new Date();
    const body = $('almanac-body');
    if (typeof Solar === 'undefined') {
      body.innerHTML = '<div class="almanac-col"><div class="col-list">黄历库未加载</div></div>';
      return;
    }
    try {
      const lunar = Solar.fromYmd(now.getFullYear(), now.getMonth() + 1, now.getDate()).getLunar();
      const yi = lunar.getDayYi() || [];
      const ji = lunar.getDayJi() || [];
      body.innerHTML =
        '<div class="almanac-col yi"><div class="col-tag">宜</div>' +
        '<div class="col-list">' + termSpans(yi, 'yi') + '</div></div>' +
        '<div class="almanac-col ji"><div class="col-tag">忌</div>' +
        '<div class="col-list">' + termSpans(ji, 'ji') + '</div></div>';
    } catch (e) {
      body.innerHTML = '<div class="almanac-col"><div class="col-list">黄历数据不可用</div></div>';
    }
  }

  // 词条渲染成可点击 span（data-term 存词、data-kind 存宜/忌），空列表仍显示 '—' 纯文本
  function termSpans(arr, kind) {
    if (!arr || !arr.length) return '—';
    return arr.map(t =>
      '<span class="ym" data-term="' + esc(t) + '" data-kind="' + kind + '">' + esc(t) + '</span>'
    ).join(' ');
  }

  // ---------- 黄历词条解释弹层（事件委托 + 自绘弹层，写法同设置弹层） ----------
  function bindAlmanacTerms() {
    $('almanac-body').addEventListener('click', e => {
      const el = e.target.closest('.ym');
      if (!el) return;
      openAlmSheet(el.dataset.term, el.dataset.kind);
    });
  }

  function openAlmSheet(term, kind) {
    $('alm-term').textContent = term;
    const k = $('alm-kind');
    k.textContent = kind === 'ji' ? '忌' : '宜';
    k.classList.toggle('ji', kind === 'ji');
    k.classList.toggle('yi', kind !== 'ji');
    const dict = window.XJAlmanacDict || {};
    $('alm-exp').textContent = dict[term] || '传统黄历术语，本辞典暂未收录解释。';
    $('alm-mask').classList.remove('hidden');
    $('alm-sheet').classList.remove('hidden');
  }

  function closeAlmSheet() {
    $('alm-mask').classList.add('hidden');
    $('alm-sheet').classList.add('hidden');
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  // ---------- 天气（并入顶部日期区第二行，与农历同排；失败静默隐藏） ----------
  function renderWeather() {
    XJWeather.fetch(data => {
      const chip = $('date-wx');
      if (!chip) return;
      if (!data || !data.ok) {
        lastWx = null;
        chip.classList.add('hidden');
        return; // 保留上次成功的 xj_last_wx 缓存，小组件继续展示旧天气
      }
      lastWx = { icon: data.icon || '', text: data.text || '', temp: data.temp || '', city: data.city || '' };
      try { localStorage.setItem('xj_last_wx', JSON.stringify(lastWx)); } catch (e) { /* 忽略 */ }
      chip.classList.remove('hidden');
      chip.innerHTML =
        '<span class="wx-icon">' + (data.icon || '') + '</span>' +
        '<span>' + esc(data.text || '') + '</span>' +
        '<span class="wx-temp">' + esc(data.temp || '') + '</span>' +
        (data.city ? '<span class="wx-city"> · ' + esc(data.city) + '</span>' : '');
      XJWidget.push(); // 天气到位后立刻推送一次小组件数据
    });
  }

  // ---------- 底部模块宫格（长按图标进入编辑态，拖动换位；顺序存本地） ----------
  const DOCK_ORDER_KEY = 'xj_dock_order';

  function loadDockOrder() {
    try {
      const arr = JSON.parse(localStorage.getItem(DOCK_ORDER_KEY) || '[]');
      return Array.isArray(arr) ? arr.filter(x => typeof x === 'string') : [];
    } catch (e) { return []; }
  }

  // 已存顺序优先；新增模块（存档里没有的）按注册顺序补在末尾
  function orderedModules() {
    const ord = loadDockOrder();
    const byId = new Map(XJ.modules.map(m => [m.id, m]));
    const out = [];
    ord.forEach(id => { const m = byId.get(id); if (m) { out.push(m); byId.delete(id); } });
    XJ.modules.forEach(m => { if (byId.has(m.id)) out.push(m); });
    return out;
  }

  function saveDockOrder() {
    const ids = Array.prototype.map.call(
      $('dock').querySelectorAll('.dock-item'), el => el.dataset.id);
    try { localStorage.setItem(DOCK_ORDER_KEY, JSON.stringify(ids)); } catch (e) { /* 忽略 */ }
  }

  // 应用坞不折叠：两行平铺全部模块、横向滑动查看（无需展开/收起）
  function renderDock() {
    const dock = $('dock');
    const list = orderedModules();
    dock.innerHTML = '';
    list.forEach(mod => {
      const btn = document.createElement('button');
      btn.className = 'dock-item';
      btn.dataset.id = mod.id;
      btn.innerHTML =
        '<span class="dock-ic">' +
        '<img src="' + mod.icon + '?v=' + XJ.VERSION + '" alt="" draggable="false">' +
        '<span class="dock-badge" id="badge-' + mod.id + '" style="display:none"></span>' +
        '</span>' +
        '<span class="dock-name">' + esc(mod.name) + '</span>';
      dock.appendChild(btn);
    });
    refreshBadges();
    bindDockEdit(dock);
  }

  // 长按 450ms 抖动进入编辑态；编辑态内按住拖动换位，「完成」保存退出
  function bindDockEdit(dock) {
    if (dock._editBound) return;
    dock._editBound = true;
    const bar = $('dock-bar');
    let timer = null, drag = null, suppressClick = false;
    const inEdit = () => dock.classList.contains('editing');

    function enterEdit() {
      dock.classList.add('editing');
      bar.classList.remove('hidden');
      if (navigator.vibrate) { try { navigator.vibrate(30); } catch (e) { /* 忽略 */ } }
    }
    function exitEdit() {
      if (!inEdit()) return;
      dock.classList.remove('editing');
      bar.classList.add('hidden');
      saveDockOrder();
    }
    $('btn-dock-done').addEventListener('click', exitEdit);
    dock.addEventListener('contextmenu', e => e.preventDefault()); // 长按别弹系统菜单

    dock.addEventListener('pointerdown', e => {
      const item = e.target.closest('.dock-item');
      if (!item) return;
      if (inEdit()) {
        const r = item.getBoundingClientRect();
        drag = { el: item, ox: r.left, oy: r.top, moved: false };
        try { item.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      } else {
        timer = setTimeout(() => { timer = null; suppressClick = true; enterEdit(); }, 450);
      }
    });

    dock.addEventListener('pointermove', e => {
      if (!inEdit()) { if (timer) { clearTimeout(timer); timer = null; } return; } // 滑动＝想滚动，取消长按
      if (!drag) return;
      if (!drag.moved && Math.abs(e.clientX - drag.ox) < 4 && Math.abs(e.clientY - drag.oy) < 4) return;
      if (!drag.moved) { drag.moved = true; drag.el.style.animation = 'none'; } // 停抖动，让位给拖拽 transform
      drag.el.style.transform =
        'translate(' + (e.clientX - drag.ox) + 'px,' + (e.clientY - drag.oy) + 'px) scale(1.06)';
      const hit = document.elementFromPoint(e.clientX, e.clientY);
      const tgt = hit && hit.closest ? hit.closest('.dock-item') : null;
      if (tgt && tgt !== drag.el) {
        const r1 = drag.el.getBoundingClientRect();
        const r2 = tgt.getBoundingClientRect();
        const before = e.clientX < r2.left + r2.width / 2;
        dock.insertBefore(drag.el, before ? tgt : tgt.nextSibling);
        const r3 = drag.el.getBoundingClientRect();
        drag.ox -= r1.left - r3.left; // 布局位置变化后平移原点，图标视觉不跳
        drag.oy -= r1.top - r3.top;
        drag.el.style.transform =
          'translate(' + (e.clientX - drag.ox) + 'px,' + (e.clientY - drag.oy) + 'px) scale(1.06)';
      }
    });

    function endPointer() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!drag) return;
      drag.el.style.transform = '';
      drag.el.style.animation = '';
      drag = null;
      saveDockOrder();
    }
    dock.addEventListener('pointerup', endPointer);
    dock.addEventListener('pointercancel', endPointer);

    dock.addEventListener('click', e => {
      const item = e.target.closest('.dock-item');
      if (!item) return;
      if (suppressClick) { suppressClick = false; return; } // 长按后的那次 click 不跳转
      if (inEdit()) return; // 编辑态点图标不跳转
      const mod = XJ.modules.find(m => m.id === item.dataset.id);
      if (mod) location.href = mod.url;
    });
  }

  // ---------- 模块角标（读同 origin localStorage，零网络） ----------
  function readJSON(key, fb) {
    try {
      const r = localStorage.getItem(key);
      return r ? JSON.parse(r) : fb;
    } catch (e) { return fb; }
  }
  function parseD(s) {
    const p = s.split('-').map(Number);
    return new Date(p[0], p[1] - 1, p[2]);
  }
  function today0() {
    const n = new Date();
    return new Date(n.getFullYear(), n.getMonth(), n.getDate());
  }
  function addMonths(dt, m) {
    const day = dt.getDate();
    const out = new Date(dt);
    out.setMonth(out.getMonth() + m);
    if (out.getDate() < day) out.setDate(0);
    return out;
  }

  // 爱车保养：任一车辆存在「已过期或 7 天/500km 内」的周期项 → 计 1
  function carCareBadge() {
    const vehicles = readJSON('cc_vehicles_v1', []);
    const service = readJSON('cc_service_v1', []);
    if (!Array.isArray(vehicles) || !vehicles.length) return 0;
    const today = today0();
    let n = 0;
    vehicles.forEach(v => {
      if (!v || !v.cycles || typeof v.cycles !== 'object') return;
      const svc = Array.isArray(service) ? service.filter(r => r && r.vehicleId === v.id) : [];
      let hit = false;
      for (const name of Object.keys(v.cycles)) {
        const c = v.cycles[name] || {};
        const km = +c.km || 0, months = +c.months || 0;
        if (!km && !months) continue;
        let last = null;
        svc.forEach(r => {
          if (!r || !Array.isArray(r.items)) return;
          if (!r.items.some(it => it && it.name === name)) return;
          if (!last || r.date > last.date || (r.date === last.date && (r.odo || 0) >= (last.odo || 0))) last = r;
        });
        const baseDate = last ? last.date : (v.boughtDate || null);
        const baseOdo = last ? (last.odo || 0) : 0;
        const kmLeft = km ? Math.round(baseOdo + km - (v.odo || 0)) : null;
        const daysLeft = (months && baseDate) ? Math.round((addMonths(parseD(baseDate), months) - today) / 864e5) : null;
        if ((kmLeft !== null && kmLeft < 0) || (daysLeft !== null && daysLeft < 0) ||
            (kmLeft !== null && kmLeft <= 500) || (daysLeft !== null && daysLeft <= 7)) { hit = true; break; }
      }
      if (hit) n++;
    });
    return n;
  }

  // 到期管家角标已随模块退役移除；旧 ex_items_v1 的兼容读取保留在小组件聚合里
  // 家当管理：未删除 且 未处理 且 已过期或 7 天内到期 → 计 1（本地 + 镜像合并，同 id 本地优先）
  function belBadge() {
    const items = mergeSource('bl_items_v1', MIRROR_KEYS['bel.items']);
    if (!items.length) return 0;
    const today = today0();
    let n = 0;
    items.forEach(it => {
      if (!it || it.del || it.done || !it.end) return;
      const left = Math.round((parseD(it.end) - today) / 864e5);
      if (left <= 7) n++;
    });
    return n;
  }

  // 备忘待办：全部清单中未完成条目数（模块本地 + 服务器镜像，同 id 本地优先）
  function memoLists() {
    return mergeSource('mt_lists_v1', MIRROR_KEYS['todo.lists']);
  }
  function memoBadge() {
    let n = 0;
    memoLists().forEach(l => {
      if (!l || !Array.isArray(l.items)) return;
      l.items.forEach(it => { if (it && !it.done) n++; });
    });
    return n;
  }

  function refreshBadges() {
    const map = { 'car-care': carCareBadge(), 'memo-todo': memoBadge(), 'belonging-mgr': belBadge() };
    Object.keys(map).forEach(id => {
      const el = $('badge-' + id);
      if (!el) return;
      if (map[id] > 0) { el.textContent = map[id] > 99 ? '99+' : map[id]; el.style.display = ''; }
      else el.style.display = 'none';
    });
  }

  // ---------- 倒计时（到期提醒/纪念日/节日/生日） ----------
  // 聚合逻辑统一在 js/widget-data.js（XJWD.collectCountdown，主页渲染与桌面小组件共用同一份，
  // 支持 30/90/…/0 天数档与「2月」档）。数据源：模块 localStorage + 主页只读镜像分区，
  // 按 id 去重、本地优先。节日用 lunar.js（与时光日历同源）。
  const MIRROR_KEYS = {
    'exp.items': 'xj_mirror_ex',
    'bel.items': 'xj_mirror_bel',
    'cal.anniversary': 'xj_mirror_anniv',
    'cal.birthday': 'xj_mirror_bd',
    'recipe.recipes': 'xj_mirror_fr',
    'recipe.week': 'xj_mirror_frw',
    'todo.lists': 'xj_mirror_mt'
  };

  // 注册只读镜像分区：服务器数据落到主页键，供倒计时零依赖展示
  Object.keys(MIRROR_KEYS).forEach(name => {
    const key = MIRROR_KEYS[name];
    XJSync.register(name, {
      read: () => ({ ver: '', ts: 0, data: readJSON(key, []) }),
      write: data => {
        try { localStorage.setItem(key, JSON.stringify(Array.isArray(data) ? data : [])); } catch (e) { /* 忽略 */ }
      },
      isDirty: () => false,
      setDirty: () => { /* 只读镜像，永不推送 */ },
      isEmpty: d => !Array.isArray(d) || d.length === 0
    });
  });

  // 合并镜像与模块本地数据（同 id 本地优先——模块页内改动最及时）
  function mergeSource(localKey, mirrorKey) {
    const map = new Map();
    (readJSON(mirrorKey, []) || []).forEach(x => { if (x && x.id) map.set(x.id, x); });
    (readJSON(localKey, []) || []).forEach(x => { if (x && x.id) map.set(x.id, x); });
    return Array.from(map.values());
  }

  // 家当管理分类 key → 倒计时副标题（与 belonging-mgr 系统内置分类一致）
  // （FEST_WHITELIST / nextAnniv / BEL_KEY_NAMES / collectCountdown 已随小组件聚合
  //   迁至 js/widget-data.js，主页只消费 XJWD.collectCountdown 的结果。）

  function daysText(days) {
    if (days < 0) return '过' + (-days) + '天';
    if (days === 0) return '今天';
    if (days === 1) return '明天';
    return days + '天';
  }

  function renderCountdown() {
    const body = $('countdown-body');
    if (!body) return;
    const items = XJWD.collectCountdown(); // 与桌面小组件同一份聚合（含「2月」档）
    if (!items.length) {
      body.innerHTML = '<div class="cd-empty">暂无临近的日子</div>';
      return;
    }
    body.innerHTML = items.map(it =>
      '<div class="cd-item' + (it.days < 0 ? ' over' : (it.days <= 3 ? ' soon' : '')) + '">' +
      '<span class="cd-ic">' + it.icon + '</span>' +
      '<span class="cd-name">' + esc(it.label) + (it.sub ? '<em>' + esc(it.sub) + '</em>' : '') + '</span>' +
      '<span class="cd-days">' + daysText(it.days) + '</span>' +
      '</div>').join('');
  }

  // ---------- 倒计时显示范围（卡片右上角 chips，与设置弹层共用 xj_cd_window） ----------
  // 取值与设置弹层 sel-cdwindow 完全一致：30/90/180/365/0（0=全部）+ 自定义天数 + feb（下一个 2 月，
  // 今年 2 月已过完自动滚到下一年，含闰年）。
  let cdRangeSync = null; // 卡片范围 chips 选中态同步（设置弹层保存后也要刷新）

  function initCdRange() {
    const box = $('cd-range');
    if (!box) return;
    const sync = () => {
      const cur = String(XJ.getCdWindow());
      // 非档位预设的纯数字视为自定义天数，点亮「自定义」chip
      const customNum = /^\d+$/.test(cur) &&
        ['30', '60', '90', '180', '365', '0', 'feb'].indexOf(cur) < 0;
      box.querySelectorAll('button').forEach(b => {
        const on = (b.dataset.days === cur && b.dataset.days !== 'custom') ||
          (b.dataset.days === 'custom' && customNum);
        b.classList.toggle('on', !!on);
      });
    };
    cdRangeSync = sync;
    // 自定义天数：行内展开小输入框 + 确定，避免 WebView 不支持的 prompt()
    function openCustom() {
      if (box.querySelector('.cd-custom-row')) return;
      const row = document.createElement('div');
      row.className = 'cd-custom-row';
      row.innerHTML = '<input id="cd-custom-days" type="number" min="1" max="3650" placeholder="天数">' +
        '<button type="button" data-days="ok">确定</button>';
      box.appendChild(row);
      const inp = row.querySelector('input');
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') row.querySelector('[data-days="ok"]').click(); });
      row.addEventListener('click', e => {
        if (e.target.dataset.days !== 'ok') return;
        const n = parseInt(inp.value, 10);
        if (!n || n < 1 || n > 3650) { toast('请输入 1~3650 的天数'); return; }
        apply(String(n));
        row.remove();
      });
      inp.focus();
    }
    function apply(days) {
      XJ.setCdWindow(days);              // 写同一存储键，立即生效
      $('sel-cdwindow').value = days;    // 同步到设置弹层旧下拉
      sync();
      renderCountdown();                 // 触发现有重渲染
      XJWidget.push();
    }
    box.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b || b.dataset.days === 'ok') return;
      if (b.dataset.days === 'custom') { openCustom(); return; }
      apply(b.dataset.days);
    });
    sync();
  }

  // ---------- 今日菜谱（读家庭菜谱模块本地数据 + 服务器镜像，只读展示；点击跳模块详情） ----------
  // ISO-8601 周号（与家庭菜谱 store.weekKeyFor 同算法）：周四所在年为周年，周一为一周起点
  function isoWeekKey(d) {
    const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    t.setDate(t.getDate() + 4 - (t.getDay() || 7));
    const y0 = new Date(t.getFullYear(), 0, 1);
    const wk = Math.ceil((((t - y0) / 864e5) + 1) / 7);
    return t.getFullYear() + '-W' + String(wk).padStart(2, '0');
  }

  // 本周排菜记录：周记录 id 恒为「固定」多周并存，不能走 mergeSource（按 id 去重），
  // 改按 weekKey 匹配，镜像与模块本地取 ts 最新的一条
  function todayWeekPlan() {
    const wKey = isoWeekKey(new Date());
    const dow = String(new Date().getDay() || 7); // 家庭菜谱 '1'=周一 … '7'=周日
    let rec = null;
    [MIRROR_KEYS['recipe.week'], 'fr_week_v1'].forEach(key => {
      readJSON(key, []).forEach(w => {
        if (w && w.weekKey === wKey && w.week && (!rec || (w.ts || 0) >= (rec.ts || 0))) rec = w;
      });
    });
    return { dow: dow, week: rec ? rec.week : null };
  }

  function renderRecipe() {
    const body = $('recipe-body');
    if (!body) return;
    const plan = todayWeekPlan();
    const rmap = new Map(); // 菜谱 id → 菜谱（本地优先，镜像兜底）
    (readJSON(MIRROR_KEYS['recipe.recipes'], []) || []).forEach(r => { if (r && r.id) rmap.set(r.id, r); });
    (readJSON('fr_recipes_v1', []) || []).forEach(r => { if (r && r.id) rmap.set(r.id, r); });
    if (!rmap.size) {
      body.innerHTML = '<div class="cd-empty">还没有录入菜谱，去「家庭菜谱」添加</div>';
      return;
    }
    const meals = [['breakfast', '🌅 早'], ['lunch', '☀️ 午'], ['dinner', '🌙 晚']];
    body.innerHTML = meals.map(m => {
      const rid = plan.week && plan.week[plan.dow] ? plan.week[plan.dow][m[0]] : '';
      const r = rid ? rmap.get(rid) : null;
      return '<div class="rc-row' + (r ? ' has' : '') + '"' + (r ? ' data-rid="' + esc(r.id) + '"' : '') + '>' +
        '<span class="rc-meal">' + m[1] + '</span>' +
        '<span class="rc-name">' + (r ? esc((r.emoji ? r.emoji + ' ' : '') + r.name) : '<em>未排</em>') + '</span>' +
        (r ? '<span class="rc-go">›</span>' : '') + '</div>';
    }).join('');
    if (!body._rcBound) {
      body._rcBound = true;
      body.addEventListener('click', e => {
        const row = e.target.closest('.rc-row.has');
        if (!row) return;
        location.href = 'modules/family-recipe/index.html?recipe=' + encodeURIComponent(row.dataset.rid);
      });
    }
  }

  // ---------- 卡片折叠（黄历/倒计时；点标题或右侧箭头切换，状态持久化） ----------
  const CARD_FOLD_KEY = 'xj_card_fold'; // {"almanac":false,"countdown":false}

  function loadCardFold() {
    try {
      const o = JSON.parse(localStorage.getItem(CARD_FOLD_KEY) || '{}');
      return (o && typeof o === 'object') ? o : {};
    } catch (e) { return {}; }
  }

  function saveCardFold(state) {
    try { localStorage.setItem(CARD_FOLD_KEY, JSON.stringify(state)); } catch (e) { /* 忽略 */ }
  }

  // 初始化渲染时按存档应用折叠态（.folded 由 CSS 隐藏卡片主体、旋转箭头）
  function applyCardFold() {
    const st = loadCardFold();
    ['almanac', 'countdown', 'recipe'].forEach(k => {
      const sec = $(k + '-card');
      if (sec) sec.classList.toggle('folded', !!st[k]);
    });
  }

  function bindCardFold() {
    ['almanac', 'countdown', 'recipe'].forEach(k => {
      const sec = $(k + '-card');
      const title = sec && sec.querySelector('.card-title');
      if (!title || title._foldBound) return;
      title._foldBound = true;
      title.addEventListener('click', e => {
        if (e.target.closest('#cd-range')) return; // 卡内月份快捷 chips（含自定义输入行）不冒泡触发折叠
        const st = loadCardFold();
        st[k] = !st[k]; // 点整块标题（含右侧 .btn-fold，冒泡到此）都切换
        saveCardFold(st);
        sec.classList.toggle('folded', !!st[k]);
      });
    });
  }

  // ---------- 桌面小组件桥 ----------
  // payload 组装与推送统一在 js/widget-data.js（XJWD.build / XJWidget.push，200ms 防抖），
  // 主页与模块页共用同一份数据源与契约：{ dateBig, week, lunar, wx, pushTs, cds, quad,
  //   todos, today, dueToday, dueSoon, belDue, belQuick, roles, ver }。
  let lastWx = null;       // 最近一次天气结果（UI 展示用；同时写 xj_last_wx 缓存供小组件）

  // 角标 + 倒计时统一刷新（数据都在 localStorage，代价极低），末尾顺带推送小组件
  function refreshAll() { refreshBadges(); renderCountdown(); renderRecipe(); XJWidget.push(); }

  // ---------- 外观快捷切换（页头按钮：跟随系统 → 浅色 → 深色 循环，即时生效） ----------
  const THEME_META = {
    auto: { icon: '🌗', label: '跟随系统' },
    light: { icon: '☀️', label: '浅色' },
    dark: { icon: '🌙', label: '深色' }
  };

  function renderThemeBtn() {
    const m = THEME_META[XJ.getTheme()] || THEME_META.auto;
    const b = $('btn-theme');
    b.innerHTML = m.icon;
    b.setAttribute('aria-label', '外观：' + m.label);
  }

  function cycleTheme() {
    const cur = XJ.getTheme();
    const next = cur === 'auto' ? 'light' : cur === 'light' ? 'dark' : 'auto';
    XJ.setTheme(next); // theme.js 监听 xjthemechange 即时切换
    renderThemeBtn();
    toast('外观：' + THEME_META[next].label);
  }

  // ---------- 设置弹层（根入口 + 3 模块子弹窗：数据中心 dc / 版本更新 upd / 参数管理 param） ----------
  // 各子弹窗沿用原控件 id（inp-server/ota-*/sel-* 等），绑定与保存逻辑不变，仅入口分类。
  const SET_SHEETS = ['dc-sheet', 'upd-sheet', 'param-sheet', 'verlog-sheet'];

  function showSettingsRoot() {
    SET_SHEETS.forEach(id => $(id).classList.add('hidden'));
    $('settings-sheet').classList.remove('hidden');
  }

  function openSetSheet(id) {
    $('settings-sheet').classList.add('hidden');
    SET_SHEETS.forEach(s => { if (s !== id) $(s).classList.add('hidden'); });
    $(id).classList.remove('hidden');
  }

  function openSettings() {
    $('inp-server').value = XJ.getServer();
    fillCitySelect(XJ.getCity().name);
    $('sel-cdwindow').value = String(XJ.getCdWindow());
    if (cdRangeSync) cdRangeSync(); // 卡片 chips 选中态同步存量值
    $('test-result').textContent = '';
    $('bk-status').textContent = '';
    resetImportBtn();
    loadLocalVersion(); // 每次打开设置刷新当前版本（OTA 更新后重开即见新版）
    otaStateBoot();     // 每次打开刷新 OTA 状态（2026-12-31 修复：原实现仅页面加载读一次，
                        // 弹层开关期间服务端的检查结果/进行中任务/自检结果不回显）
    otaTokenInit();     // 远程授权码环境（NAS 网页=展示，APP/远端=回填输入框）
    $('roles-panel').classList.add('hidden'); // 角色面板恢复折叠
    $('btn-roles-open').textContent = '展开管理角色';
    roleEditId = null; disarmDel();
    renderRolesPanel();
    $('mask').classList.remove('hidden');
    showSettingsRoot();
  }

  function closeSettings() {
    $('mask').classList.add('hidden');
    $('settings-sheet').classList.add('hidden');
    SET_SHEETS.forEach(id => $(id).classList.add('hidden'));
  }

  function fillCitySelect(current) {
    const sel = $('sel-city');
    sel.innerHTML = '';
    XJ.CITIES.forEach(c => {
      const opt = document.createElement('option');
      opt.value = c.name;
      opt.textContent = c.name;
      if (c.name === current) opt.selected = true;
      sel.appendChild(opt);
    });
  }

  function saveSettings() {
    XJ.setServer($('inp-server').value);
    const name = $('sel-city').value;
    const city = XJ.CITIES.find(c => c.name === name) || XJ.CITIES[0];
    XJ.setCity(city);
    XJ.setCdWindow($('sel-cdwindow').value);
    if (cdRangeSync) cdRangeSync(); // 设置保存后同步卡片 chips 选中态
    closeSettings();
    toast('已保存');
    renderWeather(); // 城市可能变化，立即刷新天气
    renderCountdown(); // 显示范围可能变化，立即刷新倒计时
  }

  function testConnection() {
    // 2026-12-31 修复（复测 C1·严重）：直接用输入框值发起测试（显式传参），不再先 setServer——
    // 原实现测试前就把候选地址写进 localStorage，测试返回前的窗口内（最长数秒）15s 轮询 /
    // focus / 防抖推送会用「未验证的新地址」拉镜像数据甚至把本地脏分区推到错误服务器
    // （输错成别家 NAS 时家当账号密码字段会明文推出去）；只有「保存」才持久化
    if (!$('inp-server').value.trim()) {
      // 空值 = 本地模式（2027-01-01 需求①）：不发请求直接说明，避免对 '/' 发起无意义 fetch
      $('test-result').textContent = '本地模式：未填写地址，数据仅保存在本机';
      return;
    }
    $('test-result').textContent = '测试中…';
    XJSync.test($('inp-server').value).then(r => {
      $('test-result').textContent = r.ok ? '连接成功' : '失败：' + r.err;
    });
  }

  // ---------- 角色管理（设置弹层内嵌面板；全局成员角色，模块页只引用不管理） ----------
  // 数据在 js/roles.js（window.XJRoles，sys.roles 分区同步）；改名/停用/排序/删除
  // 即改即存，所有模块（备忘待办/家当归属）经 XJRoles 解析展示自动跟随。
  let roleEditId = null;         // 行内改名中的角色 id
  let roleEditColor = null;      // 编辑中的待存颜色（null = 不改颜色；保存时随 update 提交）
  let roleAddColor = null;       // 新增色选（null = 首选色）
  let delArm = { id: null, timer: null }; // 删除二击确认（3 秒未二击自动还原）

  // 角色被引用条数（家当 member + 待办 roleId，只读统计供删除提示；解析失败忽略）
  function roleRefCount(id) {
    let n = 0, arr;
    try {
      arr = JSON.parse(localStorage.getItem('bl_items_v1') || '[]');
      (Array.isArray(arr) ? arr : []).forEach(it => {
        if (it && !it.del && it.member === id && (it.key || '') !== 'medicine') n++;
      });
    } catch (e) { /* 家当数据不在本机：忽略 */ }
    try {
      arr = JSON.parse(localStorage.getItem('mt_lists_v1') || '[]');
      (Array.isArray(arr) ? arr : []).forEach(l =>
        ((l && l.items) || []).forEach(it => { if (it && it.roleId === id) n++; }));
    } catch (e) { /* 待办数据不在本机：忽略 */ }
    return n;
  }

  function disarmDel() {
    if (delArm.timer) clearTimeout(delArm.timer);
    delArm.id = null; delArm.timer = null;
  }

  function renderRoleColors() {
    const box = $('role-colors');
    if (!box) return;
    // 编辑角色时色板切换为「改色」上下文：选中态 = 该角色现色（未点过新色）或待存色
    const editing = roleEditId ? XJRoles.byId(roleEditId) : null;
    const sel = editing ? (roleEditColor || editing.color) : (roleAddColor || XJRoles.colors[0]);
    box.innerHTML = XJRoles.colors.map(c =>
      '<i data-c="' + c + '" class="' + (c === sel ? 'sel' : '') + '" style="background:' + c + '"></i>'
    ).join('');
    const tip = $('role-colors-tip');
    if (tip) {
      tip.textContent = editing
        ? '正在改「' + editing.name + '」的颜色：点下方色块，再按该行「保存」生效'
        : '新增角色颜色（点色块选择，添加时生效）';
    }
  }

  function renderRolesPanel() {
    const panel = $('roles-panel');
    const list = $('roles-list');
    if (!list || panel.classList.contains('hidden')) return;
    const roles = XJRoles.list(true);
    if (!roles.length) {
      list.innerHTML = '<div class="roles-tip">还没有角色，用下方表单添加第一个家庭成员。</div>';
      renderRoleColors();
      return;
    }
    list.innerHTML = roles.map(r => {
      if (roleEditId === r.id) {
        return '<div class="role-row" data-rid="' + r.id + '">' +
          '<input id="role-edit-inp" value="' + esc(r.name) + '" maxlength="20">' +
          '<button class="mini-btn wide" data-roleact="save" data-rid="' + r.id + '">保存</button>' +
          '<button class="mini-btn wide" data-roleact="cancel">取消</button></div>';
      }
      const refs = roleRefCount(r.id);
      return '<div class="role-row" data-rid="' + r.id + '">' +
        '<span class="role-dot" style="background:' + r.color + '"></span>' +
        '<span class="role-name" data-roleact="edit" data-rid="' + r.id + '" title="点击改名">' + esc(r.name) + '</span>' +
        (r.on ? '' : '<span class="role-off-tag">已停用</span>') +
        (refs ? '<span class="role-ref">' + refs + ' 条引用</span>' : '') +
        '<button class="mini-btn" data-roleact="up" data-rid="' + r.id + '">↑</button>' +
        '<button class="mini-btn" data-roleact="down" data-rid="' + r.id + '">↓</button>' +
        '<button class="mini-btn wide" data-roleact="on" data-rid="' + r.id + '">' + (r.on ? '停用' : '启用') + '</button>' +
        '<button class="mini-btn' + (delArm.id === r.id ? ' wide confirm-del' : '') + '" data-roleact="del" data-rid="' + r.id + '">' + (delArm.id === r.id ? '确认?' : '✕') + '</button>' +
        '</div>';
    }).join('');
    renderRoleColors();
  }

  function bindRoles() {
    $('btn-roles-open').addEventListener('click', () => {
      const p = $('roles-panel');
      p.classList.toggle('hidden');
      $('btn-roles-open').textContent = p.classList.contains('hidden') ? '展开管理角色' : '收起';
      roleEditId = null; roleEditColor = null; disarmDel();
      renderRolesPanel();
    });
    $('roles-list').addEventListener('click', e => {
      const btn = e.target.closest('[data-roleact]');
      if (!btn) return;
      const act = btn.dataset.roleact;
      const rid = btn.dataset.rid;
      if (act === 'edit') {
        roleEditId = rid; roleEditColor = null; disarmDel(); renderRolesPanel();
        const inp = $('role-edit-inp');
        if (inp) { inp.focus(); inp.select(); }
      } else if (act === 'cancel') {
        roleEditId = null; roleEditColor = null; renderRolesPanel();
      } else if (act === 'save') {
        const inp = $('role-edit-inp');
        const v = inp ? inp.value.trim() : '';
        if (!v) { toast('名称不能为空'); return; }
        const dup = XJRoles.byName(v);
        if (dup && dup.id !== rid) { toast('「' + v + '」已存在'); return; }
        // 颜色随保存提交（2026-12-29 修复：此前只提交名称，选色不生效）
        const patch = { name: v };
        const colorChanged = !!roleEditColor;
        if (colorChanged) patch.color = roleEditColor;
        XJRoles.update(rid, patch);
        roleEditId = null; roleEditColor = null;
        toast(colorChanged ? '已保存（名称/颜色全模块同步生效）' : '已保存，全模块同步生效');
      } else if (act === 'up') XJRoles.move(rid, -1);
      else if (act === 'down') XJRoles.move(rid, 1);
      else if (act === 'on') {
        const r = XJRoles.byId(rid);
        XJRoles.update(rid, { on: r ? !r.on : 1 });
      } else if (act === 'del') {
        if (delArm.id !== rid) { // 第一击：武装确认，3 秒后自动还原
          disarmDel();
          delArm.id = rid;
          delArm.timer = setTimeout(() => { disarmDel(); renderRolesPanel(); }, 3000);
          renderRolesPanel();
          return;
        }
        const n = roleRefCount(rid);
        XJRoles.remove(rid);
        disarmDel(); roleEditId = null; roleEditColor = null;
        toast(n ? '已删除，' + n + ' 条记录将显示原快照或「未定义」' : '已删除');
      }
    });
    $('role-colors').addEventListener('click', e => {
      const i = e.target.closest('i[data-c]');
      if (!i) return;
      // 编辑角色时点色板 = 选该角色的新颜色（保存行内生效）；否则作为新增角色的颜色
      if (roleEditId) roleEditColor = i.dataset.c;
      else roleAddColor = i.dataset.c;
      renderRoleColors();
    });
    $('btn-role-add').addEventListener('click', () => {
      const inp = $('inp-role-name');
      const name = inp.value.trim();
      if (!name) { toast('请输入角色名称'); return; }
      if (!XJRoles.add(name, roleAddColor)) { toast('该角色已存在'); return; }
      inp.value = '';
      roleAddColor = null; // 新增完复位色选，下次默认首选色
      renderRoleColors();
      toast('已添加，全模块同步生效');
    });
    XJRoles.addListener(renderRolesPanel); // 远端同步落地时刷新面板
  }

  // ---------- 软件更新（NAS 端热更新，走 server.py /api/ota/*） ----------
  // 流程：检查更新（对比本地 www/version.txt 与 GitHub Release，API 不通自动走镜像固定地址）
  //   → 更新（后台下载：断点续传+重试 → 校验 → 原子换 www）→ 轮询进度 → 刷新页面
  // 失败提示：server 返回 code（错误码）/failStage（失败阶段）/http/bytes，界面拼装可排查信息，
  //   提供「更新（重试）/查看日志/取消更新」操作；详细日志在 NAS <DATA_ROOT>/ota_update.log。
  let otaInfo = null;
  let otaTimer = null;

  function otaStatus(msg) { $('ota-status').textContent = msg; }

  // 当前版本常驻显示：NAS 网页直接读 www/version.txt（OTA 更新后重开设置即见新版本）；
  // 手机 APK 内无此文件 → 回退 /api/ota/state（轻量接口，响应自带 local，不触发 GitHub 检查）
  function loadLocalVersion() {
    const el = $('ota-version');
    if (!el) return;
    const show = v => { el.textContent = '当前版本 ' + (v || 'unknown'); };
    fetch('version.txt?t=' + Date.now())
      .then(r => r.ok ? r.text() : Promise.reject(new Error('no version.txt')))
      .then(t => show(t.trim()))
      .catch(() => fetch(apiBase() + '/api/ota/state').then(apiJson).then(j => show(j && j.local))
        .catch(() => show('unknown')));
  }

  function fmtBytes(n) {
    n = +n || 0;
    if (n >= 1073741824) return (n / 1073741824).toFixed(2) + 'GB';
    if (n >= 1048576) return (n / 1048576).toFixed(1) + 'MB';
    if (n >= 1024) return Math.round(n / 1024) + 'KB';
    return n + 'B';
  }

  // 错误码 → 中文短标签（req：分类异常提示，2026-12-31；原文案只显示「错误码 xxx」难定位）
  const OTA_CODE_TEXT = {
    dns: '域名解析失败（检查 DNS/外网或配置镜像）', timeout: '连接超时', reset: '连接被重置',
    refused: '连接被拒绝', ssl: 'SSL 证书错误', net: '网络连接失败',
    http_403: 'GitHub 限流/被拒', http_404: 'Release 不存在', http_429: 'GitHub 限流',
    no_info: '无更新信息（请先检查更新）', unsupported: '版本过低需整包升级',
    download_short: '下载中断', download_size: '包大小与清单不符', download_sha: '下载内容校验失败',
    download_range: '断点校验错位', verify_failed: 'SHA256 校验不匹配', bad_zip: '更新包损坏',
    bad_format: '更新包格式不符', disk_full: '磁盘空间不足', permission: '权限不足',
    extract_failed: '解压失败', swap_failed: '替换失败', need_token: '需要远程授权码',
    busy: '已有更新任务进行中'
  };
  function otaCodeText(code) {
    return OTA_CODE_TEXT[code] ? OTA_CODE_TEXT[code] + '（' + code + '）' : '错误码 ' + code;
  }

  // 服务端失败信息 → 可排查文案（错误码/阶段/HTTP/进度 + 日志指引）
  function otaFailText(j) {
    const bits = [];
    if (j && j.code) bits.push(otaCodeText(j.code));
    if (j && j.failStage) bits.push('阶段 ' + j.failStage);
    if (j && j.http) bits.push('HTTP ' + j.http);
    if (j && j.bytes && j.bytes.total) {
      const pct = Math.round((j.bytes.done || 0) * 100 / j.bytes.total);
      bits.push('进度 ' + pct + '%（' + fmtBytes(j.bytes.done) + '/' + fmtBytes(j.bytes.total) + '）');
    }
    let t = (j && (j.msg || j.err)) || '未知错误';
    if (bits.length) t += '［' + bits.join(' · ') + '］';
    return t + '。可点「更新」重试（下载支持断点续传）；详情见「查看日志」。';
  }

  function otaRunning(run) { $('btn-ota-cancel').hidden = !run; }

  // ---------- 远程更新（req：APP 远程触发飞牛更新，2026-12-31） ----------
  // 本页由 NAS 托管（同源）→ 显示/管理授权码；手机 APP（file://）或跨源页面 → 填授权码 +
  // 三档远程触发（检查/下载/安装）。APP 仅是触发入口：下载档停在 ready 待装，安装档走
  // NAS 本地与网页端完全相同的 apply 全链路（备份/闸门/校验/回滚均在 NAS 执行，无法绕过）。
  function isNasHosted() {
    const b = apiBase();
    if (!b) return true; // 显式同源（本机模式）
    try { return new URL(b, location.href).origin === location.origin; } catch (e) { return false; }
  }
  function otaToken() {
    try { return localStorage.getItem('xj_ota_token') || ''; } catch (e) { return ''; }
  }
  // OTA 写请求统一带授权码：同源时服务端不校验（多带无害）；APP/跨源必须带（body.token）
  function otaPost(url, body) {
    const payload = Object.assign({}, body || {});
    const tk = otaToken();
    if (tk) payload.token = tk;
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' }, // text/plain 免 CORS 预检
      body: JSON.stringify(payload)
    }).then(apiJson);
  }
  // 上次/下次检测时间（2026-12-31 新增：服务端 checkedAt/nextCheckAt 落 ota_state.json）
  function showCheckMeta(j) {
    const el = $('ota-checkmeta');
    if (!el) return;
    const f = ms => ms ? new Date(ms).toLocaleString() : '';
    let t = '上次检测：' + (f(j.checkedAt) || '—');
    if (j.nextCheckAt) t += '　·　下次自动检测：' + f(j.nextCheckAt);
    else if (j.cfg && j.cfg.autoCheck) t += '　·　下次自动检测：等待调度';
    el.textContent = t;
  }
  // 检查结果渲染（手动检查与远程检查共用一份文案逻辑）
  function renderCheckResult(j) {
    otaInfo = j;
    if (j.checkedAt) showCheckMeta({ checkedAt: j.checkedAt });
    const cur = '当前 ' + j.local + '，最新 ' + j.remote + (j.mirror ? '（镜像模式）' : '');
    if (j.update && j.force) {
      $('btn-ota-apply').disabled = true;
      otaStatus('当前版本 ' + j.local + ' 低于更新包最低要求 ' + (j.minVer || '') +
        '，不支持在线更新，请在飞牛应用中心整包升级。\n' + (j.notes || '').slice(0, 200));
    } else if (j.update) {
      $('btn-ota-apply').disabled = false;
      const meta = [];
      if (j.asset && j.asset.size) meta.push('大小 ' + fmtBytes(j.asset.size));
      if (j.publishedAt) meta.push('发布 ' + String(j.publishedAt).slice(0, 10));
      otaStatus('有新版本！' + cur + (meta.length ? '（' + meta.join(' · ') + '）' : '') +
        '\n' + (j.notes || '').slice(0, 200));
    } else {
      $('btn-ota-apply').disabled = true;
      otaStatus('已是最新。' + cur);
    }
  }
  function otaTokenInit() {
    const hosted = isNasHosted();
    const viewRow = $('ota-token-viewrow');
    const inRow = $('ota-token-inrow');
    const remRow = $('ota-remote-row');
    const conf = $('ota-confirm');
    if (viewRow) viewRow.hidden = !hosted;
    if (inRow) inRow.hidden = hosted;
    if (remRow) remRow.hidden = hosted;
    if (conf) conf.hidden = true;
    if (hosted) {
      fetch(apiBase() + '/api/ota/token').then(apiJson).then(j => {
        if (j && j.ok) $('ota-token-view').textContent = j.token;
      }).catch(() => { $('ota-token-view').textContent = '读取失败（NAS 未响应）'; });
    } else {
      const inp = $('ota-token-in');
      if (inp && !inp.value) inp.value = otaToken();
    }
  }
  function bindRemote() {
    const rc = $('btn-ota-rcheck');
    const rd = $('btn-ota-rdl');
    const ri = $('btn-ota-rinst');
    if (rc) rc.addEventListener('click', () => remoteSend('check', rc));
    if (rd) rd.addEventListener('click', () => remoteSend('download', rd));
    if (ri) ri.addEventListener('click', () => {
      // 远程安装二次确认（req：防误操作）：第一次点弹确认条，确认后才真正下发
      const bar = $('ota-confirm');
      if (bar) bar.hidden = false;
    });
    const cy = $('btn-ota-cy');
    if (cy) cy.addEventListener('click', () => {
      const bar = $('ota-confirm');
      if (bar) bar.hidden = true;
      remoteSend('install', $('btn-ota-rinst'));
    });
    const cn = $('btn-ota-cn');
    if (cn) cn.addEventListener('click', () => { const bar = $('ota-confirm'); if (bar) bar.hidden = true; });
    const cp = $('btn-ota-token-copy');
    if (cp) cp.addEventListener('click', tokenCopy);
    const rs = $('btn-ota-token-reset');
    if (rs) rs.addEventListener('click', tokenReset);
    const tin = $('ota-token-in');
    if (tin) tin.addEventListener('change', () => {
      try { localStorage.setItem('xj_ota_token', (tin.value || '').trim()); } catch (e) { /* 忽略 */ }
      toast('授权码已保存');
    });
  }
  function remoteGuard(btn) {
    if (!otaToken()) { otaStatus('请先在「远程授权码」里填入 NAS 设置页显示的授权码'); return null; }
    if (otaTimer) { otaStatus('更新任务进行中，请等待完成或先取消'); return null; }
    if (btn && btn.disabled) return null;
    if (btn) btn.disabled = true;
    return () => { if (btn) btn.disabled = false; };
  }
  function remoteDone(j, action, restore) {
    if (restore) restore();
    if (j && j.ok) {
      if (action === 'check') { renderCheckResult(j.result || {}); return; }
      // download / install：接上进度轮询（下载档终点 ready，安装档终点 done）
      otaRunning(true);
      clearInterval(otaTimer);
      otaTimer = setInterval(otaPoll, 1200);
      otaStatus(action === 'download' ? '飞牛端开始下载更新包…' : '飞牛端开始安装更新…');
    } else if (j && j.code === 'need_token') {
      otaStatus('授权码无效：请到飞牛端「软件更新」页核对授权码后重新填写');
    } else if (j && j.code === 'busy') {
      otaStatus('飞牛端正在更新中，请勿重复操作');
    } else {
      otaStatus('远程' + (action === 'check' ? '检查' : action === 'download' ? '下载' : '安装') +
        '失败：' + ((j && (j.msg || j.err)) || '无法连接飞牛端'));
    }
  }
  function remoteSend(action, btn) {
    const restore = remoteGuard(btn);
    if (!restore) return;
    otaStatus(action === 'check' ? '正在让飞牛端检查新版本…'
      : action === 'download' ? '正在让飞牛端下载更新包…' : '正在让飞牛端安装更新（服务将短暂重启）…');
    otaPost(apiBase() + '/api/ota/remote', { action: action })
      .then(j => remoteDone(j, action, restore))
      .catch(e => { restore(); otaStatus('无法连接飞牛端：' + e.message + '（检查 NAS 地址与网络）'); });
  }
  function tokenCopy() {
    const t = ($('ota-token-view').textContent || '').trim();
    if (!t) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(t).then(() => toast('授权码已复制'),
        () => toast('复制失败，请长按手动选择复制'));
    } else toast('该环境不支持一键复制，请长按手动选择复制');
  }
  function tokenReset() {
    otaPost(apiBase() + '/api/ota/token/reset').then(j => {
      if (j && j.ok) { toast('已重新生成'); otaTokenInit(); }
      else otaStatus('重置失败：' + ((j && j.err) || '需要同源访问或携带旧授权码'));
    }).catch(e => otaStatus('重置失败：' + e.message));
  }

  // ---------- 自动更新策略（2026-12-31）：服务端定时检查线程的策略回显与保存 ----------
  // 2026-12-31 修复：①间隔选项文案带单位（"1 小时"…"24 小时"），单位不再游离在 label 尾部；
  // ②保存回显加请求序号防乱序（连续快速修改多个 POST 并发返回时，旧响应不得覆盖新值）。
  // 服务端 ota_save_cfg 保存间隔/开关变化即唤醒定时线程（_OTA_AUTO_WAKE.set）——
  // 新间隔无需重启立即生效；调度循环重读 cfg 并立即检查一轮后按新间隔重新计时。
  let otaPolicySeq = 0; // 保存请求序号（防乱序回显）
  // 间隔文案：24h 整倍数显示「天」，其余「小时」（req：间隔支持小时/天，2026-12-31；
  // 值一律存小时数，服务端白名单 1-168，旧配置 1-24 天然兼容）
  function intervalLabel(h) { return h % 24 === 0 ? (h / 24) + ' 天' : h + ' 小时'; }
  function otaPolicyFill(cfg) {
    const sel = $('ota-interval');
    if (!sel || !cfg) return;
    if (!sel.options.length) {
      [[1, 0], [2, 0], [3, 0], [6, 0], [12, 0], [24, 1], [48, 1], [72, 1], [168, 1]].forEach(p => {
        const o = document.createElement('option');
        o.value = String(p[0]); o.textContent = intervalLabel(p[0]);
        sel.appendChild(o);
      });
    }
    $('ota-autock').checked = !!cfg.autoCheck;
    $('ota-autoinst').checked = cfg.autoInstall === 'install';
    const v = String(cfg.checkIntervalH || 6); // 值=小时数（服务端白名单 1-168）
    // 旧配置不在预设档位（如 5 小时）：动态补一项再回显，避免下拉显示空白
    if (!Array.prototype.some.call(sel.options, o => o.value === v)) {
      const o = document.createElement('option');
      o.value = v; o.textContent = intervalLabel(+v);
      sel.appendChild(o);
    }
    sel.value = v;
    $('ota-night').checked = !!cfg.nightOnly;
    $('ota-window').value = cfg.installWindow || '02:00-05:00';
  }

  function otaPolicySave() {
    const st = $('ota-policy-status');
    const seq = ++otaPolicySeq;
    const win = ($('ota-window').value || '').trim();
    // 前端窗口校验（2026-12-31 修复 B12）：服务端对非法窗口静默保留旧值，原实现无校验，
    // 用户填错时提示「已保存」但窗口值实际没变，夜间安装策略形同虚设
    const wm = win.match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/);
    if (!wm || +wm[1] > 23 || +wm[2] > 59 || +wm[3] > 23 || +wm[4] > 59) {
      if (st) st.textContent = '安装时间窗口格式应为 HH:MM-HH:MM（0-23 时 0-59 分），如 02:00-05:00，本次未保存';
      return;
    }
    const body = {
      autoCheck: $('ota-autock').checked ? 1 : 0,
      autoInstall: $('ota-autoinst').checked ? 'install' : 'off',
      checkIntervalH: +$('ota-interval').value || 6,
      nightOnly: $('ota-night').checked ? 1 : 0,
      installWindow: win
    };
    if (st) st.textContent = '保存中…';
    otaPost(apiBase() + '/api/ota/config', body).then(j => {
      if (seq !== otaPolicySeq) return; // 已有更新的保存请求，丢弃旧响应防回显错位
      if (j && j.ok) {
        otaPolicyFill(j.cfg);
        if (st) st.textContent = '已保存并立即生效：自动检查' + (j.cfg.autoCheck ? '开' : '关') +
          ' · 自动安装' + (j.cfg.autoInstall === 'install' ? '开' : '关') +
          ' · 间隔 ' + intervalLabel(j.cfg.checkIntervalH || 6) +
          (j.cfg.autoInstall === 'install' && j.cfg.nightOnly ? ' · 夜间 ' + j.cfg.installWindow : '');
      } else if (st && j && j.code === 'need_token') {
        st.textContent = '保存失败：' + ((j && j.err) || '需要远程授权码') + '（请在下方「远程授权码」填入后重试）';
      } else if (st) st.textContent = '保存失败：' + ((j && j.err) || '未知错误');
    }).catch(e => {
      if (seq !== otaPolicySeq) return;
      if (st) st.textContent = '保存失败：' + e.message;
    });
  }

  // 打开设置/页面加载时读 state：策略回显 + 新版本提示 + 上次更新自检 + 上次/下次检测时间。
  // APP 内同样可达 NAS 接口（apiBase 即 NAS 地址），无 NAS 时静默失败。
  function otaStateBoot() {
    fetch(apiBase() + '/api/ota/state').then(apiJson).then(j => {
      if (!j) return;
      if (j.cfg) otaPolicyFill(j.cfg);
      showCheckMeta(j);
      const av = j.available;
      if (av && av.version) {
        otaStatus('自动检查发现新版本 v' + av.version +
          (av.size ? '（' + fmtBytes(av.size) + '）' : '') +
          '，点「检查更新」查看说明后安装');
      }
      const el = $('ota-verify');
      if (el) {
        const vf = j.verify;
        if (vf && vf.ts) {
          const bad = (vf.items || []).filter(i => !i.ok);
          el.hidden = false;
          el.textContent = '上次更新自检（v' + (vf.from || '?') + '→v' + (vf.to || '?') + '）：' +
            (vf.ok ? '通过' : '异常：' + bad.map(i => i.name + ' ' + i.detail).join('；')) +
            '　' + new Date(vf.ts * 1000).toLocaleString();
        } else {
          el.hidden = true;
        }
      }
      // 有进行中的任务（自动更新/别的设备触发）：接上进度轮询
      const running = j.stage && ['done', 'fail', 'cancel', 'ready'].indexOf(j.stage) < 0;
      if (running && !otaTimer) {
        otaRunning(true);
        otaTimer = setInterval(otaPoll, 1200);
      }
    }).catch(() => { /* 无 NAS 接口时忽略 */ });
  }

  function otaCheck() {
    const bc = $('btn-ota-check');
    if (bc.disabled) return; // 防重入：检查期间连点会并发请求 GitHub 加速限流
    if (otaTimer) { otaStatus('更新任务进行中，请等待完成或先取消'); return; }
    bc.disabled = true;
    const done = () => { bc.disabled = false; };
    otaStatus('检查中…');
    fetch(apiBase() + '/api/ota/check').then(apiJson).then(j => {
      if (!j || !j.ok) {
        otaInfo = null;
        $('btn-ota-apply').disabled = true;
        otaStatus('检查失败：' + ((j && (j.msg || j.err)) || '网络不通') +
          (j && j.code ? '［' + otaCodeText(j.code) + '］' : '') +
          (j && j.stale ? '（已显示最近缓存）' : ''));
        done();
        return;
      }
      renderCheckResult(j);
      done();
    }).catch(e => { done(); otaStatus('检查失败：' + e.message); });
  }

  function otaApply() {
    otaInfo = otaInfo || { update: true }; // 失败重试时 cache 里的 ok=false，但服务端仍可续传下载
    $('btn-ota-apply').disabled = true;
    otaStatus('开始更新…');
    otaPost(apiBase() + '/api/ota/apply').then(j => {
      if (j && j.code === 'need_token') {
        // 非同源页面（APK/远程）触发本机更新需授权码（2026-12-31 鉴权闸门）
        $('btn-ota-apply').disabled = false;
        otaRunning(false);
        otaStatus('需要远程授权码：请在下方「远程授权码」填入 NAS 设置页显示的授权码后重试');
        return;
      }
      clearInterval(otaTimer);
      otaRunning(true);
      otaTimer = setInterval(otaPoll, 1200); // 轮询下载/校验/换目录进度
    }).catch(e => { otaRunning(false); $('btn-ota-apply').disabled = false; otaStatus('更新失败：' + e.message); });
  }

  function otaCancel() {
    otaPost(apiBase() + '/api/ota/cancel')
      .then(() => otaStatus('正在取消…'))
      .catch(() => { /* 下轮轮询会看到 cancel 状态 */ });
  }

  function otaLogView() {
    fetch(apiBase() + '/api/ota/log').then(apiJson).then(j => {
      const lines = (j && j.lines) || [];
      otaStatus(lines.length ? '更新日志（最近 ' + lines.length + ' 行，完整文件：' + (j.path || '') + '）\n' +
        lines.slice(-10).join('\n') : '暂无更新日志（' + ((j && j.path) || '') + '）');
    }).catch(e => otaStatus('读取日志失败：' + e.message));
  }

  // ---------- What's new 区间弹窗（2027-01-01 v2.6.0）----------
  // OTA 更新完成后（otaPoll done）sessionStorage 记录 {from,to}，整页刷新后在此弹出
  // 区间 (from → to] 的更新说明；数据源 www/version.json 的 whatsnewList（build-fpk
  // 从 fpk/whatsnew.txt 按版本段落解析）。区间为空/无清单数据则不弹。
  // 语义化版本解析：{core: 主版本段数组, pre: 预发布=-1/正式=0}（与 server ver_tuple 同规则）
  function verNums(v) {
    const s = String(v || '').trim().replace(/^[vV]/, '');
    const dash = s.indexOf('-');
    const core = (dash >= 0 ? s.slice(0, dash) : s);
    const out = [];
    core.split('.').forEach(p => { const m = p.match(/^\d+/); if (m) out.push(+m[0]); });
    if (!out.length) return null;
    return { core: out, pre: dash >= 0 ? -1 : 0 };
  }
  function verCmpJs(a, b) {
    const A = verNums(a), B = verNums(b);
    if (!A || !B) { const sa = String(a), sb = String(b); return sa === sb ? 0 : (sa < sb ? -1 : 1); }
    const n = Math.max(A.core.length, B.core.length);
    for (let i = 0; i < n; i++) {
      const x = A.core[i] || 0, y = B.core[i] || 0;
      if (x !== y) return x < y ? -1 : 1;
    }
    if (A.pre !== B.pre) return A.pre < B.pre ? -1 : 1;
    return 0;
  }
  // 版本号主键校验：合法版本号（2.7.0 / 2.7.0-rc1）才可作为记录标识；
  // 日期（2027-01-02）等非法值一律丢弃（v2.7.0 事故：whatsnewList[].v 被写成日期）
  function verIsVer(v) {
    return /^\d+(?:\.\d+)+(?:-[0-9A-Za-z.]+)?$/.test(String(v == null ? '' : v).trim());
  }
  // 升序返回 (from, to] 区间的 [{v,t}]；from 为空视为全新安装 → 只取 to 本版说明
  function whatsnewInterval(list, fromV, toV) {
    if (!Array.isArray(list) || !list.length) return [];
    const valid = list.filter(it => it && verIsVer(it.v));
    if (!fromV) return valid.filter(it => verCmpJs(it.v, toV) === 0).slice(0, 1);
    const picked = valid.filter(it =>
      verCmpJs(it.v, fromV) > 0 && verCmpJs(it.v, toV) <= 0);
    picked.sort((a, b) => verCmpJs(a.v, b.v));
    return picked;
  }
  function closeWhatsnew() {
    $('wn-mask').classList.add('hidden');
    $('wn-sheet').classList.add('hidden');
  }
  function showWhatsnewAfterUpdate() {
    let seg = null;
    try { seg = JSON.parse(sessionStorage.getItem('xj_whatsnew') || 'null'); } catch (e) { /* 忽略 */ }
    if (!seg) return;
    try { sessionStorage.removeItem('xj_whatsnew'); } catch (e) { /* 忽略 */ }
    if (!seg.to || (seg.from && verCmpJs(seg.from, seg.to) >= 0)) return; // 无有效区间不弹
    fetch('version.json?t=' + Date.now()).then(r => r.ok ? r.json() : Promise.reject(new Error('no manifest')))
      .then(manifest => {
        const items = whatsnewInterval(manifest && manifest.whatsnewList, seg.from || '', seg.to);
        if (!items.length) return;
        $('wn-title').textContent = '本次更新内容（v' + seg.from + ' → v' + seg.to + '）';
        // 版本号为主标识，发布日期（如有）作为附属信息紧随其后
        $('wn-body').textContent = items.map(it => 'v' + it.v + (it.d ? '（' + it.d + '）' : '') + '\n' + (it.t || '')).join('\n\n');
        $('wn-mask').classList.remove('hidden');
        $('wn-sheet').classList.remove('hidden');
      }).catch(() => { /* 拿不到更新清单则不弹 */ });
  }

  // ---------- 版本更新记录页（2027-01-02 v2.7.0）----------
  // 与 What's new 区间弹窗互补：弹窗按 (from→to] 过滤只展示本次升级跨度差异；
  // 记录页展示全部历史版本（版本号+发布日期+更新内容），点击任意版本展开详情，支持回溯，
  // 不受弹窗区间过滤影响。数据源：version.json 的 whatsnewList（build-fpk 从
  // fpk/whatsnew.txt 按版本段落解析，含发布日期 d——发版时 whatsnew.txt 顶部追加即自动进清单）。
  // 拉取链：localStorage 持久缓存（xj_verlog_v1，离线可看）→ 同源 version.json（NAS 网页）；
  // APK 内（AndroidBridge 存在）追加 NAS apiBase 的 version.json 远端合并（同版本远端优先），
  // file:// 域相对 fetch 受限，APK 离线时按上次缓存展示。
  const VERLOG_KEY = 'xj_verlog_v1';
  // 清洗清单：丢弃 v 非法的脏记录（如旧版误把日期写成 v 的缓存），同版本去重（一版本一条）
  function verlogClean(list) {
    const map = new Map();
    (Array.isArray(list) ? list : []).forEach(it => {
      if (!it) return;
      const v = String(it.v == null ? '' : it.v).trim().replace(/^[vV]/, '');
      if (!verIsVer(v)) return;
      map.set(v, { v: v, d: String(it.d || ''), t: String(it.t || '') });
    });
    return Array.from(map.values());
  }
  function verlogCache() {
    let obj = { list: [] };
    try { obj = JSON.parse(localStorage.getItem(VERLOG_KEY) || 'null') || { list: [] }; }
    catch (e) { obj = { list: [] }; }
    const raw = Array.isArray(obj.list) ? obj.list : [];
    const clean = verlogClean(raw);
    // 存量旧记录修正：缓存里有脏数据/重复时立即回写清洗后的清单
    if (clean.length !== raw.length) {
      try { localStorage.setItem(VERLOG_KEY, JSON.stringify({ list: clean, at: obj.at || Date.now() })); } catch (e) { /* 忽略 */ }
    }
    return { list: clean, at: obj.at || 0 };
  }
  // 合并：以版本号 v 为唯一主键并集（一版本一条记录），后写入覆盖先写入
  // （调用方按「缓存在前、远端在后」排序即远端优先），verCmpJs 降序排列（最新版本在最上）
  function verlogMerge(lists) {
    const map = new Map();
    lists.forEach(list => (list || []).forEach(it => {
      if (!it) return;
      const v = String(it.v == null ? '' : it.v).trim().replace(/^[vV]/, '');
      if (!verIsVer(v)) return;
      map.set(v, { v: v, d: String(it.d || ''), t: String(it.t || '') });
    }));
    return Array.from(map.values()).sort((a, b) => verCmpJs(b.v, a.v));
  }
  function verlogRender(list) {
    const box = $('verlog-list');
    if (!box) return;
    if (!list.length) {
      box.innerHTML = '<div class="verlog-empty">暂无版本记录（首次联网拉取到更新清单后可用，之后离线也能看）</div>';
      return;
    }
    const cur = String(XJ.VERSION || '').replace(/^[vV]/, '');
    box.innerHTML = list.map(it => {
      const isCur = verCmpJs(it.v, cur) === 0;
      return '<div class="verlog-item' + (isCur ? ' cur' : '') + '" data-v="' + esc(it.v) + '">' +
        '<div class="verlog-head"><b>v' + esc(it.v) + '</b>' +
        (it.d ? '<span class="verlog-date">' + esc(it.d) + '</span>' : '') +
        (isCur ? '<span class="verlog-badge">当前版本</span>' : '') +
        '<span class="verlog-arrow">›</span></div>' +
        '<pre class="verlog-body">' + esc(it.t || '（无更新说明）') + '</pre>' +
        '</div>';
    }).join('');
  }
  function verlogLoad() {
    const st = $('verlog-status');
    const cached = verlogCache();
    const cachedList = Array.isArray(cached.list) ? cached.list : [];
    verlogRender(cachedList.length ? verlogMerge([cachedList]) : []); // 先按缓存渲染（离线可看）
    const jobs = [fetch('version.json?t=' + Date.now()).then(r => r.ok ? r.json() : Promise.reject(new Error('no manifest')))];
    if (window.AndroidBridge) { // APK：追加 NAS 最新清单
      jobs.push(fetch(apiBase() + '/version.json?t=' + Date.now()).then(r => r.ok ? r.json() : Promise.reject(new Error('nas no manifest'))));
    }
    Promise.allSettled(jobs).then(rs => {
      const fetched = rs
        .filter(r => r.status === 'fulfilled' && r.value && Array.isArray(r.value.whatsnewList))
        .map(r => r.value.whatsnewList);
      if (fetched.length) {
        const merged = verlogMerge([cachedList].concat(fetched)); // 远端清单覆盖缓存同版本条目
        try { localStorage.setItem(VERLOG_KEY, JSON.stringify({ list: merged, at: Date.now() })); } catch (e) { /* 忽略 */ }
        verlogRender(merged);
        if (st) st.textContent = '共 ' + merged.length + ' 个版本，点版本号展开更新详情';
      } else if (st) {
        st.textContent = cachedList.length
          ? '离线展示上次拉取的清单（共 ' + cachedList.length + ' 个版本）'
          : '未能获取版本清单，请检查网络后重开本页';
      }
    });
  }

  function otaPoll() {
    fetch(apiBase() + '/api/ota/state').then(apiJson).then(j => {
      const stage = j.stage || '';
      const pct = j.pct || 0;
      const remotePage = !isNasHosted(); // APP/跨源页面：飞牛端换包无需刷新本页
      const stop = () => { clearInterval(otaTimer); otaTimer = null; otaRunning(false); };
      if (stage === 'done') {
        stop();
        if (remotePage) otaStatus('飞牛端更新完成（' + (j.version || '') + '），NAS 网页端刷新后生效');
        else {
          // 记录本次升级区间（from=更新前版本 → to=新版本），刷新后弹 What's new 区间内容
          try {
            sessionStorage.setItem('xj_whatsnew', JSON.stringify({
              from: (j.verify && j.verify.from) || '', to: j.version || ''
            }));
          } catch (e) { /* 忽略 */ }
          otaStatus('更新完成（' + (j.version || '') + '），正在刷新…');
          setTimeout(() => location.reload(true), 1200); // 换包完成，整页强刷拿新资源
        }
      } else if (stage === 'ready') {
        // 远程「下载」档终点：包已就绪，等安装指令（2026-12-31）
        stop();
        otaStatus((j.msg || '更新包已下载并校验通过') + '。点「更新」或远程「安装更新」开始安装');
        $('btn-ota-apply').disabled = false;
      } else if (stage === 'fail') {
        stop();
        otaStatus('更新失败：' + otaFailText(j));
        $('btn-ota-apply').disabled = false; // 「更新」即重试，服务端断点续传
      } else if (stage === 'cancel') {
        stop();
        otaStatus('已取消更新。' + (j.msg || ''));
        $('btn-ota-apply').disabled = false;
      } else if (stage) {
        const name = { download: '下载中', verify: '校验中', extract: '解压中', swap: '替换文件', server: '更新服务端', starting: '准备中' }[stage] || stage;
        let extra = '';
        if (j.bytes && j.bytes.total) extra = ' ' + fmtBytes(j.bytes.done) + '/' + fmtBytes(j.bytes.total) +
          (j.resume ? '·续传' : '') + (j.attempt > 1 ? '·第' + j.attempt + '次' : '');
        otaStatus(name + (pct ? ' ' + pct + '%' : '') + extra + '…');
      } else {
        // 空闲兜底（2026-12-31 修复 B11）：state 无 stage（任务被服务重启清掉）时
        // 原实现轮询永不终止、取消按钮常驻、更新按钮永久禁用
        stop();
        $('btn-ota-apply').disabled = false;
        otaStatus('当前没有进行中的更新任务');
      }
    }).catch(() => { /* 瞬时网络抖动忽略，下轮再查 */ });
  }

  function bindOta() {
    const bc = $('btn-ota-check');
    const ba = $('btn-ota-apply');
    if (!bc || !ba) return;
    bc.addEventListener('click', otaCheck);
    ba.addEventListener('click', otaApply);
    // 2026-12-31 修复 B13：取消/日志按钮补判空（原实现元素缺失时抛 TypeError 中断后续绑定）
    const bx = $('btn-ota-cancel');
    if (bx) bx.addEventListener('click', otaCancel);
    const bl = $('btn-ota-log');
    if (bl) bl.addEventListener('click', otaLogView);
    const bd = $('btn-apk-dl');
    if (bd) bd.addEventListener('click', function () { apkEnsure(apkDownload); });
    // 检测 App 更新（2027-01-02 v2.6.5）：APP 内走原生双链检测（优先 NAS 代理 GitHub 最新包，
    // 回退 NAS 内嵌链），结果由原生弹窗/toast 反馈；NAS 网页端无桥，提示用下方下载按钮。
    // ⚠️ v2.6.4 事故：此处变量名 bc 与上方 btn-ota-check 的 const bc 同作用域重复声明，
    // SyntaxError 使整个 home.js 解析失败、首页模块宫格全挂——改用独立名并以此为鉴
    const bcx = $('btn-apk-check');
    if (bcx) bcx.addEventListener('click', function () {
      const b = (XJ.getServer() || '').trim().replace(/\/+$/, '');
      if (window.AndroidBridge && AndroidBridge.appCheckUpdateManual) {
        apkStatus('正在检测 App 更新…');
        AndroidBridge.appCheckUpdateManual(b);
        setTimeout(function () { apkStatus(''); }, 4000); // 原生 toast 弹出后清掉本行提示
      } else {
        apkStatus('网页端无检测桥：请点「下载 APK」手动获取最新安装包，或在手机 APP 内检测更新');
      }
    });
    // 自动更新策略：任一控件变更即保存（离散控件无连续输入，无需防抖；窗口输入框 change 触发）。
    // 2026-12-31 修复 B13：绑定不再嵌在策略状态行存在性判断里（状态行缺失时策略保存整体失效）
    ['ota-autock', 'ota-autoinst', 'ota-interval', 'ota-night'].forEach(id => {
      const el = $(id);
      if (el) el.addEventListener('change', otaPolicySave);
    });
    const win = $('ota-window');
    if (win) win.addEventListener('change', otaPolicySave);
    // 版本更新记录页（v2.7.0）：入口在版本更新 sheet 顶部；返回键回版本更新页（.sheet-back
    // 会被 init 统一绑到设置根页，此处必须用独立 class 避免双绑定）；列表行点按手风琴展开
    const bvl = $('btn-verlog-open');
    if (bvl) bvl.addEventListener('click', () => { openSetSheet('verlog-sheet'); verlogLoad(); });
    const vbk = $('verlog-back');
    if (vbk) vbk.addEventListener('click', () => openSetSheet('upd-sheet'));
    const vls = $('verlog-list');
    if (vls) vls.addEventListener('click', e => {
      const head = e.target.closest('.verlog-head');
      if (head && head.parentElement) head.parentElement.classList.toggle('open');
    });
    // What's new 弹窗补「全部版本记录」直达（弹窗只看本次跨度，完整历史从这里进）
    const wall = $('wn-all');
    if (wall) wall.addEventListener('click', () => {
      closeWhatsnew();
      openSettings();
      openSetSheet('verlog-sheet');
      verlogLoad();
    });
    bindRemote();   // 远程更新区（NAS 网页=授权码展示；APP/跨源=输入框+三档触发按钮）
    otaStateBoot(); // 策略回显 + 新版本提示 + 自检结果 + 检测时间 + 任务接管
    otaTokenInit(); // 授权码环境初始化
    loadLocalVersion(); // 初始化即显示当前版本
  }

  // ---------- 手机 APK 手动下载（优先读 NAS www/version.json 包信息，异常时兜底 GitHub Release） ----------
  // 手机浏览器打开 NAS 页面 → 版本更新 → 下载 APK：不依赖 OTA 通道，GitHub 不通也能装安装包。
  // 兜底：publish-release.ps1 每版上传固定名资产 mini-family-latest.apk，
  // releases/latest/download/mini-family-latest.apk 恒指最新版，NAS 包缺失/接口异常时仍可直接取包。
  const APK_FALLBACK_URL = 'https://github.com/zhujiang95/mini-family/releases/latest/download/mini-family-latest.apk';
  let apkPkg = null;

  function apkStatus(msg) { const el = $('apk-status'); if (el) el.textContent = msg; }

  function apkEnsure(done) {
    if (apkPkg) { done(); return; }
    apkStatus('获取安装包信息…');
    fetch(apiBase() + '/version.json').then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return apiJson(r);
    }).then(function (j) {
      if (!j || !j.apkUrl) throw new Error('包信息缺失');
      apkPkg = j;
      apkStatus('内嵌 APK v' + (j.versionName || '?') + '。手机浏览器打开本页后点「下载 APK」，完成后在通知栏点开安装（需允许未知来源）');
      done();
    }).catch(function (e) {
      apkPkg = { apkUrl: APK_FALLBACK_URL, versionName: null, fb: true };
      apkStatus('NAS 未返回包信息（' + e.message + '），改从 GitHub Release 下载最新 APK');
      done();
    });
  }

  function apkDownload() {
    if (!apkPkg || !apkPkg.apkUrl) return;
    let url, name;
    if (apkPkg.fb) {
      url = apkPkg.apkUrl;
      name = 'mini-family-latest.apk';
    } else {
      url = apiBase() + '/' + String(apkPkg.apkUrl).replace(/^\/+/, '');
      name = String(apkPkg.apkUrl).split('/').pop() || '';
    }
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    apkStatus('已开始下载：' + url);
  }

  // ---------- 数据备份（设置弹层内，走 NAS 数据中心 API） ----------
  let pendingImport = null; // 已解析待确认的备份数据

  function apiBase() {
    // 留空 = 同源本机模式：页面由 server.py（局域网直连 / fnOS 反代 / FN Connect 域名）托管时，
    // 请求走当前访问域名，外网远程域名场景也能用（避免 HTTPS→HTTP 混合内容拦截）
    return (XJ.getServer() || '').replace(/\/+$/, '');
  }

  // 安全 JSON 解析：反代/网关不转发 /api/* 时会返回 HTML（登录页/404 页），
  // 直接 r.json() 只会抛 "Unexpected token '<'" 让人无从排查；这里给出 HTTP 状态、
  // 响应开头预览和直连建议，一眼定位是网关拦截还是服务异常。
  function apiJson(resp) {
    return resp.text().then(function (txt) {
      try {
        return JSON.parse(txt);
      } catch (e) {
        const head = txt.trim().slice(0, 60).replace(/\s+/g, ' ');
        throw new Error('HTTP ' + resp.status + ' 返回非 JSON' + (head ? '：「' + head + '」' : '') +
          '。若通过域名/反代访问，请改用 http://NAS_IP:8090 直连试试');
      }
    });
  }

  function exportBackup() {
    const base = apiBase();
    $('bk-status').textContent = '正在导出…';
    fetch(base + '/api/data').then(r => apiJson(r)).then(j => {
      const n = Object.keys((j && j.sections) || {}).length;
      if (!n) throw new Error('服务器没有数据');
      const blob = new Blob([JSON.stringify(j, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'mini-family-backup-' + new Date().toISOString().slice(0, 10) + '.json';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      $('bk-status').textContent = '已导出 ' + n + ' 个分区到下载文件';
    }).catch(e => { $('bk-status').textContent = '导出失败：' + e.message; });
  }

  function pickBackupFile() {
    if (pendingImport) { confirmImport(); return; } // 按钮第二击：执行导入
    $('inp-backup').value = '';
    $('inp-backup').click();
  }

  function onBackupFile(e) {
    const f = e.target.files[0];
    if (!f) return;
    const fr = new FileReader();
    fr.onload = () => {
      try {
        const j = JSON.parse(fr.result);
        const keys = Object.keys(j.sections || {});
        if (!keys.length) throw new Error('文件里没有 sections 数据');
        pendingImport = j;
        $('bk-status').textContent = '已读取 ' + keys.length + ' 个分区（' + keys.join('、') + '），点「确认导入」写入 NAS';
        const btn = $('btn-import');
        btn.textContent = '确认导入';
        btn.classList.add('primary');
      } catch (err) {
        pendingImport = null;
        $('bk-status').textContent = '解析失败：' + err.message;
      }
    };
    fr.readAsText(f);
  }

  function confirmImport() {
    const base = apiBase(); // 留空 = 同源本机模式（fetch 相对路径）
    $('bk-status').textContent = '导入中…';
    fetch(base + '/api/data', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' }, // text/plain 免 CORS 预检
      body: JSON.stringify(pendingImport)
    }).then(r => apiJson(r)).then(j => {
      if (j && j.ok) {
        $('bk-status').textContent = '导入成功，各端将在 15 秒内自动同步';
        toast('导入成功');
      } else {
        $('bk-status').textContent = '导入失败：' + ((j && j.err) || '未知错误');
      }
    }).catch(e => { $('bk-status').textContent = '导入失败：' + e.message; })
      .finally(resetImportBtn);
  }

  function resetImportBtn() {
    pendingImport = null;
    const btn = $('btn-import');
    btn.textContent = '导入备份';
    btn.classList.remove('primary');
  }

  // ---------- 自绘 overlay 滚动条（微信风格：4px 细条悬浮零占位，滚动显示、停 0.8s 淡出） ----------
  function initSbar(el) {
    if (!el || el._sbar) return;
    const bar = document.createElement('span');
    bar.className = 'xj-sbar';
    el.appendChild(bar);
    el._sbar = bar;
    let hideT = null;
    function paint() {
      const sc = el.scrollHeight, cl = el.clientHeight;
      if (sc <= cl + 1) { bar.classList.remove('show'); return; }
      const h = Math.max(28, Math.round(cl * cl / sc)); // 条高≈视口占比，最小 28px
      const y = el.scrollTop * (cl - h) / (sc - cl);
      bar.style.height = h + 'px';
      bar.style.top = (el.scrollTop + y) + 'px'; // absolute 随内容滚动，补 scrollTop 钉在视口位置
      bar.classList.add('show');
      clearTimeout(hideT);
      hideT = setTimeout(() => bar.classList.remove('show'), 800);
    }
    el.addEventListener('scroll', paint, { passive: true });
    window.addEventListener('resize', paint);
    if (typeof ResizeObserver === 'function') new ResizeObserver(paint).observe(el);
    paint();
  }

  // ---------- 初始化 ----------
  function init() {
    document.querySelectorAll('.ver-num').forEach(el => { el.textContent = XJ.VERSION; });
    // NAS 网页主页徽标以 www/version.txt 为准（版本统一真源；APK/file:// 读不到保留兜底值）
    fetch('version.txt?t=' + Date.now()).then(r => r.ok ? r.text() : Promise.reject(new Error('no file')))
      .then(t => {
        const v = (t || '').trim();
        if (!v) return;
        document.querySelectorAll('.ver-num').forEach(el => { el.textContent = v; });
      }).catch(() => { /* APK 内无此文件，保留 XJ.VERSION */ });
    renderDate();
    renderAlmanac();
    renderWeather();
    renderDock();
    initSbar($('cards')); // 自绘滚动条：主内容区 + 应用坞（原生条零占位隐藏）
    initSbar($('dock'));
    renderCountdown();
    applyCardFold();  // 按存档应用黄历/倒计时卡片折叠态
    bindCardFold();   // 点击标题/箭头切换折叠
    bindAlmanacTerms(); // 黄历词条点击弹解释
    initCdRange();      // 倒计时卡片范围下拉（与设置弹层同键同步）
    $('alm-mask').addEventListener('click', closeAlmSheet);
    $('alm-close').addEventListener('click', closeAlmSheet);
    $('wn-mask').addEventListener('click', closeWhatsnew); // What's new 区间弹层
    $('wn-close').addEventListener('click', closeWhatsnew);
    showWhatsnewAfterUpdate(); // OTA 刷新后弹「本次更新内容」
    XJSync.onChange = refreshAll;  // 镜像分区拉到远端更新 → 刷新角标/倒计时
    // 远端失联/恢复提示（2027-01-01 需求①）：sync.js 状态机广播，这里只做文案；
    // 失联期间分区数据不动，用户看到的是本地数据 + 明确提示，而不是空白列表
    window.addEventListener('xjsyncoffline', () => toast('远端服务不可用，当前使用本地数据'));
    window.addEventListener('xjsynconline', () => toast('数据中心已恢复连接'));
    XJSync.init();                 // 主页也轮询：未打开过模块的设备同样有数据
    $('btn-settings').addEventListener('click', openSettings);
    $('btn-theme').addEventListener('click', cycleTheme); // 页头外观按钮（深浅色快捷循环）
    renderThemeBtn();
    $('btn-cancel').addEventListener('click', closeSettings);
    $('btn-save').addEventListener('click', saveSettings);
    $('btn-test').addEventListener('click', testConnection);
    // 3 模块入口与子弹窗返回；数据中心子弹窗的保存/取消与根层同逻辑（全字段统一保存）
    $('btn-mod-dc').addEventListener('click', () => openSetSheet('dc-sheet'));
    $('btn-mod-upd').addEventListener('click', () => openSetSheet('upd-sheet'));
    $('btn-mod-param').addEventListener('click', () => openSetSheet('param-sheet'));
    document.querySelectorAll('.sheet-back').forEach(b => b.addEventListener('click', showSettingsRoot));
    $('btn-dc-save').addEventListener('click', saveSettings);
    $('btn-dc-cancel').addEventListener('click', closeSettings);
    $('btn-export').addEventListener('click', exportBackup);
    $('btn-import').addEventListener('click', pickBackupFile);
    $('inp-backup').addEventListener('change', onBackupFile);
    bindOta(); // NAS 端热更新按钮（检查/应用/进度轮询）
    bindRoles(); // 全局角色管理面板（设置弹层内嵌）
    $('mask').addEventListener('click', closeSettings);
    setInterval(renderDate, 60000); // 跨天时刷新日期/农历/黄历
    // 从模块页返回/切回前台时刷新角标与倒计时；其他标签页写入 localStorage 时也刷新
    window.addEventListener('storage', refreshAll);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshAll(); });
    window.addEventListener('focus', refreshAll);
    setInterval(refreshAll, 60000); // 跨天兜底
  }

  document.addEventListener('DOMContentLoaded', init);
})();
