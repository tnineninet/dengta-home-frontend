import { apiRequest } from "./api.js";
import { settingsServiceErrorMessage } from "./settings-service-errors.js";

export const DEFAULT_VOICE_MCP_PROFILE = Object.freeze({
  configured: false,
  enabled: false,
  id: null,
  name: "自定义语音 MCP 接口",
  endpoint: "",
  protocol_mode: "mcp_jsonrpc",
  protocol_version: "auto",
  auth_type: "none",
  auth_header: "X-API-Key",
  auth_configured: false,
  credential: "",
  stt_enabled: false,
  stt_tool: "",
  stt_path: "/api/voice/upload",
  stt_model: "",
  tts_enabled: false,
  tts_tool: "",
  tts_path: "/v1/audio/speech",
  default_voice: "",
  default_speed: 0.95,
  action_tools_enabled: true,
  expose_in_chat: false,
  timeout_ms: 20_000,
  fallback_to_server_default: true,
  discovered_tools: [],
  tool_policies: {},
  last_status: "untested",
  last_error: null,
  last_checked_at: null,
});

export function normalizeVoiceMcpDraft(raw = {}) {
  return {
    ...DEFAULT_VOICE_MCP_PROFILE,
    ...(raw && typeof raw === "object" ? raw : {}),
    credential: "",
    discovered_tools: Array.isArray(raw?.discovered_tools) ? raw.discovered_tools : [],
    tool_policies:
      raw?.tool_policies && typeof raw.tool_policies === "object"
        ? raw.tool_policies
        : {},
  };
}

async function voiceMcpRequest(path, { method = "GET", body, signal, requestImpl = apiRequest } = {}) {
  try {
    return await requestImpl(path, {
      method,
      signal,
      timeoutMs: method === "GET" || method === "DELETE" ? 12_000 : 60_000,
      headers: { Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    if (error?.name === "AbortError" && signal?.aborted) throw error;
    const status = Number(error?.status) || 0;
    const fallbackHint =
      status === 429
        ? "语音 MCP 请求过于频繁，请稍候再试。"
        : status === 502 || status === 504
          ? "自定义语音服务响应超时或不可达，请检查接口地址与状态。"
          : "无法连接自定义语音 MCP 服务，请检查网络后重试。";
    const wrapped = new Error(
      settingsServiceErrorMessage(error, fallbackHint),
      { cause: error },
    );
    if (status) wrapped.status = status;
    if (error?.code) wrapped.code = error.code;
    throw wrapped;
  }
}

export async function getVoiceMcpConfig({ signal, requestImpl = apiRequest } = {}) {
  const data = await voiceMcpRequest("/api/v2/voice-mcp", { method: "GET", signal, requestImpl });
  return {
    voice_mcp: normalizeVoiceMcpDraft(data?.voice_mcp),
    device_connections: Array.isArray(data?.device_connections)
      ? data.device_connections
      : [],
  };
}

export async function discoverVoiceMcpEndpoint(draft, { requestImpl = apiRequest } = {}) {
  return voiceMcpRequest("/api/v2/voice-mcp/discover", {
    method: "POST",
    body: buildVoiceMcpPayload(draft),
    requestImpl,
  });
}

export async function saveVoiceMcpConfig(draft, { requestImpl = apiRequest } = {}) {
  const data = await voiceMcpRequest("/api/v2/voice-mcp", {
    method: "PUT",
    body: buildVoiceMcpPayload(draft),
    requestImpl,
  });
  return normalizeVoiceMcpDraft(data?.voice_mcp);
}

export async function testVoiceMcpConfig(draft = {}, { requestImpl = apiRequest } = {}) {
  return voiceMcpRequest("/api/v2/voice-mcp/test", {
    method: "POST",
    body: buildVoiceMcpPayload(draft),
    requestImpl,
  });
}

export async function deleteVoiceMcpConfig({ requestImpl = apiRequest } = {}) {
  return voiceMcpRequest("/api/v2/voice-mcp", { method: "DELETE", requestImpl });
}

export async function setConnectionVoiceEnabled(
  connectionId,
  voiceEnabled,
  { requestImpl = apiRequest } = {},
) {
  return voiceMcpRequest(`/api/v2/voice-mcp/connections/${encodeURIComponent(connectionId)}`, {
    method: "PATCH",
    body: { voice_enabled: voiceEnabled !== false },
    requestImpl,
  });
}

export function buildVoiceMcpPayload(draft = {}) {
  const payload = {
    name: String(draft.name || "自定义语音 MCP 接口").trim(),
    endpoint: String(draft.endpoint || "").trim(),
    protocol_mode: draft.protocol_mode === "http_rest" ? "http_rest" : "mcp_jsonrpc",
    protocol_version: String(draft.protocol_version || "auto").trim() || "auto",
    auth_type: ["none", "bearer", "custom_header"].includes(draft.auth_type)
      ? draft.auth_type
      : "none",
    auth_header: String(draft.auth_header || "X-API-Key").trim(),
    enabled: draft.enabled === true,
    stt_enabled: draft.stt_enabled === true,
    stt_tool: String(draft.stt_tool || "").trim(),
    stt_path: String(draft.stt_path || "/api/voice/upload").trim() || "/api/voice/upload",
    stt_model: String(draft.stt_model || "").trim(),
    tts_enabled: draft.tts_enabled === true,
    tts_tool: String(draft.tts_tool || "").trim(),
    tts_path: String(draft.tts_path || "/v1/audio/speech").trim() || "/v1/audio/speech",
    default_voice: String(draft.default_voice || "").trim(),
    default_speed: Number.isFinite(Number(draft.default_speed))
      ? Number(draft.default_speed)
      : 0.95,
    action_tools_enabled: draft.action_tools_enabled !== false,
    expose_in_chat: draft.expose_in_chat === true,
    timeout_ms: Number.isFinite(Number(draft.timeout_ms))
      ? Number(draft.timeout_ms)
      : 20_000,
    fallback_to_server_default: draft.fallback_to_server_default !== false,
    discovered_tools: Array.isArray(draft.discovered_tools) ? draft.discovered_tools : [],
    tool_policies:
      draft.tool_policies && typeof draft.tool_policies === "object"
        ? draft.tool_policies
        : {},
  };
  const cred = String(draft.credential || "").trim();
  if (cred) payload.credential = cred;
  return payload;
}
