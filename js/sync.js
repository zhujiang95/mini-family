// ===== 小家庭 · 统一 seq 同步引擎（宿主公共层） =====
// 蓝本：time-calendar js/storage.js 的 Cloud（seq 分区协议，2026-12-21 上线版）。
// 所有模块页面（同 origin）通过 <script src="../../js/sync.js"> 引入本文件，
// 用 XJSync.register('<模块前缀>.<分区名>', part) 注册分区；服务器地址统一读
// XJ.getServer()（xj_server），模块内不再各自配置。
// 分区命名约定：cal.*（时光日历）/ tree.*（小家族）/ 后续 <前缀>.*，防止互相覆盖。
window.XJSync = {
  // conn 连接状态机（2027-01-01 需求①）：'na'=本地模式（未配置地址，不统计）
  // /'on'=远端已连 /'off'=远端失联（连续≥2次 poll 失败后广播 xjsyncoffline，
  // 恢复成功广播 xjsynconline）。失联期间不动任何分区数据：本地数据原样保留。
  state: { on: false, last: {}, pushTimer: null, conn: 'na', fails: 0 },
  parts: {},      // 分区注册表：name -> { read, write, isDirty, setDirty, isEmpty, merge? }（merge：冲突并集合并，见 poll）
  onChange: null, // 任一分区被远端更新后的回调（各页面自行指向刷新函数）

  api() {
    const s = XJ.getServer();
    return (s ? s : '') + '/api/data';
  },

  // 设置页「测试连接」：拉取一次并返回 { ok, err }。
  // base 显式传参（2026-12-31 修复·复测 C1）：测试候选地址期间绝不改写 xj_server——
  // 原实现在 home.js 里先 setServer 再调本方法，测试返回前的窗口内 15s 轮询 / focus /
  // 防抖推送会用「未验证的新地址」拉镜像数据甚至把本地脏分区推到错误服务器
  // （家当分区含账号密码字段，输错成别家同款服务时等于数据外泄）
  test(input) {
    let base = (input == null ? XJ.getServer() : String(input)).trim();
    if (base && !/^https?:\/\//i.test(base)) base = 'http://' + base; // 与 XJ.setServer 同口径
    base = base.replace(/\/+$/, '');
    return fetch(base + '/api/data', { cache: 'no-store' })
      .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(remote => {
        if (remote.app && remote.app !== XJ.APP) {
          return { ok: false, err: '该地址是「' + remote.app + '」的数据服务，不能混用' };
        }
        this.state.on = true;
        return { ok: true };
      })
      .catch(err => ({ ok: false, err: (err && err.message) || '无法连接' }));
  },

  // 连接建立（poll/push 共用）：置状态 + 广播 + APP 端一次性静默版本检测。
  // v1.6.2（2027-01-01 需求三）：数据中心连接完成后自动执行一次 APK 版本检测——
  // v2.5.0 出厂改本地模式后，onPageFinished 只读一次 xj_server，启动时未配置/
  // 未连上的用户本进程再也不检测。桥调用由原生 updateChecked 幂等去重（每进程一次），
  // 静默语义由原生保证（无新版不弹窗，有新版才弹「发现新版本」）；NAS 网页端无桥自动跳过。
  online() {
    this.state.conn = 'on';
    window.dispatchEvent(new Event('xjsynconline'));
    try {
      const b = (XJ.getServer() || '').trim().replace(/\/+$/, '');
      if (b && window.AndroidBridge && AndroidBridge.appCheckUpdate) AndroidBridge.appCheckUpdate(b);
    } catch (e) { /* 桥缺失（NAS 网页端）/异常均不影响数据同步主链路 */ }
  },

  register(name, part) {
    this.parts[name] = part;
    this.state.last[name] = 0; // 0 = 尚未见过该分区的远端版本
  },

  // ---- 冲突合并辅助（仅注册了 merge 钩子的分区生效，见 poll） ----
  // 数组分区按 id 并集：本地条目优先（同 id 不覆盖），远端新增条目追加末尾。
  // 取舍：并发删除可能被对方端旧数据"复活"（无墓碑机制，家庭多端场景可接受）。
  unionById(localArr, remoteArr) {
    const L = Array.isArray(localArr) ? localArr : [];
    const R = Array.isArray(remoteArr) ? remoteArr : [];
    const seen = new Set();
    L.forEach(x => { if (x && x.id != null) seen.add(x.id); });
    const out = L.slice();
    R.forEach(x => {
      if (x && x.id != null && !seen.has(x.id)) { out.push(x); seen.add(x.id); }
    });
    return out;
  },

  // 日期键对象分区（如 cal.notes：{ 'YYYY-MM-DD': [{id,...}] }）：键并集，键内再按 id 并集
  mergeDateKeyed(localObj, remoteObj) {
    const L = (localObj && typeof localObj === 'object' && !Array.isArray(localObj)) ? localObj : {};
    const R = (remoteObj && typeof remoteObj === 'object' && !Array.isArray(remoteObj)) ? remoteObj : {};
    const out = {};
    Object.keys(L).forEach(k => { out[k] = this.unionById(L[k], R[k]); });
    Object.keys(R).forEach(k => { if (!(k in out)) out[k] = Array.isArray(R[k]) ? R[k].slice() : R[k]; });
    return out;
  },

  // 标记分区有未同步改动（模块写入/备份导入后调用），等待防抖推送
  markDirty(name) {
    const part = this.parts[name];
    if (!part) return;
    part.setDirty(true);
    this.pushSoon();
  },

  // 启动接入：先拉一次；此后 15 秒轮询 + 窗口聚焦/切回时拉取。
  // 主页（只读镜像分区）与模块页面均调用。
  // 幂等护栏（2026-12-31）：重复调用只补一次 poll，禁止叠加 setInterval（轮询定时器泄漏）
  init() {
    if (this._inited) {
      this.poll();
      return;
    }
    this._inited = true;
    this.poll();
    setInterval(() => this.poll(), 15000);
    window.addEventListener('focus', () => this.poll());
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.poll();
    });
  },

  poll() {
    fetch(this.api(), { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error('http ' + r.status))))
      .then(remote => {
        if (remote.app && remote.app !== XJ.APP) return; // 不是小家庭的数据服务
        this.state.on = true;
        this.state.fails = 0;
        if (this.state.conn !== 'on') this.online();
        const sections = remote.sections || {};
        let needPush = false;
        let changed = false;
        for (const name of Object.keys(this.parts)) {
          const part = this.parts[name];
          const sec = sections[name];
          const rseq = sec && sec.seq ? sec.seq : 0;
          const dirty = part.isDirty();
          const seen = this.state.last[name];
          const firstSeen = seen === 0;
          const localEmpty = part.isEmpty(part.read().data);
          // 无变化则跳过；但"首次接入且本地有存量"例外（需迁移上传）
          if (rseq === this.state.last[name] && !dirty && !(firstSeen && !localEmpty)) continue;
          this.state.last[name] = rseq;
          if (dirty) {
            // 远端比本机上次见过的更新：先按分区形状合并再推，避免整分区覆盖丢掉其他端的新增
            // （rseq 与上次相同说明远端没动过；未注册 merge 的分区维持整分区覆盖）
            if (sec && sec.data != null && rseq > 0 && (firstSeen || rseq !== seen) &&
                typeof part.merge === 'function') {
              const cur = part.read();
              const merged = part.merge(sec.data, cur.data);
              if (merged != null) {
                part.write(merged, cur.ts || 0, cur.ver || '');
                part.setDirty(true); // write 内部会清 dirty，重新标上等待下方推送
                changed = true;      // 合并进了远端新增，通知页面刷新
              }
            }
            needPush = true;
          } else if (rseq > 0) {
            part.write(sec.data, sec.ts || 0, sec.ver || '');
            changed = true;
          } else if (firstSeen && !localEmpty) {
            // 服务器尚无该分区而本地有存量（旧 APP 迁移/离线首次接入）：标记待上传
            part.setDirty(true);
            needPush = true;
          }
        }
        if (needPush) this.push();
        if (changed && this.onChange) this.onChange();
      })
      .catch(() => {
        // 远端模式连续失败 → 广播离线（2027-01-01 需求①）：页面据此区分提示
        // 「远端不可用，当前使用本地数据」；本地模式（未配置地址）静默，不误报。
        // 此处不动分区数据：列表/条目保持本地原样，绝不因远端失联清空。
        let base = '';
        try { base = (XJ.getServer() || '').trim(); } catch (e2) { /* 忽略 */ }
        if (!base) return;
        this.state.fails++;
        if (this.state.fails >= 2 && this.state.conn !== 'off') {
          this.state.conn = 'off';
          window.dispatchEvent(new Event('xjsyncoffline'));
        }
      });
  },

  // 只推送 dirty 分区；服务器为各分区分配新 seq 后返回
  push() {
    const sections = {};
    const names = [];
    for (const name of Object.keys(this.parts)) {
      if (!this.parts[name].isDirty()) continue;
      const s = this.parts[name].read();
      sections[name] = { ver: s.ver || '', ts: s.ts || 0, data: s.data };
      names.push(name);
    }
    if (names.length === 0) return Promise.resolve();
    return fetch(this.api(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app: XJ.APP, sections: sections })
    }).then(r => {
      if (!r.ok) throw new Error('http ' + r.status);
      return r.json();
    }).then(res => {
      if (!res || !res.ok) throw new Error('bad response');
      this.state.on = true;
      this.state.fails = 0;
      if (this.state.conn !== 'on') this.online();
      for (const name of names) {
        if (res.seqs && res.seqs[name]) this.state.last[name] = res.seqs[name];
        this.parts[name].setDirty(false);
      }
    }).catch(() => { /* 推送失败静默：dirty 保留，网络恢复后由轮询补推 */ });
  },

  // 改动后延迟同步，合并短时间内的连续编辑；走 poll（先拉远端对账/合并再推），防并发覆盖
  pushSoon() {
    clearTimeout(this.state.pushTimer);
    this.state.pushTimer = setTimeout(() => this.poll(), 400);
  }
};
