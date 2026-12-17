// 인터넷이 되면 최신 파일을, 안 되면 저장해 둔 파일을 사용
const CACHE = 'tennis-editor';
const FILES = ['./', 'index.html', 'mp4.js', 'detect.js', 'motion.js', 'rally-model.js', 'serve.js', 'court.js', 'app.js','manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES))));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.registration.scope)) return;
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) {
      const copy = res.clone();
      e.waitUntil(caches.open(CACHE).then((c) => c.put(e.request, copy)));
    }
    return res;
  }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
