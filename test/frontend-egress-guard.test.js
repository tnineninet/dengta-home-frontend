import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

function read(relativePath) {
  return fs.readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");
}

function exists(relativePath) {
  return fs.existsSync(new URL(`../${relativePath}`, import.meta.url));
}

test("Studio Lighthouse appearance redesign is completely rolled back while preserving auth hints in auth.css", () => {
  assert.equal(exists("src/StudioLighthouseRail.jsx"), false, "StudioLighthouseRail.jsx must be removed");
  assert.equal(exists("src/studio-lighthouse.css"), false, "studio-lighthouse.css must be removed");
  assert.equal(exists("src/studio-lighthouse-auth.css"), false, "studio-lighthouse-auth.css must be removed");

  const app = read("src/App.jsx");
  const authGate = read("src/AuthGate.jsx");
  const authCss = read("src/auth.css");

  assert.doesNotMatch(app, /StudioLighthouseRail|studio-lighthouse\.css|data-studio-shell|data-studio-rail/);
  assert.doesNotMatch(authGate, /studio-lighthouse-auth\.css|auth-lighthouse-stage|STUDIO LIGHTHOUSE/);

  // 5c0ed37 auth resilience styles must live in original auth.css
  assert.match(authCss, /\.auth-inline-hint\s*\{/);
  assert.match(authCss, /\.auth-diag-hint\.is-quota\s*\{/);
  assert.match(authCss, /\.auth-check-result\.auth-check-quota\s*\{/);
});

test("Frontend background polling cadences stay Supabase-egress-safe and pause in hidden tabs", () => {
  const app = read("src/App.jsx");
  const companionStatus = read("src/CompanionStatus.jsx");

  const pushIntervalMatch = app.match(/const PUSH_POLL_INTERVAL_MS = ([^;]+);/);
  assert.ok(pushIntervalMatch, "PUSH_POLL_INTERVAL_MS constant must exist");
  assert.ok(
    Function(`return (${pushIntervalMatch[1]})`)() >= 60_000,
    "PUSH_POLL_INTERVAL_MS must be >= 60s",
  );

  const momentsIntervalMatch = app.match(/const MOMENTS_POLL_INTERVAL_MS = ([^;]+);/);
  assert.ok(momentsIntervalMatch, "MOMENTS_POLL_INTERVAL_MS constant must exist");
  assert.ok(
    Function(`return (${momentsIntervalMatch[1]})`)() >= 60_000,
    "MOMENTS_POLL_INTERVAL_MS must be >= 60s",
  );

  const chronosIntervalMatch = app.match(/const CHRONOS_HEARTBEAT_INTERVAL_MS = ([^;]+);/);
  assert.ok(chronosIntervalMatch, "CHRONOS_HEARTBEAT_INTERVAL_MS constant must exist");
  assert.ok(
    Function(`return (${chronosIntervalMatch[1]})`)() >= 3 * 60_000,
    "CHRONOS_HEARTBEAT_INTERVAL_MS must be >= 3 minutes (computeNextChronosHeartbeatDelayMs still aligns upcoming alarms)",
  );

  const funActiveMatch = app.match(/const FUN_LABS_ACTIVE_POLL_INTERVAL_MS = ([^;]+);/);
  const funIdleMatch = app.match(/const FUN_LABS_IDLE_POLL_INTERVAL_MS = ([^;]+);/);
  assert.ok(funActiveMatch && funIdleMatch, "FUN_LABS active/idle poll constants must exist");
  assert.ok(Function(`return (${funActiveMatch[1]})`)() >= 3 * 60_000);
  assert.ok(Function(`return (${funIdleMatch[1]})`)() >= 10 * 60_000);

  // pollPushMessages MUST skip network calls when the browser tab is hidden
  const pollPushBlock = app.match(/async function pollPushMessages\(\)\s*\{[\s\S]*?const since =/)?.[0] || "";
  assert.match(
    pollPushBlock,
    /document\.visibilityState === "hidden"/,
    "pollPushMessages must pause while tab is hidden to prevent overnight background polling egress",
  );

  // CompanionStatus xinchao poll must be >= 3 minutes
  const xinchaoTimerMatch = companionStatus.match(/timer = window\.setInterval\(load,\s*([^)]+)\);/);
  assert.ok(xinchaoTimerMatch, "CompanionStatus xinchao poll timer must exist");
  assert.ok(
    Function(`return (${xinchaoTimerMatch[1]})`)() >= 3 * 60_000,
    "CompanionStatus /api/v2/xinchao/state poll interval must be >= 3 minutes",
  );
});
