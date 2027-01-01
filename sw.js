const CACHE_PREFIX = 'oloom-payeh-';
const CACHE_NAME = 'oloom-payeh-top10-v48';
const MODEL_CACHE_NAME = 'oloom-payeh-tinyasr-models-v1';
const NAV_TIMEOUT_MS = 3000;
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './Vazirmatn.woff2',
  './tinyasr-worker.js',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-192.png',
  './icon-maskable-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(CORE_ASSETS);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter(k => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME && k !== MODEL_CACHE_NAME)
        .map(k => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

async function fetchWithTimeout(req, timeoutMs) {
  const controller = new AbortController();
  const timerId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(req, { signal: controller.signal });
  } finally {
    clearTimeout(timerId);
  }
}

async function handleNavigation(event) {
  const req = event.request;
  try {
    const res = await fetchWithTimeout(req, NAV_TIMEOUT_MS);
    if (res && res.ok) {
      const copy = res.clone();
      event.waitUntil((async () => {
        const cache = await caches.open(CACHE_NAME);
        await cache.put('./index.html', copy);
      })());
      return res;
    }
    const cache = await caches.open(CACHE_NAME);
    const cached = (await cache.match('./index.html')) || (await cache.match('./'));
    return cached || res;
  } catch (err) {
    const cache = await caches.open(CACHE_NAME);
    const cached =
      (await cache.match('./index.html')) ||
      (await cache.match('./')) ||
      (await caches.match('./index.html')) ||
      (await caches.match('./'));
    if (cached) return cached;
    throw err;
  }
}

async function handleSameOriginAsset(event) {
  const req = event.request;
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);

  const networkUpdate = (async () => {
    try {
      const res = await fetch(req);
      if (res && res.ok) {
        await cache.put(req, res.clone());
      }
      return res;
    } catch (err) {
      return null;
    }
  })();

  if (cached) {
    event.waitUntil(networkUpdate);
    return cached;
  }

  const netRes = await networkUpdate;
  if (netRes) return netRes;
  return Response.error();
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Never intercept GitHub API / cloud sync traffic
  if (url.hostname === 'api.github.com' || url.hostname === 'gist.githubusercontent.com') return;

  if (req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html')) {
    event.respondWith(handleNavigation(event));
    return;
  }

  if (url.origin === self.location.origin) {
    event.respondWith(handleSameOriginAsset(event));
  }
});
