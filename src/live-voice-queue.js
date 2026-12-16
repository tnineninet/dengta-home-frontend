import { API_BASE_URL } from "./api.js";
import { authSession as defaultAuthSession } from "./auth-session.js";

export const LIVE_NEURAL_VOICES = Object.freeze([
  { id: "", label: "跟随伴侣默认（晓晓 / 云希）" },
  { id: "zh-CN-XiaoxiaoNeural", label: "晓晓 · 温柔自然女声" },
  { id: "zh-CN-XiaoyiNeural", label: "晓伊 · 甜美活泼女声" },
  { id: "zh-CN-YunxiNeural", label: "云希 · 清朗少年男声" },
  { id: "zh-CN-YunyangNeural", label: "云扬 · 稳重温暖男声" },
  { id: "zh-CN-YunjianNeural", label: "云健 · 沉稳磁性男声" },
  { id: "zh-CN-liaoning-XiaobeiNeural", label: "晓北 · 亲切自然女声" },
  { id: "zh-CN-shaanxi-XiaoniNeural", label: "晓妮 · 温柔知性女声" },
  { id: "en-US-AvaMultilingualNeural", label: "Ava · 多语言自然女声" },
  { id: "ja-JP-NanamiNeural", label: "Nanami · 日语自然女声" },
]);

export const DEFAULT_LIVE_VOICE_SETTINGS = Object.freeze({
  voice: "",
  speed: 0.95,
  pauseMs: 1200,
  autoContinue: true,
  voiceBargeIn: true,
});

// Tiny valid 44-byte silent PCM WAV used to unlock HTMLAudioElement inside a user click gesture
// so hands-free streaming TTS sentences play automatically without browser autoplay errors.
const SILENT_UNLOCK_WAV_URI =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

let sharedUnlockedAudio = null;
let audioUnlocked = false;
let playingSharedAudio = false;

export function unlockLiveAudioOutput() {
  if (typeof globalThis.Audio !== "function") return null;
  if (audioUnlocked || playingSharedAudio) return sharedUnlockedAudio;
  try {
    if (!sharedUnlockedAudio) {
      sharedUnlockedAudio = new globalThis.Audio();
      sharedUnlockedAudio.preload = "auto";
    }
    sharedUnlockedAudio.muted = true;
    sharedUnlockedAudio.src = SILENT_UNLOCK_WAV_URI;
    const playPromise = sharedUnlockedAudio.play?.();
    if (playPromise && typeof playPromise.then === "function") {
      playPromise
        .then(() => {
          audioUnlocked = true;
          if (playingSharedAudio) return;
          try {
            sharedUnlockedAudio.pause?.();
            sharedUnlockedAudio.muted = false;
            sharedUnlockedAudio.currentTime = 0;
          } catch {
            // Ignore reset failures.
          }
        })
        .catch(() => {
          if (sharedUnlockedAudio && !playingSharedAudio) {
            sharedUnlockedAudio.muted = false;
          }
        });
    } else {
      audioUnlocked = true;
      sharedUnlockedAudio.muted = false;
    }
    return sharedUnlockedAudio;
  } catch {
    return null;
  }
}

export function clampLiveSpeed(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_LIVE_VOICE_SETTINGS.speed;
  return Math.round(Math.min(1.25, Math.max(0.75, parsed)) * 100) / 100;
}

export function clampLivePauseMs(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_LIVE_VOICE_SETTINGS.pauseMs;
  return Math.round(Math.min(3000, Math.max(900, parsed)));
}

export function cleanSpeakableSegment(raw) {
  return String(raw || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[`*_#>|~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Splits streaming LLM text deltas into speakable sentences as early as possible
 * so TTS begins playing the very first phrase (~1s) instead of waiting for the
 * entire reply to finish.
 */
export function createSentenceStreamSplitter({
  firstClauseMinChars = 10,
  sentenceMinChars = 4,
  maxSegmentChars = 140,
} = {}) {
  let buffer = "";
  let emittedCount = 0;
  let insideCodeFence = false;

  function stripCodeFences(input) {
    let out = "";
    let rest = input;
    while (rest.length > 0) {
      const fenceIndex = rest.indexOf("```");
      if (fenceIndex === -1) {
        if (!insideCodeFence) out += rest;
        break;
      }
      if (!insideCodeFence) {
        out += rest.slice(0, fenceIndex);
        insideCodeFence = true;
      } else {
        insideCodeFence = false;
      }
      rest = rest.slice(fenceIndex + 3);
    }
    return out;
  }

  function nextBreakIndex(text) {
    const hardRe = /[。！？!?\n；;]+/g;
    let match;
    while ((match = hardRe.exec(text)) !== null) {
      const end = match.index + match[0].length;
      if (cleanSpeakableSegment(text.slice(0, end)).length >= sentenceMinChars) {
        return end;
      }
    }
    // For the VERY FIRST sentence, break on a comma once we have enough words so
    // the companion starts speaking immediately like Live voice mode.
    if (emittedCount === 0) {
      const softRe = /[，,、：:]+/g;
      while ((match = softRe.exec(text)) !== null) {
        const end = match.index + match[0].length;
        if (cleanSpeakableSegment(text.slice(0, end)).length >= firstClauseMinChars) {
          return end;
        }
      }
    }
    if (text.length >= maxSegmentChars) {
      const softRe = /[，,、：:\s]+/g;
      let lastGood = -1;
      while ((match = softRe.exec(text)) !== null) {
        const end = match.index + match[0].length;
        if (end <= maxSegmentChars) lastGood = end;
      }
      return lastGood > 0 ? lastGood : maxSegmentChars;
    }
    return -1;
  }

  function pushDelta(delta) {
    const visible = stripCodeFences(String(delta || ""));
    if (!visible) return [];
    buffer += visible;
    const emitted = [];
    while (buffer.length > 0) {
      const breakAt = nextBreakIndex(buffer);
      if (breakAt <= 0) break;
      const candidate = cleanSpeakableSegment(buffer.slice(0, breakAt));
      buffer = buffer.slice(breakAt);
      if (candidate) {
        emittedCount += 1;
        emitted.push(candidate);
      }
    }
    return emitted;
  }

  function flush() {
    const tail = cleanSpeakableSegment(buffer);
    buffer = "";
    insideCodeFence = false;
    if (!tail) return [];
    emittedCount += 1;
    return [tail];
  }

  function reset() {
    buffer = "";
    emittedCount = 0;
    insideCodeFence = false;
  }

  return { pushDelta, flush, reset };
}

function liveAudioExtension(mimeType) {
  const mime = String(mimeType || "").toLowerCase();
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("mp4") || mime.includes("m4a")) return "m4a";
  if (mime.includes("wav")) return "wav";
  return "webm";
}

/**
 * Lightweight wake-up probe when Live call opens: wakes HerVoice STT on Render
 * asynchronously while the user is still speaking their first sentence.
 */
export async function warmLiveVoiceSession({
  fetchImpl = globalThis.fetch,
  authSession = defaultAuthSession,
} = {}) {
  if (typeof fetchImpl !== "function") return null;
  try {
    const authContext = await authSession?.getRequestContext?.();
    const res = await fetchImpl(`${API_BASE_URL}/voice/live-voices`, {
      method: "GET",
      headers: {
        ...(authContext?.accessToken
          ? { Authorization: `Bearer ${authContext.accessToken}` }
          : {}),
        ...(authContext?.companionId
          ? { "X-DengTa-Companion-Id": authContext.companionId }
          : {}),
      },
    });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch {
    return null;
  }
}

/**
 * Fast cloud STT-only endpoint for continuous Live calls: turns a short Opus
 * utterance into text in ~1s so the frontend immediately streams /chat/stream
 * and begins speaking the first sentence without waiting for the entire reply.
 */
export async function requestLiveTranscribeAudio(
  blob,
  {
    signal = null,
    fetchImpl = globalThis.fetch,
    authSession = defaultAuthSession,
    timeoutMs = 28_000,
  } = {},
) {
  if (!(blob instanceof Blob) || blob.size === 0) {
    const emptyErr = new Error("没有采集到有效语音。");
    emptyErr.code = "VOICE_EMPTY_TRANSCRIPT";
    throw emptyErr;
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("当前环境无法上传语音转写。");
  }
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const authContext = await authSession?.getRequestContext?.();
    const formData = new FormData();
    const ext = liveAudioExtension(blob.type);
    formData.append("file", blob, `live-utterance.${ext}`);
    const response = await fetchImpl(`${API_BASE_URL}/voice/transcribe`, {
      method: "POST",
      headers: {
        ...(authContext?.accessToken
          ? { Authorization: `Bearer ${authContext.accessToken}` }
          : {}),
        ...(authContext?.companionId
          ? { "X-DengTa-Companion-Id": authContext.companionId }
          : {}),
      },
      body: formData,
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const errCode = String(payload?.code || payload?.error_code || "").trim();
      if (
        response.status === 401 &&
        (!errCode ||
          errCode === "invalid_session" ||
          errCode === "authentication_required" ||
          errCode === "token_expired")
      ) {
        authSession?.invalidateSession?.();
      }
      const err = new Error(
        String(payload?.message || "").trim() ||
          `语音识别失败（HTTP ${response.status}）`,
      );
      err.status = response.status;
      err.code = errCode;
      throw err;
    }
    const transcript = String(payload?.transcript || "").trim();
    if (!transcript) {
      const emptyErr = new Error("刚才没有听清人声，请继续说。");
      emptyErr.status = 422;
      emptyErr.code = "VOICE_EMPTY_TRANSCRIPT";
      throw emptyErr;
    }
    return {
      transcript,
      emotion: String(payload?.emotion || "neutral"),
      confidence: Number(payload?.confidence) || 0,
      sttMs: Number(payload?.stt_ms) || 0,
    };
  } catch (caught) {
    if (timedOut && !signal?.aborted) {
      const timeoutErr = new Error("语音识别等待超时，请重试或检查网络。");
      timeoutErr.code = "request_timeout";
      timeoutErr.status = 504;
      throw timeoutErr;
    }
    throw caught;
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}

export async function requestLiveTtsAudio(
  text,
  {
    voice = "",
    speed = DEFAULT_LIVE_VOICE_SETTINGS.speed,
    emotion = "",
    signal = null,
    fetchImpl = globalThis.fetch,
    authSession = defaultAuthSession,
    timeoutMs = 20_000,
  } = {},
) {
  const safeText = cleanSpeakableSegment(text).slice(0, 500);
  if (!safeText) throw new Error("没有可朗读的句子。");
  if (typeof fetchImpl !== "function") {
    throw new Error("当前环境无法请求语音合成。");
  }
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const authContext = await authSession?.getRequestContext?.();
    const response = await fetchImpl(`${API_BASE_URL}/voice/live-tts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(authContext?.accessToken
          ? { Authorization: `Bearer ${authContext.accessToken}` }
          : {}),
        ...(authContext?.companionId
          ? { "X-DengTa-Companion-Id": authContext.companionId }
          : {}),
      },
      body: JSON.stringify({
        text: safeText,
        voice: String(voice || ""),
        speed: clampLiveSpeed(speed),
        emotion: String(emotion || ""),
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      let detail = "";
      let errCode = "";
      try {
        const payload = await response.json();
        detail = String(payload?.message || "").trim();
        errCode = String(payload?.code || payload?.error_code || "").trim();
      } catch {
        // Ignore non-JSON error body.
      }
      if (
        response.status === 401 &&
        (!errCode ||
          errCode === "invalid_session" ||
          errCode === "authentication_required" ||
          errCode === "token_expired")
      ) {
        authSession?.invalidateSession?.();
      }
      const err = new Error(detail || `语音合成失败（HTTP ${response.status}）`);
      err.status = response.status;
      err.code = errCode;
      throw err;
    }
    const blob = await response.blob();
    if (!(blob instanceof Blob) || blob.size === 0) {
      throw new Error("语音合成返回了空音频。");
    }
    return {
      blob,
      provider: response.headers?.get?.("X-DengTa-Voice-Provider") || "edge-neural",
      model: response.headers?.get?.("X-DengTa-Voice-Model") || "",
    };
  } catch (caught) {
    if (timedOut && !signal?.aborted) {
      const timeoutErr = new Error("语音合成等待超时，请稍后再试。");
      timeoutErr.code = "request_timeout";
      timeoutErr.status = 504;
      throw timeoutErr;
    }
    throw caught;
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}

function defaultPlayAudioBlob(
  blob,
  { signal = null, AudioImpl = globalThis.Audio, URLImpl = globalThis.URL } = {},
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ stopped: true });
      return;
    }
    const url = URLImpl.createObjectURL(blob);
    const useShared = AudioImpl === globalThis.Audio && sharedUnlockedAudio;
    const audio = useShared ? sharedUnlockedAudio : new AudioImpl();
    if (useShared) playingSharedAudio = true;
    let settled = false;
    const cleanup = () => {
      if (useShared) playingSharedAudio = false;
      audio.onended = null;
      audio.onerror = null;
      signal?.removeEventListener?.("abort", onAbort);
      URLImpl.revokeObjectURL?.(url);
    };
    const finish = (err, stopped = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve({ stopped });
    };
    const onAbort = () => {
      try {
        audio.pause?.();
        audio.currentTime = 0;
      } catch {
        // Ignore pause errors.
      }
      finish(null, true);
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
    audio.muted = false;
    audio.preload = "auto";
    audio.src = url;
    audio.onended = () => finish(null, false);
    audio.onerror = () => finish(new Error("音频播放失败。"));
    Promise.resolve(audio.play()).catch(() =>
      finish(new Error("浏览器阻止了自动播放，请轻点声波球解锁声音。")),
    );
  });
}

/**
 * Pipelined sentence TTS queue: prefetches upcoming sentences while the current
 * sentence plays, with instant barge-in abort.
 */
export function createLiveSpeechQueue({
  getVoice = () => "",
  getSpeed = () => DEFAULT_LIVE_VOICE_SETTINGS.speed,
  onSpeakingSentence,
  onSpeakingChange,
  onError,
  synthesizeImpl = requestLiveTtsAudio,
  playBlobImpl = defaultPlayAudioBlob,
} = {}) {
  let queue = [];
  let running = false;
  let streamComplete = false;
  let turnController = new AbortController();
  let drainResolvers = [];

  function notifyDrained() {
    const resolvers = drainResolvers;
    drainResolvers = [];
    for (const resolve of resolvers) resolve();
  }

  async function pump() {
    if (running) return;
    running = true;
    onSpeakingChange?.(true);
    try {
      while (queue.length > 0 && !turnController.signal.aborted) {
        const item = queue.shift();
        let audioResult = null;
        try {
          audioResult = await item.promise;
        } catch (err) {
          if (turnController.signal.aborted || err?.name === "AbortError") break;
          onError?.(err);
          continue;
        }
        if (turnController.signal.aborted || !audioResult?.blob) break;
        onSpeakingSentence?.(item.text, audioResult);
        try {
          await playBlobImpl(audioResult.blob, { signal: turnController.signal });
        } catch (err) {
          if (turnController.signal.aborted || err?.name === "AbortError") break;
          onError?.(err);
        }
      }
    } finally {
      running = false;
      if (queue.length === 0 || turnController.signal.aborted) {
        onSpeakingChange?.(false);
        if (streamComplete || turnController.signal.aborted) {
          notifyDrained();
        }
      } else {
        void pump();
      }
    }
  }

  function enqueue(sentence) {
    const cleaned = cleanSpeakableSegment(sentence);
    if (!cleaned || turnController.signal.aborted) return;
    const signal = turnController.signal;
    // Start synthesizing immediately (pipeline prefetch while previous sentence plays!)
    const promise = synthesizeImpl(cleaned, {
      voice: getVoice(),
      speed: getSpeed(),
      signal,
    });
    // Prevent unhandledRejection if interrupted before pump awaits this item.
    promise.catch(() => {});
    queue.push({ text: cleaned, promise });
    void pump();
  }

  function markStreamComplete() {
    streamComplete = true;
    if (!running && queue.length === 0) {
      notifyDrained();
    }
  }

  function waitUntilDrained() {
    if ((streamComplete && !running && queue.length === 0) || turnController.signal.aborted) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      drainResolvers.push(resolve);
    });
  }

  function resetForNewTurn() {
    interrupt();
    turnController = new AbortController();
    streamComplete = false;
  }

  function interrupt() {
    streamComplete = true;
    queue = [];
    try {
      turnController.abort();
    } catch {
      // Ignore already aborted controller.
    }
    onSpeakingChange?.(false);
    notifyDrained();
  }

  return {
    enqueue,
    markStreamComplete,
    waitUntilDrained,
    resetForNewTurn,
    interrupt,
    isSpeaking: () => running,
  };
}
