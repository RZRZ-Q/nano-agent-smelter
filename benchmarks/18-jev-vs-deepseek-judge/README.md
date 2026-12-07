# 现役 Jev（OpenRouter Decisions）接入根预算账本 vs DeepSeek Judge 配对对照

2026 年 12 月 7 日，针对 P1-8 新增的 `openrouter-decisions` 根账本预留（`budgetReserveOutputTokens: 128`），在 20 道冻结盲判样本上对现役 **Jev**（`~typesafe/jev-latest`，上游实际解析为 `typesafe/jev-1.14-20261014`）与 **DeepSeek**（`deepseek-flash`，`local-http` 适配、`reasoning_effort: "none"`）进行了交替顺序配对对照，并实测了紧预算下的请求前阻断护栏。全部 41 次真实上游调用均返回 HTTP 200，账本结算与逐请求日志逐笔吻合。[预先冻结的协议与标准答案](protocol.json) · [独立评分结果](results.json) · [完整配对证据](evidence.json) · [41 次逐请求记录](requests.jsonl)

| 对照组（实际解析模型） | 20 题盲判准确率 | 工具审计（8 题） | 事件分诊（6 题） | 路由与停滞（6 题） | 20 题总费用（USD） | 费用口径 | 平均 / 中位 / P95 延迟 |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| **Jev**（`typesafe/jev-1.14-20261014`） | **20/20（100.0%）** | 8/8 | 6/6 | 6/6 | **\$0.000357** | `api-reported`（OpenRouter 实报） | **486.5 / 482.6 / 619.9 ms** |
| **DeepSeek**（`deepseek-flash`, `reasoning_effort="none"`） | **20/20（100.0%）** | 8/8 | 6/6 | 6/6 | \$0.001108 | 冻结峰价目录估算 | 635.1 / 602.3 / 1027.2 ms |

## 核心发现

1. **费用与延迟**：在三类窄决策任务均达到 20/20（100%）同等准确率的前提下，现役 Jev 的 20 题总费用比 DeepSeek 低 **67.75%**（\$0.00035742 vs \$0.00110820）。尽管 Decisions 的 System One 题面模板导致 Jev 的输入 token 更高（8,510 vs 3,274），但上游实报输入单价为 \$0.042 / 1M 且输出费用为 \$0，净费用仍显著更低；同时平均延迟低 **23.4%**，P95 长尾延迟低 **39.7%**（619.9 ms vs 1027.2 ms）。
2. **P1-8 根账本诚实计量与 Session Log v4 落盘**：启用 `budgetReserveOutputTokens: 128` 与 `bindBudgetLedger: true` 后，Jev 全部 20 次调用均完成发送前预留、按上游 `usage.cost` 以 `cost: "api-reported"` 诚实结算，并在 Session Log v4 中完整落盘 20 条 `request` 与 20 条 `aux-response`；账本 `settledUsd` 与 20 条上游回执累计 `api_usd` 精确相等，`unsettledTerminal: 0`、`overrun: false`。
3. **紧预算护栏实测**：在独立的 `maxRequests: 1` 根账本上，第 1 次真实 Jev 调用成功并以 `api-reported` 结算；第 2 次调用在发起 HTTP 请求前即被 `TaskBudgetLimitError`（`task_budget_requests`）拦截，实际发出 HTTP 请求数为 **0**。

## 样本来源与防偏置设计

- **工具审计（8 题）**：直接复用 [第 14 组](../14-live-capability-packs/README.md) 冻结的 8 条真实工具调用样本（源自 [usage-samples.jsonl](../06-long-harness-tasks/usage-samples.jsonl)，保留原始 SHA-256 校验）。
- **外部事件分诊（6 题）**：覆盖无既有会话（`new` / `ignore`）与已有活跃会话（`continue` / `new` / `ignore`）两类分诊判定。
- **语义路由与停滞介入（6 题）**：覆盖 `coding` / `audit` / `research` 模式路由及正常进展 vs 只读空转 / 报错振荡的 `continue` / `intervene` 判定。
- **交替顺序**：偶数序号先跑 Jev 再跑 DeepSeek，奇数序号先跑 DeepSeek 再跑 Jev，消除顺序与时段抖动偏置。

## 离线独立复核

下列命令不依赖 API 密钥或外网，直接校验样本与标准答案 SHA-256、重算全部准确率、延迟分位、费用对比及账本对账：

```sh
python3 benchmarks/18-jev-vs-deepseek-judge/verify.py
```
