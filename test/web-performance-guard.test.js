import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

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
