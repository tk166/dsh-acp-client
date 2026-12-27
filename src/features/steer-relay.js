/**
 * Steer callback relay for ACP sessions.
 *
 * Buffers `agent-message`, `subagent-settled`, and `schedule` user messages
 * arriving while an ACP turn is actively executing and replays them in a single
 * coalesced `agent.followup(...)` notice right after `turn/end` (non-aborted).
 */

import { createUserMessage } from "@deepseek-ai/dsh-llm";

import { isAcpPreset, isAcpProvider, presetOf } from "../dsh/preset.js";
import { serviceOf } from "../util.js";

const RELAY_KINDS = new Set(["agent-message", "subagent-settled", "schedule"]);

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

function formatRelayNotice(items) {
  const header = items.length === 1
    ? "[DSH 子 Agent 回调（在你上一轮执行期间到达，现补投给你）]"
    : `[DSH 子 Agent 回调（共 ${items.length} 条，在你上一轮执行期间到达，现合并补投给你）]`;
  const body = items.map((item, idx) => `${idx + 1}. [${item.kind}] ${item.text}`).join("\n\n");
  return `${header}\n\n${body}`;
}

function isAcpActiveAgent(ctx, agent, config = {}) {
  if (!agent) return false;
  const preset = presetOf(agent, serviceOf(ctx, "agentPresets"));
  if (isAcpPreset(preset, config)) return true;
  try {
    return isAcpProvider(agent.model?.current?.()?.provider, config);
  } catch {
    return false;
  }
}

export function bindSteerCallbackRelay(ctx, { turnRegistry, config = {} } = {}) {
  if (!ctx || typeof ctx.on !== "function") return () => {};
  const pendingBySession = new Map();

  function queueFor(sessionId) {
    let map = pendingBySession.get(sessionId);
    if (!map) {
      map = new Map();
      pendingBySession.set(sessionId, map);
    }
    return map;
  }

  function recordCallback(sessionId, seq, message) {
    const source = message?.source;
    if (!source || typeof source !== "object") return;
    if (!RELAY_KINDS.has(source.kind) || source.relayedByAcp === true) return;
    if (!turnRegistry?.get?.(sessionId)) return;
    const text = messageText(message.content).trim();
    if (!text) return;
    const bucket = queueFor(sessionId);
    const key = message.id ?? `seq:${seq}`;
    if (!bucket.has(key)) {
      bucket.set(key, {
        key,
        seq,
        kind: source.kind,
        senderSessionId: source.senderSessionId ?? sessionId,
        text
      });
    }
  }

  function flushSession(agent, sessionId) {
    const bucket = pendingBySession.get(sessionId);
    if (!bucket || bucket.size === 0) return;
    const items = [...bucket.values()].sort((a, b) => a.seq - b.seq);
    pendingBySession.delete(sessionId);
    setImmediate(() => {
      try {
        const live = serviceOf(ctx, "agents")?.get?.(sessionId) ?? agent;
        if (!live || typeof live.followup !== "function") return;
        if (!isAcpActiveAgent(ctx, live, config)) return;
        const msg = createUserMessage({
          content: [{ type: "text", text: formatRelayNotice(items) }],
          source: {
            kind: "agent-message",
            form: "relay",
            senderSessionId: items[0].senderSessionId,
            relayedByAcp: true
          }
        });
        live.followup(msg);
      } catch {}
    });
  }

  const offEvent = ctx.on("session/event", (session, event) => {
    const id = session?.id;
    if (!id || !event) return;
    const agent = serviceOf(ctx, "agents")?.get?.(id);
    if (!agent || !isAcpActiveAgent(ctx, agent, config)) return;
    if (event.type === "user/message") {
      recordCallback(id, event.seq, event.data);
      return;
    }
    if (event.type === "turn/end") {
      if (event.data?.reason?.kind === "aborted") {
        pendingBySession.delete(id);
        return;
      }
      flushSession(agent, id);
    }
  }, { global: true });

  const offDisposed = ctx.on("agent/disposed", (payload) => {
    const id = payload?.agent?.id;
    if (id) pendingBySession.delete(id);
  });

  return () => {
    pendingBySession.clear();
    try { offEvent?.(); } catch {}
    try { offDisposed?.(); } catch {}
  };
}
