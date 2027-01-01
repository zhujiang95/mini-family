// ===== 小家庭 · 统一图片预览组件（宿主公共层） =====
// 全模块图片点击放大预览的唯一实现，禁止各模块再自建 lightbox。
// v1.0.0（2026-12-31）：全屏预览 + 序号 + 左右切换 + 缩放拖动 + 元数据/备注 +
//   加载失败重试 + 保存 + 手势（双指缩放/拖动/双击/下滑关闭）+ 桌面（滚轮/键盘/ESC）。
// v1.0.1（2027-01-01）：放大预览 NAS 直链加载失败时自动回退本地 blob（多端图片展示修复），
//   仍失败才显示失败框；配合 fileservice v1.1.2「relPath 即 NAS 直链优先」。
// 用法：XJImgViewer.open(items, startIndex)
//   items: [{ meta|url|dataUrl, name, ts, size, note, category }]
//     · meta    = XJFiles 元数据对象（经 XJFiles.url() 取原图，NAS 失败自动回退本地 blob）
//     · url     = 任意可直显地址（http/data/blob，如照片书 /api/photo 原图）
//     · dataUrl = base64 dataURL（旧模块内联图片）
//     · name/ts/size/note/category 选填，信息栏按可用项展示，缺省隐藏。
//   返回 false 表示无可预览项；单张也支持（隐藏切换）。
//   不改动页面 DOM/表单/滚动位置；关闭后原样恢复。样式由本组件自注入。
// 模块引入：<script src="../../js/imgviewer.js?v=1.0.1"></script>（无依赖，可独立加载）。
window.XJImgViewer = (function () {
  'use strict';

  var cssText =
    '.xiv-root{position:fixed;inset:0;z-index:99999;display:none;background:rgba(10,10,12,.94);}' +
    '.xiv-root.on{display:block;}' +
    '.xiv-stage{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;overflow:hidden;touch-action:none;-webkit-user-select:none;user-select:none;}' +
    '.xiv-img{max-width:100%;max-height:100%;-webkit-user-drag:none;user-select:none;will-change:transform;}' +
    '.xiv-img.anim{transition:transform .22s ease;}' +
    '.xiv-img.fade-in{animation:xivfade .18s ease;}' +
    '@keyframes xivfade{from{opacity:0}to{opacity:1}}' +
    '.xiv-load{position:absolute;left:50%;top:50%;width:34px;height:34px;margin:-17px 0 0 -17px;border:3px solid rgba(255,255,255,.25);border-top-color:#fff;border-radius:50%;animation:xivspin .8s linear infinite;display:none;}' +
    '.xiv-load.on{display:block;}' +
    '@keyframes xivspin{to{transform:rotate(360deg)}}' +
    '.xiv-fail{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);text-align:center;color:#eee;font-size:14px;line-height:1.7;max-width:78%;display:none;}' +
    '.xiv-fail.on{display:block;}' +
    '.xiv-fail button{margin-top:12px;padding:7px 26px;border-radius:18px;border:1px solid rgba(255,255,255,.55);background:transparent;color:#fff;font-size:14px;}' +
    '.xiv-top{position:absolute;top:0;left:0;right:0;display:flex;align-items:center;gap:10px;padding:calc(10px + env(safe-area-inset-top,0px)) 14px 10px;}' +
    '.xiv-count{color:#fff;font-size:14px;text-shadow:0 1px 2px rgba(0,0,0,.6);}' +
    '.xiv-xgap{flex:1;}' +
    '.xiv-btn{min-width:34px;height:34px;padding:0 12px;border:0;border-radius:17px;background:rgba(255,255,255,.16);color:#fff;font-size:14px;}' +
    '.xiv-nav{position:absolute;top:50%;transform:translateY(-50%);width:44px;height:44px;border:0;border-radius:50%;background:rgba(255,255,255,.16);color:#fff;font-size:26px;line-height:44px;padding:0;display:none;}' +
    '@media(hover:hover) and (pointer:fine){.xiv-nav{display:block}}' +
    '.xiv-nav[disabled]{opacity:.2;pointer-events:none;}' +
    '.xiv-prev{left:10px;}.xiv-next{right:10px;}' +
    '.xiv-info{position:absolute;left:0;right:0;bottom:0;padding:10px 16px calc(14px + env(safe-area-inset-bottom,0px));color:#eee;font-size:13px;line-height:1.6;background:linear-gradient(transparent,rgba(0,0,0,.55));display:none;}' +
    '.xiv-info.on{display:block;}' +
    '.xiv-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;}' +
    '.xiv-cat{padding:1px 9px;border-radius:9px;background:rgba(255,255,255,.18);font-size:12px;}' +
    '.xiv-note{margin-top:3px;color:#ddd;max-height:3.4em;overflow:auto;white-space:pre-wrap;word-break:break-all;}' +
    '.xiv-note:empty{display:none;}' +
    '.xiv-toast{position:absolute;left:50%;bottom:84px;transform:translateX(-50%);max-width:80%;padding:8px 16px;border-radius:18px;background:rgba(0,0,0,.78);color:#fff;font-size:13px;display:none;}' +
    '.xiv-toast.on{display:block;}' +
    'body.xiv-lock{overflow:hidden!important;}';

  var root, stage, img, elLoad, elFail, elFailMsg, elRetry, elCount,
    elSave, btnClose, btnPrev, btnNext, elInfo, elMeta, elNote, elToast;
  var domReady = false;
  var items = [], n = 0, idx = 0, opened = false;
  var scale = 1, tx = 0, ty = 0;
  var pointers = {};        // pointerId -> {x,y}
  var drag = null;          // 单指：{x0,y0,tx0,ty0,t0,axis,moved}
  var pinch = null;         // 双指：{lastD,lastCx,lastCy}
  var lastTapT = 0, lastTapX = 0, lastTapY = 0;
  var lastGestureT = 0;     // 手势刚结束时间（防拖动后误触发遮罩点击关闭）
  var toastTimer = null;

  // ---------- 工具 ----------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function pad2(x) { x = String(x); return x.length < 2 ? '0' + x : x; }
  function fmtTime(ts) {
    var t = Number(ts);
    if (!t) return '';
    var d = new Date(t);
    if (isNaN(d.getTime())) return '';
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function fmtSize(size) {
    var b = Number(size);
    if (!b || b < 0) return '';
    if (b >= 1 << 20) return (b / (1 << 20)).toFixed(1) + 'MB';
    if (b >= 1 << 10) return Math.round(b / (1 << 10)) + 'KB';
    return b + 'B';
  }
  function toast(msg) {
    elToast.textContent = msg;
    elToast.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { elToast.classList.remove('on'); }, 2200);
  }
  function loadFail() {
    elLoad.classList.remove('on');
    elFailMsg.textContent = '图片加载失败（文件失效、格式不支持或网络/本地读取异常）';
    elFail.classList.add('on');
  }

  // ---------- DOM ----------
  function ensureDom() {
    if (domReady) return;
    var style = document.createElement('style');
    style.id = 'xiv-style';
    style.textContent = cssText;
    document.head.appendChild(style);

    root = document.createElement('div');
    root.className = 'xiv-root';
    root.innerHTML =
      '<div class="xiv-stage">' +
      '<img class="xiv-img" alt="" draggable="false">' +
      '<div class="xiv-load"></div>' +
      '<div class="xiv-fail"><div class="xiv-fail-msg"></div><button class="xiv-retry">重试</button></div>' +
      '</div>' +
      '<div class="xiv-top">' +
      '<span class="xiv-count"></span><span class="xiv-xgap"></span>' +
      '<button class="xiv-btn xiv-save">保存</button>' +
      '<button class="xiv-btn xiv-close">✕</button>' +
      '</div>' +
      '<button class="xiv-nav xiv-prev">‹</button>' +
      '<button class="xiv-nav xiv-next">›</button>' +
      '<div class="xiv-info"><div class="xiv-meta"></div><div class="xiv-note"></div></div>' +
      '<div class="xiv-toast"></div>';
    document.body.appendChild(root);

    stage = root.querySelector('.xiv-stage');
    img = root.querySelector('.xiv-img');
    elLoad = root.querySelector('.xiv-load');
    elFail = root.querySelector('.xiv-fail');
    elFailMsg = root.querySelector('.xiv-fail-msg');
    elRetry = root.querySelector('.xiv-retry');
    elCount = root.querySelector('.xiv-count');
    elSave = root.querySelector('.xiv-save');
    btnClose = root.querySelector('.xiv-close');
    btnPrev = root.querySelector('.xiv-prev');
    btnNext = root.querySelector('.xiv-next');
    elInfo = root.querySelector('.xiv-info');
    elMeta = root.querySelector('.xiv-meta');
    elNote = root.querySelector('.xiv-note');
    elToast = root.querySelector('.xiv-toast');
    domReady = true;
    bindEvents();
  }

  // ---------- 变换 ----------
  function apply(anim) {
    img.classList.toggle('anim', !!anim);
    img.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
  }
  function zoomAt(cx, cy, factor, anim) {
    var ns = Math.min(5, Math.max(0.5, scale * factor));
    if (ns === scale) return;
    var rect = img.getBoundingClientRect();
    var ox = cx - (rect.left + rect.width / 2);
    var oy = cy - (rect.top + rect.height / 2);
    var k = ns / scale;
    tx = tx - ox * (k - 1);
    ty = ty - oy * (k - 1);
    scale = ns;
    apply(anim);
    if (scale === 1) clampPan(false);
  }
  function clampPan(anim) {
    var rect = img.getBoundingClientRect();
    var ovx = Math.max(0, (rect.width - window.innerWidth) / 2);
    var ovy = Math.max(0, (rect.height - window.innerHeight) / 2);
    tx = Math.max(-ovx, Math.min(ovx, tx));
    ty = Math.max(-ovy, Math.min(ovy, ty));
    apply(anim);
  }
  function resetTransform(anim) {
    scale = 1; tx = 0; ty = 0;
    apply(anim);
  }
  function toggleZoom(cx, cy) {
    if (scale > 1.02) resetTransform(true);
    else zoomAt(cx, cy, 2.5, true);
  }

  // ---------- 加载 ----------
  function resolveUrl(item, cb) {
    if (item.meta && window.XJFiles && XJFiles.url) {
      XJFiles.url(item.meta).then(function (u) { cb(u); },
        function () { cb(null, '文件缺失（本地副本与服务器均未找到原文件）'); });
    } else if (typeof item.url === 'string' && item.url) {
      cb(item.url);
    } else if (typeof item.dataUrl === 'string' && item.dataUrl) {
      cb(item.dataUrl);
    } else {
      cb(null, '无效的图片地址');
    }
  }

  function show(i) {
    idx = ((i % n) + n) % n;
    var it = items[idx];
    elCount.textContent = n > 1 ? (idx + 1) + '/' + n : '';
    btnPrev.disabled = btnNext.disabled = n < 2;
    renderInfo(it);
    resetTransform(false);
    elFail.classList.remove('on');
    elLoad.classList.add('on');
    img.classList.remove('fade-in');
    img.removeAttribute('src');
    resolveUrl(it, function (u, err) {
      if (!opened || items[idx] !== it) return; // 已关闭或已切走
      if (!u) {
        elLoad.classList.remove('on');
        elFailMsg.textContent = err || '图片加载失败';
        elFail.classList.add('on');
        return;
      }
      img.onload = function () {
        elLoad.classList.remove('on');
        img.classList.add('fade-in');
      };
      img.onerror = function () {
        // NAS 直链失败（未上传完成/离线/文件失效）→ 回退本地 blob（v1.0.1 多端展示修复），
        // 仍失败才显示失败框；meta.id 在本机 IndexedDB 无副本时 catch 落失败框
        var cur = items[idx];
        if (cur === it && it.meta && it.meta.id && window.XJFiles && XJFiles.localUrl) {
          XJFiles.localUrl(it.meta.id).then(function (u) {
            if (!opened || items[idx] !== it) return;
            img.onerror = function () { loadFail(); };
            img.src = u;
          }).catch(loadFail);
          return;
        }
        loadFail();
      };
      img.src = u;
    });
  }

  function renderInfo(it) {
    var parts = [];
    if (it.category) parts.push('<span class="xiv-cat">' + esc(it.category) + '</span>');
    if (it.name) parts.push('<span class="xiv-name">' + esc(it.name) + '</span>');
    var time = fmtTime(it.ts);
    if (time) parts.push('<span>' + time + '</span>');
    var size = fmtSize(it.size);
    if (size) parts.push('<span>' + size + '</span>');
    elMeta.innerHTML = parts.join('');
    elNote.textContent = it.note ? '📝 ' + it.note : '';
    elInfo.classList.toggle('on', parts.length > 0 || !!it.note);
  }

  // ---------- 保存 ----------
  function download(href, name) {
    var a = document.createElement('a');
    a.href = href;
    a.download = name || '图片.jpg';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }
  function currentName() {
    var it = items[idx] || {};
    var name = it.name || (it.meta && it.meta.name) || '';
    return name || '图片-' + Date.now() + '.jpg';
  }
  function saveCurrent() {
    var url = img.getAttribute('src') || '';
    if (!url) { toast('图片尚未加载'); return; }
    if (/^data:/i.test(url) || /^blob:/i.test(url)) {
      download(url, currentName());
      toast('已开始保存');
      return;
    }
    var m = /^https?:/i.test(url);
    var sameOrigin = false;
    if (m) {
      try { sameOrigin = new URL(url).origin === location.origin; } catch (e) { sameOrigin = false; }
    }
    if (m && sameOrigin) {
      fetch(url).then(function (r) { return r.blob(); }).then(function (b) {
        var u = URL.createObjectURL(b);
        download(u, currentName());
        setTimeout(function () { try { URL.revokeObjectURL(u); } catch (e) { /* 忽略 */ } }, 4000);
        toast('已开始保存');
      }).catch(function () { toast('保存失败，可长按图片使用系统菜单保存'); });
    } else {
      toast('当前环境不支持直接保存，请长按图片保存');
    }
  }

  // ---------- 打开/关闭 ----------
  function normalize(list) {
    var out = [];
    (list || []).forEach(function (raw) {
      if (!raw) return;
      var it = {
        meta: raw.meta || null,
        url: typeof raw.url === 'string' ? raw.url : '',
        dataUrl: typeof raw.dataUrl === 'string' ? raw.dataUrl : '',
        name: raw.name || (raw.meta && raw.meta.name) || '',
        ts: raw.ts || (raw.meta && raw.meta.ts) || 0,
        size: raw.size || (raw.meta && raw.meta.size) || 0,
        note: raw.note || '',
        category: raw.category || ''
      };
      if (it.meta || it.url || it.dataUrl) out.push(it);
    });
    return out;
  }

  function open(list, start) {
    items = normalize(list);
    n = items.length;
    if (!n) return false;
    ensureDom();
    opened = true;
    root.classList.add('on');
    document.body.classList.add('xiv-lock');
    show(typeof start === 'number' ? start : 0);
    return true;
  }

  function close() {
    if (!opened) return;
    opened = false;
    pointers = {}; drag = null; pinch = null;
    root.classList.remove('on');
    document.body.classList.remove('xiv-lock');
    img.removeAttribute('src');
    img.onload = img.onerror = null;
  }

  function isOpen() { return opened; }

  // ---------- 事件 ----------
  function ptPos(e) { return { x: e.clientX, y: e.clientY }; }
  function ptrIds() { return Object.keys(pointers); }
  function ptrDist() {
    var ids = ptrIds();
    var a = pointers[ids[0]], b = pointers[ids[1]];
    return Math.hypot(a.x - b.x, a.y - b.y);
  }
  function ptrCenter() {
    var ids = ptrIds();
    var a = pointers[ids[0]], b = pointers[ids[1]];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }

  function onDown(e) {
    if (!opened) return;
    pointers[e.pointerId] = ptPos(e);
    try { stage.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    var ids = ptrIds();
    if (ids.length === 1) {
      drag = {
        x0: e.clientX, y0: e.clientY, tx0: tx, ty0: ty,
        t0: Date.now(), axis: null, moved: false
      };
    } else if (ids.length === 2) {
      drag = null;
      var c = ptrCenter();
      pinch = { lastD: ptrDist(), lastCx: c.x, lastCy: c.y };
    }
  }

  function onMove(e) {
    if (!opened || !pointers[e.pointerId]) return;
    pointers[e.pointerId] = ptPos(e);
    var ids = ptrIds();
    if (ids.length >= 2 && pinch) {
      var d = ptrDist(), c = ptrCenter();
      if (pinch.lastD > 0) zoomAt(c.x, c.y, d / pinch.lastD, false);
      tx += c.x - pinch.lastCx;
      ty += c.y - pinch.lastCy;
      apply(false);
      pinch.lastD = d; pinch.lastCx = c.x; pinch.lastCy = c.y;
      if (drag) drag = null;
      return;
    }
    if (ids.length === 1 && drag) {
      var dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
      if (!drag.moved && Math.hypot(dx, dy) > 10) drag.moved = true;
      if (!drag.axis && drag.moved) {
        if (scale > 1.02) drag.axis = 'pan';
        else drag.axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
      }
      if (!drag.axis) return;
      if (drag.axis === 'pan') {
        tx = drag.tx0 + dx; ty = drag.ty0 + dy;
        apply(false);
      } else if (drag.axis === 'x') {
        tx = dx * 0.45; apply(false);   // 切换跟手预览
      } else {
        ty = dy * 0.35; apply(false);   // 下滑关闭跟手预览
      }
    }
  }

  function onUp(e) {
    if (!opened) return;
    var wasPinch = !!pinch && ptrIds().length >= 2;
    delete pointers[e.pointerId];
    try { stage.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    var ids = ptrIds();

    if (wasPinch && ids.length < 2) {
      pinch = null; drag = null;
      lastGestureT = Date.now();
      clampPan(true);
      return;
    }
    if (ids.length > 0 || !drag) return;

    var d = drag; drag = null;
    lastGestureT = Date.now();
    var dx = e.clientX - d.x0, dy = e.clientY - d.y0;
    var dt = Date.now() - d.t0;
    var isTap = !d.moved && dt < 350;

    // 双击/双触放大还原
    if (isTap) {
      if (Date.now() - lastTapT < 320 && Math.hypot(e.clientX - lastTapX, e.clientY - lastTapY) < 40) {
        lastTapT = 0;
        toggleZoom(e.clientX, e.clientY);
        return;
      }
      lastTapT = Date.now(); lastTapX = e.clientX; lastTapY = e.clientY;
    }
    if (scale > 1.02) { clampPan(true); return; }
    if (d.axis === 'y' && dy > 140) { close(); return; }
    if (d.axis === 'x' && Math.abs(dx) > 60) {
      show(dx < 0 ? idx + 1 : idx - 1);
      return;
    }
    resetTransform(true); // 回弹
  }

  function bindEvents() {
    // 空白区域点击关闭（手势刚结束不触发；img/按钮/信息栏点击不冒泡到此分支）
    root.addEventListener('click', function (e) {
      if (!opened) return;
      if (Date.now() - lastGestureT < 300) return;
      var t = e.target;
      if (t === root || t === stage) close();
    });
    btnClose.addEventListener('click', close);
    elRetry.addEventListener('click', function () { show(idx); });
    elSave.addEventListener('click', saveCurrent);
    btnPrev.addEventListener('click', function () { show(idx - 1); });
    btnNext.addEventListener('click', function () { show(idx + 1); });

    stage.addEventListener('pointerdown', onDown);
    stage.addEventListener('pointermove', onMove);
    stage.addEventListener('pointerup', onUp);
    stage.addEventListener('pointercancel', function (e) {
      delete pointers[e.pointerId];
      if (ptrIds().length === 0) { drag = null; pinch = null; resetTransform(true); }
      else { pinch = null; drag = null; clampPan(false); }
    });

    stage.addEventListener('wheel', function (e) {
      if (!opened) return;
      e.preventDefault();
      zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.15 : 1 / 1.15, false);
    }, { passive: false });

    document.addEventListener('keydown', function (e) {
      if (!opened) return;
      if (e.key === 'Escape') close();
      else if (e.key === 'ArrowLeft') show(idx - 1);
      else if (e.key === 'ArrowRight') show(idx + 1);
    });

    window.addEventListener('resize', function () {
      if (opened) clampPan(false);
    });
  }

  return {
    open: open,
    close: close,
    isOpen: isOpen,
    v: '1.0.1'
  };
})();
