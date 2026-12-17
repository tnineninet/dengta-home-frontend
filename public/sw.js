const CACHE_NAME = "dengta-home-v40-security-hardened";
const MAX_RUNTIME_ENTRIES = 80;
const APP_SHELL = [
  "/",
  "/manifest.webmanifest",
  "/app-icon-192.png",
  "/app-icon-512.png",
  "/apple-touch-icon.png",
];
const BYPASS_PREFIXES = [
  "/api/",
  "/supabase/",
  "/attachments/",
  "/updates/",
  "/downloads/",
];
const SKIP_NAV_PREFIXES = ["/room/join", "/room-invite", "/download", "/install", "/receive"];
const OFFLINE_FALLBACK_HTML =
  "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"/><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"/><title>当前离线 · 灯塔</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#fbf7f2;color:#2c2520;font-family:system-ui,-apple-system,sans-serif;padding:24px;text-align:center}.card{max-width:360px;background:#fff;border:1px solid rgba(44,37,32,.1);border-radius:18px;padding:24px;box-shadow:0 8px 24px rgba(44,37,32,.06)}h1{margin:0 0 8px;font-size:18px}p{margin:0 0 16px;font-size:14px;line-height:1.6;color:#6b5e54}.reload{display:inline-flex;align-items:center;justify-content:center;min-height:44px;min-width:120px;border-radius:999px;padding:0 22px;background:#2c2520;color:#fff;font-size:14px;text-decoration:none}</style></head><body><main class=\"card\"><h1>暂时连不上网络</h1><p>当前网络不可用，请检查连接后重试。</p><a class=\"reload\" href=\"\">重新加载</a></main></body></html>";

function buildOfflineHtmlResponse() {
  return new Response(OFFLINE_FALLBACK_HTML, {
    status: 503,
    statusText: "Service Unavailable",
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function buildOfflineAssetResponse() {
  return new Response("", {
    status: 503,
    statusText: "Service Unavailable",
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function isBypassPath(pathname) {
  return BYPASS_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isResponseCacheable(response) {
  if (!response || !response.ok || response.status !== 200 || response.redirected) return false;
  if (response.type !== "basic") return false;
  const cacheControl = String(response.headers.get("cache-control") || "").toLowerCase();
  if (cacheControl.includes("no-store") || cacheControl.includes("private")) {
    return false;
  }
  return true;
}

async function trimCache(cache) {
  const keys = await cache.keys();
  if (keys.length <= MAX_RUNTIME_ENTRIES) return;
  const shellSet = new Set(APP_SHELL.map((p) => new URL(p, self.location.origin).href));
  const removable = keys.filter((req) => !shellSet.has(req.url));
  const excess = keys.length - MAX_RUNTIME_ENTRIES;
  for (let i = 0; i < Math.min(excess, removable.length); i += 1) {
    await cache.delete(removable[i]);
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  if (request.headers.has("authorization") || request.headers.has("range")) return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/v2/cast/") || isBypassPath(url.pathname)) return;

  if (request.mode === "navigate") {
    const isStandaloneHtml = /\.html$/i.test(url.pathname) && url.pathname !== "/index.html";
    const isSkipNavRoute =
      isStandaloneHtml || SKIP_NAV_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
    const skipCache = Boolean(url.search) || isSkipNavRoute;
    let cacheTask = Promise.resolve();
    const navPromise = fetch(request)
      .then((response) => {
        const contentType = String(response.headers.get("content-type") || "").toLowerCase();
        if (!skipCache && isResponseCacheable(response) && contentType.includes("text/html")) {
          const copy = response.clone();
          cacheTask = caches
            .open(CACHE_NAME)
            .then((cache) => cache.put("/", copy))
            .catch(() => {});
        }
        return response;
      })
      .catch(() => {
        if (isSkipNavRoute) {
          return buildOfflineHtmlResponse();
        }
        return caches
          .match("/", { cacheName: CACHE_NAME })
          .catch(() => undefined)
          .then((cached) => cached || buildOfflineHtmlResponse());
      });
    event.respondWith(navPromise);
    event.waitUntil(navPromise.then(() => cacheTask, () => cacheTask));
    return;
  }

  const cacheableTypes = new Set(["style", "script", "font", "image", "manifest"]);
  if (!cacheableTypes.has(request.destination)) return;

  const isHashedAsset = url.pathname.startsWith("/assets/");
  if (isHashedAsset) {
    let cacheTask = Promise.resolve();
    const assetPromise = caches
      .match(request, { cacheName: CACHE_NAME })
      .catch(() => undefined)
      .then(async (cached) => {
        if (cached) return cached;
        try {
          const response = await fetch(request);
          if (isResponseCacheable(response)) {
            const copy = response.clone();
            cacheTask = caches
              .open(CACHE_NAME)
              .then(async (cache) => {
                await cache.put(request, copy);
                await trimCache(cache);
              })
              .catch(() => {});
          }
          return response;
        } catch {
          return buildOfflineAssetResponse();
        }
      });
    event.respondWith(assetPromise);
    event.waitUntil(assetPromise.then(() => cacheTask, () => cacheTask));
    return;
  }

  // Unhashed icons/fonts/manifest: Stale-While-Revalidate so updates propagate without manual cache bumps.
  const matchPromise = caches.match(request, { cacheName: CACHE_NAME }).catch(() => undefined);
  let cacheTask = Promise.resolve();
  const networkFetch = fetch(request)
    .then(async (response) => {
      const cachedHit = await matchPromise;
      if (isResponseCacheable(response)) {
        const toCache = cachedHit ? response : response.clone();
        cacheTask = caches
          .open(CACHE_NAME)
          .then(async (cache) => {
            await cache.put(request, toCache);
            await trimCache(cache);
          })
          .catch(() => {});
      } else if (cachedHit) {
        response?.body?.cancel?.().catch?.(() => {});
      }
      return response;
    })
    .catch(() => null);
  event.waitUntil(networkFetch.then(() => cacheTask, () => cacheTask));
  event.respondWith(
    matchPromise.then((cached) => {
      if (cached) return cached;
      return networkFetch.then((response) => response || buildOfflineAssetResponse());
    }),
  );
});
