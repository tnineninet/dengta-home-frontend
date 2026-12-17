import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import {
  MOBILE_PERF_MEDIA_QUERY,
  applyPerfModeToDocument,
  isMobilePerfViewport,
  normalizePerfMode,
  normalizeSidebarMode,
  readPerfMode,
  readSidebarMode,
  resolveEffectivePerfMode,
  writePerfMode,
  writeSidebarMode,
} from "./performance-mode.js";
import { createScopedRequestController } from "./scoped-request.js";

// Monolith Split Phase 1: isolates shell performance mode, sidebar density mode,
// and unified account:companion scope request cancellation out of App.jsx.
export function useAppShellPreferences({ scopeKey = "guest:default" } = {}) {
  const [perfMode, setPerfModeState] = useState(() => readPerfMode());
  const [sidebarMode, setSidebarModeState] = useState(() => readSidebarMode());
  const [mobileViewport, setMobileViewport] = useState(() => isMobilePerfViewport());
  const [scopedRequest] = useState(() =>
    createScopedRequestController({ initialScope: scopeKey }),
  );

  // Sync scope pre-paint (matching setChatHistoryCacheScope) and evict prior account cache.
  useLayoutEffect(() => {
    scopedRequest.activate();
    scopedRequest.setScope(scopeKey, { clearOldCache: true });
  }, [scopedRequest, scopeKey]);

  // React 19 <StrictMode> / <Activity> safe lifecycle: re-arm on mount, dispose on unmount.
  useEffect(() => {
    scopedRequest.activate();
    return () => {
      scopedRequest.dispose();
    };
  }, [scopedRequest]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    let mq;
    try {
      mq = window.matchMedia(MOBILE_PERF_MEDIA_QUERY);
    } catch {
      return undefined;
    }
    if (!mq) return undefined;
    const onChange = (event) => {
      const forced =
        typeof document !== "undefined" &&
        document.documentElement?.dataset?.dengtaForceMobile === "true";
      setMobileViewport(Boolean(forced || event?.matches));
    };
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    if (typeof mq.addListener === "function") {
      mq.addListener(onChange);
      return () => mq.removeListener(onChange);
    }
    return undefined;
  }, []);

  const effectivePerfMode = useMemo(
    () => resolveEffectivePerfMode(perfMode, { isMobile: mobileViewport }),
    [perfMode, mobileViewport],
  );

  useLayoutEffect(() => {
    const root = typeof document !== "undefined" ? document.documentElement : null;
    if (!root || !root.dataset) return undefined;
    const previous = root.dataset.dengtaPerfMode;
    applyPerfModeToDocument(effectivePerfMode);
    return () => {
      if (!root.dataset) return;
      if (previous === undefined) delete root.dataset.dengtaPerfMode;
      else root.dataset.dengtaPerfMode = previous;
    };
  }, [effectivePerfMode]);

  const updatePerfMode = useCallback((nextMode) => {
    const normalized = normalizePerfMode(nextMode);
    writePerfMode(normalized);
    setPerfModeState(normalized);
  }, []);

  const updateSidebarMode = useCallback((nextMode) => {
    const normalized = normalizeSidebarMode(nextMode);
    writeSidebarMode(normalized);
    setSidebarModeState(normalized);
  }, []);

  return {
    perfMode,
    effectivePerfMode,
    updatePerfMode,
    sidebarMode,
    updateSidebarMode,
    scopedRequest,
  };
}
