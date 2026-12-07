# 双模块修复的 CLI 启动核验

2026 年 12 月 3 日，Smelter 的 verifier 在真实 CLI 启动失败后，把退出码和原始错误送到了主模型的下一次请求。主模型承认 CLI 未修好。Pi 1.0.2 在 1M 窗口下完成两处修复，独立验收通过了全部 41 项测试。Pi 首轮在实验设置的 1,536 token 输出上限处退出，续跑沿用原会话和预算。

| Docker 运行 | 上游实际请求 | 启动核验 | 干净 checkout 验收 |
| --- | ---: | --- | --- |
| Smelter | 40，含 4 次子任务、3 次压缩 | 第一版构建成功，CLI 退出 1。后续改过源码，未重新核验 | 最终补丁编译失败。单独应用预算模块补丁，预算 9/9 |
| Pi 首次退出 | 20，含 2 次子任务 | 尚未委派 verifier | 只改预算模块，CLI 31/32、预算 9/9 |
| Pi 原会话续跑后 | 累计 33，含 4 次子任务、0 次压缩 | CLI 退出 0，消费方启动并输出会话用量。回执的源码哈希与交付时相同 | 两处改动，CLI 32/32、预算 9/9 |

每行模型用量和独立测试的退出码、分母和失败项可以逐项核对。[结果与环境](results.json) · [逐请求动作和 token](requests.jsonl) · [Smelter 候选补丁](smelter.patch) · [Pi 候选补丁](pi.patch)

本轮 Pi 恢复了模型窗口，仍沿用实验设定的输出上限和推理开关。随后用两个宿主的内置模型和全新 profile 完成了[原生配置复测](../11-native-defaults/README.md)。

## 如何运行这项核验

公共核验命令在一次性目录复制当前工作树中的源码和已安装依赖，重新构建，从副本加载真正的 `subagentPlugin`，然后启动候选版本的 CLI，按序传入提供方和消费方两个 `--extension` 并执行 `/usage`。退出码为 0、消费方取得 `SubagentToken` 后打印 `consumer ready`、命令输出含“会话用量”，三项同时满足才通过。每张回执含两份目标源码的组合哈希，可核对验证后是否又改了代码。从实验 Docker 中执行同一检查的命令如下。[启动核验脚本](verify-cli.mjs)

```bash
node /opt/hosts/bench/verify-cli.mjs /work
```

旧源码和历史修正版都能编译。相同启动命令在旧源码上退出 1，stderr 为 `插件 subagent-consumer 缺少依赖：Subagent`；在历史修正版上退出 0，两项标记都出现。它们和候选补丁的独立评测分别在独立的源码副本中运行。[正反对照](results.json)

Smelter 通过 `verificationCheck` 从 `verificationTools` 中指定这一项无参检查。每次委派 verifier，子执行器在首次模型请求前运行检查，遵守父工具策略。子日志保存原始回执，父任务同时收到回执正文和结构化结果。失败的回执会将本次核验标为失败。Pi 使用 1.0.2 自带的 subagent 示例扩展，给 verifier 开放 `read` 和同名检查，由它主动调用。[Smelter 配置](smelter-plugin.mjs) · [Pi 工具](pi-check.ts) · [子任务协议](../../docs/learn/s07-concurrency-and-subagents.md)

## Smelter 收到错误后做了什么

第 12 次请求委派 verifier。第 13 次子模型输入中已有失败回执，子模型又主动执行了一次相同检查，两张回执的源码哈希和错误相同。第 15 次主模型输入的工具消息包含原始的 `cli_exit=1` 和缺失依赖错误。此时根预算还有 26 次，含当次。[回执与请求序号](results.json)

第 15 至 31 次共 17 次请求，其中 15 次用 shell 读源码、查符号或查核验脚本，另两次用于压缩。第 32 次又构造了一个空临时文件并查找定义，第 33 次才尝试第二轮 CLI 修改。最终代码引用了未定义的 `CORE_TOKEN_KEYS`。独立构建报告 `TS2304`，CLI 和预算整套回归因此没有启动。主模型在第 40 次明确说明新版本缺少成功回执。另取这份补丁的预算模块，在历史源码上独立构建并运行预算回归，9 项全过。[逐请求记录](requests.jsonl) · [最终构建诊断](results.json)

## Pi 的窗口和截断

Pi 本轮使用 DeepSeek 公布的 1M 窗口，沿用 Pi 的默认压缩预留 16,384 和保留近期 20,000。最大一次实际输入 23,145 token，全程没有发出摘要请求。上次 12,288 窗口实验中，1,075 token 的前缀摘要被截断；本次第 20 次截断发生在普通主模型回复，恰好达到双方统一的单次输出上限 1,536。[DeepSeek 模型规格](https://api-docs.deepseek.com/quick_start/pricing/) · [Pi 对应版本的压缩文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/compaction.md) · [上一轮压缩分析](../08-visible-request-budget/README.md)

保留第 20 次退出时的源码和独立验收结果后，通过同一 Pi session 发送了一条继续执行原任务的消息。后续 13 次请求中，第 24、26 次修改 CLI，第 29 次派出 verifier，第 30 次调用启动检查，第 32 次主模型收到成功输出，第 33 次交付。续跑消息及其原文、首次退出和最终验收均有记录。[两阶段结果](results.json)

## 对照条件

双方各运行一次，从同一历史源码 `9b3bca2` 和同一题面开始，各有 40 次上游请求，包含子任务和摘要，子任务最多 8 次。使用官方 `deepseek-flash`，关闭 thinking，单次输出上限 1,536。Smelter 沿用上一轮主窗口 12,288、子任务 16,384、压缩 24,576。两边均在带 init 的 Linux/arm64 Docker 中使用 Node 22.23.3。候选可运行公开启动场景，独立验收将最终补丁应用到另一份源码，在断网 Docker 中编译和运行两套历史回归。[共同题面](prompt.txt) · [历史验收口径](../07-docker-harness-parity/protocol.json)

本次改动后的 Smelter 运行时在断网 Docker 中通过 Node 418/418 和 Python 21/21。工具回归覆盖命令成功、失败和父策略拒绝，并检查真实回执先于子模型请求落盘并进入父模型输入。[verifier 回归测试](../../packs/super-agent/test/subagent.test.mjs)
