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
        '<div class="col-list">' + esc(listText(yi)) + '</div></div>' +
        '<div class="almanac-col ji"><div class="col-tag">忌</div>' +
        '<div class="col-list">' + esc(listText(ji)) + '</div></div>';
    } catch (e) {
      body.innerHTML = '<div class="almanac-col"><div class="col-list">黄历数据不可用</div></div>';
    }
  }

  function listText(arr) { return arr.length ? arr.join(' ') : '—'; }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  // ---------- 天气（并入顶部日期区第二行，与农历同排；失败静默隐藏） ----------
  function renderWeather() {
    XJWeather.fetch(data => {
      const chip = $('date-wx');
      if (!chip) return;
      if (!data || !data.ok) { chip.classList.add('hidden'); return; }
      chip.classList.remove('hidden');
      chip.innerHTML =
        '<span class="wx-icon">' + (data.icon || '') + '</span>' +
        '<span>' + esc(data.text || '') + '</span>' +
        '<span class="wx-temp">' + esc(data.temp || '') + '</span>' +
        (data.city ? '<span class="wx-city"> · ' + esc(data.city) + '</span>' : '');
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

  function renderDock() {
    const dock = $('dock');
    dock.innerHTML = '';
    orderedModules().forEach(mod => {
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

  // 到期管家：未处理 且 已过期或 7 天内到期 → 计 1
  function expiryBadge() {
    const items = readJSON('ex_items_v1', []);
    if (!Array.isArray(items) || !items.length) return 0;
    const today = today0();
    let n = 0;
    items.forEach(it => {
      if (!it || it.done || !it.end) return;
      const left = Math.round((parseD(it.end) - today) / 864e5);
      if (left <= 7) n++;
    });
    return n;
  }

  // 备忘待办：全部清单中未完成条目数
  function memoBadge() {
    const lists = readJSON('mt_lists_v1', []);
    if (!Array.isArray(lists)) return 0;
    let n = 0;
    lists.forEach(l => {
      if (!l || !Array.isArray(l.items)) return;
      l.items.forEach(it => { if (it && !it.done) n++; });
    });
    return n;
  }

  function refreshBadges() {
    const map = { 'car-care': carCareBadge(), 'expiry-mgr': expiryBadge(), 'memo-todo': memoBadge() };
    Object.keys(map).forEach(id => {
      const el = $('badge-' + id);
      if (!el) return;
      if (map[id] > 0) { el.textContent = map[id] > 99 ? '99+' : map[id]; el.style.display = ''; }
      else el.style.display = 'none';
    });
  }

  // ---------- 倒计时（到期提醒/纪念日/节日/生日） ----------
  // 数据源：模块 localStorage（模块页打开过、可能含最新改动）+ 主页只读镜像分区
  // （XJSync 从服务器拉取，未打开过模块的设备也有数据），按 id 去重、本地优先。
  // 节日用 lunar.js（与时光日历同源）。只展示设置窗口内（默认近 3 个月，可在设置调整）。
  const MIRROR_KEYS = {
    'exp.items': 'xj_mirror_ex',
    'cal.anniversary': 'xj_mirror_anniv',
    'cal.birthday': 'xj_mirror_bd'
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

  const FEST_WHITELIST = new Set(['元旦', '情人节', '元宵节', '妇女节', '植树节', '愚人节',
    '清明', '清明节', '劳动节', '青年节', '母亲节', '儿童节', '父亲节', '端午节',
    '建党节', '七夕节', '建军节', '教师节', '中秋节', '国庆节', '重阳节', '感恩节',
    '平安夜', '圣诞节', '腊八节', '小年', '北方小年', '南方小年', '除夕', '春节']);

  // 下一次周年日期：阳历 MM-DD（今年/明年），农历 {m,d} 经 lunar.js 换算
  function nextAnniv(b, today) {
    const y = today.getFullYear();
    if (b.solar) {
      const p = b.solar.split('-').map(Number);
      let t = new Date(y, p[0] - 1, p[1]);
      if (t < today) t = new Date(y + 1, p[0] - 1, p[1]);
      return t;
    }
    if (b.lunar) {
      for (const ly of [y, y + 1]) {
        try {
          const s = Lunar.fromYmd(ly, b.lunar.m, b.lunar.d).getSolar();
          const t = new Date(s.getYear(), s.getMonth() - 1, s.getDay());
          if (t >= today) return t;
        } catch (e) { /* 该农历月无此日（如小月三十），跳过 */ }
      }
    }
    return null;
  }

  function collectCountdown() {
    const today = today0();
    const win = XJ.getCdWindow() > 0 ? XJ.getCdWindow() : 9999; // 显示窗口（天），0 = 全部
    const out = [];
    const push = (days, icon, label, sub) => {
      if (days === null || days === undefined || isNaN(days)) return;
      out.push({ days: days, icon: icon, label: label, sub: sub || '' });
    };

    // 1) 到期提醒 ← 到期管家未处理条目（含已过期，标红）
    mergeSource('ex_items_v1', MIRROR_KEYS['ex.items']).forEach(it => {
      if (!it || it.done || !it.end) return;
      const left = Math.round((parseD(it.end) - today) / 864e5);
      if (left > win) return;
      push(left, '⏳', it.name, it.cat || '');
    });

    // 2) 纪念日 ← 时光日历
    mergeSource('calendar-anniversary-v1', MIRROR_KEYS['cal.anniversary']).forEach(b => {
      if (!b || !b.name) return;
      const t = nextAnniv(b, today);
      if (!t) return;
      const daysA = Math.round((t - today) / 864e5);
      if (daysA > win) return;
      push(daysA, '❤️', b.name, '纪念日');
    });

    // 3) 生日 ← 时光日历
    mergeSource('calendar-birthday-v1', MIRROR_KEYS['cal.birthday']).forEach(b => {
      if (!b || !b.name) return;
      const t = nextAnniv(b, today);
      if (!t) return;
      const daysB = Math.round((t - today) / 864e5);
      if (daysB > win) return;
      push(daysB, '🎂', b.name, '生日');
    });

    // 4) 节日 ← lunar.js 常用节日白名单，窗口内逐日扫描（节日每年循环，上限一年）
    if (typeof Solar !== 'undefined') {
      for (let i = 0; i <= Math.min(win, 370); i++) {
        const d = new Date(today);
        d.setDate(d.getDate() + i);
        try {
          const solar = Solar.fromYmd(d.getFullYear(), d.getMonth() + 1, d.getDate());
          const lunar = solar.getLunar();
          const names = solar.getFestivals().concat(lunar.getFestivals());
          if (lunar.getJieQi() === '清明') names.push('清明');
          for (const nm of names) {
            if (FEST_WHITELIST.has(nm)) { push(i, '🎉', nm, '节日'); break; }
          }
        } catch (e) { /* 忽略单日计算异常 */ }
      }
    }

    out.sort((a, b) => a.days - b.days);
    return out; // 条数不设硬上限：窗口（设置里调）就是防拥挤的手段
  }

  function daysText(days) {
    if (days < 0) return '过' + (-days) + '天';
    if (days === 0) return '今天';
    if (days === 1) return '明天';
    return days + '天';
  }

  function renderCountdown() {
    const body = $('countdown-body');
    if (!body) return;
    const items = collectCountdown();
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

  // 角标 + 倒计时统一刷新（数据都在 localStorage，代价极低）
  function refreshAll() { refreshBadges(); renderCountdown(); }

  // ---------- 设置弹层 ----------
  function openSettings() {
    $('inp-server').value = XJ.getServer();
    fillCitySelect(XJ.getCity().name);
    $('sel-cdwindow').value = String(XJ.getCdWindow());
    $('test-result').textContent = '';
    $('bk-status').textContent = '';
    resetImportBtn();
    $('mask').classList.remove('hidden');
    $('settings-sheet').classList.remove('hidden');
  }

  function closeSettings() {
    $('mask').classList.add('hidden');
    $('settings-sheet').classList.add('hidden');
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
    closeSettings();
    toast('已保存');
    renderWeather(); // 城市可能变化，立即刷新天气
    renderCountdown(); // 显示范围可能变化，立即刷新倒计时
  }

  function testConnection() {
    // 先用输入框当前值测试（未保存也能测）
    const backup = XJ.getServer();
    XJ.setServer($('inp-server').value);
    $('test-result').textContent = '测试中…';
    XJSync.test().then(r => {
      $('test-result').textContent = r.ok ? '连接成功' : '失败：' + r.err;
      if (!r.ok) XJ.setServer(backup); // 测试失败还原旧值
    });
  }

  // ---------- 数据备份（设置弹层内，走 NAS 数据中心 API） ----------
  let pendingImport = null; // 已解析待确认的备份数据

  function apiBase() {
    const s = (XJ.getServer() || '').replace(/\/+$/, '');
    if (!s) { toast('请先填写 NAS 地址并保存'); return ''; }
    return s;
  }

  function exportBackup() {
    const base = apiBase();
    if (!base) return;
    $('bk-status').textContent = '正在导出…';
    fetch(base + '/api/data').then(r => r.json()).then(j => {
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
    const base = apiBase();
    if (!base) { resetImportBtn(); return; }
    $('bk-status').textContent = '导入中…';
    fetch(base + '/api/data', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' }, // text/plain 免 CORS 预检
      body: JSON.stringify(pendingImport)
    }).then(r => r.json()).then(j => {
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

  // ---------- 初始化 ----------
  function init() {
    document.querySelectorAll('.ver-num').forEach(el => { el.textContent = XJ.VERSION; });
    renderDate();
    renderAlmanac();
    renderWeather();
    renderDock();
    renderCountdown();
    XJSync.onChange = refreshAll;  // 镜像分区拉到远端更新 → 刷新角标/倒计时
    XJSync.init();                 // 主页也轮询：未打开过模块的设备同样有数据
    $('btn-settings').addEventListener('click', openSettings);
    $('btn-cancel').addEventListener('click', closeSettings);
    $('btn-save').addEventListener('click', saveSettings);
    $('btn-test').addEventListener('click', testConnection);
    $('btn-export').addEventListener('click', exportBackup);
    $('btn-import').addEventListener('click', pickBackupFile);
    $('inp-backup').addEventListener('change', onBackupFile);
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
