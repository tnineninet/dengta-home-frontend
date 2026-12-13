import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  VOICE_AUDIO_BITRATE_BPS,
  VOICE_MIN_DURATION_MS,
  VOICE_RECOGNITION_MODES,
  VOICE_RECORDER_TIMESLICE_MS,
  buildVoiceCaptureConstraints,
  buildVoiceRecorderOptions,
  buildVoiceTurnFormData,
  cleanDictatedText,
  createVoiceLevelMonitor,
  formatVoiceLevelMeter,
  normalizeVoiceRecognitionMode,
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

test("low-latency voice constants, mode normalization, and App.jsx parallel pre-upload / non-blocking session refresh hold", () => {
  assert.ok(VOICE_MIN_DURATION_MS <= 450, "Short voice commands like '开灯' should not be rejected");
  assert.ok(VOICE_RECORDER_TIMESLICE_MS <= 100, "MediaRecorder should flush chunks rapidly");
  assert.equal(normalizeVoiceRecognitionMode("fast"), VOICE_RECOGNITION_MODES.fast);
  assert.equal(normalizeVoiceRecognitionMode("cloud"), VOICE_RECOGNITION_MODES.cloud);
  assert.equal(normalizeVoiceRecognitionMode("invalid"), VOICE_RECOGNITION_MODES.cloud);

  const appSource = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  assert.match(
    appSource,
    /const \[settingsFlushed\] = await Promise\.all\(\[\s*flushLatestSettingsDraft\(\),\s*Promise\.race\(\[\s*refreshDeviceActivityContext/,
    "Pre-upload voice checks must run in parallel with a soft timeout cap"
  );
  assert.match(
    appSource,
    /void refreshSessions\(responseSessionId\)\.catch/,
    "Session list refresh must not block TTS voice reply playback"
  );
  assert.match(appSource, /语音识别响应模式/);
  assert.match(appSource, /极速实时识别/);
});
