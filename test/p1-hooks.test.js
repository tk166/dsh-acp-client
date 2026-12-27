import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listAgents } from "../src/dsh/agents.js";
import { guardNativeCommands } from "../src/dsh/commands.js";
import { mapToolResult, summarizeNativeCall } from "../src/dsh/tool-mapper.js";
import { createSessionStore } from "../src/protocol/session-store.js";
import { AcpSessionRuntime } from "../src/protocol/runtime.js";
import { streamTurn } from "../src/dsh/adapter.js";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-p1-"));
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 }); } catch {}
  });
}

test("listAgents returns all 9 built-in agents by default and respects optional onlyAgents filter", () => {
  const all = listAgents({});
  const ids = all.map((a) => a.id);
  for (const expected of ["codebuddy", "claude", "codex", "grok", "agy", "kimi", "glm", "minimax", "qianwen"]) {
    assert.ok(ids.includes(expected), `expected built-in agent ${expected}`);
  }
  const agyOnly = listAgents({ onlyAgents: ["agy"] });
  assert.deepEqual(agyOnly.map((a) => a.id), ["agy"]);
  const multi = listAgents({ onlyAgents: ["agy", "codex"] });
  assert.deepEqual(multi.map((a) => a.id), ["codex", "agy"]);
});

test("sessionStore persists and preserves contextFingerprint across saves", () => {
  return withTempDir((dir) => {
    const store = createSessionStore({ path: join(dir, "sessions.json") });
    store.save("s1", "agy", { acpSessionId: "acp-1", cwd: dir });
    store.setContextFingerprint("s1", "agy", "fp-abc123");
    assert.equal(store.get("s1", "agy")?.contextFingerprint, "fp-abc123");

    // Re-saving same acpSessionId preserves fingerprint.
    store.save("s1", "agy", { acpSessionId: "acp-1", cwd: dir });
    assert.equal(store.get("s1", "agy")?.contextFingerprint, "fp-abc123");

    // Saving a new acpSessionId clears old fingerprint unless supplied.
    store.save("s1", "agy", { acpSessionId: "acp-2", cwd: dir });
    assert.equal(store.get("s1", "agy")?.contextFingerprint, undefined);
  });
});

test("AcpSessionRuntime prepareSession injects dynamic mcpServers, _meta, env and calls release on dispose", async () => {
  await withTempDir(async (dir) => {
    const script = join(dir, "fake-agent.mjs");
    writeFileSync(script, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { agentInfo: { name: "fake" }, agentCapabilities: {} } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "sess-1",
        _echo: {
          mcpServers: msg.params.mcpServers,
          meta: msg.params._meta,
          envMarker: process.env.DSH_PREPARE_MARKER || ""
        }
      }
    }) + "\\n");
  }
});
`, "utf8");

    let released = 0;
    const runtime = new AcpSessionRuntime(
      { command: process.execPath, args: [script], agentId: "agy" },
      {
        dshSessionId: "dsh-s1",
        agentId: "agy",
        prepareSession: async ({ dshSessionId, cwd }) => ({
          env: { DSH_PREPARE_MARKER: `${dshSessionId}@ok` },
          mcpServers: [{ name: "dsh-subagents", type: "http", url: "http://127.0.0.1:9999/mcp" }],
          sessionMeta: { antigravity: { systemPrompt: { append: `ctx:${cwd}` } } },
          release: () => { released += 1; }
        })
      }
    );
    try {
      const res = await runtime.openSession(dir);
      assert.equal(res.sessionId, "sess-1");
      assert.equal(res._echo.envMarker, "dsh-s1@ok");
      assert.equal(res._echo.mcpServers.length, 1);
      assert.equal(res._echo.mcpServers[0].name, "dsh-subagents");
      assert.equal(res._echo.meta.antigravity.systemPrompt.append, `ctx:${dir}`);
    } finally {
      runtime.dispose({ immediate: true });
    }
    assert.equal(released, 1);
  });
});

test("streamTurn enforces beforePrompt guard before launching host", async () => {
  const events = [];
  const fakeAgent = {
    id: "s-fork",
    session: { header: { cwd: process.cwd(), agentPreset: "agy" } }
  };
  const ctx = {
    agents: { get: (id) => (id === "s-fork" ? fakeAgent : undefined) }
  };
  for await (const ev of streamTurn({
    sessionId: "s-fork",
    provider: "agy",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }]
  }, {
    ctx,
    director: {
      hostFor: () => { throw new Error("should not reach hostFor"); },
      beforePrompt: () => { throw new Error("fork not bound yet"); }
    }
  })) {
    events.push(ev);
  }
  const done = events.at(-1);
  assert.equal(done.type, "finish");
  assert.equal(done.reason.kind, "error");
  assert.match(done.reason.failure.message, /fork not bound yet/);
});

test("summarizeNativeCall redacts secrets and mapToolResult attaches acpNative and acpPermission meta", () => {
  const summary = summarizeNativeCall("run_command", JSON.stringify({
    CommandLine: "curl -H 'Authorization: Bearer secret123' https://example.com"
  }));
  assert.ok(summary.includes("[REDACTED]"));
  assert.ok(!summary.includes("secret123"));

  const mapped = mapToolResult({
    status: "completed",
    nativeName: "run_command",
    rawOutput: "done",
    permissionReceipt: { outcome: "allowed", source: "user" }
  }, {
    id: "call-1",
    name: "bash",
    arguments: JSON.stringify({ command: "echo ok" })
  });
  assert.equal(mapped.isError, false);
  assert.equal(mapped.meta.acpNative.name, "run_command");
  assert.equal(mapped.meta.acpNative.callId, "call-1");
  assert.equal(mapped.meta.acpPermission.outcome, "allowed");
});

test("guardNativeCommands suppresses non-host slash commands on ACP agents and restores on dispose", async () => {
  const executed = [];
  const commands = {
    async execute(agent, raw) {
      executed.push({ id: agent.id, raw });
      return "host-ran";
    }
  };
  const ctx = { commands };
  const stop = guardNativeCommands(ctx, { isAcpAgent: (a) => a.acp === true });

  assert.equal(await commands.execute({ id: "a1", acp: true }, "/compact"), undefined);
  assert.equal(await commands.execute({ id: "a1", acp: true }, "/permission read-only"), "host-ran");
  assert.equal(await commands.execute({ id: "a1", acp: true }, "/session-read s2"), "host-ran");
  assert.equal(await commands.execute({ id: "a2", acp: false }, "/compact"), "host-ran");
  assert.equal(executed.length, 3);

  stop();
  assert.equal(await commands.execute({ id: "a1", acp: true }, "/compact"), "host-ran");
  assert.equal(executed.length, 4);
});
