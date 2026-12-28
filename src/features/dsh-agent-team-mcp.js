/**
 * Agent Teams shared task board MCP bridge (`team_task_*`).
 *
 * Bridges ACP Lead agents (AGY, Codex, Claude, etc.) to DSH 0.4.0+'s native
 * `ctx.agentTeams` service so the ACP Lead and DSH teammates share the same
 * durable task DAG, CAS revisions, write-scope overlap advisories, and GUI
 * "共享任务" panel. Gracefully degrades on DSH 0.3.x where `ctx.agentTeams`
 * is absent.
 */

import { serviceOf } from "../util.js";

const brandString = (value) => String(value);

export const TEAM_TOOL_NAMES = Object.freeze([
  "team_task_create",
  "team_task_list",
  "team_task_get",
  "team_task_update"
]);

export const TEAM_TOOLS = Object.freeze([
  {
    name: "team_task_create",
    description: "Create one unowned pending task on the shared Agent Teams task board (requires Agent Teams enabled for this session).",
    inputSchema: {
      type: "object",
      properties: {
        subject: { type: "string", description: "Concise task title." },
        description: { type: "string", description: "Complete task details and acceptance criteria." },
        blocked_by: {
          type: "array",
          items: { type: "string" },
          description: "Task ids that must complete first."
        },
        write_scopes: {
          type: "array",
          items: { type: "string" },
          description: 'Advisory file or directory prefixes relative to the workspace root; no absolute paths or ".." segments. Omit or pass [] if no workspace files will be modified.'
        }
      },
      required: ["subject", "description"],
      additionalProperties: false
    }
  },
  {
    name: "team_task_list",
    description: "List shared Agent Teams tasks, including readiness, owner, revision, blockers, and write-scope warnings.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["pending", "in_progress", "completed"],
          description: "Optional exact status filter."
        },
        owner: {
          type: "string",
          description: 'Optional owner agent name filter (e.g. "lead" or a subagent name); cannot be combined with unowned.'
        },
        unowned: {
          type: "boolean",
          description: "Filter tasks by whether they have no owner; cannot be combined with owner."
        },
        ready: { type: "boolean", description: "Optional readiness filter." },
        cursor: { type: "integer", description: "Zero-based result offset. Defaults to 0." },
        limit: { type: "integer", description: "Number of rows, 1 through 100. Defaults to 50." }
      },
      additionalProperties: false
    }
  },
  {
    name: "team_task_get",
    description: "Read the complete latest value of one shared Agent Teams task before changing or executing it.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Shared task id." }
      },
      required: ["task_id"],
      additionalProperties: false
    }
  },
  {
    name: "team_task_update",
    description: "Compare-and-set a shared Agent Teams task action using the latest revision from team_task_get or team_task_list.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Shared task id." },
        expected_revision: { type: "integer", description: "Current task revision used as the CAS precondition." },
        action: {
          type: "string",
          enum: ["claim", "release", "edit", "set_dependencies", "complete", "reopen", "reassign", "delete"],
          description: "Task transition to apply."
        },
        subject: { type: "string", description: "Replacement title for edit." },
        description: { type: "string", description: "Replacement details for edit." },
        blocked_by: {
          type: "array",
          items: { type: "string" },
          description: "Complete blocker list for set_dependencies."
        },
        write_scopes: {
          type: "array",
          items: { type: "string" },
          description: "Replacement workspace-relative write scopes for edit. Omit to keep current scopes; [] clears them."
        },
        owner: {
          type: "string",
          description: 'Agent name of the root ("lead") or any continuable descendant for root-only reassign; omit to unassign.'
        }
      },
      required: ["task_id", "expected_revision", "action"],
      additionalProperties: false
    }
  }
]);

export function hasAgentTeamsService(ctx) {
  const svc = serviceOf(ctx, "agentTeams");
  return Boolean(svc && typeof svc.isEnabled === "function" && typeof svc.listTasks === "function");
}

export function isAgentTeamEnabled(ctx, agent) {
  if (!agent) return false;
  const svc = serviceOf(ctx, "agentTeams");
  if (!svc || typeof svc.isEnabled !== "function") return false;
  try {
    return svc.isEnabled(agent) === true;
  } catch {
    return false;
  }
}

export function buildAgentTeamContextLines({ hasAgentTeams = false, teamEnabled = false } = {}) {
  if (!hasAgentTeams) return [];
  if (!teamEnabled) {
    return [
      "",
      "3. Shared Team Task Board (`dsh-subagents` MCP): Agent Teams is currently OFF for this session. Do not call `team_task_*` tools unless the user enables Agent Teams."
    ];
  }
  return [
    "",
    "3. Shared Team Task Board (`dsh-subagents` MCP — Agent Teams ENABLED in this session):",
    "You are the Team Lead sharing one working directory and filesystem with all teammates. Edits are immediately visible to every member. Split write work into disjoint scopes, record expected `write_scopes` (workspace-relative prefixes) on shared tasks, and use `blocked_by` when work must be ordered. Write-scope overlap is advisory, not a lock.",
    'Use `"lead"` for yourself or the subagent names returned by `dispatch_subagent` / `control_dsh_subagent({ action: "list" })` as `owner` when assigning or filtering shared tasks. As root Lead, you can `reassign` tasks to `"lead"` or any continuable DSH descendant.',
    "Hybrid teammate rule: DSH teammates (e.g. `kind: dsh`) directly access `team_task_*` and update the board; for `agy-native` or child ACP (`kind: acp`) workers that do not hold direct board tools, update their task status on the board yourself so the Shared Tasks UI stays accurate.",
    "Task changes do NOT wake idle agents or replace messaging. Use `send_dsh_subagent_message` when a teammate needs to act on a task, and wait for required teammates before giving the final answer.",
    '- Create task: call_mcp_tool(ServerName="dsh-subagents", ToolName="team_task_create", Arguments={ subject, description, blocked_by?: string[], write_scopes?: string[] })',
    '- List / Get: `team_task_list({ status?, owner?, unowned?, ready?, cursor?, limit? })`, `team_task_get({ task_id })`',
    '- Update (CAS): `team_task_update({ task_id, expected_revision, action: "claim"|"release"|"edit"|"set_dependencies"|"complete"|"reopen"|"reassign"|"delete", subject?, description?, blocked_by?, write_scopes?, owner? })`'
  ];
}

function withOwnerName(task) {
  if (!task || typeof task !== "object") return task;
  const { ownerId, ownerName, ...rest } = task;
  return ownerId === undefined ? rest : { ...rest, owner: ownerName ?? ownerId };
}

async function resolveOwnerId(ctx, parentAgent, rawOwner, signal) {
  const name = String(rawOwner ?? "").trim();
  if (!name) {
    throw new Error("owner 不能为空字符串");
  }
  const subagents = serviceOf(ctx, "subagents");
  if (subagents && typeof subagents.resolveName === "function") {
    return await subagents.resolveName(parentAgent, name, signal);
  }
  if (name === "lead") return parentAgent.id ?? parentAgent.session?.id;
  return brandString(name);
}

function validateStringArray(value, fieldName) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${fieldName} 必须为字符串数组`);
  }
  return value;
}

export async function handleTeamToolCall({ ctx, parentAgent, name, args = {} }) {
  const agentTeams = serviceOf(ctx, "agentTeams");
  if (!agentTeams || typeof agentTeams.isEnabled !== "function") {
    return { ok: false, error: "当前 DSH 宿主未提供 agentTeams 服务（需要 DSH 0.4.0+）。" };
  }
  if (!parentAgent) {
    return { ok: false, error: `${name} 需要有效的父会话上下文。` };
  }
  if (!isAgentTeamEnabled(ctx, parentAgent)) {
    return {
      ok: false,
      code: "TEAM_DISABLED",
      error: "当前会话未开启「智能体团队协作」模式。请在模型菜单中开启「智能体团队协作」后再调用共享任务板工具。"
    };
  }

  const signal = new AbortController().signal;
  try {
    if (name === "team_task_create") {
      if (typeof args.subject !== "string" || !args.subject.trim()) {
        return { ok: false, error: "team_task_create 需要非空 subject" };
      }
      if (typeof args.description !== "string" || !args.description.trim()) {
        return { ok: false, error: "team_task_create 需要非空 description" };
      }
      const blockedBy = validateStringArray(args.blocked_by, "blocked_by");
      const writeScopes = validateStringArray(args.write_scopes, "write_scopes");
      const task = await agentTeams.createTask(
        parentAgent,
        {
          subject: args.subject,
          description: args.description,
          ...(blockedBy === undefined ? {} : { blockedBy: blockedBy.map(brandString) }),
          ...(writeScopes === undefined ? {} : { writeScopes })
        },
        signal
      );
      return { ok: true, ...withOwnerName(task) };
    }

    if (name === "team_task_list") {
      const cursor = args.cursor ?? 0;
      const limit = args.limit ?? 50;
      if (!Number.isSafeInteger(cursor) || cursor < 0) {
        return { ok: false, error: "cursor 必须为非负安全整数" };
      }
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        return { ok: false, error: "limit 必须为 1 到 100 之间的整数" };
      }
      if (args.owner !== undefined && args.unowned !== undefined) {
        return { ok: false, error: "owner 与 unowned 过滤条件不能同时使用" };
      }
      const owner = args.owner === undefined
        ? undefined
        : await resolveOwnerId(ctx, parentAgent, args.owner, signal);
      const filtered = agentTeams.listTasks(parentAgent).filter((task) =>
        (args.status === undefined || task.status === args.status)
        && (owner === undefined || task.ownerId === owner)
        && (args.unowned === undefined || (task.ownerId === undefined) === args.unowned)
        && (args.ready === undefined || task.ready === args.ready)
      );
      const page = filtered.slice(cursor, cursor + limit);
      return {
        ok: true,
        tasks: page.map(withOwnerName),
        ...(cursor + limit < filtered.length ? { nextCursor: cursor + limit } : {})
      };
    }

    if (name === "team_task_get") {
      if (typeof args.task_id !== "string" || !args.task_id.trim()) {
        return { ok: false, error: "team_task_get 需要非空 task_id" };
      }
      const task = agentTeams.getTask(parentAgent, brandString(args.task_id));
      return { ok: true, ...withOwnerName(task) };
    }

    if (name === "team_task_update") {
      if (typeof args.task_id !== "string" || !args.task_id.trim()) {
        return { ok: false, error: "team_task_update 需要非空 task_id" };
      }
      if (!Number.isSafeInteger(args.expected_revision) || args.expected_revision < 1) {
        return { ok: false, error: "team_task_update 需要正整数 expected_revision" };
      }
      if (typeof args.action !== "string" || !args.action.trim()) {
        return { ok: false, error: "team_task_update 需要 action" };
      }
      const blockedBy = validateStringArray(args.blocked_by, "blocked_by");
      const writeScopes = validateStringArray(args.write_scopes, "write_scopes");
      const owner = args.owner === undefined
        ? undefined
        : await resolveOwnerId(ctx, parentAgent, args.owner, signal);
      const task = await agentTeams.updateTask(
        parentAgent,
        {
          taskId: brandString(args.task_id),
          expectedRevision: args.expected_revision,
          action: args.action,
          ...(args.subject === undefined ? {} : { subject: args.subject }),
          ...(args.description === undefined ? {} : { description: args.description }),
          ...(blockedBy === undefined ? {} : { blockedBy: blockedBy.map(brandString) }),
          ...(writeScopes === undefined ? {} : { writeScopes }),
          ...(owner === undefined ? {} : { owner })
        },
        signal
      );
      return { ok: true, ...withOwnerName(task) };
    }

    return { ok: false, error: `未知共享任务工具：${name}` };
  } catch (error) {
    return {
      ok: false,
      ...(error && typeof error === "object" && typeof error.code === "string" ? { code: error.code } : {}),
      error: error instanceof Error ? error.message : String(error)
    };
  }
}
