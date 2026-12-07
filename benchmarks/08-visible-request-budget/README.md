# 模型可见的剩余请求数与双模块修复复测

2026 年 12 月 3 日，Smelter 在 Linux Docker 中使用官方 DeepSeek V4.1 Flash 重跑双模块修复。模型能在真实请求中看到剩余次数，自主执行到第 22 次就完成了两处编辑、构建和一次只读核验。独立验收仍为 **CLI 31/32、预算 9/9**。将实际启动错误回传后，模型用完同一根账本余下的 18 次，补丁没有变化。

## 同题对照

| 运行 | 实际请求 | 交付与独立验收 |
| --- | ---: | --- |
| 上一轮 Docker 基线 | 40 | 只修改预算提示。可编译，CLI 31/32、预算 9/9。最后 28 次是 25 次读或搜索与 3 次摘要。 |
| 本轮自主交付 | 22 | 第 11 次编辑预算提示，第 12 次开始编辑 CLI，第 16 次运行 `npm run build`，第 17 次委派 verifier。模型报告两处已修好。干净 checkout 可以编译，CLI 31/32、预算 9/9。 |
| 回传验收结果后 | 18 | 沿用上述会话、工作区和根预算。16 次只读 shell 查询，1 次写入两个临时扩展示例并打印 Node 版本，1 次自动压缩。没有启动示例 CLI，两次验收的补丁 SHA-256 相同。 |

前两行使用同一用户题面、历史源码、初始文件和判据。第三行在保存自主交付的补丁和验收结果后，将编译及套件计数和实际错误交给模型。续跑使用原来的 `rootTaskId`，在发出第 23 次请求前，持久化账本的余量为 18。模型没有收到隐藏测试源码或历史修复。三行中的基线来自上一轮，本轮总支出为 **22 + 18 = 40 次**。[上一轮题面与设置](../07-docker-harness-parity/protocol.json) · [本轮反馈原文及两次验收](result.json)

CLI 的实际错误是 `插件 subagent-consumer 缺少依赖：Subagent`。候选补丁把各组的安装循环提取成函数，仍将依赖 `ModelToken` 的提供方放在 `afterModel`，将只依赖 `SubagentToken` 的消费者放在 `beforeModel`。因此消费者仍先启动。只读 verifier 认可了组内安装顺序，未发现故障发生在组与组之间。历史测试实际启动这两个扩展，能观察到该差别。[模型生成的原始补丁](candidate.patch) · [逐请求工具动作](requests.jsonl)

## 余额与使用记录

有次数上限时，主模型和子代理的动态尾部会注明“模型请求最多还剩 N 次（含本次）”，并提醒已有充分证据时执行下一步，为验证和交付留出请求。N 取循环余量和所属根任务账本余量的最小值。子任务、摘要和在途预留都影响根余额。一次自动压缩完成后，下一次组装尾部会重新读账。

逐份核对上游实际收到的消息，**34 次主模型和 4 次子代理请求均显示正确余额**。第 1 次主任务看到 40，两个子任务各从自身上限 8 开始，第 23 次主任务看到 18，第 40 次看到 1。另有 2 次摘要调用，序号为 20、34。40 笔预留全部结算。33 对同会话且未跨压缩的相邻模型请求中，前一请求的已提交消息前缀和工具声明均完整保留。运行时代码通过断网 Docker 的 Node 414/414 和 Python 21/21。[根账本与汇总](result.json) · [逐请求余额](requests.jsonl)

官方端点共回报输入 265,281、缓存读取 214,272、输出 7,389 token，加权缓存命中率 80.77%。按调用所在非峰时段的公开价格折算约 0.01273 美元，端点未返回实际扣款。[DeepSeek 官方计价](https://api-docs.deepseek.com/quick_start/pricing/)

## Pi 1.0.2 的压缩失败

上一轮 Pi 的两个自主任务分别出现一次自动恢复失败。修复题第 6 次出站时输出上限只有 **1**，对账题第 9 次为 **17**。两次主请求均以 `length` 结束。随后用于总结本轮前半段的两次请求，上限均为 **1,075**，DeepSeek 恰好各输出 1,075 个 token 后返回 `length`。Pi 将截断的摘要判为不完整，保留历史并停止恢复。工单交接的手动压缩则返回 `Nothing to compact (session too small)`，这一步没有请求 DeepSeek。上一轮另列的 17 次连续摘要截断出现在 DSH 校正轮。[上一轮逐请求数据](../07-docker-harness-parity/requests.jsonl) · [宿主原生错误与分组](../07-docker-harness-parity/runs.jsonl)

测试将 Pi 的模型窗口主动缩至 12,288，输出限制为 1,536，并将 `reserveTokens` 设为 2,150、`keepRecentTokens` 设为 1,800。Pi 1.0.2 计算普通请求可用输出时另扣 4,096 个安全 token，最低可缩到 1。拆分当前轮的前缀摘要最多使用 `reserveTokens` 的一半，本配置下正好是 1,075。两次自动失败可直接追溯到这组窄窗参数和 Pi 的截断处理。官方 Flash 标称窗口为 1M，本次没有用宽窗口另跑 Pi，也没有测出其日常配置的失败率。[Pi 输出余量实现](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/ai/src/api/simple-options.ts) · [Pi 压缩实现](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/core/compaction/compaction.ts) · [DeepSeek 模型规格](https://api-docs.deepseek.com/quick_start/pricing/)
