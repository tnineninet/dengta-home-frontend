import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  DEFAULT_LIVE_VOICE_SETTINGS,
  LIVE_NEURAL_VOICES,
  clampLivePauseMs,
  clampLiveSpeed,
  createLiveSpeechQueue,
  createSentenceStreamSplitter,
  requestLiveTranscribeAudio,
} from "../src/live-voice-queue.js";
import {
  createAdaptiveVadTracker,
  createVoiceLevelMonitor,
} from "../src/voice.js";

test("createSentenceStreamSplitter emits first phrase early on comma and splits complete sentences while stripping markdown", () => {
  const splitter = createSentenceStreamSplitter();
  assert.deepEqual(splitter.pushDelta("你好呀"), []);
  assert.deepEqual(
    splitter.pushDelta("，欢迎来到灯塔的实时语音通话，"),
    ["你好呀，欢迎来到灯塔的实时语音通话，"],
  );
  assert.deepEqual(
    splitter.pushDelta("我现在可以边思考边开口。第二句也会无缝衔接！"),
    ["我现在可以边思考边开口。", "第二句也会无缝衔接！"],
  );
  assert.deepEqual(splitter.pushDelta("```js\nconsole.log(1)\n```尾巴句"), []);
  assert.deepEqual(splitter.flush(), ["尾巴句"]);
});

test("createAdaptiveVadTracker detects hands-free speech start, natural pause auto-dispatch, and sustained voice barge-in", () => {
  const vad = createAdaptiveVadTracker({ pauseMs: 1100 });
  let t = 1000;

  // Quiet background room noise adapts floor without false speech start
  for (let i = 0; i < 6; i += 1) {
    const res = vad.feed(0.004, { now: t, mode: "listening" });
    assert.equal(res.event, "silence");
    t += 80;
  }

  // User starts talking -> onset triggers on 2nd frame (~160ms)
  assert.equal(vad.feed(0.032, { now: t, mode: "listening" }).event, "onset_candidate");
  t += 80;
  assert.equal(vad.feed(0.035, { now: t, mode: "listening" }).event, "speech_start");
  t += 80;
  for (let i = 0; i < 5; i += 1) {
    assert.equal(vad.feed(0.025, { now: t, mode: "listening" }).event, "speaking");
    t += 80;
  }

  // User finishes speaking -> pauses 600ms (still pausing, does not cut mid-thought)
  const pausing = vad.feed(0.003, { now: t + 600, mode: "listening" });
  assert.equal(pausing.event, "pausing");

  // User pause reaches 1100ms -> automatic utterance_end with zero button clicks
  const ended = vad.feed(0.003, { now: t + 1150, mode: "listening" });
  assert.equal(ended.event, "utterance_end");
  assert.equal(vad.isSpeaking(), false);

  // While AI is speaking, soft speaker bleed does NOT trigger barge-in
  assert.equal(vad.feed(0.02, { now: t + 1250, mode: "speaking" }).event, "idle");
  // Sustained clear user voice over AEC triggers instant barge-in on 3rd frame
  assert.equal(vad.feed(0.055, { now: t + 1330, mode: "speaking" }).event, "idle");
  assert.equal(vad.feed(0.06, { now: t + 1410, mode: "speaking" }).event, "idle");
  assert.equal(vad.feed(0.058, { now: t + 1490, mode: "speaking" }).event, "barge_in");
});

test("createVoiceLevelMonitor auto-resumes suspended AudioContext and never falsely flags suspended frames as silent", () => {
  let resumeCalls = 0;
  const states = [];
  class FakeSuspendedAudioContext {
    constructor() {
      this.state = "suspended";
    }
    resume() {
      resumeCalls += 1;
      return Promise.resolve();
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    createAnalyser() {
      return {
        fftSize: 512,
        getByteTimeDomainData(buf) {
          buf.fill(128);
        },
      };
    }
    close() {
      return Promise.resolve();
    }
  }
  const monitor = createVoiceLevelMonitor(
    {},
    {
      AudioContextImpl: FakeSuspendedAudioContext,
      intervalMs: 1000,
      onLevel(_n, _rms, meta) {
        states.push(meta?.running);
      },
    },
  );
  const summary = monitor.stop();
  assert.ok(resumeCalls >= 1);
  assert.equal(states[0], false);
  assert.equal(summary.sampleCount, 0);
  assert.equal(summary.isSilent, false);
});

test("requestLiveTranscribeAudio posts Opus blob to /voice/transcribe and surfaces transcript or error cleanly", async () => {
  let capturedUrl = "";
  let capturedAuth = "";
  const okRes = await requestLiveTranscribeAudio(
    new Blob(["opus-bytes"], { type: "audio/webm;codecs=opus" }),
    {
      authSession: {
        async getRequestContext() {
          return { accessToken: "tok-123", companionId: "comp-1" };
        },
      },
      async fetchImpl(url, init) {
        capturedUrl = url;
        capturedAuth = init.headers.Authorization;
        return new Response(
          JSON.stringify({ ok: true, transcript: "今天过得怎么样", emotion: "calm", stt_ms: 620 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    },
  );
  assert.match(capturedUrl, /\/voice\/transcribe$/);
  assert.equal(capturedAuth, "Bearer tok-123");
  assert.equal(okRes.transcript, "今天过得怎么样");
  assert.equal(okRes.sttMs, 620);

  await assert.rejects(
    requestLiveTranscribeAudio(new Blob(["quiet"], { type: "audio/webm" }), {
      authSession: { async getRequestContext() { return {}; } },
      async fetchImpl() {
        return new Response(
          JSON.stringify({ message: "云端认证与数据库流量配额受限", code: "quota_exceeded" }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        );
      },
    }),
    (err) => err.status === 503 && /流量配额受限/.test(err.message),
  );
});

test("createLiveSpeechQueue prefetches sentence 2 while sentence 1 plays and supports instant barge-in interrupt", async () => {
  const synthOrder = [];
  const playOrder = [];
  let releaseFirstPlay;

  const queue = createLiveSpeechQueue({
    getVoice: () => "zh-CN-XiaoxiaoNeural",
    getSpeed: () => 0.95,
    async synthesizeImpl(text, opts) {
      synthOrder.push({ text, voice: opts.voice, speed: opts.speed });
      return { blob: new Blob([text], { type: "audio/mpeg" }), provider: "edge-neural" };
    },
    playBlobImpl(blob, { signal }) {
      return new Promise((resolve) => {
        blob.text().then((text) => {
          playOrder.push(text);
          if (text === "第一句。") {
            signal.addEventListener("abort", () => resolve({ stopped: true }), { once: true });
            releaseFirstPlay = () => resolve({ stopped: false });
          } else {
            resolve({ stopped: false });
          }
        });
      });
    },
  });

  queue.enqueue("第一句。");
  queue.enqueue("第二句。");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(synthOrder.length, 2);
  assert.equal(synthOrder[0].voice, "zh-CN-XiaoxiaoNeural");
  assert.equal(synthOrder[0].speed, 0.95);
  assert.deepEqual(playOrder, ["第一句。"]);

  releaseFirstPlay();
  queue.markStreamComplete();
  await queue.waitUntilDrained();
  assert.deepEqual(playOrder, ["第一句。", "第二句。"]);

  queue.resetForNewTurn();
  const bargePlay = [];
  const bargeQueue = createLiveSpeechQueue({
    async synthesizeImpl(text) {
      return { blob: new Blob([text]), provider: "edge-neural" };
    },
    playBlobImpl(blob, { signal }) {
      return new Promise((resolve) => {
        blob.text().then((t) => {
          bargePlay.push(t);
          signal.addEventListener("abort", () => resolve({ stopped: true }), { once: true });
        });
      });
    },
  });
  bargeQueue.enqueue("正在说的话。");
  bargeQueue.enqueue("不该被说出的第二句。");
  await new Promise((r) => setTimeout(r, 25));
  bargeQueue.interrupt();
  await bargeQueue.waitUntilDrained();
  assert.deepEqual(bargePlay, ["正在说的话。"]);
});

test("live voice settings and wiring enforce hands-free continuous call, error propagation, audio unlock, and zero robotic speechSynthesis", () => {
  assert.ok(LIVE_NEURAL_VOICES.length >= 8);
  assert.equal(DEFAULT_LIVE_VOICE_SETTINGS.speed, 0.95);
  assert.equal(DEFAULT_LIVE_VOICE_SETTINGS.pauseMs, 1200);
  assert.equal(DEFAULT_LIVE_VOICE_SETTINGS.voiceBargeIn, true);
  assert.equal(clampLiveSpeed(0.5), 0.75);
  assert.equal(clampLiveSpeed(2.0), 1.25);
  assert.equal(clampLivePauseMs(300), 900);
  assert.equal(clampLivePauseMs(5000), 3000);

  const appSource = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const liveSource = fs.readFileSync(new URL("../src/LiveVoiceOverlay.jsx", import.meta.url), "utf8");
  const queueSource = fs.readFileSync(new URL("../src/live-voice-queue.js", import.meta.url), "utf8");
  assert.match(appSource, /composer-live-voice-button/);
  assert.match(appSource, /unlockLiveAudioOutput\(\)/);
  assert.match(appSource, /LiveVoiceOverlay/);
  assert.match(appSource, /liveHooks\?\.onTextDelta/);
  assert.match(appSource, /liveHooks\?\.onError\?\.\(publicErrorMessage\)/);
  assert.match(liveSource, /requestNativeMediaPermissions/);
  assert.match(liveSource, /createAdaptiveVadTracker/);
  assert.match(liveSource, /requestLiveTranscribeAudio/);
  assert.match(liveSource, /useState\("continuous_cloud"\)/);
  assert.doesNotMatch(liveSource, /说完了 · 发送/, "Continuous Live call must not require a manual send button");
  assert.doesNotMatch(
    `${liveSource}\n${queueSource}`,
    /speechSynthesis|SpeechSynthesisUtterance|TextToSpeech/,
    "Live voice must use neural server TTS, never robotic browser speechSynthesis"
  );
});
