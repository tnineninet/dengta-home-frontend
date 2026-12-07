import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

function read(relativePath) {
  return fs.readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");
}

test("Studio Lighthouse Editorial rail, account-scoped drawer persistence & ARIA contracts", () => {
  const app = read("src/App.jsx");
  const rail = read("src/StudioLighthouseRail.jsx");

  assert.match(app, /import StudioLighthouseRail from "\.\/StudioLighthouseRail\.jsx"/);
  assert.match(app, /import "\.\/studio-lighthouse\.css"/);
  assert.match(app, /data-studio-shell="lighthouse"/);
  assert.match(app, /data-studio-rail=\{studioDrawerExpanded \? "expanded" : "collapsed"\}/);
  assert.match(app, /readAccountStorage\(globalThis\.localStorage,\s*"dengta:studio-rail-expanded:v1",\s*accountStorageScope\)/);
  assert.match(app, /writeAccountStorage\(\s*globalThis\.localStorage,\s*"dengta:studio-rail-expanded:v1",\s*accountStorageScope/s);
  assert.match(app, /id="studio-sidebar-drawer"/);
  assert.match(app, /inert=\{\(compactSidebar \? !isSidebarOpen : !studioDrawerExpanded\) \? true : undefined\}/);
  assert.match(app, /if \(compactSidebar\) setIsSidebarOpen\(true\);\s*else setStudioDrawerExpanded\(true\);/);

  for (const [roomId, shortLabel] of [["chat", "客厅"], ["cotton", "棉花"], ["music-studio", "留声"], ["diary", "手账"], ["art", "工坊"]]) {
    assert.match(rail, new RegExp(`id:\\s*"${roomId}"[\\s\\S]*?shortLabel:\\s*"${shortLabel}"`));
  }
  assert.match(rail, /aria-controls=\{drawerId\}/);
  assert.match(rail, /aria-haspopup="dialog"/);
  assert.match(rail, /export function LighthouseEmblem/);
});

test("Studio Lighthouse CSS enforces force-mobile, short-landscape, zero-blur, Day/Night contrast & multi-bubble safety", () => {
  const css = read("src/studio-lighthouse.css");

  // P0-1 & P1-4: force-mobile & short landscape isolation
  assert.match(css, /@media \(min-width: 821px\) and \(min-height: 561px\)/);
  assert.match(css, /html\[data-dengta-force-mobile="true"\] \.sl-rail\s*\{\s*display:\s*none !important;/);
  assert.match(css, /:root:not\(\[data-dengta-force-mobile="true"\]\) \.app-shell\[data-studio-shell="lighthouse"\]\[data-studio-rail="collapsed"\] > \.sidebar/);

  // P0-3: Expanded desktop Day sidebar contrast for account & session items
  assert.match(css, /\.sidebar \.account-menu-trigger/);
  assert.match(css, /\.sidebar \.session-select/);

  // P1-5: Zero live backdrop-filter anywhere in Studio Lighthouse CSS
  assert.doesNotMatch(css, /backdrop-filter:\s*blur\(/, "Studio Lighthouse CSS must never reintroduce live backdrop-filter blur");

  // P1-6: Multi-bubble outer wrapper excluded from single-bubble card chrome
  assert.match(css, /\.message-row\.assistant \.message-bubble:not\(\.message-bubble--multi\)/);

  // P1-7: Semantic alert pills & NowPlaying card preserved, and non-expanded high/low-energy status shell never receives a fixed left offset!
  assert.match(css, /\.sun-glass-liquid-capsule-toggle:not\(\.has-now-playing\)/);
  assert.match(css, /\.di-satellite-pill:not\(\.is-alert\)/);
  assert.match(css, /\.sun-glass-floating-status-shell\.high-energy:not\(\.expanded\)[\s\S]*?left:\s*auto !important;/);
  assert.match(css, /\.main-panel\.view-chat \.chat-presence-stack[\s\S]*?backdrop-filter:\s*none !important;/);

  // P1-8 & P2-12: Night CottonPet close button contrast, WCAG AA muted ink, system/low-data font gate, reduced motion
  assert.match(css, /:root\[data-dengta-appearance="night"\] \.app-shell\[data-studio-shell="lighthouse"\] \.cotton-desktop-menu-trigger\.is-open/);
  assert.match(css, /--sl-ink-muted:\s*#9aa0b0;/);
  assert.match(css, /:root\[data-dengta-font-mode="system"\],\s*html\[data-dengta-low-data="1"\]/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /:root\[data-dengta-reduced-motion="true"\] \.sl-emblem-core/);
});

test("Studio Lighthouse AuthGate fixes mobile overlap, 280px wrap, reduced motion & low-data fonts", () => {
  const auth = read("src/AuthGate.jsx");
  const authCss = read("src/studio-lighthouse-auth.css");

  assert.match(auth, /import "\.\/studio-lighthouse-auth\.css"/);
  assert.match(auth, /className="auth-lighthouse-art"/);
  assert.match(auth, /STUDIO LIGHTHOUSE/);
  assert.match(authCss, /\.auth-scene-meta\s*\{[\s\S]*?flex-wrap:\s*wrap;/);
  assert.match(authCss, /@media \(max-width: 820px\)[\s\S]*?\.auth-page\s*\{\s*display:\s*grid;[\s\S]*?\.auth-scene\s*\{[\s\S]*?position:\s*relative;[\s\S]*?\.auth-scene-copy\s*\{\s*display:\s*grid;[\s\S]*?\.auth-panel\s*\{[\s\S]*?margin-top:\s*0;/);
  assert.match(authCss, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(authCss, /:root\[data-dengta-reduced-motion="true"\] \.auth-beam-sweep/);
});
