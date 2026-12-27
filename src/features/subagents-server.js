/**
 * Subagent observation & cancellation route (`/plugins/dsh-acp-client/subagents`).
 *
 * Bridges directly onto 0.5.2's single-source-of-truth `SubagentRouter` +
 * `subagent-mirror.js` + `AcpSessionRuntime` (replacing sa01's legacy brain
 * transcript watcher), while also surfacing DSH subagents spawned via MCP.
 */

import { agentByPreset, agentByProvider } from "../dsh/agents.js";
import { isAcpPreset, presetOf } from "../dsh/preset.js";
import { checkTrust, json } from "../dsh/routes.js";
import { serviceOf, trimmed } from "../util.js";

export const SUBAGENTS_PATH = "/plugins/dsh-acp-client/subagents";

const isValidSessionId = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(v);
const isValidChildId = (v) => typeof v === "string" && v.length > 0 && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v);

async function readJsonBody(req, maxBytes = 8192) {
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

function resolveAgentIdForSession(ctx, agent, config = {}) {
  const preset = presetOf(agent, serviceOf(ctx, "agentPresets"));
  const fromPreset = agentByPreset(preset, config);
  if (fromPreset) return fromPreset.id;
  try {
    const provider = agent.model?.current?.()?.provider;
    const fromProvider = agentByProvider(provider, config);
    if (fromProvider) return fromProvider.id;
  } catch {}
  return "";
}

export function createSubagentsRoute(ctx, { director, config = {}, getSessionController } = {}) {
  return async (req, res, peer) => {
    if (!checkTrust(req, res, ctx, peer)) return;
    if (!["GET", "POST"].includes(req.method)) {
      json(res, 405, { ok: false, error: "method" });
      return;
    }

    const mutation = req.method === "POST";
    let sessionId;
    let input;
    try {
      if (mutation) {
        if (new URL(req.url, "http://localhost").search) throw new Error("Unexpected query");
        input = await readJsonBody(req, 8192);
        const requiredKeys = ["action", "sessionId", "childId", "connectionId", "revision"];
        const allowedKeys = [...requiredKeys, "controlRevision", "kind"];
        if (
          requiredKeys.some((k) => !Object.hasOwn(input, k))
          || Object.keys(input).some((k) => !allowedKeys.includes(k))
          || input.action !== "cancel"
          || !isValidSessionId(input.sessionId)
          || !isValidChildId(input.childId)
          || typeof input.connectionId !== "string"
          || !input.connectionId
          || input.connectionId.length > 1024
          || !Number.isSafeInteger(input.revision)
          || input.revision < 0
          || (Object.hasOwn(input, "controlRevision") && (!Number.isSafeInteger(input.controlRevision) || input.controlRevision < 1))
        ) {
          throw new Error("Invalid cancellation");
        }
        sessionId = input.sessionId;
      } else {
        const q = new URL(req.url, "http://localhost").searchParams;
        if ([...q.keys()].some((k) => k !== "sessionId") || q.getAll("sessionId").length !== 1) {
          throw new Error("Invalid query");
        }
        sessionId = q.get("sessionId");
        if (!isValidSessionId(sessionId)) throw new Error("Invalid sessionId");
      }
    } catch {
      json(res, 400, { ok: false, error: "invalid-request" });
      return;
    }

    const agents = serviceOf(ctx, "agents");
    const controller = (typeof getSessionController === "function" ? getSessionController() : undefined)
      ?? serviceOf(ctx, "sessionController");
    let agent = agents?.get?.(sessionId);
    if (!agent && typeof controller?.resolveAgent === "function") {
      try {
        const resolved = await controller.resolveAgent(sessionId);
        if (resolved && !("error" in resolved)) agent = resolved.agent;
      } catch {}
    }
    if (!agent) {
      json(res, 404, { ok: false, error: "session-not-loaded" });
      return;
    }
    const agentId = resolveAgentIdForSession(ctx, agent, config);
    if (agentId === "" || !isAcpPreset(agentId, config)) {
      json(res, 409, { ok: false, error: "not-acp" });
      return;
    }

    const subagentsSvc = serviceOf(ctx, "subagents");

    try {
      if (mutation) {
        let cancelResult;
        if (input.kind === "dsh" || input.connectionId === "dsh-subagents") {
          if (!subagentsSvc || typeof subagentsSvc.interrupt !== "function") {
            throw Object.assign(new Error("subagent-cancel-unsupported"), { code: "subagent-cancel-unsupported" });
          }
          subagentsSvc.interrupt(input.childId, { kind: "user" });
          cancelResult = { cancelled: true, kind: "dsh", childId: input.childId };
        } else {
          cancelResult = await director.cancelSubagent(sessionId, input.childId, {
            connectionId: input.connectionId,
            revision: input.revision,
            ...(Object.hasOwn(input, "controlRevision") ? { controlRevision: input.controlRevision } : {}),
            agentId
          });
        }
        const latestAgent = agents?.get?.(sessionId) ?? agent;
        if (latestAgent !== agent || resolveAgentIdForSession(ctx, agent, config) !== agentId) {
          json(res, 409, { ok: false, error: "session-changed" });
          return;
        }
        json(res, 200, { ok: true, sessionId, ...cancelResult });
        return;
      }

      const snap = director.subagentSnapshot(sessionId, agentId);
      const acpChildren = Array.isArray(snap.children) ? snap.children : [];
      const seenDshIds = new Set(acpChildren.map((c) => trimmed(c.dshSessionId)).filter(Boolean));
      const dshChildren = [];
      if (typeof subagentsSvc?.listDescendants === "function" || typeof subagentsSvc?.listChildren === "function") {
        try {
          const rows = typeof subagentsSvc.listDescendants === "function"
            ? await subagentsSvc.listDescendants(sessionId)
            : await subagentsSvc.listChildren(agent);
          for (const row of Array.isArray(rows) ? rows : []) {
            if (!row || typeof row !== "object" || row.kind === "diagnostic") continue;
            const cid = trimmed(row.id);
            if (!cid || seenDshIds.has(cid)) continue;
            const running = row.activity === "running" || row.status === "running" || row.active === true;
            const name = trimmed(row.name) || trimmed(row.path) || cid;
            dshChildren.push({
              id: cid,
              dshSessionId: cid,
              kind: "dsh",
              name,
              label: trimmed(row.label) || trimmed(row.description) || name,
              status: running ? "running" : (trimmed(row.status) || "idle"),
              continuable: row.mode !== "one-shot",
              cancellable: running,
              connectionId: "dsh-subagents"
            });
          }
        } catch {}
      }

      const latestAgent = agents?.get?.(sessionId) ?? agent;
      if (latestAgent !== agent || resolveAgentIdForSession(ctx, agent, config) !== agentId) {
        json(res, 409, { ok: false, error: "session-changed" });
        return;
      }

      const children = [...acpChildren, ...dshChildren];
      json(res, 200, {
        ok: true,
        sessionId,
        agentId,
        available: snap.available,
        connectionId: snap.connectionId,
        revision: snap.revision,
        controlRevision: snap.controlRevision,
        children
      });
    } catch (error) {
      const code = ["subagent-stale", "subagent-unavailable", "subagent-cancel-unsupported"].includes(error?.code)
        ? error.code
        : "subagent-unavailable";
      json(res, 409, { ok: false, error: code });
    }
  };
}

export function bindSubagentsServer(ctx, options = {}) {
  let controller;
  let stopCtrl;
  try {
    stopCtrl = ctx.inject(["sessionController"], (sChild) => {
      controller = sChild.sessionController;
      sChild.effect?.(() => () => { controller = undefined; }, "dsh-acp-client: subagent controller");
    });
  } catch {}
  const stopRoute = ctx.inject(["webServer", "agents"], (child) => child.effect(() => child.webServer.register({
    kind: "exact",
    path: SUBAGENTS_PATH,
    auth: "required",
    handler: createSubagentsRoute(child, {
      ...options,
      getSessionController: () => controller ?? serviceOf(child, "sessionController")
    })
  }), "dsh-acp-client: subagent observation"));
  return () => {
    try { stopRoute?.(); } catch {}
    try { stopCtrl?.(); } catch {}
  };
}
