/**
 * DSH LlmAdapter implementation driving TurnMachine over AcpSessionRuntime.
 */

import { LlmAdapter } from "@deepseek-ai/dsh-llm";
import { CODEBUDDY_ID, CODEX_ID, agentByPreset, agentByProvider, loginNameOf } from "./agents.js";
import { defaultContextWindow, isWellFormedModelId } from "./models.js";
import { presetOf, workspaceOf } from "./preset.js";
import {
  IMAGE_READ_ERROR,
  ImagePromptError,
  NO_WORKSPACE_MESSAGE,
  acpPromptFromContent,
  acpPromptHasContent,
  hasUserPrompt,
  interruptedTurnMessage,
  isToolContinuation,
  noPromptMessage,
  titleFromTitleRequest,
  userTurnContent,
  userTurnKey,
  userTurnMessageIds
} from "./prompt.js";
import { TurnRegistry } from "./tool-executor.js";
import {
  TurnMachine,
  drainTurnStep,
  finishAborted,
  finishError,
  finishStop
} from "../state/turn-machine.js";
import { serviceOf, trimmed } from "../util.js";

const DEFAULT_REGISTRY = new TurnRegistry();
const DELIVERED_IDS_BY_HOST = new WeakMap();
const MAX_DELIVERED_IDS = 64;

function deliveredStateFor(host) {
  if (!host || typeof host !== "object") return undefined;
  const currentAcpId = typeof host.sessionId === "string" ? host.sessionId : "";
  let entry = DELIVERED_IDS_BY_HOST.get(host);
  if (!entry) {
    entry = { acpSessionId: currentAcpId, ids: new Set() };
    DELIVERED_IDS_BY_HOST.set(host, entry);
    return entry;
  }
  if (currentAcpId !== "" && entry.acpSessionId !== "" && entry.acpSessionId !== currentAcpId) {
    entry.acpSessionId = currentAcpId;
    entry.ids.clear();
  } else if (currentAcpId !== "" && entry.acpSessionId === "") {
    entry.acpSessionId = currentAcpId;
  }
  return entry;
}

function recordDeliveredMessageIds(host, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  const entry = deliveredStateFor(host);
  if (!entry) return;
  for (const id of ids) {
    if (typeof id !== "string" || id === "") continue;
    entry.ids.delete(id);
    entry.ids.add(id);
    while (entry.ids.size > MAX_DELIVERED_IDS) {
      const oldest = entry.ids.values().next().value;
      if (oldest === undefined) break;
      entry.ids.delete(oldest);
    }
  }
}

function agentOf(ctx, options) {
  const agents = serviceOf(ctx, "agents");
  const sid = options && options.sessionId;
  if (agents && typeof agents.get === "function" && sid !== undefined && sid !== null) {
    const found = agents.get(sid);
    if (found) return found;
  }
  if (agents && typeof agents.currentInitiator === "function") {
    const cur = agents.currentInitiator();
    if (cur) return cur;
  }
  return undefined;
}

function selectedModelId(options) {
  return trimmed(options && options.config && options.config.model) || trimmed(options && options.model);
}

function selectedReasoningEffort(options) {
  return trimmed(options && options.config && options.config.reasoningEffort) || trimmed(options && options.reasoningEffort);
}

function permissionPresetOf(ctx, agent) {
  const session = agent && typeof agent === "object" ? agent.session : undefined;
  if (!session) return "";
  const presets = serviceOf(ctx, "permissionPresets") || serviceOf(agent && agent.ctx, "permissionPresets");
  if (presets && typeof presets.current === "function") {
    try {
      return trimmed(presets.current(session));
    } catch {
      // Fail-Closed when permissionPresets service is present but lookup fails
      return "read-only";
    }
  }
  return "";
}

export function resolveAcpModeForPermissionPreset(agentId, preset, config = {}) {
  if (trimmed(agentId) !== CODEX_ID) return "";
  const p = trimmed(preset);
  if (p === "danger-full-access") {
    return config && config.honorFullAccessPermissions === false
      ? "workspace-write"
      : "agent-full-access";
  }
  if (p === "workspace-write" || p === "auto") return "workspace-write";
  if (p === "read-only") return "read-only";
  return "";
}

export function resolveAcpContextWindow({ director, catalog, provider, modelInfo, modelId = "" } = {}) {
  const id = trimmed(modelId) || trimmed(modelInfo && modelInfo.id);
  if (director && typeof director.contextWindowOf === "function" && id !== "") {
    const perModel = director.contextWindowOf(provider, id);
    if (typeof perModel === "number" && Number.isFinite(perModel) && perModel > 0) return Math.round(perModel);
  }
  if (id !== "" && catalog && typeof catalog.contextWindowOf === "function") {
    const cached = catalog.contextWindowOf(id);
    if (typeof cached === "number" && Number.isFinite(cached) && cached > 0) return Math.round(cached);
  }
  if (modelInfo && typeof modelInfo.contextWindow === "number" && Number.isFinite(modelInfo.contextWindow) && modelInfo.contextWindow > 0) {
    return Math.round(modelInfo.contextWindow);
  }
  const def = defaultContextWindow(provider, id);
  if (typeof def === "number" && Number.isFinite(def) && def > 0) return Math.round(def);
  return undefined;
}

function catalogFromDeps(deps, agentId) {
  const catalogs = deps && deps.catalogs;
  if (!catalogs) return undefined;
  return typeof catalogs.get === "function" ? catalogs.get(agentId) : catalogs[agentId];
}

function displayNameOf(agent, options, config) {
  const fromPreset = agentByPreset(presetOf(agent), config);
  if (fromPreset) return fromPreset.name;
  const fromProvider = agentByProvider(options && options.provider, config);
  if (fromProvider) return fromProvider.name;
  return "ACP";
}

function agentIdOf(agent, options, config) {
  const fromPreset = agentByPreset(presetOf(agent), config);
  if (fromPreset) return fromPreset.id;
  const rawProvider = trimmed(options && options.provider);
  if (rawProvider !== "") {
    const fromProvider = agentByProvider(rawProvider, config);
    return fromProvider ? fromProvider.id : undefined;
  }
  return CODEBUDDY_ID;
}

async function cleanupAndDelete(registry, sessionId, turn, abortReason) {
  if (!turn) return;
  try {
    if (abortReason && !turn.settled && typeof turn.abort === "function") {
      try { turn.abort(abortReason); } catch {}
    }
    if (typeof turn.cleanup === "function") await turn.cleanup();
  } finally {
    if (registry && typeof registry.delete === "function") {
      registry.delete(sessionId, turn);
    }
  }
}

async function* emitTitle(options, label = "ACP") {
  const title = titleFromTitleRequest(options) || trimmed(label) || "ACP";
  yield { type: "block-start", index: 0, blockType: "text" };
  yield { type: "text-delta", index: 0, text: title };
  yield { type: "block-end", index: 0, block: { type: "text", text: title } };
  yield finishStop();
}

export async function* streamTurn(options, deps = {}) {
  const signal = options && options.signal;
  const ctx = deps.ctx;
  const config = deps.config || {};
  const agent = agentOf(ctx, options);
  const registry = deps.turnRegistry || DEFAULT_REGISTRY;
  const sessionId = agent && agent.id !== undefined && agent.id !== null && String(agent.id) !== ""
    ? String(agent.id)
    : (options && options.sessionId !== undefined && options.sessionId !== null && String(options.sessionId) !== ""
      ? String(options.sessionId)
      : "default");

  const label = displayNameOf(agent, options, config);
  const agentId = agentIdOf(agent, options, config);

  const purpose = options && options.purpose !== undefined && options.purpose !== null ? String(options.purpose) : "";
  if (purpose !== "") {
    if (purpose !== "session-title") {
      yield finishError(`${label} cannot serve the ${purpose} request`, "UNSUPPORTED");
      return;
    }
    yield* emitTitle(options, label);
    return;
  }

  if (agentId === undefined) {
    yield finishError(`Unknown ACP provider: ${trimmed(options && options.provider)}`, "INVALID_ARGS");
    return;
  }

  if (signal !== undefined && signal.aborted) {
    const stale = registry.get(sessionId);
    if (stale && stale.signal === signal) {
      await cleanupAndDelete(registry, sessionId, stale, "cancelled");
    }
    yield finishAborted();
    return;
  }

  const hasGen = typeof registry.nextGeneration === "function" && typeof registry.isCurrentGeneration === "function";
  const gen = hasGen ? registry.nextGeneration(sessionId) : undefined;
  const isSuperseded = () => hasGen && !registry.isCurrentGeneration(sessionId, gen);

  let turn = registry.get(sessionId);
  if (turn !== undefined && turn.signal !== signal) {
    await cleanupAndDelete(registry, sessionId, turn, "superseded");
    turn = undefined;
    if ((signal !== undefined && signal.aborted) || isSuperseded()) {
      yield finishAborted();
      return;
    }
  }

  if (turn !== undefined) {
    const nextKey = userTurnKey(options && options.messages);
    if (nextKey !== "" && nextKey !== turn.promptKey) {
      const nextContent = userTurnContent(options && options.messages);
      if (hasUserPrompt(nextContent)) {
        await cleanupAndDelete(registry, sessionId, turn, "superseded");
        turn = undefined;
        if ((signal !== undefined && signal.aborted) || isSuperseded()) {
          yield finishAborted();
          return;
        }
      }
    }
  }

  if (turn === undefined) {
    if (typeof registry.consumeInterrupted === "function" && registry.consumeInterrupted(sessionId, signal) !== undefined) {
      yield finishAborted(interruptedTurnMessage(label));
      return;
    }
    const content = userTurnContent(options && options.messages);
    const promptKey = userTurnKey(options && options.messages);
    if (!hasUserPrompt(content)) {
      if (isToolContinuation(options && options.messages)) {
        yield finishAborted(interruptedTurnMessage(label));
        return;
      }
      yield finishError(noPromptMessage(label), "INVALID_ARGS");
      return;
    }
    const director = deps.director;
    const cwd = workspaceOf(agent);
    if (cwd === "") {
      yield finishError(NO_WORKSPACE_MESSAGE, "INVALID_ARGS");
      return;
    }
    if (!director || typeof director.hostFor !== "function") {
      yield finishError(`${label} adapter is not initialized`, "PROVIDER");
      return;
    }
    const beforePrompt = typeof deps.beforePrompt === "function"
      ? deps.beforePrompt
      : (typeof director.beforePrompt === "function" ? director.beforePrompt : undefined);
    if (beforePrompt) {
      try {
        await beforePrompt({ dshSessionId: sessionId, agentId, cwd, agent, signal });
      } catch (err) {
        if ((signal !== undefined && signal.aborted) || isSuperseded()) {
          yield finishAborted();
          return;
        }
        yield finishError(err && err.message ? String(err.message) : `${label} prompt blocked`, "INVALID_ARGS");
        return;
      }
    }

    // Overlap cold CLI startup with attachment/image preparation.
    if (typeof director.prewarm === "function") {
      try { void director.prewarm(sessionId, agentId, cwd).catch(() => {}); } catch {}
    }

    let host;
    let subagentRouter;
    try {
      host = director.hostFor(sessionId, agentId);
      subagentRouter = typeof director.routerFor === "function"
        ? director.routerFor(sessionId, agentId)
        : undefined;
    } catch (err) {
      yield finishError(err && err.message ? String(err.message) : `${label} failed to initialize host`, "PROVIDER");
      return;
    }

    const deliveredState = deliveredStateFor(host);
    const effectiveContent = deliveredState && deliveredState.ids.size > 0
      ? userTurnContent(options && options.messages, { excludeIds: deliveredState.ids })
      : content;
    const deliveredIdsForTurn = userTurnMessageIds(options && options.messages);

    let prompt;
    try {
      prompt = await acpPromptFromContent(effectiveContent, { attachments: serviceOf(ctx, "attachments"), signal });
    } catch (err) {
      if ((signal !== undefined && signal.aborted) || isSuperseded()) {
        yield finishAborted();
        return;
      }
      yield finishError(err instanceof ImagePromptError ? err.message : IMAGE_READ_ERROR, "INVALID_ARGS");
      return;
    }
    if ((signal !== undefined && signal.aborted) || isSuperseded()) {
      yield finishAborted();
      return;
    }
    if (!acpPromptHasContent(prompt)) {
      yield finishError(noPromptMessage(label), "INVALID_ARGS");
      return;
    }
    const superseded = registry.get(sessionId);
    if (superseded !== undefined) {
      await cleanupAndDelete(registry, sessionId, superseded, "superseded");
      if ((signal !== undefined && signal.aborted) || isSuperseded()) {
        yield finishAborted();
        return;
      }
    }
    const transformPrompt = typeof deps.transformPrompt === "function"
      ? deps.transformPrompt
      : (typeof director.transformPrompt === "function" ? director.transformPrompt : undefined);
    let commitPromptTransform;
    if (transformPrompt) {
      try {
        const transformed = await transformPrompt({
          dshSessionId: sessionId,
          agentId,
          cwd,
          conversationId: host && host.sessionId ? host.sessionId : undefined,
          prompt,
          agent,
          signal
        });
        if (Array.isArray(transformed)) {
          prompt = transformed;
        } else if (transformed && typeof transformed === "object" && Array.isArray(transformed.prompt)) {
          prompt = transformed.prompt;
          if (typeof transformed.commit === "function") commitPromptTransform = transformed.commit;
        }
      } catch (err) {
        if ((signal !== undefined && signal.aborted) || isSuperseded()) {
          yield finishAborted();
          return;
        }
        yield finishError(err && err.message ? String(err.message) : `${label} failed to prepare prompt`, "PROVIDER");
        return;
      }
    }
    const modelId = selectedModelId(options);
    const catalog = catalogFromDeps(deps, agentId);
    const modelInfo = catalog && typeof catalog.list === "function"
      ? catalog.list().find((m) => m.id === modelId)
      : undefined;
    const contextWindow = resolveAcpContextWindow({
      director,
      catalog,
      provider: agentId,
      modelInfo,
      modelId
    });
    if (isSuperseded()) {
      yield finishAborted();
      return;
    }
    try {
      turn = new TurnMachine({
        host,
        sessionId,
        agent,
        ctx,
        label,
        signal,
        registry,
        subagentRouter,
        ...(Number.isFinite(config.retryBackoffMs) ? { retryBackoffMs: config.retryBackoffMs } : {}),
        ...(Number.isFinite(config.maxPromptAttempts) ? { maxPromptAttempts: config.maxPromptAttempts } : {}),
        prompt,
        promptKey,
        cwd,
        model: modelId,
        reasoningEffort: selectedReasoningEffort(options),
        resolveMode: () => resolveAcpModeForPermissionPreset(agentId, permissionPresetOf(ctx, agent), config),
        ...(catalog !== undefined ? { modelCatalog: catalog } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(typeof commitPromptTransform === "function" ? { onTurnSuccess: commitPromptTransform } : {}),
        autoStart: false
      });
    } catch (err) {
      yield finishError(err && err.message ? String(err.message) : `${label} failed to start turn`, "PROVIDER");
      return;
    }
    if (isSuperseded()) {
      await cleanupAndDelete(registry, sessionId, turn, "superseded");
      yield finishAborted();
      return;
    }
    registry.set(sessionId, turn);
    recordDeliveredMessageIds(host, deliveredIdsForTurn);
    turn.start();
  }

  yield* drainTurnStep(turn, signal, label);
}

export class AcpLlmAdapter extends LlmAdapter {
  constructor({ director, ctx, catalogs, turnRegistry, config } = {}) {
    super();
    this.director = director;
    this.ctx = ctx;
    this.catalogs = catalogs;
    this.turnRegistry = turnRegistry;
    this.config = config || {};
  }

  catalogOf(provider) {
    if (!this.catalogs) return undefined;
    return typeof this.catalogs.get === "function" ? this.catalogs.get(provider) : this.catalogs[provider];
  }

  contextWindow(provider, modelInfo, modelId = "") {
    return resolveAcpContextWindow({
      director: this.director,
      catalog: this.catalogOf(provider),
      provider,
      modelInfo,
      modelId
    });
  }

  providerInfo(provider) {
    const agent = agentByProvider(provider, this.config);
    return { id: provider, name: agent ? agent.name : loginNameOf(provider, this.config) };
  }

  async listModels(provider) {
    const catalog = this.catalogOf(provider);
    if (catalog && typeof catalog.scheduleRefresh === "function") catalog.scheduleRefresh();
    const models = catalog && typeof catalog.list === "function" ? catalog.list() : [];
    if (models.length === 0 && catalog && typeof catalog.failure === "function") {
      const failure = catalog.failure();
      if (trimmed(failure) !== "") throw new Error(failure);
    }
    return models.map((m) => ({
      provider,
      id: m.id,
      name: m.name,
      description: m.description,
      inputModalities: ["text", "image"],
      ...(m.badge && m.badge.text ? { badge: { text: m.badge.text, tone: m.badge.tone } } : {})
    }));
  }

  async resolveModel(provider, model) {
    const id = trimmed(model);
    if (!isWellFormedModelId(id)) return undefined;
    const catalog = this.catalogOf(provider);
    const found = catalog && typeof catalog.list === "function" ? catalog.list().find((m) => m.id === id) : undefined;
    const contextWindow = this.contextWindow(provider, found, id);
    const reasoning = (found && found.reasoning && Array.isArray(found.reasoning.efforts) && found.reasoning.efforts.length > 0)
      ? found.reasoning
      : (catalog && typeof catalog.reasoning === "function" ? catalog.reasoning() : undefined);
    return {
      provider,
      id,
      name: found ? found.name : id,
      description: found ? found.description : undefined,
      inputModalities: ["text", "image"],
      ...(contextWindow !== undefined ? { context: { contextWindow } } : {}),
      ...(reasoning && Array.isArray(reasoning.efforts) && reasoning.efforts.length > 0 ? { reasoning } : {})
    };
  }

  async *stream(options) {
    yield* streamTurn(options, {
      director: this.director,
      ctx: this.ctx,
      catalogs: this.catalogs,
      turnRegistry: this.turnRegistry,
      config: this.config
    });
  }
}
