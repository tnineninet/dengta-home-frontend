import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import React, { StrictMode, act } from "react";
import TestRenderer from "react-test-renderer";
import { createServer } from "vite";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function collectText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  return (node.children || []).map(collectText).join("");
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const listeners = new Set();
let authState = {
  user: { id: "user-alpha" },
  activeCompanionId: "comp-alpha",
};
const authController = {
  getSnapshot() {
    return authState;
  },
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  set(next) {
    authState = next;
    for (const fn of [...listeners]) fn();
  },
};

globalThis.__m6AuthSession = authController;
globalThis.__m6ApiHandler = async () => ({});

const cacheDir = await mkdtemp(join(tmpdir(), "dengta-m6-panels-"));
const vite = await createServer({
  configFile: false,
  envFile: false,
  cacheDir,
  appType: "custom",
  logLevel: "silent",
  server: { middlewareMode: true },
  plugins: [
    {
      name: "m6-panel-mocks",
      enforce: "pre",
      load(id) {
        const norm = id.replaceAll("\\", "/");
        if (norm.endsWith("/src/api.js")) {
          return "export const apiRequest = (path, opts) => globalThis.__m6ApiHandler(path, opts); export const API_BASE_URL = '';";
        }
        if (norm.endsWith("/src/auth-session.js")) {
          return "export const authSession = globalThis.__m6AuthSession;";
        }
        if (norm.endsWith("/src/QQCloudConnect.jsx")) {
          return "export default function QQCloudConnect() { return null; }";
        }
        if (norm.endsWith(".css")) {
          return "";
        }
      },
    },
  ],
});

after(async () => {
  await vite.close();
  delete globalThis.__m6AuthSession;
  delete globalThis.__m6ApiHandler;
  await rm(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("M6 VisionSettings: aborts superseded & unmounted reads cleanly under StrictMode and ignores late post-unmount save/test", async () => {
  const { default: VisionSettings } = await vite.ssrLoadModule("/src/VisionSettings.jsx");
  const calls = [];
  globalThis.__m6ApiHandler = (path, opts = {}) => {
    const d = deferred();
    const record = { path, method: opts.method || "GET", signal: opts.signal || null, aborted: false, deferred: d };
    if (opts.signal) {
      opts.signal.addEventListener("abort", () => {
        record.aborted = true;
        const err = new Error("Aborted");
        err.name = "AbortError";
        d.reject(err);
      });
    }
    calls.push(record);
    return d.promise;
  };

  let tree;
  await act(async () => {
    tree = TestRenderer.create(
      React.createElement(StrictMode, null, React.createElement(VisionSettings)),
    );
  });

  // StrictMode mounts, disposes (aborting first read), and remounts (starting second active read)
  assert.equal(calls.length, 2);
  assert.equal(calls[0].aborted, true, "StrictMode first mount read must be aborted on cleanup");
  assert.equal(calls[1].aborted, false, "Active remount read must remain live");

  // Resolve the active read
  await act(async () => {
    calls[1].deferred.resolve({
      profile: {
        configured: true,
        enabled: true,
        name: "视觉接口 A",
        base_url: "https://vision.example/v1",
        model: "qwen-vl",
        last_status: "connected",
      },
    });
    await Promise.resolve();
  });
  assert.match(collectText(tree.toJSON()), /已连通/);

  // Trigger a POST test, then unmount before it resolves -> must NOT trigger follow-up GET load() after unmount
  const testBtn = tree.root.findAllByType("button").find((b) => collectText(b.props.children) === "测试连接");
  assert.ok(testBtn, "test button must exist");
  await act(async () => {
    testBtn.props.onClick();
  });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].method, "POST");

  // Trigger a refresh read too, then unmount -> read aborts, and late POST resolution spawns zero follow-up GET
  await act(async () => {
    tree.unmount();
  });
  await act(async () => {
    calls[2].deferred.resolve({ ok: true, message: "late-test-ok" });
    await Promise.resolve();
  });
  assert.equal(calls.length, 3, "post-unmount test() completion must never start follow-up load()");

  // Mount fresh instance to also verify unmount aborts in-flight refresh read + late save() ignored cleanly
  await act(async () => {
    tree = TestRenderer.create(React.createElement(VisionSettings));
  });
  assert.equal(calls.length, 4);
  await act(async () => {
    calls[3].deferred.resolve({ profile: { configured: true, enabled: true, name: "V2" } });
    await Promise.resolve();
  });
  const saveBtn = tree.root.findAllByType("button").find((b) => collectText(b.props.children) === "保存");
  const refreshBtn = tree.root.findAllByType("button").find((b) => collectText(b.props.children) === "重新读取");
  assert.ok(saveBtn && refreshBtn);
  await act(async () => {
    saveBtn.props.onClick();
  });
  assert.equal(calls.length, 5);
  assert.equal(calls[4].method, "PUT");
  await act(async () => {
    refreshBtn.props.onClick();
  });
  assert.equal(calls.length, 6);
  await act(async () => {
    tree.unmount();
  });
  assert.equal(calls[5].aborted, true, "unmounting VisionSettings must abort in-flight refresh read");
  await act(async () => {
    calls[4].deferred.resolve({ profile: { configured: true, enabled: true, name: "LateSave" } });
    await Promise.resolve();
  });
});

test("M6 CompanionProfile: handles null authSnapshot safely and silent loadProfile superseding non-silent never locks loading=true", async () => {
  const { default: CompanionProfile } = await vite.ssrLoadModule("/src/CompanionProfile.jsx");
  // Regression for P1-1: authSession.getSnapshot() returning null must not crash settingsSaveScope(null)
  authController.set(null);
  const calls = [];
  globalThis.__m6ApiHandler = (path, opts = {}) => {
    const d = deferred();
    const record = { path, method: opts.method || "GET", signal: opts.signal || null, aborted: false, deferred: d };
    if (opts.signal) {
      opts.signal.addEventListener("abort", () => {
        record.aborted = true;
        const err = new Error("Aborted");
        err.name = "AbortError";
        d.reject(err);
      });
    }
    calls.push(record);
    return d.promise;
  };

  let tree;
  try {
    await act(async () => {
      tree = TestRenderer.create(React.createElement(CompanionProfile, { aiName: "空快照伴侣" }));
    });
    assert.equal(calls.length, 1);

    // Resolve initial load with 2 versions so v1 (!isLatest) can be expanded & restored
    await act(async () => {
      calls[0].deferred.resolve({
        latest_version: 2,
        profile: { introduction: "初始档案简介" },
        versions: [
          { id: "v2", version: 2, created_at: "2026-08-01T00:00:00Z", change_reason: "v2", profile: {} },
          { id: "v1", version: 1, created_at: "2026-07-31T00:00:00Z", change_reason: "v1", profile: {} },
        ],
      });
      await Promise.resolve();
    });
    assert.match(collectText(tree.toJSON()), /初始档案简介/);

    // Regression for P1-2: expand v1, start restoreVersion POST, click "刷新档案" (non-silent load -> loading=true),
    // then let POST resolve -> silent loadProfile({ silent: true }) aborts non-silent GET #1 -> MUST clear loading=false!
    const expandBtns = tree.root.findAllByType("button").filter((b) => collectText(b.props.children) === "查看比较");
    assert.equal(expandBtns.length, 2, "must render expand buttons for both versions");
    await act(async () => {
      expandBtns[1].props.onClick();
    });
    const restoreOpenBtn = tree.root.findAllByType("button").find((b) => collectText(b.props.children) === "恢复这一版");
    assert.ok(restoreOpenBtn, "restore open button must exist after expanding non-latest version");
    await act(async () => {
      restoreOpenBtn.props.onClick();
    });
    const confirmRestoreBtn = tree.root.findAllByType("button").find((b) => collectText(b.props.children) === "确认恢复");
    assert.ok(confirmRestoreBtn, "confirm restore button must exist");
    await act(async () => {
      confirmRestoreBtn.props.onClick();
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, "POST");

    const manualRefreshBtn = tree.root.findAllByType("button").find((b) => collectText(b.props.children) === "刷新档案");
    await act(async () => {
      manualRefreshBtn.props.onClick();
    });
    assert.equal(calls.length, 3);
    assert.equal(calls[2].method, "GET");

    // Resolve POST -> triggers silent loadProfile({ silent: true }) which aborts calls[2]
    await act(async () => {
      calls[1].deferred.resolve({ ok: true });
      await Promise.resolve();
    });
    assert.equal(calls[2].aborted, true, "silent refresh must supersede prior non-silent load");
    assert.equal(calls.length, 4);

    // Resolve silent GET #4 -> loading MUST become false so profile renders instead of hanging forever!
    await act(async () => {
      calls[3].deferred.resolve({
        latest_version: 3,
        profile: { introduction: "恢复后的最新档案简介" },
        versions: [],
      });
      await Promise.resolve();
    });
    const rendered = collectText(tree.toJSON());
    assert.match(rendered, /恢复后的最新档案简介/);
    assert.doesNotMatch(rendered, /正在翻一翻我们聊过的事情/);
  } finally {
    if (tree) {
      await act(async () => {
        tree.unmount();
      });
    }
    authController.set({ user: { id: "user-alpha" }, activeCompanionId: "comp-alpha" });
  }
});

test("M6 CompanionProfile: re-scopes on companion switch (zero cross-companion leak), aborts stale reads, and suppresses post-unmount notices", async () => {
  const { default: CompanionProfile } = await vite.ssrLoadModule("/src/CompanionProfile.jsx");
  authController.set({ user: { id: "user-1" }, activeCompanionId: "comp-A" });

  const calls = [];
  const notices = [];
  globalThis.__m6ApiHandler = (path, opts = {}) => {
    const d = deferred();
    const record = { path, method: opts.method || "GET", signal: opts.signal || null, aborted: false, deferred: d };
    if (opts.signal) {
      opts.signal.addEventListener("abort", () => {
        record.aborted = true;
        const err = new Error("Aborted");
        err.name = "AbortError";
        d.reject(err);
      });
    }
    calls.push(record);
    return d.promise;
  };

  let tree;
  await act(async () => {
    tree = TestRenderer.create(
      React.createElement(CompanionProfile, {
        aiName: "伴侣A",
        onNotice: (msg) => notices.push(msg),
      }),
    );
  });
  assert.equal(calls.length, 1);
  const compARead = calls[0];
  assert.equal(compARead.aborted, false);

  // Switch companion A -> B while comp-A read is still pending!
  await act(async () => {
    authController.set({ user: { id: "user-1" }, activeCompanionId: "comp-B" });
  });
  assert.equal(compARead.aborted, true, "switching companion must abort prior companion profile read");
  assert.equal(calls.length, 2, "must start fresh profile read for companion B");

  // Resolve companion B profile
  await act(async () => {
    calls[1].deferred.resolve({
      latest_version: 3,
      profile: { introduction: "伴侣B的专属画像简介" },
      versions: [],
    });
    await Promise.resolve();
  });
  assert.match(collectText(tree.toJSON()), /伴侣B的专属画像简介/);

  // Start a POST refresh, then unmount before it resolves -> post-unmount resolution must NOT fire onNotice
  const refreshBtn = tree.root.findAllByType("button").find((b) => collectText(b.props.children) === "立即整理档案");
  await act(async () => {
    refreshBtn.props.onClick();
  });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].method, "POST");

  await act(async () => {
    tree.unmount();
  });
  await act(async () => {
    calls[2].deferred.resolve({ updated: true, version: 4, message_count: 10, profile: {} });
    await Promise.resolve();
  });
  assert.equal(notices.length, 0, "post-unmount refresh completion must never invoke onNotice");
});

test("M6 ChannelHub: aborts all 6 parallel reads on channel switch/unmount without cross-channel leakage", async () => {
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  globalThis.window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  };

  try {
    const { default: ChannelHub } = await vite.ssrLoadModule("/src/ChannelHub.jsx");
    const calls = [];
    globalThis.__m6ApiHandler = (path, opts = {}) => {
      const d = deferred();
      const record = { path, method: opts.method || "GET", signal: opts.signal || null, aborted: false, deferred: d };
      if (opts.signal) {
        opts.signal.addEventListener("abort", () => {
          record.aborted = true;
          const err = new Error("Aborted");
          err.name = "AbortError";
          d.reject(err);
        });
      }
      calls.push(record);
      return d.promise;
    };

    let tree;
    await act(async () => {
      tree = TestRenderer.create(React.createElement(ChannelHub, { channel: "wechat", aiName: "小灯" }));
    });
    // Wait for ChannelHub's setTimeout(..., 0) initial load trigger
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    const wechatCalls = calls.slice();
    assert.equal(wechatCalls.length, 5, "wechat initial load fires 5 channel-sync reads (no qq-cloud)");
    assert.ok(wechatCalls.every((c) => c.signal && !c.aborted), "all initial reads must receive an AbortSignal");

    // Switch channel prop wechat -> qq while all 5 wechat reads are still pending!
    await act(async () => {
      tree.update(React.createElement(ChannelHub, { channel: "qq", aiName: "小灯" }));
    });
    assert.ok(wechatCalls.every((c) => c.aborted), "switching channel must abort every in-flight wechat read");

    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    const qqCalls = calls.slice(wechatCalls.length);
    assert.equal(qqCalls.length, 6, "qq initial load fires 6 parallel reads including /api/v2/qq-cloud");
    assert.ok(qqCalls.every((c) => !c.aborted));

    // Unmount while qq reads are still pending -> every qq read must be aborted cleanly
    await act(async () => {
      tree.unmount();
    });
    assert.ok(qqCalls.every((c) => c.aborted), "unmounting ChannelHub must abort all 6 in-flight qq reads");
  } finally {
    if (prevWindowDesc) {
      Object.defineProperty(globalThis, "window", prevWindowDesc);
    } else {
      delete globalThis.window;
    }
  }
});
