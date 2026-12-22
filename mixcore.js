/* Sound Craft Mobile：音を混ぜる計算（Sound Craft の sc_mix._route と同じ決まり）。
   画面のスレッド（ScriptProcessor のとき）と AudioWorklet の両方で使うので、ほかのファイルに頼らない。
   MixCoreFactory.toString() を AudioWorklet に渡すため、関数 1 つの中に全部書く。 */
function MixCoreFactory(G) {
  "use strict";
  function dbToGain(db) { return db <= -144 ? 0 : Math.pow(10, db / 20); }
  function panGains(p) {
    const a = (p + 1) * 0.25 * Math.PI;
    return [Math.cos(a) * Math.SQRT2, Math.sin(a) * Math.SQRT2];
  }
  // 線（オートメーション）：xs は位置（サンプル）、ys は値。np.interp と同じ（端はそのまま伸ばす）
  function interpAt(xs, ys, t, hint) {
    const n = xs.length;
    if (t <= xs[0]) return [ys[0], 0];
    if (t >= xs[n - 1]) return [ys[n - 1], n - 1];
    let i = hint || 0;
    if (i >= n - 1 || xs[i] > t) i = 0;
    while (i < n - 2 && xs[i + 1] <= t) i++;
    const x0 = xs[i], x1 = xs[i + 1];
    const f = x1 > x0 ? (t - x0) / (x1 - x0) : 0;
    return [ys[i] + (ys[i + 1] - ys[i]) * f, i];
  }
  function stepAt(xs, ys, t) {      // np.searchsorted(side="right") - 1
    let lo = 0, hi = xs.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (xs[m] <= t) lo = m + 1; else hi = m; }
    const i = lo - 1;
    return i < 0 ? ys[0] : ys[Math.min(i, ys.length - 1)];
  }

  class MixCore {
    constructor(sr) {
      this.sr = sr;
      this.tracks = [];
      this.master = 1;
      this.pos = 0;
      this.playing = false;
      this.waiting = false;
      this.chunk = 1;
      this.length = 0;
      this.loop = null;           // [始め, 終わり]（サンプル）
      this.data = new Map();      // キー（トラック × 100000 + かたまり）→ [L, R]
      this.meters = new Float32Array(0);
      this.mpeak = 0;
      this.under = 0;
      this.scratch = null;
    }
    setup(info) {
      this.chunk = info.chunk;
      this.length = info.length;
      this.tracks = info.tracks.map((t) => {
        const a = t.auto || null;
        const auto = a ? {} : null;
        if (a) {
          for (const k of Object.keys(a)) {
            const pts = a[k];
            auto[k] = [Float64Array.from(pts.map((p) => p[0])), Float64Array.from(pts.map((p) => p[1]))];
          }
        }
        return { ch: t.ch, aux: t.kind === "aux", out: t.out || "master", has: t.chunks.map((c) => !!c),
                 auto: auto && Object.keys(auto).length ? auto : null,
                 audible: true, g: 1, gl: 1, gr: 1, pl: 1, pr: 1, hint: [0, 0] };
      });
      this.meters = new Float32Array(this.tracks.length);
      this.data.clear();
      this.pos = 0;
      this.playing = false;
    }
    setMix(m) {   // m.tracks：[{vol_db, pan, mute, solo}]（setup と同じ並び）、m.master_db
      const T = this.tracks;
      let anySolo = false, anyAuxSolo = false;
      T.forEach((t, i) => { const s = m.tracks[i]; if (s.solo) { if (t.aux) anyAuxSolo = true; else anySolo = true; } });
      T.forEach((t, i) => {
        const s = m.tracks[i];
        const autoMute = t.auto && t.auto.mute;
        if (s.mute && !autoMute) t.audible = false;
        else if (t.aux) t.audible = !anyAuxSolo || s.solo;
        else t.audible = !anySolo || s.solo;
        t.g = dbToGain(s.vol_db);
        const pg = panGains(s.pan);
        t.pl = pg[0]; t.pr = pg[1];
        t.gl = t.g * pg[0]; t.gr = t.g * pg[1];
      });
      this.master = dbToGain(m.master_db);
    }
    key(ti, ci) { return ti * 100000 + ci; }
    put(ti, ci, chs) { this.data.set(this.key(ti, ci), chs); }
    keep(list) {   // 残すかたまりの番号の集まり（それ以外は捨てる）
      const ok = new Set(list);
      for (const k of Array.from(this.data.keys())) if (!ok.has(k % 100000)) this.data.delete(k);
    }
    mixed(t) {     // 第 1 段階：マスターに出るトラックだけ（バスへ出るトラックの音は Aux の音に入っている）
      return t.audible && t.out === "master";
    }
    readyAt(pos) {
      const ci = Math.floor(pos / this.chunk);
      for (let i = 0; i < this.tracks.length; i++) {
        const t = this.tracks[i];
        if (!this.mixed(t) || !t.has[ci]) continue;
        if (!this.data.has(this.key(i, ci))) return false;
      }
      return true;
    }
    seek(p) { this.pos = Math.max(0, Math.min(this.length, Math.floor(p))); this.waiting = this.playing; }
    play() { if (this.pos >= this.length) this.pos = this.loop ? this.loop[0] : 0; this.playing = true; this.waiting = true; }
    stop() { this.playing = false; this.waiting = false; }
    _scr(n) {
      if (!this.scratch || this.scratch.g.length < n) {
        this.scratch = { g: new Float32Array(n), l: new Float32Array(n), r: new Float32Array(n) };
      }
      return this.scratch;
    }
    _autoGains(t, start, n) {   // sc_ptedit.auto_block と同じ
      const A = t.auto, S = this._scr(n);
      let hv = 0, hp = 0;
      for (let k = 0; k < n; k++) {
        const tt = start + k;
        let g;
        if (A.vol) { const r = interpAt(A.vol[0], A.vol[1], tt, hv); g = r[0]; hv = r[1]; } else g = t.g;
        if (A.mute) g *= 1 - stepAt(A.mute[0], A.mute[1], tt);
        let l = t.pl, rr = t.pr;
        if (A.pan) {
          const r = interpAt(A.pan[0], A.pan[1], tt, hp); hp = r[1];
          const a = (r[0] + 1) * 0.25 * Math.PI;
          l = Math.cos(a) * Math.SQRT2; rr = Math.sin(a) * Math.SQRT2;
        }
        S.l[k] = g * l; S.r[k] = g * rr;
      }
      return S;
    }
    process(L, R, n) {
      L.fill(0); R.fill(0);
      for (let i = 0; i < this.meters.length; i++) this.meters[i] = 0;
      if (!this.playing) return false;
      if (this.waiting) {
        if (!this.readyAt(this.pos)) return false;
        this.waiting = false;
      }
      let done = 0;
      let mp = 0;
      while (done < n && this.playing) {
        const ci = Math.floor(this.pos / this.chunk);
        const off = this.pos - ci * this.chunk;
        let seg = Math.min(n - done, this.chunk - off, this.length - this.pos);
        if (this.loop && this.pos < this.loop[1]) seg = Math.min(seg, this.loop[1] - this.pos);
        if (seg <= 0) { this.playing = false; break; }
        for (let i = 0; i < this.tracks.length; i++) {
          const t = this.tracks[i];
          if (!this.mixed(t) || !t.has[ci]) continue;
          const chs = this.data.get(this.key(i, ci));
          if (!chs) { this.under++; continue; }
          const a = chs[0], b = chs[1] || chs[0];
          const lim = Math.max(0, Math.min(seg, a.length - off, b.length - off));   // 周波数を変えて読んだときの端
          let pk = this.meters[i];
          if (t.auto) {
            const S = this._autoGains(t, this.pos, seg);
            for (let k = 0; k < lim; k++) {
              const yl = a[off + k] * S.l[k], yr = b[off + k] * S.r[k];
              L[done + k] += yl; R[done + k] += yr;
              const m = Math.max(Math.abs(yl), Math.abs(yr)); if (m > pk) pk = m;
            }
          } else {
            const gl = t.gl, gr = t.gr;
            for (let k = 0; k < lim; k++) {
              const yl = a[off + k] * gl, yr = b[off + k] * gr;
              L[done + k] += yl; R[done + k] += yr;
              const m = Math.max(Math.abs(yl), Math.abs(yr)); if (m > pk) pk = m;
            }
          }
          this.meters[i] = pk;
        }
        done += seg;
        this.pos += seg;
        if (this.loop && this.pos >= this.loop[1]) {
          this.pos = this.loop[0];
          if (!this.readyAt(this.pos)) { this.waiting = true; break; }
        } else if (this.pos >= this.length) {
          this.playing = false;
        }
      }
      const g = this.master;
      for (let k = 0; k < n; k++) {
        L[k] *= g; R[k] *= g;
        const m = Math.max(Math.abs(L[k]), Math.abs(R[k])); if (m > mp) mp = m;
      }
      this.mpeak = Math.max(this.mpeak, mp);
      return true;
    }
  }
  G.MixCore = MixCore;
  G.SCM = { dbToGain, panGains };
  return MixCore;
}
if (typeof globalThis !== "undefined" && typeof module === "undefined") MixCoreFactory(globalThis);
if (typeof module !== "undefined") module.exports = MixCoreFactory;
