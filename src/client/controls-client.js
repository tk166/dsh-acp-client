/**
 * Floating session controls dock assembling Quota/Cleanup, Continuation,
 * Subagent Monitor (0.5.2 base), and YAML Policy Inspector modules.
 */

function bindSaControlsClient(ctx, options = {}) {
  const doc = options.document ?? globalThis.document;
  if (!doc?.body) return () => {};
  const el = (tag, text) => {
    const n = doc.createElement(tag);
    if (text !== undefined) n.textContent = text;
    return n;
  };

  const existing = doc.getElementById("agy-session-controls");
  if (existing) existing.remove();

  const root = el("aside");
  root.id = "agy-session-controls";
  root.setAttribute("aria-label", "会话模式、ACP 额度与子 agent 控制");

  const style = el("style");
  style.textContent = `#agy-session-controls{position:fixed;right:18px;bottom:88px;z-index:45;font:13px/1.5 system-ui,sans-serif;color:CanvasText;color-scheme:light dark}#agy-session-controls [hidden]{display:none!important}#agy-session-controls button,#agy-session-controls select,#agy-session-controls input,#agy-session-controls textarea{font:inherit;color:inherit;background:Field;border:1px solid color-mix(in srgb,CanvasText 22%,transparent);border-radius:6px;padding:6px 8px;box-sizing:border-box}#agy-session-controls button{cursor:pointer}#agy-session-controls button:disabled{opacity:.55;cursor:default}#agy-session-controls button:focus-visible,#agy-session-controls summary:focus-visible{outline:2px solid Highlight;outline-offset:2px}#agy-session-controls .agy-panel{background:Canvas;border:1px solid color-mix(in srgb,CanvasText 22%,transparent);border-radius:10px;width:min(440px,calc(100vw - 36px));max-height:72vh;overflow:auto;padding:14px;box-shadow:0 6px 24px #0003;margin-bottom:8px}#agy-session-controls h2{font-size:15px;margin:0}#agy-session-controls h3{font-size:14px;margin:5px 0}#agy-session-controls .agy-top,#agy-session-controls .agy-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}#agy-session-controls .agy-top{justify-content:space-between}#agy-session-controls .agy-section{border-top:1px solid color-mix(in srgb,CanvasText 15%,transparent);margin-top:12px;padding-top:10px}#agy-session-controls .agy-child{padding:8px;margin-top:6px;background:color-mix(in srgb,CanvasText 4%,Canvas);border-radius:6px}#agy-session-controls .agy-quota-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:6px}#agy-session-controls summary{cursor:pointer}#agy-session-controls .agy-muted{font-size:12px;opacity:.75}#agy-session-controls .agy-warn{font-size:12px;color:#b45309}#agy-session-controls .agy-native-log{white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto;font-size:12px}#agy-session-controls .agy-field{display:flex;flex-direction:column;gap:4px;margin:10px 0}#agy-session-controls p{overflow-wrap:anywhere;margin:4px 0}#agy-session-controls .agy-toggle{float:right;background:Canvas;box-shadow:0 2px 10px #0002}#agy-session-controls .agy-toggle[data-quota-tone="warn"]{border-color:#d97706}#agy-session-controls .agy-toggle[data-quota-tone="danger"]{border-color:#dc2626}`;

  const panel = el("div");
  panel.className = "agy-panel";
  panel.hidden = true;
  panel.id = "agy-session-controls-panel";
  panel.setAttribute("role", "region");
  panel.setAttribute("aria-label", "会话与 ACP 控制");

  const top = el("div");
  top.className = "agy-top";
  const title = el("h2", "会话继续与 ACP 控制");
  const close = el("button", "关闭");
  close.type = "button";
  close.setAttribute("aria-label", "关闭会话控制面板");
  top.append(title, close);
  panel.append(top);

  const quotaBox = el("div");
  const modes = el("section");
  const children = el("div");
  const configuration = el("div");
  panel.append(quotaBox, modes, children, configuration);

  const toggle = el("button", "会话与 AGY");
  toggle.type = "button";
  toggle.className = "agy-toggle";
  toggle.setAttribute("aria-controls", panel.id);
  toggle.setAttribute("aria-expanded", "false");
  root.append(style, panel, toggle);
  doc.body.append(root);

  const setOpen = (value) => {
    panel.hidden = !value;
    toggle.setAttribute("aria-expanded", String(value));
    if (value) {
      disposeModes?.refresh?.();
      disposeQuota?.refresh?.(false);
    } else {
      toggle.focus?.();
    }
  };
  toggle.addEventListener("click", () => setOpen(panel.hidden));
  close.addEventListener("click", () => setOpen(false));
  root.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      setOpen(false);
    }
  });

  const selected = options.selectedSessionId ?? (() => saSelectedSessionId(ctx));
  const sessions = () => saClientService(ctx, "sessions");
  let count = {};
  let quotaSummary = { text: "", tone: "neutral", available: false };
  let disposed = false;

  function update() {
    const id = selected();
    root.hidden = !id;
    if (!id) return;
    const isAcp = saIsAcpSession(sessions(), id);
    const preset = saPresetOfSession(sessions(), id);
    if (isAcp) {
      const tag = preset === "agy" || !preset ? "AGY" : String(preset).toUpperCase();
      const parts = [tag];
      if (quotaSummary.available && quotaSummary.text) parts.push(quotaSummary.text);
      else parts.push("子 agent");
      if (count.unknown) parts.push("状态未知");
      else if (count.total) parts.push(`${count.running ?? 0} 运行 / ${count.total}`);
      toggle.textContent = parts.join(" · ");
      toggle.dataset.quotaTone = quotaSummary.tone ?? "neutral";
      title.textContent = `${tag} · 额度、子任务与会话继续`;
    } else {
      toggle.textContent = "会话继续";
      delete toggle.dataset.quotaTone;
      title.textContent = "Fork 后选择继续模式";
    }
  }

  const shared = { ...options, selectedSessionId: selected };
  const disposeQuota = bindSaQuotaClient(ctx, quotaBox, {
    ...shared,
    onSummary: (value) => {
      quotaSummary = value;
      update();
    }
  });
  const disposeModes = bindContinuationClient(ctx, modes, { ...shared, enabled: () => !panel.hidden });
  const disposeChildren = bindSaSubagentsClient(ctx, children, {
    ...shared,
    onCount: (value) => {
      count = value;
      update();
    }
  });
  const disposeConfig = bindSaYamlConfigClient(ctx, configuration, shared);
  update();

  const timer = setInterval(update, 500);
  if (typeof timer.unref === "function") timer.unref();
  return () => {
    if (disposed) return;
    disposed = true;
    clearInterval(timer);
    disposeQuota?.();
    disposeModes?.();
    disposeChildren?.();
    disposeConfig?.();
    root.remove();
  };
}

function applySaControlsClient(ctx, options = {}) {
  if (typeof ctx?.inject === "function") {
    try {
      return ctx.inject(["sessions", "uiSession"], (child) => {
        if (typeof child?.effect === "function") {
          child.effect(() => bindSaControlsClient(child, options), "dsh-acp-client: session controls");
        } else {
          bindSaControlsClient(child, options);
        }
      });
    } catch {}
    try {
      return ctx.inject(["sessions"], (child) => {
        if (typeof child?.effect === "function") {
          child.effect(() => bindSaControlsClient(child, options), "dsh-acp-client: session controls");
        } else {
          bindSaControlsClient(child, options);
        }
      });
    } catch {}
  }
  const dispose = bindSaControlsClient(ctx, options);
  ctx?.effect?.(() => dispose, "dsh-acp-client: session controls");
  return dispose;
}
