import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSnapshotStore } from "../src/quota/index.js";
import {
  createCompatQuotaService,
  normalizeProviderQuotaSnapshot
} from "../src/quota/compat-route.js";
import {
  listWorkspaceAgents,
  saveWorkspaceAgent
} from "../src/features/subagent-config-server.js";
import { createSubagentConfigManager } from "../src/features/subagent-yaml-config.js";
import {
  createSubagentPolicyRouter,
  isQuotaOrRateLimitError
} from "../src/features/subagent-policy-router.js";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-p3-"));
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 }); } catch {}
  });
}

test("compat quota service normalizes 0.5.2 provider windows and enforces TTL & manual throttle", async () => {
  let nowMs = 1_000_000;
  let reads = 0;
  const store = createSnapshotStore(async () => {
    reads += 1;
    return {
      status: "ok",
      windows: [
        { kind: "5h", remainingPercent: 42.5, resetsAtMs: nowMs + 3600_000, group: "Gemini" },
        { kind: "week", remainingPercent: 80, resetsAtMs: nowMs + 86400_000, group: "Gemini" }
      ]
    };
  }, () => nowMs);
  const svc = createCompatQuotaService({ snapshotStore: store, now: () => nowMs, ttlMs: 90_000, minManualRefreshMs: 10_000 });
  try {
    const q1 = await svc.getQuota();
    assert.equal(q1.available, true);
    assert.equal(q1.gemini.fiveHour.remainingPct, 42.5);
    assert.equal(q1.gemini.weekly.remainingPct, 80);
    assert.equal(reads, 1);

    // Within TTL -> cached
    nowMs += 5_000;
    await svc.getQuota();
    assert.equal(reads, 1);

    // Force within 10s throttle -> still cached unless bypassThrottle
    await svc.getQuota({ force: true });
    assert.equal(reads, 1);
    await svc.getQuota({ force: true, bypassThrottle: true });
    assert.equal(reads, 2);
  } finally {
    svc.dispose();
  }

  const errSnap = normalizeProviderQuotaSnapshot({ value: { status: "error", message: "HTTP 429" } });
  assert.equal(errSnap.available, false);
  assert.equal(errSnap.error, "HTTP 429");
});

test("workspace subagent config CRUD supports optimistic version locking cross-platform", async () => {
  await withTempDir(async (cwd) => {
    const empty = await listWorkspaceAgents(cwd);
    assert.deepEqual(empty.definitions, []);

    const saved = await saveWorkspaceAgent(cwd, {
      name: "dsh-reviewer",
      description: "Read-only code reviewer",
      model: "flash",
      instructions: "Review diffs carefully.",
      tools: ["read_file"],
      enabled: true,
      commandExecutionPolicy: "off"
    }, null);
    assert.equal(saved.managed, true);
    assert.match(saved.version, /^[a-f0-9]{64}$/);

    // Stale version fails
    const { version: _v, managed: _m, ...cleanSaved } = saved;
    await assert.rejects(
      () => saveWorkspaceAgent(cwd, { ...cleanSaved, description: "Updated" }, null),
      /配置已经改变/
    );

    const updated = await saveWorkspaceAgent(cwd, {
      name: "dsh-reviewer",
      description: "Updated reviewer",
      model: "pro",
      instructions: "Review diffs thoroughly.",
      tools: ["read_file", "run_command"],
      enabled: true,
      commandExecutionPolicy: "sandbox"
    }, saved.version);
    assert.notEqual(updated.version, saved.version);

    const listed = await listWorkspaceAgents(cwd);
    assert.equal(listed.definitions.length, 1);
    assert.equal(listed.definitions[0].model, "pro");
  });
});

test("layered YAML config merges user + workspace layers, syncs native definitions, and routes with quota fallback", async () => {
  await withTempDir(async (dir) => {
    const userYaml = join(dir, "user-subagents.yaml");
    const ws = join(dir, "workspace");
    mkdirSync(join(ws, ".dsh"), { recursive: true });
    writeFileSync(userYaml, `
version: 1
agents:
  ds-chat:
    kind: dsh
    description: DeepSeek fallback
    preset: standard
    provider: deepseek
    model: deepseek-chat
    permission: workspace-write
routing:
  low: [agy-fast, ds-chat]
  medium: [agy-deep, ds-chat]
  high: [agy-deep, ds-chat]
`, "utf8");

    const manager = createSubagentConfigManager({ userConfigPath: userYaml });
    const resolved = await manager.resolveForWorkspace(ws, { reload: true, syncNative: true });
    assert.equal(resolved.ok, true);
    assert.ok(resolved.sync.synced.includes("dsh-agy-fast"));
    assert.ok(resolved.sync.synced.includes("dsh-agy-deep"));

    // Low 5h quota falls back from agy-fast (min5hPct=25) to ds-chat!
    const lowQuota = {
      async getQuota() {
        return { available: true, gemini: { fiveHour: { remainingPct: 12 }, weekly: { remainingPct: 80 } } };
      }
    };
    const router = createSubagentPolicyRouter({
      configManager: manager,
      quotaService: lowQuota,
      modelCatalog: async () => ({
        groups: [{ id: "deepseek", models: [{ id: "deepseek-chat" }] }]
      })
    });

    const pick = await router.selectCandidate({ complexity: "low", cwd: ws });
    assert.equal(pick.ok, true);
    assert.equal(pick.selected.key, "ds-chat");
    assert.equal(pick.selected.kind, "dsh");

    // Verify rate-limit error detection
    assert.equal(isQuotaOrRateLimitError("HTTP 429 Too Many Requests"), true);
    assert.equal(isQuotaOrRateLimitError("Syntax error"), false);
  });
});

test("YAML schema + SubagentPolicyRouter support kind: acp (native Codex ACP) with per-provider quota thresholds", async () => {
  await withTempDir(async (dir) => {
    const userYaml = join(dir, "user-acp-subagents.yaml");
    const ws = join(dir, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(userYaml, `version: 1
agents:
  codex-coder:
    kind: acp
    agent: codex
    model: gpt-5.4
    reasoningEffort: high
    permission: workspace-write
    min5hPct: 20
    minWeeklyPct: 10
    description: Native Codex ACP engineer
  ds-fallback:
    kind: dsh
    preset: standard
    provider: deepseek
    model: deepseek-chat
    permission: workspace-write
routing:
  high: [codex-coder, ds-fallback]
`, "utf8");

    const manager = createSubagentConfigManager({ userConfigPath: userYaml });
    const resolved = await manager.resolveForWorkspace(ws, { reload: true, syncNative: false });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.config.agents["codex-coder"].kind, "acp");
    assert.equal(resolved.config.agents["codex-coder"].agent, "codex");
    assert.equal(resolved.config.agents["codex-coder"].model, "gpt-5.4");
    assert.equal(resolved.config.agents["codex-coder"].canWrite, true);

    // When Codex quota is healthy (90% 5h / 95% week), selects codex-coder
    let codex5h = 90;
    const router = createSubagentPolicyRouter({
      configManager: manager,
      providerQuota: async (id) => id === "codex"
        ? { value: { status: "ok", windows: [{ kind: "5h", remainingPercent: codex5h }, { kind: "week", remainingPercent: 95 }] } }
        : null,
      modelCatalog: async () => ({ groups: [{ id: "deepseek", models: [{ id: "deepseek-chat" }] }] })
    });

    const healthyPick = await router.selectCandidate({ complexity: "high", needsWrite: true, cwd: ws });
    assert.equal(healthyPick.ok, true);
    assert.equal(healthyPick.selected.key, "codex-coder");
    assert.equal(healthyPick.selected.kind, "acp");

    // When Codex 5h drops below min5hPct (20%), falls back to ds-fallback
    codex5h = 8;
    const lowPick = await router.selectCandidate({ complexity: "high", needsWrite: true, cwd: ws });
    assert.equal(lowPick.ok, true);
    assert.equal(lowPick.selected.key, "ds-fallback");
    assert.equal(lowPick.selected.kind, "dsh");
  });
});
