/**
 * Workspace native subagent definition CRUD (`/plugins/dsh-acp-client/subagent-config`).
 *
 * Cross-platform port of sa01's `subagent-config-server.js` using
 * `src/util/safe-fs.js` (no Linux-only `/proc/self/fd/` traversal).
 */

import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { isAcpPreset, presetOf } from "../dsh/preset.js";
import { checkTrust, json } from "../dsh/routes.js";
import { openSafeDir, readSafeFile, writeSafeFileAtomic } from "../util/safe-fs.js";
import { serviceOf } from "../util.js";

export const SUBAGENT_CONFIG_PATH = "/plugins/dsh-acp-client/subagent-config";
export const MANAGED_MARK = "dsh-acp-client-config-v1:";
export const NATIVE_AGENT_TOOLS = Object.freeze(["read_file", "edit_file", "write_file", "run_command", "send_message"]);

const MAX_DEF_BYTES = 32 * 1024;
const digest = (text) => createHash("sha256").update(text).digest("hex");
const locks = new Map();

export function validateAgentDefinition(value) {
  if (
    !value
    || typeof value !== "object"
    || Array.isArray(value)
    || Object.keys(value).some((k) => !["name", "description", "model", "instructions", "tools", "enabled", "commandExecutionPolicy"].includes(k))
  ) {
    throw new Error("Invalid agent configuration");
  }
  if (typeof value.name !== "string" || !/^dsh-[a-z][a-z0-9-]{0,47}$/.test(value.name)) {
    throw new Error("名称必须为 dsh- 开头的小写字母、数字和连字符");
  }
  if (typeof value.description !== "string" || !value.description.trim() || value.description.length > 500 || /[\x00-\x1f]/.test(value.description)) {
    throw new Error("描述需要为 1–500 个可见字符");
  }
  if (!["inherit", "flash", "pro"].includes(value.model)) {
    throw new Error("模型档位只支持 inherit、flash、pro");
  }
  if (typeof value.instructions !== "string" || !value.instructions.trim() || value.instructions.length > 8000 || value.instructions.includes("\0")) {
    throw new Error("任务说明需要为 1–8000 个字符");
  }
  if (
    !Array.isArray(value.tools)
    || value.tools.length > NATIVE_AGENT_TOOLS.length
    || value.tools.some((t) => !NATIVE_AGENT_TOOLS.includes(t))
    || new Set(value.tools).size !== value.tools.length
  ) {
    throw new Error("工具名称不受支持");
  }
  if (typeof value.enabled !== "boolean" || !["sandbox", "off"].includes(value.commandExecutionPolicy)) {
    throw new Error("无效的启用状态或命令策略");
  }
  return {
    name: value.name,
    description: value.description.trim(),
    model: value.model,
    instructions: value.instructions,
    tools: [...value.tools],
    enabled: value.enabled,
    commandExecutionPolicy: value.commandExecutionPolicy
  };
}

export function renderAgentDefinition(input) {
  const v = validateAgentDefinition(input);
  return `---
name: ${JSON.stringify(v.name)}
description: ${JSON.stringify(v.description)}
mainAgent: false
subagent: ${v.enabled}
model: ${v.model}
commandExecutionPolicy: ${v.commandExecutionPolicy}
tools: ${JSON.stringify(v.tools)}
---

${v.instructions}

<!-- ${MANAGED_MARK}${Buffer.from(JSON.stringify(v)).toString("base64url")} -->
`;
}

export function parseManagedAgentDefinition(text) {
  const encoded = new RegExp(`<!-- ${MANAGED_MARK}([A-Za-z0-9_-]+) -->\\r?\\n?$`).exec(text)?.[1];
  if (!encoded) return undefined;
  try {
    const value = validateAgentDefinition(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
    return renderAgentDefinition(value) === text.replace(/\r\n/g, "\n") ? value : undefined;
  } catch {
    return undefined;
  }
}

async function readDefinitionFile(filePath, rootDir) {
  const { text, info } = await readSafeFile(filePath, {
    maxBytes: MAX_DEF_BYTES,
    rootDir,
    label: "配置文件"
  });
  return { text, hash: digest(text), info };
}

export async function listWorkspaceAgents(cwd) {
  const dir = await openSafeDir(cwd, [".agents", "agents"], { create: false, label: "AGY 配置目录" });
  if (!dir) return { definitions: [], tools: [...NATIVE_AGENT_TOOLS] };
  try {
    const names = await readdir(dir.path);
    if (names.length > 256) throw new Error("配置目录条目过多，暂不扫描");
    const definitions = [];
    for (const fileName of names.sort()) {
      if (!/^[A-Za-z0-9_-]+\.md$/.test(fileName)) continue;
      try {
        const file = await readDefinitionFile(join(dir.path, fileName), dir.root);
        const configuration = parseManagedAgentDefinition(file.text);
        definitions.push(
          configuration
            ? { ...configuration, version: file.hash, managed: true }
            : { name: fileName.slice(0, -3), managed: false }
        );
      } catch {
        definitions.push({ name: fileName.slice(0, -3), managed: false, unavailable: true });
      }
    }
    return { definitions, tools: [...NATIVE_AGENT_TOOLS] };
  } finally {
    await dir.close();
  }
}

export async function saveWorkspaceAgent(cwd, input, expectedVersion) {
  const cfg = validateAgentDefinition(input);
  if (!(expectedVersion === null || (typeof expectedVersion === "string" && /^[a-f0-9]{64}$/.test(expectedVersion)))) {
    throw new Error("需要配置版本；新建时请使用 null");
  }
  const realRoot = await realpath(cwd);
  const key = `${realRoot}\0${cfg.name}`;
  const previous = locks.get(key) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const queued = previous.catch(() => {}).then(() => gate);
  locks.set(key, queued);
  await previous.catch(() => {});

  let dir;
  try {
    dir = await openSafeDir(cwd, [".agents", "agents"], { create: true, label: "AGY 配置目录" });
    const target = join(dir.path, `${cfg.name}.md`);
    let before;
    try {
      before = await readDefinitionFile(target, dir.root);
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }
    if (before && !parseManagedAgentDefinition(before.text)) {
      throw new Error("已有文件不属于此界面管理，拒绝覆盖");
    }
    if ((before?.hash ?? null) !== expectedVersion) {
      throw new Error("配置已经改变，请刷新后再保存");
    }
    const text = renderAgentDefinition(cfg);
    if (Buffer.byteLength(text, "utf8") > MAX_DEF_BYTES) {
      throw new Error("配置文件超过 32 KiB，请缩短说明");
    }
    const current = await lstat(target).catch((e) => {
      if (e?.code === "ENOENT") return undefined;
      throw e;
    });
    if (before
      ? (!current || current.ino !== before.info.ino || current.dev !== before.info.dev || current.mtimeMs !== before.info.mtimeMs)
      : Boolean(current)) {
      throw new Error("配置已被其他程序修改，请刷新");
    }
    await writeSafeFileAtomic(target, text, {
      exclusive: !before,
      tempPrefix: ".dsh-agent-"
    });
    return { ...cfg, version: digest(text), managed: true };
  } finally {
    await dir?.close();
    release();
    if (locks.get(key) === queued) locks.delete(key);
  }
}

async function readJsonBody(req, maxBytes = 16384) {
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

export function createAgentConfigRoute(ctx, options = {}) {
  const config = options.config || {};
  return async (req, res, peer) => {
    if (!checkTrust(req, res, ctx, peer)) return;
    if (!["GET", "POST"].includes(req.method)) {
      json(res, 405, { ok: false, error: "method" });
      return;
    }
    try {
      let id;
      let payload;
      if (req.method === "GET") {
        const q = new URL(req.url, "http://localhost").searchParams;
        if ([...q.keys()].some((k) => k !== "sessionId") || q.getAll("sessionId").length !== 1) {
          throw new Error("Invalid query");
        }
        id = q.get("sessionId");
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw new Error("Invalid sessionId");
      } else {
        payload = await readJsonBody(req);
        if (
          Object.keys(payload).some((k) => !["sessionId", "configuration", "expectedVersion"].includes(k))
          || !/^[A-Za-z0-9_-]{1,200}$/.test(payload.sessionId)
        ) {
          throw new Error("Invalid request");
        }
        id = payload.sessionId;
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
      if (!isAcpPreset(preset, config) && !isAcpPreset(modelProvider, config)) {
        json(res, 409, { ok: false, error: "请在 ACP 会话中配置原生子 agent" });
        return;
      }
      const cwd = agent.session?.header?.cwd;
      if (!isAbsolute(cwd ?? "")) throw new Error("Workspace unavailable");

      if (req.method === "GET") {
        json(res, 200, { ok: true, sessionId: id, scope: "workspace", ...(await listWorkspaceAgents(cwd)) });
        return;
      }
      const definition = await saveWorkspaceAgent(cwd, payload.configuration, payload.expectedVersion);
      json(res, 200, {
        ok: true,
        sessionId: id,
        definition,
        appliesTo: "future-native-invocations",
        message: "已保存到当前工作区；已有子任务不换模型。之后新建或恢复的 AGY 进程会读取定义，请在任务中明确指定该子 agent 名称。"
      });
    } catch (e) {
      json(res, 400, { ok: false, error: e instanceof Error ? e.message : "配置不可用" });
    }
  };
}

export function bindAgentConfigServer(ctx, options = {}) {
  return ctx.inject(["webServer", "agents", "sessionController"], (child) => child.effect(() => child.webServer.register({
    kind: "exact",
    path: SUBAGENT_CONFIG_PATH,
    auth: "required",
    handler: createAgentConfigRoute(child, options)
  }), "dsh-acp-client: workspace subagent configuration"));
}
