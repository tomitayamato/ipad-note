// オフライン対応：アプリ本体をキャッシュ（更新は次回起動時に反映）
const CACHE = 'ipad-note-v8';
const ASSETS = [
  './',
  'index.html',
  'css/style.css',
  'js/app.js',
  'js/db.js',
  'js/editor.js',
  'js/pdf.js',
  'js/reader.js',
  'js/render.js',
  'js/scan.js',
  'js/settings.js',
  'js/shapes.js',
  'js/ui.js',
  'manifest.json',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

// PDFの読み込みに使う pdf.js（バージョン固定）。オフラインでも使えるよう保存しておく
const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/';
const PDFJS_FILES = [PDFJS + 'legacy/build/pdf.min.mjs', PDFJS + 'legacy/build/pdf.worker.min.mjs'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then(async (c) => {
      await c.addAll(ASSETS);
      // pdf.js は取れなくてもインストールは続ける（初めてPDFを読み込む時に保存される）
      await Promise.allSettled(PDFJS_FILES.map((u) => c.add(new Request(u, { mode: 'cors' }))));
    }).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const sameOrigin = new URL(req.url).origin === location.origin;
  const isPdfjs = req.url.startsWith(PDFJS);
  if (!sameOrigin && !isPdfjs) return;
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: true });
      if (cached && isPdfjs) return cached; // バージョン固定なので更新不要
      const network = fetch(req)
        .then((res) => {
          if (res.ok) cache.put(req, res.clone());
          return res;
        })
        .catch(() => null);
      if (cached) {
        e.waitUntil(network);
        return cached;
      }
      const res = await network;
      return res || (req.mode === 'navigate' ? cache.match('index.html') : Response.error());
    }),
  );
});
