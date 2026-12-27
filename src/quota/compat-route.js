/**
 * sa01-compatible `/plugins/dsh-acp-client/quota` service & HTTP route backed
 * directly by 0.5.2's 9-provider quota SnapshotStore (no duplicate AGY poller).
 *
 * Adds sa01 semantics on top of 0.5.2's quota store:
 * - Configurable TTL cache (synced with YAML `quota.agyCacheSeconds`)
 * - Manual refresh throttle (10s default, bypassable by worker cleanup)
 * - Debounced post-turn refresh (`schedulePostTurnRefresh`)
 * - Normalized `{ available, fetchedAt, ageMs, stale, gemini: { fiveHour, weekly }, groups, summaryText, error }`
 *   view consumed by `subagent-policy-router` and the controls panel UI.
 */

import { isAcpPreset, presetOf } from "../dsh/preset.js";
import { checkTrust, json } from "../dsh/routes.js";
import { serviceOf } from "../util.js";

export const QUOTA_COMPAT_PATH = "/plugins/dsh-acp-client/quota";

const MIN_TTL_MS = 30_000;
const DEFAULT_TTL_MS = 90_000;
const DEFAULT_MANUAL_MIN_MS = 10_000;
const DEFAULT_POST_TURN_DEBOUNCE_MS = 3_000;

function normalizeWindowBucket(win, idx) {
  if (!win || typeof win !== "object") return null;
  const pct = typeof win.remainingPercent === "number" && Number.isFinite(win.remainingPercent)
    ? Math.max(0, Math.min(100, win.remainingPercent))
    : undefined;
  if (pct === undefined) return null;
  const kind = win.kind === "5h" ? "5h" : (win.kind === "week" || win.kind === "weekly" ? "weekly" : String(win.kind || ""));
  const groupName = typeof win.group === "string" && win.group.trim() ? win.group.trim() : "General";
  const groupKey = groupName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `group-${idx}`;
  const resetAt = typeof win.resetsAtMs === "number" && Number.isFinite(win.resetsAtMs)
    ? new Date(win.resetsAtMs).toISOString()
    : (typeof win.resetAt === "string" && win.resetAt.trim() ? win.resetAt.trim() : null);
  return {
    groupName,
    bucket: {
      id: `${groupKey}-${kind || idx}`,
      name: `${groupName} ${kind || ""}`.trim(),
      window: kind,
      remainingFraction: pct / 100,
      remainingPct: Math.round(pct * 10) / 10,
      remainingIntPct: Math.round(pct),
      resetAt,
      description: ""
    }
  };
}

/**
 * Convert a 0.5.2 SnapshotStore result (`{ value, fetchedAt, refreshError }`)
 * into sa01's normalized quota snapshot structure.
 */
export function normalizeProviderQuotaSnapshot(result, fetchedAtFallback = Date.now()) {
  const value = result && typeof result === "object" && Object.hasOwn(result, "value")
    ? result.value
    : result;
  const fetchedAt = Number.isFinite(result?.fetchedAt) && result.fetchedAt > 0
    ? result.fetchedAt
    : fetchedAtFallback;
  const refreshErr = typeof result?.refreshError === "string" && result.refreshError ? result.refreshError : null;

  if (!value || typeof value !== "object" || value.status === "error") {
    const errMsg = (value && typeof value.message === "string" && value.message) || refreshErr || null;
    return {
      available: false,
      fetchedAt: null,
      stale: false,
      gemini: { fiveHour: null, weekly: null },
      groups: [],
      summaryText: "",
      description: "",
      error: errMsg
    };
  }

  const rawWindows = Array.isArray(value.windows) ? value.windows : [];
  const byGroup = new Map();
  rawWindows.forEach((win, idx) => {
    const item = normalizeWindowBucket(win, idx);
    if (!item) return;
    let g = byGroup.get(item.groupName);
    if (!g) {
      g = { name: item.groupName, description: "", buckets: [] };
      byGroup.set(item.groupName, g);
    }
    g.buckets.push(item.bucket);
  });

  const groups = [...byGroup.values()];
  const geminiGroup = groups.find((g) => /gemini/i.test(g.name))
    ?? groups.find((g) => g.buckets.some((b) => /gemini/i.test(b.id)))
    ?? groups[0];
  const fiveHour = geminiGroup?.buckets.find((b) => b.window === "5h" || b.id === "gemini-5h") ?? null;
  const weekly = geminiGroup?.buckets.find((b) => b.window === "weekly" || b.id === "gemini-weekly") ?? null;
  const summaryParts = [];
  if (fiveHour) summaryParts.push(`5h ${fiveHour.remainingIntPct}%`);
  if (weekly) summaryParts.push(`周 ${weekly.remainingIntPct}%`);

  return {
    available: Boolean(fiveHour || weekly || groups.length > 0),
    fetchedAt,
    stale: Boolean(refreshErr) || value.partial === true,
    partial: value.partial === true,
    gemini: { fiveHour, weekly },
    groups,
    summaryText: summaryParts.join(" · "),
    description: typeof value.plan === "string" ? value.plan : "",
    error: refreshErr
  };
}

export function createCompatQuotaService({
  snapshotStore,
  credentialsOf,
  agentId = "agy",
  ttlMs = DEFAULT_TTL_MS,
  minManualRefreshMs = DEFAULT_MANUAL_MIN_MS,
  postTurnDebounceMs = DEFAULT_POST_TURN_DEBOUNCE_MS,
  now = () => Date.now()
} = {}) {
  let effectiveTtlMs = Math.max(MIN_TTL_MS, Number.isFinite(ttlMs) ? Math.floor(ttlMs) : DEFAULT_TTL_MS);
  let snapshot = null;
  let inFlight = null;
  let lastError = null;
  let lastAttemptAt = 0;
  let postTurnTimer = null;
  let disposed = false;
  const listeners = new Set();

  function setTtlSeconds(seconds) {
    if (typeof seconds === "number" && Number.isFinite(seconds)) {
      effectiveTtlMs = Math.max(MIN_TTL_MS, Math.floor(seconds * 1000));
    }
  }

  function currentSnapshot() {
    if (!snapshot) {
      return {
        available: false,
        fetchedAt: null,
        stale: false,
        gemini: { fiveHour: null, weekly: null },
        groups: [],
        summaryText: "",
        error: lastError
      };
    }
    const ageMs = Math.max(0, now() - (snapshot.fetchedAt || now()));
    return {
      ...snapshot,
      ageMs,
      stale: Boolean(snapshot.stale || ageMs > effectiveTtlMs),
      error: lastError ?? snapshot.error ?? null
    };
  }

  function emitChange() {
    const view = currentSnapshot();
    for (const fn of listeners) {
      try { fn(view); } catch {}
    }
  }

  async function fetchFresh(force = false) {
    if (disposed) return currentSnapshot();
    if (inFlight) return inFlight;
    lastAttemptAt = now();
    inFlight = (async () => {
      try {
        const readFn = snapshotStore && typeof snapshotStore.snapshot === "function"
          ? snapshotStore.snapshot.bind(snapshotStore)
          : (snapshotStore && typeof snapshotStore.read === "function" ? snapshotStore.read.bind(snapshotStore) : null);
        if (!readFn) {
          throw new Error("Quota snapshot store is unavailable");
        }
        const credentials = typeof credentialsOf === "function" ? credentialsOf() : undefined;
        const raw = await readFn(agentId, credentials, force);
        const normalized = normalizeProviderQuotaSnapshot(raw, now());
        if (normalized.available) {
          snapshot = normalized;
          lastError = normalized.error;
        } else {
          lastError = normalized.error || "Quota unavailable";
          if (snapshot) snapshot = { ...snapshot, stale: true };
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (snapshot) snapshot = { ...snapshot, stale: true };
      } finally {
        inFlight = null;
        emitChange();
      }
      return currentSnapshot();
    })();
    return inFlight;
  }

  async function getQuota({ force = false, bypassThrottle = false } = {}) {
    if (disposed) return currentSnapshot();
    if (inFlight) return inFlight;
    const t = now();
    if (snapshot && !force && !snapshot.partial && t - (snapshot.fetchedAt || 0) < effectiveTtlMs) {
      return currentSnapshot();
    }
    if (force && snapshot && !bypassThrottle && t - lastAttemptAt < minManualRefreshMs) {
      return currentSnapshot();
    }
    if (!force && !snapshot && lastAttemptAt > 0 && t - lastAttemptAt < minManualRefreshMs) {
      return currentSnapshot();
    }
    return fetchFresh(force);
  }

  function schedulePostTurnRefresh() {
    if (disposed) return;
    if (postTurnTimer) clearTimeout(postTurnTimer);
    postTurnTimer = setTimeout(() => {
      postTurnTimer = null;
      if (!disposed) void fetchFresh(false);
    }, postTurnDebounceMs);
    if (typeof postTurnTimer.unref === "function") postTurnTimer.unref();
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function dispose() {
    disposed = true;
    if (postTurnTimer) {
      clearTimeout(postTurnTimer);
      postTurnTimer = null;
    }
    listeners.clear();
  }

  return { getQuota, currentSnapshot, schedulePostTurnRefresh, setTtlSeconds, onChange, dispose };
}

export function createCompatQuotaRoute(ctx, quotaService, options = {}) {
  const config = options.config || {};
  return async (req, res, peer) => {
    if (!checkTrust(req, res, ctx, peer)) return;
    if (req.method !== "GET") {
      json(res, 405, { ok: false, error: "method" });
      return;
    }
    let id;
    let force = false;
    try {
      const url = new URL(req.url, "http://localhost");
      const query = url.searchParams;
      for (const key of query.keys()) {
        if (key !== "sessionId" && key !== "refresh") throw new Error("unexpected query");
      }
      if (query.getAll("sessionId").length !== 1) throw new Error("missing sessionId");
      id = query.get("sessionId");
      if (!/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw new Error("invalid sessionId");
      const refresh = query.get("refresh");
      if (refresh !== null && !["0", "1", "true", "false"].includes(refresh)) throw new Error("invalid refresh");
      force = refresh === "1" || refresh === "true";
    } catch {
      json(res, 400, { ok: false, error: "invalid-request" });
      return;
    }

    const agents = serviceOf(ctx, "agents");
    const agent = agents?.get?.(id);
    if (agent) {
      const preset = presetOf(agent, serviceOf(ctx, "agentPresets"));
      const modelProvider = (() => { try { return agent.model?.current?.()?.provider; } catch { return ""; } })();
      const isAcp = isAcpPreset(preset, config) || isAcpPreset(modelProvider, config);
      if (!isAcp) {
        json(res, 409, { ok: false, error: "not-acp" });
        return;
      }
    }

    const quota = await quotaService.getQuota({ force });
    json(res, 200, { ok: true, sessionId: id, quota });
  };
}
