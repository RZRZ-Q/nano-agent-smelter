# 六个能力包的 Docker 实测

2026 年 12 月 3 日，六个能力包各完成一轮场景验收。Super Agent、Personal、Sandbox / Security、Judge / Router，以及 Ecosystem 的浏览器和 HTTP MCP 均通过各自的交付检查。Evolution 完成了提案、选版和独立留出评测，候选策略的完整交付从基线的 3/3 降至 2/3。全部场景在 Linux/arm64 Docker 中运行。[预先固定的验收条件](protocol.json) · [独立评分](results.json) · [模型实际收到的题面](prompts.json)

| 能力包和场景 | 上游模型请求 | 独立验收 |
| --- | ---: | --- |
| Super Agent 并发委派与推测执行 | 10 | 主模型 6 次，两个 explorer 各 2 次。两个子任务生命周期重叠 4.964 秒，其中真实上游请求重叠 4.098 秒。两份报表的八个数全部正确。主模型正式调用已预读的清单，底层只读了一次。 |
| Personal 审批、重启、回执补发 | 2 | 审批前文件为空。批准后写入一次，回执服务离线时 Gateway 返回 HTTP 500。恢复服务、重启 Gateway 并重投同一审批消息后到账，第三次重启后再次投递也只保留一条最终回执。重投新增模型请求为 0。 |
| Sandbox / Security 并发取消 | 0 | 两个 Node 父进程各自持续运行真实 Click 8.1.8 pytest。20.48 秒内分别完成了 20 轮和 25 轮子集测试。两边都在运行下一轮时发出取消，1.29 秒内两个调用结清，子容器已消失，274 个源文件的汇总哈希一致。 |
| Judge / Router 语义路由、批判断与文件交付 | 14 | 语义路由选中审计模式。8 条真实工具回执的盲判为 8/8，最终文件中的来源 ID、标签和工具名也是 8/8。上游调用分别是主模型 5 次、路由裁决 1 次、逐项裁决 8 次。 |
| Ecosystem 浏览器与 HTTP MCP | 7 | 容器 Chromium 从书店首页点击 Travel，再点击书名进入详情页。最终书名、£45.17、库存 19 和 URL 均与独立 HTTP 读取一致。MCP 单独使用真实远端服务，断流并重启后恢复成功。 |
| Evolution 策略选版与独立留出 | 11 | 两份开发账单上两种策略都是 8/8 字段。候选在外部留出数据上为 11/12 字段、2/3 份完整交付。原策略为 12/12、3/3。 |

## 验收如何判定

**Super Agent。** 测试扩展向主模型提供一个并发审计工具。主模型调用后，扩展通过 `SubagentToken` 同时启动两个只读 explorer，各读一份真实账单，共用同一根预算。扩展还给只读清单提供内容哈希作为推测执行的依赖版本。实际的子会话时间、上游请求时间、底层读取次数和最终交付文件分别核对。这轮覆盖了由宿主发起的并发调度和预读。[并发与读取证据](evidence.json) · [原始账单](../06-long-harness-tasks/usage-samples.jsonl)

**Personal。** 使用 Smelter 自带的签名 Webhook 和独立运行的 ntfy 2.11.0 消息服务，两者都在 Docker 测试网络。一条申请和一条审批分别使用固定消息 ID。收件端保留了待批提示和最终回执各一条，审计文件保留一次实际写入。验收通过 ntfy 的消息读取接口独立核对内容。此次使用独立测试收件箱，覆盖签名 Webhook 通道。[投递与写入记录](evidence.json) · [ntfy 读取接口](https://docs.ntfy.sh/subscribe/api/)

**Sandbox / Security。** 两个执行树分别循环运行 Click 的参数与选项测试，以及命令、上下文与规范化测试。取消前的最近一轮分别通过 149 和 86 项。取消后两个执行结果均带 `cancelled: true`，其 `code` 均为 0。独立 Docker 检查在调用结束时已查不到该子容器，再关闭内核后复查一次。只有编排沙箱的测试进程使用 Docker 控制接口，模型工作区和浏览器容器均未挂载该接口。[进程、测试输出和取消回执](evidence.json)

**Judge / Router。** 主程序读到八条历史请求的来源 ID、已提供工具和实际工具调用。独立验收从原始协议的实际调用生成标准标签。当前 HTTP Judge 支持的 `local-http` 协议由一个 Docker 服务转成真实 DeepSeek Chat Completions，回传上游选择与用量。路由、批量判断和最终文件分别核对。[逐请求计量](requests.jsonl) · [原始工具回执](../06-long-harness-tasks/usage-samples.jsonl)

**Ecosystem。** 浏览器走 `browserPlugin` 默认 LLM selector，使用 Debian 容器内的 Chromium 156.0.8078.114 和隔离 profile。宿主的 DNS 代理为测试站点返回映射地址，容器内用两个公共 DNS 核对了站点当时的实际地址，保持原域名和 TLS。主模型只调用一次 `browse`，浏览器实际完成两次页面跳转，清理错误为零。本轮覆盖 Linux，macOS 钥匙串弹窗仍只有启动参数回归。HTTP MCP 使用独立容器中的官方 Everything 2.4.0 服务和其声明支持的 Node 24。一个 Streamable HTTP 工具调用尚在运行时，测试终止并重启了服务进程。进行中的调用明确返回断流错误，重启后的第一次调用收到旧会话 404。第二次调用在同一 Smelter 进程里重新握手、拉取目录，并从服务端读回新的随机值。[页面和工具回执](evidence.json) · [本次商品详情页](https://books.toscrape.com/catalogue/its-only-the-himalayas_981/index.html)

**Evolution。** 一代只生成一份候选提示词。两份开发账单用于反馈及选择，候选经 `evolutionPlugin` 的版本存储和检查后固定。随后基线与同一候选分别处理三份独立源文件。每个输入对应一对独立模型请求，输入原文逐对相等，两种策略在每对里的调用先后交替。候选在 `extension-dsh.json` 中把输出 token 总数 144 写成了 53。外部留出数据未进入提案或选版，也未用于重选候选。该结果只对应这一代、这三份留出文件。[策略、锁定时间和原样输出](evidence.json) · [逐字段差异](results.json)

## 运行条件与复核

使用与第 13 组相同的 Smelter 镜像和官方 `deepseek-flash`。从当前工作区源码在断网容器中强制重建，参与这轮测试的 101 个 JavaScript 运行文件与实测镜像逐字节一致。每个需要模型的场景独享 40 次请求，全部 44 次实际请求均返回 HTTP 200，单次输出上限都是默认 4,096，沿用 32,768 窗口和服务端推理设置。需要额外模型角色的插件将其绑定到同一个 DeepSeek 端点。根账本用第 10 组的固定峰时费率结算，1 美元记账上限高于 40 次满窗口调用的估算额。实际扣款以提供方账单为准。[运行文件指纹和根账本](evidence.json) · [44 次上游回执](requests.jsonl)

准备运行时，测试脚本最初给共享账本设置了零美元额度，也曾将非回环的计量地址传给 Gateway，这些尝试没有发出模型请求。随后让 Gateway 与计量服务共享网络命名空间，通过回环地址连接。Evolution 的编排脚本首次接纳候选前漏调版本检查。补上检查，并在当前配置下建立独立留出 run，沿用原来的根账本和已生成候选。前五次调用全部保留，提案和开发集没有重跑。

下列命令在无网络的 Docker 中从公开证据重算结果。核对的是工具回执、交付物和原始账单，无需 API 密钥。

```sh
docker run --rm --init --network none -v "$PWD/benchmarks:/benchmarks:ro" python:3.11-slim \
  python /benchmarks/14-live-capability-packs/verify.py
```
