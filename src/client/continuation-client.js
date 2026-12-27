/**
 * Session continuation client UI module (Fork -> Standard / AGY / ACP).
 */

const SA_CONTINUATION_PATH = "/plugins/dsh-acp-client/continuation";

async function waitForContinuationWorkspace(ctx, result, { signal, timeoutMs = 8000 } = {}) {
  if (!result.workspaceId) return;
  const list = saClientService(ctx, "workspaces")?.list;
  if (!list?.getSnapshot || !list?.subscribe) {
    throw new Error("工作区列表尚未就绪；继续会话已保留，请重试打开。");
  }
  const matches = () => list.getSnapshot()?.items?.some(
    (row) => row.workspaceId === result.workspaceId && row.sessionIds?.includes(result.sessionId)
  );
  signal?.throwIfAborted?.();
  if (matches()) return;
  await new Promise((resolve, reject) => {
    let off;
    let timer;
    const finish = (error) => {
      clearTimeout(timer);
      off?.();
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    const abort = () => finish(signal.reason ?? new Error("打开已取消。"));
    off = list.subscribe(() => { if (matches()) finish(); });
    timer = setTimeout(
      () => finish(new Error("继续会话已关联工作区，页面列表尚未同步；请重试打开。")),
      timeoutMs
    );
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    else if (matches()) finish();
  });
}

async function openContinuationDraft(ctx, result, { signal } = {}) {
  const sessions = saClientService(ctx, "sessions");
  const input = saClientService(ctx, "conversation")?.input;
  const navigation = saClientService(ctx, "uiWorkspace");
  if (!sessions?.retain || !input?.requestDraftInitialization || !navigation?.openSession) {
    throw new Error("当前页面缺少继续会话的草稿／导航接口，请刷新后重试打开。");
  }
  signal?.throwIfAborted?.();
  await waitForContinuationWorkspace(ctx, result, { signal });
  await sessions.refresh?.();
  const reference = sessions.retain(result.sessionId, { source: "controllerOperation", signal });
  try {
    const binding = await reference.ready;
    signal?.throwIfAborted?.();
    let prompt = result.contextTransfer === "fork" ? "" : result.draft;
    let legacyPreserved = false;
    if (result.contextTransfer === "fork" && result.replacedSessionId && typeof result.legacyDraft === "string" && input.for) {
      const previous = sessions.retain(result.replacedSessionId, { source: "controllerOperation", signal });
      try {
        const oldBinding = await previous.ready;
        signal?.throwIfAborted?.();
        const oldDraft = input.for(oldBinding.ctx)?.snapshot?.draft;
        if (typeof oldDraft === "string" && oldDraft.startsWith(result.legacyDraft)) {
          prompt = oldDraft.slice(result.legacyDraft.length);
        } else if (oldDraft) {
          legacyPreserved = true;
        }
      } finally {
        previous.release();
      }
    }
    const adopted = result.contextTransfer === "fork" && !prompt
      ? "context"
      : input.requestDraftInitialization(binding, { prompt, whenDraftExists: "keep" });
    if (adopted === "blocked") {
      throw new Error("目标会话正在提交或已关闭；已保留创建结果，请稍后重试打开，不会重复创建。");
    }
    navigation.openSession(result.sessionId);
    return legacyPreserved ? "legacy-preserved" : adopted;
  } finally {
    reference.release();
  }
}

function bindContinuationClient(ctx, container, options = {}) {
  if (!container?.ownerDocument) throw new Error("继续模式需要有效的界面容器。");
  const doc = container.ownerDocument;
  const fetcher = options.fetch ?? globalThis.fetch;
  const selected = () => options.selectedSessionId?.() ?? saSelectedSessionId(ctx);
  const open = options.openContinuation ?? ((result, opts) => openContinuationDraft(ctx, result, opts));
  const make = (tag, text) => {
    const node = doc.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const root = make("section");
  root.dataset.acpContinuation = "true";
  const explain = make(
    "p",
    "标准模式：继承到所选完成回合的正式对话历史，使用所选预设与模型，直接输入新要求即可继续。AGY/ACP 模式：通过待审阅草稿交接，工作目录相同，文件不会复制或回滚。"
  );
  const status = make("p", "");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");

  const standard = make("button", "以标准模式继续进行");
  const agy = make("button", "以AGY模式继续进行");
  standard.type = agy.type = "button";
  standard.disabled = agy.disabled = true;

  const selectors = make("div");
  const preset = make("select");
  const standardModel = make("select");
  const agyModel = make("select");
  const addField = (title, control) => {
    const node = make("label", title);
    node.className = "agy-field";
    node.append(control);
    selectors.append(node);
  };
  addField("标准预设：", preset);
  addField("标准模型：", standardModel);
  addField("AGY 模型：", agyModel);

  const truncationLabel = make("label");
  const truncation = make("input");
  truncation.type = "checkbox";
  truncationLabel.append(truncation, doc.createTextNode("仅用于转 AGY：我已审阅草稿截断／附件未复制的范围。"));
  truncationLabel.hidden = true;

  const details = make("details");
  const summary = make("summary", "查看 AGY 交接草稿预览（标准模式继承完整历史）");
  const preview = make("pre");
  preview.style.whiteSpace = "pre-wrap";
  preview.style.maxHeight = "16rem";
  preview.style.overflow = "auto";
  details.append(summary, preview);

  const actions = make("div");
  actions.className = "agy-actions";
  const refresh = make("button", "重新读取已完成上下文");
  const recover = make("button", "打开已创建的继续会话");
  refresh.type = recover.type = "button";
  recover.hidden = true;
  actions.append(standard, agy, refresh, recover);

  root.append(explain, selectors, truncationLabel, actions, status, details);
  container.append(root);

  let disposed = false;
  let generation = 0;
  let source;
  let metadata;
  let pending = false;
  let lastCreated;
  let controller;
  let scheduled = false;
  const attempts = new Map();
  const offs = [];

  const textOfError = (error) => (typeof error?.message === "string" ? error.message : "继续操作失败，请重试。");
  const active = (stamp, id) => !disposed && stamp === generation && id === selected();

  function setOptions(node, rows, selectedValue, encode) {
    node.replaceChildren();
    for (const row of rows) {
      const item = make("option", row.name ?? row.id ?? row.model);
      item.value = encode(row);
      node.append(item);
    }
    if ([...node.options].some((item) => item.value === selectedValue)) node.value = selectedValue;
  }

  function updateButtons() {
    const ready = metadata?.eligible === true && !pending;
    standard.disabled = !ready || !preset.value || !standardModel.value;
    agy.disabled = !ready || (metadata.stats.truncated && !truncation.checked) || !metadata.choices.agyAvailable || !agyModel.value;
    refresh.disabled = pending;
  }

  async function request(url, init = {}) {
    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(new Error("操作超时；如已创建会话，可用同一操作重试，不会自动发送任务。")),
      options.timeoutMs ?? 20_000
    );
    try {
      const signal = init.signal && typeof AbortSignal.any === "function"
        ? AbortSignal.any([init.signal, timeout.signal])
        : (init.signal || timeout.signal);
      const response = await fetcher(url, { credentials: "same-origin", cache: "no-store", ...init, signal });
      let body;
      try {
        body = await response.json();
      } catch {
        throw new Error(`继续操作 HTTP ${response.status ?? "未知"}：服务未返回有效 JSON。`);
      }
      if (!response.ok || body?.ok !== true) throw new Error(body?.message ?? `继续操作 HTTP ${response.status}`);
      return body;
    } finally {
      clearTimeout(timer);
    }
  }

  async function load() {
    if (options.enabled?.() === false) return;
    const id = selected();
    const stamp = ++generation;
    controller?.abort();
    controller = new AbortController();
    source = id;
    metadata = undefined;
    pending = false;
    truncation.checked = false;
    for (const node of [preset, standardModel, agyModel]) node.replaceChildren();
    root.hidden = !id;
    preview.textContent = "";
    updateButtons();
    if (!id) return;
    status.textContent = "正在核对 Fork 上下文与可用模型…";
    try {
      const result = await request(`${SA_CONTINUATION_PATH}?sessionId=${encodeURIComponent(id)}`, { signal: controller.signal });
      if (!active(stamp, id)) return;
      if (
        result.eligible
        && (!result.stats || !result.sourceTrace || !result.choices?.defaults
          || !["standardPresets", "standardModels", "agyModels"].every((key) => Array.isArray(result.choices[key])))
      ) {
        throw new Error("继续操作返回的模型／预设数据不完整，请刷新后重试。");
      }
      metadata = result;
      root.hidden = !result.eligible;
      if (!result.eligible) {
        status.textContent = "";
        return;
      }
      const choices = result.choices;
      const recovery = result.recovery;
      if (recovery?.sourceTrace?.sessionId === id && typeof recovery.sessionId === "string" && typeof recovery.draft === "string") {
        lastCreated = recovery;
        recover.hidden = false;
      }
      const target = recovery?.target;
      const encode = (row) => JSON.stringify([row.provider, row.model]);
      setOptions(preset, choices.standardPresets, target?.mode === "standard" ? target.agentPreset : choices.defaults.standardPreset, (row) => row.id);
      const normalChoice = target?.mode === "standard" ? target : choices.defaults.standardModel;
      const agyChoice = target?.mode === "agy" ? target : choices.defaults.agyModel;
      setOptions(standardModel, choices.standardModels, normalChoice && encode(normalChoice), encode);
      setOptions(agyModel, choices.agyModels, agyChoice && encode(agyChoice), encode);
      preview.textContent = result.preview;
      truncationLabel.hidden = !result.stats.truncated;
      status.textContent = `标准模式将继承到完成回合 event ${result.sourceTrace.atSeq} 的完整 Fork 历史；AGY 交接草稿共 ${result.stats.messages} 条可见记录、${result.stats.characters} 字符。${result.stats.truncated ? "AGY 草稿已截断，转 AGY 前需勾选确认。" : ""}${recovery?.sourceTrace?.sessionId === id ? " 已有创建成功的继续会话，可直接打开。" : ""}`;
      updateButtons();
    } catch (error) {
      if (active(stamp, id)) {
        metadata = undefined;
        status.textContent = textOfError(error);
        root.hidden = false;
        updateButtons();
      }
    }
  }

  async function recoverOpen(result = lastCreated, stamp = generation, id = selected()) {
    if (!result) return;
    try {
      if (!active(stamp, id)) {
        throw new Error(`会话已创建（${result.sessionId}），当前选择已改变；点击“打开已创建的继续会话”恢复。`);
      }
      if ((!result.workspaceId || (result.target?.mode === "standard" && result.contextTransfer !== "fork")) && result.sourceTrace?.sessionId) {
        result = await request(SA_CONTINUATION_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "open", sourceSessionId: result.sourceTrace.sessionId, targetSessionId: result.sessionId }),
          signal: controller?.signal
        });
        lastCreated = result;
      }
      const adopted = await open(result, { signal: controller?.signal });
      if (!disposed) {
        status.textContent = result.contextTransfer === "fork"
          ? `已打开标准会话，历史已正式继承到 event ${result.sourceTrace.atSeq}。输入框只需写新要求。`
          : (adopted === "preserved"
              ? "已打开 AGY 会话并保留已有草稿；交接材料未覆盖草稿，请按需合并。"
              : "已打开 AGY 会话，历史交接材料已放入草稿；请审阅并追加新要求后再发送。");
        recover.hidden = true;
      }
    } catch (error) {
      if (!disposed) {
        lastCreated = result;
        root.hidden = false;
        recover.hidden = false;
        status.textContent = `${textOfError(error)} 已创建编号：${result.sessionId}。`;
      }
    }
  }

  async function continueAs(mode) {
    if (pending || metadata?.eligible !== true) return;
    const id = source;
    const stamp = generation;
    if (!active(stamp, id)) return;
    if (mode === "agy" && metadata.stats.truncated && !truncation.checked) return;
    const [provider, model] = JSON.parse(mode === "standard" ? standardModel.value : agyModel.value);
    const input = {
      sourceSessionId: id,
      atSeq: metadata.sourceTrace.atSeq,
      mode,
      agentPreset: mode === "standard" ? preset.value : "agy",
      provider,
      model,
      acknowledgeTruncation: metadata.stats.truncated ? truncation.checked : false
    };
    const existing = lastCreated;
    if (
      existing?.sourceTrace?.sessionId === id
      && existing.sourceTrace.atSeq === input.atSeq
      && ["mode", "agentPreset", "provider", "model"].every((key) => existing.target?.[key] === input[key])
    ) {
      await recoverOpen(existing, stamp, id);
      return;
    }
    const fingerprint = JSON.stringify(input);
    let attempt = attempts.get(fingerprint);
    if (!attempt) {
      attempt = { requestKey: (options.randomUUID ?? (() => globalThis.crypto.randomUUID()))() };
      attempts.set(fingerprint, attempt);
    }
    pending = true;
    updateButtons();
    status.textContent = "正在创建独立继续会话；不会发送生成请求…";
    try {
      if (!attempt.result) {
        attempt.result = await request(SA_CONTINUATION_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...input, requestKey: attempt.requestKey })
        });
      }
      lastCreated = attempt.result;
      await recoverOpen(attempt.result, stamp, id);
    } catch (error) {
      if (!disposed) status.textContent = textOfError(error);
    } finally {
      pending = false;
      if (!disposed) updateButtons();
    }
  }

  standard.addEventListener("click", () => { void continueAs("standard"); });
  agy.addEventListener("click", () => { void continueAs("agy"); });
  truncation.addEventListener("change", updateButtons);
  refresh.addEventListener("click", () => { void load(); });
  recover.addEventListener("click", () => { void recoverOpen(lastCreated); });

  function changed() {
    if (disposed || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!disposed && selected() !== source) void load();
    });
  }
  const current = saClientService(ctx, "uiSession")?.adapter?.current;
  if (current?.subscribe) offs.push(current.subscribe(changed));
  const list = saClientService(ctx, "sessions")?.list;
  if (list?.subscribe) offs.push(list.subscribe(changed));
  void load();

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    generation += 1;
    controller?.abort();
    for (const off of offs) off?.();
    root.remove();
  };
  dispose.refresh = load;
  dispose.continueAs = continueAs;
  dispose.elements = { root, standard, agy, preset, standardModel, agyModel, truncation, preview, status, recover, refresh };
  return dispose;
}
