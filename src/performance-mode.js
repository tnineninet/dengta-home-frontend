// Local-only shell performance & sidebar density preferences.
// Never sends extra network traffic; never writes localStorage on passive reads;
// safely catches SecurityError when localStorage/matchMedia is restricted.

export const PERF_MODE_STORAGE_KEY = "dengta.perf-mode.v1";
export const SIDEBAR_MODE_STORAGE_KEY = "dengta.sidebar-mode.v1";
export const MOBILE_PERF_MEDIA_QUERY = "(max-width: 820px)";

const VALID_PERF_MODES = new Set(["auto", "lite", "full"]);
const VALID_SIDEBAR_MODES = new Set(["compact", "all"]);

function resolveStorage(explicitStorage) {
  if (explicitStorage !== undefined) return explicitStorage;
  try {
    return typeof globalThis !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function normalizePerfMode(value) {
  const cleaned = String(value || "").trim().toLowerCase();
  return VALID_PERF_MODES.has(cleaned) ? cleaned : "auto";
}

export function normalizeSidebarMode(value) {
  const cleaned = String(value || "").trim().toLowerCase();
  return VALID_SIDEBAR_MODES.has(cleaned) ? cleaned : "compact";
}

export function readPerfMode(storage) {
  try {
    return normalizePerfMode(resolveStorage(storage)?.getItem?.(PERF_MODE_STORAGE_KEY));
  } catch {
    return "auto";
  }
}

export function writePerfMode(mode, storage) {
  const normalized = normalizePerfMode(mode);
  try {
    resolveStorage(storage)?.setItem?.(PERF_MODE_STORAGE_KEY, normalized);
  } catch {
    // Private mode or storage quota failure still keeps in-memory state working.
  }
  return normalized;
}

export function readSidebarMode(storage) {
  try {
    return normalizeSidebarMode(resolveStorage(storage)?.getItem?.(SIDEBAR_MODE_STORAGE_KEY));
  } catch {
    return "compact";
  }
}

export function writeSidebarMode(mode, storage) {
  const normalized = normalizeSidebarMode(mode);
  try {
    resolveStorage(storage)?.setItem?.(SIDEBAR_MODE_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage write errors cleanly.
  }
  return normalized;
}

export function isMobilePerfViewport(win, doc) {
  try {
    const resolvedDoc = doc !== undefined ? doc : typeof document !== "undefined" ? document : null;
    if (resolvedDoc?.documentElement?.dataset?.dengtaForceMobile === "true") {
      return true;
    }
    const resolvedWin = win !== undefined ? win : typeof window !== "undefined" ? window : null;
    if (!resolvedWin) return false;
    if (typeof resolvedWin.matchMedia === "function") {
      try {
        const mq = resolvedWin.matchMedia(MOBILE_PERF_MEDIA_QUERY);
        if (mq && typeof mq.matches === "boolean") {
          return mq.matches;
        }
      } catch {
        // Fall through to innerWidth fallback.
      }
    }
    return Number(resolvedWin.innerWidth || 0) > 0 && Number(resolvedWin.innerWidth) <= 820;
  } catch {
    return false;
  }
}

export function resolveEffectivePerfMode(preference, { isMobile } = {}) {
  const normalized = normalizePerfMode(preference);
  if (normalized === "lite") return "lite";
  if (normalized === "full") return "full";
  const mobile = typeof isMobile === "boolean" ? isMobile : isMobilePerfViewport();
  return mobile ? "lite" : "full";
}

export function applyPerfModeToDocument(effectiveMode, doc) {
  try {
    const resolvedDoc = doc !== undefined ? doc : typeof document !== "undefined" ? document : null;
    const root = resolvedDoc?.documentElement;
    if (!root || !root.dataset) return;
    root.dataset.dengtaPerfMode = effectiveMode === "lite" ? "lite" : "full";
  } catch {
    // Ignore restricted/stubbed document errors.
  }
}
