import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import {
  buildContinuationSnapshot,
  createContinuationForkGuard,
  createContinuationRoute
} from "../src/features/continuation-server.js";
import { routeContinuationCompaction } from "../src/features/compaction-routing.js";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-cont-"));
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 }); } catch {}
  });
}

function mockReqRes({ method = "GET", url = "/plugins/dsh-acp-client/continuation", body } = {}) {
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

function sampleEvents() {
  return [
    { seq: 0, type: "turn/start", data: {} },
    { seq: 1, type: "user/message", surfaceOp: "append", data: { source: { kind: "user" }, content: [{ type: "text", text: "Help with Bearer tok_secret123" }] } },
    { seq: 2, type: "assistant/message", surfaceOp: "append", data: { message: { content: [{ type: "text", text: "Sure, analyzing now." }] } } },
    { seq: 3, type: "turn/end", data: { reason: { kind: "stop" } } }
  ];
}

test("buildContinuationSnapshot redacts secrets, enforces fork source, and truncates cleanly", () => {
  const cwd = process.cwd();
  const snap = buildContinuationSnapshot({
    header: { id: "s-fork-1", cwd, isSeeded: true, origin: "user", agentPreset: "agy" },
    inheritedEventCount: 4,
    events: sampleEvents()
  });
  assert.equal(snap.stats.messages, 2);
  assert.equal(snap.stats.truncated, false);
  assert.ok(snap.draft.includes("[已脱敏]"));
  assert.ok(!snap.draft.includes("tok_secret123"));

  assert.throws(
    () => buildContinuationSnapshot({ header: { id: "s1", cwd, isSeeded: false }, events: sampleEvents() }),
    (err) => err && err.code === "not-fork"
  );
});

test("continuation route supports DSH 0.4.0 data.fork + agents.createFromData, idempotency, and open recovery", async () => {
  await withTempDir(async (dir) => {
    const cwd = dir;
    const events = sampleEvents();
    const liveAgents = new Map();
    const attached = [];
    let forkCalls = 0;
    let createFromDataCalls = 0;

    const sourceHeader = { id: "s-fork-src", cwd, isSeeded: true, origin: "user", agentPreset: "agy" };
    const ctx = {
      sessionQuery: {
        async observeSession(id) {
          if (id === "s-fork-src") {
            return {
              header: sourceHeader,
              inheritedEventCount: 4,
              persistedEventCount: events.length,
              data: {
                async readEvents() { return events; },
                async fork(childId, opts) {
                  forkCalls += 1;
                  return { childId, opts, header: { id: childId, cwd: opts.meta.cwd, agentPreset: opts.meta.agentPreset, isSeeded: true } };
                }
              }
            };
          }
          const found = liveAgents.get(id);
          if (found) return { header: found.session.header, inheritedEventCount: found.session.inheritedEventCount };
          throw Object.assign(new Error("not found"), { code: "SESSION_QUERY_SESSION_NOT_FOUND" });
        }
      },
      agentPresets: {
        async remoteExportList() {
          return {
            presets: [
              { id: "standard", name: "Standard", isDefault: true, broken: false },
              { id: "agy", name: "Antigravity", isDefault: false, broken: false },
              { id: "codex", name: "Codex", isDefault: false, broken: false }
            ]
          };
        },
        async resolve() {},
        async mount() {}
      },
      modelController: {
        async catalog() {
          return {
            default: { provider: "deepseek", model: "deepseek-chat" },
            groups: [
              { id: "deepseek", name: "DeepSeek", models: [{ id: "deepseek-chat", name: "Chat" }] },
              { id: "agy", name: "Antigravity", models: [{ id: "gemini-3-pro", name: "Gemini 3 Pro" }] },
              { id: "codex", name: "Codex", models: [{ id: "gpt-5-codex", name: "GPT-5 Codex" }] }
            ]
          };
        }
      },
      llm: { async resolveCallConfig() {} },
      workspaceRegistry: {
        async resolveByPath(p) {
          return { id: "ws-1", async attachSession(sid) { attached.push({ p, sid }); } };
        }
      },
      agents: {
        get: (id) => liveAgents.get(id),
        async createFromData(childData, opts) {
          createFromDataCalls += 1;
          const appended = [];
          const agent = {
            id: childData.childId,
            session: {
              header: { ...childData.header, origin: "user" },
              inheritedEventCount: childData.opts.at + 1,
              append: (t, d) => appended.push({ t, d })
            },
            model: { select() {} }
          };
          await opts.setup({ on() { return () => {}; } }, agent);
          liveAgents.set(agent.id, agent);
          return { agent };
        },
        async create() {
          throw new Error("DSH 0.4.0 seeded fork must use createFromData, not create");
        }
      }
    };

    const handler = createContinuationRoute(ctx, { receiptDirectory: join(dir, "receipts") });

    // 1. GET preview
    const getCall = mockReqRes({ method: "GET", url: "/plugins/dsh-acp-client/continuation?sessionId=s-fork-src" });
    await handler(getCall.req, getCall.res, getCall.peer);
    const getOut = getCall.result();
    assert.equal(getOut.status, 200);
    assert.equal(getOut.json.eligible, true);
    assert.equal(getOut.json.choices.agyAvailable, true);
    assert.ok(getOut.json.choices.acpPresets.some((p) => p.id === "codex"));

    // 2. POST create standard fork continuation
    const body = {
      sourceSessionId: "s-fork-src",
      mode: "standard",
      agentPreset: "standard",
      provider: "deepseek",
      model: "deepseek-chat",
      requestKey: "req-key-12345678"
    };
    const post1 = mockReqRes({ method: "POST", body });
    await handler(post1.req, post1.res, post1.peer);
    const out1 = post1.result();
    assert.equal(out1.status, 200);
    assert.equal(out1.json.contextTransfer, "fork");
    assert.equal(forkCalls, 1);
    assert.equal(createFromDataCalls, 1);
    assert.equal(attached.length, 1);

    // 3. Idempotent replay with same requestKey
    const post2 = mockReqRes({ method: "POST", body });
    await handler(post2.req, post2.res, post2.peer);
    const out2 = post2.result();
    assert.equal(out2.status, 200);
    assert.equal(out2.json.sessionId, out1.json.sessionId);
    assert.equal(createFromDataCalls, 1);

    // 4. Conflict with same requestKey but changed model
    const postConflict = mockReqRes({ method: "POST", body: { ...body, model: "other-model" } });
    await handler(postConflict.req, postConflict.res, postConflict.peer);
    assert.equal(postConflict.result().status, 409);
    assert.equal(postConflict.result().json.error, "request-key-conflict");

    // 5. Open existing continuation recovery
    const openCall = mockReqRes({
      method: "POST",
      body: { action: "open", sourceSessionId: "s-fork-src", targetSessionId: out1.json.sessionId }
    });
    await handler(openCall.req, openCall.res, openCall.peer);
    assert.equal(openCall.result().status, 200);
    assert.equal(openCall.result().json.sessionId, out1.json.sessionId);
  });
});

test("createContinuationForkGuard blocks unbound fork and allows bound session", () => {
  const agents = new Map([
    ["s-unbound", { session: { header: { isSeeded: true, origin: "user" }, ownEvents: () => [] } }],
    ["s-bound", { session: { header: { isSeeded: true, origin: "user" }, ownEvents: () => [{ type: "assistant/message" }] } }],
    ["s-normal", { session: { header: { isSeeded: false, origin: "user" }, ownEvents: () => [] } }]
  ]);
  const guard = createContinuationForkGuard({
    getAgent: (id) => agents.get(id),
    sessionStore: { get: (id) => (id === "s-bound" ? { acpSessionId: "acp-1" } : undefined) }
  });
  assert.throws(() => guard({ dshSessionId: "s-unbound", agentId: "agy" }), /Fork/);
  assert.doesNotThrow(() => guard({ dshSessionId: "s-bound", agentId: "agy" }));
  assert.doesNotThrow(() => guard({ dshSessionId: "s-normal", agentId: "agy" }));
});

test("routeContinuationCompaction redirects implicit ACP compaction on standard continuation sessions", () => {
  const agent = {
    session: {
      header: { isSeeded: true, agentPreset: "standard" },
      requestHeader: () => ({ config: { provider: "codex", model: "gpt-5-codex" } })
    },
    model: { current: () => ({ provider: "deepseek", model: "deepseek-chat" }) },
    ctx: { compaction: { config: { summarizationProvider: "", summarizationModel: "", modelPolicies: [] } } }
  };
  const ctx = {
    agents: { get: (id) => (id === "session-acp-cont-abc" ? agent : undefined) }
  };
  const opts = { purpose: "compaction", provider: "codex", model: "gpt-5-codex", sessionId: "session-acp-cont-abc" };
  assert.equal(routeContinuationCompaction(ctx, opts), true);
  assert.equal(opts.provider, "deepseek");
  assert.equal(opts.model, "deepseek-chat");
});
