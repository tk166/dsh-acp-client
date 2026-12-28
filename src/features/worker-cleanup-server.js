/**
 * Idle ACP worker cleanup route (`/plugins/dsh-acp-client/workers/cleanup`).
 *
 * Uses 0.5.2's cross-platform `AcpSessionRuntime.dispose()` (Windows + POSIX)
 * instead of sa01's POSIX-only `managed` process group assumptions.
 */

import { isAcpPreset, isAcpProvider, presetOf } from "../dsh/preset.js";
import { checkTrust, json } from "../dsh/routes.js";
import { serviceOf } from "../util.js";

export const WORKER_CLEANUP_PATH = "/plugins/dsh-acp-client/workers/cleanup";

const VALID_SESSION_ID = /^[A-Za-z0-9_-]{1,200}$/;
const VALID_SCOPES = new Set(["idle", "session"]);

export function isHostBusy(host) {
  if (!host || typeof host !== "object") return false;
  return Boolean(
    host.busy
    || (typeof host.isStarting === "function" && host.isStarting())
    || host._ensureInflight
    || host._sessionOpening
    || host._preparing
    || host.hasActiveSubagents?.()
    || (host.permissions && host.permissions.size > 0)
    || (host.elicitations && host.elicitations.size > 0)
    || (host.backgroundJobs && typeof host.backgroundJobs.hasActive === "function" && host.backgroundJobs.hasActive())
  );
}

export async function cleanupIdleWorkers(director, { sessionId = "", scope = "idle", agentId = "" } = {}) {
  const result = {
    cleaned: 0,
    skippedBusy: 0,
    currentCleaned: false,
    currentBusy: false,
    failed: 0
  };
  const hosts = director?.hosts;
  if (!hosts || typeof hosts.entries !== "function") return result;

  for (const [key, host] of [...hosts.entries()]) {
    if (!host) {
      hosts.delete(key);
      continue;
    }
    if (agentId && host.agentId && host.agentId !== agentId) continue;
    const isCurrent = Boolean(sessionId && host.dshSessionId === sessionId);
    if (scope === "session" && !isCurrent) continue;
    if (isHostBusy(host)) {
      result.skippedBusy += 1;
      if (isCurrent) result.currentBusy = true;
      continue;
    }
    const hadLiveProcess = host.child !== null && host.exited === false;
    try {
      await host.dispose();
      if (hosts.get(key) === host) hosts.delete(key);
      if (director?.hostFingerprints?.delete) director.hostFingerprints.delete(key);
      if (hadLiveProcess) {
        result.cleaned += 1;
        if (isCurrent) result.currentCleaned = true;
      }
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

async function readJsonBody(req, maxBytes = 4096) {
  if (!/^application\/json(?:;|$)/i.test(req.headers?.["content-type"] ?? "")) {
    throw new Error("Invalid content-type");
  }
  let body = "";
  let bytes = 0;
  for await (const chunk of req) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > maxBytes) throw new Error("Body too large");
    body += chunk;
  }
  const parsed = JSON.parse(body);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid JSON");
  return parsed;
}

export function createWorkerCleanupRoute(ctx, { director, quotaService, config = {} } = {}) {
  return async (req, res, peer) => {
    if (!checkTrust(req, res, ctx, peer)) return;
    if (req.method !== "POST") {
      json(res, 405, { ok: false, error: "method" });
      return;
    }
    let sessionId;
    let scope;
    try {
      if (new URL(req.url, "http://localhost").search) throw new Error("Unexpected query");
      const input = await readJsonBody(req, 4096);
      const keys = Object.keys(input);
      if (keys.some((k) => k !== "sessionId" && k !== "scope")) throw new Error("Unexpected field");
      if (typeof input.sessionId !== "string" || !VALID_SESSION_ID.test(input.sessionId)) throw new Error("Invalid sessionId");
      sessionId = input.sessionId;
      scope = input.scope === undefined ? "idle" : input.scope;
      if (typeof scope !== "string" || !VALID_SCOPES.has(scope)) throw new Error("Invalid scope");
    } catch {
      json(res, 400, { ok: false, error: "invalid-request" });
      return;
    }

    const agents = serviceOf(ctx, "agents");
    const agent = agents?.get?.(sessionId);
    let activeAgentId = "";
    if (agent) {
      const preset = presetOf(agent, serviceOf(ctx, "agentPresets"));
      const modelProvider = (() => { try { return agent.model?.current?.()?.provider; } catch { return ""; } })();
      if (isAcpPreset(preset, config)) activeAgentId = preset;
      else if (isAcpProvider(modelProvider, config)) activeAgentId = modelProvider;
      else {
        json(res, 409, { ok: false, error: "not-acp" });
        return;
      }
    }

    const summary = await cleanupIdleWorkers(director, { sessionId, scope });
    let quota;
    if (quotaService && typeof quotaService.getQuota === "function") {
      try {
        quota = await quotaService.getQuota({
          ...(activeAgentId ? { agentId: activeAgentId } : {}),
          force: true,
          bypassThrottle: true
        });
      } catch {}
    }

    json(res, 200, {
      ok: true,
      sessionId,
      scope,
      ...summary,
      ...(quota !== undefined ? { quota } : {})
    });
  };
}

export function bindWorkerCleanupServer(ctx, options = {}) {
  return ctx.inject(["webServer", "agents"], (child) => child.effect(() => child.webServer.register({
    kind: "exact",
    path: WORKER_CLEANUP_PATH,
    auth: "required",
    handler: createWorkerCleanupRoute(child, options)
  }), "dsh-acp-client: idle worker cleanup"));
}
