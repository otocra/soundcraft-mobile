/* Sound Craft Mobile：音を混ぜる計算（Sound Craft の sc_mix.process・_route と同じ決まり）。
   画面のスレッド（ScriptProcessor のとき）と AudioWorklet の両方で使うので、ほかのファイルに頼らない
   （エフェクトの計算 fxcore.js の SCFX だけ使う。AudioWorklet には両方を文字にして渡す）。
   第 2 段階（2026-12-22）：内蔵エフェクトのトラックは「エフェクトの前の音」をもらってアプリで計算し、
   センド・バス・Aux も家と同じ順に計算する（つまみ・センドの量を外で動かせる）。 */
function MixCoreFactory(G) {
  "use strict";
  function dbToGain(db) { return db <= -144 ? 0 : Math.pow(10, db / 20); }
  function panGains(p) {
    const a = (p + 1) * 0.25 * Math.PI;
    return [Math.cos(a) * Math.SQRT2, Math.sin(a) * Math.SQRT2];
  }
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
  function stepAt(xs, ys, t) {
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
      this.loop = null;
      this.data = new Map();
      this.meters = new Float32Array(0);
      this.mpeak = 0;
      this.under = 0;
      this.scratch = null;
      this.mchain = null;
      this.buses = [];
      this.liveAux = new Set();
    }
    setup(info) {
      this.chunk = info.chunk;
      this.length = info.length;
      const FX = G.SCFX;
      this.tracks = info.tracks.map((t) => {
        const a = t.auto || null;
        const auto = a ? {} : null;
        if (a) {
          for (const k of Object.keys(a)) {
            const pts = a[k];
            auto[k] = [Float64Array.from(pts.map((p) => p[0])), Float64Array.from(pts.map((p) => p[1]))];
          }
        }
        const live = !!t.live && FX;
        return { id: t.id, ch: t.ch, aux: t.kind === "aux", out: t.out || "master", input: t.input || null, auto0: auto && Object.keys(auto).length ? auto : null,
                 autoKey: "", edits: null, editsKey: "",
                 has: (t.chunks || []).map((c) => !!c), live: !!live, chain: live ? new FX.Chain(this.sr) : null,
                 auto: auto && Object.keys(auto).length ? auto : null, sends: [],
                 audible: true, g: 1, gl: 1, gr: 1, pl: 1, pr: 1, hint: [0, 0] };
      });
      this.buses = (info.buses || []).map((b) => b.id);
      // Aux のうち、アプリで計算するもの（その入口のバスへ、センド・バスへの出口を足す）
      this.liveAux = new Set(this.tracks.filter((t) => t.aux && t.live && t.input).map((t) => t.input));
      this.mchain = (info.master && info.master.live && FX) ? new FX.Chain(this.sr) : null;
      this.meters = new Float32Array(this.tracks.length);
      this.data.clear();
      this.pos = 0;
      this.playing = false;
    }
    // m.tracks：[{vol_db, pan, mute, solo, sends:[{bus,db,pre,on}], fx:[{type,on,p}]}]（setup と同じ並び）、m.master_db、m.master_fx
    setMix(m) {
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
        t.trimG = dbToGain(s.trim || 0);          // 音量の線をずらす量（第 3 段階）
        const pg = panGains(s.pan);
        t.pl = pg[0]; t.pr = pg[1];
        t.gl = t.g * pg[0]; t.gr = t.g * pg[1];
        t.sends = (s.sends || []).filter((x) => x.on !== false && x.bus && this.liveAux.has(x.bus))
          .map((x) => ({ bus: x.bus, g: dbToGain(x.db), pre: !!x.pre }));
        if (t.chain) t.chain.set(s.fx || []);
        // 外で直した線（s.autoline：{vol:[[位置, 倍率]], pan:[[位置, 値]]}。位置は鳴らす周波数のサンプル）
        const ak = s.autoline ? JSON.stringify(s.autoline) : "";
        if (ak !== t.autoKey) {
          t.autoKey = ak;
          const a = Object.assign({}, t.auto0 || {});
          if (s.autoline) for (const k of Object.keys(s.autoline)) {
            const pts = s.autoline[k];
            if (pts && pts.length) a[k] = [Float64Array.from(pts.map((p) => p[0])), Float64Array.from(pts.map((p) => p[1]))];
            else delete a[k];
          }
          t.auto = Object.keys(a).length ? a : null;
        }
        // 波形の編集（s.edits：[[始め, 終わり, 種類, dB]]）
        const ek = s.edits && s.edits.length ? JSON.stringify(s.edits) : "";
        if (ek !== t.editsKey) { t.editsKey = ek; t.edits = ek ? s.edits.map((e) => ({ a: e[0], b: e[1], op: e[2], g: dbToGain(e[3] || 0) })) : null; }
      });
      this.master = dbToGain(m.master_db);
      if (this.mchain) this.mchain.set(m.master_fx || []);
    }
    key(ti, ci) { return ti * 100000 + ci; }
    put(ti, ci, chs) { this.data.set(this.key(ti, ci), chs); }
    keep(list) {
      const ok = new Set(list);
      for (const k of Array.from(this.data.keys())) if (!ok.has(k % 100000)) this.data.delete(k);
    }
    // このトラックを計算するか：マスターへ出る、アプリで計算する Aux へ出る・送る
    used(t) {
      if (!t.audible) return false;
      if (t.aux) return !t.live || !!t.input || true;
      if (t.out === "master") return true;
      if (this.liveAux.has(t.out)) return true;
      return t.sends.length > 0;
    }
    readyAt(pos) {
      const ci = Math.floor(pos / this.chunk);
      for (let i = 0; i < this.tracks.length; i++) {
        const t = this.tracks[i];
        if (!this.used(t) || !t.has[ci]) continue;
        if (!this.data.has(this.key(i, ci))) return false;
      }
      return true;
    }
    resetFx() {
      for (const t of this.tracks) if (t.chain) t.chain.reset();
      if (this.mchain) this.mchain.reset();
    }
    seek(p) { this.pos = Math.max(0, Math.min(this.length, Math.floor(p))); this.waiting = this.playing; this.resetFx(); }
    play() { if (this.pos >= this.length) this.pos = this.loop ? this.loop[0] : 0; this.playing = true; this.waiting = true; this.resetFx(); }
    stop() { this.playing = false; this.waiting = false; }
    _scr(n) {
      if (!this.scratch || this.scratch.g.length < n) {
        this.scratch = { g: new Float32Array(n), l: new Float32Array(n), r: new Float32Array(n),
                         xl: new Float32Array(n), xr: new Float32Array(n), yl: new Float32Array(n), yr: new Float32Array(n) };
      }
      return this.scratch;
    }
    _autoGains(t, start, n) {
      const A = t.auto, S = this._scr(n);
      let hv = 0, hp = 0;
      for (let k = 0; k < n; k++) {
        const tt = start + k;
        let g;
        if (A.vol) { const r = interpAt(A.vol[0], A.vol[1], tt, hv); g = r[0] * (t.trimG || 1); hv = r[1]; } else g = t.g;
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
    // 波形の編集：家のクリップの直し（消す・クリップゲイン・フェード）と同じ倍率を、エフェクトの前の音にかける
    _edits(t, xl, xr, seg, pos) {
      for (const e of t.edits) {
        const k0 = Math.max(0, e.a - pos), k1 = Math.min(seg, e.b - pos);
        if (k1 <= k0) continue;
        const L = Math.max(1, e.b - e.a);
        for (let k = k0; k < k1; k++) {
          let g;
          if (e.op === "silence") g = 0;
          else if (e.op === "gain") g = e.g;
          else if (e.op === "fadein") g = Math.fround(Math.sin(Math.min(1, (pos + k - e.a) / L) * Math.PI / 2));
          else if (e.op === "fadeout") g = Math.fround(Math.sin((1 - Math.min(1, (pos + k - e.a) / L)) * Math.PI / 2));
          else g = 1;
          xl[k] *= g; xr[k] *= g;
        }
      }
    }
    // 1 本分：x（インサートのあと）→ センド（前）→ フェーダー・PAN → センド（あと）→ 出口
    _route(i, t, xl, xr, seg, pos, outL, outR, done, bus) {
      const S = this._scr(seg);
      for (const s of t.sends) if (s.pre) { const b = bus(s.bus); for (let k = 0; k < seg; k++) { b[0][k] += xl[k] * s.g; b[1][k] += xr[k] * s.g; } }
      const yl = S.yl, yr = S.yr;
      if (t.auto) {
        const A = this._autoGains(t, pos, seg);
        for (let k = 0; k < seg; k++) { yl[k] = xl[k] * A.l[k]; yr[k] = xr[k] * A.r[k]; }
      } else {
        for (let k = 0; k < seg; k++) { yl[k] = xl[k] * t.gl; yr[k] = xr[k] * t.gr; }
      }
      for (const s of t.sends) if (!s.pre) { const b = bus(s.bus); for (let k = 0; k < seg; k++) { b[0][k] += yl[k] * s.g; b[1][k] += yr[k] * s.g; } }
      let pk = this.meters[i];
      for (let k = 0; k < seg; k++) { const m = Math.max(Math.abs(yl[k]), Math.abs(yr[k])); if (m > pk) pk = m; }
      this.meters[i] = pk;
      if (!t.aux && t.out !== "master") {
        if (this.liveAux.has(t.out)) { const b = bus(t.out); for (let k = 0; k < seg; k++) { b[0][k] += yl[k]; b[1][k] += yr[k]; } }
        return;                        // 計算しない Aux のバス：家で作った Aux の音に入っている
      }
      for (let k = 0; k < seg; k++) { outL[done + k] += yl[k]; outR[done + k] += yr[k]; }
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
        const S = this._scr(seg);
        const busMap = new Map();
        const bus = (id) => { let b = busMap.get(id); if (!b) { b = [new Float32Array(seg), new Float32Array(seg)]; busMap.set(id, b); } return b; };
        const xl = S.xl.subarray(0, seg), xr = S.xr.subarray(0, seg);
        // ふつうのトラック
        for (let i = 0; i < this.tracks.length; i++) {
          const t = this.tracks[i];
          if (t.aux || !this.used(t)) continue;
          let got = false;
          if (t.has[ci]) {
            const chs = this.data.get(this.key(i, ci));
            if (!chs) { this.under++; }
            else {
              const a = chs[0], b = chs[1] || chs[0];
              const lim = Math.max(0, Math.min(seg, a.length - off, b.length - off));
              for (let k = 0; k < seg; k++) { xl[k] = k < lim ? a[off + k] : 0; xr[k] = k < lim ? b[off + k] : 0; }
              got = true;
            }
          }
          if (!got) {
            if (!(t.chain && !t.chain.empty)) continue;     // 音がない所：響きの残りがあるエフェクトのときだけ計算
            xl.fill(0); xr.fill(0);
          } else if (t.edits) this._edits(t, xl, xr, seg, this.pos);
          if (t.chain) t.chain.process(xl, xr, seg);
          this._route(i, t, xl, xr, seg, this.pos, L, R, done, bus);
        }
        // Aux
        for (let i = 0; i < this.tracks.length; i++) {
          const t = this.tracks[i];
          if (!t.aux || !t.audible) continue;
          if (t.live) {
            const src = t.input ? busMap.get(t.input) : null;
            for (let k = 0; k < seg; k++) { xl[k] = src ? src[0][k] : 0; xr[k] = src ? src[1][k] : 0; }
            if (t.chain) t.chain.process(xl, xr, seg);
          } else {
            if (!t.has[ci]) continue;
            const chs = this.data.get(this.key(i, ci));
            if (!chs) { this.under++; continue; }
            const a = chs[0], b = chs[1] || chs[0];
            const lim = Math.max(0, Math.min(seg, a.length - off, b.length - off));
            for (let k = 0; k < seg; k++) { xl[k] = k < lim ? a[off + k] : 0; xr[k] = k < lim ? b[off + k] : 0; }
          }
          const keep = t.sends; t.sends = [];          // Aux から Aux へのセンドは使わない（家と同じ：Aux は最後）
          this._route(i, t, xl, xr, seg, this.pos, L, R, done, bus);
          t.sends = keep;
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
      if (this.mchain && !this.mchain.empty) this.mchain.process(L, R, n);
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
