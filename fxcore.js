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
          if (z1 > -1e-30 && z1 < 1e-30) z1 = 0;     // sc_dsp と同じ：とても小さい数は 0 に
          if (z2 > -1e-30 && z2 < 1e-30) z2 = 0;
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
        hpZ[0] = hpA * (hpZ[0] + s - hpZ[1]); if (hpZ[0] > -1e-30 && hpZ[0] < 1e-30) hpZ[0] = 0; hpZ[1] = s;
        const s2 = hpZ[0];
        hpZ[2] = hpA * (hpZ[2] + s2 - hpZ[3]); if (hpZ[2] > -1e-30 && hpZ[2] < 1e-30) hpZ[2] = 0; hpZ[3] = s2;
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
          const dv = buf[pp];
          let v = s + apG * dv; if (v > -1e-30 && v < 1e-30) v = 0;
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
          if (freeze < 0.5) {
            let z = (1 - this.lpA[k]) * v + this.lpA[k] * this.lpZ[k]; if (z > -1e-30 && z < 1e-30) z = 0;
            this.lpZ[k] = z; v = z * this.gains[k];
          }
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
          let lv = fb[k] - hh + s + (k % 2 === 0 ? sd : -sd); if (lv > -1e-30 && lv < 1e-30) lv = 0;
          lines[k][w] = lv;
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

  // ================================================================ 第 3 段階（2026-12-23）：残りの内蔵エフェクト
  // どれも Sound Craft の Python（sc_dsp・sc_bassamp・sc_gtramp・sc_cabmic・sc_drumpre・sc_studio・sc_plugsub・sc_pedals）と同じ式。
  const tanh = Math.tanh, abs = Math.abs, sqrt = Math.sqrt, log10 = Math.log10, sin = Math.sin, cos = Math.cos, exp = Math.exp;
  const PI = Math.PI;
  const k10 = (v) => (Number(v) - 5) / 5;
  function grow(o, key, n) { let b = o[key]; if (!b || b.length < n) b = o[key] = new Float64Array(Math.max(n, 256)); return b; }
  function grow32(o, key, n) { let b = o[key]; if (!b || b.length < n) b = o[key] = new Float32Array(Math.max(n, 256)); return b; }
  function sosN(nodes, sr) { return sosOf(nodes.filter((x) => x), sr); }
  class St {            // sc_bassamp._Stage（ステレオの sos）
    constructor() { this.s = new Sos(2); }
    set(rows) { this.s.set(rows); }
    get on() { return !!this.s.rows; }
    run(A, B, n) { if (this.s.rows) { this.s.run(0, A, n); this.s.run(1, B, n); } }
    reset() { this.s.reset(); }
  }
  const pkey = (p) => JSON.stringify(Object.keys(p || {}).sort().map((k) => [k, p[k]]));
  // Python の _comp_kernel（コンプ。sat は歪み）。A・B：Float64Array（書きかえる）、sc：検出のレベル
  function compKernel(A, B, n, sc, st, thr, ratio, knee, att, rel, makeup, mix, sat) {
    let gr = st[0], mx = 0;
    const half = knee * 0.5, slope = 1 - 1 / ratio;
    for (let i = 0; i < n; i++) {
      const lv = 20 * log10(sc[i] + 1e-9), over = lv - thr;
      let tgt;
      if (over <= -half) tgt = 0;
      else if (over >= half || knee <= 0) tgt = over * slope;
      else { const t = over + half; tgt = slope * t * t / (2 * knee); }
      if (tgt > gr) gr = tgt + (gr - tgt) * att; else gr = tgt + (gr - tgt) * rel;
      if (gr > mx) mx = gr;
      const g = Math.pow(10, (makeup - gr) / 20);
      for (let c = 0; c < 2; c++) {
        const X = c ? B : A, x = X[i];
        let v = x * g;
        if (sat > 0) v = tanh(v * (1 + sat)) / (1 + sat * 0.7);
        X[i] = x * (1 - mix) + v * mix;
      }
    }
    st[0] = gr; st[1] = mx;
  }
  function maxLevel(A, B, n, out) { for (let i = 0; i < n; i++) out[i] = Math.max(abs(A[i]), abs(B[i])); return out; }
  // Python の Dyn を、Float64 の音にかける（出口は float32 に丸める）
  function dynOn(dyn, A, B, n) { dyn.process(A, B, n); for (let i = 0; i < n; i++) { A[i] = Math.fround(A[i]); B[i] = Math.fround(B[i]); } }

  // ---------------------------------------------------------------- 76（FET）
  const FET_ATT = [0.8, 0.55, 0.4, 0.27, 0.15, 0.08, 0.02], FET_REL = [1100, 800, 550, 380, 250, 130, 50], FET_R = [4, 8, 12, 20, 20];
  class FET76 {
    constructor(sr) { this.sr = sr; this.p = {}; this.st = new Float64Array(2); }
    set(p) { this.p = p || {}; }
    process(L, R, n) {
      const p = this.p, sr = this.sr;
      const ri = Math.round(num(p.ratio_i, 0)), ai = Math.round(num(p.attack, 3)), rl = Math.round(num(p.release, 3));
      const gin = undb(num(p.input_db, 0)), allb = ri >= 4;
      const A = grow(this, "a", n), B = grow(this, "b", n), sc = grow(this, "sc", n);
      for (let i = 0; i < n; i++) { A[i] = L[i] * gin; B[i] = R[i] * gin; }
      maxLevel(A, B, n, sc);
      compKernel(A, B, n, sc, this.st, -24, FET_R[Math.min(4, Math.max(0, ri))], allb ? 0 : 3,
        coef(FET_ATT[Math.min(6, Math.max(0, ai))], sr), coef(FET_REL[Math.min(6, Math.max(0, rl))], sr),
        num(p.output_db, 0), num(p.mix, 100) / 100, allb ? 0.6 : 0.15);
      for (let i = 0; i < n; i++) { L[i] = A[i]; R[i] = B[i]; }
    }
    reset() { this.st.fill(0); }
  }

  // ---------------------------------------------------------------- ゲート（エキスパンダー）
  class Expander {
    constructor(sr) { this.sr = sr; this.p = {}; this.st = new Float64Array(3); }
    set(p) { this.p = p || {}; }
    process(L, R, n) {
      const p = this.p, sr = this.sr;
      const thr = num(p.threshold_db, -50), rng = num(p.range_db, 60), ratio = Math.max(1.01, num(p.ratio, 30));
      const att = coef(num(p.attack_ms, 0.5), sr), rel = coef(num(p.release_ms, 100), sr), holdN = num(p.hold_ms, 20) * 0.001 * sr;
      let gr = this.st[0], hold = this.st[1], mx = 0;
      for (let i = 0; i < n; i++) {
        const lv = 20 * log10(Math.max(abs(L[i]), abs(R[i])) + 1e-9);
        let tgt;
        if (lv >= thr) { tgt = 0; hold = holdN; }
        else if (hold > 0) { hold -= 1; tgt = 0; }
        else { tgt = (thr - lv) * (ratio - 1); if (tgt > rng) tgt = rng; }
        if (tgt < gr) gr = tgt + (gr - tgt) * att; else gr = tgt + (gr - tgt) * rel;
        if (gr > mx) mx = gr;
        const g = Math.pow(10, -gr / 20);
        L[i] = L[i] * g; R[i] = R[i] * g;
      }
      this.st[0] = gr; this.st[1] = hold; this.st[2] = mx;
    }
    reset() { this.st.fill(0); }
  }

  // ---------------------------------------------------------------- ディエッサー
  class DeEsser {
    constructor(sr) { this.sr = sr; this.p = {}; this.st = new Float64Array(2); this.det = new St(); this.z = new Sos(2); this.key = null; this.shelf = new Map(); }
    set(p) {
      this.p = p || {};
      const f = num(this.p.freq_hz, 6000), key = Math.round(f);
      if (key !== this.key) { this.key = key; this.det.set(sosOf([[f, 0, 0.9, "lcut"]], this.sr)); this.shelf = new Map(); }
    }
    shelfRows(g) {
      g = Math.round(g * 4) / 4;
      let s = this.shelf.get(g);
      if (!s) {
        s = sosOf([[num(this.p.freq_hz, 6000) * 0.7, -g, 0.7, "hshelf"]], this.sr) || [[1, 0, 0, 1, 0, 0]];
        if (this.shelf.size > 200) this.shelf.clear();
        this.shelf.set(g, s);
      }
      return s;
    }
    process(L, R, n) {
      const p = this.p, sr = this.sr;
      const A = grow(this, "a", n), B = grow(this, "b", n), sc = grow(this, "sc", n), gr = grow(this, "gr", n);
      for (let i = 0; i < n; i++) { A[i] = L[i]; B[i] = R[i]; }
      this.det.run(A, B, n);
      for (let i = 0; i < n; i++) sc[i] = Math.max(abs(A[i]), abs(B[i]));
      // _gr_trace
      const thr = num(p.threshold_db, -30), ratio = 8, knee = 4, att = coef(0.5, sr), rel = coef(60, sr), rng = num(p.range_db, 10);
      let g0 = this.st[0];
      const half = knee * 0.5, slope = 1 - 1 / ratio;
      for (let i = 0; i < n; i++) {
        const over = 20 * log10(sc[i] + 1e-9) - thr;
        let tgt;
        if (over <= -half) tgt = 0;
        else if (over >= half) tgt = over * slope;
        else { const t = over + half; tgt = slope * t * t / (2 * knee); }
        if (tgt > rng) tgt = rng;
        if (tgt > g0) g0 = tgt + (g0 - tgt) * att; else g0 = tgt + (g0 - tgt) * rel;
        gr[i] = g0;
      }
      this.st[0] = g0;
      if (Math.round(num(p.hf_only, 1)) === 1) {
        for (let i = 0; i < n; i++) { A[i] = L[i]; B[i] = R[i]; }
        for (let i = 0; i < n; i += 64) {
          const m = Math.min(64, n - i);
          let s = 0; for (let k = 0; k < m; k++) s += gr[i + k];
          const rows = this.shelfRows(s / m);
          if (!this.z.rows || this.z.rows.length !== rows.length) this.z.z = new Float64Array(rows.length * 4);
          this.z.rows = rows;          // 状態は続けて使う（sc_dsp と同じ：zi は 1 段 × 2 チャンネル）
          this.z.run(0, A.subarray(i, i + m), m); this.z.run(1, B.subarray(i, i + m), m);
        }
        for (let i = 0; i < n; i++) { L[i] = A[i]; R[i] = B[i]; }
      } else {
        for (let i = 0; i < n; i++) { const g = Math.pow(10, -gr[i] / 20); L[i] = L[i] * g; R[i] = R[i] * g; }
      }
    }
    reset() { this.st.fill(0); this.det.reset(); this.z.reset(); }
  }

  // ---------------------------------------------------------------- マキシマイザー
  function lcg31(r) {     // (r * 1103515245 + 12345) % 2^31 を、桁あふれなしで（numba の int64 と同じ）
    const hi = Math.floor(r / 65536), lo = r % 65536;
    return (((hi * 1103515245) % 2147483648) * 65536 + lo * 1103515245 + 12345) % 2147483648;
  }
  class Maxim {
    constructor(sr) { this.sr = sr; this.p = {}; this.st = [1, 0, 0, 0]; this.la = 0; this.seed = 12345; this.alloc(); }
    alloc() {
      const la = Math.max(8, Math.round(0.0015 * this.sr));
      if (la !== this.la) { this.la = la; this.buf = [new Float64Array(la), new Float64Array(la)]; this.pk = new Float64Array(la).fill(1); this.st[1] = 0; }
    }
    set(p) { this.p = p || {}; this.alloc(); }
    process(L, R, n) {
      const p = this.p, sr = this.sr, la = this.la, buf = this.buf, pk = this.pk;
      const gin = undb(-num(p.threshold_db, -6)), ceil = undb(num(p.ceiling_db, -0.3));
      const bits = Math.round(num(p.dither, 0)), dith = bits === 1 ? Math.pow(2, -15) : (bits === 2 ? Math.pow(2, -23) : 0);
      const att = exp(-1 / Math.max(1, la / 4)), rel = coef(num(p.release_ms, 60), sr), mix = num(p.mix, 100) / 100;
      let g = this.st[0], w = this.st[1] | 0, mn = 1, r = this.seed;
      for (let i = 0; i < n; i++) {
        const a = abs(L[i]) * gin, b = abs(R[i]) * gin, pp = a > b ? a : b;
        pk[w] = pp > ceil ? ceil / pp : 1;
        let tgt = 1;
        for (let k = 0; k < la; k++) if (pk[k] < tgt) tgt = pk[k];
        if (tgt < g) g = tgt + (g - tgt) * att; else g = tgt + (g - tgt) * rel;
        if (g < mn) mn = g;
        const rd = (w + 1) % la;
        const xl = L[i], xr = R[i];
        for (let c = 0; c < 2; c++) {
          const d = buf[c][rd];
          let v = d * gin * g;
          if (v > ceil) v = ceil; else if (v < -ceil) v = -ceil;
          if (dith > 0) { r = lcg31(r); const u1 = r / 2147483648; r = lcg31(r); const u2 = r / 2147483648; v += (u1 - u2) * dith; }
          const y = d * (1 - mix) + v * mix;
          if (c === 0) L[i] = y; else R[i] = y;
        }
        buf[0][w] = xl; buf[1][w] = xr;
        w = (w + 1) % la;
      }
      this.st[0] = g; this.st[1] = w; this.st[2] = -20 * log10(mn + 1e-9); this.seed = r;
    }
    reset() { this.buf[0].fill(0); this.buf[1].fill(0); this.pk.fill(1); this.st[0] = 1; this.st[1] = 0; this.seed = 12345; }
  }

  // ================================================================ アンプ（sc_bassamp・sc_gtramp）
  const ampComp = (g, peak) => (peak === undefined ? 0.3 : peak) / Math.max(1e-6, tanh(g * (peak === undefined ? 0.3 : peak)));
  class AmpBase {
    constructor(sr) { this.sr = sr; this.p = {}; this.key = null; this.pre = new St(); this.pre2 = new St(); this.post = new St(); this.tone = new St(); this.cab = new St(); }
    P(k) { return num(this.p[k], 0); }
    set(p) { this.p = p || {}; const k = pkey(this.p); if (k === this.key) return; this.key = k; this.design(this.sr); }
    reset() { for (const s of [this.pre, this.pre2, this.post, this.tone, this.cab]) s.reset(); if (this.verb) this.verb.reset(); if (this.ch) this.ch.reset(); this.gateG = 1; }
    io(L, R, n) {    // 入口の Float64 の写し
      const X = grow(this, "x", n), Y = grow(this, "y", n), A = grow(this, "a", n), B = grow(this, "b", n);
      for (let i = 0; i < n; i++) { X[i] = L[i]; Y[i] = R[i]; A[i] = L[i]; B[i] = R[i]; }
      return [X, Y, A, B];
    }
  }
  class BassDriver extends AmpBase {
    design(sr) {
      const P = (k) => this.P(k), drive = P("drive") / 100, pres = P("presence") / 100;
      this.pre.set(sosN([[30, 0, 0.71, "lcut"], [180, 2 * drive, 0.7, "bell"], [2200, (pres - 0.4) * 14, 0.8, "bell"]], sr));
      this.g = undb(6 + drive * 32); this.bias = 0.12 + 0.1 * drive;
      this.post.set(sosN([[12, 0, 0.71, "lcut"], [80, 3, 0.9, "bell"], [500, -2.5, 0.9, "bell"], [2500, 2 + 3 * pres, 1, "bell"],
        [4200 + 2500 * pres, 0, 0.71, "hcut"]], sr));
      const bf = Math.round(P("bass_shift")) === 0 ? 40 : 80, mf = Math.round(P("mid_shift")) === 0 ? 500 : 1000;
      this.tone.set(sosN([[bf, P("bass_db"), 0.7, "lshelf"], [mf, P("mid_db"), 0.8, "bell"], [3200, P("treble_db"), 0.7, "hshelf"]], sr));
      this.blend = P("blend") / 100; this.out = undb(P("level_db")); this.comp = ampComp(this.g) * 0.9;
    }
    process(L, R, n) {
      const [X, Y, A, B] = this.io(L, R, n);
      this.pre.run(A, B, n);
      const g = this.g, b = this.bias, tb = tanh(b), c = this.comp;
      for (let i = 0; i < n; i++) { A[i] = (tanh(A[i] * g + b) - tb) * c; B[i] = (tanh(B[i] * g + b) - tb) * c; }
      this.post.run(A, B, n);
      const bl = this.blend;
      for (let i = 0; i < n; i++) { A[i] = X[i] * (1 - bl) + A[i] * bl; B[i] = Y[i] * (1 - bl) + B[i] * bl; }
      this.tone.run(A, B, n);
      for (let i = 0; i < n; i++) { L[i] = A[i] * this.out; R[i] = B[i] * this.out; }
    }
  }
  const BCABS = { 0: [], 1: [[45, 0, 0.71, "lcut"], [110, 3.5, 1, "bell"], [650, -3, 0.9, "bell"], [2000, 2.5, 1.2, "bell"], [4500, 0, 0.71, "hcut"]],
    2: [[60, 0, 0.71, "lcut"], [150, 1.5, 1, "bell"], [2600, 3.5, 1.1, "bell"], [6000, 0, 0.71, "hcut"]],
    3: [[40, 0, 0.71, "lcut"], [85, 4.5, 0.9, "bell"], [1200, -2, 0.8, "bell"], [3000, 0, 0.71, "hcut"]] };
  const TV_MIDS = [220, 450, 800, 1600, 3000], MD_LO = [250, 500, 1000], MD_HI = [750, 1500, 3000];
  class TubeAmp extends AmpBase {
    design(sr) {
      const P = (k) => this.P(k), gain = P("gain") / 100;
      this.pre.set(sosN([[25, 0, 0.71, "lcut"]], sr)); this.g1 = undb(3 + gain * 26);
      let nodes = [[60, P("bass_db"), 0.7, "lshelf"], [TV_MIDS[((Math.round(P("mid_freq")) % 5) + 5) % 5], P("mid_db"), 0.9, "bell"], [4000, P("treble_db"), 0.7, "hshelf"]];
      if (Math.round(P("ultra_lo"))) nodes = nodes.concat([[40, 3, 0.9, "bell"], [500, -9, 0.7, "bell"]]);
      if (Math.round(P("ultra_hi"))) nodes = nodes.concat([[8000, 9, 0.7, "hshelf"]]);
      this.pre2.set(sosN(nodes, sr)); this.g2 = undb(2 + gain * 10);
      const cab = ((Math.round(P("cab")) % 4) + 4) % 4;
      this.post.set(sosN([[12, 0, 0.71, "lcut"]].concat(BCABS[cab]), sr));
      this.blend = P("blend") / 100; this.out = undb(P("master_db")); this.c1 = ampComp(this.g1); this.c2 = ampComp(this.g2) * (cab ? 0.8 : 0.9);
    }
    process(L, R, n) {
      const [X, Y, A, B] = this.io(L, R, n);
      this.pre.run(A, B, n);
      const t2 = tanh(0.2);
      for (const Z of [A, B]) for (let i = 0; i < n; i++) Z[i] = (tanh(Z[i] * this.g1 + 0.2) - t2) * this.c1;
      this.pre2.run(A, B, n);
      for (const Z of [A, B]) for (let i = 0; i < n; i++) { let a = Z[i] * this.g2; a = a / sqrt(1 + a * a) * 1.15; Z[i] = tanh(a) * this.c2; }
      this.post.run(A, B, n);
      const bl = this.blend, o = this.out;
      for (let i = 0; i < n; i++) { L[i] = (X[i] * (1 - bl) + A[i] * bl) * o; R[i] = (Y[i] * (1 - bl) + B[i] * bl) * o; }
    }
  }
  const mdClip = (a) => a / Math.pow(1 + Math.pow(abs(a), 2.5), 1 / 2.5);
  class ModernDrive extends AmpBase {
    design(sr) {
      const P = (k) => this.P(k), drive = P("drive") / 100, gr = ((Math.round(P("grunt")) % 3) + 3) % 3, at = ((Math.round(P("attack")) % 3) + 3) % 3;
      this.pre.set(sosN([[[220, 120, 60][gr], 0, 0.71, "lcut"], [150, [-6, 0, 5][gr], 0.7, "lshelf"], [3000, [-6, 0, 6][at], 0.7, "hshelf"]], sr));
      this.g = undb(10 + drive * 36);
      this.post.set(sosN([[12, 0, 0.71, "lcut"], [1200, 1.5, 0.8, "bell"], [5500, 0, 0.71, "hcut"]], sr));
      this.tone.set(sosN([[80, P("bass_db"), 0.7, "lshelf"], [MD_LO[((Math.round(P("lomid_f")) % 3) + 3) % 3], P("lomid_db"), 0.9, "bell"],
        [MD_HI[((Math.round(P("himid_f")) % 3) + 3) % 3], P("himid_db"), 0.9, "bell"], [5000, P("treble_db"), 0.7, "hshelf"]], sr));
      this.blend = P("blend") / 100; this.out = undb(P("level_db")); this.comp = 0.3 / Math.max(1e-6, mdClip(this.g * 0.3));
    }
    process(L, R, n) {
      const [X, Y, A, B] = this.io(L, R, n);
      this.pre.run(A, B, n);
      for (const Z of [A, B]) for (let i = 0; i < n; i++) Z[i] = mdClip(Z[i] * this.g) * this.comp * 0.8;
      this.post.run(A, B, n);
      const bl = this.blend;
      for (let i = 0; i < n; i++) { A[i] = X[i] * (1 - bl) + A[i] * bl; B[i] = Y[i] * (1 - bl) + B[i] * bl; }
      this.tone.run(A, B, n);
      for (let i = 0; i < n; i++) { L[i] = A[i] * this.out; R[i] = B[i] * this.out; }
    }
  }
  // ---- ギターアンプ
  const GCABS = { 0: [], 1: [[80, 0, 0.71, "lcut"], [400, -3, 0.9, "bell"], [2200, 3, 1.1, "bell"], [5500, 0, 0.71, "hcut"]],
    2: [[90, 0, 0.71, "lcut"], [800, -2, 0.9, "bell"], [2800, 4.5, 1.2, "bell"], [6000, 0, 0.71, "hcut"]],
    3: [[70, 0, 0.71, "lcut"], [120, 2, 1, "bell"], [2000, 4, 1, "bell"], [4800, 0, 0.71, "hcut"]],
    4: [[75, 0, 0.71, "lcut"], [110, 3, 1, "bell"], [600, -2.5, 0.9, "bell"], [2500, 5, 1.1, "bell"], [5500, 0, 0.71, "hcut"]],
    5: [[70, 0, 0.71, "lcut"], [3500, 2, 1, "bell"], [7000, 0, 0.71, "hcut"]] };
  const tube = (a, bias, tb) => tanh(a + bias) - tb;
  class GtrAmp extends AmpBase {
    constructor(sr) { super(sr); this.verb = null; this.verbAmt = 0; this.gateG = 1; this.ch = null; }
    setCab(sr) { this.cab.set(sosN([[12, 0, 0.71, "lcut"]].concat(GCABS[((Math.round(this.P("cab")) % 6) + 6) % 6]), sr)); }
    master() { return undb((this.P("master") - 5) * 3); }
    wantVerb(amt) {
      this.verbAmt = amt;
      if (amt > 0 && !this.verb) {
        this.verb = new Crystal(this.sr);
        this.verb.set({ decay_ms: 1700, size: 1, predelay_ms: 8, damp_lo_hz: 250, damp_hi_hz: 4500, tone: -30, sparkle: 20, mod: 30, mix: 100 });
      }
    }
    tail(A, B, n, L, R) {
      this.cab.run(A, B, n);
      if (this.verb && this.verbAmt > 0) {
        const vl = grow32(this, "vl", n), vr = grow32(this, "vr", n);
        for (let i = 0; i < n; i++) { vl[i] = A[i]; vr[i] = B[i]; }
        this.verb.process(vl, vr, n);
        const k = this.verbAmt;
        for (let i = 0; i < n; i++) { A[i] = A[i] + vl[i] * k; B[i] = B[i] + vr[i] * k; }
      }
      for (let i = 0; i < n; i++) { L[i] = A[i] * this.out; R[i] = B[i] * this.out; }
    }
  }
  class CleanAmp extends GtrAmp {
    design(sr) {
      const P = (k) => this.P(k), vol = P("volume") / 10, br = Math.round(P("bright"));
      this.pre.set(sosN([[70, 0, 0.71, "lcut"], [1800, br ? 6 - 4 * vol : 0, 0.7, "hshelf"]], sr));
      this.g = undb(-2 + vol * 24);
      this.pre2.set(sosN([[100, k10(P("bass")) * 10, 0.7, "lshelf"], [500, -4 + k10(P("middle")) * 8, 0.7, "bell"], [2600, k10(P("treble")) * 10, 0.7, "hshelf"]], sr));
      this.setCab(sr); this.c = ampComp(this.g); this.out = this.master() * 0.9; this.wantVerb(P("reverb") / 10 * 0.6);
    }
    process(L, R, n) {
      const [, , A, B] = this.io(L, R, n);
      this.pre.run(A, B, n);
      const tb = tanh(0.08);
      for (const Z of [A, B]) for (let i = 0; i < n; i++) Z[i] = tube(Z[i] * this.g, 0.08, tb) * this.c;
      this.pre2.run(A, B, n);
      for (const Z of [A, B]) for (let i = 0; i < n; i++) Z[i] = tanh(Z[i] * 1.2) / 1.2;
      this.tail(A, B, n, L, R);
    }
  }
  class ChimeAmp extends GtrAmp {
    design(sr) {
      const P = (k) => this.P(k), vol = P("volume") / 10;
      this.pre.set(sosN([[90, 0, 0.71, "lcut"], [3000, Math.round(P("brilliant")) ? 5 : 0, 0.8, "hshelf"]], sr));
      this.g = undb(2 + vol * 30);
      this.pre2.set(sosN([[120, k10(P("bass")) * 9, 0.7, "lshelf"], [2500, 2 + k10(P("treble")) * 9, 0.8, "hshelf"], [1200, 1.5, 0.9, "bell"]], sr));
      const cut = P("cut") / 10;
      this.post.set(sosN([[4500 - 2500 * cut, -10 * cut, 0.7, "hshelf"]], sr));
      this.setCab(sr); this.c = ampComp(this.g); this.out = this.master() * 0.85;
    }
    process(L, R, n) {
      const [, , A, B] = this.io(L, R, n);
      this.pre.run(A, B, n);
      const tb = tanh(0.15);
      for (const Z of [A, B]) for (let i = 0; i < n; i++) Z[i] = tube(Z[i] * this.g, 0.15, tb) * this.c;
      this.pre2.run(A, B, n);
      for (const Z of [A, B]) for (let i = 0; i < n; i++) Z[i] = tanh(Z[i] * 1.8) / 1.5;
      this.post.run(A, B, n);
      this.tail(A, B, n, L, R);
    }
  }
  class CrunchAmp extends GtrAmp {
    design(sr) {
      const P = (k) => this.P(k), gain = P("gain") / 10, boost = Math.round(P("boost"));
      let nodes = [[80, 0, 0.71, "lcut"]];
      if (boost) nodes = nodes.concat([[180, 0, 0.71, "lcut"], [720, 6, 0.8, "bell"]]);
      this.pre.set(sosN(nodes, sr)); this.g1 = undb(4 + gain * 22 + (boost ? 8 : 0));
      this.pre2.set(sosN([[150, 0, 0.5, "lcut"], [110, k10(P("bass")) * 9, 0.7, "lshelf"], [650, 1.5 + k10(P("middle")) * 8, 0.8, "bell"],
        [2800, k10(P("treble")) * 9, 0.7, "hshelf"]], sr));
      this.g2 = undb(3 + gain * 14);
      this.post.set(sosN([[4000, k10(P("presence")) * 7, 0.8, "bell"]], sr));
      this.setCab(sr); this.c1 = ampComp(this.g1); this.c2 = ampComp(this.g2); this.out = this.master() * 0.8;
    }
    process(L, R, n) {
      const [, , A, B] = this.io(L, R, n);
      this.pre.run(A, B, n);
      const t1 = tanh(0.2), t2 = tanh(0.12);
      for (const Z of [A, B]) for (let i = 0; i < n; i++) Z[i] = tube(Z[i] * this.g1, 0.2, t1) * this.c1;
      this.pre2.run(A, B, n);
      for (const Z of [A, B]) for (let i = 0; i < n; i++) { const a = tube(Z[i] * this.g2, 0.12, t2) * this.c2; Z[i] = tanh(a * 1.4) / 1.4; }
      this.post.run(A, B, n);
      this.tail(A, B, n, L, R);
    }
  }
  class HighGainAmp extends GtrAmp {
    design(sr) {
      const P = (k) => this.P(k), gain = P("gain") / 10, modern = Math.round(P("mode"));
      this.pre.set(sosN([[modern ? 120 : 90, 0, 0.71, "lcut"], [800, 3, 0.7, "bell"]], sr)); this.g1 = undb(10 + gain * 26);
      this.pre2.set(sosN([[modern ? 250 : 180, 0, 0.6, "lcut"], [1500, 2, 0.7, "bell"]], sr)); this.g2 = undb(8 + gain * 14);
      this.tone.set(sosN([[100, k10(P("bass")) * 10 + (modern ? 2 : 0), 0.7, "lshelf"], [700, -3 + k10(P("middle")) * 9 - (modern ? 2 : 0), 0.7, "bell"],
        [2800, k10(P("treble")) * 9, 0.7, "hshelf"]], sr));
      this.post.set(sosN([[3800, k10(P("presence")) * 7 + (modern ? 1.5 : 0), 0.8, "bell"]], sr));
      this.setCab(sr); this.c1 = ampComp(this.g1); this.c2 = ampComp(this.g2);
      this.gateTh = P("gate") > 0 ? undb(-75 + P("gate") * 4) : 0; this.out = this.master() * 0.7;
    }
    process(L, R, n) {
      const [, , A, B] = this.io(L, R, n);
      if (this.gateTh > 0) {           // 64 サンプルずつ（sc_gtramp と同じ）
        for (let i = 0; i < n; i += 64) {
          const m = Math.min(64, n - i);
          let s = 0; for (let k = 0; k < m; k++) s += A[i + k] * A[i + k] + B[i + k] * B[i + k];
          const lv = sqrt(s / (2 * m)) * 1.41, th = this.gateTh;
          const tgt = lv > th ? 1 : (lv < th * 0.5 ? 0 : (lv / th - 0.5) * 2);
          const g0 = this.gateG, g1 = tgt > g0 ? tgt : g0 + (tgt - g0) * 0.35;
          this.gateG = g1;
          for (let k = 0; k < m; k++) { const g = m > 1 ? g0 + (g1 - g0) * k / (m - 1) : g0; A[i + k] *= g; B[i + k] *= g; }
        }
      }
      this.pre.run(A, B, n);
      const t1 = tanh(0.25), t2 = tanh(0.1);
      for (const Z of [A, B]) for (let i = 0; i < n; i++) Z[i] = tube(Z[i] * this.g1, 0.25, t1) * this.c1;
      this.pre2.run(A, B, n);
      for (const Z of [A, B]) for (let i = 0; i < n; i++) Z[i] = tube(Z[i] * this.g2, 0.1, t2) * this.c2;
      this.tone.run(A, B, n);
      for (const Z of [A, B]) for (let i = 0; i < n; i++) Z[i] = tanh(Z[i] * 1.6) / 1.6;
      this.post.run(A, B, n);
      this.tail(A, B, n, L, R);
    }
  }
  class JcChorus {         // sc_gtramp._Chorus
    constructor(sr) { this.sr = sr; this.N = 4096; this.buf = [new Float64Array(4096), new Float64Array(4096)]; this.w = 0; this.ph = 0; }
    run(A, B, n, mode, speed, depth) {
      const sr = this.sr, N = this.N, rate = 0.3 + 0.55 * speed, dep = (0.4 + 0.45 * depth) / 1000, ctr = mode === 1 ? 0.007 : 0.004;
      const inc = 2 * PI * rate / sr, ph0 = this.ph;
      for (let i = 0; i < n; i++) {
        const ph = ph0 + inc * i;
        for (let c = 0; c < 2; c++) {
          const X = c ? B : A, x = X[i];
          this.buf[c][this.w] = x;
          const lfo = sin(ph + (c === 1 ? PI : 0)), d = (ctr + dep * lfo) * sr;
          let rp = this.w - d; while (rp < 0) rp += N;
          const i0 = Math.floor(rp), fr = rp - i0;
          const wet = this.buf[c][i0 % N] * (1 - fr) + this.buf[c][(i0 + 1) % N] * fr;
          X[i] = mode === 1 ? (c === 0 ? x : wet) : wet;
        }
        this.w = (this.w + 1) % N;
      }
      this.ph = (ph0 + inc * n) % (2 * PI);
    }
    reset() { this.buf[0].fill(0); this.buf[1].fill(0); this.ph = 0; }
  }
  class JazzChorus extends GtrAmp {
    design(sr) {
      const P = (k) => this.P(k), br = Math.round(P("bright"));
      this.pre.set(sosN([[70, 0, 0.71, "lcut"], [2500, br ? 5 : 0, 0.7, "hshelf"]], sr));
      this.g = undb((P("volume") - 5) * 2); this.dist = P("distortion") / 10; this.dg = undb(6 + this.dist * 30);
      this.pre2.set(sosN([[100, k10(P("bass")) * 10, 0.7, "lshelf"], [800, k10(P("middle")) * 9, 0.8, "bell"], [3000, k10(P("treble")) * 10, 0.7, "hshelf"]], sr));
      this.setCab(sr);
      this.mode = ((Math.round(P("chorus")) % 3) + 3) % 3; this.speed = P("speed") / 10; this.depth = P("depth") / 10;
      if (this.mode && !this.ch) this.ch = new JcChorus(sr);
      this.out = this.master() * 0.75; this.wantVerb(P("reverb") / 10 * 0.5);
    }
    process(L, R, n) {
      const [, , A, B] = this.io(L, R, n);
      this.pre.run(A, B, n);
      for (const Z of [A, B]) for (let i = 0; i < n; i++) {
        let a = Z[i] * this.g;
        if (this.dist > 0) { let d = Math.max(-1, Math.min(1, a * this.dg)); d = d - d * d * d / 3; a = a * (1 - this.dist) + d * 0.45 * this.dist; }
        Z[i] = a;
      }
      this.pre2.run(A, B, n);
      if (this.mode && this.ch) this.ch.run(A, B, n, this.mode, this.speed, this.depth);
      this.tail(A, B, n, L, R);
    }
  }
  const PU_FS = [4200, 3700, 3100], PU_FH = [2600, 2200, 1800];
  class Pickup extends AmpBase {
    design(sr) {
      const P = (k) => this.P(k), a = Math.max(0, Math.min(1, P("amount") / 100)), pos = ((Math.round(P("position")) % 3) + 3) % 3;
      this.hum = ((Math.round(P("mode")) % 2) + 2) % 2 === 0;
      const s = this.hum ? 1 : -1;
      const nodes = [[PU_FS[pos], -7 * a * s, this.hum ? 1.3 : 1.7, "bell"], [PU_FH[pos], 7.5 * a * s, this.hum ? 1.3 : 1.0, "bell"],
        [400, a > 0 ? (2.5 * s + k10(P("body")) * 3) * a : k10(P("body")) * 3, 0.8, "bell"], [150, 1.5 * a * s, 0.7, "lshelf"],
        [6500, (this.hum ? -5 : 3) * a, 0.7, "hshelf"], [3500, k10(P("tone")) * 6, 0.7, "hshelf"]];
      this.tone.set(sosN(nodes.filter((x) => abs(x[1]) > 0.01), sr));
      this.amt = a; this.out = undb(P("output_db") + (this.hum ? -1.5 * a : 1.0 * a));
    }
    process(L, R, n) {
      const [, , A, B] = this.io(L, R, n);
      this.tone.run(A, B, n);
      const a = this.amt, k = 1 + 1.5 * a;
      for (const Z of [A, B]) for (let i = 0; i < n; i++) { let y = Z[i]; if (this.hum && a > 0) y = y * (1 - 0.35 * a) + (tanh(y * k) / k) * (0.35 * a); Z[i] = y * this.out; }
      for (let i = 0; i < n; i++) { L[i] = A[i]; R[i] = B[i]; }
    }
  }
  const AG_MIDF = [250, 500, 800, 1200, 2500], AG_NOTCH = [0, 100, 125, 160, 200, 250], AG_LOCUT = [0, 60, 80, 120];
  const AG_TAPS = [[0.0009, 0.10], [0.0017, 0.07], [0.0029, 0.05], [0.0043, 0.035]];
  class AcousticPre extends AmpBase {
    constructor(sr) { super(sr); this.H = 256; this.hist = [new Float64Array(256), new Float64Array(256)]; this.dyn = null; }
    design(sr) {
      const P = (k) => this.P(k), src = ((Math.round(P("source")) % 3) + 3) % 3, b = P("body") / 10;
      let nodes = [];
      const lc = AG_LOCUT[((Math.round(P("locut")) % 4) + 4) % 4];
      if (lc) nodes.push([lc, 0, 0.71, "lcut"]);
      if (src === 0) nodes = nodes.concat([[1600, -5, 1.2, "bell"], [3300, -2, 1.5, "bell"], [9000, 2, 0.7, "hshelf"]]);
      else if (src === 1) nodes = nodes.concat([[2200, -2.5, 1.2, "bell"], [4500, 4, 0.7, "hshelf"], [130, 1.5, 0.9, "bell"]]);
      else nodes = nodes.concat([[200, -2, 1, "bell"], [10000, 1, 0.7, "hshelf"]]);
      nodes = nodes.concat([[100, 7 * b, 1.6, "bell"], [210, 3.5 * b, 1.4, "bell"], [3000, 1.5 * b, 1, "bell"]]);
      nodes = nodes.concat([[100, k10(P("bass")) * 8, 0.7, "lshelf"], [AG_MIDF[((Math.round(P("mid_f")) % 5) + 5) % 5], k10(P("middle")) * 8, 1, "bell"],
        [4000, k10(P("treble")) * 8, 0.7, "hshelf"], [11000, k10(P("presence")) * 6, 0.7, "hshelf"]]);
      const nt = AG_NOTCH[((Math.round(P("notch")) % 6) + 6) % 6];
      if (nt) nodes.push([nt, -15, 8, "bell"]);
      this.tone.set(sosN(nodes.filter((x) => x[3] === "lcut" || x[3] === "hcut" || abs(x[1]) > 0.01), sr));
      this.taps = AG_TAPS.map(([t, g]) => [Math.round(t * sr), g * b * 0.9]);
      const c = P("comp") / 10;
      this.cOn = c > 0;
      if (this.cOn) {
        if (!this.dyn) this.dyn = new Dyn(sr);
        this.dyn.set({ threshold_db: -16 - 16 * c, ratio: 1.5 + 4.5 * c, knee_db: 8, attack_ms: 6, release_ms: 140, makeup_db: 3 + 7 * c, mix: 100 });
      }
      this.out = undb((P("master") - 5) * 3 - 1.5 * b);
    }
    process(L, R, n) {
      const [, , A, B] = this.io(L, R, n);
      this.tone.run(A, B, n);
      if (this.taps.some((t) => t[1] > 0)) {
        const H = this.H;
        for (let c = 0; c < 2; c++) {
          const Z = c ? B : A, h = this.hist[c];
          const full = grow(this, "full" + c, H + n);
          for (let i = 0; i < H; i++) full[i] = h[i];
          for (let i = 0; i < n; i++) full[H + i] = Z[i];
          for (const [d, g] of this.taps) if (g > 0 && d < H) for (let i = 0; i < n; i++) Z[i] += g * full[H - d + i];
          for (let i = 0; i < H; i++) h[i] = full[n + i];
        }
      }
      if (this.cOn && this.dyn) {
        for (let i = 0; i < n; i++) { A[i] = Math.fround(A[i]); B[i] = Math.fround(B[i]); }
        dynOn(this.dyn, A, B, n);
      }
      for (let i = 0; i < n; i++) { L[i] = A[i] * this.out; R[i] = B[i] * this.out; }
    }
    reset() { super.reset(); this.hist[0].fill(0); this.hist[1].fill(0); if (this.dyn) this.dyn.reset(); }
  }

  // ---------------------------------------------------------------- キャビネットとマイク（sc_cabmic）
  function spkGrid(cols, rows, r, dx, dy, oy) {
    const out = [];
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) out.push([(i - (cols - 1) / 2) * dx, (oy || 0) + ((rows - 1) / 2 - j) * dy, r]);
    return out;
  }
  const CAB_SP = { none: [], combo212_fender: spkGrid(2, 1, 14.5, 31, 0, -5), combo212_vox: spkGrid(2, 1, 14.5, 32, 0, -5),
    "4x12_marshall": spkGrid(2, 2, 15.0, 34, 34), "4x12_mesa": spkGrid(2, 2, 15.0, 34, 34), combo212_jc: spkGrid(2, 1, 14.5, 34, 0, -5),
    "8x10": spkGrid(2, 4, 12.0, 27, 28.5), "4x10": spkGrid(2, 2, 12.0, 27, 27), "1x15": spkGrid(1, 1, 19.0, 0, 0) };
  const CAB_OF = { gtr: ["none", "combo212_fender", "combo212_vox", "4x12_marshall", "4x12_mesa", "combo212_jc"], tubeamp: ["none", "8x10", "4x10", "1x15"] };
  const CAB_DEF = { gtr_clean: 1, gtr_chime: 2, gtr_crunch: 3, gtr_hi: 4, gtr_jc: 5, tubeamp: 1 };
  const MIC_R0 = 0.3, MIC_D0 = 3.0;
  function cabSpk(kind, p) {
    const tbl = kind === "tubeamp" ? CAB_OF.tubeamp : CAB_OF.gtr;
    const c = ((Math.round(num(p.cab, CAB_DEF[kind] || 1)) % tbl.length) + tbl.length) % tbl.length;
    return CAB_SP[tbl[c]];
  }
  function micDefault(kind) {
    const sp = cabSpk(kind, { cab: CAB_DEF[kind] });
    if (!sp.length) return [0, 0];
    const [x, y, r] = sp[0];
    return [Math.round((x + MIC_R0 * r) * 10) / 10, Math.round(y * 10) / 10];
  }
  function micTone(kind, p) {
    const sp = cabSpk(kind, p);
    if (!sp.length) return [[], 0, 0, 0];
    const [dx, dy] = micDefault(kind);
    const mx = num(p.mic_x, dx), my = num(p.mic_y, dy), md = Math.max(0, num(p.mic_d, MIC_D0)), mt = ((Math.round(num(p.mic_type, 0)) % 3) + 3) % 3;
    let best = 9, idx = null;
    sp.forEach(([x, y, r], i) => { const d = Math.hypot(mx - x, my - y) / r; if (d < best) { best = d; idx = i; } });
    const r = Math.min(best, 2);
    const nodes = [];
    let hf = Math.max(-12, Math.min(4, 5 * (MIC_R0 - Math.min(r, 1))));
    if (r > 1) { hf -= (r - 1) * 10; nodes.push([Math.max(2500, 12000 - (r - 1) * 9000), 0, 0.71, "hcut"]); }
    nodes.push([3200, hf, 0.7, "hshelf"]); nodes.push([1800, hf * 0.35, 1, "bell"]);
    let lvl = -Math.max(0, r - 1) * 7;
    if (idx !== null && sp.length > 1) { nodes.push([1400, ((idx % 3) - 1) * 0.9, 1.2, "bell"]); nodes.push([180, (((idx * 7) % 3) - 1) * 0.6, 1, "bell"]); }
    const prox = 6 * (exp(-md / 6) - exp(-MIC_D0 / 6));
    nodes.push([140, prox, 0.7, "lshelf"]);
    lvl += -14 * log10((md + 6) / (MIC_D0 + 6));
    if (md > 15) nodes.push([8000, -Math.min(4, (md - 15) * 0.06), 0.7, "hshelf"]);
    if (mt === 1) { nodes.push([8500, 2.5, 0.7, "hshelf"], [90, 1, 0.7, "lshelf"], [2200, -1, 1, "bell"]); lvl += 1; }
    else if (mt === 2) { nodes.push([6000, -5, 0.7, "hshelf"], [160, 2, 0.7, "lshelf"], [12000, 0, 0.71, "hcut"]); lvl -= 1; }
    let rms = 0, rg = 0;
    if (md > 8) { rms = Math.max(0.6, 6 - md * 0.04); rg = Math.min(0.45, (md - 8) / 160); }
    lvl = Math.max(-18, Math.min(6, lvl));
    return [nodes, lvl, rms, rg];
  }
  class MicWrap {
    constructor(inner, kind, sr) { this.inner = inner; this.kind = kind; this.sr = sr; this.eq = new St(); this.key = null; this.g = 1; this.rn = 0; this.rg = 0; this.hist = null; }
    set(p) {
      this.inner.set(p);
      p = p || {};
      const key = JSON.stringify(["mic_type", "mic_x", "mic_y", "mic_d", "cab"].map((k) => p[k]));
      if (key === this.key) return;
      this.key = key;
      const [nodes, lvl, rms, rg] = micTone(this.kind, p);
      this.eq.set(nodes.length ? sosOf(nodes, this.sr) : null);
      this.g = undb(lvl); this.rn = Math.round(rms * 0.001 * this.sr); this.rg = rg;
    }
    process(L, R, n) {
      this.inner.process(L, R, n);
      const A = grow(this, "a", n), B = grow(this, "b", n);
      for (let i = 0; i < n; i++) { A[i] = Math.fround(L[i]); B[i] = Math.fround(R[i]); }
      this.eq.run(A, B, n);
      if (this.rn > 0 && this.rg > 0) {
        const m = this.rn;
        if (!this.hist || this.hist[0].length !== m) this.hist = [new Float64Array(m), new Float64Array(m)];
        for (let c = 0; c < 2; c++) {
          const Z = c ? B : A, h = this.hist[c], full = grow(this, "full" + c, m + n);
          for (let i = 0; i < m; i++) full[i] = h[i];
          for (let i = 0; i < n; i++) full[m + i] = Z[i];
          for (let i = 0; i < n; i++) Z[i] = Z[i] + full[i] * this.rg;
          for (let i = 0; i < m; i++) h[i] = full[n + i];
        }
      }
      for (let i = 0; i < n; i++) { L[i] = A[i] * this.g; R[i] = B[i] * this.g; }
    }
    reset() { this.inner.reset(); this.eq.reset(); this.hist = null; }
  }

  // ---------------------------------------------------------------- ドラム プリアンプ（sc_drumpre）
  const DP_BODY = [60, 200, 110, 450, 120], DP_SNAP = [3500, 6000, 4000, 9000, 5000], DP_SNAPQ = [1.2, 0.8, 1.0, 0.8, 0.7], DP_LOW = [80, 120, 90, 300, 90];
  const DP_COLOR = { 0: [[110, 1.0, 0.8, "bell"], [3200, 0.8, 0.9, "bell"]], 1: [[4200, 1.5, 1.0, "bell"], [250, -0.8, 1.0, "bell"]],
    2: [[40, 0, 0.71, "lcut"], [8000, 1.0, 0.7, "hshelf"]], 3: [[180, 0.8, 0.7, "bell"], [13000, 0, 0.71, "hcut"]] };
  const dco = (ms, sr) => 1 - exp(-1 / Math.max(1, ms * 0.001 * sr));
  function dpSat(kind, a, drive) {
    if (drive <= 1e-4) return a;
    const g = 1 + drive * 6;
    let y;
    if (kind === 0) y = tanh(a * g + 0.08 * drive) - tanh(0.08 * drive);
    else if (kind === 1) { const u = a * g; y = u / Math.pow(1 + Math.pow(abs(u), 2.2), 1 / 2.2); }
    else if (kind === 2) { const u = a * (1 + drive * 2); y = u / sqrt(1 + u * u * 0.25) * 1.0; return y / (1 + drive * 2) * (1 + drive * 0.3); }
    else y = tanh(a * g + 0.2 * drive) - tanh(0.2 * drive);
    return y / g * (1 + drive * 0.35);
  }
  class DrumPre extends AmpBase {
    constructor(sr) { super(sr); this.st = [0, 0, 0, 1]; }
    design(sr) {
      const P = (k) => this.P(k), con = ((Math.round(P("console")) % 4) + 4) % 4, src = ((Math.round(P("source")) % 5) + 5) % 5;
      this.con = con; this.drive = Math.max(0, Math.min(1, P("drive") / 10)); this.sign = Math.round(P("phase")) === 1 ? -1 : 1;
      const lc = Math.max(20, P("locut_hz"));
      this.pre.set(sosN([[lc, 0, 0.71, "lcut"]], sr));
      this.tone.set(sosN(DP_COLOR[con].concat([[DP_LOW[src], P("low_db"), 0.7, "lshelf"], [DP_BODY[src], P("body_db"), 1, "bell"],
        [DP_SNAP[src], P("snap_db"), DP_SNAPQ[src], "bell"], [11000, P("air_db"), 0.7, "hshelf"], [lc, 0, 0.71, "lcut"]]), sr));
      this.punch = P("punch") / 10; this.sus = P("sustain") / 10;
      const g = P("gate"); this.gateOn = g > 0.05 ? 1 : 0; this.thr = -70 + g * 5; this.out = undb(P("out_db"));
      this.c = [dco(0.5, sr), dco(25, sr), dco(12, sr), dco(25, sr), dco(0.5, sr), dco(300, sr)]; this.grel = dco(80, sr);
    }
    process(L, R, n) {
      const A = grow(this, "a", n), B = grow(this, "b", n);
      for (let i = 0; i < n; i++) { A[i] = L[i] * this.sign; B[i] = R[i] * this.sign; }
      this.pre.run(A, B, n);
      for (const Z of [A, B]) for (let i = 0; i < n; i++) Z[i] = dpSat(this.con, Z[i], this.drive);
      this.tone.run(A, B, n);
      if (abs(this.punch) > 1e-3 || abs(this.sus) > 1e-3 || this.gateOn) {
        const [af, rf, as_, rs, al, rl] = this.c, st = this.st;
        let ef = st[0], es = st[1], el = st[2], ge = st[3];
        for (let i = 0; i < n; i++) {
          const v = Math.max(abs(A[i]), abs(B[i]));
          ef = ef + (v > ef ? af : rf) * (v - ef); es = es + (v > es ? as_ : rs) * (v - es); el = el + (v > el ? al : rl) * (v - el);
          const dbf = 20 * log10(ef + 1e-9), dbs = 20 * log10(es + 1e-9), dbl = 20 * log10(el + 1e-9);
          let g = 0;
          const d1 = dbf - dbs; if (d1 > 0) g += this.punch * 0.6 * d1;
          const d2 = dbl - dbf; if (d2 > 0) g += this.sus * 0.45 * d2;
          if (g > 12) g = 12; else if (g < -12) g = -12;
          const target = (this.gateOn > 0.5 && dbf < this.thr) ? 0.01 : 1;
          ge = ge + ((target > ge ? 0.6 : this.grel) * (target - ge));
          const k = Math.pow(10, g / 20) * ge;
          A[i] *= k; B[i] *= k;
        }
        st[0] = ef; st[1] = es; st[2] = el; st[3] = ge;
      }
      for (let i = 0; i < n; i++) { L[i] = A[i] * this.out; R[i] = B[i] * this.out; }
    }
    reset() { super.reset(); this.st = [0, 0, 0, 1]; }
  }

  // ---------------------------------------------------------------- 録音スタジオ（sc_studio）
  const ROOMS = [[[2.0, 1.6, 2.4], 0.25, 220, 0, 8000, [[300, -1.0, 1.0, "bell"]]],
    [[6.0, 5.0, 3.0], 0.45, 520, 1, 9500, [[250, 1.0, 1.0, "bell"], [4000, -1.0, 1.0, "bell"]]],
    [[9.0, 7.0, 4.0], 0.55, 850, 2, 12000, [[3000, 1.0, 0.8, "bell"]]],
    [[6.0, 3.5, 2.6], 0.85, 1050, 1, 13000, [[1500, 2.0, 1.2, "bell"], [400, 1.5, 1.0, "bell"]]],
    [[5.0, 4.0, 2.5], 0.4, 420, 1, 7000, [[200, 1.0, 1.0, "bell"], [6000, -2.0, 0.8, "hshelf"]]],
    [[2.5, 2.0, 2.4], 0.95, 1300, 0, 14000, [[1200, 2.0, 1.0, "bell"], [5000, 2.0, 0.8, "hshelf"]]],
    [[15.0, 10.0, 5.0], 0.6, 1350, 2, 9000, [[120, 1.5, 0.9, "bell"]]],
    [[40.0, 26.0, 15.0], 0.6, 2400, 3, 9000, [[250, 0.8, 0.7, "bell"]]],
    [[35.0, 15.0, 18.0], 0.8, 4200, 4, 7500, [[500, 1.0, 0.8, "bell"]]],
    [[40.0, 30.0, 10.0], 0.75, 2900, 3, 10500, [[700, 1.5, 1.0, "bell"]]]];
  function Lcg(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
  function norm3(a, b) { const x = a[0] - b[0], y = a[1] - b[1], z = a[2] - b[2]; return sqrt(x * x + y * y + z * z); }
  function reflections(room, sizeK, dist, sr, earlyK, width) {
    const [[L0, W0, H0], refl] = ROOMS[room];
    const L = L0 * sizeK, W = W0 * sizeK, H = H0 * sizeK;
    const src = [L * 0.3, W * 0.5, Math.min(1.2, H * 0.45)];
    const dd = 0.3 + dist / 10 * Math.min(6, L * 0.5);
    const off = 0.17 * (0.3 + width / 10);
    const mics = [[src[0] + dd, src[1] - off, src[2]], [src[0] + dd, src[1] + off, src[2]]];
    const rnd = Lcg(room * 31 + 7), out = [];
    const dims = [L, W, H];
    for (const mic of mics) {
      const direct = norm3(mic, src), taps = [];
      for (let ax = 0; ax < 3; ax++) for (const wall of [0, dims[ax]]) {
        const img = src.slice(); img[ax] = 2 * wall - img[ax];
        taps.push([norm3(mic, img), refl]);
        for (let ax2 = 0; ax2 < 3; ax2++) {
          if (ax2 === ax) continue;
          for (const wall2 of [0, dims[ax2]]) { const img2 = img.slice(); img2[ax2] = 2 * wall2 - img2[ax2]; taps.push([norm3(mic, img2), refl * refl * 0.8]); }
        }
      }
      const dl = [], gl = [];
      for (const [r, g] of taps) {
        const dt = (r - direct) / 343;
        if (dt <= 0.0005) continue;
        const nn = Math.trunc(dt * sr * (1 + (-0.02 + 0.04 * rnd())));
        dl.push(nn); gl.push(g * direct / r * earlyK * (rnd() > 0.3 ? 1 : -1));
      }
      out.push([dl, gl]);
    }
    return [out, dd];
  }
  class Studio extends AmpBase {
    constructor(sr) { super(sr); this.verb = new Crystal(sr); this.color = new St(); this.buf = null; this.pos = 0; }
    design(sr) {
      const P = (k) => this.P(k), room = ((Math.round(P("room")) % ROOMS.length) + ROOMS.length) % ROOMS.length;
      const [, refl, dec, si, hi, eq] = ROOMS[room];
      const sizeK = 0.6 + P("size") / 10 * 0.8, decay = dec * (0.45 + P("decay") / 10 * 1.1) * Math.pow(sizeK, 0.5);
      const bright = P("bright") / 10, hi2 = hi * (0.55 + bright * 0.9), dist = P("distance"), earlyK = P("early") / 5, width = P("width");
      const [[l, r], dd] = reflections(room, sizeK, dist, sr, earlyK, width);
      const maxd = Math.max(l[0].length ? Math.max(...l[0]) : 1, r[0].length ? Math.max(...r[0]) : 1) + 8;
      if (!this.buf || this.buf.length < maxd) { this.buf = new Float64Array(maxd + Math.floor(0.05 * sr)); this.pos = 0; }
      this.dl = l[0]; this.gl = l[1]; this.dr = r[0]; this.gr_ = r[1];
      let s2 = 0; for (const g of this.gl) s2 += g * g;
      this.erNorm = 1 / Math.max(1, sqrt(s2 + 1e-9) * 2.5);
      const si2 = Math.max(0, Math.min(4, si + (sizeK > 1.2 ? 1 : (sizeK < 0.75 ? -1 : 0))));
      this.verb.set({ decay_ms: decay, size: si2, predelay_ms: Math.min(60, dd / 343 * 1000 * 0.5 + 2), damp_lo_hz: 140, damp_hi_hz: hi2,
        tone: (bright - 0.5) * 40, sparkle: 50, mod: 25, width: 0, sides_hz: 140, shimmer: 0, shimmer_up: 0, mix: 100 });
      this.color.set(sosN(eq.map((x) => x.slice()).concat([[hi2 * 1.4, 0, 0.71, "hcut"]]), sr));
      const mix = P("mix") / 100, far = dist / 10;
      this.dry = cos(mix * PI / 2) * (1 - 0.35 * far * mix); this.wet = sin(mix * PI / 2);
      this.erG = 0.9 - 0.3 * far; this.tailG = (0.45 + 0.55 * far) * (0.7 + 0.3 * refl); this.width = width / 10; this.out = undb(P("out_db"));
    }
    process(L, R, n) {
      const A = grow(this, "a", n), B = grow(this, "b", n), buf = this.buf, Lb = buf.length;
      let p = this.pos;
      for (let i = 0; i < n; i++) {
        buf[p] = (L[i] + R[i]) / 2;
        let a = 0, b = 0;
        for (let k = 0; k < this.dl.length; k++) { let q = p - this.dl[k]; if (q < 0) q += Lb; a += buf[q] * this.gl[k]; }
        for (let k = 0; k < this.dr.length; k++) { let q = p - this.dr[k]; if (q < 0) q += Lb; b += buf[q] * this.gr_[k]; }
        A[i] = a * this.erNorm * this.erG; B[i] = b * this.erNorm * this.erG;
        p += 1; if (p >= Lb) p = 0;
      }
      this.pos = p;
      const vl = grow32(this, "vl", n), vr = grow32(this, "vr", n);
      for (let i = 0; i < n; i++) { vl[i] = L[i]; vr[i] = R[i]; }
      this.verb.process(vl, vr, n);
      for (let i = 0; i < n; i++) { A[i] += vl[i] * this.tailG; B[i] += vr[i] * this.tailG; }
      this.color.run(A, B, n);
      const wk = 0.3 + 1.2 * this.width;
      for (let i = 0; i < n; i++) {
        const mid = (A[i] + B[i]) * 0.5, side = (A[i] - B[i]) * 0.5 * wk;
        L[i] = (L[i] * this.dry + (mid + side) * this.wet) * this.out; R[i] = (R[i] * this.dry + (mid - side) * this.wet) * this.out;
      }
    }
    reset() { this.verb.reset(); this.color.reset(); if (this.buf) this.buf.fill(0); }
  }

  // ================================================================ ペダルボード（sc_pedals）
  /*PEDALS-BEGIN*/
  const PEDAL_MODELS = {"autopan":{"dsp":{"pan":true},"id":"autopan","knobs":[["rate",4.0],["depth",5.0],["wave",1.0]],"type":"trem"},"autowah":{"dsp":{"hi":2600.0,"lo":300.0,"trim":5.0},"id":"autowah","knobs":[["sens",6.0],["range",6.0],["q",6.0],["dir",0.0],["mix",8.0]],"type":"wah"},"b7k":{"dsp":{"blend":true,"clip":"hard","gain":[14.0,50.0],"grunt":true,"post":[[9000.0,0,0.7,"hcut"]],"split":250.0},"id":"b7k","knobs":[["drive",5.0],["grunt",5.0],["attack",5.0],["blend",5.0],["level",5.0]],"type":"dist"},"bboost":{"dsp":{"beq":true,"clip":"soft","gain":[0.0,16.0],"sat":0.3},"id":"bboost","knobs":[["drive",4.0],["bass",5.0],["treble",5.0],["level",5.0]],"type":"boost"},"bcomp":{"dsp":{"att":[5.0,60.0],"ratio":5.0,"rel":200},"id":"bcomp","knobs":[["level",5.0],["attack",5.0],["sustain",5.0]],"type":"comp"},"bd2":{"dsp":{"clip":"two","gain":[6.0,40.0],"post":[[7500.0,0,0.7,"hcut"]],"pre":[[60.0,0,0.7,"lcut"]],"tone":["tilt",1400.0,12.0],"trim":-2.5},"id":"bd2","knobs":[["drive",5.0],["tone",5.0],["level",5.0]],"type":"od"},"bender":{"dsp":{"clip":"fuzz","gain":[18.0,48.0],"post":[[30.0,0,0.7,"lcut"]],"pre":[[250.0,0,0.7,"lcut"]],"tone":["tilt",1500.0,10.0],"trim":-4.0},"id":"bender","knobs":[["drive",7.0],["tone",5.0],["level",5.0]],"type":"fuzz"},"bf2":{"dsp":{"fbmax":0.85,"hi":4.5,"lo":0.4},"id":"bf2","knobs":[["manual",5.0],["depth",5.0],["rate",4.0],["res",5.0],["stereo",0.0]],"type":"flanger"},"bmuff":{"dsp":{"blend":true,"clip":"muff","gain":[18.0,46.0],"post":[[7000.0,0,0.7,"hcut"]],"pre":[[35.0,0,0.7,"lcut"]],"tone":["blend",350.0,1100.0],"trim":3.0},"id":"bmuff","knobs":[["drive",6.0],["tone",5.0],["blend",5.0],["level",5.0]],"type":"fuzz"},"bod":{"dsp":{"beq":true,"blend":true,"clip":"hard","gain":[10.0,44.0],"post":[[7000.0,0,0.7,"hcut"]],"pre":[[40.0,0,0.7,"lcut"]],"trim":4.0},"id":"bod","knobs":[["drive",5.0],["bass",5.0],["treble",5.0],["blend",5.0],["level",5.0]],"type":"od"},"bphase":{"dsp":{"fb":0.3,"hi":1200.0,"lo":120.0,"lowkeep":true,"stages":6},"id":"bphase","knobs":[["speed",3.0],["depth",5.0],["res",4.0],["blend",5.0]],"type":"phaser"},"cboost":{"dsp":{"clip":"soft","gain":[0.0,18.0],"sat":0.25,"tone":["tilt",1200.0,8.0]},"id":"cboost","knobs":[["drive",4.0],["tone",5.0],["level",5.0]],"type":"boost"},"ce2":{"dsp":{"ctr":6.0,"dep":2.6,"mix":0.5,"tri":true,"wet_lp":5200.0},"id":"ce2","knobs":[["rate",4.0],["depth",5.0],["stereo",0.0]],"type":"chorus"},"ceb":{"dsp":{"ctr":7.0,"dep":2.4,"lowkeep":true,"mix":0.5,"wet_lp":6000.0},"id":"ceb","knobs":[["rate",4.0],["depth",5.0],["low",5.0],["level",6.0],["stereo",0.0]],"type":"chorus"},"ch1":{"dsp":{"ctr":7.5,"dep":2.2,"mix":0.5,"wet_lp":9000.0},"id":"ch1","knobs":[["level",6.0],["tone",5.0],["rate",4.0],["depth",5.0],["stereo",1.0]],"type":"chorus"},"clone":{"dsp":{"ctr":9.0,"dep":3.6,"mix":0.5,"tri":true,"wet_lp":7000.0},"id":"clone","knobs":[["rate",4.0],["depth",7.0],["stereo",0.0]],"type":"chorus"},"cry":{"dsp":{"hi":2300.0,"lo":380.0,"trim":4.0},"id":"cry","knobs":[["pos",5.0],["auto",4.0],["q",5.0],["level",5.0]],"type":"wah"},"cs3":{"dsp":{"att":[1.0,40.0],"ratio":6.0,"rel":180},"id":"cs3","knobs":[["level",5.0],["tone",5.0],["attack",5.0],["sustain",5.0]],"type":"comp"},"dd3":{"dsp":{"lpf":12000.0,"mod":0.0,"t":[40.0,800.0]},"id":"dd3","knobs":[["level",4.0],["feedback",4.0],["time",5.0],["stereo",0.0]],"type":"delay"},"detune":{"dsp":{},"id":"detune","knobs":[["detune",4.0],["mix",5.0],["level",5.0]],"type":"pitch"},"dim":{"dsp":{"ctr":8.0,"dep":1.2,"fixed_st":true,"mix":0.5,"wet_lp":9000.0},"id":"dim","knobs":[["mode",1.0],["level",6.0]],"type":"chorus"},"dm2":{"dsp":{"lpf":2600.0,"mod":8.0,"t":[30.0,320.0]},"id":"dm2","knobs":[["time",5.0],["level",4.0],["feedback",4.0],["stereo",0.0]],"type":"delay"},"ds1":{"dsp":{"clip":"hard","gain":[18.0,50.0],"post":[[8500.0,0,0.7,"hcut"]],"pre":[[100.0,0,0.7,"lcut"]],"tone":["blend",900.0,1100.0]},"id":"ds1","knobs":[["drive",6.0],["tone",5.0],["level",5.0]],"type":"dist"},"dyna":{"dsp":{"att":[2.0,2.0],"ratio":10.0,"rel":250,"tone_db":-1.5},"id":"dyna","knobs":[["level",5.0],["sustain",6.0]],"type":"comp"},"echo":{"dsp":{"lpf":3600.0,"mod":18.0,"t":[60.0,700.0]},"id":"echo","knobs":[["time",5.0],["feedback",4.0],["level",4.0],["tone",5.0],["stereo",0.0]],"type":"delay"},"epb":{"dsp":{"clip":"soft","gain":[2.0,18.0],"pre":[[120.0,1.5,0.8,"bell"],[3500.0,2.0,0.7,"hshelf"]],"sat":0.4},"id":"epb","knobs":[["drive",5.0],["level",5.0]],"type":"boost"},"face":{"dsp":{"clip":"fuzz","gain":[16.0,46.0],"post":[[30.0,0,0.7,"lcut"],[6500.0,0,0.7,"hcut"]],"pre":[[50.0,0,0.7,"lcut"]],"trim":-5.0},"id":"face","knobs":[["drive",7.0],["level",5.0]],"type":"fuzz"},"ge7":{"dsp":{"bands":[100,200,400,800,1600,3200,6400]},"id":"ge7","knobs":[["b0",5.0],["b1",5.0],["b2",5.0],["b3",5.0],["b4",5.0],["b5",5.0],["b6",5.0],["level",5.0]],"type":"eq"},"geb7":{"dsp":{"bands":[50,120,400,500,800,4500,10000]},"id":"geb7","knobs":[["b0",5.0],["b1",5.0],["b2",5.0],["b3",5.0],["b4",5.0],["b5",5.0],["b6",5.0],["level",5.0]],"type":"eq"},"guv":{"dsp":{"clip":"two","gain":[14.0,48.0],"post":[[6000.0,0,0.7,"hcut"]],"pre":[[90.0,0,0.7,"lcut"],[1200.0,4.0,0.8,"bell"]],"tone":["tilt",1500.0,10.0],"trim":-4.5},"id":"guv","knobs":[["drive",6.0],["tone",5.0],["level",5.0]],"type":"dist"},"hall":{"dsp":{"d":[1200.0,6000.0],"hi":11000.0,"mod":50,"size":3},"id":"hall","knobs":[["decay",5.0],["tone",5.0],["level",4.0]],"type":"reverb"},"harmtrem":{"dsp":{"harm":true},"id":"harmtrem","knobs":[["rate",4.0],["depth",5.0],["stereo",0.0]],"type":"trem"},"jet":{"dsp":{"depth_fixed":0.9,"fbmax":0.93,"hi":3.0,"lo":0.25},"id":"jet","knobs":[["manual",4.0],["rate",4.0],["res",7.0],["stereo",0.0]],"type":"flanger"},"klon":{"dsp":{"clean":0.55,"clip":"soft","gain":[4.0,36.0],"post":[[8000.0,0,0.7,"hcut"]],"tone":["treb",1800.0,9.0]},"id":"klon","knobs":[["drive",4.0],["tone",5.0],["level",5.0]],"type":"od"},"mistress":{"dsp":{"depth_fixed":0.8,"fbmax":0.6,"hi":6.0,"lo":0.8},"id":"mistress","knobs":[["rate",4.0],["manual",6.0],["res",4.0],["stereo",0.0]],"type":"flanger"},"mt2":{"dsp":{"clip":"hard2","gain":[24.0,62.0],"post":[[120.0,4.0,0.8,"bell"],[700.0,-7.0,0.8,"bell"],[3200.0,4.0,0.9,"bell"],[8000.0,0,0.7,"hcut"]],"pre":[[90.0,0,0.7,"lcut"]],"tone":["tilt",1500.0,10.0],"trim":-6.5},"id":"mt2","knobs":[["drive",6.0],["tone",5.0],["level",5.0]],"type":"dist"},"muff":{"dsp":{"clip":"muff","gain":[20.0,50.0],"post":[[9000.0,0,0.7,"hcut"]],"pre":[[60.0,0,0.7,"lcut"]],"tone":["blend",450.0,1300.0]},"id":"muff","knobs":[["drive",7.0],["tone",5.0],["level",5.0]],"type":"fuzz"},"ns2":{"dsp":{},"id":"ns2","knobs":[["thresh",4.0],["decay",4.0]],"type":"gate"},"oc2":{"dsp":{},"id":"oc2","knobs":[["direct",8.0],["oct1",6.0],["oct2",0.0]],"type":"pitch"},"ocd":{"dsp":{"clip":"hard","gain":[10.0,46.0],"pre":[[70.0,0,0.7,"lcut"],[160.0,2.0,1.0,"bell"]],"tone":["lp",2200.0,9500.0],"trim":-4.0},"id":"ocd","knobs":[["drive",5.0],["tone",5.0],["level",5.0]],"type":"od"},"od1":{"dsp":{"clip":"asym","gain":[8.0,36.0],"post":[[5200.0,0,0.7,"hcut"]],"pre":[[140.0,0,0.7,"lcut"],[900.0,3.0,0.7,"bell"]]},"id":"od1","knobs":[["drive",5.0],["level",5.0]],"type":"od"},"opto":{"dsp":{"att":[15.0,15.0],"ratio":3.0,"rel":300},"id":"opto","knobs":[["level",5.0],["blend",6.0],["sustain",5.0],["tone",5.0]],"type":"comp"},"p90":{"dsp":{"fb":0.35,"hi":1600.0,"lo":280.0,"stages":4},"id":"p90","knobs":[["speed",4.0]],"type":"phaser"},"plate":{"dsp":{"d":[800.0,4500.0],"hi":13000.0,"mod":40,"size":2},"id":"plate","knobs":[["decay",5.0],["tone",5.0],["level",4.0]],"type":"reverb"},"qtron":{"dsp":{"hi":1400.0,"lo":140.0,"trim":5.0},"id":"qtron","knobs":[["sens",6.0],["range",5.0],["q",6.0],["dir",0.0],["mix",6.0]],"type":"wah"},"rat":{"dsp":{"clip":"hard","gain":[16.0,56.0],"pre":[[60.0,0,0.7,"lcut"],[1000.0,3.0,0.7,"bell"]],"tone":["rat"],"trim":-5.5},"id":"rat","knobs":[["drive",6.0],["tone",4.0],["level",5.0]],"type":"dist"},"room":{"dsp":{"d":[300.0,1600.0],"hi":9000.0,"mod":30,"size":0},"id":"room","knobs":[["decay",4.0],["tone",5.0],["level",4.0]],"type":"reverb"},"sd1":{"dsp":{"clip":"asym","gain":[12.0,42.0],"post":[[7000.0,0,0.7,"hcut"]],"tone":["tilt",1600.0,10.0],"ts":600.0},"id":"sd1","knobs":[["drive",5.0],["tone",5.0],["level",5.0]],"type":"od"},"shimmer":{"dsp":{"d":[2500.0,9000.0],"hi":14000.0,"mod":70,"shim":true,"size":4},"id":"shimmer","knobs":[["decay",6.0],["shimmer",5.0],["level",5.0]],"type":"reverb"},"spring":{"dsp":{"d":[600.0,2600.0],"hi":5500.0,"mod":35,"size":1},"id":"spring","knobs":[["decay",5.0],["tone",5.0],["level",4.0]],"type":"reverb"},"stone":{"dsp":{"fb":0.15,"fb2":0.62,"hi":2200.0,"lo":200.0,"stages":4},"id":"stone","knobs":[["speed",4.0],["color",0.0]],"type":"phaser"},"tr2":{"dsp":{},"id":"tr2","knobs":[["rate",4.0],["depth",5.0],["wave",2.0],["stereo",0.0]],"type":"trem"},"treble":{"dsp":{"clip":"asym","gain":[6.0,26.0],"pre":[[700.0,0,0.6,"lcut"],[2500.0,4.0,0.7,"hshelf"]],"trim":9.0},"id":"treble","knobs":[["drive",6.0],["level",5.0]],"type":"boost"},"ts808":{"dsp":{"clip":"soft","gain":[12.0,41.0],"post":[[6500.0,0,0.7,"hcut"]],"tone":["ts"],"ts":720.0},"id":"ts808","knobs":[["drive",5.0],["tone",5.0],["level",5.0]],"type":"od"},"vib":{"dsp":{"ctr":5.0,"dep":2.0,"mix":1.0,"wet_lp":9000.0},"id":"vib","knobs":[["rate",4.0],["depth",5.0],["stereo",0.0]],"type":"chorus"},"vibe":{"dsp":{"fb":0.0,"hi":1500.0,"lo":180.0,"stages":4,"vibe":true},"id":"vibe","knobs":[["speed",4.0],["depth",6.0],["mode",0.0],["level",5.0]],"type":"phaser"},"vtrem":{"dsp":{"wave_fixed":0.0},"id":"vtrem","knobs":[["rate",4.0],["depth",6.0],["stereo",0.0]],"type":"trem"},"whammy":{"dsp":{},"id":"whammy","knobs":[["interval",9.0],["mix",5.0],["level",5.0]],"type":"pitch"}};
  const PEDAL_DEFAULT = {"bass_board":[{"id":"d0","model":"bcomp","on":true,"type":"comp","v":{"attack":5.0,"level":5.0,"sustain":5.0}},{"id":"d1","model":"bod","on":false,"type":"od","v":{"bass":5.0,"blend":5.0,"drive":4.0,"level":5.0,"treble":5.0}},{"id":"d2","model":"ceb","on":false,"type":"chorus","v":{"depth":5.0,"level":6.0,"low":5.0,"rate":4.0,"stereo":0.0}},{"id":"d3","model":"geb7","on":true,"type":"eq","v":{"b0":5.0,"b1":5.0,"b2":5.0,"b3":5.0,"b4":5.0,"b5":5.0,"b6":5.0,"level":5.0}}],"gtr_board":[{"id":"d0","model":"cs3","on":true,"type":"comp","v":{"attack":5.0,"level":5.0,"sustain":5.0,"tone":5.0}},{"id":"d1","model":"ts808","on":true,"type":"od","v":{"drive":4.0,"level":6.0,"tone":5.0}},{"id":"d2","model":"ch1","on":false,"type":"chorus","v":{"depth":5.0,"level":6.0,"rate":4.0,"stereo":1.0,"tone":5.0}},{"id":"d3","model":"dd3","on":true,"type":"delay","v":{"feedback":3.0,"level":3.0,"stereo":0.0,"time":5.0}},{"id":"d4","model":"spring","on":true,"type":"reverb","v":{"decay":5.0,"level":3.0,"tone":5.0}}]};
  /*PEDALS-END*/
  const INTERVALS = [-24, -12, -7, -5, -3, 3, 4, 5, 7, 12, 24];
  const T03 = tanh(0.3);
  function pclip(kind, u) {
    let c;
    switch (kind) {
      case "asym": return (tanh(u + 0.3) - T03) / (1 - T03 * 0.5);
      case "hard": c = Math.max(-1, Math.min(1, u)); return 1.5 * c - 0.5 * c * c * c;
      case "two": return tanh(1.6 * tanh(u));
      case "hard2": c = Math.max(-1, Math.min(1, u)); c = 1.5 * c - 0.5 * c * c * c; c = Math.max(-1, Math.min(1, c * 3)); return 1.5 * c - 0.5 * c * c * c;
      case "fuzz": { const v = u + 0.15; return v > 0 ? tanh(v * 1.3) : tanh(v * 3) * 0.72; }
      case "muff": c = tanh(u * 1.5); c = Math.max(-1, Math.min(1, c * 4)); return 1.5 * c - 0.5 * c * c * c;
      default: return tanh(u);
    }
  }
  class OS2 {
    constructor() { this.up = new St(); this.dn = new St(); this.sr = null; }
    set(sr) {
      if (sr === this.sr) return;
      this.sr = sr;
      const nodes = [[sr * 0.42, 0, 0.707, "hcut"], [sr * 0.42, 0, 0.54, "hcut"]];
      this.up.set(sosOf(nodes, sr * 2)); this.dn.set(sosOf(nodes, sr * 2));
    }
    run(A, B, n, fn) {      // A・B を書きかえる
      const m = 2 * n, U = grow(this, "u", m), V = grow(this, "v", m);
      for (let i = 0; i < m; i++) { U[i] = 0; V[i] = 0; }
      for (let i = 0; i < n; i++) { U[2 * i] = A[i] * 2; V[2 * i] = B[i] * 2; }
      this.up.run(U, V, m);
      for (let i = 0; i < m; i++) { U[i] = fn(U[i]); V[i] = fn(V[i]); }
      this.dn.run(U, V, m);
      for (let i = 0; i < n; i++) { A[i] = U[2 * i]; B[i] = V[2 * i]; }
    }
    reset() { this.up.reset(); this.dn.reset(); }
  }
  function pdefaults(model) { const m = PEDAL_MODELS[model]; const o = {}; if (m) for (const k of m.knobs) o[k[0]] = Number(k[1]); return o; }
  function hasKnob(m, k) { return m.knobs.some((x) => x[0] === k); }
  function sos2(nodes, sr) { return sosN(nodes || [], sr); }
  class Pedal {
    constructor(sr) { this.sr = sr; this.key = null; this.m = null; this.v = {}; this.bass = false; }
    set(model, vals, sr, bass) {
      const key = JSON.stringify([model, Object.keys(vals).sort().map((k) => [k, Number(vals[k])]), bass]);
      if (key === this.key) return;
      const nm = !this.m || this.m.id !== model;
      this.key = key; this.m = PEDAL_MODELS[model]; this.d = this.m.dsp;
      this.v = Object.assign(pdefaults(model), vals); this.bass = bass;
      if (nm) this.reset();
      this.design();
    }
    K(k, d) { const v = this.v[k]; return v === undefined || v === null ? (d === undefined ? 5 : d) : Number(v); }
    reset() {}
    cp(A, B, n, ka, kb) { const X = grow(this, ka, n), Y = grow(this, kb, n); for (let i = 0; i < n; i++) { X[i] = A[i]; Y[i] = B[i]; } return [X, Y]; }
  }
  class DrivePedal extends Pedal {
    constructor(sr) { super(sr); for (const k of ["pre", "hp", "post", "tone", "tlp", "thp", "lo", "hi", "beq"]) this[k] = new St(); this.os = new OS2(); }
    reset() { for (const k of ["pre", "hp", "post", "tone", "tlp", "thp", "lo", "hi", "beq"]) this[k].reset(); this.os.reset(); }
    design() {
      const d = this.d, sr = this.sr, K = (k, dd) => this.K(k, dd);
      this.os.set(sr);
      const gg = d.gain || [10, 40];
      this.g = undb(gg[0] + (gg[1] - gg[0]) * K("drive") / 10);
      this.clipk = d.clip || "soft";
      this.pre.set(sos2(d.pre, sr));
      this.hp.set(d.ts ? sosOf([[d.ts, 0, 0.7, "lcut"]], sr) : null);
      if (d.split) { this.hp.set(sosOf([[d.split, 0, 0.7, "lcut"]], sr)); this.lo.set(sosOf([[d.split * 0.6, 0, 0.7, "hcut"]], sr)); }
      let post = (d.post || []).slice();
      if (d.grunt) post = post.concat([[180, k10(K("grunt")) * 8, 0.8, "bell"], [2500, k10(K("attack")) * 8, 0.8, "bell"]]);
      this.post.set(sos2(post, sr));
      const tone = d.tone, t = K("tone");
      this.tmode = null;
      if (tone) {
        if (tone[0] === "tilt") { const k = k10(t); this.tone.set(sos2([[tone[1], k * tone[2] / 2, 0.6, "hshelf"], [tone[1], -k * tone[2] / 2, 0.6, "lshelf"]], sr)); }
        else if (tone[0] === "treb") this.tone.set(sos2([[tone[1], k10(t) * tone[2], 0.6, "hshelf"]], sr));
        else if (tone[0] === "lp") this.tone.set(sos2([[tone[1] * Math.pow(tone[2] / tone[1], t / 10), 0, 0.6, "hcut"]], sr));
        else if (tone[0] === "ts") this.tone.set(sos2([[1500, -12 + 1.6 * t, 0.6, "hshelf"]], sr));
        else if (tone[0] === "rat") this.tone.set(sos2([[16000 * Math.pow(0.035, t / 10), 0, 0.6, "hcut"]], sr));
        else if (tone[0] === "blend") { this.tmode = "blend"; this.tlp.set(sos2([[tone[1], 0, 0.6, "hcut"]], sr)); this.thp.set(sos2([[tone[2], 0, 0.6, "lcut"]], sr)); this.tb = t / 10; }
      } else this.tone.set(null);
      this.beq.set(d.beq ? sos2([[120, k10(K("bass")) * 10, 0.7, "lshelf"], [2200, k10(K("treble")) * 10, 0.7, "hshelf"]], sr) : null);
      const sat = d.sat;
      let su = 0, sy = 0;
      for (let i = 0; i < 256; i++) {
        const u = 0.25 * sin(2 * PI * i / 64);
        let y = sat ? tanh(u * this.g * sat) / sat : pclip(this.clipk, u * this.g);
        if (d.ts) y *= 0.6;
        su += u * u; sy += y * y;
      }
      this.comp = sqrt(su / 256) / Math.max(1e-6, sqrt(sy / 256));
      if (d.ts) this.comp *= 0.6;
      if (d.clean) this.comp *= 0.8;
      this.out = undb((K("level") - 5) * 2.6 + (d.trim || 0));
      this.blend = d.blend ? K("blend") / 10 : null;
    }
    process(A, B, n) {
      const d = this.d, g = this.g, ck = this.clipk, sat = d.sat;
      const [X0, X1] = this.cp(A, B, n, "x0", "x1");
      this.pre.run(A, B, n);
      const [a0, a1] = this.cp(A, B, n, "a0", "a1");          // a
      if (d.ts) {
        this.hp.run(A, B, n); this.os.run(A, B, n, (u) => pclip(ck, u * g));
        for (let i = 0; i < n; i++) { A[i] = a0[i] + A[i] * this.comp; B[i] = a1[i] + B[i] * this.comp; }
      } else {
        if (d.split) this.hp.run(A, B, n);
        this.os.run(A, B, n, sat && !d.split ? (u) => tanh(u * g * sat) / sat : (u) => pclip(ck, u * g));
        for (let i = 0; i < n; i++) { A[i] *= this.comp; B[i] *= this.comp; }
      }
      if (d.clean) {
        const k = Math.max(0.15, 0.7 - this.K("drive") * 0.05), c = k * sqrt(this.g) * 0.35, e = 1 - k * 0.5;
        for (let i = 0; i < n; i++) { A[i] = a0[i] * c + A[i] * e; B[i] = a1[i] * c + B[i] * e; }
      }
      this.post.run(A, B, n);
      if (this.tmode === "blend") {
        const [h0, h1] = this.cp(A, B, n, "h0", "h1");
        this.tlp.run(A, B, n); this.thp.run(h0, h1, n);
        for (let i = 0; i < n; i++) { A[i] = A[i] * (1 - this.tb) + h0[i] * this.tb * 1.3; B[i] = B[i] * (1 - this.tb) + h1[i] * this.tb * 1.3; }
      } else this.tone.run(A, B, n);
      this.beq.run(A, B, n);
      if (this.blend !== null) {
        const bl = this.blend;
        if (d.split) {
          const [l0, l1] = this.cp(X0, X1, n, "l0", "l1");
          this.lo.run(l0, l1, n);
          for (let i = 0; i < n; i++) { A[i] = l0[i] + A[i] * bl + X0[i] * (1 - bl) * 0.4; B[i] = l1[i] + B[i] * bl + X1[i] * (1 - bl) * 0.4; }
        } else for (let i = 0; i < n; i++) { A[i] = A[i] * bl + X0[i] * (1 - bl); B[i] = B[i] * bl + X1[i] * (1 - bl); }
      }
      for (let i = 0; i < n; i++) { A[i] *= this.out; B[i] *= this.out; }
    }
  }
  class CompPedal extends Pedal {
    constructor(sr) { super(sr); this.c = new Dyn(sr); this.tone = new St(); }
    reset() { this.c.reset(); this.tone.reset(); }
    design() {
      const d = this.d, s = this.K("sustain"), thr = -10 - s * 3.4, ratio = d.ratio || 4, at = d.att || [2, 40];
      const att = at[1] !== at[0] ? at[0] * Math.pow(at[1] / at[0], this.K("attack") / 10) : at[0];
      const mk = Math.min(22, -thr * (1 - 1 / ratio) * 0.45);
      const mix = hasKnob(this.m, "blend") ? this.K("blend", 10) * 10 : 100;
      this.c.set({ threshold_db: thr, ratio, knee_db: 6, attack_ms: att, release_ms: d.rel === undefined ? 200 : d.rel, makeup_db: mk + (this.K("level") - 5) * 2.4, mix });
      this.tone.set(sosOf([[2500, k10(this.K("tone")) * 6 + (d.tone_db || 0), 0.7, "hshelf"]], this.sr));
    }
    process(A, B, n) { dynOn(this.c, A, B, n); this.tone.run(A, B, n); }
  }
  class GatePedal extends Pedal {
    constructor(sr) { super(sr); this.g = new Expander(sr); }
    reset() { this.g.reset(); }
    design() { this.g.set({ threshold_db: -78 + this.K("thresh") * 5, range_db: 50, ratio: 30, attack_ms: 0.5, hold_ms: 25, release_ms: 15 + this.K("decay") * 40 }); }
    process(A, B, n) { this.g.process(A, B, n); for (let i = 0; i < n; i++) { A[i] = Math.fround(A[i]); B[i] = Math.fround(B[i]); } }
  }
  class WahPedal extends Pedal {
    constructor(sr) { super(sr); this.z = [[0, 0], [0, 0]]; this.es = 0; this.ph = 0; this.hp = new St(); this.lo = new St(); }
    reset() { this.z = [[0, 0], [0, 0]]; this.es = 0; this.ph = 0; this.hp.reset(); this.lo.reset(); }
    design() {
      const d = this.d, sr = this.sr;
      this.lof = d.lo === undefined ? 350 : d.lo; this.hif = d.hi === undefined ? 2300 : d.hi;
      this.qk = 1 / (1.5 + this.K("q") * 0.9); this.auto = this.m.id === "cry";
      this.out = undb((this.K("level") - 5) * 2.4 + (d.trim || 0)); this.mix = this.K("mix", 10) / 10;
      this.att = exp(-1 / (0.004 * sr)); this.rel = exp(-1 / (0.12 * sr));
      this.hp.set(sosOf([[60, 0, 0.7, "lcut"]], sr)); this.lo.set(sosOf([[this.lof * 0.8, 0, 0.7, "hcut"]], sr));
    }
    process(A, B, n) {
      const sr = this.sr, G = grow(this, "gg", n);
      if (this.auto) {
        const sp = this.K("auto"), pos0 = this.K("pos") / 10;
        if (sp > 0.05) {
          const rate = 0.25 + sp * 0.55, ph0 = this.ph, w = 0.4 + 0.6 * pos0;
          for (let i = 0; i < n; i++) { let pos = 0.5 + 0.5 * sin(ph0 + 2 * PI * rate * i / sr); pos = pos * w + (1 - w) * 0.1; G[i] = pos; }
          this.ph = (ph0 + 2 * PI * rate * n / sr) % (2 * PI);
        } else for (let i = 0; i < n; i++) G[i] = pos0;
      } else {
        const sens = undb(-6 + this.K("sens") * 3.6), rk = 0.3 + 0.07 * this.K("range"), dir = Math.round(this.K("dir", 0)) === 1;
        let e = this.es;
        for (let i = 0; i < n; i++) {
          const v = Math.max(abs(A[i]), abs(B[i]));
          e = v > e ? v + (e - v) * this.att : v + (e - v) * this.rel;
          let pos = Math.max(0, Math.min(1, e * sens * 3)) * rk;
          G[i] = dir ? 1 - pos : pos;
        }
        this.es = e;
      }
      for (let i = 0; i < n; i++) { const f = this.lof * Math.pow(this.hif / this.lof, G[i]); G[i] = Math.tan(PI * Math.min(f, sr * 0.45) / sr); }
      const [X0, X1] = this.cp(A, B, n, "x0", "x1"), k = this.qk;
      for (let c = 0; c < 2; c++) {
        const X = c ? B : A, z = this.z[c];
        let ic1 = z[0], ic2 = z[1];
        for (let i = 0; i < n; i++) {
          const gg = G[i], a1 = 1 / (1 + gg * (gg + k)), a2 = gg * a1, a3 = gg * a2;
          const v3 = X[i] - ic2, v1 = a1 * ic1 + a2 * v3, v2 = ic2 + a2 * ic1 + a3 * v3;
          ic1 = 2 * v1 - ic1; ic2 = 2 * v2 - ic2; X[i] = v1 * k;
        }
        z[0] = ic1; z[1] = ic2;
      }
      if (this.auto) for (let i = 0; i < n; i++) { A[i] = A[i] * 2.2 + X0[i] * 0.12; B[i] = B[i] * 2.2 + X1[i] * 0.12; }
      else {
        const mx = this.mix;
        for (let i = 0; i < n; i++) { A[i] = A[i] * 4 * mx + X0[i] * (1 - mx); B[i] = B[i] * 4 * mx + X1[i] * (1 - mx); }
        if (this.m.id === "qtron") {
          const [l0, l1] = this.cp(X0, X1, n, "l0", "l1"); this.lo.run(l0, l1, n);
          for (let i = 0; i < n; i++) { A[i] += l0[i] * 0.5 * mx; B[i] += l1[i] * 0.5 * mx; }
        }
      }
      for (let i = 0; i < n; i++) { A[i] *= this.out; B[i] *= this.out; }
    }
  }
  class PitchPedal extends Pedal {
    constructor(sr) { super(sr); this.sh = {}; }
    reset() { this.sh = {}; }
    shift(name, X, n, ratio, win, out) {
      const L = Math.trunc(win) + 64;
      let st = this.sh[name];
      if (!st || st.buf.length < L) st = this.sh[name] = { buf: new Float64Array(L * 2), w: 0, ph: 0 };
      const buf = st.buf, BL = buf.length, inc = (1 - ratio) / win;
      let w = st.w, ph = st.ph;
      for (let i = 0; i < n; i++) {
        buf[w] = X[i];
        ph += inc; if (ph >= 1) ph -= 1; else if (ph < 0) ph += 1;
        let ph2 = ph + 0.5; if (ph2 >= 1) ph2 -= 1;
        let o = 0;
        for (let k = 0; k < 2; k++) {
          const p = k === 0 ? ph : ph2, d = p * win + 2;
          let rp = w - d; while (rp < 0) rp += BL;
          const i0 = Math.trunc(rp), fr = rp - i0;
          o += (buf[i0 % BL] * (1 - fr) + buf[(i0 + 1) % BL] * fr) * (0.5 - 0.5 * cos(6.283185307179586 * p));
        }
        out[i] = o;
        w += 1; if (w >= BL) w = 0;
      }
      st.w = w; st.ph = ph;
    }
    design() { this.out = undb((this.K("level") - 5) * 2.4); }
    process(A, B, n) {
      const id = this.m.id, sr = this.sr, win = (this.bass ? 0.085 : 0.055) * sr;
      const W1 = grow(this, "w1", n), W2 = grow(this, "w2", n);
      if (id === "oc2") {
        const M = grow(this, "mm", n);
        for (let i = 0; i < n; i++) M[i] = 0.5 * (A[i] + B[i]);
        this.shift("o1", M, n, 0.5, win * 1.3, W1); this.shift("o2", M, n, 0.25, win * 1.6, W2);
        const k1 = (this.K("oct1") / 10) * 1.2, k2 = (this.K("oct2") / 10) * 1.2, dr = this.K("direct") / 10;
        for (let i = 0; i < n; i++) { const w = W1[i] * k1 + W2[i] * k2; A[i] = A[i] * dr + w; B[i] = B[i] * dr + w; }
        return;
      }
      if (id === "detune") {
        const c = 2.5 * this.K("detune");
        this.shift("l", A, n, Math.pow(2, c / 1200), win * 0.6, W1); this.shift("r", B, n, Math.pow(2, -c / 1200), win * 0.6, W2);
        const mix = this.K("mix") / 10, o = this.out;
        for (let i = 0; i < n; i++) { A[i] = (A[i] * (1 - mix * 0.5) + W1[i] * mix) * o; B[i] = (B[i] * (1 - mix * 0.5) + W2[i] * mix) * o; }
        return;
      }
      const iv = INTERVALS[Math.max(0, Math.min(INTERVALS.length - 1, Math.round(this.K("interval", 9))))];
      const ratio = Math.pow(2, iv / 12), w = win * (ratio < 1 ? 1.4 : 1);
      this.shift("l", A, n, ratio, w, W1); this.shift("r", B, n, ratio, w, W2);
      const mix = this.K("mix") / 10, o = this.out;
      for (let i = 0; i < n; i++) { A[i] = (A[i] * (1 - mix) + W1[i] * mix * 1.1) * o; B[i] = (B[i] * (1 - mix) + W2[i] * mix * 1.1) * o; }
    }
  }
  class EqPedal extends Pedal {
    constructor(sr) { super(sr); this.f = new St(); }
    reset() { this.f.reset(); }
    design() {
      this.f.set(sos2(this.d.bands.map((f, i) => [Number(f), k10(this.K("b" + i)) * 15, 1.1, "bell"]), this.sr));
      this.out = undb((this.K("level") - 5) * 3);
    }
    process(A, B, n) { this.f.run(A, B, n); for (let i = 0; i < n; i++) { A[i] *= this.out; B[i] *= this.out; } }
  }
  class ModPedal extends Pedal {
    constructor(sr) { super(sr); this.N = 8192; this.buf = [new Float64Array(8192), new Float64Array(8192)]; this.w = 0; this.ph = 0; this.wlp = new St(); this.whp = new St(); }
    reset() { this.buf[0].fill(0); this.buf[1].fill(0); this.ph = 0; this.wlp.reset(); this.whp.reset(); }
    design() {
      const d = this.d, sr = this.sr, typ = this.m.type, K = (k, dd) => this.K(k, dd);
      this.stereo = !!d.fixed_st || Math.round(K("stereo", 0)) === 1;
      if (typ === "flanger") {
        const lo = d.lo === undefined ? 0.4 : d.lo, hi = d.hi === undefined ? 4.5 : d.hi;
        this.ctr = lo * Math.pow(hi / lo, K("manual") / 10) * 0.001 * sr;
        const dep = d.depth_fixed !== undefined && d.depth_fixed !== null ? d.depth_fixed : K("depth") / 10;
        this.dep = this.ctr * 0.9 * dep;
        this.fb = (d.fbmax === undefined ? 0.8 : d.fbmax) * (K("res") / 10);
        this.rate = 0.05 + Math.pow(K("rate") / 10, 2) * 4; this.mix = 0.5; this.tri = true; this.wlp.set(null);
      } else {
        if (this.m.id === "dim") {
          const mode = Math.max(0, Math.min(3, Math.round(K("mode", 1))));
          this.rate = [0.25, 0.4, 0.5, 0.7][mode]; this.dep = [0.6, 0.9, 1.3, 1.8][mode] * 0.001 * sr;
        } else {
          this.rate = 0.1 + Math.pow(K("rate") / 10, 1.6) * 6;
          this.dep = (d.dep === undefined ? 2 : d.dep) * (0.1 + 0.9 * K("depth") / 10) * 0.001 * sr;
        }
        this.ctr = (d.ctr === undefined ? 7 : d.ctr) * 0.001 * sr; this.fb = 0;
        this.mix = d.mix === undefined ? 0.5 : d.mix;
        if (hasKnob(this.m, "level")) this.mix = this.mix * (K("level") / 6);
        this.tri = !!d.tri;
        const lp = (d.wet_lp === undefined ? 8000 : d.wet_lp) * (hasKnob(this.m, "tone") ? Math.pow(2, k10(K("tone")) * 0.8) : 1);
        this.wlp.set(sosOf([[Math.min(lp, sr * 0.45), 0, 0.7, "hcut"]], sr));
      }
      this.dry = this.m.id === "vib" ? 0 : 1;
      this.whp.set(d.lowkeep ? sosOf([[80 * Math.pow(6, K("low") / 10), 0, 0.7, "lcut"]], sr) : null);
      this.ctr = Math.max(this.ctr, this.dep + 3);
    }
    process(A, B, n) {
      const sr = this.sr, ph0 = this.ph, N = this.N, buf = this.buf, fb = this.fb;
      const lfo = (p) => (this.tri ? 2 / PI * Math.asin(sin(p)) : sin(p));
      const W0 = grow(this, "w0", n), W1 = grow(this, "w1", n);
      let w = this.w;
      for (let i = 0; i < n; i++) {
        const ph = ph0 + 2 * PI * this.rate * i / sr;
        const l0 = lfo(ph), l1 = this.stereo ? lfo(ph + PI) : l0;
        const dd = [this.ctr + this.dep * l0, this.ctr + this.dep * l1];
        for (let c = 0; c < 2; c++) {
          let rp = w - dd[c]; while (rp < 0) rp += N;
          const i0 = Math.trunc(rp), fr = rp - i0;
          const v = buf[c][i0 % N] * (1 - fr) + buf[c][(i0 + 1) % N] * fr;
          (c ? W1 : W0)[i] = v;
          buf[c][w] = (c ? B : A)[i] + v * fb;
        }
        w += 1; if (w >= N) w = 0;
      }
      this.w = w; this.ph = (ph0 + 2 * PI * this.rate * n / sr) % (2 * PI);
      this.wlp.run(W0, W1, n); this.whp.run(W0, W1, n);
      if (this.m.id === "dim") for (let i = 0; i < n; i++) { const a = W0[i], b = W1[i]; W0[i] = a * 0.7 + b * 0.3; W1[i] = b * 0.7 + a * 0.3; }
      if (this.dry === 0) { for (let i = 0; i < n; i++) { A[i] = W0[i]; B[i] = W1[i]; } return; }
      const k = 1 - this.mix * 0.35;
      for (let i = 0; i < n; i++) { A[i] = A[i] * k + W0[i] * this.mix; B[i] = B[i] * k + W1[i] * this.mix; }
    }
  }
  class PhaserPedal extends Pedal {
    constructor(sr) { super(sr); this.z = null; this.last = [0, 0]; this.ph = 0; this.lo = new St(); this.hi = new St(); }
    reset() { if (this.z) { this.z[0].fill(0); this.z[1].fill(0); } this.last = [0, 0]; this.ph = 0; this.lo.reset(); this.hi.reset(); }
    design() {
      const d = this.d, sr = this.sr, ns = d.stages === undefined ? 4 : d.stages;
      if (!this.z || this.z[0].length !== ns) this.z = [new Float64Array(ns), new Float64Array(ns)];
      this.rate = 0.08 + Math.pow(this.K("speed") / 10, 1.7) * 7;
      let fb = d.fb === undefined ? 0.3 : d.fb;
      if (this.m.id === "stone" && Math.round(this.K("color", 0)) === 1) fb = d.fb2 === undefined ? 0.6 : d.fb2;
      if (hasKnob(this.m, "res")) fb = 0.8 * this.K("res") / 10;
      this.fb = fb;
      this.depth = hasKnob(this.m, "depth") ? this.K("depth", 10) / 10 : 1;
      if (this.m.id === "vibe") this.depth = this.K("depth") / 10;
      this.vib = this.m.id === "vibe" && Math.round(this.K("mode", 0)) === 1;
      this.out = undb((this.K("level") - 5) * 2.4);
      if (d.lowkeep) { this.lo.set(sosOf([[180, 0, 0.7, "hcut"]], sr)); this.hi.set(sosOf([[180, 0, 0.7, "lcut"]], sr)); }
      this.blend = this.K("blend", 10) / 10;
    }
    process(A, B, n) {
      const d = this.d, sr = this.sr, ph0 = this.ph, a = grow(this, "aa", n);
      const lo = d.lo === undefined ? 250 : d.lo, hi = d.hi === undefined ? 1800 : d.hi;
      for (let i = 0; i < n; i++) {
        const ph = ph0 + 2 * PI * this.rate * i / sr, s = sin(ph);
        let l = d.vibe ? 0.5 + 0.5 * Math.sign(s) * Math.pow(abs(s), 0.6) : 0.5 + 0.5 * s;
        l = 0.5 + (l - 0.5) * this.depth;
        const t = Math.tan(PI * Math.min(lo * Math.pow(hi / lo, l), sr * 0.45) / sr);
        a[i] = (t - 1) / (t + 1);
      }
      this.ph = (ph0 + 2 * PI * this.rate * n / sr) % (2 * PI);
      const [X0, X1] = this.cp(A, B, n, "x0", "x1");
      if (d.lowkeep) this.hi.run(A, B, n);                 // A・B＝src
      const [S0, S1] = this.cp(A, B, n, "s0", "s1");
      const ns = this.z[0].length;
      for (let c = 0; c < 2; c++) {
        const X = c ? B : A, z = this.z[c];
        let last = this.last[c];
        for (let i = 0; i < n; i++) {
          let v = X[i] + last * this.fb;
          const aa = a[i];
          for (let s = 0; s < ns; s++) { const o = aa * v + z[s]; z[s] = v - aa * o; v = o; }
          last = v; X[i] = v;
        }
        this.last[c] = last;
      }
      if (!this.vib) for (let i = 0; i < n; i++) { A[i] = (S0[i] + A[i]) * 0.6; B[i] = (S1[i] + B[i]) * 0.6; }
      if (d.lowkeep) {
        this.lo.run(X0, X1, n);
        const bl = this.blend;
        for (let i = 0; i < n; i++) { A[i] = X0[i] + A[i] * bl + S0[i] * (1 - bl); B[i] = X1[i] + B[i] * bl + S1[i] * (1 - bl); }
      }
      for (let i = 0; i < n; i++) { A[i] *= this.out; B[i] *= this.out; }
    }
  }
  class TremPedal extends Pedal {
    constructor(sr) { super(sr); this.ph = 0; this.lo = new St(); this.hi = new St(); }
    reset() { this.ph = 0; this.lo.reset(); this.hi.reset(); }
    design() {
      const d = this.d, sr = this.sr;
      this.rate = 1 + Math.pow(this.K("rate") / 10, 1.4) * 11; this.depth = this.K("depth") / 10;
      this.wave = d.wave_fixed !== undefined && d.wave_fixed !== null ? d.wave_fixed : this.K("wave", 2) / 10;
      this.stereo = !!d.pan || Math.round(this.K("stereo", 0)) === 1;
      if (d.harm) { this.lo.set(sosOf([[700, 0, 0.7, "hcut"]], sr)); this.hi.set(sosOf([[700, 0, 0.7, "lcut"]], sr)); }
    }
    shape(p) { const k = 1 + this.wave * 12; return 0.5 + 0.5 * tanh(k * sin(p)) / tanh(k); }
    process(A, B, n) {
      const d = this.d, sr = this.sr, ph0 = this.ph, dep = this.depth;
      const Ga = grow(this, "ga", n), Gb = grow(this, "gb", n);
      for (let i = 0; i < n; i++) { const ph = ph0 + 2 * PI * this.rate * i / sr; Ga[i] = this.shape(ph); Gb[i] = this.shape(ph + PI); }
      this.ph = (ph0 + 2 * PI * this.rate * n / sr) % (2 * PI);
      if (d.harm) {
        const [h0, h1] = this.cp(A, B, n, "h0", "h1");
        this.lo.run(A, B, n); this.hi.run(h0, h1, n);
        for (let i = 0; i < n; i++) {
          const ga = 1 - dep * Ga[i], gb = 1 - dep * Gb[i];
          if (this.stereo) { A[i] = (A[i] * ga + h0[i] * gb) * 1.1; B[i] = (B[i] * gb + h1[i] * ga) * 1.1; }
          else { A[i] = A[i] * ga + h0[i] * gb; B[i] = B[i] * ga + h1[i] * gb; }
        }
        return;
      }
      if (d.pan) {
        for (let i = 0; i < n; i++) {
          const m = 0.5 * (A[i] + B[i]), side = 0.5 * (A[i] - B[i]);
          const gl = sqrt(Math.max(0, Math.min(1, 1 - dep * Ga[i]))), gr = sqrt(Math.max(0, Math.min(1, 1 - dep * Gb[i])));
          A[i] = (m + side) * gl * 1.2; B[i] = (m - side) * gr * 1.2;
        }
        return;
      }
      const k = 1 + dep * 0.3;
      for (let i = 0; i < n; i++) {
        if (this.stereo) { A[i] = A[i] * (1 - dep * Ga[i]) * k; B[i] = B[i] * (1 - dep * Gb[i]) * k; }
        else { const g = 1 - dep * Ga[i]; A[i] = A[i] * g * k; B[i] = B[i] * g * k; }
      }
    }
  }
  class DelayPedal extends Pedal {
    constructor(sr) { super(sr); this.dl = new ModDelay(sr); }
    reset() { this.dl.reset(); }
    design() {
      const d = this.d, t = d.t || [40, 800], ms = t[0] * Math.pow(t[1] / t[0], this.K("time") / 10);
      const lpf = (d.lpf === undefined ? 8000 : d.lpf) * (hasKnob(this.m, "tone") ? Math.pow(2, k10(this.K("tone")) * 1.2) : 1);
      this.dl.set({ delay_ms: ms, lr_ms: 0, feedback: this.K("feedback") * 8.8, lpf_hz: Math.min(18000, lpf), depth: d.mod || 0, rate_hz: 0.6,
        ping: Math.round(this.K("stereo", 0)), mix: this.K("level") * 5 });
    }
    process(A, B, n) { this.dl.process(A, B, n); for (let i = 0; i < n; i++) { A[i] = Math.fround(A[i]); B[i] = Math.fround(B[i]); } }
  }
  class ReverbPedal extends Pedal {
    constructor(sr) { super(sr); this.rv = new Crystal(sr); }
    reset() { this.rv.reset(); }
    design() {
      const d = this.d, dd = d.d || [800, 4000];
      this.rv.set({ decay_ms: dd[0] * Math.pow(dd[1] / dd[0], this.K("decay") / 10), size: d.size === undefined ? 2 : d.size, predelay_ms: 6, damp_lo_hz: 180,
        damp_hi_hz: d.hi === undefined ? 9000 : d.hi, tone: k10(this.K("tone")) * 60, sparkle: 50, mod: d.mod === undefined ? 40 : d.mod, width: 0, sides_hz: 160,
        shimmer: d.shim ? this.K("shimmer") * 8 : 0, shimmer_up: 0, mix: this.K("level") * 6 });
    }
    process(A, B, n) {
      const vl = grow32(this, "vl", n), vr = grow32(this, "vr", n);
      for (let i = 0; i < n; i++) { vl[i] = A[i]; vr[i] = B[i]; }
      this.rv.process(vl, vr, n);
      for (let i = 0; i < n; i++) { A[i] = vl[i]; B[i] = vr[i]; }
    }
  }
  const PEDAL_CLASSES = { comp: CompPedal, gate: GatePedal, wah: WahPedal, pitch: PitchPedal, boost: DrivePedal, od: DrivePedal, dist: DrivePedal,
    fuzz: DrivePedal, eq: EqPedal, chorus: ModPedal, flanger: ModPedal, phaser: PhaserPedal, trem: TremPedal, delay: DelayPedal, reverb: ReverbPedal };
  class Board {
    constructor(sr, kind) { this.sr = sr; this.kind = kind; this.peds = {}; this.order = []; this.key = null; this.inG = 1; this.outG = 1; }
    set(p) {
      p = p || {};
      const board = Array.isArray(p.board) ? p.board : PEDAL_DEFAULT[this.kind];
      const key = JSON.stringify([board, num(p.in_db, 0), num(p.out_db, 0)]);
      if (key === this.key) return;
      this.key = key; this.inG = undb(num(p.in_db, 0)); this.outG = undb(num(p.out_db, 0));
      const bass = this.kind === "bass_board", used = [];
      for (const ped of board) {
        const mid = ped.model;
        if (!PEDAL_MODELS[mid]) continue;
        const pid = ped.id || mid, typ = PEDAL_MODELS[mid].type, C = PEDAL_CLASSES[typ];
        if (!C) continue;
        let obj = this.peds[pid];
        if (!obj || !(obj instanceof C)) obj = this.peds[pid] = new C(this.sr);
        const v = {}; for (const k in (ped.v || {})) v[k] = Number(ped.v[k]);
        obj.set(mid, v, this.sr, bass);
        used.push([pid, ped.on !== false]);
      }
      for (const k of Object.keys(this.peds)) if (!used.some((u) => u[0] === k)) delete this.peds[k];
      this.order = used;
    }
    process(L, R, n) {
      const A = grow(this, "a", n), B = grow(this, "b", n);
      for (let i = 0; i < n; i++) { A[i] = L[i] * this.inG; B[i] = R[i] * this.inG; }
      for (const [pid, on] of this.order) { if (on && this.peds[pid]) this.peds[pid].process(A, B, n); }
      for (let i = 0; i < n; i++) { L[i] = A[i] * this.outG; R[i] = B[i] * this.outG; }
    }
    reset() { for (const k in this.peds) this.peds[k].reset(); }
  }
  class GtrBoard extends Board { constructor(sr) { super(sr, "gtr_board"); } }
  class BassBoard extends Board { constructor(sr) { super(sr, "bass_board"); } }

  // ================================================================ プラグインの代わり（sc_plugsub）
  const mixed = (x, y, mix) => (mix >= 0.999 ? y : x * (1 - mix) + y * mix);
  const psDrive = (a, g) => tanh(a * g) * (0.25 / tanh(0.25 * g));
  function psSat(a, amt) { if (amt <= 0.001) return a; const g = 1 + amt * 3; return tanh(a * g + 0.03 * amt * a * a * g) * (0.25 / tanh(0.25 * g)); }
  class VarDelay {
    constructor(maxd) { this.m = Math.trunc(maxd) + 4; this.h = [new Float64Array(this.m), new Float64Array(this.m)]; }
    run(X, c, n, D) {      // D(i) → 遅れ
      const m = this.m, h = this.h[c], full = grow(this, "f" + c, m + n);
      for (let i = 0; i < m; i++) full[i] = h[i];
      for (let i = 0; i < n; i++) full[m + i] = X[i];
      for (let i = 0; i < n; i++) {
        const d = Math.max(1, Math.min(m - 2, D(i))), pos = m + i - d, i0 = Math.floor(pos), fr = pos - i0;
        X[i] = full[i0] * (1 - fr) + full[i0 + 1] * fr;
      }
      for (let i = 0; i < m; i++) h[i] = full[n + i];
    }
    reset() { this.h[0].fill(0); this.h[1].fill(0); }
  }
  class Tape extends AmpBase {
    constructor(sr) { super(sr); this.wd = new VarDelay(0.004 * 192000); this.ph = [0, 0]; }
    design(sr) {
      const P = (k) => this.P(k), sp = ((Math.round(P("speed")) % 3) + 3) % 3, bump = [45, 65, 95][sp], hc = [9000, 15500, 20000][sp];
      this.tone.set(sosN([[bump, P("bump_db"), 1, "bell"], [bump * 2.4, -P("bump_db") * 0.4, 1.2, "bell"], [8000, P("hf_db"), 0.7, "hshelf"],
        hc < sr * 0.45 ? [hc, 0, 0.6, "hcut"] : null], sr));
      this.cab.set(sosOf([[12, 0, 0.71, "lcut"]], sr));
      this.g = undb(P("drive_db")); this.comp = 1 / Math.max(1e-6, tanh(this.g * 0.3) / 0.3);
      this.out = undb(P("out_db")); this.wow = P("wow") / 100; this.mix = P("mix") / 100;
    }
    process(L, R, n) {
      const [X, Y, A, B] = this.io(L, R, n), g = this.g, c = this.comp;
      for (const Z of [A, B]) for (let i = 0; i < n; i++) { const x = Z[i]; Z[i] = tanh(g * x + 0.04 * g * x * x) * c; }
      this.tone.run(A, B, n); this.cab.run(A, B, n);
      if (this.wow > 0.001) {
        const sr = this.sr, w1 = 2 * PI * 0.55, w2 = 2 * PI * 6.5, p0 = this.ph[0], p1 = this.ph[1], ww = this.wow;
        const D = (i) => { const t = (i + 1) / sr; return ww * sr * (0.0012 * (1 + sin(p0 + w1 * t)) + 0.00015 * (1 + sin(p1 + w2 * t))) + 2; };
        this.wd.run(A, 0, n, D); this.wd.run(B, 1, n, D);
        this.ph[0] = (p0 + w1 * n / sr) % (2 * PI); this.ph[1] = (p1 + w2 * n / sr) % (2 * PI);
      }
      for (let i = 0; i < n; i++) { L[i] = mixed(X[i], A[i] * this.out, this.mix); R[i] = mixed(Y[i], B[i] * this.out, this.mix); }
    }
    reset() { super.reset(); this.wd.reset(); this.ph = [0, 0]; }
  }
  const GLUE_RATIOS = [1.5, 2, 4, 10], GLUE_ATT = [0.1, 0.3, 1, 3, 10, 30], GLUE_REL = [100, 300, 600, 1200, 400];
  class Opto extends AmpBase {
    constructor(sr) { super(sr); this.st = new Float64Array(2); this.slow = 0; }
    design() { this.thr = -this.P("peak_red") * 0.42; this.ratio = Math.round(this.P("mode")) === 1 ? 12 : 3; this.mk = this.P("gain_db"); this.mix = this.P("mix") / 100; }
    process(L, R, n) {
      const [, , A, B] = this.io(L, R, n), sr = this.sr;
      for (let i = 0; i < n; i += 64) {
        const m = Math.min(64, n - i), a = A.subarray(i, i + m), b = B.subarray(i, i + m), sc = maxLevel(a, b, m, grow(this, "sc", 64));
        const rel = 80 + 1500 * Math.min(1, this.slow / 8);
        compKernel(a, b, m, sc, this.st, this.thr, this.ratio, 10, coef(10, sr), coef(rel, sr), this.mk, this.mix, 0.05);
        const w = 1 - Math.pow(0.97, m / 512);
        this.slow = this.slow * (1 - w) + this.st[1] * w;
      }
      for (let i = 0; i < n; i++) { L[i] = A[i]; R[i] = B[i]; }
    }
    reset() { this.st.fill(0); this.slow = 0; }
  }
  class Glue extends AmpBase {
    constructor(sr) { super(sr); this.st = new Float64Array(2); }
    design() {
      const P = (k) => this.P(k);
      this.thr = P("threshold_db"); this.ratio = GLUE_RATIOS[((Math.round(P("ratio")) % 4) + 4) % 4]; this.att = GLUE_ATT[((Math.round(P("attack")) % 6) + 6) % 6];
      this.relI = ((Math.round(P("release")) % 5) + 5) % 5; this.mk = P("makeup_db"); this.sat = P("drive") / 100 * 0.6; this.mix = P("mix") / 100;
    }
    process(L, R, n) {
      const [, , A, B] = this.io(L, R, n), sr = this.sr, S = this.relI === 4 ? 64 : Math.max(1, n);
      for (let i = 0; i < n; i += S) {
        const m = Math.min(S, n - i), a = A.subarray(i, i + m), b = B.subarray(i, i + m), sc = maxLevel(a, b, m, grow(this, "sc", m));
        const rel = this.relI === 4 ? 150 + 60 * this.st[0] : GLUE_REL[this.relI];
        compKernel(a, b, m, sc, this.st, this.thr, this.ratio, 8, coef(this.att, sr), coef(rel, sr), this.mk, this.mix, this.sat);
      }
      for (let i = 0; i < n; i++) { L[i] = A[i]; R[i] = B[i]; }
    }
    reset() { this.st.fill(0); }
  }
  class ColorEQ extends AmpBase {
    design(sr) {
      const P = (k) => this.P(k), nodes = [];
      if (P("hp_hz") > 21) nodes.push([P("hp_hz"), 0, 0.71, "lcut"]);
      nodes.push([P("ls_hz"), P("ls_db"), 0.7, "lshelf"], [P("b1_hz"), P("b1_db"), P("b1_q"), "bell"], [P("b2_hz"), P("b2_db"), P("b2_q"), "bell"],
        [P("b3_hz"), P("b3_db"), P("b3_q"), "bell"], [P("hs_hz"), P("hs_db"), 0.7, "hshelf"]);
      if (P("lp_hz") < 19900 && P("lp_hz") < sr * 0.45) nodes.push([P("lp_hz"), 0, 0.71, "hcut"]);
      this.tone.set(sosN(nodes, sr)); this.drive = P("drive") / 100 * 0.35; this.out = undb(P("out_db"));
    }
    process(L, R, n) {
      const [, , A, B] = this.io(L, R, n);
      this.tone.run(A, B, n);
      for (let i = 0; i < n; i++) { L[i] = psSat(A[i], this.drive) * this.out; R[i] = psSat(B[i], this.drive) * this.out; }
    }
  }
  class Clipper extends AmpBase {
    design() { this.g = undb(this.P("drive_db")); this.s = this.P("soft") / 100; this.c = undb(this.P("ceiling_db")); this.out = undb(this.P("out_db")); this.mix = this.P("mix") / 100; }
    process(L, R, n) {
      for (const X of [L, R]) for (let i = 0; i < n; i++) {
        const x = X[i], u = x * this.g / this.c, y = ((1 - this.s) * Math.max(-1, Math.min(1, u)) + this.s * tanh(u)) * this.c;
        X[i] = mixed(x, y * this.out, this.mix);
      }
    }
  }
  class Leslie extends AmpBase {
    constructor(sr) { super(sr); this.vd = new VarDelay(0.004 * 192000); this.hr = 0.83; this.dr = 0.7; this.hp_ = 0; this.dp_ = 0; }
    design(sr) {
      const P = (k) => this.P(k), sp = ((Math.round(P("speed")) % 3) + 3) % 3;
      this.post.set(sosOf([[800, 0, 0.71, "hcut"]], sr)); this.pre.set(sosOf([[800, 0, 0.71, "lcut"]], sr));
      this.th = [0, 0.83, 6.7][sp]; this.td = [0, 0.7, 5.8][sp];
      const a = 0.2 + P("accel") / 100 * 1.6; this.taH = a; this.taD = a * 4;
      this.gh = undb(P("horn_db")); this.gd = undb(P("drum_db")); this.depth = P("depth") / 100; this.drive = P("drive") / 100; this.mix = P("mix") / 100;
    }
    ramp(cur, tgt, tau, n, out) {
      const nw = tgt + (cur - tgt) * exp(-n / this.sr / Math.max(0.05, tau));
      for (let i = 0; i < n; i++) out[i] = n > 1 ? cur + (nw - cur) * i / (n - 1) : cur;
      return nw;
    }
    process(L, R, n) { for (let i = 0; i < n; i += 64) this.chunk(L.subarray(i, i + Math.min(64, n - i)), R.subarray(i, i + Math.min(64, n - i)), Math.min(64, n - i)); }
    chunk(L, R, n) {
      const sr = this.sr, lo0 = grow(this, "lo0", n), lo1 = grow(this, "lo1", n), h0 = grow(this, "h0", n), h1 = grow(this, "h1", n);
      for (let i = 0; i < n; i++) {
        let m = (L[i] + R[i]) * 0.5;
        if (this.drive > 0.001) m = psDrive(m, 1 + this.drive * 6);
        lo0[i] = m; lo1[i] = m; h0[i] = m; h1[i] = m;
      }
      this.post.run(lo0, lo1, n); this.pre.run(h0, h1, n);
      const rh = grow(this, "rh", n), rd = grow(this, "rd", n);
      this.hr = this.ramp(this.hr, this.th, this.taH, n, rh); this.dr = this.ramp(this.dr, this.td, this.taD, n, rd);
      const ph = grow(this, "ph", n), pd = grow(this, "pd", n);
      let sh = 0, sd = 0;
      for (let i = 0; i < n; i++) { sh += rh[i]; sd += rd[i]; ph[i] = this.hp_ + sh * 2 * PI / sr; pd[i] = this.dp_ + sd * 2 * PI / sr; }
      this.hp_ = ph[n - 1] % (2 * PI); this.dp_ = pd[n - 1] % (2 * PI);
      const dp = this.depth;
      this.vd.run(h0, 0, n, (i) => 1.5 + dp * 0.0007 * sr * (1 + sin(ph[i])));
      this.vd.run(h1, 1, n, (i) => 1.5 + dp * 0.0007 * sr * (1 + sin(ph[i] + PI * 0.5)));
      for (let i = 0; i < n; i++) {
        const sl = sin(ph[i]), sr_ = sin(ph[i] + PI * 0.5), dl = sin(pd[i]), dr = sin(pd[i] + PI * 0.5);
        const a = h0[i] * (1 - dp * 0.45 * (0.5 + 0.5 * sl)), b = h1[i] * (1 - dp * 0.45 * (0.5 + 0.5 * sr_));
        const c = lo0[i] * (1 - dp * 0.25 * (0.5 + 0.5 * dl)), d = lo1[i] * (1 - dp * 0.25 * (0.5 + 0.5 * dr));
        L[i] = mixed(L[i], (a * this.gh + c * this.gd) * 1.6, this.mix); R[i] = mixed(R[i], (b * this.gh + d * this.gd) * 1.6, this.mix);
      }
    }
    reset() { super.reset(); this.vd.reset(); this.hr = 0.83; this.dr = 0.7; this.hp_ = 0; this.dp_ = 0; }
  }
  class Filter extends AmpBase {
    constructor(sr) { super(sr); this.f = new Sos(2); this.ph = 0; this.env = 0; }
    design() {
      const P = (k) => this.P(k);
      this.t = ((Math.round(P("ftype")) % 3) + 3) % 3; this.q = 0.6 + Math.pow(P("reso") / 100, 1.5) * 9; this.fc = P("cutoff_hz");
      this.lfo = P("lfo_hz"); this.ld = P("lfo_depth") / 100 * 3; this.ea = P("env") / 100 * 4; this.drive = P("drive") / 100; this.mix = P("mix") / 100;
    }
    nodes(fc) {
      fc = Math.min(Math.max(fc, 20), this.sr * 0.45);
      if (this.t === 0) return [[fc, 0, this.q, "hcut"]];
      if (this.t === 1) return [[fc, 0, this.q, "lcut"]];
      return [[fc * 0.85, 0, this.q, "lcut"], [fc * 1.18, 0, this.q, "hcut"]];
    }
    process(L, R, n) {
      const [X, Y, A, B] = this.io(L, R, n), sr = this.sr;
      if (this.drive > 0.001) { const g = 1 + this.drive * 8; for (let i = 0; i < n; i++) { A[i] = psDrive(A[i], g); B[i] = psDrive(B[i], g); } }
      const envC = exp(-1 / (0.03 * sr / 32));
      for (let i = 0; i < n; i += 32) {
        const m = Math.min(32, n - i);
        let lv = 0; for (let k = i; k < i + m; k++) lv = Math.max(lv, abs(A[k]), abs(B[k]));
        this.env = Math.max(lv, this.env * envC);
        const octs = this.ld * sin(this.ph) + this.ea * Math.min(1, this.env * 2);
        this.ph = (this.ph + 2 * PI * this.lfo * m / sr) % (2 * PI);
        this.f.set(sosOf(this.nodes(this.fc * Math.pow(2, octs)), sr));
        this.f.run(0, A.subarray(i, i + m), m); this.f.run(1, B.subarray(i, i + m), m);
      }
      const k = (this.t === 2 ? 1.3 : 1) / (1 + 0.18 * (this.q - 0.6));
      for (let i = 0; i < n; i++) { L[i] = mixed(X[i], A[i] * k, this.mix); R[i] = mixed(Y[i], B[i] * k, this.mix); }
    }
    reset() { this.f.reset(); this.ph = 0; this.env = 0; }
  }
  class Imager extends AmpBase {
    design(sr) {
      this.w = this.P("width") / 100; this.mono = this.P("mono_hz") > 21;
      if (this.mono) this.tone.set(sosOf([[this.P("mono_hz"), 0, 0.71, "lcut"]], sr));
      const b = this.P("balance") / 100; this.bl = Math.min(1, 1 - b); this.br = Math.min(1, 1 + b); this.out = undb(this.P("out_db"));
    }
    process(L, R, n) {
      const S = grow(this, "s", n), S2 = grow(this, "s2", n);
      for (let i = 0; i < n; i++) { S[i] = (L[i] - R[i]) * 0.5; S2[i] = S[i]; }
      if (this.mono) this.tone.run(S, S2, n);
      for (let i = 0; i < n; i++) {
        const m = (L[i] + R[i]) * 0.5, s = S[i] * this.w;
        L[i] = (m + s) * this.bl * this.out; R[i] = (m - s) * this.br * this.out;
      }
    }
  }
  class Multiband extends AmpBase {
    constructor(sr) { super(sr); this.c = [new Dyn(sr), new Dyn(sr), new Dyn(sr)]; }
    design(sr) {
      const P = (k) => this.P(k);
      this.pre.set(sosOf([[P("lo_hz"), 0, 0.71, "hcut"]], sr)); this.post.set(sosOf([[Math.min(P("hi_hz"), sr * 0.4), 0, 0.71, "lcut"]], sr));
      [["thr_lo", "g_lo"], ["thr_mid", "g_mid"], ["thr_hi", "g_hi"]].forEach(([t, g], i) => this.c[i].set({ threshold_db: P(t), ratio: P("ratio"), knee_db: 4,
        attack_ms: P("attack_ms"), release_ms: P("release_ms"), makeup_db: P(g), mix: 100 }));
      this.out = undb(P("out_db"));
    }
    process(L, R, n) {
      const [X, Y, A, B] = this.io(L, R, n), H0 = grow(this, "h0", n), H1 = grow(this, "h1", n), M0 = grow(this, "m0", n), M1 = grow(this, "m1", n);
      for (let i = 0; i < n; i++) { H0[i] = X[i]; H1[i] = Y[i]; }
      this.pre.run(A, B, n); this.post.run(H0, H1, n);
      for (let i = 0; i < n; i++) { M0[i] = X[i] - A[i] - H0[i]; M1[i] = Y[i] - B[i] - H1[i]; }
      dynOn(this.c[0], A, B, n); dynOn(this.c[1], M0, M1, n); dynOn(this.c[2], H0, H1, n);
      for (let i = 0; i < n; i++) { L[i] = (A[i] + M0[i] + H0[i]) * this.out; R[i] = (B[i] + M1[i] + H1[i]) * this.out; }
    }
    reset() { super.reset(); for (const c of this.c) c.reset(); }
  }
  function rint(x) { const f = Math.floor(x), d = x - f; if (d > 0.5) return f + 1; if (d < 0.5) return f; return f % 2 === 0 ? f : f + 1; }
  const roundN = (x, k) => rint(x * Math.pow(10, k)) / Math.pow(10, k);
  class LoFi extends AmpBase {
    constructor(sr) { super(sr); this.ph = 0; this.last = [0, 0]; }
    design(sr) {
      const P = (k) => this.P(k);
      this.step = Math.max(1, sr / Math.max(500, P("rate_hz"))); this.q = Math.pow(2, P("bits") - 1); this.drive = P("drive") / 100;
      const tz = P("tone_hz"); this.tone.set(tz < sr * 0.45 ? sosOf([[tz, 0, 0.71, "hcut"]], sr) : null); this.mix = P("mix") / 100;
    }
    process(L, R, n) {
      const [X, Y, A, B] = this.io(L, R, n);
      if (this.drive > 0.001) { const g = 1 + this.drive * 8; for (let i = 0; i < n; i++) { A[i] = psDrive(A[i], g); B[i] = psDrive(B[i], g); } }
      if (this.step > 1.001) {
        const H0 = grow(this, "q0", n), H1 = grow(this, "q1", n);
        for (let i = 0; i < n; i++) {
          const m = Math.floor(roundN((this.ph + i) / this.step, 7)), idx = Math.ceil(roundN(m * this.step, 6)) - this.ph;
          if (idx < 0) { H0[i] = this.last[0]; H1[i] = this.last[1]; }
          else { const j = Math.min(n - 1, idx); H0[i] = A[j]; H1[i] = B[j]; }
        }
        for (let i = 0; i < n; i++) { A[i] = H0[i]; B[i] = H1[i]; }
        this.last = [A[n - 1], B[n - 1]]; this.ph += n;
      }
      for (let i = 0; i < n; i++) { A[i] = rint(A[i] * this.q) / this.q; B[i] = rint(B[i] * this.q) / this.q; }
      this.tone.run(A, B, n);
      for (let i = 0; i < n; i++) { L[i] = mixed(X[i], A[i], this.mix); R[i] = mixed(Y[i], B[i], this.mix); }
    }
    reset() { super.reset(); this.ph = 0; this.last = [0, 0]; }
  }
  class Strip extends AmpBase {
    constructor(sr) { super(sr); this.c = new Dyn(sr); this.de = new DeEsser(sr); }
    design(sr) {
      const P = (k) => this.P(k), nodes = [];
      if (P("hp_hz") > 21) nodes.push([P("hp_hz"), 0, 0.71, "lcut"]);
      nodes.push([100, P("low_db"), 0.7, "lshelf"], [P("mid_hz"), P("mid_db"), 0.9, "bell"], [8000, P("high_db"), 0.7, "hshelf"]);
      this.tone.set(sosN(nodes, sr));
      const cm = P("comp") / 100; this.useC = cm > 0.01;
      this.c.set({ threshold_db: -6 - cm * 24, ratio: 2 + cm * 4, knee_db: 6, attack_ms: 8, release_ms: 140, makeup_db: cm * 8, mix: 100 });
      const ds = P("deess") / 100; this.useD = ds > 0.01;
      this.de.set({ freq_hz: 6500, threshold_db: -18 - ds * 18, range_db: 3 + ds * 9, hf_only: 1 });
      this.sat = P("sat") / 100 * 0.5; this.out = undb(P("out_db")); this.mix = P("mix") / 100;
    }
    process(L, R, n) {
      const [X, Y, A, B] = this.io(L, R, n);
      this.tone.run(A, B, n);
      if (this.useC) dynOn(this.c, A, B, n);
      if (this.useD) { this.de.process(A, B, n); for (let i = 0; i < n; i++) { A[i] = Math.fround(A[i]); B[i] = Math.fround(B[i]); } }
      for (let i = 0; i < n; i++) {
        L[i] = mixed(X[i], psSat(A[i], this.sat) * this.out, this.mix); R[i] = mixed(Y[i], psSat(B[i], this.sat) * this.out, this.mix);
      }
    }
    reset() { super.reset(); this.c.reset(); this.de.reset(); }
  }
  const CAB_KINDS = { gtr_clean: CleanAmp, gtr_chime: ChimeAmp, gtr_crunch: CrunchAmp, gtr_hi: HighGainAmp, gtr_jc: JazzChorus, tubeamp: TubeAmp };
  function cabMaker(kind) { const C = CAB_KINDS[kind]; return class extends MicWrap { constructor(sr) { super(new C(sr), kind, sr); } }; }
  const KINDS3 = {
    fet76: FET76, expander: Expander, deesser: DeEsser, maxim: Maxim,
    bdrive: BassDriver, moddrive: ModernDrive, pickup: Pickup, agtr_pre: AcousticPre, drum_pre: DrumPre, studio: Studio,
    gtr_board: GtrBoard, bass_board: BassBoard,
    tape: Tape, opto: Opto, glue: Glue, coloreq: ColorEQ, clipper: Clipper, leslie: Leslie, filter: Filter, imager: Imager,
    multiband: Multiband, lofi: LoFi, strip: Strip,
  };
  for (const k of Object.keys(CAB_KINDS)) KINDS3[k] = cabMaker(k);

  const KINDS = Object.assign({ proeq: ProEQ, dyn: Dyn, trim: Trim, moddelay: ModDelay, crystal: Crystal }, KINDS3);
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
        if (o) o.set(Object.assign({}, it.d || {}, it.p || {}));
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
  G.SCFX = { Chain, KINDS, eqNodes, eqDefault, biquad, PEDAL_MODELS, PEDAL_DEFAULT };
  return G.SCFX;
}
if (typeof globalThis !== "undefined" && typeof module === "undefined") FxCoreFactory(globalThis);
if (typeof module !== "undefined") module.exports = FxCoreFactory;
