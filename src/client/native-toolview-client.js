/**
 * Native ACP tool receipt renderer (`tool.call.toolview` slot for `acp_native_result`).
 * Preserves rich display for historical `acp_native_result` transcripts and
 * `meta.acpNative` / `meta.acpPermission` badges.
 */

const SA_UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:/i;
const SA_MCP_LABELS = Object.freeze({
  dispatch_subagent: "派发子 Agent",
  get_subagent_routing_state: "查询子 Agent 路由与额度",
  send_dsh_subagent_message: "向子 Agent 发送消息",
  control_dsh_subagent: "控制子 Agent",
  dsh_schedule_create: "创建定时/定期任务",
  dsh_schedule_list: "列出定时/定期任务",
  dsh_schedule_view: "查看定时/定期任务",
  dsh_schedule_edit: "编辑定时/定期任务",
  team_task_create: "创建共享任务",
  team_task_list: "查看共享任务板",
  team_task_get: "读取共享任务详情",
  team_task_update: "更新共享任务"
});

function saFirstString(obj, keys) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return "";
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function saCompact(text, limit = 140) {
  if (typeof text !== "string") return "";
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > limit ? `${s.slice(0, limit - 1)}…` : s;
}

function decodeSaReceiptView(block) {
  const rawArgs = typeof block?.call?.argsRaw === "string"
    ? block.call.argsRaw
    : (typeof block?.argsRaw === "string" ? block.argsRaw : (typeof block?.arguments === "string" ? block.arguments : ""));
  let outer;
  if (rawArgs) {
    try { outer = JSON.parse(rawArgs); } catch {}
  }
  const nativeName = typeof outer?.nativeName === "string" && outer.nativeName.trim()
    ? outer.nativeName.trim()
    : (typeof block?.result?.meta?.acpNative?.name === "string" ? block.result.meta.acpNative.name : "");
  let native;
  if (typeof outer?.nativeArguments === "string") {
    try { native = JSON.parse(outer.nativeArguments); } catch {}
  } else if (outer?.nativeArguments && typeof outer.nativeArguments === "object") {
    native = outer.nativeArguments;
  }
  const callId = String(block?.call?.callId ?? block?.call?.id ?? block?.callId ?? block?.id ?? "");
  const fromSubagent = SA_UUID_PREFIX_RE.test(callId);
  const verb = SA_MCP_LABELS[nativeName] || nativeName || "ACP 工具";
  const summary = typeof outer?.summary === "string" && outer.summary.trim()
    ? outer.summary.trim()
    : (typeof block?.result?.meta?.acpNative?.summary === "string"
        ? block.result.meta.acpNative.summary
        : saCompact(saFirstString(native, ["command", "CommandLine", "file_path", "path", "Path", "query", "description", "title"]), 120));
  const resultContent = Array.isArray(block?.result?.content) ? block.result.content : [];
  const output = resultContent
    .map((p) => (p && typeof p.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
  const isError = block?.result?.isError === true;
  const permission = block?.result?.meta?.acpPermission;
  return { nativeName, native, rawArgs, verb, summary, output, isError, fromSubagent, permission };
}

function applySaNativeToolViewClient(ctx) {
  if (!React || typeof React.createElement !== "function") return () => {};
  const h = React.createElement;

  function AcpNativeResultRow(props) {
    const block = props?.block ?? props;
    const view = decodeSaReceiptView(block);
    const [open, setOpen] = React.useState(false);
    const permBadge = view.permission?.outcome
      ? h("span", {
          style: {
            fontSize: "10.5px",
            padding: "0 5px",
            borderRadius: "4px",
            opacity: 0.78,
            border: "1px solid color-mix(in srgb, CanvasText 20%, transparent)"
          }
        }, view.permission.outcome)
      : null;

    const header = h(
      "div",
      {
        onClick: () => setOpen((v) => !v),
        style: {
          display: "flex",
          alignItems: "center",
          gap: "6px",
          cursor: "pointer",
          fontSize: "12.5px",
          padding: "2px 0"
        }
      },
      h("span", { style: { fontWeight: 600 } }, `${view.fromSubagent ? "[子任务] " : ""}${view.verb}`),
      view.summary ? h("span", { style: { opacity: 0.75, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, view.summary) : null,
      permBadge
    );

    if (!open) return h("div", { style: { minWidth: 0 } }, header);

    let prettyInput = view.rawArgs;
    if (view.native && typeof view.native === "object") {
      try { prettyInput = JSON.stringify(view.native, null, 2); } catch {}
    }

    const body = h(
      "div",
      {
        style: {
          margin: "4px 0 6px 18px",
          padding: "8px 10px",
          borderRadius: "6px",
          border: "1px solid color-mix(in srgb, CanvasText 14%, transparent)",
          background: "color-mix(in srgb, CanvasText 3%, transparent)",
          fontSize: "12px",
          display: "flex",
          flexDirection: "column",
          gap: "8px"
        }
      },
      prettyInput ? h(
        "div",
        null,
        h("div", { style: { fontSize: "11px", opacity: 0.65, marginBottom: "2px" } }, `输入 (${view.nativeName || "native"})`),
        h("pre", { style: { margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "200px", overflow: "auto", fontFamily: "ui-monospace,SFMono-Regular,Menlo,monospace" } }, prettyInput.slice(0, 8000))
      ) : null,
      view.output ? h(
        "div",
        null,
        h("div", { style: { fontSize: "11px", opacity: 0.65, marginBottom: "2px" } }, view.isError ? "错误输出" : "输出"),
        h("pre", { style: { margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "260px", overflow: "auto", fontFamily: "ui-monospace,SFMono-Regular,Menlo,monospace", color: view.isError ? "#dc2626" : "inherit" } }, view.output.slice(0, 12000))
      ) : null
    );
    return h("div", { style: { minWidth: 0 } }, header, body);
  }

  const register = (slots) => {
    if (!slots || typeof slots.inject !== "function" || typeof slots.register !== "function") return () => {};
    try {
      slots.inject("tool.call.toolview", () => slots.register({ name: "tool.call.toolview", key: "acp_native_result" }, AcpNativeResultRow));
    } catch {}
    return () => {};
  };

  if (typeof ctx?.inject === "function") {
    try {
      return ctx.inject(["slots"], (child) => {
        try { register(child.slots); } catch {}
      });
    } catch {
      return () => {};
    }
  }
  try {
    if (ctx?.slots) return register(ctx.slots);
  } catch {}
  return () => {};
}
