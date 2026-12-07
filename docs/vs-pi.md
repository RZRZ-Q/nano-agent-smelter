# 与 Pi 本体的对照

Pi 是 Smelter 的直接思想源头之一。Pi 提供一个以个人终端编码为入口的极简 Agent Harness，内置完整的 `ExtensionAPI`、主题和登录管理。Smelter 直接复用 `@earendil-works/pi-tui`，用 DSH 风格的平权微内核装配运行时和能力包，提供一个可拆解、可替换的白盒 Agent Harness。 [Pi 项目说明（v1.0.2）](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/README.md) · [Smelter CLI 依赖](../apps/cli/package.json)

Pi 的常规终端入口把子代理和计划模式留给扩展。隔离可由宿主环境或扩展提供，常驻应用可通过 RPC 或 TypeScript SDK 组装。Smelter 通过可替换的 `ExecutionEnvironment` 和可选能力包装配这些功能。 [Pi 隔离部署](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/containerization.md) · [Pi SDK](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/sdk.md) · [执行环境契约](../packages/core/src/contracts.ts)

下文的 Pi 本体指 `@earendil-works/pi-coding-agent`、`@earendil-works/pi-agent-core` 和 `@earendil-works/pi-ai`，源码基准为发布提交 `cd32f772`（v1.0.2）。Claude Code 用于比较公开的交互和资源惯例。该版 Pi 使用内置 DeepSeek 模型的启动方式和实际交付结果见[原生配置复测](../benchmarks/11-native-defaults/README.md)。

## 一、沿用熟悉的日常操作

把任务交给模型、从原工作目录续接、按需读技能、用四个基础工具操作文件和终端，这些习惯可以直接带过来。迁移脚本时，尤其留意会话定位和模型名解析。 [Pi CLI 文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/cli.md) · [Claude Code CLI 参考](https://code.claude.com/docs/en/cli-reference) · [Smelter 参数解析](../apps/cli/src/config.ts)

| 日常任务 | Pi 本体与 Claude Code | Smelter |
| --- | --- | --- |
| 交给模型一条任务 | `pi "任务"`、`claude "任务"` 带初始提示进入交互，两者均可用 `-p/--print` 单次输出 | `smelter "任务"` 提交一次后退出。用 `-p/--print` 明确要求单次执行，`--prompt "任务"` 仍可用 |
| 从标准输入读取 | Pi 读取管道输入。Claude Code 常用 `cat file \| claude -p "分析"` | `smelter --prompt -` 将标准输入读作一条提示。`-p/--print` 省略提示词时也可读取管道输入 |
| 新建、续接与临时会话 | `-c/--continue` 续接最近会话。Pi 的 `-r/--resume` 打开选择器，Claude Code 可传会话 ID 或名称。Pi 用 `--no-session` 临时运行 | `--session <路径>` 独占新建。 `-c/--continue` 续接当前工作目录最近的 v4 会话，`-r/--resume <路径>` 续接指定 v4 会话日志。`--no-session` 把会话日志留在内存，已启用的工具仍可操作磁盘 |
| 选模型 | Pi 的 `--model provider/id` 可带提供方，Claude Code 的 `--model` 接别名或模型 ID | `-m/--model provider/model` 接受已识别的提供方前缀，也可分开传 `--provider` 与 `--model`。新会话默认用 `openai-compat`，可通过 `SMELTER_PROVIDER` 覆盖 |
| 设置系统提示词 | 两者都提供 `--system-prompt` 与 `--append-system-prompt` | `--system-prompt`（兼容 `--system`）指定文本，`--append-system-prompt` 追加内容。它们在会话配置阶段组装静态前缀 |
| 加载扩展和选择工具 | Pi 有 `-e/--extension`、`-t/--tools`、`--no-tools`。Claude Code 用 `--plugin-dir` 等入口，工具选择有自己的权限模型 | `-e/--extension`（兼容 `--plugin`）加载 JavaScript 模块，模块提供 Smelter `Plugin` 或插件工厂。`-t/--tools` 接逗号分隔名称，`--no-tools` 关闭工具 |

Smelter CLI 的 `--max-requests` 限制单次运行的模型请求次数，含压缩。新会话默认关闭预设审批与记忆。`--approval` 的两种模式均放行宿主认定为只读的工具，`deny` 拒绝其他调用，`checkpoint` 将其挂起待批。`--memory` 接受 `off`、`read` 或 `project`。用 `--replace 'model-registry=./model.mjs#factory'` 替换内置模型插件，执行环境和执行器的替换目标分别为 `host-environment` 和 `executor`。 [CLI 帮助](../apps/cli/src/config.ts#L359-L370) · [CLI 替换目标](../apps/cli/src/composition.ts#L189-L208)

TUI 续接时显示活动上下文历史。`--plain` 交互生成期间按一次 `Ctrl-C` 取消当前轮，随后可以继续输入。 [CLI 交互](../apps/cli/src/cli.ts) · [TUI 历史渲染](../apps/cli/src/tui.ts)

### 四个基础工具

模型仍可以用行号读文件、用原文定位编辑、用完整正文写文件、用秒数限制 Shell。参数拼写一致，实际边界由各宿主的工具实现决定。 [Pi 工具源码](https://github.com/earendil-works/pi/tree/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/core/tools) · [Smelter 文件工具](../packages/tools/src/tool-files.ts) · [Smelter Bash](../packages/tools/src/tool-bash.ts)

| 工具 | Pi 常用形状 | Smelter 支持的形状与细节 |
| --- | --- | --- |
| `read` | `read({ path, offset, limit })` | `offset` 从 1 起算，`limit` 是行数。保留 `start_line`、`max_lines` 与 Unicode 列游标 `start_column` |
| `edit` | `edit({ path, edits: [{ oldText, newText }] })`，也接受旧的单次 `oldText/newText` 调用 | 批量替换在同一份原文上定位，各处唯一匹配且互不重叠。单次形式另兼容 `old_string/new_string` 和 `old_text/new_text` |
| `write` | `write({ path, content })` | 同形状，创建或覆盖文件。用 `edit` 表达局部修改 |
| `bash` | `bash({ command, timeout })`，`timeout` 以秒计 | 同形状，也接收毫秒参数 `timeout_ms`。工具超时仍受外层运行限制约束 |

### 规则、Skills 和斜杠命令

| 表面 | Pi 本体与 Claude Code | Smelter |
| --- | --- | --- |
| 规则文件 | Pi 在同一目录先找 `AGENTS.override.md`，再找 `AGENTS.md`，最后回退到 `CLAUDE.md`，另识别部分大写扩展名。Claude Code 有自己的 `CLAUDE.md` 加载范围 | 同目录按 `AGENTS.override.md` → `AGENTS.md` → `CLAUDE.md` 选择。规则的作用域、运行期发现和写入限制见 [s05](learn/s05-skills-and-memory.md) |
| Skills 发现 | Pi 扫描 `~/.pi/agent/skills`、项目 `.pi/skills`，也支持共享的 `.agents/skills`。Claude Code 约定 `.claude/skills` | 用户侧兼容 `~/.agents/skills`、`~/.pi/agent/skills` 和 `~/.smelter/skills`，项目推荐使用 `.agents/skills` 或 `.smelter/skills`，也兼容 `.claude/skills` 和 `.pi/skills` |
| 渐进披露 | Pi 把名称、描述和路径放进 `<available_skills>`，正文等模型按需读取 | `<available_skills>` 包住 JSON 元数据索引。选中的 `SKILL.md` 由 `read` 取回正文 |
| 基础斜杠命令 | Pi 提供 `/session`、`/compact`、`/quit` 等，自带 `/fork`，可从旧的用户消息位置派生会话。Claude Code 也沿用斜杠入口 | `/help` 列出当前装配命令。会话和运行可用 `/session`、`/compact`、`/context`、`/usage`、`/plugins`。CLI 默认装配 `/fork` 与 `/handoff`。审批用 `/pending`、`/approve`、`/reject`。退出用 `/quit` 或 `/exit` |
| 扩展命令 | Pi 扩展可以提供自己的交接和记忆命令 | Personal 包提供 `/memory`，Evolution 包提供 `/evolution`、`/feedback`、`/rollback` |

Pi 和 Smelter 以 frontmatter 的 `name` 识别 Skill，允许它与 `SKILL.md` 的父目录名不同。按 Agent Skills 规范跨宿主复用时，`name` 须与父目录同名。 [Pi 规则发现](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/configuration.md#context-files) · [Pi Skills](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/skills.md) · [Agent Skills 规范](https://agentskills.io/specification#name) · [Claude Code 记忆](https://code.claude.com/docs/en/memory) · [Pi 命令](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/slash-commands.md) · [Smelter Skill 元数据](../packages/resources/src/skills.ts#L42-L49) · [Smelter 命令装配](../apps/cli/src/composition.ts)

## 二、核心运行时的六项取舍

| 边界 | Pi 本体 | Smelter | 取舍与代价 |
| --- | --- | --- | --- |
| 1. 扩展与装配 | `ExtensionAPI` 提供工具、命令、会话事件、UI 等宿主接口，Jiti 加载 TypeScript 扩展。`createAgentSession()` 接受资源、会话等组件注入，SDK 内组装 `Agent` 和 `AgentSession` | 零依赖的 `kernel` 只管 Token、依赖、服务发布和回收。CLI 的 `--replace` 装配内置插件的替代实现，Loop、Context、Executor、ExecutionEnvironment 都可替换 | Pi 扩展上手即可用宿主的丰富接口。依赖 `ExtensionToolContext` 的扩展移植到 Smelter 要适配工具、Hook 和服务契约，换来替换整段运行时的自由 |
| 2. 状态权威与提交 | `Agent._state.messages` 是可变的运行中消息数组。`SessionManager` 持久化会话树，SDK 协调两侧 | `Session` 服务管理会话状态与提交。持久化使用追加式 Session Log v4，遵循预写顺序。先提交 `request` 再调模型，先提交 `assistant` 再调工具，逐条提交 `toolResult` 后继续。请求消息以 SHA-256 Blob 引用去重 | 会话首次打开要回放记录，运行中维护增量索引。磁盘同步增加延迟，同时保全实际输入、输出和运行决策。用户阅读的 Transcript 和下游使用的训练轨迹都是会话记录的投影 |
| 3. 取消与中断恢复 | 在已开始的串行工具返回后取消的情形，循环还会进入一次带已取消信号的模型流。消息转换会为孤立工具调用合成错误结果以满足提供方协议 | 当前可落盘的结果提交后收束为 `cancelled`，后续模型调用数为零。下一次推进前，把仍未确认的调用补成带 `interrupted` 状态的结果并落盘 | 取消信号能阻止新的动作，已经启动的外部副作用仍可能发生。重启恢复会明确留下未知结果，调用方据此决定是否人工核对 |
| 4. 输出 `length` 截断 | 当响应带工具调用时，批次生成错误结果，通常可进下一轮。该批次中的工具也会被拦住 | 先提交被截断的助手响应；若剩余预算允许且未超续跑次数上限（默认最多 2 次，可设为 0 关闭），对可能截断的工具调用补错误回执且不执行，再经尾部观察受控续跑；否则止损于 `limited/output_limit` | 兼顾大输出截断恢复与安全底线：绝不执行半截工具调用，也不无限重试烧预算 |
| 5. 工具并发 | 默认并行，可选择串行 | CLI 默认装配 `concurrentExecutorPlugin`。只有 `effects.readOnly` 与 `effects.concurrencySafe` 都成立的调用参与并发，写工具形成串行屏障。可用 `--replace executor=...` 换成其他执行器 | 顺序和副作用更容易追溯。只有声明充分且通过所装 Hook 规则的调用才能并发，第三方工具还要准确声明 effect |
| 6. 上下文修改与缓存 | 可以动态修改启用工具，并通过 `transformContext` 改写请求投影 | 运行时区分静态前缀 `staticPrefix`、已提交消息 `committedMessages` 和尾部观察 `tailObservations`。减重插件按来源冻结首次投影，后续观察进尾部，改写旧历史须过显式压缩边界 | 限制回合中对旧输入的静默重排，让连续请求更容易共享字节前缀。压缩会改写活动投影，实际缓存命中由提供方和请求序列决定 |

[Pi SDK 装配](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/core/sdk.ts) · [Pi 扩展加载器](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/core/extensions/loader.ts) · [Pi Agent 循环](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/agent/src/agent-loop.ts) · [Pi 消息转换](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/ai/src/api/transform-messages.ts) · [Smelter Kernel](../packages/kernel/src/index.ts) · [Loop](../packages/core/src/loop.ts) · [Session](../packages/core/src/session.ts) · [Session Log](../packages/core/src/session-log.ts) · [Context](../packages/core/src/context.ts)

Pi 的 `steer` 将运行中收到的新指令排到当前轮结束后，`followUp` 在循环本应停止时派发后续工作。Smelter 的 `loop.supplement()` 先把运行中收到的补充保存为 `supplement`，后续主请求用 `supplementIds` 标明消费了哪些补充，方便续接时恢复尚未消费的输入。辅助模型响应 `aux-response`（auxiliary model response）关联原请求，主对话另由 `message` 记录。 [Pi Steering and Follow-up](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/agent/README.md#steering-and-follow-up) · [Smelter Loop](../packages/core/src/loop.ts) · [压缩请求与响应](../packages/core/src/loop.ts#L137-L175)

缓存保护的收益可以看具体请求。一次对照中，两组各有 80 次请求，动态状态从 system 移到消息尾部后，输入 token 加权命中率从 29.63% 升至 97.64%。两组完整交付评分均为 `Q=0`。这组结果适用于该次请求序列，可用公开样例复核相邻请求究竟在哪个字节分开。 [前缀缓存对照](../benchmarks/01-prefix-cache-delivery/README.md)

## 三、Smelter 的能力包与应用

1. **Super Agent。** 父任务可派生有独立上下文的 Subagent。`RunScope` 携带运行身份、取消信号、执行环境和可选的根任务 `BudgetLedger`，子调用沿用根预算与取消范围。并发执行器把只读工作排在写屏障之间。Speculative（speculative tool execution）可预跑同时声明 `readOnly` 和 `speculative` 的工具，命中时复核依赖版本和参数。 [Super Agent 入口](../packs/super-agent/src/index.ts) · [Speculative](../packs/super-agent/src/speculative.ts) · [s07](learn/s07-concurrency-and-subagents.md)
2. **分支与交接。** CLI 内置的 `/fork` 派生有新会话标识的 Session Log，`/handoff` 生成供人或后继 Agent 阅读的交接材料。OpenAI Agents SDK 的 handoff 则通过 `transfer_to_*` 一类工具在当前运行中转移控制权。 [分支](../packs/super-agent/src/branching.ts) · [交接](../packs/super-agent/src/handoff.ts) · [OpenAI Agents SDK Handoffs](https://openai.github.io/openai-agents-python/handoffs/)
3. **执行环境与可恢复审批。** Host 的文件和命令访问受宿主权限约束。Worktree 将 Git 工作目录分开，Shell 仍以宿主权限运行。Docker 的容器边界覆盖经 `ExecutionEnvironment` 接口转交的文件读写和命令执行。启动时用 `docker inspect` 核对用户、挂载、网络和硬化选项。策略可将单次工具调用挂起为 `ApprovalCheckpoint`，续跑时验证调用绑定并重走其余门禁。 [Docker 接口实现](../packs/sandbox-security/src/docker-environment.ts#L329-L370) · [s02](learn/s02-tools-and-environments.md) · [s03](learn/s03-hooks-and-checkpoints.md)
4. **MCP 与 CaMeL-inspired 能力约束。** Pi 内置 MCP，也支持延迟声明工具。Smelter 通过 `McpServerNamesToken` 发布已配置的服务名，工具调用进入共同的策略链。CaMeL 守门插件合并来源标记时取并集，合并允许汇点时取交集。`propagateControlFlow: true` 在整个会话保留污点，`propagateControlFlow: "run"` 将传播限定为同一 `runId`。跨 run 显式传入的 `valueRef` 始终受 `CapabilityLedger` 约束。单主模型下，默认规则无法拦截不带引用句柄的明文外带。 [Pi MCP](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/mcp.md) · [MCP 客户端](../packs/ecosystem/src/mcp-client.ts) · [CaMeL 实现](../packs/sandbox-security/src/camel.ts) · [CaMeL 论文](https://arxiv.org/abs/2503.18813) · [s09](learn/s09-mcp-and-camel.md)
5. **结构化判断与模型路由。** HTTP Judge 从有限选项中返回标签，可用于分类、筛选和路由。Jev 成本对照记录了用该模式判断浏览动作的结果。`local_http_judge.py` 默认运行确定性规则，约 25 ms 是本地端点对短输入和有限选项执行单次判断的延迟目标。路由器持久化选择，续接复用快照。监控把观察追加到尾部，启用预算时辅助调用使用根账本。 [Judge 与 Router](../packs/judge-router/src/index.ts) · [本地 Judge 示例](../bridges/python/examples/local_http_judge.py) · [Jev 成本与交付](../benchmarks/02-jev-cost-vs-delivery/README.md) · [s08](learn/s08-judge-and-router.md)
6. **常驻 Personal Agent。** Gateway 的路由会话 ID 对应日志文件名，日志头的 `header.sessionId` 是独立 UUID。Gateway 的会话池按路由会话 ID 复用 App，默认使用 `vllm` 回环端点 `http://127.0.0.1:8000/v1` 和 `checkpoint` 审批。Personal 包提供 HMAC Webhook 与 Heartbeat／Cron，定时任务预筛可用本地规则或计入根预算的 Judge。Scheduler 用 `job-skipped`、`job-deferred` 和 `job-failed` 区分跳过、延后和失败。身份、项目知识、情景摘要和准入记录分层存放，更新可回查来源。 [Gateway 会话池](../apps/gateway/src/session-pool.ts) · [模型预设](../packages/models/src/openai-compat.ts) · [Scheduler](../packs/personal/src/scheduler.ts) · [s05](learn/s05-skills-and-memory.md) · [s10](learn/s10-personal-gateway-and-cron.md)
7. **受控演化。** `EvolutionStore` 用 `selectionHash` 比较并交换当前选择，采用记录绑定候选的 `versionHash`。`evolutionPlugin` 以 `evolution-pins` 按会话固定 Skill 和 Prompt，旧 v3 的 `configuration.forge` 由历史读取器处理。ProgramSkill 将只读工具宏或 Docker 执行环境中的脚本作为版本化资产，依赖等条件失配时进入回退路径。有界 RSI 在轮数和根预算约束下生成、运行并双评候选，交付评估由调用方提供。 [Evolution](../packs/evolution/src/evolution.ts) · [历史读取器](../packages/core/src/session-log-reader.ts) · [ProgramSkill](../packs/evolution/src/adapters.ts) · [s11](learn/s11-bounded-evolution-and-rsi.md)
8. **长上下文检索。** LCM-inspired 摘要 DAG 用内容寻址节点保留原文或子节点的来源指针。`contextSearchPlugin` 注册只读的 `search_context`，以关键词、正则或分段检视会话记录与 UTF-8 文本工件，受分页、字节、分段深度和正则时间约束。RLM 论文描述的是将长输入放进外部环境并用程序检视和递归调用模型的推理范式。 [长上下文插件](../packs/ecosystem/src/long-context.ts) · [LCM 论文](https://arxiv.org/abs/2605.04050) · [RLM 论文](https://arxiv.org/abs/2512.24601)
9. **会话检查器与训练轨迹。** `smelter-inspect` 从保存的请求重建消息，在规范化的消息序列中定位相邻请求间的首个变化字节。零依赖的 `session_log.py` 用 `--trajectories` 或 `export_trajectories()` 基于首个主请求系统消息与已提交消息导出逐 run 的 ChatML 轨迹，适合离线分析或 SFT 预处理；构建 verl 的 token-in/token-out `AgentLoopOutput` 仍需保留原始 rollout token ID 与逐请求上下文。 [前缀比较](../apps/inspect/src/analyzer.ts#L147-L192) · [Python 读取器](../bridges/python/session_log.py) · [s12](learn/s12-inspector-and-trajectories.md)

## 四、怎么选

- **直接用 Pi。** 你想当天用上终端编码助手，需要成熟的提供方登录、主题、Pi 扩展生态、RPC 或现成的交互会话树。已有依赖 `ExtensionAPI` 的工具包时，Pi 是最短路径。
- **用 Smelter 装一个 Harness。** 你要替换执行循环或工具执行环境，要对进程崩溃、审批续接、并发副作用、根预算或缓存投影写出可验证的契约，或要把同一份 Session Log 接到 Gateway、Inspect 和后训练流程。你将负责为自己的宿主选择并装配所需能力包。

想从代码看清这些边界，可以从 [课程 s01](learn/s01-kernel-and-loop.md) 读起，先跟着一条请求走完三次提交。需要按层定位服务时，打开 [架构全景](architecture-panorama.md)。
