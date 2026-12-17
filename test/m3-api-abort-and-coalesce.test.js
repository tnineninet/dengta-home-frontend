import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import TestRenderer from "react-test-renderer";
import { createServer } from "vite";
import { apiFetch, apiRequest } from "../src/api.js";
import { createScopedRequestController } from "../src/scoped-request.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const vite = await createServer({
  root: fileURLToPath(new URL("..", import.meta.url)),
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  logLevel: "silent",
});
after(() => vite.close());
const { default: RainbowAgentMark } = await vite.ssrLoadModule("/src/RainbowAgentMark.jsx");

test("apiFetch aborts immediately during 503 retry backoff without waiting 1500ms or retrying", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ code: "temporarily_unavailable" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  };
  const session = {
    getSnapshot: () => ({ user: { id: "u-a" }, activeCompanionId: "c-1" }),
    getRequestContext: async () => ({ accessToken: "tok-a", companionId: "c-1" }),
    invalidateSession: () => {},
  };
  const controller = new AbortController();
  const startedAt = Date.now();
  try {
    const reqPromise = apiFetch("/api/v2/settings", {
      authSession: session,
      retry: true,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 25);
    await assert.rejects(reqPromise, (err) => err?.name === "AbortError");
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 500, `expected immediate abort during backoff (<500ms), took ${elapsed}ms`);
    assert.equal(fetchCalls, 1, "must not issue a second fetch after abort during backoff");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("apiRequest WeakMap metadata works on frozen Response, deduplicates 401, blocks cross-account & post-signout 401, and aborts mid-auth account switch", async () => {
  const originalFetch = globalThis.fetch;
  let activeUserId = "user-A";
  let invalidations = [];
  let resolveFetch;

  const session = {
    getSnapshot: () => ({ user: activeUserId ? { id: activeUserId } : null, activeCompanionId: "c-1" }),
    getRequestContext: async () => ({ accessToken: `tok-${activeUserId}`, companionId: "c-1" }),
    invalidateSession: (msg) => {
      invalidations.push({ activeUserId, msg });
    },
  };

  function makeFrozen401(code, message) {
    const res = new Response(JSON.stringify({ code, message }), {
      status: 401,
      headers: { "content-type": "application/json", "X-DengTa-Trace-Id": "dt-frozen-abcdef01" },
    });
    return Object.freeze(res);
  }

  try {
    // 1. Frozen Response same-account 401 -> invalidateSession called ONCE + trace_id & duration_ms preserved
    globalThis.fetch = async () => makeFrozen401("token_expired", "expired-A");
    await assert.rejects(
      apiRequest("/api/v2/sessions", { authSession: session, retry: false }),
      (err) =>
        err?.status === 401 &&
        err?.code === "token_expired" &&
        err?.trace_id === "dt-frozen-abcdef01" &&
        Number.isFinite(err?.duration_ms),
    );
    assert.equal(invalidations.length, 1, "frozen same-account 401 must call invalidateSession exactly once");
    assert.equal(invalidations[0].activeUserId, "user-A");

    // 2. Frozen Response cross-account stale 401 (A -> B) -> NEVER logs out B!
    invalidations = [];
    globalThis.fetch = () => new Promise((resolve) => { resolveFetch = resolve; });
    const pendingSwitch = apiRequest("/api/v2/sessions", { authSession: session, retry: false });
    await new Promise((r) => setTimeout(r, 10));
    activeUserId = "user-B";
    resolveFetch(makeFrozen401("token_expired", "stale-A"));
    await assert.rejects(pendingSwitch, (err) => err?.status === 401);
    assert.equal(invalidations.length, 0, "frozen stale 401 from user-A must never invalidate user-B");

    // 3. Stale 401 after explicit sign-out (B -> anonymous "") -> NEVER clobbers clean anonymous state!
    invalidations = [];
    globalThis.fetch = () => new Promise((resolve) => { resolveFetch = resolve; });
    const pendingSignOut = apiRequest("/api/v2/sessions", { authSession: session, retry: false });
    await new Promise((r) => setTimeout(r, 10));
    activeUserId = "";
    resolveFetch(makeFrozen401("token_expired", "stale-after-signout"));
    await assert.rejects(pendingSignOut, (err) => err?.status === 401);
    assert.equal(invalidations.length, 0, "stale 401 after sign-out must not overwrite anonymous state with expired error");

    // 4. Account switch during getRequestContext() rejects BEFORE issuing fetch
    activeUserId = "user-A";
    let fetchCalls = 0;
    globalThis.fetch = async () => { fetchCalls += 1; return new Response("{}"); };
    let resolveAuth;
    const racingSession = {
      getSnapshot: () => ({ user: { id: activeUserId }, activeCompanionId: "c-1" }),
      getRequestContext: () => new Promise((r) => { resolveAuth = r; }),
      invalidateSession: () => {},
    };
    const racePromise = apiFetch("/api/v2/sessions", { authSession: racingSession, retry: false });
    activeUserId = "user-B";
    resolveAuth({ accessToken: "tok-A", companionId: "c-1" });
    await assert.rejects(racePromise, (err) => err?.name === "AbortError" && err?.code === "account_scope_changed");
    assert.equal(fetchCalls, 0, "must not dispatch fetch after account changed during getRequestContext");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("scoped-request coalesce handles ttlMs:0 no-cache, abortSlot eviction, falsy values, and scope isolation", async () => {
  const ctrl = createScopedRequestController({ initialScope: "u1:c1" });

  // 1. Default ttlMs: 0 deduplicates concurrent calls WITHOUT caching permanently afterwards
  let dedupCalls = 0;
  let releaseDedup;
  const dedupGate = new Promise((r) => { releaseDedup = r; });
  const batch = Array.from({ length: 4 }, () =>
    ctrl.coalesce("ephemeral:key", async () => {
      dedupCalls += 1;
      await dedupGate;
      return { fresh: dedupCalls };
    }),
  );
  releaseDedup();
  const batchRes = await Promise.all(batch);
  assert.equal(dedupCalls, 1);
  assert.equal(batchRes[0].coalesced, false);
  assert.equal(batchRes.slice(1).every((r) => r.coalesced === true), true);
  assert.equal(ctrl.getCache("ephemeral:key"), undefined, "ttlMs: 0 must not cache forever");
  const nextRes = await ctrl.coalesce("ephemeral:key", async () => {
    dedupCalls += 1;
    return { fresh: dedupCalls };
  });
  assert.equal(dedupCalls, 2);
  assert.equal(nextRes.value.fresh, 2);

  // 2. Explicit ttlMs > 0 caches (including falsy values: null, 0, false, "")
  for (const [k, val] of [["f-null", null], ["f-zero", 0], ["f-false", false], ["f-empty", ""]]) {
    let calls = 0;
    const r1 = await ctrl.coalesce(k, async () => { calls += 1; return val; }, { ttlMs: 10_000, now: 0 });
    const r2 = await ctrl.coalesce(k, async () => { calls += 1; return "unexpected"; }, { ttlMs: 10_000, now: 5_000 });
    assert.equal(calls, 1);
    assert.strictEqual(r1.value, val);
    assert.equal(r2.fromCache, true);
    assert.strictEqual(r2.value, val);
  }

  // 3. abortSlot(slotKey) synchronously evicts in-flight coalesced entry so immediate re-call runs fresh task
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });
  const firstFlight = ctrl.coalesce("slot:item", async () => {
    await firstGate;
    return "aborted-first";
  }, { slotKey: "my-slot" });
  ctrl.abortSlot("my-slot");
  // Same tick (before firstFlight unwinds) start a fresh call on same cacheKey & slotKey
  const freshFlight = ctrl.coalesce("slot:item", async () => "fresh-second", { slotKey: "my-slot" });
  releaseFirst();
  const [rFirst, rFresh] = await Promise.all([firstFlight, freshFlight]);
  assert.equal(rFirst.stale, true);
  assert.equal(rFresh.ok, true);
  assert.equal(rFresh.value, "fresh-second");
  assert.equal(rFresh.coalesced, false);

  // 4. Scope switch while coalesced callers wait marks ALL waiters stale
  let releaseSlow;
  const slowGate = new Promise((r) => { releaseSlow = r; });
  const w1 = ctrl.coalesce("slow:key", async () => { await slowGate; return "late"; }, { ttlMs: 30_000 });
  const w2 = ctrl.coalesce("slow:key", async () => { await slowGate; return "late"; }, { ttlMs: 30_000 });
  ctrl.setScope("u2:c2");
  releaseSlow();
  const [rw1, rw2] = await Promise.all([w1, w2]);
  assert.equal(rw1.stale, true);
  assert.equal(rw2.stale, true);
  assert.equal(ctrl.getCache("slow:key"), undefined);
});

test("RainbowAgentMark stays on lightweight static PNG when Lite Smooth Mode is active", async () => {
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      matchMedia: (q) => ({ matches: q.includes("hover: hover") }),
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      documentElement: { dataset: { dengtaPerfMode: "lite", dengtaReducedMotion: "false" } },
    },
  });
  let tree;
  try {
    await act(async () => {
      tree = TestRenderer.create(React.createElement(RainbowAgentMark));
    });
    const span = tree.root.findByProps({ className: "rainbow-agent-mark" });
    await act(async () => {
      span.props.onPointerEnter({ pointerType: "mouse" });
    });
    const img = tree.root.findByType("img");
    assert.equal(img.props.src, "/assets/rainbow-agent-mark-static.png");

    // Switching to full mode allows hover animation
    globalThis.document.documentElement.dataset.dengtaPerfMode = "full";
    await act(async () => {
      span.props.onPointerEnter({ pointerType: "mouse" });
    });
    assert.equal(tree.root.findByType("img").props.src, "/assets/rainbow-agent-mark.webp");

    // Pointer cancel resets to static
    await act(async () => {
      span.props.onPointerCancel();
    });
    assert.equal(tree.root.findByType("img").props.src, "/assets/rainbow-agent-mark-static.png");
    await act(async () => tree.unmount());
  } finally {
    if (prevWin) Object.defineProperty(globalThis, "window", prevWin);
    else delete globalThis.window;
    if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc);
    else delete globalThis.document;
  }
});
