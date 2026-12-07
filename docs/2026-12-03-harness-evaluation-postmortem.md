# 2026-12-03 宿主评测中的开发失误

在双模块修复对照中，用户要求使用同一个 DeepSeek、相同题面和每家 40 次请求的预算。Codex 自行缩小窗口、限制单次输出、关闭推理，还指定了工具和委派方式。随后，Codex 用这些运行评价宿主的日常表现，并在取得默认配置基线前据此推进了优化。这个判断失准。按各自默认配置，DSH 用 25 次、Smelter 用 26 次、Pi 用 35 次完成同一题，三份补丁均通过真实 CLI 启动和 41 项独立回归。每家各测一次。[Pi 与 DSH 原生配置](../benchmarks/11-native-defaults/README.md) · [Smelter 单项对照](../benchmarks/12-configuration-attribution/README.md)

## 已确认的 9 项设置失误

| 环节 | 当时的失误和直接后果 | 下次如何验证 |
| --- | --- | --- |
| Pi 的窗口和输出（2 项） | 窄窗口和压缩预留让两道题的前缀摘要均在 1,075 token 截断。恢复 1M 窗口时又遗漏了普通输出上限，第 20 次回复仍在 1,536 token 截断。 | 从对应发布版的干净配置开始。核对实际出站的普通请求和摘要请求各自允许多少输出。 |
| DSH 的压缩（2 项） | 12,288 的窗口装不下默认 65,536 的压缩预留。追加轮调低预留后又限制摘要输出，18 次摘要有 17 次在 1,536 token 截断。 | 要主动制造压缩压力时，先算清扣除输出和压缩预留后还剩多少上下文。把这轮列为压力实验。 |
| Smelter 的工具和 verifier（2 项） | MCP 的发现模式与白名单不匹配，上游收到零个工具。另一次 verifier 只得到 `read`，读完源码便认可了修复，实际启动仍然失败。 | 核对主模型和 verifier 各自收到的工具清单。启动问题要在最终交付的源码上执行原命令，记录源码哈希、退出码和输出。 |
| Pi、DSH 的委派（各 1 项） | 两家首轮都缺少题面点名的 `subagent`。DSH 当时仍有 `subagent_fork`。两轮分别消耗 8 次和 40 次请求，装配无效。 | 用首个出站请求检查题面所需的工具名。缺少时先修正实验装配，再开始有效对照。 |
| macOS 浏览器（1 项） | 给本机 Chrome 换了临时 `HOME`，导致找不到默认钥匙串并弹窗。只读系统命令重现了正常 `HOME` 成功、临时 `HOME` 失败的差异。 | 无头测试沿用隔离 profile 和项目已有的 `--use-mock-keychain` 参数回归。网页导航超时另查。 |

上述 9 项按宿主和故障现象去重。第 04–11 组共有 52 次场景或尝试，23 次通过、27 次未通过、2 次装配无效。27 次未通过中，至少有 3 次能从记录直接追到配置阻断。旧轨迹里每一次反复读源码的具体原因仍未确定。[逐项归因及原始证据入口](../benchmarks/12-configuration-attribution/README.md) · [计数与验收回执](../benchmarks/12-configuration-attribution/results.json)

## 验收与复测中的遗漏

- **把会话状态当成交付成绩会判错。** 单独关闭推理时，Smelter 用满 40 次、会话以 `request_limit` 退出，但落盘补丁通过了 41/41。反过来，第 08 组模型报告修好时，独立启动仍失败。记录会话如何结束，同时在干净副本上给最终补丁评分。[单项复测](../benchmarks/12-configuration-attribution/README.md) · [第 08 组启动结果](../benchmarks/08-visible-request-budget/README.md)
- **Click 的冻结用例漏了字符串枚举。** 候选通过原定的 12/12，追加的两项均失败，参考版通过 2/2。保留原成绩，单列事后发现的覆盖缺口。[Click 公开检查与追加用例](../benchmarks/10-final-version-verification/README.md)
- **离线复测两次漏挂输入。** MCP 少挂了 Python 服务脚本，Gateway 少挂了 TypeScript 测试辅助源码。补齐后 MCP 两种配置返回预期工具清单，所选回归 8/8。两次启动失败均未调用模型，单列为测试环境失误。[离线复验记录](../benchmarks/12-configuration-attribution/README.md)
