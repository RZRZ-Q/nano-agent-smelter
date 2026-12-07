# 初代原型深度审计、18 项历史缺陷闭环与验证台账

本文档汇总从初代实验原型演进至 `nano-agent-smelter` v2 架构前的全量源码审计结论：完整保留必须继承的 **12 条黄金工程不变量**、初代原型中定位的 **18 项真实缺陷（`B1–B18`）在 v2 中的根治位置**、**26 项前沿机制覆盖矩阵**，以及 v2 构建过程中 **4 轮独立对抗代码审查与 342 项零 API 测试** 的验收台账。

---

## 一、核心审计结论

1. **底座灵魂值得完整保留，实验期特判必须彻底剥离**：150 行级的事务式平权微内核、三道落盘提交边界、原文快照与活动投影分离、发送前预算预留与未知费用不冒充免费、POSIX 进程组清理及容器隔离实态核验，构成了极高可靠性的底座骨架。
2. **初代原型无法直接作为通用多场景基座的根因**：
   - 早期专项实验将特定报告协议（`source-report`）、特定示例插件名（`show-write-path`）、固定模型标识（`typesafe/jev-1.13`）及仅限双模型的串行预算耦合进了核心契约；
   - 潜伏了 **18 项可复现的代码缺陷、性能退化与竞态漏洞**（见下表 `B1–B18`）；
   - 缺少 Super Agent（只读并发、Subagent 共账与级联取消、无锁分支、受控投机）与 Personal Agent（多会话常驻 Gateway、多端通道、预过滤 Cron、跨重启审批链）所需的正交基元。

---

## 二、12 条不可妥协的黄金工程不变量

1. **微内核零领域污染**：[packages/kernel](../packages/kernel/src/index.ts) 只处理 `Token / Plugin / requires / provide / defer / boot / close`，不引入任何模型、会话或工具概念。
2. **事务安装与逆序幂等回收**：服务在 `setup` 成功返回后才对外可见；失败或启动取消触发逆序回滚；`close()` 幂等且保证消费方清理时提供方仍可用。
3. **三道提交边界与写失败停写**：`request` 落盘后才发模型请求 → `assistant` 落盘后才跑工具 → `toolResult` 逐条落盘后才进入下一轮；底层 I/O 失败后当前句柄永久停写并持锁截断未提交半行。
4. **原始事实与工作投影永久分离**：`snapshot()` 原文永不篡改；压缩与结果精简只作用于活动投影且保留精确召回入口，切点绝不拆散完整工具调用批次。
5. **净压缩判定与二次上下文校核**：只有同快照下真正净缩减字节且满足窗口上限才提交压缩摘要，并在尾部 Hook 注入后二次复核总 token 上限。
6. **L2 异步补充的因果与草稿纪律**：运行中补充串行落盘、在下一请求边界幂等物化，且终端 TUI 草稿受修订号保护不被后台事件冲掉。
7. **发送前真实预留 + 未知费用不释放**：预留落盘 `fsync` 后再出网。HTTP 适配器禁止重定向，仅对明确未进入推理的 429、503、529 做自动重试。缺失用量或计费证据时严格标为 `unknown` 并冻结同根任务后续请求。
8. **POSIX 进程组清理 + 流式背压工件 + Unicode 码点分页**：`0600` 独占工件、双流共享捕获上限、UTF-8 续字节安全预览与超长单行列续读。
9. **启动前路由固定 + 恢复不重判**：用户显式覆盖优先，选定路由连同非密钥部署头与适配器版本写入快照，续接会话严格核验而不静默重路由。
10. **候选原件不可变留存 + CAS 选版 + 哈希绑定审阅**：每次演化提案写入独立不可变 UUID 目录，全类型校验生成响应 SHA-256，选择记录绑定 `versionHash` 并经 CAS 更新；可执行资产未经显式 `trust` 绝不运行。
11. **CaMeL 来源并集 + 汇点交集 + 写前回执**：派生数据永不放大汇点权限，被 Hook 拒绝而未实际执行的外部调用在恢复重放时绝不误标为真实污点源。
12. **Docker 隔离实态核验**：容器启动后通过 `docker inspect` 独立核验无网、只读根、`cap-drop=ALL`、`no-new-privileges` 与非 root 用户，销毁后复核不存在并保留失败重试入口。

---

## 三、初代 18 项真实缺陷（`B1–B18`）在 v2 中的根治闭环表

### P1 级（阻塞演进、破坏缓存/隔离或引发挂死）

| 编号 | 初代原型缺陷描述 | v2 根治方案与落点文件 |
| :--- | :--- | :--- |
| **B1** | `validateBoundary` 每次追加都序列化全量日志重跑解析并嵌套线性扫描，呈 $\Theta(R^3)$ 性能退化 | [packages/core/src/session-log.ts](../packages/core/src/session-log.ts)：实现 O(1) 增量 `SessionLogValidator`，现场写入与整文件回放共用同一状态机 |
| **B2** | `bash` 子进程 `setsid()` 脱离进程组并继续持有管道时，`exit` 清除超时导致宿主永久挂死 | [packages/tools/src/host-environment.ts](../packages/tools/src/host-environment.ts)：保留覆盖管道排空的硬截止定时器 + `SMELTER_EXEC_ID` 同标记脱组后代回收 + `terminateAll()` 等待收束 |
| **B3** | 监控插件直接拼接 `systemPrompt`、上下文剪枝事后改写历史，静默打穿 KV Prefix Cache | [packages/core/src/context.ts](../packages/core/src/context.ts) 三分区装配 + [monitors.ts](../packs/judge-router/src/monitors.ts) 纯尾部观察 + [context-reducers.ts](../packs/judge-router/src/context-reducers.ts) 首次投影冻结 |
| **B4** | 多代 RSI 手拼第二套 `boot()` 且未传任务预算，绕过发送前预算闸门并与强制预算端点不兼容 | [packs/evolution/src/rsi.ts](../packs/evolution/src/rsi.ts)：复用标准宿主与共享根 `BudgetLedger`，增加独立双评估防过拟合门禁 |
| **B5** | 浏览器插件调用 `model.generate()` 缺少调用身份与作用域，开启 `--budget` 即报错不可用 | [packs/ecosystem/src/browser.ts](../packs/ecosystem/src/browser.ts)：透传根 `RunScope.ledger`、唯一 `callId` 与 `vision`/`lead` 角色，按子 run 绑定 revision 幂等投影 `AuxResponseRecord` |
| **B6** | 串行单请求预算锁死 Subagent 并行，且检查与预留非原子 | [packages/models/src/budget.ts](../packages/models/src/budget.ts)：单串行队列原子“检查+预留”，支持同 `rootTaskId` 多笔并发在途预留，并按 `rootTaskId` 隔离不同根任务账本 |

### P2 级（计量失真、竞态、句柄泄漏与边界漏洞）

| 编号 | 初代原型缺陷描述 | v2 根治方案与落点文件 |
| :--- | :--- | :--- |
| **B7** | 汇总 `browse` 费用时漏传第 4 个成本参数，导致浏览器 API 实报费用恒为 `null` | [packages/models/src/usage.ts](../packages/models/src/usage.ts)：统一从标准消息与 `AuxResponseRecord` 按七角色聚合，彻底删除插件特判分支 |
| **B8** | `/usage` 仅硬编码统计单一插件，漏算监控、进度与测试日志精简的 Judge 费用 | [packages/models/src/usage.ts](../packages/models/src/usage.ts) + [http-judge.ts](../packs/judge-router/src/http-judge.ts)：所有 Judge 请求统一落盘并在工具批次闭合后幂等投影为 `role: "judge"` 标准记录 |
| **B9** | 浏览器未知用量被全零默认值当成已知免费，且执行抛错时丢失已发生的嵌套子调用计量 | [packages/models/src/metering.ts](../packages/models/src/metering.ts) + [browser.ts](../packs/ecosystem/src/browser.ts)：严格区分 `explicit-zero` 与 `unknown`，取消/超时/异常均先落盘子日志再有界收尾 |
| **B10** | `read_history` 分页新建默认 `TextDecoder()` 剥离页首 `U+FEFF` BOM，引发空页游标死循环 | [packages/core/src/context.ts](../packages/core/src/context.ts)：使用 `new TextDecoder("utf-8", { ignoreBOM: true })` |
| **B11** | `Tools.restrict()` 只过滤声明列表未过滤 `get()`，模型仍可直接盲调被隐藏的工具 | [packages/core/src/tools.ts](../packages/core/src/tools.ts)：`definitions()` 与 `get()` 共用同一受限暴露集合并执行参数 Schema 校验 |
| **B12** | `hooks.denied()` 无条件包装异常对象，破坏取消信号 `signal.reason` 身份导致误判为故障 | [packages/core/src/hooks.ts](../packages/core/src/hooks.ts)：检测到 `signal.aborted && error === signal.reason` 时原样透传 |
| **B13** | 手动压缩在落盘等待期间收到取消仍返回 `completed` | [packages/core/src/loop.ts](../packages/core/src/loop.ts)：压缩落盘返回后立即复核 `signal.throwIfAborted()` |
| **B14** | `bash` 命令含 NUL 触发同步 `spawn()` 抛错时，提前打开的两个 `0600` 工件句柄未关闭泄漏 | [packages/tools/src/host-environment.ts](../packages/tools/src/host-environment.ts)：句柄生命周期整体纳入外层 `try / finally` 并在单测中核验 `/dev/fd` 数量恒定 |
| **B15** | 现场写入缺少序号校验；新建空日志尚未写配置前被并发 `--continue` 误判为损坏文件阻断目录 | [session-files.ts](../packages/core/src/session-files.ts) + [composition.ts](../apps/cli/src/composition.ts)：区分 `ready / initializing / busy / invalid`，启动失败自动清理未提交配置的新建空日志 |
| **B16** | 管理命令未监听 `stdout` `EPIPE`；启动期异步加载与 `boot()` 无法被 `SIGINT` 中断回滚 | [apps/cli/src/cli.ts](../apps/cli/src/cli.ts) + [packages/kernel/src/index.ts](../packages/kernel/src/index.ts)：全输出流挂接 `EPIPE` 静默退出，信号贯穿异步插件工厂与 `boot(signal)` |
| **B17** | Skill 未校验响应字节绑定；Forge 漏掉运行中补充；演化目录先 `mkdir` 后检查软链 | [packs/evolution/src/store.ts](../packs/evolution/src/store.ts) + [evolution.ts](../packs/evolution/src/evolution.ts)：先检父目录软链再建目录，四类资产统一校验响应 SHA-256，反馈收集完整覆盖跨轮运行中补充 `supplementIds` |
| **B18** | 显式传入的非法 Skill 仅记诊断未中止启动；旧报告漏列崩溃未结束的 v1 开放 run；测试污染用户目录 | [skills.ts](../packages/resources/src/skills.ts) 非法显式 Skill 直接阻断启动；[session-log-reader.ts](../packages/core/src/session-log-reader.ts) & [analyzer.ts](../apps/inspect/src/analyzer.ts) 保留开放 v1 run；[test-kit](../packages/test-kit/src/index.ts) 全量隔离 `HOME` / `SMELTER_HOME` / `GIT_CONFIG` |

---

## 四、v2 首轮验收时的 26 项机制覆盖

| 机制领域 | v2 落点模块 | 状态 |
| :--- | :--- | :--- |
| 事务平权微内核 & 可逆生命周期 | [packages/kernel](../packages/kernel) | 已落地（151 行，0 依赖） |
| 会话日志 v4（Blob 去重 + 插件事件）+ v1–v3 只读兼容 | [packages/core](../packages/core) | 已落地 |
| 三分区 KV Prefix Cache 结构保护 | [packages/core](../packages/core) | 已落地 |
| 七角色路由 + OpenAI/Anthropic 原生 SSE + 本地免鉴权预设 | [packages/models](../packages/models) | 已落地 |
| 按 `rootTaskId` 隔离的并发原子根预算账本 + 四档诚实计量 | [packages/models](../packages/models) | 已落地 |
| 四层纯文件个人/项目记忆 + 准入审计链 + Skills 渐进披露 | [packages/resources](../packages/resources) + [packs/personal](../packs/personal) | 已落地 |
| POSIX 进程组 + 脱组进程回收 + 大输出流式工件 + Unicode 分页 | [packages/tools](../packages/tools) | 已落地 |
| Super Agent：只读并发 + 写屏障执行器 | [packs/super-agent](../packs/super-agent) | 已落地 |
| Super Agent：原生 Subagent（共账 + 级联取消 + 独占环境自动释放） | [packs/super-agent](../packs/super-agent) | 已落地 |
| Super Agent：无锁会话分支 `/fork`、`/handoff`、受控后台任务 | [packs/super-agent](../packs/super-agent) | 已落地 |
| 受控投机预执行（显式声明 + ABA 版本复核 + JSON 一致快照） | [packs/super-agent](../packs/super-agent) | 已落地 |
| 三种执行环境（Host / Git Worktree / 硬化 Docker 实态核验） | [packages/tools](../packages/tools) + [packs/sandbox-security](../packs/sandbox-security) | 已落地 |
| Policy-as-Code 路径/命令守门 + 策略哈希审批断点 | [packs/sandbox-security](../packs/sandbox-security) | 已落地 |
| 通用 CaMeL-inspired 能力污点流引擎（并集/交集/MCP 统一身份/防误重放） | [packs/sandbox-security](../packs/sandbox-security) | 已落地 |
| 通用 HTTP Judge（本地低延迟小模型 + OpenRouter）+ `judge_items` | [packs/judge-router](../packs/judge-router) | 已落地 |
| 缓存安全尾部监控/进度观察 + 首次投影冻结上下文减重与召回 | [packs/judge-router](../packs/judge-router) | 已落地 |
| 冻结语义/规则路由器（含非密钥部署头与自定义适配器版本校验） | [packs/judge-router](../packs/judge-router) | 已落地 |
| 零 SDK 标准 MCP Client（`stdio` + Streamable HTTP + `deferred` 发现） | [packs/ecosystem](../packs/ecosystem) | 已落地 |
| `mu` 浏览子循环（23 文件验哈希 + 根预算接线 + 全阶段可取消） | [packs/ecosystem](../packs/ecosystem) | 已落地 |
| LCM-inspired 内容寻址摘要 DAG + 有界只读上下文检索 `search_context` | [packs/ecosystem](../packs/ecosystem) | 已落地 |
| Personal Agent：HMAC Webhook 通道 + 定时任务预筛轮转 Cron + 跨重启审批 | [packs/personal](../packs/personal) | 已落地 |
| 常驻守护进程 Gateway（一会话一 App + 回环/Token 门禁 + 防 XSS 控制台） | [apps/gateway](../apps/gateway) | 已落地 |
| 泛化演化存储（`versionHash` CAS）+ 可验证程序技能 + Evolution 插件 + 双评估 RSI | [packs/evolution](../packs/evolution) | 已落地 |
| 零框架只读会话检查器（字节级 Prefix Diff + KV 缓存曲线） | [apps/inspect](../apps/inspect) | 已落地 |
| 零依赖 Python 桥（v1–v4 读取 + TS 计量黄金对齐 + 轨迹导出 + 模板） | [bridges/python](../bridges/python) | 已落地 |
| 三组脱敏可复现实证包（含诚实负结果记录） | [benchmarks](../benchmarks) | 已落地 |

---

## 五、Phase 2–5 四轮独立对抗审查与验收汇总

每个阶段实现完成后，均经过独立只读对抗审查并补齐回归测试后才提交：

1. **Phase 2（核心与 CLI）**：修复审查发现的 **21 项边界缺陷**（含断点批准不跳过后续安全 Hook、工具批次中断补齐未确认结果、JSONL 半行持锁截断恢复、拒绝多硬链接绕过写锁、二次压缩保留刚解除保护的旧目标、Anthropic SSE 仅以 `message_delta` 结算最终输出、Subagent 角色路由、启动期异步插件工厂取消等）。
2. **Phase 3（四大能力包）**：修复审查发现的 **8 项 P1 及多项高价值 P2**（含独占 Worktree/Docker 域自动 `dispose()` 与失败重试入口、`deferred` MCP 与 `eager` MCP 等价执行目标级 Hook 与 CaMeL 治理、首次语义路由强制根预算预留、HTTP Judge 服务端 `max_tokens` 对齐、Browser 子日志按原绑定 revision 幂等续写及全启动阶段可取消等）。
3. **Phase 4（Personal Agent 与 Gateway）**：修复审查发现的 **12 项缺陷**（含非回环监听强制要求非空 Bearer Token、通道投递权限与审批特权默认物理隔离、同频定时任务轮转防饥饿、语义预过滤 Judge 先落盘请求、Webhook 业务提交前失败允许原签名重试、HTTP 提前断连取消运行、记忆崩溃死锁安全回收等）。
4. **Phase 5（演化、显微镜与 Python 桥）**：修复审查发现的 **13 项缺陷**（含选择记录持久化 `versionHash` 防同 UUID 篡改、Forge 重开会话恢复首次固定版本、只读宏默认拒绝未授信远程 MCP、Inspect 缓存命中率统一纳入 `cacheWrite` 与已知辅助响应、Prefix Diff 仅比对真实请求消息、Python v4 Blob SHA-256 防伪造校验、ECMAScript 空白对齐、`verl` 默认过滤辅助预算、G0 门禁纳入 `.jsonl` 扫描等）。

Phase 5 结项时的全仓离线验收基线（后续加固与回归测试在此基础上持续追加）：
- `npm run check:boundaries`：**PASS**（AST + 文本与 `.jsonl` 扫描，0 违规）
- `npm test`：**329 / 329 PASS**（0 失败，0 跳过）
- `npm run test:python`：**13 / 13 PASS**（0 失败，0 跳过，含 TS↔Python 逐字段黄金一致断言）
