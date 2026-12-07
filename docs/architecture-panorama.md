# `nano-agent-smelter` 架构全景与源码导览

沿着一次 Agent 请求读完四层架构，再看 Super Agent、Personal Agent、执行策略、结构化判断与模型路由和有界演化如何装配到同一个微内核上。

相关设计档案：
- [v2 架构设计 RFC](v2-rfc.md)
- [初代原型深度审计与缺陷闭环台账](v1-audit-and-closure.md)
- [2026-12-07 优化升级方案与路线图](2026-12-07-optimization-roadmap.md)

---

## 1. 四层架构

Monorepo 的依赖方向向下。上层可以装配或替换下层插件，下层只依赖公开契约。`npm run check:boundaries` 用 TypeScript AST 检查微内核和核心的导入边界。 [边界检查脚本](../scripts/check-boundaries.mjs)

`Session` 是运行时会话服务。会话日志是只追加的预写式日志，`SessionLog` 表示读出的日志，`SessionRecord` 表示一条 v4 记录。`Transcript` 是人读的对话视图，`trajectory` 是供训练管线使用的导出。 [核心契约](../packages/core/src/contracts.ts)

```mermaid
flowchart TB
  subgraph L4["Layer 4 · 宿主形态与跨语言桥（选配组装层）"]
    CLI["apps/cli\n终端 TUI / Plain / 单次命令"]
    GW["apps/gateway\n会话池与 Web 控制台"]
    INS["apps/inspect\n只读会话检查器"]
    PY["bridges/python\nsession_log.py / 训练轨迹 / MCP 与 Judge 模板"]
  end

  subgraph L3["Layer 3 · 六大官方能力包（与内置插件完全同权）"]
    SA["packs/super-agent\n只读并发 / Subagent 共账 / Fork / 投机执行"]
    PA["packs/personal\nWebhook 通道 / 定时任务预筛 / 跨重启审批 / 记忆维护"]
    JR["packs/judge-router\nHTTP Judge / 尾部观察 / 工具结果投影 / 模型路由"]
    SB["packs/sandbox-security\nWorktree / 硬化 Docker / Policy-as-Code / CaMeL 污点流"]
    EV["packs/evolution\nSkill·Prompt·Plugin·Program 四适配器 / Evolution / 有界 RSI"]
    EC["packs/ecosystem\nMCP / mu 浏览子循环 / 摘要与长上下文检索"]
  end

  subgraph L2["Layer 2 · 标准白盒 Harness 运行时（packages/*）"]
    CORE["packages/core\n契约 / 会话日志 v4 与 v1 至 v3 只读兼容 / Context / Loop / Hooks / Tools"]
    MOD["packages/models\n7 角色 ModelGroup / OpenAI·Anthropic SSE / 根任务原子 BudgetLedger"]
    RES["packages/resources\n四层纯文件记忆 / 分层 AGENTS.md / Skills 渐进披露"]
    TLS["packages/tools\nHost 执行环境 / read / edit / write / bash"]
  end

  subgraph L1["Layer 1 · 插件微内核（零运行时依赖）"]
    KER["packages/kernel\nToken · Plugin · requires · provide · defer · boot · close"]
  end

  CLI & GW --> SA & PA & JR & SB & EV & EC
  INS -. "使用 TypeScript 读取与计量 API" .-> CORE & MOD
  PY -. "独立解析同一 JSONL 格式" .-> CORE
  SA & PA & JR & SB & EV & EC --> CORE & MOD & RES & TLS
  CORE & MOD & RES & TLS --> KER
```

---

## 2. Layer 1 · 微内核（`packages/kernel`）

微内核用服务令牌 `Token<T>` 与 `Plugin` 装配服务。内置的 `Loop`、`Context`、`Model`、`Executor` 与用 `--extension` 或 `--replace` 装配的插件遵循同一契约。 [微内核源码](../packages/kernel/src/index.ts)

1. 插件通过 `ctx.get(...)` 取得服务，所需的 `Token` 必须先在 `requires` 声明。
2. `boot` 按序执行固定步骤。遇到 `{ whenReady: [...] }` 时，按声明顺序挑选依赖已就绪的插件，其余插件等后续步骤提供所需 Token。每个 `setup` 成功返回后才发布服务。启动失败或取消时，内核逆序执行已注册的 `defer`。[内核与 CLI 装配示例](learn/s01-kernel-and-loop.md)
3. `app.close()` 复用同一 Promise。消费方清理期间可继续使用依赖的服务，例如通过 `Session` 落盘或通过 `ExecutionEnvironment` 回收进程。

---

## 3. Layer 2 · 标准 Harness 运行时（`packages/*`）

### 3.1 `packages/core` · 契约、会话日志、上下文与执行循环

- 写入与重放共用增量状态机 `SessionLogValidator`。`parseSessionLogV4` 解析 v4 日志。`Session` 深度冻结载入与新提交的记录。`records()` 和 `snapshot()` 返回浅数组拷贝，`activeContext()` 返回单独组装的活动投影。`RequestRecord` 引用按 SHA-256 去重的 `blob`，可还原该轮提交给模型适配器的消息。`PluginEventRecord` 以 `owner`、`eventType` 和 `payload` 记录插件事件。 [session-log.ts](../packages/core/src/session-log.ts) · [session.ts](../packages/core/src/session.ts)
- v4 的 `SessionLogV4` 和兼容 v1 至 v3 的 `LegacySessionLog` 组成 `SessionLog`。`readSessionLog` 只读打开文件，`decodeSessionLog` 解码并校验 UTF-8，`parseSessionLog` 按格式分派，旧格式由 `parseLegacySessionLog` 解析为 `LegacySessionRecord` 等结构。写入端使用独占锁，写入失败时持锁截断至已确认的位置。 [session-log-reader.ts](../packages/core/src/session-log-reader.ts) · [store.ts](../packages/core/src/store.ts)
- 上下文分三区。压缩在合法切点改变活动投影，原始记录仍可分页读取。动态观察放到尾部，有助于相邻请求复用前缀。实际缓存命中率还取决于请求和提供方。 [context.ts](../packages/core/src/context.ts) · [context-history.ts](../packages/core/src/context-history.ts)
  ```text
  静态前缀    系统指令、工具 Schema、固定规则与 Skill 索引
  已提交消息  追加式消息序列的活动投影，压缩切点不拆散工具批次
  尾部观察    记忆刷新、监控反馈与新发现的子目录规则
  ```
- 执行循环有三个提交点。`supplement` 接收运行中补充，循环在工具批次边界把补充提交为新的用户消息。`beforeTool` 携带工具效果声明（`effects`），`ApprovalCheckpoint` 持久化挂起的工具调用，获批后继续检查其余 Hook；循环收束前经 `beforeSettle` 运行最终核验。 [loop.ts](../packages/core/src/loop.ts) · [executor.ts](../packages/core/src/executor.ts) · [hooks.ts](../packages/core/src/hooks.ts)
  ```mermaid
  sequenceDiagram
    participant U as 用户 / 运行中补充
    participant L as Loop
    participant J as Session 写入会话日志
    participant M as ModelService + BudgetLedger
    participant H as Hooks + Executor + Tools

    U->>L: run(prompt) / supplement(text)
    L->>J: ① 边界一：落盘 RequestRecord (含 blob 去重)
    L->>M: 原子 reserve 预算 → 流式调用模型
    M-->>L: AssistantMessage + 真实 Metering
    L->>J: ② 边界二：落盘 AssistantMessage
    alt 含 ToolCalls
      L->>H: beforeTool 审查链（按序检查，拒绝或挂起时停止）
      alt Hook 决定挂起
        H->>J: 落盘 ApprovalCheckpoint
        L-->>U: 返回 status: "suspended"（进程可安全退出）
        U->>L: /approve 后继续审查，/reject 后提交拒绝结果
      else 放行或拒绝
        H->>J: ③ 边界三：逐条落盘 ToolResult（中断重开自动补齐未确认批次）
      end
    end
  ```

### 3.2 `packages/models` · 七角色路由、流式适配与预算账本
- 模型调用按角色选择端点与费率。角色包括 `lead`（主推理）、`subagent`（子代理）、`compact`（上下文压缩）、`vision`（视觉/浏览）、`router`（路由选择）、`judge`（结构化判断）和 `evolution`（演化生成）。 [模型注册表](../packages/models/src/registry.ts)
- 两种 SSE 适配器使用原生 `fetch`，处理流式文本、推理块、增量工具参数和缓存指标。内置 `deepseek`、`qwen`、`volcengine`、`openrouter`，以及免鉴权、显式零费率的本地 `vllm`、`llamacpp`、`mlx` 预设。
  - Anthropic 在非空 `system`、末个工具声明、`[尾部观察]` 前最后一条已提交消息的最后一个非推理块上设置 `cache_control: { type: "ephemeral" }`。启用推理时，新模型用 adaptive thinking 的 `effort`，旧模型在输出上限允许时用 Extended Thinking 的 `budget_tokens`。后续请求回传带 `signature` 的 `thinking` 块和 `redacted_thinking` 块。 [Anthropic 适配器](../packages/models/src/anthropic-compat.ts)
  - `openai-compat` 只在识别出推理模型且显式启用 `thinking` 时传 `reasoning_effort`。 [OpenAI 适配器](../packages/models/src/openai-compat.ts)
  - `compat.ts` 仅自动重试 HTTP `429/503/529`，重试复用同一次预算预留。有效的 `Retry-After` 超过等待上限时直接报出该 HTTP 错误。明确未进入推理的拒绝按零费用处理，计费不明的错误冻结根账本。取消会中断请求或读流，清理等待有上限。 [共享 HTTP 实现](../packages/models/src/compat.ts)
- **根任务原子 `BudgetLedger` 与四档诚实计量**（[budget.ts](../packages/models/src/budget.ts)、[metering.ts](../packages/models/src/metering.ts)、[usage.ts](../packages/models/src/usage.ts)）：
  - 按 `rootTaskId` 隔离不同根任务账本，同一根任务内允许多笔并发在途预留（支撑并行 Subagent 共用同一美元/次数上限）；
  - 费率优先绑定 `endpointRef:modelRef`，杜绝续接切换端点后同名别名误继承旧零费率；
  - 费用按 `api-reported`、`catalog-estimate`、`explicit-zero` 或 `unknown` 记录。已结束的调用仍有未结算预留时，该根任务冻结，其他根任务按各自额度继续。`/usage` 按根任务列出状态。

### 3.3 `packages/resources` 与 `packages/tools` · 文件记忆与执行环境
- **四层纯文件记忆与渐进式 Skill**（[packages/resources/src/](../packages/resources/src/)）：
  1. **身份层**（`SOUL.md` / `USER.md`）：显式开启时作为尾部观察加载；
  2. **项目层**（`.smelter/memory/MEMORY.md` + 同目录主题 Markdown）：索引作为尾部观察加载，详情按需读取；
  3. **情景层**（`.smelter/memory/episodes/index.md` + `events.jsonl`）：只追加历次工作摘要；
  4. **准入审计层**（`.smelter/memory/admissions.jsonl`）：记录每次记忆更新提案、基线哈希、接受/冲突拒绝状态；两份 `.jsonl` 日志受 `beforeTool` 写保护，禁止普通写工具篡改。
  - `FixedResourceProvider` 允许能力包固定资源版本。项目 Skill 推荐放在 `.agents/skills` 或 `.smelter/skills`。加载器目前接受与父目录不同的 Skill `name`，Agent Skills 规范要求二者同名。 [Skill 加载器](../packages/resources/src/skills.ts) · [Agent Skills 规范](https://agentskills.io/specification)
- 执行器通过 `ExecutionEnvironmentToken` 装配执行环境，工具通过 `ToolExecutionContext.environment` 访问文件和进程。`read` 可以流式定位文件块，并按 Unicode 码点分页读取长行。 [执行环境契约](../packages/core/src/contracts.ts) · [基础工具](../packages/tools/src/)
  - **Host** 使用宿主权限。`createHostEnvironment` 和 `hostEnvironmentPlugin` 提供独立 POSIX 进程组、管道超时与同执行标记的进程清理。 [host-environment.ts](../packages/tools/src/host-environment.ts)
  - **Git Worktree** 提供独立 Git checkout，Shell 仍使用宿主权限。由 `createGitWorktreeEnvironment` 或 `worktreeEnvironmentPlugin` 装配。 [worktree-environment.ts](../packs/sandbox-security/src/worktree-environment.ts)
  - **Docker** 将经 `ExecutionEnvironment` 接口执行的操作隔离在容器内。由 `createDockerEnvironment` 或 `dockerEnvironmentPlugin` 装配。 [docker-environment.ts](../packs/sandbox-security/src/docker-environment.ts)

---

## 4. Layer 3 · 六个能力包（`packs/*`）

应用通过标准插件接口按需装配下列能力。

| 能力包 | 核心模块 | 解决的核心问题与关键机制 |
| :--- | :--- | :--- |
| **`@smelter/pack-super-agent`**<br>[packs/super-agent](../packs/super-agent/src) | `concurrent-executor.ts` · `subagent.ts` · `verification.ts`<br>`branching.ts` · `handoff.ts` · `background-tasks.ts` · `speculative.ts` | 只读且并发安全的工具（含只读并发探索 `explore_subagent`）按调用顺序提交结果。子代理共享父任务预算并接收级联取消。宿主可为 verifier 指定检查及输入路径，或直接单独装配 `verificationPlugin`，在交付时核对当前源码的运行回执。会话分支、交接和投机执行的用法见[并发与子 Agent](learn/s07-concurrency-and-subagents.md)。 |
| **`@smelter/pack-sandbox-security`**<br>[packs/sandbox-security](../packs/sandbox-security/src) | `worktree-environment.ts`<br>`docker-environment.ts`<br>`policy-guard.ts`<br>`camel.ts` | 提供 Git Worktree 和 Docker 执行环境。Docker 默认禁网、使用只读根文件系统、移除 Linux capabilities，并在启动后用 `docker inspect` 核实配置。CaMeL-inspired 策略用 `SourceLabel` 跟踪来源，合并时取来源并集和允许汇点交集，按目标工具身份约束直接注册和延迟发现的 MCP 调用。 |
| **`@smelter/pack-judge-router`**<br>[packs/judge-router](../packs/judge-router/src) | `http-judge.ts`<br>`judge-items.ts`<br>`monitors.ts`<br>`context-reducers.ts`<br>`router.ts` | HTTP Judge 支持本地端点与 OpenRouter Decisions，响应大小默认上限为 24 KiB。监控和进度作为尾部观察。工具结果首次投影后固定，可用 `recall_tool_result` 分页取回原文。模型路由按显式覆盖、规则、语义选择的顺序决定，并保存结果供续接复用。 |
| **`@smelter/pack-ecosystem`**<br>[packs/ecosystem](../packs/ecosystem/src) | `mcp-client.ts`<br>`browser.ts`<br>`long-context.ts` | MCP 支持 `stdio` 与 `Streamable HTTP`，`McpServerNamesToken` 提供已配置的服务名。`mu` 浏览子循环接入根预算，通过 `browser-session-store` 存储并记录 `browser-session-record`。`lcmMemoryPlugin` 管理内容寻址的摘要图，`contextSearchPlugin` 提供有界检索。 |
| **`@smelter/pack-personal`**<br>[packs/personal](../packs/personal/src) | `channels.ts` · `scheduler.ts` · `routines.ts`<br>`triage.ts` · `approvals.ts` · `memory-hygiene.ts` | 提供 HMAC-SHA256 验签的 Webhook、内存通道、可恢复审批和基于哈希的记忆更新。定时任务预筛用确定性规则或 HTTP Judge 判断是否启动主模型；`routines.ts` 提供跨重启持久化例程存储与受控工具 `routineToolsPlugin`，`triage.ts` 提供按线程串行化的事件分诊路由器 `createEventTriageRouter`。 |
| **`@smelter/pack-evolution`**<br>[packs/evolution](../packs/evolution/src) | `store.ts`<br>`adapters.ts`<br>`evolution.ts`<br>`rsi.ts` | 管理 `skill`、`prompt`、`plugin`、`program` 四类资产。保存生成响应哈希和选用版本。`ProgramSkill` 是版本化工具宏或 Docker 脚本。`runRsi` 在预算与评估约束下迭代候选。 |

MCP `stdio` 从宿主环境按白名单继承 `PATH`、`HOME` 等基础变量，再叠加服务显式配置的 `env`。宿主模型 API Key 默认不会传入子进程。 [MCP 客户端](../packs/ecosystem/src/mcp-client.ts)

CaMeL 的 `propagateControlFlow: true` 在整个会话保留控制流污点，可配合 `onViolation: "checkpoint"` 逐次审批。`propagateControlFlow: "run"` 只在同一 `runId` 内传播污点。两种模式下，跨 run 的显式 `valueRef` 都由 `CapabilityLedger` 核验。 [CaMeL 守门实现](../packs/sandbox-security/src/camel.ts)

`contextSearchPlugin`（`ContextSearchOptions`，插件名 `context-search`）注册 `search_context`，以关键词、正则或分段方式有界、只读地检索会话日志和文本工件。学术上的 RLM 允许模型在外部环境中检查输入并对片段递归调用自身模型。 [长上下文检索源码](../packs/ecosystem/src/long-context.ts) · [Recursive Language Models](https://arxiv.org/abs/2512.24601)

`evolutionPlugin` 通过 `EvolutionToken` 提供 `EvolutionService`，使用 `EvolutionOptions` 装配，并通过 `EvolutionFeedbackContext` 收集反馈上下文。命令为 `/evolution`、`/feedback`、`/rollback`。冻结 v3 的 `configuration.forge` 由历史读取器处理。 [演化插件](../packs/evolution/src/evolution.ts) · [旧格式读取器](../packages/core/src/session-log-reader.ts)

---

## 5. Layer 4 · 应用与 Python 桥

1. **`smelter`** 提供 TUI、纯文本及单次命令入口，模型默认使用 `openai-compat`。CLI 默认装配 `concurrentExecutorPlugin`，内置 `/fork` 和 `/handoff`。新会话默认不启用审批。`--approval <deny|checkpoint>` 装配 `preset-approval`，放行只读工具，其他调用由 `deny` 拒绝或由 `checkpoint` 挂起待批。`--preset <coding|review>` 注入任务工作流预设，`--verify-cmd` 与 `--verify-inputs` 一键装配最终版本自动验收。`--max-requests <N>` 限制单次运行的模型请求数，含压缩。使用 `-e/--extension`（兼容 `--plugin`）加载插件，或用 `--replace model-registry=./model.mjs#factory` 替换内置模型注册表。 [CLI 参数](../apps/cli/src/config.ts) · [CLI 装配](../apps/cli/src/composition.ts) · [审批预设](../apps/cli/src/preset-approval.ts)
2. **`smelter-gateway`** 为每个活动会话装配一个 App，并复用独占写锁。支持接收补充时，运行中的新用户消息交给 `loop.supplement()`。入站消息以持久 `inputId` 绑定任务开始、补充或审批决定，并在崩溃重启后按终态恢复回执或对失败/取消态返回 409。默认监听 `127.0.0.1`，默认模型预设为回环地址的 `vllm`，工具审批默认 `checkpoint`。外层 gateway session ID 用于路由并对应 `.jsonl` 文件名，日志头 `header.sessionId` 是独立生成的 UUID。非回环监听须显式启用并提供 Bearer Token，通道入站默认无审批权限。 [Gateway 入口](../apps/gateway/src/main.ts) · [会话池](../apps/gateway/src/session-pool.ts)
3. **`smelter-inspect`** 是只读会话检查器。`analyzeSessionLogFile` 和 `analyzeSessionLogText` 从日志重建报告，不启动运行时插件。报告标出相邻请求的首个 UTF-8 差异字节、缓存用量、压缩前后的消息与插件事件。传 `--json` 可输出单个文件的报告。非回环监听须同时提供 `--allow-non-loopback` 和由可见 ASCII 字符组成的 `--auth-token <令牌>`。HTTP 未加密，跨网络访问请使用 HTTPS 反向代理或加密隧道。配置令牌后，`/api` 与 `/api/*` 请求须通过 Bearer Token 校验。服务器拒绝 `Sec-Fetch-Site` 为 `cross-site` 或 `same-site` 的请求。 [检查器](../apps/inspect/src/analyzer.ts) · [监听与鉴权](../apps/inspect/src/server.ts)
4. **Python 桥** 使用 Python 3.10+ 标准库。`read_session_log` 与 `parse_session_log` 在 v4 中校验 `message.id` 唯一性、工具调用与结果的批次配对，以及 `supplementIds` 的消费顺序。v1 至 v3 保留只读兼容。`summarize_usage` 与 TypeScript 对齐。`--trajectories` 或 `export_trajectories` 基于首个主请求系统消息与已提交消息逐 run 导出 ChatML 风格轨迹，供离线分析或 SFT 预处理；构建 verl 的 token-in/token-out `AgentLoopOutput` 仍需在 rollout 侧保留原始 token ID 与逐请求输入，无法仅由导出 JSON 重新分词还原。本地 HTTP Judge 模板默认运行确定性规则，25 ms 是单次本地结构化判断请求的低延迟目标。 [session_log.py](../bridges/python/session_log.py) · [Python 测试](../bridges/python/tests/test_session_log.py) · [MCP stdio 模板](../bridges/python/examples/mcp_server_template.py) · [本地 HTTP Judge 模板](../bridges/python/examples/local_http_judge.py)

---

## 6. 推荐“一下午读穿源码”阅读顺序

1. 看 `Token`、`Plugin` 与逆序清理。 [packages/kernel/src/index.ts](../packages/kernel/src/index.ts)
2. 浏览运行时契约与服务令牌。 [contracts.ts](../packages/core/src/contracts.ts)
3. 看会话日志的增量校验、blob 去重与单写者文件锁。 [session-log.ts](../packages/core/src/session-log.ts) · [store.ts](../packages/core/src/store.ts)
4. 看静态前缀、已提交消息和尾部观察如何组成模型输入。 [context.ts](../packages/core/src/context.ts)
5. 看三次提交、运行中补充与审批挂起和续跑。 [loop.ts](../packages/core/src/loop.ts) · [executor.ts](../packages/core/src/executor.ts)
6. 看并发预算预留与 SSE 取消。 [budget.ts](../packages/models/src/budget.ts) · [compat.ts](../packages/models/src/compat.ts)
7. 看能力包如何通过公开 `Token` 与 Hook 装配。 [subagent.ts](../packs/super-agent/src/subagent.ts) · [camel.ts](../packs/sandbox-security/src/camel.ts) · [mcp-client.ts](../packs/ecosystem/src/mcp-client.ts) · [evolution.ts](../packs/evolution/src/evolution.ts)
8. 从同一份会话日志重建检查报告与训练轨迹。 [analyzer.ts](../apps/inspect/src/analyzer.ts) · [session_log.py](../bridges/python/session_log.py)
