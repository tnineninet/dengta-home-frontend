import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createLiveVoiceResilienceController } from "../src/live-voice-resilience.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SW_PATH = path.resolve(__dirname, "..", "public", "sw.js");
const SW_SOURCE = fs.readFileSync(SW_PATH, "utf8");

function makeBasicResponse(body, { status = 200, headers = {}, type = "basic", redirected = false } = {}) {
  const res = new Response(body, { status, headers });
  Object.defineProperty(res, "type", { value: type, configurable: true });
  Object.defineProperty(res, "redirected", { value: redirected, configurable: true });
  const origClone = res.clone.bind(res);
  res.clone = () => {
    const cloned = origClone();
    Object.defineProperty(cloned, "type", { value: type, configurable: true });
    Object.defineProperty(cloned, "redirected", { value: redirected, configurable: true });
    return cloned;
  };
  return res;
}

function createSwHarness({ fetchImpl, preCached = {}, cacheMatchThrows = false } = {}) {
  const listeners = new Map();
  const stores = new Map();
  const defaultStore = new Map();
  for (const [key, val] of Object.entries(preCached)) {
    const absUrl = new URL(key, "https://www.dengtahome.com").href;
    defaultStore.set(absUrl, val);
  }
  stores.set("dengta-home-v40-security-hardened", defaultStore);

  function wrapStore(map) {
    return {
      async addAll() {},
      async put(req, res) {
        const key = typeof req === "string"
          ? new URL(req, "https://www.dengtahome.com").href
          : new URL(req.url, "https://www.dengtahome.com").href;
        map.set(key, res);
      },
      async keys() {
        return Array.from(map.keys()).map((url) => ({ url }));
      },
      async delete(req) {
        const key = typeof req === "string" ? req : req.url;
        return map.delete(key);
      },
      async match(req) {
        const key = typeof req === "string"
          ? new URL(req, "https://www.dengtahome.com").href
          : new URL(req.url, "https://www.dengtahome.com").href;
        return map.get(key);
      },
    };
  }

  const cachesMock = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      return wrapStore(stores.get(name));
    },
    async keys() {
      return Array.from(stores.keys());
    },
    async delete(name) {
      return stores.delete(name);
    },
    async match(req, opts) {
      if (cacheMatchThrows) throw new Error("CacheStorage unavailable");
      const key = typeof req === "string"
        ? new URL(req, "https://www.dengtahome.com").href
        : new URL(req.url, "https://www.dengtahome.com").href;
      if (opts?.cacheName) {
        const target = stores.get(opts.cacheName);
        return target ? target.get(key) : undefined;
      }
      for (const map of stores.values()) {
        if (map.has(key)) return map.get(key);
      }
      return undefined;
    },
  };

  const selfMock = {
    location: new URL("https://www.dengtahome.com/sw.js"),
    skipWaiting: () => Promise.resolve(),
    clients: { claim: () => Promise.resolve() },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };

  const sandbox = {
    self: selfMock,
    caches: cachesMock,
    fetch: fetchImpl || (() => Promise.reject(new TypeError("offline"))),
    URL,
    Response,
    Headers,
    Set,
    Promise,
    String,
    Boolean,
    Math,
  };
  vm.runInNewContext(SW_SOURCE, sandbox, { filename: "public/sw.js" });

  async function dispatchFetch({
    url,
    method = "GET",
    mode = "cors",
    destination = "",
    headers = {},
  }) {
    const reqHeaders = new Headers(headers);
    const request = {
      url: new URL(url, "https://www.dengtahome.com").href,
      method,
      mode,
      destination,
      headers: reqHeaders,
    };
    let responded = false;
    let respondPromise = null;
    const waitUntilPromises = [];
    let dispatchFinished = false;
    let asyncWaitUntilViolation = false;

    const event = {
      request,
      respondWith(p) {
        responded = true;
        respondPromise = Promise.resolve(p);
      },
      waitUntil(p) {
        if (dispatchFinished) {
          asyncWaitUntilViolation = true;
        }
        waitUntilPromises.push(Promise.resolve(p));
      },
    };

    const handler = listeners.get("fetch");
    assert.equal(typeof handler, "function", "fetch listener must be registered");
    handler(event);
    dispatchFinished = true;

    const response = responded ? await respondPromise : null;
    await Promise.all(waitUntilPromises);
    assert.equal(
      asyncWaitUntilViolation,
      false,
      "event.waitUntil must be invoked synchronously during fetch dispatch (Safari/WebKit spec compliance)",
    );
    return { responded, response };
  }

  return { dispatchFetch, defaultStore, stores };
}

test("M5 SW: offline navigate without cached '/' returns clean 503 Chinese HTML instead of undefined", async () => {
  const { dispatchFetch } = createSwHarness({
    fetchImpl: () => Promise.reject(new TypeError("Failed to fetch")),
    preCached: {},
  });

  const { responded, response } = await dispatchFetch({
    url: "/",
    mode: "navigate",
    destination: "document",
  });
  assert.equal(responded, true);
  assert.ok(response instanceof Response, "must resolve to a Response, never undefined");
  assert.equal(response.status, 503);
  assert.match(response.headers.get("content-type") || "", /text\/html/i);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const html = await response.text();
  assert.match(html, /暂时连不上网络/);
  assert.doesNotMatch(html, /onclick=/i, "offline fallback must not use inline event handlers");
});

test("M5 SW: offline navigate falls back to cached '/' for SPA routes, but returns 503 offline HTML for /download & /receive", async () => {
  const cachedShell = makeBasicResponse("<html><body>DengTa App Shell</body></html>", {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  const { dispatchFetch } = createSwHarness({
    fetchImpl: () => Promise.reject(new TypeError("Failed to fetch")),
    preCached: { "/": cachedShell },
  });

  const spaRes = await dispatchFetch({ url: "/chat", mode: "navigate", destination: "document" });
  assert.equal(spaRes.response.status, 200);
  assert.match(await spaRes.response.text(), /DengTa App Shell/);

  const downloadRes = await dispatchFetch({ url: "/download", mode: "navigate", destination: "document" });
  assert.equal(downloadRes.response.status, 503);
  assert.match(await downloadRes.response.text(), /暂时连不上网络/);

  const installRes = await dispatchFetch({ url: "/install", mode: "navigate", destination: "document" });
  assert.equal(installRes.response.status, 503);

  const inviteRes = await dispatchFetch({ url: "/room-invite.html", mode: "navigate", destination: "document" });
  assert.equal(inviteRes.response.status, 503);
});

test("M5 SW: online navigate to /install, /room-invite.html, or redirected HTML never poisons '/' app shell cache", async () => {
  const originalShell = makeBasicResponse("<html><body>ORIGINAL_APP_SHELL</body></html>", {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  const sw = createSwHarness({
    fetchImpl: async (req) => {
      if (req.url.endsWith("/redirected")) {
        return makeBasicResponse("<html><body>REDIRECTED_HTML</body></html>", {
          headers: { "Content-Type": "text/html; charset=utf-8" },
          redirected: true,
        });
      }
      return makeBasicResponse("<html><body>STANDALONE_PAGE</body></html>", {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    },
    preCached: { "/": originalShell },
  });

  for (const pathname of ["/install", "/room-invite.html", "/other-standalone.html", "/redirected"]) {
    const res = await sw.dispatchFetch({ url: pathname, mode: "navigate", destination: "document" });
    assert.equal(res.response.status, 200);
  }
  const cachedRoot = sw.defaultStore.get("https://www.dengtahome.com/");
  assert.match(await cachedRoot.text(), /ORIGINAL_APP_SHELL/, "standalone/redirected HTML must never overwrite '/'");
});

test("M5 SW: precached /manifest.webmanifest is served offline and revalidated via SWR (destination='manifest')", async () => {
  const cachedManifest = makeBasicResponse('{"name":"灯塔-old"}', {
    headers: { "Content-Type": "application/manifest+json" },
  });
  const sw = createSwHarness({
    fetchImpl: async () =>
      makeBasicResponse('{"name":"灯塔-fresh"}', {
        headers: { "Content-Type": "application/manifest+json" },
      }),
    preCached: { "/manifest.webmanifest": cachedManifest },
  });

  const hit = await sw.dispatchFetch({ url: "/manifest.webmanifest", destination: "manifest" });
  assert.equal(hit.responded, true, "manifest destination must be handled by SW SWR");
  assert.equal(await hit.response.text(), '{"name":"灯塔-old"}');
  const updated = sw.defaultStore.get("https://www.dengtahome.com/manifest.webmanifest");
  assert.equal(await updated.text(), '{"name":"灯塔-fresh"}', "SWR must revalidate manifest in cache");
});

test("M5 SW: offline navigate survives corrupted/throwing CacheStorage gracefully", async () => {
  const { dispatchFetch } = createSwHarness({
    fetchImpl: () => Promise.reject(new TypeError("offline")),
    cacheMatchThrows: true,
  });
  const { response } = await dispatchFetch({ url: "/", mode: "navigate", destination: "document" });
  assert.ok(response instanceof Response);
  assert.equal(response.status, 503);
});

test("M5 SW: unhashed SWR returns 503 Response (never undefined) offline, trims runtime cache to 80, and skips 206 Partial Content", async () => {
  const { dispatchFetch, defaultStore } = createSwHarness({
    fetchImpl: () => Promise.reject(new TypeError("offline")),
    preCached: {},
  });

  // Uncached unhashed image while offline -> 503 Response (not undefined)
  const offlineImg = await dispatchFetch({ url: "/icons/avatar.png", destination: "image" });
  assert.equal(offlineImg.responded, true);
  assert.ok(offlineImg.response instanceof Response);
  assert.equal(offlineImg.response.status, 503);

  // Uncached hashed /assets/ chunk while offline -> 503 Response (not unhandled rejection)
  const offlineAsset = await dispatchFetch({ url: "/assets/index-abc123.js", destination: "script" });
  assert.equal(offlineAsset.responded, true);
  assert.ok(offlineAsset.response instanceof Response);
  assert.equal(offlineAsset.response.status, 503);

  // Now verify SWR trims cache to MAX_RUNTIME_ENTRIES (80) & skips 206
  const preCached = {};
  for (let i = 0; i < 82; i += 1) {
    preCached[`/static/img-${i}.png`] = makeBasicResponse(`old-${i}`, {
      headers: { "Content-Type": "image/png" },
    });
  }
  const swr = createSwHarness({
    fetchImpl: async (req) => {
      if (req.url.includes("partial")) {
        return makeBasicResponse("part", { status: 206, headers: { "Content-Type": "image/png" } });
      }
      return makeBasicResponse("fresh-png", { status: 200, headers: { "Content-Type": "image/png" } });
    },
    preCached,
  });

  const fresh = await swr.dispatchFetch({ url: "/static/new-banner.png", destination: "image" });
  assert.equal(fresh.response.status, 200);
  assert.ok(swr.defaultStore.size <= 80, `SWR must trim cache to <=80 entries, got ${swr.defaultStore.size}`);
  assert.ok(swr.defaultStore.has("https://www.dengtahome.com/static/new-banner.png"));

  const partial = await swr.dispatchFetch({ url: "/static/partial.png", destination: "image" });
  assert.equal(partial.response.status, 206);
  assert.equal(swr.defaultStore.has("https://www.dengtahome.com/static/partial.png"), false, "206 responses must not be cached");

  // Bypass rules still enforced: /api/, /supabase/, Authorization, Range
  const apiRes = await swr.dispatchFetch({ url: "/api/v2/bootstrap", destination: "" });
  assert.equal(apiRes.responded, false);
  const authRes = await swr.dispatchFetch({
    url: "/assets/chunk.js",
    destination: "script",
    headers: { Authorization: "Bearer secret" },
  });
  assert.equal(authRes.responded, false);
  const rangeRes = await swr.dispatchFetch({
    url: "/assets/font.woff2",
    destination: "font",
    headers: { Range: "bytes=0-100" },
  });
  assert.equal(rangeRes.responded, false);
  assert.equal(defaultStore.size, 0);
});

test("M5 LiveVoiceResilience: paired bfcache visibilitychange -> pageshow retries Wake Lock if first attempt failed on older WebKit", async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const doc = {
    visibilityState: "visible",
    addEventListener(type, fn) { docListeners.set(type, fn); },
    removeEventListener(type) { docListeners.delete(type); },
  };
  const win = {
    addEventListener(type, fn) { winListeners.set(type, fn); },
    removeEventListener(type) { winListeners.delete(type); },
  };

  let requestCount = 0;
  let resumeCalls = 0;
  const wakeLockApi = {
    async request() {
      requestCount += 1;
      // 1st call on start() succeeds; 2nd call during visibilitychange fails (older WebKit); 3rd call during pageshow succeeds
      if (requestCount === 2) {
        throw new Error("NotAllowedError: document not fully active yet");
      }
      return {
        released: false,
        release() { this.released = true; },
        addEventListener() {},
      };
    },
  };

  const controller = createLiveVoiceResilienceController({
    doc,
    win,
    wakeLockApi,
    onVisibilityResume: () => { resumeCalls += 1; },
  });

  controller.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(requestCount, 1);
  assert.equal(controller.hasWakeLock, true);

  // Page enters bfcache
  winListeners.get("pagehide")();
  assert.equal(controller.hasWakeLock, false, "pagehide must release active Wake Lock");
  // Browser restores from bfcache: fires visibilitychange("visible") first (Wake Lock rejects), then pageshow(persisted: true)
  doc.visibilityState = "visible";
  docListeners.get("visibilitychange")();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(resumeCalls, 1, "first event triggers resume callback");
  assert.equal(requestCount, 2, "first event attempted wake lock");
  assert.equal(controller.hasWakeLock, false, "failed visibilitychange Wake Lock leaves sentinel unheld");

  winListeners.get("pageshow")({ persisted: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(resumeCalls, 1, "paired pageshow must stay deduplicated for onVisibilityResume");
  assert.equal(requestCount, 3, "paired pageshow retries Wake Lock after first attempt failed");
  assert.equal(controller.hasWakeLock, true, "retried Wake Lock on pageshow must actually be held");

  controller.stop();
  assert.equal(controller.hasWakeLock, false);
});
