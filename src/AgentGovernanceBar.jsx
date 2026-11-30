import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, LockOpen, RefreshCw, ShieldAlert, Sparkles, X } from "lucide-react";
import { authSession as defaultAuthSession } from "./auth-session.js";
import { createScopedSettingsSession, settingsSaveScope } from "./settings-save-scope.js";
import {
  approvePendingConfirmation,
  buildApprovedConfirmationTurnContext,
  confirmPendingMemoryConflict,
  dismissPendingConfirmation,
  formatGovernanceError,
  friendlyToolLabel,
  listPendingConfirmations,
  listPendingMemoryConflicts,
  rejectPendingMemoryConflict,
  remainingTtlLabel,
  unlockAgentTaskLock,
} from "./agent-governance-api.js";
import "./agent-governance.css";

export default function AgentGovernanceBar({
  scopeKey = "",
  refreshTick = 0,
  isSending = false,
  lockHint = null,
  onClearLockHint,
  onApprovedConfirmation,
  onMemoryChanged,
  onNotice,
  visualPreview = false,
  previewData = null,
  apiClient,
  authSessionManager = defaultAuthSession,
}) {
  const [pendingWrites, setPendingWrites] = useState(() =>
    visualPreview && Array.isArray(previewData?.pendingWrites)
      ? previewData.pendingWrites
      : [],
  );
  const [pendingMemories, setPendingMemories] = useState(() =>
    visualPreview && Array.isArray(previewData?.pendingMemories)
      ? previewData.pendingMemories
      : [],
  );
  const [busyKey, setBusyKey] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [feedback, setFeedback] = useState(() =>
    visualPreview && previewData?.feedback ? previewData.feedback : null,
  );
  const [deferredApproval, setDeferredApproval] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const lifecycleRef = useRef(null);
  const fetchSeqRef = useRef(0);
  const actionLockRef = useRef(false);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const current = { scopeKey, controller };
    lifecycleRef.current = current;
    return () => {
      controller.abort();
      if (lifecycleRef.current === current) lifecycleRef.current = null;
    };
  }, [scopeKey]);

  const isScopeCurrent = useCallback(() => {
    if (visualPreview) return true;
    const current = lifecycleRef.current;
    if (!current || current.scopeKey !== scopeKey || current.controller.signal.aborted) {
      return false;
    }
    const snapshot = authSessionManager.getSnapshot();
    return Boolean(
      snapshot?.user?.id &&
        snapshot?.activeCompanionId &&
        settingsSaveScope(snapshot) === scopeKey,
    );
  }, [authSessionManager, scopeKey, visualPreview]);

  const scopedSession = useCallback(() => {
    const signal = lifecycleRef.current?.controller?.signal;
    return createScopedSettingsSession(authSessionManager, scopeKey, signal);
  }, [authSessionManager, scopeKey]);

  const clientOption = useMemo(() => (apiClient ? { client: apiClient } : {}), [apiClient]);

  const fetchGovernanceState = useCallback(
    async ({ manual = false } = {}) => {
      if (visualPreview) return;
      if (!isScopeCurrent()) return;
      const seq = ++fetchSeqRef.current;
      const signal = lifecycleRef.current?.controller?.signal;
      const session = scopedSession();
      if (manual) setRefreshing(true);
      try {
        const [writesResult, memoriesResult] = await Promise.allSettled([
          listPendingConfirmations({ ...clientOption, signal, authSession: session }),
          listPendingMemoryConflicts({ ...clientOption, signal, authSession: session }),
        ]);
        if (!isScopeCurrent() || fetchSeqRef.current !== seq) return;
        if (writesResult.status === "fulfilled") {
          setNowMs(Date.now());
          setPendingWrites(writesResult.value);
        }
        if (memoriesResult.status === "fulfilled") {
          setPendingMemories(memoriesResult.value);
        }
        if (manual) {
          if (writesResult.status === "rejected" || memoriesResult.status === "rejected") {
            const firstErr =
              writesResult.status === "rejected"
                ? writesResult.reason
                : memoriesResult.reason;
            setFeedback({
              kind: "error",
              text: formatGovernanceError(firstErr),
            });
          } else {
            setFeedback(null);
          }
        }
      } finally {
        if (isScopeCurrent() && fetchSeqRef.current === seq) {
          setRefreshing(false);
        }
      }
    },
    [clientOption, isScopeCurrent, scopedSession, visualPreview],
  );

  useEffect(() => {
    if (visualPreview) return undefined;
    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) void fetchGovernanceState();
    });
    return () => {
      cancelled = true;
    };
  }, [fetchGovernanceState, refreshTick, visualPreview]);

  useEffect(() => {
    if (visualPreview) return undefined;
    const handleEvent = () => {
      void fetchGovernanceState();
    };
    window.addEventListener("dengta:agent-governance-refresh", handleEvent);
    return () => {
      window.removeEventListener("dengta:agent-governance-refresh", handleEvent);
    };
  }, [fetchGovernanceState, visualPreview]);

  // Keep TTL countdown honest while pending write cards OR a deferred approval token are visible.
  useEffect(() => {
    if (visualPreview || (pendingWrites.length === 0 && !deferredApproval)) return undefined;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [deferredApproval, pendingWrites.length, visualPreview]);

  const activePendingWrites = useMemo(
    () =>
      pendingWrites.map((item) => ({
        ...item,
        ttl: remainingTtlLabel(item.expires_at, nowMs),
      })),
    [pendingWrites, nowMs],
  );

  const deferredTtl = useMemo(
    () => (deferredApproval ? remainingTtlLabel(deferredApproval.expiresAt, nowMs) : null),
    [deferredApproval, nowMs],
  );

  const handleApproveWrite = useCallback(
    async (item) => {
      if (!item?.pending_id || actionLockRef.current) return;
      if (visualPreview) {
        setFeedback({
          kind: "info",
          text: `预览模式：点击「批准并继续」将为「${item.summary_zh}」签发一次性 HMAC 令牌并继续执行。`,
        });
        return;
      }
      if (!isScopeCurrent()) return;
      actionLockRef.current = true;
      fetchSeqRef.current += 1;
      setBusyKey(`write:${item.pending_id}`);
      setFeedback(null);
      try {
        const receipt = await approvePendingConfirmation(item.pending_id, {
          ...clientOption,
          signal: lifecycleRef.current?.controller?.signal,
          authSession: scopedSession(),
        });
        if (!isScopeCurrent()) return;
        fetchSeqRef.current += 1;
        setNowMs(Date.now());
        setPendingWrites((current) =>
          current.filter((entry) => entry.pending_id !== item.pending_id),
        );
        const turnContext = buildApprovedConfirmationTurnContext(receipt);
        const dispatchPayload = {
          receipt,
          summaryZh: receipt.preview?.summary_zh || item.summary_zh,
          expiresAt: receipt.preview?.expires_at || item.expires_at || "",
          turnContext,
          userText: `已确认并同意执行「${receipt.preview?.summary_zh || item.summary_zh}」，请继续。`,
        };
        if (isSending || typeof onApprovedConfirmation !== "function") {
          setDeferredApproval(dispatchPayload);
          setFeedback({
            kind: "warn",
            text: "一次性确认令牌已签发，当前对话仍在回复中；回复结束后请点击「发送授权继续」。",
          });
        } else {
          setDeferredApproval(null);
          const accepted = await onApprovedConfirmation(dispatchPayload);
          if (!isScopeCurrent()) return;
          if (accepted !== true) {
            setDeferredApproval(dispatchPayload);
            setFeedback({
              kind: "warn",
              text: "一次性确认令牌已签发，但当前聊天暂不可发送，请稍候点击「发送授权继续」。",
            });
          } else {
            onNotice?.(`已批准执行：${dispatchPayload.summaryZh}`);
          }
        }
      } catch (error) {
        if (isScopeCurrent()) {
          if (error?.status === 404 || error?.code === "SIDE_EFFECT_PENDING_NOT_FOUND") {
            fetchSeqRef.current += 1;
            setPendingWrites((current) =>
              current.filter((entry) => entry.pending_id !== item.pending_id),
            );
            void fetchGovernanceState();
          }
          setFeedback({ kind: "error", text: formatGovernanceError(error) });
        }
      } finally {
        actionLockRef.current = false;
        if (isScopeCurrent()) setBusyKey("");
      }
    },
    [
      clientOption,
      fetchGovernanceState,
      isScopeCurrent,
      isSending,
      onApprovedConfirmation,
      onNotice,
      scopedSession,
      visualPreview,
    ],
  );

  const handleDispatchDeferred = useCallback(async () => {
    if (
      !deferredApproval ||
      isSending ||
      actionLockRef.current ||
      typeof onApprovedConfirmation !== "function" ||
      !isScopeCurrent()
    ) {
      return;
    }
    const currentTtl = remainingTtlLabel(deferredApproval.expiresAt, Date.now());
    if (currentTtl.expired) {
      setDeferredApproval(null);
      setFeedback({
        kind: "error",
        text: "本次确认令牌已过期，请重新发起对应操作并在卡片中确认。",
      });
      return;
    }
    actionLockRef.current = true;
    setBusyKey("deferred");
    const payload = deferredApproval;
    setDeferredApproval(null);
    setFeedback(null);
    try {
      const accepted = await onApprovedConfirmation(payload);
      if (!isScopeCurrent()) return;
      if (accepted !== true) {
        setDeferredApproval(payload);
        setFeedback({
          kind: "warn",
          text: "当前对话暂不可发送，请等待本轮回复完成后再点「发送授权继续」。",
        });
      } else {
        onNotice?.(`已批准执行：${payload.summaryZh}`);
      }
    } catch (error) {
      if (isScopeCurrent()) {
        setDeferredApproval(payload);
        setFeedback({ kind: "error", text: formatGovernanceError(error) });
      }
    } finally {
      actionLockRef.current = false;
      if (isScopeCurrent()) setBusyKey("");
    }
  }, [deferredApproval, isScopeCurrent, isSending, onApprovedConfirmation, onNotice]);

  const handleDismissWrite = useCallback(
    async (item) => {
      if (!item?.pending_id || actionLockRef.current) return;
      if (visualPreview) {
        setPendingWrites((current) =>
          current.filter((entry) => entry.pending_id !== item.pending_id),
        );
        return;
      }
      if (!isScopeCurrent()) return;
      actionLockRef.current = true;
      fetchSeqRef.current += 1;
      setBusyKey(`write:${item.pending_id}`);
      setFeedback(null);
      try {
        await dismissPendingConfirmation(item.pending_id, {
          ...clientOption,
          signal: lifecycleRef.current?.controller?.signal,
          authSession: scopedSession(),
        });
        if (!isScopeCurrent()) return;
        fetchSeqRef.current += 1;
        setPendingWrites((current) =>
          current.filter((entry) => entry.pending_id !== item.pending_id),
        );
        onNotice?.("已取消这条待确认写操作。");
      } catch (error) {
        if (isScopeCurrent()) {
          setFeedback({ kind: "error", text: formatGovernanceError(error) });
        }
      } finally {
        actionLockRef.current = false;
        if (isScopeCurrent()) setBusyKey("");
      }
    },
    [clientOption, isScopeCurrent, onNotice, scopedSession, visualPreview],
  );

  const handleResolveMemory = useCallback(
    async (memory, decision) => {
      if (!memory?.id || actionLockRef.current) return;
      if (visualPreview) {
        setPendingMemories((current) => current.filter((m) => m.id !== memory.id));
        setFeedback({
          kind: "info",
          text:
            decision === "confirm"
              ? "预览模式：已确认切换到新偏好记忆。"
              : "预览模式：已保留原有锁定记忆并放弃冲突新条目。",
        });
        return;
      }
      if (!isScopeCurrent()) return;
      actionLockRef.current = true;
      fetchSeqRef.current += 1;
      setBusyKey(`mem:${memory.id}`);
      setFeedback(null);
      try {
        if (decision === "confirm") {
          const result = await confirmPendingMemoryConflict(memory, {
            ...clientOption,
            signal: lifecycleRef.current?.controller?.signal,
            authSession: scopedSession(),
          });
          if (!isScopeCurrent()) return;
          fetchSeqRef.current += 1;
          setPendingMemories((current) => current.filter((m) => m.id !== memory.id));
          onMemoryChanged?.();
          window.dispatchEvent(new Event("dengta:memories-imported"));
          if (result?.deleted === true) {
            const msg = "服务端检测到该条记忆含拒答残留，已自动清除，未写入长期记忆。";
            setFeedback({ kind: "warn", text: msg });
            onNotice?.(msg);
          } else {
            onNotice?.("已确认并生效这条新偏好记忆。");
          }
        } else {
          await rejectPendingMemoryConflict(memory.id, {
            ...clientOption,
            signal: lifecycleRef.current?.controller?.signal,
            authSession: scopedSession(),
          });
          if (!isScopeCurrent()) return;
          fetchSeqRef.current += 1;
          setPendingMemories((current) => current.filter((m) => m.id !== memory.id));
          onNotice?.("已保留原有记忆，未采纳冲突条目。");
        }
      } catch (error) {
        if (isScopeCurrent()) {
          setFeedback({ kind: "error", text: formatGovernanceError(error) });
        }
      } finally {
        actionLockRef.current = false;
        if (isScopeCurrent()) setBusyKey("");
      }
    },
    [clientOption, isScopeCurrent, onMemoryChanged, onNotice, scopedSession, visualPreview],
  );

  const handleUnlock = useCallback(async () => {
    if (!lockHint?.resourceType || actionLockRef.current) return;
    if (visualPreview) {
      setFeedback({
        kind: "info",
        text: `预览模式：已为「${lockHint.label}」提交强制解锁请求。`,
      });
      return;
    }
    if (!isScopeCurrent()) return;
    actionLockRef.current = true;
    fetchSeqRef.current += 1;
    setBusyKey(`lock:${lockHint.resourceType}`);
    setFeedback(null);
    try {
      const result = await unlockAgentTaskLock(
        lockHint.resourceType,
        lockHint.targetId,
        {
          ...clientOption,
          signal: lifecycleRef.current?.controller?.signal,
          authSession: scopedSession(),
        },
      );
      if (!isScopeCurrent()) return;
      onClearLockHint?.();
      if (result.released) {
        onNotice?.(
          `已解除「${lockHint.label}」的任务锁（${result.released_count || 1} 项），可以重新发起操作。`,
        );
      } else {
        setFeedback({
          kind: "info",
          text: `服务端当前未发现「${lockHint.label}」的活跃任务锁（可能已超时自动释放）。`,
        });
      }
    } catch (error) {
      if (isScopeCurrent()) {
        setFeedback({ kind: "error", text: formatGovernanceError(error) });
      }
    } finally {
      actionLockRef.current = false;
      if (isScopeCurrent()) setBusyKey("");
    }
  }, [clientOption, isScopeCurrent, lockHint, onClearLockHint, onNotice, scopedSession, visualPreview]);

  const hasContent =
    activePendingWrites.length > 0 ||
    pendingMemories.length > 0 ||
    Boolean(lockHint) ||
    Boolean(deferredApproval) ||
    Boolean(feedback);

  if (!hasContent) return null;

  return (
    <section
      className="agent-governance-bar"
      aria-label="智能体安全确认与偏好冲突提醒"
      data-testid="agent-governance-bar"
    >
      {activePendingWrites.map((item) => {
        const isItemBusy = busyKey === `write:${item.pending_id}`;
        const isExpired = item.ttl.expired;
        return (
          <article
            key={item.pending_id}
            className={`agent-gov-card agent-gov-write${item.reversible ? "" : " is-irreversible"}`}
            role="region"
            aria-label={`待确认写操作：${friendlyToolLabel(item.tool_name)}`}
          >
            <div className="agent-gov-head">
              <div className="agent-gov-title-row">
                <ShieldAlert className="agent-gov-icon" size={17} aria-hidden="true" />
                <strong>{friendlyToolLabel(item.tool_name)}</strong>
                <span
                  className={`agent-gov-pill ${item.reversible ? "is-reversible" : "is-critical"}`}
                >
                  {item.reversible ? "可撤回" : "不可逆 · 需谨慎"}
                </span>
              </div>
              <span className={`agent-gov-ttl${isExpired ? " is-expired" : ""}`}>
                {item.ttl.text}
              </span>
            </div>

            <p className="agent-gov-summary">{item.summary_zh}</p>
            {item.target ? (
              <small className="agent-gov-meta">目标：{item.target}</small>
            ) : null}

            <div className="agent-gov-actions">
              <button
                type="button"
                className={`agent-gov-btn ${item.reversible ? "agent-gov-primary" : "agent-gov-warn-btn"}`}
                disabled={Boolean(busyKey) || isExpired}
                onClick={() => void handleApproveWrite(item)}
              >
                <Check size={15} aria-hidden="true" />
                <span>
                  {isItemBusy
                    ? "签发确认中..."
                    : isExpired
                      ? "确认已过期"
                      : "批准并继续"}
                </span>
              </button>
              <button
                type="button"
                className="agent-gov-btn agent-gov-secondary"
                disabled={Boolean(busyKey)}
                onClick={() => void handleDismissWrite(item)}
              >
                <X size={15} aria-hidden="true" />
                <span>取消</span>
              </button>
              <button
                type="button"
                className="agent-gov-btn agent-gov-icon-only"
                aria-label="刷新待确认状态"
                title="刷新核对"
                disabled={refreshing || Boolean(busyKey)}
                onClick={() => void fetchGovernanceState({ manual: true })}
              >
                <RefreshCw
                  size={15}
                  className={refreshing ? "agent-gov-spin" : ""}
                  aria-hidden="true"
                />
              </button>
            </div>
          </article>
        );
      })}

      {deferredApproval ? (
        <article className="agent-gov-card agent-gov-deferred" role="status">
          <div className="agent-gov-head">
            <div className="agent-gov-title-row">
              <ShieldAlert className="agent-gov-icon" size={17} aria-hidden="true" />
              <strong>已签发一次性执行授权</strong>
            </div>
            {deferredTtl ? (
              <span className={`agent-gov-ttl${deferredTtl.expired ? " is-expired" : ""}`}>
                {deferredTtl.text}
              </span>
            ) : null}
          </div>
          <p className="agent-gov-summary">{deferredApproval.summaryZh}</p>
          <div className="agent-gov-actions">
            <button
              type="button"
              className="agent-gov-btn agent-gov-primary"
              disabled={isSending || Boolean(busyKey) || Boolean(deferredTtl?.expired)}
              onClick={() => void handleDispatchDeferred()}
            >
              <Check size={15} aria-hidden="true" />
              <span>
                {deferredTtl?.expired
                  ? "令牌已过期"
                  : isSending
                    ? "等待当前回复结束..."
                    : "发送授权继续"}
              </span>
            </button>
            <button
              type="button"
              className="agent-gov-btn agent-gov-secondary"
              disabled={Boolean(busyKey)}
              onClick={() => setDeferredApproval(null)}
            >
              <X size={15} aria-hidden="true" />
              <span>放弃</span>
            </button>
          </div>
        </article>
      ) : null}

      {pendingMemories.map((memory) => {
        const isMemBusy = busyKey === `mem:${memory.id}`;
        return (
          <article
            key={memory.id}
            className="agent-gov-card agent-gov-memory"
            role="region"
            aria-label="偏好记忆冲突确认"
          >
            <div className="agent-gov-head">
              <div className="agent-gov-title-row">
                <Sparkles className="agent-gov-icon" size={17} aria-hidden="true" />
                <strong>记忆偏好冲突 · 请你确认</strong>
                <span className="agent-gov-pill is-memory">已暂存隔离</span>
              </div>
            </div>
            <p className="agent-gov-summary">
              我注意到一条和已锁定偏好相反的新记忆，尚未自动覆盖：
            </p>
            <blockquote className="agent-gov-quote">{memory.summary}</blockquote>
            <div className="agent-gov-actions">
              <button
                type="button"
                className="agent-gov-btn agent-gov-primary"
                disabled={Boolean(busyKey)}
                onClick={() => void handleResolveMemory(memory, "confirm")}
              >
                <Check size={15} aria-hidden="true" />
                <span>{isMemBusy ? "保存中..." : "确认切换"}</span>
              </button>
              <button
                type="button"
                className="agent-gov-btn agent-gov-secondary"
                disabled={Boolean(busyKey)}
                onClick={() => void handleResolveMemory(memory, "reject")}
              >
                <X size={15} aria-hidden="true" />
                <span>保留旧记忆</span>
              </button>
              <button
                type="button"
                className="agent-gov-btn agent-gov-icon-only"
                aria-label="刷新记忆冲突列表"
                title="刷新核对"
                disabled={refreshing || Boolean(busyKey)}
                onClick={() => void fetchGovernanceState({ manual: true })}
              >
                <RefreshCw
                  size={15}
                  className={refreshing ? "agent-gov-spin" : ""}
                  aria-hidden="true"
                />
              </button>
            </div>
          </article>
        );
      })}

      {lockHint ? (
        <article className="agent-gov-card agent-gov-lock" role="alert">
          <div className="agent-gov-head">
            <div className="agent-gov-title-row">
              <AlertTriangle className="agent-gov-icon" size={17} aria-hidden="true" />
              <strong>任务锁防重拦截 · {lockHint.label}</strong>
            </div>
          </div>
          <p className="agent-gov-summary">{lockHint.message}</p>
          <div className="agent-gov-actions">
            <button
              type="button"
              className="agent-gov-btn agent-gov-warn-btn"
              disabled={Boolean(busyKey)}
              onClick={() => void handleUnlock()}
            >
              <LockOpen size={15} aria-hidden="true" />
              <span>
                {busyKey === `lock:${lockHint.resourceType}`
                  ? "解除中..."
                  : "解除卡住的任务锁"}
              </span>
            </button>
            <button
              type="button"
              className="agent-gov-btn agent-gov-secondary"
              disabled={Boolean(busyKey)}
              onClick={() => onClearLockHint?.()}
            >
              <X size={15} aria-hidden="true" />
              <span>关闭</span>
            </button>
          </div>
        </article>
      ) : null}

      {feedback ? (
        <div
          className={`agent-gov-feedback is-${feedback.kind || "info"}`}
          role={feedback.kind === "error" ? "alert" : "status"}
          aria-live={feedback.kind === "error" ? "assertive" : "polite"}
        >
          <span>{feedback.text}</span>
          <div className="agent-gov-feedback-actions">
            {feedback.kind === "error" ? (
              <button
                type="button"
                className="agent-gov-feedback-close"
                aria-label="重新核对治理状态"
                title="重新刷新核对"
                disabled={refreshing || Boolean(busyKey)}
                onClick={() => void fetchGovernanceState({ manual: true })}
              >
                <RefreshCw
                  size={14}
                  className={refreshing ? "agent-gov-spin" : ""}
                  aria-hidden="true"
                />
              </button>
            ) : null}
            <button
              type="button"
              className="agent-gov-feedback-close"
              aria-label="关闭提示"
              onClick={() => setFeedback(null)}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
