const CACHE_NAME = 'z-term-shell-v19';

const APP_SHELL_URLS = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/terminal-output.js',
  '/session-indicators.js',
  '/session-groups.js',
  '/i18n.js',
  '/themes.js',
  '/extra-keys.js',
  '/shortcuts.js',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-180.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-512-maskable.png',
  '/vendor/xterm/xterm.css',
  '/vendor/xterm/xterm.mjs',
  '/vendor/xterm/addon-fit.mjs',
  '/vendor/xterm/addon-search.mjs',
  '/vendor/xterm/addon-web-links.mjs',
  '/vendor/xterm/addon-unicode11.mjs',
  '/vendor/xterm/addon-webgl.mjs',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL_URLS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/')) return;

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
        }
        return response;
      })
      .catch(() => caches.match(request))
  );
});
