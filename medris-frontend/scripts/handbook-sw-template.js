/* global self, caches, fetch, setTimeout, URL, location */
/* Offline reading for the handbook. Caches only the encrypted page files and the reader page; nothing readable is stored. */
var V = "hb-/*BUILD*/";
self.addEventListener("install", function (e) {
  self.skipWaiting();
  e.waitUntil(caches.open(V).then(function (c) { return Promise.all(["/handbook/", "/handbook/index.html", "/handbook/og.jpg"].map(function (u) { return c.add(u).catch(function () {}); })); }));
});
self.addEventListener("activate", function (e) {
  e.waitUntil(caches.keys().then(function (ks) { return Promise.all(ks.filter(function (k) { return k.indexOf("hb-") === 0 && k !== V; }).map(function (k) { return caches.delete(k); })); }).then(function () { return self.clients.claim(); }));
});
function netFirst(req) {
  return caches.open(V).then(function (c) {
    var net = fetch(req).then(function (r) { if (r && r.ok) c.put(req, r.clone()); return r; });
    var timer = new Promise(function (res) { setTimeout(function () { res(null); }, 4000); });
    return Promise.race([net, timer]).then(function (r) {
      if (r) return r;
      return c.match(req, { ignoreSearch: true }).then(function (m) { return m || net; });
    }).catch(function () {
      return c.match(req, { ignoreSearch: true }).then(function (m) { return m || c.match("/handbook/") || c.match("/handbook/index.html"); });
    });
  });
}
function cacheFirst(req) {
  return caches.open(V).then(function (c) {
    return c.match(req).then(function (m) {
      if (m) return m;
      return fetch(req).then(function (r) { if (r && r.ok) c.put(req, r.clone()); return r; });
    });
  });
}
self.addEventListener("fetch", function (e) {
  var r = e.request; if (r.method !== "GET") return;
  var u = new URL(r.url);
  if (u.origin !== location.origin || u.pathname.indexOf("/handbook/") !== 0 || u.pathname === "/handbook/sw.js") return;
  e.respondWith(r.mode === "navigate" ? netFirst(r) : cacheFirst(r));
});
