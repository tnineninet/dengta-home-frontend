import assert from "node:assert/strict";
import { after, test } from "node:test";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import React, { StrictMode, act } from "react";
import TestRenderer from "react-test-renderer";
import { createServer } from "vite";
import { createVoiceLevelMonitor } from "../src/voice.js";
import {
  areStreamAudioTracksEnded,
  createLiveVoiceResilienceController,
} from "../src/live-voice-resilience.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const vite = await createServer({
  root: fileURLToPath(new URL("..", import.meta.url)),
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  logLevel: "silent",
});
after(() => vite.close());
const { default: LiveVoiceOverlay } = await vite.ssrLoadModule("/src/LiveVoiceOverlay.jsx");

function createFakeEventTarget(initialProps = {}) {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    ...initialProps,
    addEventListener(type, fn, opts) {
      if (opts?.once) emitter.once(type, fn);
      else emitter.on(type, fn);
    },
    removeEventListener(type, fn) {
      emitter.off(type, fn);
    },
    dispatch(type, evt = {}) {
      emitter.emit(type, evt);
    },
  });
}

test("createVoiceLevelMonitor handles iOS interrupted AudioContext, non-Promise resume, and manual resume()", () => {
  let resumeCalls = 0;
  let state = "interrupted";
  class FakeAudioContext {
    get state() {
      return state;
    }
    resume() {
      resumeCalls += 1;
      state = "running";
      return undefined; // Non-Promise sync resume must not throw!
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    createAnalyser() {
      return {
        fftSize: 512,
        getByteTimeDomainData(buf) {
          buf.fill(140);
        },
      };
    }
    close() {
      state = "closed";
      return Promise.reject(new Error("already closed")); // Must not emit unhandled rejection!
    }
  }

  const monitor = createVoiceLevelMonitor({}, {
    AudioContextImpl: FakeAudioContext,
    intervalMs: 1000,
    onLevel() {},
  });
  try {
    assert.equal(resumeCalls, 1);
    state = "interrupted";
    assert.equal(monitor.resume(), true);
    assert.equal(resumeCalls, 2);
    assert.equal(state, "running");
  } finally {
    monitor.stop();
  }
});

test("createLiveVoiceResilienceController survives StrictMode stop->start wakeLock race, bfcache pageshow restore, and OS release re-acquire", async () => {
  const doc = createFakeEventTarget({ visibilityState: "visible" });
  const win = createFakeEventTarget();

  let releaseCount = 0;
  let requestCount = 0;
  const resolvers = [];
  const sentinels = [];

  function makeSentinel() {
    const target = createFakeEventTarget({ released: false });
    target.release = async () => {
      if (!target.released) {
        target.released = true;
        releaseCount += 1;
        target.dispatch("release");
      }
    };
    sentinels.push(target);
    return target;
  }

  const wakeLockApi = {
    request(kind) {
      assert.equal(kind, "screen");
      requestCount += 1;
      return new Promise((resolve) => {
        resolvers.push(() => resolve(makeSentinel()));
      });
    },
  };

  const events = [];
  const ctrl = createLiveVoiceResilienceController({
    wakeLockApi,
    doc,
    win,
    onVisibilityResume: (info) => events.push({ type: "resume", ...info }),
    onPageHide: () => events.push({ type: "pagehide" }),
    onOffline: () => events.push({ type: "offline" }),
    onOnline: () => events.push({ type: "online" }),
    onMicTrackEnded: (info) => events.push({ type: "track_ended", ...info }),
  });

  // 1. StrictMode rapid start() -> stop() -> start() while gen-1 wakeLock request is STILL pending!
  ctrl.start();
  assert.equal(requestCount, 1);
  ctrl.stop();
  ctrl.start();
  assert.equal(requestCount, 2, "gen-3 start() must NOT be blocked by stale gen-1 in-flight wakeLock");
  // Resolve gen-1 (stale -> must release immediately) then gen-3 (active -> must stick!)
  resolvers[0]();
  resolvers[1]();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(releaseCount, 1, "stale gen-1 sentinel must be released immediately");
  assert.equal(ctrl.hasWakeLock, true, "active gen-3 sentinel must remain held");

  // 2. OS releases sentinel on hide -> foreground visible re-acquires cleanly (requestCount === 3)
  const track = createFakeEventTarget({ readyState: "live" });
  const stream = { getAudioTracks: () => [track] };
  assert.equal(areStreamAudioTracksEnded(stream), false);
  ctrl.watchStream(stream);

  doc.visibilityState = "hidden";
  doc.dispatch("visibilitychange");
  await sentinels[1].release();
  assert.equal(ctrl.hasWakeLock, false);

  track.readyState = "ended";
  track.dispatch("ended");
  assert.equal(events.filter((e) => e.type === "track_ended").length, 1);
  assert.equal(events[events.length - 1].hidden, true);

  doc.visibilityState = "visible";
  doc.dispatch("visibilitychange");
  assert.equal(requestCount, 3, "foreground visible must re-acquire released Wake Lock");
  resolvers[2]();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.hasWakeLock, true);
  assert.deepEqual(events.find((e) => e.type === "resume"), {
    type: "resume",
    tracksEnded: true,
    restoredFromPageHide: false,
  });

  // 3. Paired bfcache restore events (pageshow + visibilitychange in BOTH orders) emit EXACTLY ONE resume!
  const beforeBfcache1 = events.filter((e) => e.type === "resume").length;
  win.dispatch("pagehide");
  assert.ok(events.some((e) => e.type === "pagehide"));
  assert.equal(ctrl.hasWakeLock, false);
  // Order A: pageshow(persisted=true) followed immediately by visibilitychange("visible")
  win.dispatch("pageshow", { persisted: true });
  doc.visibilityState = "visible";
  doc.dispatch("visibilitychange");
  const resumesAfterOrderA = events.filter((e) => e.type === "resume");
  assert.equal(resumesAfterOrderA.length, beforeBfcache1 + 1, "paired pageshow+visibilitychange must emit exactly 1 resume");
  assert.equal(resumesAfterOrderA[resumesAfterOrderA.length - 1].restoredFromPageHide, true);
  assert.equal(requestCount, 4);
  resolvers[3]();
  await new Promise((r) => setTimeout(r, 10));

  // Order B: pagehide -> visibilitychange("visible") followed immediately by pageshow(persisted=true)
  const beforeBfcache2 = events.filter((e) => e.type === "resume").length;
  win.dispatch("pagehide");
  doc.visibilityState = "visible";
  doc.dispatch("visibilitychange");
  win.dispatch("pageshow", { persisted: true });
  const resumesAfterOrderB = events.filter((e) => e.type === "resume");
  assert.equal(resumesAfterOrderB.length, beforeBfcache2 + 1, "paired visibilitychange+pageshow must emit exactly 1 resume");
  assert.equal(resumesAfterOrderB[resumesAfterOrderB.length - 1].restoredFromPageHide, true);
  assert.equal(requestCount, 5);
  resolvers[4]();
  await new Promise((r) => setTimeout(r, 10));

  // 4. Offline / online + clean listener teardown
  win.dispatch("offline");
  win.dispatch("online");
  assert.ok(events.some((e) => e.type === "offline"));
  assert.ok(events.some((e) => e.type === "online"));

  ctrl.stop();
  assert.equal(doc.listenerCount("visibilitychange"), 0);
  assert.equal(win.listenerCount("pagehide"), 0);
  assert.equal(win.listenerCount("pageshow"), 0);
  assert.equal(win.listenerCount("offline"), 0);
  assert.equal(win.listenerCount("online"), 0);
});

test("LiveVoiceOverlay syncs offline state across open false->true cycles and survives React 19 <StrictMode>", async () => {
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let onlineFlag = false;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      get onLine() {
        return onlineFlag;
      },
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      localStorage: { getItem: () => null, setItem() {} },
      addEventListener() {},
      removeEventListener() {},
    },
  });
  let tree;
  try {
    // Open while offline -> flush bootTimer inside act -> badge shows 离线等待中
    await act(async () => {
      tree = TestRenderer.create(
        React.createElement(
          StrictMode,
          null,
          React.createElement(LiveVoiceOverlay, {
            open: true,
            visualPreview: true,
            aiName: "小灯",
            onClose: () => {},
          }),
        ),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(
      tree.root.findByProps({ className: "live-voice-mode-badge" }).children.join(""),
      "离线等待中",
    );

    // Close -> network comes back online while closed -> reopen -> flush bootTimer -> badge refreshes!
    await act(async () => {
      tree.update(
        React.createElement(
          StrictMode,
          null,
          React.createElement(LiveVoiceOverlay, {
            open: false,
            visualPreview: true,
            aiName: "小灯",
            onClose: () => {},
          }),
        ),
      );
    });
    onlineFlag = true;
    await act(async () => {
      tree.update(
        React.createElement(
          StrictMode,
          null,
          React.createElement(LiveVoiceOverlay, {
            open: true,
            visualPreview: true,
            aiName: "小灯",
            onClose: () => {},
          }),
        ),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(
      tree.root.findByProps({ className: "live-voice-mode-badge" }).children.join(""),
      "免手连续通话",
    );
    await act(async () => tree.unmount());
  } finally {
    if (prevWin) Object.defineProperty(globalThis, "window", prevWin);
    else delete globalThis.window;
    if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
    else delete globalThis.navigator;
  }
});
