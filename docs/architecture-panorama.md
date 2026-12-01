# `nano-agent-smelter` 架构全景与源码导览

本文档面向希望在一下午读穿 `nano-agent-smelter` 全部核心设计的开发者，拆解项目的四层拓扑、八大核心正交协议、一次完整执行的端到端控制流，以及各扩展包如何在不触碰 151 行微内核的前提下拼装出 Super Agent、Personal Agent、安全沙箱、窄判断路由与有界自演化能力。

相关设计档案：
- [v2 架构设计 RFC](v2-rfc.md)
- [初代原型深度审计与缺陷闭环台账](v1-audit-and-closure.md)

---

## 1. 一张图看懂四层正交拓扑

整个 Monorepo 严格遵循 **单向向下依赖**，上层随时可拔除或同权替换下层插件，下层对上层零感知（由 [scripts/check-boundaries.mjs](../scripts/check-boundaries.mjs) 通过 TypeScript AST 静态强制守门）：

```mermaid
flowchart TB
  subgraph L4["Layer 4 · 宿主形态与跨语言桥（选配组装层）"]
    CLI["apps/cli\n终端 TUI / Plain / 单次命令"]
    GW["apps/gateway\n一会话一 App 常驻守护 + 防 XSS 控制台"]
    INS["apps/inspect\n零框架只读 Web 熔炉显微镜"]
    PY["bridges/python\nnano_journal.py + verl 导出 + MCP/Judge 模板"]
  end

  subgraph L3["Layer 3 · 六大官方能力包（与内置插件完全同权）"]
    SA["packs/super-agent\n只读并发 / Subagent 共账 / Fork / 投机执行"]
    PA["packs/personal\nWebhook 通道 / 预过滤 Cron / 跨重启审批 / 记忆维护"]
    JR["packs/judge-router\n25ms HTTP Judge / 尾注监控 / 首次冻结减重 / 语义路由"]
    SB["packs/sandbox-security\nWorktree / 硬化 Docker / Policy-as-Code / CaMeL 污点流"]
    EV["packs/evolution\nSkill·Prompt·Plugin·Program 四适配器 / Forge / 有界 RSI"]
    EC["packs/ecosystem\n零 SDK MCP (stdio+HTTP) / mu 浏览子循环 / LCM·RLM"]
  end

  subgraph L2["Layer 2 · 标准白盒 Harness 运行时（packages/*）"]
    CORE["packages/core\n契约 / Journal v4 + v1-v3 只读 / 三分区 Context / Loop / Hooks / Tools"]
    MOD["packages/models\n7 角色 ModelGroup / OpenAI·Anthropic SSE / 根任务原子 BudgetLedger"]
    RES["packages/resources\n四层纯文件记忆 / 分层 AGENTS.md / Skills 渐进披露"]
    TLS["packages/tools\n基于 ExecutionDomain 的 Host 进程组清理 + read/edit/write/bash"]
  end

  subgraph L1["Layer 1 · 事务平权微内核（151 行，0 依赖）"]
    KER["packages/kernel\nToken · Plugin · requires · provide · defer · boot · close"]
  end

  CLI & GW --> SA & PA & JR & SB & EV & EC
  INS & PY -. "纯只读解析 JSONL（零写锁、零 boot）" .-> CORE & MOD
  SA & PA & JR & SB & EV & EC --> CORE & MOD & RES & TLS
  CORE & MOD & RES & TLS --> KER
```

---

## 2. Layer 1：151 行事务平权微内核（`packages/kernel`）

源码：[packages/kernel/src/index.ts](../packages/kernel/src/index.ts)

整个项目的地基只有两样东西：**服务令牌 `Token<T>`** 与 **插件 `Plugin`**。微内核不知道什么是大模型、不知道什么是 Prompt、也不知道什么是 Tool——这使得内置核心服务（如 `Loop`、`Context`、`Model`、`Executor`）与用户传入的外部 `--plugin` / `--replace` 处于 **100% 平权地位**：

1. **显式依赖检查**：插件只能 `ctx.get(...)` 它在 `requires` 数组中声明过的 `Token`，杜绝隐式全局耦合。
2. **事务安装与启动取消**：`boot(plugins, { signal })` 按序调用 `setup(ctx)`；每个插件提供的服务在 `setup` 正常返回前处于 `pending` 态；一旦中途抛错或 `signal` 取消，自动按**严格逆序**执行已注册的 `defer` 清理钩子，原子回滚且零半成品残留。
3. **提供方晚于消费方销毁**：`app.close()` 幂等复用同一 Promise，在消费方插件运行 `defer` 清理函数期间，它所依赖的下层服务（如 `Session` 落盘、`Domain` 进程回收）依然存活可用，直到清理跑完才卸载令牌。

---

## 3. Layer 2：标准 Harness 运行时（`packages/*`）

这一层把“让一个自主 Agent 可靠跑起来、不丢账、不破缓存、随时可中断恢复”所需的最小机制收敛为 4 个包：

### 3.1 `packages/core` —— 契约、Journal v4、三分区上下文与三提交边界 Loop
- **零第三方 SDK 耦合的契约层**（[contracts.ts](../packages/core/src/contracts.ts)）：定义了统一消息块、`RunScope`、`ExecutionDomain`、`ToolEffects`、`ApprovalCheckpoint`、`BudgetLedger` 与全部核心 `Token`。
- **Journal v4 + O(1) 增量校验器 + v1–v3 只读兼容**（[journal.ts](../packages/core/src/journal.ts)、[legacy-reader.ts](../packages/core/src/legacy-reader.ts)、[store.ts](../packages/core/src/store.ts)）：
  - 写入与整文件回放共用同一个增量状态机 `JournalValidator`（彻底消除旧版 $\Theta(R^3)$ 重放）；
  - `RequestRecord` 自动按内容块做 SHA-256 `blob` 去重，既避免每轮请求把整段历史重复落盘导致文件膨胀，又能 100% 字节级无损还原任意一轮实际发给模型的完整输入；
  - 独占 `wx` 文件锁、拒绝多硬链接绕过锁、半行写入失败持锁自动 `ftruncate` 回滚至已确认提交水位；
  - `PluginEventRecord`（`owner + eventType + payload`）让上层任意能力包把自己的事件写入同一条因果时间线，无需污染核心联合类型。
- **三分区 KV-Cache 保护上下文**（[context.ts](../packages/core/src/context.ts)、[context-history.ts](../packages/core/src/context-history.ts)）：
  ```text
  [1. StaticPrefix 静态前缀]      ← 系统指令 + 工具 Schema + 固定规则/Skill 索引（同 revision 下字节严格不变）
  [2. CommittedHistory 已提交历史] ← 只追加的消息序列（仅在净缩减 Compaction 切点生成新投影，绝不拆散工具批次）
  [3. TailDynamic 尾部动态观察]    ← 记忆刷新、Jev 监控纠偏、子目录新规则、运行中 L2 补充（全部隔离在队尾！）
  ```
  因为所有频繁变化的动态信号都被强制压到 `TailDynamic`，相邻两轮模型请求的前缀字节天然保持一致，实测可将长任务 KV Prefix Cache 命中率稳定维持在 90%+。
- **三道提交边界与审批挂起 Loop**（[loop.ts](../packages/core/src/loop.ts)、[executor.ts](../packages/core/src/executor.ts)、[hooks.ts](../packages/core/src/hooks.ts)）：
  ```mermaid
  sequenceDiagram
    participant U as 用户 / L2 补充
    participant L as Loop
    participant J as Session / Journal v4
    participant M as ModelService + BudgetLedger
    participant H as Hooks + Executor + Tools

    U->>L: run(prompt) / supplement(text)
    L->>J: ① 边界一：落盘 RequestRecord (含 blob 去重)
    L->>M: 原子 reserve 预算 → 流式调用模型
    M-->>L: AssistantMessage + 真实 Metering
    L->>J: ② 边界二：落盘 AssistantMessage
    alt 含 ToolCalls
      L->>H: beforeTool 审查链（按序执行全部 Hook）
      alt 某 Hook 返回 suspend: true
        H->>J: 落盘 ApprovalCheckpoint (含 hookOwner + policyHash)
        L-->>U: 返回 status: "suspended"（进程可安全退出）
        U->>L: /approve 或 /reject 续跑（仅核销匹配挂起项，继续跑后续安全 Hook！）
      else 放行或拒绝
        H->>J: ③ 边界三：逐条落盘 ToolResult（中断重开自动补齐未确认批次）
      end
    end
  ```

### 3.2 `packages/models` —— 七角色路由、双协议流式适配与原子预算账本
- **七种模型角色路由**（[registry.ts](../packages/models/src/registry.ts)）：将模型调用显式拆分为 `lead`（主推理）、`subagent`（子代理）、`compact`（上下文压缩）、`vision`（视觉/浏览）、`router`（路由选择）、`judge`（窄判断）、`evolution`（演化生成），不同角色可指向不同端点与费率。
- **原生双协议 SSE 适配器**（[openai-compat.ts](../packages/models/src/openai-compat.ts)、[anthropic-compat.ts](../packages/models/src/anthropic-compat.ts)）：零 SDK 黑盒，原生 `fetch` 处理流式文本、推理块、增量工具参数与缓存指标；内置 `deepseek`、`qwen`、`volcengine`、`openrouter` 以及免鉴权显式零费率的本地 `vllm`、`llamacpp`、`mlx` 预设；取消信号触发时立即中断并有界排空底层流。
- **根任务原子 `BudgetLedger` 与四档诚实计量**（[budget.ts](../packages/models/src/budget.ts)、[metering.ts](../packages/models/src/metering.ts)、[usage.ts](../packages/models/src/usage.ts)）：
  - 按 `rootTaskId` 隔离不同根任务账本，同一根任务内允许多笔并发在途预留（支撑并行 Subagent 共用同一美元/次数上限）；
  - 费率优先绑定 `endpointRef:modelRef`，杜绝续接切换端点后同名别名误继承旧零费率；
  - 严格区分 **`api-reported`**、**`catalog-estimate`**、**`explicit-zero`** 与 **`unknown`** 四档费用——缺失计费证据永远记为 `unknown` 并在预算模式下冻结后续请求，绝不把缺省 `0` 冒充免费。

### 3.3 `packages/resources` 与 `packages/tools` —— 四层纯文件记忆与受控宿主执行域
- **四层纯文件记忆与渐进式 Skill**（[packages/resources/src/](../packages/resources/src/)）：
  1. **身份层**（`SOUL.md` / `USER.md`）：显式开启时加载到动态尾部；
  2. **项目层**（`.smelter/memory/MEMORY.md` + 同目录主题 Markdown）：索引进尾部，详情按需读取；
  3. **情景层**（`.smelter/memory/episodes/index.md` + `events.jsonl`）：只追加历次工作摘要；
  4. **准入审计层**（`.smelter/memory/admissions.jsonl`）：记录每次记忆更新提案、基线哈希、接受/冲突拒绝状态；两份 `.jsonl` 日志受 `beforeTool` 写保护，禁止普通写工具篡改。
  - 暴露通用 `FixedResourceProvider` 接口，使 `packs/evolution` 能零耦合注入固定演化版本。
- **宿主执行域与流式工具**（[packages/tools/src/](../packages/tools/src/)）：
  - `HostDomain` 通过独立 POSIX 进程组 + 管道排空硬截止线 + `SMELTER_EXEC_ID` 进程清理防止后台脱组子进程挂死；同步启动失败确保 `0600` 工件句柄零泄漏；
  - `read` 支持 64 KiB 流式块定位与按 Unicode 码点列续读超长单行，`edit`/`write`/`bash` 全部构建在抽象 `ExecutionDomain` 之上，随时可无感切入 Git Worktree 或硬化 Docker 容器。

---

## 4. Layer 3：六大官方能力包（`packs/*`）

所有高阶能力均通过标准插件装配，按需选用、互不绑架：

| 能力包 | 核心模块 | 解决的核心问题与关键机制 |
| :--- | :--- | :--- |
| **`@smelter/pack-super-agent`**<br>[packs/super-agent](../packs/super-agent/src) | `concurrent-executor.ts`<br>`subagent.ts`<br>`branching.ts` · `handoff.ts`<br>`background-tasks.ts`<br>`speculative.ts` | • **效果感知并发执行器**：同权替换串行执行器；连续 `readOnly && concurrencySafe` 工具并发跑，写工具做串行屏障，结果严格按原声明顺序提交。<br>• **原生 Subagent**：独立子 `App`（`explorer` / `worker` / `verifier`），与父任务共享根 `BudgetLedger` + 级联 `AbortSignal`，独占 `ExecutionDomain` 自动 `dispose()`。<br>• **分支与投机**：无锁 `forkSession` 分支树、零编造 `/handoff` 交接包、以及带 ABA 版本漂移复核的受控投机预执行。 |
| **`@smelter/pack-sandbox-security`**<br>[packs/sandbox-security](../packs/sandbox-security/src) | `worktree-domain.ts`<br>`docker-domain.ts`<br>`policy-guard.ts`<br>`camel.ts` | • **三级隔离执行域**：`GitWorktreeDomain`（基于提交隔离文件与命令，关闭自动回收句柄与 worktree）与硬化 `DockerDomain`（默认 `--network=none`、只读根、`cap-drop=ALL`、非 root、启动后 `inspect` 实态独立核验、`rm -f` 二次确认与可重试清理入口）。<br>• **通用 CaMeL 能力污点引擎**：宿主侧 `ValueRef -> SourceLabel`，严格执行**来源取并集、允许汇点取交集、信任保守降级**，对 `eager` 与 `deferred` MCP 统一按规范化工具身份拦截污点外泄。 |
| **`@smelter/pack-judge-router`**<br>[packs/judge-router](../packs/judge-router/src) | `http-judge.ts`<br>`judge-items.ts`<br>`monitors.ts`<br>`context-reducers.ts`<br>`router.ts` | • **通用窄判断器（Jev/Laya）**：支持本地无鉴权 25ms 小模型 HTTP 端点与 OpenRouter Decisions，保留 9 类结构化错误、24 KiB 硬上限与服务端 `max_tokens` 预算预留对齐。<br>• **100% KV-Cache 安全增强**：`taskMonitor` / `taskProgress` 只写动态尾部并跨审批续跑保持冷却；`toolContext` / `testLogContext` **首次投影即冻结**，配合带持久消息索引与字节分页的 `recall_tool_result` 召回原文。<br>• **冻结路由**：显式覆盖 > 规则 > Judge 语义选择，首次选定即连同非密钥部署头与适配器版本落盘冻结，恢复时拒绝漂移。 |
| **`@smelter/pack-ecosystem`**<br>[packs/ecosystem](../packs/ecosystem/src) | `mcp-client.ts`<br>`browser.ts`<br>`lcm-rlm.ts` | • **零 SDK 原生 MCP Client**：支持 `stdio`（PGID 回收）与 `Streamable HTTP`（按传输实例隔离目录缓存），提供 `eager` 与防 Schema 膨胀的 `deferred` 渐进发现模式，且 `deferred` 同样强制走完整目标级 `Hooks` 与 CaMeL 审查。<br>• **升级版 `mu` 浏览子循环**：23 个上游文件构建期验 SHA-256，接入根预算账本、全启动阶段可取消/超时、按子 run 绑定 revision 幂等投影。<br>• **前沿长上下文**：内容寻址不可变摘要 DAG（`lcmMemoryPlugin`）与有界只读递归切片检索（`rlmSearchPlugin`）。 |
| **`@smelter/pack-personal`**<br>[packs/personal](../packs/personal/src) | `channels.ts`<br>`scheduler.ts`<br>`approvals.ts`<br>`memory-hygiene.ts` | • **通用多端通道**：HMAC-SHA256 验签与业务提交前失败可重试的 Webhook 通道 + 内存通道。<br>• **防空烧 Heartbeat / Cron**：轮转防同频饥饿，先经确定性规则或绑定目标会话的 HTTP Judge 预过滤，未命中时主模型唤醒次数为 0。<br>• **乐观并发记忆卫生**：SHA-256 CAS 校验、崩溃进程死锁自动回收与 `/memory` 健康报告。 |
| **`@smelter/pack-evolution`**<br>[packs/evolution](../packs/evolution/src) | `store.ts`<br>`adapters.ts`<br>`forge.ts`<br>`rsi.ts` | • **四类受控演化资产**：`skill`、`prompt`、`plugin`、`program`（只读工具宏默认拒绝未授信远程 MCP + Docker 沙箱脚本 + 依赖指纹漂移/失败率超阈自动退化回退）。<br>• **防篡改选版与有界 RSI**：先检父目录软链再建目录，全类型绑定生成响应 SHA-256，选择记录固化 `versionHash` 防同 UUID 掉包；Forge 重开会话自动恢复首次固定版本并补全跨轮 L2 补充；多代 `runRsi` 共用根预算账本并强制独立双评估达标。 |

---

## 5. Layer 4：三大宿主应用与零依赖 Python 桥

1. **`apps/cli`（终端入口，`smelter`）**：[apps/cli/src/](../apps/cli/src/)
   - 极薄装配壳，支持 TUI（带草稿修订保护，运行中补充不冲掉用户正在敲的字）、`--plain`、`--prompt`、`--review [deny|checkpoint]`、`--plugin` 与 `--replace` 同权替换；全路径处理 `EPIPE` 与异步工厂启动取消。
2. **`apps/gateway`（Personal Agent 常驻守护，`smelter-gateway`）**：[apps/gateway/src/](../apps/gateway/src/)
   - 采用 **“一会话一 App（`Map<sessionId, App>`）”** 模型：天然复用单会话内核与独占写锁，运行中新消息自动转为 `loop.supplement()`；默认锁死 `127.0.0.1`（开启非回环强制要求非空 Bearer Token），通道入站默认隔离审批特权，内建纯 DOM `textContent` 渲染的零框架实时控制台。
3. **`apps/inspect`（只读 Web 熔炉显微镜，`smelter-inspect`）**：[apps/inspect/src/](../apps/inspect/src/)
   - 零写锁、零插件启动，通读 `v1 / v2 / v3 / v4` 日志；提供相邻请求 **UTF-8 字节级 Prefix Diff 首分歧定位**、含 `cacheWrite` 与辅助已知用量的 **KV-Cache 命中曲线**、`snapshot` vs `activeContext` 压缩并排对照、治理/CaMeL/Subagent/演化谱系时间线与 `--json` CLI 导出。
4. **`bridges/python`（纯标准库跨语言桥）**：[bridges/python/](../bridges/python/)
   - [nano_journal.py](../bridges/python/nano_journal.py) 仅用 Python 3.10+ 标准库实现 v1–v4 解析、v4 Blob SHA-256 验真还原、ECMAScript 对齐的上下文压缩投影、任意显式授权根目录下的防穿越工件读取、与 TS 黄金测试逐字段一致的 `summarize_usage()`，以及面向 `verl` / SFT / RL 的标准 ChatML 轨迹导出；配套开箱即用的 [MCP stdio 模板](../bridges/python/examples/mcp_server_template.py) 与 [25ms HTTP Judge 模板](../bridges/python/examples/http_judge_25ms_template.py)。

---

## 6. 推荐“一下午读穿源码”阅读顺序

如果想用最短路径彻底掌握这套底座，建议按以下 8 步顺读（核心主干约 2,800 行）：

1. [packages/kernel/src/index.ts](../packages/kernel/src/index.ts)（151 行）—— 看懂 `Token`、`Plugin` 与逆序事务回滚，理解“核心与插件平权”。
2. [packages/core/src/contracts.ts](../packages/core/src/contracts.ts) —— 浏览全局类型契约与服务令牌表。
3. [packages/core/src/journal.ts](../packages/core/src/journal.ts) & [store.ts](../packages/core/src/store.ts) —— 看懂 O(1) 增量校验、Blob 去重与单写者文件锁。
4. [packages/core/src/context.ts](../packages/core/src/context.ts) —— 看懂为什么三分区装配能锁住 KV Prefix Cache。
5. [packages/core/src/loop.ts](../packages/core/src/loop.ts) & [executor.ts](../packages/core/src/executor.ts) —— 看懂三道提交边界、L2 补充与审批断点挂起/续跑。
6. [packages/models/src/budget.ts](../packages/models/src/budget.ts) & [compat.ts](../packages/models/src/compat.ts) —— 看懂按 `rootTaskId` 隔离的并发预留账本与流式 SSE 取消排空。
7. 按兴趣选读任意 `packs/*/src/` —— 验证高阶能力（如 [subagent.ts](../packs/super-agent/src/subagent.ts)、[camel.ts](../packs/sandbox-security/src/camel.ts)、[mcp-client.ts](../packs/ecosystem/src/mcp-client.ts)、[store.ts](../packs/evolution/src/store.ts)）是如何仅靠公开 `Token` 和 `Hooks` 挂载的。
8. 打开 [apps/inspect/src/analyzer.ts](../apps/inspect/src/analyzer.ts) 与 [bridges/python/nano_journal.py](../bridges/python/nano_journal.py) —— 看懂同一份落盘 Journal 如何同时驱动前端显微镜诊断与 Python 强化学习管线。
