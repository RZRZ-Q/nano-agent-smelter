# 实验索引

## 宿主能否交付可用的修改

| 要核对的问题 | 实测和验收 |
| --- | --- |
| 持久化例程、审批挂起与事件分诊闭环能否在真实模型和重启后端到端跑通？ | 官方 `deepseek-flash` 共 25 次请求。例程写操作审批前零落盘、批准后 `0600` 写入、越权跨会话被拒；重启后静默心跳由 Judge 跳过（0 主模型调用），告警心跳准确汇报故障字段。8 条外部事件 8/8 裁决一致，并发同线程间隔 793 ms 无重叠，重启重放 0 调用去重并续接原会话。[主动式例程与事件分诊实测](17-proactive-routines-triage/README.md) |
| 修正 Git 基线、补齐工单原例并对齐 DeepSeek 默认值后，八组能交付多少？ | 同一模型、每组 40 次。Sphinx 4/4、Robot Framework 3/4 通过独立行为验收，5/8 同时交付有效的上游回归测试。Smelter 四组均通过，141 次调用的预算预留与出站上限逐次一致。[真实 Git 基线的八组重跑](16-downstream-native-defaults/README.md) |
| 宿主能否交付成熟开源项目的真实工单？ | Sphinx 通过 0/4。修正导出漏掉源码模板造成的误判后，Robot Framework 的 Pi 和 Smelter 加 verifier 两组通过浏览器验收，Pi 还交付了通过的回归测试。四次 Smelter 运行均触及默认单次输出上限。[轨迹复盘、原始导出和恢复补丁](15-downstream-maintenance/README.md) |
| Pi、DSH 按首次安装的配置能否修好历史双模块故障？ | 同一 DeepSeek V4.1 Flash，每家最多 40 次请求。DSH 用 25 次，Pi 用 35 次，各自一次交付。两份补丁在干净、断网的 Docker 中均通过真实启动和全部 41 项回归。[原生配置、题面与逐请求记录](11-native-defaults/README.md) |
| 自行调整窗口、输出和推理对 Smelter 有多大影响？ | 同一道题、相同内置工具和 40 次预算，默认值用 26 次完成并通过全部 41 项。三项旧限制叠加后用满 40 次，补丁编译失败。[五组配置对照](12-configuration-attribution/README.md) · [配置与验收失误复盘](../docs/2026-12-03-harness-evaluation-postmortem.md) |
| 默认 Smelter 能否完成跨仓库修复和数据对账？ | Click 用 18/40 次请求，在最终源码重跑测试，公开 3/3、隐藏 14/14，补丁有两处版本标注错误。对账用 8/40 次，25 条历史请求逐字段吻合，七份输入完整。[两题的补丁、交付物与独立验收](13-native-repo-tasks/README.md) |
| 六个可选能力包在真实任务和服务上表现如何？ | Docker 中验证了并发委派、真实测试进程取消、消息审批与回执补发、HTTP MCP 重连、浏览器多步导航和 Judge 盲判。Evolution 的候选在独立留出账单上由基线的 3/3 降到 2/3。[六包筛查与独立评分](14-live-capability-packs/README.md) |
| Smelter 的 verifier 验到的是哪一版？ | 两题的最终回执都匹配交付源码。在 12,288 主窗口下，历史修复题的 CLI 为 31/32、预算为 9/9。Click 通过预先冻结的 12/12，事后追加的字符串枚举用例为 0/2。[最终版本与跨仓验收](10-final-version-verification/README.md) |
| 真实端点上的工具、续接与插件表现如何？ | 五项仓库修改中有三份首轮补丁通过独立验收。三种宿主都完成了 CI 配置修改、跨进程续接和外部工具加载。[仓库任务](04-deepseek-flash-repo-tasks/README.md) · [三宿主功能对照](05-harness-parity/README.md) |

## 长任务与压缩的诊断记录

| 实验条件 | 可复核的结果 |
| --- | --- |
| [真实长任务](06-long-harness-tasks/README.md) | 28 次请求的对账和 15 次请求的工单交接通过独立验收，覆盖压缩、缓存计量和插件调用。 |
| [Docker 窄窗口对照](07-docker-harness-parity/README.md) | 窗口设为 12,288，输出上限为 1,536，关闭推理。DSH 追加轮的 18 次摘要中，17 次在输出上限截断。 |
| [模型可见的剩余请求数](08-visible-request-budget/README.md) | 核对余额如何进入主模型和子任务，以及 Smelter 在收到启动报错后如何用掉剩余请求。 |
| [可执行的 CLI 启动核验](09-executable-verifier/README.md) | Smelter 的主模型收到了真实退出码。Pi 恢复 1M 窗口，保留人为输出上限，同会话续跑后通过 41 项。 |

Smelter 在第 10 组使用了受限窗口、指定推理设置和委派指令。第 11 组采用原生设置，覆盖 Pi 和 DSH。

## 缓存、判断成本与策略继承

| 实验 | 主要观察 |
| --- | --- |
| [现役 Jev vs DeepSeek 窄决策与根账本](18-jev-vs-deepseek-judge/README.md) | 20 题交替盲判双方均 20/20（100%）。Jev（`typesafe/jev-1.14-20261014`）费用低 67.75%、P95 延迟低 39.7%，20/20 `api-reported` 结算与紧预算请求前阻断均通过。 |
| [Meta-RSI 配对实测](19-meta-rsi-paired/README.md) | 48 次真实调用，三划分零泄漏。`fixed-improver` 经 G1 拒收反馈后 G2 晋升，外部盲测 11/20 → 14/20；`self-modifying` 门禁拦截被误判污染的 `P1`，两代均未晋升并保住基线 11/20。 |
| [前缀缓存与交付](01-prefix-cache-delivery/README.md) | 两组各 80 次请求，缓存命中率从 29.63% 升至 97.64%，两组交付评分均为 `Q=0`。 |
| [Jev 成本与交付](02-jev-cost-vs-delivery/README.md) | 不同配对对照中，端到端成本下降约 16% 至 53%。其中一组 Jev 交付 5/6，Luna 交付 6/6。 |
| [受限演化与评测误判](03-bounded-evolution-anti-hype/README.md) | N3 的下一轮完整读入 2,483 字节策略。评测正则误拒合规表述，影响了后续反馈。 |
