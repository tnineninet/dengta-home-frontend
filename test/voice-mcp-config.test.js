import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { buildStreamChatFormData } from "../src/api.js";
import {
  DEFAULT_VOICE_MCP_PROFILE,
  buildVoiceMcpPayload,
  discoverVoiceMcpEndpoint,
  getVoiceMcpConfig,
  normalizeVoiceMcpDraft,
  saveVoiceMcpConfig,
  setConnectionVoiceEnabled,
  testVoiceMcpConfig,
} from "../src/voice-mcp-api.js";

test("voice-mcp-api normalizes drafts without leaking stored credentials and serializes both protocol modes", () => {
  const normalized = normalizeVoiceMcpDraft({
    configured: true,
    enabled: true,
    endpoint: "https://voice.example.com/mcp",
    protocol_mode: "mcp_jsonrpc",
    stt_enabled: true,
    stt_tool: "whisper_stt",
    tts_enabled: true,
    tts_tool: "neural_tts",
    credential: "should-never-persist-in-normalized-draft",
  });
  assert.equal(normalized.credential, "");
  assert.equal(normalized.stt_tool, "whisper_stt");
  assert.equal(normalized.tts_tool, "neural_tts");

  const payloadWithoutCred = buildVoiceMcpPayload({
    ...DEFAULT_VOICE_MCP_PROFILE,
    endpoint: "https://voice.example.com",
    protocol_mode: "http_rest",
    stt_enabled: true,
    stt_path: "/v1/audio/transcriptions",
    stt_model: "whisper-1",
    tts_enabled: true,
    tts_path: "/v1/audio/speech",
  });
  assert.equal(payloadWithoutCred.protocol_mode, "http_rest");
  assert.equal(payloadWithoutCred.stt_path, "/v1/audio/transcriptions");
  assert.equal(payloadWithoutCred.stt_model, "whisper-1");
  assert.equal("credential" in payloadWithoutCred, false);

  const payloadWithCred = buildVoiceMcpPayload({
    ...DEFAULT_VOICE_MCP_PROFILE,
    endpoint: "https://voice.example.com/mcp",
    auth_type: "bearer",
    credential: "tok-live-123",
  });
  assert.equal(payloadWithCred.credential, "tok-live-123");
});

test("voice-mcp-api exercises GET / PUT / discover / test / PATCH /connections/:id routes cleanly", async () => {
  const calls = [];
  const fakeReq = async (path, opts) => {
    calls.push({ path, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
    if (path === "/api/v2/voice-mcp" && opts.method === "GET") {
      return {
        ok: true,
        voice_mcp: { configured: true, enabled: true, endpoint: "https://v.example/mcp" },
        device_connections: [{ id: "dev-1", name: "Lamp", voice_enabled: true }],
      };
    }
    if (path === "/api/v2/voice-mcp/discover") {
      return { ok: true, tools: [{ name: "stt_run" }], suggested_stt_tool: "stt_run" };
    }
    if (path === "/api/v2/voice-mcp" && opts.method === "PUT") {
      return { ok: true, voice_mcp: { configured: true, enabled: true, endpoint: "https://v.example/mcp" } };
    }
    if (path === "/api/v2/voice-mcp/test") {
      return { ok: true, latency_ms: 42, tts_tested: true, sample_audio_bytes: 2048 };
    }
    return { ok: true, connection: { id: "dev-1", voice_enabled: false } };
  };

  const loaded = await getVoiceMcpConfig({ requestImpl: fakeReq });
  assert.equal(loaded.voice_mcp.configured, true);
  assert.equal(loaded.device_connections.length, 1);

  const disc = await discoverVoiceMcpEndpoint({ endpoint: "https://v.example/mcp" }, { requestImpl: fakeReq });
  assert.equal(disc.suggested_stt_tool, "stt_run");

  const saved = await saveVoiceMcpConfig({ endpoint: "https://v.example/mcp", enabled: true }, { requestImpl: fakeReq });
  assert.equal(saved.enabled, true);

  const tested = await testVoiceMcpConfig({ endpoint: "https://v.example/mcp" }, { requestImpl: fakeReq });
  assert.equal(tested.sample_audio_bytes, 2048);

  const patched = await setConnectionVoiceEnabled("dev-1", false, { requestImpl: fakeReq });
  assert.equal(patched.connection.voice_enabled, false);

  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [
      "GET /api/v2/voice-mcp",
      "POST /api/v2/voice-mcp/discover",
      "PUT /api/v2/voice-mcp",
      "POST /api/v2/voice-mcp/test",
      "PATCH /api/v2/voice-mcp/connections/dev-1",
    ],
  );
});

test("buildStreamChatFormData preserves voice_channel only when explicitly enabled", () => {
  const voiceForm = buildStreamChatFormData({ message: "打开台灯", voice_channel: true });
  assert.equal(voiceForm.get("voice_channel"), "true");
  const textForm = buildStreamChatFormData({ message: "普通聊天" });
  assert.equal(textForm.has("voice_channel"), false);
});

test("McpDeviceCenter & App wire Custom Voice-MCP panel, key-rotation recovery, honest feedback, live voice_channel, and zero localStorage", () => {
  const src = fs.readFileSync(new URL("../src/McpDeviceCenter.jsx", import.meta.url), "utf8");
  const appSrc = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  assert.match(src, /自定义语音 MCP 接口/);
  assert.match(src, /允许语音对话调用此设备/);
  assert.match(src, /全链路连通自测/);
  assert.match(src, /handleDiscoverVoiceMcp/);
  assert.match(src, /handleSaveVoiceMcp/);
  assert.match(src, /handleTestVoiceMcp/);
  assert.match(src, /voiceMcp\.id \|\| voiceMcp\.configured/);
  assert.match(src, /needs_reentry/);
  assert.match(src, /expose_in_chat/);
  assert.match(src, /window\.confirm/);
  assert.match(src, /voiceMcpFeedback\.tone === "error" \? "mcp-connection-error" : "mcp-discovery-result"/);
  assert.doesNotMatch(src, /localStorage/);
  assert.match(appSrc, /liveHooks \? \{ voice_channel: true \}/);
});
