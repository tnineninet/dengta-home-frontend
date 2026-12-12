import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { createServer } from "vite";
import { AUTH_STATUS, createAuthSessionManager } from "../src/auth-session.js";
import { buildSanitizedAuthReceipt, classifyAuthFailureHint } from "../src/auth-diagnostics.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createStorage() {
  const map = new Map();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function textContent(node) {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  return (node.children || []).map(textContent).join("");
}

test("HTTP 402 exceed_egress_quota is classified as auth_service_quota_exceeded across signIn, signUp, resend and reset", async () => {
  const quotaErr = {
    status: 402,
    message: "Service for this project is restricted due to the following violations: exceed_egress_quota.",
  };
  const manager = createAuthSessionManager({
    supabaseUrl: "https://example.supabase.co",
    supabaseAnonKey: "public-anon-key",
    storage: createStorage(),
    createClientFn: () => ({
      auth: {
        getSession: async () => ({ data: { session: null }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
        signInWithPassword: async () => ({ data: { session: null }, error: quotaErr }),
        signUp: async () => ({ data: { user: null, session: null }, error: quotaErr }),
        resend: async () => ({ error: quotaErr }),
        resetPasswordForEmail: async () => ({ error: quotaErr }),
      },
    }),
  });

  try {
    for (const run of [
      () => manager.signIn({ email: "u@example.test", password: "valid-password" }),
      () => manager.signUp({ email: "u@example.test", password: "valid-password" }),
      () => manager.resendVerification({ email: "u@example.test" }),
      () => manager.requestPasswordReset({ email: "u@example.test" }),
    ]) {
      await assert.rejects(run, (err) => {
        assert.equal(err.code, "auth_service_quota_exceeded");
        assert.match(err.message, /配额受限/);
        assert.match(err.message, /不是你的密码错误/);
        return true;
      });
      assert.equal(manager.getSnapshot().status, AUTH_STATUS.anonymous);
    }
  } finally {
    manager.destroy();
  }
});

test("signUp and signIn timeouts reset status back to anonymous instead of trapping authenticating", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const never = () => new Promise(() => {});
  const manager = createAuthSessionManager({
    supabaseUrl: "https://example.supabase.co",
    supabaseAnonKey: "public-anon-key",
    storage: createStorage(),
    createClientFn: () => ({
      auth: {
        getSession: async () => ({ data: { session: null }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
        signUp: never,
        signInWithPassword: never,
      },
    }),
  });

  try {
    await manager.initialize();
    const p1 = manager.signUp({ email: "slow@example.test", password: "valid-password" });
    p1.catch(() => {});
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    t.mock.timers.tick(20_000);
    await assert.rejects(p1, (err) => err.code === "auth_timeout");
    assert.equal(manager.getSnapshot().status, AUTH_STATUS.anonymous);

    const p2 = manager.signIn({ email: "slow@example.test", password: "valid-password" });
    p2.catch(() => {});
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    t.mock.timers.tick(20_000);
    await assert.rejects(p2, (err) => err.code === "auth_timeout");
    assert.equal(manager.getSnapshot().status, AUTH_STATUS.anonymous);
  } finally {
    manager.destroy();
  }
});

test("checkConnectivity distinguishes HTTP 402 quota_exceeded and HTTP 503 service_unavailable", async () => {
  const originalFetch = globalThis.fetch;
  const manager = createAuthSessionManager({
    supabaseUrl: "https://example.supabase.co",
    supabaseAnonKey: "public-anon-key",
    storage: createStorage(),
    createClientFn: () => ({
      auth: {
        getSession: async () => ({ data: { session: null }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      },
    }),
  });

  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ message: "Service for this project is restricted due to the following violations: exceed_egress_quota." }),
        { status: 402, headers: { "Content-Type": "application/json" } },
      );
    const quota = await manager.checkConnectivity();
    assert.equal(quota.ok, false);
    assert.equal(quota.status, 402);
    assert.equal(quota.reason, "quota_exceeded");

    globalThis.fetch = async () =>
      new Response("Service Unavailable", { status: 503 });
    const down = await manager.checkConnectivity();
    assert.equal(down.ok, false);
    assert.equal(down.status, 503);
    assert.equal(down.reason, "service_unavailable");
  } finally {
    globalThis.fetch = originalFetch;
    manager.destroy();
  }
});

test("diagnostics classify quota restriction accurately without leaking raw email or secrets", () => {
  const hint = classifyAuthFailureHint({ errorCode: "auth_service_quota_exceeded", email: "alice@example.test" });
  assert.equal(hint?.tone, "quota");
  assert.match(hint?.title || "", /HTTP 402/);

  const receipt = buildSanitizedAuthReceipt({
    mode: "register",
    email: "alice@example.test",
    errorCode: "auth_service_quota_exceeded",
    feedback: "Bearer secret_token_123 alice@example.test",
  });
  assert.doesNotMatch(receipt, /alice@example\.test/);
  assert.doesNotMatch(receipt, /secret_token_123/);
  assert.match(receipt, /al\*\*\*@example\.test/);
});

test("AuthScreen UX hardening: quota check banner, showPassword syncs confirm field, preserves email across tabs, rejects blank password", async () => {
  const vite = await createServer({
    root: projectRoot,
    appType: "custom",
    logLevel: "silent",
    server: { middlewareMode: true },
  });
  let renderer;
  try {
    const { AuthScreen } = await vite.ssrLoadModule("/src/AuthGate.jsx");
    let signUpCalls = 0;
    const manager = {
      async checkConnectivity() {
        return { ok: false, status: 402, ms: 95, reason: "quota_exceeded" };
      },
      async signUp() {
        signUpCalls += 1;
        return { emailVerificationRequired: true };
      },
    };
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(AuthScreen, { sessionManager: manager }),
      );
    });

    // Type email in login mode, then switch to register -> email must stay preserved
    const loginEmail = renderer.root.find((n) => n.type === "input" && n.props.type === "email");
    await act(async () => loginEmail.props.onChange({ target: { value: "keepme@example.test" } }));
    const registerTab = renderer.root.findAll((n) => n.type === "button" && n.props.role === "tab")[1];
    await act(async () => registerTab.props.onClick());
    assert.equal(
      renderer.root.find((n) => n.type === "input" && n.props.type === "email").props.value,
      "keepme@example.test",
    );

    // Click "显示" -> both password and password_confirmation become type="text"
    const toggleBtn = renderer.root.find((n) => n.type === "button" && n.props.className === "auth-password-toggle");
    await act(async () => toggleBtn.props.onClick());
    const pwInputs = renderer.root.findAll(
      (n) => n.type === "input" && ["password", "password_confirmation"].includes(n.props.name),
    );
    assert.equal(pwInputs.length, 2);
    assert.equal(pwInputs[0].props.type, "text");
    assert.equal(pwInputs[1].props.type, "text");

    // Whitespace-only password is blocked before calling signUp
    await act(async () => {
      pwInputs[0].props.onChange({ target: { value: "        " } });
      pwInputs[1].props.onChange({ target: { value: "        " } });
    });
    await act(async () => renderer.root.findByType("form").props.onSubmit({ preventDefault() {} }));
    assert.equal(signUpCalls, 0);
    assert.match(textContent(renderer.toJSON()), /密码不能全是空格/);

    // Connectivity check returning HTTP 402 quota_exceeded reports quota instead of VPN
    const checkBtn = renderer.root.find(
      (n) => n.type === "button" && textContent(n).includes("检测登录服务是否可达"),
    );
    await act(async () => checkBtn.props.onClick());
    const fullText = textContent(renderer.toJSON());
    assert.match(fullText, /配额受限/);
    assert.match(fullText, /HTTP 402/);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
  }
});
