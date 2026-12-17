// Unified account + companion scope-aware request & bounded cache controller.
// Switching account/companion (or unmounting) aborts all prior in-flight
// AbortControllers and drops late cross-scope resolutions or stale 401 errors.

const DEFAULT_MAX_SCOPES = 6;
const DEFAULT_MAX_ENTRIES_PER_SCOPE = 64;

function normalizeScopeKey(scopeKey) {
  const cleaned = String(scopeKey || "").trim();
  return cleaned || "guest:default";
}

function createScopeAbortError() {
  // Keep name === "AbortError" so operation-diagnostics ignores benign aborts.
  const error = new Error("Scope changed while request was in flight.");
  error.name = "AbortError";
  error.code = "scope_stale";
  error.stale = true;
  return error;
}

export function createScopedRequestController({
  initialScope = "guest:default",
  maxScopes = DEFAULT_MAX_SCOPES,
  maxEntriesPerScope = DEFAULT_MAX_ENTRIES_PER_SCOPE,
} = {}) {
  let currentScope = normalizeScopeKey(initialScope);
  let epoch = 1;
  let disposed = false;

  // Map<requestSlotKey, Set<AbortController>>
  const activeControllers = new Map();
  // Map<scopeKey, Map<cacheKey, { value, expiresAt }>>
  const scopedCaches = new Map();
  // Map<flightKey, { promise: Promise<RunResult>, slotKey: string }>
  const inFlightCoalesced = new Map();

  function resolveNowMs(nowOption) {
    if (typeof nowOption === "function") return Number(nowOption());
    if (nowOption !== undefined && nowOption !== null) {
      const parsed = Number(nowOption);
      if (Number.isFinite(parsed)) return parsed;
    }
    return Date.now();
  }

  function abortAllInFlight() {
    inFlightCoalesced.clear();
    for (const set of activeControllers.values()) {
      for (const controller of set) {
        try {
          controller.abort(createScopeAbortError());
        } catch {
          // Ignore abort errors from already settled controllers.
        }
      }
      set.clear();
    }
    activeControllers.clear();
  }

  function abortSlot(slotKey) {
    const cleanSlot = String(slotKey || "");
    for (const [flightKey, entry] of inFlightCoalesced.entries()) {
      if (entry.slotKey === cleanSlot) {
        inFlightCoalesced.delete(flightKey);
      }
    }
    const set = activeControllers.get(slotKey);
    if (!set) return;
    for (const controller of set) {
      try {
        controller.abort(createScopeAbortError());
      } catch {
        // Ignore abort errors.
      }
    }
    set.clear();
    activeControllers.delete(slotKey);
  }

  function trackController(slotKey, controller) {
    let set = activeControllers.get(slotKey);
    if (!set) {
      set = new Set();
      activeControllers.set(slotKey, set);
    }
    set.add(controller);
    return () => {
      const current = activeControllers.get(slotKey);
      if (!current) return;
      current.delete(controller);
      if (current.size === 0) activeControllers.delete(slotKey);
    };
  }

  function ensureScopeCache(scopeKey) {
    const normalized = normalizeScopeKey(scopeKey);
    let bucket = scopedCaches.get(normalized);
    if (bucket) {
      scopedCaches.delete(normalized);
      scopedCaches.set(normalized, bucket);
      return bucket;
    }
    bucket = new Map();
    scopedCaches.set(normalized, bucket);
    while (scopedCaches.size > maxScopes) {
      const oldestKey = scopedCaches.keys().next().value;
      if (oldestKey === undefined) break;
      scopedCaches.delete(oldestKey);
    }
    return bucket;
  }

  function getScope() {
    return currentScope;
  }

  function getEpoch() {
    return epoch;
  }

  function isCurrent(expectedScope, expectedEpoch = epoch) {
    return !disposed && currentScope === normalizeScopeKey(expectedScope) && epoch === expectedEpoch;
  }

  function activate() {
    if (disposed) {
      disposed = false;
      epoch += 1;
    }
  }

  function setScope(nextScope, { clearOldCache = true } = {}) {
    const normalized = normalizeScopeKey(nextScope);
    if (normalized === currentScope) return false;
    const prevScope = currentScope;
    currentScope = normalized;
    epoch += 1;
    abortAllInFlight();
    if (clearOldCache) {
      scopedCaches.delete(prevScope);
    }
    return true;
  }

  function clearScopeCache(scopeKey = currentScope) {
    if (scopeKey === "*") {
      scopedCaches.clear();
      return;
    }
    scopedCaches.delete(normalizeScopeKey(scopeKey));
  }

  function getCache(cacheKey, { scope = currentScope, now = Date.now() } = {}) {
    if (disposed) return undefined;
    const normalized = normalizeScopeKey(scope);
    if (normalized !== currentScope) return undefined;
    const bucket = scopedCaches.get(normalized);
    if (!bucket) return undefined;
    // Refresh scope bucket LRU
    scopedCaches.delete(normalized);
    scopedCaches.set(normalized, bucket);
    const key = String(cacheKey || "");
    const entry = bucket.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt > 0 && now > entry.expiresAt) {
      bucket.delete(key);
      return undefined;
    }
    bucket.delete(key);
    bucket.set(key, entry);
    return entry.value;
  }

  function setCache(cacheKey, value, { scope = currentScope, ttlMs = 0, now = Date.now() } = {}) {
    if (disposed) return false;
    const normalized = normalizeScopeKey(scope);
    if (normalized !== currentScope) return false;
    const bucket = ensureScopeCache(normalized);
    const key = String(cacheKey || "");
    if (!key) return false;
    const expiresAt = Number.isFinite(ttlMs) && ttlMs > 0 ? now + ttlMs : 0;
    bucket.delete(key);
    bucket.set(key, { value, expiresAt });
    while (bucket.size > maxEntriesPerScope) {
      const oldest = bucket.keys().next().value;
      if (oldest === undefined) break;
      bucket.delete(oldest);
    }
    return true;
  }

  async function run(taskFn, { key = "", replace = false, signal: externalSignal = null } = {}) {
    if (disposed) {
      return { ok: false, stale: true, value: undefined, error: createScopeAbortError() };
    }
    const capturedScope = currentScope;
    const capturedEpoch = epoch;
    const slotKey = String(key || `__anon_${capturedEpoch}`);
    if (replace && key) {
      abortSlot(slotKey);
    }
    const controller = new AbortController();
    const untrack = trackController(slotKey, controller);

    const onExternalAbort = () => {
      try {
        controller.abort(externalSignal?.reason || createScopeAbortError());
      } catch {
        // Ignore abort errors.
      }
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const checkCurrent = () =>
      !disposed &&
      currentScope === capturedScope &&
      epoch === capturedEpoch &&
      !controller.signal.aborted;

    try {
      const value = await taskFn({
        signal: controller.signal,
        scopeKey: capturedScope,
        epoch: capturedEpoch,
        isCurrent: checkCurrent,
      });
      if (!checkCurrent()) {
        return { ok: false, stale: true, value: undefined, error: null };
      }
      return { ok: true, stale: false, value, error: null };
    } catch (error) {
      if (!checkCurrent() || error?.code === "scope_stale") {
        return { ok: false, stale: true, value: undefined, error: null };
      }
      return { ok: false, stale: false, value: undefined, error };
    } finally {
      untrack();
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  async function coalesce(cacheKey, taskFn, { ttlMs = 0, slotKey = "", now = Date.now } = {}) {
    if (disposed) {
      return { ok: false, stale: true, value: undefined, error: createScopeAbortError(), fromCache: false, coalesced: false };
    }
    const cleanKey = String(cacheKey || "").trim();
    if (!cleanKey) {
      const res = await run(taskFn, { key: slotKey });
      return { ...res, fromCache: false, coalesced: false };
    }
    const capturedScope = currentScope;
    const capturedEpoch = epoch;
    const effectiveSlotKey = String(slotKey || `coalesce:${cleanKey}`);
    const currentNow = resolveNowMs(now);
    const cached = getCache(cleanKey, { scope: capturedScope, now: currentNow });
    if (cached !== undefined) {
      return { ok: true, stale: false, value: cached, error: null, fromCache: true, coalesced: false };
    }

    const flightKey = `${capturedScope}|${capturedEpoch}|${cleanKey}|${effectiveSlotKey}`;
    const existing = inFlightCoalesced.get(flightKey);
    if (existing) {
      const shared = await existing.promise;
      if (!isCurrent(capturedScope, capturedEpoch)) {
        return { ok: false, stale: true, value: undefined, error: null, fromCache: false, coalesced: true };
      }
      return { ...shared, fromCache: false, coalesced: true };
    }

    const shouldCache = ttlMs === Infinity || (Number.isFinite(ttlMs) && ttlMs > 0);
    const entry = { promise: null, slotKey: effectiveSlotKey };
    entry.promise = (async () => {
      try {
        const result = await run(taskFn, { key: effectiveSlotKey });
        if (
          shouldCache &&
          result.ok &&
          !result.stale &&
          result.value !== undefined &&
          isCurrent(capturedScope, capturedEpoch)
        ) {
          const finishNow = resolveNowMs(now);
          setCache(cleanKey, result.value, { scope: capturedScope, ttlMs, now: finishNow });
        }
        return result;
      } finally {
        if (inFlightCoalesced.get(flightKey) === entry) {
          inFlightCoalesced.delete(flightKey);
        }
      }
    })();

    inFlightCoalesced.set(flightKey, entry);
    const result = await entry.promise;
    if (!isCurrent(capturedScope, capturedEpoch)) {
      return { ok: false, stale: true, value: undefined, error: null, fromCache: false, coalesced: false };
    }
    return { ...result, fromCache: false, coalesced: false };
  }

  function dispose() {
    disposed = true;
    epoch += 1;
    abortAllInFlight();
    scopedCaches.clear();
  }

  return {
    getScope,
    getEpoch,
    isCurrent,
    activate,
    setScope,
    clearScopeCache,
    getCache,
    setCache,
    run,
    coalesce,
    abortAllInFlight,
    abortSlot,
    dispose,
    get activeCount() {
      let total = 0;
      for (const set of activeControllers.values()) total += set.size;
      return total;
    },
  };
}
