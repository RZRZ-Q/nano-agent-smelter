# Meta-RSI 配对实测：`self-modifying` vs `fixed-improver`

2026 年 12 月 7 日，针对 P2-9 新增的 `runMetaRsi`、有界失败反馈回传（`history` / `lastRejected`）、定量不回退与严格提升门禁（`baselineScores` + `requireStrictImprovement: true`）以及 `meta-rsi-policy-read` 策略原文白盒落盘，在多协议 API 账单对账任务上进行了首次 `fixed-improver` vs `self-modifying` 配对真实模型对照。全部 48 次真实 `deepseek-flash` 上游调用均返回 HTTP 200，四套根 `BudgetLedger` 逐笔对账精确吻合，无任何留出集或盲测集泄漏。[预先冻结的协议与三划分数据](protocol.json) · [独立评分结果](results.json) · [完整演化与策略证据](evidence.json) · [48 次逐请求记录](requests.jsonl)

## 汇总成绩（一次首跑原样留档，不挑跑重跑）

执行模型（worker）使用 `deepseek-flash`（`thinking: "off"`）以暴露提示词清晰度差异；提案器与元改进器（proposer / meta-improver）使用默认思考档位的 `deepseek-flash`。两组共享完全相同的 `baselineTarget`、`initialImproverPolicy`（360 字节，SHA-256 `a3fb0f4169b6...`）、`maxGenerations = 2` 及冻结的三划分数据（开发集 `main` 3 题 15 字段、内部留出门禁 `holdout` 3 题 15 字段、外部盲测 `external_blind` 4 题 20 字段）。

| 组别 | 代次与门禁结果 | 开发集 `main`（/15） | 留出门禁 `holdout`（/15） | 外部盲测 `external_blind`（/20） | 阶段调用数 / 费用（USD） |
| --- | --- | ---: | ---: | ---: | ---: |
| **共享基线 `baseline`** | — | 11/15（0/3 全对） | 8/15（1/3 全对） | 11/20（0/4 全对） | 6 / \$0.000699 |
| **`fixed-improver`** | G1 拒收（8/15 回退）→ **G2 接纳** | G1: 8/15 → **G2: 12/15** | G1: 10/15 → **G2: 9/15** | **14/20（+3 字段，0/4 全对）** | 14 / \$0.019820 |
| **`self-modifying`** | G1 拒收（7/15 回退）→ G2 拒收（7/15 回退） | G1: 7/15 → G2: 7/15 | G1: 13/15 → G2: 11/15 | 11/20（保持基线，0 回退） | 16 / \$0.028328 |
| 外部盲测配对评估 | 轮换顺序执行（3 组 × 4 题） | — | — | 见上表 | 12 / \$0.001539 |

## 核心观察（反炒作实证）

1. **反馈回传 + 门禁纠偏在 `fixed-improver` 上真实生效**：第 1 代提案器仅看到基线字段差异，错误地写入“不按 `request_id` 去重”，导致 `main` 从 11/15 跌至 8/15 并被门禁拦截；第 2 代通过 `history` / `lastRejected` 收到第 1 代失败差异（`billable_requests expected=2, actual=3`）后立即推导出按 `request_id` 去重规则，在 `main`（12/15）和 `holdout`（9/15）上均严格超过基线获准晋升，并将外部盲测从 **11/20 提升至 14/20（+15.0 个百分点）**。
2. **门禁成功拦截了“被第 1 代错误假设污染的元策略 `P1`”**：`self-modifying` 在第 1 代生成了候选元策略 `P1`（SHA-256 `e172bdf73863...`），白盒审计其正文可见 `P1` 已把第 1 代的错误推断（“不按请求标识去重”）直接写进了改进器策略规范中。尽管该代在 `holdout` 上高达 13/15（2/3 全对），但因 `main` 回退至 7/15 被门禁拒收，`runMetaRsi` 未晋升 `P1`，第 2 代继续读取原始 `P0`（经 `meta-rsi-policy-read` 与 `rsi-request` 实际 system 消息 SHA-256 双重核验均为 `a3fb0f4169b6...`）。第 2 代仍停留在 7/15 被拒收，最终保住基线（外部盲测 11/20，未出现回退），但多花了 2 次元提案请求（\$0.028328 vs \$0.019820）。
3. **本轮未出现“自修改改进器自动胜出”**：在仅回传字段差异（不暴露原始开发样本）且仅跑 2 代的条件下，`fixed-improver` 以低 30% 的费用取得了更高的外部盲测成绩（14/20 vs 11/20）；且即便是胜出的 `fixed-improver` G2，在修复去重时仍把 `openai-chat` 的 `prompt_tokens` 误改为了“扣除缓存部分”（导致盲测 4 题均在 `input_tokens` 上出错）。这说明 **Meta-RSI 绝不能省略不回退门禁与独立外部盲测——没有门禁，自修改改进器反而可能把局部错误固化进下一代元策略中**。
4. **白盒可复核性**：全部 4 条 `meta-rsi-policy-read` episode 的策略全文、UTF-8 字节数与 SHA-256 均与 `.smelter/memory/episodes/events.jsonl` 中实际发给模型的 `rsi-request` system 消息逐字节一致；全部演化产物均通过零泄漏检查（不含任何 `holdout` 或 `external_blind` 标识）。

## 离线独立复核

下列命令不依赖 API 密钥或外网，独立重算三划分标准答案 SHA-256、每代门禁判定、策略继承 SHA-256、零泄漏审计、外部盲测得分及四套根账本对账：

```sh
python3 benchmarks/19-meta-rsi-paired/verify.py
```
