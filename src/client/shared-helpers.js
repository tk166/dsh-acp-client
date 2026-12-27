/**
 * Shared client helpers for sa01 parity UI modules.
 * Evaluated inside the `dsh-acp-client` client factory scope.
 */

function saClientService(ctx, serviceName) {
  try {
    const value = ctx && typeof ctx.get === "function" ? ctx.get(serviceName) : undefined;
    if (value !== undefined) return value;
  } catch {}
  try {
    return ctx && ctx[serviceName];
  } catch {
    return undefined;
  }
}

function saPresetOfSession(sessions, id) {
  try {
    const face = sessions && typeof sessions.binding === "function"
      ? sessions.binding(id)?.session?.projections?.faceOf?.("agentPreset")?.getSnapshot?.()
      : undefined;
    if (typeof face === "string" && face !== "") return face;
  } catch {}
  try {
    const projected = sessions?.list?.getSnapshot?.()?.byId?.[id]?.projectionValues?.agentPreset;
    if (typeof projected === "string" && projected !== "") return projected;
  } catch {}
  return undefined;
}

function saModelOfSession(sessions, id) {
  try {
    const selection = sessions && typeof sessions.binding === "function"
      ? sessions.binding(id)?.session?.projections?.faceOf?.("modelSelection")?.getSnapshot?.()
      : undefined;
    return selection?.next ?? selection?.pending ?? selection?.lastUsed;
  } catch {
    return undefined;
  }
}

function saIsAcpSession(sessions, id) {
  const preset = saPresetOfSession(sessions, id);
  if (typeof isAcpProviderId === "function" && isAcpProviderId(preset)) return true;
  const provider = saModelOfSession(sessions, id)?.provider;
  if (typeof isAcpProviderId === "function" && isAcpProviderId(provider)) return true;
  return preset === "agy" || provider === "agy";
}

function saIsAgySession(sessions, id) {
  return saPresetOfSession(sessions, id) === "agy" || saModelOfSession(sessions, id)?.provider === "agy";
}

function saSelectedSessionId(ctx) {
  const current = saClientService(ctx, "uiSession")?.adapter?.current?.getSnapshot?.();
  if (typeof current?.key === "string" && current.key !== "") return current.key;
  const rows = saClientService(ctx, "sessions")?.list?.getSnapshot?.()?.byId;
  if (rows && typeof rows === "object") {
    const found = Object.values(rows).find((row) => row && row.retainedBy && row.retainedBy.mainView > 0);
    if (found && typeof found.id === "string") return found.id;
  }
  return undefined;
}
