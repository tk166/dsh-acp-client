/**
 * Policy-driven subagent candidate router (complexity tier, write permission,
 * AGY 5h/weekly quota thresholds, cooldowns, and DSH catalog availability).
 *
 * Distinct from `src/state/subagent-router.js` (which tracks live ACP session
 * / toolCall lineage for child session mirroring).
 */

import { isAcpProvider } from "../dsh/preset.js";

const QUOTA_OR_RATE_RE = /\b(?:rate[\s_-]?limit|too[\s_-]+many[\s_-]+requests|429|insufficient[\s_-]+(?:quota|balance|credits?)|(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)|exceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota)\b/i;
const TRANSIENT_TIMEOUT_RE = /\b(?:request[\s_-]+timed[\s_-]+out|timed[\s_-]+out|timeout|etimedout|econnreset|socket[\s_-]+hang[\s_-]+up|upstream[\s_-]+(?:timeout|error)|bad[\s_-]+gateway|service[\s_-]+unavailable|gateway[\s_-]+timeout|http[\s_-]+50[234]|stream[\s_-]+stalled)\b/i;

export function isQuotaOrRateLimitError(input) {
  if (!input) return false;
  if (typeof input === "string") return QUOTA_OR_RATE_RE.test(input);
  if (typeof input === "object") {
    const code = typeof input.code === "string" ? input.code : "";
    if (/^(?:RATE_LIMIT|QUOTA_EXHAUSTED|INSUFFICIENT_QUOTA)$/i.test(code)) return true;
    const text = [input.message, input.diagnostic, input.error?.message, input.error?.code]
      .filter((v) => typeof v === "string" && v.trim())
      .join(" ");
    return QUOTA_OR_RATE_RE.test(text);
  }
  return false;
}

export function isTransientTimeoutOrUpstreamError(input) {
  if (!input) return false;
  if (typeof input === "string") return TRANSIENT_TIMEOUT_RE.test(input);
  if (typeof input === "object") {
    const code = typeof input.code === "string" ? input.code : "";
    if (/^(?:TIMEOUT|ETIMEDOUT|ECONNRESET|UPSTREAM_TIMEOUT|GATEWAY_TIMEOUT|SERVICE_UNAVAILABLE|BAD_GATEWAY)$/i.test(code)) {
      return true;
    }
    const text = [input.message, input.diagnostic, input.error?.message, input.error?.code]
      .filter((v) => typeof v === "string" && v.trim())
      .join(" ");
    return TRANSIENT_TIMEOUT_RE.test(text);
  }
  return false;
}

function modelAvailableInCatalog(catalog, provider, model, pluginConfig = {}) {
  if (!catalog || !Array.isArray(catalog.groups)) return true;
  const group = catalog.groups.find((g) => g && g.id === provider && !isAcpProvider(g.id, pluginConfig));
  if (!group || !Array.isArray(group.models)) return false;
  return group.models.some((m) => m && m.id === model);
}

function extractProviderWindowPcts(snapshot, agentId) {
  const value = snapshot && typeof snapshot === "object"
    ? (snapshot.value && typeof snapshot.value === "object" ? snapshot.value : snapshot)
    : null;
  if (!value || value.status !== "ok" || !Array.isArray(value.windows)) return null;
  const scoped = agentId === "agy"
    ? value.windows.filter((w) => w && (w.group === "Gemini" || !w.group))
    : value.windows.filter(Boolean);
  const five = scoped.find((w) => w.kind === "5h");
  const week = scoped.find((w) => w.kind === "week");
  return {
    fiveHourPct: typeof five?.remainingPercent === "number" ? five.remainingPercent : undefined,
    weeklyPct: typeof week?.remainingPercent === "number" ? week.remainingPercent : undefined
  };
}

export function createSubagentPolicyRouter({
  configManager,
  quotaService,
  providerQuota,
  modelCatalog,
  acpCatalogs,
  pluginConfig = {},
  now = () => Date.now()
} = {}) {
  const cooldowns = new Map();

  function pruneCooldowns() {
    const t = now();
    for (const [key, entry] of cooldowns.entries()) {
      if (entry.until <= t) cooldowns.delete(key);
    }
  }

  function markCooldown(key, reason = "quota-or-rate-limit", cooldownSeconds = 300) {
    if (typeof key !== "string" || !key) return;
    const ms = Math.max(10_000, Math.floor(cooldownSeconds * 1000));
    const failedAt = now();
    cooldowns.set(key, { key, reason: String(reason), failedAt, until: failedAt + ms });
  }

  function activeCooldown(key) {
    pruneCooldowns();
    const entry = cooldowns.get(key);
    if (!entry) return null;
    return { ...entry, remainingMs: Math.max(0, entry.until - now()) };
  }

  function snapshot() {
    pruneCooldowns();
    const t = now();
    return {
      cooldowns: [...cooldowns.values()].map((entry) => ({
        key: entry.key,
        reason: entry.reason,
        until: entry.until,
        remainingMs: Math.max(0, entry.until - t)
      }))
    };
  }

  async function selectCandidate({
    complexity = "medium",
    needsWrite = false,
    preferredAgent,
    failedCandidates = [],
    excludeKeys = [],
    cwd,
    dshOnly = false
  } = {}) {
    const state = await configManager.resolveForWorkspace(cwd, { reload: false, syncNative: false });
    const cfg = state.config;
    const requestedLevel = typeof complexity === "string" ? complexity.trim() : "";
    const level = requestedLevel && Object.hasOwn(cfg.routing, requestedLevel) ? requestedLevel : "medium";

    if (Array.isArray(failedCandidates)) {
      for (const failed of failedCandidates) {
        if (typeof failed === "string" && failed.trim()) {
          markCooldown(failed.trim(), "reported-failure", cfg.quota.cooldownSeconds);
        }
      }
    }

    const quotaSnapshot = quotaService ? await quotaService.getQuota({ force: false }) : null;
    const acpQuotaCache = new Map();
    const resolveAcpQuota = async (agentId) => {
      if (acpQuotaCache.has(agentId)) return acpQuotaCache.get(agentId);
      let pcts = null;
      if (agentId === "agy" && quotaSnapshot?.available) {
        pcts = {
          fiveHourPct: quotaSnapshot.gemini?.fiveHour?.remainingPct,
          weeklyPct: quotaSnapshot.gemini?.weekly?.remainingPct
        };
      } else if (typeof providerQuota === "function") {
        try {
          const snap = await providerQuota(agentId);
          pcts = extractProviderWindowPcts(snap, agentId);
        } catch {
          pcts = null;
        }
      }
      acpQuotaCache.set(agentId, pcts);
      return pcts;
    };

    let catalog = null;
    if (typeof modelCatalog === "function") {
      try { catalog = await modelCatalog(); } catch { catalog = null; }
    }

    const ordered = [];
    if (typeof preferredAgent === "string" && preferredAgent.trim() && Object.hasOwn(cfg.agents, preferredAgent.trim())) {
      ordered.push(preferredAgent.trim());
    }
    if (!ordered.length || cfg.fallback.autoFallbackOnPreflight) {
      for (const key of cfg.routing[level] ?? []) {
        if (!ordered.includes(key)) ordered.push(key);
      }
    }

    // Preload per-provider quota snapshots for any `kind: acp` candidates with thresholds.
    for (const key of ordered) {
      const candidate = cfg.agents[key];
      if (candidate?.kind === "acp" && (candidate.min5hPct > 0 || candidate.minWeeklyPct > 0)) {
        await resolveAcpQuota(candidate.agent);
      }
    }

    const excluded = new Set(Array.isArray(excludeKeys) ? excludeKeys : []);
    const decisionTrace = [];

    function evaluate(relaxQuota = false) {
      const eligible = [];
      for (const key of ordered) {
        const agent = cfg.agents[key];
        if (!agent) {
          decisionTrace.push({ key, ok: false, reason: "unknown-agent" });
          continue;
        }
        if (excluded.has(key)) {
          decisionTrace.push({ key, ok: false, reason: "excluded" });
          continue;
        }
        if (!agent.enabled) {
          decisionTrace.push({ key, ok: false, reason: "disabled" });
          continue;
        }
        if (dshOnly && agent.kind === "agy-native") {
          decisionTrace.push({ key, ok: false, reason: "dsh-only-fallback" });
          continue;
        }
        if (needsWrite && !agent.canWrite) {
          decisionTrace.push({ key, ok: false, reason: "read-only-agent" });
          continue;
        }
        const cd = activeCooldown(key);
        if (cd) {
          decisionTrace.push({ key, ok: false, reason: `cooldown (${Math.ceil(cd.remainingMs / 1000)}s: ${cd.reason})` });
          continue;
        }
        if (agent.kind === "agy-native") {
          const five = quotaSnapshot?.gemini?.fiveHour?.remainingPct;
          const week = quotaSnapshot?.gemini?.weekly?.remainingPct;
          const min5 = relaxQuota ? 0.1 : agent.min5hPct;
          const minW = relaxQuota ? 0.1 : agent.minWeeklyPct;
          if (typeof five === "number" && five < min5) {
            decisionTrace.push({ key, ok: false, reason: `agy-5h-low (${five.toFixed(1)}% < ${min5}%)` });
            continue;
          }
          if (typeof week === "number" && week < minW) {
            decisionTrace.push({ key, ok: false, reason: `agy-weekly-low (${week.toFixed(1)}% < ${minW}%)` });
            continue;
          }
          eligible.push({
            agent,
            quotaUnknown: !(typeof five === "number" || typeof week === "number"),
            relaxed: relaxQuota
          });
        } else if (agent.kind === "acp") {
          const pcts = acpQuotaCache.get(agent.agent);
          const five = pcts?.fiveHourPct;
          const week = pcts?.weeklyPct;
          const min5 = relaxQuota ? 0.1 : agent.min5hPct;
          const minW = relaxQuota ? 0.1 : agent.minWeeklyPct;
          if (typeof five === "number" && min5 > 0 && five < min5) {
            decisionTrace.push({ key, ok: false, reason: `${agent.agent}-5h-low (${five.toFixed(1)}% < ${min5}%)` });
            continue;
          }
          if (typeof week === "number" && minW > 0 && week < minW) {
            decisionTrace.push({ key, ok: false, reason: `${agent.agent}-weekly-low (${week.toFixed(1)}% < ${minW}%)` });
            continue;
          }
          if (agent.model && acpCatalogs && typeof acpCatalogs.get === "function") {
            const acpCat = acpCatalogs.get(agent.agent);
            const knownModels = typeof acpCat?.list === "function" ? acpCat.list() : [];
            if (Array.isArray(knownModels) && knownModels.length > 0 && !knownModels.some((m) => m && m.id === agent.model)) {
              decisionTrace.push({ key, ok: false, reason: `acp-model-unavailable (${agent.agent}/${agent.model})` });
              continue;
            }
          }
          eligible.push({
            agent,
            quotaUnknown: (agent.min5hPct > 0 || agent.minWeeklyPct > 0) && !(typeof five === "number" || typeof week === "number"),
            relaxed: relaxQuota
          });
        } else {
          if (isAcpProvider(agent.provider, pluginConfig)) {
            decisionTrace.push({ key, ok: false, reason: "acp-provider-forbidden" });
            continue;
          }
          if (catalog && !modelAvailableInCatalog(catalog, agent.provider, agent.model, pluginConfig)) {
            decisionTrace.push({ key, ok: false, reason: `model-unavailable (${agent.provider}/${agent.model})` });
            continue;
          }
          eligible.push({ agent, quotaUnknown: false, relaxed: relaxQuota });
        }
      }
      return eligible;
    }

    let eligible = evaluate(false);
    if (!eligible.length && cfg.defaults.relaxQuotaThresholdOnExhaustion) {
      eligible = evaluate(true);
    }
    if (!eligible.length) {
      return { ok: false, selected: null, remainingCandidates: [], decisionTrace, quotaSnapshot, config: cfg };
    }
    const [first, ...rest] = eligible;
    decisionTrace.push({ key: first.agent.key, ok: true, reason: first.relaxed ? "selected-relaxed-quota" : "selected" });
    return {
      ok: true,
      selected: first.agent,
      quotaUnknown: first.quotaUnknown,
      remainingCandidates: rest.map((item) => item.agent),
      decisionTrace,
      quotaSnapshot,
      config: cfg
    };
  }

  return { selectCandidate, markCooldown, activeCooldown, snapshot, isQuotaOrRateLimitError };
}
