import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowRightLeft,
  Cpu,
  Layers,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Zap,
} from "lucide-react";
import { apiFetch } from "./api";
import { authSession } from "./auth-session";
import { createScopedSettingsSession, settingsSaveScope } from "./settings-save-scope";
import {
  buildCcSwitchBridgeHtml,
  buildCcSwitchDeepLink,
  ccSwitchBridgeFileName,
  ccSwitchTargetsForProtocol,
} from "./cc-switch-bridge";
import {
  beijingDateTimeInputValue,
  beijingDateTimePayload,
  formatBeijingDateTime,
  providerHealthView,
  providerIsExpired,
  providerIsRoutable,
} from "./ai-provider-health";
import {
  reasoningEffortForProvider,
  reasoningEffortOptions,
} from "./provider-reasoning-effort";
import {
  providerCredentialNeedsRecovery,
  settingsServiceErrorDetail,
  settingsServiceErrorMessage,
} from "./settings-service-errors";
import ProviderModelPicker from "./provider-model-picker";
import {
  AUTO_CATALOG_DEBOUNCE_MS,
  INITIAL_CATALOG_HINT,
  buildProviderCreateIntent,
  formatProviderLatency,
  inferProtocolFromBaseUrl,
  isProviderAutoCatalogReady,
  mergeCatalogSelection,
  protocolCacheHint,
  providerActivationView,
  providerDraftSignature,
  suggestProviderName,
} from "./provider-form";

const PROTOCOL_OPTIONS = [
  {
    value: "openai-chat",
    label: "OpenAI Chat 兼容接口",
    help: "适合 New API、LiteLLM、DeepSeek 和大多数中转站，聊天请求使用 /v1/chat/completions（支持前缀 KV 缓存）。",
  },
  {
    value: "openai-responses",
    label: "OpenAI Responses / Sub2API / Codex 网关",
    help: "适合明确要求 Responses 协议的网关，聊天请求使用 /v1/responses（官方地址自动启用 prompt_cache_key）。",
  },
  {
    value: "anthropic",
    label: "Claude / Anthropic 原生接口",
    help: "直接使用 Anthropic Messages 协议，官方地址自动附带 Ephemeral Prompt Cache 断点。",
  },
  {
    value: "gemini",
    label: "Gemini 原生接口",
    help: "直接使用 Google Gemini generateContent 协议，适配百万级长上下文。",
  },
];

const PROVIDER_QUICK_PRESETS = [
  {
    id: "deepseek",
    label: "DeepSeek 官方",
    tag: "自动前缀缓存",
    name: "DeepSeek 官方",
    protocol: "openai-chat",
    base_url: "https://api.deepseek.com/v1",
    default_model: "deepseek-chat",
    billing_url: "https://platform.deepseek.com/usage",
  },
  {
    id: "openai",
    label: "OpenAI Responses",
    tag: "Prefix Cache",
    name: "OpenAI 官方",
    protocol: "openai-responses",
    base_url: "https://api.openai.com/v1",
    default_model: "gpt-5",
    billing_url: "https://platform.openai.com/usage",
  },
  {
    id: "anthropic",
    label: "Claude 原生",
    tag: "Ephemeral 缓存",
    name: "Anthropic Claude",
    protocol: "anthropic",
    base_url: "https://api.anthropic.com",
    default_model: "claude-sonnet-4-20250514",
    billing_url: "https://console.anthropic.com/",
  },
  {
    id: "gemini",
    label: "Gemini 原生",
    tag: "1M+ 长窗",
    name: "Google Gemini",
    protocol: "gemini",
    base_url: "https://generativelanguage.googleapis.com/v1beta",
    default_model: "gemini-2.5-pro",
    billing_url: "https://aistudio.google.com/",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    tag: "多模型聚合",
    name: "OpenRouter",
    protocol: "openai-chat",
    base_url: "https://openrouter.ai/api/v1",
    default_model: "anthropic/claude-sonnet-4",
    billing_url: "https://openrouter.ai/credits",
  },
  {
    id: "siliconflow",
    label: "硅基流动",
    tag: "国内直连",
    name: "硅基流动 SiliconFlow",
    protocol: "openai-chat",
    base_url: "https://api.siliconflow.cn/v1",
    default_model: "deepseek-ai/DeepSeek-V3",
    billing_url: "https://cloud.siliconflow.cn/account/ak",
  },
  {
    id: "moonshot",
    label: "Kimi / Moonshot",
    tag: "长上下文",
    name: "Moonshot Kimi",
    protocol: "openai-chat",
    base_url: "https://api.moonshot.cn/v1",
    default_model: "kimi-k2-0905-preview",
    billing_url: "https://platform.moonshot.cn/console/account",
  },
  {
    id: "newapi",
    label: "New API 中转",
    tag: "通用兼容",
    name: "我的 New API",
    protocol: "openai-chat",
    base_url: "https://",
    default_model: "",
    billing_url: "",
  },
];

const EMPTY_PROVIDER_DRAFT = {
  name: "",
  protocol: "openai-chat",
  base_url: "",
  auth_type: "bearer",
  credential: "",
  default_model: "",
  reasoning_effort: "",
  enabled: false,
  is_default: false,
  priority: 100,
  billing_url: "",
  expires_at: "",
  notes: "",
};

function protocolLabel(value) {
  return PROTOCOL_OPTIONS.find((item) => item.value === value)?.label || value;
}

function providerErrorMessage(code, fallback) {
  const message = settingsServiceErrorMessage({ code, message: fallback }, fallback);
  return typeof message === "string" ? message : fallback;
}

function operationMessage(name) {
  if (name === "refresh") return "正在刷新接口列表…";
  if (name === "create") return "正在保存并启用…";
  if (name.startsWith("save-")) return "正在保存修改…";
  if (name.startsWith("test-")) return "正在检查模型目录…";
  if (name.startsWith("default-")) return "正在设为下次聊天首选…";
  if (name.startsWith("activate-")) return "正在启用这个接口…";
  if (name.startsWith("delete-")) return "正在删除接口…";
  return "正在处理…";
}

async function requestAiProvider(
  path,
  { method = "GET", body, signal, authSession: scopedSession } = {},
) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await apiFetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      retry: false,
      signal,
      authSession: scopedSession,
    });
  } catch (error) {
    throw new Error(
      providerErrorMessage(
        error?.code,
        "无法连接 DengTa 后端，请稍后再试 / Unable to connect to the DengTa backend. Try again shortly.",
      ),
      { cause: error },
    );
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const rawCode = data.error || data.code;
    const code = typeof rawCode === "string" && /^[A-Za-z][A-Za-z0-9_]{1,80}$/.test(rawCode)
      ? rawCode : "AI_PROVIDER_REQUEST_FAILED";
    const error = new Error(
      providerErrorMessage(
        code,
        `请求失败（HTTP ${response.status}）/ Request failed (HTTP ${response.status}).`,
      ),
    );
    error.code = code;
    error.status = response.status;
    error.upstreamStatus = data.upstream_status;
    throw error;
  }
  return data;
}

function inputDateTime(value) {
  return beijingDateTimeInputValue(value);
}

function payloadDateTime(value) {
  return beijingDateTimePayload(value);
}

function providerPayload(profile) {
  return {
    name: profile.name,
    protocol: profile.protocol,
    base_url: profile.base_url,
    auth_type: profile.auth_type,
    credential: profile.credential || "",
    default_model: profile.default_model,
    reasoning_effort: reasoningEffortForProvider(
      profile.protocol,
      profile.reasoning_effort,
    ),
    enabled: profile.enabled === true,
    is_default: profile.is_default === true && !providerIsExpired(profile),
    priority: Number(profile.priority) || 100,
    billing_url: profile.billing_url || "",
    expires_at: payloadDateTime(profile.expires_at),
    notes: profile.notes || "",
  };
}

function catalogLabel(profile) {
  return providerHealthView(profile).label;
}

function ProviderExpiryBadge({ value }) {
  const formatted = formatBeijingDateTime(value);
  if (!formatted) return null;
  return <span>到期（北京时间）：{formatted}</span>;
}

function ProviderHealthSummary({ profile }) {
  const health = providerHealthView(profile);
  return (
    <section
      className={`provider-health provider-health-${health.state}`}
      aria-label={`接口健康状态：${health.label}`}
    >
      <span className="provider-health-indicator">{health.label}</span>
      <div>
        <strong>{health.summary}</strong>
        <p>{health.detail}</p>
        <time dateTime={health.checkedAtIso || undefined}>{health.checkedAtLabel}</time>
      </div>
    </section>
  );
}

function ProviderPrimaryFields({
  value,
  onChange,
  models = [],
  editing = false,
  busy = false,
  loading = false,
  statusId = undefined,
}) {
  const protocol = PROTOCOL_OPTIONS.find((item) => item.value === value.protocol);
  const cacheHint = protocolCacheHint(value.protocol);
  const inferredProtocol = inferProtocolFromBaseUrl(value.base_url);
  const showProtocolSuggestion =
    inferredProtocol && inferredProtocol.protocol !== (value.protocol || "openai-chat");
  const suggestedName = suggestProviderName(value);
  return (
    <div className="provider-form-grid provider-form-grid-primary">
      <label>
        {editing ? "显示名称" : "显示名称（可留空自动生成）"}
        <input
          value={value.name || ""}
          onChange={(event) => onChange("name", event.target.value)}
          placeholder="例如：我的 New API"
          maxLength="80"
        />
        <small>{editing
          ? "只用于你自己识别这个接口，不会发给模型。"
          : `留空时保存为「${suggestedName}」，只用于你自己识别。`}</small>
      </label>
      <label>
        <span className="provider-label-row">
          <span>接口协议</span>
          <span className="provider-cache-chip">
            <Layers size={11} strokeWidth={2} aria-hidden="true" />
            {cacheHint.badge}
          </span>
        </span>
        <select
          value={value.protocol || "openai-chat"}
          onChange={(event) => onChange("protocol", event.target.value)}
        >
          {PROTOCOL_OPTIONS.map((item) => (
            <option value={item.value} key={item.value}>{item.label}</option>
          ))}
        </select>
        <small>{protocol?.help}</small>
      </label>
      <label className="provider-wide-field">
        Base URL
        <input
          type="url"
          value={value.base_url || ""}
          onChange={(event) => onChange("base_url", event.target.value)}
          placeholder="https://你的网关域名/v1"
          autoCapitalize="none"
          spellCheck="false"
        />
        <small>填服务商给你的 API 根地址（https）；不要填控制台网页地址、付款页或带账号密码的链接。</small>
        {showProtocolSuggestion && (
          <div className="provider-protocol-hint" role="status">
            <span>
              <Sparkles size={13} strokeWidth={2} aria-hidden="true" />
              识别到 <strong>{inferredProtocol.providerLabel}</strong> 地址，建议使用{" "}
              <strong>{protocolLabel(inferredProtocol.protocol)}</strong>（{inferredProtocol.badge}）
            </span>
            <button
              type="button"
              className="secondary-button provider-protocol-switch-btn"
              disabled={busy}
              onClick={() => onChange("protocol", inferredProtocol.protocol)}
            >
              <ArrowRightLeft size={12} strokeWidth={2} aria-hidden="true" />
              一键切换协议
            </button>
          </div>
        )}
      </label>
      {value.auth_type !== "none" && (
        <label>
          {editing ? "更新网关 API Key（可留空）" : "网关 API Key"}
          <input
            type="password"
            value={value.credential || ""}
            onChange={(event) => onChange("credential", event.target.value)}
            placeholder={editing && value.auth_configured
              ? "已加密保存；只在更换密钥时填写"
              : "粘贴服务商生成的 API Key"}
            autoComplete="new-password"
            spellCheck="false"
          />
          <small>只填调用网关用的 API Key；不能填 Cookie、OAuth Token、auth.json 或卡密 JSON。</small>
        </label>
      )}
      <ProviderModelPicker
        value={value.default_model || ""}
        models={models}
        onChange={(model) => onChange("default_model", model)}
        busy={busy}
        loading={loading}
        describedBy={statusId}
      />
    </div>
  );
}

function ProviderAdvancedFields({ value, onChange, editing = false }) {
  const effortOptions = reasoningEffortOptions(value.protocol);
  const reasoningHelp = value.protocol === "openai-responses"
    ? "作为 reasoning.effort 发送。xhigh / max 可能明显增加等待时间与费用；实际请求会写入安全回执。"
    : value.protocol === "openai-chat"
      ? "为保留 DengTa 的函数工具，Chat 兼容接口只能显式使用 none；需要高推理请改用 Responses。"
      : "当前原生协议不使用 OpenAI 推理强度参数。";
  const expired = providerIsExpired(value);
  return (
    <details className="provider-advanced">
      <summary>高级设置（可选）</summary>
      <div className="provider-form-grid provider-form-grid-advanced">
        <label>
          授权方式
          <select
            value={value.auth_type || "bearer"}
            onChange={(event) => onChange("auth_type", event.target.value)}
          >
            <option value="bearer">Bearer API Key（常用）</option>
            <option value="none">不需要密钥（仅限可信私有网关）</option>
          </select>
          <small>New API、Sub2API 和普通中转通常都选择 Bearer。</small>
        </label>
        <label>
          推理强度
          <select
            value={reasoningEffortForProvider(
              value.protocol,
              value.reasoning_effort,
            )}
            onChange={(event) => onChange("reasoning_effort", event.target.value)}
            disabled={effortOptions.length === 1}
          >
            {effortOptions.map((item) => (
              <option value={item.value} key={item.value || "default"}>{item.label}</option>
            ))}
          </select>
          <small>{reasoningHelp}</small>
        </label>
        <label>
          优先级
          <input
            type="number"
            min="1"
            max="9999"
            value={value.priority || 100}
            onChange={(event) => onChange("priority", event.target.value)}
          />
          <small>数字越小越靠前，仅用于接口排序；当前不会自动切换供应商。</small>
        </label>
        <label>
          到期时间（北京时间，可选）
          <input
            type="datetime-local"
            value={inputDateTime(value.expires_at)}
            onChange={(event) => onChange("expires_at", event.target.value)}
          />
          <small>到期后 DengTa 不再选择这个接口，方便管理临时中转或短期密钥。</small>
        </label>
        <label className="provider-wide-field">
          付款页 / 控制台地址（可选）
          <input
            type="url"
            value={value.billing_url || ""}
            onChange={(event) => onChange("billing_url", event.target.value)}
            placeholder="https://服务商的账单或控制台页面"
          />
          <small>保存后会显示可点击入口；它不会被当成模型接口使用。</small>
        </label>
        <label className="provider-wide-field">
          备注（可选）
          <textarea
            rows="3"
            maxLength="1000"
            value={value.notes || ""}
            onChange={(event) => onChange("notes", event.target.value)}
            placeholder="例如：月付、适合聊天、额度页面在哪里、出现 429 时联系谁……"
          />
        </label>
        {editing ? (
          <>
            <label className="provider-checkbox-row provider-wide-field">
              <input
                type="checkbox"
                checked={value.enabled === true}
                onChange={(event) => onChange("enabled", event.target.checked)}
              />
              <span><strong>启用这个接口</strong><small>只有启用且未到期的接口才可能接管聊天。</small></span>
            </label>
            <label className="provider-checkbox-row provider-wide-field">
              <input
                type="checkbox"
                checked={value.is_default === true && !expired}
                disabled={expired}
                onChange={(event) => onChange("is_default", event.target.checked)}
              />
              <span>
                <strong>设为下次聊天首选</strong>
                <small>{expired
                  ? "该接口已到期，不参与路由；更新到期时间后才能设为首选。"
                  : "会优先于其它已启用接口使用。"}</small>
              </span>
            </label>
          </>
        ) : (
          <p className="provider-advanced-hint provider-wide-field">
            保存时会自动发送「启用 + 下次聊天首选」，不需要再手动勾选。
          </p>
        )}
      </div>
    </details>
  );
}

export default function AiProviderCenter({
  onStatusChange = null,
  autoCatalogDelayMs = AUTO_CATALOG_DEBOUNCE_MS,
} = {}) {
  const [status, setStatus] = useState({ checking: true });
  const [profiles, setProfiles] = useState([]);
  const [draft, setDraft] = useState({ ...EMPTY_PROVIDER_DRAFT });
  const [draftModels, setDraftModels] = useState([]);
  const [catalogInfo, setCatalogInfo] = useState({
    status: "idle",
    message: INITIAL_CATALOG_HINT,
    latencyMs: null,
  });
  const [profileLatencies, setProfileLatencies] = useState({});
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [busy, setBusy] = useState("");
  const [feedback, setFeedback] = useState("");
  const [activationPrompt, setActivationPrompt] = useState(null);
  const [ccSwitchProfile, setCcSwitchProfile] = useState(null);
  const [ccSwitchTarget, setCcSwitchTarget] = useState("");
  const [ccSwitchApiKey, setCcSwitchApiKey] = useState("");
  const [ccSwitchFeedback, setCcSwitchFeedback] = useState("");
  const scopeRef = useRef(null);
  const operationRef = useRef(null);
  const profileReadRevisionRef = useRef(0);
  const statusReadRevisionRef = useRef(0);
  const statusSnapshotRef = useRef("");
  const draftRevisionRef = useRef(0);
  const profileEditsRef = useRef(new Map());
  const autoCatalogRef = useRef(null);
  const latestDraftRef = useRef(draft);

  // 自动读目录只依赖 URL/Key/协议等签名字段；其它字段（备注、优先级…）
  // 通过 ref 取最新值，避免编辑高级项时无谓取消已经开始的防抖计时。
  useEffect(() => {
    latestDraftRef.current = draft;
  });

  function isCurrent(scope = scopeRef.current) {
    return scope && scopeRef.current === scope && !scope.controller.signal.aborted &&
      settingsSaveScope(authSession.getSnapshot()) === scope.key;
  }

  const aiProviderRequest = useCallback((path, options = {}) => {
    const scope = scopeRef.current;
    if (!scope || scope.controller.signal.aborted || settingsSaveScope(authSession.getSnapshot()) !== scope.key) {
      return Promise.reject(new Error("本次设置操作已取消。"));
    }
    return requestAiProvider(path, {
      ...options,
      signal: scope.controller.signal,
      authSession: createScopedSettingsSession(authSession, scope.key, scope.controller.signal),
    });
  }, []);

  // 只有真实变化才通知 App：重复的相同状态会触发整页重渲染，是点击闪烁来源之一。
  function applyStatus(next) {
    const serialized = JSON.stringify(next ?? null);
    if (serialized === statusSnapshotRef.current) return false;
    statusSnapshotRef.current = serialized;
    setStatus(next);
    return true;
  }

  function startOperation(name) {
    if (operationRef.current || !isCurrent()) return null;
    const operation = { name, scope: scopeRef.current };
    operationRef.current = operation;
    setBusy(name);
    setFeedback(operationMessage(name));
    return operation;
  }

  function operationCurrent(operation) {
    return operationRef.current === operation && isCurrent(operation.scope);
  }

  function finishOperation(operation) {
    if (operationRef.current !== operation) return;
    operationRef.current = null;
    if (isCurrent(operation.scope)) setBusy("");
  }

  function mergeProfileEdits(nextProfiles) {
    return nextProfiles.map(profile => ({ ...profile, ...profileEditsRef.current.get(profile.id) }));
  }

  function clearSavedProfileEdits(profile) {
    const edits = { ...profileEditsRef.current.get(profile.id) };
    for (const field of Object.keys(edits)) if (edits[field] === profile[field]) delete edits[field];
    if (Object.keys(edits).length) profileEditsRef.current.set(profile.id, edits);
    else profileEditsRef.current.delete(profile.id);
  }

  async function refreshStatus() {
    const scope = scopeRef.current;
    const revision = ++statusReadRevisionRef.current;
    try {
      const data = await aiProviderRequest("/api/ai-providers/status");
      if (!isCurrent(scope) || revision !== statusReadRevisionRef.current) return;
      const next = { ...data, checking: false };
      if (applyStatus(next)) onStatusChange?.(data);
      return data;
    } catch (error) {
      if (!isCurrent(scope) || revision !== statusReadRevisionRef.current) return;
      const failed = { checking: false, available: null, message: error.message };
      if (applyStatus(failed)) onStatusChange?.(failed);
      return failed;
    }
  }

  async function refreshProfiles() {
    const scope = scopeRef.current;
    const revision = ++profileReadRevisionRef.current;
    const data = await aiProviderRequest("/api/ai-providers/manage");
    if (!isCurrent(scope) || revision !== profileReadRevisionRef.current) return;
    const nextProfiles = mergeProfileEdits(Array.isArray(data.profiles) ? data.profiles : []);
    setProfiles(nextProfiles);
    return nextProfiles;
  }

  async function refreshProfilesAfterProbeFailure() {
    try {
      await refreshProfiles();
    } catch {
      // Preserve the probe error; a list refresh failure must not hide it.
    }
    await refreshStatus();
  }

  async function refreshCenter() {
    const operation = startOperation("refresh");
    if (!operation) return;
    try {
      const [statusResult, profilesResult] = await Promise.allSettled([refreshStatus(), refreshProfiles()]);
      if (!operationCurrent(operation)) return;
      const failures = [statusResult.status === "fulfilled" && statusResult.value?.available === null
        ? statusResult.value.message : "", profilesResult.status === "rejected" ? profilesResult.reason.message : ""].filter(Boolean);
      setFeedback(failures.length ? `列表刷新失败，请稍后重试。\n${failures.join("\n")}` : "接口列表与状态已刷新。");
    } finally {
      finishOperation(operation);
    }
  }

  useEffect(() => {
    let active = true;
    const scope = { key: settingsSaveScope(authSession.getSnapshot()), controller: new AbortController() };
    scopeRef.current = scope;
    const statusRevision = ++statusReadRevisionRef.current;
    const profileRevision = ++profileReadRevisionRef.current;
    Promise.allSettled([
      aiProviderRequest("/api/ai-providers/status"),
      aiProviderRequest("/api/ai-providers/manage"),
    ])
      .then(([statusResult, profilesResult]) => {
        if (!active || !isCurrent(scope)) return;
        if (!operationRef.current) setBusy("");
        if (statusResult.status === "fulfilled" && statusRevision === statusReadRevisionRef.current) {
          const next = { ...statusResult.value, checking: false };
          if (applyStatus(next)) onStatusChange?.(statusResult.value);
        } else if (statusResult.status === "rejected" && statusRevision === statusReadRevisionRef.current) {
          const failed = {
            checking: false,
            available: null,
            message: statusResult.reason.message,
          };
          if (applyStatus(failed)) onStatusChange?.(failed);
        }
        if (profilesResult.status === "fulfilled" && profileRevision === profileReadRevisionRef.current) {
          setProfiles(
            mergeProfileEdits(Array.isArray(profilesResult.value.profiles)
              ? profilesResult.value.profiles
              : []),
          );
        }
        const failures = [statusRevision === statusReadRevisionRef.current ? statusResult : null,
          profileRevision === profileReadRevisionRef.current ? profilesResult : null].filter(Boolean)
          .filter((result) => result.status === "rejected")
          .map((result) => result.reason.message);
        if (failures.length > 0) setFeedback([...new Set(failures)].join("\n"));
      });
    return () => {
      active = false;
      scope.controller.abort();
      if (scopeRef.current === scope) operationRef.current = null;
    };
  }, [onStatusChange, aiProviderRequest]);

  // 输入合法 https Base URL + Key 后自动防抖读目录；成功后自动选首个模型并准备启用。
  // 只调用既有的 /manage/test 探测接口，不新增后端校验、权限或内容限制。
  useEffect(() => {
    const currentDraft = latestDraftRef.current;
    const ready = isProviderAutoCatalogReady(currentDraft);
    if (!ready) {
      if (autoCatalogRef.current) {
        autoCatalogRef.current = null;
        setCatalogInfo({ status: "idle", message: INITIAL_CATALOG_HINT });
      }
      return undefined;
    }
    const signature = providerDraftSignature(currentDraft);
    if (autoCatalogRef.current?.signature === signature) return undefined;
    autoCatalogRef.current = { signature };
    setCatalogInfo({
      status: "waiting",
      message: "正在确认接口，马上自动读取模型目录…",
    });
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      if (cancelled) return;
      if (operationRef.current) {
        autoCatalogRef.current = null;
        return;
      }
      const probeDraft = { ...latestDraftRef.current };
      setCatalogInfo({ status: "loading", message: "正在读取模型目录…" });
      try {
        const data = await aiProviderRequest("/api/ai-providers/manage/test", {
          method: "POST",
          body: providerPayload({
            ...probeDraft,
            name: String(probeDraft.name || "").trim() || "临时探测接口",
            enabled: false,
            is_default: false,
          }),
        });
        if (cancelled || autoCatalogRef.current?.signature !== signature) return;
        const models = Array.isArray(data.models)
          ? data.models.filter(model => typeof model === "string" && model.trim())
          : [];
        setDraftModels(models);
        const selection = mergeCatalogSelection(probeDraft, models);
        if (models.length) {
          setDraft(current => ({ ...current, ...mergeCatalogSelection(current, models) }));
        }
        const latencyMs = Number(data?.latency_ms) || null;
        const latencySuffix = formatProviderLatency(latencyMs)
          ? `（延迟 ${formatProviderLatency(latencyMs)}）`
          : "";
        setCatalogInfo(models.length
          ? {
            status: "ready",
            latencyMs,
            message: `已自动读取 ${models.length} 个模型${latencySuffix}${selection.auto_selected_model
              ? `，已选择 ${selection.auto_selected_model}`
              : "，保留你填写的模型"}；点「保存并启用」即可开始聊天。`,
          }
          : {
            status: "empty",
            latencyMs,
            message: `接口可以连接${latencySuffix}，但服务商没有返回模型列表；请在「默认模型」里手动填写模型名，或点「重试读取」。`,
          });
      } catch (error) {
        if (cancelled || autoCatalogRef.current?.signature !== signature) return;
        autoCatalogRef.current = null;
        setDraftModels([]);
        setCatalogInfo({
          status: "error",
          message: `自动读取模型目录失败：${settingsServiceErrorDetail(error, "供应商请求失败 / Provider request failed.")}`,
        });
      }
    }, autoCatalogDelayMs);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [
    draft.protocol,
    draft.base_url,
    draft.auth_type,
    draft.credential,
    aiProviderRequest,
    autoCatalogDelayMs,
    catalogAttempt,
    busy,
  ]);

  const routableCount = useMemo(
    () => profiles.filter((profile) => providerIsRoutable(profile)).length,
    [profiles],
  );

  function updateDraft(field, value) {
    draftRevisionRef.current += 1;
    setDraft((current) => {
      const next = { ...current, [field]: value };
      if (field === "protocol") {
        next.reasoning_effort = reasoningEffortForProvider(
          value,
          current.reasoning_effort,
        );
      }
      return next;
    });
    if (["base_url", "protocol", "credential", "auth_type"].includes(field)) {
      setDraftModels([]);
    }
  }

  function applyQuickPreset(preset) {
    draftRevisionRef.current += 1;
    setDraft((current) => ({
      ...current,
      name: preset.name,
      protocol: preset.protocol,
      base_url: preset.base_url,
      default_model: preset.default_model,
      billing_url: preset.billing_url || current.billing_url || "",
      reasoning_effort: reasoningEffortForProvider(
        preset.protocol,
        current.reasoning_effort,
      ),
    }));
    setDraftModels([]);
    autoCatalogRef.current = null;
    setFeedback(`已填入「${preset.label}」预设参数，粘贴你的 API Key 后会自动读取模型目录。`);
  }

  function retryCatalog() {
    autoCatalogRef.current = null;
    setCatalogInfo({ status: "waiting", message: "正在重试读取模型目录…" });
    setCatalogAttempt(attempt => attempt + 1);
  }

  function editProfile(id, field, value) {
    profileEditsRef.current.set(id, { ...profileEditsRef.current.get(id), [field]: value });
    if (field === "is_default" && value === true) {
      profiles.filter(profile => profile.id !== id).forEach(profile => {
        profileEditsRef.current.set(profile.id, { ...profileEditsRef.current.get(profile.id), is_default: false });
      });
    }
    setProfiles((current) => current.map((profile) => {
      if (profile.id === id) {
        const next = { ...profile, [field]: value };
        if (field === "protocol") {
          next.reasoning_effort = reasoningEffortForProvider(
            value,
            profile.reasoning_effort,
          );
          profileEditsRef.current.set(id, { ...profileEditsRef.current.get(id), reasoning_effort: next.reasoning_effort });
        }
        return next;
      }
      if (field === "is_default" && value === true) {
        return { ...profile, is_default: false };
      }
      return profile;
    }));
  }

  function openCcSwitchBridge(profile) {
    const target = ccSwitchTargetsForProtocol(profile.protocol)[0];
    setCcSwitchProfile({ ...profile });
    setCcSwitchTarget(target.value);
    setCcSwitchApiKey(profile.credential || "");
    setCcSwitchFeedback("");
  }

  function closeCcSwitchBridge() {
    setCcSwitchProfile(null);
    setCcSwitchTarget("");
    setCcSwitchApiKey("");
    setCcSwitchFeedback("");
  }

  function currentCcSwitchLink() {
    return buildCcSwitchDeepLink({
      name: ccSwitchProfile?.name,
      protocol: ccSwitchProfile?.protocol,
      baseUrl: ccSwitchProfile?.base_url,
      apiKey: ccSwitchApiKey,
      model: ccSwitchProfile?.default_model,
      targetApp: ccSwitchTarget,
    });
  }

  function launchCcSwitch() {
    try {
      const link = currentCcSwitchLink();
      setCcSwitchFeedback("正在请求打开 CC Switch，请在应用里核对配置并确认导入。");
      window.location.href = link;
      window.setTimeout(() => setCcSwitchApiKey(""), 1200);
    } catch (error) {
      setCcSwitchFeedback(error.message);
    }
  }

  async function copyCcSwitchLink() {
    try {
      const link = currentCcSwitchLink();
      await navigator.clipboard.writeText(link);
      setCcSwitchFeedback("一次性导入链接已复制。链接包含 API Key，请勿发送给别人，用完后覆盖剪贴板。");
    } catch (error) {
      setCcSwitchFeedback(error?.message || "浏览器不允许复制，请直接使用打开按钮。");
    }
  }

  function downloadCcSwitchBridge() {
    try {
      const html = buildCcSwitchBridgeHtml(ccSwitchProfile, ccSwitchTarget);
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = ccSwitchBridgeFileName(ccSwitchProfile);
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setCcSwitchFeedback("离线桥接文件已下载，文件内没有 API Key。传到装有 CC Switch 的电脑后直接打开。");
    } catch (error) {
      setCcSwitchFeedback(error.message || "生成离线桥接文件失败。");
    }
  }

  async function createProfile(event) {
    event.preventDefault();
    const operation = startOperation("create");
    if (!operation) return;
    const submitted = { ...draft };
    const revision = draftRevisionRef.current;
    let saved = false;
    try {
      const data = await aiProviderRequest("/api/ai-providers/manage", {
        method: "POST",
        body: providerPayload(buildProviderCreateIntent(submitted)),
      });
      saved = true;
      if (!operationCurrent(operation)) return;
      const returnedProfile = data?.profile && typeof data.profile === "object"
        ? data.profile
        : null;
      const activation = providerActivationView(returnedProfile);
      setDraft(current => Object.keys(submitted).every(field => current[field] === submitted[field])
        ? { ...EMPTY_PROVIDER_DRAFT } : current);
      if (revision === draftRevisionRef.current) {
        setDraftModels([]);
        autoCatalogRef.current = null;
        setCatalogInfo({ status: "idle", message: INITIAL_CATALOG_HINT });
      }
      await refreshProfiles();
      if (!operationCurrent(operation)) return;
      setActivationPrompt(activation.state === "active"
        ? null
        : {
          profile: returnedProfile || submitted,
          label: activation.state === "enabled" ? "设为下次聊天首选" : "启用并设为首选",
        });
      setFeedback(activation.message);
      await refreshStatus();
    } catch (error) {
      if (!operationCurrent(operation)) return;
      setFeedback(
        (saved
          ? "接口已加密保存，列表刷新失败。请先刷新接口列表核对，勿重复保存。"
          : "保存结果尚未确认。请先刷新接口列表核对，勿重复保存。") + "\n" +
          settingsServiceErrorDetail(error, "供应商请求失败 / Provider request failed."),
      );
    } finally {
      finishOperation(operation);
    }
  }

  async function enableSavedProvider(profile) {
    if (!profile?.id) {
      setFeedback("没有收到接口 ID，无法启用；请先点「刷新接口列表」核对后再操作。");
      return;
    }
    const operation = startOperation("activate-" + profile.id);
    if (!operation) return;
    const submitted = buildProviderCreateIntent(profile);
    try {
      const data = await aiProviderRequest("/api/ai-providers/manage/" + profile.id, {
        method: "PUT",
        body: providerPayload(submitted),
      });
      if (!operationCurrent(operation)) return;
      const activation = providerActivationView(
        data?.profile && typeof data.profile === "object" ? data.profile : null,
      );
      clearSavedProfileEdits(submitted);
      setActivationPrompt(activation.state === "active" ? null : {
        profile: data?.profile || submitted,
        label: activation.state === "enabled" ? "设为下次聊天首选" : "启用并设为首选",
      });
      await refreshProfiles();
      if (!operationCurrent(operation)) return;
      setFeedback(activation.message);
      await refreshStatus();
    } catch (error) {
      if (!operationCurrent(operation)) return;
      setFeedback("启用结果尚未确认。请先刷新接口列表核对后再操作。\n" +
        settingsServiceErrorDetail(error, "供应商请求失败 / Provider request failed."));
    } finally {
      finishOperation(operation);
    }
  }

  async function saveProfile(profile) {
    const operation = startOperation("save-" + profile.id);
    if (!operation) return;
    const submitted = { ...profile };
    let saved = false;
    try {
      const data = await aiProviderRequest("/api/ai-providers/manage/" + profile.id, {
        method: "PUT",
        body: providerPayload(submitted),
      });
      saved = true;
      if (!operationCurrent(operation)) return;
      const activation = providerActivationView(
        data?.profile && typeof data.profile === "object"
          ? data.profile
          : { ...submitted, enabled: submitted.enabled === true },
      );
      clearSavedProfileEdits(submitted);
      await refreshProfiles();
      if (!operationCurrent(operation)) return;
      setFeedback(activation.state === "disabled"
        ? "接口设置已保存，但当前是停用状态，聊天不会使用它；可在「高级设置」里勾选启用后再保存。"
        : activation.message);
      await refreshStatus();
    } catch (error) {
      if (!operationCurrent(operation)) return;
      setFeedback(
        (saved
          ? "接口设置已保存，列表刷新失败。请先刷新接口列表核对。"
          : "保存结果尚未确认。请先刷新接口列表核对后再重试。") + "\n" +
          settingsServiceErrorDetail(error, "供应商请求失败 / Provider request failed."),
      );
    } finally {
      finishOperation(operation);
    }
  }

  async function testProfile(profile) {
    const operation = startOperation("test-" + profile.id);
    if (!operation) return;
    try {
      const data = await aiProviderRequest(
        "/api/ai-providers/manage/" + profile.id + "/test",
        { method: "POST" },
      );
      if (!operationCurrent(operation)) return;
      await refreshProfiles();
      if (!operationCurrent(operation)) return;
      const measuredLatency = Number(data?.latency_ms) || null;
      if (measuredLatency) {
        setProfileLatencies((current) => ({ ...current, [profile.id]: measuredLatency }));
      }
      const latencyText = formatProviderLatency(measuredLatency)
        ? `（延迟 ${formatProviderLatency(measuredLatency)}）`
        : "";
      setFeedback("模型目录可读取，发现 " + (data.models?.length || 0) + " 个模型" + latencyText + "。");
      await refreshStatus();
    } catch (error) {
      if (!operationCurrent(operation)) return;
      await refreshProfilesAfterProbeFailure();
      if (!operationCurrent(operation)) return;
      setFeedback(
        settingsServiceErrorDetail(error, "供应商请求失败 / Provider request failed."),
      );
    } finally {
      finishOperation(operation);
    }
  }

  async function makeDefault(profile) {
    const operation = startOperation("default-" + profile.id);
    if (!operation) return;
    const submittedDefaults = new Map([...profileEditsRef.current].map(([id, edits]) => [id, edits.is_default]));
    let saved = false;
    try {
      await aiProviderRequest(
        "/api/ai-providers/manage/" + profile.id + "/default",
        { method: "POST" },
      );
      saved = true;
      if (!operationCurrent(operation)) return;
      for (const [id, edits] of profileEditsRef.current) {
        if (submittedDefaults.has(id) && submittedDefaults.get(id) === edits.is_default) {
          const nextEdits = { ...edits };
          delete nextEdits.is_default;
          profileEditsRef.current.set(id, nextEdits);
        }
      }
      await refreshProfiles();
      if (!operationCurrent(operation)) return;
      setFeedback("下次聊天首选已更新；这不表示接口正在运行，新的聊天请求才会使用它。");
      await refreshStatus();
    } catch (error) {
      if (!operationCurrent(operation)) return;
      setFeedback(
        (saved
          ? "下次聊天首选已更新，列表刷新失败。请先刷新接口列表核对。"
          : "首选更新结果尚未确认。请先刷新接口列表核对后再重试。") + "\n" +
          settingsServiceErrorDetail(error, "供应商请求失败 / Provider request failed."),
      );
    } finally {
      finishOperation(operation);
    }
  }

  async function removeProfile(profile) {
    if (!window.confirm("确定删除接口“" + profile.name + "”吗？删除后密钥无法恢复。")) return;
    const operation = startOperation("delete-" + profile.id);
    if (!operation) return;
    let deleted = false;
    try {
      await aiProviderRequest("/api/ai-providers/manage/" + profile.id, {
        method: "DELETE",
      });
      deleted = true;
      if (!operationCurrent(operation)) return;
      profileEditsRef.current.delete(profile.id);
      await refreshProfiles();
      if (!operationCurrent(operation)) return;
      setFeedback("接口及其加密密钥已删除。");
      await refreshStatus();
    } catch (error) {
      if (!operationCurrent(operation)) return;
      setFeedback(
        (deleted
          ? "接口及其加密密钥已删除，列表刷新失败。请先刷新接口列表核对。"
          : "删除结果尚未确认。请先刷新接口列表核对后再重试。") + "\n" +
          settingsServiceErrorDetail(error, "供应商请求失败 / Provider request failed."),
      );
    } finally {
      finishOperation(operation);
    }
  }

  return (
    <div className="settings-card ai-provider-center">
      <div className="provider-center-heading">
        <div>
          <span className="settings-kicker">模型接入</span>
          <h3>多供应商 API 控制台</h3>
          <p>填 Base URL 和 API Key，页面会自动读取模型目录并选好模型；保存后自动启用并设为下次聊天首选。</p>
          <p className="provider-key-note">API Key 只发送到后端加密保存，页面不会回显已保存的密钥。</p>
        </div>
        <span className={status.available ? "provider-state ready" : "provider-state pending"}>
          <ShieldCheck size={13} strokeWidth={2} aria-hidden="true" />
          {status.checking ? "检查中" : status.available === true ? "数据库已就绪" : status.available === false ? "等待数据库迁移" : "状态未确认"}
        </span>
      </div>

      <div className="provider-summary-bar" aria-label="接口状态概览">
        <span><strong>{profiles.length}</strong> 已保存接口</span>
        <span><strong>{routableCount}</strong> 当前可路由</span>
        <span className="provider-summary-default">
          下次聊天首选：<strong>{status.active_profile?.name || "旧版接口"}</strong>
        </span>
        <button
          type="button"
          className="secondary-button provider-refresh-button"
          disabled={Boolean(busy)}
          onClick={() => void refreshCenter()}
        >
          <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />
          刷新接口列表
        </button>
      </div>

      {profiles.length === 0 && (
        <p className="provider-legacy-notice" role="note">
          当前仍在用旧版接口。如果主聊天提示“供应商不可用/敏感词”，请用下方表单新增一个与产品定位兼容的接口并保存启用；旧接口的优先级/模型名无法在这个页面调整。
        </p>
      )}

      <div className="provider-status-row">
        <p className="provider-feedback" role="status" aria-live="polite">{feedback}</p>
        {activationPrompt && (
          <button
            type="button"
            className="secondary-button provider-activation-button"
            disabled={Boolean(busy)}
            onClick={() => void enableSavedProvider(activationPrompt.profile)}
          >
            {activationPrompt.label}
          </button>
        )}
      </div>

      <form
        className="provider-create-card"
        onSubmit={createProfile}
        aria-busy={busy === "create"}
      >
        <div className="provider-section-title">
          <div>
            <strong>粘贴地址与密钥，自动读目录并启用</strong>
            <small>默认只要下面 5 项；其余选项收在「高级设置」里，默认不用管。</small>
          </div>
        </div>
        <div className="provider-preset-bar" role="group" aria-label="常用供应商一键预设">
          <span className="provider-preset-heading">
            <Sparkles size={13} strokeWidth={1.9} aria-hidden="true" />
            一键填入常用接口模板：
          </span>
          <div className="provider-preset-list">
            {PROVIDER_QUICK_PRESETS.map((preset) => {
              const active =
                draft.protocol === preset.protocol &&
                preset.base_url.length > 8 &&
                draft.base_url === preset.base_url;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`provider-preset-chip${active ? " is-active" : ""}`}
                  disabled={Boolean(busy)}
                  onClick={() => applyQuickPreset(preset)}
                >
                  <Cpu size={13} strokeWidth={1.85} aria-hidden="true" />
                  <span>{preset.label}</span>
                  <em>{preset.tag}</em>
                </button>
              );
            })}
          </div>
        </div>
        <ProviderPrimaryFields
          value={draft}
          onChange={updateDraft}
          models={draftModels}
          busy={Boolean(busy)}
          loading={catalogInfo.status === "loading"}
          statusId="provider-catalog-status"
        />
        <div className="provider-catalog-row">
          <p
            className={`provider-catalog-status state-${catalogInfo.status}`}
            id="provider-catalog-status"
            role="status"
            aria-live="polite"
          >
            {catalogInfo.message}
          </p>
          {formatProviderLatency(catalogInfo.latencyMs) && (
            <span className="provider-latency-pill" aria-label={`接口探测延迟 ${formatProviderLatency(catalogInfo.latencyMs)}`}>
              <Activity size={12} strokeWidth={2} aria-hidden="true" />
              {formatProviderLatency(catalogInfo.latencyMs)}
            </span>
          )}
          {catalogInfo.status === "error" && (
            <button
              type="button"
              className="secondary-button provider-retry-button"
              disabled={Boolean(busy)}
              onClick={retryCatalog}
            >
              重试读取
            </button>
          )}
        </div>
        <ProviderAdvancedFields value={draft} onChange={updateDraft} />
        <div className="provider-card-actions provider-card-actions-primary">
          <button
            className="primary-button provider-save-button"
            disabled={Boolean(busy)}
            aria-busy={busy === "create"}
          >
            <Zap size={15} strokeWidth={2} aria-hidden="true" />
            保存并启用
          </button>
        </div>
      </form>

      <div className="provider-profile-list">
        {profiles.map((profile) => (
          <article className={profile.is_default ? "provider-profile-card default" : "provider-profile-card"} key={profile.id}>
            <div className="provider-profile-head">
              <div>
                <strong>{profile.name}</strong>
                <small>{protocolLabel(profile.protocol)} · {catalogLabel(profile)}</small>
              </div>
              <div className="provider-badges">
                {profile.is_default && (
                  <span className="provider-badge-default">{providerIsExpired(profile) ? "原首选已到期" : "下次聊天首选"}</span>
                )}
                <span>{profile.enabled
                  ? providerIsExpired(profile)
                    ? "已启用 · 已到期不参与路由"
                    : "可参与路由"
                  : "已停用"}</span>
                <span className="provider-badge-cache">
                  <Layers size={11} strokeWidth={2} aria-hidden="true" />
                  {protocolCacheHint(profile.protocol).badge}
                </span>
                {formatProviderLatency(profileLatencies[profile.id]) && (
                  <span className="provider-badge-latency">
                    <Activity size={11} strokeWidth={2} aria-hidden="true" />
                    {formatProviderLatency(profileLatencies[profile.id])}
                  </span>
                )}
                <ProviderExpiryBadge value={profile.expires_at} />
              </div>
            </div>
            <ProviderHealthSummary profile={profile} />
            {providerCredentialNeedsRecovery(profile) && (
              <div className="provider-recovery-note is-required" role="alert">
                <strong>此接口需要重新保存 API Key / This provider key must be saved again</strong>
                <p>在下方密钥框粘贴新值并点「保存修改」，再点「检查模型目录」。其他资料不需要重填。</p>
              </div>
            )}
            <ProviderPrimaryFields
              value={profile}
              editing
              models={profile.discovered_models || []}
              busy={Boolean(busy)}
              onChange={(field, value) => editProfile(profile.id, field, value)}
            />
            <ProviderAdvancedFields
              value={profile}
              editing
              onChange={(field, value) => editProfile(profile.id, field, value)}
            />
            {profile.billing_url && (
              <a className="provider-billing-link" href={profile.billing_url} target="_blank" rel="noreferrer">
                打开付款页或服务商控制台
              </a>
            )}
            <div className="provider-card-actions">
              <button
                type="button"
                className="primary-button"
                disabled={Boolean(busy)}
                aria-busy={busy === "save-" + profile.id}
                onClick={() => void saveProfile(profile)}
              >
                保存修改
              </button>
              <button
                type="button"
                className="danger-outline-button"
                disabled={Boolean(busy)}
                onClick={() => void removeProfile(profile)}
              >
                删除
              </button>
              <details className="provider-more-actions">
                <summary>更多操作</summary>
                <div className="provider-more-actions-body">
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={Boolean(busy)}
                    onClick={() => void testProfile(profile)}
                  >
                    检查模型目录
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={Boolean(busy) || !profile.enabled || profile.is_default || providerIsExpired(profile)}
                    onClick={() => void makeDefault(profile)}
                  >
                    {providerIsExpired(profile)
                      ? "已到期，不可设为首选"
                      : profile.is_default
                        ? "已设为下次聊天首选"
                        : "设为下次聊天首选"}
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={Boolean(busy)}
                    onClick={() => openCcSwitchBridge(profile)}
                  >
                    交给 CC Switch
                  </button>
                </div>
              </details>
            </div>
            {ccSwitchProfile?.id === profile.id && (
              <section className="cc-switch-bridge" aria-label="CC Switch 本机桥接">
                <div className="cc-switch-bridge-heading">
                  <div>
                    <span className="settings-kicker">本机桥接</span>
                    <strong>导入“{ccSwitchProfile.name}”到 CC Switch</strong>
                    <small>使用 CC Switch 3.17.0 官方 V1 深度链接；导入前仍需你在 CC Switch 中确认。</small>
                  </div>
                  <button type="button" className="text-button" onClick={closeCcSwitchBridge}>关闭</button>
                </div>
                <div className="cc-switch-bridge-grid">
                  <label>
                    目标工具
                    <select
                      value={ccSwitchTarget}
                      onChange={(event) => {
                        setCcSwitchTarget(event.target.value);
                        setCcSwitchFeedback("");
                      }}
                    >
                      {ccSwitchTargetsForProtocol(ccSwitchProfile.protocol).map((target) => (
                        <option value={target.value} key={target.value}>{target.label}</option>
                      ))}
                    </select>
                    <small>{ccSwitchTargetsForProtocol(ccSwitchProfile.protocol).find((target) => target.value === ccSwitchTarget)?.help}</small>
                  </label>
                  <label>
                    本机临时 API Key
                    <input
                      type="password"
                      value={ccSwitchApiKey}
                      onChange={(event) => {
                        setCcSwitchApiKey(event.target.value);
                        setCcSwitchFeedback("");
                      }}
                      placeholder="重新粘贴给 CC Switch 使用的网关 Key"
                      autoComplete="off"
                      spellCheck="false"
                    />
                    <small>只保存在当前页面内存，不提交 DengTa 后端；关闭本面板即清除。</small>
                  </label>
                </div>
                {ccSwitchProfile.protocol === "openai-chat" && (
                  <p className="cc-switch-protocol-note">
                    这个接口当前是 OpenAI Chat 协议，所以不能直接导入 Codex。若服务商同时支持 Responses，请在 DengTa 新建一个“OpenAI Responses”接口后再导入 Codex。
                  </p>
                )}
                <div className="cc-switch-preview">
                  <span><small>Base URL</small><strong>{ccSwitchProfile.base_url}</strong></span>
                  <span><small>默认模型</small><strong>{ccSwitchProfile.default_model || "由服务商决定"}</strong></span>
                </div>
                {ccSwitchFeedback && <p className="provider-feedback" role="status">{ccSwitchFeedback}</p>}
                <div className="provider-card-actions">
                  <button type="button" className="primary-button" onClick={launchCcSwitch}>在本机打开 CC Switch</button>
                  <button type="button" className="secondary-button" onClick={downloadCcSwitchBridge}>下载无密钥离线桥接文件</button>
                  <button type="button" className="secondary-button" onClick={copyCcSwitchLink}>复制一次性导入链接</button>
                </div>
                <p className="cc-switch-security">
                  不会读取 CC Switch 数据库、OAuth、Cookie、auth.json 或账号 Token。离线文件不含密钥；一次性链接包含密钥，只能自己使用。
                </p>
              </section>
            )}
          </article>
        ))}
        {profiles.length === 0 && <p className="provider-empty">还没有保存活动接口。请在上方填写并保存一个供应商配置，之后新聊天会使用它。</p>}
      </div>

      <details className="provider-help">
        <summary>填写说明 · 安全须知 · 迁移恢复 · 零基础教程</summary>
        <div className="provider-help-body">
          <div className="provider-safety-note" role="note">
            <strong>只填网关输出，不填账号登录材料</strong>
            <p>如果某个教程要求 auth.json、OAuth 凭据、卡密 JSON、Cookie 或账号 Token，请在你自己信任的 Sub2API / CPA / Cockpit 工具里完成登录或导入。DengTa 这里只接收最终的 Base URL、对外 API Key 和模型名。</p>
          </div>
          <div className="provider-recovery-note" role="note">
            <strong>迁移后无法聊天？重新保存活动 GPT 密钥 / Chat unavailable after migration?</strong>
            <p>
              更换 Render 服务或后端加密密钥后，旧接口仍会显示在列表里，但原密文不能继续使用。无需删除接口：在对应卡片重新粘贴 API Key，确认「启用这个接口」，保存修改，检查模型目录，再设为下次聊天首选。
            </p>
            <small>
              After a backend migration, re-enter the API key on the existing profile, enable and save it, check the model catalog, then make it the next-chat default.
            </small>
          </div>
          <div className="provider-tutorial">
            <h4>零基础填写教程：New API、Sub2API、CPA 和普通模型 API</h4>
            <div>
              <h4>你最终只需要准备三样东西</h4>
              <ol>
                <li><strong>Base URL：</strong>例如服务商提供的 HTTPS API 根地址，常见结尾是 <code>/v1</code>。</li>
                <li><strong>网关 API Key：</strong>由该服务商或你自己的网关生成，通常类似 <code>sk-...</code>。不要使用网页登录密码。</li>
                <li><strong>模型名：</strong>填好前两项后页面会自动读取；读取不到时按服务商文档填写。</li>
              </ol>
              <h4>如果教程给你的是 auth.json、OAuth、Cookie 或账号 JSON</h4>
              <ol>
                <li>只在你自己拥有、信任的电脑或服务器上打开对应的 Sub2API、CPA 或 Cockpit 管理后台。</li>
                <li>在那个工具内部使用“添加账号 / OpenAI OAuth / 导入 JSON”，只导入你拥有或获授权使用的账号。</li>
                <li>让该工具生成一个对外 Base URL 和独立 API Key。若再套 New API，则在 New API 中生成给 DengTa 使用的令牌。</li>
                <li>回到本页面，只粘贴最终 Base URL 和 API Key。原始登录凭据永远留在外部工具内。</li>
              </ol>
              <h4>本机地址为什么不能直接填</h4>
              <p><code>127.0.0.1</code>、<code>localhost</code>、<code>192.168.x.x</code> 只代表你自己的电脑或局域网。DengTa 后端运行在 Render，无法访问这些地址。你需要把网关部署到自己的服务器，或使用你信任的 HTTPS 隧道，再填写公开 HTTPS 地址。</p>
              <h4>协议怎么选</h4>
              <p>普通 New API 或写着 OpenAI Compatible 的服务选择“OpenAI Chat 兼容接口”；明确写着 Responses、Codex provider 或 Sub2API Responses 的服务选择“OpenAI Responses”；Claude 与 Gemini 官方原生地址选择各自原生协议。</p>
              <p>ChatGPT、Claude 或其他网页会员不等于官方 API 额度。是否允许通过第三方网关调用，取决于服务条款和你获得的授权；临时账号和不明来源凭据可能随时失效，建议在备注和到期时间里记录来源与有效期。</p>
              <h4>怎么与 CC Switch 配合</h4>
              <ol>
                <li>先在 DengTa 保存一个最终可调用的 Base URL、API Key 和模型名。</li>
                <li>在该接口卡片底部的「更多操作」里点击“交给 CC Switch”，重新粘贴一次网关 API Key。</li>
                <li>电脑上操作时可直接打开 CC Switch；手机上操作时下载无密钥离线桥接文件，再把文件传到电脑。</li>
                <li>CC Switch 会显示导入预览。确认 Base URL、模型和目标工具无误后再导入并测试。</li>
              </ol>
              <p>这里只使用 CC Switch 官方 <code>ccswitch://v1/import</code> 协议，不会直接写入 <code>cc-switch.db</code>。官方下载地址：<a href="https://github.com/farion1231/cc-switch/releases" target="_blank" rel="noreferrer">farion1231/cc-switch Releases</a>。</p>
            </div>
          </div>
        </div>
      </details>
    </div>
  );
}
