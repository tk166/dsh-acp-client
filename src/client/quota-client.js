/**
 * Quota detail & idle worker cleanup panel client module.
 */

const SA_QUOTA_PATH = "/plugins/dsh-acp-client/quota";
const SA_WORKER_CLEANUP_PATH = "/plugins/dsh-acp-client/workers/cleanup";

function saFormatCleanupStatus(result) {
  const cleaned = Number(result?.cleaned) || 0;
  const skippedBusy = Number(result?.skippedBusy) || 0;
  const failed = Number(result?.failed) || 0;
  const currentBusy = result?.currentBusy === true;
  const suffix = [];
  if (currentBusy && cleaned > 0) suffix.push("当前会话运行中已跳过");
  else if (skippedBusy > 0 && cleaned > 0) suffix.push(`跳过 ${skippedBusy} 个运行中会话`);
  if (failed > 0 && cleaned > 0) suffix.push(`${failed} 个清理失败`);
  if (cleaned > 0) {
    return `已清理 ${cleaned} 个空闲 ACP 进程（保留对话上下文，下次发送自动重连）${suffix.length ? ` · ${suffix.join(" · ")}` : ""}`;
  }
  if (currentBusy) {
    const extra = skippedBusy > 1 ? `（另有 ${skippedBusy - 1} 个会话运行中）` : "";
    return `当前会话运行中，请先停止当前回合后再清理${extra}`;
  }
  if (skippedBusy > 0) return `无空闲 ACP 进程可清理（跳过 ${skippedBusy} 个运行中会话）`;
  if (failed > 0) return `有 ${failed} 个 ACP 进程清理失败，请稍后重试`;
  return "当前无残留的空闲 ACP 进程";
}

function saFormatQuotaReset(iso) {
  if (typeof iso !== "string" || !iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const pad = (n) => String(n).padStart(2, "0");
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return sameDay ? `${hm} 刷新` : `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${hm} 刷新`;
}

function saFormatQuotaBadge(quota) {
  if (!quota || quota.available !== true) return { text: "", tone: "neutral", available: false };
  const buckets = quota.windows ?? quota.gemini;
  const five = buckets?.fiveHour;
  const week = buckets?.weekly;
  const parts = [];
  if (five && typeof five.remainingIntPct === "number") parts.push(`5h ${five.remainingIntPct}%`);
  if (week && typeof week.remainingIntPct === "number") parts.push(`周 ${week.remainingIntPct}%`);
  if (!parts.length && Array.isArray(buckets?.extra) && buckets.extra.length > 0) {
    const first = buckets.extra[0];
    if (first && typeof first.remainingIntPct === "number") {
      parts.push(`${first.window || "额度"} ${first.remainingIntPct}%`);
    }
  }
  if (!parts.length && quota.credits && typeof quota.credits.total === "number") {
    return { text: `积分 ${Math.round(quota.credits.total)}`, tone: "ok", available: true };
  }
  if (!parts.length && quota.usage && typeof quota.usage.monthTokens === "number") {
    return { text: quota.summaryText || `本月 ${quota.usage.monthTokens}`, tone: "ok", available: true };
  }
  if (!parts.length) return { text: "", tone: "neutral", available: false };
  const pctValues = [five?.remainingPct, week?.remainingPct, ...(buckets?.extra ?? []).map((b) => b?.remainingPct)]
    .filter((v) => typeof v === "number");
  const minPct = pctValues.length ? Math.min(...pctValues) : 100;
  const tone = minPct < 10 ? "danger" : (minPct < 20 ? "warn" : "ok");
  return { text: parts.join(" · "), tone, available: true, fiveHourPct: five?.remainingPct ?? null, weeklyPct: week?.remainingPct ?? null };
}

function saResolveAcpProviderForSession(sessions, id) {
  const preset = saPresetOfSession(sessions, id);
  if (typeof isAcpProviderId === "function" && isAcpProviderId(preset)) return preset;
  const provider = saModelOfSession(sessions, id)?.provider;
  if (typeof isAcpProviderId === "function" && isAcpProviderId(provider)) return provider;
  if (preset === "agy" || provider === "agy") return "agy";
  return "";
}

function bindSaQuotaClient(ctx, container, options = {}) {
  const doc = container.ownerDocument;
  const el = (tag, text) => {
    const n = doc.createElement(tag);
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const fetcher = options.fetch ?? globalThis.fetch;
  const selected = options.selectedSessionId ?? (() => saSelectedSessionId(ctx));
  const sessions = () => saClientService(ctx, "sessions");
  const intervalMs = Math.max(30_000, options.intervalMs ?? 90_000);

  const section = el("section");
  section.className = "agy-section agy-quota-section";
  section.setAttribute("aria-label", "ACP 额度与进程清理");
  const header = el("div");
  header.className = "agy-top";
  const heading = el("h3", "额度与后台进程");
  header.append(heading);
  const actions = el("div");
  actions.className = "agy-actions";
  const cleanupBtn = el("button", "清理空闲进程");
  cleanupBtn.type = "button";
  const refreshBtn = el("button", "刷新额度");
  refreshBtn.type = "button";
  actions.append(cleanupBtn, refreshBtn);
  header.append(actions);

  const body = el("div");
  const status = el("p", "等待读取额度…");
  status.className = "agy-muted";
  status.setAttribute("role", "status");
  section.append(header, body, status);
  container.append(section);

  let active = "";
  let activeProvider = "";
  let epoch = 0;
  let pending = false;
  let cleaning = false;
  let abort;
  let cleanupAbort;
  let disposed = false;
  let lastFetch = 0;
  let lastQuota = null;

  const current = (id, provider, stamp) => !disposed && selected() === id && active === id && activeProvider === provider && epoch === stamp;
  const syncButtons = () => {
    if (disposed) return;
    refreshBtn.disabled = pending || cleaning;
    cleanupBtn.disabled = cleaning;
  };

  function render(quota) {
    lastQuota = quota;
    body.replaceChildren();
    const badge = saFormatQuotaBadge(quota);
    options.onSummary?.(badge);
    if (!quota?.available) {
      status.textContent = quota?.error ? `额度暂不可用：${quota.error}` : "当前账号未返回额度信息。";
      return;
    }
    const buckets = quota.windows ?? quota.gemini;
    const five = buckets?.fiveHour;
    const week = buckets?.weekly;
    const extra = Array.isArray(buckets?.extra) ? buckets.extra : [];
    const cards = [];
    if (five) cards.push(["5 小时额度", five]);
    if (week) cards.push(["周额度", week]);
    for (const item of extra) {
      if (item) cards.push([item.name || item.window || "周期额度", item]);
    }
    if (cards.length > 0) {
      const grid = el("div");
      grid.className = "agy-quota-grid";
      for (const [label, bucket] of cards) {
        const card = el("div");
        card.className = "agy-child";
        const pct = typeof bucket.remainingPct === "number" ? `${bucket.remainingPct.toFixed(1)}%` : "未知";
        const reset = saFormatQuotaReset(bucket.resetAt);
        card.append(el("strong", `${label}：${pct}`));
        if (reset) {
          const sub = el("p", reset);
          sub.className = "agy-muted";
          card.append(sub);
        }
        grid.append(card);
      }
      body.append(grid);
    } else if (quota.credits && typeof quota.credits.total === "number") {
      const card = el("div");
      card.className = "agy-child";
      card.append(el("strong", `剩余积分：${Math.round(quota.credits.total)}`));
      body.append(card);
    } else if (quota.summaryText) {
      const pre = el("pre", quota.summaryText);
      pre.className = "agy-native-log";
      body.append(pre);
    }
    const planTag = quota.description ? ` · ${quota.description}` : "";
    const updated = quota.fetchedAt
      ? new Date(quota.fetchedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
      : "";
    status.textContent = `${updated ? `更新于 ${updated}` : "已更新"}${planTag}${quota.stale ? "（缓存）" : ""}${quota.error ? ` · 上次刷新失败：${quota.error}` : ""}`;
  }

  async function fetchQuota(force = false) {
    if (disposed || pending || cleaning || !active) return;
    if (!force && Date.now() - lastFetch < intervalMs) return;
    pending = true;
    lastFetch = Date.now();
    const id = active;
    const provider = activeProvider;
    const stamp = epoch;
    const controller = new AbortController();
    abort = controller;
    syncButtons();
    try {
      const agentQs = provider ? `&agent=${encodeURIComponent(provider)}` : "";
      const url = `${SA_QUOTA_PATH}?sessionId=${encodeURIComponent(id)}${agentQs}${force ? "&refresh=1" : ""}`;
      const signal = typeof AbortSignal.any === "function"
        ? AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)])
        : controller.signal;
      const response = await fetcher(url, { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" }, signal });
      const result = await response.json();
      if (!current(id, provider, stamp)) return;
      if (!response.ok || result?.ok !== true || result.sessionId !== id) throw new Error(result?.error ?? `HTTP ${response.status}`);
      render(result.quota);
    } catch (error) {
      if (current(id, provider, stamp)) {
        status.textContent = `额度读取失败：${error.message}`;
        if (!lastQuota) options.onSummary?.({ text: "", tone: "neutral", available: false });
      }
    } finally {
      if (abort === controller) {
        pending = false;
        abort = undefined;
      }
      syncButtons();
    }
  }

  async function cleanupWorkers() {
    if (disposed || cleaning || !active) return;
    cleaning = true;
    abort?.abort();
    abort = undefined;
    pending = false;
    const id = active;
    const provider = activeProvider;
    const stamp = epoch;
    const controller = new AbortController();
    cleanupAbort = controller;
    syncButtons();
    status.textContent = "正在清理空闲 ACP 会话进程…";
    try {
      const signal = typeof AbortSignal.any === "function"
        ? AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)])
        : controller.signal;
      const response = await fetcher(SA_WORKER_CLEANUP_PATH, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ sessionId: id, scope: "idle" }),
        signal
      });
      const result = await response.json();
      if (!current(id, provider, stamp)) return;
      if (!response.ok || result?.ok !== true || result.sessionId !== id) throw new Error(result?.error ?? `HTTP ${response.status}`);
      if (result.quota) {
        lastFetch = Date.now();
        render(result.quota);
      }
      status.textContent = saFormatCleanupStatus(result);
    } catch (error) {
      if (current(id, provider, stamp)) {
        status.textContent = `清理会话进程失败：${error.message}`;
      }
    } finally {
      if (cleanupAbort === controller) {
        cleaning = false;
        cleanupAbort = undefined;
      }
      syncButtons();
    }
  }

  cleanupBtn.addEventListener("click", () => { void cleanupWorkers(); });
  refreshBtn.addEventListener("click", () => { void fetchQuota(true); });

  function tick() {
    const id = selected();
    const provider = typeof id === "string" ? saResolveAcpProviderForSession(sessions(), id) : "";
    const next = provider ? id : "";
    section.hidden = !next;
    if (next !== active || provider !== activeProvider) {
      epoch += 1;
      abort?.abort();
      abort = undefined;
      pending = false;
      cleanupAbort?.abort();
      cleanupAbort = undefined;
      cleaning = false;
      active = next;
      activeProvider = provider;
      lastFetch = 0;
      lastQuota = null;
      body.replaceChildren();
      status.textContent = next ? "等待读取额度…" : "";
      const tag = provider ? String(provider).toUpperCase() : "ACP";
      heading.textContent = `${tag} 额度与后台进程`;
      syncButtons();
      options.onSummary?.({ text: "", tone: "neutral", available: false });
    }
    if (next) void fetchQuota(false);
  }

  tick();
  const timer = setInterval(tick, 1000);
  if (typeof timer.unref === "function") timer.unref();
  const dispose = () => {
    disposed = true;
    epoch += 1;
    clearInterval(timer);
    abort?.abort();
    cleanupAbort?.abort();
    section.remove();
  };
  dispose.refresh = (force = false) => { void fetchQuota(force); };
  return dispose;
}
