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
} from "../src/live-voice-queue.js";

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
  // Both sentences were already synthesized in pipeline before sentence 1 finished playing!
  assert.equal(synthOrder.length, 2);
  assert.equal(synthOrder[0].voice, "zh-CN-XiaoxiaoNeural");
  assert.equal(synthOrder[0].speed, 0.95);
  assert.deepEqual(playOrder, ["第一句。"]);

  // Release sentence 1 -> sentence 2 plays seamlessly
  releaseFirstPlay();
  queue.markStreamComplete();
  await queue.waitUntilDrained();
  assert.deepEqual(playOrder, ["第一句。", "第二句。"]);

  // Verify instant barge-in interrupt cancels remaining queued sentences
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

test("live voice settings clamp cleanly and App.jsx wires Live button and streaming overlay without browser speechSynthesis", () => {
  assert.ok(LIVE_NEURAL_VOICES.length >= 8);
  assert.equal(DEFAULT_LIVE_VOICE_SETTINGS.speed, 0.95);
  assert.equal(DEFAULT_LIVE_VOICE_SETTINGS.pauseMs, 1600);
  assert.equal(clampLiveSpeed(0.5), 0.75);
  assert.equal(clampLiveSpeed(2.0), 1.25);
  assert.equal(clampLivePauseMs(300), 900);
  assert.equal(clampLivePauseMs(5000), 3000);

  const appSource = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const liveSource = fs.readFileSync(new URL("../src/LiveVoiceOverlay.jsx", import.meta.url), "utf8");
  const queueSource = fs.readFileSync(new URL("../src/live-voice-queue.js", import.meta.url), "utf8");
  assert.match(appSource, /composer-live-voice-button/);
  assert.match(appSource, /LiveVoiceOverlay/);
  assert.match(appSource, /liveHooks\?\.onTextDelta/);
  assert.doesNotMatch(
    `${liveSource}\n${queueSource}`,
    /speechSynthesis|SpeechSynthesisUtterance|TextToSpeech/,
    "Live voice must use neural server TTS, never robotic browser speechSynthesis"
  );
});
