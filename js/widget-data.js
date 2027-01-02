// ===== 小家庭 · 桌面小组件数据桥（主页与模块页共用） =====
// 职责：从 localStorage（模块本地键 + 服务器只读镜像键）统一组装小组件 payload，
// 经 AndroidBridge.saveWidgetData 写入 files/widget_data.json 并立即刷新桌面实例。
// 单一数据源：所有字段与应用内 JSON 同源，不单独维护数据。
//
// 契约（files/widget_data.json）：
//   dateBig/week/lunar/wx      信息型小组件（日期/农历/天气，lunar 缺省时原生端隐藏该行）
//   pushTs                     本次推送时间戳（小组件展示「最后更新」）
//   cds:[{label,sub,days}]     倒计时（家当临期/旧到期/纪念日/生日/节日，窗口=倒计时档位）
//   quad:[{name,icon,color,on,n}x4] 四象限概览计数（含自定义象限名；color=标题色 hex、on=启用；
//                              按 quadTitles.sort 排序映射 2×2 位置，四象限小组件同序）
//   quadItems:{q0..q3:[{text,role}]≤6} 按象限分组的未完成待办（旧象限列表小组件，key=原始象限）
//   wQuad4:{q0..q3:[{id,text,done,time,ov,due,st,tmode}]≤50} 四象限 2×2 小组件（key=位置，同 quad 顺序；
//                              time=「每天 今天 09:49-10:00」文案，无时间=''；ov=1 已过期未完成 →
//                              时间行标红（2027-01-02 v2.6.4）；due/st/tmode=原始字段（2027-01-03 v2.6.6 起
//                              Java 端 XjtWidgetUtil.ovOf 每次重绘现算红字，旧快照也红得对，ov 保留兼容）；
//                              按 xj_widget_cfg.quad 过滤）
//   wQuad4N:{q0..q3:n}         四象限 2×2 小组件各位置过滤后总数（供格头计数）
//   todos:[{text,q,role}]≤6    待办速览（未完成，按当前角色偏好过滤）
//   today:[{text,src}]≤4       时光日历今日未完成事项（旧字段，兼容旧小组件）
//   dueToday:[{text,role,src}]≤8   今日待办 = 备忘待办 due=今天 + 日历今日事项
//   dueSoon:[{text,days,role}]≤8   即将到期待办（明天起 7 天内，due 升序）
//   belDue:[{id,text,icon,cat,days}]≤8  家当临期（含已过期，按剩余天数升序）
//   belQuick:[{id,key,name,icon,color,n}]≤8 家当快捷分类（quick=1 的分类 + 计数）
//   roles:[name..]             成员/角色列表（展示用）
//   wTodo:[{id,text,done,due,pri,q}]≤10  待办清单小组件（可交互：按 xj_widget_cfg.todo 过滤排序）
//   wQuadList:[{id,text,done,due,pri,q}]≤40 四象限列表小组件（旧，按 xj_widget_cfg.quad 过滤）
//   cfg:{todo:{role,showDone,count,sort,showDue,opacity},
//        quad:{role,showDone,count,q,sort,showTime,click,showLunar,opacity}} 组件配置（Android 端读 opacity 换背景档、click 定行点击）
//   ver                        应用版本
//
// 刷新策略：应用启动（主页加载后推送）/ 数据变更（模块页改动后 XJWidget.push()）/
//   系统定时（Android updatePeriodMillis 30 分钟）。Android 对小组件有刷新频率限制，
//   秒级定时不可行，以上三点组合已覆盖「打开即新、改完即新、兜底定时」。
(function () {
  'use strict';

  var MIRROR_KEYS = {
    'exp.items': 'xj_mirror_ex',
    'bel.items': 'xj_mirror_bel',
    'cal.anniversary': 'xj_mirror_anniv',
    'cal.birthday': 'xj_mirror_bd',
    'todo.lists': 'xj_mirror_mt'
  };
  var QUAD_NAMES = ['重要且紧急', '重要不紧急', '紧急不重要', '不紧急不重要'];
  var QUAD_ICONS = ['🔥', '⭐', '⚡', '🍂'];
  var BEL_KEY_NAMES = { cert: '证件', contract: '合同', invoice: '发票', ticket: '票据',
    policy: '保单', account: '账号密码', medicine: '药品', jewelry: '珠宝首饰', car: '车辆资料',
    house: '房产资料', pay: '银行卡/支付', other: '家当' };
  var FEST_WHITELIST = ['元旦', '情人节', '元宵节', '妇女节', '植树节', '愚人节',
    '清明', '清明节', '劳动节', '青年节', '母亲节', '儿童节', '父亲节', '端午节',
    '建党节', '七夕节', '建军节', '教师节', '中秋节', '国庆节', '重阳节', '感恩节',
    '平安夜', '圣诞节', '腊八节', '小年', '北方小年', '南方小年', '除夕', '春节'];

  function readJSON(key, fb) {
    try {
      var r = localStorage.getItem(key);
      return r ? JSON.parse(r) : fb;
    } catch (e) { return fb; }
  }

  // 镜像 + 模块本地合并：本地键先入（模块页改动最及时），镜像只补本地没有的 id。
  // 2026-12-31 修复：旧实现镜像先占位、同 id 本地被跳过 = 镜像（服务器旧快照）覆盖本地，
  //   导致小组件把未完成事项渲染成已完成（勾选/取消被旧镜像打回）。与 home.js 同名函数对齐。
  function mergeSource(localKey, mirrorKey) {
    var map = {};
    var out = [];
    function put(x) {
      if (!x || !x.id || map[x.id]) return;
      map[x.id] = 1; out.push(x);
    }
    (readJSON(localKey, []) || []).forEach(put);
    (readJSON(mirrorKey, []) || []).forEach(put);
    return out;
  }

  // done 严格归一（与 store.js normItem 同规则，2026-12-31）：仅 true/1/'1'/'true' 视为已完成；
  //   缺省/null/''/0/'0'/'false'/未知值一律未完成（镜像数据未经 store 归一，读取处兜底）
  function doneOf(v) {
    return v === true || v === 1 || v === '1' || v === 'true';
  }

  function pad2(x) { x = String(x); return x.length < 2 ? '0' + x : x; }
  function ymdStr(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function parseD(s) {
    var p = String(s || '').split('-');
    if (p.length !== 3) return null;
    var d = new Date(+p[0], +p[1] - 1, +p[2]);
    return isNaN(d.getTime()) ? null : d;
  }
  function stripD(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }

  // 「2月」档：看「下一个 2 月」——今年 2 月已过完（今天 > 2 月末）则滚到下一年，
  // 否则取今年（2 月进行中仍可回看本月已过的日子）
  function febDays(y) { return ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 29 : 28; }
  function febRange(year) {
    return { s: new Date(year, 1, 1, 0, 0, 0, 0), e: new Date(year, 1, febDays(year), 23, 59, 59, 999) };
  }
  function febTargetYear(now) {
    var y = now.getFullYear();
    return stripD(now) > febRange(y).e ? y + 1 : y;
  }
  function inFeb(d, year) {
    if (!d) return false;
    var r = febRange(year);
    return d >= r.s && d <= r.e;
  }

  // 农历行：主页有 lunar.js 时现算并写缓存；模块页无 lunar.js 时读当日缓存兜底
  function lunarLine(now) {
    var y = now.getFullYear(), m = now.getMonth() + 1, d = now.getDate();
    var stamp = y + '-' + pad2(m) + '-' + pad2(d);
    if (typeof Solar === 'undefined') {
      var cache = readJSON('xj_last_lunar', null);
      return (cache && cache.ymd === stamp) ? String(cache.line || '') : '';
    }
    try {
      var lunar = Solar.fromYmd(y, m, d).getLunar();
      var gz = lunar.getYearInGanZhi();
      var sx = lunar.getYearShengXiao();
      var mCn = lunar.getMonthInChinese();
      var monthTxt = (lunar.getMonth() < 0 ? '闰' : '') + (mCn.indexOf('月') >= 0 ? mCn : mCn + '月');
      var tail = lunar.getJieQi() ||
        (lunar.getFestivals().concat(Solar.fromYmd(y, m, d).getFestivals())[0] || '');
      var line = gz + '年(' + sx + ') ' + monthTxt + lunar.getDayInChinese() + (tail ? ' · ' + tail : '');
      try { localStorage.setItem('xj_last_lunar', JSON.stringify({ ymd: stamp, line: line })); } catch (e) { /* 忽略 */ }
      return line;
    } catch (e) { return ''; }
  }

  function wxCache() {
    var w = readJSON('xj_last_wx', null);
    return (w && w.text) ? { icon: w.icon || '', text: w.text, temp: w.temp || '', city: w.city || '' } : null;
  }

  // 下一次周年日期：阳历（兼容 'YYYY-MM-DD' 与 'MM-DD'，取末两段月日；v2.6.6），
  // 农历 {m,d} 经 lunar.js 换算（与主页 home.js 同算法）
  function nextAnniv(b, today) {
    var y = today.getFullYear();
    if (b.solar) {
      var pm = String(b.solar).split('-').map(Number);
      if (pm.length < 2) return null;
      var mo = pm[pm.length - 2], dy = pm[pm.length - 1];
      var t = new Date(y, (mo || 1) - 1, dy || 1);
      if (t < today) t = new Date(y + 1, (mo || 1) - 1, dy || 1);
      return t;
    }
    if (b.lunar && typeof Lunar !== 'undefined') {
      for (var ly = y; ly <= y + 1; ly++) {
        try {
          var s = Lunar.fromYmd(ly, b.lunar.m, b.lunar.d).getSolar();
          var t2 = new Date(s.getYear(), s.getMonth() - 1, s.getDay());
          if (t2 >= today) return t2;
        } catch (e) { /* 该农历月无此日，跳过 */ }
      }
    }
    return null;
  }

  function festOfDay(d) {
    try {
      var solar = Solar.fromYmd(d.getFullYear(), d.getMonth() + 1, d.getDate());
      var lunar = solar.getLunar();
      var names = solar.getFestivals().concat(lunar.getFestivals());
      if (lunar.getJieQi() === '清明') names.push('清明');
      for (var i = 0; i < names.length; i++) {
        if (FEST_WHITELIST.indexOf(names[i]) >= 0) return names[i];
      }
    } catch (e) { /* 忽略单日异常 */ }
    return null;
  }

  // 倒计时聚合（与主页渲染同一套逻辑与档位；'feb' 档 = 下一个 2 月区间，见 febTargetYear）
  function collectCountdown(now) {
    now = now || new Date();
    var today = stripD(now);
    var mode = (window.XJ && XJ.getCdWindow) ? XJ.getCdWindow() : 90;
    var feb = mode === 'feb';
    var febY = feb ? febTargetYear(now) : 0;
    var win = feb ? 9999 : (typeof mode === 'number' && mode > 0 ? mode : 9999);
    var out = [];
    function push(days, icon, label, sub) {
      if (days === null || days === undefined || isNaN(days)) return;
      out.push({ days: days, icon: icon, label: label, sub: sub || '' });
    }

    // 1) 家当管理临期（本地 + 镜像；同源去重）
    var belSeen = {};
    mergeSource('bl_items_v1', MIRROR_KEYS['bel.items']).forEach(function (it) {
      if (!it || it.del || it.done || !it.end) return;
      belSeen[it.id] = 1;
      var end = parseD(it.end);
      if (!end) return;
      if (feb && !inFeb(end, febY)) return;
      var left = Math.round((end - today) / 864e5);
      if (!feb && left > win) return;
      push(left, '🗄️', it.name, BEL_KEY_NAMES[it.key] || it.cat || '');
    });

    // 1.5) 旧到期管家条目（未迁移的旧设备数据兜底；同 id 已迁移的跳过防双份）
    mergeSource('ex_items_v1', MIRROR_KEYS['exp.items']).forEach(function (it) {
      if (!it || it.done || !it.end || belSeen[it.id]) return;
      var end = parseD(it.end);
      if (!end) return;
      if (feb && !inFeb(end, febY)) return;
      var left = Math.round((end - today) / 864e5);
      if (!feb && left > win) return;
      push(left, '⏳', it.name, it.cat || '');
    });

    // 2) 纪念日 / 生日 ← 时光日历
    function annivList(localKey, mirrorKey, icon, sub) {
      mergeSource(localKey, mirrorKey).forEach(function (b) {
        if (!b || !b.name) return;
        var t = nextAnniv(b, today);
        if (!t) return;
        if (feb && !inFeb(t, febY)) return;
        var days = Math.round((stripD(t) - today) / 864e5);
        if (!feb && days > win) return;
        // 纪念日带基准年（'YYYY-MM-DD'，v2.6.6）→ sub 追加已满周年（今天视角，未到月日不进位）
        var s2 = sub;
        if (sub === '纪念日' && b.solar) {
          var pp = String(b.solar).split('-').map(Number);
          if (pp.length === 3 && pp[0] > 1900) {
            var n = today.getFullYear() - pp[0];
            if (today < new Date(today.getFullYear(), pp[1] - 1, pp[2])) n--;
            // v2.7.0 分隔符统一「｜」（与时光日历格子/弹窗/列表一致）
            if (n > 0) s2 = sub + '｜' + n + '周年';
          }
        }
        push(days, icon, b.name, s2);
      });
    }
    annivList('calendar-anniversary-v1', MIRROR_KEYS['cal.anniversary'], '❤️', '纪念日');
    annivList('calendar-birthday-v1', MIRROR_KEYS['cal.birthday'], '🎂', '生日');

    // 3) 节日 ← lunar.js 白名单：普通档向后扫描窗口；2月档扫目标年（下一个 2 月）整月
    //（2 月进行中含已过日子，历史可看）
    if (typeof Solar !== 'undefined') {
      if (feb) {
        var r = febRange(febY);
        for (var d = new Date(r.s); d <= r.e; d.setDate(d.getDate() + 1)) {
          var nm = festOfDay(d);
          if (nm) push(Math.round((stripD(d) - today) / 864e5), '🎉', nm, '节日');
        }
      } else {
        for (var i = 0; i <= Math.min(win, 370); i++) {
          var dd = new Date(today);
          dd.setDate(dd.getDate() + i);
          var nm2 = festOfDay(dd);
          if (nm2) push(i, '🎉', nm2, '节日');
        }
      }
    }

    out.sort(function (a, b) { return a.days - b.days; });
    return out;
  }

  // ---------- 备忘待办（角色偏好过滤；due 截止日字段为可选增量） ----------
  function roleFilter(sec) {
    // memo-todo 侧存两种格式兼容：裸值（''/'__none__'/roleId）或 JSON {lists,quad}（清单页+象限页双偏好）
    // sec='quad' 时取象限页偏好（req9.3-⑥ 概览计数与应用内四象限页一致），默认取清单页偏好
    var key = (sec === 'quad') ? 'quad' : 'lists';
    var v = '';
    try { v = localStorage.getItem('mt_ui_role') || ''; } catch (e) { /* 忽略 */ }
    if (!v) return '';
    if (v.charAt(0) === '{') {
      try {
        var o = JSON.parse(v);
        return (o && typeof o[key] === 'string') ? o[key] : '';
      } catch (e) { return ''; }
    }
    return v;
  }
  function roleMatch(it, rf) {
    if (!rf) return true;
    var rid = String(it.roleId || '');
    return rf === '__none__' ? !rid : rid === rf;
  }
  function mtItems() {
    var out = [];
    mergeSource('mt_lists_v1', MIRROR_KEYS['todo.lists']).forEach(function (l) {
      if (!l || !Array.isArray(l.items)) return;
      l.items.forEach(function (it) {
        if (!it || !it.text) return;
        it.done = doneOf(it.done); // 镜像旧数据 done 可能是字符串/数字，读取处统一归一
        out.push(it);
      });
    });
    return out;
  }
  function roleNameOf(it) {
    if (!it.roleId && !it.roleName) return '';
    var roles = readJSON('xj_roles_v1', []) || []; // 2026-12-28 全局角色（原 mt_roles_v1）
    for (var i = 0; i < roles.length; i++) {
      if (roles[i] && roles[i].id === it.roleId) return roles[i].name;
    }
    return String(it.roleName || '');
  }

  // ---------- 时间行文案（与 memo-todo/js/store.js MT.fmtTimeLine 同源实现，改文案两处同步） ----------
  var REP_TXT = { daily: '每天', weekly: '每周', monthly: '每月', yearly: '每年' };
  var UNIT_TXT = { day: '天', week: '周', month: '月', year: '年' };
  var WEEK_TXT = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  function isTimeStr(s) { return /^([01]\d|2[0-3]):[0-5]\d$/.test(s); }
  function normRep(rep) {
    if (rep === 'daily' || rep === 'weekly' || rep === 'monthly' || rep === 'yearly') return rep;
    if (rep && typeof rep === 'object') {
      var unit = ['day', 'week', 'month', 'year'].indexOf(rep.unit) >= 0 ? rep.unit : '';
      if (!unit) return '';
      var out = { unit: unit, n: Math.min(30, Math.max(1, parseInt(rep.n, 10) || 1)) };
      if (unit === 'week' && Array.isArray(rep.wk)) {
        var wk = rep.wk.map(function (x) { return +x; })
          .filter(function (x) { return x >= 0 && x <= 6; })
          .filter(function (x, i, a) { return a.indexOf(x) === i; })
          .sort(function (a, b) { return a - b; });
        if (wk.length) out.wk = wk;
      }
      return out;
    }
    return '';
  }
  function repText(rep) {
    rep = normRep(rep);
    if (!rep) return '';
    if (typeof rep === 'string') return REP_TXT[rep];
    var s = '每' + (rep.n > 1 ? rep.n : '') + UNIT_TXT[rep.unit];
    if (Array.isArray(rep.wk) && rep.wk.length) {
      s += '(' + rep.wk.map(function (w) { return WEEK_TXT[w]; }).join('') + ')';
    }
    return s;
  }
  // 「每天 09:49-10:00」/「每周二 10:00」/「每月28日 10:30」/「每年12月28日 10:30」/
  //   「2027/01/25 周一 22:00」（无重复才显示具体日期）/「今天 全天」；无时间信息返回 ''
  // （与 memo-todo/js/store.js MT.fmtTimeLine 同源实现，改文案两处同步，2026-12-29 需求三）
  function fmtTimeLine(it, today) {
    it = it || {};
    var rep = normRep(it.rep);
    var tmode = it.tmode || '';
    var st = isTimeStr(it.st) ? it.st : '';
    var et = isTimeStr(it.et) ? it.et : '';
    var p = String(it.due || '').split('-');
    var due = p.length === 3 && /^\d{4}-\d{2}-\d{2}$/.test(it.due) ? it.due : '';
    if (!tmode && !rep && !due) return '';
    var parts = [];
    if (rep) parts.push(repAnchorText(rep, due));
    else if (due) {
      var wd = WEEK_TXT[new Date(due.replace(/-/g, '/')).getDay()];
      if (due === today) parts.push('今天');
      else if (due.slice(0, 4) === today.slice(0, 4)) {
        parts.push(+due.slice(5, 7) + '/' + +due.slice(8, 10) + ' ' + wd);
      } else parts.push(due.replace(/-/g, '/') + ' ' + wd); // 跨年带完整年份
    }
    if (tmode === 'allday') parts.push('全天');
    else if (tmode === 'range') parts.push(st && et ? st + '-' + et : (st || et)); // 缺一边不输出悬空连字符（2026-12-31 修复·复测 C4）
    else if (tmode === 'point' && st) parts.push(st);
    return parts.join(' ');
  }
  // 重复项本周期应到期日（v2.9.0，'YYYY-MM-DD'；无 rep 返回 due）：
  // 与 memo-todo store.cycDue / Java XjtWidgetUtil.ovOf 三端同口径（改判定三处同步）：
  //   每天/每 n 天=今天（n>1 推进到最近一个 ≤ 今天的发生日）；每周=本周该星期几（自定义 wk 多选取最近一个）；
  //   每月=本月 due 的日（月末钳制）；每年=本年 due 的月日（2/29 平年钳制 2/28）；
  //   自定义间隔 n>1（每 n 周/月/年）=推进到最近一个 ≤ 今天的发生日。
  function cycDue(it, today) {
    var rep = it && it.rep;
    var due = /^\d{4}-\d{2}-\d{2}$/.test((it && it.due) || '') ? it.due : '';
    if (!rep) return due;
    var unit = '', n = 1, wk = null;
    if (typeof rep === 'string') {
      unit = rep;
    } else if (rep && typeof rep === 'object') {
      unit = ['day', 'week', 'month', 'year'].indexOf(rep.unit) >= 0 ? rep.unit : '';
      n = Math.min(30, Math.max(1, parseInt(rep.n, 10) || 1));
      if (Array.isArray(rep.wk)) wk = rep.wk.map(Number).filter(function (x) { return x >= 0 && x <= 6; });
      if (wk && !wk.length) wk = null;
    }
    if (!unit) return due;
    // 字符串规则 daily/weekly/monthly/yearly → 统一成单位，后面只按单位分支
    if (unit === 'daily') unit = 'day';
    else if (unit === 'weekly') unit = 'week';
    else if (unit === 'monthly') unit = 'month';
    else if (unit === 'yearly') unit = 'year';
    var base = due || today;
    var bm = +base.slice(5, 7), bd = +base.slice(8, 10);
    var ty = +today.slice(0, 4), tm = +today.slice(5, 7);
    function dim(y, m) { return new Date(y, m, 0).getDate(); }
    function mk(y, m, d) { return y + '-' + pad2(m) + '-' + pad2(Math.min(d, dim(y, m))); }
    function wdOf(s) { return new Date(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)).getDay(); }
    function shiftDays(s, days) {
      var dt = new Date(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10) + days);
      return dt.getFullYear() + '-' + pad2(dt.getMonth() + 1) + '-' + pad2(dt.getDate());
    }
    // 单步推进（与 store.nextOccur 同规则：天/周按天推进，月/年按月末钳制）
    function step(s) {
      if (unit === 'day') return shiftDays(s, n);
      if (unit === 'week') return shiftDays(s, 7 * n);
      var months = unit === 'month' ? n : 12 * n;
      var total = (+s.slice(0, 4)) * 12 + (+s.slice(5, 7) - 1) + months;
      var ny = Math.floor(total / 12), nm = total % 12 + 1;
      return mk(ny, nm, +s.slice(8, 10));
    }
    function lastOcc() {
      var cur = base, next = '', guard = 0;
      while (guard++ < 800) {
        next = step(cur);
        if (!next || next > today) break;
        cur = next;
      }
      return cur;
    }
    if (unit === 'day') return n === 1 ? today : lastOcc();
    if (unit === 'week') {
      if (!wk && n > 1) return lastOcc();
      var wks = wk || [wdOf(base)];
      var mon = shiftDays(today, -((wdOf(today) + 6) % 7));
      var pick = '', first = '';
      for (var i = 0; i < 7; i++) {
        var d0 = shiftDays(mon, i);
        if (wks.indexOf(wdOf(d0)) < 0) continue;
        if (!first) first = d0;
        if (d0 <= today) pick = d0;
      }
      return pick || first || mon;
    }
    if (unit === 'month') return n === 1 ? mk(ty, tm, bd) : lastOcc();
    if (unit === 'year') return n === 1 ? mk(ty, bm, bd) : lastOcc();
    return due;
  }

  // 过期标记（v2.9.0 周期口径；v2.8.0 起三端统一）：与 memo-todo store.js MT.remindState、
  // Java XjtWidgetUtil.ovOf 三端同口径（改判定三处同步）——未完成 + 当前时间已超过提醒时间 = 过期：
  //   · 重复项先取「本周期应到期日」cycDue 再比较（每月 28 日的事项在 1~27 日不再整月标红）；
  //   · 固定 due：due<今天=已过期；due=今天且非全天/有时刻且当前已过点=已过期；due>今天=未过期；
  //   · 无 due 但有时间信息（tmode/st/rep，如「每天 09:00」重复项、旧数据仅时刻项）：以「今天」为锚点，
  //     非全天且有时刻且已过点=已过期；全天/无时刻当天不判过期；完全无时间信息不判过期；
  //   返回 1/0（widgetQuad4 写快照时转布尔 true/false，兼容旧 Java optBoolean 只认布尔/字符串的坑）
  function overdueOf(it, today, now) {
    if (!it || it.done) return 0;
    var due = /^\d{4}-\d{2}-\d{2}$/.test(it.due || '') ? it.due : '';
    var st = isTimeStr(it.st) ? it.st : '';
    var tmode = it.tmode || '';
    var hasRep = !!it.rep;
    if (due && due > today) return 0; // 首日未到（含重复项起始日未到）
    if (!due && !hasRep) {
      if (!tmode && !st) return 0; // 无任何时间信息
      if (tmode === 'allday' || !st) return 0; // 全天/无时刻：当天不判过期
      due = today; // 仅时间/旧数据：锚点今天
    }
    if (hasRep) {
      var cd = cycDue(it, today);
      if (cd) due = cd; else if (!due) due = today;
    }
    if (due > today) return 0;
    if (due < today) return 1;
    if (tmode === 'allday' || !st) return 0;
    return (pad2(now.getHours()) + ':' + pad2(now.getMinutes())) >= st ? 1 : 0;
  }

  // 重复规则+锚定日文案（同 store.js MT.repAnchorText）：每周二 / 每月28日 / 每年12月28日；
  //   自定义或无 due 退回 repText 裸文案
  function repAnchorText(rep, due) {
    var okDate = /^\d{4}-\d{2}-\d{2}$/.test(due || '');
    if (rep === 'weekly' && okDate) {
      return '每周' + WEEK_TXT[new Date(due.replace(/-/g, '/')).getDay()].slice(1);
    }
    if (rep === 'monthly' && okDate) return '每月' + parseInt(due.slice(8, 10), 10) + '日';
    if (rep === 'yearly' && okDate) {
      return '每年' + parseInt(due.slice(5, 7), 10) + '月' + parseInt(due.slice(8, 10), 10) + '日';
    }
    return repText(rep);
  }

  // ---------- 小组件自身配置（req9：待办/四象限组件可交互+个性化） ----------
  // 存 localStorage xj_widget_cfg（新键，旧版本无此键走默认值；memo-todo 组件内设置页读写）：
  //   todo：role('all'|'__none__'|roleId) showDone count(3..10) sort('due'|'default') showDue opacity(1..4)
  //   quad：同上 count=每象限条数(1..4)；另有 showTime(显示时间与重复行) click('detail'|'quad' 行点击)
  //         showLunar(新增时显示农历节日，应用内用) q(0..3 旧键保留不再使用)
  var WCFG_DEF = {
    todo: { role: 'all', showDone: false, count: 6, sort: 'due', showDue: true, opacity: 3 },
    quad: { role: 'all', showDone: false, count: 2, q: 0, sort: 'due', showTime: true, opacity: 3, click: 'detail', showLunar: true }
  };
  function widgetCfg() {
    var c = readJSON('xj_widget_cfg', null) || {};
    function fix(sec) {
      var d = WCFG_DEF[sec], o = {}, v;
      for (var k in d) {
        v = c[sec] ? c[sec][k] : undefined;
        o[k] = (v === undefined || v === null || v === '') ? d[k] : v;
      }
      o.count = sec === 'quad'
        ? Math.min(4, Math.max(1, parseInt(o.count, 10) || d.count)) // 每象限条数 1..4
        : Math.min(10, Math.max(3, parseInt(o.count, 10) || d.count));
      var opv = parseInt(o.opacity, 10);
      o.opacity = isNaN(opv) ? d.opacity : Math.min(4, Math.max(1, opv)); // 0/9 等非法值钳到档位
      if (sec === 'quad') {
        o.q = Math.min(3, Math.max(0, parseInt(o.q, 10) || 0));
        o.showTime = o.showTime !== false; // 布尔缺省视为 true
        o.click = o.click === 'quad' ? 'quad' : 'detail';
        o.showLunar = o.showLunar !== false;
      }
      o.showDone = !!o.showDone;
      o.showDue = !!o.showDue;
      return o;
    }
    return { todo: fix('todo'), quad: fix('quad') };
  }
  function cfgRoleMatch(it, role) {
    if (!role || role === 'all') return true;
    var rid = String(it.roleId || '');
    return role === '__none__' ? !rid : rid === role;
  }
  // 排序键（与 memo-todo store.js timeKey 同口径，2026-12-29 需求二：设置时间的靠前）：
  //   有 due → due+st 时间戳；无 due 有重复 → 下一次执行日+st；无 due 仅时间/全天 → 今天兜底；
  //   同日无具体时间视为当天最后（23:59）；完全无时间 = Infinity（沉底）
  function dueSortVal(it) {
    var day = /^\d{4}-\d{2}-\d{2}$/.test(it.due || '') ? it.due : '';
    if (!day && it.rep) day = nextOccurStr(it.rep, ymdStr(new Date()));
    if (!day && (it.tmode || isTimeStr(it.st))) day = ymdStr(new Date());
    if (!day) return Infinity;
    var t = isTimeStr(it.st) ? it.st : '23:59'; // 同日无具体时间视为当天最后（有时间的在前）
    var d = parseD(day);
    if (!d) return Infinity;
    d.setHours(+t.slice(0, 2), +t.slice(3, 5));
    return d.getTime();
  }
  // 重复规则的下一次执行日（store.js nextOccur 同口径精简版：月末/闰年钳制；算不出返回 ''）
  function nextOccurStr(rep, base) {
    rep = normRep(rep);
    if (!rep) return '';
    var p = base.split('-');
    var y = +p[0], m = +p[1], d = +p[2];
    var unit = rep.unit || rep, n = (rep.unit ? rep.n : 1) || 1;
    function addDays(s, days) {
      var pp = s.split('-');
      var dt = new Date(+pp[0], +pp[1] - 1, +pp[2] + days);
      return ymdStr(dt);
    }
    if (rep === 'daily' || unit === 'day') return addDays(base, n);
    if (rep === 'weekly' || unit === 'week') {
      if (rep === 'weekly' || !Array.isArray(rep.wk)) return addDays(base, 7 * n);
      for (var i = 1; i <= 7; i++) {
        var nd = addDays(base, i);
        var p2 = nd.split('-');
        if (rep.wk.indexOf(new Date(+p2[0], +p2[1] - 1, +p2[2]).getDay()) >= 0) return nd;
      }
      return '';
    }
    // 月份推进 + 月末钳制（按年 = 12*n 个月）
    var months = (rep === 'monthly' || unit === 'month') ? n : (rep === 'yearly' || unit === 'year') ? 12 * n : 0;
    if (!months) return '';
    var total = y * 12 + (m - 1) + months;
    var ny = Math.floor(total / 12), nm = total % 12 + 1;
    var dim = new Date(ny, nm, 0).getDate();
    return ny + '-' + pad2(nm) + '-' + pad2(Math.min(d, dim));
  }
  // 象限元数据（quadTitles：name/color/sort/on；缺省回内置值，与 store.normQuad 同口径）
  function quadMeta() {
    var cfgs = readJSON('mt_quad_v1', {}) || {};
    var out = {};
    for (var i = 0; i < 4; i++) {
      var v = cfgs['q' + i] || {};
      out['q' + i] = {
        name: String(v.name || '').trim().slice(0, 8),
        color: /^#[0-9a-fA-F]{6}$/.test(v.color) ? v.color : '',
        sort: [0, 1, 2, 3].indexOf(v.sort) >= 0 ? v.sort : i,
        on: v.on === 0 ? 0 : 1
      };
    }
    return out;
  }
  // 象限渲染顺序：按 sort 升序（同序按 q），quad[]/wQuad4 共用
  function quadOrder(meta) {
    return [0, 1, 2, 3].sort(function (a, b) {
      return (meta['q' + a].sort - meta['q' + b].sort) || (a - b);
    });
  }
  function wRowOf(it) {
    return { id: it.id, text: it.text, done: !!it.done, due: it.due || '',
             pri: parseInt(it.pri, 10) || 0, q: Math.min(3, Math.max(0, parseInt(it.q, 10) || 0)) };
  }
  // 待办清单小组件数据（req9.2）：带 id/done 供组件内勾选，按配置过滤/排序/截断
  function widgetTodoList(cfg) {
    var rows = mtItems().filter(function (it) {
      return it && it.text && cfgRoleMatch(it, cfg.role) && (cfg.showDone || !it.done);
    });
    if (cfg.sort === 'due') {
      rows.sort(function (a, b) {
        if (!!a.done !== !!b.done) return a.done ? 1 : -1; // 已完成沉底
        return dueSortVal(a) - dueSortVal(b);
      });
    }
    return rows.slice(0, cfg.count).map(wRowOf);
  }
  // 四象限列表小组件数据（req9.3）：Provider 按 q 过滤出本象限条目
  function widgetQuadList(cfg) {
    var rows = mtItems().filter(function (it) {
      return it && it.text && cfgRoleMatch(it, cfg.role) && (cfg.showDone || !it.done);
    });
    // 与应用内四象限页口径一致（req9.3-⑥）：已完成沉底；default=最新添加（ts 倒序），due=截止日升序
    rows.sort(function (a, b) {
      if (!!a.done !== !!b.done) return a.done ? 1 : -1;
      if (cfg.sort === 'due') return dueSortVal(a) - dueSortVal(b);
      return (parseInt(b.ts, 10) || 0) - (parseInt(a.ts, 10) || 0);
    });
    return rows.slice(0, 40).map(wRowOf);
  }
  // 四象限 2×2 小组件数据（2026-12-28）：key=位置（同 quad[] 顺序，非原始象限号），
  // 每位置按 cfg.quad 过滤排序输出全量条目（2.1.25 起 ≤50 条，组件内 ListView 滑动展示），
  // time 文案 JS 生成（Java 直显，无时间=''隐藏行）
  function widgetQuad4(cfg, now) {
    var order = quadOrder(quadMeta());
    var today = ymdStr(now || new Date());
    var all = mtItems().filter(function (it) {
      return it && it.text && cfgRoleMatch(it, cfg.role) && (cfg.showDone || !it.done);
    });
    var out = {}, ns = {};
    order.forEach(function (q, pos) {
      var rows = all.filter(function (it) {
        return Math.min(3, Math.max(0, parseInt(it.q, 10) || 0)) === q;
      });
      rows.sort(function (a, b) {
        if (!!a.done !== !!b.done) return a.done ? 1 : -1;
        if (cfg.sort === 'due') return dueSortVal(a) - dueSortVal(b);
        return (parseInt(b.ts, 10) || 0) - (parseInt(a.ts, 10) || 0);
      });
      ns['q' + pos] = rows.length;
      out['q' + pos] = rows.slice(0, 50).map(function (it) {
        return {
          id: String(it.id || ''), text: it.text, done: !!it.done,
          time: cfg.showTime === false ? '' : fmtTimeLine(it, today),
          ov: overdueOf(it, today, now || new Date()) > 0, // 过期标记（布尔，旧版 Java optBoolean 直读也认）
          // 原始时间字段（v2.6.6）：Java 端每次重绘现算 ov（XjtWidgetUtil.ovOf 与 overdueOf 同口径），
          // 时间推移后旧快照也能红对——⟳ 刷新/系统 update 时 APP 不在场无需重推快照
          due: /^\d{4}-\d{2}-\d{2}$/.test(it.due || '') ? it.due : '',
          st: isTimeStr(it.st) ? it.st : '',
          tmode: it.tmode || '',
          // v2.9.0：重复项「本周期应到期日」（'' = 无重复规则/无法计算），Java ovOf 优先取它，
          // 使小组件与页面对「每月/每周/每年循环」的过期判定完全一致（旧快照无该字段走旧逻辑）
          ovDue: cycDue(it, today) || '',
          rep: typeof it.rep === 'string' ? it.rep : ''
        };
      });
    });
    return { items: out, totals: ns };
  }

  function widgetMemo(now) {
    var meta = quadMeta();
    var order = quadOrder(meta);
    // quad[] 按渲染顺序输出（与四象限小组件 2×2 位置一致）；color/on 供组件着色与停用态
    var quad = order.map(function (q) {
      var m = meta['q' + q];
      return { name: m.name || QUAD_NAMES[q], icon: QUAD_ICONS[q], color: m.color, on: m.on, n: 0 };
    });
    var posOf = {};
    order.forEach(function (q, p) { posOf[q] = p; });
    var rf = roleFilter();
    var rfQuad = roleFilter('quad'); // 象限计数/预览按象限页偏好（req9.3-⑥ 与应用内一致）
    var today = stripD(now || new Date());
    var todos = [], dueToday = [], dueSoon = [];
    var quadItems = { q0: [], q1: [], q2: [], q3: [] };
    mtItems().forEach(function (it) {
      if (it.done) return;
      var q = Math.min(3, Math.max(0, parseInt(it.q, 10) || 0));
      if (roleMatch(it, rfQuad)) {
        quad[posOf[q]].n++;
        if (quadItems['q' + q].length < 6) quadItems['q' + q].push({ text: it.text, role: roleNameOf(it) });
      }
      if (!roleMatch(it, rf)) return;
      if (todos.length < 6) todos.push({ text: it.text, q: q, role: roleNameOf(it) });
      var due = parseD(it.due);
      if (due) {
        var diff = Math.round((stripD(due) - today) / 864e5);
        if (diff === 0 && dueToday.length < 8) dueToday.push({ text: it.text, role: roleNameOf(it), src: 'mt' });
        if (diff > 0 && diff <= 7) dueSoon.push({ text: it.text, days: diff, role: roleNameOf(it) });
      }
    });
    dueSoon.sort(function (a, b) { return a.days - b.days; });
    dueSoon = dueSoon.slice(0, 8);
    return { quad: quad, quadItems: quadItems, todos: todos, dueToday: dueToday, dueSoon: dueSoon };
  }

  // 时光日历今日未完成事项（含家当到期📌/食材临期🥬/复查🩺等桥接事项）
  function calToday(now) {
    var out = [];
    var notes = readJSON('calendar-notes-v1', {}) || {};
    var list = notes[ymdStr(now)];
    (Array.isArray(list) ? list : []).forEach(function (e) {
      if (!e || e.done || !e.text) return;
      if (out.length < 8) out.push({ text: e.text, src: 'cal' });
    });
    return out;
  }

  // ---------- 家当管理（临期 + 快捷分类） ----------
  function belData(now) {
    var today = stripD(now || new Date());
    /* v2.6.1：过滤已删除分类墓碑（belonging-mgr v1.7.0 分类逻辑删除后 bl_cats_v1
     * 会带 del:1 记录，不过滤会在桌面组件快捷分类里出现已删分类） */
    var cats = (readJSON('bl_cats_v1', []) || []).filter(function (c) { return c && !c.del; });
    var items = mergeSource('bl_items_v1', MIRROR_KEYS['bel.items']);
    var due = [];
    items.forEach(function (it) {
      if (!it || it.del || it.done || !it.end) return;
      var end = parseD(it.end);
      if (!end) return;
      var left = Math.round((end - today) / 864e5);
      // 提前提醒线（与角标同口径，2026-12-31 修复·复测 C2）：remindDays=0 表示不提前提醒，
      // 仅到期当天/已过期展示；旧数据未设置该字段沿用缺省 7 天
      if (it.remindDays > 0) { if (left > it.remindDays) return; }
      else if (it.remindDays === 0) { if (left > 0) return; }
      else if (left > 7) return;
      var icon = '📦', catName = BEL_KEY_NAMES[it.key] || '';
      for (var i = 0; i < cats.length; i++) {
        if (cats[i] && cats[i].id === it.catId) { icon = cats[i].icon || icon; catName = cats[i].name || catName; break; }
      }
      due.push({ id: it.id, text: it.name, icon: icon, cat: catName, days: left });
    });
    due.sort(function (a, b) { return a.days - b.days; });
    due = due.slice(0, 8);

    var quick = [];
    var active = cats.filter(function (c) { return c && c.on && c.quick; })
      .sort(function (a, b) { return (a.sort || 99) - (b.sort || 99); });
    active.forEach(function (c) {
      var n = 0;
      items.forEach(function (it) { if (it && !it.del && it.catId === c.id) n++; });
      quick.push({ id: c.id, key: c.key, name: c.name, icon: c.icon || '📦', color: c.color || '#8A94A6', n: n });
    });
    return { due: due, quick: quick.slice(0, 8) };
  }

  // ---------- payload 组装 ----------
  function buildPayload(now) {
    now = now || new Date();
    var memo = widgetMemo(now);
    var cal = calToday(stripD(now));
    var bel = belData(now);
    var wcfg = widgetCfg();
    var quad4 = widgetQuad4(wcfg.quad, now);
    var roles = (readJSON('xj_roles_v1', []) || []) // 2026-12-28 全局角色（原 mt_roles_v1）
      .filter(function (r) { return r && r.name && !r.del; })
      .map(function (r) { return r.name; });
    return {
      dateBig: (now.getMonth() + 1) + '月' + now.getDate() + '日',
      week: ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][now.getDay()],
      lunar: lunarLine(now),
      wx: wxCache(),
      pushTs: Date.now(),
      cds: collectCountdown(now).slice(0, 5).map(function (it) {
        return { label: it.label, sub: it.sub, days: it.days };
      }),
      quad: memo.quad,
      quadItems: memo.quadItems,
      wQuad4: quad4.items,
      wQuad4N: quad4.totals,
      todos: memo.todos,
      today: cal.slice(0, 4),
      dueToday: memo.dueToday.concat(cal).slice(0, 8),
      dueSoon: memo.dueSoon,
      belDue: bel.due,
      belQuick: bel.quick,
      wTodo: widgetTodoList(wcfg.todo),
      wQuadList: widgetQuadList(wcfg.quad),
      cfg: wcfg,
      roles: roles.slice(0, 12),
      ver: (window.XJ && XJ.VERSION) || ''
    };
  }

  // ---------- 推送（200ms 防抖合并同帧多次变更） ----------
  var timer = null;
  function push() {
    if (timer) return;
    timer = setTimeout(function () {
      timer = null;
      pushNow();
    }, 200);
  }
  // 立即重建快照（不走防抖）：桌面快捷新增弹窗 quad-add.html 保存后随即 closePopup 销毁
  // WebView，防抖定时器随之失效会导致快照漏更（组件看不到新条目）；弹窗保存必须走此入口
  function pushNow() {
    try {
      if (window.AndroidBridge && window.AndroidBridge.saveWidgetData) {
        var r = window.AndroidBridge.saveWidgetData(JSON.stringify(buildPayload()));
        if (r && typeof r === 'string' && r.indexOf('err:') === 0) {
          console.warn('[XJWD] 组件快照写入失败: ' + r); // 磁盘满/序列化异常：组件停留旧快照
        }
      }
    } catch (e) { /* 无原生桥或序列化失败时静默 */ }
  }

  window.XJWD = {
    build: buildPayload,
    push: push,
    pushNow: pushNow,
    collectCountdown: collectCountdown,
    febRange: febRange,
    mergeSource: mergeSource,
    readJSON: readJSON
  };
  window.XJWidget = { push: push, pushNow: pushNow };
})();
