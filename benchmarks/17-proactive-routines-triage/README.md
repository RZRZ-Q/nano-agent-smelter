# 主动式 Agent 实测：持久化例程、审批挂起与事件分诊闭环

2026 年 12 月 7 日，对 P1-7 新增的 `createRoutineStore` / `routineToolsPlugin` 与 `createEventTriageRouter` 进行了端到端真实模型与本地服务实测。两组场景均使用官方 `deepseek-flash`（采用 M1 模型目录默认值 `1,000,000` 上下文窗口、`65,536` 输出上限）并通过统一根 `BudgetLedger` 诚实计量；全部 25 次上游调用均返回 HTTP 200，离线独立复核全部通过。[预先冻结的协议](protocol.json) · [独立评分结果](results.json) · [完整运行证据](evidence.json) · [25 次逐请求记录](requests.jsonl)

| 场景 | 上游请求（主模型 / Judge） | 冻结费率核算（USD） | 独立验收 |
| --- | ---: | ---: | --- |
| 持久化例程、审批门禁与重启后语义预过滤调度 | 11（9 / 2） | \$0.003839 | **通过**：`upsert_routine` 审批前落盘为空；批准后以 `0600` 原子写入；跨会话 `sessionId` 越权调用被拒绝；`toggle_routine` 暂停/恢复正常；进程重启后从 `routines.json` 恢复到 `createScheduler`，静默巡检由真实 Judge 跳过（0 次主模型调用），故障巡检触发主模型并准确汇报 `INC-2026-8841`、`payment-gateway` 与 `38.4%`。 |
| 外部事件分诊、同线程并发串行与重启幂等续接 | 14（8 / 6） | \$0.001840 | **通过**：8/8 事件裁决与冻结标准一致；`ci-bot` 规则忽略（0 次 API 调用）；`thread-chat-2` 闲聊由真实 Judge 忽略（0 次主模型调用）；`thread-ops-3` 上并发投递的 `evt-05`/`evt-06` 严格串行无重叠（间隔 793 ms）并复用同一持久化会话；路由实例重启后重放 `evt-02` 经磁盘去重忽略（0 次 API 调用、0 重复回帖），重启后 `evt-08` 续接原会话并向本地 HTTP 回帖端准确交付 `INC-2026-9902` 与 `helm rollback checkout 41`。 |

## 验收与观察要点

1. **审批门禁与权限边界**：第一轮中模型依次调用 `list_routines`（只读放行）与 `upsert_routine`（写入触发 `suspend`）；挂起期间 `routines.json` 为空，未产生任何半写入；批准后落盘权限为 `0600`；第二轮显式尝试写入 `sessionId="other-session"` 时被 `routineToolsPlugin` 以“不允许跨会话”拒绝。
2. **跨重启恢复与成本节省**：关闭首个 Smelter 实例并以新实例重开同一 Session Log v4 及 `routines.json` 后，第 1 次调度心跳投喂健康指标 `ops-feed-quiet.txt`，真实 Judge 判定 `skip`（产生 `job-skipped` 事件，主模型调用 0 次）；第 2 次心跳投喂 `ops-feed-alert.txt`，Judge 判定 `run`，主模型通过 `read` 读取告警文件并准确输出全部三个目标字段。
3. **同线程并发串行与重启续接**：`evt-05` 与 `evt-06` 通过 `Promise.all` 并发进入 `thread-ops-3`，路由器按 `threadKey` 串行化后，`evt-06` 在 `evt-05` 结束后 793 ms 启动并直接复用已落盘会话（仅用 1 次主模型调用即答出 `16gb`）；重启后的 `evt-08` 续接 `thread-ops-1` 原会话，同样仅用 1 次主模型调用即准确回忆出 `INC-2026-9902` 与 `helm rollback checkout 41`。本地回环 HTTP 回帖端共收到 5 条回执（`evt-02`、`evt-03`、`evt-05`、`evt-06`、`evt-08`），与有效派发严格一一对应。
4. **实测附带观察**：在例程心跳的告警回复末尾，模型主动对 `[尾部观察]` 中的“模型请求最多还剩 38 次”给出了审慎说明（未将其当作外部权威事实）。这印证了 P0-4 新增 `requestBudgetNotice: "low"` 选项的实用价值——在预算充裕的例程任务中可避免模型在回复中讨论内部配额提示。

## 离线独立复核

下列命令不依赖 API 密钥或外网，直接根据冻结协议、运行证据和 25 条请求记录重算全部账本费用与断言：

```sh
python3 benchmarks/17-proactive-routines-triage/verify.py
```
