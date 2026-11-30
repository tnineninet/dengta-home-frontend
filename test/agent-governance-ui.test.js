import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import TestRenderer from "react-test-renderer";
import { createServer } from "vite";
import { settingsSaveScope } from "../src/settings-save-scope.js";
import {
  approvePendingConfirmation,
  buildApprovedConfirmationTurnContext,
  confirmPendingMemoryConflict,
  dismissPendingConfirmation,
  extractLockConflictHint,
  formatGovernanceError,
  friendlyToolLabel,
  listPendingConfirmations,
  listPendingMemoryConflicts,
  rejectPendingMemoryConflict,
  remainingTtlLabel,
  unlockAgentTaskLock,
} from "../src/agent-governance-api.js";

const textOf = (node) =>
  typeof node === "string"
    ? node
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : (node?.children || []).map(textOf).join("");

async function settle() {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("listPendingConfirmations normalizes valid items, rejects corrupt receipts, and degrades gracefully on 404", async () => {
  const valid = await listPendingConfirmations({
    client: async (path, opts) => {
      assert.equal(path, "/api/v2/agent-governance/pending");
      assert.equal(opts.method, "GET");
      assert.equal(opts.retry, false);
      return {
        ok: true,
        pending: [
          {
            pending_id: "pend_abc123",
            tool_name: "workspace_write",
            action: "overwrite",
            target: "notes/plan.md",
            summary_zh: "确认覆盖写入工作区文件「notes/plan.md」",
            reversible: true,
            created_at: "2026-11-30T01:00:00Z",
            expires_at: "2026-11-30T01:05:00Z",
          },
          { malformed: true },
        ],
      };
    },
  });
  assert.equal(valid.length, 1);
  assert.equal(valid[0].pending_id, "pend_abc123");
  assert.equal(valid[0].reversible, true);

  const degraded = await listPendingConfirmations({
    client: async () => {
      const err = new Error("Not found");
      err.status = 404;
      throw err;
    },
  });
  assert.deepEqual(degraded, []);

  await assert.rejects(
    () => listPendingConfirmations({ client: async () => ({ ok: true, pending: "not-an-array" }) }),
    (err) => err.code === "governance_receipt_invalid",
  );
});

test("approvePendingConfirmation validates signed token receipt and builds non-truncated token-first turn_context", async () => {
  const fakeToken = "eyJ2IjoxLCJhdWQiOiJzaWRlLWVmZmVjdC1ndWFyZCJ9.signature_segment_here";
  const receipt = await approvePendingConfirmation("pend_write1", {
    client: async (path, opts) => {
      assert.equal(path, "/api/v2/agent-governance/confirm-preview");
      assert.equal(opts.method, "POST");
      assert.deepEqual(JSON.parse(opts.body), { pending_id: "pend_write1" });
      return {
        ok: true,
        pending_id: "pend_write1",
        confirmation_token: fakeToken,
        preview: {
          tool_name: "workspace_write",
          action: "overwrite",
          target: "diary/2026.md",
          summary_zh: "确认覆盖写入 diary/2026.md",
          reversible: true,
        },
        approved_record: {
          toolName: "workspace_write",
          action: "overwrite",
          target: "diary/2026.md",
          payload: { path: "diary/2026.md", content: "测试内容".repeat(1200) },
        },
      };
    },
  });

  const turnCtx = buildApprovedConfirmationTurnContext(receipt);
  assert.ok(turnCtx.length <= 2800, "must fit safely inside backend turnContext ceiling");
  assert.ok(
    turnCtx.includes(`confirmation_token: ${fakeToken}`),
    "confirmation_token must NEVER be truncated even for huge payloads",
  );
  assert.ok(
    turnCtx.includes("approved_payload_note:"),
    "oversized payload falls back to safe note instead of truncating token",
  );

  await assert.rejects(
    () =>
      approvePendingConfirmation("pend_bad", {
        client: async () => ({ ok: true, confirmation_token: "true", preview: {} }),
      }),
    (err) => err.code === "governance_receipt_invalid",
  );
});

test("dismissPendingConfirmation and unlockAgentTaskLock validate inputs and receipts", async () => {
  const dismissed = await dismissPendingConfirmation("pend_xyz", {
    client: async (path, opts) => {
      assert.equal(path, "/api/v2/agent-governance/dismiss-pending");
      assert.deepEqual(JSON.parse(opts.body), { pending_id: "pend_xyz" });
      return { ok: true, dismissed: true, pending_id: "pend_xyz" };
    },
  });
  assert.equal(dismissed.dismissed, true);

  const unlocked = await unlockAgentTaskLock("workspace", "*", {
    client: async (path, opts) => {
      assert.equal(path, "/api/v2/agent-governance/unlock");
      assert.deepEqual(JSON.parse(opts.body), {
        resource_type: "workspace",
        target_id: "*",
      });
      return { ok: true, released: true, released_count: 1 };
    },
  });
  assert.equal(unlocked.released, true);

  await assert.rejects(
    () => unlockAgentTaskLock("invalid_type"),
    (err) => err.code === "TASK_LOCK_TYPE_INVALID",
  );
});

test("pending memory conflict listing, confirm (PATCH), and reject (DELETE) honor strict UUID & receipt checks", async () => {
  const memId = "11111111-2222-4333-8444-555555555555";
  const pending = await listPendingMemoryConflicts({
    client: async (path) => {
      assert.equal(path, "/api/v2/memories/pending");
      return {
        ok: true,
        pending: [
          {
            id: memId,
            summary: "最近改为喜欢吃微辣川菜",
            confirmation_status: "pending",
            created_at: "2026-11-30T01:00:00Z",
            updated_at: "2026-11-30T01:00:00Z",
          },
          { id: "not-a-uuid", summary: "should drop" },
        ],
      };
    },
  });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, memId);

  assert.deepEqual(
    await listPendingMemoryConflicts({
      client: async () => {
        const err = new Error("404");
        err.status = 404;
        throw err;
      },
    }),
    [],
  );

  const confirmed = await confirmPendingMemoryConflict(pending[0], {
    client: async (path, opts) => {
      assert.equal(path, `/api/v2/memories/${memId}`);
      assert.equal(opts.method, "PATCH");
      assert.deepEqual(JSON.parse(opts.body), { summary: "最近改为喜欢吃微辣川菜" });
      return {
        memory: {
          id: memId,
          summary: "最近改为喜欢吃微辣川菜",
          confirmation_status: "confirmed",
        },
      };
    },
  });
  assert.equal(confirmed.memory.confirmation_status, "confirmed");

  let deletedPath = "";
  const rejected = await rejectPendingMemoryConflict(memId, {
    client: async (path, opts) => {
      deletedPath = `${opts.method} ${path}`;
      return null;
    },
  });
  assert.equal(rejected.ok, true);
  assert.equal(deletedPath, `DELETE /api/v2/memories/${memId}`);
});

test("extractLockConflictHint handles SSE event.content, defaults to wildcard targetId, and formats errors honestly", () => {
  // SSE error events carry text in event.content and normalized code "request_failed"
  const sseEventHint = extractLockConflictHint({
    type: "error",
    code: "request_failed",
    content: "文件「notes/plan.md」正在执行写入或删除操作（任务 tsk-42），请稍后再试，避免内容被覆盖。",
  });
  assert.equal(sseEventHint?.resourceType, "workspace");
  assert.equal(sseEventHint?.targetId, "*");

  const takeoutHint = extractLockConflictHint({
    code: "TASK_LOCK_CONFLICT",
    message: "你有一笔正在进行中的外卖点餐任务（编号 tsk-1），为防止重复加购已拦截。",
  });
  assert.equal(takeoutHint?.resourceType, "takeout_order");

  const musicHint = extractLockConflictHint("歌单正在同步修改中（任务 tsk-2），请稍候片刻再操作。");
  assert.equal(musicHint?.resourceType, "music_write");

  assert.equal(extractLockConflictHint({ type: "error", code: "request_failed" }), null);
  assert.equal(extractLockConflictHint("你好呀，今天天气不错"), null);

  assert.equal(friendlyToolLabel("workspace_delete"), "删除工作区文件");
  assert.equal(friendlyToolLabel("mcp_a1b2c3d4_create_issue"), "外部插件 · create_issue");

  const now = Date.parse("2026-11-30T01:00:00Z");
  assert.deepEqual(remainingTtlLabel("2026-11-30T01:03:20Z", now), {
    expired: false,
    text: "剩余 3 分 20 秒",
  });
  assert.deepEqual(remainingTtlLabel("2026-11-30T00:59:59Z", now), {
    expired: true,
    text: "已过期",
  });

  assert.ok(formatGovernanceError({ code: "AUTH_EXPIRED_HALT" }).includes("不会自动重试"));
  assert.ok(formatGovernanceError({ code: "SIDE_EFFECT_PENDING_NOT_FOUND" }).includes("过期"));
  assert.ok(
    !formatGovernanceError({ message: "SELECT * FROM memories; <script>alert(1)</script>" }).includes(
      "<script>",
    ),
    "must never reflect raw SQL/HTML errors to user",
  );
});

test("AgentGovernanceBar lifecycle: double-click lock, stale fetch guard, 404 eviction, deleted-memory honesty, deferred token preservation", async () => {
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevAct = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const listeners = new Map();
  const events = [];
  const intervals = new Map();
  let nextInterval = 0;

  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(ev) {
        events.push(ev.type);
      },
      setInterval(fn) {
        const id = ++nextInterval;
        intervals.set(id, fn);
        return id;
      },
      clearInterval(id) {
        intervals.delete(id);
      },
    },
  });

  const vite = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("..", import.meta.url)),
    envDir: false,
    appType: "custom",
    logLevel: "silent",
    server: { middlewareMode: true },
    define: {
      "import.meta.env.VITE_API_URL": JSON.stringify("http://gov.example.test"),
      "import.meta.env.VITE_SUPABASE_URL": JSON.stringify(""),
      "import.meta.env.VITE_SUPABASE_ANON_KEY": JSON.stringify(""),
    },
  });

  let tree;
  try {
    const { default: AgentGovernanceBar } = await vite.ssrLoadModule("/src/AgentGovernanceBar.jsx");
    const scopeSnap = {
      user: { id: "11111111-1111-4111-8111-111111111111" },
      activeCompanionId: "33333333-3333-4333-8333-333333333333",
    };
    const scopeKey = settingsSaveScope(scopeSnap);
    const fakeAuth = {
      getSnapshot: () => scopeSnap,
      async getRequestContext() {
        return { accessToken: "fake-tok", companionId: scopeSnap.activeCompanionId };
      },
    };

    const futureIso = new Date(Date.now() + 240_000).toISOString();
    const memId = "22222222-2222-4222-8222-222222222222";
    const notices = [];
    let confirmPosts = 0;
    let slowInitialWrites = deferred();
    let confirmGate = deferred();
    let fetchCount = 0;
    let acceptDispatch = false;
    let memPending = true;

    const apiClient = async (path, opts) => {
      if (path === "/api/v2/agent-governance/pending") {
        fetchCount += 1;
        if (fetchCount === 1) {
          return {
            ok: true,
            pending: [
              {
                pending_id: "pend_1",
                tool_name: "workspace_write",
                action: "overwrite",
                target: "notes/a.md",
                summary_zh: "确认写入 notes/a.md",
                reversible: true,
                expires_at: futureIso,
              },
              {
                pending_id: "pend_stale404",
                tool_name: "workspace_delete",
                action: "delete",
                target: "notes/old.md",
                summary_zh: "确认删除 notes/old.md",
                reversible: false,
                expires_at: futureIso,
              },
            ],
          };
        }
        if (fetchCount === 2) return slowInitialWrites.promise;
        return { ok: true, pending: [] };
      }
      if (path === "/api/v2/memories/pending") {
        return {
          ok: true,
          pending: memPending
            ? [
                {
                  id: memId,
                  summary: "残余文本示例",
                  confirmation_status: "pending",
                },
              ]
            : [],
        };
      }
      if (path === "/api/v2/agent-governance/confirm-preview") {
        const body = JSON.parse(opts.body);
        if (body.pending_id === "pend_1") {
          confirmPosts += 1;
          return confirmGate.promise;
        }
        if (body.pending_id === "pend_stale404") {
          const err = new Error("not found");
          err.status = 404;
          err.code = "SIDE_EFFECT_PENDING_NOT_FOUND";
          throw err;
        }
      }
      if (path === `/api/v2/memories/${memId}` && opts.method === "PATCH") {
        memPending = false;
        // Simulate backend deleting boundary residue instead of confirming!
        return { deleted: true, reason: "memory_summary_rejected" };
      }
      return { ok: true };
    };

    const renderBar = async (extra = {}) => {
      await act(async () => {
        const el = React.createElement(AgentGovernanceBar, {
          scopeKey,
          apiClient,
          authSessionManager: fakeAuth,
          onNotice: (m) => notices.push(m),
          onApprovedConfirmation: async () => acceptDispatch,
          ...extra,
        });
        if (tree) tree.update(el);
        else tree = TestRenderer.create(el);
        await settle();
      });
    };

    await renderBar({ refreshTick: 0 });
    assert.ok(textOf(tree.toJSON()).includes("确认写入 notes/a.md"));
    assert.ok(textOf(tree.toJSON()).includes("残余文本示例"));

    // Start a slow background fetch (fetchCount=2) BEFORE approving pend_1
    await renderBar({ refreshTick: 1 });

    // Same-frame double click on "批准并继续" MUST send only ONE POST (synchronous ref lock!)
    const approveBtns = tree.root.findAll(
      (n) => n.type === "button" && textOf(n).includes("批准并继续"),
    );
    await act(async () => {
      approveBtns[0].props.onClick();
      approveBtns[0].props.onClick();
      await settle();
    });
    assert.equal(confirmPosts, 1, "same-frame double-click must send only 1 confirm-preview POST");

    // Resolve confirm-preview while acceptDispatch===false -> preserves deferredApproval (never drops token!)
    await act(async () => {
      confirmGate.resolve({
        ok: true,
        pending_id: "pend_1",
        confirmation_token: "hdr.sig",
        preview: {
          tool_name: "workspace_write",
          action: "overwrite",
          target: "notes/a.md",
          summary_zh: "确认写入 notes/a.md",
          reversible: true,
          expires_at: futureIso,
        },
      });
      await settle();
    });
    assert.ok(
      textOf(tree.toJSON()).includes("发送授权继续"),
      "when dispatch is rejected/busy, deferredApproval must preserve the one-time token",
    );

    // Late stale fetchCount=2 resolving with old pend_1 MUST NOT resurrect handled card!
    await act(async () => {
      slowInitialWrites.resolve({
        ok: true,
        pending: [
          {
            pending_id: "pend_1",
            tool_name: "workspace_write",
            action: "overwrite",
            target: "notes/a.md",
            summary_zh: "确认写入 notes/a.md",
            reversible: true,
            expires_at: futureIso,
          },
        ],
      });
      await settle();
    });
    assert.equal(
      tree.root.findAll(
        (n) =>
          n.type === "article" &&
          String(n.props.className || "").includes("agent-gov-write") &&
          textOf(n).includes("notes/a.md"),
      ).length,
      0,
      "stale earlier fetch must NEVER resurrect an already-approved pending write card",
    );

    // Clicking a dead card that returns 404 MUST immediately evict it from UI!
    const deadBtn = tree.root.findAll(
      (n) => n.type === "button" && textOf(n).includes("批准并继续"),
    )[0];
    await act(async () => {
      deadBtn.props.onClick();
      await settle();
    });
    assert.ok(
      !textOf(tree.toJSON()).includes("notes/old.md"),
      "404 SIDE_EFFECT_PENDING_NOT_FOUND must evict dead card cleanly",
    );

    // Confirming a memory that backend deletes as refusal residue MUST show honest deletion notice, NOT confirmed!
    const memBtn = tree.root.findAll(
      (n) => n.type === "button" && textOf(n).includes("确认切换"),
    )[0];
    await act(async () => {
      memBtn.props.onClick();
      await settle();
    });
    assert.ok(
      notices.some((m) => m.includes("已自动清除")),
      "backend-deleted memory must report honest deletion notice instead of fake confirmation",
    );
    assert.ok(!notices.some((m) => m.includes("已确认并生效")));
  } finally {
    if (tree) {
      await act(async () => {
        tree.unmount();
      });
    }
    await vite.close();
    if (prevWin) Object.defineProperty(globalThis, "window", prevWin);
    else delete globalThis.window;
    if (prevAct) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", prevAct);
    else delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});
