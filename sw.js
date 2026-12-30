/* Navi – hält die App-Dateien vor, damit sie auch bei schlechtem Netz startet.
   Karten, Suche und Verkehrsdaten kommen immer frisch aus dem Netz. */
const CACHE = 'navi-v3';
const SHELL = [
  './', 'index.html', 'style.css', 'fw-profile.js', 'map-style.js', 'nav-core.js', 'app.js',
  'fonts/barlow-sc-600.woff2', 'fonts/barlow-sc-700.woff2',
  'vendor/maplibre-gl.js', 'vendor/maplibre-gl.css',
  'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Eigene Dateien: zuerst Netz (damit Updates sofort ankommen), sonst aus dem Vorrat.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || caches.match('index.html')))
  );
});
