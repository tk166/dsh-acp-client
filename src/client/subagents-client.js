/**
 * Subagent observation & cancellation panel client module.
 * Bridges to 0.5.2 SubagentRouter + MCP DSH subagents via `/plugins/dsh-acp-client/subagents`.
 */

const SA_SUBAGENTS_PATH = "/plugins/dsh-acp-client/subagents";

const SA_SUBAGENT_STATUS_LABELS = {
  running: "运行中",
  requires_action: "等待操作",
  done: "已完成",
  idle: "空闲",
  unknown: "状态未知",
  failed: "失败",
  cancelled: "已取消"
};

function bindSaSubagentsClient(ctx, container, options = {}) {
  const doc = container.ownerDocument;
  const el = (tag, text) => {
    const n = doc.createElement(tag);
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const fetcher = options.fetch ?? globalThis.fetch;
  const selected = options.selectedSessionId ?? (() => saSelectedSessionId(ctx));
  const sessions = () => saClientService(ctx, "sessions");

  const section = el("details");
  section.className = "agy-section";
  section.setAttribute("aria-label", "子 Agent 运行监控与控制");
  section.append(el("summary", "子 Agent 运行监控与控制（0.5.2 基座 + MCP 混合池）"));
  const status = el("p", "尚未收到子任务事件。");
  status.setAttribute("role", "status");
  const list = el("div");
  section.append(status, list);
  container.append(section);

  let active = "";
  let epoch = 0;
  let pending = false;
  let abort;
  let disposed = false;
  let lastKey = "";
  let lastFetch = 0;
  const expanded = new Set();

  const current = (id, stamp) => !disposed && selected() === id && active === id && epoch === stamp;

  function render(value) {
    const children = Array.isArray(value.children) ? value.children : [];
    const key = JSON.stringify([value.connectionId, value.revision, value.available, children.map((c) => [c.id, c.status, c.cancellable])]);
    if (key === lastKey) return;
    lastKey = key;

    for (const detail of list.querySelectorAll("details[data-child]")) {
      if (detail.open) expanded.add(detail.dataset.child);
      else expanded.delete(detail.dataset.child);
    }
    list.replaceChildren();

    const running = children.filter((c) => c.status === "running" || c.state === "running").length;
    options.onCount?.({ running, total: children.length });
    status.textContent = children.length === 0
      ? "当前会话暂无子任务记录。"
      : `${children.length} 个子任务 · ${running} 运行中${value.available === false ? " · 连接已断开，旧状态仅供参考" : ""}`;

    for (const child of children) {
      const card = el("details");
      card.className = "agy-child";
      card.dataset.child = child.id;
      card.open = expanded.has(child.id);
      const st = child.status || child.state || "unknown";
      const kindTag = child.kind === "dsh" ? "[DSH]" : "[ACP]";
      card.append(el("summary", `${kindTag} ${child.label || child.name || child.id} · ${SA_SUBAGENT_STATUS_LABELS[st] ?? st}`));

      const metaLine = el(
        "p",
        `ID：${child.id}${child.dshSessionId && child.dshSessionId !== child.id ? ` · DSH会话：${child.dshSessionId}` : ""}`
      );
      metaLine.className = "agy-muted";
      card.append(metaLine);

      if (child.summary) card.append(el("p", child.summary));
      if (child.error) {
        const errP = el("p", `错误：${child.error}`);
        errP.className = "agy-warn";
        card.append(errP);
      }

      if (child.cancellable) {
        const cancel = el("button", "停止此子任务");
        cancel.type = "button";
        cancel.addEventListener("click", async () => {
          const id = active;
          const stamp = epoch;
          cancel.disabled = true;
          status.textContent = "正在请求停止此子任务…";
          try {
            const response = await fetcher(SA_SUBAGENTS_PATH, {
              method: "POST",
              credentials: "same-origin",
              cache: "no-store",
              headers: { Accept: "application/json", "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "cancel",
                sessionId: id,
                childId: child.id,
                kind: child.kind || "acp",
                connectionId: child.connectionId || value.connectionId || "dsh-subagents",
                revision: Number.isSafeInteger(value.revision) ? value.revision : 0
              }),
              signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(8000) : undefined
            });
            const result = await response.json();
            if (!current(id, stamp)) return;
            if (!response.ok || result?.ok !== true) throw new Error(result?.error ?? `HTTP ${response.status}`);
            status.textContent = "已发送停止请求，等待子任务状态更新。";
            lastFetch = 0;
          } catch (error) {
            if (current(id, stamp)) {
              status.textContent = `停止未确认：${error.message}。将刷新状态。`;
              lastFetch = 0;
            }
          }
        });
        card.append(cancel);
      }
      list.append(card);
    }
  }

  async function refresh() {
    if (pending || !active || Date.now() - lastFetch < (options.intervalMs ?? 2000)) return;
    pending = true;
    lastFetch = Date.now();
    const id = active;
    const stamp = epoch;
    const controller = new AbortController();
    abort = controller;
    try {
      const signal = typeof AbortSignal.any === "function"
        ? AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
        : controller.signal;
      const response = await fetcher(`${SA_SUBAGENTS_PATH}?sessionId=${encodeURIComponent(id)}`, {
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal
      });
      const result = await response.json();
      if (!current(id, stamp)) return;
      if (response.status === 404 && result?.error === "session-not-loaded") {
        render({ sessionId: id, available: true, connectionId: "", revision: 0, children: [] });
        return;
      }
      if (!response.ok || result?.ok !== true || result.sessionId !== id) throw new Error(result?.error ?? `HTTP ${response.status}`);
      render(result.snapshot ?? result);
    } catch (error) {
      if (current(id, stamp)) {
        lastKey = "";
        status.textContent = `子任务状态暂不可用：${error.message}`;
        options.onCount?.({ unknown: true });
      }
    } finally {
      if (abort === controller) {
        pending = false;
        abort = undefined;
      }
    }
  }

  function tick() {
    const id = selected();
    const next = typeof id === "string" && saIsAcpSession(sessions(), id) ? id : "";
    section.hidden = !next;
    if (next !== active) {
      epoch += 1;
      abort?.abort();
      abort = undefined;
      pending = false;
      active = next;
      lastFetch = 0;
      lastKey = "";
      expanded.clear();
      list.replaceChildren();
      status.textContent = "正在读取子任务状态…";
      options.onCount?.({ running: 0, total: 0 });
    }
    if (next) void refresh();
  }

  tick();
  const timer = setInterval(tick, 500);
  if (typeof timer.unref === "function") timer.unref();
  return () => {
    disposed = true;
    epoch += 1;
    clearInterval(timer);
    abort?.abort();
    section.remove();
  };
}
