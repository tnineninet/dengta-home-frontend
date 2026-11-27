import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildStreamChatFormData } from "../src/api.js";

const SRC = path.resolve(import.meta.dirname, "..", "src");

test("P0-11: buildStreamChatFormData forwards nursery_overhear_paused cleanly", () => {
  const entries = [];
  class FakeFormData {
    append(k, v) { entries.push([k, v]); }
  }
  buildStreamChatFormData({ message: "hi", nursery_overhear_paused: true }, FakeFormData);
  assert.ok(entries.some(([k, v]) => k === "nursery_overhear_paused" && v === "true"));

  const entriesDefault = [];
  class FakeFormData2 {
    append(k, v) { entriesDefault.push([k, v]); }
  }
  buildStreamChatFormData({ message: "hi" }, FakeFormData2);
  assert.ok(entriesDefault.some(([k, v]) => k === "nursery_overhear_paused" && v === "false"));
});

test("P0-3/P0-4/P0-7/P1-3: App.jsx fixes native mic permission payload, screen slot race, weather account key, and DLNA settings tab", () => {
  const app = fs.readFileSync(path.join(SRC, "App.jsx"), "utf8");
  assert.doesNotMatch(app, /requestNativeMediaPermissions\(\{\s*audio:\s*true\s*\}\)/);
  assert.match(app, /requestNativeMediaPermissions\(\{\s*microphone:\s*true\s*\}\)/);
  assert.match(app, /!livePerceptionSnapshotRef\.current\?\.screen_active/);
  assert.match(app, /<AmbientContextBadge\s+key=\{accountStorageScope\}/);
  assert.match(app, /<MusicStudio[\s\S]{0,160}onLocalPlaybackChange=\{onLocalPlaybackChange\}/);
  assert.match(app, /isVoiceBusy=\{isVoiceInputBusy \|\| localSpeechListening\}/);
});

test("P0-5/P0-6: LivePerceptionBar attaches camera while typing, pauses mic on voice busy, and gates VAD on voiceServiceAvailable", () => {
  const src = fs.readFileSync(path.join(SRC, "LivePerceptionBar.jsx"), "utf8");
  assert.match(src, /if \(cameraLive && cameraStreamRef\.current\)\s*\{\s*attachCameraStream\(cameraStreamRef\.current\)/);
  assert.match(src, /if \(isAiSpeaking \|\| isVoiceBusy\)/);
  assert.match(src, /voiceServiceAvailableRef\.current &&[\s\S]{0,80}isVadRecordingSupported\(\)/);
  assert.match(src, /let disposed = false;\s*let appStateHandle = null;/);
});

test("P0-9/P1-6: built-in-now-playing does not assign read-only audio.ended and uses UTC+8 for NetEase timestamps", () => {
  const src = fs.readFileSync(path.join(SRC, "built-in-now-playing.js"), "utf8");
  assert.doesNotMatch(src, /\.ended\s*=\s*false/);
  assert.match(src, /Number\(match\[4\]\)\s*-\s*8/);
});

test("P0-14/P0-15/P0-16/P1-6: XHub, Chronos, AiProviderCenter, McpDeviceCenter, CompanionCreativeStudio, CottonDesktopPet fixes hold", () => {
  const xhub = fs.readFileSync(path.join(SRC, "XHub.jsx"), "utf8");
  assert.match(xhub, /safeReadOnlyTools/);
  assert.match(xhub, /connection\.last_checked_at \|\| connection\.last_tested_at/);

  const chronos = fs.readFileSync(path.join(SRC, "chronos-client.js"), "utf8");
  assert.match(chronos, /s\?\.enabled === false \|\| !s\?\.next_fire_at/);

  const aiProv = fs.readFileSync(path.join(SRC, "AiProviderCenter.jsx"), "utf8");
  assert.match(aiProv, /临时探测接口/);

  const mcp = fs.readFileSync(path.join(SRC, "McpDeviceCenter.jsx"), "utf8");
  assert.match(mcp, /connection\.last_status === "error" \? "连接失败"/);

  const creative = fs.readFileSync(path.join(SRC, "CompanionCreativeStudio.jsx"), "utf8");
  assert.match(creative, /setExpandedPromptId\(data\.artwork\.id\);\s*setPromptDrafts/);

  const pet = fs.readFileSync(path.join(SRC, "CottonDesktopPet.jsx"), "utf8");
  assert.match(pet, /const visit = readPetState\(petLocalStorage\(\), storageKey\);\s*latestVisitRef\.current = visit;/);
});
