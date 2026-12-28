// Service Worker v2: Network-first for app files so updates from GitHub Pages arrive immediately,
// falling back to cache when offline so Quick Needs always work!

const CACHE_NAME = 'carebridge-v2';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './audio-engine.js',
  './gemini-client.js',
  './languages.js',
  './quick-needs.js',
  './pcm-worklet.js',
  './manifest.webmanifest',
  './icons/icon-192.svg',
  './icons/icon-512.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting())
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
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET') {
    return;
  }
  // Network-first so every GitHub Pages fix lands immediately on refresh
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
