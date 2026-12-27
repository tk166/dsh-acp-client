/**
 * Node module loader hook for `npm test`.
 *
 * Resolves optional DSH peer packages (`@deepseek-ai/dsh-*`) from:
 * 1. Normal workspace node_modules (if installed)
 * 2. Local global `@deepseek-ai/dsh` installation (when running on a machine with DSH installed)
 * 3. Lightweight built-in test shims (when running in isolated CI without DSH installed)
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const SHIM_PREFIX = "dsh-test-shim:";

let cachedGlobalDshNodeModules;
export function findGlobalDshNodeModulesSync() {
  if (cachedGlobalDshNodeModules !== undefined) return cachedGlobalDshNodeModules;
  const candidates = [];
  if (process.env.DSH_NODE_MODULES) candidates.push(process.env.DSH_NODE_MODULES);
  const execDir = dirname(process.execPath);
  // Windows global npm prefix is usually beside node.exe or %APPDATA%\npm\node_modules.
  candidates.push(join(execDir, "node_modules", "@deepseek-ai", "dsh", "node_modules"));
  candidates.push(join(dirname(execDir), "lib", "node_modules", "@deepseek-ai", "dsh", "node_modules"));
  if (process.env.APPDATA) {
    candidates.push(join(process.env.APPDATA, "npm", "node_modules", "@deepseek-ai", "dsh", "node_modules"));
  }
  for (const dir of candidates) {
    if (dir && existsSync(join(dir, "@deepseek-ai", "dsh-llm"))) {
      cachedGlobalDshNodeModules = dir;
      return cachedGlobalDshNodeModules;
    }
  }
  cachedGlobalDshNodeModules = null;
  return null;
}

export const SHIM_SOURCES = {
  "@deepseek-ai/dsh-llm": `
import { randomUUID } from "node:crypto";
export class HarnessError extends Error {
  constructor(message, code = "HARNESS_ERROR") {
    super(message);
    this.name = "HarnessError";
    this.code = code;
  }
}
export class LlmAdapter {
  constructor() {}
}
export function createUserMessage(input) {
  if (typeof input === "string") {
    return { id: randomUUID(), role: "user", content: [{ type: "text", text: input }], source: { kind: "user" } };
  }
  const obj = input && typeof input === "object" ? input : {};
  const content = Array.isArray(obj.content) ? obj.content : [{ type: "text", text: String(obj.content ?? "") }];
  return { id: obj.id ?? randomUUID(), role: "user", content, source: obj.source ?? { kind: "user" } };
}
export function createAssistantMessage(input = {}) {
  const content = Array.isArray(input.content) ? input.content : [{ type: "text", text: String(input.content ?? "") }];
  return { id: input.id ?? randomUUID(), role: "assistant", content, ...(input.source ? { source: input.source } : {}) };
}
export function createToolResultMessage({ callId, content, isError } = {}) {
  return {
    id: randomUUID(),
    role: "tool",
    toolCallId: callId,
    source: { kind: "tool", callId },
    content: Array.isArray(content) ? content : [],
    isError: Boolean(isError)
  };
}
`,
  "@deepseek-ai/dsh-agent": `
export function installModelSelection() { return () => {}; }
`,
  "@deepseek-ai/dsh-session": `
export function buildForkSeed(events, boundary) {
  return Array.isArray(events) ? events.filter((e) => e && e.seq <= boundary) : [];
}
`,
  "@deepseek-ai/dsh-brand": `
export function brandString(value) { return String(value); }
`,
  "@deepseek-ai/dsh-schedule": `
export function formatScheduleLocalTime(_task, scheduledAt) { return String(scheduledAt ?? ""); }
`,
  "@deepseek-ai/dsh-tools/pipeline": `
export class NativeToolRegistry {
  constructor(label = "native") {
    this.label = label;
    this._own = new Map();
    this._sources = [];
  }
  register(tool) {
    this._own.set(tool.name, tool);
    return () => { if (this._own.get(tool.name) === tool) this._own.delete(tool.name); };
  }
  include(reg) {
    this._sources.push(reg);
    return () => { const i = this._sources.indexOf(reg); if (i >= 0) this._sources.splice(i, 1); };
  }
  get(name, scope) {
    if (this._own.has(name)) return this._own.get(name);
    for (const s of this._sources) { const f = s.get(name, scope); if (f !== undefined) return f; }
    return undefined;
  }
  getAll(scope) {
    const out = [...this._own.values()];
    const seen = new Set(out.map((t) => t.name));
    for (const s of this._sources) {
      for (const t of s.getAll(scope)) { if (!seen.has(t.name)) { seen.add(t.name); out.push(t); } }
    }
    return out;
  }
}
`
};

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if (!specifier.startsWith("@deepseek-ai/")) throw err;
    const globalNm = findGlobalDshNodeModulesSync();
    if (globalNm && process.env.DSH_FORCE_TEST_SHIMS !== "1") {
      try {
        const fakeParent = pathToFileURL(join(globalNm, "__probe__.mjs")).href;
        return await nextResolve(specifier, { ...context, parentURL: fakeParent });
      } catch {}
    }
    if (Object.hasOwn(SHIM_SOURCES, specifier)) {
      return { url: `${SHIM_PREFIX}${specifier}`, shortCircuit: true };
    }
    throw err;
  }
}

export async function load(url, context, nextLoad) {
  if (url.startsWith(SHIM_PREFIX)) {
    const specifier = url.slice(SHIM_PREFIX.length);
    return {
      format: "module",
      source: SHIM_SOURCES[specifier],
      shortCircuit: true
    };
  }
  return nextLoad(url, context);
}
