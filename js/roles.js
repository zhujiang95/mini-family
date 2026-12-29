// ===== 小家庭 · 全局角色服务（宿主公共层，2026-12-28 起） =====
// 家庭成员角色（爸爸/妈妈/孩子…）由宿主统一管理，各模块只引用不自带：
// - 存储：localStorage xj_roles_v1（数组）+ xj_roles_meta_v1（seq 元数据）
// - 同步：sys.roles 分区（id 并集 + 逻辑删除胜出，墓碑随同步防复活）
// - 引用约定：模块数据一律存角色 ID（如 item.member / item.roleId），展示层经
//   nameOf/byId 解析现名；解析失败由模块兜底（快照名或「未定义」）
// - 管理 UI：只在首页 设置 → 角色管理；模块页不提供角色增删改入口
// - 旧数据迁移：首次运行合并 mt_roles_v1（备忘待办）+ bl_roles_v1（家当管理）私有角色，
//   同名归一（保留 createdAt 最早的 id），id 映射写 xj_roles_map_v1 供各模块改写引用
// 独立打开模块页（无 NAS）同样可用：仅 sys.roles 分区同步缺席，纯 localStorage 兜底。
window.XJRoles = (function () {
  'use strict';

  var KEY_ROLES = 'xj_roles_v1';
  var KEY_META = 'xj_roles_meta_v1';
  var KEY_MAP = 'xj_roles_map_v1';

  // 角色色板（沿用备忘待办 ROLE_COLORS，全局共用）
  var COLORS = ['#4C8DFF', '#FF7A45', '#52C41A', '#9254DE', '#FAAD14', '#13C2C2', '#EB2F96'];

  function loadJSON(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (raw != null) return JSON.parse(raw);
    } catch (e) { /* 忽略损坏数据 */ }
    return fallback;
  }
  function saveJSON(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* 配额满忽略 */ }
  }

  var listeners = [];

  function normRole(r) {
    r = r || {};
    return {
      id: String(r.id || ''),
      name: String(r.name || '').trim().slice(0, 20),
      color: COLORS.indexOf(r.color) >= 0 ? r.color : COLORS[0],
      on: r.on === 0 ? 0 : 1,
      sort: +r.sort || 0,
      createdAt: +r.createdAt || 0,
      updatedAt: +r.updatedAt || 0,
      del: r.del ? 1 : 0,
      delTs: +r.delTs || 0
    };
  }

  var meta = loadJSON(KEY_META, null);
  if (!meta || typeof meta.ts !== 'number') meta = { ver: '', ts: 0, dirty: false };
  if (meta.dirty === undefined) meta.dirty = false;

  var roles = (loadJSON(KEY_ROLES, []) || []).map(normRole).filter(function (r) { return r.id && r.name; });

  function persist() {
    saveJSON(KEY_ROLES, roles);
    saveJSON(KEY_META, meta);
  }
  function genVer() {
    var n = new Date();
    function p(x) { x = String(x); return x.length < 2 ? '0' + x : x; }
    return 'v' + n.getFullYear() + p(n.getMonth() + 1) + p(n.getDate()) +
      p(n.getHours()) + p(n.getMinutes()) + p(n.getSeconds()) +
      Math.random().toString(36).slice(2, 6);
  }
  function newId() {
    return 'r' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
  }
  function notify() {
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](); } catch (e) { /* 单个订阅者异常不阻断 */ }
    }
  }
  function nextColor() {
    var used = {};
    roles.forEach(function (r) { if (!r.del) used[r.color] = 1; });
    for (var i = 0; i < COLORS.length; i++) if (!used[COLORS[i]]) return COLORS[i];
    return COLORS[roles.filter(function (r) { return !r.del; }).length % COLORS.length];
  }
  // 按 sort 升序、创建时间升序（同 memo-todo rolesActive 口径）
  function sorted(arr, includeOff) {
    var out = arr.filter(function (r) { return !r.del && (includeOff || r.on); });
    out.sort(function (a, b) { return (a.sort - b.sort) || (a.createdAt - b.createdAt); });
    return out;
  }

  /* ---------- 旧私有角色迁移（mt_roles_v1 / bl_roles_v1 → 全局） ---------- */
  // 每次启动增量吸收（幂等）：按 id 并集并入；同名不同 id 归一为 createdAt 最早者，
  // 被并掉的 id 写入 xj_roles_map_v1（{旧id: 保留id}）供模块改写引用。
  function mergeLegacySources() {
    var changed = false;
    ['mt_roles_v1', 'bl_roles_v1'].forEach(function (key) {
      var arr = loadJSON(key, []);
      if (!Array.isArray(arr)) return;
      arr.forEach(function (raw) {
        var r = normRole(raw);
        if (!r.id || !r.name || r.del) {
          // 墓碑：源里已删除的角色若全局存在同 id，同步删除态（防旧端删除在新端复活）
          var tombId = String(raw && raw.id || '');
          if (tombId && raw && raw.del) {
            var t = byId(resolveMap(tombId));
            if (t && !t.del) { t.del = 1; t.delTs = +raw.delTs || Date.now(); t.on = 0; changed = true; }
          }
          return;
        }
        var ex = byId(r.id);
        if (ex) { // 同 id：远端/旧端较新的更新吸收（名称/颜色/启停）；已删墓碑不复活
          if (!ex.del && (r.updatedAt || 0) > (ex.updatedAt || 0)) {
            ex.name = r.name; ex.color = r.color; ex.on = r.on;
            ex.updatedAt = r.updatedAt;
            changed = true;
          }
          return;
        }
        var same = byName(r.name);
        if (same) {
          // 同名归一：保留 createdAt 最早（其次 sort 小）的 id，另一个记入旧 id 映射
          var srcEarlier = (r.createdAt || 0) < (same.createdAt || 0) ||
            ((r.createdAt || 0) === (same.createdAt || 0) && (r.sort || 0) > 0 && (r.sort || 0) < (same.sort || 0));
          if (srcEarlier) {
            // 全局已有角色改用源（更早）id：旧 id 记映射 → 模块按映射改写引用
            var m0 = loadJSON(KEY_MAP, {}) || {};
            m0[same.id] = r.id;
            saveJSON(KEY_MAP, m0);
            same.id = r.id;
            same.createdAt = r.createdAt || same.createdAt;
          } else {
            var m1 = loadJSON(KEY_MAP, {}) || {};
            m1[r.id] = same.id;
            saveJSON(KEY_MAP, m1);
            return;
          }
          changed = true;
          return;
        }
        if (!r.createdAt) r.createdAt = Date.now(); // bl 旧角色无 createdAt → 迁移时刻
        if (!r.color) r.color = nextColor();
        roles.push(r);
        changed = true;
      });
    });
    if (changed) {
      meta = { ver: genVer(), ts: Date.now(), dirty: true };
      persist();
      collapseMap();
      notify();
    }
    return changed;
  }

  /* ---------- 查询 ---------- */
  function byId(id) {
    for (var i = 0; i < roles.length; i++) if (roles[i].id === id) return roles[i];
    return null;
  }
  function byName(name) {
    name = String(name || '').trim();
    for (var i = 0; i < roles.length; i++) if (!roles[i].del && roles[i].name === name) return roles[i];
    return null;
  }
  // 映射终点解析（id 可能被同名归一改写过）
  function resolveMap(id) {
    var m = loadJSON(KEY_MAP, {}) || {};
    var v = id, guard = 0;
    while (m[v] && guard++ < 10) v = m[v];
    return v;
  }
  // 旧 id 映射收敛：多次同名归一可能产生 A→B、B→C 链，统一压成 A→C（模块改写一步到位）
  function collapseMap() {
    var m = loadJSON(KEY_MAP, {}) || {};
    var keys = Object.keys(m);
    var changed = false;
    keys.forEach(function (k) {
      var v = m[k], guard = 0;
      while (m[v] && guard++ < 10) v = m[v];
      if (m[k] !== v) { m[k] = v; changed = true; }
    });
    if (changed) saveJSON(KEY_MAP, m);
  }

  /* ---------- 变更（写后 bump：持久化 + 标脏同步 + 通知 + 小组件刷新） ---------- */
  function bump() {
    meta = { ver: genVer(), ts: Date.now(), dirty: true };
    persist();
    notify();
    if (window.XJWidget && window.XJWidget.push) window.XJWidget.push();
    if (window.XJSync) window.XJSync.markDirty('sys.roles');
  }

  var api = {
    colors: COLORS,

    // 有效角色（未删除）；includeOff=true 含停用。sort 升序
    list: function (includeOff) { return sorted(roles, includeOff !== false); },
    active: function () { return sorted(roles, false); },
    byId: byId,
    byName: byName,
    // roleId → 现名；解析不到返回 fallback（模块自行决定「未定义」或快照名）
    nameOf: function (id, fallback) {
      var r = id ? byId(id) : null;
      return (r && !r.del) ? r.name : (fallback || '');
    },

    // 新增：重名（含停用）拒绝返回 null；color 缺省自动轮换未占用色
    add: function (name, color) {
      name = String(name || '').trim().slice(0, 20);
      if (!name || byName(name)) return null;
      var maxSort = 0;
      roles.forEach(function (r) { if (!r.del && r.sort > maxSort) maxSort = r.sort; });
      var r = normRole({
        id: newId(), name: name,
        color: COLORS.indexOf(color) >= 0 ? color : nextColor(),
        on: 1, sort: maxSort + 1, createdAt: Date.now(), updatedAt: Date.now()
      });
      roles.push(r);
      bump();
      return r.id;
    },
    // 存在（含停用，按名称）即返回其 id；不存在则创建。旧数据补片用
    ensure: function (name, color) {
      name = String(name || '').trim();
      if (!name) return '';
      var r = byName(name);
      if (r) return r.id;
      return api.add(name, color);
    },
    // 改名/换色/启停；改名联动各模块快照由模块自订阅 onChange 处理
    update: function (id, patch) {
      var r = byId(id);
      if (!r || r.del) return;
      patch = patch || {};
      if (patch.name !== undefined) {
        var nm = String(patch.name).trim().slice(0, 20);
        if (nm && nm !== r.name) {
          var dup = byName(nm);
          if (dup && dup.id !== id) return; // 改成已存在的名称：拒绝
          r.name = nm;
        }
      }
      if (patch.color !== undefined && COLORS.indexOf(patch.color) >= 0) r.color = patch.color;
      if (patch.on !== undefined) r.on = patch.on ? 1 : 0;
      if (patch.sort !== undefined) r.sort = Math.round(+patch.sort || r.sort);
      r.updatedAt = Date.now();
      bump();
    },
    // 排序：与相邻角色交换 sort（仅未删除角色参与）
    move: function (id, dir) {
      var arr = sorted(roles, true);
      var i = -1;
      for (var k = 0; k < arr.length; k++) if (arr[k].id === id) { i = k; break; }
      var j = i + (dir < 0 ? -1 : 1);
      if (i < 0 || j < 0 || j >= arr.length) return;
      var a = arr[i], b = arr[j];
      var tmp = a.sort; a.sort = b.sort; b.sort = tmp;
      a.updatedAt = b.updatedAt = Date.now();
      bump();
    },
    // 删除：逻辑删除墓碑（del=1 随同步）；引用数据由各模块兜底展示
    remove: function (id) {
      var r = byId(id);
      if (!r || r.del) return false;
      r.del = 1;
      r.delTs = Date.now();
      r.on = 0;
      r.updatedAt = r.delTs;
      bump();
      return true;
    },
    // 合并导入（备份导入用）：id 并集本地优先 + 删除胜出
    merge: function (arr) {
      var R = (Array.isArray(arr) ? arr : []).map(normRole).filter(function (r) { return r.id; });
      var changed = false;
      R.forEach(function (rr) {
        var lr = byId(rr.id);
        if (!lr) {
          var same = byName(rr.name);
          if (same) return; // 同名不同 id 的导入角色：跳过（避免拆出重复角色）
          roles.push(rr);
          changed = true;
          return;
        }
        if (!lr.del && rr.del && (rr.delTs || 0) >= (lr.updatedAt || 0)) { // 删除态优先
          roles[roles.indexOf(lr)] = rr;
          changed = true;
        }
      });
      if (changed) bump();
      return changed;
    },

    // 变更订阅（远端同步落地 / 本端编辑后触发；供页面刷新 UI 与模块刷快照）
    addListener: function (fn) {
      if (typeof fn === 'function') listeners.push(fn);
    },

    // 旧 id → 保留 id 映射（同名归一迁移产物；模块载入后按此改写引用，幂等）
    legacyMap: function () { return loadJSON(KEY_MAP, {}) || {}; },

    // seq 分区协议元数据（XJSync register 内部用，页面勿直接调）
    _meta: function () { return meta; },
    _setMeta: function (m) { meta = m; saveJSON(KEY_META, meta); },
    _adopt: function (data, ts, ver) {
      roles = (Array.isArray(data) ? data : []).map(normRole).filter(function (r) { return r.id; });
      meta = { ver: ver || genVer(), ts: ts || 0, dirty: false };
      persist();
      notify();
    },
    _mergeRemote: function (remote) {
      var R = (Array.isArray(remote) ? remote : []).map(normRole).filter(function (r) { return r.id; });
      var out = roles.map(normRole);
      var idx = {};
      out.forEach(function (r, i) { idx[r.id] = i; });
      R.forEach(function (rr) {
        var i = idx[rr.id];
        if (i === undefined) { idx[rr.id] = out.length; out.push(rr); return; }
        var lr = out[i];
        if (!lr.del && rr.del && (rr.delTs || 0) >= (lr.updatedAt || 0)) out[i] = rr; // 删除态优先
        else if ((rr.updatedAt || 0) > (lr.updatedAt || 0) && !rr.del && !lr.del) out[i] = rr; // 较新编辑胜出
      });
      roles = out;
      return roles;
    }
  };

  /* ---------- 同步接入（sys.roles） ---------- */
  if (window.XJSync) {
    window.XJSync.register('sys.roles', {
      read: function () { return { ver: meta.ver, ts: meta.ts, data: roles }; },
      write: function (data, ts, ver) { api._adopt(data, ts, ver); },
      isDirty: function () { return meta.dirty === true; },
      setDirty: function (v) { meta.dirty = !!v; saveJSON(KEY_META, meta); },
      isEmpty: function (d) { return !Array.isArray(d) || d.length === 0; },
      merge: function (remote) { return api._mergeRemote(remote); }
    });
  }

  mergeLegacySources(); // 首次迁移 + 每次启动增量吸收旧私有角色

  return api;
})();
