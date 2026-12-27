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

import { isAcpPreset, isAcpProvider, presetOf } from "../dsh/preset.js";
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
 * into sa01's normalized quota snapshot structure (works for AGY, Codex, Claude,
 * CodeBuddy, Grok, Kimi, GLM, MiniMax, and Qwen).
 */
export function normalizeProviderQuotaSnapshot(result, fetchedAtFallback = Date.now(), providerId = "agy") {
  const value = result && typeof result === "object" && Object.hasOwn(result, "value")
    ? result.value
    : result;
  const fetchedAt = Number.isFinite(result?.fetchedAt) && result.fetchedAt > 0
    ? result.fetchedAt
    : fetchedAtFallback;
  const refreshErr = typeof result?.refreshError === "string" && result.refreshError ? result.refreshError : null;

  if (!value || typeof value !== "object" || value.status === "error" || value.status === "signed-out" || value.status === "no-key") {
    const statusErr = value?.status === "signed-out"
      ? "当前账号未登录"
      : (value?.status === "no-key" ? "未配置 API Key" : null);
    const errMsg = (value && typeof value.message === "string" && value.message) || statusErr || refreshErr || null;
    return {
      provider: providerId,
      status: value?.status || "error",
      available: false,
      fetchedAt: null,
      stale: false,
      windows: { fiveHour: null, weekly: null },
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
  const primaryGroup = providerId === "agy"
    ? (groups.find((g) => /gemini/i.test(g.name))
      ?? groups.find((g) => g.buckets.some((b) => /gemini/i.test(b.id)))
      ?? groups[0])
    : groups[0];
  const fiveHour = primaryGroup?.buckets.find((b) => b.window === "5h" || b.id === "gemini-5h") ?? null;
  const weekly = primaryGroup?.buckets.find((b) => b.window === "weekly" || b.id === "gemini-weekly") ?? null;
  const otherBuckets = primaryGroup?.buckets.filter((b) => b !== fiveHour && b !== weekly) ?? [];
  const credits = value.credits && typeof value.credits === "object" && typeof value.credits.total === "number"
    ? value.credits
    : null;
  const usage = value.usage && typeof value.usage === "object" && typeof value.usage.monthTokens === "number"
    ? value.usage
    : null;

  const summaryParts = [];
  if (fiveHour) summaryParts.push(`5h ${fiveHour.remainingIntPct}%`);
  if (weekly) summaryParts.push(`周 ${weekly.remainingIntPct}%`);
  if (!summaryParts.length && otherBuckets.length > 0) {
    const first = otherBuckets[0];
    summaryParts.push(`${first.window || "额度"} ${first.remainingIntPct}%`);
  }
  if (!summaryParts.length && credits) summaryParts.push(`积分 ${Math.round(credits.total)}`);
  if (!summaryParts.length && usage) summaryParts.push(`本月 ${usage.monthTokens} tok`);

  const hasData = Boolean(fiveHour || weekly || otherBuckets.length > 0 || credits || usage || groups.length > 0);

  return {
    provider: providerId,
    status: "ok",
    available: hasData,
    fetchedAt,
    stale: Boolean(refreshErr) || value.partial === true,
    partial: value.partial === true,
    windows: { fiveHour, weekly, extra: otherBuckets },
    gemini: { fiveHour, weekly },
    ...(credits ? { credits } : {}),
    ...(usage ? { usage } : {}),
    groups,
    summaryText: summaryParts.join(" · "),
    description: typeof value.plan === "string" ? value.plan : "",
    error: refreshErr
  };
}

export function createCompatQuotaService({
  snapshotStore,
  credentialsOf,
  agentId: defaultAgentId = "agy",
  ttlMs = DEFAULT_TTL_MS,
  minManualRefreshMs = DEFAULT_MANUAL_MIN_MS,
  postTurnDebounceMs = DEFAULT_POST_TURN_DEBOUNCE_MS,
  now = () => Date.now()
} = {}) {
  let effectiveTtlMs = Math.max(MIN_TTL_MS, Number.isFinite(ttlMs) ? Math.floor(ttlMs) : DEFAULT_TTL_MS);
  let disposed = false;
  const byAgent = new Map();
  const listeners = new Set();

  function keyOf(targetAgentId) {
    const raw = typeof targetAgentId === "string" ? targetAgentId.trim() : "";
    return raw || defaultAgentId;
  }

  function stateFor(targetAgentId) {
    const key = keyOf(targetAgentId);
    let st = byAgent.get(key);
    if (!st) {
      st = { agentId: key, snapshot: null, inFlight: null, lastError: null, lastAttemptAt: 0, postTurnTimer: null };
      byAgent.set(key, st);
    }
    return st;
  }

  function setTtlSeconds(seconds) {
    if (typeof seconds === "number" && Number.isFinite(seconds)) {
      effectiveTtlMs = Math.max(MIN_TTL_MS, Math.floor(seconds * 1000));
    }
  }

  function currentSnapshot(targetAgentId = defaultAgentId) {
    const st = stateFor(targetAgentId);
    if (!st.snapshot) {
      return {
        provider: st.agentId,
        available: false,
        fetchedAt: null,
        stale: false,
        windows: { fiveHour: null, weekly: null },
        gemini: { fiveHour: null, weekly: null },
        groups: [],
        summaryText: "",
        error: st.lastError
      };
    }
    const ageMs = Math.max(0, now() - (st.snapshot.fetchedAt || now()));
    return {
      ...st.snapshot,
      provider: st.agentId,
      ageMs,
      stale: Boolean(st.snapshot.stale || ageMs > effectiveTtlMs),
      error: st.lastError ?? st.snapshot.error ?? null
    };
  }

  function emitChange(targetAgentId) {
    const view = currentSnapshot(targetAgentId);
    for (const fn of listeners) {
      try { fn(view); } catch {}
    }
  }

  async function fetchFresh(targetAgentId = defaultAgentId, force = false) {
    const st = stateFor(targetAgentId);
    if (disposed) return currentSnapshot(st.agentId);
    if (st.inFlight) return st.inFlight;
    st.lastAttemptAt = now();
    st.inFlight = (async () => {
      try {
        const readFn = snapshotStore && typeof snapshotStore.snapshot === "function"
          ? snapshotStore.snapshot.bind(snapshotStore)
          : (snapshotStore && typeof snapshotStore.read === "function" ? snapshotStore.read.bind(snapshotStore) : null);
        if (!readFn) {
          throw new Error("Quota snapshot store is unavailable");
        }
        const credentials = typeof credentialsOf === "function" ? credentialsOf() : undefined;
        const raw = await readFn(st.agentId, credentials, force);
        const normalized = normalizeProviderQuotaSnapshot(raw, now(), st.agentId);
        if (normalized.available) {
          st.snapshot = normalized;
          st.lastError = normalized.error;
        } else {
          st.lastError = normalized.error || "Quota unavailable";
          if (st.snapshot) st.snapshot = { ...st.snapshot, stale: true };
        }
      } catch (err) {
        st.lastError = err instanceof Error ? err.message : String(err);
        if (st.snapshot) st.snapshot = { ...st.snapshot, stale: true };
      } finally {
        st.inFlight = null;
        emitChange(st.agentId);
      }
      return currentSnapshot(st.agentId);
    })();
    return st.inFlight;
  }

  async function getQuota({ agentId = defaultAgentId, force = false, bypassThrottle = false } = {}) {
    const st = stateFor(agentId);
    if (disposed) return currentSnapshot(st.agentId);
    if (st.inFlight) return st.inFlight;
    const t = now();
    if (st.snapshot && !force && !st.snapshot.partial && t - (st.snapshot.fetchedAt || 0) < effectiveTtlMs) {
      return currentSnapshot(st.agentId);
    }
    if (force && st.snapshot && !bypassThrottle && t - st.lastAttemptAt < minManualRefreshMs) {
      return currentSnapshot(st.agentId);
    }
    if (!force && !st.snapshot && st.lastAttemptAt > 0 && t - st.lastAttemptAt < minManualRefreshMs) {
      return currentSnapshot(st.agentId);
    }
    return fetchFresh(st.agentId, force);
  }

  function schedulePostTurnRefresh(targetAgentId = defaultAgentId) {
    if (disposed) return;
    const st = stateFor(targetAgentId);
    if (st.postTurnTimer) clearTimeout(st.postTurnTimer);
    st.postTurnTimer = setTimeout(() => {
      st.postTurnTimer = null;
      if (!disposed) void fetchFresh(st.agentId, false);
    }, postTurnDebounceMs);
    if (typeof st.postTurnTimer.unref === "function") st.postTurnTimer.unref();
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function dispose() {
    disposed = true;
    for (const st of byAgent.values()) {
      if (st.postTurnTimer) {
        clearTimeout(st.postTurnTimer);
        st.postTurnTimer = null;
      }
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
    let requestedAgent = "";
    try {
      const url = new URL(req.url, "http://localhost");
      const query = url.searchParams;
      for (const key of query.keys()) {
        if (key !== "sessionId" && key !== "refresh" && key !== "agent") throw new Error("unexpected query");
      }
      if (query.getAll("sessionId").length !== 1) throw new Error("missing sessionId");
      id = query.get("sessionId");
      if (!/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw new Error("invalid sessionId");
      const refresh = query.get("refresh");
      if (refresh !== null && !["0", "1", "true", "false"].includes(refresh)) throw new Error("invalid refresh");
      force = refresh === "1" || refresh === "true";
      const agentParam = query.get("agent");
      if (agentParam !== null) {
        if (!/^[a-z0-9_-]{1,64}$/i.test(agentParam)) throw new Error("invalid agent");
        requestedAgent = agentParam.trim().toLowerCase();
      }
    } catch {
      json(res, 400, { ok: false, error: "invalid-request" });
      return;
    }

    const agents = serviceOf(ctx, "agents");
    const agent = agents?.get?.(id);
    let targetAgentId = "";
    if (agent) {
      const preset = presetOf(agent, serviceOf(ctx, "agentPresets"));
      const modelProvider = (() => { try { return agent.model?.current?.()?.provider; } catch { return ""; } })();
      if (isAcpPreset(preset, config)) targetAgentId = preset;
      else if (isAcpProvider(modelProvider, config)) targetAgentId = modelProvider;
      else {
        json(res, 409, { ok: false, error: "not-acp" });
        return;
      }
    } else if (requestedAgent && isAcpPreset(requestedAgent, config)) {
      targetAgentId = requestedAgent;
    } else {
      targetAgentId = "agy";
    }

    const quota = await quotaService.getQuota({ agentId: targetAgentId, force });
    json(res, 200, { ok: true, sessionId: id, agentId: targetAgentId, quota });
  };
}
