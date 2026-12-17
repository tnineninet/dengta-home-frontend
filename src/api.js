import { diagnosticScopeKey, recordOperationFailure } from "./operation-diagnostics.js";
import { createTraceId, recordBreadcrumb, sanitizeDiagnosticRoute, sanitizeTraceId } from "./client-diagnostics.js";
import { requestErrorLog } from "./error-log-request.js";
import { isChatGenerationInProgress } from "./chat-idempotency.js";
import { authSession as defaultAuthSession } from "./auth-session.js";
import {
  COMMITTED_CHAT_ERROR_FALLBACK,
  publicChatErrorMessage,
  sanitizeChatErrorEvent,
} from "./chat-errors.js";

const API_BASE_URL = (
  import.meta.env?.VITE_API_URL || "http://localhost:3000"
).replace(/\/$/, "");

const RETRYABLE_SERVER_STATUSES = new Set([502, 503, 504]);
const responseMeta = new WeakMap();

function getResponseMeta(response) {
  return response && typeof response === "object" ? responseMeta.get(response) || null : null;
}

function setResponseMeta(response, patch) {
  if (!response || typeof response !== "object") return;
  const prev = responseMeta.get(response) || {};
  responseMeta.set(response, { ...prev, ...patch });
}

function createAbortError(signal) {
  return (
    signal?.reason ||
    new DOMException("The operation was aborted.", "AbortError")
  );
}

function getTimerApi() {
  const host = typeof globalThis.window === "object" && globalThis.window ? globalThis.window : globalThis;
  return {
    setTimeout:
      typeof host.setTimeout === "function"
        ? host.setTimeout.bind(host)
        : globalThis.setTimeout.bind(globalThis),
    clearTimeout:
      typeof host.clearTimeout === "function"
        ? host.clearTimeout.bind(host)
        : globalThis.clearTimeout.bind(globalThis),
  };
}

function wait(milliseconds, signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    const timers = getTimerApi();
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      timers.clearTimeout(timerId);
      reject(createAbortError(signal));
    };
    const timerId = timers.setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, milliseconds);
    if (!settled) {
      signal?.addEventListener?.("abort", onAbort, { once: true });
    }
  });
}

function awaitWithAbortSignal(value, signal) {
  if (!signal) return Promise.resolve(value);
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ||
        new DOMException("The operation was aborted.", "AbortError"),
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, result) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", handleAbort);
      callback(result);
    };
    const handleAbort = () => {
      finish(
        reject,
        signal.reason ||
          new DOMException("The operation was aborted.", "AbortError"),
      );
    };

    signal.addEventListener("abort", handleAbort, { once: true });
    Promise.resolve(value).then(
      (result) => finish(resolve, result),
      (error) => finish(reject, error),
    );
  });
}

async function fetchFromApi(path, options = {}) {
  const {
    timeoutMs = 0,
    retry = true,
    authSession = defaultAuthSession,
    ...requestOptions
  } = options;
  const method = String(requestOptions.method || "GET").toUpperCase();
  const retryDelays = retry && method === "GET" ? [0, 1500, 4000] : [0];

  for (let attempt = 0; attempt < retryDelays.length; attempt += 1) {
    if (requestOptions.signal?.aborted) {
      throw createAbortError(requestOptions.signal);
    }
    const delay = retryDelays[attempt];
    if (delay > 0) await wait(delay, requestOptions.signal);

    let timeoutId;
    let timedOut = false;
    const timers = getTimerApi();
    const controller =
      timeoutMs > 0 ? new AbortController() : null;
    const forwardAbort = () => controller?.abort(requestOptions.signal?.reason);
    if (controller && requestOptions.signal) {
      if (requestOptions.signal.aborted) forwardAbort();
      else requestOptions.signal.addEventListener("abort", forwardAbort, { once: true });
    }
    const effectiveSignal = controller?.signal || requestOptions.signal;

    try {
      if (controller) {
        timeoutId = timers.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
      }
      const preSnapshot = authSession?.getSnapshot?.();
      const preUserId = preSnapshot?.user?.id || "";
      const authContext = await awaitWithAbortSignal(
        authSession?.getRequestContext?.(),
        effectiveSignal,
      );
      const reqSnapshot = authSession?.getSnapshot?.();
      const reqUserId = reqSnapshot?.user?.id || "";
      const reqCompanionId = reqSnapshot?.activeCompanionId || "";
      if (preUserId && reqUserId !== preUserId) {
        const scopeErr = new Error("Account changed before request dispatch.");
        scopeErr.name = "AbortError";
        scopeErr.code = "account_scope_changed";
        throw scopeErr;
      }
      const headers = new Headers(requestOptions.headers || {});
      const traceId = sanitizeTraceId(headers.get("X-DengTa-Trace-Id")) || createTraceId();
      headers.set("X-DengTa-Trace-Id", traceId);
      if (authContext?.accessToken) {
        headers.set("Authorization", `Bearer ${authContext.accessToken}`);
      }
      if (authContext?.companionId) {
        headers.set("X-DengTa-Companion-Id", authContext.companionId);
      }
      const startedAt = Date.now();
      const response = await awaitWithAbortSignal(
        fetch(`${API_BASE_URL}${path}`, {
          ...requestOptions,
          headers,
          ...(controller ? { signal: controller.signal } : {}),
        }),
        effectiveSignal,
      );
      const durationMs = Math.max(0, Date.now() - startedAt);
      const responseTraceId = sanitizeTraceId(response.headers?.get?.("X-DengTa-Trace-Id")) || traceId;
      try {
        const snapshot = authSession?.getSnapshot?.();
        const scope = diagnosticScopeKey(snapshot?.user?.id, snapshot?.activeCompanionId) || "global";
        recordBreadcrumb(scope, {
          kind: "api",
          target: `${method} ${sanitizeDiagnosticRoute(path)}`,
          detail: response.ok ? "ok" : `HTTP ${response.status}`,
          status: response.status,
          durationMs,
          traceId: responseTraceId,
          ok: response.ok,
        });
      } catch {
        // Diagnostics never block API traffic.
      }
      setResponseMeta(response, {
        traceId: responseTraceId,
        durationMs,
        requestUserId: reqUserId,
      });
      const curSnapshot = authSession?.getSnapshot?.();
      const sameUser = !reqSnapshot || !reqUserId || (curSnapshot?.user?.id || "") === reqUserId;
      const sameCompanion =
        !reqSnapshot || !reqCompanionId || (curSnapshot?.activeCompanionId || "") === reqCompanionId;
      if (sameUser && sameCompanion) {
        authSession?.captureCompanionFromResponse?.(response);
      }
      if (
        attempt < retryDelays.length - 1 &&
        RETRYABLE_SERVER_STATUSES.has(response.status)
      ) {
        continue;
      }
      return response;
    } catch (error) {
      if (requestOptions.signal?.aborted || error?.code === "account_scope_changed") {
        throw error;
      }
      if (timedOut) {
        const timeoutError = new Error(
          `等待 DengTa 后端响应超过 ${Math.ceil(timeoutMs / 1000)} 秒，本次不会自动重复请求。`,
          { cause: error },
        );
        timeoutError.code = "request_timeout";
        throw timeoutError;
      }
      if (attempt === retryDelays.length - 1) break;
    } finally {
      timers.clearTimeout(timeoutId);
      requestOptions.signal?.removeEventListener("abort", forwardAbort);
    }
  }

  throw new Error("无法连接 DengTa 服务器，请检查手机网络后重试。");
}

function isSameAccountForSessionInvalidation(response, authSession) {
  const reqUserId = String(getResponseMeta(response)?.requestUserId || "");
  if (!reqUserId) return true;
  const curUserId = String(authSession?.getSnapshot?.()?.user?.id || "");
  return curUserId === reqUserId;
}

export async function apiFetch(path, options = {}) {
  const response = await fetchFromApi(path, options);
  if (
    response.status === 401 &&
    typeof response.clone === "function"
  ) {
    // A 401 from a third-party provider (NetEase/Bilibili/XHS cookie expired)
    // is not a DengTa session failure. Only the auth whitelist may log out,
    // and a late 401 from a previous or signed-out account must never clobber current state.
    const data = await response.clone().json().catch(() => ({}));
    setResponseMeta(response, { auth401Checked: true });
    const session = options.authSession || defaultAuthSession;
    if (
      ["invalid_session", "authentication_required", "token_expired"].includes(data.code) &&
      isSameAccountForSessionInvalidation(response, session)
    ) {
      await session?.invalidateSession?.(data.message);
    }
  }
  return response;
}

export async function fetchErrorLogs(limit = 50) {
  const data = await apiRequest(`/api/errors?limit=${limit}`, { retry: false });
  return Array.isArray(data?.logs) ? data.logs : [];
}

export async function fetchErrorLogById(logId) {
  return requestErrorLog(logId, apiRequest);
}

export async function apiRequest(path, options = {}) {
  const snapshot = (options.authSession || defaultAuthSession)?.getSnapshot?.();
  const scope = diagnosticScopeKey(snapshot?.user?.id, snapshot?.activeCompanionId);
  try { return await requestJson(path, options); }
  catch (error) { recordOperationFailure(scope, path, error); throw error; }
}

async function requestJson(path, options = {}) {
  const response = await apiFetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });

  if (response.status === 204) {
    return null;
  }

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const meta = getResponseMeta(response);
    const session = options.authSession || defaultAuthSession;
    if (
      response.status === 401 &&
      !meta?.auth401Checked &&
      ["invalid_session", "authentication_required", "token_expired"].includes(data.code) &&
      isSameAccountForSessionInvalidation(response, session)
    ) {
      await session?.invalidateSession?.(data.message);
    }
    const error = new Error(
      publicChatErrorMessage(data, "请求失败，请稍后重试。"),
    );
    error.status = response.status;
    error.code = data.code || "api_request_failed";
    if (data.provider_code) error.provider_code = data.provider_code;
    if (data.error_source) error.error_source = data.error_source;
    if (data.provider_phase) error.provider_phase = data.provider_phase;
    if (data.upstream_status) error.upstream_status = data.upstream_status;
    if (data.error_location) error.error_location = data.error_location;
    if (data.error_log_id) error.error_log_id = data.error_log_id;
    if (data.trace_id || meta?.traceId) error.trace_id = data.trace_id || meta?.traceId;
    if (data.error_fingerprint) error.error_fingerprint = data.error_fingerprint;
    if (data.error_subsystem) error.error_subsystem = data.error_subsystem;
    if (Number.isFinite(meta?.durationMs)) error.duration_ms = meta.durationMs;
    throw error;
  }

  return data;
}

export function buildStreamChatFormData(
  payload = {},
  FormDataImpl = globalThis.FormData,
) {
  if (!FormDataImpl) {
    throw new Error("当前环境不能发送聊天附件。");
  }

  const formData = new FormDataImpl();
  const fields = {
    message: payload.message,
    session_id: payload.session_id,
    client_time: payload.client_time,
    timezone: payload.timezone,
    emotion_understanding_enabled:
      payload.emotion_understanding_enabled === true ? "true" : "false",
    voice_analysis_retention_enabled:
      payload.voice_analysis_retention_enabled === false ? "false" : "true",
    attachment_instruction_mode:
      payload.attachment_instruction_mode === "system" ? "system" : "untrusted",
    attachment_storage_mode:
      payload.attachment_storage_mode === "ephemeral"
        ? "ephemeral"
        : "persistent",
    companion_status:
      typeof payload.companion_status === "string"
        ? payload.companion_status
        : JSON.stringify(payload.companion_status || {}),
    environment_context:
      typeof payload.environment_context === "string"
        ? payload.environment_context
        : JSON.stringify(payload.environment_context || {}),
    turn_context: payload.turn_context,
    model: payload.model,
    client_message_id: payload.client_message_id,
    public_reasoning_summary: payload.public_reasoning_summary === true ? "true" : "false",
    nursery_overhear_paused: payload.nursery_overhear_paused === true ? "true" : "false",
  };
  if (payload.voice_channel === true) {
    fields.voice_channel = "true";
  }
  if (
    payload.message_reference !== undefined &&
    payload.message_reference !== null &&
    payload.message_reference !== ""
  ) {
    fields.message_reference =
      typeof payload.message_reference === "string"
        ? payload.message_reference
        : JSON.stringify(payload.message_reference);
  }

  Object.entries(fields).forEach(([name, value]) => {
    formData.append(name, String(value ?? ""));
  });

  Array.from(payload.files || []).forEach((item) => {
    const file = item?.file || item;
    if (!(file instanceof Blob) || file.size === 0) return;
    formData.append("files", file, file.name || item?.name || "附件");
  });

  return formData;
}

export async function streamChat(
  payload,
  onEvent,
  { signal, authSession = defaultAuthSession } = {},
) {
  const formData = buildStreamChatFormData(payload);
  const response = await apiFetch("/chat/stream", {
    method: "POST",
    body: formData,
    signal,
    authSession,
  });

  const contentType = response.headers.get("content-type") || "";
  if (!response.ok || !contentType.includes("text/event-stream")) {
    const data = await response.json().catch(() => ({}));
    // 401 处理由 apiFetch 统一完成（缺陷 7 修复：移除重复 401 处理）
    const error = new Error(
      publicChatErrorMessage(data, "无法开始流式回复。"),
    );
    error.status = response.status;
    error.code = data.code || "stream_request_failed";
    for (const key of ["provider_code", "error_source", "provider_phase", "upstream_status", "error_location", "error_log_id", "trace_id", "error_fingerprint", "error_subsystem"]) {
      if (data[key] !== undefined) error[key] = data[key];
    }
    const meta = getResponseMeta(response);
    if (!error.trace_id && meta?.traceId) error.trace_id = meta.traceId;
    if (Number.isFinite(meta?.durationMs)) error.duration_ms = meta.durationMs;
    throw error;
  }

  if (!response.body) {
    throw new Error("当前浏览器无法读取流式回复。");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let streamError = null;
  let completionEvent = null;
  let userMessageCommitted = false;
  function createStreamError(source) {
    const message = publicChatErrorMessage(
      source,
      userMessageCommitted
        ? COMMITTED_CHAT_ERROR_FALLBACK
        : "回复中断，请稍后重试。",
    );
    const error = new Error(message);
    error.userMessageCommitted = userMessageCommitted;
    if (source?.code) error.code = source.code;
    if (source?.provider_code) error.provider_code = source.provider_code;
    if (source?.error_source) error.error_source = source.error_source;
    if (source?.provider_phase) error.provider_phase = source.provider_phase;
    if (source?.upstream_status) error.upstream_status = source.upstream_status;
    if (source?.error_location) error.error_location = source.error_location;
    if (source?.error_log_id) error.error_log_id = source.error_log_id;
    error.generationInProgress = isChatGenerationInProgress(source);
    return error;
  }

  function processLine(rawLine) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.startsWith("data:")) return;
    const json = line.slice(5).trim();
    if (!json) return;

    try {
      const event = JSON.parse(json);
      if (
        (event.type === "meta" && event.user_message) ||
        event.user_message_committed === true
      ) {
        userMessageCommitted = true;
      }
      if (event.type === "text") {
        onEvent(event);
        return;
      }
      if (event.type === "error") {
        streamError = sanitizeChatErrorEvent(event);
        onEvent(streamError);
        return;
      }
      if (event.type === "done") {
        completionEvent = event;
        if (event.ok === false) {
          streamError = streamError || event;
        }
      }
      onEvent(event);
    } catch {
      // 半截数据会留在 buffer 中；真正损坏的单条事件忽略即可。
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      lines.forEach(processLine);
    }

    buffer += decoder.decode();
    if (buffer.trim()) processLine(buffer);

    void completionEvent;

    if (streamError) {
      throw createStreamError(streamError);
    }

    if (!completionEvent) {
      throw createStreamError(
        {
          message: userMessageCommitted
            ? "回复连接提前结束，但你的消息已经保存。"
            : "回复连接提前结束，服务器没有确认本轮已保存。附件仍保留，可稍后重试。",
          code: "chat_stream_interrupted",
        },
      );
    }

    return completionEvent;
  } catch (error) {
    if (signal?.aborted || error?.code || streamError) throw error;
    throw createStreamError({
      code: "chat_stream_interrupted",
      message: userMessageCommitted
        ? "回复连接中断，但你的消息已经保存；收到的回复片段仅临时显示，可以重试。"
        : "回复连接中断，服务器尚未确认保存，可以稍后重试。",
    });
  } finally {
    if (signal?.aborted) {
      await reader.cancel(signal.reason).catch(() => {});
    }
    reader.releaseLock();
  }
}

export { API_BASE_URL };
