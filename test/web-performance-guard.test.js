import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import TestRenderer from "react-test-renderer";
import { createServer } from "vite";

function read(relativePath) {
  return fs.readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");
}

test("full-viewport glass dome and scrolling bubbles/cards do not stack live backdrop-filter passes", () => {
  const sunGlassUi = read("src/sun-glass-ui.css");
  const indexCss = read("src/index.css");
  const appleHigh = read("src/apple-high.css");
  const lumenSky = read("src/lumen-sky.css");

  const domeBlock = sunGlassUi.match(/\.celestial-glass-dome\s*\{[\s\S]*?\n\}/)?.[0] || "";
  assert.ok(domeBlock.length > 0, ".celestial-glass-dome block must exist");
  assert.doesNotMatch(domeBlock, /backdrop-filter\s*:/, "full-viewport glass dome must not run a live full-screen backdrop-filter over video/canvases");

  const multiSentence = indexCss.match(/\.message-bubble--multi \.chat-sentence\s*\{[\s\S]*?\n\}/)?.[0] || "";
  assert.ok(multiSentence.length > 0);
  assert.doesNotMatch(multiSentence, /backdrop-filter\s*:/, "multi-bubble sentences must not allocate per-sentence GPU blur surfaces");
  const multiInner = indexCss.match(/\.message-bubble--multi \.chat-sentence-inner\s*\{[\s\S]*?\n\}/)?.[0] || "";
  assert.doesNotMatch(multiInner, /mix-blend-mode\s*:\s*difference/);

  const settingsCardBlocks = [...appleHigh.matchAll(/\.settings-sheet \.settings-card\s*\{[\s\S]*?\n\}/g)].map((m) => m[0]);
  assert.ok(settingsCardBlocks.length >= 2);
  for (const block of settingsCardBlocks) {
    assert.doesNotMatch(block, /backdrop-filter\s*:\s*blur\(/, "scrolling settings cards must not blur on every scroll frame");
  }

  assert.doesNotMatch(
    lumenSky,
    /\.celestial-backdrop\.celestial-prototype-sky\s*\{[^}]*will-change\s*:/,
    "sky layers must only allocate will-change compositor textures while actively time-scrubbing",
  );
});

test("backdrop lifecycle avoids subtree MutationObserver storm and clear-daytime canvas clearRect churn", () => {
  const coastLifecycle = read("src/coast-video-lifecycle.js");
  const backdrop = read("src/CelestialBackdrop.jsx");
  const chatBg = read("src/ChatBackground.jsx");

  assert.doesNotMatch(
    coastLifecycle,
    /observe\(applicationRoot,\s*\{[^}]*subtree:\s*true/,
    "coast video lifecycle must not attach a subtree MutationObserver across the entire .app-shell DOM",
  );
  assert.match(coastLifecycle, /dengta:private-chat-background-change/);
  assert.match(chatBg, /dengta:private-chat-background-change/);
  assert.match(backdrop, /starsHasPaint/);
  assert.match(backdrop, /cloudsHasPaint/);
  assert.match(backdrop, /weatherHasPaint/);
});

test("ChatTranscript keeps callback props stable for React.memo and SmartTooltip avoids listener churn", () => {
  const transcript = read("src/ChatTranscript.jsx");
  const tooltip = read("src/SmartTooltip.jsx");

  assert.match(transcript, /useLatestCallback\(onOpenProviderSettings\)/);
  assert.match(transcript, /useLatestCallback\(onTextImpactAvatarHit\)/);
  assert.match(transcript, /const ChatTranscript = memo\(/);
  assert.match(tooltip, /const activeRef = useRef\(null\)/);
  assert.match(tooltip, /\}, \[setReference\]\);/);
});

test("CottonPet and CottonDesktopPet eliminate pointermove layout thrash and CSS drop-shadow over live WebGL", () => {
  const desktopPet = read("src/CottonDesktopPet.jsx");
  const petRuntime = read("src/cotton/pet-runtime.js");
  const petCss = read("src/cotton-pet.css");
  const desktopCss = read("src/cotton-desktop-pet.css");

  assert.doesNotMatch(
    desktopPet,
    /wrapRef\.current\.getBoundingClientRect\(\)/,
    "window pointermove gaze handler must use cached posRef instead of synchronous DOM layout reads",
  );
  assert.match(desktopPet, /floating:\s*true/);
  assert.match(petRuntime, /visibilityObserver\?\.disconnect\(\)/);
  assert.match(petRuntime, /stateSignature\(/);
  assert.doesNotMatch(petCss, /\.cotton-stage canvas\s*\{[^}]*filter:\s*drop-shadow/s);
  assert.doesNotMatch(desktopCss, /filter:\s*drop-shadow/);
});

test("Tier 1 GPU liberation eliminates full-viewport sky blurs, blur keyframes, and default masked video decode", () => {
  const sunGlassUi = read("src/sun-glass-ui.css");
  const sunGlassChat = read("src/sun-glass-chat.css");
  const polish = read("src/settings-media-polish.css");
  const studioCss = read("src/studio-lighthouse.css");
  const backdrop = read("src/CelestialBackdrop.jsx");

  for (const selector of [
    /\.celestial-prototype-sky \.celestial-milky-way\s*\{[\s\S]*?\n\}/,
    /\.celestial-chromatic-light\s*\{[\s\S]*?\n\}/,
    /\.celestial-sunset-glow\s*\{[\s\S]*?\n\}/,
    /\.celestial-prototype-sky \.celestial-aura\s*\{[\s\S]*?\n\}/,
  ]) {
    const block = sunGlassUi.match(selector)?.[0] || "";
    assert.ok(block.length > 0, `expected block matching ${selector}`);
    assert.doesNotMatch(block, /filter:\s*blur\(/, `sky layer must not allocate full-viewport GPU blur buffer: ${selector}`);
  }
  assert.doesNotMatch(polish, /\.celestial-chromatic-light[\s\S]*?filter:\s*blur\(/);

  const breatheBlock = sunGlassChat.match(/@keyframes sun-glass-rainbow-breathe\s*\{[\s\S]*?\n\}/)?.[0] || "";
  assert.ok(breatheBlock.length > 0, "@keyframes sun-glass-rainbow-breathe must stay defined");
  assert.doesNotMatch(breatheBlock, /filter:\s*blur\(/, "infinite rainbow breathe animation must be compositor-only (no per-frame blur)");

  assert.match(backdrop, /dengta:coast-video-enabled:v1/);
  assert.match(backdrop, /reducedMotion=\{reduceMotion \|\| lowPower \|\| !coastVideoEnabled\}/);
  assert.match(backdrop, /const shrinkCanvas =/);
  assert.match(studioCss, /\.companion-status::before\s*\{[\s\S]*?animation:\s*none !important;/);
  assert.match(studioCss, /\.xinchao-capsule-petal\s*\{[\s\S]*?box-shadow:\s*none !important;/);
});

test("Tier 2 typing isolation keeps App.jsx free of per-keystroke re-renders and memoizes heavy shells", () => {
  const app = read("src/App.jsx");
  const draftHook = read("src/use-chat-draft.js");
  const featureNav = read("src/FeatureNavigation.jsx");
  const desktopPet = read("src/CottonDesktopPet.jsx");
  const rainbowMark = read("src/RainbowAgentMark.jsx");

  assert.match(draftHook, /export function useChatDraftStore\(/);
  assert.match(draftHook, /export function useChatDraftTextWhen\(/);
  assert.match(app, /useChatDraftStore\(accountStorageScope,\s*companionScope,\s*activeSessionId\)/);
  assert.match(app, /messageDraftStore\.subscribe\(/);

  const textareaBlock = app.match(/<textarea\s+ref=\{messageInputRef\}[\s\S]*?\/>/)?.[0] || "";
  assert.ok(textareaBlock.length > 0);
  assert.doesNotMatch(textareaBlock, /value=\{message\}/, "composer textarea must stay uncontrolled and synced via draftStore to prevent full App re-renders per keystroke");

  assert.match(featureNav, /export default memo\(FeatureNavigation\)/);
  assert.match(desktopPet, /const CottonDesktopPet = memo\(/);
  assert.match(rainbowMark, /export default memo\(RainbowAgentMark\)/);
});

test("useChatDraftStore triggers zero host re-renders on characters 2..20 while keeping Send and Retry reactive", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const storageMap = new Map();
  const mockStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
  };
  globalThis.window = Object.assign(new EventTarget(), { localStorage: mockStorage });
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });

  const vite = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    appType: "custom",
    logLevel: "silent",
    server: { middlewareMode: true },
  });
  let tree;
  try {
    const { useChatDraftStore, useChatDraftTextWhen } = await vite.ssrLoadModule("/src/use-chat-draft.js");
    let renders = 0;
    let latest;
    function Host({ retryPending = false }) {
      renders += 1;
      const draft = useChatDraftStore("acct-perf", "comp-perf", "sess-1");
      const retryText = useChatDraftTextWhen(draft.store, retryPending);
      latest = { ...draft, retryText };
      return React.createElement("div", null, `${draft.hasText}|${retryText}`);
    }
    await act(async () => {
      tree = TestRenderer.create(React.createElement(Host, { retryPending: false }));
    });
    assert.equal(renders, 1);
    assert.equal(latest.hasText, false);

    // Character 1: empty -> non-empty flips hasText once (enables Send button)
    await act(async () => latest.set("h"));
    assert.equal(renders, 2);
    assert.equal(latest.hasText, true);

    // Characters 2..20: ZERO host re-renders!
    const phrase = "hello smooth world!!";
    for (let i = 2; i <= phrase.length; i += 1) {
      await act(async () => latest.set(phrase.slice(0, i)));
    }
    assert.equal(renders, 2, "typing characters 2..20 must cause ZERO host component re-renders");
    assert.equal(latest.getSnapshot(), phrase);
    assert.equal(latest.retryText, "");

    // Retry mode enabled: retryText reflects live draft
    await act(async () => tree.update(React.createElement(Host, { retryPending: true })));
    assert.equal(latest.retryText, phrase);
    await act(async () => latest.set("edited retry"));
    assert.equal(latest.retryText, "edited retry");

    // Clearing draft flips hasText back to false
    await act(async () => tree.update(React.createElement(Host, { retryPending: false })));
    await act(async () => latest.set(""));
    assert.equal(latest.hasText, false);
    assert.equal(latest.getSnapshot(), "");

    await act(async () => tree.unmount());
    tree = null;
  } finally {
    if (tree) await act(async () => tree.unmount());
    await vite.close();
    globalThis.window = origWindow;
    globalThis.document = origDocument;
  }
});
