/* Sound Craft Mobile（2026-12-22）：家の Sound Craft で書き出した「外出用」の zip を開き、
   ミックスの続き（音量・PAN・ミュート・ソロ・マスター）をして、「家へ戻す」で小さな json を書き出す。
   曲の音はこの端末の中だけで読み、どこにも送らない。 */
"use strict";

const APP_VERSION = "1.3";
const RN = window.ReactNativeWebView || null;          // Android のアプリの中で動いているとき
const FADER_TABLE = [[12, 1.0], [6, 0.9], [0, 0.76], [-5, 0.65], [-10, 0.54], [-20, 0.39], [-30, 0.27],
                     [-40, 0.17], [-60, 0.06], [-90, 0.0]];
const COLORS = ["#4FA3FF", "#56D38A", "#E6A23C", "#D86BD8", "#3DE3D3", "#FF6B6B", "#B58CFF", "#F2D24B"];

function dbToPos(db) {
  if (db >= 12) return 1;
  for (let i = 0; i < FADER_TABLE.length - 1; i++) {
    const [d1, p1] = FADER_TABLE[i], [d2, p2] = FADER_TABLE[i + 1];
    if (d2 <= db && db <= d1) return p2 + (p1 - p2) * (db - d2) / (d1 - d2);
  }
  return 0;
}
function posToDb(pos) {
  pos = Math.max(0, Math.min(1, pos));
  for (let i = 0; i < FADER_TABLE.length - 1; i++) {
    const [d1, p1] = FADER_TABLE[i], [d2, p2] = FADER_TABLE[i + 1];
    if (p2 <= pos && pos <= p1) return d2 + (d1 - d2) * (pos - p2) / (p1 - p2);
  }
  return -90;
}
function dbText(db) { return db <= -89.5 ? "-∞" : (db > 0 ? "+" : "") + db.toFixed(1); }
function panText(p) {
  if (Math.abs(p) < 0.005) return "C";
  return (p < 0 ? "L" : "R") + Math.round(Math.abs(p) * 100);
}
function $(sel, el) { return (el || document).querySelector(sel); }
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "style") e.style.cssText = v;
    else e.setAttribute(k, v);
  }
  for (const c of kids) if (c != null) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
}

// ================================================================ zip（圧縮していない zip の中身を切り出して読む）
class ZipReader {
  constructor(blob) { this.blob = blob; this.entries = new Map(); }
  async open() {
    const size = this.blob.size;
    const tailLen = Math.min(size, 65557 + 20);
    const tail = new DataView(await this.blob.slice(size - tailLen).arrayBuffer());
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error("zip ではありません");
    let cdSize = tail.getUint32(eocd + 12, true), cdOff = tail.getUint32(eocd + 16, true);
    if (cdOff === 0xffffffff || cdSize === 0xffffffff) {           // zip64
      const loc = eocd - 20;
      if (loc >= 0 && tail.getUint32(loc, true) === 0x07064b50) {
        const z64 = Number(tail.getBigUint64(loc + 8, true));
        const d = new DataView(await this.blob.slice(z64, z64 + 56).arrayBuffer());
        cdSize = Number(d.getBigUint64(40, true)); cdOff = Number(d.getBigUint64(48, true));
      }
    }
    const cd = new DataView(await this.blob.slice(cdOff, cdOff + cdSize).arrayBuffer());
    const dec = new TextDecoder("utf-8");
    let p = 0;
    while (p + 46 <= cd.byteLength && cd.getUint32(p, true) === 0x02014b50) {
      const method = cd.getUint16(p + 10, true);
      let csize = cd.getUint32(p + 20, true), usize = cd.getUint32(p + 24, true);
      const nlen = cd.getUint16(p + 28, true), xlen = cd.getUint16(p + 30, true), clen = cd.getUint16(p + 32, true);
      let lho = cd.getUint32(p + 42, true);
      const name = dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nlen));
      let x = p + 46 + nlen;
      const xend = x + xlen;
      while (x + 4 <= xend) {
        const id = cd.getUint16(x, true), sz = cd.getUint16(x + 2, true);
        if (id === 1) {
          let q = x + 4;
          if (usize === 0xffffffff) { usize = Number(cd.getBigUint64(q, true)); q += 8; }
          if (csize === 0xffffffff) { csize = Number(cd.getBigUint64(q, true)); q += 8; }
          if (lho === 0xffffffff) { lho = Number(cd.getBigUint64(q, true)); q += 8; }
        }
        x += 4 + sz;
      }
      this.entries.set(name, { method, size: csize, lho, start: null });
      p = xend + clen;
    }
    return this;
  }
  async slice(name) {
    const e = this.entries.get(name);
    if (!e) throw new Error("zip の中に " + name + " がありません");
    if (e.method !== 0) throw new Error("圧縮された zip は読めません（Sound Craft の書き出しをそのまま使ってください）");
    if (e.start == null) {
      const d = new DataView(await this.blob.slice(e.lho, e.lho + 30).arrayBuffer());
      e.start = e.lho + 30 + d.getUint16(26, true) + d.getUint16(28, true);
    }
    return this.blob.slice(e.start, e.start + e.size);
  }
  async text(name) { return await (await this.slice(name)).text(); }
}

// ================================================================ この端末に残す（IndexedDB）
const DB = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((ok, ng) => {
      const r = indexedDB.open("scmobile", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => { this.db = r.result; ok(this.db); };
      r.onerror = () => ng(r.error);
    });
  },
  async get(k) {
    const db = await this.open();
    return new Promise((ok, ng) => {
      const q = db.transaction("kv").objectStore("kv").get(k);
      q.onsuccess = () => ok(q.result); q.onerror = () => ng(q.error);
    });
  },
  async put(k, v) {
    const db = await this.open();
    return new Promise((ok, ng) => {
      const tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").put(v, k);
      tx.oncomplete = () => ok(); tx.onerror = () => ng(tx.error); tx.onabort = () => ng(tx.error);
    });
  },
  async del(k) {
    const db = await this.open();
    return new Promise((ok) => { const tx = db.transaction("kv", "readwrite"); tx.objectStore("kv").delete(k); tx.oncomplete = () => ok(); });
  },
};

// ================================================================ 音を鳴らす係
class Engine {
  constructor(onState) { this.onState = onState; this.ctx = null; this.node = null; this.core = null; this.mode = ""; }
  async init(sr) {
    if (this.ctx && this.ctx.sampleRate === sr) return;
    if (this.ctx) { try { await this.ctx.close(); } catch (e) { /* */ } }
    const AC = window.AudioContext || window.webkitAudioContext;
    try { this.ctx = new AC({ sampleRate: sr, latencyHint: "playback" }); }
    catch (e) { this.ctx = new AC(); }
    this.rate = this.ctx.sampleRate / sr;
    try {
      if (!this.ctx.audioWorklet) throw new Error("no worklet");
      const src = "(" + FxCoreFactory.toString() + ")(globalThis);\n(" + MixCoreFactory.toString() + ")(globalThis);\n" +
                  "(" + workletMain.toString() + ")();";
      const url = URL.createObjectURL(new Blob([src], { type: "application/javascript" }));
      await this.ctx.audioWorklet.addModule(url);
      this.node = new AudioWorkletNode(this.ctx, "scmix", { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
      this.node.port.onmessage = (e) => this.onState(e.data);
      this.node.connect(this.ctx.destination);
      this.mode = "worklet";
    } catch (e) {
      // AudioWorklet が使えないときは ScriptProcessor（同じ計算を画面のスレッドで）
      this.core = new MixCore(this.ctx.sampleRate);
      const sp = this.ctx.createScriptProcessor(4096, 0, 2);
      let last = 0;
      sp.onaudioprocess = (ev) => {
        const o = ev.outputBuffer;
        this.core.process(o.getChannelData(0), o.getChannelData(1), o.length);
        const now = performance.now();
        if (now - last > 40) { last = now; this.onState(stateOf(this.core)); this.core.mpeak = 0; }
      };
      sp.connect(this.ctx.destination);
      this.node = sp;
      this.mode = "script";
      setInterval(() => { if (!this.core.playing) this.onState(stateOf(this.core)); }, 200);
    }
  }
  send(m, transfer) {
    if (!this.node) return;                  // まだ用意していない（はじめて曲を開く前）
    if (this.mode === "worklet") this.node.port.postMessage(m, transfer || []);
    else handleMsg(this.core, m);
  }
  resume() { if (this.ctx && this.ctx.state !== "running") return this.ctx.resume(); }
}
function stateOf(c) {
  return { t: "st", pos: c.pos, playing: c.playing, waiting: c.waiting, under: c.under, meters: Array.from(c.meters), mpeak: c.mpeak };
}
function handleMsg(c, m) {
  switch (m.t) {
    case "setup": c.setup(m.info); break;
    case "mix": c.setMix(m.mix); break;
    case "put": c.put(m.ti, m.ci, m.chs); break;
    case "keep": c.keep(m.list); break;
    case "play": c.play(); break;
    case "stop": c.stop(); break;
    case "seek": c.seek(m.pos); break;
    case "loop": c.loop = m.loop; break;
  }
}
// AudioWorklet の中で動く部分（toString して渡す）
function workletMain() {
  class P extends AudioWorkletProcessor {
    constructor() {
      super();
      this.core = new MixCore(sampleRate);
      this.n = 0;
      this.port.onmessage = (e) => {
        const m = e.data, c = this.core;
        switch (m.t) {
          case "setup": c.setup(m.info); break;
          case "mix": c.setMix(m.mix); break;
          case "put": c.put(m.ti, m.ci, m.chs); break;
          case "keep": c.keep(m.list); break;
          case "play": c.play(); break;
          case "stop": c.stop(); break;
          case "seek": c.seek(m.pos); break;
          case "loop": c.loop = m.loop; break;
        }
        this.post();
      };
    }
    post() {
      const c = this.core;
      this.port.postMessage({ t: "st", pos: c.pos, playing: c.playing, waiting: c.waiting, under: c.under,
                              meters: Array.from(c.meters), mpeak: c.mpeak });
      c.mpeak = 0;
    }
    process(inputs, outputs) {
      const o = outputs[0];
      this.core.process(o[0], o[1] || o[0], o[0].length);
      if (++this.n % 12 === 0) this.post();
      return true;
    }
  }
  registerProcessor("scmix", P);
}

// ================================================================ アプリ
const App = {
  info: null, zip: null, mix: null, base: null, hist: [], redo: [],
  st: { pos: 0, playing: false, waiting: false, meters: [], mpeak: 0 },
  loaded: new Set(), pending: new Set(), decoding: 0, epoch: 0,
  loopOn: false, meterHold: [], mmeter: 0,
  engine: null,

  async start() {
    this.engine = new Engine((s) => this.onState(s));
    this.buildShell();
    this.setupInput();
    try {
      const cur = await DB.get("current");
      if (cur && cur.blob) await this.load(cur.blob, true);
      else this.showEmpty();
    } catch (e) { this.showEmpty(); }
    setInterval(() => this.schedule(), 150);
    requestAnimationFrame(() => this.frame());
    if ("serviceWorker" in navigator && location.protocol === "https:" && !RN) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }
  },

  // ---- 画面の枠
  buildShell() {
    const root = $("#app");
    root.innerHTML = "";
    this.el = {};
    const hdr = h("header", {},
      h("div", { class: "logo" }, h("span", { class: "l1" }, "SOUND CRAFT"), h("span", { class: "l2" }, "Mobile")),
      this.el.title = h("div", { class: "title" }, ""),
      h("div", { class: "hbtns" },
        h("button", { class: "btn", onclick: () => this.pickFile() }, "曲を開く"),
        this.el.undo = h("button", { class: "btn icon", title: "取り消し", onclick: () => this.undo() }, "↶"),
        this.el.redoB = h("button", { class: "btn icon", title: "やり直し", onclick: () => this.redoIt() }, "↷"),
        h("button", { class: "btn hot", onclick: () => this.exportMix() }, "家へ戻す"),
        h("button", { class: "btn icon", title: "そのほか", onclick: () => this.menu() }, "⋯")));
    const tr = h("div", { class: "transport" },
      h("button", { class: "tbtn", title: "最初へ", onclick: () => this.seek(this.loopOn ? this.loopRange()[0] : 0) }, "⏮"),
      this.el.play = h("button", { class: "tbtn play", title: "再生・停止", onclick: () => this.toggle() }, "▶"),
      this.el.loop = h("button", { class: "tbtn", title: "くり返し", onclick: () => this.toggleLoop() }, "⟲"),
      h("button", { class: "tbtn", title: "マーカー・メモ", onclick: () => this.showMarkers() }, "◆"),
      this.el.ab = h("button", { class: "tbtn ab", title: "家の値と聴き比べ", onclick: () => this.toggleAB() }, "A/B"),
      h("div", { class: "clock" }, this.el.bars = h("div", { class: "bars" }, "1| 1| 000"), this.el.time = h("div", { class: "time" }, "0:00.0")),
      this.el.ov = h("canvas", { class: "overview" }));
    this.el.note = h("div", { class: "note" });
    this.el.mixer = h("div", { class: "mixer" });
    this.el.toast = h("div", { class: "toast" });
    root.append(hdr, tr, this.el.note, this.el.mixer, this.el.toast);
    this.ovEvents();
    window.addEventListener("resize", () => this.drawOverview());
    document.addEventListener("keydown", (e) => {
      if (e.target && e.target.tagName === "INPUT") return;
      if (e.code === "Space") { e.preventDefault(); this.toggle(); }
      if ((e.ctrlKey || e.metaKey) && e.key === "z") { e.preventDefault(); e.shiftKey ? this.redoIt() : this.undo(); }
    });
  },
  setupInput() {
    this.input = h("input", { type: "file", accept: ".zip,application/zip,application/x-zip-compressed,application/octet-stream,*/*", style: "display:none" });
    this.input.addEventListener("change", () => {
      const f = this.input.files && this.input.files[0];
      this.input.value = "";
      if (f) this.load(f, false);
    });
    document.body.append(this.input);
  },
  pickFile() { this.input.click(); },
  showEmpty() {
    this.el.title.textContent = "";
    this.el.mixer.innerHTML = "";
    this.el.note.innerHTML = "";
    this.el.mixer.append(h("div", { class: "empty" },
      h("div", { class: "big" }, "家の Sound Craft で書き出した「外出用」の zip を開いてください"),
      h("p", {}, "Sound Craft：ファイル → 「外で続きをする（スマホ・タブレットへ書き出す）…」"),
      h("p", {}, "Google ドライブなどから受け取った zip を、「曲を開く」で選びます。曲はこの端末の中だけで使い、どこにも送りません。"),
      h("button", { class: "btn hot big", onclick: () => this.pickFile() }, "曲を開く")));
  },

  // ---- 曲を開く
  async load(blob, restoring) {
    this.toast(restoring ? "前の曲を開いています…" : "曲を開いています…", 0);
    try {
      const zip = await new ZipReader(blob).open();
      const info = JSON.parse(await zip.text("mix.json"));
      if (info.format !== "scmobile") throw new Error("Sound Craft の「外出用」の zip ではありません");
      if (info.version > 3) throw new Error("このアプリより新しい形の zip です。アプリを新しくしてください");
      this.engine.send({ t: "stop" });
      this.scaled = null;
      this.zip = zip; this.info = info;
      this.loaded.clear(); this.pending.clear(); this.epoch++;
      this.base = this.stateFromInfo(info);
      const saved = await DB.get("mix:" + info.export_id).catch(() => null);
      this.mix = saved && saved.mix ? saved.mix : JSON.parse(JSON.stringify(this.base));
      this.mix.notes = this.mix.notes || [];
      this.abHome = false; this.loopSpan = null; this._ed = null;
      if (this.el.ab) { this.el.ab.classList.remove("on"); this.el.ab.textContent = "A/B"; }
      this.hist = (saved && saved.hist) || []; this.redo = [];
      if (!restoring) {
        try { await DB.put("current", { blob, name: info.song, at: Date.now() }); }
        catch (e) { this.toast("この端末に曲を残せませんでした（空きが足りないかもしれません）。開いている間は使えます", 6000); }
      }
      await this.engine.init(info.sr);
      const r = this.engine.rate;
      const scaled = JSON.parse(JSON.stringify(info));
      if (Math.abs(r - 1) > 1e-9) {          // 曲と違う周波数でしか鳴らせない端末
        scaled.chunk = Math.round(info.chunk * r); scaled.length = Math.round(info.length * r);
        for (const t of scaled.tracks) if (t.auto) for (const k of Object.keys(t.auto)) t.auto[k] = t.auto[k].map(([p, v]) => [p * r, v]);
      }
      this.scaled = scaled;
      this.engine.send({ t: "setup", info: { chunk: scaled.chunk, length: scaled.length, tracks: scaled.tracks,
                                             buses: scaled.buses || [], master: scaled.master } });
      this.st = { pos: 0, playing: false, waiting: false, meters: [], mpeak: 0 };
      this.sendMix();
      this.buildMixer();
      this.drawOverview();
      this.toast("", 1);
    } catch (e) {
      this.toast("開けませんでした：" + (e && e.message ? e.message : e), 6000);
      if (!this.info) this.showEmpty();
    }
  },
  stateFromInfo(info) {
    const tracks = {};
    const fxOf = (list) => (list || []).filter((f) => f.ok).map((f) => ({ ix: f.ix, type: f.type, on: !!f.on, name: f.name, d: f.d || {}, p: JSON.parse(JSON.stringify(f.p || {})) }));
    for (const t of info.tracks) {
      tracks[t.id] = { vol_db: t.state.vol_db, pan: t.state.pan, mute: !!t.state.mute, solo: !!t.state.solo,
                       sends: (t.state.sends || []).map((x) => ({ bus: x.bus, db: x.db, pre: !!x.pre, on: x.on !== false })),
                       fx: t.live ? fxOf(t.fxlist) : [] };
      if (t.trim) tracks[t.id].trim = 0;          // 音量の線があるフェーダー：線をまるごと上下にずらす量（dB）
    }
    return { tracks, master_db: info.master.vol_db, master_fx: info.master.live ? fxOf(info.master.fxlist) : [], notes: [] };
  },
  sendMix() {
    this.engine.send({ t: "mix", mix: this.mixMsg() });
    this.persist();
  },
  persist() {
    clearTimeout(this._pt);
    this._pt = setTimeout(() => {
      if (!this.info) return;
      DB.put("mix:" + this.info.export_id, { mix: this.mix, hist: this.hist.slice(-60), at: Date.now() }).catch(() => {});
    }, 400);
  },
  // ---- 取り消し
  remember() {
    if (this.abHome) this.toggleAB();      // 直したら、外の値に戻して聴く
    this.hist.push(JSON.stringify(this.mix)); if (this.hist.length > 200) this.hist.shift(); this.redo = [];
  },
  afterUndo() {
    this._ovBg = null;
    if (this._ed && this._ed.cv.isConnected) { this.edActions(); this.drawEditor(true); }
    else if (this._dlg && this._fxNode !== undefined && this._dlg.querySelector(".fxrow, .fxempty")) this.reopenFx();
  },
  undo() {
    if (!this.hist.length) return this.toast("取り消せるものはありません", 1500);
    this.redo.push(JSON.stringify(this.mix)); this.mix = JSON.parse(this.hist.pop()); this.sendMix(); this.refreshAll(); this.afterUndo();
  },
  redoIt() {
    if (!this.redo.length) return;
    this.hist.push(JSON.stringify(this.mix)); this.mix = JSON.parse(this.redo.pop()); this.sendMix(); this.refreshAll(); this.afterUndo();
  },

  // ---- ミキサーの画面
  buildMixer() {
    const info = this.info;
    this.el.title.textContent = info.song;
    const notes = [];
    if (info.master.fx && info.master.fx.length && !info.master.live) notes.push("マスターのエフェクト（" + info.master.fx.join("・") + "）にパソコンのプラグインがあるので、アプリでは鳴りません。家の音と少し違います");
    if (info.tracks.some((t) => t.locks && t.locks.sends)) notes.push("パソコンのプラグインの Aux へのセンドは家の値のまま。ほかのセンド・エフェクトは「FX」を押すと動かせます");
    this.el.note.innerHTML = "";
    for (const n of notes) this.el.note.append(h("div", {}, "ⓘ " + n));
    const mx = this.el.mixer;
    mx.innerHTML = "";
    this.strips = [];
    const box = h("div", { class: "strips" });
    info.tracks.forEach((t, i) => { const s = this.makeStrip(t, i); this.strips.push(s); box.append(s.el); });
    mx.append(box);
    this.mstrip = this.makeMaster();
    mx.append(this.mstrip.el);
    this.refreshAll();
  },
  makeStrip(t, i) {
    const col = t.color || COLORS[i % COLORS.length];
    const s = { t, i };
    const lockF = t.locks && t.locks.fader, lockP = t.locks && t.locks.pan;
    s.el = h("div", { class: "strip" + (t.kind === "aux" ? " aux" : "") },
      h("div", { class: "cbar", style: "background:" + col }),
      h("div", { class: "name", title: "押すと波形・線の編集", onclick: () => this.openEditor(t) }, t.name),
      s.fxl = h("div", { class: "fx" + (t.live ? " live" : ""), onclick: () => this.showFx(t) },
               t.fx && t.fx.length ? (t.live ? "FX " + t.fx.length + " ✎" : "FX " + t.fx.length) :
               ((t.state.sends || []).length ? "Send ✎" : (t.kind === "aux" ? "Aux" : "—"))),
      h("div", { class: "ms" },
        s.m = h("button", { class: "mbtn", onclick: () => this.setFlag(t, "mute") }, "M"),
        s.s = h("button", { class: "sbtn", onclick: () => this.setFlag(t, "solo") }, "S")),
      s.knob = h("div", { class: "knob" + (lockP ? " locked" : "") }, s.kdot = h("div", { class: "kdot" })),
      s.pv = h("div", { class: "pv" }, "C"),
      s.fwrap = h("div", { class: "fwrap" + (lockF ? " locked" : "") },
        h("div", { class: "scale" }, ...[12, 6, 0, -5, -10, -20, -30, -40, -60].map((d) =>
          h("span", { style: "bottom:" + (dbToPos(d) * 100) + "%" }, d > 0 ? "+" + d : String(d)))),
        s.ftrack = h("div", { class: "ftrack" }, s.cap = h("div", { class: "cap" })),
        s.meter = h("div", { class: "meter" }, s.mfill = h("div", { class: "mfill" }))),
      s.dv = h("div", { class: "dv", onclick: () => lockF ? this.toast(lockF, 3000) : this.typeDb(t) }, "0.0"));
    this.faderEvents(s, lockF);
    this.knobEvents(s, lockP);
    return s;
  },
  makeMaster() {
    const s = { master: true };
    s.el = h("div", { class: "strip master" },
      h("div", { class: "cbar", style: "background:#FF4FA3" }),
      h("div", { class: "name" }, "Master"),
      h("div", { class: "fx" + (this.info.master.live ? " live" : ""), onclick: () => this.showFx(null) },
        this.info.master.fxlist && this.info.master.fxlist.length ? "FX " + this.info.master.fxlist.length + (this.info.master.live ? " ✎" : "") : ""),
      h("div", { class: "ms" }),
      h("div", { class: "knob ghost" }), h("div", { class: "pv" }, ""),
      s.fwrap = h("div", { class: "fwrap" },
        h("div", { class: "scale" }, ...[12, 6, 0, -5, -10, -20, -30, -40, -60].map((d) =>
          h("span", { style: "bottom:" + (dbToPos(d) * 100) + "%" }, d > 0 ? "+" + d : String(d)))),
        s.ftrack = h("div", { class: "ftrack" }, s.cap = h("div", { class: "cap" })),
        s.meter = h("div", { class: "meter" }, s.mfill = h("div", { class: "mfill" }))),
      s.dv = h("div", { class: "dv", onclick: () => this.typeDb(null) }, "0.0"));
    this.faderEvents(s, null);
    return s;
  },
  getDb(t) { return t ? (this.isTrim(t) ? this.mix.tracks[t.id].trim || 0 : this.mix.tracks[t.id].vol_db) : this.mix.master_db; },
  setDb(t, db) {
    const tr = t && this.isTrim(t);
    db = Math.max(tr ? -30 : -90, Math.min(12, Math.round(db * 10) / 10));
    if (tr) this.mix.tracks[t.id].trim = db;
    else if (t) this.mix.tracks[t.id].vol_db = db; else this.mix.master_db = db;
    this.sendMix();
  },
  faderEvents(s, lock) {
    const el = s.fwrap;
    let start = null, lastTap = 0;
    el.addEventListener("pointerdown", (e) => {
      if (lock) { this.toast(lock, 3000); return; }
      e.preventDefault();
      const now = Date.now();
      if (now - lastTap < 320) { this.remember(); this.setDb(s.t || null, 0); this.refreshAll(); lastTap = 0; return; }
      lastTap = now;
      el.setPointerCapture(e.pointerId);
      const r = s.ftrack.getBoundingClientRect();
      const cur = dbToPos(this.getDb(s.t || null));
      const capY = r.bottom - cur * r.height;
      // つまみの所をつかんだら相対、それ以外はその場所へ
      start = { y: e.clientY, pos: Math.abs(e.clientY - capY) < 26 ? cur : 1 - (e.clientY - r.top) / r.height, h: r.height, moved: false };
      this.remember();
      if (Math.abs(e.clientY - capY) >= 26) { this.setDb(s.t || null, posToDb(start.pos)); this.refreshAll(); }
    });
    el.addEventListener("pointermove", (e) => {
      if (!start) return;
      const k = e.shiftKey ? 0.25 : 1;
      const p = start.pos - (e.clientY - start.y) / start.h * k;
      this.setDb(s.t || null, posToDb(p));
      this.refreshAll();
    });
    const end = () => { start = null; };
    el.addEventListener("pointerup", end); el.addEventListener("pointercancel", end);
  },
  knobEvents(s, lock) {
    const el = s.knob;
    let start = null, lastTap = 0;
    el.addEventListener("pointerdown", (e) => {
      if (lock) { this.toast(lock, 3000); return; }
      e.preventDefault();
      const now = Date.now();
      if (now - lastTap < 320) { this.remember(); this.mix.tracks[s.t.id].pan = 0; this.sendMix(); this.refreshAll(); lastTap = 0; return; }
      lastTap = now;
      el.setPointerCapture(e.pointerId);
      start = { x: e.clientX, y: e.clientY, p: this.mix.tracks[s.t.id].pan };
      this.remember();
    });
    el.addEventListener("pointermove", (e) => {
      if (!start) return;
      const d = ((e.clientX - start.x) - (e.clientY - start.y)) / 140;
      let p = Math.max(-1, Math.min(1, start.p + d));
      p = Math.round(p * 100) / 100;
      this.mix.tracks[s.t.id].pan = p;
      this.sendMix(); this.refreshAll();
    });
    const end = () => { start = null; };
    el.addEventListener("pointerup", end); el.addEventListener("pointercancel", end);
  },
  setFlag(t, k) {
    this.remember();
    this.mix.tracks[t.id][k] = !this.mix.tracks[t.id][k];
    this.sendMix(); this.refreshAll();
  },
  refreshAll() {
    if (!this.strips) return;
    for (const s of this.strips) {
      const m = this.mix.tracks[s.t.id];
      s.m.classList.toggle("on", !!m.mute);
      s.s.classList.toggle("on", !!m.solo);
      const tr = this.isTrim(s.t), fv = tr ? (m.trim || 0) : m.vol_db;
      s.cap.style.bottom = (dbToPos(fv) * 100) + "%";
      s.dv.textContent = (tr ? "線 " : "") + dbText(fv);
      if (s.t.live && s.t.kind !== "aux") s.fxl.textContent = (m.fx || []).length ? "FX " + m.fx.length + " ✎" : ((s.t.state.sends || []).length ? "Send ✎" : "FX ＋");
      const changed = JSON.stringify(m) !== JSON.stringify(this.base.tracks[s.t.id]);
      s.el.classList.toggle("changed", changed);
      s.kdot.style.transform = "rotate(" + (m.pan * 135) + "deg)";
      s.pv.textContent = panText(m.pan);
    }
    const ms = this.mstrip;
    ms.cap.style.bottom = (dbToPos(this.mix.master_db) * 100) + "%";
    ms.dv.textContent = dbText(this.mix.master_db);
    ms.el.classList.toggle("changed", Math.abs(this.mix.master_db - this.base.master_db) > 1e-6 ||
                           JSON.stringify(this.mix.master_fx || []) !== JSON.stringify(this.base.master_fx || []));
    this.el.undo.disabled = !this.hist.length;
    this.el.redoB.disabled = !this.redo.length;
  },
  // ---- エフェクト・センド（第 2 段階：内蔵エフェクトはつまみを動かせる）
  showFx(t) {
    const info = this.info;
    const node = t ? t : info.master;
    const list = node.fxlist || [];
    const live = t ? !!t.live : !!info.master.live;
    const st = t ? this.mix.tracks[t.id] : this.mix;
    const fxs = t ? st.fx : (st.master_fx || (st.master_fx = []));
    const body = [];
    this._fxNode = t;
    if (live) {
      const defs = info.fxdefs || {};
      if (!fxs.length) body.push(h("p", { class: "small fxempty" }, "インサートのエフェクトはありません。下の「＋ エフェクトを足す」で入れられます"));
      fxs.forEach((cur, k) => {
        const row = h("div", { class: "fxrow" });
        const onb = h("button", { class: "mini" + (cur.on ? " on" : ""), onclick: () => {
          this.remember(); cur.on = !cur.on; onb.classList.toggle("on", cur.on); onb.textContent = cur.on ? "入" : "切"; this.sendMix(); this.refreshAll(); } }, cur.on ? "入" : "切");
        row.append(h("div", { class: "fxhead" }, h("span", { class: "slot" }, "ABCDEFGHIJ"[k] || ""),
          h("span", { class: "fxname" }, cur.name || (defs[cur.type] || {}).name || cur.type),
          h("button", { class: "mini", title: "上へ", onclick: () => this.fxMove(fxs, k, -1) }, "▲"),
          h("button", { class: "mini", title: "下へ", onclick: () => this.fxMove(fxs, k, 1) }, "▼"),
          h("button", { class: "mini", title: "外す", onclick: () => this.fxRemove(fxs, k) }, "✕"), onb));
        row.append(this.fxParams({ type: cur.type }, cur));
        body.push(row);
      });
      if (fxs.length < 10) body.push(this.addFxSelect(fxs));
    }
    if (!live && !list.length) body.push(h("p", { class: "small" }, "インサートのエフェクトはありません"));
    if (!live) list.forEach((f) => {
      const cur = fxs.find((x) => x.ix === f.ix);
      const row = h("div", { class: "fxrow" + (cur ? "" : " baked") });
      const lab = "ABCDEFGHIJ"[f.ix] || "";
      const head = h("div", { class: "fxhead" }, h("span", { class: "slot" }, lab), h("span", { class: "fxname" }, f.name));
      row.append(head);
      if (cur && live) {
        const onb = h("button", { class: "mini" + (cur.on ? " on" : ""), onclick: () => {
          this.remember(); cur.on = !cur.on; onb.classList.toggle("on", cur.on); onb.textContent = cur.on ? "入" : "切";
          this.sendMix(); this.refreshAll(); } }, cur.on ? "入" : "切");
        head.append(onb);
        row.append(this.fxParams(f, cur));
      } else {
        row.append(h("div", { class: "small" }, f.ok ? "（このトラックにはパソコンのプラグインもあるので、家でかけた音のまま）" :
                                                 "パソコンのプラグイン（など）：家でかけた音のまま。つまみは家で"));
      }
      body.push(row);
    });
    if (t && (st.sends || []).length) {
      body.push(h("div", { class: "sechead" }, "センド（Aux へ送る量）"));
      st.sends.forEach((sd, k) => {
        const ok = (t.send_ok || [])[k];
        const bname = ((info.buses || []).find((b) => b.id === sd.bus) || {}).name || sd.bus;
        const val = h("span", { class: "pvv" }, dbText(sd.db));
        const rng = h("input", { type: "range", min: "0", max: "1000", value: String(Math.round(dbToPos(sd.db) * 1000)) });
        if (!ok) rng.disabled = true;
        rng.addEventListener("pointerdown", () => this.remember());
        rng.addEventListener("input", () => { sd.db = Math.round(posToDb(rng.value / 1000) * 10) / 10; val.textContent = dbText(sd.db); this.sendMixSoon(); });
        const onb = h("button", { class: "mini" + (sd.on ? " on" : ""), onclick: () => {
          if (!ok) return; this.remember(); sd.on = !sd.on; onb.classList.toggle("on", sd.on); onb.textContent = sd.on ? "入" : "切"; this.sendMix(); this.refreshAll(); } },
          sd.on ? "入" : "切");
        body.push(h("div", { class: "prm" + (ok ? "" : " locked") }, h("span", { class: "pl" }, bname + (sd.pre ? "（プリ）" : "")), rng, val, onb));
        if (!ok) body.push(h("div", { class: "small" }, "送り先の Aux にパソコンのプラグインがあるので、家の値のまま"));
      });
    }
    if (t && t.locks) for (const [k, v] of Object.entries(t.locks)) if (k !== "fx" && k !== "sends") body.push(h("p", { class: "small" }, v));
    this.dialog(t ? t.name : "マスター", body);
    if (this._dlg) this._dlg.querySelector(".dlg").classList.add("wide");
  },
  fxParams(f, cur) {
    const defs = (this.info.fxdefs || {})[f.type] || { params: [], choices: {} };
    const box = h("div", { class: "prms" });
    const add = (label, ctrl, val) => box.append(h("div", { class: "prm" }, h("span", { class: "pl" }, label), ctrl, val));
    if (f.type === "gtr_board" || f.type === "bass_board") box.append(this.boardParams(cur, f.type));
    if (f.type === "proeq") {
      const mode = cur.p.mode === "detail" ? "detail" : "simple";
      const key = mode === "detail" ? "d" : "s";
      const nodes = SCFX.eqNodes(cur.p);
      nodes.forEach((nd, i) => {
        const fz = nd[0] >= 1000 ? (nd[0] / 1000) + "k" : String(nd[0]);
        const shape = { bell: "", lshelf: "（低い棚）", hshelf: "（高い棚）", lcut: "（ローカット）", hcut: "（ハイカット）" }[nd[3]] || "";
        if (nd[3] === "lcut" || nd[3] === "hcut") { add(fz + "Hz" + shape, h("span", { class: "small" }, "そのまま"), h("span")); return; }
        const val = h("span", { class: "pvv" }, (nd[1] > 0 ? "+" : "") + nd[1].toFixed(1) + " dB");
        const rng = h("input", { type: "range", min: "-180", max: "180", value: String(Math.round(nd[1] * 10)) });
        rng.addEventListener("pointerdown", () => this.remember());
        rng.addEventListener("input", () => {
          const g = rng.value / 10;
          const ns = SCFX.eqNodes(cur.p);
          ns[i][1] = g;
          cur.p[key] = ns;
          val.textContent = (g > 0 ? "+" : "") + g.toFixed(1) + " dB";
          this.sendMixSoon();
        });
        add(fz + "Hz" + shape, rng, val);
      });
    }
    for (const d of defs.params) {
      const [k, label, mn, mx, dflt, unit, lg] = d;
      const v0 = cur.p[k] !== undefined ? Number(cur.p[k]) : dflt;
      const choices = (defs.choices || {})[k];
      if (unit === "choice" && choices) {
        const sel = h("select", {}, ...choices.map((c, i) => { const o = h("option", { value: String(i) }, c); if (Math.round(v0) === i) o.selected = true; return o; }));
        sel.addEventListener("change", () => { this.remember(); cur.p[k] = Number(sel.value); this.sendMix(); this.refreshAll(); });
        add(label, sel, h("span"));
        continue;
      }
      const toPos = (v) => lg ? Math.log(v / mn) / Math.log(mx / mn) : (v - mn) / (mx - mn);
      const fromPos = (q) => lg ? mn * Math.pow(mx / mn, q) : mn + (mx - mn) * q;
      const fmt = (v) => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)) + (unit && unit !== "choice" ? " " + unit : "");
      const val = h("span", { class: "pvv" }, fmt(v0));
      const rng = h("input", { type: "range", min: "0", max: "1000", value: String(Math.round(Math.max(0, Math.min(1, toPos(v0))) * 1000)) });
      rng.addEventListener("pointerdown", () => this.remember());
      rng.addEventListener("input", () => {
        let v = fromPos(rng.value / 1000);
        v = Math.round(v * 100) / 100;
        cur.p[k] = v; val.textContent = fmt(v); this.sendMixSoon();
      });
      add(label, rng, val);
    }
    return box;
  },
  // ペダルボード：ペダルごとに入／切・つまみ（並びと機種は家で）
  boardParams(cur, kind) {
    const P = ((this.info.fxdefs || {})._pedals) || { models: {}, types: {} };
    const wrap = h("div", { class: "board" });
    const list = Array.isArray(cur.p.board) ? cur.p.board : [];
    if (!list.length) wrap.append(h("div", { class: "small" }, "ペダルはありません"));
    list.forEach((ped, k) => {
      const md = P.models[ped.model] || { jp: ped.model, knobs: [] };
      ped.v = ped.v || {};
      const onb = h("button", { class: "mini" + (ped.on !== false ? " on" : ""), onclick: () => {
        this.remember(); ped.on = ped.on === false; onb.classList.toggle("on", ped.on); onb.textContent = ped.on ? "入" : "切"; this.sendMix(); this.refreshAll(); } },
        ped.on !== false ? "入" : "切");
      wrap.append(h("div", { class: "pedhead" }, h("span", { class: "fxname" }, md.jp + (P.types[md.type] ? "（" + P.types[md.type] + "）" : "")), onb));
      wrap.append(this.pedalOps(cur, kind, ped, k));
      for (const kn of md.knobs) {
        const v0 = ped.v[kn.k] !== undefined ? Number(ped.v[kn.k]) : kn.d;
        if (kn.choices && kn.choices.length) {
          const sel = h("select", {}, ...kn.choices.map((c, i) => { const o = h("option", { value: String(i) }, c); if (Math.round(v0) === i) o.selected = true; return o; }));
          sel.addEventListener("change", () => { this.remember(); ped.v[kn.k] = Number(sel.value); this.sendMix(); this.refreshAll(); });
          wrap.append(h("div", { class: "prm" }, h("span", { class: "pl" }, kn.jp), sel, h("span")));
          continue;
        }
        const val = h("span", { class: "pvv" }, v0.toFixed(1));
        const rng = h("input", { type: "range", min: "0", max: "100", value: String(Math.round(v0 * 10)) });
        rng.addEventListener("pointerdown", () => this.remember());
        rng.addEventListener("input", () => { const v = rng.value / 10; ped.v[kn.k] = v; val.textContent = v.toFixed(1); this.sendMixSoon(); });
        wrap.append(h("div", { class: "prm" }, h("span", { class: "pl" }, kn.jp), rng, val));
      }
    });
    wrap.append(this.pedalAdd(cur, kind));
    return wrap;
  },
  sendMixSoon() {
    if (this._sms) return;
    this._sms = setTimeout(() => { this._sms = null; this.sendMix(); this.refreshAll(); }, 40);
  },
  typeDb(t) {
    const cur = this.getDb(t);
    const inp = h("input", { type: "number", step: "0.1", min: "-90", max: "12", value: cur.toFixed(1), inputmode: "decimal" });
    this.dialog((t ? t.name : "マスター") + " の音量（dB）", [inp], () => {
      const v = parseFloat(inp.value);
      if (!isNaN(v)) { this.remember(); this.setDb(t, v); this.refreshAll(); }
    });
    setTimeout(() => { inp.focus(); inp.select(); }, 50);
  },
  menu() {
    const items = [
      h("button", { class: "btn wide", onclick: () => { this.closeDialog(); this.resetMix(); } }, "家の値に全部戻す"),
      h("button", { class: "btn wide", onclick: () => { this.closeDialog(); this.forget(); } }, "この端末の曲を消す"),
      h("div", { class: "small" }, "Sound Craft Mobile " + APP_VERSION + "（" + (this.engine.mode === "worklet" ? "AudioWorklet" : "ScriptProcessor") +
        (this.engine.ctx ? "・" + this.engine.ctx.sampleRate + "Hz" : "") + "）"),
      h("div", { class: "small" }, "曲の音・ミックスの値は、この端末の中だけに残します。どこにも送りません。"),
    ];
    if (this.info) items.unshift(h("div", { class: "small" }, "「" + this.info.song + "」 " + this.info.made + " に書き出したもの・トラック " + this.info.tracks.length));
    if (this.info) items.unshift(
      h("button", { class: "btn wide", onclick: () => { this.closeDialog(); this.renderWav(); } }, this.loopOn ? "くり返しの範囲を WAV に書き出す" : "今のミックスを WAV に書き出す（曲全体）"),
      h("button", { class: "btn wide", onclick: () => { this.closeDialog(); this.showMarkers(); } }, "マーカー・メモの一覧"));
    this.dialog("そのほか", items);
  },
  resetMix() {
    if (!this.info) return;
    this.remember(); this.mix = JSON.parse(JSON.stringify(this.base)); this.sendMix(); this.refreshAll();
  },
  async forget() {
    this.engine.send({ t: "stop" });
    if (this.info) await DB.del("mix:" + this.info.export_id).catch(() => {});
    await DB.del("current").catch(() => {});
    this.info = null; this.zip = null; this.strips = null;
    this.showEmpty();
  },

  // ---- 家へ戻す（小さな json）
  async exportMix() {
    if (!this.info) return this.toast("先に曲を開いてください", 2000);
    const info = this.info;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const saved = now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate()) + " " + pad(now.getHours()) + ":" + pad(now.getMinutes());
    const tracks = {};
    for (const t of info.tracks) tracks[t.id] = Object.assign({ name: t.name }, this.mix.tracks[t.id]);
    const base = { tracks: {}, master: { vol_db: this.base.master_db, fx: this.base.master_fx || [] } };
    for (const t of info.tracks) base.tracks[t.id] = this.base.tracks[t.id];
    const d = { format: "scmobile-mix", version: 2, export_id: info.export_id, song: info.song, saved, app: "Sound Craft Mobile " + APP_VERSION,
                t0: info.t0, base, tracks, master: { vol_db: this.mix.master_db, fx: this.mix.master_fx || [] }, notes: this.mix.notes || [] };
    const name = info.song + "（外で直したミックス " + (now.getMonth() + 1) + "月" + now.getDate() + "日" +
                 pad(now.getHours()) + "時" + pad(now.getMinutes()) + "分）.json";
    const text = JSON.stringify(d, null, 1);
    try {
      await saveText(name, text);
      this.toast("家へ戻すファイルを作りました。Google ドライブなどに入れて、家の Sound Craft の「外で直したミックスを読み込む…」で開いてください", 6000);
    } catch (e) {
      if (e && e.name === "AbortError") return;
      this.toast("書き出せませんでした：" + (e.message || e), 5000);
    }
  },

  // ---- 再生
  toggle() {
    if (!this.info) return;
    this.engine.resume();
    if (this.st.playing) this.engine.send({ t: "stop" });
    else this.engine.send({ t: "play" });
    this.st.playing = !this.st.playing;
    this.el.play.textContent = this.st.playing ? "■" : "▶";
    if (navigator.wakeLock && this.st.playing) navigator.wakeLock.request("screen").then((w) => { this.wl = w; }).catch(() => {});
    else if (this.wl) { this.wl.release().catch(() => {}); this.wl = null; }
  },
  seek(p) {
    if (!this.info) return;
    p = Math.max(0, Math.min(this.scaled.length, Math.floor(p)));
    this.st.pos = p;
    this.engine.send({ t: "seek", pos: p });
    this.schedule();
  },
  loopRange() { return this.loopSpan || [0, this.scaled ? this.scaled.length : 0]; },
  toggleLoop() {
    this.loopOn = !this.loopOn;
    this.el.loop.classList.toggle("on", this.loopOn);
    this.engine.send({ t: "loop", loop: this.loopOn ? this.loopRange() : null });
  },
  onState(s) {
    if (s.t !== "st") return;
    this.st = s;
    for (let i = 0; i < (s.meters || []).length; i++) this.meterHold[i] = Math.max((this.meterHold[i] || 0) * 0.85, s.meters[i]);
    this.mmeter = Math.max(this.mmeter * 0.85, s.mpeak || 0);
  },
  // 今の場所の前後のかたまりを読み出す（ほかは捨てる＝スマホのメモリーを少なく）
  wanted() {
    const sc = this.scaled;
    const ci = Math.floor(this.st.pos / sc.chunk);
    const frac = (this.st.pos - ci * sc.chunk) / sc.chunk;
    const set = new Set([ci, ci + 1]);
    if (frac > 0.5) set.add(ci + 2);
    if (this.loopOn) { const l0 = Math.floor(this.loopRange()[0] / sc.chunk); set.add(l0); set.add(l0 + 1); }
    return Array.from(set).filter((c) => c >= 0 && c < this.info.nchunks);
  },
  audible() {
    const T = this.info.tracks, M = this.mix.tracks;
    const anySolo = T.some((t) => t.kind !== "aux" && M[t.id].solo), anyAux = T.some((t) => t.kind === "aux" && M[t.id].solo);
    return T.map((t) => {
      const m = M[t.id];
      const autoMute = t.auto && t.auto.mute;
      let a;
      if (m.mute && !autoMute) a = false;
      else if (t.kind === "aux") a = !anyAux || m.solo;
      else a = !anySolo || m.solo;
      if (!a) return false;
      if (t.kind === "aux" || (t.out || "master") === "master") return true;
      const liveBus = new Set(T.filter((x) => x.kind === "aux" && x.live && x.input).map((x) => x.input));
      return liveBus.has(t.out) || (M[t.id].sends || []).some((x) => x.on !== false && liveBus.has(x.bus));
    });
  },
  schedule() {
    if (!this.info || !this.zip || !this.scaled) return;
    const want = this.wanted();
    const aud = this.audible();
    const key = want.join(",");
    if (key !== this._lastKeep) {
      this._lastKeep = key;
      this.engine.send({ t: "keep", list: want });
      for (const k of Array.from(this.loaded)) if (!want.includes(k % 100000)) this.loaded.delete(k);
    }
    const jobs = [];
    for (const ci of want) {
      this.info.tracks.forEach((t, ti) => {
        if (!aud[ti] || !t.chunks[ci]) return;
        const k = ti * 100000 + ci;
        if (!this.loaded.has(k) && !this.pending.has(k)) jobs.push([ti, ci, k, t]);
      });
    }
    // 今の場所に近いものから
    const cur = Math.floor(this.st.pos / this.scaled.chunk);
    jobs.sort((a, b) => Math.abs(a[1] - cur) - Math.abs(b[1] - cur));
    while (this.decoding < 3 && jobs.length) {
      const [ti, ci, k, t] = jobs.shift();
      this.pending.add(k);
      this.decoding++;
      const ep = this.epoch;
      this.decodeChunk(t, ci).then((chs) => {
        if (ep !== this.epoch) return;
        this.loaded.add(k);
        this.engine.send({ t: "put", ti, ci, chs }, chs.map((c) => c.buffer));
      }).catch((e) => { this.toast("音を読めませんでした（" + t.name + "）：" + (e.message || e), 4000); })
        .finally(() => { this.pending.delete(k); this.decoding--; });
    }
  },
  async decodeChunk(t, ci) {
    const blob = await this.zip.slice(t.chunks[ci]);
    const buf = await blob.arrayBuffer();
    const ab = await new Promise((ok, ng) => {
      const p = this.engine.ctx.decodeAudioData(buf, ok, ng);
      if (p && p.catch) p.catch(ng);
    });
    const chs = [];
    for (let c = 0; c < Math.min(2, ab.numberOfChannels); c++) chs.push(new Float32Array(ab.getChannelData(c)));
    return chs;
  },

  // ---- 毎フレーム
  frame() {
    requestAnimationFrame(() => this.frame());
    if (!this.info || !this.scaled) return;
    const s = this.st;
    this.el.play.textContent = s.playing ? "■" : "▶";
    this.el.play.classList.toggle("on", !!s.playing);
    this.el.play.classList.toggle("wait", !!s.waiting);
    const sr = this.engine.ctx ? this.engine.ctx.sampleRate : this.info.sr;
    const songSec = this.info.t0 / this.info.sr + s.pos / sr;
    const m = Math.floor(songSec / 60), sec = songSec - m * 60;
    this.el.time.textContent = m + ":" + (sec < 10 ? "0" : "") + sec.toFixed(1);
    const beatSec = 60 / (this.info.bpm || 120);
    const beats = songSec - this.info.bar1 / this.info.sr;
    const bpb = (this.info.meter && this.info.meter[0]) || 4;
    const b = beats / beatSec;
    const bar = Math.floor(b / bpb), beat = Math.floor(b - bar * bpb), tick = Math.floor((b - Math.floor(b)) * 960);
    this.el.bars.textContent = (bar + 1) + "| " + (beat + 1) + "| " + String(Math.max(0, tick)).padStart(3, "0");
    if (this.strips) {
      this.strips.forEach((st, i) => {
        const v = this.meterHold[i] || 0;
        const db = v > 0 ? 20 * Math.log10(v) : -90;
        st.mfill.style.height = (dbToPos(db) * 100) + "%";
        st.mfill.classList.toggle("clip", v >= 1);
        this.meterHold[i] = (this.meterHold[i] || 0) * (s.playing ? 1 : 0.8);
      });
      const v = this.mmeter;
      const db = v > 0 ? 20 * Math.log10(v) : -90;
      this.mstrip.mfill.style.height = (dbToPos(db) * 100) + "%";
      this.mstrip.mfill.classList.toggle("clip", v >= 1);
      if (!s.playing) this.mmeter *= 0.8;
    }
    this.drawOverview(true);
    if (this._ed) this.drawEditor(false);
  },
  // 曲の地図：さわる＝その場所へ／くり返しの端をつかむ＝端を動かす／「なぞって選ぶ」のあと＝くり返す範囲
  ovEvents() {
    const c = this.el.ov;
    let drag = null;
    const posOf = (e) => { const r = c.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * this.scaled.length; };
    c.addEventListener("pointerdown", (e) => {
      if (!this.info) return;
      c.setPointerCapture(e.pointerId);
      const p = posOf(e), L = this.scaled.length, near = c.getBoundingClientRect().width > 0 ? 14 / c.getBoundingClientRect().width * L : 0;
      if (this._ovPick) { drag = { kind: "pick", p0: p }; this._loopPrev = [p, p]; this.drawOverview(true); return; }
      if (this.loopOn && this.loopSpan) {
        const [a, b] = this.loopSpan;
        if (Math.abs(p - a) <= near) { drag = { kind: "a" }; return; }
        if (Math.abs(p - b) <= near) { drag = { kind: "b" }; return; }
      }
      drag = { kind: "seek" }; this.seek(p);
    });
    c.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const p = posOf(e);
      if (drag.kind === "seek") this.seek(p);
      else if (drag.kind === "pick") { this._loopPrev = [Math.min(drag.p0, p), Math.max(drag.p0, p)]; this.drawOverview(true); }
      else {
        const s = this.loopSpan.slice(), min = this.engine.ctx.sampleRate * 0.25;
        if (drag.kind === "a") s[0] = Math.min(p, s[1] - min); else s[1] = Math.max(p, s[0] + min);
        this.setLoopScaled(s[0], s[1], true);
      }
    });
    const up = () => {
      if (drag && drag.kind === "pick") {
        const [a, b] = this._loopPrev || [0, 0], ok = b - a > this.engine.ctx.sampleRate * 0.25;
        if (!ok) this._loopPrev = null;
        if (this._pickBar) this._pickBar.querySelector(".pbtxt").textContent = ok ? "選んだ範囲：" + this.timeText(a / (this.engine.rate || 1)) + "〜" + this.timeText(b / (this.engine.rate || 1)) + "　よければ「決定」" : "短すぎました。もう一度なぞってください";
        if (ok) { this.loopSpan = [Math.floor(a), Math.floor(b)]; this.loopOn = true; this.engine.send({ t: "loop", loop: this.loopRange() }); this.seek(a); }
        this.drawOverview(true);
      } else if (drag && (drag.kind === "a" || drag.kind === "b")) this.toast("くり返し：" + this.loopText(), 1500);
      drag = null;
    };
    c.addEventListener("pointerup", up); c.addEventListener("pointercancel", up);
  },
  // ---- くり返し（⟲ を押すと出る窓）
  barLen() { const r = this.engine.rate || 1, m = (this.info.meter && this.info.meter[0]) || 4; return 60 / (this.info.bpm || 120) * m * this.info.sr * r; },
  barOrigin() { return (this.info.bar1 - this.info.t0) * (this.engine.rate || 1); },
  barStart(p) { const o = this.barOrigin(), L = this.barLen(); return Math.max(0, o + Math.floor((p - o) / L + 1e-6) * L); },
  loopText() {
    if (!this.loopSpan) return "曲全体";
    const r = this.engine.rate || 1, [a, b] = this.loopSpan;
    return this.timeText(a / r) + "〜" + this.timeText(b / r) + "（" + Math.round((b - a) / this.barLen() * 10) / 10 + " 小節）";
  },
  setLoopScaled(a, b, quiet) {
    const L = this.scaled.length;
    a = Math.max(0, Math.floor(a)); b = Math.min(L, Math.floor(b));
    if (b <= a) return;
    this.loopSpan = [a, b]; this.loopOn = true;
    this.el.loop.classList.add("on");
    this.engine.send({ t: "loop", loop: this.loopRange() });
    if (!quiet) this.drawOverview(); else this.drawOverview(true);
  },
  toggleLoop() { this.showLoop(); },
  // くり返しの窓：ボタンで「選んでいる範囲」を決め、「決定」で閉じる（まちがえて押しても閉じない）
  showLoop(draft) {
    if (!this.info) return;
    const r = this.engine.rate || 1, info = this.info, L = this.scaled.length, bar = this.barLen();
    const orig = { span: this.loopSpan ? this.loopSpan.slice() : null, on: this.loopOn };
    let d = draft !== undefined ? draft : (this.loopSpan ? this.loopSpan.slice() : null);
    const txt = () => d ? this.timeText(d[0] / r) + "〜" + this.timeText(d[1] / r) + "（" + Math.round((d[1] - d[0]) / bar * 10) / 10 + " 小節）" : "曲全体";
    const cur = h("div", { class: "lpcur" });
    const preview = () => { this.loopSpan = d ? d.slice() : null; this.loopOn = true; this.el.loop.classList.add("on"); this.engine.send({ t: "loop", loop: this.loopRange() }); this.drawOverview(); };
    const pickBtns = [];
    const show = () => { cur.textContent = "選んでいる範囲：" + txt(); };
    const choose = (a, b, btn) => { d = [Math.max(0, Math.floor(a)), Math.min(L, Math.floor(b))]; pickBtns.forEach((x) => x.classList.remove("on")); if (btn) btn.classList.add("on"); show(); if (this.st.playing) { preview(); this.seek(d[0]); } };
    const mkBtn = (label, fa) => { const bt = h("button", { class: "btn" }, label); bt.onclick = () => { const [a, b] = fa(); choose(a, b, bt); }; pickBtns.push(bt); return bt; };
    const here = this.barStart(this.st.pos);
    const fromHere = h("div", { class: "lpbtns" }, h("span", { class: "lplab" }, "今の場所から"),
      ...[1, 2, 4, 8].map((n) => mkBtn(n + " 小節", () => [here, Math.min(L, here + bar * n)])));
    const mk = (info.markers || []).map((m) => ({ pos: m.pos * r, name: m.name || "マーカー" })).filter((m) => m.pos < L).sort((a, b) => a.pos - b.pos);
    const secs = h("div", { class: "lpbtns" });
    if (mk.length) {
      secs.append(h("span", { class: "lplab" }, "マーカーの区間"));
      mk.forEach((m, k) => { const end = k + 1 < mk.length ? mk[k + 1].pos : L; if (end - m.pos > 1000) secs.append(mkBtn(m.name + "（" + this.timeText(m.pos / r) + "〜）", () => [m.pos, end])); });
    }
    const nudge = (i, dd) => () => {
      const s2 = (d || [0, L]).slice();
      s2[i] = Math.max(0, Math.min(L, this.barStart(s2[i] + bar * 0.5) + dd * bar));
      if (s2[1] - s2[0] < bar * 0.5) return;
      choose(s2[0], s2[1], null);
    };
    const edges = h("div", {},
      h("div", { class: "lpbtns" }, h("span", { class: "lplab" }, "始まり"), h("button", { class: "btn", onclick: nudge(0, -1) }, "◀ 1 小節"), h("button", { class: "btn", onclick: nudge(0, 1) }, "1 小節 ▶")),
      h("div", { class: "lpbtns" }, h("span", { class: "lplab" }, "終わり"), h("button", { class: "btn", onclick: nudge(1, -1) }, "◀ 1 小節"), h("button", { class: "btn", onclick: nudge(1, 1) }, "1 小節 ▶")));
    const restore = () => { this.loopSpan = orig.span; this.loopOn = orig.on; this.el.loop.classList.toggle("on", this.loopOn); this.engine.send({ t: "loop", loop: this.loopOn ? this.loopRange() : null }); this.drawOverview(); };
    const pick = h("button", { class: "btn wide", onclick: () => { this.closeDialog(); this.startPick(orig); } }, "曲の地図をなぞって選ぶ");
    const whole = h("button", { class: "btn", onclick: () => { d = null; pickBtns.forEach((x) => x.classList.remove("on")); show(); } }, "曲全体");
    const listen = h("button", { class: "btn", onclick: () => { preview(); this.seek(d ? d[0] : 0); if (!this.st.playing) this.toggle(); } }, "▶ 試しに聴く");
    const body = h("div", { class: "dbody" }, cur, fromHere, secs, edges, pick, h("div", { class: "lpbtns" }, whole, listen),
      h("p", { class: "small" }, "ボタンを押しても、この窓は閉じません。範囲が決まったら「決定」を押してください。くり返し中は、曲の地図の水色の枠の端をつかんで動かせます。"));
    const btns = h("div", { class: "dbtns" },
      h("button", { class: "btn", onclick: () => { restore(); this.closeDialog(); } }, "やめる"),
      h("button", { class: "btn", onclick: () => { this.closeDialog(); this.loopOn = false; this.el.loop.classList.remove("on"); this.engine.send({ t: "loop", loop: null }); this.drawOverview(); this.toast("くり返しをやめました", 2000); } }, "くり返しを切る"),
      h("button", { class: "btn hot", onclick: () => {
        this.closeDialog(); this.loopSpan = d ? d.slice() : null; this.loopOn = true; this.el.loop.classList.add("on");
        this.engine.send({ t: "loop", loop: this.loopRange() }); this.drawOverview(); this.seek(this.loopRange()[0]);
        if (!this.st.playing) this.toggle(); this.toast("くり返し：" + this.loopText(), 2500);
      } }, "決定"));
    this.closeDialog();
    this._dlg = h("div", { class: "dlgback" }, h("div", { class: "dlg wide" }, h("div", { class: "dtitle" }, "くり返し"), body, btns));   // 外をさわっても閉じない
    document.body.append(this._dlg);
    show();
  },
  // 地図をなぞって選ぶ：なぞったあとに「決定／やり直す／やめる」
  startPick(orig) {
    this._ovPick = true; this._pickOrig = orig; this.el.ov.classList.add("pick");
    if (this._pickBar) this._pickBar.remove();
    const bar = this._pickBar = h("div", { class: "pickbar" },
      h("div", { class: "pbtxt" }, "黄色い枠の帯（曲の地図）を、くり返したい所で左右になぞってください"),
      h("div", { class: "pbbtns" },
        h("button", { class: "btn", onclick: () => this.endPick(false) }, "やめる"),
        h("button", { class: "btn", onclick: () => { this._loopPrev = null; this.drawOverview(true); bar.querySelector(".pbtxt").textContent = "もう一度なぞってください"; } }, "やり直す"),
        h("button", { class: "btn hot", onclick: () => this.endPick(true) }, "決定")));
    document.body.append(bar);
    requestAnimationFrame(() => this.drawOverview());
  },
  endPick(ok) {
    const sel = this._loopPrev;
    this._ovPick = false; this._loopPrev = null; this.el.ov.classList.remove("pick");
    if (this._pickBar) { this._pickBar.remove(); this._pickBar = null; }
    if (ok && sel && sel[1] - sel[0] > this.engine.ctx.sampleRate * 0.25) {
      this.setLoopScaled(sel[0], sel[1]); this.seek(sel[0]); if (!this.st.playing) this.toggle();
      this.toast("くり返し：" + this.loopText(), 2500);
    } else {
      const o = this._pickOrig || { span: this.loopSpan, on: this.loopOn };
      this.loopSpan = o.span; this.loopOn = o.on; this.el.loop.classList.toggle("on", this.loopOn);
      this.engine.send({ t: "loop", loop: this.loopOn ? this.loopRange() : null });
      if (ok) this.toast("範囲を選んでいませんでした（なぞってから「決定」）", 2500);
    }
    requestAnimationFrame(() => this.drawOverview());
  },
  drawOverview(fast) {
    const c = this.el.ov;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.max(50, Math.floor(c.clientWidth * dpr)), H = Math.max(20, Math.floor(c.clientHeight * dpr));
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; this._ovBg = null; }
    const g = c.getContext("2d");
    if (!this.info || !this.scaled) { g.clearRect(0, 0, W, H); return; }
    if (!this._ovBg || !fast) {
      const bg = document.createElement("canvas"); bg.width = W; bg.height = H;
      const b = bg.getContext("2d");
      b.fillStyle = "#0E1430"; b.fillRect(0, 0, W, H);
      const T = this.info.tracks, n = T.length, rowH = (H - 4) / Math.max(1, n);
      T.forEach((t, i) => {
        b.fillStyle = t.color || COLORS[i % COLORS.length];
        b.globalAlpha = 0.55;
        t.chunks.forEach((x, ci) => {
          if (!x) return;
          const x0 = ci / this.info.nchunks * W, x1 = (ci + 1) / this.info.nchunks * W;
          b.fillRect(x0, 2 + i * rowH, Math.max(1, x1 - x0), Math.max(1, rowH - 1));
        });
      });
      b.globalAlpha = 1;
      b.fillStyle = "#FF4FA3";
      for (const mk of this.info.markers || []) {
        const x = mk.pos / this.info.length * W;
        b.fillRect(x, 0, Math.max(1, dpr), H);
      }
      b.fillStyle = "#F2D24B";
      for (const nt of (this.mix && this.mix.notes) || []) b.fillRect(nt.pos / this.info.length * W - dpr, 0, 2 * dpr, H);
      this._ovBg = bg;
    }
    g.drawImage(this._ovBg, 0, 0);
    const L = this.scaled.length;
    if (this._loopPrev) {                // なぞっている途中
      const [a, b] = this._loopPrev, x0 = a / L * W, x1 = b / L * W;
      g.fillStyle = "rgba(242,210,75,.30)"; g.fillRect(x0, 0, Math.max(2, x1 - x0), H);
    } else if (this._ovPick) {
      g.strokeStyle = "#F2D24B"; g.setLineDash([6 * dpr, 4 * dpr]); g.lineWidth = 2 * dpr; g.strokeRect(1, 1, W - 2, H - 2); g.setLineDash([]);
    }
    if (this.loopOn) {
      const [a, b] = this.loopRange(), x0 = a / L * W, x1 = b / L * W;
      g.fillStyle = "rgba(61,227,211,.16)"; g.fillRect(x0, 0, Math.max(2, x1 - x0), H);
      g.strokeStyle = "#3DE3D3"; g.lineWidth = 2 * dpr; g.strokeRect(x0 + 1, 1, Math.max(2, x1 - x0 - 2), H - 2);
      if (this.loopSpan) { g.fillStyle = "#3DE3D3"; g.fillRect(x0, 0, 4 * dpr, H); g.fillRect(x1 - 4 * dpr, 0, 4 * dpr, H); }
    }
    const x = this.st.pos / this.scaled.length * W;
    g.fillStyle = "#3DE3D3";
    g.fillRect(x - dpr, 0, 2 * dpr, H);
  },

  // ================================================================ 第 4 段階（2026-12-23）：聴き比べ・マーカー・書き出し・メモ・エフェクトの並び・波形と線の編集
  isTrim(t) { const m = this.mix.tracks[t.id]; return !!(t.trim || (m && m.autoedit && m.autoedit.vol && m.autoedit.vol.length)); },
  // 家の値（base）と外の値（mix）を切りかえて聴く
  toggleAB() {
    if (!this.info) return;
    this.abHome = !this.abHome;
    this.el.ab.classList.toggle("on", this.abHome);
    this.el.ab.textContent = this.abHome ? "家" : "A/B";
    this.sendMix();
    this.toast(this.abHome ? "家の値で鳴らしています（もう一度押すと、外で直した値）" : "外で直した値で鳴らしています", 2500);
  },
  // マーカー・メモの一覧
  showMarkers() {
    if (!this.info) return;
    const info = this.info, r = this.engine.rate || 1;
    const all = (info.markers || []).map((m) => ({ pos: m.pos, name: m.name || "マーカー", kind: "mk" }))
      .concat((this.mix.notes || []).map((n) => ({ pos: n.pos, name: "メモ：" + n.text, kind: "note", note: n })))
      .sort((a, b) => a.pos - b.pos);
    const items = [];
    if (!all.length) items.push(h("p", { class: "small" }, "マーカー・メモはありません（メモは、トラックの名前を押した編集の画面で付けられます）"));
    all.forEach((m, k) => {
      const nxt = all.slice(k + 1).find((x) => x.pos > m.pos);
      const end = nxt ? nxt.pos : info.length;
      const row = h("div", { class: "mkrow" },
        h("span", { class: "mkt" }, this.timeText(m.pos)),
        h("span", { class: "mkn" + (m.kind === "note" ? " note" : "") }, m.name),
        h("button", { class: "mini", onclick: () => { this.closeDialog(); this.seek(m.pos * r); } }, "ここへ"),
        h("button", { class: "mini", onclick: () => { this.closeDialog(); this.setLoop(m.pos, end); this.seek(m.pos * r); } }, "くり返す"));
      if (m.kind === "note") row.append(h("button", { class: "mini", onclick: () => {
        this.remember(); this.mix.notes = this.mix.notes.filter((x) => x !== m.note); this._ovBg = null; this.persist(); this.showMarkers(); } }, "✕"));
      items.push(row);
    });
    if (this.loopSpan) items.push(h("button", { class: "btn wide", onclick: () => { this.closeDialog(); this.loopSpan = null; if (this.loopOn) this.engine.send({ t: "loop", loop: this.loopRange() }); } }, "くり返す範囲を曲全体に戻す"));
    this.dialog("マーカー・メモ", items);
    if (this._dlg) this._dlg.querySelector(".dlg").classList.add("wide");
  },
  timeText(p) {
    const sec = (this.info.t0 + p) / this.info.sr, m = Math.floor(sec / 60), s = sec - m * 60;
    return m + ":" + (s < 10 ? "0" : "") + s.toFixed(1);
  },
  // くり返す範囲（書き出しのサンプル）
  setLoop(a, b) {
    const r = this.engine.rate || 1;
    this.loopSpan = [Math.floor(a * r), Math.floor(b * r)];
    this.loopOn = true;
    this.el.loop.classList.add("on");
    this.engine.send({ t: "loop", loop: this.loopRange() });
    this._ovBg = null;
  },
  addNote(pos, trackId) {
    const inp = h("textarea", { rows: "3", class: "notein", placeholder: "例：サビのギター、もう少し下げる？" });
    this.dialog("メモ（" + this.timeText(pos) + "）", [inp, h("p", { class: "small" }, "家の Sound Craft で読み込むと、マーカー「メモ：…」になります")], () => {
      const text = (inp.value || "").trim();
      if (!text) return;
      this.remember();
      (this.mix.notes = this.mix.notes || []).push({ id: Math.random().toString(16).slice(2, 10), pos: Math.round(pos), track: trackId || null, text });
      this._ovBg = null; this.persist(); this.toast("メモを付けました", 1500);
      if (this._ed) this.drawEditor(true);
    });
    setTimeout(() => inp.focus(), 50);
  },
  // 今のミックスを WAV に（くり返しの範囲があればそこだけ）
  async renderWav() {
    if (!this.info || this._rendering) return;
    const info = this.info, sc = this.scaled, sr = this.engine.ctx.sampleRate;
    const [p0, p1] = this.loopOn ? this.loopRange() : [0, sc.length];
    if (p1 <= p0) return;
    this._rendering = true;
    try {
      const core = new MixCore(sr);
      core.setup({ chunk: sc.chunk, length: sc.length, tracks: sc.tracks, buses: sc.buses || [], master: sc.master });
      core.setMix(this.mixMsg());
      core.pos = p0; core.playing = true; core.waiting = false;
      if (core.resetFx) core.resetFx();
      const n = p1 - p0, L = new Float32Array(n), R = new Float32Array(n);
      const c0 = Math.floor(p0 / sc.chunk), c1 = Math.floor((p1 - 1) / sc.chunk);
      const have = new Set();
      const load = async (ci) => {
        if (ci > c1 + 1 || ci >= info.nchunks || have.has(ci)) return;
        for (let ti = 0; ti < info.tracks.length; ti++) {
          const t = info.tracks[ti];
          if (t.chunks[ci]) core.put(ti, ci, await this.decodeChunk(t, ci));
        }
        have.add(ci);
      };
      let done = 0;
      for (let ci = c0; ci <= c1; ci++) {
        await load(ci); await load(ci + 1);
        core.keep([ci, ci + 1]);
        for (const k of Array.from(have)) if (k < ci) have.delete(k);
        const end = Math.min(p1, (ci + 1) * sc.chunk);
        while (core.pos < end && core.playing) {
          const m = Math.min(1024, end - core.pos);
          const l = L.subarray(done, done + m), rr = R.subarray(done, done + m);
          core.process(l, rr, m);
          done += m;
        }
        this.toast("WAV を作っています… " + Math.round((ci - c0 + 1) / (c1 - c0 + 1) * 100) + "%", 0);
        await new Promise((ok) => setTimeout(ok, 0));
      }
      const blob = wavBlob(L, R, done, sr);
      const pad = (x) => String(x).padStart(2, "0"), now = new Date();
      const name = info.song + "（外のミックス " + (now.getMonth() + 1) + "月" + now.getDate() + "日" + pad(now.getHours()) + "時" + pad(now.getMinutes()) + "分）.wav";
      this.toast("", 1);
      await saveBlob(name, blob, "audio/wav");
      this.toast("WAV を作りました（" + (blob.size / 1048576).toFixed(1) + "MB）", 4000);
    } catch (e) {
      if (!(e && e.name === "AbortError")) this.toast("WAV を作れませんでした：" + (e.message || e), 5000);
    } finally { this._rendering = false; }
  },

  // ---------------------------------------------------------------- エフェクトの並び（足す・外す・並べかえ）
  fxMove(list, k, d) {
    const j = k + d;
    if (j < 0 || j >= list.length) return;
    this.remember();
    const x = list[k]; list[k] = list[j]; list[j] = x;
    this.sendMix(); this.refreshAll(); this.reopenFx();
  },
  fxRemove(list, k) {
    this.remember(); list.splice(k, 1); this.sendMix(); this.refreshAll(); this.reopenFx();
  },
  fxAdd(list, type) {
    const defs = (this.info.fxdefs || {})[type];
    if (!defs || list.length >= 10) return;
    this.remember();
    const p = {};
    if ((type === "gtr_board" || type === "bass_board") && SCFX.PEDAL_DEFAULT) p.board = JSON.parse(JSON.stringify(SCFX.PEDAL_DEFAULT[type] || []));
    list.push({ ix: null, type, on: true, name: defs.name, d: JSON.parse(JSON.stringify(defs.defaults || {})), p });
    this.sendMix(); this.refreshAll(); this.reopenFx(true);
  },
  addFxSelect(list) {
    const defs = this.info.fxdefs || {};
    const groups = {};
    for (const [k, d] of Object.entries(defs)) {
      if (k.startsWith("_")) continue;
      const g = d.group || "エフェクト";
      (groups[g] = groups[g] || []).push([k, d.name]);
    }
    const sel = h("select", { class: "addfx" }, h("option", { value: "" }, "＋ エフェクトを足す…"),
      ...Object.entries(groups).map(([g, xs]) => h("optgroup", { label: g }, ...xs.map(([k, n]) => h("option", { value: k }, n)))));
    sel.addEventListener("change", () => { if (sel.value) this.fxAdd(list, sel.value); });
    return sel;
  },
  reopenFx(toEnd) {
    const sc = this._dlg ? this._dlg.querySelector(".dlg").scrollTop : 0;
    this.showFx(this._fxNode);
    if (this._dlg) { const d = this._dlg.querySelector(".dlg"); d.scrollTop = toEnd ? d.scrollHeight : sc; }
  },
  // ペダル：並べかえ・機種・足す・外す
  pedalOps(cur, kind, ped, k) {
    const P = ((this.info.fxdefs || {})._pedals) || { models: {}, types: {} };
    const use = kind === "bass_board" ? "b" : "g";
    const list = cur.p.board;
    const same = Object.entries(P.models).filter(([, m]) => m.type === (P.models[ped.model] || {}).type && m.use.includes(use));
    const sel = h("select", { class: "pedsel" }, ...same.map(([id, m]) => { const o = h("option", { value: id }, m.jp); if (id === ped.model) o.selected = true; return o; }));
    sel.addEventListener("change", () => {
      this.remember();
      ped.model = sel.value; ped.v = {};
      for (const kn of (P.models[sel.value] || {}).knobs || []) ped.v[kn.k] = kn.d;
      this.sendMix(); this.reopenFx();
    });
    const mv = (d) => { const j = k + d; if (j < 0 || j >= list.length) return; this.remember(); const x = list[k]; list[k] = list[j]; list[j] = x; this.sendMix(); this.reopenFx(); };
    return h("div", { class: "pedops" }, sel,
      h("button", { class: "mini", title: "前へ", onclick: () => mv(-1) }, "◀"),
      h("button", { class: "mini", title: "後ろへ", onclick: () => mv(1) }, "▶"),
      h("button", { class: "mini", title: "外す", onclick: () => { this.remember(); list.splice(k, 1); this.sendMix(); this.reopenFx(); } }, "✕"));
  },
  pedalAdd(cur, kind) {
    const P = ((this.info.fxdefs || {})._pedals) || { models: {}, types: {} };
    const use = kind === "bass_board" ? "b" : "g";
    const byType = {};
    for (const [id, m] of Object.entries(P.models)) if (m.use.includes(use)) (byType[m.type] = byType[m.type] || []).push([id, m.jp]);
    const sel = h("select", { class: "addfx" }, h("option", { value: "" }, "＋ ペダルを足す…"),
      ...Object.entries(byType).map(([ty, xs]) => h("optgroup", { label: P.types[ty] || ty }, ...xs.map(([id, n]) => h("option", { value: id }, n)))));
    sel.addEventListener("change", () => {
      const id = sel.value; if (!id) return;
      const m = P.models[id]; const v = {};
      for (const kn of m.knobs) v[kn.k] = kn.d;
      this.remember();
      (cur.p.board = cur.p.board || []).push({ id: Math.random().toString(16).slice(2, 10), type: m.type, model: id, on: true, v });
      this.sendMix(); this.reopenFx();
    });
    return sel;
  },

  // ---------------------------------------------------------------- トラックの編集（波形・線）
  openEditor(t) {
    if (!this.info) return;
    const info = this.info;
    if (t.editable === undefined) t.editable = t.kind !== "aux" && (t.chunks || []).some(Boolean);   // 前の版の書き出し
    const ed = { t, mode: "range", v0: 0, v1: info.length, sel: null, drag: null, bgKey: "" };
    this._ed = ed;
    if (!(t.wave && t.wave.length)) this.buildWave(t);
    const col = t.color || COLORS[info.tracks.indexOf(t) % COLORS.length];
    ed.col = col;
    const modeBtns = [];
    const setMode = (k) => { ed.mode = k; modeBtns.forEach(([kk, b]) => b.classList.toggle("on", kk === k)); this.edActions(); this.drawEditor(true); };
    for (const [k, l] of [["range", "範囲の編集"], ["vol", "音量の線"], ["pan", "PAN の線"]]) {
      const b = h("button", { class: "mini" + (k === ed.mode ? " on" : ""), onclick: () => setMode(k) }, l);
      modeBtns.push([k, b]);
    }
    if (!t.editable) modeBtns[0][1].title = "このトラックは波形を直せません（MIDI など）";
    const zoom = (f) => {
      const span = ed.v1 - ed.v0, c = this.st.pos / (this.engine.rate || 1);
      const mid = c >= ed.v0 && c <= ed.v1 ? c : (ed.v0 + ed.v1) / 2;
      let ns = Math.max(info.sr * 0.5, Math.min(info.length, span * f));
      ed.autoView = false; ed.v0 = Math.max(0, Math.min(info.length - ns, mid - ns / 2)); ed.v1 = ed.v0 + ns;
      this.edScrollSync(); this.drawEditor(true);
    };
    ed.cv = h("canvas", { class: "edcv" });
    ed.scroll = h("input", { type: "range", min: "0", max: "1000", value: "0", class: "edscroll" });
    ed.scroll.addEventListener("input", () => {
      ed.autoView = false; const span = ed.v1 - ed.v0; ed.v0 = (info.length - span) * ed.scroll.value / 1000; ed.v1 = ed.v0 + span; this.drawEditor(true);
    });
    ed.info = h("div", { class: "edinfo" }, "");
    ed.act = h("div", { class: "edact" });
    ed.list = h("div", { class: "edlist" });
    const view = (a, b) => { ed.autoView = false; ed.v0 = a; ed.v1 = b; this.edScrollSync(); this.drawEditor(true); };
    const trackAll = () => { const [a, b] = this.trackExtent(t); view(a, b); };
    this.closeDialog();
    this._dlg = h("div", { class: "dlgback" },
      h("div", { class: "dlg editor" },
        h("div", { class: "edtop" }, h("span", { class: "edname", style: "color:" + col }, t.name), ...modeBtns.map((x) => x[1]),
          h("span", { class: "edsp" }),
          h("button", { class: "btn", onclick: () => { this._ed = null; this.closeDialog(); } }, "閉じる")),
        h("div", { class: "edtop edzoom" },
          h("button", { class: "mini zb", title: "拡大", onclick: () => zoom(0.5) }, "+"),
          h("button", { class: "mini zb", title: "縮小", onclick: () => zoom(2) }, "−"),
          h("button", { class: "mini", title: "このトラックの音がある所を全部", onclick: trackAll }, "トラック全体"),
          h("button", { class: "mini", title: "曲の頭から終わりまで", onclick: () => view(0, info.length) }, "曲全体"),
          h("span", { class: "edsp" }),
          h("button", { class: "mini", onclick: () => this.toggle() }, "▶／■")),
        ed.cv, ed.scroll, ed.info, ed.act, ed.list));
    document.body.append(this._dlg);
    [ed.v0, ed.v1] = this.trackExtent(t); ed.autoView = true;
    this.edScrollSync();
    this.edEvents();
    this.edActions();
    requestAnimationFrame(() => this.drawEditor(true));
  },
  // トラックの中で音がある所（はじめと終わり、少し余白）
  trackExtent(t) {
    const info = this.info, L = info.length, ws = info.wave_step || 2048;
    let a = -1, b = -1;
    if (t.wave && t.wave.length) {
      for (let i = 0; i < t.wave.length; i++) if (t.wave[i] > 6) { if (a < 0) a = i; b = i; }
      if (a >= 0) { a *= ws; b = (b + 1) * ws; }
    }
    if (a < 0) {
      (t.chunks || []).forEach((x, ci) => { if (x) { if (a < 0) a = ci * info.chunk; b = (ci + 1) * info.chunk; } });
    }
    if (a < 0) return [0, L];
    const pad = Math.max(info.sr * 0.25, (b - a) * 0.02);
    a = Math.max(0, a - pad); b = Math.min(L, b + pad);
    if (b - a < info.sr * 0.5) b = Math.min(L, a + info.sr * 0.5);
    return [a, b];
  },
  // 前の版で書き出した曲（波形の情報がない）：音から波形を作る
  async buildWave(t) {
    if (t._waveBusy) return;
    t._waveBusy = true;
    try {
      const info = this.info, ws = info.wave_step || 2048, r = this.engine.rate || 1;
      const wv = new Uint8Array(Math.ceil(info.length / ws) + 1);
      for (let ci = 0; ci < info.nchunks; ci++) {
        if (!t.chunks[ci]) continue;
        const chs = await this.decodeChunk(t, ci), n = chs[0].length, p0 = ci * info.chunk;
        for (let j = 0; j < n; j++) {
          let v = Math.abs(chs[0][j]); if (chs[1]) v = Math.max(v, Math.abs(chs[1][j]));
          const k = Math.floor((p0 + j / r) / ws);
          const q = Math.min(255, Math.round(Math.sqrt(v) * 255));
          if (q > wv[k]) wv[k] = q;
        }
        if (this._ed && this._ed.t === t) this._ed.info.textContent = "波形を読み込んでいます… " + Math.round((ci + 1) / info.nchunks * 100) + "%";
        if (ci % 4 === 3) { t.wave = wv; if (this._ed && this._ed.t === t) this.drawEditor(true); }
      }
      t.wave = wv;
    } catch (e) { this.toast("波形を読み込めませんでした：" + (e.message || e), 3000); }
    t._waveBusy = false;
    if (this._ed && this._ed.t === t) {
      if (this._ed.autoView) { [this._ed.v0, this._ed.v1] = this.trackExtent(t); this.edScrollSync(); }
      this.edActions(); this.drawEditor(true);
    }
  },
  edScrollSync() {
    const ed = this._ed, L = this.info.length, span = ed.v1 - ed.v0;
    ed.scroll.value = String(L - span > 0 ? Math.round(ed.v0 / (L - span) * 1000) : 0);
    ed.scroll.disabled = span >= L;
  },
  edLine(param) {      // 今の線（外で直したもの → 家の線）
    const m = this.mix.tracks[this._ed.t.id];
    if (m.autoedit && m.autoedit[param]) return m.autoedit[param];
    return ((this._ed.t.auto_raw || {})[param]) || [];
  },
  edSetLine(param, pts) {
    const m = this.mix.tracks[this._ed.t.id];
    m.autoedit = m.autoedit || {};
    m.autoedit[param] = pts.map((q) => [Math.round(q[0]), Math.round(q[1] * 1000) / 1000]).sort((a, b) => a[0] - b[0]);
  },
  edActions() {
    const ed = this._ed, m = this.mix.tracks[ed.t.id], info = this.info;
    ed.act.innerHTML = ""; ed.list.innerHTML = "";
    if (ed.mode === "range") {
      if (!ed.t.editable) { ed.act.append(h("div", { class: "small" }, "このトラック（MIDI・Aux など）は、波形を直せません。線とメモは使えます")); }
      const sel = ed.sel;
      const need = (fn) => () => { if (!ed.sel || ed.sel[1] - ed.sel[0] < 32) return this.toast("先に波形の上を左右になぞって、範囲を選んでください", 2500); fn(ed.sel[0], ed.sel[1]); };
      const add = (op, extra) => need((a, b) => {
        if (!ed.t.editable) return this.toast("このトラックは波形を直せません", 2000);
        this.remember(); m.edits = (m.edits || []).concat([Object.assign({ op, a: Math.round(a), b: Math.round(b) }, extra || {})]);
        this.sendMix(); this.refreshAll(); this.edActions(); this.drawEditor(true);
      });
      const gsel = h("select", { class: "gsel" }, ...[-12, -6, -3, -1, 1, 3, 6].map((d) => { const o = h("option", { value: String(d) }, (d > 0 ? "+" : "") + d + " dB"); if (d === -3) o.selected = true; return o; }));
      ed.act.append(
        h("button", { class: "btn", onclick: add("silence") }, "消す（無音）"),
        h("span", { class: "gwrap" }, gsel, h("button", { class: "btn", onclick: () => add("gain", { db: Number(gsel.value) })() }, "音量を変える")),
        h("button", { class: "btn", onclick: add("fadein") }, "フェードイン"),
        h("button", { class: "btn", onclick: add("fadeout") }, "フェードアウト"),
        h("button", { class: "btn", onclick: need((a, b) => { this.setLoop(a, b); this.seek(a * (this.engine.rate || 1)); if (!this.st.playing) this.toggle(); }) }, "ここをくり返す"),
        h("button", { class: "btn", onclick: () => this.edNote() }, "メモ"));
      const edits = m.edits || [];
      const ops = { silence: "消す", gain: "音量", fadein: "フェードイン", fadeout: "フェードアウト" };
      if (edits.length) ed.list.append(h("div", { class: "sechead" }, "直したところ（家で読み込むと、クリップに入ります）"));
      edits.forEach((e, k) => ed.list.append(h("div", { class: "mkrow" },
        h("span", { class: "mkt" }, this.timeText(e.a) + "〜" + this.timeText(e.b)),
        h("span", { class: "mkn" }, ops[e.op] + (e.op === "gain" ? " " + (e.db > 0 ? "+" : "") + e.db + " dB" : "")),
        h("button", { class: "mini", onclick: () => { ed.sel = [e.a, e.b]; this.drawEditor(true); } }, "選ぶ"),
        h("button", { class: "mini", onclick: () => { this.remember(); m.edits = edits.filter((x) => x !== e); this.sendMix(); this.edActions(); this.drawEditor(true); } }, "✕"))));
      ed.info.textContent = sel ? "選んだ範囲：" + this.timeText(sel[0]) + "〜" + this.timeText(sel[1]) + "（" + ((sel[1] - sel[0]) / info.sr).toFixed(2) + " 秒）"
                               : "波形の上を左右になぞると範囲を選べます。さわるだけで、その場所へ動きます";
    } else {
      const param = ed.mode, pts = this.edLine(param);
      ed.info.textContent = pts.length ? "点をドラッグで動かす・空いた所をさわると点を足す・点を 2 回さわると消す" : "線がありません。波形の上をさわると線を作ります（今のフェーダー／PAN の値から）";
      ed.act.append(
        h("button", { class: "btn", onclick: () => { if (!pts.length) return; this.remember(); this.edSetLine(param, []); this.sendMix(); this.refreshAll(); this.edActions(); this.drawEditor(true); } }, "線を消す"),
        h("button", { class: "btn", onclick: () => { const mm = this.mix.tracks[ed.t.id]; if (!mm.autoedit || !mm.autoedit[param]) return; this.remember(); delete mm.autoedit[param]; this.sendMix(); this.refreshAll(); this.edActions(); this.drawEditor(true); } }, "家の線に戻す"));
      if (param === "vol") ed.act.append(h("span", { class: "small" }, "音量の線があるあいだ、ミキサーのフェーダーは「線をまるごとずらす」になります"));
    }
  },
  edX(p) { const ed = this._ed; return (p - ed.v0) / (ed.v1 - ed.v0) * ed.W; },
  edP(x) { const ed = this._ed; return ed.v0 + x / ed.W * (ed.v1 - ed.v0); },
  edY(param, v) { const H = this._ed.H; return param === "vol" ? (1 - dbToPos(v)) * H : (1 - (v + 1) / 2) * H; },
  edV(param, y) {
    const H = this._ed.H, q = Math.max(0, Math.min(1, 1 - y / H));
    return param === "vol" ? Math.round(posToDb(q) * 10) / 10 : Math.round((q * 2 - 1) * 100) / 100;
  },
  edEvents() {
    const ed = this._ed, c = ed.cv;
    let lastTap = { t: 0, i: -1 };
    const pt = (e) => { const r = c.getBoundingClientRect(), dpr = window.devicePixelRatio || 1; return [(e.clientX - r.left) * dpr, (e.clientY - r.top) * dpr]; };
    c.addEventListener("pointerdown", (e) => {
      c.setPointerCapture(e.pointerId);
      const [x, y] = pt(e), dpr = window.devicePixelRatio || 1;
      if (ed.mode === "range") { ed.drag = { kind: "sel", x0: x, p0: this.edP(x) }; return; }
      const param = ed.mode;
      let pts = this.edLine(param).map((q) => q.slice());
      let hit = -1, best = 16 * dpr;
      pts.forEach((q, i) => { const d = Math.hypot(this.edX(q[0]) - x, this.edY(param, q[1]) - y); if (d < best) { best = d; hit = i; } });
      const now = Date.now();
      this.remember();
      if (hit >= 0 && lastTap.i === hit && now - lastTap.t < 380) {
        pts.splice(hit, 1); this.edSetLine(param, pts); this.sendMix(); this.refreshAll(); this.edActions(); this.drawEditor(true);
        lastTap = { t: 0, i: -1 }; ed.drag = null; return;
      }
      lastTap = { t: now, i: hit };
      if (hit < 0) {
        if (!pts.length) {      // 線を作る：今の値で頭と終わりに点
          const mm = this.mix.tracks[ed.t.id], v0 = param === "vol" ? mm.vol_db : mm.pan;
          pts = [[0, v0], [this.info.length, v0]];
        }
        const np = [Math.round(this.edP(x)), this.edV(param, y)];
        pts.push(np); pts.sort((a, b) => a[0] - b[0]); hit = pts.indexOf(np);
      }
      const hp = pts[hit][0];
      this.edSetLine(param, pts);
      const L2 = this.edLine(param); let bi = 0;
      L2.forEach((q, i) => { if (Math.abs(q[0] - hp) < Math.abs(L2[bi][0] - hp)) bi = i; });
      ed.drag = { kind: "pt", param, i: bi };
      this.sendMixSoon(); this.drawEditor(true);
    });
    c.addEventListener("pointermove", (e) => {
      if (!ed.drag) return;
      const [x, y] = pt(e);
      if (ed.drag.kind === "sel") {
        const p = this.edP(x);
        if (Math.abs(x - ed.drag.x0) > 6) ed.sel = [Math.max(0, Math.min(ed.drag.p0, p)), Math.min(this.info.length, Math.max(ed.drag.p0, p))];
        this.drawEditor(false); return;
      }
      const param = ed.drag.param, pts = this.edLine(param).map((q) => q.slice()), i = ed.drag.i;
      if (i < 0 || i >= pts.length) return;
      const lo = i > 0 ? pts[i - 1][0] + 1 : 0, hi = i < pts.length - 1 ? pts[i + 1][0] - 1 : this.info.length;
      pts[i] = [Math.max(lo, Math.min(hi, Math.round(this.edP(x)))), this.edV(param, y)];
      this.mix.tracks[ed.t.id].autoedit[param] = pts;
      ed.info.textContent = (param === "vol" ? dbText(pts[i][1]) + " dB" : panText(pts[i][1])) + "　" + this.timeText(pts[i][0]);
      this.sendMixSoon(); this.drawEditor(false);
    });
    const up = (e) => {
      if (!ed.drag) return;
      if (ed.drag.kind === "sel") {
        if (!ed.sel || Math.abs(pt(e)[0] - ed.drag.x0) <= 6) { ed.sel = null; this.seek(ed.drag.p0 * (this.engine.rate || 1)); }
        this.edActions();
      } else { this.persist(); this.refreshAll(); }
      ed.drag = null; this.drawEditor(true);
    };
    c.addEventListener("pointerup", up); c.addEventListener("pointercancel", up);
  },
  drawEditor(full) {
    const ed = this._ed;
    if (!ed || !ed.cv.isConnected) return;
    const c = ed.cv, dpr = window.devicePixelRatio || 1, info = this.info, m = this.mix.tracks[ed.t.id];
    const W = Math.max(100, Math.floor(c.clientWidth * dpr)), H = Math.max(60, Math.floor(c.clientHeight * dpr));
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; full = true; }
    ed.W = W; ed.H = H;
    const key = [W, H, ed.v0, ed.v1, JSON.stringify(m.edits || []), JSON.stringify(this.mix.notes || [])].join("|");
    if (full || key !== ed.bgKey || !ed.bg) {
      ed.bgKey = key;
      const bg = ed.bg = document.createElement("canvas"); bg.width = W; bg.height = H;
      const g = bg.getContext("2d");
      g.fillStyle = "#0B1026"; g.fillRect(0, 0, W, H);
      // 小節の線
      const beat = 60 / (info.bpm || 120) * info.sr, bpb = (info.meter && info.meter[0]) || 4, bar = beat * bpb;
      const o = info.bar1 - info.t0;
      const step = (ed.v1 - ed.v0) / bar > 64 ? bar * 8 : ((ed.v1 - ed.v0) / bar > 16 ? bar * 4 : bar);
      g.strokeStyle = "#1A2350"; g.lineWidth = 1;
      for (let p = o + Math.ceil((ed.v0 - o) / step) * step; p < ed.v1; p += step) { const x = this.edX(p); g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke(); }
      // 波形
      const wv = ed.t.wave || [], ws = info.wave_step || 2048;
      g.fillStyle = ed.col; g.globalAlpha = 0.75;
      const mid = H / 2;
      for (let x = 0; x < W; x++) {
        const a = Math.floor(this.edP(x) / ws), b = Math.max(a + 1, Math.floor(this.edP(x + 1) / ws));
        let v = 0; for (let i = a; i < b && i < wv.length; i++) if (wv[i] > v) v = wv[i];
        let gmul = 1;
        const p = this.edP(x + 0.5);
        for (const e of m.edits || []) if (p >= e.a && p < e.b) {
          if (e.op === "silence") gmul = 0;
          else if (e.op === "gain") gmul *= Math.sqrt(Math.pow(10, e.db / 20));
          else if (e.op === "fadein") gmul *= Math.sqrt(Math.sin((p - e.a) / (e.b - e.a) * Math.PI / 2));
          else if (e.op === "fadeout") gmul *= Math.sqrt(Math.sin((1 - (p - e.a) / (e.b - e.a)) * Math.PI / 2));
        }
        const hh = Math.min(1, v / 255 * gmul) * (H * 0.46);
        if (hh > 0.3) g.fillRect(x, mid - hh, 1, hh * 2);
      }
      g.globalAlpha = 1;
      // 直したところ
      const lab = [];      // 同じ所の札は上へずらして重ねない
      for (const e of m.edits || []) {
        const x0 = this.edX(e.a), x1 = this.edX(e.b);
        let row = 0; while (lab.some((q) => q[0] === row && x0 < q[2] && q[1] < x0 + 90 * dpr)) row++;
        lab.push([row, x0, x0 + 90 * dpr]);
        g.fillStyle = e.op === "silence" ? "rgba(255,90,90,.18)" : (e.op === "gain" ? "rgba(255,179,71,.14)" : "rgba(181,140,255,.16)");
        g.fillRect(x0, 0, x1 - x0, H);
        g.fillStyle = "#FFB347"; g.font = (11 * dpr) + "px sans-serif";
        g.fillText({ silence: "消す", gain: (e.db > 0 ? "+" : "") + e.db + "dB", fadein: "フェードイン", fadeout: "フェードアウト" }[e.op] || "", x0 + 3 * dpr, H - (6 + 14 * row) * dpr);
      }
      // マーカー・メモ
      g.font = (11 * dpr) + "px sans-serif";
      for (const mk of info.markers || []) { const x = this.edX(mk.pos); if (x < 0 || x > W) continue; g.fillStyle = "#FF4FA3"; g.fillRect(x, 0, dpr, H); g.fillText(mk.name || "", x + 3 * dpr, 12 * dpr); }
      for (const nt of this.mix.notes || []) { const x = this.edX(nt.pos); if (x < 0 || x > W) continue; g.fillStyle = "#F2D24B"; g.fillRect(x, 0, dpr, H); g.fillText("✎ " + nt.text.slice(0, 16), x + 3 * dpr, 26 * dpr); }
    }
    const g = c.getContext("2d");
    g.drawImage(ed.bg, 0, 0);
    if (ed.sel) { const x0 = this.edX(ed.sel[0]), x1 = this.edX(ed.sel[1]); g.fillStyle = "rgba(61,227,211,.18)"; g.fillRect(x0, 0, x1 - x0, H); g.strokeStyle = "#3DE3D3"; g.lineWidth = dpr; g.strokeRect(x0, 0, x1 - x0, H); }
    // 線
    for (const param of ["vol", "pan"]) {
      const pts = this.edLine(param);
      if (!pts.length) continue;
      const act = ed.mode === param;
      g.strokeStyle = param === "vol" ? "#3DE3D3" : "#FF4FA3"; g.globalAlpha = act ? 1 : 0.35; g.lineWidth = (act ? 2 : 1) * dpr;
      g.beginPath();
      g.moveTo(0, this.edY(param, pts[0][1]));
      pts.forEach((q) => g.lineTo(this.edX(q[0]), this.edY(param, q[1])));
      g.lineTo(W, this.edY(param, pts[pts.length - 1][1]));
      g.stroke();
      if (act) { g.fillStyle = g.strokeStyle; pts.forEach((q) => { const x = this.edX(q[0]); if (x < -10 || x > W + 10) return; g.beginPath(); g.arc(x, this.edY(param, q[1]), 5 * dpr, 0, Math.PI * 2); g.fill(); }); }
      g.globalAlpha = 1;
    }
    if (this.loopOn && this.loopSpan) { const r = this.engine.rate || 1, x0 = this.edX(this.loopSpan[0] / r), x1 = this.edX(this.loopSpan[1] / r); g.fillStyle = "#3DE3D3"; g.fillRect(x0, 0, x1 - x0, 3 * dpr); }
    const x = this.edX(this.st.pos / (this.engine.rate || 1));
    g.fillStyle = "#FFFFFF"; g.fillRect(x - dpr / 2, 0, dpr * 1.5, H);
  },
  edNote() {
    const ed = this._ed, r = this.engine.rate || 1;
    const pos = ed.sel ? ed.sel[0] : this.st.pos / r;
    const inp = h("textarea", { rows: "2", class: "notein", placeholder: "例：サビのギター、もう少し下げる？" });
    const box = h("div", { class: "notebox" }, h("div", { class: "small" }, this.timeText(pos) + " にメモ（家ではマーカー「メモ：…」になります）"), inp,
      h("button", { class: "btn hot", onclick: () => {
        const text = (inp.value || "").trim(); if (!text) return;
        this.remember();
        (this.mix.notes = this.mix.notes || []).push({ id: Math.random().toString(16).slice(2, 10), pos: Math.round(pos), track: ed.t.id, text });
        this._ovBg = null; this.persist(); this.edActions(); this.drawEditor(true); this.toast("メモを付けました", 1500);
      } }, "メモを付ける"));
    ed.list.prepend(box);
    setTimeout(() => inp.focus(), 50);
  },
  mixMsg() {
    const src = this.abHome ? this.base : this.mix, r = this.engine.rate || 1;
    const tracks = this.info.tracks.map((t) => {
      const s = Object.assign({}, src.tracks[t.id]);
      const ae = s.autoedit;
      if (ae) {
        s.autoline = {};
        for (const k of Object.keys(ae)) s.autoline[k] = (ae[k] || []).map(([p, v]) => [p * r, k === "vol" ? (v <= -89.5 ? 0 : Math.pow(10, v / 20)) : v]);
      }
      delete s.autoedit;
      s.edits = (s.edits || []).map((e) => [Math.round(e.a * r), Math.round(e.b * r), e.op, e.db || 0]);
      return s;
    });
    return { tracks, master_db: src.master_db, master_fx: src.master_fx || [] };
  },

  // ---- 小さな窓・知らせ
  toast(msg, ms) {
    const t = this.el.toast;
    clearTimeout(this._tt);
    if (!msg) { t.classList.remove("show"); return; }
    t.textContent = msg; t.classList.add("show");
    if (ms) this._tt = setTimeout(() => t.classList.remove("show"), ms);
  },
  dialog(title, lines, onOk) {
    this.closeDialog();
    const body = h("div", { class: "dbody" });
    for (const l of lines) body.append(typeof l === "string" ? h("p", {}, l) : l);
    const btns = h("div", { class: "dbtns" });
    if (onOk) {
      btns.append(h("button", { class: "btn", onclick: () => this.closeDialog() }, "やめる"),
                  h("button", { class: "btn hot", onclick: () => { this.closeDialog(); onOk(); } }, "決める"));
    } else btns.append(h("button", { class: "btn", onclick: () => this.closeDialog() }, "閉じる"));
    this._dlg = h("div", { class: "dlgback", onclick: (e) => { if (e.target === this._dlg) this.closeDialog(); } },
      h("div", { class: "dlg" }, h("div", { class: "dtitle" }, title), body, btns));
    document.body.append(this._dlg);
  },
  closeDialog() { if (this._dlg) { this._dlg.remove(); this._dlg = null; } },
};

// WAV（16bit・ステレオ）を作る
function wavBlob(L, R, n, sr) {
  const buf = new ArrayBuffer(44 + n * 4), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); v.setUint32(4, 36 + n * 4, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, 2, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  w(36, "data"); v.setUint32(40, n * 4, true);
  const q = (x) => Math.max(-32768, Math.min(32767, Math.round(x * 32767)));
  for (let i = 0, o = 44; i < n; i++, o += 4) { v.setInt16(o, q(L[i]), true); v.setInt16(o + 2, q(R[i]), true); }
  return new Blob([buf], { type: "audio/wav" });
}
// 大きなファイル（WAV）を保存する：Android のアプリには小分けにして渡す
async function saveBlob(name, blob, mime) {
  if (RN) {
    RN.postMessage(JSON.stringify({ type: "bin-start", name, mime }));
    const step = 3 * 262144;
    for (let i = 0; i < blob.size; i += step) {
      const b64 = await new Promise((ok, ng) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(",")[1] || ""); fr.onerror = ng; fr.readAsDataURL(blob.slice(i, i + step)); });
      RN.postMessage(JSON.stringify({ type: "bin-part", b64 }));
    }
    RN.postMessage(JSON.stringify({ type: "bin-end" }));
    return;
  }
  const file = new File([blob], name, { type: mime });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; }
  const a = h("a", { href: URL.createObjectURL(file), download: name });
  document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}
// ファイルを保存する（Android のアプリ＝アプリに渡す／iPhone＝共有シート／パソコン＝ダウンロード）
async function saveText(name, text) {
  if (RN) { RN.postMessage(JSON.stringify({ type: "save", name, text })); return; }
  const file = new File([text], name, { type: "application/json" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; }
  const a = h("a", { href: URL.createObjectURL(file), download: name });
  document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}

window.SCMobile = App;
window.addEventListener("DOMContentLoaded", () => App.start());
