# `nano-agent-smelter` v2 全能力熔炉架构 RFC

> 本文是 v2 规划期快照。正式落地后的对应名称为 `SessionLog`（会话日志）、`ExecutionEnvironment`（执行环境）、`Evolution`（演化插件）、`contextSearchPlugin`（有界长上下文检索）与 `session_log.py`（Python 读取器）。 [现役架构](architecture-panorama.md) · [与 Pi 的对照](vs-pi.md)

> **定位**：把 Pi 的用户可塑性、DSH 的核心平权生命周期、Jev/Laya 窄决策分工、CaMeL 信息流污点、Forge/N2/N3 有界自进化与程序技能、受控投机执行、Super Agent 并行编排、Personal Agent 常驻多端体系**熔于一炉的白盒 Agent Harness 底座**。
> **设计哲学**：遵循极简完备原则——**内核死守约 150 行零依赖，核心运行时保持白盒可读，丰富能力全部做成正交可拔插官方 Pack；底座不内置针对特定评测题目的硬编码启发式，只提供扎实、零硬编码、零外网 API 可验证的协议基元与参考实现，方便下游场景按需改装。**

---

## 一、四层正交 Monorepo 拓扑

采用原生 `npm workspaces`（TypeScript 严格模式 + ESM + Node.js ≥ 22.19.0），运行核心保持极少外部依赖（仅保留 `@earendil-works/pi-ai`、`@earendil-works/pi-tui`、`yaml`，生态包可选 `undici`，Python 桥仅依赖标准库）：

```text
nano-agent-smelter/
├─ packages/                       # === Layer 1 & 2：可读白盒内核与标准运行时 ===
│  ├─ kernel/                      # (~150 行, 0 依赖) 事务平权微内核
│  ├─ core/                        # 统一事件流 Session/Journal v4 + legacy v1-v3 只读解析、
│  │                               #   O(1) 增量校验、RunScope、三分区 KV-Cache Context、Loop、
│  │                               #   Hooks(含 suspend)、Tools(含效果元数据)、Executor、CommandRegistry
│  ├─ models/                      # ModelRegistry、ModelGroup(七角色模型组)、
│  │                               #   OpenAI-Compat / Anthropic-Compat 流式适配器、
│  │                               #   根任务原子 BudgetLedger、四档诚实 Metering & Usage 汇总
│  ├─ resources/                   # 四层纯文件记忆(SOUL/USER + 项目记忆 + 情景日志 + 准入冲突链)、
│  │                               #   分层 AGENTS.md、Skills 渐进披露与消费正文 hash
│  ├─ tools/                       # 基于 ExecutionDomain 的 read/edit/write/bash
│  │                               #   + 流式工件捕获（修复 BOM 分页 / 逃逸后代超时 / NUL 句柄泄露）
│  └─ test-kit/                    # FakeModel、MockFetch、完全隔离临时目录的 tempProject(t)
├─ packs/                          # === Layer 3：熔炉全能力官方插件生态（全部同权、按需装配）===
│  ├─ super-agent/                 # 只读并发+写屏障 Executor、原生 Subagent(预算共账+级联取消)、
│  │                               #   会话分支树(Fork/Branch)、/handoff、后台任务、受控投机预取执行器
│  ├─ personal/                    # 统一 Channel 协议(Webhook/Memory)、Heartbeat & Cron 预判节流调度、
│  │                               #   Approval Checkpoint 挂起与恢复、长期记忆乐观并发维护
│  ├─ judge-router/                # 通用 HTTP Judge(OpenRouter + 本地 25ms Laya/Jev)、judge_items、
│  │                               #   缓存友好尾注式 monitor/progress、首次冻结减重+recall、冻结语义 Router
│  ├─ sandbox-security/            # ExecutionDomain(Git Worktree / Docker 实态核验)、
│  │                               #   Policy-as-Code 路径守门、通用 CaMeL 能力污点引擎与出口收据
│  ├─ evolution/                   # 统一 EvolutionAdapter(skill/prompt/plugin/program)、CAS 选版与 trust、
│  │                               #   Forge 反馈流水线、可验证程序技能(只读宏/沙箱+失效率回退)、泛化 RSI
│  └─ ecosystem/                   # 标准零 SDK MCP Client(stdio/Streamable HTTP + 延迟工具发现)、
│                                  #   升级版 mu Browser 子循环、LCM 摘要 DAG / RLM 只读检索插件
├─ apps/                           # === Layer 4：三大产品形态宿主 ===
│  ├─ cli/                         # 极薄终端应用（TUI / Plain / 单次命令 / 审阅 preset）
│  ├─ gateway/                     # Personal Agent 常驻本地守护（一会话一 App、多端 Channel、Cron、防 XSS Web UI）
│  └─ inspect/                     # 零前端框架只读 Web 熔炉显微镜（Prefix Diff、缓存曲线、Subagent/演化树）
├─ bridges/
│  └─ python/                      # 零依赖 nano_journal.py（v1-v4 读取、跨语言计量对齐、verl 导出）+ MCP/Judge 模板
└─ benchmarks/                     # 三组脱敏可复现实证包与样例 Journal
```

---

## 二、支撑全能力而不臃肿的 8 个正交核心协议

确立以下 8 个窄原语后，上层无论扩展 Super Agent、Personal Agent 还是领域工作台，均无需修改 [packages/kernel](../packages/kernel) 或 [packages/core](../packages/core)：

### 1. 统一事件流 Journal v4 + 只读 Legacy Reader
- **核心事件集收敛**：`session`（含可选 `parentSessionId` / `forkAtCursor` / `branch`）、`configuration`、`run-start`（含 `parentRunId` / `rootTaskId` / `kind`）、`message`、`blob` + `request`（按不可变内容块 SHA-256 去重，避免长会话磁盘二次爆炸，且保留精确重建 Hook 后输入的字节保真）、`aux-response`、`supplement`、`compaction`、`checkpoint`（挂起/决议）、`budget-reservation` / `budget-settlement`、`plugin-event`（带 `owner + eventType + payload`，将 Forge/Router/CaMeL/Personal 事件从核心联合类型中彻底解耦）、`run-end`。
- **增量状态机**：现场写入与恢复加载共用同一个 O(1) 增量 `JournalValidator`，消灭 $\Theta(R^3)$ 全量重放与现场/恢复校验不一致。
- **读写彻底分离**：`readAnyJournal` 纯只读（不取写锁、不改原文件），内置冻结的 `v1 / v2 / v3` 只读解析器，让 [apps/inspect](../apps/inspect) 和 [nano_journal.py](../bridges/python/session_log.py) 无缝打开全部历史日志。

### 2. 三分区 KV-Cache 保护上下文装配
将上下文结构化拆分为三个显式分区：
1. **StaticPrefix（静态前缀区）**：基础系统指令、已声明工具 Schema、固定规则与 Skill 索引——在当前配置内保持字节恒定；
2. **CommittedHistory（不可变已提交历史区）**：由已落盘消息序列组成，正常推进只追加；只有显式净缩减压缩或首次结果投影可生成带持久引用的视图，绝不事后回改已发送前缀；
3. **TailDynamic（尾部动态区）**：带 `owner + source` 的尾部观察（记忆刷新、Jev 监控纠偏、子目录新发现规则、L2 补充）——统一隔离在请求尾部并在发送前留证。

### 3. `RunScope` + 根任务原子 `BudgetLedger` + 七角色 `ModelGroup`
- **`RunScope`**：贯穿主循环、工具执行、Subagent 派生、Judge 请求与 Browser 子循环，携带 `{ rootTaskId, sessionId, runId, parentRunId?, signal, domain, ledger }`，任何父级取消自动级联中止全部子任务与外部连接。
- **统一根任务 `BudgetLedger`**：单一串行队列实现原子“检查 + 预留”，按 `rootTaskId` 独立核算不同根任务额度；同一根任务内允许受总额约束的多笔并发在途预留；未派发取消释放额度，已派发异常或未知用量立即冻结该根任务的后续请求。
- **`ModelRegistry` + `ModelGroup`**：数据表声明 OpenAI-Compat / Anthropic-Compat / 自定义及本地无鉴权端点（`vLLM` / `llama.cpp` / `MLX`），按 `endpointRef:modelRef` 精确绑定费率，统一调度 `lead / subagent / compact / vision / router / judge / evolution` 七种角色。

### 4. `ExecutionDomain`（统一 Host / Worktree / Docker）
- 将路径解析、受限文件流式读写、进程启动、工件引用与全量回收抽象为 `ExecutionDomain` 接口：
  - [HostDomain](../packages/tools/src/host-environment.ts)：本机工作区 + POSIX 进程组清理 + 管道排空硬截止线 + 同执行标记脱组进程回收；
  - [GitWorktreeDomain](../packs/sandbox-security/src/worktree-environment.ts)：为并行 Subagent 或候选验证提供独立 Git checkout 隔离与句柄回收；
  - [DockerDomain](../packs/sandbox-security/src/docker-environment.ts)：硬化无网、非 root、只读根、`cap-drop=ALL`，启动后经 `docker inspect` 独立核验隔离实态，销毁后二次复核并提供失败重试句柄。

### 5. 效果感知并发调度 + `suspend(checkpoint)` + 受控投机原语
- **`ToolEffects` 元数据**：`{ readOnly?: boolean; concurrencySafe?: boolean; speculative?: boolean }`，默认保守串行；`Tools.restrict()` 同时约束声明集与执行查找集。
- **并发与写屏障**：[concurrentExecutorPlugin](../packs/super-agent/src/concurrent-executor.ts) 将连续 `readOnly && concurrencySafe` 调用并发调度、非只读工具形成屏障，严格按原始声明顺序提交结果。
- **审批断点链**：`beforeTool` 返回 `allow | deny | suspend`；批准恢复时仅核销匹配的 `(hookOwner, callId, policyHash)` 挂起项，继续完整执行后续安全 Hook。
- **受控投机预执行**：[speculativeExecutorPlugin](../packs/super-agent/src/speculative.ts) 仅对显式声明 `readOnly && speculative` 的工具绑定参数哈希与依赖版本预跑，核查执行前后版本无 ABA 漂移且通过当前 `beforeTool` 后才采纳。

### 6. 通用 CaMeL 能力污点与策略守门
- [camel.ts](../packs/sandbox-security/src/camel.ts) 维护宿主侧边车 `ValueRef -> SourceLabel`，严格执行 **来源取并集、允许汇点取交集、信任级别保守降级**；
- 统一识别 `eager` 与 `deferred` MCP 工具的规范化目标身份 `mcp__<server>__<tool>`，记录写前 `camel-intent` 与写后 `camel-receipt`，并在恢复重放时自动跳过被 Hook 拒绝而未实际执行的调用。

### 7. 统一 `EvolutionAdapter` 演化与可验证程序技能协议
- [packs/evolution](../packs/evolution/src) 用统一状态机 `propose → [trust] → check → accept / rollback` 管理 `skill`、`prompt`、`plugin`、`program` 四类资产：
  - 先核查父目录软链越界再创建目录，全类型强制校验生成响应 SHA-256 字节绑定；
  - 选择记录固化批准时的 `versionHash` 并纳入 CAS 哈希，杜绝同 UUID 目录下内容与清单被一并替换；
  - 程序化技能支持本地授信白名单约束的只读工具宏与独立 Docker 沙箱脚本，绑定动态依赖指纹并在失败率超阈时自动退化回退。

### 8. Personal Agent 常驻网关与四层纯文件记忆
- **一会话一 App 的 Gateway**：[apps/gateway](../apps/gateway/src) 维护 `Map<sessionId, App>`，天然保持单写者纪律而不把微内核复杂化为多租户容器；默认仅绑定 `127.0.0.1`（非回环强制要求非空 Bearer Token），通道入站默认不授予审批特权。
- **防空烧 Heartbeat / Cron**：[scheduler.ts](../packs/personal/src/scheduler.ts) 轮转候选防同频饥饿，先经确定性规则或绑定目标会话的 HTTP Judge 预判，跳过空转唤醒。
- **四层可审计纯文件记忆**：零外部数据库依赖，结合 SHA-256 乐观并发更新、崩溃死锁安全回收与 `admissions.jsonl` 全程留痕。

---

## 三、分层零外网 API 门禁体系

全仓库测试套件 100% 运行在本地离线环境（显式清空外部模型 API Key 环境变量）：
- **G0 静态与公开边界门禁**（`npm run check:boundaries`）：TypeScript AST 校验 `kernel` 零外部依赖与 `core` 零反向导入，并对全仓源码、文档与 `.jsonl` 样例执行个人路径、私有标识与密钥正则扫描；
- **G1 核心合同测试**（`packages/*/test/*.test.mjs`）：微内核回滚、O(1) Journal 校验与半行恢复、三分区上下文与二次压缩保留、三道提交边界、审批链与原子预算账本；
- **G2 能力包与宿主集成测试**（`packs/*/test/*.test.mjs`, `apps/*/test/*.test.mjs`）：并发屏障、Subagent 共账与级联取消、真实本地 Git Worktree、硬化 Docker 桩、CaMeL 污点拦截、25ms Judge 与冻结路由、真实 Python MCP `stdio` 子进程、Gateway 回环 HTTP 与 Web 显微镜；
- **G3 Python 跨语言对齐测试**（`npm run test:python`）：v1–v4 解析、v4 Blob SHA-256 防伪造校验、`verl` 轨迹导出、以及同一份 JSONL 上 Python `summarize_usage()` 与 TypeScript `summarizeUsage()` 的逐字段黄金一致断言。
