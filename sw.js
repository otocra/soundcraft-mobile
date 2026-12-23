/* 一度開けば電波がなくても使えるように、アプリのファイルを端末に残す（曲は IndexedDB に別に残す） */
const CACHE = "scmobile-1.3-4";
const FILES = ["./", "index.html", "style.css", "fxcore.js", "mixcore.js", "app.js", "manifest.webmanifest",
               "icon-180.png", "icon-192.png", "icon-512.png"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// 新しい版があればそれを使い、電波がなければ残しておいたものを使う
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  e.respondWith(fetch(e.request).then((r) => {
    if (r && r.ok && new URL(e.request.url).origin === location.origin) {
      const cp = r.clone();
      caches.open(CACHE).then((c) => c.put(e.request, cp));
    }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match("index.html"))));
});
