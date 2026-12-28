/**
 * Layered YAML subagent policy & workspace native agent configuration UI module.
 */

const SA_YAML_CONFIG_PATH = "/plugins/dsh-acp-client/subagent-yaml";
const SA_AGENT_CONFIG_PATH = "/plugins/dsh-acp-client/subagent-config";

function bindSaYamlConfigClient(ctx, container, options = {}) {
  const doc = container.ownerDocument;
  const el = (tag, text) => {
    const n = doc.createElement(tag);
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const fetcher = options.fetch ?? globalThis.fetch;
  const selected = options.selectedSessionId ?? (() => saSelectedSessionId(ctx));
  const sessions = () => saClientService(ctx, "sessions");

  const details = el("details");
  details.className = "agy-section";
  details.append(el("summary", "子 agent YAML 配置与路由状态"));
  const content = el("div");
  details.append(content);
  container.append(details);

  let active = "";
  let epoch = 0;
  let abort;
  let disposed = false;
  let loaded = false;

  const current = (id, stamp) => !disposed && selected() === id && active === id && stamp === epoch && saIsAcpSession(sessions(), id);

  async function requestYaml(method, id, stamp) {
    abort?.abort();
    abort = new AbortController();
    const signal = typeof AbortSignal.any === "function"
      ? AbortSignal.any([abort.signal, AbortSignal.timeout(8000)])
      : abort.signal;
    const response = await fetcher(method === "GET" ? `${SA_YAML_CONFIG_PATH}?sessionId=${encodeURIComponent(id)}` : SA_YAML_CONFIG_PATH, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json", ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
      ...(method === "POST" ? { body: JSON.stringify({ action: "reload", sessionId: id }) } : {}),
      signal
    });
    const result = await response.json();
    if (!current(id, stamp)) throw new Error("会话已切换");
    if (!response.ok || result?.ok !== true || result.sessionId !== id) throw new Error(result?.error ?? `HTTP ${response.status}`);
    return result;
  }

  async function fetchWorkspaceDefs(id) {
    try {
      const response = await fetcher(`${SA_AGENT_CONFIG_PATH}?sessionId=${encodeURIComponent(id)}`, {
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" }
      });
      const result = await response.json();
      return response.ok && result?.ok === true ? result.definitions || [] : [];
    } catch {
      return [];
    }
  }

  function render(data, wsDefs = []) {
    content.replaceChildren();
    const actions = el("div");
    actions.className = "agy-actions";
    const reload = el("button", "重载 YAML 并同步原生定义");
    reload.type = "button";
    reload.addEventListener("click", () => { void load("POST"); });
    actions.append(reload);
    content.append(actions);

    const paths = el("p", `覆盖顺序：内置默认 → ${data.userPath} → ${data.workspacePath ?? "（无工作区）"}`);
    paths.className = "agy-muted";
    content.append(paths);

    if (Array.isArray(data.errors) && data.errors.length) {
      const warn = el("p", `配置存在错误（已保留上一合法快照）：${data.errors.join("；")}`);
      warn.className = "agy-warn";
      content.append(warn);
    }

    const agents = Object.values(data.config?.agents ?? {});
    if (agents.length) {
      const list = el("div");
      for (const agent of agents) {
        const card = el("div");
        card.className = "agy-child";
        const meta = agent.kind === "dsh"
          ? `DSH · ${agent.provider}/${agent.model} · ${agent.permission}`
          : agent.kind === "acp"
            ? `ACP (${agent.agent}) · ${agent.model || "默认模型"} · ${agent.permission}${agent.min5hPct > 0 || agent.minWeeklyPct > 0 ? ` · 阈值 5h≥${agent.min5hPct}% / 周≥${agent.minWeeklyPct}%` : ""}`
            : `AGY 原生 (${agent.nativeName}) · ${agent.model} · 阈值 5h≥${agent.min5hPct}% / 周≥${agent.minWeeklyPct}%`;
        card.append(el("strong", `${agent.key}${agent.enabled ? "" : "（已禁用）"}`));
        const line = el("p", meta);
        line.className = "agy-muted";
        card.append(line);
        list.append(card);
      }
      content.append(list);
    }

    const routing = data.config?.routing ?? {};
    const routeKeys = ["low", "medium", "high", ...Object.keys(routing).filter((k) => !["low", "medium", "high"].includes(k))];
    const routeLine = routeKeys.map((k) => `${k}: ${(routing[k] ?? []).join(" → ") || "无"}`).join(" | ");
    const routeP = el("p", `路由排序：${routeLine}`);
    routeP.className = "agy-muted";
    content.append(routeP);

    const cooldowns = Array.isArray(data.cooldowns) ? data.cooldowns : [];
    if (cooldowns.length) {
      const cdText = cooldowns.map((c) => `${c.key}（剩余 ${Math.ceil(c.remainingMs / 1000)}s，${c.reason}）`).join("；");
      const cdP = el("p", `冷却中候选：${cdText}`);
      cdP.className = "agy-warn";
      content.append(cdP);
    }

    if (data.sync?.synced?.length) {
      const sp = el("p", `已同步原生定义：${data.sync.synced.join(", ")}`);
      sp.className = "agy-muted";
      content.append(sp);
    }

    if (Array.isArray(wsDefs) && wsDefs.length > 0) {
      const wsInfo = el("p", `工作区 .agents/agents 定义：${wsDefs.map((d) => `${d.name}${d.managed ? "" : "（外部）"}`).join(", ")}`);
      wsInfo.className = "agy-muted";
      content.append(wsInfo);
    }
  }

  async function load(method = "GET") {
    if (!details.open || !active) return;
    const id = active;
    const stamp = epoch;
    if (method === "GET" && loaded) return;
    content.replaceChildren(el("p", method === "POST" ? "正在重载 YAML 配置…" : "正在读取 YAML 配置…"));
    try {
      const result = await requestYaml(method, id, stamp);
      const wsDefs = await fetchWorkspaceDefs(id);
      if (!current(id, stamp)) return;
      loaded = true;
      render(result, wsDefs);
    } catch (error) {
      if (current(id, stamp)) {
        content.replaceChildren(el("p", `读取失败：${error.message}`));
        const retry = el("button", "重试");
        retry.type = "button";
        retry.addEventListener("click", () => {
          loaded = false;
          void load("GET");
        });
        content.append(retry);
      }
    }
  }

  function update() {
    const id = selected();
    const next = typeof id === "string" && saIsAcpSession(sessions(), id) ? id : "";
    details.hidden = !next;
    if (next === active) return;
    active = next;
    epoch += 1;
    abort?.abort();
    loaded = false;
    content.replaceChildren();
    if (next && details.open) void load("GET");
  }

  details.addEventListener("toggle", () => {
    if (details.open) void load("GET");
  });
  update();
  const timer = setInterval(update, 500);
  if (typeof timer.unref === "function") timer.unref();
  return () => {
    disposed = true;
    epoch += 1;
    clearInterval(timer);
    abort?.abort();
    details.remove();
  };
}
