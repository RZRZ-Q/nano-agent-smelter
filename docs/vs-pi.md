# 与 Pi 本体的深度对照：一致惯例、架构取舍与熔炉增量

Pi 是 Smelter 的直接思想源头之一。Pi 提供一个以个人终端编码为入口的极简 Agent Harness，内置完整的 `ExtensionAPI`、主题和登录管理。Smelter 直接复用 `@earendil-works/pi-tui`，用 DSH 风格的平权微内核装配运行时和能力包，提供一个可拆解、可替换的白盒 Agent Harness。 [Pi 项目说明（v1.0.2）](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/README.md) · [Smelter CLI 依赖](../apps/cli/package.json)

Pi 的常规终端入口把子代理和计划模式留给扩展。隔离可由宿主环境或扩展提供，常驻应用可通过 RPC 或 TypeScript SDK 组装。Smelter 把这些选择下沉到可替换的执行域和可选应用。 [Pi 隔离部署](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/containerization.md) · [Pi SDK](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/sdk.md)

下文的 Pi 本体指 `@earendil-works/pi-coding-agent`、`pi-agent-core` 和 `pi-ai`，源码基准为发布提交 `cd32f772`（v1.0.2）。Claude Code 仅作为公开交互和资源惯例的参照。

## 一、沿用熟悉的日常操作

把任务交给模型、从原工作目录续接、按需读技能、用四个基础工具操作文件和终端，这些习惯可以直接带过来。迁移脚本时，尤其留意会话定位和模型名解析。 [Pi CLI 文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/cli.md) · [Claude Code CLI 参考](https://code.claude.com/docs/en/cli-reference) · [Smelter 参数解析](../apps/cli/src/config.ts)

| 日常任务 | Pi 本体与 Claude Code | Smelter |
| --- | --- | --- |
| 交给模型一条任务 | `pi "任务"`、`claude "任务"` 带初始提示进入交互，两者均可用 `-p/--print` 单次输出 | `smelter "任务"` 提交一次后退出。用 `-p/--print` 明确要求单次执行，`--prompt "任务"` 仍可用 |
| 从标准输入读取 | Pi 读取管道输入。Claude Code 常用 `cat file \| claude -p "分析"` | `smelter --prompt -` 显式将标准输入读作一条提示 |
| 续接与临时会话 | `-c/--continue` 续接最近会话。Pi 的 `-r/--resume` 打开选择器，Claude Code 可传会话 ID 或名称。Pi 用 `--no-session` 临时运行 | `-c/--continue` 续接当前工作目录最近的会话，`-r/--resume <路径>` 接指定 Journal。`--no-session` 把会话日志留在内存，已启用的工具仍可操作磁盘 |
| 选模型 | Pi 的 `--model provider/id` 可带提供方，Claude Code 的 `--model` 接别名或模型 ID | `-m/--model provider/model` 接受已识别的提供方前缀。也可用 `--provider` 加 `--model` 分开传入 |
| 设置系统提示词 | 两者都提供 `--system-prompt` 与 `--append-system-prompt` | `--system-prompt` 与 `--system` 同义，`--append-system-prompt` 追加内容。它们在会话配置阶段组装静态前缀 |
| 加载扩展和选择工具 | Pi 有 `-e/--extension`、`-t/--tools`、`--no-tools`。Claude Code 用 `--plugin-dir` 等入口，工具选择有自己的权限模型 | `-e/--extension` 与 `--plugin` 同义，加载导出 Smelter `Plugin` 的 JavaScript 模块。`-t/--tools` 接逗号分隔名称，`--no-tools` 关闭工具 |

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
| Skills 发现 | Pi 扫描 `~/.pi/agent/skills`、项目 `.pi/skills`，也支持共享的 `.agents/skills`。Claude Code 约定 `.claude/skills` | 用户侧兼容 `~/.agents/skills`、`~/.pi/agent/skills` 和 `~/.smelter/skills`，项目侧兼容 `.claude/skills`、`.pi/skills`、`.agents/skills` 和 `.smelter/skills` |
| 渐进披露 | Pi 把名称、描述和路径放进 `<available_skills>`，正文等模型按需读取 | `<available_skills>` 包住 JSON 元数据索引。选中的 `SKILL.md` 由 `read` 取回正文。按 Agent Skills 规范写的目录可跨宿主复用 |
| 基础斜杠命令 | Pi 提供 `/session`、`/compact`、`/quit` 等，扩展可以注册命令。Claude Code 也沿用斜杠入口 | `/help` 列出当前装配命令。会话和运行可用 `/session`、`/compact`、`/context`、`/usage`、`/plugins`。审批用 `/pending`、`/approve`、`/reject`。退出用 `/quit` 或 `/exit` |
| 能力包命令 | Pi 自带 `/fork`，从旧的用户消息位置派生会话。Pi 扩展可以提供自己的交接和记忆命令 | 装入相应包后，Super Agent 提供 `/fork`、`/handoff`，Personal 提供 `/memory`，Evolution 提供 `/forge`、`/feedback`、`/rollback` |

[Pi 规则发现](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/configuration.md#context-files) · [Pi Skills](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/skills.md) · [Agent Skills 规范](https://agentskills.io/specification) · [Claude Code 记忆](https://code.claude.com/docs/en/memory) · [Pi 命令](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/slash-commands.md) · [Smelter 资源](../packages/resources/src/index.ts) · [Smelter 命令装配](../apps/cli/src/composition.ts)

## 二、核心运行时的六项取舍

| 边界 | Pi 本体 | Smelter | 取舍与代价 |
| --- | --- | --- | --- |
| 1. 扩展与装配 | `ExtensionAPI` 提供工具、命令、会话事件、UI 等宿主接口，Jiti 加载 TypeScript 扩展。`createAgentSession()` 接受资源、会话等组件注入，SDK 内组装固定的 `Agent` 和 `AgentSession` | 151 行、零依赖的 `kernel` 只管 Token、依赖、服务发布和回收。CLI 的 `--replace` 装配内置服务的替代实现，Loop、Context、Executor、Domain 都可替换 | Pi 扩展上手即可用宿主的丰富接口。依赖 `ExtensionToolContext` 的扩展移植到 Smelter 要适配工具、Hook 和服务契约，换来替换整段运行时的自由 |
| 2. 状态权威与提交 | `Agent._state.messages` 是可变的运行中消息数组。`SessionManager` 持久化会话树，SDK 协调两侧 | 追加式 Journal v4 是持久化权威。先提交 `request` 再调模型，先提交 `assistant` 再调工具，逐条提交 `toolResult` 后继续。请求消息以 SHA-256 Blob 引用去重 | 运行中维护增量索引，普通查找为常数时间，无需每次重扫旧 Journal。校验仍按本条载荷工作，首次打开会回放记录。磁盘同步增加延迟，Journal 也会保存实际输入、输出和决策轨迹 |
| 3. 取消与中断恢复 | 在已开始的串行工具返回后取消的情形，循环还会进入一次带已取消信号的模型流。消息转换会为孤立工具调用合成错误结果以满足提供方协议 | 当前可落盘的结果提交后收束为 `cancelled`，后续模型调用数为零。下一次推进前，把仍未确认的调用补成带 `interrupted` 状态的结果并落盘 | 取消信号能阻止新的动作，已经启动的外部副作用仍可能发生。重启恢复会明确留下未知结果，调用方据此决定是否人工核对 |
| 4. 输出 `length` 截断 | 当响应带工具调用时，批次生成错误结果，通常可进下一轮。该批次中的工具也会被拦住 | 提交被截断的助手响应，直接结束于 `limited/output_limit`，即使半截参数刚好能解析也走同一分支 | 把续跑决策交给调用方或外层策略。调用方需要处理这一终态并明确选择下一步 |
| 5. 工具并发 | 默认并行，可选择串行 | 标准执行器默认串行。装入 Super Agent 并发执行器后，只有 `effects.readOnly` 与 `effects.concurrencySafe` 都成立的调用参与并发，写工具形成串行屏障 | 顺序和副作用更容易追溯。只有声明充分且通过所装 Hook 规则的批次才能并发，第三方工具还要准确申报 effect |
| 6. 上下文修改与缓存 | 可以动态修改启用工具，保留工具声明变更，并通过 `transformContext` 改写请求投影 | 运行时区分静态前缀 `staticPrefix`、已提交历史 `committedMessages` 和尾部动态观察 `tailObservations`。减重插件按来源冻结首次投影，后续观察进尾部，改写旧历史须过显式压缩边界 | 牺牲回合中静默重排旧输入的自由，让连续请求更容易共享字节前缀。压缩会改写活动投影，真正的缓存命中仍由提供方和请求序列决定 |

[Pi SDK 装配](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/core/sdk.ts) · [Pi 扩展加载器](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/core/extensions/loader.ts) · [Pi Agent 循环](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/agent/src/agent-loop.ts) · [Pi 消息转换](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/ai/src/api/transform-messages.ts) · [Smelter Kernel](../packages/kernel/src/index.ts) · [Loop](../packages/core/src/loop.ts) · [Journal](../packages/core/src/journal.ts) · [Context](../packages/core/src/context.ts)

缓存保护的收益可以看具体请求。一次对照中，两组各有 80 次请求，动态状态从 system 移到消息尾部后，输入 token 加权命中率从 29.63% 升至 97.64%。两组完整交付评分均为 `Q=0`。这组结果适用于该次请求序列，可用公开样例复核相邻请求究竟在哪个字节分开。 [前缀缓存对照](../benchmarks/01-prefix-cache-delivery/README.md)

## 三、熔炉补进来的七种能力

1. **Super Agent。** 父任务可派生有独立上下文的 Subagent，共用一个根预算账本并传递取消信号。并发执行器把只读工作排在写屏障之间。`/fork` 派生可独立使用的 Journal，`/handoff` 导出可交接的上下文。受控投机仅预跑显式声明的只读工具，命中时复核依赖版本及参数。 [Super Agent 入口](../packs/super-agent/src/index.ts) · [s07](learn/s07-concurrency-and-subagents.md)
2. **三档执行域与可恢复审批。** Host 在宿主侧运行，Worktree 分开 Git 工作目录，Docker 域核对 `docker inspect` 读回的实际用户、挂载、网络和硬化选项。Worktree 的隔离范围是协作目录。策略可把单次高危动作变成 `ApprovalCheckpoint`，续接时校验其绑定并重走其余门禁。 [执行域与审批](../packs/sandbox-security/src/index.ts) · [s02](learn/s02-tools-and-domains.md) · [s03](learn/s03-hooks-and-checkpoints.md)
3. **CaMeL 能力与污点。** 外部结果的来源标记经工具数据流求并集，能力约束按交集合并。工具接不受信数据时，执行前还要满足能力门禁。Pi 也内置了 MCP 与延迟发现，Smelter 的增量在于本地与远端工具可沿同一策略链约束调用。 [Pi MCP](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/mcp.md) · [CaMeL](../packs/sandbox-security/src/camel.ts) · [s09](learn/s09-mcp-and-camel.md)
4. **Jev/Laya 窄语义判断与冻结路由。** 把分类、筛选等有限标签问题交给 HTTP Judge，模板以 25 ms 为延迟目标。语义路由在选定配置后持久化选择，续接复用快照。监控把观察追加到尾部，辅助调用可用根账本计量。 [Judge 与 Router 入口](../packs/judge-router/src/index.ts) · [窄判断成本与交付](../benchmarks/02-jev-cost-vs-delivery/README.md) · [s08](learn/s08-narrow-judge-and-router.md)
5. **常驻 Personal Agent。** Gateway 的会话池按会话维持 App，Personal 包提供 HMAC Webhook 通道和 Heartbeat／Cron 调度。规则筛掉无事可做的触发，语义预过滤如用 Judge 则仍记账。身份、项目知识、情景摘要、准入记录分层放在文件里，更新可回查来源。 [Gateway 入口](../apps/gateway/src/index.ts) · [Personal 入口](../packs/personal/src/index.ts) · [s05](learn/s05-skills-and-memory.md) · [s10](learn/s10-personal-gateway-and-cron.md)
6. **受控演化。** `EvolutionStore` 用 `selectionHash` 比较并交换当前选择，采用记录绑定候选的 `versionHash`。Forge 按会话固定资产，程序技能条件失配时进入退化路径。有界 RSI 在限定轮数与根账本下生成、运行并双评候选，交付评估由调用方提供。 [Evolution 入口](../packs/evolution/src/index.ts) · [s11](learn/s11-bounded-evolution-and-rsi.md)
7. **显微镜与后训练桥。** 零框架的 `smelter-inspect` 从真实请求重建消息和首个变化字节。零依赖 Python 读取器读取同一份 Journal，可导出给 `verl` 等后训练管线预处理的轨迹。奖励、筛选和训练配置由下游提供。 [Inspect 入口](../apps/inspect/src/index.ts) · [Python 读取器](../bridges/python/nano_journal.py) · [s12](learn/s12-microscope-and-verl.md)

## 四、怎么选

- **直接用 Pi。** 你想当天用上终端编码助手，需要成熟的提供方登录、主题、Pi 扩展生态、RPC 或现成的交互会话树。已有依赖 `ExtensionAPI` 的工具包时，Pi 是最短路径。
- **用 Smelter 装一个 Harness。** 你要替换执行循环或工具域，要对进程崩溃、审批续接、并发副作用、根预算或缓存投影写出可验证的契约，或要把同一 Journal 接到 Gateway、Inspect 和后训练流程。你将负责为自己的宿主选择并装配所需能力包。

想从代码看清这些边界，可以从 [课程 s01](learn/s01-kernel-and-loop.md) 读起，先跟着一条请求走完三次提交。需要按层定位服务时，打开 [架构全景](architecture-panorama.md)。
