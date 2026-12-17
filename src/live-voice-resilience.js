// Mobile & desktop resilience controller for hands-free Live Voice calls:
// - Screen Wake Lock with generation-safe release, StrictMode remount safety & visibility re-acquire
// - Foreground & bfcache pageshow AudioContext/stream recovery (deduped across paired browser events)
// - Page-hide immediate media & Wake Lock release
// - Offline/online network transition awareness
// - Unexpected OS microphone track-ended watcher (ignoring deliberate teardown)

export function areStreamAudioTracksEnded(stream) {
  if (!stream || typeof stream.getAudioTracks !== "function") return false;
  const tracks = stream.getAudioTracks();
  if (!Array.isArray(tracks) || tracks.length === 0) return true;
  return tracks.every((track) => track?.readyState === "ended");
}

function defaultWakeLockApi() {
  try {
    return typeof globalThis.navigator !== "undefined"
      ? globalThis.navigator?.wakeLock || null
      : null;
  } catch {
    return null;
  }
}

function safeReleaseSentinel(sentinel) {
  if (!sentinel) return;
  try {
    const res = sentinel.release?.();
    if (res && typeof res.then === "function") {
      void Promise.resolve(res).catch(() => {});
    }
  } catch {
    // Ignore already-released wake locks.
  }
}

export function createLiveVoiceResilienceController({
  onVisibilityResume,
  onPageHide,
  onOffline,
  onOnline,
  onMicTrackEnded,
  wakeLockApi = undefined,
  doc = typeof globalThis.document !== "undefined" ? globalThis.document : null,
  win = typeof globalThis.window !== "undefined" ? globalThis.window : null,
} = {}) {
  const resolvedWakeLock = wakeLockApi === undefined ? defaultWakeLockApi() : wakeLockApi;
  let active = false;
  let generation = 0;
  let currentSentinel = null;
  let inFlightGen = 0;
  let pageHidden = false;
  let bfcacheRestoreHandled = false;
  let watchedStream = null;
  let trackCleanup = [];

  function syncSentinelState() {
    if (currentSentinel && currentSentinel.released === true) {
      currentSentinel = null;
    }
  }

  function releaseWakeLock() {
    const sentinel = currentSentinel;
    currentSentinel = null;
    safeReleaseSentinel(sentinel);
  }

  async function acquireWakeLock(expectedGen) {
    if (!active || expectedGen !== generation || pageHidden) return false;
    if (!resolvedWakeLock || typeof resolvedWakeLock.request !== "function") return false;
    if (doc?.visibilityState === "hidden") return false;
    syncSentinelState();
    if (currentSentinel) return true;
    if (inFlightGen === expectedGen) return false;

    inFlightGen = expectedGen;
    try {
      const sentinel = await resolvedWakeLock.request("screen");
      if (!sentinel || sentinel.released === true) return false;
      if (
        !active ||
        expectedGen !== generation ||
        pageHidden ||
        doc?.visibilityState === "hidden"
      ) {
        safeReleaseSentinel(sentinel);
        return false;
      }
      if (currentSentinel && currentSentinel !== sentinel) {
        safeReleaseSentinel(currentSentinel);
      }
      currentSentinel = sentinel;
      const handleReleased = () => {
        if (currentSentinel === sentinel) {
          currentSentinel = null;
        }
      };
      sentinel.addEventListener?.("release", handleReleased, { once: true });
      return true;
    } catch {
      // Unsupported browser, low-battery mode, or missing user gesture.
      return false;
    } finally {
      if (inFlightGen === expectedGen) {
        inFlightGen = 0;
      }
    }
  }

  function unwatchStream() {
    for (const cleanup of trackCleanup) {
      try {
        cleanup();
      } catch {
        // Ignore cleanup errors.
      }
    }
    trackCleanup = [];
    watchedStream = null;
  }

  function watchStream(stream) {
    unwatchStream();
    pageHidden = false;
    bfcacheRestoreHandled = false;
    if (!active || !stream || typeof stream.getAudioTracks !== "function") return;
    watchedStream = stream;
    const tracks = stream.getAudioTracks() || [];
    for (const track of tracks) {
      if (!track || typeof track.addEventListener !== "function") continue;
      const handleEnded = () => {
        if (!active || watchedStream !== stream) return;
        onMicTrackEnded?.({
          hidden: doc?.visibilityState === "hidden",
          tracksEnded: areStreamAudioTracksEnded(stream),
        });
      };
      track.addEventListener("ended", handleEnded, { once: true });
      trackCleanup.push(() => {
        track.removeEventListener?.("ended", handleEnded);
      });
    }
  }

  function emitForegroundResume({ fromPageShow = false } = {}) {
    if (!active) return;
    // Deduplicate the paired visibilitychange("visible") + pageshow({ persisted: true })
    // events that browsers fire back-to-back on bfcache restore (in either order).
    if (bfcacheRestoreHandled) {
      bfcacheRestoreHandled = false;
      void acquireWakeLock(generation);
      return;
    }
    const restoredFromPageHide = pageHidden || fromPageShow;
    if (restoredFromPageHide) {
      pageHidden = false;
      bfcacheRestoreHandled = true;
    }
    void acquireWakeLock(generation);
    onVisibilityResume?.({
      tracksEnded: watchedStream ? areStreamAudioTracksEnded(watchedStream) : false,
      restoredFromPageHide,
    });
  }

  const handleVisibilityChange = () => {
    if (!active) return;
    if (doc?.visibilityState === "hidden") {
      bfcacheRestoreHandled = false;
      return;
    }
    if (doc?.visibilityState === "visible") {
      emitForegroundResume({ fromPageShow: false });
    }
  };

  const handlePageShow = (event) => {
    if (!active) return;
    if (event?.persisted || pageHidden) {
      emitForegroundResume({ fromPageShow: Boolean(event?.persisted || pageHidden) });
    }
  };

  const handlePageHide = () => {
    if (!active) return;
    pageHidden = true;
    bfcacheRestoreHandled = false;
    generation += 1;
    inFlightGen = 0;
    releaseWakeLock();
    unwatchStream();
    onPageHide?.();
  };

  const handleOffline = () => {
    if (!active) return;
    onOffline?.();
  };

  const handleOnline = () => {
    if (!active) return;
    onOnline?.();
  };

  function start() {
    if (active) return;
    active = true;
    pageHidden = false;
    bfcacheRestoreHandled = false;
    generation += 1;
    doc?.addEventListener?.("visibilitychange", handleVisibilityChange);
    win?.addEventListener?.("pagehide", handlePageHide);
    win?.addEventListener?.("pageshow", handlePageShow);
    win?.addEventListener?.("offline", handleOffline);
    win?.addEventListener?.("online", handleOnline);
    void acquireWakeLock(generation);
  }

  function stop() {
    if (!active && !currentSentinel && trackCleanup.length === 0 && inFlightGen === 0) return;
    active = false;
    pageHidden = false;
    bfcacheRestoreHandled = false;
    inFlightGen = 0;
    generation += 1;
    doc?.removeEventListener?.("visibilitychange", handleVisibilityChange);
    win?.removeEventListener?.("pagehide", handlePageHide);
    win?.removeEventListener?.("pageshow", handlePageShow);
    win?.removeEventListener?.("offline", handleOffline);
    win?.removeEventListener?.("online", handleOnline);
    unwatchStream();
    releaseWakeLock();
  }

  return {
    start,
    stop,
    watchStream,
    unwatchStream,
    get isActive() {
      return active;
    },
    get hasWakeLock() {
      syncSentinelState();
      return Boolean(currentSentinel);
    },
  };
}
