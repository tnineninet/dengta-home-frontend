import { GoTrueClient } from "@supabase/auth-js";
import { resolveAuthStorage } from "./auth-native-storage.js";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COMPANION_STORAGE_PREFIX = "dengta_active_companion_id_v1:";
const AUTH_STORAGE_KEY = "dengta_home_auth_v1";

const DEFAULT_SUPABASE_URL = String(
  import.meta.env?.VITE_SUPABASE_URL || "",
).trim();
const DEFAULT_SUPABASE_ANON_KEY = String(
  import.meta.env?.VITE_SUPABASE_ANON_KEY || "",
).trim();

function createAuthOnlyClient(supabaseUrl, supabaseAnonKey, options = {}) {
  return {
    auth: new GoTrueClient({
      url: `${supabaseUrl}/auth/v1`,
      headers: {
        Authorization: `Bearer ${supabaseAnonKey}`,
        apikey: supabaseAnonKey,
        "X-Client-Info": "dengta-home/auth-js",
      },
      ...options.auth,
    }),
  };
}

export const AUTH_STATUS = Object.freeze({
  unconfigured: "unconfigured",
  loading: "loading",
  anonymous: "anonymous",
  authenticating: "authenticating",
  recovery: "recovery",
  authenticated: "authenticated",
  expired: "expired",
  error: "error",
});

export class AuthSessionError extends Error {
  constructor(message, { code = "auth_error", status = 0, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "AuthSessionError";
    this.code = code;
    this.status = status;
  }
}

function withAuthTimeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = globalThis.setTimeout(() => {
        reject(new AuthSessionError(message, { code: "auth_timeout" }));
      }, milliseconds);
    }),
  ]).finally(() => globalThis.clearTimeout(timer));
}

function cleanEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function storageForBrowser(candidate) {
  if (
    candidate &&
    typeof candidate.getItem === "function" &&
    typeof candidate.setItem === "function" &&
    typeof candidate.removeItem === "function"
  ) {
    return candidate;
  }
  return undefined;
}

function companionStorageKey(userId) {
  return `${COMPANION_STORAGE_PREFIX}${userId}`;
}

function readCompanionId(storage, userId) {
  if (!storage || !userId) return "";
  try {
    const value = String(storage.getItem(companionStorageKey(userId)) || "");
    return UUID_PATTERN.test(value) ? value : "";
  } catch {
    return "";
  }
}

function storeCompanionId(storage, userId, companionId) {
  if (!storage || !userId || !UUID_PATTERN.test(companionId)) return;
  try {
    storage.setItem(companionStorageKey(userId), companionId);
  } catch {
    // A blocked storage backend only disables companion persistence.
  }
}

function isQuotaRestrictedError(status, messageText = "", rawCode = "") {
  return (
    status === 402 ||
    /exceed_[a-z_]*quota|project is restricted|spend cap|payment required/i.test(
      `${rawCode} ${messageText}`,
    )
  );
}

function authFailure(error, fallbackMessage) {
  if (error instanceof AuthSessionError) return error;
  const rawCode = String(error?.details?.code || error?.code || "");
  const status = Number(error?.status || 0);
  const messageText = String(error?.message || "");
  const quotaRestricted = isQuotaRestrictedError(status, messageText, rawCode);
  // 网络不可达时 Supabase SDK 往往不带业务 code，旧逻辑会退化成 auth_error，
  // 看起来像"密码错误"。这里把配额封禁、网络故障、服务端故障和真正的凭据错误分开。
  const networkCode = !rawCode || rawCode === "request_failed" || rawCode === "unexpected_failure";
  const networkFailure = !quotaRestricted && networkCode && (error?.name === "AuthRetryableFetchError" || status === 0 ||
    /failed to fetch|networkerror|load failed|network request failed|fetch failed/i.test(messageText));
  const rateLimited = status === 429 || rawCode === "over_request_rate_limit" || rawCode === "over_email_send_rate_limit";
  const code = quotaRestricted ? "auth_service_quota_exceeded"
    : networkFailure ? "auth_network_unavailable"
      : status >= 500 ? "auth_service_unavailable"
        : rawCode === "over_email_send_rate_limit" ? "over_email_send_rate_limit"
          : rateLimited ? "auth_rate_limited"
            : rawCode || "auth_error";
  const messages = {
    invalid_credentials: "邮箱或密码不正确。",
    auth_service_quota_exceeded: "登录服务当前因云端流量/配额受限暂停（不是你的密码错误，也不是网络问题），请联系站点管理员恢复配额后再试。",
    auth_network_unavailable: "暂时连不上登录服务（不是密码错误）。请先切换 Wi-Fi/移动网络再试；在中国大陆网络下登录服务常被阻断，需要开启网络加速。",
    auth_service_unavailable: "登录服务暂时不可用（不是密码错误），请稍后再试。",
    auth_timeout: "登录服务响应超时（不是密码错误），请检查网络后重试。",
    auth_rate_limited: "尝试太频繁（不是密码错误），请等几分钟再试。",
    over_email_send_rate_limit: "验证邮件发送太频繁（服务商每小时限制少量邮件）。请不要再连续点重发，等一段时间后再试；也可以先用已收到的旧邮件完成验证。",
    email_not_confirmed: "邮箱尚未验证。请打开最新的验证邮件；链接失效时可在这里重新发送，不需要重新注册。",
    email_not_verified: "邮箱尚未验证。请打开最新的验证邮件；链接失效时可在这里重新发送，不需要重新注册。",
    otp_expired: "邮箱验证链接已过期或已使用。若已完成验证，请用注册时的邮箱和密码登录；否则重新发送验证邮件并打开最新一封。",
    access_denied: "邮箱验证未完成，请重新发送验证邮件并打开最新链接。",
    user_already_exists: "这个邮箱已经注册，请直接登录。",
    user_already_registered: "这个邮箱已经注册，请直接登录。",
    user_banned: "该账号已被限制登录，请联系管理员。",
    email_address_invalid: "邮箱地址格式无效，请检查是否拼写有误或包含空格。",
    same_password: "新密码不能与当前密码相同，请换一个新密码。",
    weak_password: "密码强度不足，请换一个更长、更难猜的密码。",
    validation_failed: "邮箱或密码格式不正确。",
    signup_disabled: "登录服务当前关闭了自助注册，请稍后再试或联系管理员。",
  };
  return new AuthSessionError(
    `${messages[code] || fallbackMessage || "账号操作失败，请稍后再试。"}（错误代码：${/^[a-z0-9_]{1,80}$/i.test(code) ? code : "auth_error"}）`,
    {
      code,
      status: Number(error?.status || 0),
      cause: error,
    },
  );
}

function publicUser(session) {
  const user = session?.user;
  if (!user?.id) return null;
  return Object.freeze({
    id: user.id,
    email: user.email || "",
    displayName: String(user.user_metadata?.display_name || "")
      .trim()
      .slice(0, 80),
    emailVerified: Boolean(user.email_confirmed_at || user.confirmed_at),
  });
}

function configured(supabaseUrl, supabaseAnonKey) {
  return Boolean(supabaseUrl && supabaseAnonKey);
}

export function createAuthSessionManager({
  supabaseUrl = DEFAULT_SUPABASE_URL,
  supabaseAnonKey = DEFAULT_SUPABASE_ANON_KEY,
  storage = globalThis.localStorage,
  createClientFn = createAuthOnlyClient,
} = {}) {
  const normalizedUrl = String(supabaseUrl || "").trim().replace(/\/$/, "");
  const normalizedKey = String(supabaseAnonKey || "").trim();
  const persistentStorage = storageForBrowser(storage);
  const listeners = new Set();
  let client = null;
  let initialization = null;
  let authSubscription = null;
  let session = null;
  let sessionRevision = 0;
  let scopeRevision = 0;
  let passwordRecovery = false;
  let callbackInitializationChecked = false;
  let snapshot = Object.freeze({
    status: configured(normalizedUrl, normalizedKey)
      ? AUTH_STATUS.loading
      : AUTH_STATUS.unconfigured,
    user: null,
    activeCompanionId: "",
    error: null,
  });

  function publish(next) {
    const previous = snapshot;
    snapshot = Object.freeze({ ...snapshot, ...next });
    if (previous.user?.id !== snapshot.user?.id || previous.activeCompanionId !== snapshot.activeCompanionId) scopeRevision += 1;
    listeners.forEach((listener) => listener(snapshot));
    return snapshot;
  }

  function applySession(nextSession, status) {
    session = nextSession || null;
    sessionRevision += 1;
    const user = publicUser(session);
    return publish({
      status:
        status ||
        (session ? AUTH_STATUS.authenticated : AUTH_STATUS.anonymous),
      user,
      activeCompanionId: readCompanionId(persistentStorage, user?.id),
      error: null,
    });
  }

  function applyRecoverySession(nextSession) {
    passwordRecovery = true;
    session = nextSession || null;
    sessionRevision += 1;
    const user = publicUser(session);
    return publish({
      status: AUTH_STATUS.recovery,
      user,
      activeCompanionId: readCompanionId(persistentStorage, user?.id),
      error: null,
    });
  }

  function requireConfiguration() {
    if (!configured(normalizedUrl, normalizedKey)) {
      throw new AuthSessionError(
        "DengTa Home 尚未配置 Supabase 登录服务。",
        { code: "auth_not_configured" },
      );
    }
  }

  async function ensureClient() {
    requireConfiguration();
    if (client) return client;
    // 缺陷 2 修复：原生端优先使用 @capacitor/preferences 持久化会话
    const resolvedStorage = await resolveAuthStorage({ storage: persistentStorage });
    client = createClientFn(normalizedUrl, normalizedKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        storage: resolvedStorage || persistentStorage,
        storageKey: AUTH_STORAGE_KEY,
      },
    });
    return client;
  }

  async function initialize() {
    if (!configured(normalizedUrl, normalizedKey)) return snapshot;
    if (initialization) return initialization;

    initialization = (async () => {
      const authClient = await ensureClient();
      publish({ status: AUTH_STATUS.loading, error: null });

      // getSession() awaits SDK initialization but does not return its callback error.
      // Consume that result once so a failed email link cannot block password login.
      if (!callbackInitializationChecked && authClient.auth.initialize) {
        callbackInitializationChecked = true;
        const { error } = await withAuthTimeout(
          authClient.auth.initialize(),
          20_000,
          "登录服务响应超时，请检查网络后重试。",
        );
        if (error) {
          const restored = await withAuthTimeout(
            authClient.auth.getSession(),
            20_000,
            "登录服务响应超时，请检查网络后重试。",
          );
          if (!restored.data?.session?.user?.id) {
            throw authFailure(error, "邮箱链接验证失败，请重新发送验证邮件，或使用已验证的邮箱和密码登录。");
          }
        }
      }

      if (!authSubscription) {
        const result = authClient.auth.onAuthStateChange(
          (event, nextSession) => {
            if (event === "PASSWORD_RECOVERY") {
              applyRecoverySession(nextSession);
              return;
            }
            if (event === "SIGNED_OUT") passwordRecovery = false;
            applySession(
              nextSession,
              passwordRecovery ? AUTH_STATUS.recovery : undefined,
            );
          },
        );
        authSubscription = result?.data?.subscription || null;
      }

      const { data, error } = await withAuthTimeout(
        authClient.auth.getSession(),
        20_000,
        "登录服务响应超时，请检查网络后重试。",
      );
      if (error) {
        throw authFailure(error, "无法恢复登录状态，请重新登录。");
      }
      return passwordRecovery
        ? applyRecoverySession(data?.session || null)
        : applySession(data?.session || null);
    })().catch((error) => {
      initialization = null;
      publish({
        status: AUTH_STATUS.error,
        error:
          error instanceof AuthSessionError
            ? error
            : authFailure(error, "无法恢复登录状态，请重新登录。"),
      });
      throw error;
    });

    return initialization;
  }

  async function signUp({
    email,
    password,
    displayName = "",
    emailRedirectTo,
  } = {}) {
    requireConfiguration();
    const normalizedEmail = cleanEmail(email);
    const rawPassword = String(password || "");
    if (!normalizedEmail || !rawPassword.trim()) {
      throw authFailure(
        { code: "validation_failed", status: 400 },
        "请填写有效的邮箱和密码。",
      );
    }
    await initialize();
    publish({ status: AUTH_STATUS.authenticating, error: null });
    const options = {};
    const normalizedDisplayName = String(displayName || "").trim().slice(0, 80);
    if (normalizedDisplayName) {
      options.data = { display_name: normalizedDisplayName };
    }
    if (emailRedirectTo) {
      options.emailRedirectTo = String(emailRedirectTo);
    }
    let data;
    let error;
    try {
      const response = await withAuthTimeout(
        (await ensureClient()).auth.signUp({
          email: normalizedEmail,
          password: rawPassword,
          ...(Object.keys(options).length ? { options } : {}),
        }),
        20_000,
        "注册请求超时，请检查网络后重试。",
      );
      data = response?.data;
      error = response?.error;
    } catch (caught) {
      const failure = authFailure(caught, "注册失败，请稍后再试。");
      publish({ status: AUTH_STATUS.anonymous, error: failure });
      throw failure;
    }
    if (error) {
      const failure = authFailure(error, "注册失败，请稍后再试。");
      publish({ status: AUTH_STATUS.anonymous, error: failure });
      const alreadyRegistered =
        failure.code === "user_already_exists" ||
        failure.code === "user_already_registered" ||
        /already registered|already exists/i.test(String(error?.message || ""));
      if (alreadyRegistered) {
        return {
          user: null,
          session: null,
          existingAccount: true,
          emailConfirmed: false,
          emailVerificationRequired: false,
        };
      }
      throw failure;
    }
    applySession(data?.session || null);
    // Supabase 在邮箱已注册时不会报错，而是返回一个 identities 为空的占位用户，
    // 也不会真正发送新的验证邮件。必须区分出来，不能提示"验证邮件已发出"。
    const existingAccount =
      !data?.session &&
      Array.isArray(data?.user?.identities) &&
      data.user.identities.length === 0;
    const emailConfirmed = Boolean(
      data?.user?.email_confirmed_at || data?.user?.confirmed_at
    );
    return {
      user: data?.user || null,
      session: data?.session || null,
      emailConfirmed,
      emailVerificationRequired:
        !data?.session && !existingAccount && !emailConfirmed,
      existingAccount,
    };
  }

  async function signIn({ email, password } = {}) {
    requireConfiguration();
    const normalizedEmail = cleanEmail(email);
    const rawPassword = String(password || "");
    if (!normalizedEmail || !rawPassword) {
      throw authFailure(
        { code: "validation_failed", status: 400 },
        "请填写邮箱和密码。",
      );
    }
    await initialize();
    publish({ status: AUTH_STATUS.authenticating, error: null });
    let data;
    let error;
    try {
      const response = await withAuthTimeout(
        (await ensureClient()).auth.signInWithPassword({
          email: normalizedEmail,
          password: rawPassword,
        }),
        20_000,
        "登录请求超时，请检查网络后重试。",
      );
      data = response?.data;
      error = response?.error;
    } catch (caught) {
      const failure = authFailure(caught, "登录失败，请检查网络后重试。");
      publish({ status: AUTH_STATUS.anonymous, error: failure });
      throw failure;
    }
    if (error || !data?.session) {
      const failure = authFailure(
        error || { code: "invalid_session" },
        "登录失败，请检查邮箱和密码。",
      );
      publish({ status: AUTH_STATUS.anonymous, error: failure });
      throw failure;
    }
    applySession(data.session);
    return { user: data.user || data.session.user, session: data.session };
  }

  async function resendVerification({ email, emailRedirectTo } = {}) {
    requireConfiguration();
    await initialize();
    const options = emailRedirectTo
      ? { emailRedirectTo: String(emailRedirectTo) }
      : undefined;
    const { error } = await withAuthTimeout(
      (await ensureClient()).auth.resend({
        type: "signup",
        email: cleanEmail(email),
        ...(options ? { options } : {}),
      }),
      20_000,
      "重发验证邮件超时，请检查网络后重试。",
    );
    if (error) {
      throw authFailure(error, "验证邮件发送失败，请稍后再试。");
    }
  }

  async function requestPasswordReset({ email, redirectTo } = {}) {
    requireConfiguration();
    await initialize();
    const options = redirectTo
      ? { redirectTo: String(redirectTo) }
      : undefined;
    const { error } = await withAuthTimeout(
      (await ensureClient()).auth.resetPasswordForEmail(
        cleanEmail(email),
        options,
      ),
      20_000,
      "密码重置请求超时，请检查网络后重试。",
    );
    if (error) {
      throw authFailure(error, "密码重置邮件发送失败，请稍后再试。");
    }
  }

  async function verifyRegistrationLink(rawLink) {
    requireConfiguration();
    let tokenHash;
    let type;
    try {
      const link = new URL(String(rawLink || "").trim());
      const project = new URL(normalizedUrl);
      type = link.searchParams.get("type");
      tokenHash = link.searchParams.get("token_hash") || link.searchParams.get("token");
      if (link.origin !== project.origin || link.pathname !== `${project.pathname.replace(/\/$/, "")}/auth/v1/verify` ||
          link.username || link.password || !["email", "signup"].includes(type) ||
          !/^[a-z0-9_-]{16,256}$/i.test(tokenHash || "")) throw new Error();
    } catch {
      throw new AuthSessionError("请粘贴本次灯塔注册邮件中“Confirm email address”按钮的原始链接；不要粘贴网页地址、其他网站或重置密码链接。", { code: "invalid_registration_link" });
    }
    await initialize();
    const { data, error } = await withAuthTimeout(
      (await ensureClient()).auth.verifyOtp({ token_hash: tokenHash, type }),
      20_000,
      "验证链接响应超时，请检查网络后重试。",
    );
    if (error || !data?.session?.user?.id) {
      throw authFailure(error || { code: "invalid_session" }, "邮箱验证未完成，请重新发送验证邮件并复制最新链接。");
    }
    applySession(data.session);
    return { ok: true };
  }

  async function updatePassword({ password } = {}) {
    requireConfiguration();
    await initialize();
    if (!session?.user?.id || !passwordRecovery) {
      throw new AuthSessionError("密码重置链接已失效，请重新申请。", {
        code: "password_recovery_required",
        status: 401,
      });
    }
    const { data, error } = await withAuthTimeout(
      (await ensureClient()).auth.updateUser({
        password: String(password || ""),
      }),
      20_000,
      "保存新密码超时，请检查网络后重试。",
    );
    if (error) {
      throw authFailure(error, "新密码保存失败，请重新申请重置邮件。");
    }
    passwordRecovery = false;
    applySession(session, AUTH_STATUS.authenticated);
    return { user: data?.user || session.user };
  }

  async function signOut() {
    passwordRecovery = false;
    if (!configured(normalizedUrl, normalizedKey)) {
      applySession(null);
      return;
    }
    // A dead network must not trap the user in a signed-in shell. Try the
    // server revoke first, then always clear local auth storage + snapshot.
    try {
      await withAuthTimeout(
        initialize(),
        10_000,
        "退出登录服务响应超时。",
      );
      const { error } = await withAuthTimeout(
        (await ensureClient()).auth.signOut(),
        10_000,
        "退出登录服务响应超时。",
      );
      if (error) throw authFailure(error, "退出登录失败，请稍后再试。");
    } catch {
      // best-effort server revoke; local sign-out below is authoritative
    }
    try {
      const storage = await resolveAuthStorage({ storage: persistentStorage });
      await storage?.removeItem?.(AUTH_STORAGE_KEY);
    } catch {
      // ignore storage failures; the in-memory session still clears
    }
    applySession(null);
  }

  async function getRequestContext() {
    if (!configured(normalizedUrl, normalizedKey)) return {};
    const startingScope = snapshot.user?.id ? scopeRevision : null;
    await initialize();
    const requestScope = startingScope ?? scopeRevision;
    function assertRequestScope() {
      if (requestScope === scopeRevision && session?.user?.id === snapshot.user?.id) return;
      throw new AuthSessionError("账号或伴侣已切换，本次请求已取消。", { code: "settings_scope_changed" });
    }
    assertRequestScope();
    if (!session?.access_token) return {};
    // 缺陷 5 修复：主动检查 token 是否临近/已过期，避免仅依赖后台定时器刷新。
    // 后台标签页定时器可能被节流，回前台时携带过期 token 导致 401 强制登出。
    if (
      session.expires_at &&
      client?.auth &&
      typeof client.auth.refreshSession === "function"
    ) {
      const expiresAt = Number(session.expires_at) * 1000;
      const now = Date.now();
      // 剩余有效期不足 30 秒时主动刷新一次
      if (expiresAt - now < 30_000) {
        const refreshRevision = sessionRevision;
        const refreshUserId = session.user?.id;
        try {
          const refreshed = await withAuthTimeout(
            client.auth.refreshSession(),
            15_000,
            "刷新登录状态超时。",
          );
          // SDK events can publish a newer session before this promise settles.
          if (requestScope === scopeRevision && refreshRevision === sessionRevision && refreshed?.data?.session?.user?.id === refreshUserId && refreshed.data.session.access_token) {
            session = refreshed.data.session;
            sessionRevision += 1;
            publish({ status: AUTH_STATUS.authenticated });
          }
        } catch {
          // 刷新失败保持现状，让请求层的 401 处理兜底
        }
      }
    }
    assertRequestScope();
    return {
      accessToken: session.access_token,
      companionId: snapshot.activeCompanionId,
    };
  }

  function setActiveCompanionId(companionId) {
    const normalized = String(companionId || "").trim();
    if (!UUID_PATTERN.test(normalized)) {
      throw new AuthSessionError("伴侣编号格式不正确。", {
        code: "invalid_companion_id",
      });
    }
    if (!session?.user?.id) {
      throw new AuthSessionError("请先登录后再切换 AI 伴侣。", {
        code: "authentication_required",
        status: 401,
      });
    }
    storeCompanionId(persistentStorage, session.user.id, normalized);
    publish({ activeCompanionId: normalized });
    return normalized;
  }

  function captureCompanionFromResponse(response) {
    const companionId = String(
      response?.headers?.get?.("X-DengTa-Companion-Id") || "",
    ).trim();
    if (!session?.user?.id || !UUID_PATTERN.test(companionId)) return "";
    storeCompanionId(persistentStorage, session.user.id, companionId);
    if (snapshot.activeCompanionId !== companionId) {
      publish({ activeCompanionId: companionId });
    }
    return companionId;
  }

  async function invalidateSession(message = "登录状态已经失效，请重新登录。") {
    if (client) {
      await client.auth.signOut({ scope: "local" }).catch(() => {});
    }
    passwordRecovery = false;
    session = null;
    sessionRevision += 1;
    publish({
      status: AUTH_STATUS.expired,
      user: null,
      activeCompanionId: "",
      error: new AuthSessionError(message, {
        code: "invalid_session",
        status: 401,
      }),
    });
  }

  function subscribe(listener) {
    listeners.add(listener);
    listener(snapshot);
    return () => listeners.delete(listener);
  }

  function destroy() {
    authSubscription?.unsubscribe?.();
    authSubscription = null;
    listeners.clear();
  }

  // 缺陷 1 修复：处理 dengta://auth#access_token=... 深度链接回跳。
  // 用户点击邮箱验证/密码重置链接后回跳到 App，把 fragment 里的 token
  // 交给 GoTrueClient 换成正式会话。
  async function handleAuthCallbackUrl(rawUrl) {
    requireConfiguration();
    await initialize();
    try {
      const parsed = new URL(String(rawUrl || ""));
      const fragment = parsed.hash?.replace(/^#/, "") || "";
      const params = new URLSearchParams(fragment);
      const accessToken = params.get("access_token");
      const refreshToken = params.get("refresh_token");
      if (!accessToken || !refreshToken) {
        return { ok: false, reason: "missing_tokens" };
      }
      const { data, error } = await (await ensureClient()).auth.setSession({
        access_token: accessToken,
        refresh_token: refreshToken,
      });
      if (error) {
        throw authFailure(error, "回跳登录失败，请重新登录。");
      }
      passwordRecovery = params.get("type") === "recovery";
      applySession(
        data?.session || null,
        passwordRecovery ? AUTH_STATUS.recovery : undefined,
      );
      return { ok: true };
    } catch (error) {
      publish({
        status: AUTH_STATUS.error,
        error:
          error instanceof AuthSessionError
            ? error
            : authFailure(error, "回跳登录失败，请重新登录。"),
      });
      throw error;
    }
  }

  async function checkConnectivity({ timeoutMs = 8000 } = {}) {
    if (!configured(normalizedUrl, normalizedKey)) {
      return { ok: false, status: 0, ms: 0, reason: "auth_not_configured" };
    }
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(2000, Number(timeoutMs) || 8000));
    try {
      const response = await fetch(`${normalizedUrl}/auth/v1/settings`, {
        headers: { apikey: normalizedKey, Accept: "application/json" },
        cache: "no-store",
        signal: controller.signal,
      });
      let reason = "";
      if (!response.ok) {
        let detail = "";
        try {
          const text = await response.text();
          detail = text.slice(0, 300);
        } catch {
          detail = "";
        }
        if (isQuotaRestrictedError(response.status, detail)) {
          reason = "quota_exceeded";
        } else if (response.status >= 500) {
          reason = "service_unavailable";
        } else {
          reason = `http_${response.status}`;
        }
      }
      return {
        ok: response.ok,
        status: response.status,
        ms: Date.now() - started,
        reason,
      };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        ms: Date.now() - started,
        reason: error?.name === "AbortError" ? "timeout" : "network",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({
    initialize,
    signUp,
    signIn,
    signOut,
    resendVerification,
    verifyRegistrationLink,
    requestPasswordReset,
    updatePassword,
    handleAuthCallbackUrl,
    checkConnectivity,
    getRequestContext,
    setActiveCompanionId,
    captureCompanionFromResponse,
    invalidateSession,
    subscribe,
    destroy,
    getSnapshot: () => snapshot,
    isConfigured: () => configured(normalizedUrl, normalizedKey),
  });
}

export const authSession = createAuthSessionManager();
