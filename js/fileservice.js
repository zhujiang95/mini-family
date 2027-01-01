// ===== 小家庭 · 统一文件服务（宿主公共层） =====
// 所有模块的图片/附件统一经此读写，禁止自行拼接路径或存 Base64。
// 规则（见 .doc/家当管理与健康中心设计方案.md 第 5 节）：
//   · JSON 只存元数据 { id, relPath, name, size, mime, ts, up }，不存文件内容；
//   · relPath = pic/<业务>/<分类key>/<yyyyMMdd>/<imageId>.<ext>，文件名用图片 ID；
//   · 本地 IndexedDB（库 xjfiles）即时保存兜底，NAS 可达时后台补传 /api/file；
//   · 读取优先 NAS /pic/<relPath>（长缓存），失败自动回退本地 blob（离线可用）；
//   · 文件不做压缩/转码，原样保存。
// v1.1.2（2027-01-01）：多端图片展示修复——url/attach 改为 relPath 存在即 NAS 直链优先，
//   不再依赖 JSON 里陈旧的 up 标志（历史数据 up=0 但 NAS 文件已存在 → 其他端不显示）；
//   另暴露 localUrl 供 imgviewer 做加载失败本地回退。旧 API 完全兼容，JSON 结构零变更。
// v1.1.1（2026-12-31）：removeLocal 删除已上传附件时同步请求服务端删除远端 pic/ 文件
//   （复测 C3；失败静默，孤儿由清理工具兜底）。旧 API 完全兼容。
// v1.1.0（2026-12-31）：上传状态机 + 失败原因透出（stateOf/onState）+ 单文件重试（retry），
//   供模块做上传进度/失败原因/重试入口 UI；旧 API 完全兼容。
// 模块引入：<script src="../../js/fileservice.js?v=1.1.2"></script>（依赖 window.XJ 与 fetch）。
window.XJFiles = (function () {
  'use strict';

  var DB_NAME = 'xjfiles', DB_VER = 1, STORE = 'files';
  var _db = null, _opening = null;
  var objUrls = {};        // id -> objectURL 缓存
  var uploading = false;
  // 上传状态：id -> { st: 'pending'|'uping'|'up'|'fail', err }（会话级；onState 单回调订阅）
  var fileStates = {};
  var stateCb = null;
  function setState(id, st, err) {
    fileStates[id] = { st: st, err: err || '' };
    if (stateCb) { try { stateCb(id, fileStates[id]); } catch (e) { /* 订阅者异常不阻断 */ } }
  }

  function genId() {
    return 'f' + Date.now().toString(36) + Math.floor(Math.random() * 1e8).toString(36);
  }
  function pad2(x) { x = String(x); return x.length < 2 ? '0' + x : x; }
  function dayDir() {
    var n = new Date();
    return '' + n.getFullYear() + pad2(n.getMonth() + 1) + pad2(n.getDate());
  }
  function extOf(name, mime) {
    var m = String(name || '').match(/\.([A-Za-z0-9]{1,8})$/);
    if (m) return m[1].toLowerCase();
    var map = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
      'image/gif': 'gif', 'image/bmp': 'bmp', 'image/heic': 'heic',
      'application/pdf': 'pdf', 'text/plain': 'txt', 'text/csv': 'csv' };
    return map[mime] || 'bin';
  }
  function serverBase() {
    try { return (window.XJ && XJ.getServer()) || ''; } catch (e) { return ''; }
  }

  // ---- IndexedDB ----
  function open() {
    if (_db) return Promise.resolve(_db);
    if (_opening) return _opening;
    _opening = new Promise(function (resolve, reject) {
      var rq;
      try { rq = indexedDB.open(DB_NAME, DB_VER); } catch (e) { reject(e); return; }
      rq.onupgradeneeded = function () { rq.result.createObjectStore(STORE, { keyPath: 'id' }); };
      rq.onsuccess = function () { _db = rq.result; resolve(_db); };
      rq.onerror = function () { reject(rq.error || new Error('idb open failed')); };
    });
    return _opening;
  }
  function tx(mode, fn) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, mode);
        var out;
        try { out = fn(t.objectStore(STORE)); } catch (e) { reject(e); return; }
        t.oncomplete = function () { resolve(out); };
        t.onerror = function () { reject(t.error); };
        t.onabort = function () { reject(t.error || new Error('idb abort')); };
      });
    });
  }
  function put(rec) { return tx('readwrite', function (st) { st.put(rec); }); }
  function all() {
    return open().then(function (db) {
      return new Promise(function (resolve) {
        var out = [];
        var t = db.transaction(STORE, 'readonly');
        var rq = t.objectStore(STORE).openCursor();
        rq.onsuccess = function () {
          var c = rq.result;
          if (c) { out.push(c.value); c.continue(); } else resolve(out);
        };
        rq.onerror = function () { resolve(out); };
      });
    });
  }

  // ---- 上传 ----
  // v1.1.0：失败不再静默吞掉，返回 { ok, err } 并经 setState 广播状态与原因
  function uploadOne(rec) {
    var base = serverBase();
    if (!base) return Promise.resolve({ ok: false, err: '未连接 NAS' });
    setState(rec.id, 'uping');
    return fetch(base + '/api/file?path=' + encodeURIComponent(rec.relPath), {
      method: 'POST',
      body: rec.blob
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && (res.msg || res.error)) || '服务器拒绝');
      rec.up = 1;
      setState(rec.id, 'up');
      return put(rec).then(function () { return { ok: true }; });
    }).catch(function (e) {
      var err = (e && e.message) || '网络错误';
      setState(rec.id, 'fail', err);
      return { ok: false, err: err };
    });
  }
  function uploadPending() {
    if (uploading || !serverBase()) return Promise.resolve(0);
    uploading = true;
    return all().then(function (recs) {
      var todo = recs.filter(function (r) { return !r.up && r.blob; });
      todo.forEach(function (r) { setState(r.id, 'pending'); });
      var ok = 0, chain = Promise.resolve();
      todo.forEach(function (rec) {
        chain = chain.then(function () {
          return uploadOne(rec).then(function (res) { if (res.ok) ok++; });
        });
      });
      return chain.then(function () { uploading = false; return ok; });
    }).catch(function () { uploading = false; return 0; });
  }
  // 单文件重试：从 IndexedDB 取回原始 blob 重新上传（模块附件「↻」按钮）
  function retryOne(id) {
    return open().then(function (db) {
      return new Promise(function (resolve) {
        var t = db.transaction(STORE, 'readonly');
        var rq = t.objectStore(STORE).get(id);
        rq.onsuccess = function () {
          var rec = rq.result;
          if (!rec) { resolve({ ok: false, err: '本地副本不存在' }); return; }
          if (rec.up) { resolve({ ok: true }); return; }
          if (!rec.blob) { resolve({ ok: false, err: '本地文件缺失' }); return; }
          uploadOne(rec).then(resolve);
        };
        rq.onerror = function () { resolve({ ok: false, err: '本地副本读取失败' }); };
      });
    }).catch(function () { return { ok: false, err: '本地存储不可用' }; });
  }

  // ---- 对外 API ----
  var api = {
    // 保存文件：catPath 形如 'pic/belonging/cert'（业务/分类段），file=File|Blob
    // 返回元数据对象（与 JSON 里 files[] 存的形状一致）
    save: function (catPath, file, origName) {
      var mime = file.type || 'application/octet-stream';
      var name = String(origName || file.name || '').slice(0, 120) || ('附件.' + extOf('', mime));
      var id = genId();
      var relPath = catPath.replace(/\/+$/, '') + '/' + dayDir() + '/' + id + '.' + extOf(name, mime);
      var rec = { id: id, relPath: relPath, name: name, size: file.size || 0,
        mime: mime, ts: Date.now(), up: 0, blob: file };
      setState(id, 'pending');
      return put(rec).then(function () {
        api.uploadSoon();
        return api.meta(rec);
      });
    },
    meta: function (rec) {
      return { id: rec.id, relPath: rec.relPath, name: rec.name,
        size: rec.size, mime: rec.mime, ts: rec.ts, up: rec.up ? 1 : 0 };
    },
    // 取可展示 URL：relPath 存在即 NAS 直链优先（v1.1.2，不再依赖陈旧 up 标志——
    // 历史 JSON 里 up 常停在 0：上传完成前保存/会话回调丢失都会导致永久 0，
    // 旧逻辑让其他端永远走本地回退而无 blob → 不显示）。加载失败回退本地
    // 由调用方处理（attach 内置 onerror 回退；imgviewer v1.0.1 同款回退）
    url: function (meta) {
      var base = serverBase();
      if (base && meta && meta.relPath) return Promise.resolve(base + '/' + meta.relPath);
      return localUrl(meta && meta.id);
    },
    // <img> 挂载：NAS 直链优先（relPath 即走，up 只作参考），onerror 自动回退
    // 本地 blob（覆盖未上传完成/离线/文件缺失场景，多端展示修复 v1.1.2）
    attach: function (imgEl, meta) {
      if (!imgEl || !meta) return;
      var base = serverBase();
      if (base && meta.relPath) {
        imgEl.onerror = function () {
          imgEl.onerror = null;
          localUrl(meta.id).then(function (u) { imgEl.src = u; })
            .catch(function () { imgEl.style.display = 'none'; });
        };
        imgEl.src = base + '/' + meta.relPath;
      } else {
        localUrl(meta.id).then(function (u) { imgEl.src = u; })
          .catch(function () { imgEl.style.display = 'none'; });
      }
    },
    // 删除本地副本；已上传成功的附件同时请求服务端删除远端物理文件
    // （2026-12-31 修复·复测 C3：原实现只删本地，NAS pic/ 文件永久残留。
    //  服务端 DELETE /api/file 仅放行 pic/ 目录并做路径防穿越校验；远端删除失败静默，
    //  不影响记录移除，孤儿文件仍可由清理工具兜底回收）
    removeLocal: function (id) {
      if (objUrls[id]) { try { URL.revokeObjectURL(objUrls[id]); } catch (e) { } delete objUrls[id]; }
      var base = serverBase();
      // 先读记录（拿 relPath/up），再删本地，最后删远端——顺序避免读到已删空记录
      return open().then(function (db) {
        return new Promise(function (resolve) {
          var t = db.transaction(STORE, 'readonly');
          var rq = t.objectStore(STORE).get(id);
          rq.onsuccess = function () { resolve(rq.result || null); };
          rq.onerror = function () { resolve(null); };
        });
      }).then(function (rec) {
        var remote = (base && rec && rec.up && rec.relPath)
          ? fetch(base + '/api/file?path=' + encodeURIComponent(rec.relPath), { method: 'DELETE' })
            .catch(function () { /* 远端删除失败静默，孤儿由清理工具兜底 */ })
          : null;
        return tx('readwrite', function (st) { st.delete(id); }).then(function () { return remote; });
      });
    },
    pendingCount: function () {
      return all().then(function (recs) {
        return recs.filter(function (r) { return !r.up; }).length;
      });
    },
    // v1.1.0 状态查询/订阅/重试：stateOf(id) → {st, err} 或 null（本次会话未尝试过）
    stateOf: function (id) { return fileStates[id] || null; },
    onState: function (fn) { stateCb = typeof fn === 'function' ? fn : null; },
    retry: retryOne,
    localUrl: localUrl, // v1.1.2 暴露本地回退（imgviewer 放大预览 NAS 失败兜底用）
    uploadSoon: function () { setTimeout(function () { api.uploadPending(); }, 800); },
    uploadPending: uploadPending
  };

  function localUrl(id) {
    if (objUrls[id]) return Promise.resolve(objUrls[id]);
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readonly');
        var rq = t.objectStore(STORE).get(id);
        rq.onsuccess = function () {
          var rec = rq.result;
          if (!rec || !rec.blob) { reject(new Error('not found')); return; }
          var u = URL.createObjectURL(rec.blob);
          objUrls[id] = u;
          resolve(u);
        };
        rq.onerror = function () { reject(new Error('idb error')); };
      });
    });
  }

  // 联网窗口聚焦时补传；宿主 XJSync 轮询无需感知文件队列
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', function () { api.uploadSoon(); });
  }
  return api;
})();
