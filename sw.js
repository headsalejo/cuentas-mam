/* Service worker: la app carga sin internet. Cache del "cascarón" + actualización en segundo plano. */
var CACHE = 'mam-v10';
var SHELL = ['./', 'index.html', 'core.js', 'app.js', 'manifest.json', 'icon.svg'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(SHELL); }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) {
    return Promise.all(ks.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return; // la API no se cachea
  // Red primero (así llegan las versiones nuevas). Sin red, o si tarda más de 4 s, se usa el caché.
  e.respondWith(new Promise(function (resolve) {
    var done = false;
    function fromCache(fallbackError) {
      caches.match(req, { ignoreSearch: true }).then(function (hit) {
        if (hit && !done) { done = true; resolve(hit); } else if (fallbackError && !done) { done = true; resolve(Response.error()); }
      });
    }
    var t = setTimeout(function () { fromCache(false); }, 4000);
    fetch(req).then(function (res) {
      clearTimeout(t);
      if (res && res.ok) { var copy = res.clone(); caches.open(CACHE).then(function (c) { c.put(req, copy); }); }
      if (!done) { done = true; resolve(res); }
    }).catch(function () { clearTimeout(t); fromCache(true); });
  }));
});
