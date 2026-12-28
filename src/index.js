/**
 * Cordis plugin entry for `dsh-acp-client`.
 *
 * Notice what is intentionally ABSENT compared to legacy ACP plugins:
 * - No fake `ctx.subagents.registerProvider` / `startActivation` dual state machine.
 *   Child sessions are mirrored purely as official v3 descriptor + v1 catalog Session facts.
 */

import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";

import { AcpDirector } from "./dsh/director.js";
import { AcpLlmAdapter } from "./dsh/adapter.js";
import { BUILTIN_AGENTS, listAgents } from "./dsh/agents.js";
import { AcpCommandStore, createCommandCacheStore, guardNativeCommands } from "./dsh/commands.js";
import { ModelCatalog, createCatalogCacheStore, formatCatalogFailure, logCatalogFailure, refreshCwd } from "./dsh/models.js";
import {
  AGENT_PRESET_SETTINGS_NS,
  bindPresetModelWatch,
  filterSessionCatalog,
  guardAcpCompaction,
  guardAgentModelSelect,
  guardDefaultPresetResolution,
  isAcpPreset,
  pickOrdinaryFromCtx,
  pickSelectionInScope,
  presetOf,
  reconcileDefaultPreset,
  scopeForPreset,
  workspaceOf
} from "./dsh/preset.js";
import {
  AGENTS_PATH,
  COMMANDS_PATH,
  PREWARM_PATH,
  PRESETS_PATH,
  createPresetsRoute,
  LIVE_STATS_PATH,
  MODELS_REFRESH_PATH,
  UPDATES_APPLY_PATH,
  UPDATES_CHECK_PATH,
  UPDATES_PATH,
  createAgentsRoute,
  createCommandsRoute,
  createLiveStatsRoute,
  createModelsRefreshRoute,
  createPrewarmRoute,
  createUpdatesApplyRoute,
  createUpdatesCheckRoute,
  createUpdatesRoute
} from "./dsh/routes.js";
import { AcpUpdater } from "./dsh/updater.js";
import { ensureAcpJobController } from "./dsh/background-jobs.js";
import {
  QUOTA_STATUS_PATH,
  createQuotaRoute,
  createSnapshotStore as createQuotaSnapshotStore,
  destroyProxyAgents,
  migrateGlmApiKey
} from "./quota/index.js";
import {
  QUOTA_COMPAT_PATH,
  createCompatQuotaRoute,
  createCompatQuotaService
} from "./quota/compat-route.js";
import {
  CONTINUATION_PATH,
  createContinuationForkGuard,
  createContinuationRoute
} from "./features/continuation-server.js";
import { bindContinuationCompactionRouting } from "./features/compaction-routing.js";
import {
  SUBAGENT_CONFIG_PATH,
  createAgentConfigRoute
} from "./features/subagent-config-server.js";
import {
  YAML_CONFIG_PATH,
  createSubagentConfigManager,
  createYamlConfigRoute
} from "./features/subagent-yaml-config.js";
import { createSubagentPolicyRouter } from "./features/subagent-policy-router.js";
import {
  hasAgentTeamsService,
  isAgentTeamEnabled
} from "./features/dsh-agent-team-mcp.js";
import {
  buildRoutingSystemAppend,
  createDshSubagentMcpServer
} from "./features/dsh-subagent-mcp.js";
import {
  SUBAGENTS_PATH,
  createSubagentsRoute
} from "./features/subagents-server.js";
import { bindSteerCallbackRelay } from "./features/steer-relay.js";
import {
  WORKER_CLEANUP_PATH,
  createWorkerCleanupRoute
} from "./features/worker-cleanup-server.js";
import {
  TurnRegistry,
  cleanupAcpTurn,
  createAcpToolExecutor,
  createAcpToolRegistry,
  markRootRegistryAgent
} from "./dsh/tool-executor.js";
import { createSessionStore, resolveSessionStorePath } from "./protocol/session-store.js";
import { isHarnessSnapshot } from "./dsh/prompt.js";
import { serviceOf, trimmed } from "./util.js";

export const name = "dsh-acp-client";

const RUNTIME_KEY = Symbol.for("dsh-acp-client.runtime.v1");
const CORDIS_ROOT = Symbol.for("cordis.root");
const RELOAD_GRACE_MS = 3000;

// Cordis 4.2 (DSH 0.3) moved the root context from string property `ctx.root`
// to `ctx[Context.root]` (`Symbol.for("cordis.root")`); reading the old string
// property throws "cannot get property \"root\" without inject". Probe the
// symbol first so cross-reload runtime sharing works on 0.3, then fall back to
// `ctx.root` for 0.2.
function rootOf(ctx) {
  if (!ctx || typeof ctx !== "object") return undefined;
  try {
    const symRoot = ctx[CORDIS_ROOT];
    if (symRoot && typeof symRoot === "object") return symRoot;
  } catch {}
  try {
    const root = ctx.root;
    if (root && typeof root === "object") return root;
  } catch {}
  return undefined;
}

function runtimeHostOf(ctx) {
  if (ctx && typeof ctx === "object") {
    const root = rootOf(ctx);
    if (root !== undefined) return root;
    return ctx;
  }
  return globalThis;
}

const BUILTIN_RUNTIME_KEY = BUILTIN_AGENTS.map((a) => a.id).join(",");

function acquireRuntime(ctx, config) {
  const host = runtimeHostOf(ctx);
  let runtime = host[RUNTIME_KEY];
  const sessionStorePath = resolveSessionStorePath(config?.sessionStoreFile);
  if (runtime && runtime.director && runtime.turnRegistry && runtime.builtinKey === BUILTIN_RUNTIME_KEY) {
    if (runtime.detachTimer != null) { clearTimeout(runtime.detachTimer); runtime.detachTimer = null; }
    runtime.finalized = false;
    if (runtime.onFinalize) runtime.onFinalize.clear();
    runtime.director.updateConfig(config);
    if (runtime.director.sessionStore?.path !== sessionStorePath) {
      const nextStore = createSessionStore({ path: sessionStorePath });
      if (typeof runtime.director.setSessionStore === "function") {
        runtime.director.setSessionStore(nextStore);
      } else {
        runtime.director.sessionStore = nextStore;
      }
    }
    runtime.director.isSessionActive = (sid) => runtime.turnRegistry.get(sid) !== undefined;
    for (const turn of runtime.turnRegistry.turns.values()) {
      if (turn && typeof turn === "object") turn.ctx = ctx;
    }
    if (!runtime.boundAgents) runtime.boundAgents = new WeakSet();
    if (!runtime.commandStore) {
      runtime.commandStore = new AcpCommandStore({
        cache: createCommandCacheStore(),
        loader: (cwd, agentId, opts) => runtime.director.fetchCommands(cwd, agentId, opts)
      });
    }
    if (!runtime.updater || runtime.updater._disposed) {
      runtime.updater = new AcpUpdater({ config, director: runtime.director });
    }
    runtime.owners += 1;
    return { host, runtime };
  }
  if (runtime) {
    if (runtime.detachTimer != null) { clearTimeout(runtime.detachTimer); runtime.detachTimer = null; }
    if (runtime.onExit) { try { process.removeListener("exit", runtime.onExit); } catch {} runtime.onExit = null; }
    try { runtime.updater?.dispose(); } catch {}
    try { destroyProxyAgents(); } catch {}
    try { runtime.commandStore?.dispose(); } catch {}
    try { runtime.turnRegistry?.clear(); } catch {}
    try { runtime.director?.dispose(); } catch {}
  }
  const turnRegistry = new TurnRegistry();
  const director = new AcpDirector(config, {
    sessionStore: createSessionStore({ path: sessionStorePath }),
    isSessionActive: (sid) => turnRegistry.get(sid) !== undefined
  });
  const commandStore = new AcpCommandStore({
    cache: createCommandCacheStore(),
    loader: (cwd, agentId, opts) => director.fetchCommands(cwd, agentId, opts)
  });
  const updater = new AcpUpdater({ config, director });
  const boundAgents = new WeakSet();
  const onExit = () => { try { director.dispose({ immediate: true }); } catch {} };
  try { process.once("exit", onExit); } catch {}
  runtime = {
    builtinKey: BUILTIN_RUNTIME_KEY,
    director,
    turnRegistry,
    commandStore,
    updater,
    boundAgents,
    owners: 1,
    detachTimer: null,
    finalized: false,
    onFinalize: new Set(),
    onExit
  };
  host[RUNTIME_KEY] = runtime;
  return { host, runtime };
}

function releaseRuntime(host, runtime, graceMs = RELOAD_GRACE_MS) {
  if (!runtime) return;
  runtime.owners = Math.max(0, (runtime.owners || 1) - 1);
  if (runtime.owners > 0) return;
  const destroy = () => {
    runtime.detachTimer = null;
    if (runtime.owners > 0) return;
    runtime.finalized = true;
    if (host && host[RUNTIME_KEY] === runtime) { try { delete host[RUNTIME_KEY]; } catch {} }
    if (runtime.onExit) { try { process.removeListener("exit", runtime.onExit); } catch {} runtime.onExit = null; }
    try { runtime.updater?.dispose(); } catch {}
    try { destroyProxyAgents(); } catch {}
    try { runtime.commandStore?.dispose(); } catch {}
    try { runtime.turnRegistry.clear(); } catch {}
    try { runtime.director.dispose(); } catch {}
    if (runtime.onFinalize) {
      const hooks = [...runtime.onFinalize];
      runtime.onFinalize.clear();
      for (const fn of hooks) { try { fn(); } catch {} }
    }
  };
  if (graceMs <= 0) { destroy(); return; }
  if (runtime.detachTimer != null) clearTimeout(runtime.detachTimer);
  runtime.detachTimer = setTimeout(destroy, graceMs);
  if (typeof runtime.detachTimer.unref === "function") runtime.detachTimer.unref();
}

// Log once if neither the DSH <=0.2 `setExecutor` seam nor the DSH 0.3+
// per-agent `setRoot` seam can be installed on an ACP agent.
let toolSeamWarned = false;
function warnToolSeamMissing(rootCtx, detail) {
  if (toolSeamWarned) return;
  toolSeamWarned = true;
  const message = `dsh-acp-client: ${detail}. ACP 预设仍可打开，但这些会话里的工具调用不再交给 ACP CLI 执行。`;
  try {
    const logger = rootCtx && rootCtx.logger;
    if (logger && typeof logger.warn === "function") { logger.warn(message); return; }
  } catch {}
  try { console.warn(message); } catch {}
}

function bindAcpToolExecutor(agent, preset, { boundAgents, turnRegistry, rootCtx, config }) {
  if (!agent || !isAcpPreset(preset, config) || boundAgents.has(agent)) return undefined;
  const agentCtx = agent.ctx;
  if (!agentCtx || typeof agentCtx !== "object") return undefined;
  boundAgents.add(agent);
  const disposers = [];
  let installDisposers = [];
  let disposed = false;
  const track = (d) => { if (typeof d === "function") disposers.push(d); };

  const install = (tools, scopedCtx) => {
    if (disposed || !tools || typeof tools !== "object") return;
    for (const stop of installDisposers.splice(0)) {
      try { stop(); } catch {}
    }
    const trackInstall = (d) => { if (typeof d === "function") installDisposers.push(d); };
    if (typeof tools.setExecutor === "function") {
      const executor = createAcpToolExecutor({
        agent,
        turnRegistry,
        rootTools: () => serviceOf(rootCtx, "tools"),
        agentPresets: () => serviceOf(rootCtx, "agentPresets"),
        config
      });
      try { tools.setExecutor(executor); } catch (error) {
        warnToolSeamMissing(rootCtx, `setExecutor() 失败：${error && error.message ? error.message : String(error)}`);
      }
      return;
    }
    if (typeof tools.setRoot === "function") {
      const failedOutcomes = new WeakMap();
      const registry = createAcpToolRegistry({
        agent,
        turnRegistry,
        agentPresets: () => serviceOf(rootCtx, "agentPresets"),
        config,
        failedOutcomes
      });
      try {
        tools.setRoot(registry);
      } catch (error) {
        warnToolSeamMissing(rootCtx, `setRoot() 失败：${error && error.message ? error.message : String(error)}`);
        return;
      }
      markRootRegistryAgent(agent);

      const eventCtx = scopedCtx && typeof scopedCtx.on === "function"
        ? scopedCtx
        : (typeof agentCtx.on === "function" ? agentCtx : undefined);
      if (eventCtx) {
        try {
          trackInstall(eventCtx.on("tools/execute", async (exec, next) => {
            const res = await next();
            if (exec && exec.token !== undefined && failedOutcomes.has(exec.token)) {
              const exact = failedOutcomes.get(exec.token);
              failedOutcomes.delete(exec.token);
              return exact;
            }
            return res;
          }));
        } catch {}
        try {
          // Run outermost (`prepend: true`) so spurious additionalContexts
          // (e.g. repeat-tool-reminder) added by inner post-execute listeners
          // are stripped on ACP turns and never trigger a phantom extra step.
          trackInstall(eventCtx.on("tools/post-execute", async (exec, _result, next) => {
            const decision = await next();
            if (!registry.isAcpActive(exec && exec.agent)) return decision;
            if (decision && decision.kind === "accept" && Array.isArray(decision.additionalContexts) && decision.additionalContexts.length > 0) {
              const { additionalContexts: _drop, ...rest } = decision;
              return rest;
            }
            return decision;
          }, { prepend: true }));
        } catch {}
        try {
          trackInstall(eventCtx.on("agent/turn-stopping", async () => {
            await cleanupAcpTurn(agent, turnRegistry, { force: false });
          }));
        } catch {}
        try {
          trackInstall(eventCtx.on("session/event", (session, event) => {
            if (session !== agent.session || !event) return;
            if (event.type === "turn/end") {
              void cleanupAcpTurn(agent, turnRegistry, { force: true }).catch(() => {});
              return;
            }
            if (
              event.type === "agent/inbox/spliced"
              && event.data
              && event.data.target === "next-step"
              && Array.isArray(event.data.inserted)
              && event.data.inserted.some((m) => m && m.role === "user" && !isHarnessSnapshot(m))
            ) {
              const active = turnRegistry.get(agent.id);
              if (active && typeof active.requestSteerPreempt === "function") {
                active.requestSteerPreempt();
              }
            }
          }));
        } catch {}
      }
      return;
    }
    warnToolSeamMissing(rootCtx, "未找到可用的工具执行器接缝（无 setExecutor 也无 setRoot）");
  };
  if (typeof agentCtx.inject === "function") {
    try { track(agentCtx.inject(["tools"], (scoped) => install(scoped && scoped.tools, scoped))); } catch {}
  } else {
    install(serviceOf(agentCtx, "tools"), agentCtx);
  }
  return () => {
    if (disposed) return;
    disposed = true;
    for (const stop of installDisposers.splice(0)) {
      try { stop(); } catch {}
    }
    for (const stop of disposers.splice(0)) {
      try { stop(); } catch {}
    }
    try { boundAgents.delete(agent); } catch {}
  };
}

function bindAcpJobController(agent, preset, { config }) {
  if (!agent || !isAcpPreset(preset, config)) return;
  ensureAcpJobController(agent);
}

function requestPrewarm(director, config, agent, preset, sessionId) {
  if (!agent || !isAcpPreset(preset, config)) return;
  const header = agent.session && agent.session.header;
  if (header && (header.origin === "subagent" || Number(header.delegationDepth) > 0)) return;
  if (typeof director.prewarm !== "function") return;
  const rawSid = sessionId !== undefined && sessionId !== null && String(sessionId) !== ""
    ? String(sessionId)
    : (agent.id !== undefined && agent.id !== null ? String(agent.id) : "");
  if (rawSid === "") return;
  const cwd = workspaceOf(agent);
  if (trimmed(cwd) === "") return;
  queueMicrotask(() => {
    try { void director.prewarm(rawSid, preset, cwd).catch(() => {}); } catch {}
  });
}

function publishModelScope(ctx, catalogs, config) {
  if (!ctx || !ctx.reflect || typeof ctx.reflect.provide !== "function") return;
  ctx.reflect.provide("acpModelScope", {
    scopeForPreset: (p) => scopeForPreset(p, config),
    filterSessionCatalog: (c, p) => filterSessionCatalog(c, p, config),
    isAcpPreset: (p) => isAcpPreset(p, config),
    pickSelectionInScope,
    preferredModelForPreset(presetId) {
      const cat = typeof presetId === "string" && catalogs ? catalogs.get(presetId) : undefined;
      return cat && typeof cat.snapshot === "function" ? (trimmed(cat.snapshot().currentId) || undefined) : undefined;
    }
  });
}

export function apply(ctx, config = {}) {
  const { host: runtimeHost, runtime } = acquireRuntime(ctx, config);
  const { director, turnRegistry, commandStore, updater, boundAgents } = runtime;
  const catalogCache = createCatalogCacheStore();
  const catalogs = new Map();
  if (updater) {
    updater.updateConfig(config);
    updater.catalogs = catalogs;
  }
  const rawGrace = config && typeof config === "object" ? config.reloadGraceMs : undefined;
  const reloadGraceMs = Number.isFinite(rawGrace) ? Math.max(0, Number(rawGrace)) : RELOAD_GRACE_MS;

  const agents = listAgents(config);
  for (const agent of agents) {
    const catalog = new ModelCatalog({
      cwd: refreshCwd(),
      cache: catalogCache,
      cacheKey: agent.id,
      loader: (cwd, opts) => director.fetchCatalog(cwd, agent.id, { fresh: Boolean(opts && opts.force) }),
      formatError: (err) => formatCatalogFailure(err, {
        name: agent.name,
        command: (Array.isArray(agent.pathBinaries) && agent.pathBinaries[0]) || agent.name
      }),
      onError: (msg) => logCatalogFailure(ctx.logger, agent.provider, msg),
      onListChange: () => { try { ctx.emit("llm/models-updated", agent.provider); } catch {} }
    });
    catalogs.set(agent.id, catalog);
  }

  publishModelScope(ctx, catalogs, config);
  const onCatalog = (parsed, agentId) => {
    const cat = catalogs.get(agentId);
    if (cat) cat.apply(parsed);
  };
  const onContextWindow = (size, agentId, modelId) => {
    const cat = catalogs.get(agentId);
    if (cat && trimmed(modelId) !== "") cat.noteContextWindow(modelId, size);
  };
  const onAvailableCommands = (commands, info = {}) => {
    if (commandStore && typeof commandStore.record === "function") {
      commandStore.record({
        sessionId: info.sessionId || "",
        agentId: info.agentId || "",
        cwd: info.cwd || "",
        commands
      });
    }
  };
  const onStartupTiming = (timing, info = {}) => {
    if (!config || config.debugTrace !== true) return;
    try {
      const logger = ctx && ctx.logger;
      if (logger && typeof logger.info === "function") {
        logger.info(`dsh-acp-client: ACP startup ${JSON.stringify({ agentId: info.agentId || "", sessionId: info.sessionId || "", ...timing })}`);
      }
    } catch {}
  };
  director.onCatalog = onCatalog;
  director.onContextWindow = onContextWindow;
  director.onAvailableCommands = onAvailableCommands;
  director.onStartupTiming = onStartupTiming;

  const selections = new Map();
  const toolExecutorStops = new Map();
  const modelSelectStops = new Map();
  const quotaStore = createQuotaSnapshotStore();
  let agentsServiceRef;

  const compatQuotaService = createCompatQuotaService({
    snapshotStore: quotaStore,
    credentialsOf: () => serviceOf(ctx, "credentials"),
    agentId: "agy"
  });

  const subagentConfigManager = createSubagentConfigManager({
    userConfigPath: config.subagentConfigFile,
    pluginConfig: config,
    onConfigApplied: (cfg) => {
      compatQuotaService.setTtlSeconds(cfg?.quota?.agyCacheSeconds);
    }
  });

  const subagentPolicyRouter = createSubagentPolicyRouter({
    configManager: subagentConfigManager,
    quotaService: compatQuotaService,
    providerQuota: async (agentId) => {
      try {
        return await quotaStore.snapshot(agentId, serviceOf(ctx, "credentials"), false);
      } catch {
        return null;
      }
    },
    acpCatalogs: catalogs,
    pluginConfig: config,
    modelCatalog: async () => {
      try {
        return await serviceOf(ctx, "modelController")?.catalog?.();
      } catch {
        return null;
      }
    }
  });

  const dshSubagentMcp = config.enableDshSubagents === false
    ? undefined
    : createDshSubagentMcpServer({
        ctx,
        router: subagentPolicyRouter,
        configManager: subagentConfigManager,
        quotaService: compatQuotaService,
        acpCatalogs: catalogs,
        pluginConfig: config
      });

  const injectedFingerprints = new Map();
  const resolveContextText = async (cwd, dshSessionId) => {
    if (!dshSubagentMcp || !isAbsolute(cwd ?? "")) return "";
    let resolvedConfig;
    try {
      const resolved = await subagentConfigManager.resolveForWorkspace(cwd, { reload: false, syncNative: true });
      resolvedConfig = resolved?.config;
    } catch {}
    const agent = dshSessionId
      ? (agentsServiceRef?.get?.(dshSessionId) ?? serviceOf(ctx, "agents")?.get?.(dshSessionId))
      : undefined;
    const hasAgentTeams = hasAgentTeamsService(ctx);
    const teamEnabled = hasAgentTeams && isAgentTeamEnabled(ctx, agent);
    const text = buildRoutingSystemAppend(resolvedConfig, { hasAgentTeams, teamEnabled });
    return typeof text === "string" ? text.trim() : "";
  };

  const withLoopbackNoProxy = (existing) => {
    const parts = String(existing ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    for (const host of ["127.0.0.1", "localhost"]) {
      if (!parts.includes(host)) parts.push(host);
    }
    return parts.join(",");
  };

  const guardFork = createContinuationForkGuard({
    getAgent: (id) => (agentsServiceRef?.get?.(id) ?? serviceOf(ctx, "agents")?.get?.(id)),
    sessionStore: director.sessionStore
  });

  const isSubagentChildSession = (sessionId) => {
    if (!sessionId) return false;
    const agent = agentsServiceRef?.get?.(sessionId) ?? serviceOf(ctx, "agents")?.get?.(sessionId);
    const header = agent?.session?.header;
    if (!header || typeof header !== "object") return false;
    return header.origin === "subagent"
      || (Number.isInteger(header.delegationDepth) && header.delegationDepth > 0)
      || (Number.isInteger(header.subagentDepth) && header.subagentDepth > 0);
  };

  director.setSessionHooks({
    honorFullAccessPermissions: config.honorFullAccessPermissions !== false,
    beforePrompt: (context) => {
      if (config.disableForkGuard === true) return;
      guardFork(context);
    },
    prepareSession: async (context) => {
      if (!dshSubagentMcp || !context?.dshSessionId || !isAbsolute(context?.cwd ?? "")) return undefined;
      // Never attach dsh-subagents MCP to a delegated subagent child session (prevents ACP recursion).
      if (isSubagentChildSession(context.dshSessionId)) return undefined;
      const appendText = await resolveContextText(context.cwd, context.dshSessionId);
      const issued = await dshSubagentMcp.issueSessionDescriptor(context.dshSessionId, context.cwd);
      const noProxy = withLoopbackNoProxy(process.env.NO_PROXY ?? process.env.no_proxy);
      return {
        env: { NO_PROXY: noProxy, no_proxy: noProxy },
        mcpServers: [issued.descriptor],
        release: issued.release,
        ...(appendText ? { sessionMeta: { antigravity: { systemPrompt: { append: appendText } } } } : {})
      };
    },
    transformPrompt: async (context) => {
      if (!dshSubagentMcp || !context?.dshSessionId || !isAbsolute(context?.cwd ?? "")) {
        return context.prompt;
      }
      if (isSubagentChildSession(context.dshSessionId)) {
        return context.prompt;
      }
      const text = await resolveContextText(context.cwd, context.dshSessionId);
      if (!text) return context.prompt;
      const fingerprint = createHash("sha256").update(text).digest("hex").slice(0, 16);
      const memKey = `${context.dshSessionId}::${context.agentId}::${context.conversationId ?? ""}`;
      const persisted = director.sessionStore?.get?.(context.dshSessionId, context.agentId);
      const lastFp = (persisted && persisted.acpSessionId === context.conversationId ? persisted.contextFingerprint : undefined)
        ?? injectedFingerprints.get(memKey);
      if (lastFp === fingerprint) return context.prompt;
      const prefix = `<dsh_acp_context>\n${text}\n</dsh_acp_context>\n\n`;
      const nextPrompt = [{ type: "text", text: prefix }, ...context.prompt];
      return {
        prompt: nextPrompt,
        commit: () => {
          injectedFingerprints.set(memKey, fingerprint);
          try { director.sessionStore?.setContextFingerprint?.(context.dshSessionId, context.agentId, fingerprint); } catch {}
        }
      };
    }
  });

  ctx.effect(() => {
    const offTurnQuota = typeof ctx.on === "function"
      ? ctx.on("session/event", (session, event) => {
          if (event?.type !== "turn/end" || !session?.id) return;
          const agent = (agentsServiceRef ?? serviceOf(ctx, "agents"))?.get?.(session.id);
          if (!agent) return;
          const preset = presetOf(agent, serviceOf(ctx, "agentPresets"));
          const modelProvider = (() => { try { return agent.model?.current?.()?.provider; } catch { return ""; } })();
          const activeAcp = isAcpPreset(preset, config) ? preset : (isAcpPreset(modelProvider, config) ? modelProvider : "");
          if (activeAcp) {
            compatQuotaService.schedulePostTurnRefresh(activeAcp);
          }
        }, { global: true })
      : undefined;
    const offSteerRelay = bindSteerCallbackRelay(ctx, { turnRegistry, config });
    const offCompactionRoute = bindContinuationCompactionRouting(ctx, config);
    const isAcpAgent = (agent) => {
      if (!agent) return false;
      const preset = presetOf(agent, serviceOf(ctx, "agentPresets"));
      if (isAcpPreset(preset, config)) return true;
      try { return isAcpPreset(agent.model?.current?.()?.provider, config); } catch { return false; }
    };
    let offNativeCommands = guardNativeCommands(ctx, { isAcpAgent });
    const ensureCommandsGuard = () => {
      const stop = guardNativeCommands(ctx, { isAcpAgent });
      if (stop && stop !== offNativeCommands) {
        const prev = offNativeCommands;
        offNativeCommands = () => {
          try { stop(); } catch {}
          try { prev?.(); } catch {}
        };
      }
    };
    const offReadyGuard = typeof ctx.on === "function" ? ctx.on("ready", ensureCommandsGuard) : undefined;
    return async () => {
      try { offTurnQuota?.(); } catch {}
      try { offSteerRelay?.(); } catch {}
      try { offCompactionRoute?.(); } catch {}
      try { offReadyGuard?.(); } catch {}
      try { offNativeCommands?.(); } catch {}
      compatQuotaService.dispose();
      injectedFingerprints.clear();
      if (dshSubagentMcp) {
        try { await dshSubagentMcp.dispose(); } catch {}
      }
    };
  }, "dsh-acp-client: sa01 parity lifecycle");

  ctx.effect(() => () => {
    if (director.onCatalog === onCatalog) director.onCatalog = undefined;
    if (director.onContextWindow === onContextWindow) director.onContextWindow = undefined;
    if (director.onAvailableCommands === onAvailableCommands) director.onAvailableCommands = undefined;
    if (director.onStartupTiming === onStartupTiming) director.onStartupTiming = undefined;
    director.setSessionHooks({ beforePrompt: undefined, prepareSession: undefined, transformPrompt: undefined });
    if (updater && updater.catalogs === catalogs) updater.catalogs = undefined;
    for (const cat of catalogs.values()) { try { cat.dispose(); } catch {} }
    try { void catalogCache.flush(); } catch {}
    releaseRuntime(runtimeHost, runtime, reloadGraceMs);
  }, "dsh-acp-client: dispose runtime");

  ctx.inject(["compaction"], (child) => {
    child.effect(() => guardAcpCompaction(child, config), "dsh-acp-client: compaction guard");
  });

  ctx.inject(["llm"], (child) => {
    child.effect(() => {
      const adapter = new AcpLlmAdapter({ director, ctx, catalogs, turnRegistry, config });
      const providers = agents.map((a) => a.provider);
      const stop = child.llm.registerAdapter(providers, adapter);
      return () => { try { stop(); } catch {} };
    }, "dsh-acp-client: llm adapter");
  });

  ctx.inject(["webServer"], (webCtx) => {
    webCtx.effect(() => {
      const credentials = serviceOf(webCtx, "credentials");
      if (credentials !== undefined) {
        migrateGlmApiKey(credentials).catch((error) => {
          try { webCtx.logger?.warn?.(`dsh-acp-client: legacy quota key migration failed: ${error && error.message ? error.message : error}`); } catch {}
        });
      }
      const stops = [
        webCtx.webServer.register({
          kind: "exact",
          path: QUOTA_STATUS_PATH,
          handler: createQuotaRoute(webCtx, quotaStore, () => serviceOf(webCtx, "credentials"))
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: PRESETS_PATH,
          handler: createPresetsRoute(webCtx)
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: AGENTS_PATH,
          handler: createAgentsRoute(webCtx, config)
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: COMMANDS_PATH,
          handler: createCommandsRoute(webCtx, { director, commandStore, config, getAgents: () => agentsServiceRef })
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: PREWARM_PATH,
          handler: createPrewarmRoute(webCtx, { director, config, getAgents: () => agentsServiceRef })
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: MODELS_REFRESH_PATH,
          handler: createModelsRefreshRoute(webCtx, { director, catalogs, config })
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: LIVE_STATS_PATH,
          handler: createLiveStatsRoute(webCtx, turnRegistry)
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: UPDATES_PATH,
          handler: createUpdatesRoute(webCtx, updater)
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: UPDATES_CHECK_PATH,
          handler: createUpdatesCheckRoute(webCtx, updater)
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: UPDATES_APPLY_PATH,
          handler: createUpdatesApplyRoute(webCtx, updater)
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: QUOTA_COMPAT_PATH,
          auth: "required",
          handler: createCompatQuotaRoute(webCtx, compatQuotaService, { config })
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: CONTINUATION_PATH,
          auth: "required",
          handler: createContinuationRoute(webCtx, { binding: { director, catalogs }, config })
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: SUBAGENTS_PATH,
          auth: "required",
          handler: createSubagentsRoute(webCtx, {
            director,
            config,
            getSessionController: () => serviceOf(webCtx, "sessionController") ?? serviceOf(ctx, "sessionController")
          })
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: SUBAGENT_CONFIG_PATH,
          auth: "required",
          handler: createAgentConfigRoute(webCtx, { config })
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: YAML_CONFIG_PATH,
          auth: "required",
          handler: createYamlConfigRoute(webCtx, subagentConfigManager, {
            config,
            routerSnapshot: () => subagentPolicyRouter.snapshot()
          })
        }),
        webCtx.webServer.register({
          kind: "exact",
          path: WORKER_CLEANUP_PATH,
          auth: "required",
          handler: createWorkerCleanupRoute(webCtx, { director, quotaService: compatQuotaService, config })
        })
      ];
      return () => {
        for (const stop of stops) {
          try { if (typeof stop === "function") stop(); } catch {}
        }
      };
    }, "dsh-acp-client: http routes");
  });

  ctx.inject(["agentPresets"], (child) => {
    child.effect(() => {
      const agentPresets = child.agentPresets;
      let active = true;
      let running = false;
      let rerun = false;
      let timer;

      const runReconcile = () => {
        if (!active) return;
        if (running) { rerun = true; return; }
        running = true;
        Promise.resolve(reconcileDefaultPreset(child, config))
          .catch(() => {})
          .finally(() => {
            running = false;
            if (active && rerun) {
              rerun = false;
              runReconcile();
            }
          });
      };

      const scheduleReconcile = () => {
        if (!active || timer !== undefined) return;
        timer = setTimeout(() => {
          timer = undefined;
          runReconcile();
        }, 0);
        if (typeof timer.unref === "function") timer.unref();
      };

      const stopGuard = guardDefaultPresetResolution(agentPresets, {
        onFallback: scheduleReconcile,
        config
      });
      const onPartialDispose = typeof child.on === "function"
        ? child.on("loader/partial-dispose", () => scheduleReconcile())
        : undefined;
      const onPluginChanged = typeof child.on === "function"
        ? child.on("plugin-manager/changed", () => scheduleReconcile())
        : undefined;
      const onSettingsUpdated = typeof child.on === "function"
        ? child.on("settings/document-updated", (ns) => {
            if (ns === AGENT_PRESET_SETTINGS_NS) scheduleReconcile();
          })
        : undefined;

      scheduleReconcile();

      return () => {
        active = false;
        if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
        stopGuard();
        try { if (typeof onPartialDispose === "function") onPartialDispose(); } catch {}
        try { if (typeof onPluginChanged === "function") onPluginChanged(); } catch {}
        try { if (typeof onSettingsUpdated === "function") onSettingsUpdated(); } catch {}

        // If the entire dsh-acp-client plugin is disabled while the host stays
        // running, heal any ACP selectedDefault only after the runtime is
        // finalized so hot reloads exceeding 150ms never clobber selectedDefault.
        const rootCtx = runtimeHost && typeof runtimeHost === "object" ? runtimeHost : child;
        let curDefault = "";
        try { curDefault = trimmed(agentPresets && agentPresets.defaultId); } catch {}
        if (isAcpPreset(curDefault, config)) {
          const runCleanup = () => {
            if (runtime && runtime.owners > 0) return;
            if (runtimeHost && runtimeHost[RUNTIME_KEY] !== undefined) return;
            void reconcileDefaultPreset(rootCtx, config).catch(() => {});
          };
          if (runtime && runtime.finalized) {
            const cleanupTimer = setTimeout(runCleanup, 150);
            if (typeof cleanupTimer.unref === "function") cleanupTimer.unref();
          } else if (runtime) {
            if (!runtime.onFinalize) runtime.onFinalize = new Set();
            runtime.onFinalize.add(runCleanup);
          }
        }
      };
    }, "dsh-acp-client: preset default guard");
  });

  ctx.inject(["agents"], (child) => {
    child.effect(() => {
      agentsServiceRef = child.agents;
      const bindAgentHooks = (agent, preset) => {
        if (!agent) return;
        const stopTools = bindAcpToolExecutor(agent, preset, { boundAgents, turnRegistry, rootCtx: child, config });
        if (typeof stopTools === "function" && agent.id !== undefined) {
          const prev = toolExecutorStops.get(agent.id);
          if (typeof prev === "function" && prev !== stopTools) { try { prev(); } catch {} }
          toolExecutorStops.set(agent.id, stopTools);
        }
        bindAcpJobController(agent, preset, { config });
        if (agent.id === undefined || !modelSelectStops.has(agent.id)) {
          const stopModel = guardAgentModelSelect(agent, () => presetOf(agent, serviceOf(child, "agentPresets")), config);
          if (typeof stopModel === "function" && agent.id !== undefined) {
            modelSelectStops.set(agent.id, stopModel);
          }
        }
        bindPresetModelWatch(agent, preset, {
          catalogs,
          watches: selections,
          ordinaryPicker: () => pickOrdinaryFromCtx(child, config),
          config
        });
      };

      const existingAgents = (() => {
        const svc = child.agents;
        if (!svc) return [];
        try {
          if (typeof svc.list === "function") {
            const rows = svc.list();
            if (Array.isArray(rows)) return rows;
            if (rows && typeof rows[Symbol.iterator] === "function") return [...rows];
            return [];
          }
          if (typeof svc.values === "function") return [...svc.values()];
          if (typeof svc[Symbol.iterator] === "function") return [...svc];
        } catch {}
        return [];
      })();
      const initialPresets = serviceOf(child, "agentPresets");
      for (const agent of existingAgents) {
        if (!agent) continue;
        const preset = presetOf(agent, initialPresets);
        if (isAcpPreset(preset, config)) bindAgentHooks(agent, preset);
        else if (agent.id === undefined || !modelSelectStops.has(agent.id)) {
          const stopModel = guardAgentModelSelect(agent, () => presetOf(agent, serviceOf(child, "agentPresets")), config);
          if (typeof stopModel === "function" && agent.id !== undefined) {
            modelSelectStops.set(agent.id, stopModel);
          }
        }
      }

      const onCreated = child.on("agent/created", (payload) => {
        const agent = payload && payload.agent;
        if (!agent) return;
        const preset = presetOf(agent, serviceOf(child, "agentPresets"));
        bindAgentHooks(agent, preset);
      });

      const onSelected = child.on("agent-preset/selected", (sessionId, agentPreset) => {
        const agent = child.agents && typeof child.agents.get === "function" ? child.agents.get(sessionId) : undefined;
        const presets = serviceOf(child, "agentPresets");
        const preset = trimmed(agentPreset) || presetOf(agent, presets);
        bindAgentHooks(agent, preset);
        requestPrewarm(director, config, agent, preset, sessionId);
      });

      const onDisposed = child.on("agent/disposed", (payload) => {
        const id = payload && payload.agent && payload.agent.id;
        if (id !== undefined) {
          const stop = selections.get(id);
          if (typeof stop === "function") { try { stop(); } catch {} }
          selections.delete(id);
          const stopTools = toolExecutorStops.get(id);
          if (typeof stopTools === "function") { try { stopTools(); } catch {} }
          toolExecutorStops.delete(id);
          const stopModel = modelSelectStops.get(id);
          if (typeof stopModel === "function") { try { stopModel(); } catch {} }
          modelSelectStops.delete(id);
          turnRegistry.release(id);
          commandStore.releaseSession(id);
          director.release(id);
        }
      });

      return () => {
        if (agentsServiceRef === child.agents) agentsServiceRef = undefined;
        for (const stop of selections.values()) { try { if (typeof stop === "function") stop(); } catch {} }
        selections.clear();
        for (const stop of toolExecutorStops.values()) { try { if (typeof stop === "function") stop(); } catch {} }
        toolExecutorStops.clear();
        for (const stop of modelSelectStops.values()) { try { if (typeof stop === "function") stop(); } catch {} }
        modelSelectStops.clear();
        try { if (typeof onCreated === "function") onCreated(); } catch {}
        try { if (typeof onSelected === "function") onSelected(); } catch {}
        try { if (typeof onDisposed === "function") onDisposed(); } catch {}
      };
    }, "dsh-acp-client: session hooks");
  });
}

export { AcpDirector };
