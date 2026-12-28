/**
 * Layered YAML subagent policy config (`/plugins/dsh-acp-client/subagent-yaml`).
 *
 * Cross-platform port of sa01's `subagent-yaml-config.js`:
 * - Merges built-in defaults <- user `~/.dsh/dsh-acp-client/subagents.yaml`
 *   <- workspace `<cwd>/.dsh/subagents.yaml`.
 * - Syncs managed `agy-native` subagents into `<cwd>/.agents/agents/dsh-*.md`
 *   using cross-platform `src/util/safe-fs.js` (no `/proc/self/fd/`).
 */

import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import * as yaml from "js-yaml";

import { isAcpPreset, isAcpProvider, presetOf } from "../dsh/preset.js";
import { checkTrust, json } from "../dsh/routes.js";
import { openSafeDir, readSafeFile, unlinkSafeFile, writeSafeFileAtomic } from "../util/safe-fs.js";
import { serviceOf } from "../util.js";
import {
  MANAGED_MARK,
  NATIVE_AGENT_TOOLS,
  renderAgentDefinition,
  validateAgentDefinition
} from "./subagent-config-server.js";

export const YAML_CONFIG_PATH = "/plugins/dsh-acp-client/subagent-yaml";

const MAX_YAML_BYTES = 64 * 1024;
const COMPLEXITIES = ["low", "medium", "high"];
const ROUTING_KEY_RE = /^[a-z][a-z0-9-]{0,31}$/;
const PERMISSIONS = ["read-only", "workspace-write", "inherit"];

export function orderedRoutingKeys(routing) {
  const extra = routing && typeof routing === "object"
    ? Object.keys(routing).filter((key) => !COMPLEXITIES.includes(key))
    : [];
  return [...COMPLEXITIES, ...extra];
}

export const DEFAULT_SUBAGENT_CONFIG = Object.freeze({
  version: 1,
  quota: {
    agyCacheSeconds: 90,
    cooldownSeconds: 300
  },
  defaults: {
    maxConcurrentDshSubagents: 4,
    maxDepth: 1,
    dshPermission: "read-only",
    syncNativeDefinitions: true,
    relaxQuotaThresholdOnExhaustion: false,
    proactiveDelegation: true,
    subagentStallSeconds: 180,
    subagentMaxTurnSeconds: 900,
    systemPromptAppend: ""
  },
  agents: {
    "agy-fast": {
      kind: "agy-native",
      enabled: true,
      description: "快速代码检索、只读分析与轻量调研",
      model: "flash",
      min5hPct: 25,
      minWeeklyPct: 15,
      tools: ["read_file"],
      commandExecutionPolicy: "off",
      instructions: "Focus on fast read-only exploration and concise evidence with exact file paths and line numbers."
    },
    "agy-deep": {
      kind: "agy-native",
      enabled: true,
      description: "复杂架构分析、跨模块设计与高难排错",
      model: "pro",
      min5hPct: 10,
      minWeeklyPct: 10,
      tools: ["read_file", "edit_file", "write_file", "run_command", "send_message"],
      commandExecutionPolicy: "sandbox",
      instructions: "Handle complex multi-file analysis, architecture, and verification with clear evidence."
    }
  },
  routing: {
    low: ["agy-fast"],
    medium: ["agy-deep", "agy-fast"],
    high: ["agy-deep"]
  },
  fallback: {
    autoFallbackOnPreflight: true,
    autoFallbackOnCleanFailure: true,
    maxFallbackAttempts: 2
  },
  schedule: {
    enabled: true,
    allowSubagentCreate: false,
    maxTasksPerSession: 10,
    minIntervalSeconds: 60
  }
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deepMergeIncremental(base, override) {
  if (override === undefined) return structuredClone(base);
  if (!isPlainObject(base) || !isPlainObject(override)) return structuredClone(override);
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    if (value === null) {
      out[key] = null;
      continue;
    }
    if (isPlainObject(out[key]) && isPlainObject(value)) {
      out[key] = deepMergeIncremental(out[key], value);
    } else {
      out[key] = structuredClone(value);
    }
  }
  return out;
}

function clampPct(value, field, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error(`${field} 必须为 0–100 的数字`);
  }
  return value;
}

function positiveInt(value, field, min, max, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} 必须为 ${min}–${max} 的整数`);
  }
  return value;
}

function nativeDefinitionName(agentKey) {
  return agentKey.startsWith("dsh-") ? agentKey : `dsh-${agentKey}`;
}

export function validateMergedSubagentConfig(raw, pluginConfig = {}) {
  if (!isPlainObject(raw)) throw new Error("配置根节点必须为 YAML 映射对象");
  if (raw.version !== 1) throw new Error("仅支持 version: 1");

  const quotaIn = isPlainObject(raw.quota) ? raw.quota : {};
  const quota = {
    agyCacheSeconds: positiveInt(quotaIn.agyCacheSeconds, "quota.agyCacheSeconds", 30, 3600, 90),
    cooldownSeconds: positiveInt(quotaIn.cooldownSeconds, "quota.cooldownSeconds", 10, 86400, 300)
  };

  const defaultsIn = isPlainObject(raw.defaults) ? raw.defaults : {};
  const dshPermission = defaultsIn.dshPermission ?? "read-only";
  if (!PERMISSIONS.includes(dshPermission)) {
    throw new Error("defaults.dshPermission 必须为 read-only、workspace-write 或 inherit");
  }
  const systemPromptAppendRaw = defaultsIn.systemPromptAppend;
  if (systemPromptAppendRaw !== undefined && typeof systemPromptAppendRaw !== "string") {
    throw new Error("defaults.systemPromptAppend 必须为字符串");
  }
  const systemPromptAppend = typeof systemPromptAppendRaw === "string" ? systemPromptAppendRaw.trim() : "";
  if (systemPromptAppend.length > 2000 || systemPromptAppend.includes("\0")) {
    throw new Error("defaults.systemPromptAppend 不能超过 2000 个字符且不能包含空字节");
  }
  const defaults = {
    maxConcurrentDshSubagents: positiveInt(defaultsIn.maxConcurrentDshSubagents, "defaults.maxConcurrentDshSubagents", 1, 16, 4),
    maxDepth: positiveInt(defaultsIn.maxDepth, "defaults.maxDepth", 0, 4, 1),
    dshPermission,
    syncNativeDefinitions: defaultsIn.syncNativeDefinitions !== false,
    relaxQuotaThresholdOnExhaustion: defaultsIn.relaxQuotaThresholdOnExhaustion === true,
    proactiveDelegation: defaultsIn.proactiveDelegation !== false,
    subagentStallSeconds: positiveInt(defaultsIn.subagentStallSeconds, "defaults.subagentStallSeconds", 0, 3600, 180),
    subagentMaxTurnSeconds: positiveInt(defaultsIn.subagentMaxTurnSeconds, "defaults.subagentMaxTurnSeconds", 0, 7200, 900),
    systemPromptAppend
  };

  if (!isPlainObject(raw.agents)) throw new Error("agents 必须为对象");
  const agents = {};
  for (const [key, entry] of Object.entries(raw.agents)) {
    if (!/^[a-z][a-z0-9-]{0,43}$/.test(key)) throw new Error(`无效的子 agent 标识：${key}`);
    if (entry === null) continue;
    if (!isPlainObject(entry)) throw new Error(`agents.${key} 必须为对象或 null`);
    const enabled = entry.enabled !== false;
    const kind = entry.kind;
    if (kind === "agy-native") {
      const model = entry.model ?? "inherit";
      if (!["inherit", "flash", "pro"].includes(model)) throw new Error(`agents.${key}.model 仅支持 inherit / flash / pro`);
      const tools = Array.isArray(entry.tools) ? [...new Set(entry.tools)] : ["read_file"];
      if (tools.some((t) => !NATIVE_AGENT_TOOLS.includes(t))) {
        throw new Error(`agents.${key}.tools 包含不受支持的原生工具`);
      }
      const commandExecutionPolicy = entry.commandExecutionPolicy ?? "off";
      if (!["off", "sandbox"].includes(commandExecutionPolicy)) {
        throw new Error(`agents.${key}.commandExecutionPolicy 仅支持 off / sandbox`);
      }
      const description = typeof entry.description === "string" && entry.description.trim()
        ? entry.description.trim()
        : `${key} native subagent`;
      const instructions = typeof entry.instructions === "string" && entry.instructions.trim()
        ? entry.instructions
        : "Follow the parent task instructions and return concise verified findings.";
      const nativeName = nativeDefinitionName(key);
      validateAgentDefinition({ name: nativeName, description, model, instructions, tools, enabled, commandExecutionPolicy });
      const minQuota = clampPct(entry.minQuotaPct, `agents.${key}.minQuotaPct`, undefined);
      agents[key] = {
        key,
        kind: "agy-native",
        nativeName,
        enabled,
        description,
        model,
        min5hPct: clampPct(entry.min5hPct, `agents.${key}.min5hPct`, minQuota ?? 0),
        minWeeklyPct: clampPct(entry.minWeeklyPct, `agents.${key}.minWeeklyPct`, minQuota ?? 0),
        tools,
        commandExecutionPolicy,
        instructions,
        canWrite: tools.includes("edit_file") || tools.includes("write_file") || tools.includes("run_command")
      };
    } else if (kind === "acp") {
      const agentId = typeof entry.agent === "string" && entry.agent.trim()
        ? entry.agent.trim()
        : (typeof entry.preset === "string" && entry.preset.trim() ? entry.preset.trim() : "");
      if (!agentId || !isAcpPreset(agentId, pluginConfig)) {
        throw new Error(`agents.${key}.agent 必须为已配置的 ACP 预设标识（如 codex / claude / codebuddy / agy 等）`);
      }
      const model = typeof entry.model === "string" && entry.model.trim() ? entry.model.trim() : undefined;
      const permission = entry.permission ?? defaults.dshPermission;
      if (!PERMISSIONS.includes(permission)) throw new Error(`agents.${key}.permission 无效`);
      const reasoningEffort = typeof entry.reasoningEffort === "string" && entry.reasoningEffort.trim()
        ? entry.reasoningEffort.trim()
        : undefined;
      const description = typeof entry.description === "string" && entry.description.trim()
        ? entry.description.trim()
        : `${agentId}${model ? `/${model}` : ""} ACP subagent`;
      const minQuota = clampPct(entry.minQuotaPct, `agents.${key}.minQuotaPct`, undefined);
      agents[key] = {
        key,
        kind: "acp",
        agent: agentId,
        preset: agentId,
        provider: agentId,
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        enabled,
        description,
        permission,
        min5hPct: clampPct(entry.min5hPct, `agents.${key}.min5hPct`, minQuota ?? 0),
        minWeeklyPct: clampPct(entry.minWeeklyPct, `agents.${key}.minWeeklyPct`, minQuota ?? 0),
        allowSchedule: entry.allowSchedule === true,
        canWrite: permission !== "read-only"
      };
    } else if (kind === "dsh") {
      const preset = typeof entry.preset === "string" && entry.preset.trim() ? entry.preset.trim() : "standard";
      if (isAcpPreset(preset, pluginConfig)) {
        throw new Error(`agents.${key} 请使用 kind: acp 并设置 agent: ${preset} 来调度原生 ACP 子 agent`);
      }
      const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
      const model = typeof entry.model === "string" ? entry.model.trim() : "";
      if (!provider || isAcpProvider(provider, pluginConfig)) {
        throw new Error(`agents.${key}.provider 必须为非 ACP 的 DSH 模型提供方（若要使用 ${provider || "ACP"} 原生 ACP，请改为 kind: acp + agent: ${provider || "codex"}）`);
      }
      if (!model) throw new Error(`agents.${key}.model 不能为空`);
      const permission = entry.permission ?? defaults.dshPermission;
      if (!PERMISSIONS.includes(permission)) throw new Error(`agents.${key}.permission 无效`);
      const reasoningEffort = typeof entry.reasoningEffort === "string" && entry.reasoningEffort.trim()
        ? entry.reasoningEffort.trim()
        : undefined;
      const description = typeof entry.description === "string" && entry.description.trim()
        ? entry.description.trim()
        : `${provider}/${model} subagent`;
      agents[key] = {
        key,
        kind: "dsh",
        enabled,
        description,
        preset,
        provider,
        model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        permission,
        allowSchedule: entry.allowSchedule === true,
        canWrite: permission !== "read-only"
      };
    } else {
      throw new Error(`agents.${key}.kind 必须为 agy-native、acp 或 dsh`);
    }
  }

  const routingIn = isPlainObject(raw.routing) ? raw.routing : {};
  const routing = {};
  const routingLevels = [...COMPLEXITIES];
  for (const key of Object.keys(routingIn)) {
    if (COMPLEXITIES.includes(key)) continue;
    if (routingIn[key] === null) continue;
    if (!ROUTING_KEY_RE.test(key)) throw new Error(`routing 包含无效路由类型名：${key}`);
    routingLevels.push(key);
  }
  for (const level of routingLevels) {
    const rawList = routingIn[level];
    if (rawList !== undefined && !Array.isArray(rawList)) {
      throw new Error(`routing.${level} 必须为角色名数组`);
    }
    const list = Array.isArray(rawList) ? rawList : [];
    const cleaned = [];
    for (const ref of list) {
      if (typeof ref !== "string" || !ref.trim()) throw new Error(`routing.${level} 包含无效角色名`);
      if (!Object.hasOwn(agents, ref)) {
        if (raw.agents && raw.agents[ref] === null) continue;
        throw new Error(`routing.${level} 引用了未定义的角色：${ref}`);
      }
      if (!cleaned.includes(ref)) cleaned.push(ref);
    }
    routing[level] = cleaned;
  }

  const fallbackIn = isPlainObject(raw.fallback) ? raw.fallback : {};
  const fallback = {
    autoFallbackOnPreflight: fallbackIn.autoFallbackOnPreflight !== false,
    autoFallbackOnCleanFailure: fallbackIn.autoFallbackOnCleanFailure !== false,
    maxFallbackAttempts: positiveInt(fallbackIn.maxFallbackAttempts, "fallback.maxFallbackAttempts", 0, 5, 2)
  };

  const schedIn = isPlainObject(raw.schedule) ? raw.schedule : {};
  const schedule = {
    enabled: schedIn.enabled !== false,
    allowSubagentCreate: schedIn.allowSubagentCreate === true,
    maxTasksPerSession: positiveInt(schedIn.maxTasksPerSession, "schedule.maxTasksPerSession", 1, 100, 10),
    minIntervalSeconds: positiveInt(schedIn.minIntervalSeconds, "schedule.minIntervalSeconds", 60, 86400, 60)
  };

  return { version: 1, quota, defaults, agents, routing, fallback, schedule };
}

async function readSafeYamlFile(filePath) {
  let read;
  try {
    read = await readSafeFile(filePath, { maxBytes: MAX_YAML_BYTES, label: "YAML 配置文件" });
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false, loaded: false, data: undefined, error: null };
    if (error?.code === "ELOOP") return { exists: true, loaded: false, data: undefined, error: "拒绝读取符号链接配置文件" };
    return { exists: true, loaded: false, data: undefined, error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const text = read.text;
    if (!text.trim()) return { exists: true, loaded: true, data: {}, error: null };
    const parsed = yaml.load(text);
    if (!isPlainObject(parsed)) {
      return { exists: true, loaded: false, data: undefined, error: "YAML 根节点必须为映射对象" };
    }
    return { exists: true, loaded: true, data: parsed, error: null };
  } catch (error) {
    return { exists: true, loaded: false, data: undefined, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function loadSubagentConfig({ userConfigPath, workspaceCwd, pluginConfig = {} } = {}) {
  const userPath = userConfigPath ?? join(homedir(), ".dsh", "dsh-acp-client", "subagents.yaml");
  const workspacePath = typeof workspaceCwd === "string" && isAbsolute(workspaceCwd)
    ? join(workspaceCwd, ".dsh", "subagents.yaml")
    : null;
  const sources = [{ layer: "defaults", path: "<built-in>", exists: true, loaded: true, error: null }];
  const errors = [];
  let merged = structuredClone(DEFAULT_SUBAGENT_CONFIG);

  const userLayer = await readSafeYamlFile(userPath);
  sources.push({ layer: "user", path: userPath, exists: userLayer.exists, loaded: userLayer.loaded, error: userLayer.error });
  if (userLayer.error) errors.push(`用户配置 (${userPath}): ${userLayer.error}`);
  else if (userLayer.loaded && userLayer.data) merged = deepMergeIncremental(merged, userLayer.data);

  if (workspacePath) {
    const wsLayer = await readSafeYamlFile(workspacePath);
    sources.push({ layer: "workspace", path: workspacePath, exists: wsLayer.exists, loaded: wsLayer.loaded, error: wsLayer.error });
    if (wsLayer.error) errors.push(`工作区配置 (${workspacePath}): ${wsLayer.error}`);
    else if (wsLayer.loaded && wsLayer.data) merged = deepMergeIncremental(merged, wsLayer.data);
  }

  let config;
  try {
    config = validateMergedSubagentConfig(merged, pluginConfig);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    errors.push(`合并校验失败: ${msg}`);
    config = validateMergedSubagentConfig(structuredClone(DEFAULT_SUBAGENT_CONFIG), pluginConfig);
  }
  return { ok: errors.length === 0, config, sources, errors, userPath, workspacePath };
}

function isManagedMarkdown(text) {
  return new RegExp(`<!-- ${MANAGED_MARK}[A-Za-z0-9_-]+ -->\\r?\\n?$`).test(text);
}

export async function syncManagedNativeDefinitions(cwd, config) {
  if (!cwd || !isAbsolute(cwd) || config?.defaults?.syncNativeDefinitions === false) {
    return { synced: [], skippedForeign: [], removed: [] };
  }
  const nativeEntries = Object.values(config.agents ?? {}).filter((a) => a.kind === "agy-native");
  const dir = await openSafeDir(cwd, [".agents", "agents"], { create: nativeEntries.length > 0, label: "AGY 配置目录" });
  if (!dir) return { synced: [], skippedForeign: [], removed: [] };

  const synced = [];
  const skippedForeign = [];
  const removed = [];
  try {
    const desiredNames = new Set();
    for (const entry of nativeEntries) {
      const fileName = `${entry.nativeName}.md`;
      desiredNames.add(fileName);
      const target = join(dir.path, fileName);
      let existingText = null;
      try {
        const read = await readSafeFile(target, { maxBytes: 32 * 1024, rootDir: dir.root, label: "原生子代理定义" });
        existingText = read.text;
      } catch (e) {
        if (e?.code !== "ENOENT") {
          skippedForeign.push(entry.nativeName);
          continue;
        }
      }
      if (existingText !== null && !isManagedMarkdown(existingText)) {
        skippedForeign.push(entry.nativeName);
        continue;
      }
      const rendered = renderAgentDefinition({
        name: entry.nativeName,
        description: entry.description,
        model: entry.model,
        instructions: entry.instructions,
        tools: entry.tools,
        enabled: entry.enabled,
        commandExecutionPolicy: entry.commandExecutionPolicy
      });
      if (existingText !== null && existingText.replace(/\r\n/g, "\n") === rendered) {
        synced.push(entry.nativeName);
        continue;
      }
      await writeSafeFileAtomic(target, rendered, { tempPrefix: ".dsh-yaml-sync-" });
      synced.push(entry.nativeName);
    }

    const entries = await readdir(dir.path);
    for (const fileName of entries) {
      if (!/^dsh-[a-z][a-z0-9-]*\.md$/.test(fileName) || desiredNames.has(fileName)) continue;
      const target = join(dir.path, fileName);
      try {
        const { text } = await readSafeFile(target, { maxBytes: 32 * 1024, rootDir: dir.root, label: "原生子代理定义" });
        if (isManagedMarkdown(text)) {
          await unlinkSafeFile(target);
          removed.push(fileName.slice(0, -3));
        }
      } catch {}
    }
    return { synced, skippedForeign, removed };
  } finally {
    await dir.close();
  }
}

async function statFingerprint(filePath) {
  if (!filePath) return "none";
  try {
    const info = await lstat(filePath);
    return `${info.ino}:${info.size}:${Math.trunc(info.mtimeMs)}`;
  } catch (error) {
    return error?.code === "ENOENT" ? "absent" : `err:${error?.code ?? "unknown"}`;
  }
}

export function createSubagentConfigManager({ userConfigPath, onConfigApplied, pluginConfig = {} } = {}) {
  const cacheByWorkspace = new Map();
  const resolvedUserPath = userConfigPath ?? join(homedir(), ".dsh", "dsh-acp-client", "subagents.yaml");

  async function resolveForWorkspace(cwd, { reload = false, syncNative = false } = {}) {
    const key = typeof cwd === "string" && isAbsolute(cwd) ? resolve(cwd) : "";
    const workspacePath = key ? join(key, ".dsh", "subagents.yaml") : null;
    const fingerprint = `${await statFingerprint(resolvedUserPath)}|${await statFingerprint(workspacePath)}`;
    const existing = cacheByWorkspace.get(key);
    const changed = Boolean(existing && existing.fingerprint !== fingerprint);

    if (existing && !reload && !changed) {
      if (syncNative && key && !existing.syncedOnce) {
        try {
          existing.sync = await syncManagedNativeDefinitions(key, existing.config);
          existing.syncedOnce = true;
        } catch (error) {
          existing.syncError = error instanceof Error ? error.message : String(error);
        }
      }
      return existing;
    }

    const loaded = await loadSubagentConfig({
      userConfigPath: resolvedUserPath,
      workspaceCwd: key || undefined,
      pluginConfig
    });
    const effective = !loaded.ok && existing
      ? { ...existing, ok: false, sources: loaded.sources, errors: loaded.errors, loadedAt: Date.now(), fingerprint }
      : { ...loaded, loadedAt: Date.now(), fingerprint, sync: null, syncError: null, syncedOnce: false };

    const shouldSync = Boolean(key && effective.ok && (syncNative || (changed && effective.config?.defaults?.syncNativeDefinitions !== false)));
    if (shouldSync) {
      try {
        effective.sync = await syncManagedNativeDefinitions(key, effective.config);
        effective.syncedOnce = true;
        effective.syncError = null;
      } catch (error) {
        effective.syncError = error instanceof Error ? error.message : String(error);
      }
    }
    cacheByWorkspace.set(key, effective);
    try { onConfigApplied?.(effective.config, key); } catch {}
    return effective;
  }

  return { resolveForWorkspace };
}

async function readJsonBody(req, maxBytes = 4096) {
  if (!/^application\/json(?:;|$)/i.test(req.headers?.["content-type"] ?? "")) {
    throw new Error("仅接受 JSON 请求");
  }
  let body = "";
  let bytes = 0;
  for await (const chunk of req) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > maxBytes) throw new Error("请求过大");
    body += chunk;
  }
  const parsed = JSON.parse(body);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("无效 JSON");
  return parsed;
}

export function createYamlConfigRoute(ctx, manager, options = {}) {
  const pluginConfig = options.config || {};
  return async (req, res, peer) => {
    if (!checkTrust(req, res, ctx, peer)) return;
    if (!["GET", "POST"].includes(req.method)) {
      json(res, 405, { ok: false, error: "method" });
      return;
    }
    const mutation = req.method === "POST";
    try {
      let id;
      if (!mutation) {
        const q = new URL(req.url, "http://localhost").searchParams;
        if ([...q.keys()].some((k) => k !== "sessionId") || q.getAll("sessionId").length !== 1) {
          throw new Error("Invalid query");
        }
        id = q.get("sessionId");
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw new Error("Invalid sessionId");
      } else {
        const body = await readJsonBody(req, 4096);
        if (
          Object.keys(body).some((k) => !["sessionId", "action"].includes(k))
          || body.action !== "reload"
          || !/^[A-Za-z0-9_-]{1,200}$/.test(body.sessionId)
        ) {
          throw new Error("Invalid reload request");
        }
        id = body.sessionId;
      }

      const agents = serviceOf(ctx, "agents");
      const controller = serviceOf(ctx, "sessionController");
      let agent = agents?.get?.(id);
      if (!agent && typeof controller?.resolveAgent === "function") {
        const resolved = await controller.resolveAgent(id);
        if (resolved && !("error" in resolved)) agent = resolved.agent;
      }
      if (!agent) {
        json(res, 404, { ok: false, error: "session unavailable" });
        return;
      }
      const preset = presetOf(agent, serviceOf(ctx, "agentPresets"));
      const modelProvider = (() => { try { return agent.model?.current?.()?.provider; } catch { return ""; } })();
      if (!isAcpPreset(preset, pluginConfig) && !isAcpPreset(modelProvider, pluginConfig)) {
        json(res, 409, { ok: false, error: "请在 ACP 会话中查看子 agent 配置" });
        return;
      }
      const cwd = agent.session?.header?.cwd;
      const state = await manager.resolveForWorkspace(cwd, { reload: mutation, syncNative: mutation });
      const routerState = typeof options.routerSnapshot === "function" ? options.routerSnapshot() : null;
      json(res, 200, {
        ok: true,
        sessionId: id,
        valid: state.ok,
        errors: state.errors,
        sources: state.sources,
        userPath: state.userPath,
        workspacePath: state.workspacePath,
        sync: state.sync,
        syncError: state.syncError,
        config: state.config,
        cooldowns: routerState?.cooldowns ?? []
      });
    } catch (error) {
      json(res, 400, { ok: false, error: error instanceof Error ? error.message : "配置不可用" });
    }
  };
}

export function bindYamlConfigServer(ctx, manager, options = {}) {
  return ctx.inject(["webServer", "agents", "sessionController"], (child) => child.effect(() => child.webServer.register({
    kind: "exact",
    path: YAML_CONFIG_PATH,
    auth: "required",
    handler: createYamlConfigRoute(child, manager, options)
  }), "dsh-acp-client: layered YAML subagent config"));
}
