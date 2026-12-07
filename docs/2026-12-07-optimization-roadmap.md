# 2026-12-07 优化升级方案与里程碑路线图

本文档基于 2026-12-02 至 2026-12-07 的 16 组真实模型与下游项目实测（[实验索引](../benchmarks/README.md)）、[配置与验收失误复盘](2026-12-03-harness-evaluation-postmortem.md) 以及现役代码（`main@1abdc33`）核对结论，确定 `nano-agent-smelter` 下一阶段的优化升级方向与执行里程碑。

所有改动严格遵循 [AGENTS.md](../AGENTS.md) 架构铁律：**`packages/kernel` 保持 175 行零依赖不加业务概念、`packages/core` 保持最小且领域无关、能力留在 `packs/*` 与 `apps/*`、零 API 离线门禁全绿、开源纯净红线 0 违规。**

---

## 一、现役基线（2026-12-07）

- **底座已验证**：微内核 175 行零依赖（`boot` + `whenReady`）、四层 AST 边界检查 0 违规、430 项 Node 与 21 项 Python 零 API 测试全绿、v4 哈希内容寻址日志与三提交边界稳定运行。
- **真实代码交付已验证**：在 [第 16 组下游原生默认对照](../benchmarks/16-downstream-native-defaults/README.md) 中，Smelter 默认 CLI 与自动 verifier 在 Sphinx #13484 与 Robot Framework #5768 上 4/4 通过独立行为验收并交付先失败后通过的回归测试。
- **实测暴露的主要断层**：
  1. 非 DeepSeek 现代思考模型仍落回 `32,768 / 4,096` 硬编码默认值，且 `compact` 与 `lead` 共享思考档位；
  2. `output_limit` 截断在剩余预算充足时直接终止循环；
  3. HTTP MCP 服务端重启丢会话（404）后需白费一轮模型调用才能重连；
  4. `smelter-inspect` 尚不能区分“有意变动的尾部观察”与“真实前缀断裂”，也未把前缀复用率与实测 `cacheRead` 关联诊断；
  5. `verificationPlugin` 缺乏原生 CLI 入口，`spawn_subagent` 统一标为串行阻塞只读并发探索；
  6. `task-monitor` 精确重复规则在真实探索空转中 0 触发；
  7. 主动式 Personal / Super Agent 缺持久化声明式例程工具与外部事件分诊闭环；
  8. `openrouter-decisions`（Jev）无法绑定根 `BudgetLedger`；
  9. 有界 RSI 尚无失败证据回传、数值不回退门禁与“改进器策略本身版本化演进”的 Meta-RSI 配对验证。

---

## 二、分阶段升级项

### M1 · P0 运行时硬伤清零

| 编号 | 升级项 | 实测依据与代码落点 | 最小实现设计 | 验收标准 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **P0-1** | 数据驱动模型能力目录 + `compact` 关思考 | [第 15 组实测](../benchmarks/15-downstream-maintenance/README.md)；[catalog.ts](../packages/models/src/catalog.ts)；[config.ts](../apps/cli/src/config.ts#L273-L292) | 在 `packages/models` 提供轻量 `resolveModelDefaults` 目录（覆盖 DeepSeek / OpenAI / Anthropic / Qwen / Volcengine / OpenRouter / 本地预设，并支持 `SMELTER_MODEL_CATALOG` 覆盖）；CLI `group.compact` 默认 `thinking: "off"`，防止思考 token 吃空压缩输出额度 | 多 provider 默认窗口、分思考档位输出上限、预算预留一致性及 `compact` 关思考零 API 单测通过 | 已完成 |
| **P0-2** | `output_limit` 有预算受控续跑 | [第 15 组实测](../benchmarks/15-downstream-maintenance/README.md) 余 12–24 次请求却截断终止；[loop.ts](../packages/core/src/loop.ts#L337-L362) | 守住三提交边界（如实落盘截断的 `assistant` 消息，绝不伪造或执行半截 `toolCall`），在 `stopReason === "length"` 且剩余预算 > 0 时，支持有界续跑（默认最多连续 2 次，可配置 `maxOutputLimitContinuations`），经尾部观察提示模型拆小单次输出 | Mock 覆盖纯文本截断、半截 toolCall 截断、超上限止损 `limited(output_limit)`、无预算直接止损，v4 日志回放一致 | 已完成 |
| **P0-3** | HTTP MCP 404 透明重握手 | [第 14 组实测](../benchmarks/14-live-capability-packs/README.md)；[mcp-client.ts](../packs/ecosystem/src/mcp-client.ts#L358-L515) | 当持有 `mcp-session-id` 的 HTTP 请求收到 404（按 Streamable HTTP 语义服务端未执行旧会话请求）时，自动重建传输执行 1 次 `initialize` 重握手、重新拉取校验工具目录并重发原请求；严格限单次重试防死循环 | 离线 HTTP MCP 单测模拟服务端重启丢 session，单次调用透明成功；连续二次 404 与非 404 报错如实抛出 | 已完成 |
| **P0-4** | Prefix Cache 断层关联诊断 + 尾部观察降噪 | [第 13 组实测](../benchmarks/13-native-repo-tasks/README.md) 79.61% 命中率；[analyzer.ts](../apps/inspect/src/analyzer.ts#L147-L192)；[context.ts](../packages/core/src/context.ts#L61-L128) | 在 `apps/inspect` 区分“不含尾部观察的已提交前缀复用率 (`committedPrefixReuseRatio`)”与“整包字节复用”，并与对应 `cacheCurve` 点的实测 `cacheRead` 关联标出异常失配；在 `context.ts` 支持可配置 `requestBudgetNotice` 注入策略并在 `openai-compat.ts` 仅于当前用户轮次工具循环回传 DeepSeek `reasoning_content` | Inspect 单测验证纯尾部变化不再误报前缀断裂、真实前缀改写精确定位；直接分析 bench 01 样例输出诊断 | 已完成 |

### M2 · P1 编码实战预设与主动式 Agent 闭环

| 编号 | 升级项 | 实测依据与代码落点 | 最小实现设计 | 验收标准 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **P1-5** | CLI 原生验证装配、任务预设与只读并发探索 | [第 14/16 组实测](../benchmarks/16-downstream-native-defaults/README.md)；[subagent.ts](../packs/super-agent/src/subagent.ts#L334-L366)；[composition.ts](../apps/cli/src/composition.ts#L140-L185) | CLI 新增 `--verify-cmd` / `--verify-inputs`（一键装配 `verificationPlugin`）与轻量 `--preset <coding\|review>`（内置边界泛化与行为回归测试收尾清单）；`packs/super-agent` 新增 `explore_subagent`（`readOnly: true, concurrencySafe: true`），支持单轮多调用真实并发探索 | CLI `--verify-cmd` 端到端离线测试；单次多 toolCall 批次真实并发 2 个只读子任务零 API 测试 | 已完成 |
| **P1-6** | 证据驱动的停滞检测升级 | [第 08 组实测](../benchmarks/08-visible-request-budget/README.md) 旧规则 0/30 触发；[monitors.ts](../packs/judge-router/src/monitors.ts#L60-L150) | 在 `monitors.ts` 导出纯检测函数 `detectStallSignal` 与零模型成本规则：检测连续只读探索空转（`read-only-spin`）与同路径错误签名振荡（`error-oscillation`）；新增 `judgeOnSuspectOnly` 仅在可疑窗口触发 1 次 `Judge` 复核 | 离线回归覆盖 bench 06/08 变参空转、同路径报错振荡、正常验证零误报及规则门控 Judge | 已完成 |
| **P1-7** | 主动式 Personal / Super Agent 端到端闭环 | [第 14/17 组实测](../benchmarks/17-proactive-routines-triage/README.md)；[routines.ts](../packs/personal/src/routines.ts)；[triage.ts](../packs/personal/src/triage.ts) | 在 `packs/personal` 新增持久化例程存储 `createRoutineStore` + 受控工具插件 `routineToolsPlugin`（`list_routines` / `upsert_routine` / `toggle_routine`，带会话隔离与审批门禁、重启恢复至 `createScheduler`）；新增轻量事件分诊路由器 `createEventTriageRouter`（按 `threadKey` 串行化、规则/Judge 裁决 `ignore \| continue \| new`、重启幂等去重与原线程回帖） | 零 API 单测 + [第 17 组 25 次真实调用实测](../benchmarks/17-proactive-routines-triage/README.md)全绿（审批/越权拒绝/重启恢复/Judge 预过滤/并发串行 793 ms 无重叠/8/8 分诊与重启续接） | 已完成 |

### M3 · P1/P2 Jev 预算计量、Meta-RSI 验证与训练桥接

| 编号 | 升级项 | 实测依据与代码落点 | 最小实现设计 | 验收标准 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **P1-8** | Jev (`openrouter-decisions`) 接入根 `BudgetLedger` | [第 02/18 组实测](../benchmarks/18-jev-vs-deepseek-judge/README.md)；[http-judge.ts](../packs/judge-router/src/http-judge.ts#L65-L156) | 为枚举决策型 `openrouter-decisions` 增加显式保守预留上限 `budgetReserveOutputTokens`（与 `maxResponseBytes` 双界限），按响应 `usage`/`cost` 诚实结算，超额或缺失用量自动冻结根账本 | 离线单测 + [第 18 组 41 次真实调用实测](../benchmarks/18-jev-vs-deepseek-judge/README.md)通过（20/20 同精度，Jev 费用 −67.75%、P95 延迟 −39.7%、`api-reported` 结算与紧预算拦截验证） | 已完成 |
| **P2-9** | 可证伪的 Meta-RSI（改进器策略本身纳入版本化演进） | [第 03/14/19 组实测](../benchmarks/19-meta-rsi-paired/README.md)；[rsi.ts](../packs/evolution/src/rsi.ts#L184-L496) | 扩展 `runRsi` 支持有界失败诊断证据回传（`history` / `lastRejected`）与定量不回退/严格提升门禁（`baselineScores` / `requireStrictImprovement`）；新增 `runMetaRsi` 支持 `self-modifying` 与 `fixed-improver` 配对对照，并经 `meta-rsi-policy-read` 白盒落盘每代改进器策略全文与 SHA-256 | 离线单测 + [第 19 组 48 次真实调用配对实测](../benchmarks/19-meta-rsi-paired/README.md)完成（`fixed-improver` 盲测 11/20 → 14/20；`self-modifying` 门禁拦截污染 `P1` 保持 11/20，策略 SHA-256 与零泄漏全项核验） | 已完成 |
| **P2-10** | Python 请求级 RL 导出与 CI 分发防漂移 | [README.zh-CN.md](../README.zh-CN.md)；[session_log.py](../bridges/python/session_log.py#L822-L905)；[smoke-pack.mjs](../scripts/smoke-pack.mjs)；[ci.yml](../.github/workflows/ci.yml) | 不破坏 v4 兼容，在 Python 桥新增 `export_request_trajectories` / `--request-trajectories`（保留每步 `tools`、`tail_observations`、匹配响应与可选 `rollout` 透传）；新增零外网 `npm run check:pack` 打包 14 个公开包并在独立目录解包导入 + 校验 3 个二进制入口，已接入 CI | Python 22/22 测试通过；CI 新增 `npm run check:pack` 自动化防漂移门禁 | 已完成 |

---

## 三、现阶段明确“不做”的边界

1. **不动微内核边界**：`packages/kernel` 不新增领域概念、不引入外部依赖；预设、例程持久化、事件分诊与 Meta-RSI 全部留在 `packs/*` 和 `apps/*`。
2. **不做分布式多实例 Gateway / 重型控制台**：在单机 CLI、个人 Gateway 主动式闭环与任务交付率吃透前，不引入无消费方的分布式锁或后端基础设施。
3. **不做无门禁的全自动改代码 RSI**：可执行资产坚持显式 `trust`、Docker 隔离与独立留出集不回退门禁。
4. **不放松评测口径**：常规宿主对照始终沿用各宿主原生默认配置、同题同模型同预算独立验收，失败样本原样留档。
