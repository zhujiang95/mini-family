// ===== 小家庭 · 全局主题（浅色/深色/跟随系统） =====
// 模块页经 ../../js/theme.js 引用同一份；在 <head> 尽早加载以免闪白。
// 2027-01-01（跟随系统修复）：auto 模式下系统深浅状态优先读原生桥
// AndroidBridge.systemDark()（Android WebView 内核对 prefers-color-scheme 支持
// 不完整/不实时，matchMedia 收不到系统切换事件）；系统切换经 MainActivity 的
// ACTION_CONFIGURATION_CHANGED 广播 → evaluateJavascript → onSystemTheme()；
// 网页端/NAS 端无桥，仍走 matchMedia 原路径。手动 light/dark 不受系统影响。
(function () {
  var KEY = 'xj_theme';
  function mode() { try { return localStorage.getItem(KEY) || 'auto'; } catch (e) { return 'auto'; } }
  // 系统当前深色状态：优先原生桥（真实 uiMode，APP 内），无桥回退 matchMedia（浏览器/NAS 网页端）
  function systemDark() {
    try {
      if (window.AndroidBridge && AndroidBridge.systemDark) return !!AndroidBridge.systemDark();
    } catch (e) { /* 桥异常按无桥处理 */ }
    return !!(window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
  }
  function isDark() {
    var m = mode();
    return m === 'dark' || (m !== 'light' && systemDark());
  }
  function apply() {
    var dark = isDark();
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    var m = document.querySelector('meta[name="theme-color"]');
    if (!m) { m = document.createElement('meta'); m.name = 'theme-color'; document.head.appendChild(m); }
    m.setAttribute('content', dark ? '#161311' : '#f6f4f0');
    // 2027-01-02 v2.8.0：主题模式同步原生（供桌面小组件 isNight 跟随 APP 手动浅/深/跟随系统设置）
    try {
      if (window.AndroidBridge && AndroidBridge.setThemeMode) AndroidBridge.setThemeMode(mode());
    } catch (e) { /* 桥异常忽略（网页端/NAS 端无桥） */ }
    syncBtn();
  }
  function setMode(m) {
    if (m !== 'light' && m !== 'dark') m = 'auto';
    try { localStorage.setItem(KEY, m); } catch (e) { /* 忽略 */ }
    apply();
  }
  // 模块页 ⌂ 旁的深浅色切换按钮（#btnTheme）：存在即自动接线，auto → light → dark 循环
  function syncBtn() {
    var b = document.getElementById('btnTheme');
    if (!b) return;
    var m = mode();
    b.textContent = m === 'dark' ? '🌙' : (m === 'light' ? '☀️' : '🌓');
    b.title = '当前' + (m === 'dark' ? '深色' : (m === 'light' ? '浅色' : '跟随系统')) + '，点击切换';
  }
  document.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('#btnTheme') : null;
    if (!b) return;
    var order = ['auto', 'light', 'dark'];
    setMode(order[(order.indexOf(mode()) + 1) % 3]);
  });
  // 系统深浅色变化入口（2027-01-01）：原生广播桥接 / 前台恢复兜底都会调；
  // 仅 auto 模式生效，手动 light/dark 不受系统影响（需求④保留手动选项）
  function onSystemTheme() { if (mode() === 'auto') apply(); }
  apply();
  window.addEventListener('xjthemechange', apply);
  if (window.matchMedia) {
    var mq = matchMedia('(prefers-color-scheme: dark)');
    var onChange = function () { if (mode() === 'auto') apply(); };
    if (mq.addEventListener) mq.addEventListener('change', onChange); else if (mq.addListener) mq.addListener(onChange);
  }
  // 后台期间系统切了主题、广播没送达（WebView 冻结/进程回收重建）→ 回前台重查一次
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && mode() === 'auto') onSystemTheme();
  });
  window.XJTheme = { mode: mode, isDark: isDark, setMode: setMode, apply: apply, onSystemTheme: onSystemTheme };
})();
