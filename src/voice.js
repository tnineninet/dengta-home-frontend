import { API_BASE_URL } from "./api.js";
import { authSession as defaultAuthSession } from "./auth-session.js";

export const VOICE_MAX_DURATION_MS = 60_000;
export const VOICE_MIN_DURATION_MS = 400;
export const VOICE_TURN_TIMEOUT_MS = 180_000;
export const VOICE_AUDIO_BITRATE_BPS = 32_000;
export const VOICE_SILENCE_RMS_THRESHOLD = 0.004;
export const VOICE_RECORDER_TIMESLICE_MS = 100;
export const VOICE_RECOGNITION_MODES = Object.freeze({
  cloud: "cloud",
  fast: "fast",
});

export function normalizeVoiceRecognitionMode(value) {
  return value === VOICE_RECOGNITION_MODES.fast
    ? VOICE_RECOGNITION_MODES.fast
    : VOICE_RECOGNITION_MODES.cloud;
}

export const VOICE_STATES = Object.freeze({
  idle: "idle",
  requesting: "requesting",
  recording: "recording",
  uploading: "uploading",
  thinking: "thinking",
  speaking: "speaking",
  error: "error",
});

export const VOICE_PLAYBACK_MODES = Object.freeze({
  off: "off",
  expressive: "expressive",
});

export const VOICE_STATE_LABELS = Object.freeze({
  idle: "按住说话",
  requesting: "等待麦克风授权…",
  recording: "正在听你说话，松开发送",
  uploading: "正在安全上传语音…",
  thinking: "正在理解语音和情绪…",
  speaking: "AI 正在播放回复…",
  error: "语音没有发送，按住可重试",
});

export function voiceBlocksComposer(state) {
  return [
    VOICE_STATES.requesting,
    VOICE_STATES.recording,
    VOICE_STATES.uploading,
  ].includes(state);
}

const RECORDER_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/mp4",
];

const VOICE_EMOTION_LABELS = Object.freeze({
  happy: "开心",
  joy: "开心",
  joyful: "开心",
  sad: "难过",
  sadness: "难过",
  angry: "生气",
  anger: "生气",
  tired: "疲惫",
  fatigue: "疲惫",
  fatigued: "疲惫",
  affectionate: "温柔亲昵",
  tender: "温柔亲昵",
  tender_affectionate: "温柔亲昵",
  loving: "温柔亲昵",
  excited: "兴奋",
  excitement: "兴奋",
  anxious: "焦虑紧张",
  anxiety: "焦虑紧张",
  nervous: "焦虑紧张",
  tense: "焦虑紧张",
  neutral: "中性",
  calm: "中性",
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanDisplayText(value, maxLength) {
  return Array.from(String(value || ""))
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127);
    })
    .slice(0, maxLength)
    .join("")
    .trim();
}

function normalizedConfidence(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const zeroToOne = number > 1 && number <= 100 ? number / 100 : number;
  return Math.min(1, Math.max(0, zeroToOne));
}

export function localizeVoiceEmotion(value) {
  const text = cleanDisplayText(value, 48);
  if (!text) return "未确定";
  const key = text.toLowerCase().replace(/[\s-]+/g, "_");
  if (VOICE_EMOTION_LABELS[key]) return VOICE_EMOTION_LABELS[key];
  if (/[\u3400-\u9fff]/u.test(text)) return text;
  return "未确定";
}

export function selectRecorderMimeType(MediaRecorderImpl = globalThis.MediaRecorder) {
  if (!MediaRecorderImpl) return "";
  if (typeof MediaRecorderImpl.isTypeSupported !== "function") {
    return "";
  }
  return (
    RECORDER_MIME_TYPES.find((mimeType) =>
      MediaRecorderImpl.isTypeSupported(mimeType),
    ) || ""
  );
}

export function buildVoiceCaptureConstraints() {
  return {
    audio: {
      channelCount: { ideal: 1 },
      sampleRate: { ideal: 16_000 },
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
    video: false,
  };
}

export function buildVoiceRecorderOptions(
  MediaRecorderImpl = globalThis.MediaRecorder,
) {
  const mimeType = selectRecorderMimeType(MediaRecorderImpl);
  const options = { audioBitsPerSecond: VOICE_AUDIO_BITRATE_BPS };
  if (mimeType) options.mimeType = mimeType;
  return options;
}

export function formatVoiceLevelMeter(level) {
  const normalized = Math.min(1, Math.max(0, Number(level) || 0));
  const bars = ["▁", "▂", "▃", "▅", "▇"];
  const activeCount = Math.min(
    bars.length,
    Math.max(1, Math.ceil(normalized * bars.length)),
  );
  return bars
    .map((bar, index) => (index < activeCount ? bar : "·"))
    .join("");
}

export function createVoiceLevelMonitor(
  stream,
  {
    onLevel,
    AudioContextImpl = globalThis.AudioContext || globalThis.webkitAudioContext,
    silenceThreshold = VOICE_SILENCE_RMS_THRESHOLD,
    intervalMs = 120,
  } = {},
) {
  let stopped = false;
  let peakRms = 0;
  let sampleCount = 0;
  let timer = null;
  let audioContext = null;
  let sourceNode = null;
  let analyser = null;
  let lastAutoResumeAt = 0;

  function tryResumeAudioContext({ force = false } = {}) {
    if (stopped || !audioContext) return false;
    const state = audioContext.state;
    if (state === "running" || state === "closed") return state === "running";
    const docHidden =
      typeof globalThis.document !== "undefined" &&
      globalThis.document?.visibilityState === "hidden";
    if (!force && docHidden) return false;
    const nowMs = Date.now();
    if (!force && nowMs - lastAutoResumeAt < 1500) return false;
    lastAutoResumeAt = nowMs;
    try {
      const result = audioContext.resume?.();
      if (result && typeof result.then === "function") {
        void Promise.resolve(result).catch(() => {});
      }
    } catch {
      // Ignore autoplay/WebView resume rejections.
    }
    return audioContext?.state === "running";
  }

  if (stream && typeof AudioContextImpl === "function") {
    try {
      audioContext = new AudioContextImpl();
      if (audioContext.state !== "running" && audioContext.state !== "closed") {
        tryResumeAudioContext({ force: true });
      }
      sourceNode = audioContext.createMediaStreamSource(stream);
      analyser = audioContext.createAnalyser();
      analyser.fftSize = 512;
      sourceNode.connect(analyser);
      const buffer = new Uint8Array(analyser.fftSize);
      const sample = () => {
        if (stopped || !analyser) return;
        const ctxState = audioContext?.state;
        if (ctxState && ctxState !== "running") {
          if (ctxState !== "closed") {
            tryResumeAudioContext({ force: false });
          }
          onLevel?.(0, 0, { running: false, state: ctxState });
          return;
        }
        analyser.getByteTimeDomainData(buffer);
        let sumSquares = 0;
        for (let i = 0; i < buffer.length; i += 1) {
          const centered = (buffer[i] - 128) / 128;
          sumSquares += centered * centered;
        }
        const rms = Math.sqrt(sumSquares / buffer.length);
        sampleCount += 1;
        if (rms > peakRms) peakRms = rms;
        const normalized = Math.min(1, rms * 8);
        onLevel?.(normalized, rms, { running: true });
      };
      sample();
      timer = globalThis.setInterval(sample, Math.max(60, Number(intervalMs) || 120));
    } catch {
      // Locked autoplay or restricted WebView: skip silence check cleanly.
      audioContext = null;
      sourceNode = null;
      analyser = null;
    }
  }

  return {
    resume() {
      return tryResumeAudioContext({ force: true });
    },
    stop() {
      if (stopped) {
        return {
          peakRms,
          sampleCount,
          isSilent: sampleCount >= 3 && peakRms < silenceThreshold,
        };
      }
      stopped = true;
      if (timer !== null) {
        globalThis.clearInterval(timer);
        timer = null;
      }
      try {
        sourceNode?.disconnect?.();
      } catch {
        // Ignore disconnect errors.
      }
      try {
        const closeResult = audioContext?.close?.();
        if (closeResult && typeof closeResult.then === "function") {
          void Promise.resolve(closeResult).catch(() => {});
        }
      } catch {
        // Ignore close errors.
      }
      sourceNode = null;
      analyser = null;
      audioContext = null;
      return {
        peakRms,
        sampleCount,
        isSilent: sampleCount >= 3 && peakRms < silenceThreshold,
      };
    },
  };
}

/**
 * Adaptive Voice Activity Detector (VAD) + voice barge-in detector for continuous
 * hands-free Live calls. Tracks ambient noise floor so speech onset and end-of-turn
 * fire reliably across quiet rooms and noisy laptops/phones without manual buttons.
 */
export function createAdaptiveVadTracker({
  pauseMs = 1200,
  minUtteranceMs = 350,
  speechMinRms = 0.011,
  continueMinRms = 0.0075,
  bargeInMinRms = 0.036,
  onsetFrames = 2,
  bargeInFrames = 3,
} = {}) {
  let noiseFloor = 0.004;
  let speaking = false;
  let onsetStreak = 0;
  let bargeInStreak = 0;
  let speechStartedAt = 0;
  let lastVoiceAt = 0;

  function clampFloor(value) {
    return Math.min(0.025, Math.max(0.002, value));
  }

  function resetTurn() {
    speaking = false;
    onsetStreak = 0;
    bargeInStreak = 0;
    speechStartedAt = 0;
    lastVoiceAt = 0;
  }

  function feed(rmsValue, { now = Date.now(), mode = "listening", pauseMs: overridePauseMs } = {}) {
    const rms = Math.max(0, Number(rmsValue) || 0);
    const effectivePauseMs = Math.max(500, Number(overridePauseMs) || pauseMs);

    if (mode === "speaking") {
      const bargeThreshold = Math.max(bargeInMinRms, noiseFloor * 4.2);
      if (rms >= bargeThreshold) {
        bargeInStreak += 1;
        if (bargeInStreak >= bargeInFrames) {
          resetTurn();
          return { event: "barge_in", speaking: true, noiseFloor };
        }
      } else {
        bargeInStreak = 0;
      }
      return { event: "idle", speaking: false, noiseFloor };
    }

    bargeInStreak = 0;
    if (mode !== "listening") {
      return { event: "idle", speaking: false, noiseFloor };
    }

    const onsetThreshold = Math.max(speechMinRms, noiseFloor * 2.4);
    const continueThreshold = Math.max(continueMinRms, noiseFloor * 1.65);

    if (!speaking) {
      if (rms >= onsetThreshold) {
        onsetStreak += 1;
        if (onsetStreak >= onsetFrames) {
          speaking = true;
          speechStartedAt = now;
          lastVoiceAt = now;
          return { event: "speech_start", speaking: true, noiseFloor };
        }
        return { event: "onset_candidate", speaking: false, noiseFloor };
      }
      onsetStreak = 0;
      noiseFloor = clampFloor(noiseFloor * 0.94 + rms * 0.06);
      return { event: "silence", speaking: false, noiseFloor };
    }

    if (rms >= continueThreshold) {
      lastVoiceAt = now;
      return { event: "speaking", speaking: true, silenceMs: 0, noiseFloor };
    }

    const silenceMs = Math.max(0, now - lastVoiceAt);
    const utteranceMs = Math.max(0, now - speechStartedAt);
    if (silenceMs >= effectivePauseMs && utteranceMs >= minUtteranceMs) {
      resetTurn();
      return {
        event: "utterance_end",
        speaking: false,
        silenceMs,
        utteranceMs,
        noiseFloor,
      };
    }

    return {
      event: "pausing",
      speaking: true,
      silenceMs,
      remainingMs: Math.max(0, effectivePauseMs - silenceMs),
      noiseFloor,
    };
  }

  return {
    feed,
    resetTurn,
    isSpeaking: () => speaking,
    getNoiseFloor: () => noiseFloor,
  };
}

export function cleanDictatedText(value) {
  return cleanDisplayText(value, 12_000)
    .replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/gu, "")
    .replace(/\s+([，。！？；：、])/gu, "$1");
}

export function validateVoiceDuration(durationMs) {
  const duration = Number(durationMs);
  if (!Number.isFinite(duration) || duration < VOICE_MIN_DURATION_MS) {
    return {
      ok: false,
      message: "录音太短了。请按住按钮说完一句话，再松开发送。",
    };
  }
  if (duration > VOICE_MAX_DURATION_MS + 2_000) {
    return {
      ok: false,
      message: "这段录音超过 60 秒，没有发送。请分成两句话再试。",
    };
  }
  return { ok: true, message: "" };
}

export function normalizeVoiceAnalysis(value) {
  const source = isPlainObject(value) ? value : {};
  return {
    text: cleanDisplayText(source.text, 12_000),
    emotion: localizeVoiceEmotion(source.emotion),
    confidence: normalizedConfidence(source.confidence),
    hint: cleanDisplayText(source.hint, 320),
  };
}

export function hydrateStoredVoiceAnalysis(message = {}) {
  const stored =
    message.voiceAnalysis ||
    message.voice_analysis ||
    message.tool_calls?.voice_analysis;
  if (!isPlainObject(stored)) return message;

  const analysis = normalizeVoiceAnalysis(stored);
  return {
    ...message,
    voiceAnalysis: {
      ...analysis,
      text: analysis.text || cleanDisplayText(message.content, 12_000),
    },
  };
}

export function hydrateStoredVoiceMessages(messages = []) {
  return Array.isArray(messages)
    ? messages.map((message) => hydrateStoredVoiceAnalysis(message))
    : [];
}

export function formatVoiceConfidence(value) {
  const confidence = normalizedConfidence(value);
  return confidence === null ? "置信度未知" : `置信度 ${Math.round(confidence * 100)}%`;
}

export function voiceCaptureErrorMessage(error) {
  const name = String(error?.name || "");
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "麦克风权限没有开启。请在手机“设置 → 应用 → DengTa home → 权限”中允许麦克风，然后重试。";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "没有找到可用麦克风。请确认手机麦克风可用，并关闭正在独占麦克风的其他应用。";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "麦克风正被其他应用占用。请结束通话或录音应用后重试。";
  }
  if (name === "AbortError") {
    return "本次语音已取消，没有保存或发送原始录音。";
  }
  return cleanDisplayText(error?.message, 240) || "语音功能暂时不可用，请稍后重试。";
}

export function voiceRecordingSupported(environment = globalThis) {
  return Boolean(
    environment?.navigator?.mediaDevices?.getUserMedia &&
      environment?.MediaRecorder,
  );
}

export function voiceShouldAbortAfterPermission(pointerHeld) {
  // First-use permission prompts force the finger off the hold button. Do not
  // keep recording in the background when the pointer is no longer held.
  return pointerHeld !== true;
}

export function resolveVoiceCaptureAfterPermission(
  pointerHeld,
  permissionWasUnconfirmed = false,
) {
  return {
    startRecording: true,
    tapToSend: permissionWasUnconfirmed || pointerHeld !== true,
  };
}

function extensionForMimeType(mimeType) {
  if (mimeType.includes("ogg")) return "ogg";
  if (mimeType.includes("mp4")) return "m4a";
  return "webm";
}

export function createVoiceClientMessageId() {
  const cryptoObject = globalThis.crypto;
  if (typeof cryptoObject?.randomUUID === "function") {
    return cryptoObject.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
    const random = Math.floor(Math.random() * 16);
    const value = char === "x" ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

export function buildVoiceTurnFormData({
  blob,
  sessionId = "",
  clientMessageId = "",
  clientTime = "",
  timezone = "",
  model = "",
  emotionUnderstandingEnabled = true,
  voiceAnalysisRetentionEnabled = true,
  companionStatus = {},
  environmentContext = {},
  turnContext = "",
  clientTranscript = "",
  timestamp = Date.now(),
  FormDataImpl = globalThis.FormData,
}) {
  if (!(blob instanceof Blob) || blob.size === 0) {
    throw new Error("录音数据为空，请重新按住说话。");
  }
  if (!FormDataImpl) {
    throw new Error("当前环境不能上传语音。");
  }

  const formData = new FormDataImpl();
  const mimeType = blob.type || "audio/webm";
  const fileName = `dengta-voice-${timestamp}.${extensionForMimeType(mimeType)}`;
  formData.append("file", blob, fileName);
  formData.append("session_id", String(sessionId || ""));
  formData.append("client_message_id", String(clientMessageId || ""));
  formData.append("client_time", String(clientTime || ""));
  formData.append("timezone", String(timezone || ""));
  formData.append("model", String(model || ""));
  formData.append(
    "emotion_understanding_enabled",
    emotionUnderstandingEnabled ? "true" : "false",
  );
  formData.append(
    "voice_analysis_retention_enabled",
    voiceAnalysisRetentionEnabled ? "true" : "false",
  );
  formData.append(
    "companion_status",
    JSON.stringify(isPlainObject(companionStatus) ? companionStatus : {}),
  );
  formData.append(
    "environment_context",
    JSON.stringify(
      isPlainObject(environmentContext) ? environmentContext : {},
    ),
  );
  formData.append("turn_context", String(turnContext || ""));
  const cleanedClientTranscript = cleanDictatedText(clientTranscript);
  if (cleanedClientTranscript) {
    formData.append("client_transcript", cleanedClientTranscript);
  }
  return formData;
}

function parsedResponse(xhr) {
  if (isPlainObject(xhr.response)) return xhr.response;
  try {
    return JSON.parse(xhr.responseText || "{}");
  } catch {
    return {};
  }
}

export function createVoiceTurnRequest(
  formData,
  {
    timeoutMs = VOICE_TURN_TIMEOUT_MS,
    onUploadComplete,
    XMLHttpRequestImpl = globalThis.XMLHttpRequest,
    authSession = defaultAuthSession,
  } = {},
) {
  if (!XMLHttpRequestImpl) {
    throw new Error("当前环境不能上传语音。");
  }

  const xhr = new XMLHttpRequestImpl();
  const safeTimeoutMs = Math.min(
    VOICE_TURN_TIMEOUT_MS,
    Math.max(5_000, Number(timeoutMs) || VOICE_TURN_TIMEOUT_MS),
  );
  let settled = false;
  let uploadReported = false;
  let rejectTurn = null;

  const promise = new Promise((resolve, reject) => {
    rejectTurn = reject;
    function finishUpload() {
      if (uploadReported) return;
      uploadReported = true;
      onUploadComplete?.();
    }

    function fail(error) {
      if (settled) return;
      settled = true;
      reject(error);
    }

    const reqSnap = authSession?.getSnapshot?.();
    const reqUserId = reqSnap?.user?.id || "";
    const reqCompanionId = reqSnap?.activeCompanionId || "";
    xhr.upload?.addEventListener("load", finishUpload, { once: true });
    xhr.addEventListener(
      "load",
      () => {
        if (settled) return;
        settled = true;
        finishUpload();
        const data = parsedResponse(xhr);
        if (xhr.status >= 200 && xhr.status < 300) {
          const curSnap = authSession?.getSnapshot?.();
          const sameUser = !reqUserId || (curSnap?.user?.id || "") === reqUserId;
          const sameCompanion =
            !reqCompanionId || (curSnap?.activeCompanionId || "") === reqCompanionId;
          if (sameUser && sameCompanion) {
            authSession?.captureCompanionFromResponse?.({
              headers: {
                get(name) {
                  return xhr.getResponseHeader?.(name) || "";
                },
              },
            });
          }
          resolve(data);
          return;
        }
        const errCode = cleanDisplayText(data.code, 80) || "";
        if (
          xhr.status === 401 &&
          (!errCode ||
            errCode === "invalid_session" ||
            errCode === "authentication_required" ||
            errCode === "token_expired")
        ) {
          authSession?.invalidateSession?.();
        }
        const error = new Error(
          cleanDisplayText(data.message || data.detail, 300) ||
            `语音请求失败（${xhr.status || "网络错误"}）。`,
        );
        error.status = Number(xhr.status) || 0;
        error.code = errCode;
        const retryAfterHeader = Number(
          xhr.getResponseHeader?.("Retry-After") || 0,
        );
        error.retryAfterSeconds =
          Number(data.retry_after_seconds) > 0
            ? Number(data.retry_after_seconds)
            : retryAfterHeader > 0
              ? retryAfterHeader
              : 0;
        reject(error);
      },
      { once: true },
    );
    xhr.addEventListener(
      "error",
      () => fail(new Error("无法连接语音服务器，请检查网络后重试。")),
      { once: true },
    );
    xhr.addEventListener(
      "timeout",
      () =>
        fail(
          new Error(
            `语音转写或回复等待超过${Math.ceil(safeTimeoutMs / 1000)}秒，本次不会自动重复发送。`,
          ),
        ),
      { once: true },
    );
    xhr.addEventListener(
      "abort",
      () => {
        const error = new Error("本次语音请求已取消。");
        error.name = "AbortError";
        fail(error);
      },
      { once: true },
    );
    Promise.resolve(authSession?.getRequestContext?.() || {})
      .then((authContext) => {
        if (settled) return;
        xhr.open("POST", `${API_BASE_URL}/voice/turn`, true);
        xhr.timeout = safeTimeoutMs;
        xhr.responseType = "json";
        if (authContext?.accessToken) {
          xhr.setRequestHeader(
            "Authorization",
            `Bearer ${authContext.accessToken}`,
          );
        }
        if (authContext?.companionId) {
          xhr.setRequestHeader(
            "X-DengTa-Companion-Id",
            authContext.companionId,
          );
        }
        xhr.send(formData);
      })
      .catch((error) =>
        fail(
          new Error("无法读取登录状态，请重新登录后再发送语音。", {
            cause: error,
          }),
        ),
      );
  });

  return {
    promise,
    abort() {
      if (settled) return;
      const error = new Error("本次语音请求已取消。");
      error.name = "AbortError";
      settled = true;
      rejectTurn?.(error);
      try {
        xhr.abort();
      } catch {
        // Some WebViews throw when aborting an XHR that never opened.
      }
    },
  };
}

let activeAudioPlayback = null;
let activeSpeechController = null;

export function normalizeVoicePlaybackMode(value) {
  return Object.values(VOICE_PLAYBACK_MODES).includes(value)
    ? value
    : VOICE_PLAYBACK_MODES.off;
}

export async function requestExpressiveSpeech(
  messageId,
  {
    sessionId = "",
    speechToken = "",
    fetchImpl = globalThis.fetch,
    timeoutMs = 60_000,
    authSession = defaultAuthSession,
    signal: callerSignal = null,
  } = {},
) {
  const safeMessageId = String(messageId || "").trim();
  const safeSessionId = String(sessionId || "").trim();
  const safeSpeechToken = String(speechToken || "").trim();
  if (!safeMessageId) {
    throw new Error("这条回复还没有可用于自然语音的消息编号。");
  }
  if (!safeSessionId || !safeSpeechToken) {
    throw new Error("这条回复的自然语音凭据已失效，请发送新消息后再试。");
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("当前设备不能连接自然语音服务。");
  }

  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener("abort", abortFromCaller, { once: true });
  }
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    const authContext = await authSession?.getRequestContext?.();
    try {
      response = await fetchImpl(`${API_BASE_URL}/voice/speech`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(authContext?.accessToken
            ? { Authorization: `Bearer ${authContext.accessToken}` }
            : {}),
          ...(authContext?.companionId
            ? {
                "X-DengTa-Companion-Id": authContext.companionId,
              }
            : {}),
        },
        body: JSON.stringify({
          message_id: safeMessageId,
          session_id: safeSessionId,
          speech_token: safeSpeechToken,
        }),
        signal: controller.signal,
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        if (callerSignal?.aborted) {
          const cancelled = new Error("自然语音已停止。", { cause: error });
          cancelled.code = "speech_cancelled";
          throw cancelled;
        }
        throw new Error("自然语音等待超时。", { cause: error });
      }
      throw new Error("暂时无法连接自然语音服务。", { cause: error });
    }

    if (!response.ok) {
      let payload = {};
      try {
        payload = await response.json();
      } catch {
        // 非 JSON 错误响应统一按状态码处理。
      }
      if (
        response.status === 401 &&
        ["invalid_session", "authentication_required"].includes(payload.code)
      ) {
        await authSession?.invalidateSession?.(payload.message);
      }
      throw new Error(
        cleanDisplayText(payload.message, 240) ||
          `自然语音暂时不可用（${response.status}）。`,
      );
    }

    let blob;
    try {
      blob = await response.blob();
    } catch (error) {
      if (error?.name === "AbortError") {
        const cancelled = new Error("自然语音已停止。", { cause: error });
        cancelled.code = "speech_cancelled";
        throw cancelled;
      }
      throw new Error("自然语音下载失败。", { cause: error });
    }
    if (!(blob instanceof Blob) || blob.size === 0) {
      throw new Error("自然语音服务没有返回可播放的声音。");
    }
    return {
      blob,
      provider: response.headers?.get?.("X-DengTa-Voice-Provider") || "cloud",
      emotion: response.headers?.get?.("X-DengTa-Voice-Emotion") || "",
    };
  } finally {
    globalThis.clearTimeout(timer);
    callerSignal?.removeEventListener?.("abort", abortFromCaller);
  }
}

function playAudioBlob(
  blob,
  { AudioImpl = globalThis.Audio, URLImpl = globalThis.URL } = {},
) {
  if (typeof AudioImpl !== "function" || typeof URLImpl?.createObjectURL !== "function") {
    throw new Error("当前设备不能播放云端语音。");
  }

  return new Promise((resolve, reject) => {
    activeAudioPlayback?.stop?.();
    activeAudioPlayback = null;
    const url = URLImpl.createObjectURL(blob);
    const audio = new AudioImpl();
    let finished = false;

    function finish(error, stopped = false) {
      if (finished) return;
      finished = true;
      if (activeAudioPlayback?.audio === audio) activeAudioPlayback = null;
      audio.onended = null;
      audio.onerror = null;
      URLImpl.revokeObjectURL?.(url);
      if (error) reject(error);
      else resolve({ engine: "cloud", stopped });
    }

    activeAudioPlayback = {
      audio,
      stop() {
        try {
          audio.pause?.();
          audio.currentTime = 0;
        } catch {
          // 播放器已经结束时无需再次处理。
        }
        finish(null, true);
      },
    };
    audio.preload = "auto";
    audio.src = url;
    audio.onended = () => finish();
    audio.onerror = () => finish(new Error("自然语音播放失败。"));
    Promise.resolve(audio.play()).catch(() =>
      finish(new Error("手机阻止了自动播放，请先触碰一次页面后重试。")),
    );
  });
}

export async function speakVoiceText(
  value,
  {
    mode = VOICE_PLAYBACK_MODES.off,
    messageId = "",
    sessionId = "",
    speechToken = "",
  } = {},
) {
  const normalizedMode = normalizeVoicePlaybackMode(mode);
  const text = cleanDisplayText(value, 8_000);
  if (!text || normalizedMode === VOICE_PLAYBACK_MODES.off) {
    return { engine: "none" };
  }

  // A new utterance cancels the previous request/audio; stopping must be able
  // to abort a speech fetch that has not returned yet.
  activeSpeechController?.abort();
  activeAudioPlayback?.stop?.();
  const controller = new AbortController();
  activeSpeechController = controller;
  try {
    const speech = await requestExpressiveSpeech(messageId, {
      sessionId,
      speechToken,
      signal: controller.signal,
    });
    if (controller.signal.aborted) {
      return { engine: "none", stopped: true };
    }
    const playback = await playAudioBlob(speech.blob);
    return {
      ...playback,
      provider: speech.provider,
      emotion: speech.emotion,
    };
  } finally {
    if (activeSpeechController === controller) activeSpeechController = null;
  }
}

export async function stopVoiceSpeech() {
  activeSpeechController?.abort();
  activeSpeechController = null;
  activeAudioPlayback?.stop?.();
  activeAudioPlayback = null;
}
