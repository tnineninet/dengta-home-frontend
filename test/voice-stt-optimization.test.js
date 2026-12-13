import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  VOICE_AUDIO_BITRATE_BPS,
  buildVoiceCaptureConstraints,
  buildVoiceRecorderOptions,
  buildVoiceTurnFormData,
  cleanDictatedText,
  createVoiceLevelMonitor,
  formatVoiceLevelMeter,
} from "../src/voice.js";

test("voice capture uses mono 16kHz ideal constraints and 32kbps opus bitrate", () => {
  const constraints = buildVoiceCaptureConstraints();
  assert.equal(constraints.video, false);
  assert.equal(constraints.audio.channelCount.ideal, 1);
  assert.equal(constraints.audio.sampleRate.ideal, 16_000);
  assert.equal(constraints.audio.echoCancellation, true);
  assert.equal(constraints.audio.noiseSuppression, true);
  assert.equal(constraints.audio.autoGainControl, true);

  class FakeRecorder {
    static isTypeSupported(mime) {
      return mime === "audio/webm;codecs=opus";
    }
  }
  const options = buildVoiceRecorderOptions(FakeRecorder);
  assert.equal(options.mimeType, "audio/webm;codecs=opus");
  assert.equal(options.audioBitsPerSecond, VOICE_AUDIO_BITRATE_BPS);
  assert.equal(VOICE_AUDIO_BITRATE_BPS, 32_000);
});

test("createVoiceLevelMonitor detects silent vs active microphone and degrades cleanly without AudioContext", async () => {
  function makeMockAudioContext(sampleValue) {
    return class MockAudioContext {
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} };
      }
      createAnalyser() {
        return {
          fftSize: 512,
          getByteTimeDomainData(buf) {
            buf.fill(sampleValue);
          },
        };
      }
      close() {
        return Promise.resolve();
      }
    };
  }

  const levels = [];
  const silentMonitor = createVoiceLevelMonitor(
    {},
    {
      AudioContextImpl: makeMockAudioContext(128),
      intervalMs: 60,
      onLevel: (level) => levels.push(level),
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 210));
  const silentResult = silentMonitor.stop();
  assert.equal(silentResult.isSilent, true);
  assert.ok(silentResult.sampleCount >= 3);
  assert.equal(silentResult.peakRms, 0);
  assert.ok(levels.length >= 1);

  const activeMonitor = createVoiceLevelMonitor(
    {},
    {
      AudioContextImpl: makeMockAudioContext(168),
      intervalMs: 60,
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 210));
  const activeResult = activeMonitor.stop();
  assert.equal(activeResult.isSilent, false);
  assert.ok(activeResult.peakRms > 0.2);

  const unavailableMonitor = createVoiceLevelMonitor(
    {},
    { AudioContextImpl: undefined },
  );
  assert.equal(unavailableMonitor.stop().isSilent, false);
});

test("formatVoiceLevelMeter, cleanDictatedText, and optional client_transcript FormData field work cleanly", () => {
  assert.equal(formatVoiceLevelMeter(0), "▁····");
  assert.equal(formatVoiceLevelMeter(1), "▁▂▃▅▇");
  assert.equal(cleanDictatedText("帮 我 搜 一 下 MCP 工 具 。"), "帮我搜一下 MCP 工具。");

  const withTranscript = buildVoiceTurnFormData({
    blob: new Blob(["audio"], { type: "audio/webm" }),
    clientTranscript: "帮 我 开 台 灯",
  });
  assert.equal(withTranscript.get("client_transcript"), "帮我开台灯");

  const withoutTranscript = buildVoiceTurnFormData({
    blob: new Blob(["audio"], { type: "audio/webm" }),
  });
  assert.equal(withoutTranscript.get("client_transcript"), null);
});

test("McpDeviceCenter includes the in-app Voice-MCP tutorial and 3-layer proof checklist", () => {
  const source = fs.readFileSync(
    new URL("../src/McpDeviceCenter.jsx", import.meta.url),
    "utf8",
  );
  assert.match(source, /语音接入 MCP 教程/);
  assert.match(source, /supergateway/);
  assert.match(source, /cloudflared/);
  assert.match(source, /设备操作回执/);
  assert.match(source, /mcp_actions/);
  assert.match(source, /voice_metrics\.stt_ms/);
});
