import { useCallback, useEffect, useRef, useState } from "react";
import { Mic, MicOff, PhoneOff, SlidersHorizontal, Volume2, X } from "lucide-react";
import {
  DEFAULT_LIVE_VOICE_SETTINGS,
  LIVE_NEURAL_VOICES,
  clampLivePauseMs,
  clampLiveSpeed,
  createLiveSpeechQueue,
  createSentenceStreamSplitter,
} from "./live-voice-queue";
import {
  VOICE_MAX_DURATION_MS,
  VOICE_RECORDER_TIMESLICE_MS,
  buildVoiceCaptureConstraints,
  buildVoiceRecorderOptions,
  cleanDictatedText,
  createVoiceLevelMonitor,
  formatVoiceLevelMeter,
  selectRecorderMimeType,
  voiceRecordingSupported,
} from "./voice";
import { playWakeChime } from "./voice-wake-word";
import "./LiveVoiceOverlay.css";

function getSpeechRecCtor() {
  if (typeof window === "undefined") return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

const LIVE_STORAGE_KEY = "dengta_live_voice_settings_v1";

function loadLiveSettings() {
  try {
    const raw = window.localStorage.getItem(LIVE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_LIVE_VOICE_SETTINGS };
    const parsed = JSON.parse(raw);
    return {
      voice: typeof parsed?.voice === "string" ? parsed.voice : "",
      speed: clampLiveSpeed(parsed?.speed),
      pauseMs: clampLivePauseMs(parsed?.pauseMs),
      autoContinue: parsed?.autoContinue !== false,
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
  const [phase, setPhase] = useState("idle"); // idle | listening | thinking | speaking | error
  const [liveSettings, setLiveSettings] = useState(loadLiveSettings);
  const [showControls, setShowControls] = useState(false);
  const [captureMode, setCaptureMode] = useState(() =>
    getSpeechRecCtor() ? "realtime" : "cloud_vad",
  );
  const [userCaption, setUserCaption] = useState("");
  const [aiCaption, setAiCaption] = useState("");
  const [statusHint, setStatusHint] = useState("点击声波球开始 Live 语音对话");
  const [micLevel, setMicLevel] = useState(0);
  const [mcpReceipts, setMcpReceipts] = useState([]);
  const [errorText, setErrorText] = useState("");

  const openRef = useRef(open);
  const phaseRef = useRef(phase);
  const settingsRef = useRef(liveSettings);
  const captureModeRef = useRef(captureMode);
  const speechRecRef = useRef(null);
  const silenceTimerRef = useRef(null);
  const recorderRef = useRef(null);
  const streamRef = useRef(null);
  const levelMonitorRef = useRef(null);
  const chunksRef = useRef([]);
  const vadHadSpeechRef = useRef(false);
  const vadLastVoiceAtRef = useRef(0);
  const vadStartedAtRef = useRef(0);
  const vadMaxTimerRef = useRef(null);
  const turnIdRef = useRef(0);
  const splitterRef = useRef(createSentenceStreamSplitter());
  const queueRef = useRef(null);
  const startListeningRef = useRef(null);

  useEffect(() => {
    openRef.current = open;
  }, [open]);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    settingsRef.current = liveSettings;
    try {
      window.localStorage.setItem(LIVE_STORAGE_KEY, JSON.stringify(liveSettings));
    } catch {
      // Ignore storage failures.
    }
  }, [liveSettings]);

  useEffect(() => {
    captureModeRef.current = captureMode;
  }, [captureMode]);

  const clearTimers = useCallback(() => {
    if (silenceTimerRef.current) {
      window.clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    if (vadMaxTimerRef.current) {
      window.clearTimeout(vadMaxTimerRef.current);
      vadMaxTimerRef.current = null;
    }
  }, []);

  const stopCapture = useCallback(() => {
    clearTimers();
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
    levelMonitorRef.current?.stop?.();
    levelMonitorRef.current = null;
    const mediaRec = recorderRef.current;
    recorderRef.current = null;
    if (mediaRec && mediaRec.state !== "inactive") {
      try {
        mediaRec.stop();
      } catch {
        // Ignore stopped MediaRecorder.
      }
    }
    streamRef.current?.getTracks?.().forEach((track) => track.stop());
    streamRef.current = null;
    chunksRef.current = [];
    setMicLevel(0);
  }, [clearTimers]);

  const ensureSpeechQueue = useCallback(() => {
    if (!queueRef.current) {
      queueRef.current = createLiveSpeechQueue({
        getVoice: () => settingsRef.current.voice,
        getSpeed: () => settingsRef.current.speed,
        onSpeakingSentence(sentence) {
          setPhase("speaking");
          setStatusHint("AI 正在边生成边播报 · 点击声波球随时打断");
          setAiCaption((prev) => (prev ? `${prev} ${sentence}` : sentence));
        },
        onSpeakingChange(active) {
          if (active) {
            setPhase("speaking");
          }
        },
        onError(err) {
          setErrorText(err?.message || "语音播报暂时受限，可查看字幕继续对话。");
        },
      });
    }
    return queueRef.current;
  }, []);

  const interruptAll = useCallback(
    ({ resumeListening = false } = {}) => {
      turnIdRef.current += 1;
      stopCapture();
      queueRef.current?.interrupt?.();
      splitterRef.current.reset();
      onAbortGeneration?.();
      setErrorText("");
      if (resumeListening && openRef.current) {
        window.setTimeout(() => {
          if (openRef.current) startListeningRef.current?.();
        }, 120);
      } else {
        setPhase("idle");
        setStatusHint("已打断 · 点击声波球继续说话");
      }
    },
    [onAbortGeneration, stopCapture],
  );

  const runLiveTextTurn = useCallback(
    async (spokenText) => {
      const cleaned = cleanDictatedText(spokenText);
      if (!cleaned) {
        if (openRef.current && settingsRef.current.autoContinue) {
          startListeningRef.current?.();
        } else {
          setPhase("idle");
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
      setStatusHint("正在理解并思考（支持 Kiwi 记忆与 MCP 工具）…");

      const queue = ensureSpeechQueue();
      queue.resetForNewTurn();
      splitterRef.current.reset();

      if (visualPreview) {
        const previewReply =
          "我听见啦！Live 语音通话模式已开启，第一句话生成完就会立刻开口回应你。";
        for (const piece of splitterRef.current.pushDelta(previewReply)) {
          queue.enqueue(piece);
        }
        for (const tail of splitterRef.current.flush()) {
          queue.enqueue(tail);
        }
        setAiCaption(previewReply);
        setPhase("idle");
        setStatusHint("预览模式 · 登录后可进行真实语音对话与发声");
        return;
      }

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
            queue.interrupt();
            setErrorText(message || "本轮回复未能完成，点击声波球可重试。");
            setPhase("error");
            setStatusHint("回复中断 · 点击声波球重新说话");
          },
        });

        queue.markStreamComplete();
        await queue.waitUntilDrained();
        if (turnIdRef.current !== myTurn || !openRef.current) return;
        if (settingsRef.current.autoContinue) {
          playWakeChime();
          startListeningRef.current?.();
        } else {
          setPhase("idle");
          setStatusHint("回复完毕 · 点击声波球说下一句");
        }
      } catch (err) {
        if (turnIdRef.current !== myTurn || !openRef.current) return;
        queue.interrupt();
        setErrorText(err?.message || "语音对话发送失败，请重试。");
        setPhase("error");
        setStatusHint("发送失败 · 点击声波球重试");
      }
    },
    [ensureSpeechQueue, onSendLiveTurn, visualPreview],
  );

  const finishCloudVadAndSend = useCallback(async () => {
    const mediaRec = recorderRef.current;
    if (!mediaRec) return;
    recorderRef.current = null;
    clearTimers();
    const durationMs = Math.max(0, Date.now() - vadStartedAtRef.current);
    const levelSummary = levelMonitorRef.current?.stop?.() || null;
    levelMonitorRef.current = null;
    setMicLevel(0);

    try {
      await new Promise((resolve) => {
        if (mediaRec.state === "inactive") {
          resolve();
          return;
        }
        mediaRec.addEventListener("stop", resolve, { once: true });
        mediaRec.stop();
      });
    } catch {
      // Ignore stop error.
    }

    streamRef.current?.getTracks?.().forEach((track) => track.stop());
    streamRef.current = null;

    const chunks = chunksRef.current;
    chunksRef.current = [];
    if (durationMs < 400 || levelSummary?.isSilent || chunks.length === 0) {
      setPhase("idle");
      setStatusHint("没有听清人声 · 点击声波球再试一次");
      return;
    }

    const mimeType = mediaRec.mimeType || chunks[0]?.type || "audio/webm";
    const blob = new Blob(chunks, { type: mimeType });
    const myTurn = turnIdRef.current + 1;
    turnIdRef.current = myTurn;
    setPhase("thinking");
    setAiCaption("");
    setMcpReceipts([]);
    setErrorText("");
    setStatusHint("云端识别并思考中…");

    const queue = ensureSpeechQueue();
    queue.resetForNewTurn();
    splitterRef.current.reset();

    try {
      const result = await onSendCloudAudioTurn?.(blob, durationMs);
      if (turnIdRef.current !== myTurn || !openRef.current) return;
      if (result?.transcript) setUserCaption(result.transcript);
      if (Array.isArray(result?.mcp_actions) && result.mcp_actions.length > 0) {
        setMcpReceipts(result.mcp_actions);
      }
      const reply = String(result?.reply || "").trim();
      if (reply) {
        setAiCaption(reply);
        for (const piece of splitterRef.current.pushDelta(reply)) {
          queue.enqueue(piece);
        }
        for (const tail of splitterRef.current.flush()) {
          queue.enqueue(tail);
        }
      }
      queue.markStreamComplete();
      await queue.waitUntilDrained();
      if (turnIdRef.current !== myTurn || !openRef.current) return;
      if (settingsRef.current.autoContinue) {
        playWakeChime();
        startListeningRef.current?.();
      } else {
        setPhase("idle");
        setStatusHint("回复完毕 · 点击声波球说下一句");
      }
    } catch (err) {
      if (turnIdRef.current !== myTurn || !openRef.current) return;
      setErrorText(err?.message || "云端语音轮次失败，请重试。");
      setPhase("error");
      setStatusHint("识别失败 · 点击声波球重试");
    }
  }, [clearTimers, ensureSpeechQueue, onSendCloudAudioTurn]);

  const startCloudVadListening = useCallback(async () => {
    stopCapture();
    if (visualPreview) {
      setPhase("listening");
      setStatusHint("预览模式 · 模拟 Live 聆听状态（登录后启用真实麦克风）");
      return;
    }
    if (!voiceRecordingSupported()) {
      setErrorText("当前浏览器不支持麦克风录音，请使用 Chrome / Edge / Safari。");
      setPhase("error");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia(
        buildVoiceCaptureConstraints(),
      );
      if (!openRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      chunksRef.current = [];
      vadHadSpeechRef.current = false;
      vadStartedAtRef.current = Date.now();
      vadLastVoiceAtRef.current = Date.now();

      const options = buildVoiceRecorderOptions(MediaRecorder);
      let recorder;
      try {
        recorder = new MediaRecorder(stream, options);
      } catch {
        const mimeType = selectRecorderMimeType(MediaRecorder);
        recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      }
      recorderRef.current = recorder;
      recorder.addEventListener("dataavailable", (evt) => {
        if (evt.data?.size > 0) chunksRef.current.push(evt.data);
      });
      recorder.start(VOICE_RECORDER_TIMESLICE_MS);

      setPhase("listening");
      setErrorText("");
      setStatusHint(
        `云端稳态聆听中 · 说完停顿 ${(settingsRef.current.pauseMs / 1000).toFixed(1)}s 自动发送`,
      );

      levelMonitorRef.current = createVoiceLevelMonitor(stream, {
        onLevel(normalized, rms) {
          setMicLevel(normalized);
          const now = Date.now();
          if (rms >= 0.015) {
            vadHadSpeechRef.current = true;
            vadLastVoiceAtRef.current = now;
          } else if (
            vadHadSpeechRef.current &&
            now - vadLastVoiceAtRef.current >= settingsRef.current.pauseMs &&
            now - vadStartedAtRef.current >= 600
          ) {
            void finishCloudVadAndSend();
          }
        },
      });

      vadMaxTimerRef.current = window.setTimeout(() => {
        void finishCloudVadAndSend();
      }, VOICE_MAX_DURATION_MS);
    } catch (err) {
      setErrorText(err?.message || "无法开启麦克风，请检查系统权限。");
      setPhase("error");
      setStatusHint("麦克风未就绪 · 点击声波球重试");
    }
  }, [finishCloudVadAndSend, stopCapture, visualPreview]);

  const startListening = useCallback(() => {
    stopCapture();
    setErrorText("");
    if (visualPreview) {
      setPhase("listening");
      setStatusHint("Live 预览态 · 登录后即可实时流式语音对话与分句发声");
      return;
    }
    const SpeechRec = getSpeechRecCtor();
    if (captureModeRef.current === "cloud_vad" || !SpeechRec) {
      void startCloudVadListening();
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
        stopCapture();
        if (!text) {
          setPhase("idle");
          setStatusHint("没听清内容 · 点击声波球重新说话");
          return;
        }
        dispatched = true;
        void runLiveTextTurn(text);
      };

      const scheduleAutoSend = () => {
        if (silenceTimerRef.current) window.clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = window.setTimeout(() => {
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
          setUserCaption(liveText);
          setMicLevel(0.7);
          scheduleAutoSend();
        }
      };

      rec.onerror = (evt) => {
        stopCapture();
        if (evt?.error === "network" || evt?.error === "service-not-allowed") {
          setCaptureMode("cloud_vad");
          captureModeRef.current = "cloud_vad";
          setStatusHint("浏览器实时引擎受限，已自动切至云端稳态聆听…");
          void startCloudVadListening();
          return;
        }
        if (evt?.error === "not-allowed") {
          setErrorText("麦克风权限被拒绝，请在浏览器或系统设置中开启权限。");
          setPhase("error");
          return;
        }
        if (evt?.error === "no-speech") {
          setPhase("idle");
          setStatusHint("安静了一会儿 · 点击声波球继续说话");
        }
      };

      rec.onend = () => {
        if (speechRecRef.current === rec) {
          dispatchNow();
        }
      };

      speechRecRef.current = rec;
      setPhase("listening");
      setUserCaption("");
      setStatusHint(
        `实时聆听中 · 停顿 ${(settingsRef.current.pauseMs / 1000).toFixed(1)}s 自动发声回应`,
      );
      rec.start();
    } catch {
      setCaptureMode("cloud_vad");
      captureModeRef.current = "cloud_vad";
      void startCloudVadListening();
    }
  }, [runLiveTextTurn, startCloudVadListening, stopCapture, visualPreview]);

  useEffect(() => {
    startListeningRef.current = startListening;
  }, [startListening]);

  useEffect(() => {
    if (!open) return undefined;
    const bootTimer = window.setTimeout(() => {
      if (!openRef.current) return;
      playWakeChime();
      startListeningRef.current?.();
    }, 30);
    return () => {
      window.clearTimeout(bootTimer);
      turnIdRef.current += 1;
      stopCapture();
      queueRef.current?.interrupt?.();
    };
  }, [open, stopCapture]);

  if (!open) return null;

  function handleOrbClick() {
    if (phase === "speaking" || phase === "thinking") {
      interruptAll({ resumeListening: true });
      return;
    }
    if (phase === "listening") {
      if (recorderRef.current) {
        void finishCloudVadAndSend();
      } else if (speechRecRef.current) {
        const text = cleanDictatedText(userCaption);
        stopCapture();
        if (text) void runLiveTextTurn(text);
        else {
          setPhase("idle");
          setStatusHint("已暂停聆听 · 点击声波球重新说话");
        }
      } else {
        setPhase("idle");
      }
      return;
    }
    startListening();
  }

  const orbScale =
    phase === "listening"
      ? 1 + Math.min(0.16, micLevel * 0.16)
      : phase === "speaking"
        ? 1.06
        : 1;

  return (
    <div
      className="live-voice-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Live 实时语音对话"
    >
      <div className={`live-voice-sheet is-${phase}`}>
        <header className="live-voice-header">
          <div className="live-voice-title">
            <span className={`live-voice-dot is-${phase}`} aria-hidden="true" />
            <strong>与 {aiName} · Live 语音通话</strong>
            <span className="live-voice-mode-badge">
              {captureMode === "realtime" ? "实时流式" : "云端稳态"}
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
              aria-label="关闭 Live 语音对话"
              onClick={() => {
                interruptAll({ resumeListening: false });
                onClose?.();
              }}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        </header>

        {showControls && (
          <section className="live-voice-controls" aria-label="Live 语音音色与停顿节奏设置">
            <label>
              <span>AI 神经网络音色（免 Key）</span>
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
              <span>停顿容忍：{(liveSettings.pauseMs / 1000).toFixed(1)} 秒（防思考时抢话）</span>
              <input
                type="range"
                min="1000"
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
            <label className="live-voice-checkbox">
              <input
                type="checkbox"
                checked={liveSettings.autoContinue}
                onChange={(e) =>
                  setLiveSettings((prev) => ({
                    ...prev,
                    autoContinue: e.target.checked,
                  }))
                }
              />
              <span>AI 说完后自动续听下一句（免手连续对话）</span>
            </label>
          </section>
        )}

        <div className="live-voice-stage">
          <button
            type="button"
            className={`live-voice-orb is-${phase}`}
            style={{ transform: `scale(${orbScale.toFixed(3)})` }}
            onClick={handleOrbClick}
            aria-label={
              phase === "speaking" || phase === "thinking"
                ? "点击打断 AI 并说话"
                : phase === "listening"
                  ? "点击立即发送语音"
                  : "点击开始说话"
            }
          >
            <span className="live-voice-orb-ring" aria-hidden="true" />
            <span className="live-voice-orb-core" aria-hidden="true">
              {phase === "speaking" ? (
                <Volume2 size={34} />
              ) : phase === "listening" ? (
                <Mic size={34} />
              ) : (
                <MicOff size={32} />
              )}
            </span>
          </button>

          <p className="live-voice-status" role="status" aria-live="polite">
            {statusHint}
            {phase === "listening" && captureMode === "cloud_vad"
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

        <footer className="live-voice-footer">
          <button
            type="button"
            className="live-voice-action-btn"
            onClick={() => {
              const nextMode = captureMode === "realtime" ? "cloud_vad" : "realtime";
              setCaptureMode(nextMode);
              captureModeRef.current = nextMode;
              if (phase === "listening") {
                window.setTimeout(() => startListeningRef.current?.(), 60);
              }
            }}
          >
            {captureMode === "realtime" ? "切云端稳态听" : "切实时流式听"}
          </button>
          <button
            type="button"
            className="live-voice-action-btn is-primary"
            onClick={handleOrbClick}
          >
            {phase === "speaking" || phase === "thinking"
              ? "打断并说话"
              : phase === "listening"
                ? "说完了 · 发送"
                : "开始说话"}
          </button>
          <button
            type="button"
            className="live-voice-action-btn is-danger"
            onClick={() => {
              interruptAll({ resumeListening: false });
              onClose?.();
            }}
          >
            <PhoneOff size={16} aria-hidden="true" />
            <span>挂断</span>
          </button>
        </footer>
      </div>
    </div>
  );
}
