// ===== 小家庭 · 主页天气（两级降级，全部静默失败） =====
// 1) 配置了 NAS → 走 http://NAS:8090/api/weather（统一出口，NAS 侧缓存 30 分钟）
// 2) NAS 不可达/未配置 → 直连 Open-Meteo（HTTPS、免费无 key、允许跨域）
// 3) 都失败 → 回调 ok=false，主页隐藏天气角标
// 两级返回统一为原始 {code,temp,tmax,tmin}，在本地组装中文文案与图标。
window.XJWeather = {
  CACHE_KEY: 'xj_weather_cache', // 本地缓存 10 分钟，减少直连请求
  CACHE_MS: 10 * 60 * 1000,

  // WMO weather code → 中文现象
  codeText(code) {
    const map = {
      0: '晴', 1: '晴', 2: '多云', 3: '阴',
      45: '雾', 48: '雾凇',
      51: '毛毛雨', 53: '毛毛雨', 55: '毛毛雨',
      56: '冻毛雨', 57: '冻毛雨',
      61: '小雨', 63: '中雨', 65: '大雨',
      66: '冻雨', 67: '冻雨',
      71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
      80: '阵雨', 81: '阵雨', 82: '强阵雨',
      85: '阵雪', 86: '阵雪',
      95: '雷雨', 96: '雷雨冰雹', 99: '雷雨冰雹'
    };
    return map[code] || '';
  },

  codeIcon(code) {
    if (code === 0 || code === 1) return '&#9728;';        // ☀
    if (code === 2) return '&#9925;';                      // ⛅
    if (code === 3) return '&#9729;';                      // ☁
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return '&#10052;'; // ❄
    if (code >= 95) return '&#9928;';                      // ⛈
    if (code >= 45 && code <= 48) return '&#127787;';      // 🌫
    if (code >= 51) return '&#127783;';                    // 🌧
    return '&#9728;';
  },

  // 原始数据 → 展示结构
  toDisplay(raw, cityName) {
    if (!raw || !raw.ok) return { ok: false };
    const hasRange = raw.tmin != null && raw.tmax != null;
    const temp = hasRange
      ? Math.round(raw.tmin) + '~' + Math.round(raw.tmax) + '℃'
      : (raw.temp != null ? Math.round(raw.temp) + '℃' : '');
    return { ok: true, text: this.codeText(raw.code), temp: temp, city: cityName, icon: this.codeIcon(raw.code) };
  },

  fetch(cb) {
    const cached = this.readCache();
    if (cached) { cb(cached); return; }

    const city = XJ.getCity();
    const server = XJ.getServer();

    const fromOpenMeteo = () => fetch(
      'https://api.open-meteo.com/v1/forecast' +
      '?latitude=' + city.lat + '&longitude=' + city.lon +
      '&current_weather=true' +
      '&daily=temperature_2m_max,temperature_2m_min' +
      '&timezone=auto&forecast_days=1', { cache: 'no-store' })
      .then(r => { if (!r.ok) throw new Error('http ' + r.status); return r.json(); })
      .then(d => {
        const cw = d && d.current_weather;
        const daily = d && d.daily;
        if (!cw) throw new Error('bad data');
        return {
          ok: true,
          code: cw.weathercode,
          temp: cw.temperature,
          tmax: daily && daily.temperature_2m_max ? daily.temperature_2m_max[0] : null,
          tmin: daily && daily.temperature_2m_min ? daily.temperature_2m_min[0] : null
        };
      });

    const fromServer = server
      ? fetch(server + '/api/weather?lat=' + city.lat + '&lon=' + city.lon, { cache: 'no-store' })
          .then(r => { if (!r.ok) throw new Error('http ' + r.status); return r.json(); })
          .then(d => { if (!d || !d.ok) throw new Error('bad response'); return d; })
      : Promise.reject(new Error('no server'));

    fromServer.catch(fromOpenMeteo)
      .then(raw => {
        const data = this.toDisplay(raw, city.name);
        if (data.ok) this.writeCache(data);
        cb(data);
      })
      .catch(() => cb({ ok: false })); // 两级都失败：静默
  },

  readCache() {
    try {
      const c = JSON.parse(localStorage.getItem(this.CACHE_KEY));
      if (c && c.ts && Date.now() - c.ts < this.CACHE_MS && c.data && c.data.ok) return c.data;
    } catch (e) { /* 忽略 */ }
    return null;
  },

  writeCache(data) {
    try { localStorage.setItem(this.CACHE_KEY, JSON.stringify({ ts: Date.now(), data: data })); } catch (e) { /* 忽略 */ }
  }
};
