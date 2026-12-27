import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { AcpDirector } from "../src/dsh/director.js";
import { createSubagentConfigManager } from "../src/features/subagent-yaml-config.js";
import { createSubagentPolicyRouter } from "../src/features/subagent-policy-router.js";
import { createDshSubagentMcpServer } from "../src/features/dsh-subagent-mcp.js";
import { createSubagentsRoute } from "../src/features/subagents-server.js";
import { bindSteerCallbackRelay } from "../src/features/steer-relay.js";
import { cleanupIdleWorkers, createWorkerCleanupRoute } from "../src/features/worker-cleanup-server.js";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-p4-"));
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 }); } catch {}
  });
}

function mockReqRes({ method = "GET", url = "/", body } = {}) {
  const payload = body !== undefined ? JSON.stringify(body) : "";
  const req = Readable.from(payload ? [Buffer.from(payload, "utf8")] : []);
  req.method = method;
  req.url = url;
  req.headers = {
    host: "127.0.0.1:3080",
    "sec-fetch-site": "same-origin",
    ...(body !== undefined ? { "content-type": "application/json" } : {})
  };
  req.socket = { remoteAddress: "127.0.0.1", encrypted: false };
  let statusCode = 0;
  let rawBody = "";
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(code) { statusCode = code; this.headersSent = true; },
    end(chunk = "") { rawBody += String(chunk); this.writableEnded = true; }
  };
  const peer = { id: "peer-1", signal: { aborted: false } };
  return { req, res, peer, result: () => ({ status: statusCode, json: JSON.parse(rawBody) }) };
}

test("dsh-subagent-mcp serves authenticated HTTP JSON-RPC for subagent dispatch and schedule tools", async () => {
  await withTempDir(async (dir) => {
    const userYaml = join(dir, "subagents.yaml");
    writeFileSync(userYaml, `
version: 1
agents:
  ds-helper:
    kind: dsh
    description: Fast helper
    preset: standard
    provider: deepseek
    model: deepseek-chat
    permission: read-only
routing:
  low: [ds-helper]
  medium: [agy-deep, ds-helper]
  high: [agy-deep]
`, "utf8");

    const startedActivations = [];
    const createdTasks = [];
    const parentAgent = {
      id: "s-parent",
      session: { id: "s-parent", header: { cwd: dir, agentPreset: "agy" } }
    };
    const ctx = {
      on: () => () => {},
      agents: { get: (id) => (id === "s-parent" ? parentAgent : undefined) },
      subagents: {
        async startActivation(spec) {
          startedActivations.push(spec);
          return { childId: "child-dsh-1", name: spec.name || "agent-1" };
        },
        async listDescendants(rootId) {
          return rootId === "s-parent"
            ? [
                { kind: "child", id: "child-dsh-1", name: "agent-1", label: "ds-helper", activity: "inactive", mode: "continuable", depth: 1 },
                { kind: "child", id: "child-acp-1", name: "codex-1", label: "codex-exp", activity: "running", mode: "continuable", depth: 1 },
                { kind: "diagnostic", id: "bad-1", reason: "unavailable" }
              ]
            : [];
        },
        async sendMessage(_parent, targetId, content) {
          return `msg-${targetId}-${content[0].text.length}`;
        },
        interrupt() {}
      },
      schedule: {
        async list() { return { items: createdTasks, total: createdTasks.length, shown: createdTasks.length }; },
        async create(req) {
          const t = { id: `sched-${createdTasks.length + 1}`, kind: req.timing.kind, title: req.title, prompt: req.prompt, scheduledAt: "2026-12-28T00:00:00Z", target: req.target, status: "active", updatedAt: "2026-12-28T00:00:00Z" };
          createdTasks.push(t);
          return t;
        }
      }
    };

    const configManager = createSubagentConfigManager({ userConfigPath: userYaml });
    const router = createSubagentPolicyRouter({ configManager });
    const mcp = createDshSubagentMcpServer({ ctx, router, configManager });
    try {
      const issued = await mcp.issueSessionDescriptor("s-parent", dir);
      const authHeader = issued.descriptor.headers[0].value;

      // Unauthorized rejected
      const unauth = await fetch(issued.descriptor.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
      });
      assert.equal(unauth.status, 401);

      // tools/list returns all 8 tools (4 subagent + 4 schedule)
      const listRes = await fetch(issued.descriptor.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: authHeader },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
      });
      const listJson = await listRes.json();
      assert.equal(listJson.result.tools.length, 8);

      // dispatch_subagent (low -> ds-helper DSH subagent)
      const dispRes = await fetch(issued.descriptor.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: authHeader },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "dispatch_subagent", arguments: { task: "Scan docs", description: "Scan docs", complexity: "low" } }
        })
      });
      const dispPayload = JSON.parse((await dispRes.json()).result.content[0].text);
      assert.equal(dispPayload.ok, true);
      assert.equal(dispPayload.mode, "dsh");
      assert.equal(dispPayload.childId, "child-dsh-1");
      assert.equal(startedActivations.length, 1);

      // dsh_schedule_create
      const schedRes = await fetch(issued.descriptor.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: authHeader },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "dsh_schedule_create",
            arguments: { title: "Check build", prompt: "Run check", timing: { kind: "after", after_seconds: 120 } }
          }
        })
      });
      const schedPayload = JSON.parse((await schedRes.json()).result.content[0].text);
      assert.equal(schedPayload.ok, true);
      assert.equal(schedPayload.task.title, "Check build");

      // Also verify kind: acp dispatches native Codex ACP via subagents.startActivation
      writeFileSync(userYaml, `version: 1
agents:
  codex-acp-worker:
    kind: acp
    agent: codex
    model: gpt-5.4
    reasoningEffort: high
    permission: workspace-write
    description: Native Codex ACP subagent
routing:
  high: [codex-acp-worker]
`, "utf8");
      await configManager.resolveForWorkspace(dir, { reload: true, syncNative: false });
      const acpDispatchRes = await fetch(issued.descriptor.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: authHeader },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "dispatch_subagent",
            arguments: { task: "Review diff", description: "Codex review", name: "codex-diff-reviewer", complexity: "high", needsWrite: true }
          }
        })
      });
      const acpDispatchPayload = JSON.parse((await acpDispatchRes.json()).result.content[0].text);
      assert.equal(acpDispatchPayload.ok, true);
      assert.equal(acpDispatchPayload.mode, "acp");
      assert.equal(acpDispatchPayload.agent, "codex");
      assert.equal(acpDispatchPayload.preset, "codex");
      assert.equal(acpDispatchPayload.provider, "codex");
      const lastActivation = startedActivations.at(-1);
      assert.equal(lastActivation.name, "codex-diff-reviewer");
      assert.equal(lastActivation.label, "codex-diff-reviewer · codex-acp-worker");
      assert.equal(lastActivation.agentPreset, "codex");
      assert.equal(lastActivation.agentOptions.provider, "codex");
      assert.equal(lastActivation.agentOptions.model, "gpt-5.4");
      assert.equal(lastActivation.agentOptions.reasoningEffort, "high");

      // Verify control_dsh_subagent({ action: "list" }) uses DSH 0.4.0 listDescendants and includes reusable idle children
      const childListRes = await fetch(issued.descriptor.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: authHeader },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "control_dsh_subagent", arguments: { action: "list" } }
        })
      });
      const childListPayload = JSON.parse((await childListRes.json()).result.content[0].text);
      assert.equal(childListPayload.ok, true);
      assert.equal(childListPayload.children.length, 2);
      assert.equal(childListPayload.children[0].name, "agent-1");
      assert.equal(childListPayload.children[0].status, "idle");
      assert.equal(childListPayload.children[0].continuable, true);
      assert.equal(childListPayload.children[1].name, "codex-1");
      assert.equal(childListPayload.children[1].status, "running");

      issued.release();
    } finally {
      await mcp.dispose();
    }
  });
});

test("subagents route bridges 0.5.2 SubagentRouter snapshot + cancel and merges DSH children", async () => {
  const director = new AcpDirector({});
  const cancelledAcp = [];
  const cancelledDsh = [];
  try {
    const key = "s1::agy";
    director.hosts.set(key, {
      agentId: "agy",
      dshSessionId: "s1",
      disposed: false,
      exited: false,
      generation: 2,
      connectionId: "conn-1",
      childSessions: new Map([["acp-child-1", { cancellable: true }]]),
      cancelBackground(target) {
        cancelledAcp.push(target);
        return true;
      },
      dispose() {}
    });
    const router = director.routerFor("s1", "agy");
    router.ensureForSession("acp-child-1", { label: "Researcher" });

    const agent = { id: "s1", session: { id: "s1", header: { agentPreset: "agy" } } };
    const ctx = {
      agents: { get: (id) => (id === "s1" ? agent : undefined) },
      subagents: {
        async listChildren() { return [{ id: "dsh-child-1", name: "ds-1", label: "DeepSeek helper", status: "running" }]; },
        interrupt(cid, auth) { cancelledDsh.push({ cid, auth }); }
      }
    };
    const handler = createSubagentsRoute(ctx, { director });

    const getCall = mockReqRes({ method: "GET", url: "/plugins/dsh-acp-client/subagents?sessionId=s1" });
    await handler(getCall.req, getCall.res, getCall.peer);
    const snap = getCall.result();
    assert.equal(snap.status, 200);
    assert.equal(snap.json.children.length, 2);
    assert.ok(snap.json.children.some((c) => c.kind === "acp" && c.acpSessionId === "acp-child-1" && c.cancellable));
    assert.ok(snap.json.children.some((c) => c.kind === "dsh" && c.id === "dsh-child-1"));

    // Cancel ACP child via 0.5.2 runtime
    const cancelAcp = mockReqRes({
      method: "POST",
      url: "/plugins/dsh-acp-client/subagents",
      body: { action: "cancel", sessionId: "s1", childId: "acp-child-1", connectionId: "conn-1", revision: snap.json.revision }
    });
    await handler(cancelAcp.req, cancelAcp.res, cancelAcp.peer);
    assert.equal(cancelAcp.result().status, 200);
    assert.deepEqual(cancelledAcp, [{ type: "subagent", id: "acp-child-1" }]);

    // Cancel DSH child via ctx.subagents.interrupt
    const cancelDsh = mockReqRes({
      method: "POST",
      url: "/plugins/dsh-acp-client/subagents",
      body: { action: "cancel", sessionId: "s1", childId: "dsh-child-1", kind: "dsh", connectionId: "dsh-subagents", revision: 0 }
    });
    await handler(cancelDsh.req, cancelDsh.res, cancelDsh.peer);
    assert.equal(cancelDsh.result().status, 200);
    assert.equal(cancelledDsh.length, 1);
    assert.equal(cancelledDsh[0].cid, "dsh-child-1");

    // Idle/historical session resolved via sessionController.resolveAgent instead of 404
    const idleAgent = { id: "s-idle", session: { id: "s-idle", header: { agentPreset: "agy" } } };
    const idleCtx = {
      agents: { get: () => undefined },
      sessionController: {
        async resolveAgent(sid) {
          return sid === "s-idle" ? { agent: idleAgent } : { error: "not-found" };
        }
      }
    };
    const idleHandler = createSubagentsRoute(idleCtx, { director });
    const idleCall = mockReqRes({ method: "GET", url: "/plugins/dsh-acp-client/subagents?sessionId=s-idle" });
    await idleHandler(idleCall.req, idleCall.res, idleCall.peer);
    assert.equal(idleCall.result().status, 200);
    assert.equal(idleCall.result().json.ok, true);
    assert.deepEqual(idleCall.result().json.children, []);
  } finally {
    director.dispose();
  }
});

test("steer-relay coalesces callbacks arriving mid-turn and delivers via followup on turn/end", async () => {
  const listeners = new Map();
  const followups = [];
  const agent = {
    id: "s-relay",
    session: { id: "s-relay", header: { agentPreset: "codex" } },
    followup(msg) { followups.push(msg); }
  };
  const ctx = {
    agents: { get: (id) => (id === "s-relay" ? agent : undefined) },
    on(event, fn) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    }
  };
  const turnRegistry = { get: (id) => (id === "s-relay" ? { active: true } : undefined) };
  const stop = bindSteerCallbackRelay(ctx, { turnRegistry });
  try {
    const emit = listeners.get("session/event");
    emit({ id: "s-relay" }, {
      type: "user/message",
      seq: 10,
      data: { id: "m1", content: [{ type: "text", text: "Subagent finished." }], source: { kind: "subagent-settled", senderSessionId: "child-1" } }
    });
    emit({ id: "s-relay" }, { type: "turn/end", seq: 11, data: { reason: { kind: "stop" } } });
    await new Promise((r) => setImmediate(r));
    assert.equal(followups.length, 1);
    assert.equal(followups[0].source.relayedByAcp, true);
    assert.match(followups[0].content[0].text, /Subagent finished/);
  } finally {
    stop();
  }
});

test("worker cleanup skips busy hosts, disposes idle hosts, and refreshes quota", async () => {
  const disposed = [];
  const director = {
    hosts: new Map([
      ["s1::agy", { dshSessionId: "s1", agentId: "agy", busy: false, child: {}, exited: false, dispose: async () => { disposed.push("s1"); } }],
      ["s2::codex", { dshSessionId: "s2", agentId: "codex", busy: true, child: {}, exited: false, dispose: async () => { disposed.push("s2"); } }]
    ]),
    hostFingerprints: new Map()
  };
  const summary = await cleanupIdleWorkers(director, { sessionId: "s1", scope: "idle" });
  assert.equal(summary.cleaned, 1);
  assert.equal(summary.skippedBusy, 1);
  assert.equal(summary.currentCleaned, true);
  assert.deepEqual(disposed, ["s1"]);

  // Also test route with forced quota refresh
  const quotaCalls = [];
  const ctx = {
    agents: { get: (id) => (id === "s1" ? { id: "s1", session: { header: { agentPreset: "agy" } } } : undefined) }
  };
  const handler = createWorkerCleanupRoute(ctx, {
    director,
    quotaService: { async getQuota(opts) { quotaCalls.push(opts); return { available: true }; } }
  });
  const call = mockReqRes({
    method: "POST",
    url: "/plugins/dsh-acp-client/workers/cleanup",
    body: { sessionId: "s1", scope: "session" }
  });
  await handler(call.req, call.res, call.peer);
  assert.equal(call.result().status, 200);
  assert.deepEqual(quotaCalls, [{ agentId: "agy", force: true, bypassThrottle: true }]);
});
