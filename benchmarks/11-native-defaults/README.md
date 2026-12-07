# DSH 与 Pi 原生配置的双模块修复

2026 年 12 月 3 日，在 Linux/arm64 Docker 中，用官方 DeepSeek V4.1 Flash 和每家 40 次请求上限重跑历史双模块修复。DSH 用 25 次、Pi 用 35 次，各自首次运行便完成交付。两份补丁均只改了指定的两个文件，在独立断网容器重新构建后，真实 CLI 启动通过，CLI 回归 32/32、预算回归 9/9。[验收回执](results.json) · [逐请求计量](requests.jsonl)

| 发布版本 | 工具回合的窗口 / 单次输出上限 | 上游请求 | 峰值实际输入 | 摘要请求 | 模型执行公开启动检查的请求序号 |
| --- | --- | ---: | ---: | ---: | --- |
| DSH 0.2.1-alpha.1 | 1,000,000 / 256,000 | 25，含 1 次自动会话标题 | 111,356 | 0 | 19、24 |
| Pi 1.0.2 | 1,000,000 / 384,000 | 35 | 71,666 | 0 | 22、28、31、33 |

## 按首次安装方式运行

在项目目录设置 `DEEPSEEK_API_KEY` 后，以下是这两个版本的单任务入口。DSH 的内置 headless profile 默认选用 `deepseek-flash`。Pi 选择自带的同一模型目录项。两边的工具回合都实际发出了 `thinking=enabled` 和 `high`。DSH 自带子代理工具，Pi 的首次安装提供 `read`、`bash`、`edit`、`write`，本轮沿用了各自的工具清单。[DSH 发布版说明](https://github.com/deepseek-ai/deepseek-harness/blob/5badb15009ae1756c3afe0ae0cef1faafc290ccc/apps/cli/README.md) · [Pi 发布版说明](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/README.md)

```sh
dsh --profile headless "任务"
pi --model deepseek/deepseek-flash --print "任务"
```

实测使用各自的 JSON 事件输出、干净的用户目录和 Node 22.23.3。DSH 通过 `DEEPSEEK_BASE_URL` 接入计量，Pi 的 `models.json` 只覆盖 DeepSeek 的 `baseUrl`，接入前后 `--list-models deepseek` 输出逐字一致。计量代理原样转发请求体，在发送前按宿主检查 40 次总上限。默认的 DSH 标题请求也计入。两个宿主均一次启动后自然停止，人工续跑次数为 0。[请求字段及正文散列](requests.jsonl)

两个容器都从 `9b3bca2` 的同一棵 Git 树开始，收到逐字相同的题面。沿用此前的两个用户可见问题、可改文件、公开检查和独立验收。与先前有插件的实验相比，题面改为使用自带工具，通过 shell 运行同一份公开检查，取消了指定 explorer、verifier 和逐步操作顺序的指令。独立验收按既有口径从 `eaab8e2` 取两套回归，预算提示沿用语义匹配。两家的最后一次模型可见启动回执与干净副本的候选源码散列分别相符。[本轮题面](prompt.txt) · [上轮题面](../09-executable-verifier/prompt.txt) · [公开检查](../09-executable-verifier/verify-cli.mjs) · [既有评分口径](../07-docker-harness-parity/protocol.json)

## 旧配置对结论的影响

DSH 旧实验把窗口设为 12,288，同时保留默认的压缩预留 65,536，触发阈值无法成立。追加轮把预留改为 1,024，却将摘要输出限制为 1,536，18 次摘要请求中有 17 次到上限被截断。原生设置下，摘要预留和默认摘要输出上限都是 65,536。本轮 DSH 第 17 次请求通过 shell 修改两个模块，该次实际输出 7,509 token，包含 5,479 个推理 token；旧输出上限连这一次完整输出都容不下。[历史两轮诊断](../07-docker-harness-parity/README.md#dsh-校正预留后的追加实测) · [DSH 发布版压缩参数](https://github.com/deepseek-ai/deepseek-harness/blob/5badb15009ae1756c3afe0ae0cef1faafc290ccc/packages/compaction/compaction-basic/README.md) · [DSH 补丁](dsh.patch)

Pi 先前的 1M 轮仍关闭推理、限制单次输出为 1,536，并额外安装了子代理示例。第 20 次因输出截断退出，原会话续跑后才通过。本轮沿用默认压缩预留 16,384、近期保留 20,000，35 次请求都正常结束。两家各测一次，同时恢复了窗口、推理、输出及原生工具，数据支持两家均能按日常设置做完此题，无法从中单独估计窗口大小的贡献。[既有 Pi 对照](../09-executable-verifier/README.md#pi-的窗口和截断) · [Pi 发布版压缩参数](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/compaction.md) · [Pi 补丁](pi.patch)
