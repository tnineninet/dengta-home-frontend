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
const SKIP_NAV_PREFIXES = ["/room/join", "/download", "/receive"];

function isBypassPath(pathname) {
  return BYPASS_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isResponseCacheable(response) {
  if (!response || !response.ok) return false;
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
  if (request.headers.has("authorization")) return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/v2/cast/") || isBypassPath(url.pathname)) return;

  if (request.mode === "navigate") {
    const skipCache =
      Boolean(url.search) ||
      SKIP_NAV_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
    event.respondWith(
      fetch(request)
        .then((response) => {
          const contentType = String(response.headers.get("content-type") || "").toLowerCase();
          if (!skipCache && isResponseCacheable(response) && contentType.includes("text/html")) {
            const copy = response.clone();
            event.waitUntil(
              caches
                .open(CACHE_NAME)
                .then((cache) => cache.put("/", copy))
                .catch(() => {}),
            );
          }
          return response;
        })
        .catch(() => caches.match("/")),
    );
    return;
  }

  const cacheableTypes = new Set(["style", "script", "font", "image"]);
  if (!cacheableTypes.has(request.destination)) return;

  const isHashedAsset = url.pathname.startsWith("/assets/");
  if (isHashedAsset) {
    event.respondWith(
      caches.match(request).then(async (cached) => {
        if (cached) return cached;
        const response = await fetch(request);
        if (isResponseCacheable(response)) {
          const copy = response.clone();
          event.waitUntil(
            caches
              .open(CACHE_NAME)
              .then(async (cache) => {
                await cache.put(request, copy);
                await trimCache(cache);
              })
              .catch(() => {}),
          );
        }
        return response;
      }),
    );
    return;
  }

  // Unhashed icons/fonts/manifest: Stale-While-Revalidate so updates propagate without manual cache bumps.
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((response) => {
          if (isResponseCacheable(response)) {
            const copy = response.clone();
            event.waitUntil(
              caches
                .open(CACHE_NAME)
                .then((cache) => cache.put(request, copy))
                .catch(() => {}),
            );
          }
          return response;
        })
        .catch(() => cached);
      return cached || networkFetch;
    }),
  );
});
