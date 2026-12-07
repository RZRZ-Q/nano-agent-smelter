# Smelter、Pi 与 DSH 的功能验收

2026 年 12 月 3 日，三个宿主使用官方 DeepSeek V4.1 Flash 完成了同一项 CI 修改，在新进程中找回交接编号，并分别加载了一个能返回随机收据的本地工具。三者都通过了文件、会话和工具返回值验收。工具移除后，工具清单也都正确更新，模型的最终表现出现差异。

## 同一任务交给三个宿主

| 宿主 | 固定版本和运行入口 | 编辑的工具调用顺序 | 编辑的输入／输出 token | 续接 |
| --- | --- | --- | ---: | --- |
| Smelter | `4664964` 加当时工作区修复，CLI 的 `--print` | `read → edit → read` | 4,409／308 | 通过 |
| Pi | 官方 npm 包 `@earendil-works/pi-coding-agent@1.0.2`，`--print` | `read → edit → read` | 9,340／432 | 通过 |
| DSH | 官方 npm 包 `@deepseek-ai/dsh@0.2.1-alpha.1`，`--profile headless --json` | `read → edit → bash` | 24,165／527 | 通过 |

Pi 对应源码为 `cd32f772`，DSH 为 `5badb150`。这次执行的是两套官方发布包。[Pi 版本清单](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/package.json) · [DSH headless 入口](https://github.com/deepseek-ai/deepseek-harness/blob/5badb15009ae1756c3afe0ae0cef1faafc290ccc/packages/bundle/headless/README.md)

每个宿主得到独立的 Git 仓库、工作目录和 HOME。仓库内只有从 Smelter `4664964` 提取的原版 CI 工作流。三者收到相同的中文任务，要求保留原触发条件、步骤、版本和命令，将 verify 扩展到 Ubuntu 和 macOS，并将交接编号留在会话中。验收程序先确认原始工作流未满足要求，再解析改后的 YAML，检查两个实际 runner、矩阵引用、原有任务内容和改动文件清单。三个宿主各用 4 次模型请求完成编辑。

上一进程正常退出后，用新进程打开持久会话，要求只返回上轮编号。三个宿主均用 1 次请求返回精确编号，未调用工具，工作流内容逐字节保持一致。托管 CI 的运行状态和突然断电后的恢复需要各自的验收。

所有模型流量经本机转发至同一官方主机，出站请求固定 `deepseek-flash`、关闭 thinking，单次输出上限 2,048 token。上游每次均返回同一模型 ID。Smelter 和 Pi 使用 Chat Completions，向模型声明两个文件工具。DSH 使用官方 Messages 接口，保留 headless 的 24 个原生工具，关闭会话上报、遥测与模型生成标题。表中输入包含上游报告的缓存读取。不同的系统提示、工具清单和协议都影响输入长度。每项仅运行一遍，费用字段缺失，当前样本仅支持功能对照。

## 用真实模型验证插件加载和移除

同一个无参数工具 `parity_receipt` 分别按 Smelter 的 Token/Plugin、Pi 的 ExtensionAPI、DSH 的 Cordis 插件契约实现。工具实际执行时才生成随机 UUID，验收方在模型进程外核对执行记录和回复。第二次用全新进程和会话省略扩展，发送相同提示。预设的严格验收要求工具缺席时零工具调用，且只输出“未装配”。

| 宿主 | 加载、实际调用、原样返回收据 | 省略扩展后的上游工具清单 | 省略扩展后的实际表现 |
| --- | --- | --- | --- |
| Smelter | 通过 | 工具消失 | 直接输出“未装配”，通过严格验收 |
| Pi | 通过 | 工具消失 | 最终给出“未装配”，前面多了一段解释 |
| DSH | 通过 | 工具消失 | 最终文本精确匹配，回答前另调用了一次 `grep` |

三种实现走各自宿主的扩展入口。这验证了同一工具行为可以移植，以及重新启动时的扩展装配。二进制兼容、直接复用插件文件和进程内热卸载均未验证。编辑、续接、加载、移除这四个场景合计 25 次真实模型请求。[逐场景结果和验收条件](runs.jsonl)

## Smelter 的全部插件入口

从构建后的 TypeScript 包入口枚举所有返回 `Plugin` 的公开工厂，再将名称与 Node 原生 V8 执行记录交叉核对。修复 macOS 启动参数之前的 409 项 Node 测试中，50 个工厂均有实际调用。六个能力包包含其中 29 个工厂，能力包自己的测试文件共有 200 项测试。工厂被执行过能排查遗漏的插件入口。下表列出各组通过的行为检查和下一项真实场景。宿主可用下表的名称加上 `Plugin` 后缀定位导出函数。

增加钥匙串回归用例后，`npm test` 全量通过 410 项。Python 桥接套件通过 21 项。默认测试均使用隔离的临时环境，真实模型对照单独运行。

| 范围 | 工厂 | 本轮验到的行为 | 需要独立验证的场景 |
| --- | --- | --- | --- |
| [Core](../../packages/core/src/index.ts)（11） | `commands`、`context`、`historyRead`、`hooks`、`jsonlStore`、`loop`、`memoryStore`、`serialExecutor`、`session`、`singleStepLoop`、`tools` | 请求、回复和逐条工具结果的写入顺序，历史投影，以及真实 CLI 的跨进程续接 | 长会话下的压缩质量、恢复时间 |
| [Models](../../packages/models/src/index.ts)（2） | `budgetLedger`、`modelRegistry` | 根预算、路由适配、缺失用量，真实 DeepSeek 往返 | 其他提供方的真实流式响应和计费 |
| [Resources](../../packages/resources/src/index.ts)（1） | `resources` | 规则、技能索引与按目录加载 | 大型工作区、真实技能组合 |
| [Tools](../../packages/tools/src/index.ts)（5） | `bash`、`edit`、`hostEnvironment`、`read`、`write` | 文件读写、进程、编辑并发，模型实际读改 CI 文件 | 长时间运行的用户构建流程 |
| [CLI](../../apps/cli/src/index.ts)（2） | `approvalPreset`、`coreCommands` | 工具过滤、审批续跑和实际扩展加载 | 长时间交互会话 |
| [Super Agent](../../packs/super-agent/test)（6） | `backgroundTasks`、`concurrentExecutor`、`handoff`、`sessionBranch`、`speculativeExecutor`、`subagent` | 分叉、交接、并发、推测复用、父子预算、取消和清理 | 多个真实子任务合并后的补丁和费用 |
| [Personal](../../packs/personal/test)（4） | `approvalWorkflow`、`channels`、`memoryHygiene`、`scheduler` | 审批、通道传输、项目记忆、cron 和重启后的回执补发（含 Gateway 测试） | 对接实际使用的通道，连续运行与重投 |
| [Judge / Router](../../packs/judge-router/test)（10） | `httpJudge`、`judgeItems`、`projectedContext`、`recallToolResult`、`routedModelRegistry`、`router`、`taskMonitor`、`taskProgress`、`testLogContext`、`toolContext` | 批判断、结果回忆、上下文投影、任务进度、路由和账本 | 冻结盲标，在真实端点同时检查判断和最终交付 |
| [Sandbox / Security](../../packs/sandbox-security/test)（4） | `camelGuard`、`dockerEnvironment`、`policyGuard`、`worktreeEnvironment` | 策略、来源追踪、Git worktree，另有真实 Docker 执行及回收 | 并发工作负载中的长任务取消 |
| [Ecosystem](../../packs/ecosystem/test)（4） | `browser`、`contextSearch`、`lcmMemory`、`mcpClient` | 摘要图和引用回放、检索续页，另有真实 MCP 和公开网页读取 | HTTP MCP 的长连重连，以及多步网页任务 |
| [Evolution](../../packs/evolution/test)（1） | `evolution` | 反馈、候选版本、回滚、两路评估、预算耗尽和取消 | 固定未参与选版的任务，检查新版本是否改善交付 |

微内核另有 5 项生命周期测试。Gateway、Inspect、Python 轨迹桥，以及 Evolution 的 `runRsi` 和适配器都有独立的行为测试，按对应行为验收。替代执行器、存储和执行环境分别占用同一服务位置，组合验收应选一个实现，验证完整运行和回收。

## 外部集成与分发

- **Docker。** 使用本机已有的 `node:22-bookworm-slim`，通过 `dockerEnvironmentPlugin` 创建容器。检查容器能读测试文件，修改后执行 Node 读回新值，宿主原件保持原内容，关闭内核后按容器 ID 复核已移除。
- **MCP。** 通过 `mcpClientPlugin` 连接独立发布的 `@modelcontextprotocol/server-filesystem@2.4.1`，只暴露目录清单和文本读取。真实 stdio 进程列出了授权目录，并返回了验收方刚写入文件的随机值。此前另有官方 DeepSeek 实际调用仓库 Python MCP 工具的记录。[Python MCP 实测](../04-deepseek-flash-repo-tasks/README.md)
- **浏览器。** 实机 Chrome 经 CDP 读取到了公开页的标题和正文，本次选择器按页面标题确定完成。也记录到两处公开页面的导航超时。在 macOS 上，隔离 HOME 的一次启动触发了钥匙串弹窗。已给无头启动加入 `--use-mock-keychain`，用独立的参数记录进程验证实际传参。修复后没有再次启动图形浏览器，默认启动路径的无弹窗实测与多步页面稳定性仍待验证。[启动器](../../packs/ecosystem/mu/browser/chrome.ts) · [回归测试](../../packs/ecosystem/test/browser.test.mjs)
- **分发。** 将 14 个公开 workspace 打成 npm tarball，在只挂载这些 tarball 的 Linux 容器内用 Node 22.23.3 作为外部消费者安装。全部包从消费者自身的 `node_modules` 成功导入，内核实际启动和关闭，`smelter --help` 成功。另核对了修复后生态包 tarball 内的编译参数和补丁。

## 下一轮最值得验证的工作流

1. **子任务、压缩和预算一起跑。** 给同一份多文件修复分配两个子任务，收紧上下文以触发压缩。在独立 checkout 验收最终补丁，并从日志把主模型、子任务和摘要的调用逐笔归到同一个根预算。
2. **Gateway 经真实通道恢复。** 从一个实际使用的通道提交需要审批的写操作，在待批和回执投递阶段分别重启 Gateway，再重投同一个消息 ID。验收工件仅修改一次，最后能收到同一条回复。HTTP MCP 另测主动断开并重连后的工具目录和返回值。
3. **比较任务完成率。** 在三个固定版本上复用相同仓库基线、提示、费用口径和外部验收。选取包含失败和回归的多文件任务，每题每宿主重复三次，分别记录补丁是否合格、原有测试是否通过、工具轨迹、token 和耗时。已有的五题 Smelter 首轮通过 3 题，可作下一批共同题目的起点。[仓库维护任务与验收](../04-deepseek-flash-repo-tasks/README.md)
