import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import React, { StrictMode, act } from "react";
import TestRenderer from "react-test-renderer";
import { createServer } from "vite";
import {
  COMPACT_FEATURE_GROUPS,
  CORE_FEATURE_IDS,
  FEATURE_GROUPS,
  LABS_FEATURE_IDS,
  LABS_GROUP_LABEL,
  filterFeatures,
} from "../src/feature-navigation.js";
import {
  PERF_MODE_STORAGE_KEY,
  SIDEBAR_MODE_STORAGE_KEY,
  applyPerfModeToDocument,
  isMobilePerfViewport,
  readPerfMode,
  readSidebarMode,
  resolveEffectivePerfMode,
  writePerfMode,
  writeSidebarMode,
} from "../src/performance-mode.js";
import { createScopedRequestController } from "../src/scoped-request.js";
import {
  peekCachedHistory,
  seedInitialHistory,
  setChatHistoryCacheScope,
} from "../src/chat-history-cache.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const vite = await createServer({
  root: fileURLToPath(new URL("..", import.meta.url)),
  cacheDir: fileURLToPath(new URL("../../artifacts/dengta-design-polish-20261007/.vite-m1-tests", import.meta.url)),
  envFile: false,
  appType: "custom",
  logLevel: "silent",
  server: { middlewareMode: true },
});
const { useAppShellPreferences } = await vite.ssrLoadModule("/src/useAppShellPreferences.js");
const { default: FeatureNavigation } = await vite.ssrLoadModule("/src/FeatureNavigation.jsx");
const { default: ThemeStudio } = await vite.ssrLoadModule("/src/ThemeStudio.jsx");

after(async () => {
  await vite.close();
});

test("sidebar compact tiering partitions all 24 features into 10 core + 14 labs without dropping any item", () => {
  const allClassic = FEATURE_GROUPS.flatMap((g) => g.ids);
  const allCompact = COMPACT_FEATURE_GROUPS.flatMap((g) => g.ids);
  assert.equal(CORE_FEATURE_IDS.length, 10);
  assert.equal(LABS_FEATURE_IDS.length, 14);
  assert.deepEqual([...allCompact].sort(), [...allClassic].sort());
  const labsGroup = COMPACT_FEATURE_GROUPS.find((g) => g.label === LABS_GROUP_LABEL);
  assert.ok(labsGroup);
  assert.equal(labsGroup.defaultCollapsed, true);
  assert.deepEqual([...labsGroup.ids].sort(), [...LABS_FEATURE_IDS].sort());

  const allItems = allClassic.map((id) => ({ id, label: id }));
  assert.ok(filterFeatures(allItems, "剪映").some((i) => i.id === "agent-studio"));
  assert.ok(filterFeatures(allItems, "眼科").some((i) => i.id === "medical"));
});

test("performance-mode resolves auto safely even under throwing localStorage and respects dengtaForceMobile", () => {
  const throwingStorage = {
    getItem() { throw new Error("SecurityError"); },
    setItem() { throw new Error("SecurityError"); },
  };
  assert.equal(readPerfMode(throwingStorage), "auto");
  assert.equal(readSidebarMode(throwingStorage), "compact");
  assert.equal(writePerfMode("lite", throwingStorage), "lite");

  const store = new Map();
  let writes = 0;
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      writes += 1;
      store.set(k, v);
    },
  };
  assert.equal(readPerfMode(mockStorage), "auto");
  assert.equal(readSidebarMode(mockStorage), "compact");
  assert.equal(writes, 0);

  assert.equal(resolveEffectivePerfMode("auto", { isMobile: true }), "lite");
  assert.equal(resolveEffectivePerfMode("auto", { isMobile: false }), "full");
  assert.equal(
    isMobilePerfViewport(
      { innerWidth: 980, matchMedia: () => ({ matches: false }) },
      { documentElement: { dataset: { dengtaForceMobile: "true" } } },
    ),
    true,
  );

  writePerfMode("lite", mockStorage);
  writeSidebarMode("all", mockStorage);
  assert.equal(store.get(PERF_MODE_STORAGE_KEY), "lite");
  assert.equal(store.get(SIDEBAR_MODE_STORAGE_KEY), "all");

  const fakeDoc = { documentElement: { dataset: {} } };
  applyPerfModeToDocument("lite", fakeDoc);
  assert.equal(fakeDoc.documentElement.dataset.dengtaPerfMode, "lite");
});

test("createScopedRequestController uses AbortError name, blocks cross-scope getCache, evicts old scope on switch, and supports StrictMode activate()", async () => {
  const ctrl = createScopedRequestController({ initialScope: "acctA:comp1", maxEntriesPerScope: 2 });
  assert.equal(ctrl.setCache("k1", "secret-A"), true);
  assert.equal(ctrl.setCache("k2", "secret-A2"), true);
  assert.equal(ctrl.setCache("k3", "secret-A3"), true);
  assert.equal(ctrl.getCache("k1"), undefined);
  assert.equal(ctrl.getCache("k3"), "secret-A3");

  let abortReason = null;
  let releasePending;
  const pendingPromise = ctrl.run(
    ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          abortReason = signal.reason;
        });
        releasePending = () => resolve("stale-account-A-data");
      }),
    { key: "history", replace: true },
  );
  assert.equal(ctrl.activeCount, 1);

  // Switch scope -> aborts with standard AbortError name & blocks cross-scope getCache
  assert.equal(ctrl.setScope("acctB:comp2"), true);
  assert.equal(abortReason?.name, "AbortError");
  assert.equal(abortReason?.code, "scope_stale");
  assert.equal(ctrl.getCache("k3"), undefined);
  assert.equal(ctrl.getCache("k3", { scope: "acctA:comp1" }), undefined);
  assert.equal(ctrl.setCache("k3", "poison", { scope: "acctA:comp1" }), false);

  releasePending();
  const res = await pendingPromise;
  assert.equal(res.ok, false);
  assert.equal(res.stale, true);

  // StrictMode dispose -> activate cycle keeps controller alive
  ctrl.dispose();
  assert.equal((await ctrl.run(async () => "dead")).stale, true);
  ctrl.activate();
  const revived = await ctrl.run(async ({ scopeKey }) => `revived:${scopeKey}`);
  assert.equal(revived.ok, true);
  assert.equal(revived.value, "revived:acctB:comp2");

  // seedInitialHistory rejects mismatched explicit scope
  setChatHistoryCacheScope("scope-new");
  assert.equal(seedInitialHistory("s1", [{ id: "m1", content: "old" }], { scope: "scope-old" }), false);
  assert.equal(peekCachedHistory("s1"), null);
  assert.equal(seedInitialHistory("s1", [{ id: "m1", content: "new" }], { scope: "scope-new" }), true);
  assert.equal(peekCachedHistory("s1")?.[0]?.content, "new");
});

test("useAppShellPreferences survives React 19 <StrictMode> double-invocation and keeps scopedRequest active", async () => {
  let latest = null;
  function Probe({ scopeKey }) {
    latest = useAppShellPreferences({ scopeKey });
    return React.createElement("div", null, latest.effectivePerfMode);
  }
  let tree;
  await act(async () => {
    tree = TestRenderer.create(
      React.createElement(StrictMode, null, React.createElement(Probe, { scopeKey: "u1:c1" })),
    );
  });
  try {
    const runRes = await latest.scopedRequest.run(async ({ scopeKey }) => `ok:${scopeKey}`);
    assert.equal(runRes.ok, true);
    assert.equal(runRes.value, "ok:u1:c1");
  } finally {
    await act(async () => tree.unmount());
  }
});

test("FeatureNavigation compact mode collapses Labs by default, auto-opens on Labs activeView without permanently destroying compact mode, and ThemeStudio renders both selectors", async () => {
  const store = new Map();
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k),
    },
  });
  if (!globalThis.document) {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        documentElement: { dataset: {} },
        addEventListener() {},
        removeEventListener() {},
      },
    });
  }
  const sampleItems = [
    { id: "chat", label: "聊天", icon: "C" },
    { id: "agent-studio", label: "AI 工作台·剪映", icon: "A" },
  ];
  let tree;
  try {
    await act(async () => {
      tree = TestRenderer.create(
        React.createElement(FeatureNavigation, {
          items: sampleItems,
          activeView: "chat",
          historyScope: "u1:c1",
          navigationMode: "compact",
          onNavigationModeChange: () => {},
        }),
      );
    });
    const findLabsSection = () =>
      tree.root.find((n) => n.type === "section" && String(n.props.className || "").includes("is-labs-group"));
    assert.ok(findLabsSection().props.className.includes("is-collapsed"));
    assert.equal(store.size, 0);

    // Navigate to Labs view -> opens cleanly WITHOUT permanently writing labs=false
    await act(async () => {
      tree.update(
        React.createElement(FeatureNavigation, {
          items: sampleItems,
          activeView: "agent-studio",
          historyScope: "u1:c1",
          navigationMode: "compact",
          onNavigationModeChange: () => {},
        }),
      );
    });
    assert.ok(!findLabsSection().props.className.includes("is-collapsed"));

    // Returning to chat re-collapses Labs automatically
    await act(async () => {
      tree.update(
        React.createElement(FeatureNavigation, {
          items: sampleItems,
          activeView: "chat",
          historyScope: "u1:c1",
          navigationMode: "compact",
          onNavigationModeChange: () => {},
        }),
      );
    });
    assert.ok(findLabsSection().props.className.includes("is-collapsed"));

    // M2 regression: manually collapsing an active Labs group, leaving to chat,
    // and returning to that Labs view must re-expand Labs cleanly.
    await act(async () => {
      tree.update(
        React.createElement(FeatureNavigation, {
          items: sampleItems,
          activeView: "agent-studio",
          historyScope: "u1:c1",
          navigationMode: "compact",
          onNavigationModeChange: () => {},
        }),
      );
    });
    assert.ok(!findLabsSection().props.className.includes("is-collapsed"));
    const labsToggleBtn = findLabsSection().findByProps({ className: "feature-navigation-group-toggle" });
    await act(async () => labsToggleBtn.props.onClick());
    assert.ok(findLabsSection().props.className.includes("is-collapsed"));
    await act(async () => {
      tree.update(
        React.createElement(FeatureNavigation, {
          items: sampleItems,
          activeView: "chat",
          historyScope: "u1:c1",
          navigationMode: "compact",
          onNavigationModeChange: () => {},
        }),
      );
    });
    await act(async () => {
      tree.update(
        React.createElement(FeatureNavigation, {
          items: sampleItems,
          activeView: "agent-studio",
          historyScope: "u1:c1",
          navigationMode: "compact",
          onNavigationModeChange: () => {},
        }),
      );
    });
    assert.ok(!findLabsSection().props.className.includes("is-collapsed"));

    // Regression: collapsing a core group, entering an unrelated search query,
    // switching activeView into that collapsed group, then clearing search must
    // auto-expand the destination group instead of trapping activeView in inert.
    const sampleCoreItems = [
      { id: "chat", label: "聊天", icon: "C" },
      { id: "music", label: "一起听 · 同步", icon: "M" },
      { id: "agent-studio", label: "AI 工作台·剪映", icon: "A" },
    ];
    await act(async () => {
      tree.update(
        React.createElement(FeatureNavigation, {
          items: sampleCoreItems,
          activeView: "chat",
          historyScope: "u1:c1",
          navigationMode: "compact",
          onNavigationModeChange: () => {},
        }),
      );
    });
    const nodeText = (node) => {
      if (typeof node === "string") return node;
      if (!node || !Array.isArray(node.children)) return "";
      return node.children.map(nodeText).join("");
    };
    const mediaToggle = tree.root.find(
      (n) => n.type === "button" && n.props.className === "feature-navigation-group-toggle" && nodeText(n).includes("记忆与影音"),
    );
    await act(async () => mediaToggle.props.onClick());
    const searchInput = tree.root.findByProps({ type: "search" });
    await act(async () => searchInput.props.onChange({ target: { value: "剪映" } }));
    await act(async () => {
      tree.update(
        React.createElement(FeatureNavigation, {
          items: sampleCoreItems,
          activeView: "music",
          historyScope: "u1:c1",
          navigationMode: "compact",
          onNavigationModeChange: () => {},
        }),
      );
    });
    await act(async () => searchInput.props.onChange({ target: { value: "" } }));
    const mediaSection = tree.root.find(
      (n) => n.type === "section" && nodeText(n).includes("记忆与影音"),
    );
    assert.ok(!String(mediaSection.props.className || "").includes("is-collapsed"));

    // Regression: simultaneous historyScope + activeView change never leaks prior account collapse map
    const prevKey = "dengta_feature_groups_collapsed:u1:c1";
    store.set(prevKey, JSON.stringify({ "日常陪伴": true }));
    await act(async () => {
      tree.update(
        React.createElement(FeatureNavigation, {
          items: sampleCoreItems,
          activeView: "chat",
          historyScope: "u2:c2",
          navigationMode: "compact",
          onNavigationModeChange: () => {},
        }),
      );
    });
    assert.equal(store.has("dengta_feature_groups_collapsed:u2:c2"), false);

    // M2 regression: switching historyScope while manually folding Labs never bleeds into new scope
    await act(async () => {
      tree.update(
        React.createElement(FeatureNavigation, {
          items: sampleCoreItems,
          activeView: "agent-studio",
          historyScope: "u1:c1",
          navigationMode: "compact",
          onNavigationModeChange: () => {},
        }),
      );
    });
    const labsSectionA = tree.root.find((n) => n.type === "section" && String(n.props.className || "").includes("is-labs-group"));
    const labsToggleA = labsSectionA.findByProps({ className: "feature-navigation-group-toggle" });
    await act(async () => labsToggleA.props.onClick());
    assert.ok(
      tree.root
        .find((n) => n.type === "section" && String(n.props.className || "").includes("is-labs-group"))
        .props.className.includes("is-collapsed"),
    );
    await act(async () => {
      tree.update(
        React.createElement(FeatureNavigation, {
          items: sampleCoreItems,
          activeView: "agent-studio",
          historyScope: "u2:c2",
          navigationMode: "compact",
          onNavigationModeChange: () => {},
        }),
      );
    });
    assert.ok(
      !tree.root
        .find((n) => n.type === "section" && String(n.props.className || "").includes("is-labs-group"))
        .props.className.includes("is-collapsed"),
    );
    await act(async () => tree.unmount());

    // M2 regression: initial mount with pre-persisted collapsed core group auto-expands activeView out of inert
    store.set("dengta_feature_groups_collapsed:u3:c3", JSON.stringify({ "日常陪伴": true }));
    await act(async () => {
      tree = TestRenderer.create(
        React.createElement(FeatureNavigation, {
          items: sampleCoreItems,
          activeView: "chat",
          historyScope: "u3:c3",
          navigationMode: "compact",
          onNavigationModeChange: () => {},
        }),
      );
    });
    const dailySection = tree.root.find((n) => n.type === "section" && nodeText(n).includes("日常陪伴"));
    assert.ok(!String(dailySection.props.className || "").includes("is-collapsed"));
    const dailyItems = dailySection.findByProps({ className: "feature-navigation-group-items" });
    assert.equal(dailyItems.props.inert, undefined);
    await act(async () => tree.unmount());

    // ThemeStudio renders both selectors cleanly
    let perfSelected = "";
    let sidebarSelected = "";
    await act(async () => {
      tree = TestRenderer.create(
        React.createElement(ThemeStudio, {
          preferences: { preset: "warm-paper", appearance: "auto", cardOpacity: 0.18, background: "auto" },
          updateTheme: () => {},
          chatSkinPreferences: {},
          updateChatSkin: () => {},
          perfMode: "auto",
          effectivePerfMode: "lite",
          updatePerfMode: (v) => { perfSelected = v; },
          sidebarMode: "compact",
          updateSidebarMode: (v) => { sidebarSelected = v; },
        }),
      );
    });
    const perfSelect = tree.root.findByProps({ "aria-label": "轻享流畅模式" });
    const sidebarSelect = tree.root.findByProps({ "aria-label": "侧边栏菜单展示" });
    await act(async () => {
      perfSelect.props.onChange({ target: { value: "full" } });
      sidebarSelect.props.onChange({ target: { value: "all" } });
    });
    assert.equal(perfSelected, "full");
    assert.equal(sidebarSelected, "all");
    await act(async () => tree.unmount());
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
    else delete globalThis.localStorage;
    if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
    else delete globalThis.document;
  }
});
