const CACHE_PREFIX = 'oloom-payeh-';
const CACHE_NAME = 'oloom-payeh-top10-v57';
const MODEL_CACHE_NAME = 'oloom-payeh-tinyasr-models-v1';
const NAV_TIMEOUT_MS = 4000;
const ASSET_TIMEOUT_MS = 5000;
const OPTIONAL_ASSETS = [
  './manifest.webmanifest',
  './Vazirmatn.woff2',
  './tinyasr-worker.js',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-192.png',
  './icon-maskable-512.png'
];

async function fetchWithTimeout(req, timeoutMs) {
  const controller = new AbortController();
  const timerId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(req, { signal: controller.signal });
  } finally {
    clearTimeout(timerId);
  }
}

function isSameOriginUrl(urlStr) {
  try {
    return new URL(urlStr, self.location.origin).origin === self.location.origin;
  } catch (e) {
    return false;
  }
}

async function isValidAppHtmlResponse(res) {
  try {
    if (!res || !res.ok || res.status !== 200) return false;
    if (res.type !== 'basic') return false;
    if (res.url && !isSameOriginUrl(res.url)) return false;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct && !ct.includes('text/html')) return false;
    const text = await res.clone().text();
    return text.includes('oloom_payeh_top10_v4') && text.includes('const DAYS74 =');
  } catch (e) {
    return false;
  }
}

function isValidSameOriginAssetResponse(reqUrl, res) {
  if (!res || !res.ok || res.status !== 200) return false;
  if (res.type !== 'basic') return false;
  if (res.url && !isSameOriginUrl(res.url)) return false;
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const reqPath = new URL(reqUrl, self.location.origin).pathname.toLowerCase();
  // Reject ISP block/captive-portal HTML pages pretending to be JS, fonts, icons, or manifest
  if (!reqPath.endsWith('.html') && !reqPath.endsWith('/') && ct.includes('text/html')) {
    return false;
  }
  return true;
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);

    // 1. Critical shell (index.html) MUST be cached cleanly for 100% offline launch
    const htmlRes = await fetchWithTimeout('./index.html', ASSET_TIMEOUT_MS);
    if (!(await isValidAppHtmlResponse(htmlRes))) {
      throw new Error('Invalid index.html response during SW install');
    }
    await cache.put('./index.html', htmlRes.clone());
    await cache.put('./', htmlRes.clone());

    // 2. Optional assets (font, icons, manifest, ASR worker) cached resiliently:
    // a missing or slow optional file can NEVER break offline PWA installation
    await Promise.allSettled(OPTIONAL_ASSETS.map(async assetUrl => {
      try {
        const res = await fetchWithTimeout(assetUrl, ASSET_TIMEOUT_MS);
        if (isValidSameOriginAssetResponse(assetUrl, res)) {
          await cache.put(assetUrl, res.clone());
        }
      } catch (e) {}
    }));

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

async function handleNavigation(event) {
  const req = event.request;
  const cache = await caches.open(CACHE_NAME);
  const cached = (await cache.match('./index.html')) || (await cache.match('./'));

  const bgUpdate = (async () => {
    try {
      const res = await fetchWithTimeout(req, NAV_TIMEOUT_MS);
      if (await isValidAppHtmlResponse(res)) {
        await cache.put('./index.html', res.clone());
        await cache.put('./', res.clone());
        return res;
      }
      return null;
    } catch (err) {
      return null;
    }
  })();

  // Cache-first for instant 0ms launch even when international internet is cut/blackholed
  if (cached) {
    event.waitUntil(bgUpdate);
    return cached;
  }

  const fresh = await bgUpdate;
  if (fresh) return fresh;
  return fetch(req);
}

async function handleSameOriginAsset(event) {
  const req = event.request;
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);

  const networkUpdate = (async () => {
    try {
      const res = await fetchWithTimeout(req, ASSET_TIMEOUT_MS);
      if (isValidSameOriginAssetResponse(req.url, res)) {
        await cache.put(req, res.clone());
        return res;
      }
      return null;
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
  // Never intercept external APIs / cloud sync / model CDN traffic
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html')) {
    event.respondWith(handleNavigation(event));
    return;
  }

  event.respondWith(handleSameOriginAsset(event));
});
