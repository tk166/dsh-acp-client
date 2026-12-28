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

import { createUserMessage } from "@deepseek-ai/dsh-llm";

import { isAcpPreset, isAcpProvider, presetOf } from "../dsh/preset.js";
import { serviceOf } from "../util.js";
import {
  TEAM_TOOL_NAMES,
  TEAM_TOOLS,
  buildAgentTeamContextLines,
  handleTeamToolCall,
  hasAgentTeamsService,
  isAgentTeamEnabled
} from "./dsh-agent-team-mcp.js";
import { SCHEDULE_SYSTEM_APPEND, SCHEDULE_TOOLS, handleScheduleToolCall } from "./dsh-schedule-mcp.js";
import { isQuotaOrRateLimitError, isTransientTimeoutOrUpstreamError } from "./subagent-policy-router.js";
import { orderedRoutingKeys } from "./subagent-yaml-config.js";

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
        complexity: { type: "string", description: 'Task complexity or custom routing tier key from YAML routing (e.g. "low", "medium", "high", "reviewer").' },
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
    description: "List active DSH subagents (with live elapsed/idle health telemetry), interrupt a running/stalled subagent, or hot-switch a DSH subagent's model in-place (preserving conversation context) and optionally resume it.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "interrupt", "switch_model"] },
        target: { type: "string", description: "Required for interrupt and switch_model (subagent name or sessionId)." },
        agentKey: { type: "string", description: "For switch_model: optional YAML kind:dsh agent key whose provider/model/reasoningEffort to switch to." },
        provider: { type: "string", description: "For switch_model: target non-ACP DSH provider id (when agentKey is omitted)." },
        model: { type: "string", description: "For switch_model: target model id (when agentKey is omitted)." },
        reasoningEffort: { type: "string", description: "For switch_model: optional reasoning effort override." },
        interrupt: { type: "boolean", description: "For switch_model: interrupt the child first if currently running (default true)." },
        resumeMessage: { type: "string", description: "For switch_model: optional message to send right after switching models (e.g. '请继续')." }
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

export function buildRoutingSystemAppend(config, options = {}) {
  const proactive = config?.defaults?.proactiveDelegation !== false;
  const lines = [
    "[DSH ACP Runtime Context — applies ONLY inside this DSH ACP session where the `dsh-subagents` MCP server is attached]",
    "",
    "1. Hybrid Subagent Pool (`dsh-subagents` MCP):"
  ];
  const routingParts = [];
  const activeLevels = [];
  for (const level of orderedRoutingKeys(config?.routing)) {
    const list = (config?.routing?.[level] ?? []).filter((key) => config?.agents?.[key]?.enabled !== false);
    if (list.length > 0) {
      routingParts.push(`${level}=[${list.join(" -> ")}]`);
      activeLevels.push(level);
    }
  }
  const hasReviewer = activeLevels.includes("reviewer");

  if (proactive) {
    lines.push(
      "You have access to configured external-API DSH subagents and AGY native subagents via `dsh-subagents`.",
      "Proactively delegate suitable subtasks via `dispatch_subagent` instead of doing everything serially in the main turn when:",
      "- Exploring multiple directories/modules, running broad codebase searches, or auditing logs/configs/tests;",
      "- Two or more independent subtasks can run in parallel (dispatch them concurrently and wait for automatic callbacks);",
      '- Offloading routine exploration/summarization (`complexity: "low"`) to fast/low-cost DSH models helps conserve AGY Gemini 5h/weekly quota and keep your main context clean;',
      '- High-complexity verification, deep analysis, or fallback is needed (`complexity: "high"`);',
      ...(hasReviewer
        ? ['- Code, architecture, spec, or document review is needed (`complexity: "reviewer"`).']
        : []),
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

  if (routingParts.length > 0) {
    lines.push(`Routing order: ${routingParts.join("; ")}.`);
  }

  const tierUnion = (activeLevels.length ? activeLevels : ["low", "medium", "high"])
    .map((level) => JSON.stringify(level))
    .join("|");

  lines.push(
    "Direct `dsh-subagents` MCP invocation (no need to read schema files first):",
    `- Dispatch: call_mcp_tool(ServerName="dsh-subagents", ToolName="dispatch_subagent", Arguments={ task, description, complexity?: ${tierUnion}, needsWrite?: boolean, preferredAgent?: string, name?: string, failedCandidates?: string[] })`,
    '- If result has `mode: "dsh"` or `mode: "acp"`, the subagent is already running in the background (DSH native or native ACP such as Codex/Claude/CodeBuddy): do NOT poll; continue independent work or end your turn and wait for automatic `agent-message` / `subagent-settled` callbacks (watchdog alerts arrive automatically on stall or timeout). Use `send_dsh_subagent_message({ target, message })` for follow-ups and `control_dsh_subagent({ action: "list"|"interrupt"|"switch_model", target?, ... })` to inspect health, stop, or hot-swap a stalled DSH child model in-place without losing context.',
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

  const teamLines = buildAgentTeamContextLines({
    hasAgentTeams: options?.hasAgentTeams === true,
    teamEnabled: options?.teamEnabled === true
  });
  if (teamLines.length > 0) {
    lines.push(...teamLines);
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
  pluginConfig = {},
  watchdogTickMs = 15_000,
  now = () => Date.now()
} = {}) {
  const sessionsByToken = new Map();
  const activeChildrenByParent = new Map();
  const pendingLaunchesByParent = new Map();
  const trackedFallbackChildren = new Map();
  const childHealthById = new Map();
  let watchdogTimer = null;
  let server = null;
  let listenPromise = null;
  let baseUrl = null;
  let disposed = false;

  const MAX_ALERTS_PER_TURN = 3;

  function deliverParentAlert(parentId, childId, text) {
    if (!parentId || !text) return false;
    const agents = serviceOf(ctx, "agents");
    const parentAgent = agents?.get?.(parentId);
    if (!parentAgent || typeof parentAgent.followup !== "function") return false;
    try {
      const msg = createUserMessage({
        content: [{ type: "text", text }],
        source: {
          kind: "agent-message",
          form: "watchdog",
          senderSessionId: childId ?? parentId
        }
      });
      parentAgent.followup(msg);
      return true;
    } catch {
      return false;
    }
  }

  function formatChildLabel(health) {
    const idPart = health.name || health.childId;
    const modelPart = health.provider && health.model
      ? `${health.provider}/${health.model}`
      : (health.provider || health.agentKey || health.kind);
    return `${idPart} (${health.agentKey} · ${modelPart})`;
  }

  function hasRunningHealthChild() {
    for (const h of childHealthById.values()) {
      if (h.running) return true;
    }
    return false;
  }

  function stopWatchdogIfIdle() {
    if (watchdogTimer && !hasRunningHealthChild()) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  }

  function tickWatchdog() {
    if (disposed) {
      stopWatchdogIfIdle();
      return;
    }
    const t = now();
    let anyRunning = false;
    for (const health of childHealthById.values()) {
      if (!health.running) continue;
      anyRunning = true;

      const idleMs = Math.max(0, t - health.lastActivityAt);
      const turnElapsedMs = Math.max(0, t - health.turnStartedAt);
      const stallMs = health.stallSeconds > 0 ? health.stallSeconds * 1000 : 0;
      const maxTurnMs = health.maxTurnSeconds > 0 ? health.maxTurnSeconds * 1000 : 0;
      const inFlightTools = health.activeToolCalls.size;

      if (
        stallMs > 0
        && inFlightTools === 0
        && idleMs >= stallMs
        && health.totalTurnAlerts < MAX_ALERTS_PER_TURN
        && (health.stallAlertCount === 0 || (t - health.lastStallAlertAt) >= stallMs)
      ) {
        health.stallAlertCount += 1;
        health.totalTurnAlerts += 1;
        health.lastStallAlertAt = t;
        const idleSec = Math.round(idleMs / 1000);
        const elapsedSec = Math.round(turnElapsedMs / 1000);
        const actionHint = health.kind === "dsh"
          ? '可调用 control_dsh_subagent({ action: "switch_model", target, provider, model, resumeMessage: "请继续" }) 原地换模型续跑（保留已读上下文），或 interrupt 后重派。'
          : '可调用 control_dsh_subagent({ action: "interrupt", target }) 中断后重派或切换候选。';
        deliverParentAlert(
          health.parentId,
          health.childId,
          `[DSH 子 Agent 卡死预警 #${health.stallAlertCount}] ${formatChildLabel(health)} 已连续 ${idleSec}s 无任何流式输出或事件（本轮已耗时 ${elapsedSec}s，最后事件: ${health.lastEventType || "started"}）。\n${actionHint}`
        );
      } else if (
        maxTurnMs > 0
        && turnElapsedMs >= maxTurnMs
        && !health.maxTurnAlertSent
        && health.totalTurnAlerts < MAX_ALERTS_PER_TURN
      ) {
        health.maxTurnAlertSent = true;
        health.totalTurnAlerts += 1;
        const elapsedSec = Math.round(turnElapsedMs / 1000);
        const toolNote = inFlightTools > 0 ? `，当前有 ${inFlightTools} 个工具执行中` : "";
        deliverParentAlert(
          health.parentId,
          health.childId,
          `[DSH 子 Agent 长耗时提醒] ${formatChildLabel(health)} 本轮已持续运行 ${elapsedSec}s（阈值 ${health.maxTurnSeconds}s${toolNote}，最后事件: ${health.lastEventType || "started"}）。可调用 control_dsh_subagent({ action: "list" }) 查看状态或视情况介入。`
        );
      }
    }
    if (!anyRunning) stopWatchdogIfIdle();
  }

  function ensureWatchdog() {
    if (disposed || watchdogTimer) return;
    const interval = Math.max(20, Math.min(60_000, Number(watchdogTickMs) || 15_000));
    watchdogTimer = setInterval(tickWatchdog, interval);
    watchdogTimer.unref?.();
  }

  function emitChildErrorAlert(health, { errorCode = "", diagnostic = "" } = {}) {
    if (!health) return;
    const t = now();
    const detail = compactText(diagnostic || errorCode || "unknown error", 240);
    health.lastError = { code: errorCode || undefined, message: detail, at: t };
    if (health.turnErrorAlertSent) {
      return;
    }
    health.turnErrorAlertSent = true;
    const hint = health.kind === "dsh"
      ? (health.hadProgress
          ? '该子 Agent 已积累上下文，建议直接用 control_dsh_subagent({ action: "switch_model", target, provider, model, resumeMessage: "请继续" }) 原地换模型续跑，或用 send_dsh_subagent_message 重试。'
          : '可调用 control_dsh_subagent({ action: "switch_model", ... }) 换模型续跑，或调用 dispatch_subagent 传入 failedCandidates 换候选重派。')
      : '可调用 dispatch_subagent 传入 failedCandidates 换候选重派。';
    deliverParentAlert(
      health.parentId,
      health.childId,
      `[DSH 子 Agent 运行异常] ${formatChildLabel(health)} 发生错误${errorCode ? ` (${errorCode})` : ""}：${detail}\n${hint}`
    );
  }

  function countLiveChildren(parentId) {
    return (activeChildrenByParent.get(parentId)?.size ?? 0) + (pendingLaunchesByParent.get(parentId) ?? 0);
  }

  function reserveLaunchSlot(parentId) {
    pendingLaunchesByParent.set(parentId, (pendingLaunchesByParent.get(parentId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (pendingLaunchesByParent.get(parentId) ?? 1) - 1;
      if (next <= 0) pendingLaunchesByParent.delete(parentId);
      else pendingLaunchesByParent.set(parentId, next);
    };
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

  function canCleanAutoFallback(tracked, health, errObj) {
    if (!tracked || !tracked.autoFallbackOnCleanFailure) return false;
    if (tracked.attempt >= tracked.maxFallbackAttempts) return false;
    if (tracked.hadSideEffects && tracked.permission !== "read-only") return false;
    const isQuotaErr = isQuotaOrRateLimitError(errObj);
    const isTransientErr = isTransientTimeoutOrUpstreamError(errObj);
    if (!isQuotaErr && !isTransientErr) return false;
    if (health?.hadProgress && isTransientErr) return false;
    return true;
  }

  const offAssistantStream = ctx?.on?.("agent/assistant-stream", (payload) => {
    const childId = payload?.agent?.id;
    const health = childId ? childHealthById.get(childId) : undefined;
    if (!health) return;
    health.lastActivityAt = now();
    health.lastEventType = `assistant/stream:${payload?.frame?.kind ?? "chunk"}`;
    health.stallAlertCount = 0;
  }, { global: true });

  const offAgentError = ctx?.on?.("agent/error", (payload) => {
    const childId = payload?.agent?.id;
    const health = childId ? childHealthById.get(childId) : undefined;
    if (!health) return;
    const err = payload?.error;
    const errorCode = typeof err?.code === "string" ? err.code : "";
    const diagnostic = typeof err?.message === "string" ? err.message : String(err ?? "");
    health.lastActivityAt = now();
    health.lastEventType = "agent/error";
    health.lastError = { code: errorCode || undefined, message: compactText(diagnostic, 240), at: now() };
    const tracked = trackedFallbackChildren.get(childId);
    if (!canCleanAutoFallback(tracked, health, { code: errorCode, message: diagnostic })) {
      emitChildErrorAlert(health, { errorCode, diagnostic });
    }
  }, { global: true });

  const offAgentDisposed = ctx?.on?.("agent/disposed", (payload) => {
    const childId = payload?.agent?.id;
    if (!childId) return;
    const health = childHealthById.get(childId);
    if (health) {
      health.running = false;
      unregisterLiveChild(health.parentId, childId);
      childHealthById.delete(childId);
      stopWatchdogIfIdle();
    }
  }, { global: true });

  const offSessionEvent = ctx?.on?.("session/event", (session, event) => {
    const childId = session?.id;
    if (!childId || !event) return;
    const tracked = trackedFallbackChildren.get(childId);
    const health = childHealthById.get(childId);
    if (!tracked && !health) return;
    const t = now();
    if (health) {
      health.lastActivityAt = t;
      health.lastEventType = event.type;
      if (event.type === "turn/start") {
        health.running = true;
        health.turnStartedAt = t;
        health.stallAlertCount = 0;
        health.totalTurnAlerts = 0;
        health.lastStallAlertAt = 0;
        health.maxTurnAlertSent = false;
        health.turnErrorAlertSent = false;
        health.activeToolCalls.clear();
        health.lastError = null;
        ensureWatchdog();
      } else if (event.type === "tool/call") {
        health.hadProgress = true;
        health.stallAlertCount = 0;
        const callId = String(event.data?.id ?? event.data?.callId ?? event.data?.call?.id ?? `call-${t}-${health.activeToolCalls.size}`);
        health.activeToolCalls.add(callId);
      } else if (event.type === "tool/result") {
        health.hadProgress = true;
        health.stallAlertCount = 0;
        const callId = String(event.data?.id ?? event.data?.callId ?? event.data?.call?.id ?? "");
        if (callId && health.activeToolCalls.has(callId)) {
          health.activeToolCalls.delete(callId);
        } else if (health.activeToolCalls.size > 0) {
          const first = health.activeToolCalls.values().next().value;
          health.activeToolCalls.delete(first);
        }
      } else if (event.type === "assistant/message") {
        health.hadProgress = true;
        health.stallAlertCount = 0;
      } else if (event.type === "turn/end") {
        health.running = false;
        health.stallAlertCount = 0;
        health.activeToolCalls.clear();
        stopWatchdogIfIdle();
        const reason = event.data?.reason;
        if (reason?.kind === "error") {
          const nested = reason.error && typeof reason.error === "object" ? reason.error : null;
          const errorCode = typeof nested?.code === "string"
            ? nested.code
            : (typeof reason.code === "string" ? reason.code : "");
          const diagnostic = typeof nested?.message === "string"
            ? nested.message
            : (typeof reason.message === "string"
              ? reason.message
              : (typeof reason.diagnostic === "string" ? reason.diagnostic : ""));
          if (!canCleanAutoFallback(tracked, health, { code: errorCode, message: diagnostic }) && (diagnostic || errorCode)) {
            emitChildErrorAlert(health, { errorCode, diagnostic });
          }
        }
      }
    }
    if (tracked && event.type === "tool/call") {
      const name = String(event.data?.name ?? event.data?.call?.name ?? "");
      if (MUTATING_TOOL_RE.test(name)) tracked.hadSideEffects = true;
    }
  }, { global: true });

  function handleChildTerminal(childId, { stopReason = "", diagnostic = "", errorCode = "" } = {}) {
    if (!childId) return;
    const tracked = trackedFallbackChildren.get(childId);
    const health = childHealthById.get(childId);
    if (health) {
      health.running = false;
      health.lastActivityAt = now();
      stopWatchdogIfIdle();
    }
    if (!tracked) return;
    trackedFallbackChildren.delete(childId);
    unregisterLiveChild(tracked.parentId, childId);

    const errText = String(diagnostic || "");
    const errObj = { code: errorCode, message: errText, diagnostic: errText };
    const isQuotaErr = isQuotaOrRateLimitError(errObj);
    const isTransientErr = isTransientTimeoutOrUpstreamError(errObj);
    const isErrorStop = stopReason === "error" || isQuotaErr || isTransientErr;
    if (!isErrorStop) return;

    if (!isQuotaErr && !isTransientErr) {
      if (health && (errText || errorCode)) {
        emitChildErrorAlert(health, { errorCode, diagnostic: errText });
      }
      return;
    }

    const cooldownSec = isQuotaErr
      ? tracked.cooldownSeconds
      : Math.min(tracked.cooldownSeconds, 60);
    router.markCooldown(
      tracked.agentKey,
      errText || (isQuotaErr ? "subagent-quota-or-rate-limit" : "subagent-timeout-or-upstream"),
      cooldownSec
    );

    const canCleanFallback = canCleanAutoFallback(tracked, health, errObj);
    if (!canCleanFallback) {
      if (health) {
        emitChildErrorAlert(health, {
          errorCode: errorCode || (isQuotaErr ? "QUOTA_OR_RATE_LIMIT" : "TIMEOUT"),
          diagnostic: errText || (isQuotaErr ? "quota/rate-limit" : "request timed out")
        });
      }
      return;
    }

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
        fallbackTrail: [...tracked.fallbackTrail, { from: tracked.agentKey, reason: errText || (isQuotaErr ? "quota-or-rate-limit" : "timeout-or-upstream") }]
      }).then((res) => {
        if (!res?.ok && health) {
          emitChildErrorAlert(health, {
            errorCode: errorCode || (isQuotaErr ? "QUOTA_OR_RATE_LIMIT" : "TIMEOUT"),
            diagnostic: `${errText || "request failed"}（自动回落无可用候选）`
          });
        }
      }).catch(() => {
        if (health) {
          emitChildErrorAlert(health, {
            errorCode: errorCode || "FALLBACK_ERROR",
            diagnostic: errText || "automatic fallback failed"
          });
        }
      });
    });
  }

  const offSubagentEnd = ctx?.on?.("subagent/end", (info) => {
    const childId = info?.id;
    if (!childId) return;
    const tracked = trackedFallbackChildren.get(childId);
    if (!tracked) return;
    const terminal = info?.result ?? info;
    const stopReason = terminal?.stopReason ?? info?.stopReason ?? "";
    const diagnostic = terminal?.diagnostic ?? terminal?.error?.message ?? "";
    const errorCode = terminal?.error?.code ?? "";
    // If `activation.result` is being awaited for this child, wait for it on error
    // because DSH 0.3/0.4 `subagent/end` omits `diagnostic`/`error` details.
    if (tracked.awaitingActivationResult && stopReason === "error" && !diagnostic && !errorCode) {
      return;
    }
    handleChildTerminal(childId, { stopReason, diagnostic, errorCode });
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
      const health = childHealthById.get(id);
      const t = now();
      const liveAgent = serviceOf(ctx, "agents")?.get?.(id);
      const currentSel = (() => { try { return liveAgent?.model?.current?.(); } catch { return undefined; } })();
      const elapsedSeconds = health ? Math.max(0, Math.round((t - health.turnStartedAt) / 1000)) : undefined;
      const idleSeconds = health ? Math.max(0, Math.round((t - health.lastActivityAt) / 1000)) : undefined;
      const stalled = Boolean(
        running
        && health
        && health.activeToolCalls.size === 0
        && health.stallSeconds > 0
        && idleSeconds !== undefined
        && idleSeconds >= health.stallSeconds
      );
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
        ...(currentSel?.provider || health?.provider || typeof row.provider === "string"
          ? { provider: currentSel?.provider ?? health?.provider ?? row.provider }
          : {}),
        ...(currentSel?.model || health?.model ? { model: currentSel?.model ?? health?.model } : {}),
        ...(currentSel?.reasoningEffort || health?.reasoningEffort
          ? { reasoningEffort: currentSel?.reasoningEffort ?? health?.reasoningEffort }
          : {}),
        ...(running && elapsedSeconds !== undefined ? { elapsedSeconds } : {}),
        ...(running && idleSeconds !== undefined ? { idleSeconds } : {}),
        ...(running && health?.activeToolCalls?.size ? { activeTools: health.activeToolCalls.size } : {}),
        ...(health?.lastEventType ? { lastEventType: health.lastEventType } : {}),
        ...(stalled ? { stalled: true } : {}),
        ...(health?.lastError ? { lastError: health.lastError } : {}),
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

    const releaseLaunchSlot = reserveLaunchSlot(parentId);
    let activation;
    let childPreset;
    let childProvider;
    let effectiveEffort;
    try {
      // Prompt injection is controlled solely by the main agent (`args.task`); static YAML instructions are ignored.
      const promptText = args.task;
      childPreset = isAcpChild ? chosen.agent : chosen.preset;
      childProvider = isAcpChild ? chosen.agent : chosen.provider;
      effectiveEffort = chosen.reasoningEffort;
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
      activation = await subagents.startActivation({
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
    } finally {
      releaseLaunchSlot();
    }

    const childAgent = agents.get(activation.childId);
    if (chosen.permission && chosen.permission !== "inherit") {
      const permPresets = serviceOf(ctx, "permissionPresets");
      if (childAgent?.session && typeof permPresets?.set === "function") {
        try {
          permPresets.set(childAgent.session, chosen.permission);
        } catch (err) {
          const permErr = err instanceof Error ? err.message : String(err);
          try {
            if (typeof subagents.interrupt === "function") {
              await subagents.interrupt(activation.childId, { kind: "ancestor", agent: parentAgent });
            }
          } catch {}
          return {
            ok: false,
            error: `Failed to apply requested permission "${chosen.permission}" to child ${activation.childId}: ${permErr}`,
            childId: activation.childId
          };
        }
      }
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
    const startTs = now();
    childHealthById.set(activation.childId, {
      childId: activation.childId,
      parentId,
      name: activation.name || (typeof args.name === "string" ? args.name.trim() : "") || activation.childId,
      agentKey: chosen.key,
      kind: isAcpChild ? "acp" : "dsh",
      provider: childProvider,
      model: chosen.model ?? null,
      reasoningEffort: effectiveEffort ?? null,
      startedAt: startTs,
      turnStartedAt: startTs,
      lastActivityAt: startTs,
      lastEventType: "started",
      running: true,
      hadProgress: false,
      activeToolCalls: new Set(),
      stallAlertCount: 0,
      totalTurnAlerts: 0,
      lastStallAlertAt: 0,
      maxTurnAlertSent: false,
      turnErrorAlertSent: false,
      lastError: null,
      stallSeconds: selection.config.defaults.subagentStallSeconds ?? 180,
      maxTurnSeconds: selection.config.defaults.subagentMaxTurnSeconds ?? 900
    });
    ensureWatchdog();
    const hasActivationResult = Boolean(activation?.result && typeof activation.result.then === "function");
    trackedFallbackChildren.set(activation.childId, {
      parentId,
      cwd,
      agentKey: chosen.key,
      permission: chosen.permission,
      hadSideEffects: false,
      awaitingActivationResult: hasActivationResult,
      attempt,
      excludeKeys,
      originalArgs: args,
      fallbackTrail,
      cooldownSeconds: selection.config.quota.cooldownSeconds,
      autoFallbackOnCleanFailure: selection.config.fallback.autoFallbackOnCleanFailure,
      maxFallbackAttempts: selection.config.fallback.maxFallbackAttempts
    });

    if (hasActivationResult) {
      activation.result.then(
        (res) => {
          handleChildTerminal(activation.childId, {
            stopReason: res?.stopReason ?? "",
            diagnostic: res?.diagnostic ?? res?.error?.message ?? "",
            errorCode: res?.error?.code ?? ""
          });
        },
        (err) => {
          handleChildTerminal(activation.childId, {
            stopReason: "error",
            diagnostic: err?.message ?? String(err ?? ""),
            errorCode: err?.code ?? ""
          });
        }
      );
    }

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
      const health = childHealthById.get(targetId);
      if (health) {
        const t = now();
        health.running = true;
        health.turnStartedAt = t;
        health.lastActivityAt = t;
        health.lastEventType = "followup/sent";
        health.stallAlertCount = 0;
        health.totalTurnAlerts = 0;
        health.lastStallAlertAt = 0;
        health.maxTurnAlertSent = false;
        health.turnErrorAlertSent = false;
        health.activeToolCalls.clear();
        health.lastError = null;
        ensureWatchdog();
      }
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
        if (targetId === parentAgent.id) {
          return toolResult({ ok: false, error: "不能中断父会话本身" }, true);
        }
        subagents.interrupt(targetId, { kind: "ancestor", agent: parentAgent });
        const health = childHealthById.get(targetId);
        if (health) {
          health.running = false;
          health.lastEventType = "interrupted";
          stopWatchdogIfIdle();
        }
        return toolResult({ ok: true, targetId, status: "interrupt-requested" });
      }
      if (args?.action === "switch_model") {
        if (!args.target) return toolResult({ ok: false, error: "switch_model 需要提供 target" }, true);
        const targetId = await resolveChildTarget(parentAgent, args.target);
        if (targetId === parentAgent.id) {
          return toolResult({ ok: false, error: "不能对父会话本身执行 switch_model" }, true);
        }
        const ownedByHealth = childHealthById.get(targetId)?.parentId === parentAgent.id;
        const treeChildren = await listDshChildren(parentAgent);
        const treeRow = treeChildren.find((c) => c.id === targetId);
        if (!ownedByHealth && !treeRow) {
          return toolResult({ ok: false, error: `目标 ${args.target} 不是当前会话的子 Agent` }, true);
        }
        const childAgent = agents.get(targetId);
        if (!childAgent || typeof childAgent.model?.select !== "function") {
          return toolResult({ ok: false, error: `子 Agent ${args.target} 未加载或不支持原地切换模型` }, true);
        }
        if (isActiveAcpAgent(ctx, childAgent, pluginConfig)) {
          return toolResult({ ok: false, error: "switch_model 仅支持 DSH 原生子 Agent（ACP 子进程不支持原地热切模型）" }, true);
        }

        let nextProvider = typeof args.provider === "string" ? args.provider.trim() : "";
        let nextModel = typeof args.model === "string" ? args.model.trim() : "";
        let nextEffort = typeof args.reasoningEffort === "string" && args.reasoningEffort.trim()
          ? args.reasoningEffort.trim()
          : undefined;
        let nextAgentKey = typeof args.agentKey === "string" ? args.agentKey.trim() : "";

        if (nextAgentKey) {
          const cfg = await configManager.resolveForWorkspace(session.cwd, { reload: false, syncNative: false });
          const entry = cfg.config.agents[nextAgentKey];
          if (!entry) {
            return toolResult({ ok: false, error: `subagents.yaml 中未找到角色：${nextAgentKey}` }, true);
          }
          if (entry.kind !== "dsh") {
            return toolResult({ ok: false, error: `角色 ${nextAgentKey} 类型为 ${entry.kind}，原地切换仅支持 kind: dsh 角色` }, true);
          }
          nextProvider = entry.provider;
          nextModel = entry.model;
          if (nextEffort === undefined && entry.reasoningEffort) nextEffort = entry.reasoningEffort;
        }
        if (!nextProvider || !nextModel) {
          return toolResult({ ok: false, error: "switch_model 需要提供 agentKey，或同时提供 provider 与 model" }, true);
        }
        if (isAcpProvider(nextProvider, pluginConfig)) {
          return toolResult({ ok: false, error: `provider ${nextProvider} 为 ACP 提供方，不能原地热切到 DSH 子 Agent` }, true);
        }

        const health = childHealthById.get(targetId);
        const childWasRunning = Boolean(health?.running || treeRow?.status === "running" || treeRow?.activity === "running");
        let interrupted = false;
        if (args.interrupt !== false && childWasRunning) {
          if (typeof subagents?.interrupt !== "function") {
            return toolResult({ ok: false, error: "子 Agent 正在运行且 subagents.interrupt 不可用，无法安全切换模型" }, true);
          }
          try {
            subagents.interrupt(targetId, { kind: "ancestor", agent: parentAgent });
            interrupted = true;
          } catch (err) {
            return toolResult({
              ok: false,
              error: `中断运行中子 Agent 失败：${err instanceof Error ? err.message : String(err)}`
            }, true);
          }
        }

        const prevSelection = (() => { try { return childAgent.model.current?.(); } catch { return undefined; } })();
        childAgent.model.select({
          provider: nextProvider,
          model: nextModel,
          ...(nextEffort ? { reasoningEffort: nextEffort } : {})
        });

        const t = now();
        if (health) {
          if (nextAgentKey) health.agentKey = nextAgentKey;
          health.provider = nextProvider;
          health.model = nextModel;
          health.reasoningEffort = nextEffort ?? null;
          health.lastActivityAt = t;
          health.lastEventType = "model/switched";
          health.stallAlertCount = 0;
          health.totalTurnAlerts = 0;
          health.lastStallAlertAt = 0;
          health.maxTurnAlertSent = false;
          health.turnErrorAlertSent = false;
          health.activeToolCalls.clear();
          health.lastError = null;
          if (interrupted) health.running = false;
        }

        let messageId;
        const resumeMsg = typeof args.resumeMessage === "string" ? args.resumeMessage.trim() : "";
        if (resumeMsg && typeof subagents?.sendMessage === "function") {
          messageId = await subagents.sendMessage(
            parentAgent,
            targetId,
            [{ type: "text", text: resumeMsg }],
            { signal: new AbortController().signal }
          );
          if (health) {
            health.running = true;
            health.turnStartedAt = now();
            health.lastActivityAt = health.turnStartedAt;
            health.lastEventType = "followup/resumed";
            ensureWatchdog();
          }
        } else {
          stopWatchdogIfIdle();
        }

        const switchStatus = messageId
          ? (interrupted ? "switched-and-resume-queued" : "switched-and-resumed")
          : "switched";
        return toolResult({
          ok: true,
          targetId,
          status: switchStatus,
          interrupted,
          previous: prevSelection ?? null,
          current: {
            provider: nextProvider,
            model: nextModel,
            ...(nextEffort ? { reasoningEffort: nextEffort } : {})
          },
          ...(messageId ? { messageId } : {})
        });
      }
      return toolResult({ ok: false, error: "action 仅支持 list、interrupt 或 switch_model" }, true);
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
        agentTeams: {
          available: hasAgentTeamsService(ctx),
          enabled: isAgentTeamEnabled(ctx, parentAgent)
        },
        dshChildren: children
      });
    }

    if (name === "dsh_schedule_create" || name === "dsh_schedule_list" || name === "dsh_schedule_view" || name === "dsh_schedule_edit") {
      const cfg = await configManager.resolveForWorkspace(session.cwd, { reload: false, syncNative: false });
      const res = await handleScheduleToolCall({ ctx, parentAgent, config: cfg.config, pluginConfig, name, args });
      return toolResult(res, !res.ok);
    }

    if (TEAM_TOOL_NAMES.includes(name)) {
      const res = await handleTeamToolCall({ ctx, parentAgent, name, args });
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
      const tools = [
        ...SUBAGENT_MCP_TOOLS,
        ...SCHEDULE_TOOLS,
        ...(hasAgentTeamsService(ctx) ? TEAM_TOOLS : [])
      ];
      sendJson(res, 200, { jsonrpc: "2.0", id, result: { tools } });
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
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    sessionsByToken.clear();
    activeChildrenByParent.clear();
    trackedFallbackChildren.clear();
    childHealthById.clear();
    try { offAssistantStream?.(); } catch {}
    try { offAgentError?.(); } catch {}
    try { offAgentDisposed?.(); } catch {}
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
