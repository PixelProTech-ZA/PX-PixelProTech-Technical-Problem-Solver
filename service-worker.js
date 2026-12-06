// service-worker.js - offline app shell. Run `npm run stamp` after any file change: it rewrites the block
// between the STAMP markers with the shipped file list and a content hash, which is the cache version.

/* STAMP:BEGIN */
const CACHE_VERSION = 'eb7e7698bb14';
const PRECACHE = [
  "index.html",
  "styles.css",
  "app.js",
  "engine.js",
  "caselib.js",
  "report.js",
  "sync.js",
  "store.js",
  "rules.json",
  "kb.json",
  "manifest.webmanifest",
  "icon-192.png",
  "icon-512.png",
  "icon-maskable-512.png"
];
/* STAMP:END */

const CACHE = `ppt-problem-solver-${CACHE_VERSION}`;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(PRECACHE.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('ppt-problem-solver-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never cache API traffic: it carries case data and the access token.
  if (url.pathname.startsWith('/api/')) return;
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() => caches.match('index.html'))
    );
    return;
  }
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req))
  );
});
