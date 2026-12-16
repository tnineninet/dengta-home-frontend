import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { requestLiveTranscribeAudio, requestLiveTtsAudio } from "../src/live-voice-queue.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

test("F-004: sw.js bypasses /supabase/, /api/, Authorization, non-OK HTML, and query-param navigations", () => {
  const sw = fs.readFileSync(path.join(root, "public", "sw.js"), "utf8");
  assert.match(sw, /"\/supabase\/"/);
  assert.match(sw, /"\/api\/"/);
  assert.match(sw, /request\.headers\.has\("authorization"\)/);
  assert.match(sw, /no-store/);
  assert.match(sw, /cache\.put\("\/", copy\)/);
  assert.match(sw, /self\.skipWaiting\(\)/);
  const mainJsx = fs.readFileSync(path.join(root, "src", "main.jsx"), "utf8");
  assert.match(mainJsx, /isNativeCapacitor/);
});

test("F-010 & F-012: LiveVoiceOverlay retains per-recorder flushed chunks and sessionSeqRef generation lock", () => {
  const src = fs.readFileSync(path.join(root, "src", "LiveVoiceOverlay.jsx"), "utf8");
  assert.match(src, /recorderChunksRef/);
  assert.match(src, /sessionSeqRef/);
  assert.match(src, /sttErr\?\.code === "VOICE_EMPTY_TRANSCRIPT"/);
  assert.doesNotMatch(src, /sttErr\?\.code === "VOICE_EMPTY_TRANSCRIPT" \|\| sttErr\?\.status === 422/);
});

test("F-011: requestLiveTranscribeAudio & requestLiveTtsAudio throw request_timeout (not AbortError) on timeout and invalidate 401 session", async () => {
  let invalidated = 0;
  const mockAuth = {
    getRequestContext: async () => ({ accessToken: "tok", companionId: "c1" }),
    invalidateSession: () => { invalidated += 1; },
  };
  const neverFetch = (_url, { signal }) =>
    new Promise((_res, reject) => {
      signal.addEventListener("abort", () => {
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
      });
    });

  await assert.rejects(
    requestLiveTranscribeAudio(new Blob(["abc"], { type: "audio/webm" }), {
      timeoutMs: 25,
      fetchImpl: neverFetch,
      authSession: mockAuth,
    }),
    (err) => err.code === "request_timeout" && err.name !== "AbortError",
  );

  await assert.rejects(
    requestLiveTtsAudio("你好测试", {
      timeoutMs: 25,
      fetchImpl: neverFetch,
      authSession: mockAuth,
    }),
    (err) => err.code === "request_timeout" && err.name !== "AbortError",
  );

  const unauthFetch = async () =>
    new Response(JSON.stringify({ code: "invalid_session", message: "登录已过期" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });

  await assert.rejects(
    requestLiveTranscribeAudio(new Blob(["abc"], { type: "audio/webm" }), {
      fetchImpl: unauthFetch,
      authSession: mockAuth,
    }),
    (err) => err.status === 401,
  );
  assert.equal(invalidated, 1);

  await assert.rejects(
    requestLiveTtsAudio("你好测试", {
      fetchImpl: unauthFetch,
      authSession: mockAuth,
    }),
    (err) => err.status === 401,
  );
  assert.equal(invalidated, 2);
});

test("F-024 & F-025: dark theme Voice-MCP toggles and narrow mobile composer CSS rules exist", () => {
  const indexCss = fs.readFileSync(path.join(root, "src", "index.css"), "utf8");
  assert.match(indexCss, /:root\[data-dengta-appearance="night"\]\s+\.mcp-enable-toggle/);
  const sunGlassCss = fs.readFileSync(path.join(root, "src", "sun-glass-chat.css"), "utf8");
  assert.match(sunGlassCss, /@media\s*\(max-width:\s*480px\)/);
  assert.match(sunGlassCss, /grid-column:\s*1\s*\/\s*-1/);
});
