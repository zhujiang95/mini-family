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
    $('lunar-line').textContent = lunarLine(y, m, d);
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

  // ---------- 天气 ----------
  function renderWeather() {
    XJWeather.fetch(data => {
      const card = $('weather-card');
      if (!data || !data.ok) { card.classList.add('hidden'); return; } // 静默隐藏
      card.classList.remove('hidden');
      card.innerHTML =
        '<div class="wx-main">' +
        '<span class="wx-icon">' + (data.icon || '') + '</span>' +
        '<span class="wx-text">' + esc(data.text || '') + '</span>' +
        '<span class="wx-temp">' + esc(data.temp || '') + '</span>' +
        '<span class="wx-city">' + esc(data.city || '') + '</span>' +
        '</div>';
    });
  }

  // ---------- 底部模块宫格 ----------
  function renderDock() {
    const dock = $('dock');
    dock.innerHTML = '';
    XJ.modules.forEach(mod => {
      const btn = document.createElement('button');
      btn.className = 'dock-item';
      btn.innerHTML =
        '<img src="' + mod.icon + '?v=' + XJ.VERSION + '" alt="">' +
        '<span class="dock-name">' + esc(mod.name) + '</span>';
      btn.addEventListener('click', () => { location.href = mod.url; });
      dock.appendChild(btn);
    });
  }

  // ---------- 设置弹层 ----------
  function openSettings() {
    $('inp-server').value = XJ.getServer();
    fillCitySelect(XJ.getCity().name);
    $('test-result').textContent = '';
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
    closeSettings();
    toast('已保存');
    renderWeather(); // 城市可能变化，立即刷新天气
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

  // ---------- 初始化 ----------
  function init() {
    document.querySelectorAll('.ver-num').forEach(el => { el.textContent = XJ.VERSION; });
    renderDate();
    renderAlmanac();
    renderWeather();
    renderDock();
    $('btn-settings').addEventListener('click', openSettings);
    $('btn-cancel').addEventListener('click', closeSettings);
    $('btn-save').addEventListener('click', saveSettings);
    $('btn-test').addEventListener('click', testConnection);
    $('mask').addEventListener('click', closeSettings);
    setInterval(renderDate, 60000); // 跨天时刷新日期/农历/黄历
  }

  document.addEventListener('DOMContentLoaded', init);
})();
