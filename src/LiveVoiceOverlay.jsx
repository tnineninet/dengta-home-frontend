import { useCallback, useEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { Mic, MicOff, PhoneOff, SlidersHorizontal, Volume2, X } from "lucide-react";
import { requestNativeMediaPermissions } from "./live-perception";
import {
  DEFAULT_LIVE_VOICE_SETTINGS,
  LIVE_NEURAL_VOICES,
  clampLivePauseMs,
  clampLiveSpeed,
  createLiveSpeechQueue,
  createSentenceStreamSplitter,
  requestLiveTranscribeAudio,
  unlockLiveAudioOutput,
  warmLiveVoiceSession,
} from "./live-voice-queue";
import {
  VOICE_MAX_DURATION_MS,
  VOICE_RECORDER_TIMESLICE_MS,
  buildVoiceCaptureConstraints,
  buildVoiceRecorderOptions,
  cleanDictatedText,
  createAdaptiveVadTracker,
  createVoiceLevelMonitor,
  formatVoiceLevelMeter,
  selectRecorderMimeType,
  voiceRecordingSupported,
} from "./voice";
import { playWakeChime } from "./voice-wake-word";
import { createLiveVoiceResilienceController } from "./live-voice-resilience";
import "./LiveVoiceOverlay.css";

function getSpeechRecCtor() {
  if (typeof window === "undefined") return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

const LIVE_STORAGE_KEY = "dengta_live_voice_settings_v2";
const SILENCE_ROTATE_MS = 12_000;

function loadLiveSettings() {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return { ...DEFAULT_LIVE_VOICE_SETTINGS };
    }
    const raw =
      window.localStorage.getItem(LIVE_STORAGE_KEY) ||
      window.localStorage.getItem("dengta_live_voice_settings_v1");
    if (!raw) return { ...DEFAULT_LIVE_VOICE_SETTINGS };
    const parsed = JSON.parse(raw);
    return {
      voice: typeof parsed?.voice === "string" ? parsed.voice : "",
      speed: clampLiveSpeed(parsed?.speed),
      pauseMs: clampLivePauseMs(parsed?.pauseMs),
      autoContinue: parsed?.autoContinue !== false,
      voiceBargeIn: parsed?.voiceBargeIn !== false,
    };
  } catch {
    return { ...DEFAULT_LIVE_VOICE_SETTINGS };
  }
}

export default function LiveVoiceOverlay({
  open = false,
  aiName = "伴侣",
  visualPreview = false,
  onClose,
  onSendLiveTurn,
  onSendCloudAudioTurn,
  onAbortGeneration,
}) {
  // phase: connecting | listening | transcribing | thinking | speaking | muted | error
  const [phase, setPhase] = useState("connecting");
  const [userSpeaking, setUserSpeaking] = useState(false);
  const [muted, setMuted] = useState(false);
  const [liveSettings, setLiveSettings] = useState(loadLiveSettings);
  const [showControls, setShowControls] = useState(false);
  // Default to continuous_cloud (works reliably in China, Android APK, Chrome, Edge, Safari
  // with zero Google Speech API hang). Optional browser_fast engine stays in settings drawer.
  const [captureEngine, setCaptureEngine] = useState("continuous_cloud");
  const [userCaption, setUserCaption] = useState("");
  const [aiCaption, setAiCaption] = useState("");
  const [statusHint, setStatusHint] = useState("正在接通连续语音通话…");
  const [micLevel, setMicLevel] = useState(0);
  const [mcpReceipts, setMcpReceipts] = useState([]);
  const [errorText, setErrorText] = useState("");
  const [isOffline, setIsOffline] = useState(
    () => typeof navigator !== "undefined" && navigator.onLine === false,
  );

  const openRef = useRef(open);
  const phaseRef = useRef(phase);
  const mutedRef = useRef(muted);
  const settingsRef = useRef(liveSettings);
  const engineRef = useRef(captureEngine);

  // Persistent full-call audio capture resources (stay open until hang-up)
  const streamRef = useRef(null);
  const levelMonitorRef = useRef(null);
  const vadRef = useRef(null);
  const recorderRef = useRef(null);
  const chunksRef = useRef([]);
  const segmentStartedAtRef = useRef(0);
  const speechDetectedRef = useRef(false);
  const segmentMaxTimerRef = useRef(null);
  const segmentRotatingRef = useRef(false);
  const finalizingUtteranceRef = useRef(false);

  // Optional browser speech recognition engine
  const speechRecRef = useRef(null);
  const browserSilenceTimerRef = useRef(null);
  const browserRetryTimerRef = useRef(null);

  // Turn lifecycle, per-recorder chunks & session generation guards
  const turnIdRef = useRef(0);
  const sessionSeqRef = useRef(0);
  const recorderChunksRef = useRef(new WeakMap());
  const aiNameRef = useRef(aiName);
  const onAbortGenerationRef = useRef(onAbortGeneration);
  const transcribeAbortRef = useRef(null);
  const splitterRef = useRef(createSentenceStreamSplitter());
  const queueRef = useRef(null);
  const previewTimersRef = useRef([]);
  const resilienceRef = useRef(null);
  const lastAutoReconnectAtRef = useRef(0);

  // Stable action refs for callbacks invoked from timers/listeners
  const armContinuousSegmentRef = useRef(null);
  const dispatchCapturedUtteranceRef = useRef(null);
  const interruptAndResumeRef = useRef(null);
  const startCallSessionRef = useRef(null);
  const startBrowserFastListeningRef = useRef(null);

  useEffect(() => {
    openRef.current = open;
  }, [open]);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  useEffect(() => {
    settingsRef.current = liveSettings;
    try {
      window.localStorage.setItem(LIVE_STORAGE_KEY, JSON.stringify(liveSettings));
    } catch {
      // Ignore storage failures.
    }
  }, [liveSettings]);

  useEffect(() => {
    engineRef.current = captureEngine;
  }, [captureEngine]);

  useEffect(() => {
    aiNameRef.current = aiName;
  }, [aiName]);

  useEffect(() => {
    onAbortGenerationRef.current = onAbortGeneration;
  }, [onAbortGeneration]);

  const clearPreviewTimers = useCallback(() => {
    for (const id of previewTimersRef.current) {
      window.clearTimeout(id);
    }
    previewTimersRef.current = [];
  }, []);

  const clearSegmentTimer = useCallback(() => {
    if (segmentMaxTimerRef.current) {
      window.clearTimeout(segmentMaxTimerRef.current);
      segmentMaxTimerRef.current = null;
    }
    if (browserSilenceTimerRef.current) {
      window.clearTimeout(browserSilenceTimerRef.current);
      browserSilenceTimerRef.current = null;
    }
  }, []);

  const stopBrowserSpeechRec = useCallback(() => {
    if (browserSilenceTimerRef.current) {
      window.clearTimeout(browserSilenceTimerRef.current);
      browserSilenceTimerRef.current = null;
    }
    if (browserRetryTimerRef.current) {
      window.clearTimeout(browserRetryTimerRef.current);
      browserRetryTimerRef.current = null;
    }
    const rec = speechRecRef.current;
    speechRecRef.current = null;
    if (rec) {
      try {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        rec.stop();
      } catch {
        // Ignore stopped recognition.
      }
    }
  }, []);

  const stopRecorderSegmentOnly = useCallback(async ({ collect = false } = {}) => {
    if (segmentMaxTimerRef.current) {
      window.clearTimeout(segmentMaxTimerRef.current);
      segmentMaxTimerRef.current = null;
    }
    const rec = recorderRef.current;
    recorderRef.current = null;
    const durationMs = Math.max(0, Date.now() - segmentStartedAtRef.current);
    const hadSpeech = speechDetectedRef.current;
    speechDetectedRef.current = false;
    setUserSpeaking(false);

    if (!rec) {
      chunksRef.current = [];
      return { blob: null, durationMs: 0, hadSpeech: false };
    }

    const mimeType = rec.mimeType || chunksRef.current[0]?.type || "audio/webm";
    try {
      if (rec.state !== "inactive") {
        await new Promise((resolve) => {
          const fallbackTimer = window.setTimeout(resolve, 600);
          rec.addEventListener(
            "stop",
            () => {
              window.clearTimeout(fallbackTimer);
              resolve();
            },
            { once: true },
          );
          try {
            rec.requestData?.();
          } catch {
            // Ignore unsupported requestData.
          }
          rec.stop();
        });
      }
    } catch {
      // Ignore stop errors.
    }

    const capturedChunks = recorderChunksRef.current.get(rec) || chunksRef.current;
    recorderChunksRef.current.delete(rec);
    chunksRef.current = [];
    if (!collect || capturedChunks.length === 0) {
      return { blob: null, durationMs, hadSpeech };
    }
    return {
      blob: new Blob(capturedChunks, { type: mimeType }),
      durationMs,
      hadSpeech,
    };
  }, []);

  const teardownAllMedia = useCallback(() => {
    sessionSeqRef.current += 1;
    clearPreviewTimers();
    clearSegmentTimer();
    stopBrowserSpeechRec();
    try {
      transcribeAbortRef.current?.abort?.();
    } catch {
      // Ignore abort errors.
    }
    transcribeAbortRef.current = null;
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {
        // Ignore stop errors.
      }
    }
    chunksRef.current = [];
    speechDetectedRef.current = false;
    resilienceRef.current?.unwatchStream?.();
    levelMonitorRef.current?.stop?.();
    levelMonitorRef.current = null;
    vadRef.current = null;
    streamRef.current?.getTracks?.().forEach((track) => track.stop());
    streamRef.current = null;
    setMicLevel(0);
    setUserSpeaking(false);
  }, [clearPreviewTimers, clearSegmentTimer, stopBrowserSpeechRec]);

  const ensureSpeechQueue = useCallback(() => {
    if (!queueRef.current) {
      queueRef.current = createLiveSpeechQueue({
        getVoice: () => settingsRef.current.voice,
        getSpeed: () => settingsRef.current.speed,
        onSpeakingSentence(sentence) {
          if (!openRef.current) return;
          const activeName = aiNameRef.current;
          setPhase("speaking");
          setStatusHint(
            settingsRef.current.voiceBargeIn
              ? `${activeName} 正在说话…（可直接开口打断）`
              : `${activeName} 正在说话…（轻点声波球可打断）`,
          );
          setAiCaption((prev) => (prev ? `${prev} ${sentence}` : sentence));
        },
        onSpeakingChange(active) {
          if (active && openRef.current) {
            setPhase("speaking");
          }
        },
        onError(err) {
          if (!openRef.current) return;
          setErrorText(err?.message || "语音播报暂时受限，文字字幕仍可查看。");
        },
      });
    }
    return queueRef.current;
  }, []);

  const runLiveTextTurn = useCallback(
    async (spokenText) => {
      const cleaned = cleanDictatedText(spokenText);
      if (!cleaned) {
        if (openRef.current && !mutedRef.current) {
          armContinuousSegmentRef.current?.();
        }
        return;
      }

      const myTurn = turnIdRef.current + 1;
      turnIdRef.current = myTurn;
      setPhase("thinking");
      setUserCaption(cleaned);
      setAiCaption("");
      setMcpReceipts([]);
      setErrorText("");
      setStatusHint(`听懂了，${aiName} 正在组织回复（第一句生成即刻开口）…`);

      const queue = ensureSpeechQueue();
      queue.resetForNewTurn();
      splitterRef.current.reset();

      let turnErrored = false;

      try {
        await onSendLiveTurn?.(cleaned, {
          onTextDelta(delta) {
            if (turnIdRef.current !== myTurn) return;
            const sentences = splitterRef.current.pushDelta(delta);
            for (const sentence of sentences) {
              queue.enqueue(sentence);
            }
          },
          onDone(assistantMessage) {
            if (turnIdRef.current !== myTurn) return;
            const tail = splitterRef.current.flush();
            for (const sentence of tail) {
              queue.enqueue(sentence);
            }
            const actions = assistantMessage?.tool_calls?.mcp_actions;
            if (Array.isArray(actions) && actions.length > 0) {
              setMcpReceipts(actions);
            }
            if (assistantMessage?.content) {
              setAiCaption(assistantMessage.content);
            }
            queue.markStreamComplete();
          },
          onError(message) {
            if (turnIdRef.current !== myTurn) return;
            turnErrored = true;
            queue.interrupt();
            setErrorText(message || "本轮回复未能完成，请直接再说一次或检查网络。");
            setPhase("error");
            setStatusHint("本轮回复受阻 · 轻点声波球继续通话");
          },
        });

        if (turnIdRef.current !== myTurn || !openRef.current || turnErrored) return;
        queue.markStreamComplete();
        await queue.waitUntilDrained();
        if (turnIdRef.current !== myTurn || !openRef.current) return;

        if (mutedRef.current) {
          setPhase("muted");
          setStatusHint("麦克风已静音 · 取消静音后直接继续说");
          return;
        }
        if (settingsRef.current.autoContinue) {
          playWakeChime();
          armContinuousSegmentRef.current?.({ afterReply: true });
        } else {
          setPhase("muted");
          setStatusHint("回复完毕 · 轻点声波球继续下一句");
        }
      } catch (err) {
        if (turnIdRef.current !== myTurn || !openRef.current) return;
        queue.interrupt();
        setErrorText(err?.message || "语音对话发送失败，请稍后重试。");
        setPhase("error");
        setStatusHint("连接中断 · 轻点声波球重新接通");
      }
    },
    [aiName, ensureSpeechQueue, onSendLiveTurn],
  );

  const dispatchCapturedUtterance = useCallback(async () => {
    if (finalizingUtteranceRef.current) return;
    finalizingUtteranceRef.current = true;
    let captured;
    try {
      captured = await stopRecorderSegmentOnly({ collect: true });
    } finally {
      // Release immediately after segment flush so a subsequent barge-in + Turn 2 is never dropped.
      finalizingUtteranceRef.current = false;
    }
    const { blob, durationMs } = captured || { blob: null, durationMs: 0 };
    if (!openRef.current) return;
    if (!blob || blob.size < 400 || durationMs < 300) {
      if (!mutedRef.current) {
        armContinuousSegmentRef.current?.();
      }
      return;
    }

    const myTurn = turnIdRef.current + 1;
    turnIdRef.current = myTurn;
    setPhase("transcribing");
    setErrorText("");
    setStatusHint("正在听清你说的话…");

    const abortController = new AbortController();
    transcribeAbortRef.current = abortController;

    try {
      const stt = await requestLiveTranscribeAudio(blob, {
        signal: abortController.signal,
      });
      if (turnIdRef.current !== myTurn || !openRef.current) return;
      transcribeAbortRef.current = null;
      await runLiveTextTurn(stt.transcript);
    } catch (sttErr) {
      if (turnIdRef.current !== myTurn || !openRef.current) return;
      transcribeAbortRef.current = null;
      if (sttErr?.name === "AbortError" && sttErr?.code !== "request_timeout") return;

      // Ambient cough / non-speech noise: stay seamlessly in continuous call!
      if (sttErr?.code === "VOICE_EMPTY_TRANSCRIPT") {
        if (!mutedRef.current) {
          armContinuousSegmentRef.current?.({
            customHint: "刚才像环境声 · 直接继续说话就行",
          });
        }
        return;
      }

      // Seamless compatibility fallback if backend hasn't rolled out /voice/transcribe yet
      if (sttErr?.status === 404 && typeof onSendCloudAudioTurn === "function") {
        setPhase("thinking");
        setStatusHint(`正在识别并由 ${aiNameRef.current} 组织回复…`);
        const queue = ensureSpeechQueue();
        queue.resetForNewTurn();
        splitterRef.current.reset();
        try {
          const result = await onSendCloudAudioTurn(blob, durationMs);
          if (turnIdRef.current !== myTurn || !openRef.current) return;
          if (result?.transcript) setUserCaption(result.transcript);
          if (Array.isArray(result?.mcp_actions) && result.mcp_actions.length > 0) {
            setMcpReceipts(result.mcp_actions);
          }
          const reply = String(result?.reply || "").trim();
          if (!reply) {
            throw new Error("未收到 AI 回复，请稍后再试。", { cause: sttErr });
          }
          setAiCaption(reply);
          for (const piece of splitterRef.current.pushDelta(reply)) {
            queue.enqueue(piece);
          }
          for (const tail of splitterRef.current.flush()) {
            queue.enqueue(tail);
          }
          queue.markStreamComplete();
          await queue.waitUntilDrained();
          if (turnIdRef.current !== myTurn || !openRef.current) return;
          if (mutedRef.current) {
            setPhase("muted");
            setStatusHint("麦克风已静音 · 取消静音后直接继续说");
          } else {
            playWakeChime();
            armContinuousSegmentRef.current?.({ afterReply: true });
          }
          return;
        } catch (fallbackErr) {
          if (turnIdRef.current !== myTurn || !openRef.current) return;
          setErrorText(fallbackErr?.message || "云端语音对话暂时受限，请稍后再试。");
          setPhase("error");
          setStatusHint("连接受限 · 轻点声波球重试");
          return;
        }
      }

      setErrorText(sttErr?.message || "语音识别暂时失败，请稍后重试。");
      setPhase("error");
      setStatusHint("语音识别受阻 · 轻点声波球继续通话");
    }
  }, [
    ensureSpeechQueue,
    onSendCloudAudioTurn,
    runLiveTextTurn,
    stopRecorderSegmentOnly,
  ]);

  useEffect(() => {
    dispatchCapturedUtteranceRef.current = dispatchCapturedUtterance;
  }, [dispatchCapturedUtterance]);

  const startBrowserFastListening = useCallback(() => {
    stopBrowserSpeechRec();
    const SpeechRec = getSpeechRecCtor();
    if (!SpeechRec) {
      setCaptureEngine("continuous_cloud");
      engineRef.current = "continuous_cloud";
      armContinuousSegmentRef.current?.();
      return;
    }

    try {
      const rec = new SpeechRec();
      rec.lang = "zh-CN";
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      let finalBuf = "";
      let interimBuf = "";
      let dispatched = false;

      const dispatchNow = () => {
        if (dispatched) return;
        const text = cleanDictatedText(`${finalBuf}${interimBuf}`);
        stopBrowserSpeechRec();
        if (!text) {
          if (openRef.current && !mutedRef.current) {
            startBrowserFastListeningRef.current?.();
          }
          return;
        }
        dispatched = true;
        void runLiveTextTurn(text);
      };

      const scheduleAutoSend = () => {
        if (browserSilenceTimerRef.current) {
          window.clearTimeout(browserSilenceTimerRef.current);
        }
        browserSilenceTimerRef.current = window.setTimeout(() => {
          dispatchNow();
        }, settingsRef.current.pauseMs);
      };

      rec.onresult = (event) => {
        let f = "";
        let inter = "";
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const item = event.results[i];
          const text = cleanDictatedText(item?.[0]?.transcript || "");
          if (!text) continue;
          if (item.isFinal) f += text;
          else inter += text;
        }
        if (f) {
          const needsSpace = /[A-Za-z0-9]$/.test(finalBuf) && /^[A-Za-z0-9]/.test(f);
          finalBuf = `${finalBuf}${needsSpace ? " " : ""}${f}`;
          interimBuf = "";
        } else {
          interimBuf = inter;
        }
        const liveText = cleanDictatedText(`${finalBuf}${interimBuf}`);
        if (liveText) {
          setUserSpeaking(true);
          setUserCaption(liveText);
          setMicLevel(0.68);
          setStatusHint("听见你在说了 · 说完停顿自动接话…");
          scheduleAutoSend();
        }
      };

      rec.onerror = (evt) => {
        stopBrowserSpeechRec();
        if (evt?.error === "not-allowed") {
          setErrorText("麦克风权限被拒绝，请在浏览器或系统设置中开启权限。");
          setPhase("error");
          return;
        }
        if (
          evt?.error === "network" ||
          evt?.error === "service-not-allowed" ||
          evt?.error === "audio-capture" ||
          evt?.error === "language-not-supported"
        ) {
          setCaptureEngine("continuous_cloud");
          engineRef.current = "continuous_cloud";
          setStatusHint("浏览器实时引擎不可用，已自动切回云端直连连续通话…");
          void startCallSessionRef.current?.();
          return;
        }
        if (openRef.current && !mutedRef.current && phaseRef.current === "listening") {
          if (browserRetryTimerRef.current) {
            window.clearTimeout(browserRetryTimerRef.current);
          }
          browserRetryTimerRef.current = window.setTimeout(() => {
            browserRetryTimerRef.current = null;
            if (openRef.current && !mutedRef.current && engineRef.current === "browser_fast") {
              startBrowserFastListeningRef.current?.();
            }
          }, 220);
        }
      };

      rec.onend = () => {
        if (speechRecRef.current === rec) {
          dispatchNow();
        }
      };

      speechRecRef.current = rec;
      setPhase("listening");
      setUserSpeaking(false);
      setErrorText("");
      setStatusHint("通话中（浏览器转写）· 直接开口说话，说完自动接话");
      rec.start();
    } catch {
      setCaptureEngine("continuous_cloud");
      engineRef.current = "continuous_cloud";
      void startCallSessionRef.current?.();
    }
  }, [runLiveTextTurn, stopBrowserSpeechRec]);

  useEffect(() => {
    startBrowserFastListeningRef.current = startBrowserFastListening;
  }, [startBrowserFastListening]);

  const armContinuousSegment = useCallback(
    ({ afterReply = false, customHint = "" } = {}) => {
      if (!openRef.current) return;
      if (mutedRef.current) {
        setPhase("muted");
        setStatusHint("麦克风已静音 · 取消静音后继续说话");
        return;
      }
      if (visualPreview) {
        setPhase("listening");
        setUserSpeaking(false);
        setStatusHint("本地视觉预览态 · 轻点声波球可体验全双工通话动效");
        return;
      }
      if (engineRef.current === "browser_fast") {
        startBrowserFastListening();
        return;
      }

      const stream = streamRef.current;
      if (!stream || stream.getTracks().every((t) => t.readyState === "ended")) {
        void startCallSessionRef.current?.();
        return;
      }

      // Reset current recorder cleanly while keeping persistent mic stream alive
      const oldRec = recorderRef.current;
      recorderRef.current = null;
      if (oldRec && oldRec.state !== "inactive") {
        try {
          oldRec.stop();
        } catch {
          // Ignore stop errors.
        }
      }
      clearSegmentTimer();
      chunksRef.current = [];
      speechDetectedRef.current = false;
      vadRef.current?.resetTurn?.();
      setUserSpeaking(false);

      const options = buildVoiceRecorderOptions(MediaRecorder);
      let recorder;
      try {
        recorder = new MediaRecorder(stream, options);
      } catch {
        try {
          const mimeType = selectRecorderMimeType(MediaRecorder);
          recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
        } catch (recErr) {
          setErrorText(recErr?.message || "当前设备录音器初始化失败，请重试。");
          setPhase("error");
          setStatusHint("录音器未就绪 · 轻点声波球重试");
          return;
        }
      }
      const segmentChunks = [];
      recorderChunksRef.current.set(recorder, segmentChunks);
      chunksRef.current = segmentChunks;
      recorderRef.current = recorder;
      segmentStartedAtRef.current = Date.now();
      recorder.addEventListener("dataavailable", (evt) => {
        if (evt.data?.size > 0) {
          segmentChunks.push(evt.data);
        }
      });
      recorder.start(VOICE_RECORDER_TIMESLICE_MS);

      phaseRef.current = "listening";
      setPhase("listening");
      setErrorText("");
      setStatusHint(
        customHint ||
          (afterReply
            ? "轮到你说了 · 直接开口就行"
            : `通话已接通 · 直接开口说话，说完停顿 ${(settingsRef.current.pauseMs / 1000).toFixed(1)}s 自动接话`),
      );

      // Guard long single utterance
      segmentMaxTimerRef.current = window.setTimeout(() => {
        if (phaseRef.current !== "listening" || !recorderRef.current) return;
        if (speechDetectedRef.current) {
          void dispatchCapturedUtteranceRef.current?.();
        } else {
          // Rotate empty silence segment cleanly so WebM container stays fresh and tiny
          armContinuousSegmentRef.current?.({
            customHint: "持续通话中 · 直接开口说话就行",
          });
        }
      }, VOICE_MAX_DURATION_MS);
    },
    [clearSegmentTimer, startBrowserFastListening, visualPreview],
  );

  useEffect(() => {
    armContinuousSegmentRef.current = armContinuousSegment;
  }, [armContinuousSegment]);

  const interruptAndResume = useCallback(
    ({ resumeListening = true } = {}) => {
      turnIdRef.current += 1;
      clearPreviewTimers();
      try {
        transcribeAbortRef.current?.abort?.();
      } catch {
        // Ignore abort errors.
      }
      transcribeAbortRef.current = null;
      stopBrowserSpeechRec();
      queueRef.current?.interrupt?.();
      splitterRef.current.reset();
      onAbortGeneration?.();
      setErrorText("");
      if (resumeListening && openRef.current && !mutedRef.current) {
        armContinuousSegmentRef.current?.({
          customHint: "已打断对方 · 请直接说",
        });
      } else if (mutedRef.current) {
        setPhase("muted");
        setStatusHint("麦克风已静音 · 取消静音后继续说话");
      }
    },
    [clearPreviewTimers, onAbortGeneration, stopBrowserSpeechRec],
  );

  useEffect(() => {
    interruptAndResumeRef.current = interruptAndResume;
  }, [interruptAndResume]);

  const startCallSession = useCallback(async () => {
    teardownAllMedia();
    const mySession = sessionSeqRef.current + 1;
    sessionSeqRef.current = mySession;
    setErrorText("");
    setMuted(false);
    mutedRef.current = false;

    if (visualPreview) {
      phaseRef.current = "listening";
      setPhase("listening");
      setStatusHint("本地视觉预览页 · 轻点声波球演示通话状态（真实对话请登录正式版）");
      return;
    }

    // Mark connecting synchronously so OS permission sheets or paired bfcache events
    // cannot re-enter startCallSession and abort an in-flight getUserMedia() request.
    phaseRef.current = "connecting";
    setPhase("connecting");

    // Pre-warm HerVoice STT on Render while mic opens
    void warmLiveVoiceSession();

    if (engineRef.current === "browser_fast" && getSpeechRecCtor()) {
      if (Capacitor.isNativePlatform()) {
        const perm = await requestNativeMediaPermissions({ microphone: true }).catch(() => null);
        if (sessionSeqRef.current !== mySession || !openRef.current) return;
        if (perm && perm.microphoneGranted === false) {
          setErrorText("麦克风权限未允许，请在系统设置中为灯塔开启麦克风权限。");
          phaseRef.current = "error";
          setPhase("error");
          setStatusHint("需要麦克风权限 · 授权后轻点声波球重试");
          return;
        }
      }
      if (sessionSeqRef.current !== mySession || !openRef.current) return;
      phaseRef.current = "listening";
      startBrowserFastListening();
      return;
    }

    if (!voiceRecordingSupported()) {
      setErrorText("当前浏览器不支持连续麦克风采集，请使用 Chrome / Edge / Safari 或灯塔 App。");
      phaseRef.current = "error";
      setPhase("error");
      setStatusHint("当前环境不支持麦克风 · 请更换浏览器");
      return;
    }

    setStatusHint("正在请求麦克风并接通连续语音通话…");

    try {
      if (Capacitor.isNativePlatform()) {
        const perm = await requestNativeMediaPermissions({ microphone: true }).catch(() => null);
        if (sessionSeqRef.current !== mySession || !openRef.current) return;
        if (perm && perm.microphoneGranted === false) {
          throw new Error("麦克风权限未允许，请在手机系统应用权限中开启麦克风。");
        }
      }
      const stream = await navigator.mediaDevices.getUserMedia(
        buildVoiceCaptureConstraints(),
      );
      if (sessionSeqRef.current !== mySession || !openRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      resilienceRef.current?.watchStream?.(stream);
      vadRef.current = createAdaptiveVadTracker({
        pauseMs: settingsRef.current.pauseMs,
      });

      // Single persistent AudioContext + VAD monitor running across the ENTIRE call
      levelMonitorRef.current = createVoiceLevelMonitor(stream, {
        intervalMs: 80,
        onLevel(normalized, rms, meta) {
          if (!openRef.current) return;
          if (mutedRef.current) {
            setMicLevel(0);
            return;
          }
          setMicLevel(normalized);
          if (meta?.running === false) return;

          const curPhase = phaseRef.current;
          const vad = vadRef.current;
          if (!vad) return;

          if (curPhase === "speaking" && settingsRef.current.voiceBargeIn) {
            const res = vad.feed(rms, { mode: "speaking" });
            if (res.event === "barge_in") {
              interruptAndResumeRef.current?.({ resumeListening: true });
            }
            return;
          }

          if (curPhase !== "listening") return;

          const res = vad.feed(rms, {
            mode: "listening",
            pauseMs: settingsRef.current.pauseMs,
          });
          if (res.event === "speech_start") {
            speechDetectedRef.current = true;
            setUserSpeaking(true);
            setStatusHint("听见你在说了…");
          } else if (res.event === "pausing" && speechDetectedRef.current && res.silenceMs >= 320) {
            setStatusHint("说完停顿中 · 即将自动接话…");
          } else if (res.event === "utterance_end") {
            void dispatchCapturedUtteranceRef.current?.();
          } else if (
            !speechDetectedRef.current &&
            !segmentRotatingRef.current &&
            Date.now() - segmentStartedAtRef.current >= SILENCE_ROTATE_MS
          ) {
            // Silently rotate idle silence segment every 12s to keep WebM header clean & memory flat
            segmentRotatingRef.current = true;
            try {
              armContinuousSegmentRef.current?.({
                customHint: `持续通话中 · 直接开口说话就行`,
              });
            } finally {
              segmentRotatingRef.current = false;
            }
          }
        },
      });

      playWakeChime();
      armContinuousSegmentRef.current?.();
    } catch (err) {
      if (sessionSeqRef.current !== mySession || !openRef.current) return;
      setErrorText(err?.message || "无法开启麦克风，请检查浏览器或系统麦克风权限。");
      phaseRef.current = "error";
      setPhase("error");
      setStatusHint("麦克风未就绪 · 轻点声波球重新接通");
    }
  }, [startBrowserFastListening, teardownAllMedia, visualPreview]);

  useEffect(() => {
    startCallSessionRef.current = startCallSession;
  }, [startCallSession]);

  useEffect(() => {
    if (!open) return undefined;
    // Never treat "connecting" as recoverable: dismissing an OS mic permission sheet
    // fires visibilitychange("visible") while getUserMedia() is still awaiting user grant.
    const isRecoverablePhase = (p) => p === "listening" || p === "error";
    let resilience = null;
    if (!visualPreview) {
      resilience = createLiveVoiceResilienceController({
        onVisibilityResume({ tracksEnded, restoredFromPageHide }) {
          if (!openRef.current) return;
          unlockLiveAudioOutput();
          levelMonitorRef.current?.resume?.();
          if (mutedRef.current) return;
          const curPhase = phaseRef.current;
          if (!isRecoverablePhase(curPhase)) {
            // Do not abort active connecting/transcribing/thinking/speaking;
            // armContinuousSegment recovers ended mic tracks once AI finishes speaking.
            return;
          }
          if (engineRef.current === "browser_fast") {
            if (!speechRecRef.current) {
              startBrowserFastListeningRef.current?.();
            }
            return;
          }
          if (tracksEnded || restoredFromPageHide || !streamRef.current) {
            const nowMs = Date.now();
            if (nowMs - lastAutoReconnectAtRef.current >= 3000) {
              lastAutoReconnectAtRef.current = nowMs;
              setStatusHint("回到通话中 · 正在自动恢复麦克风…");
              void startCallSessionRef.current?.();
            } else {
              phaseRef.current = "error";
              setPhase("error");
              setStatusHint("麦克风连接已中断 · 轻点声波球重新接通");
            }
          }
        },
        onMicTrackEnded({ hidden }) {
          if (!openRef.current || mutedRef.current || hidden) return;
          if (!isRecoverablePhase(phaseRef.current)) return;
          const nowMs = Date.now();
          if (nowMs - lastAutoReconnectAtRef.current >= 3000) {
            lastAutoReconnectAtRef.current = nowMs;
            setStatusHint("检测到麦克风中断 · 正在尝试重新连接…");
            void startCallSessionRef.current?.();
          } else {
            setErrorText("麦克风被系统或蓝牙设备中断，请轻点声波球重新接通。");
            phaseRef.current = "error";
            setPhase("error");
            setStatusHint("麦克风已断开 · 轻点声波球重试");
          }
        },
        onPageHide() {
          turnIdRef.current += 1;
          queueRef.current?.interrupt?.();
          onAbortGenerationRef.current?.();
          teardownAllMedia();
          // Update phaseRef synchronously before bfcache freezes the page (prior to passive effects).
          const nextPhase = mutedRef.current ? "muted" : "error";
          phaseRef.current = nextPhase;
          setPhase(nextPhase);
          if (!mutedRef.current) {
            setStatusHint("通话曾切至后台 · 回到前台自动恢复或轻点声波球");
          }
        },
        onOffline() {
          if (!openRef.current) return;
          setIsOffline(true);
          if (isRecoverablePhase(phaseRef.current)) {
            setStatusHint("网络已断开 · 恢复连接后自动继续通话");
          }
        },
        onOnline() {
          if (!openRef.current) return;
          setIsOffline(false);
          const docHidden =
            typeof document !== "undefined" && document.visibilityState === "hidden";
          if (phaseRef.current === "error" && !mutedRef.current && !docHidden) {
            setErrorText("");
            setStatusHint("网络已恢复 · 正在重新接通通话…");
            void startCallSessionRef.current?.();
          } else if (phaseRef.current === "listening" && !mutedRef.current) {
            setStatusHint("网络已恢复 · 可以直接继续说话");
          }
        },
      });
      resilienceRef.current = resilience;
      resilience.start();
    }
    const bootTimer = window.setTimeout(() => {
      if (!openRef.current) return;
      lastAutoReconnectAtRef.current = 0;
      setIsOffline(typeof navigator !== "undefined" && navigator.onLine === false);
      void startCallSessionRef.current?.();
    }, 20);
    return () => {
      window.clearTimeout(bootTimer);
      resilience?.stop?.();
      if (resilienceRef.current === resilience) {
        resilienceRef.current = null;
      }
      turnIdRef.current += 1;
      teardownAllMedia();
      queueRef.current?.interrupt?.();
      onAbortGenerationRef.current?.();
    };
  }, [open, teardownAllMedia, visualPreview]);

  if (!open) return null;

  function runPreviewDemoCycle() {
    clearPreviewTimers();
    setUserCaption("（预览演示）今天下班好累，陪我聊两句吧。");
    setAiCaption("");
    setUserSpeaking(true);
    setPhase("listening");
    setStatusHint("听见你在说了…（停顿 1.2 秒后自动转入对方回应）");

    previewTimersRef.current.push(
      window.setTimeout(() => {
        if (!openRef.current) return;
        setUserSpeaking(false);
        setPhase("thinking");
        setStatusHint(`听懂了，${aiName} 正在组织回复…`);
      }, 900),
      window.setTimeout(() => {
        if (!openRef.current) return;
        setPhase("speaking");
        setAiCaption("辛苦啦，先深呼吸一下，我在呢，慢慢跟我说说今天发生了什么。");
        setStatusHint(`${aiName} 正在说话…（可直接开口打断）`);
      }, 1800),
      window.setTimeout(() => {
        if (!openRef.current) return;
        setPhase("listening");
        setStatusHint("本地视觉预览页 · 真实连续语音通话请在正式站或 App 登录后使用");
      }, 4200),
    );
  }

  function toggleMute() {
    if (phase !== "speaking") {
      unlockLiveAudioOutput();
    }
    const nextMuted = !muted;
    setMuted(nextMuted);
    mutedRef.current = nextMuted;
    streamRef.current?.getAudioTracks?.().forEach((track) => {
      track.enabled = !nextMuted;
    });
    if (nextMuted) {
      stopBrowserSpeechRec();
      void stopRecorderSegmentOnly({ collect: false });
      if (phase === "listening") {
        setPhase("muted");
        setStatusHint("麦克风已静音 · 取消静音后直接继续说");
      }
    } else if (phase === "muted" || phase === "error") {
      armContinuousSegmentRef.current?.({ customHint: "已取消静音 · 直接开口说话就行" });
    }
  }

  function handleOrbClick() {
    unlockLiveAudioOutput();
    if (visualPreview) {
      runPreviewDemoCycle();
      return;
    }
    if (phase === "speaking" || phase === "thinking" || phase === "transcribing") {
      interruptAndResume({ resumeListening: true });
      return;
    }
    if (phase === "muted") {
      if (!muted) {
        armContinuousSegmentRef.current?.({ customHint: "直接开口说话就行" });
      } else {
        toggleMute();
      }
      return;
    }
    if (phase === "error") {
      void startCallSession();
      return;
    }
    // If user is already mid-sentence and wants an instant cut without waiting pauseMs,
    // gently allow orb tap to cut immediately while keeping normal flow 100% hands-free.
    if (phase === "listening" && speechDetectedRef.current && recorderRef.current) {
      void dispatchCapturedUtterance();
    }
  }

  const orbScale =
    phase === "listening" && !muted
      ? 1 + Math.min(0.2, micLevel * 0.2)
      : phase === "speaking"
        ? 1.07
        : 1;

  const activeStep =
    phase === "speaking"
      ? 3
      : phase === "transcribing" || phase === "thinking"
        ? 2
        : 1;

  return (
    <div
      className="live-voice-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Live 全双工连续语音通话"
    >
      <div className={`live-voice-sheet is-${phase}`}>
        <header className="live-voice-header">
          <div className="live-voice-title">
            <span className={`live-voice-dot is-${phase}`} aria-hidden="true" />
            <strong>{aiName} · Live</strong>
            <span className="live-voice-mode-badge">
              {isOffline ? "离线等待中" : muted ? "已静音" : "免手连续通话"}
            </span>
          </div>
          <div className="live-voice-header-actions">
            <button
              type="button"
              className={`live-voice-icon-btn${showControls ? " is-active" : ""}`}
              aria-label="音色与节奏调节"
              aria-expanded={showControls}
              onClick={() => setShowControls((v) => !v)}
            >
              <SlidersHorizontal size={18} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="live-voice-icon-btn"
              aria-label="挂断并关闭 Live 通话"
              onClick={() => {
                interruptAndResume({ resumeListening: false });
                teardownAllMedia();
                onClose?.();
              }}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        </header>

        {visualPreview && (
          <p className="live-voice-preview-banner" role="note">
            当前为本地视觉预览页（未连接账号与语音后端）。请打开正式版 www.dengtahome.com 或灯塔 App 登录后进行真实连续语音通话。
          </p>
        )}

        {showControls && (
          <section className="live-voice-controls" aria-label="Live 语音音色与节奏设置">
            <label>
              <span>AI 神经网络音色（内置免 Key）</span>
              <select
                value={liveSettings.voice}
                onChange={(e) =>
                  setLiveSettings((prev) => ({ ...prev, voice: e.target.value }))
                }
              >
                {LIVE_NEURAL_VOICES.map((item) => (
                  <option key={item.id || "default"} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>AI 语速：{liveSettings.speed.toFixed(2)}x（越低越舒缓）</span>
              <input
                type="range"
                min="0.75"
                max="1.25"
                step="0.05"
                value={liveSettings.speed}
                onChange={(e) =>
                  setLiveSettings((prev) => ({
                    ...prev,
                    speed: clampLiveSpeed(e.target.value),
                  }))
                }
              />
            </label>
            <label>
              <span>说完停顿多久接话：{(liveSettings.pauseMs / 1000).toFixed(1)} 秒</span>
              <input
                type="range"
                min="900"
                max="3000"
                step="100"
                value={liveSettings.pauseMs}
                onChange={(e) =>
                  setLiveSettings((prev) => ({
                    ...prev,
                    pauseMs: clampLivePauseMs(e.target.value),
                  }))
                }
              />
            </label>
            <label>
              <span>听写引擎</span>
              <select
                value={captureEngine}
                onChange={(e) => {
                  const next = e.target.value === "browser_fast" ? "browser_fast" : "continuous_cloud";
                  setCaptureEngine(next);
                  engineRef.current = next;
                  void startCallSession();
                }}
              >
                <option value="continuous_cloud">云端直连连续听（推荐 · 国内与手机稳定）</option>
                {getSpeechRecCtor() && (
                  <option value="browser_fast">浏览器实时转写（需外网环境）</option>
                )}
              </select>
            </label>
            <label className="live-voice-checkbox">
              <input
                type="checkbox"
                checked={liveSettings.voiceBargeIn}
                onChange={(e) =>
                  setLiveSettings((prev) => ({
                    ...prev,
                    voiceBargeIn: e.target.checked,
                  }))
                }
              />
              <span>对方说话时，直接开口即可自然打断</span>
            </label>
          </section>
        )}

        <div className="live-voice-steps" aria-label="当前通话阶段">
          <span className={activeStep === 1 ? "is-active" : ""}>1. 直接说话</span>
          <span className="live-voice-step-arrow" aria-hidden="true">→</span>
          <span className={activeStep === 2 ? "is-active" : ""}>2. 停顿接话</span>
          <span className="live-voice-step-arrow" aria-hidden="true">→</span>
          <span className={activeStep === 3 ? "is-active" : ""}>3. 对方回应</span>
        </div>

        <div className="live-voice-stage">
          <button
            type="button"
            className={`live-voice-orb is-${phase}${userSpeaking ? " is-user-speaking" : ""}`}
            style={{ transform: `scale(${orbScale.toFixed(3)})` }}
            onClick={handleOrbClick}
            aria-label={
              phase === "speaking" || phase === "thinking" || phase === "transcribing"
                ? "轻点打断对方并说话"
                : phase === "muted"
                  ? "取消静音继续通话"
                  : phase === "error"
                    ? "重新接通麦克风"
                    : "持续通话声波球"
            }
          >
            <span className="live-voice-orb-ring" aria-hidden="true" />
            <span className="live-voice-orb-core" aria-hidden="true">
              {phase === "speaking" ? (
                <Volume2 size={34} />
              ) : muted || phase === "error" ? (
                <MicOff size={32} />
              ) : (
                <Mic size={34} />
              )}
            </span>
          </button>

          <p className="live-voice-status" role="status" aria-live="polite">
            {statusHint}
            {phase === "listening" && !muted && !visualPreview
              ? ` ${formatVoiceLevelMeter(micLevel)}`
              : ""}
          </p>

          {errorText && (
            <p className="live-voice-error" role="alert">
              {errorText}
            </p>
          )}
        </div>

        <div className="live-voice-captions" aria-label="实时对话字幕">
          {userCaption && (
            <div className="live-voice-caption is-user">
              <small>你说</small>
              <p>{userCaption}</p>
            </div>
          )}
          {aiCaption && (
            <div className="live-voice-caption is-ai">
              <small>{aiName}</small>
              <p>{aiCaption}</p>
            </div>
          )}
          {mcpReceipts.length > 0 && (
            <div className="live-voice-mcp-receipts">
              {mcpReceipts.map((item, idx) => (
                <span key={`${item.tool}-${idx}`} className={item.ok === false ? "is-failed" : ""}>
                  {item.ok === false ? "未完成" : "已执行"} · {item.connection || "MCP"} · {item.tool}
                </span>
              ))}
            </div>
          )}
        </div>

        <footer className="live-voice-footer live-voice-footer-call">
          <button
            type="button"
            className={`live-voice-action-btn${muted ? " is-muted" : ""}`}
            onClick={toggleMute}
          >
            {muted ? <MicOff size={16} aria-hidden="true" /> : <Mic size={16} aria-hidden="true" />}
            <span>{muted ? "取消静音" : "静音麦克风"}</span>
          </button>
          <button
            type="button"
            className="live-voice-action-btn is-danger"
            onClick={() => {
              interruptAndResume({ resumeListening: false });
              teardownAllMedia();
              onClose?.();
            }}
          >
            <PhoneOff size={16} aria-hidden="true" />
            <span>挂断通话</span>
          </button>
        </footer>
      </div>
    </div>
  );
}
