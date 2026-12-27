import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

function loadClientBundle(extraGlobals = {}) {
  const src = readFileSync(resolve("src/client.js"), "utf8");
  let loadedModule;
  const fakeWindow = {
    __ModuleLoader__: {
      load(def) {
        loadedModule = def.factory((id) => {
          if (id === "react") {
            return {
              createElement: (tag, props, ...children) => ({ tag, props, children }),
              useState: (init) => [typeof init === "function" ? init() : init, () => {}],
              useEffect: () => {}
            };
          }
          if (id === "react-dom") return {};
          throw new Error(`unexpected require: ${id}`);
        });
      }
    },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    ...extraGlobals
  };
  const sandbox = {
    window: fakeWindow,
    globalThis: fakeWindow,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    AbortSignal,
    URL,
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    Buffer,
    queueMicrotask,
    encodeURIComponent
  };
  vm.runInNewContext(src, sandbox, { filename: "src/client.js" });
  return loadedModule;
}

test("assembled src/client.js exposes all 0.5.2 and sa01-parity client helpers", () => {
  const client = loadClientBundle();
  assert.equal(typeof client.apply, "function");
  assert.equal(client.CONTINUATION_PATH, "/plugins/dsh-acp-client/continuation");
  assert.equal(client.QUOTA_COMPAT_PATH, "/plugins/dsh-acp-client/quota");
  assert.equal(client.SUBAGENTS_PATH, "/plugins/dsh-acp-client/subagents");
  assert.equal(client.YAML_CONFIG_PATH, "/plugins/dsh-acp-client/subagent-yaml");
  assert.equal(client.SUBAGENT_CONFIG_PATH, "/plugins/dsh-acp-client/subagent-config");
  assert.equal(client.WORKER_CLEANUP_PATH, "/plugins/dsh-acp-client/workers/cleanup");
  assert.equal(typeof client.bindContinuationClient, "function");
  assert.equal(typeof client.bindSaQuotaClient, "function");
  assert.equal(typeof client.bindSaSubagentsClient, "function");
  assert.equal(typeof client.bindSaYamlConfigClient, "function");
  assert.equal(typeof client.bindSaControlsClient, "function");
  assert.equal(typeof client.applySaNativeToolViewClient, "function");

  // 0.5.2 exports still intact
  assert.equal(typeof client.bindAcpSlashCommands, "function");
  assert.equal(typeof client.bindScopedModelDirectories, "function");
  assert.equal(client.DEFAULT_ACP_PROVIDERS.codex, "codex");
  assert.equal(client.DEFAULT_ACP_PROVIDERS.agy, "agy");
});

test("sa01 client helper functions format quota badges, cleanup summaries, receipts, and slash names", () => {
  const client = loadClientBundle();

  const okBadge = client.saFormatQuotaBadge({
    available: true,
    gemini: {
      fiveHour: { remainingPct: 45, remainingIntPct: 45 },
      weekly: { remainingPct: 80, remainingIntPct: 80 }
    }
  });
  assert.equal(okBadge.tone, "ok");
  assert.equal(okBadge.text, "5h 45% · 周 80%");

  const dangerBadge = client.saFormatQuotaBadge({
    available: true,
    gemini: {
      fiveHour: { remainingPct: 5, remainingIntPct: 5 },
      weekly: { remainingPct: 50, remainingIntPct: 50 }
    }
  });
  assert.equal(dangerBadge.tone, "danger");

  assert.match(client.saFormatCleanupStatus({ cleaned: 2, skippedBusy: 1 }), /已清理 2 个空闲 ACP 进程/);
  assert.match(client.saFormatCleanupStatus({ cleaned: 0, currentBusy: true }), /当前会话运行中/);

  const view = client.decodeSaReceiptView({
    call: {
      callId: "12345678-1234-1234-1234-1234567890ab:tc1",
      argsRaw: JSON.stringify({
        summary: "dispatch_subagent · scan",
        nativeName: "dispatch_subagent",
        nativeArguments: JSON.stringify({ task: "scan" })
      })
    },
    result: {
      isError: false,
      content: [{ type: "text", text: "started" }],
      meta: { acpPermission: { outcome: "allowed" } }
    }
  });
  assert.equal(view.fromSubagent, true);
  assert.equal(view.verb, "派发子 Agent");
  assert.equal(view.permission.outcome, "allowed");
  assert.equal(view.output, "started");

  assert.equal(client.saSlashName(" /compact now"), "compact");
  assert.deepEqual(
    JSON.parse(JSON.stringify(client.saNormalizeCommands([
      { name: "plan", description: "Create plan", input: { hint: "goal" } },
      { name: "plan", description: "dup" }
    ]))),
    [{ name: "plan", description: "Create plan", hint: "goal" }]
  );
});

test("applySaNativeToolViewClient registers tool.call.toolview slot cleanly", () => {
  const client = loadClientBundle();
  const registered = [];
  const slots = {
    inject(name, fn) { fn(); },
    register(meta, Comp) { registered.push({ meta, Comp }); }
  };
  client.applySaNativeToolViewClient({ slots });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].meta.name, "tool.call.toolview");
  assert.equal(registered[0].meta.key, "acp_native_result");
});
