// ===== 小家庭 · 统一 seq 同步引擎（宿主公共层） =====
// 蓝本：time-calendar js/storage.js 的 Cloud（seq 分区协议，2026-12-21 上线版）。
// 所有模块页面（同 origin）通过 <script src="../../js/sync.js"> 引入本文件，
// 用 XJSync.register('<模块前缀>.<分区名>', part) 注册分区；服务器地址统一读
// XJ.getServer()（xj_server），模块内不再各自配置。
// 分区命名约定：cal.*（时光日历）/ tree.*（小家族）/ 后续 <前缀>.*，防止互相覆盖。
window.XJSync = {
  state: { on: false, last: {}, pushTimer: null },
  parts: {},      // 分区注册表：name -> { read, write, isDirty, setDirty, isEmpty }
  onChange: null, // 任一分区被远端更新后的回调（各页面自行指向刷新函数）

  api() {
    const s = XJ.getServer();
    return (s ? s : '') + '/api/data';
  },

  // 设置页「测试连接」：拉取一次并返回 { ok, err }
  test() {
    return fetch(this.api(), { cache: 'no-store' })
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

  register(name, part) {
    this.parts[name] = part;
    this.state.last[name] = 0; // 0 = 尚未见过该分区的远端版本
  },

  // 标记分区有未同步改动（模块写入/备份导入后调用），等待防抖推送
  markDirty(name) {
    const part = this.parts[name];
    if (!part) return;
    part.setDirty(true);
    this.pushSoon();
  },

  // 启动接入：先拉一次；此后 15 秒轮询 + 窗口聚焦/切回时拉取。
  // 仅模块页面调用（主页无业务分区，不轮询）。
  init() {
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
        const sections = remote.sections || {};
        let needPush = false;
        let changed = false;
        for (const name of Object.keys(this.parts)) {
          const part = this.parts[name];
          const sec = sections[name];
          const rseq = sec && sec.seq ? sec.seq : 0;
          const dirty = part.isDirty();
          const firstSeen = this.state.last[name] === 0;
          const localEmpty = part.isEmpty(part.read().data);
          // 无变化则跳过；但"首次接入且本地有存量"例外（需迁移上传）
          if (rseq === this.state.last[name] && !dirty && !(firstSeen && !localEmpty)) continue;
          this.state.last[name] = rseq;
          if (dirty) {
            needPush = true; // 本地有未推送改动：以本地为准，稍后上传覆盖远端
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
      .catch(() => { /* 无服务端或网络异常：保持本地模式，等待下个周期 */ });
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
      for (const name of names) {
        if (res.seqs && res.seqs[name]) this.state.last[name] = res.seqs[name];
        this.parts[name].setDirty(false);
      }
    }).catch(() => { /* 推送失败静默：dirty 保留，网络恢复后由轮询补推 */ });
  },

  // 改动后延迟推送，合并短时间内的连续编辑
  pushSoon() {
    clearTimeout(this.state.pushTimer);
    this.state.pushTimer = setTimeout(() => this.push(), 400);
  }
};
