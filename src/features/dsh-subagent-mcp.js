/**
 * Loopback HTTP MCP server exposing hybrid DSH subagent orchestration and
 * durable DSH schedule tools to ACP agents (AGY, Codex, Claude, etc.).
 *
 * Cross-platform (pure Node HTTP on `127.0.0.1:0` with per-session Bearer
 * tokens). Integrates with DSH 0.4.0 `ctx.subagents` and `ctx.schedule` while
 * native ACP subagent mirroring stays on 0.5.2's `SubagentRouter` + `subagent-mirror.js`.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";

import { isAcpPreset, isAcpProvider, presetOf } from "../dsh/preset.js";
import { serviceOf } from "../util.js";
import { SCHEDULE_SYSTEM_APPEND, SCHEDULE_TOOLS, handleScheduleToolCall } from "./dsh-schedule-mcp.js";
import { isQuotaOrRateLimitError } from "./subagent-policy-router.js";

const PROTOCOL_VERSION = "2025-11-25";
const MAX_BODY_BYTES = 128 * 1024;
const MUTATING_TOOL_RE = /^(?:edit|edit_file|write|write_file|apply_patch|str_replace_editor|bash|bash_persistent|pwsh|pwsh_persistent|run_command|terminal|delete|remove|move|rename)/i;

export const SUBAGENT_MCP_TOOLS = Object.freeze([
  {
    name: "dispatch_subagent",
    description: "Route and launch a subagent according to the layered YAML policy (task complexity, AGY 5h/weekly quota thresholds, and DSH fallback chains). Returns either a newly started DSH native subagent (with send_message & automatic callbacks) or a routing instruction to invoke an AGY native subagent.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Complete self-contained task prompt for the subagent." },
        description: { type: "string", description: "Short 3-6 word summary of the delegated task." },
        complexity: { type: "string", enum: ["low", "medium", "high"], description: "Task complexity tier for YAML routing." },
        needsWrite: { type: "boolean", description: "Set true if the subagent must modify files or run mutating commands." },
        preferredAgent: { type: "string", description: "Optional YAML agent key to try first." },
        name: { type: "string", description: "Optional short name for a DSH subagent (e.g. reviewer-1)." },
        failedCandidates: { type: "array", items: { type: "string" }, description: "Candidate keys that failed due to quota/rate-limit so the router cools them down and falls back." }
      },
      required: ["task", "description"],
      additionalProperties: false
    }
  },
  {
    name: "send_dsh_subagent_message",
    description: "Send a follow-up or steering message to an existing DSH subagent in this session (works while running or resumes after completion).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "DSH subagent short name (e.g. agent-1) or full sessionId." },
        message: { type: "string", description: "Message content to send to the DSH subagent." }
      },
      required: ["target", "message"],
      additionalProperties: false
    }
  },
  {
    name: "control_dsh_subagent",
    description: "List active DSH subagents in this session or interrupt a running DSH subagent.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "interrupt"] },
        target: { type: "string", description: "Required when action is interrupt (name or sessionId)." }
      },
      required: ["action"],
      additionalProperties: false
    }
  },
  {
    name: "get_subagent_routing_state",
    description: "Inspect current AGY 5h/weekly quota snapshot, layered YAML agent definitions, routing order, and active cooldowns.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  }
]);

function compactText(value, maxLen = 160) {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

export function buildRoutingSystemAppend(config) {
  const proactive = config?.defaults?.proactiveDelegation !== false;
  const lines = [
    "[DSH ACP Runtime Context — applies ONLY inside this DSH ACP session where the `dsh-subagents` MCP server is attached]",
    "",
    "1. Hybrid Subagent Pool (`dsh-subagents` MCP):"
  ];
  if (proactive) {
    lines.push(
      "You have access to configured external-API DSH subagents and AGY native subagents via `dsh-subagents`.",
      "Proactively delegate suitable subtasks via `dispatch_subagent` instead of doing everything serially in the main turn when:",
      "- Exploring multiple directories/modules, running broad codebase searches, or auditing logs/configs/tests;",
      "- Two or more independent subtasks can run in parallel (dispatch them concurrently and wait for automatic callbacks);",
      '- Offloading routine exploration/summarization (`complexity: "low"`) to fast/low-cost DSH models helps conserve AGY Gemini 5h/weekly quota and keep your main context clean;',
      '- High-complexity verification, cross-model review, or fallback is needed (`complexity: "high"`).',
      "Keep quick single-file reads or trivial one-step commands directly in the main turn."
    );
  } else {
    lines.push(
      "When delegating work to a subagent, prefer calling the `dsh-subagents` MCP tool `dispatch_subagent` first so task complexity, AGY 5h/weekly quota thresholds, and DSH fallback rules are respected."
    );
  }

  const enabledAgents = Object.values(config?.agents ?? {}).filter((a) => a && a.enabled !== false);
  if (enabledAgents.length > 0) {
    lines.push("Configured subagents (from subagents.yaml):");
    for (const agent of enabledAgents) {
      const access = agent.canWrite ? "canWrite" : "read-only";
      const desc = compactText(agent.description, 140);
      if (agent.kind === "dsh") {
        const effort = agent.reasoningEffort ? `, effort=${agent.reasoningEffort}` : "";
        lines.push(`- ${agent.key} [dsh: ${agent.provider}/${agent.model}${effort}, ${access}]: ${desc}`);
      } else if (agent.kind === "acp") {
        const modelPart = agent.model ? `/${agent.model}` : "";
        const effort = agent.reasoningEffort ? `, effort=${agent.reasoningEffort}` : "";
        const quotas = [];
        if (agent.min5hPct > 0) quotas.push(`min5h>=${agent.min5hPct}%`);
        if (agent.minWeeklyPct > 0) quotas.push(`minWeekly>=${agent.minWeeklyPct}%`);
        const qPart = quotas.length ? `, ${quotas.join("/")}` : "";
        lines.push(`- ${agent.key} [acp: ${agent.agent}${modelPart}${effort}${qPart}, ${access}]: ${desc}`);
      } else {
        const quotas = [];
        if (agent.min5hPct > 0) quotas.push(`min5h>=${agent.min5hPct}%`);
        if (agent.minWeeklyPct > 0) quotas.push(`minWeekly>=${agent.minWeeklyPct}%`);
        const qPart = quotas.length ? `, ${quotas.join("/")}` : "";
        lines.push(`- ${agent.key} [agy-native: ${agent.model}${qPart}, ${access}]: ${desc}`);
      }
    }
  }

  const routingParts = [];
  for (const level of ["low", "medium", "high"]) {
    const list = (config?.routing?.[level] ?? []).filter((key) => config?.agents?.[key]?.enabled !== false);
    if (list.length > 0) routingParts.push(`${level}=[${list.join(" -> ")}]`);
  }
  if (routingParts.length > 0) {
    lines.push(`Routing order: ${routingParts.join("; ")}.`);
  }

  lines.push(
    "Direct `dsh-subagents` MCP invocation (no need to read schema files first):",
    '- Dispatch: call_mcp_tool(ServerName="dsh-subagents", ToolName="dispatch_subagent", Arguments={ task, description, complexity?: "low"|"medium"|"high", needsWrite?: boolean, preferredAgent?: string, name?: string, failedCandidates?: string[] })',
    '- If result has `mode: "dsh"` or `mode: "acp"`, the subagent is already running in the background (DSH native or native ACP such as Codex/Claude/CodeBuddy): do NOT poll; continue independent work or end your turn and wait for automatic `agent-message` / `subagent-settled` callbacks. Use `send_dsh_subagent_message({ target, message })` for follow-ups and `control_dsh_subagent({ action: "list"|"interrupt", target? })` to inspect/stop.',
    '- If result has `mode: "agy-native"`, call native `invoke_subagent` with the returned `nativeTypeName` (or `modelTier`). On quota/rate-limit failure, call `dispatch_subagent` again with `failedCandidates: [agentKey]` to fall back automatically.',
    '- Quota/routing check: call_mcp_tool(ServerName="dsh-subagents", ToolName="get_subagent_routing_state", Arguments={}).'
  );

  if (config?.schedule?.enabled !== false) {
    const minEvery = Number.isInteger(config?.schedule?.minIntervalSeconds) ? config.schedule.minIntervalSeconds : 60;
    lines.push(
      "",
      "2. Durable Timers & Scheduled Tasks (`dsh-subagents` MCP — STRICT RULE):",
      SCHEDULE_SYSTEM_APPEND,
      '- Create: call_mcp_tool(ServerName="dsh-subagents", ToolName="dsh_schedule_create", Arguments={ title, prompt, timing, target?: "this_session"|"new_once"|"new" })',
      '  * One-shot delay (supports short delays like 30s/60s/1200s; preferred for self-rearming patrol checks): timing={ kind: "after", after_seconds: 60 }',
      '  * Exact timestamp: timing={ kind: "at", at: "2026-12-24T20:00:00+08:00" }',
      `  * Recurring interval (>= ${minEvery}s): timing={ kind: "every", every_seconds: ${Math.max(minEvery, 1200)} }`,
      '  * Daily / Weekly / Cron: { kind: "daily", time: "09:00:00", time_zone: "Asia/Shanghai" } | { kind: "weekly", time: "09:00:00", weekdays: [1,3,5], time_zone: "Asia/Shanghai" } | { kind: "cron", expression: "0 9 * * 1-5", time_zone: "Asia/Shanghai" }',
      '- List / View / Edit / Delete: `dsh_schedule_list({ active?: true })`, `dsh_schedule_view({ id })`, `dsh_schedule_edit({ id, action: "update"|"delete", active?: false, ... })`.'
    );
  }

  const custom = typeof config?.defaults?.systemPromptAppend === "string" ? config.defaults.systemPromptAppend.trim() : "";
  if (custom) {
    lines.push("", `Custom delegation instructions: ${custom}`);
  }
  return lines.join("\n");
}

function isLoopback(addr) {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function tokenEquals(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function sendJson(res, status, value, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
    ...headers
  });
  res.end(body);
}

function toolResult(payload, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], isError };
}

function isActiveAcpAgent(ctx, agent, pluginConfig = {}) {
  if (!agent) return false;
  const preset = presetOf(agent, serviceOf(ctx, "agentPresets"));
  if (isAcpPreset(preset, pluginConfig)) return true;
  try {
    return isAcpProvider(agent.model?.current?.()?.provider, pluginConfig);
  } catch {
    return false;
  }
}

export function createDshSubagentMcpServer({
  ctx,
  router,
  configManager,
  quotaService,
  acpCatalogs,
  pluginConfig = {}
} = {}) {
  const sessionsByToken = new Map();
  const activeChildrenByParent = new Map();
  const trackedFallbackChildren = new Map();
  let server = null;
  let listenPromise = null;
  let baseUrl = null;
  let disposed = false;

  function countLiveChildren(parentId) {
    return activeChildrenByParent.get(parentId)?.size ?? 0;
  }

  function registerLiveChild(parentId, childId) {
    let set = activeChildrenByParent.get(parentId);
    if (!set) {
      set = new Set();
      activeChildrenByParent.set(parentId, set);
    }
    set.add(childId);
  }

  function unregisterLiveChild(parentId, childId) {
    const set = activeChildrenByParent.get(parentId);
    if (!set) return;
    set.delete(childId);
    if (set.size === 0) activeChildrenByParent.delete(parentId);
  }

  const offSessionEvent = ctx?.on?.("session/event", (session, event) => {
    const tracked = trackedFallbackChildren.get(session?.id);
    if (!tracked || !event) return;
    if (event.type === "tool/call") {
      const name = String(event.data?.name ?? event.data?.call?.name ?? "");
      if (MUTATING_TOOL_RE.test(name)) tracked.hadSideEffects = true;
    }
  }, { global: true });

  const offSubagentEnd = ctx?.on?.("subagent/end", (info) => {
    const childId = info?.id;
    if (!childId) return;
    const tracked = trackedFallbackChildren.get(childId);
    if (!tracked) return;
    trackedFallbackChildren.delete(childId);
    unregisterLiveChild(tracked.parentId, childId);

    const terminal = info?.result ?? info;
    const stopReason = terminal?.stopReason;
    const diagnostic = terminal?.diagnostic ?? terminal?.error?.message ?? "";
    if (stopReason !== "error" && !isQuotaOrRateLimitError(diagnostic)) return;
    if (!isQuotaOrRateLimitError({ code: terminal?.error?.code, message: diagnostic, diagnostic })) return;

    router.markCooldown(tracked.agentKey, diagnostic || "subagent-quota-or-rate-limit", tracked.cooldownSeconds);
    if (!tracked.autoFallbackOnCleanFailure) return;
    if (tracked.hadSideEffects && tracked.permission !== "read-only") return;
    if (tracked.attempt >= tracked.maxFallbackAttempts) return;

    setImmediate(() => {
      void launchDshSubagent({
        parentId: tracked.parentId,
        cwd: tracked.cwd,
        args: {
          ...tracked.originalArgs,
          failedCandidates: [...new Set([...(tracked.originalArgs.failedCandidates ?? []), tracked.agentKey])]
        },
        attempt: tracked.attempt + 1,
        excludeKeys: [...tracked.excludeKeys, tracked.agentKey],
        dshOnly: true,
        fallbackTrail: [...tracked.fallbackTrail, { from: tracked.agentKey, reason: diagnostic || "quota-or-rate-limit" }]
      }).catch(() => {});
    });
  }, { global: true });

  async function listDshChildren(parentAgent, signal = new AbortController().signal) {
    const subagents = serviceOf(ctx, "subagents");
    if (!subagents) return [];
    let rows = [];
    if (typeof subagents.listDescendants === "function") {
      try {
        rows = await subagents.listDescendants(parentAgent.id, signal);
      } catch {
        rows = [];
      }
    } else if (typeof subagents.listChildren === "function") {
      try {
        rows = await subagents.listChildren(parentAgent);
      } catch {
        rows = [];
      }
    }
    if (!Array.isArray(rows)) return [];
    const out = [];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      if (row.kind === "diagnostic") continue;
      const id = typeof row.id === "string" ? row.id.trim() : "";
      if (!id) continue;
      const running = row.activity === "running" || row.status === "running" || row.active === true;
      const name = (typeof row.name === "string" && row.name.trim())
        || (typeof row.path === "string" && row.path.trim())
        || id;
      out.push({
        id,
        name,
        ...(typeof row.path === "string" && row.path.trim() ? { path: row.path.trim() } : {}),
        label: (typeof row.label === "string" && row.label.trim())
          || (typeof row.description === "string" && row.description.trim())
          || name,
        ...(typeof row.description === "string" && row.description.trim() ? { description: row.description.trim() } : {}),
        status: running ? "running" : (typeof row.status === "string" && row.status.trim() ? row.status.trim() : "idle"),
        activity: running ? "running" : "inactive",
        continuable: row.mode !== "one-shot",
        ...(typeof row.mode === "string" ? { mode: row.mode } : {}),
        ...(typeof row.provider === "string" ? { provider: row.provider } : {}),
        ...(Number.isInteger(row.depth) ? { depth: row.depth } : {})
      });
    }
    return out;
  }

  async function resolveChildTarget(parentAgent, target) {
    const subagents = serviceOf(ctx, "subagents");
    const raw = typeof target === "string" ? target.trim() : "";
    if (!raw) throw new Error("target 不能为空");
    if (typeof subagents?.resolveName === "function") {
      try {
        const resolved = await subagents.resolveName(parentAgent, raw, new AbortController().signal);
        if (resolved) return resolved;
      } catch {}
    }
    const list = await listDshChildren(parentAgent);
    const byName = list.find((item) => item.name === raw || item.path === raw || item.id === raw);
    if (byName) return byName.id;
    return raw;
  }

  async function launchDshSubagent({ parentId, cwd, args, attempt = 0, excludeKeys = [], dshOnly = false, fallbackTrail = [] }) {
    const agents = serviceOf(ctx, "agents");
    const subagents = serviceOf(ctx, "subagents");
    const parentAgent = agents?.get?.(parentId);
    if (!parentAgent || !isActiveAcpAgent(ctx, parentAgent, pluginConfig)) {
      throw new Error("父 ACP 会话不可用");
    }
    if (!subagents || typeof subagents.startActivation !== "function") {
      throw new Error("DSH subagents 服务不可用");
    }

    const selection = await router.selectCandidate({
      complexity: args.complexity ?? "medium",
      needsWrite: args.needsWrite === true,
      preferredAgent: attempt === 0 ? args.preferredAgent : undefined,
      failedCandidates: args.failedCandidates ?? [],
      excludeKeys,
      cwd,
      dshOnly
    });
    if (!selection.ok || !selection.selected) {
      return {
        ok: false,
        error: "没有可用的子 agent 候选（可能全部被禁用、无写权限、额度低于阈值或处于冷却期）",
        decisionTrace: selection.decisionTrace,
        quotaSnapshot: selection.quotaSnapshot
      };
    }

    const chosen = selection.selected;
    if (chosen.kind === "agy-native") {
      return {
        ok: true,
        mode: "agy-native",
        status: "delegate-native",
        agentKey: chosen.key,
        nativeTypeName: chosen.nativeName,
        modelTier: chosen.model,
        description: chosen.description,
        canWrite: chosen.canWrite,
        quotaUnknown: selection.quotaUnknown === true,
        fallbackAvailable: selection.remainingCandidates.some((c) => c.kind === "dsh" || c.kind === "acp"),
        decisionTrace: selection.decisionTrace,
        instruction: `Invoke your native subagent (${chosen.nativeName}, model tier ${chosen.model}) for this task. If it fails due to quota or rate limit, call dispatch_subagent again with failedCandidates: [${JSON.stringify(chosen.key)}].`
      };
    }

    const isAcpChild = chosen.kind === "acp";
    if (!isAcpChild && (isAcpPreset(chosen.preset, pluginConfig) || isAcpProvider(chosen.provider, pluginConfig))) {
      throw new Error("安全拦截：kind: dsh 不允许使用 ACP 预设，请改用 kind: acp");
    }
    const maxConcurrent = selection.config.defaults.maxConcurrentDshSubagents;
    if (countLiveChildren(parentId) >= maxConcurrent) {
      return {
        ok: false,
        error: `已达到当前会话子 agent 并发上限 (${maxConcurrent})`,
        decisionTrace: selection.decisionTrace
      };
    }

    // Prompt injection is controlled solely by the main agent (`args.task`); static YAML instructions are ignored.
    const promptText = args.task;
    const childPreset = isAcpChild ? chosen.agent : chosen.preset;
    const childProvider = isAcpChild ? chosen.agent : chosen.provider;
    let effectiveEffort = chosen.reasoningEffort;
    if (isAcpChild && acpCatalogs && typeof acpCatalogs.get === "function") {
      const acpCat = acpCatalogs.get(chosen.agent);
      if (acpCat) {
        const currentList = typeof acpCat.list === "function" ? acpCat.list() : [];
        if (currentList.length === 0 && typeof acpCat.refresh === "function") {
          try { await acpCat.refresh({ force: false }); } catch {}
        }
        if (effectiveEffort) {
          const models = typeof acpCat.list === "function" ? acpCat.list() : [];
          const match = chosen.model ? models.find((m) => m && m.id === chosen.model) : undefined;
          const reasoning = (match && match.reasoning && Array.isArray(match.reasoning.efforts) && match.reasoning.efforts.length > 0)
            ? match.reasoning
            : (typeof acpCat.reasoning === "function" ? acpCat.reasoning() : undefined);
          const efforts = Array.isArray(reasoning?.efforts) ? reasoning.efforts : [];
          if (efforts.length === 0 || !efforts.some((e) => e && e.id === effectiveEffort)) {
            effectiveEffort = undefined;
          }
        }
      }
    }
    const childName = typeof args.name === "string" && args.name.trim() ? args.name.trim() : undefined;
    const shortDesc = compactText(args.description, 48);
    const childLabel = childName
      ? `${childName} · ${chosen.key}`
      : (shortDesc ? `${shortDesc} · ${chosen.key}` : `${chosen.key} (${isAcpChild ? `acp:${chosen.agent}` : `${chosen.provider}/${chosen.model}`})`);
    const activation = await subagents.startActivation({
      provider: "spawn",
      parent: parentAgent,
      delivery: "parent",
      description: args.description,
      label: childLabel,
      name: childName,
      prompt: [{ type: "text", text: promptText }],
      agentPreset: childPreset,
      agentOptions: {
        provider: childProvider,
        ...(chosen.model ? { model: chosen.model } : {}),
        ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {})
      },
      maxDepth: selection.config.defaults.maxDepth,
      signal: new AbortController().signal
    });

    const childAgent = agents.get(activation.childId);
    if (chosen.permission && chosen.permission !== "inherit") {
      try {
        const permPresets = serviceOf(ctx, "permissionPresets");
        if (childAgent?.session && typeof permPresets?.set === "function") {
          permPresets.set(childAgent.session, chosen.permission);
        }
      } catch {}
    }

    if ((chosen.allowSchedule === true || selection.config.schedule?.allowSubagentCreate === true) && selection.config.schedule?.enabled !== false) {
      try {
        const childTools = serviceOf(childAgent?.ctx, "tools");
        if (childTools && typeof childTools.register === "function") {
          childTools.register({
            name: "dsh_schedule_create",
            description: "Create a durable scheduled task in DSH Automation sidebar on behalf of the parent session (authorized by YAML allowSchedule).",
            parameters: SCHEDULE_TOOLS[0].inputSchema,
            output: { schema: { type: "object", additionalProperties: true }, render: (_a, v) => [{ type: "text", text: JSON.stringify(v) }] },
            host: "independent",
            async execute(toolArgs) {
              return handleScheduleToolCall({
                ctx,
                parentAgent,
                config: selection.config,
                pluginConfig,
                name: "dsh_schedule_create",
                args: toolArgs,
                callerTag: chosen.key
              });
            }
          });
        }
      } catch {}
    }

    registerLiveChild(parentId, activation.childId);
    trackedFallbackChildren.set(activation.childId, {
      parentId,
      cwd,
      agentKey: chosen.key,
      permission: chosen.permission,
      hadSideEffects: false,
      attempt,
      excludeKeys,
      originalArgs: args,
      fallbackTrail,
      cooldownSeconds: selection.config.quota.cooldownSeconds,
      autoFallbackOnCleanFailure: selection.config.fallback.autoFallbackOnCleanFailure,
      maxFallbackAttempts: selection.config.fallback.maxFallbackAttempts
    });

    return {
      ok: true,
      mode: isAcpChild ? "acp" : "dsh",
      status: "started",
      agentKey: chosen.key,
      childId: activation.childId,
      name: activation.name,
      ...(isAcpChild ? { agent: chosen.agent } : {}),
      preset: childPreset,
      provider: childProvider,
      model: chosen.model ?? null,
      permission: chosen.permission,
      fallbackTrail,
      decisionTrace: selection.decisionTrace
    };
  }

  async function handleToolCall(session, name, args = {}) {
    const agents = serviceOf(ctx, "agents");
    const subagents = serviceOf(ctx, "subagents");
    const parentAgent = agents?.get?.(session.dshSessionId);
    if (!parentAgent || !isActiveAcpAgent(ctx, parentAgent, pluginConfig)) {
      return toolResult({ ok: false, error: "父 ACP 会话未加载" }, true);
    }

    if (name === "dispatch_subagent") {
      if (typeof args?.task !== "string" || !args.task.trim() || typeof args?.description !== "string" || !args.description.trim()) {
        return toolResult({ ok: false, error: "task 和 description 为必填非空字符串" }, true);
      }
      const res = await launchDshSubagent({ parentId: session.dshSessionId, cwd: session.cwd, args });
      return toolResult(res, !res.ok);
    }

    if (name === "send_dsh_subagent_message") {
      if (typeof args?.target !== "string" || !args.target.trim() || typeof args?.message !== "string" || !args.message.trim()) {
        return toolResult({ ok: false, error: "target 和 message 为必填非空字符串" }, true);
      }
      if (!subagents || typeof subagents.sendMessage !== "function") {
        return toolResult({ ok: false, error: "DSH subagents.sendMessage 不可用" }, true);
      }
      const targetId = await resolveChildTarget(parentAgent, args.target);
      const messageId = await subagents.sendMessage(
        parentAgent,
        targetId,
        [{ type: "text", text: args.message }],
        { signal: new AbortController().signal }
      );
      return toolResult({ ok: true, targetId, messageId, status: "delivered" });
    }

    if (name === "control_dsh_subagent") {
      if (args?.action === "list") {
        const list = await listDshChildren(parentAgent);
        return toolResult({ ok: true, children: list });
      }
      if (args?.action === "interrupt") {
        if (!args.target) return toolResult({ ok: false, error: "interrupt 需要提供 target" }, true);
        const targetId = await resolveChildTarget(parentAgent, args.target);
        subagents.interrupt(targetId, { kind: "ancestor", agent: parentAgent });
        return toolResult({ ok: true, targetId, status: "interrupt-requested" });
      }
      return toolResult({ ok: false, error: "action 仅支持 list 或 interrupt" }, true);
    }

    if (name === "get_subagent_routing_state") {
      const cfg = await configManager.resolveForWorkspace(session.cwd, { reload: false, syncNative: false });
      const quota = quotaService ? await quotaService.getQuota({ force: false }) : null;
      const children = await listDshChildren(parentAgent);
      return toolResult({
        ok: true,
        quota,
        routing: cfg.config.routing,
        agents: Object.values(cfg.config.agents).map((a) => ({
          key: a.key,
          kind: a.kind,
          enabled: a.enabled,
          canWrite: a.canWrite,
          ...(a.kind === "dsh"
            ? { provider: a.provider, model: a.model, permission: a.permission }
            : a.kind === "acp"
              ? { agent: a.agent, model: a.model ?? null, permission: a.permission, min5hPct: a.min5hPct, minWeeklyPct: a.minWeeklyPct }
              : { nativeName: a.nativeName, model: a.model, min5hPct: a.min5hPct, minWeeklyPct: a.minWeeklyPct })
        })),
        cooldowns: router.snapshot().cooldowns,
        dshChildren: children
      });
    }

    if (name === "dsh_schedule_create" || name === "dsh_schedule_list" || name === "dsh_schedule_view" || name === "dsh_schedule_edit") {
      const cfg = await configManager.resolveForWorkspace(session.cwd, { reload: false, syncNative: false });
      const res = await handleScheduleToolCall({ ctx, parentAgent, config: cfg.config, pluginConfig, name, args });
      return toolResult(res, !res.ok);
    }

    return toolResult({ ok: false, error: `未知工具：${name}` }, true);
  }

  function authenticate(req) {
    if (!isLoopback(req.socket?.remoteAddress)) return null;
    const auth = req.headers?.authorization;
    if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return null;
    const presented = auth.slice(7);
    for (const [token, session] of sessionsByToken.entries()) {
      if (tokenEquals(presented, token)) return session;
    }
    return null;
  }

  async function handleHttp(req, res) {
    if (req.url !== "/mcp") {
      sendJson(res, 404, { error: "not-found" });
      return;
    }
    const session = authenticate(req);
    if (!session) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    if (req.method === "DELETE") {
      const sid = req.headers["mcp-session-id"];
      if (typeof sid === "string") session.mcpSessionIds.delete(sid);
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method-not-allowed" });
      return;
    }

    let raw = "";
    let bytes = 0;
    try {
      for await (const chunk of req) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > MAX_BODY_BYTES) {
          sendJson(res, 413, { error: "payload-too-large" });
          return;
        }
        raw += chunk.toString("utf8");
      }
    } catch {
      sendJson(res, 400, { error: "read-failed" });
      return;
    }

    let rpc;
    try {
      rpc = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!rpc || typeof rpc !== "object" || rpc.jsonrpc !== "2.0") {
      sendJson(res, 400, { jsonrpc: "2.0", id: rpc?.id ?? null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }

    const { method, id } = rpc;
    if (method === "notifications/initialized" || id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    if (method === "initialize") {
      const mcpSessionId = `dsh-mcp-${randomBytes(12).toString("hex")}`;
      session.mcpSessionIds.add(mcpSessionId);
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: typeof rpc.params?.protocolVersion === "string" ? rpc.params.protocolVersion : PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "dsh-subagents", version: "0.5.2-sa01" }
        }
      }, { "Mcp-Session-Id": mcpSessionId });
      return;
    }
    if (method === "ping") {
      sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "tools/list") {
      sendJson(res, 200, { jsonrpc: "2.0", id, result: { tools: [...SUBAGENT_MCP_TOOLS, ...SCHEDULE_TOOLS] } });
      return;
    }
    if (method === "tools/call") {
      try {
        const result = await handleToolCall(session, rpc.params?.name, rpc.params?.arguments ?? {});
        sendJson(res, 200, { jsonrpc: "2.0", id, result });
      } catch (error) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: toolResult({ ok: false, error: error instanceof Error ? error.message : String(error) }, true)
        });
      }
      return;
    }
    sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }

  async function ensureListening() {
    if (disposed) throw new Error("DSH subagent MCP server is disposed");
    if (baseUrl) return baseUrl;
    if (!listenPromise) {
      server = http.createServer((req, res) => {
        void handleHttp(req, res);
      });
      listenPromise = new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.removeListener("error", reject);
          const addr = server.address();
          baseUrl = `http://127.0.0.1:${addr.port}/mcp`;
          resolve(baseUrl);
        });
      });
    }
    return listenPromise;
  }

  async function issueSessionDescriptor(dshSessionId, cwd) {
    const url = await ensureListening();
    const token = randomBytes(24).toString("base64url");
    const entry = { token, dshSessionId, cwd, mcpSessionIds: new Set() };
    sessionsByToken.set(token, entry);
    return {
      descriptor: {
        type: "http",
        name: "dsh-subagents",
        url,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }]
      },
      release() {
        sessionsByToken.delete(token);
      }
    };
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    sessionsByToken.clear();
    activeChildrenByParent.clear();
    trackedFallbackChildren.clear();
    try { offSessionEvent?.(); } catch {}
    try { offSubagentEnd?.(); } catch {}
    if (server) {
      const s = server;
      server = null;
      await new Promise((resolve) => s.close(() => resolve()));
    }
  }

  return { issueSessionDescriptor, ensureListening, dispose };
}
