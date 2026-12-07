import { useEffect, useMemo, useSyncExternalStore } from "react";
import { createChatDrafts } from "./chat-draft.js";

export function useChatDraft(account, companion, session) {
  const drafts = useMemo(() => createChatDrafts(account, companion), [account, companion]);
  const store = drafts.get(session);
  const value = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === "hidden") store.flush(); };
    window.addEventListener("pagehide", store.flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      store.flush();
      window.removeEventListener("pagehide", store.flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [store]);
  return [value, store.set, drafts.setSession, drafts.move];
}

// High-performance draft store hook: subscribes the host component ONLY to
// the 1-bit boolean `hasText` (empty <-> non-empty) so typing characters
// 2..500 never re-renders the entire App shell.
export function useChatDraftStore(account, companion, session) {
  const drafts = useMemo(() => createChatDrafts(account, companion), [account, companion]);
  const store = drafts.get(session);
  const hasText = useSyncExternalStore(
    store.subscribe,
    () => Boolean(String(store.getSnapshot() || "").trim()),
    () => Boolean(String(store.getSnapshot() || "").trim()),
  );
  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === "hidden") store.flush(); };
    window.addEventListener("pagehide", store.flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      store.flush();
      window.removeEventListener("pagehide", store.flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [store]);
  return {
    store,
    hasText,
    getSnapshot: store.getSnapshot,
    set: store.set,
    setSession: drafts.setSession,
    move: drafts.move,
  };
}

// Subscribe to the trimmed draft text ONLY when `enabled` is true (e.g. a failed
// message is awaiting retry). While `enabled` is false, snapshot always returns ""
// so keystrokes trigger zero re-renders.
export function useChatDraftTextWhen(store, enabled) {
  return useSyncExternalStore(
    store.subscribe,
    () => (enabled ? String(store.getSnapshot() || "").trim() : ""),
    () => (enabled ? String(store.getSnapshot() || "").trim() : ""),
  );
}
