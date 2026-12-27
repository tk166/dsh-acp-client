# sa01.34 × dsh-acp-client 0.5.2 差异分析

> 只读分析。未改动仓库任何被跟踪文件。
> 分析对象：`dsh-acp-client-0.3.0-sa01.34-portable.tgz`（本机 `E:\Database\DSH\bundles`）对 `tk166/dsh-acp-client` HEAD。
> 证据目录：`_analysis/sa01/parts/`（按模块从 bundle 切出的源码）、`_analysis/sa01/manifest.csv`（行号区间）、`_ref/0.3.0|7d6d839|a7b28e9|43ddfdf`（从 git 历史导出的上游快照）。

---

## 0. 结论先行

1. **两边不是同一代代码。** sa01.34 是"上游 **0.3.0 的构建产物**（`vendor/dsh-acp-client/lib/*`）+ 一层私有扩展（`packages/dsh-acp-client/src/*`）"打包成单文件的产物；这个 fork 是上游 **0.4.0 全量重写**之后的 0.5.2 线（`src/dsh`、`src/protocol`、`src/quota`、`src/state`）。两者没有共同的模块边界，不存在 cherry-pick 的可能。
2. **sa01 的私有层就是它的全部价值**：服务端 15 个模块（3,770 行）+ 客户端 7 个模块（2,331 行），对外是 7 个 HTTP 面和 7 个 UI 面。这些在 0.5.2 里**大多是空白**。
3. **6 项功能 0.5.2 完全没有**：会话 continuation、subagent MCP 工具、schedule MCP 工具、工作区 agent YAML 配置、worker 清理端点、`acp_native_result` 原生回执工具。
4. **3 个结构冲突必须先解决**：进程模型（sa01 的 `managed` 是 POSIX-only）、DSH API 代际（`agents.create(seed)` 在 0.4.0 已改为 `createFromData`）、subagent 双架构（MCP 工具 vs 会话镜像）。
5. 反过来，**0.5.2 有 9 项 sa01 没有的能力**（9 agent preset、quota 9 provider + 代理取数、prewarm、live-stats、自更新、后台任务投影、models refresh、拆分后的 schema/framing/terminal-staging、1,379 行 updater）。迁移时这些**不能因为"以 sa01 为准"而丢掉**。

---

## 1. 仓库与基线核验

| 项 | 值 |
|---|---|
| 远端 | `https://github.com/tk166/dsh-acp-client.git`（本目录） |
| HEAD | `f696eb7 fix: trust live DSH 0.3 peer and handle Cordis uninjected auth proxy error` |
| 版本号 | `package.json` = **0.5.2**（HEAD 是 0.5.2 之后 3 个 commit，未升版本号） |
| 0.5.2 之后的提交 | `f696eb7`、`ed4c4ab`、`7a13315`（44 文件 / +3,752 −518，主要是配额与 prewarm 加固 + 测试） |
| tag | **无**（`git tag` 为空），版本只能靠 commit 定位 |
| 目录 | `src/{dsh,protocol,quota,state}`、`test`、`docs`、`cordis.patch.yml` |

**上游 0.3.0 基线**：仓库最早 4 个 commit 都还是 0.3.0，且是 `lib/` 布局（与 sa01 vendored 的路径一致）。逐文件核对 `UPSTREAM-PROVENANCE.json` 的 27 个原始哈希（LF 归一后）：

| commit | 说明 | 命中 |
|---|---|---|
| `43ddfdf` | initial | 5/27 |
| `7d6d839` | perf: optimize session switch | 11/27 |
| `a7b28e9` | 整体重构优化 | 12/27 |
| **`31cdff8`** | **Remove test suites（最后一个 0.3.0）** | **22/27** |

未命中的 5 个：`lib/adapter.js`、`lib/agents.js`、`lib/preset.js`、`lib/usage.js`、`package.json`。
PROVENANCE 自己声明改过的 5 个是：`acp.js`、`director.js`、`session-update.js`、`stream.js`、`tool-map.js`。
两组不完全重合 ⇒ **PROVENANCE 记录的是早期 sa01 基线，不等于 sa01.34 的最终状态**；实际改动面见 §3。

---

## 2. sa01.34 拆解

### 2.1 包结构

| 文件 | 大小 | 说明 |
|---|---|---|
| `lib/index.js` | 1,620,545 B | 单文件宿主 bundle（含 zod、ACP SDK 全部内联） |
| `lib/client.js` | 112,160 B | 单文件浏览器 bundle（`window.__ModuleLoader__` 协议） |
| `cordis.patch.yml` | 633 B | 插入 `acp-client` + `preset-agy` |
| `package.json` | — | `engines.dsh: ^0.3.0-rc.4`、`main: lib/index.js` |

bundle 里的模块边界由注释保留（`// vendor/...`、`// packages/...`），已全部切出到 `_analysis/sa01/parts/`。

### 2.2 vendor 层（上游 0.3.0 的构建产物，26 个模块）

`acp`、`models`、`prompt`、`images`、`questions`、`permission`、`session-update`、`usage`、`output-limit`、`tool-map`、`elicitation`、`dialect`、`session-store`、`agents`、`director`、`adapter`、`catalog-scope`、`preset`、`tool-executor`、`file-links`、`stream`、`catalog-failure`、`request-trust`、`routes`、`index`、**`native-receipts`（0.3.0 里没有，sa01 新增）**

### 2.3 私有层（sa01 自有代码）

服务端（`packages/dsh-acp-client/src/`）：

| 模块 | 行 | 对外面 | 作用 |
|---|---:|---|---|
| `index.js` | 310 | — | 装配：`managed:true`、`onlyAgents:["agy"]`、`exposeSubagents:true`、hooks |
| `continuation-server.js` | 426 | `/continuation` | 把 DSH 会话历史 fork 成新 AGY/标准会话（快照 + 校验 + 幂等 requestKey） |
| `compaction-routing.js` | 43 | — | continuation 会话的压缩走隐式摘要路由 |
| `dsh-subagent-mcp.js` | 600 | 内部 MCP | 给 AGY 暴露 `invoke_subagent`/`send_message` 等工具（stdio/loopback 两种） |
| `dsh-schedule-mcp.js` | 254 | 内部 MCP | 给 AGY 暴露定时任务工具（`dsh_schedule_*`） |
| `subagent-yaml-config.js` | 531 | `/subagent-yaml` | 工作区 `yaml` 子代理配置（复杂度/权限/模型/配额百分比） |
| `subagent-config-server.js` | 210 | `/subagent-config` | 工作区 agent 定义 CRUD（`dsh-acp-client-config-v1:` 标记 + 版本锁） |
| `subagent-router.js` | 169 | — | 按 quota/rate-limit 降级选模型、按 catalog 可用性路由 |
| `subagents-server.js` | 66 | `/subagents` | 列会话内的原生子代理 |
| `native-subagent-mirror.js` | 579 | — | 读 AGY `~/.gemini/antigravity-cli/brain/...` 转录并镜像成 DSH 子会话 |
| `quota-service.js` | 207 | `/quota` | 跑 `agy` 取用量、TTL 缓存、手动刷新节流 |
| `worker-cleanup-server.js` | 104 | `/workers/cleanup` | 清理 idle/session 维度的 worker |
| `steer-relay.js` | 98 | — | 把 `agent-message`/`subagent-settled`/`schedule` 转成 ACP 转向提示 |
| `slash-server.js` | 120 | `/commands` | ACP 斜杠命令目录 + 原生命令守卫 |
| `control-http.js` | 53 | — | 以上路由共用的鉴权/JSON/body 解析 |

客户端（7 个 UI 模块）：`continuation-client` 290、`native-toolview-client` 456、`quota-client` 241、`subagents-client` 154、`subagent-yaml-client` 141、`slash-client` 906、`controls-client` 143。

### 2.4 sa01 依赖的 DSH 面

服务：`agents`、`sessionData`、`sessions`、`sessionQuery`、`sessionPersistence`、`sessionController`、`workspaceRegistry`、`modelController`、`agentPresets`、`commands`、`llm`、`connection`、`webServer`。
事件：`tools/execute`、`session/event`、`agent/created`、`agent/disposed`、`agent-preset/selected`、`llm/stream`、`connection/reset`。

---

## 3. sa01 对上游 0.3.0 的改动（vendor 层）

用"声明符号集合"对比（受打包重命名影响，数字只表示改动面，不是精确行数）：

| 模块 | 0.3.0 | sa01 | 变化 | 改动迹象 |
|---|---:|---:|---|---|
| `acp.js` | 155 | 192 | +37 | ACP v1 授权/模型门控、进程组清理、`isV2Protocol`/`LineBuffer` |
| `session-update.js` | 80 | 108 | +28 | 会话更新归并（状态/工具/计划） |
| `tool-map.js` | 75 | 100 | +25 | 工具调用↔卡片映射扩充 |
| `stream.js` | 132 | 153 | +21 | `receipt`/`receiptMode`/`nativeCall`/`scoped`/`allowFullAccess`/`usageToYield`：原生回执 + 权限归属 + 工具桥 |
| `usage.js` | 25 | 38 | +13 | context occupancy 缩放（`scaledInput`/`scaledRead`/`scaledWrite`/`targetPrompt`/`occupancyUsage`） |
| `models.js` | 105 | 114 | +9 | 目录/模型元数据补充 |
| `index.js` | 28 | 38 | +10 | 导出面 |
| `director.js` | 19 | 25 | +6 | 会话生命周期 |
| `preset.js` | 62 | 55 | **−7** | **删掉 CodeBuddy 专属逻辑**（`hasCodeBuddySelection`、`selectCodeBuddyModel`、`watchCodeBuddySelection`、`MODEL_DESCRIPTION` 等）→ AGY-only |
| `catalog-scope.js` | 70 | 60 | **−10** | 删掉 `bindModelDirectoryFilter`/`directoryStateInScope` 等（被 `onlyAgents:["agy"]` 取代） |
| `native-receipts.js` | — | 21 KB | **新增** | `acp_native_result` 工具：校验并回灌 AGY 原生工具结果 |
| `adapter.js`/`agents.js` | — | — | ≈无实质差异 | 符号差异主要是打包重命名 |

结论：**sa01 的定制一部分在 vendor 层（上表），一部分在私有层（§2.3）**。迁移时 vendor 层的改动必须落到 0.5.2 对应的 `protocol/*`、`state/*` 里，不能照搬路径。

---

## 4. 0.5.2 结构（44 文件 / 25,155 行）

| 区域 | 模块 | 行数 |
|---|---|---:|
| 入口 | `index.js` | 713 |
| DSH 适配 | `dsh/`｜adapter 389、agents 422、background-jobs **1,270**、commands 401、director 562、file-links 267、models 732、preset 474、prompt 417、question-reply 74、routes 811、subagent-mirror 851、tool-executor 578、tool-mapper 583、updater **1,379**、usage 246 | ~9.5k |
| ACP 协议 | `protocol/`｜dialect 141、framing 272、permission 599、runtime-helpers 203、runtime **1,959**、schema 547、session-store 289、terminal-staging 250 | ~4.3k |
| 配额 | `quota/`｜index 235、proxy 630、shared 136、providers×9（agy 702、codebuddy 748、claude 322、grok 296、minimax 228、codex 202、qianwen 176、kimi 157、glm 133） | ~3.6k |
| 状态机 | `state/`｜turn-machine **1,827**、subagent-router 643、tool-store 284、turn-helpers 224 | ~3.0k |
| 工具 | `util.js` | 212 |
| 客户端 | `client.js`（单文件） | **3,561** |

**0.5.2 独有**：9 agent preset、per-agent quota provider + HTTP 代理取数、prewarm、live-stats、自更新（updates/check/apply）、后台任务投影（4 种 ACP 方言）、models refresh、schema/framing/terminal-staging 拆分、`usageWithOccupancy`。
**客户端注入点**：`@deepseek-ai/dsh-client-ui-model-selection` + `@deepseek-ai/dsh-client-ui-renderer`（sa01 是 `model-selection` + `input-trigger`）。

---

## 5. 功能矩阵

| 功能 | sa01.34 | 0.5.2 | 迁移要点 |
|---|---|---|---|
| AGY 对话（adapter/preset） | ✅ | ✅ | 同名能力，实现不同（stream vs TurnMachine） |
| 会话 continuation（fork 到新会话） | ✅ `/continuation` + compaction-routing + UI | ❌ **无** | 依赖 `agents.create({seed,inheritedEventCount})`，0.4.0 必须改 `createFromData` |
| subagent 工具（`invoke_subagent` 等） | ✅ MCP server | ❌ 只有会话镜像 | 决策点：保留 MCP 工具 or 改用镜像 |
| 定时任务工具（`dsh_schedule_*`） | ✅ MCP server | ❌ | 需接 `ctx.schedule` |
| 工作区 agent YAML/配置 UI | ✅ `/subagent-yaml`、`/subagent-config` | ❌ | 全新移植 |
| 原生子代理镜像 | ✅ 读 AGY brain 转录 | ✅ 写 DSH 会话事实 | **两套架构，二选一或共存需严格去重** |
| worker 清理 | ✅ `/workers/cleanup` | ❌ | 与 0.5.2 的 `background-jobs` 对齐 |
| 原生回执工具 `acp_native_result` | ✅ | ❌ | 落在 `tool-executor`/`turn-machine` |
| 斜杠命令目录 | ✅ `/commands` + 守卫 | ✅ `/commands` | 合并，保留 sa01 的原生命令守卫 |
| 配额 | ✅ `/quota`（直接跑 `agy`） | ✅ `/quota/status` + 9 provider | 用 0.5.2 的 provider，保留 sa01 的 TTL/节流语义 |
| 转向（steer） | ✅ relay（3 类） | ✅ turn-helpers/turn-machine | 语义对齐 |
| 原生 tool view UI | ✅ 456 行 | ❌（renderer 通用） | 移植 |
| prewarm / live-stats / 自更新 | ❌ | ✅ | **保留，不要回退** |
| 9 agent 支持 | ❌（AGY-only） | ✅ | 保留 `onlyAgents:["agy"]` 需要做成可选开关 |

---

## 6. 结构冲突（迁移前必须定案）

### A. 进程模型：sa01 的 `managed` 在 Windows 上直接抛错
- `packages/.../index.js`：`hooks = { managed: true, ... }`
- `vendor/.../acp.js`：`if (this.managed && process.platform === "win32") throw new Error("managed process group shutdown requires POSIX")`；`detached: this.managed && process.platform !== "win32"`；清理走 `process.kill(-pgid)`
- 0.5.2：**没有 `managed` 概念**，直接按平台分支——`protocol/runtime.js:1389` `detached: process.platform !== "win32"`，`:1893` 仅在非 Windows 走进程组 kill，Windows 侧走 `taskkill /T /F`；`dsh/agents.js` 还处理了 `PATHEXT`/`.cmd`/`.bat`。
- **做法**：迁移后一律采用 0.5.2 的 spawn/清理，把 sa01 `worker-cleanup`/进程组假设改写；不要保留 `managed:true` 的 POSIX 语义。

### B. DSH API 代际（0.3.0 → 0.4.0-rc.1）
| sa01 用法 | 0.4.0 现状 |
|---|---|
| `agents.create({ sessionId, seed, inheritedEventCount, meta:{isSeeded} })` | 直接抛 `HarnessError`，改用 `agents.createFromData(SessionData, ...)` |
| `session.inheritedEventCount`、`header.isSeeded` | 保留 |
| `installModelSelection(agentCtx)` | 保留 |
| `NativeToolRegistry`（`@deepseek-ai/dsh-tools/pipeline`） | 保留（导出未变） |
| `sessionData.create → sessions.prepare → data.flush → sessions.enter → sessions.announce` | 0.4.0 有 `capabilities`/`reserveDeletion` 调整，需逐条核 |
| `agent/request-error`、`agentCarrier`、`parentAgentOptionsForDelegation` | **已移除**（0.4.0 变更日志明确） |

0.5.2 自身也还停在 `dsh-llm ^0.3.0-rc.1`，`agents.create` **0 处**、`createFromData` **0 处**（它只写会话镜像，不建 agent），所以 fork 目前能跑在 0.4.0 上靠的是"没碰被改的 API"，而不是已经适配。

### C. subagent 双架构
- sa01：给 AGY 开 MCP 工具 → AGY 自己调 → 从 `~/.gemini/antigravity-cli/brain/<conversation>` 读转录 → 镜像成 DSH 子会话。
- 0.5.2：不碰 AGY 内部，只按 ACP 事件写 DSH 子会话事实（`subagent/descriptor` v3 + `subagent/catalog` v1）。
- **同时启用会双写会话**。必须先定：以谁为准。建议保留 sa01 的"工具暴露"，镜像统一走 0.5.2 的 `subagent-mirror`。

### D. 工具桥与回执
sa01 把回执/权限/工具桥放在 `stream.js`（0.3 的流式出口）；0.5.2 放在 `turn-machine.js`（1,827 行状态机）+ `tool-executor.js` + `tool-mapper.js`。这是**重写映射表**的工作，不是搬代码。

### E. 客户端注入点
`input-trigger` → `renderer`；sa01 有 7 个独立 UI 模块，0.5.2 是 3,561 行单文件。UI 合并是独立工作量。

---

## 7. 建议的迁移顺序（先骨架后功能）

| 阶段 | 内容 | 前置 |
|---|---|---|
| P0 | fork 上把 peer/engines 提到 `^0.4.0-rc.1`，在 dsh 0.4.0 上跑通 0.5.2 本体（含 9 preset、quota、prewarm 回归） | — |
| P1 | 移植 `native-receipts` + `tool-map`/`session-update` 的 sa01 增量到 `turn-machine`/`tool-executor` | P0 |
| P2 | 移植 continuation（`/continuation` + `compaction-routing` + UI），按 0.4.0 改 `createFromData` | P0、API 核查 |
| P3 | subagent：`/subagents`、`/subagent-config`、`/subagent-yaml` + MCP 工具；镜像统一走 0.5.2 | 先定 §6C |
| P4 | schedule MCP、`/workers/cleanup`、steer relay 对齐 | P3 |
| P5 | 客户端 UI 合并（7 模块 → 单文件或拆分共存） | P1–P4 |
| P6 | 回归：sa01 的 34 次迭代里隐含的行为（配额节流、full-access 权限、模型门控）逐条对测 | 全部 |

**风险最高的两处**：continuation（依赖已变更的会话创建 API）和原生子代理镜像（依赖 AGY 内部目录结构，AGY 升级即失效）。

---

## 8. 需要你决定的问题

1. **subagent 以谁为准**：保留 sa01 的 MCP 工具 + 转录镜像，还是改用 0.5.2 的会话事实镜像？（决定 §6C，影响 P3/P4 一周量级）
2. **`onlyAgents:["agy"]`**：继续 AGY-only，还是把 0.5.2 的 9 个 agent 一起开放（sa01 的 preset 删改会与之冲突）？
3. **quota**：用 0.5.2 的 9 provider 体系覆盖 sa01 的 `/quota`，还是保留 sa01 直接跑 `agy` 的实现？
4. **版本策略**：这个 fork 是否要升到 `0.6.0-sa01`（独立版本线），以便与上游并行升级？
5. **Windows 目标**：确认这套最终要跑在 Windows（决定 §6A 必须改用 0.5.2 的进程模型，而不是补 POSIX 假实现）。

---

## 附：可复核的证据

- `_analysis/sa01/parts/` — 56 个 chunk（sa01 两个 bundle 按模块切开）
- `_analysis/sa01/manifest.csv` — 每个 chunk 的原始行号区间
- `_ref/0.3.0`、`_ref/7d6d839`、`_ref/a7b28e9`、`_ref/43ddfdf` — 上游历史快照（`git archive` 导出，未改仓库）
- 上游 0.3.0 基线 = `31cdff8`，对 `UPSTREAM-PROVENANCE.json` 22/27 命中（LF 归一）
</content>
