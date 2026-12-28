import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { resolveAcpModeForPermissionPreset } from "../src/dsh/adapter.js";
import { normalizeTodos } from "../src/dsh/tool-mapper.js";
import { AcpUpdater } from "../src/dsh/updater.js";
import {
  buildAgentTeamContextLines,
  handleTeamToolCall,
  hasAgentTeamsService,
  isAgentTeamEnabled
} from "../src/features/dsh-agent-team-mcp.js";
import {
  buildRoutingSystemAppend,
  createDshSubagentMcpServer
} from "../src/features/dsh-subagent-mcp.js";
import {
  createSubagentPolicyRouter,
  isTransientTimeoutOrUpstreamError
} from "../src/features/subagent-policy-router.js";
import {
  orderedRoutingKeys,
  validateMergedSubagentConfig
} from "../src/features/subagent-yaml-config.js";
import { resolveSessionStorePath } from "../src/protocol/session-store.js";

test("dsh-agent-team-mcp bridges ctx.agentTeams CRUD, filters, and TEAM_DISABLED guard", async () => {
  let teamEnabled = false;
  let rev = 1;
  const tasks = [];
  const parentAgent = { id: "root-1", session: { id: "root-1" } };

  const ctx = {
    agentTeams: {
      isEnabled: (agent) => agent === parentAgent && teamEnabled,
      createTask: async (_agent, req) => {
        const task = {
          id: `t-${tasks.length + 1}`,
          subject: req.subject,
          description: req.description,
          status: "pending",
          ready: !(req.blockedBy && req.blockedBy.length > 0),
          revision: 1,
          ownerId: undefined,
          ownerName: undefined,
          blockedBy: req.blockedBy ?? [],
          writeScopes: req.writeScopes ?? []
        };
        tasks.push(task);
        return task;
      },
      listTasks: () => [...tasks],
      getTask: (_agent, id) => {
        const found = tasks.find((t) => t.id === id);
        if (!found) throw Object.assign(new Error("not found"), { code: "NOT_FOUND" });
        return found;
      },
      updateTask: async (_agent, req) => {
        const found = tasks.find((t) => t.id === req.taskId);
        if (!found) throw new Error("not found");
        if (req.expectedRevision !== found.revision) {
          throw Object.assign(new Error("revision mismatch"), { code: "CONFLICT" });
        }
        rev += 1;
        found.revision = rev;
        if (req.action === "reassign") {
          found.ownerId = req.owner;
          found.ownerName = req.owner === "child-1" ? "reviewer-1" : "lead";
        } else if (req.action === "complete") {
          found.status = "completed";
        }
        return found;
      }
    },
    subagents: {
      resolveName: async (_parent, name) => (name === "reviewer-1" ? "child-1" : "root-1")
    }
  };

  assert.equal(hasAgentTeamsService(ctx), true);
  assert.equal(isAgentTeamEnabled(ctx, parentAgent), false);
  assert.match(buildAgentTeamContextLines({ hasAgentTeams: true, teamEnabled: false }).join("\n"), /OFF/);

  const disabledRes = await handleTeamToolCall({
    ctx,
    parentAgent,
    name: "team_task_list",
    args: {}
  });
  assert.equal(disabledRes.ok, false);
  assert.equal(disabledRes.code, "TEAM_DISABLED");

  teamEnabled = true;
  assert.match(buildAgentTeamContextLines({ hasAgentTeams: true, teamEnabled: true }).join("\n"), /ENABLED/);

  const created = await handleTeamToolCall({
    ctx,
    parentAgent,
    name: "team_task_create",
    args: { subject: "Review diff", description: "Check sa01.08", write_scopes: ["src/features"] }
  });
  assert.equal(created.ok, true);
  assert.equal(created.id, "t-1");

  const reassigned = await handleTeamToolCall({
    ctx,
    parentAgent,
    name: "team_task_update",
    args: { task_id: "t-1", expected_revision: 1, action: "reassign", owner: "reviewer-1" }
  });
  assert.equal(reassigned.ok, true);
  assert.equal(reassigned.owner, "reviewer-1");

  const listed = await handleTeamToolCall({
    ctx,
    parentAgent,
    name: "team_task_list",
    args: { owner: "reviewer-1" }
  });
  assert.equal(listed.ok, true);
  assert.equal(listed.tasks.length, 1);
  assert.equal(listed.tasks[0].owner, "reviewer-1");

  const conflict = await handleTeamToolCall({
    ctx,
    parentAgent,
    name: "team_task_list",
    args: { owner: "lead", unowned: true }
  });
  assert.equal(conflict.ok, false);
});

test("custom routing tiers, watchdog defaults, and transient timeout detector work cleanly", async () => {
  const cfg = validateMergedSubagentConfig({
    version: 1,
    defaults: {
      subagentStallSeconds: 90,
      subagentMaxTurnSeconds: 600
    },
    agents: {
      "ds-exp": {
        kind: "dsh",
        preset: "standard",
        provider: "opendesign",
        model: "deepseek-v4.1-flash"
      }
    },
    routing: {
      low: ["ds-exp"],
      medium: ["ds-exp"],
      high: ["ds-exp"],
      reviewer: ["ds-exp"]
    }
  });

  assert.equal(cfg.defaults.subagentStallSeconds, 90);
  assert.equal(cfg.defaults.subagentMaxTurnSeconds, 600);
  assert.deepEqual(orderedRoutingKeys(cfg.routing), ["low", "medium", "high", "reviewer"]);

  const promptAppend = buildRoutingSystemAppend(cfg);
  assert.match(promptAppend, /complexity: "reviewer"/);
  assert.match(promptAppend, /reviewer=\[ds-exp\]/);

  const router = createSubagentPolicyRouter({
    configManager: { resolveForWorkspace: async () => ({ config: cfg }) },
    quotaService: { getQuota: async () => ({ status: "ok", windows: {} }), snapshot: () => ({}) }
  });
  const sel = await router.selectCandidate({ complexity: "reviewer", cwd: process.cwd() });
  assert.equal(sel.selected?.key, "ds-exp");

  assert.equal(isTransientTimeoutOrUpstreamError("HTTP 504 Gateway Timeout"), true);
  assert.equal(isTransientTimeoutOrUpstreamError({ code: "ETIMEDOUT" }), true);
  assert.equal(isTransientTimeoutOrUpstreamError("invalid argument"), false);
});

test("dsh-subagent-mcp watchdog stall alert, switch_model, and fail-closed permission interrupt", async () => {
  let fakeNow = 1_000_000;
  const listeners = new Map();
  const followups = [];
  const interrupts = [];
  const sentMessages = [];
  let currentChildModel = { provider: "opendesign", model: "deepseek-v4.1-flash" };
  let failPermSet = false;

  const parentAgent = {
    id: "parent-1",
    session: { id: "parent-1", header: { preset: "agy" } },
    model: { current: () => ({ provider: "agy", model: "gemini-4-neon" }) },
    followup: (msg) => followups.push(msg)
  };
  const childAgent = {
    id: "child-1",
    session: { id: "child-1", header: { preset: "standard" } },
    model: {
      current: () => currentChildModel,
      select: (next) => { currentChildModel = next; }
    }
  };
  const agentMap = new Map([
    ["parent-1", parentAgent],
    ["child-1", childAgent]
  ]);

  const ctx = {
    on(event, fn) {
      const arr = listeners.get(event) ?? [];
      arr.push(fn);
      listeners.set(event, arr);
      return () => {
        const list = listeners.get(event) ?? [];
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    agents: { get: (id) => agentMap.get(id) },
    permissionPresets: {
      set: () => {
        if (failPermSet) throw new Error("permission denied");
      }
    },
    subagents: {
      startActivation: async () => ({
        childId: "child-1",
        name: "worker-1",
        result: new Promise(() => {})
      }),
      listDescendants: async () => ([
        { id: "child-1", name: "worker-1", active: true, mode: "continuable", provider: "opendesign" }
      ]),
      resolveName: async (_parent, target) => (target === "worker-1" ? "child-1" : target),
      interrupt: (id, caller) => interrupts.push({ id, caller }),
      sendMessage: async (_parent, targetId, content) => {
        sentMessages.push({ targetId, content });
        return "msg-99";
      }
    }
  };

  const cfg = validateMergedSubagentConfig({
    version: 1,
    defaults: { subagentStallSeconds: 10, subagentMaxTurnSeconds: 60 },
    agents: {
      "ds-fast": { kind: "dsh", preset: "standard", provider: "opendesign", model: "deepseek-v4.1-flash", permission: "read-only" },
      "ds-pro": { kind: "dsh", preset: "standard", provider: "opendesign", model: "deepseek-v4-pro" }
    },
    routing: { low: ["ds-fast"], medium: ["ds-pro"], high: ["ds-pro"] }
  });

  const configManager = { resolveForWorkspace: async () => ({ config: cfg }) };
  const router = createSubagentPolicyRouter({ configManager, quotaService: { getQuota: async () => ({ status: "ok", windows: {} }), snapshot: () => ({}) } });
  const mcp = createDshSubagentMcpServer({
    ctx,
    router,
    configManager,
    quotaService: { getQuota: async () => ({ status: "ok", windows: {} }), snapshot: () => ({}) },
    watchdogTickMs: 25,
    now: () => fakeNow
  });

  async function callMcp(descriptor, name, args) {
    const authHeader = descriptor.headers[0].value;
    const res = await fetch(descriptor.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: authHeader },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    });
    const body = await res.json();
    return JSON.parse(body.result.content[0].text);
  }

  try {
    const issued = await mcp.issueSessionDescriptor("parent-1", process.cwd());

    // 1. Fail-closed permission error must pass ancestor caller to subagents.interrupt
    failPermSet = true;
    const permFail = await callMcp(issued.descriptor, "dispatch_subagent", {
      task: "audit files",
      description: "audit",
      preferredAgent: "ds-fast"
    });
    assert.equal(permFail.ok, false);
    assert.equal(interrupts.length, 1);
    assert.deepEqual(interrupts[0], {
      id: "child-1",
      caller: { kind: "ancestor", agent: parentAgent }
    });

    // 2. Normal dispatch + stall watchdog alert
    failPermSet = false;
    interrupts.length = 0;
    const launched = await callMcp(issued.descriptor, "dispatch_subagent", {
      task: "audit files",
      description: "audit",
      preferredAgent: "ds-fast",
      name: "worker-1"
    });
    assert.equal(launched.ok, true);

    fakeNow += 15_000;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(followups.length >= 1, true);
    assert.match(followups[0].content[0].text, /卡死预警/);

    // 3. Hot-switch model in-place and resume
    const switched = await callMcp(issued.descriptor, "control_dsh_subagent", {
      action: "switch_model",
      target: "worker-1",
      agentKey: "ds-pro",
      resumeMessage: "请继续"
    });
    assert.equal(switched.ok, true);
    assert.equal(switched.status, "switched-and-resume-queued");
    assert.equal(switched.interrupted, true);
    assert.equal(currentChildModel.model, "deepseek-v4-pro");
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].targetId, "child-1");
  } finally {
    await mcp.dispose();
  }
});

test("resolveAcpModeForPermissionPreset, normalizeTodos, resolveSessionStorePath, and sa01 updater lock", async () => {
  assert.equal(resolveAcpModeForPermissionPreset("codex", "danger-full-access", {}), "agent-full-access");
  assert.equal(resolveAcpModeForPermissionPreset("codex", "danger-full-access", { honorFullAccessPermissions: false }), "workspace-write");
  assert.equal(resolveAcpModeForPermissionPreset("codex", "workspace-write", {}), "workspace-write");
  assert.equal(resolveAcpModeForPermissionPreset("codex", "read-only", {}), "read-only");
  assert.equal(resolveAcpModeForPermissionPreset("agy", "read-only", {}), "");

  const todos = normalizeTodos([
    { content: "Step A", status: "skipped" },
    { content: "Step B", status: "failed" },
    { content: "Step C", status: "completed" }
  ]);
  assert.deepEqual(todos, [
    { content: "Step A (已跳过)", status: "completed" },
    { content: "Step B (失败)", status: "pending" },
    { content: "Step C", status: "completed" }
  ]);

  assert.equal(resolveSessionStorePath("~/custom/sessions.json"), resolve(join(homedir(), "custom", "sessions.json")));

  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-updater-sa01-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "dsh-acp-client", version: "0.5.2-sa01.08" }));
    const updater = new AcpUpdater({ pluginRoot: dir, cacheFile: join(dir, "cache.json"), targets: [{ id: "dsh-acp-client", kind: "plugin", group: "plugin", name: "dsh-acp-client", description: "plugin" }] });
    const report = await updater.getReport({ force: true });
    const item = report.items.find((x) => x.id === "dsh-acp-client");
    assert.equal(item.packageManager, "custom-fork");
    assert.equal(item.updateAvailable, false);
    assert.equal(item.updateSupported, false);
    assert.equal(item.currentVersion, "0.5.2-sa01.08");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
