// Offline support: keeps a copy of the app on your computer so it opens without internet.
const CACHE = 'lecture-editor-v12';
const ASSETS = [
  './', 'index.html', 'style.css', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png',
  'js/app.js', 'js/render.js', 'js/export.js', 'js/captions.js', 'js/timeline.js', 'js/audio.js', 'js/audioui.js', 'js/clips.js', 'js/player.js', 'js/zip.js', 'js/pack.js', 'js/cards.js', 'js/images.js', 'js/overlays.js', 'js/marks.js', 'js/trans.js', 'js/stretch.js', 'js/groups.js', 'js/guide.js', 'js/mkv.js',
  'lib/mp4box.all.min.js', 'lib/mp4-muxer.mjs', 'lib/rnnoise-sync.js',
];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// Serve from the saved copy first (fast, works offline), and refresh it quietly in the background.
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.open(CACHE).then(async cache => {
    const hit = await cache.match(req, { ignoreSearch: true });
    const net = fetch(req).then(r => { if (r && r.ok) cache.put(req, r.clone()); return r; }).catch(() => null);
    return hit || (await net) || new Response('Offline', { status: 503 });
  }));
});
