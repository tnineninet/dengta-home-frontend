import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { AUTH_STATUS, authSession } from "./auth-session.js";
import { startBackgroundNotificationIdentitySync } from "./background-notification-identity.js";
import { resolveEmailRedirectUrl } from "./auth-redirect.js";
import WebInstallButton from "./WebInstallButton.jsx";
import { flushSettingsBeforeAccountExit, releaseSettingsAccountExit, settingsSaveScope } from "./settings-save-scope.js";
import { buildSanitizedAuthReceipt, classifyAuthFailureHint } from "./auth-diagnostics.js";
import { copyDiagnosticText } from "./client-diagnostics.js";
import "./studio-lighthouse-auth.css";

function browserEmailRedirectUrl() {
  return resolveEmailRedirectUrl({
    nativePlatform: Capacitor.isNativePlatform(),
    location: globalThis.location,
  });
}

const RESEND_COOLDOWN_SECONDS = 60;
const EMAIL_VERIFICATION_CODES = new Set([
  "email_not_confirmed",
  "email_not_verified",
  "otp_expired",
  "access_denied",
]);

function deviceHasNoNetwork() {
  return globalThis.navigator?.onLine === false;
}

function ConfigurationScreen() {
  return (
    <main className="auth-page auth-configuration-page">
      <section className="auth-message-panel" role="alert">
        <img
          src="/app-icon-192.png"
          alt="DengTa"
        />
        <span className="auth-kicker">登录服务尚未接通</span>
        <h1>DengTa Home 暂时不能进入</h1>
        <p>
          当前构建缺少 Supabase 的公开登录配置。请先在部署平台配置下面两个环境变量，再重新构建前端。
        </p>
        <dl className="auth-config-list">
          <div>
            <dt>项目地址</dt>
            <dd>
              <code>VITE_SUPABASE_URL</code>
            </dd>
          </div>
          <div>
            <dt>公开密钥</dt>
            <dd>
              <code>VITE_SUPABASE_ANON_KEY</code>
            </dd>
          </div>
        </dl>
        <p className="auth-security-note">
          这里只能使用 Supabase 的 publishable/anon key，不能填写 service role
          密钥。配置值不会显示在这个页面中。
        </p>
      </section>
    </main>
  );
}

function LoadingScreen({ timedOut = false, onRetry }) {
  return (
    <main className="auth-page auth-loading-page" aria-busy={timedOut ? "false" : "true"}>
      <div className="auth-loading-mark" aria-hidden="true">
        灯
      </div>
      <strong>{timedOut ? "登录状态恢复超时" : "正在找回你的家"}</strong>
      <span>{timedOut ? "网络可能较慢或暂时无法连接。" : "恢复登录与伴侣空间..."}</span>
      {timedOut ? (
        <>
          <small className="auth-loading-hint">
            本地登录信息还在；检查网络后重试不会清空账号或聊天。
          </small>
          <button type="button" className="auth-loading-retry" onClick={onRetry}>
            重新连接
          </button>
        </>
      ) : (
        <small className="auth-loading-hint">
          网络较慢时可能需要几秒；若长时间停在这里，请检查网络后重新打开灯塔。
        </small>
      )}
    </main>
  );
}

export function AuthScreen({
  sessionManager,
  initialMessage = "",
  initialErrorCode = "",
  initialMode = "login",
}) {
  const [mode, setMode] = useState(initialMode);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [passwordConfirmation, setPasswordConfirmation] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [busy, setBusy] = useState("");
  const [feedback, setFeedback] = useState("");
  const [dismissedInitialMessage, setDismissedInitialMessage] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [verificationEmail, setVerificationEmail] = useState("");
  const [verificationLink, setVerificationLink] = useState("");
  const [resendCooldown, setResendCooldown] = useState(0);
  const [lastErrorCode, setLastErrorCode] = useState("");
  const [existingAccount, setExistingAccount] = useState(false);
  const [authCheck, setAuthCheck] = useState({ status: "idle", reason: "", message: "" });
  const [receiptCopyMessage, setReceiptCopyMessage] = useState("");
  const submittingRef = useRef(false);
  const emailInputRef = useRef(null);
  const passwordInputRef = useRef(null);
  const coolingDown = resendCooldown > 0;
  const activeInitialMessage =
    initialMessage && initialMessage !== dismissedInitialMessage ? initialMessage : "";
  const visibleFeedback = feedback || activeInitialMessage;
  const effectiveErrorCode =
    lastErrorCode || (activeInitialMessage ? initialErrorCode : "");
  const authHint = classifyAuthFailureHint({
    errorCode: effectiveErrorCode,
    email,
    authCheck,
    isOnline: !deviceHasNoNetwork(),
  });
  const passwordNeedsConfirm = ["register", "reset"].includes(mode);
  const passwordTooShort =
    passwordNeedsConfirm && password.length > 0 && password.length < 8;
  const passwordWhitespaceOnly =
    passwordNeedsConfirm && password.length >= 8 && !password.trim();
  const passwordMismatch =
    passwordNeedsConfirm &&
    passwordConfirmation.length > 0 &&
    password !== passwordConfirmation;
  const passwordMatched =
    passwordNeedsConfirm &&
    password.length >= 8 &&
    Boolean(password.trim()) &&
    password === passwordConfirmation;

  useEffect(() => {
    if (!coolingDown) return undefined;
    const timer = globalThis.setInterval(() => {
      setResendCooldown((seconds) => Math.max(0, seconds - 1));
    }, 1000);
    return () => globalThis.clearInterval(timer);
  }, [coolingDown]);

  function changeMode(nextMode, preserveEmail) {
    setMode(nextMode);
    setPassword("");
    setPasswordConfirmation("");
    setFeedback("");
    setDismissedInitialMessage(initialMessage);
    setLastErrorCode("");
    setExistingAccount(false);
    setVerificationEmail("");
    setVerificationLink("");
    if (preserveEmail !== undefined) setEmail(preserveEmail);
  }

  function openVerificationPanel(nextEmail = email, message = "") {
    const normalized = String(nextEmail || "").trim().toLowerCase();
    if (!normalized) {
      setFeedback("请先填写注册时使用的邮箱。");
      return;
    }
    setVerificationEmail(normalized);
    setDismissedInitialMessage(initialMessage);
    setLastErrorCode("");
    setFeedback(
      message ||
        "邮箱尚未验证时，在此重新发送验证邮件；已经验证的账号可直接返回登录。",
    );
  }

  async function submit(event) {
    event.preventDefault();
    if (submittingRef.current) return;
    setDismissedInitialMessage(initialMessage);
    if (deviceHasNoNetwork()) {
      setFeedback("当前设备没有网络连接（不是密码错误）。请先连接 Wi-Fi 或移动网络，再登录或注册。");
      return;
    }
    if (mode === "register" && password.length < 8) {
      setFeedback("密码至少需要 8 个字符。");
      return;
    }
    if (["register", "reset"].includes(mode) && !password.trim()) {
      setFeedback("密码不能全是空格，请包含字母、数字或符号。");
      return;
    }
    if (mode !== "forgot" && mode !== "reset" && !String(email).trim()) {
      setFeedback("请先填写邮箱。");
      return;
    }
    submittingRef.current = true;
    setBusy(mode);
    setFeedback("");
    setLastErrorCode("");
    setExistingAccount(false);
    try {
      if (mode === "forgot") {
        await sessionManager.requestPasswordReset({
          email,
          redirectTo: browserEmailRedirectUrl(),
        });
        setFeedback(
          "如果这个邮箱已经注册，重置链接会发送到邮箱。请检查收件箱和垃圾邮件。",
        );
      } else if (mode === "reset") {
        if (password.length < 8) {
          throw new Error("新密码至少需要 8 个字符。");
        }
        if (password !== passwordConfirmation) {
          throw new Error("两次输入的新密码不一致。");
        }
        await sessionManager.updatePassword({ password });
      } else if (mode === "register") {
        if (password !== passwordConfirmation) {
          throw new Error("两次输入的密码不一致，请重新确认。");
        }
        const result = await sessionManager.signUp({
          email,
          password,
          displayName,
          emailRedirectTo: browserEmailRedirectUrl(),
        });
        if (result.existingAccount) {
          setExistingAccount(true);
          setPassword("");
          setPasswordConfirmation("");
          setMode("login");
          setFeedback("这个邮箱已经注册过。请直接登录；如果还没收到验证邮件，点下面的按钮重发。");
        } else if (result.emailConfirmed && !result.session) {
          setPassword("");
          setPasswordConfirmation("");
          setMode("login");
          setFeedback("注册成功，邮箱已验证。请直接用邮箱和密码登录。");
        } else if (result.emailVerificationRequired) {
          setVerificationEmail(email.trim().toLowerCase());
          setPassword("");
          setPasswordConfirmation("");
          setResendCooldown(RESEND_COOLDOWN_SECONDS);
          setFeedback("验证邮件已经发出。完成邮箱验证后，请回到这里登录。");
        }
      } else {
        await sessionManager.signIn({ email, password });
      }
    } catch (error) {
      setLastErrorCode(String(error?.code || ""));
      setFeedback(error?.message || "账号操作失败，请稍后再试。");
    } finally {
      submittingRef.current = false;
      setBusy("");
    }
  }

  async function resendVerification() {
    if (!verificationEmail || busy || coolingDown) return;
    setBusy("resend");
    setFeedback("");
    try {
      await sessionManager.resendVerification({
        email: verificationEmail,
        emailRedirectTo: browserEmailRedirectUrl(),
      });
      setResendCooldown(RESEND_COOLDOWN_SECONDS);
      setFeedback("新的验证邮件已经发出，请检查收件箱和垃圾邮件；一封邮件可能需要几分钟才到。");
    } catch (error) {
      setLastErrorCode(String(error?.code || ""));
      if (error?.code === "over_email_send_rate_limit" || error?.status === 429) {
        setResendCooldown(RESEND_COOLDOWN_SECONDS);
      }
      setFeedback(error?.message || "验证邮件发送失败，请稍后再试。");
    } finally {
      setBusy("");
    }
  }

  async function checkAuthService() {
    if (authCheck.status === "checking") return;
    setAuthCheck({ status: "checking", reason: "", message: "正在检测登录服务…" });
    try {
      const result = await sessionManager.checkConnectivity?.();
      if (!result) {
        setAuthCheck({ status: "error", reason: "unsupported", message: "当前版本没有提供登录服务自检，请更新 App 后再试。" });
        return;
      }
      if (result.ok) {
        setAuthCheck({
          status: "ok",
          reason: "",
          message: `登录服务可访问（${result.ms} ms）。如果仍登录失败，通常是邮箱/密码不匹配或邮箱尚未验证。`,
        });
      } else if (result.reason === "quota_exceeded" || result.status === 402) {
        setAuthCheck({
          status: "quota",
          reason: "quota_exceeded",
          message: "云端认证服务配额受限（HTTP 402，非网络或密码问题）。站点管理员需在 Supabase 后台恢复流量配额或升级套餐后才能注册与登录。",
        });
      } else if (result.reason === "service_unavailable" || result.status >= 500) {
        setAuthCheck({
          status: "error",
          reason: "service_unavailable",
          message: `登录服务暂时不可用（HTTP ${result.status || 503}，非密码错误），请稍后再试。`,
        });
      } else if (result.reason === "timeout") {
        setAuthCheck({
          status: "error",
          reason: "timeout",
          message: "检测超时：登录服务在当前网络下无法访问。请开启网络加速或更换网络后重试。",
        });
      } else {
        setAuthCheck({
          status: "error",
          reason: result.reason || "network",
          message: `登录服务不可访问（${result.reason || "network"}）。中国大陆网络下通常需要开启网络加速。`,
        });
      }
    } catch {
      setAuthCheck({ status: "error", reason: "unknown", message: "检测失败，请稍后重试。" });
    }
  }

  async function copyLoginDiagnosticReceipt() {
    const receipt = buildSanitizedAuthReceipt({
      mode,
      email,
      errorCode: effectiveErrorCode,
      feedback: visibleFeedback,
      authCheck,
      isOnline: !deviceHasNoNetwork(),
      origin: globalThis.location?.origin || "",
      nativePlatform: Capacitor.isNativePlatform(),
    });
    const ok = await copyDiagnosticText(receipt);
    setReceiptCopyMessage(
      ok
        ? "已复制脱敏登录诊断回执（不含密码与密钥），可直接发给排查助手。"
        : "当前环境暂不支持自动复制，请截图上方红字错误码。",
    );
    globalThis.setTimeout?.(() => setReceiptCopyMessage(""), 3200);
  }

  async function verifyLink(event) {
    event.preventDefault();
    setBusy("verify-link");
    setFeedback("");
    try {
      await sessionManager.verifyRegistrationLink(verificationLink);
    } catch (error) {
      setFeedback(error?.message || "邮箱验证失败，请重新发送验证邮件并使用最新链接。");
    } finally {
      setVerificationLink("");
      setBusy("");
    }
  }

  return (
    <main className="auth-page">
      <div className="auth-scene" aria-hidden="true">
        <div className="auth-scene-meta">
          <span className="auth-scene-dot">STUDIO LIGHTHOUSE</span>
          <span>COASTAL ATELIER · 24H</span>
        </div>

        <div className="auth-lighthouse-stage">
          <svg className="auth-lighthouse-art" viewBox="0 0 360 280" fill="none">
            <defs>
              <linearGradient id="slBeamRight" x1="180" y1="104" x2="352" y2="62" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#F5C384" stopOpacity="0.58" />
                <stop offset="65%" stopColor="#EFA257" stopOpacity="0.16" />
                <stop offset="100%" stopColor="#EFA257" stopOpacity="0" />
              </linearGradient>
              <linearGradient id="slBeamLeft" x1="180" y1="104" x2="12" y2="128" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#F5C384" stopOpacity="0.34" />
                <stop offset="70%" stopColor="#9AB8E0" stopOpacity="0.08" />
                <stop offset="100%" stopColor="#9AB8E0" stopOpacity="0" />
              </linearGradient>
              <radialGradient id="slLanternGlow" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(180 104) rotate(90) scale(44)">
                <stop offset="0%" stopColor="#FFF4DC" stopOpacity="0.95" />
                <stop offset="35%" stopColor="#EE9D52" stopOpacity="0.36" />
                <stop offset="100%" stopColor="#EE9D52" stopOpacity="0" />
              </radialGradient>
            </defs>

            {/* Subtle celestial orbit arcs */}
            <circle cx="180" cy="148" r="118" stroke="rgba(246,241,231,0.09)" strokeDasharray="3 6" />
            <circle cx="180" cy="148" r="82" stroke="rgba(246,241,231,0.07)" />

            {/* Fresnel optical light beams */}
            <g className="auth-beam-sweep">
              <path d="M180 96 L354 38 L354 134 L180 112 Z" fill="url(#slBeamRight)" />
              <path d="M180 98 L10 82 L10 154 L180 110 Z" fill="url(#slBeamLeft)" />
              <circle cx="180" cy="104" r="44" fill="url(#slLanternGlow)" />
            </g>

            {/* Coastal horizon & calm waves */}
            <path d="M24 236 H336" stroke="rgba(246,241,231,0.22)" strokeWidth="1" />
            <path d="M72 248 Q126 242 180 248 T288 248" stroke="rgba(246,241,231,0.16)" strokeWidth="1.1" strokeLinecap="round" />
            <path d="M108 260 Q144 256 180 260 T252 260" stroke="rgba(240,184,117,0.22)" strokeWidth="1" strokeLinecap="round" />

            {/* Architectural headland base */}
            <path d="M126 236 C138 220 156 216 180 216 C204 216 222 220 234 236 Z" fill="rgba(246,241,231,0.09)" stroke="rgba(246,241,231,0.28)" strokeWidth="1.2" />

            {/* Tapered Lighthouse Tower */}
            <path d="M161 124 L152 216 H208 L199 124 Z" fill="rgba(246,241,231,0.08)" stroke="#F6F1E7" strokeWidth="1.5" strokeLinejoin="round" />
            {/* Signature Vermilion-Amber Gallery Band */}
            <path d="M158.5 154 H201.5 L203 170 H157 Z" fill="rgba(238,157,82,0.28)" stroke="rgba(240,184,117,0.75)" strokeWidth="1.1" />
            {/* Tiny warm lit atelier window */}
            <rect x="176" y="182" width="8" height="14" rx="4" fill="#F5C384" fillOpacity="0.88" />

            {/* Gallery Balcony & Lantern Room */}
            <path d="M151 124 H209" stroke="#F6F1E7" strokeWidth="2" strokeLinecap="round" />
            <rect x="165" y="92" width="30" height="32" rx="3" fill="rgba(255,244,220,0.14)" stroke="#F6F1E7" strokeWidth="1.5" />
            {/* Fresnel Lens Core */}
            <circle cx="180" cy="106" r="7.5" fill="#FFF4DC" />
            <circle cx="180" cy="106" r="3.5" fill="#EE9D52" />
            {/* Dome Cupola & Finial */}
            <path d="M162 92 C164 78 172 72 180 72 C188 72 196 78 198 92 Z" fill="rgba(238,157,82,0.34)" stroke="#F6F1E7" strokeWidth="1.5" />
            <path d="M180 62 V72" stroke="#F6F1E7" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </div>

        <div className="auth-scene-copy">
          <span>DengTa Home</span>
          <strong>每个人，都有一盏只为自己亮着的灯。</strong>
          <p className="auth-scene-subcopy">
            昼夜流转的海角画室、一直在桌边摇尾巴的小棉花，与只属于你们的安静房间。
          </p>
        </div>
      </div>

      <section className="auth-panel" aria-label="DengTa Home 账号">
        <div className="auth-brand">
          <img
            src="/app-icon-192.png"
            alt=""
          />
          <div>
            <span className="auth-kicker">DengTa Home</span>
          <h1>
            {mode === "login"
              ? "欢迎回来"
              : mode === "register"
                ? "给伴侣一个家"
                : mode === "forgot"
                  ? "找回回家的钥匙"
                  : "设置新的密码"}
          </h1>
          </div>
        </div>

        {mode !== "reset" && (
          <div
            className="auth-mode-switch"
            role="tablist"
            aria-label="账号操作"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === "login"}
              className={mode === "login" ? "active" : ""}
              onClick={() => changeMode("login", email)}
            >
              登录
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "register"}
              className={mode === "register" ? "active" : ""}
              onClick={() => changeMode("register", email)}
            >
              注册
            </button>
          </div>
        )}

        {verificationEmail ? (
          <div className="auth-verification" role="status">
            <span className="auth-mail-mark" aria-hidden="true">
              ✓
            </span>
            <h2>去邮箱确认一下</h2>
            <p>
              验证邮箱：<strong>{verificationEmail}</strong>。
              打开最新的验证邮件；验证完成后可用注册时的密码登录。
            </p>
            {visibleFeedback && <p className="auth-feedback">{visibleFeedback}</p>}
            <button
              type="button"
              className="auth-primary-button"
              disabled={Boolean(busy) || coolingDown}
              onClick={resendVerification}
            >
              {busy === "resend"
                ? "正在发送..."
                : coolingDown
                  ? `${resendCooldown} 秒后可重新发送`
                  : "重新发送验证邮件"}
            </button>
            <p className="auth-verification-hint">
              邮件可能需要几分钟；请同时检查垃圾邮件。连续重发会触发服务商频率限制（免费额度每小时只允许少量邮件），建议等待后再试。
            </p>
            <p className="auth-verification-hint">
              点邮件里的链接会先在浏览器里完成验证，不会自动让 App 登录；验证完成后回到这里，用邮箱和密码登录即可。
            </p>
            <button
              type="button"
              className="auth-text-button"
              onClick={() => changeMode("login", email)}
            >
              返回登录
            </button>
            <details>
              <summary>邮件链接打不开？在这里验证</summary>
              <p>在最新验证邮件里长按“Confirm email address”，复制链接并粘贴到下面。链接只发送给灯塔当前认证服务验证，不需要在邮件浏览器中跳转。不要把链接发给其他人。</p>
              <form className="auth-form" onSubmit={verifyLink}>
                <label>
                  <span>注册验证链接</span>
                  <input required type="password" autoComplete="off" spellCheck={false}
                    value={verificationLink} onChange={(event) => setVerificationLink(event.target.value)}
                    placeholder="粘贴邮件中确认按钮的原始链接" />
                </label>
                <button className="auth-primary-button" disabled={Boolean(busy)}>
                  {busy === "verify-link" ? "正在验证..." : "验证邮箱并进入灯塔"}
                </button>
              </form>
            </details>
          </div>
        ) : (
          <form className="auth-form" onSubmit={submit}>
            {mode === "register" && (
              <label>
                <span>怎么称呼你</span>
                <input
                  type="text"
                  autoComplete="name"
                  maxLength="80"
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  placeholder="你的名字或昵称"
                />
              </label>
            )}
            {mode !== "reset" && (
              <label>
                <span>邮箱</span>
                <input
                  ref={emailInputRef}
                  required
                  type="email"
                  inputMode="email"
                  autoCapitalize="none"
                  autoCorrect="off"
                  name="email"
                  autoComplete="email"
                  enterKeyHint="next"
                  spellCheck={false}
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  onBlur={() => setEmail((current) => current.trim())}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.nativeEvent?.isComposing || mode === "forgot" || !passwordInputRef.current) return;
                    event.preventDefault();
                    passwordInputRef.current.focus();
                  }}
                  placeholder="name@example.com"
                />
              </label>
            )}
            {mode !== "forgot" && (
              <label>
                <span>{mode === "reset" ? "新密码" : "密码"}</span>
                <div className="auth-password-control">
                  <input
                    ref={passwordInputRef}
                    required
                    type={showPassword ? "text" : "password"}
                    name="password"
                    minLength={
                      ["register", "reset"].includes(mode) ? 8 : undefined
                    }
                    autoCorrect="off"
                    autoComplete={
                      mode === "login" ? "current-password" : "new-password"
                    }
                    enterKeyHint={mode === "login" ? "go" : "next"}
                    spellCheck={false}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder={
                      mode === "login" ? "输入密码" : "至少 8 个字符"
                    }
                  />
                  <button
                    type="button"
                    className="auth-password-toggle"
                    aria-label={showPassword ? "隐藏密码" : "显示密码"}
                    aria-pressed={showPassword}
                    onClick={() => setShowPassword((visible) => !visible)}
                  >
                    {showPassword ? "隐藏" : "显示"}
                  </button>
                </div>
              </label>
            )}
            {["register", "reset"].includes(mode) && (
              <label>
                <span>{mode === "reset" ? "再次输入新密码" : "再次输入密码"}</span>
                <input
                  required
                  type={showPassword ? "text" : "password"}
                  name="password_confirmation"
                  minLength="8"
                  autoComplete="new-password"
                  value={passwordConfirmation}
                  onChange={(event) =>
                    setPasswordConfirmation(event.target.value)
                  }
                  placeholder={mode === "reset" ? "再输入一次新密码" : "再输入一次密码，避免手误"}
                />
                {passwordTooShort ? (
                  <small className="auth-inline-hint is-warn">还差 {8 - password.length} 个字符（密码至少 8 位）</small>
                ) : passwordWhitespaceOnly ? (
                  <small className="auth-inline-hint is-warn">密码不能全是空格</small>
                ) : passwordMismatch ? (
                  <small className="auth-inline-hint is-warn">两次输入的密码还不一致，可点上方「显示」核对</small>
                ) : passwordMatched ? (
                  <small className="auth-inline-hint is-ok">✓ 密码长度与一致性已通过</small>
                ) : null}
              </label>
            )}

            {visibleFeedback && (
              <p className="auth-feedback" role="alert">
                {visibleFeedback}
              </p>
            )}

            {authHint && (
              <div className={`auth-diag-hint is-${authHint.tone}`} role="note">
                <strong>{authHint.title}</strong>
                <span>{authHint.detail}</span>
              </div>
            )}

            {mode === "login" &&
              (existingAccount || EMAIL_VERIFICATION_CODES.has(effectiveErrorCode)) && (
                <button
                  type="button"
                  className="auth-inline-action"
                  disabled={Boolean(busy)}
                  onClick={() => openVerificationPanel(email)}
                >
                  这个邮箱还没验证？去发送验证邮件
                </button>
              )}

            <button
              className="auth-primary-button"
              disabled={Boolean(busy)}
            >
              {busy
                ? mode === "login"
                  ? "正在登录..."
                  : mode === "register"
                    ? "正在创建..."
                    : mode === "forgot"
                      ? "正在发送..."
                      : "正在保存..."
                : mode === "login"
                  ? "回到我的伴侣身边"
                  : mode === "register"
                    ? "创建我的空间"
                    : mode === "forgot"
                      ? "发送重置邮件"
                      : "保存新密码"}
            </button>
            {mode === "login" && (
              <button
                type="button"
                className="auth-text-button"
                disabled={Boolean(busy)}
                onClick={(event) => {
                  if (!event.currentTarget.form?.querySelector('input[type="email"]')?.reportValidity()) return;
                  openVerificationPanel(email);
                }}
              >
                没收到邮箱验证邮件／验证链接失效？
              </button>
            )}
            {mode === "login" && (
              <button
                type="button"
                className="auth-text-button"
                onClick={() => changeMode("forgot")}
              >
                忘记密码
              </button>
            )}
            {mode === "forgot" && (
              <button
                type="button"
                className="auth-text-button"
                onClick={() => changeMode("login", email)}
              >
                返回登录
              </button>
            )}
          </form>
        )}

        <p className="auth-footnote">
          登录状态只保存在当前设备；退出账号后，其他用户无法通过本设备读取你的私人空间。
        </p>
        <details className="auth-network-help">
          <summary>登录或注册一直失败？先看这里</summary>
          <ol>
            <li>先切换 Wi-Fi / 移动网络，再试一次。登录服务、验证邮件和聊天后端都在境外，中国大陆网络下常被阻断。</li>
            <li>如果页面能打开但一直提示“连不上登录服务”，请开启网络加速（VPN / 代理）后刷新本页再登录。</li>
            <li>注册后收不到验证邮件：先查收件箱和垃圾邮件并等几分钟；不要连续点重发，服务商每小时只允许少量邮件。</li>
            <li>密码正确却提示邮箱未验证：点“没收到邮箱验证邮件”重发，或用最新验证邮件里的链接完成验证。</li>
          </ol>
          <div className="auth-diag-actions">
            <button
              type="button"
              className="auth-inline-action"
              disabled={authCheck.status === "checking"}
              onClick={checkAuthService}
            >
              {authCheck.status === "checking" ? "正在检测登录服务…" : "检测登录服务是否可达"}
            </button>
            <button
              type="button"
              className="auth-inline-action"
              onClick={() => void copyLoginDiagnosticReceipt()}
            >
              复制脱敏登录诊断回执
            </button>
          </div>
          {authCheck.status !== "idle" && authCheck.status !== "checking" && (
            <p
              className={`auth-check-result auth-check-${authCheck.status}`}
              role="status"
            >
              {authCheck.message}
            </p>
          )}
          {receiptCopyMessage && (
            <p className="auth-check-result auth-check-ok" role="status">
              {receiptCopyMessage}
            </p>
          )}
        </details>
        {!Capacitor.isNativePlatform() && <WebInstallButton />}
      </section>
    </main>
  );
}

export function AccountMenu({ sessionManager, snapshot }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const rootRef = useRef(null);
  const alive = useRef(false);
  const exiting = useRef(false);
  const email = snapshot.user?.email || "已登录";
  const rawInitial = String(snapshot.user?.displayName || email).trim().slice(0, 1).toUpperCase();
  const initial = rawInitial && !/^\d$/.test(rawInitial) ? rawInitial : "我";

  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    function closeWhenOutside(event) {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", closeWhenOutside);
    return () => document.removeEventListener("pointerdown", closeWhenOutside);
  }, [open]);

  async function signOut() {
    if (exiting.current) return;
    exiting.current = true;
    const scope = settingsSaveScope(snapshot);
    setBusy(true);
    setFeedback("");
    try {
      if (!await flushSettingsBeforeAccountExit(scope)) throw new Error("设置尚未保存，已保留当前页面。请重试保存，或复制未保存的原文后再退出。");
      if (!alive.current) return;
      if (settingsSaveScope(sessionManager.getSnapshot()) !== scope) throw new Error("账号或伴侣已切换，本次退出已取消。请在当前空间重新操作。");
      await sessionManager.signOut();
    } catch (error) {
      if (alive.current) {
        setFeedback(error?.message || "退出登录失败，请稍后再试。");
        setBusy(false);
      }
    } finally {
      releaseSettingsAccountExit(scope);
      exiting.current = false;
    }
  }

  return (
    <div className="account-menu" ref={rootRef}>
      <button
        type="button"
        className="account-menu-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`账号：${email}`}
        title="账号"
        onClick={() => setOpen((current) => !current)}
      >
        <span aria-hidden="true">{initial}</span>
        <span className="account-menu-trigger-copy">
          <strong>{email}</strong>
          <small>账号与退出</small>
        </span>
      </button>
      {open && (
        <div className="account-menu-popover" role="menu">
          <span>当前账号</span>
          <strong>{email}</strong>
          {feedback && (
            <small className="account-menu-error" role="alert">
              {feedback}
            </small>
          )}
          <button
            type="button"
            role="menuitem"
            disabled={busy}
            onClick={signOut}
          >
            {busy ? "正在退出..." : "退出登录"}
          </button>
        </div>
      )}
    </div>
  );
}

export default function AuthGate({
  children,
  sessionManager = authSession,
}) {
  const [snapshot, setSnapshot] = useState(sessionManager.getSnapshot);
  const [initRetry, setInitRetry] = useState(0);
  const [initTimedOut, setInitTimedOut] = useState(false);

  useEffect(() => {
    let active = true;
    const unsubscribe = sessionManager.subscribe(setSnapshot);
    // Supabase SDK calls can hang on a dead captive network; never leave the
    // app on the loading screen with no way forward.
    const timer = globalThis.setTimeout(() => {
      if (active) setInitTimedOut(true);
    }, 20_000);
    sessionManager.initialize().catch(() => {}).finally(() => {
      if (active) {
        active = false;
        globalThis.clearTimeout(timer);
      }
    });
    return () => {
      active = false;
      globalThis.clearTimeout(timer);
      unsubscribe();
    };
  }, [sessionManager, initRetry]);

  useEffect(
    () => startBackgroundNotificationIdentitySync(sessionManager),
    [sessionManager],
  );

  if (!sessionManager.isConfigured()) return <ConfigurationScreen />;
  if (snapshot.status === AUTH_STATUS.loading) {
    return (
      <LoadingScreen
        timedOut={initTimedOut}
        onRetry={() => {
          setInitTimedOut(false);
          setInitRetry((value) => value + 1);
        }}
      />
    );
  }

  if (
    snapshot.status !== AUTH_STATUS.authenticated ||
    !snapshot.user?.id
  ) {
    return (
      <AuthScreen
        key={
          snapshot.status === AUTH_STATUS.recovery
            ? "password-recovery"
            : "account-access"
        }
        sessionManager={sessionManager}
        initialMode={
          snapshot.status === AUTH_STATUS.recovery ? "reset" : "login"
        }
        initialMessage={
          [AUTH_STATUS.expired, AUTH_STATUS.error].includes(snapshot.status)
            ? snapshot.error?.message || "登录状态已失效，请重新登录。"
            : ""
        }
        initialErrorCode={
          [AUTH_STATUS.expired, AUTH_STATUS.error].includes(snapshot.status)
            ? String(snapshot.error?.code || "")
            : ""
        }
      />
    );
  }

  const accountControl = (
    <AccountMenu sessionManager={sessionManager} snapshot={snapshot} />
  );
  return typeof children === "function"
    ? children({ accountControl, snapshot })
    : children;
}
