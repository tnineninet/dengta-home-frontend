import { memo, useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Search, X } from "lucide-react";
import "./feature-navigation.css";
import SearchHistoryChips from "./SearchHistoryChips.jsx";
import { filterSearchHistory } from "./search-history.js";
import { useSearchHistory } from "./useSearchHistory.js";
import SlidingIndicator from "./SlidingIndicator.jsx";
import { COMPACT_FEATURE_GROUPS, FEATURE_GROUPS, FEATURE_LABELS, FEATURE_DETAILS, filterFeatures } from "./feature-navigation.js";

const groupedFeatureIds = new Set(FEATURE_GROUPS.flatMap(group => group.ids));
const COLLAPSED_KEY = "dengta_feature_groups_collapsed";

function getSafeStorage() {
  try {
    return typeof globalThis !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function readCollapsedGroups(scope) {
  try {
    const raw = getSafeStorage()?.getItem?.(`${COLLAPSED_KEY}:${scope || "guest"}`) || "{}";
    const value = JSON.parse(raw);
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function writeCollapsedGroups(scope, value) {
  try {
    getSafeStorage()?.setItem?.(`${COLLAPSED_KEY}:${scope || "guest"}`, JSON.stringify(value));
  } catch {
    // Private storage can be unavailable; the in-memory state still works.
  }
}

function badgeText(badge) {
  const count = Number(badge?.count) || 0;
  if (count <= 0) return "";
  return count > 99 ? "99+" : String(count);
}

function FeatureNavigation({
  items = [],
  activeView,
  onNavigate,
  historyScope = "",
  badges = {},
  navigationMode = "compact",
  onNavigationModeChange = null,
}) {
  const [search, setSearch] = useState("");
  const [collapsed, setCollapsed] = useState(() => readCollapsedGroups(historyScope));
  // Tracks user manual collapse override for the currently active view only (never persisted).
  const [manualActiveCollapse, setManualActiveCollapse] = useState(null);
  const searchRef = useRef(null);
  const groupsRef = useRef(null);
  const activeItemRef = useRef(null);
  const searchId = useId();
  const searchHistory = useSearchHistory({ accountScope: historyScope, area: "features" });
  const visible = filterFeatures(items, search);
  const isSearching = search.trim().length > 0;
  const matchingHistory = filterSearchHistory(searchHistory.history, search);
  const otherEntries = visible.filter(item => !groupedFeatureIds.has(item.id));
  const groupDefinitions = navigationMode === "all" ? FEATURE_GROUPS : COMPACT_FEATURE_GROUPS;
  const groups = groupDefinitions.map(group => ({ ...group, entries: visible.filter(item => group.ids.includes(item.id)) }));
  if (otherEntries.length) groups.push({ label: "更多功能", entries: otherEntries, defaultCollapsed: false });

  const activeGroup = groups.find(group => group.entries.some(item => item.id === activeView));
  const activeGroupLabel = activeGroup?.label || "";
  const activeGroupDefaultCollapsed = Boolean(activeGroup?.defaultCollapsed);
  const prevScopeRef = useRef(historyScope);
  const prevNavKeyRef = useRef("");
  const collapsedRef = useRef(collapsed);

  // Single unified effect for scope hydration + destination group auto-expansion:
  // avoids stale cross-scope `collapsed` closures when historyScope and activeView
  // change in the same commit, and never advances `prevNavKeyRef` until `activeGroup`
  // is visible (e.g. after clearing an active search query).
  useEffect(() => {
    const scopeChanged = prevScopeRef.current !== historyScope;
    const baseCollapsed = scopeChanged ? readCollapsedGroups(historyScope) : collapsedRef.current;
    if (scopeChanged) {
      prevScopeRef.current = historyScope;
    }

    const navKey = `${historyScope}|${activeView}|${navigationMode}`;
    const navChanged = Boolean(activeGroupLabel) && prevNavKeyRef.current !== navKey;
    let nextCollapsed = baseCollapsed;
    let shouldPersist = false;

    if (scopeChanged || navChanged) {
      setManualActiveCollapse(null);
    }

    if (navChanged) {
      prevNavKeyRef.current = navKey;
      if (baseCollapsed[activeGroupLabel] === true) {
        nextCollapsed = { ...baseCollapsed };
        if (activeGroupDefaultCollapsed) {
          delete nextCollapsed[activeGroupLabel];
        } else {
          nextCollapsed[activeGroupLabel] = false;
        }
        shouldPersist = true;
      }
    }

    if (scopeChanged || shouldPersist) {
      collapsedRef.current = nextCollapsed;
      setCollapsed(nextCollapsed);
      if (shouldPersist) {
        writeCollapsedGroups(historyScope, nextCollapsed);
      }
    }
  }, [historyScope, activeView, navigationMode, activeGroupLabel, activeGroupDefaultCollapsed]);

  function clearSearch() {
    setSearch("");
    searchRef.current?.focus();
  }

  function pickSearch(term) {
    setSearch(term);
    searchHistory.flush(term);
    searchRef.current?.focus();
  }

  function handleSearchChange(event) {
    const value = event.target.value;
    setSearch(value);
    if (!event.nativeEvent?.isComposing) searchHistory.rememberSoon(value);
  }

  function handleSearchKeyDown(event) {
    if (event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229 || event.nativeEvent?.keyCode === 229 || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape" && search) {
      event.preventDefault();
      event.stopPropagation();
      clearSearch();
    } else if (event.key === "Enter" && isSearching && visible.length === 1) {
      event.preventDefault();
      searchHistory.flush(search);
      onNavigate?.(visible[0].id);
    }
  }

  function toggleGroup(group, isCurrentlyCollapsed, isActiveGroup) {
    const nextCollapsed = !isCurrentlyCollapsed;
    const activeManualKey = `${historyScope}|${activeView}|${navigationMode}|${group.label}`;
    if (isActiveGroup && group.defaultCollapsed && nextCollapsed) {
      // Allow user to manually fold the active Labs group without locking it forever;
      // also clear any prior manual `false` expansion so returning to core keeps Labs collapsed.
      setManualActiveCollapse(activeManualKey);
      if (collapsed[group.label] === false) {
        const next = { ...collapsed };
        delete next[group.label];
        collapsedRef.current = next;
        setCollapsed(next);
        writeCollapsedGroups(historyScope, next);
      }
      return;
    }
    if (manualActiveCollapse === activeManualKey) {
      setManualActiveCollapse(null);
    }
    const next = { ...collapsed, [group.label]: nextCollapsed };
    collapsedRef.current = next;
    setCollapsed(next);
    writeCollapsedGroups(historyScope, next);
  }

  return <div className="feature-navigation">
    <div className="feature-navigation-search">
      <label htmlFor={searchId} className="sr-only">找个玩法</label>
      <div className="feature-navigation-search-row">
        <div className="feature-navigation-search-field">
          <Search aria-hidden="true" />
          <input id={searchId} ref={searchRef} type="search" value={search} onChange={handleSearchChange} onCompositionEnd={event => searchHistory.rememberSoon(event.currentTarget.value)} onKeyDown={handleSearchKeyDown} placeholder="找个玩法：聊天、听歌、小棉花…" maxLength={60} autoComplete="off" aria-describedby={isSearching ? `${searchId}-results` : undefined} />
          {search ? <button type="button" aria-label="清空玩法搜索" onClick={clearSearch}><X aria-hidden="true" /></button> : null}
        </div>
        {typeof onNavigationModeChange === "function" ? (
          <button
            type="button"
            className={`feature-navigation-mode-pill${navigationMode === "all" ? " is-all" : ""}`}
            aria-pressed={navigationMode === "all"}
            aria-label={navigationMode === "all" ? "切换为简洁菜单" : "展开全部玩法菜单"}
            title={navigationMode === "all" ? "当前：全部展开（点此切回简洁）" : "当前：简洁核心（点此展开全部）"}
            onClick={() => onNavigationModeChange(navigationMode === "all" ? "compact" : "all")}
          >
            {navigationMode === "all" ? "全部" : "简洁"}
          </button>
        ) : null}
      </div>
      <SearchHistoryChips
        history={isSearching ? matchingHistory : searchHistory.history}
        label={isSearching ? "搜索历史匹配" : "最近搜索"}
        onPick={pickSearch}
        onClear={searchHistory.clear}
      />
    </div>
    {isSearching ? <p id={`${searchId}-results`} className="feature-navigation-results" role="status">{visible.length ? `找到 ${visible.length} 个玩法` : "没有找到匹配的玩法"}</p> : null}
    <nav className="primary-nav" aria-label="主要功能">
      <div className="feature-navigation-groups" ref={groupsRef}>
        <SlidingIndicator containerRef={groupsRef} activeRef={activeItemRef} activeKey={activeView} revision={`${search}|${navigationMode}|${JSON.stringify(collapsed)}|${manualActiveCollapse || ""}`} className="feature-navigation-indicator" />
        {groups.map((group, index) => {
          if (!group.entries.length) return null;
          const isActiveGroup = activeGroup?.label === group.label;
          const isManuallyFoldedActive = isActiveGroup && manualActiveCollapse === `${historyScope}|${activeView}|${navigationMode}|${group.label}`;
          const isCollapsed = !isSearching && (
            isManuallyFoldedActive
              ? true
              : isActiveGroup && group.defaultCollapsed
                ? false
                : (collapsed[group.label] ?? Boolean(group.defaultCollapsed))
          );
          const toggleId = `${searchId}-group-toggle-${index}`;
          const itemsId = `${searchId}-group-items-${index}`;
          return <section className={`feature-navigation-group${isCollapsed ? " is-collapsed" : ""}${isActiveGroup ? " is-current-group" : ""}${group.defaultCollapsed ? " is-labs-group" : ""}`} key={group.label} role="group" aria-labelledby={toggleId}>
            <button type="button" id={toggleId} className="feature-navigation-group-toggle" aria-expanded={!isCollapsed} aria-controls={itemsId} onClick={() => toggleGroup(group, isCollapsed, isActiveGroup)}>
              <span className="feature-navigation-group-label">{group.label}<em className="feature-navigation-group-count">{group.entries.length}</em></span>
              <ChevronDown aria-hidden="true" className={isCollapsed ? "is-collapsed" : ""} />
            </button>
            <div id={itemsId} className="feature-navigation-group-items" inert={isCollapsed ? true : undefined}>
              {group.entries.map(item => {
                const isActive = activeView === item.id;
                const badge = badges[item.id];
                const countText = badgeText(badge);
                return <button type="button" data-feature-item={item.id} data-dt-tip={`${FEATURE_LABELS[item.id] || item.label}${FEATURE_DETAILS[item.id]?.hint ? ` · ${FEATURE_DETAILS[item.id].hint}` : ""}`} ref={isActive ? activeItemRef : undefined} className={`${isActive ? "active" : ""}${badge?.action ? " is-action" : ""}`} aria-current={isActive ? "page" : undefined} aria-haspopup={badge?.action ? "dialog" : undefined} key={item.id} onClick={() => onNavigate?.(item.id)}>
                  <span aria-hidden="true">{item.icon}</span>
                  <span>{FEATURE_LABELS[item.id] || item.label}{FEATURE_DETAILS[item.id]?.hint ? <small>{FEATURE_DETAILS[item.id].hint}</small> : null}</span>
                  {countText ? <span key={countText} className="feature-navigation-badge" aria-label={badge?.label || `未读 ${countText} 条`}>{countText}</span> : badge?.dot ? <span className="feature-navigation-badge is-dot" aria-label={badge?.label || "有新内容"}>•</span> : null}
                </button>;
              })}
            </div>
          </section>;
        })}
        {!visible.length && <p className="feature-navigation-empty">{isSearching ? "换个词试试，或清空搜索查看全部玩法。" : "暂时没有可用玩法。"}</p>}
      </div>
    </nav>
  </div>;
}

export default memo(FeatureNavigation);
