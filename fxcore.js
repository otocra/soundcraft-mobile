/* Sound Craft Mobile：内蔵エフェクトの計算（Sound Craft の sc_dsp.py と同じ式。2026-12-22 第 2 段階）
   EQ（proeq）・コンプ（dyn）・クリスタル リバーブ（crystal）・モジュレーション ディレイ（moddelay）・トリム（trim）。
   AudioWorklet にも渡すため、関数 1 つの中に全部書く（FxCoreFactory.toString()）。 */
function FxCoreFactory(G) {
  "use strict";
  const PI2 = 6.283185307179586;
  const undb = (d) => Math.pow(10, d / 20);
  const coef = (ms, sr) => Math.exp(-1 / Math.max(1, ms * 0.001 * sr));
  const num = (v, d) => { const x = Number(v); return (v === undefined || v === null || isNaN(x)) ? d : x; };

  // ---------------------------------------------------------------- EQ
  const EQ_MAX = 18, FMIN = 20, FMAX = 20000, QMIN = 0.3, QMAX = 10;
  const EQ_SIMPLE = [[120, "lshelf"], [1000, "bell"], [6000, "hshelf"]];
  const EQ10 = [31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const SHAPES = ["bell", "lshelf", "hshelf", "lcut", "hcut"];
  const r1 = (v) => Math.round(v * 10) / 10, r2 = (v) => Math.round(v * 100) / 100;
  function eqDefault(mode) {
    if (mode === "detail") return EQ10.map((f) => [f, 0, 1.0, "bell"]);
    return EQ_SIMPLE.map(([f, sh]) => [f, 0, 0.7, sh]);
  }
  function eqClean(n, d) {
    let f, g, q, sh;
    try {
      f = Number(n[0]); g = Number(n[1]);
      q = n.length > 2 ? Number(n[2]) : d[2];
      sh = n.length > 3 && SHAPES.includes(n[3]) ? n[3] : d[3];
      if (isNaN(f) || isNaN(g) || isNaN(q)) return d.slice();
    } catch (e) { return d.slice(); }
    return [r1(Math.max(FMIN, Math.min(FMAX, f))), r1(Math.max(-EQ_MAX, Math.min(EQ_MAX, g))), r2(Math.max(QMIN, Math.min(QMAX, q))), sh];
  }
  function eqNodes(p) {
    const mode = p && p.mode === "detail" ? "detail" : "simple";
    const key = mode === "detail" ? "d" : "s";
    const base = eqDefault(mode);
    const v = (p && p[key]) || [];
    return base.map((d, i) => {
      const x = i < v.length ? v[i] : null;
      if (typeof x === "number") return eqClean([d[0], x, d[2], d[3]], d);
      if (Array.isArray(x)) return eqClean(x, d);
      return d.slice();
    });
  }
  function biquad(n, sr) {    // sc_dsp._biquad と同じ（RBJ）→ 行の並び [b0,b1,b2,1,a1,a2]
    let fc = Number(n[0]); const g = Number(n[1]), q = Number(n[2]), sh = n[3];
    fc = Math.min(fc, sr * 0.49);
    const w0 = 2 * Math.PI * fc / sr, cw = Math.cos(w0), sw = Math.sin(w0), al = sw / (2 * q);
    if (sh === "lcut" || sh === "hcut") {
      const b = sh === "lcut" ? [(1 + cw) / 2, -(1 + cw), (1 + cw) / 2] : [(1 - cw) / 2, 1 - cw, (1 - cw) / 2];
      const a = [1 + al, -2 * cw, 1 - al];
      const row = [b[0] / a[0], b[1] / a[0], b[2] / a[0], 1, a[1] / a[0], a[2] / a[0]];
      return [row, row.slice()];
    }
    if (Math.abs(g) < 0.05) return [];
    const A = Math.pow(10, g / 40);
    let b, a;
    if (sh === "lshelf") {
      const sa = 2 * Math.sqrt(A) * al;
      b = [A * ((A + 1) - (A - 1) * cw + sa), 2 * A * ((A - 1) - (A + 1) * cw), A * ((A + 1) - (A - 1) * cw - sa)];
      a = [(A + 1) + (A - 1) * cw + sa, -2 * ((A - 1) + (A + 1) * cw), (A + 1) + (A - 1) * cw - sa];
    } else if (sh === "hshelf") {
      const sa = 2 * Math.sqrt(A) * al;
      b = [A * ((A + 1) + (A - 1) * cw + sa), -2 * A * ((A - 1) + (A + 1) * cw), A * ((A + 1) + (A - 1) * cw - sa)];
      a = [(A + 1) - (A - 1) * cw + sa, 2 * ((A - 1) - (A + 1) * cw), (A + 1) - (A - 1) * cw - sa];
    } else {
      b = [1 + al * A, -2 * cw, 1 - al * A];
      a = [1 + al / A, -2 * cw, 1 - al / A];
    }
    return [[b[0] / a[0], b[1] / a[0], b[2] / a[0], 1, a[1] / a[0], a[2] / a[0]]];
  }
  function sosOf(nodes, sr) { let rows = []; for (const n of nodes) rows = rows.concat(biquad(n, sr)); return rows.length ? rows : null; }
  class Sos {         // 2 次の式の重なり（直接形 II 転置）、チャンネルごとに続きの状態
    constructor(ch) { this.ch = ch || 2; this.rows = null; this.z = null; }
    set(rows) {
      if (!rows) { this.rows = null; this.z = null; return; }
      if (!this.rows || this.rows.length !== rows.length) this.z = new Float64Array(rows.length * this.ch * 2);
      this.rows = rows;
    }
    run(c, x, n) {      // x：Float64Array（書きかえる）
      const R = this.rows; if (!R) return;
      const z = this.z;
      for (let s = 0; s < R.length; s++) {
        const r = R[s], b0 = r[0], b1 = r[1], b2 = r[2], a1 = r[4], a2 = r[5];
        const k = (s * this.ch + c) * 2;
        let z1 = z[k], z2 = z[k + 1];
        for (let i = 0; i < n; i++) {
          const v = x[i], o = b0 * v + z1;
          z1 = b1 * v - a1 * o + z2;
          z2 = b2 * v - a2 * o;
          x[i] = o;
        }
        z[k] = z1; z[k + 1] = z2;
      }
    }
    reset() { if (this.z) this.z.fill(0); }
  }
  class ProEQ {
    constructor(sr) { this.sr = sr; this.f = new Sos(2); this.key = null; this.out = 1; this.t = null; }
    set(p) {
      const nodes = eqNodes(p), od = num(p && p.out_db, 0);
      const key = JSON.stringify([nodes, od]);
      if (key === this.key) return;
      this.key = key; this.f.set(sosOf(nodes, this.sr)); this.out = undb(od);
    }
    process(L, R, n) {
      const t = this.t && this.t.length >= n ? this.t : (this.t = new Float64Array(Math.max(n, 512)));
      for (const [c, X] of [[0, L], [1, R]]) {
        for (let i = 0; i < n; i++) t[i] = X[i];
        this.f.run(c, t, n);
        const o = this.out;
        for (let i = 0; i < n; i++) X[i] = o !== 1 ? t[i] * o : t[i];
      }
    }
    reset() { this.f.reset(); }
  }

  // ---------------------------------------------------------------- コンプ
  class Dyn {
    constructor(sr) { this.sr = sr; this.gr = 0; this.p = {}; }
    set(p) { this.p = p || {}; }
    process(L, R, n) {
      const p = this.p, sr = this.sr;
      const thr = num(p.threshold_db, -18), ratio = Math.max(1, num(p.ratio, 3)), knee = num(p.knee_db, 6);
      const att = coef(num(p.attack_ms, 10), sr), rel = coef(num(p.release_ms, 120), sr);
      const makeup = num(p.makeup_db, 0), mix = num(p.mix, 100) / 100;
      const half = knee * 0.5, slope = 1 - 1 / ratio;
      let gr = this.gr;
      for (let i = 0; i < n; i++) {
        const l = L[i], r = R[i];
        const sc = Math.max(Math.abs(l), Math.abs(r));
        const lv = 20 * Math.log10(sc + 1e-9), over = lv - thr;
        let tgt;
        if (over <= -half) tgt = 0;
        else if (over >= half || knee <= 0) tgt = over * slope;
        else { const t = over + half; tgt = slope * t * t / (2 * knee); }
        if (tgt > gr) gr = tgt + (gr - tgt) * att; else gr = tgt + (gr - tgt) * rel;
        const g = Math.pow(10, (makeup - gr) / 20);
        L[i] = l * (1 - mix) + l * g * mix;
        R[i] = r * (1 - mix) + r * g * mix;
      }
      this.gr = gr;
    }
    reset() { this.gr = 0; }
  }

  // ---------------------------------------------------------------- トリム
  class Trim {
    constructor(sr) { this.p = {}; }
    set(p) { this.p = p || {}; }
    process(L, R, n) {
      const p = this.p, g = undb(num(p.gain_db, 0));
      const pl = num(p.phase_l, 0) >= 0.5 ? -1 : 1, pr = num(p.phase_r, 0) >= 0.5 ? -1 : 1, mu = num(p.mute, 0) >= 0.5 ? 0 : 1;
      for (let i = 0; i < n; i++) { L[i] = Math.fround(L[i] * g) * pl * mu; R[i] = Math.fround(R[i] * g) * pr * mu; }
    }
    reset() {}
  }

  // ---------------------------------------------------------------- モジュレーション ディレイ
  class ModDelay {
    constructor(sr) {
      this.sr = sr; this.p = {};
      this.Lb = Math.floor(sr * 2.6) + 16;
      this.buf = [new Float64Array(this.Lb), new Float64Array(this.Lb)];
      this.w = 0; this.ph = 0; this.lpz = [0, 0];
    }
    set(p) { this.p = p || {}; }
    process(L, R, n) {
      const p = this.p, sr = this.sr, Lb = this.Lb, buf = this.buf;
      let d = num(p.delay_ms, 375) * 0.001 * sr;
      d = Math.max(2, Math.min(Lb - 8, d));
      const off = num(p.lr_ms, 0) * 0.001 * sr;
      const dl = Math.max(2, Math.min(Lb - 8, d)), dr = Math.max(2, Math.min(Lb - 8, d + off));
      const fb = num(p.feedback, 35) / 100, mix = num(p.mix, 25) / 100;
      const modD = num(p.depth, 0) / 100 * 0.004 * sr, modInc = PI2 * num(p.rate_hz, 0.5) / sr;
      const lpA = Math.exp(-2 * Math.PI * num(p.lpf_hz, 8000) / sr), ping = num(p.ping, 0);
      let w = this.w, ph = this.ph;
      const lpz = this.lpz;
      for (let i = 0; i < n; i++) {
        ph += modInc;
        if (ph > PI2) ph -= PI2;
        const m = modD * Math.sin(ph);
        for (let c = 0; c < 2; c++) {
          const dd = (c === 0 ? dl : dr) + m * (c === 0 ? 1 : -1);
          let rp = w - dd;
          while (rp < 0) rp += Lb;
          const i0 = Math.floor(rp), fr = rp - i0;
          const v = buf[c][i0 % Lb] * (1 - fr) + buf[c][(i0 + 1) % Lb] * fr;
          lpz[c] = (1 - lpA) * v + lpA * lpz[c];
        }
        const o0 = lpz[0], o1 = lpz[1], xl = L[i], xr = R[i];
        if (ping > 0.5) { buf[0][w] = 0.5 * (xl + xr) + o1 * fb; buf[1][w] = o0 * fb; }
        else { buf[0][w] = xl + o0 * fb; buf[1][w] = xr + o1 * fb; }
        L[i] = xl * (1 - mix) + o0 * mix;
        R[i] = xr * (1 - mix) + o1 * mix;
        w += 1; if (w >= Lb) w = 0;
      }
      this.w = w; this.ph = ph;
    }
    reset() { this.buf[0].fill(0); this.buf[1].fill(0); this.lpz = [0, 0]; this.w = 0; this.ph = 0; }
  }

  // ---------------------------------------------------------------- クリスタル リバーブ
  const CV_ONSET_MS = [17, 24, 35, 52, 77], CV_T60_K = [0.912, 0.921, 1.0, 1.043, 1.12];
  const CV_END = [[0, 0], [500, 0.60], [1000, 0.98], [2500, 2.10], [5000, 3.83], [8000, 5.76], [10000, 7.0]];
  const CV_LINES_MS = [31.3, 37.1, 41.9, 47.3, 53.9, 59.1, 67.7, 73.3, 79.1, 83.9, 89.3, 97.1];
  const CV_AP_MS = [4.7, 3.6, 12.7, 9.3, 6.1, 15.1], CV_SHIMMER = [2, 3, 4];
  const TAPL = [1, -1, 1, -1, 1, -1, 1, -1].map((v) => v * 0.5), TAPR = [1, 1, -1, -1, 1, 1, -1, -1].map((v) => v * 0.5);
  const CV_LEVEL_DB = [-0.1, 0.1, 0.0, 0.9, 1.9], CV_T60_FIX = 1.17;
  const CV_HD = [[1000, 0.2], [3000, 0.28], [8000, 0.58], [15000, 0.80], [20000, 0.86]];
  function cvT60(endMs, si) {
    const e = Math.max(50, endMs);
    let t = null;
    for (let k = 0; k < CV_END.length - 1; k++) {
      const [a, ta] = CV_END[k], [b, tb] = CV_END[k + 1];
      if (e <= b) { t = ta + (tb - ta) * (e - a) / (b - a); break; }
    }
    if (t === null) t = CV_END[CV_END.length - 1][1] * e / CV_END[CV_END.length - 1][0];
    return Math.max(0.05, t * CV_T60_K[si]);
  }
  function onepoleForLoss(lossDb, f, sr) {
    if (lossDb <= 1e-4) return 0;
    const w = 2 * Math.PI * Math.min(f, sr * 0.45) / sr, target = undb(-lossDb);
    let lo = 0, hi = 0.999;
    for (let k = 0; k < 40; k++) {
      const a = (lo + hi) / 2;
      const re = 1 - a * Math.cos(w), im = a * Math.sin(w);
      const h = (1 - a) / Math.sqrt(re * re + im * im);
      if (h > target) lo = a; else hi = a;
    }
    return (lo + hi) / 2;
  }
  class Crystal {
    constructor(sr) {
      this.sr = sr; this.p = {}; this.key = null;
      const N = 8; this.N = N;
      this.L = Math.floor(sr * 0.25) + 64;
      this.lines = Array.from({ length: N }, () => new Float64Array(this.L));
      this.pos = new Int32Array(N); this.lens = new Float64Array(N); this.gains = new Float64Array(N);
      this.lpA = new Float64Array(N); this.lpZ = new Float64Array(N);
      this.modPh = Float64Array.from({ length: N }, (_, k) => k * 0.7853981); this.modInc = new Float64Array(N);
      this.apLen = new Int32Array(6); this.apW = Math.floor(sr * 0.04) + 8;
      this.apBuf = Array.from({ length: 6 }, () => new Float64Array(this.apW)); this.apPos = new Int32Array(6);
      this.PL = Math.floor(sr * 1.05) + 8; this.pre = new Float64Array(this.PL); this.pre2 = new Float64Array(this.PL); this.preW = 0;
      this.hpZ = new Float64Array(4);
      this.SL = Math.floor(sr * 0.2) + 8; this.shBuf = new Float64Array(this.SL); this.shPos = 0; this.shPh = 0;
      this.env = 0; this.gateG = 1;
      this.color = new Sos(2); this.side = new Sos(1);
      this.fb = new Float64Array(N); this.wL = null; this.wR = null;
      this.modD = 2; this.preN = 0; this.hpA = 0; this.shRate = 2; this.shAmt = 0; this.shN = Math.floor(0.05 * sr); this.inG = 0.3;
    }
    set(p) {
      this.p = p || {};
      const sr = this.sr;
      const kk = Object.keys(this.p).filter((k) => !["mix", "width", "duck", "gate_db", "freeze"].includes(k)).sort();
      const key = JSON.stringify(kk.map((k) => [k, this.p[k]]));
      if (key === this.key) return;
      this.key = key;
      let si = Math.round(num(p.size, 2)); si = Math.max(0, Math.min(4, si));
      const kSize = CV_ONSET_MS[si] / CV_ONSET_MS[2];
      const t60 = cvT60(num(p.decay_ms, 2500), si) * CV_T60_FIX;
      const kl = kSize < 1 ? Math.pow(kSize, 0.75) : Math.pow(kSize, 1.1);
      for (let k = 0; k < this.N; k++) {
        const len = Math.min(CV_LINES_MS[k] * kl * 0.001 * sr, this.L - 16);
        this.lens[k] = len;
        this.gains[k] = Math.pow(10, -3 * len / (t60 * sr));
      }
      const hd = Math.max(1000, Math.min(20000, num(p.damp_hi_hz, 15000))), lh = Math.log(hd);
      let ratio = CV_HD[CV_HD.length - 1][1];
      for (let k = 0; k < CV_HD.length - 1; k++) {
        const [a, ra] = CV_HD[k], [b, rb] = CV_HD[k + 1];
        if (hd <= b) { ratio = ra + (rb - ra) * (lh - Math.log(a)) / (Math.log(b) - Math.log(a)); break; }
      }
      ratio = Math.max(0.15, Math.min(1, ratio * 1.05));
      const lossS = 60 / (t60 * ratio) - 60 / t60;
      for (let k = 0; k < this.N; k++) this.lpA[k] = onepoleForLoss(lossS * this.lens[k] / sr, 4000, sr);
      const mod = num(p.mod, 50) / 100;
      this.modD = 2 + 14 * mod * (sr / 48000);
      for (let k = 0; k < this.N; k++) this.modInc[k] = 2 * Math.PI * (0.13 + 0.09 * k / this.N) * (0.3 + mod) / sr;
      for (let a = 0; a < 6; a++) {
        let ln = Math.max(8, Math.trunc(CV_AP_MS[a] * (0.6 + 0.4 * kSize) * 0.001 * sr));
        ln = Math.min(ln, this.apW - 1);
        this.apLen[a] = ln;
        this.apPos[a] = Math.min(this.apPos[a], ln - 1);
      }
      this.preN = Math.trunc(Math.min(1.0, num(p.predelay_ms, 0) * 0.001) * sr);
      this.hpA = Math.exp(-2 * Math.PI * num(p.damp_lo_hz, 110) / sr);
      const shi = Math.round(num(p.shimmer_up, 0));
      this.shRate = CV_SHIMMER[Math.max(0, Math.min(2, shi))];
      this.shAmt = num(p.shimmer, 0) / 100 * 0.45;
      this.shN = Math.trunc(0.05 * sr);
      const tone = num(p.tone, 15) / 100, spark = (num(p.sparkle, 50) - 50) / 50;
      this.color.set(sosOf([[150, -1.5, 0.7, "lshelf"], [700, -1.0, 0.6, "lshelf"], [3600, 2.6, 0.8, "bell"], [9000, -6.5, 0.7, "hshelf"],
                            [800, -3.5 * tone, 0.5, "lshelf"], [800, 3.0 * tone, 0.5, "hshelf"], [6000, 3.6 * spark, 0.7, "hshelf"]], sr));
      const sides = num(p.sides_hz, 160);
      this.side.set(sides > 21 ? sosOf([[sides, 0, 0.7, "lcut"]], sr).slice(0, 1) : null);
      this.inG = 0.30 / Math.sqrt(Math.max(0.3, t60 / (2.1 * CV_T60_FIX))) * undb(CV_LEVEL_DB[si] + 6.3);
    }
    process(XL, XR, n) {
      const p = this.p, sr = this.sr, N = this.N, L = this.L, lines = this.lines, PL = this.PL, SL = this.SL;
      if (!this.wL || this.wL.length < n) { this.wL = new Float64Array(Math.max(n, 512)); this.wR = new Float64Array(Math.max(n, 512)); }
      const oL = this.wL, oR = this.wR;
      const gateDb = num(p.gate_db, -80), gateThr = gateDb > -79.5 ? undb(gateDb) : 0;
      const envA = coef(250, sr), duck = num(p.duck, 0) / 100 * 0.85, gateRel = coef(num(p.gate_rel_ms, 200), sr);
      const freeze = num(p.freeze, 0) >= 0.5 ? 1 : 0, inG = this.inG, apG = 0.62, twoN = 2 / N;
      const fb = this.fb, hpZ = this.hpZ, hpA = this.hpA;
      let preW = this.preW, shPos = this.shPos, shPh = this.shPh;
      for (let i = 0; i < n; i++) {
        const xin = 0.5 * (XL[i] + XR[i]), xsd = 0.5 * (XL[i] - XR[i]);
        const ax = Math.abs(xin) + Math.abs(xsd);
        if (ax > this.env) this.env = ax; else this.env = ax + (this.env - ax) * envA;
        this.pre[preW] = xin; this.pre2[preW] = xsd;
        let rd = preW - this.preN; if (rd < 0) rd += PL;
        let s = this.pre[rd], sd = this.pre2[rd] * inG;
        if (freeze > 0.5) sd = 0;
        preW += 1; if (preW >= PL) preW = 0;
        hpZ[0] = hpA * (hpZ[0] + s - hpZ[1]); hpZ[1] = s;
        const s2 = hpZ[0];
        hpZ[2] = hpA * (hpZ[2] + s2 - hpZ[3]); hpZ[3] = s2;
        s = hpZ[2] * inG;
        if (this.shAmt > 0) {
          this.shBuf[shPos] = i > 0 ? oL[i - 1] * 0.5 + oR[i - 1] * 0.5 : this.shBuf[((shPos - 1) % SL + SL) % SL];
          let shv = 0;
          for (let k = 0; k < 2; k++) {
            let ph = shPh + 0.5 * k; ph = ph - Math.floor(ph);
            const dly = ph * this.shN;
            let rp = shPos - dly - 2; while (rp < 0) rp += SL;
            const i0 = Math.floor(rp), fr = rp - i0;
            const v = this.shBuf[i0 % SL] * (1 - fr) + this.shBuf[(i0 + 1) % SL] * fr;
            const wv = Math.sin(Math.PI * ph);
            shv += v * wv * wv;
          }
          shPh -= (this.shRate - 1) / this.shN; if (shPh < 0) shPh += 1;
          shPos += 1; if (shPos >= SL) shPos = 0;
          s += shv * this.shAmt;
        }
        if (freeze > 0.5) s = 0;
        for (let a = 0; a < 6; a++) {
          const ln = this.apLen[a], buf = this.apBuf[a];
          let pp = this.apPos[a];
          const dv = buf[pp], v = s + apG * dv;
          buf[pp] = v; s = dv - apG * v;
          pp += 1; if (pp >= ln) pp = 0;
          this.apPos[a] = pp;
        }
        let ssum = 0;
        for (let k = 0; k < N; k++) {
          this.modPh[k] += this.modInc[k];
          if (this.modPh[k] > PI2) this.modPh[k] -= PI2;
          const d = this.lens[k] + this.modD * Math.sin(this.modPh[k]);
          let rp = this.pos[k] - d; while (rp < 0) rp += L;
          const i0 = Math.floor(rp), fr = rp - i0;
          let v = lines[k][i0 % L] * (1 - fr) + lines[k][(i0 + 1) % L] * fr;
          if (freeze < 0.5) { this.lpZ[k] = (1 - this.lpA[k]) * v + this.lpA[k] * this.lpZ[k]; v = this.lpZ[k] * this.gains[k]; }
          fb[k] = v; ssum += v;
        }
        let ol = 0, or = 0;
        for (let k = 0; k < N; k++) { ol += fb[k] * TAPL[k]; or += fb[k] * TAPR[k]; }
        let gg = 1;
        if (duck > 0) { let e = this.env * 4; if (e > 1) e = 1; gg *= 1 - duck * e; }
        if (gateThr > 0) { if (this.env > gateThr) this.gateG = 1; else this.gateG *= gateRel; gg *= this.gateG; }
        oL[i] = ol * gg; oR[i] = or * gg;
        const hh = ssum * twoN;
        for (let k = 0; k < N; k++) {
          let w = this.pos[k];
          lines[k][w] = fb[k] - hh + s + (k % 2 === 0 ? sd : -sd);
          w += 1; if (w >= L) w = 0;
          this.pos[k] = w;
        }
      }
      this.preW = preW; this.shPos = shPos; this.shPh = shPh;
      this.color.run(0, oL, n); this.color.run(1, oR, n);
      const w = num(p.width, 0) / 100, mix = num(p.mix, 30) / 100;
      if (!this.sd || this.sd.length < n) this.sd = new Float64Array(Math.max(n, 512));
      const sdb = this.sd;
      for (let i = 0; i < n; i++) sdb[i] = 0.5 * (oL[i] - oR[i]);
      if (this.side.rows) this.side.run(0, sdb, n);
      const k = 1 + (w > 0 ? 0.8 * w : w);
      for (let i = 0; i < n; i++) {
        const m = 0.5 * (oL[i] + oR[i]), sv = sdb[i] * k;
        XL[i] = XL[i] * (1 - mix) + (m + sv) * mix;
        XR[i] = XR[i] * (1 - mix) + (m - sv) * mix;
      }
    }
    reset() {
      for (const l of this.lines) l.fill(0);
      this.lpZ.fill(0); for (const b of this.apBuf) b.fill(0);
      this.pre.fill(0); this.pre2.fill(0); this.hpZ.fill(0); this.shBuf.fill(0);
      this.env = 0; this.gateG = 1; this.color.reset(); this.side.reset();
      for (let k = 0; k < this.N; k++) { this.modPh[k] = k * 0.7853981; this.pos[k] = 0; }
      this.apPos.fill(0); this.shPos = 0; this.shPh = 0; this.preW = 0;
    }
  }

  const KINDS = { proeq: ProEQ, dyn: Dyn, trim: Trim, moddelay: ModDelay, crystal: Crystal };
  // 1 つのトラックのインサートの並び：[{type, on, p}]。音（Float32Array の L・R）を書きかえる
  class Chain {
    constructor(sr) { this.sr = sr; this.fx = []; this.sig = []; }
    set(list) {
      list = list || [];
      const fx = [], sig = [];
      for (let i = 0; i < list.length; i++) {
        const it = list[i];
        const old = this.fx[i] && this.sig[i] && this.sig[i].type === it.type ? this.fx[i] : null;
        const o = old || (KINDS[it.type] ? new KINDS[it.type](this.sr) : null);
        if (o) o.set(it.p || {});
        fx.push(o); sig.push({ type: it.type, on: it.on !== false });
      }
      this.fx = fx; this.sig = sig;
    }
    get empty() { return !this.fx.some((o, i) => o && this.sig[i].on); }
    process(L, R, n) {
      for (let i = 0; i < this.fx.length; i++) {
        const o = this.fx[i];
        if (o && this.sig[i].on) {
          o.process(L, R, n);
          for (let k = 0; k < n; k++) { L[k] = Math.fround(L[k]); R[k] = Math.fround(R[k]); }
        }
      }
    }
    reset() { for (const o of this.fx) if (o) o.reset(); }
  }
  G.SCFX = { Chain, KINDS, eqNodes, eqDefault, biquad };
  return G.SCFX;
}
if (typeof globalThis !== "undefined" && typeof module === "undefined") FxCoreFactory(globalThis);
if (typeof module !== "undefined") module.exports = FxCoreFactory;
