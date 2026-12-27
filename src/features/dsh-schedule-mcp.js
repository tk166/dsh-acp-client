/**
 * Durable DSH schedule MCP tool definitions & handlers (`dsh_schedule_*`).
 *
 * Bridges ACP agents to DSH Host's durable `ctx.schedule` service so scheduled
 * tasks persist across restarts and appear in the DSH Automation sidebar.
 */

import { isAcpPreset, presetOf } from "../dsh/preset.js";
import { serviceOf } from "../util.js";

const brandString = (value) => String(value);

let cachedFormatScheduleLocalTime;
async function loadFormatScheduleLocalTime() {
  if (cachedFormatScheduleLocalTime !== undefined) return cachedFormatScheduleLocalTime;
  try {
    const mod = await import("@deepseek-ai/dsh-schedule");
    cachedFormatScheduleLocalTime = typeof mod.formatScheduleLocalTime === "function" ? mod.formatScheduleLocalTime : null;
  } catch {
    cachedFormatScheduleLocalTime = null;
  }
  return cachedFormatScheduleLocalTime;
}

const DEFAULT_MAX_TASKS_PER_SESSION = 10;
const DEFAULT_MIN_INTERVAL_SECONDS = 60;

export const SCHEDULE_TOOLS = Object.freeze([
  {
    name: "dsh_schedule_create",
    description: "Create a durable scheduled or recurring task in DSH Host (`ctx.schedule`) so it appears directly in the DSH Automation sidebar and survives restarts. Use this (not volatile in-process timers) whenever the user asks for future reminders, cron jobs, daily/weekly reports, or automated checks. Only create at the user's explicit request.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short task title (action + object, max 120 chars, omit time/status)." },
        prompt: { type: "string", description: "Instruction delivered when the schedule triggers." },
        timing: {
          type: "object",
          description: 'Schedule timing rule. Supported kinds: after ({kind:"after", after_seconds}), at ({kind:"at", at}), every ({kind:"every", every_seconds}), daily ({kind:"daily", time:"HH:MM:SS", time_zone}), weekly ({kind:"weekly", time:"HH:MM:SS", weekdays:[1..7], time_zone}), cron ({kind:"cron", expression:"m h dom mon dow", time_zone}), rrule ({kind:"rrule", rrule}).',
          properties: {
            kind: { type: "string", enum: ["after", "at", "every", "daily", "weekly", "cron", "rrule"] },
            after_seconds: { type: "integer" },
            afterSeconds: { type: "integer" },
            at: {},
            every_seconds: { type: "integer" },
            everySeconds: { type: "integer" },
            time: { type: "string" },
            time_zone: { type: "string" },
            timeZone: { type: "string" },
            weekdays: { type: "array", items: { type: "integer" } },
            expression: { type: "string" },
            rrule: { type: "string" },
            daily: { type: "object" },
            weekly: { type: "object" },
            cron: { type: "object" }
          },
          required: ["kind"]
        },
        target: { type: "string", enum: ["this_session", "new_once", "new"], description: "Delivery target (default this_session)." },
        targetPreset: { type: "string", description: 'Optional preset for new/new_once sessions (e.g. "agy", "codex", or "standard"); defaults to current session preset.' }
      },
      required: ["title", "prompt", "timing"],
      additionalProperties: false
    }
  },
  {
    name: "dsh_schedule_list",
    description: "List durable scheduled tasks registered in DSH Automation sidebar.",
    inputSchema: {
      type: "object",
      properties: {
        active: { type: "boolean", description: "Filter by active (true) or paused/ended (false); omit for all." },
        limit: { type: "integer" },
        offset: { type: "integer" }
      },
      additionalProperties: false
    }
  },
  {
    name: "dsh_schedule_view",
    description: "View one DSH scheduled task by id.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false
    }
  },
  {
    name: "dsh_schedule_edit",
    description: "Update, pause, resume, or delete a DSH scheduled task by id.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        action: { type: "string", enum: ["update", "delete"] },
        title: { type: "string" },
        prompt: { type: "string" },
        timing: { type: "object" },
        target: { type: "string", enum: ["this_session", "new_once", "new"] },
        targetPreset: { type: "string" },
        active: { type: "boolean" },
        expectedUpdatedAt: { type: ["string", "null"] }
      },
      required: ["id", "action"],
      additionalProperties: false
    }
  }
]);

export const SCHEDULE_SYSTEM_APPEND = [
  "NEVER call the built-in volatile `schedule` tool or shell `sleep` loops for user-requested reminders, delayed checks, or recurring tasks (built-in volatile timers do NOT persist across restarts and do NOT appear in the DSH Automation sidebar).",
  "ALWAYS use the `dsh-subagents` MCP tools `dsh_schedule_create`, `dsh_schedule_list`, `dsh_schedule_view`, and `dsh_schedule_edit` so tasks are persisted in `~/.dsh/schedule.json` and shown in the DSH Automation sidebar.",
  "Only create or modify scheduled tasks upon explicit user request."
].join(" ");

function normalizeTimeString(value) {
  if (typeof value !== "string") return "";
  const s = value.trim();
  return /^\d{2}:\d{2}$/.test(s) ? `${s}:00` : s;
}

export function normalizeScheduleTiming(raw, minIntervalSeconds = DEFAULT_MIN_INTERVAL_SECONDS) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("timing 必须为对象");
  const kind = raw.kind;
  if (kind === "after") {
    const secs = raw.after_seconds ?? raw.afterSeconds;
    if (!Number.isInteger(secs) || secs < 1) throw new Error("after_seconds 必须为正整数");
    return { kind: "after", after_seconds: secs };
  }
  if (kind === "at") {
    if (!raw.at) throw new Error("at 不能为空");
    return { kind: "at", at: raw.at };
  }
  if (kind === "every") {
    const secs = raw.every_seconds ?? raw.everySeconds;
    if (!Number.isInteger(secs) || secs < minIntervalSeconds) {
      throw new Error(`every_seconds 必须为 >= ${minIntervalSeconds} 的整数`);
    }
    return { kind: "every", every_seconds: secs };
  }
  if (kind === "daily") {
    const src = raw.daily && typeof raw.daily === "object" ? raw.daily : raw;
    const time = normalizeTimeString(src.time);
    const time_zone = src.time_zone ?? src.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "Asia/Shanghai";
    if (!time) throw new Error('daily.time 不能为空（如 "09:00:00"）');
    return { kind: "daily", daily: { time, time_zone } };
  }
  if (kind === "weekly") {
    const src = raw.weekly && typeof raw.weekly === "object" ? raw.weekly : raw;
    const time = normalizeTimeString(src.time);
    const time_zone = src.time_zone ?? src.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "Asia/Shanghai";
    const weekdays = src.weekdays;
    if (!time || !Array.isArray(weekdays) || !weekdays.length) throw new Error("weekly 需要 time 与 weekdays（1-7）");
    return { kind: "weekly", weekly: { time, time_zone, weekdays } };
  }
  if (kind === "cron") {
    const src = raw.cron && typeof raw.cron === "object" ? raw.cron : raw;
    const expression = typeof src.expression === "string" ? src.expression.trim() : "";
    const time_zone = src.time_zone ?? src.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "Asia/Shanghai";
    if (!expression) throw new Error("cron.expression 不能为空");
    return { kind: "cron", cron: { expression, time_zone } };
  }
  if (kind === "rrule") {
    const rrule = typeof raw.rrule === "string" ? raw.rrule.trim() : "";
    if (!rrule) throw new Error("rrule 不能为空");
    return { kind: "rrule", rrule };
  }
  throw new Error(`不支持的 timing.kind: ${String(kind)}`);
}

function resolveTarget(ctx, parentAgent, target = "this_session", targetPreset) {
  if (target === "this_session") {
    return { kind: "session", sessionId: parentAgent.session.id };
  }
  const cwd = parentAgent.session?.header?.cwd;
  const currentPreset = presetOf(parentAgent, serviceOf(ctx, "agentPresets")) || parentAgent.session?.header?.agentPreset || "agy";
  const chosenPreset = typeof targetPreset === "string" && targetPreset.trim() ? targetPreset.trim() : currentPreset;
  if (target === "new_once" || target === "new") {
    return {
      kind: target,
      create: {
        ...(cwd ? { cwd } : {}),
        ...(chosenPreset ? { agentPreset: chosenPreset } : {})
      }
    };
  }
  throw new Error(`不支持的 target: ${String(target)}`);
}

async function summarizeTask(task) {
  let scheduledAtLocal = task.scheduledAt;
  try {
    const formatter = await loadFormatScheduleLocalTime();
    if (formatter) scheduledAtLocal = formatter(task, task.scheduledAt);
  } catch {}
  return {
    id: task.id,
    kind: task.kind,
    title: task.title,
    prompt: task.prompt,
    scheduledAt: task.scheduledAt,
    scheduledAtLocal,
    target: task.target,
    status: task.status,
    updatedAt: task.updatedAt,
    ...(task.lastDelivery ? { lastDelivery: task.lastDelivery } : {})
  };
}

export async function handleScheduleToolCall({ ctx, parentAgent, config, pluginConfig = {}, name, args = {}, callerTag } = {}) {
  const schedule = serviceOf(ctx, "schedule");
  if (!schedule) return { ok: false, error: "当前 DSH 环境未启用 schedule 服务" };
  const schedCfg = config?.schedule ?? {};
  if (schedCfg.enabled === false) return { ok: false, error: "YAML 配置已禁用 ACP 定时任务桥接" };

  const maxTasks = schedCfg.maxTasksPerSession ?? DEFAULT_MAX_TASKS_PER_SESSION;
  const minInterval = schedCfg.minIntervalSeconds ?? DEFAULT_MIN_INTERVAL_SECONDS;

  if (name === "dsh_schedule_create") {
    const title = typeof args.title === "string" ? args.title.trim() : "";
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!title || !prompt) return { ok: false, error: "title 和 prompt 为必填非空字符串" };
    if (args.targetPreset && isAcpPreset(args.targetPreset, pluginConfig) && Array.isArray(pluginConfig.onlyAgents) && pluginConfig.onlyAgents.length > 0 && !pluginConfig.onlyAgents.includes(args.targetPreset)) {
      return { ok: false, error: `不支持的 targetPreset: ${args.targetPreset}` };
    }
    const existing = await schedule.list({ active: true, limit: 500, offset: 0 });
    const ownActiveCount = (existing.items ?? []).filter(
      (item) => item.target?.sessionId === parentAgent.session.id || item.involvedSessionIds?.includes?.(parentAgent.session.id)
    ).length;
    if (ownActiveCount >= maxTasks) {
      return { ok: false, error: `已达到本会话活跃定时任务上限 (${maxTasks})，请先暂停或删除旧任务` };
    }
    const timing = normalizeScheduleTiming(args.timing, minInterval);
    const target = resolveTarget(ctx, parentAgent, args.target ?? "this_session", args.targetPreset);
    const taggedPrompt = callerTag ? `[由授权子 Agent ${callerTag} 创建]\n${prompt}` : prompt;
    const created = await schedule.create({ title, prompt: taggedPrompt, timing, target }, parentAgent.session.id);
    return { ok: true, task: await summarizeTask(created) };
  }

  if (name === "dsh_schedule_list") {
    const page = await schedule.list({
      ...(typeof args.active === "boolean" ? { active: args.active } : {}),
      ...(Number.isInteger(args.limit) ? { limit: args.limit } : {}),
      ...(Number.isInteger(args.offset) ? { offset: args.offset } : {})
    });
    const items = await Promise.all((page.items ?? []).map(summarizeTask));
    return {
      ok: true,
      items,
      shown: page.shown ?? items.length,
      total: page.total ?? items.length
    };
  }

  if (name === "dsh_schedule_view") {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    if (!id) return { ok: false, error: "id 不能为空" };
    const result = await schedule.view({ id: brandString(id) });
    if (!result || result.found === false) return { ok: false, code: "schedule_not_found", id };
    return { ok: true, task: await summarizeTask(result.task ?? result) };
  }

  if (name === "dsh_schedule_edit") {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    if (!id) return { ok: false, error: "id 不能为空" };
    const expected = Object.hasOwn(args, "expectedUpdatedAt") ? { expectedUpdatedAt: args.expectedUpdatedAt } : {};
    if (args.action === "delete") {
      const res = await schedule.edit({ id: brandString(id), action: "delete", ...expected }, parentAgent.session.id);
      return { ok: true, result: res };
    }
    if (args.action === "update") {
      const patch = {};
      if (typeof args.title === "string") patch.title = args.title.trim();
      if (typeof args.prompt === "string") patch.prompt = args.prompt.trim();
      if (typeof args.active === "boolean") patch.active = args.active;
      if (args.timing !== undefined) patch.timing = normalizeScheduleTiming(args.timing, minInterval);
      if (args.target !== undefined) patch.target = resolveTarget(ctx, parentAgent, args.target, args.targetPreset);
      if (!Object.keys(patch).length) return { ok: false, error: "update 至少需要提供一个修改字段" };
      const res = await schedule.edit({ id: brandString(id), action: "update", patch, ...expected }, parentAgent.session.id);
      return { ok: true, task: res?.task ? await summarizeTask(res.task) : res };
    }
    return { ok: false, error: "action 仅支持 update 或 delete" };
  }

  return { ok: false, error: `未知定时任务工具：${name}` };
}
