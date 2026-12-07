# nano-agent-smelter

[English](README.md)

一个追求 nanoGPT 级可读性的白盒 Agent Harness 熔炉。它把 Pi 的上下文可塑性与 DSH 的插件平权、可逆生命周期结合起来。内置与外部插件遵循同一套依赖、安装与卸载契约。Super Agent、Personal Agent、结构化判断与模型路由、受 CaMeL 启发的策略检查、有界演化、MCP 与浏览器能力都按需装配。

## 架构

```text
apps/                           CLI · Gateway · Inspect
  ↓
packs/                          扩展能力与策略
  ↓
packages/{core,models,resources,tools}
  ↓
packages/kernel                 插件生命周期
```

应用可以直接装配任一更低层。`Session` 是运行时会话服务。会话日志是只追加的预写式日志，在 TypeScript 中由 `SessionLog` 和 `SessionRecord` 表示。`Transcript` 是供人阅读的对话视图，`trajectory` 是供训练管线使用的轨迹导出。

| 层级 | 职责 | 依赖边界 |
| --- | --- | --- |
| [微内核](packages/kernel) | 175 行，按序启动，`whenReady` 组中的插件在所需 Token 就绪后安装，关闭时逆序回收 | 零运行时依赖。模型、会话和工具类型由运行时定义。 |
| [运行时](packages) | `core` 定义通用契约、会话日志与执行循环。`models`、`resources` 和 `tools` 实现模型适配、资源加载与工具执行。 | `core` 依赖微内核，并向运行时实现与能力包提供通用契约。 |
| [能力包](packs) | [Super Agent](packs/super-agent)、[Personal Agent](packs/personal)、[结构化判断与模型路由](packs/judge-router)、[执行环境与策略](packs/sandbox-security)、[有界演化](packs/evolution)、[MCP 与浏览器](packs/ecosystem) | 通过运行时服务与 Hook 装配，策略与插件事件归各能力包所有。 |
| [应用](apps) | 终端 UI 和 CLI、HTTP Gateway、只读会话检查器 | 选择并装配上层入口所需的服务和能力包。 |

上下文分为静态前缀、已提交消息和尾部观察。压缩只改变活动上下文投影，原始消息仍保存在会话日志中。执行循环先落盘请求再调用模型，先落盘模型响应再执行工具，工具结果逐条落盘后才继续。配置任务预算后，纳入预算的嵌套调用共同使用根任务账本。Token、API 实报费用、目录估算、显式零费率和未知值都有各自的计量口径。

工具可使用三种执行环境。Host 使用宿主权限。Git Worktree 提供独立的 Git checkout，Shell 仍使用宿主权限。Docker 将经 `ExecutionEnvironment` 接口执行的操作隔离在容器内。

## 快速上手

使用 Node.js 22.19+ 和 Python 3.10+。Python 桥只依赖标准库。

```sh
npm ci
npm run build
npm test
npm run test:python
```

测试套件不调用外部模型 API。Python 套件使用构建后的 TypeScript 实现核对计量结果。

### CLI 接模型

将模型变量设为端点实际提供的模型 ID。使用托管端点时，按提供方导出 `OPENAI_API_KEY`、`DEEPSEEK_API_KEY` 或 `ANTHROPIC_API_KEY`。以下命令会发起真实模型请求。

```sh
node apps/cli/dist/main.js --provider openai-compat --model "$OPENAI_MODEL" --session session.jsonl --prompt "列出顶层模块。"
node apps/cli/dist/main.js --provider deepseek --model "$DEEPSEEK_MODEL" --prompt "概述这个仓库。"
node apps/cli/dist/main.js --provider vllm --model "$VLLM_MODEL" --prompt "列出顶层模块。"
node apps/cli/dist/main.js --provider openai-compat --base-url http://127.0.0.1:11434/v1 --model "$OLLAMA_MODEL" --prompt "列出顶层模块。"
node apps/cli/dist/main.js --provider anthropic-compat --model "$ANTHROPIC_MODEL" --prompt "概述这个仓库。"
```

CLI 默认使用 `openai-compat`。vLLM 预设使用 `http://127.0.0.1:8000/v1`。Ollama 使用其 OpenAI 兼容端点。接其他兼容端点时，用 `--base-url` 指定地址，需要鉴权时再用 `--api-key-env` 指定环境变量名。

CLI 新会话默认不启用工具审批。使用 `--approval <deny|checkpoint>` 时，两种模式均放行宿主认定为只读的工具。MCP 服务端的只读注解需显式信任才会生效。对于其他调用，`deny` 拒绝执行，`checkpoint` 挂起待批。`--max-requests <N>` 限制单次运行的模型请求数，含压缩调用。用 `-e/--extension`（兼容 `--plugin`）加载插件，可用 `--replace model-registry=./model.mjs#factory` 替换内置插件。

CLI 默认装配 `concurrentExecutorPlugin`，允许声明并发安全的只读工具并行执行，写操作形成串行屏障。可用 `--replace executor=...` 替换。交互模式内置 `/fork` 和 `/handoff`，TUI 续接时显示活动上下文历史。`--plain` 交互生成期间按一次 `Ctrl-C` 会取消当前轮并回到输入提示符。 [CLI 装配](apps/cli/src/composition.ts) · [CLI 交互](apps/cli/src/cli.ts)

项目 Skill 推荐放在 `.agents/skills` 或 `.smelter/skills`。加载器校验 `name` 字段，目前接受与父目录不同的名称。Agent Skills 规范要求二者同名。 [Agent Skills 规范](https://agentskills.io/specification)

### Gateway 与会话检查器

从仓库根目录在两个终端分别启动。`smelter-gateway` 控制台在 `http://127.0.0.1:3000/`，会话检查器在 `http://127.0.0.1:3100/`。

```sh
node apps/gateway/dist/main.js --host 127.0.0.1 --port 3000 --provider vllm --model "$VLLM_MODEL"
node apps/inspect/dist/main.js benchmarks/01-prefix-cache-delivery/stable-prefix.jsonl --port 3100
```

Gateway 默认使用回环地址的 `vllm` 模型预设，工具审批默认为 `checkpoint`。外层 gateway session ID 是路由参数，对应日志文件名的主干。日志头 `header.sessionId` 是由会话日志另行生成的 UUID。

`smelter-inspect` 接受单个会话日志文件或目录。读取单个文件时加 `--json`，可直接输出分析结果。监听非回环地址须同时传入 `--allow-non-loopback` 和由可见 ASCII 字符组成的 `--auth-token <令牌>`。HTTP 未加密，跨网络访问请使用 HTTPS 反向代理或加密隧道。配置令牌后，`/api` 和 `/api/*` 请求须携带 `Authorization: Bearer <令牌>`。服务器拒绝 `Sec-Fetch-Site` 为 `cross-site` 或 `same-site` 的请求。 [Inspect 服务](apps/inspect/src/server.ts)

### Python 读取器与桥接模板

```sh
python3 bridges/python/session_log.py session.jsonl
python3 bridges/python/session_log.py session.jsonl --usage
python3 bridges/python/session_log.py session.jsonl --trajectories
python3 bridges/python/session_log.py session.jsonl --request-trajectories
```

Python 读取器支持 v1、v2（`source-report-v1`）、v3 和 v4。`read_session_log` 只读打开文件，`parse_session_log` 解析文本。读取器能用 blob 还原 v4 请求并投影活动上下文。`--trajectories`（Python API 为 `export_trajectories`）基于每个 run 首个主请求的系统消息与已提交消息导出 ChatML 风格轨迹，适用于离线分析或 SFT 预处理；导出不含逐请求尾部观察、工具声明与原始 rollout token ID，构建 verl 精确的 token-in/token-out `AgentLoopOutput` 需保留原始 rollout token 序列，而非仅对导出 JSON 重新分词。Python 调用时可用 `include_aux=True` 保留辅助调用及其计量。`--usage` 沿用 TypeScript 的字段名，每条轨迹另在 `usage.totals` 汇总 token。缓存命中率以缓存读取 token 为分子，以未缓存输入、缓存读取与缓存写入 token 之和为分母。只有缓存明细可核实的回复参与命中率统计。缺失明细的回复仍累计已知 token。分母已知且非零时，端点明确报告的零命中计作 0%。 [Python 读取器](bridges/python/session_log.py)

将 MCP stdio 模板装配到提供 `ToolsToken` 的应用。在 CLI 中试用时，将下面的配置保存为仓库根目录的 `python-mcp.mjs`，在任一 CLI 示例后追加 `--extension ./python-mcp.mjs`。两个只读工具分别接收数值数组（`stats_summary`）和算术表达式（`eval_expression`）。下例的 `--tools` 白名单可写为 `mcp__python__stats_summary,mcp__python__eval_expression`。若在插件配置中设 `discovery: "deferred"`，白名单改用 `mcp_list_tools,mcp_call`。 [MCP stdio 模板](bridges/python/examples/mcp_server_template.py)

```ts
import { mcpClientPlugin } from "@smelter/pack-ecosystem";

export default mcpClientPlugin({
  servers: [{
    name: "python",
    transport: "stdio",
    command: "python3",
    args: ["bridges/python/examples/mcp_server_template.py"],
    allowTools: ["stats_summary", "eval_expression"],
  }],
});
```

在回环地址启动 HTTP Judge 模板，再把对应插件加入应用装配。 [HTTP Judge 模板](bridges/python/examples/local_http_judge.py)

```sh
python3 bridges/python/examples/local_http_judge.py --port 8765
```

```ts
import { httpJudgePlugin } from "@smelter/pack-judge-router";

const judge = httpJudgePlugin({
  protocol: "local-http",
  authMode: "none",
  url: "http://127.0.0.1:8765/judge",
  explicitZero: true,
});
```

默认端点只运行确定性规则，模型调用数为零。`create_server(judge=...)` 可以接入遵循同一协议的模型回调，计量和输出上限按该后端配置。25 ms 是本地单次结构化判断请求的低延迟目标，实际耗时取决于后端和负载。

## 实验与验收

Sphinx 和 Robot Framework 各取一道上游工单，每组使用同一 DeepSeek V4.1 Flash，最多 40 次请求。8 份补丁中，7 份通过了工单场景的独立验收，5 份还交付了在原代码上失败、修复后通过的回归测试。Smelter 默认 CLI 和自动 verifier 在两道题上的 4 份交付均满足这两项条件。[逐组结果与补丁](benchmarks/16-downstream-native-defaults/README.md)

双模块修复题中，Smelter、DSH、Pi 沿用各自原生配置，分别用了 26、25、35 次请求，三份最终补丁均通过全部 41 项独立检查。[DSH 与 Pi 对照](benchmarks/11-native-defaults/README.md) · [Smelter 默认配置与单项对照](benchmarks/12-configuration-attribution/README.md)

六个能力包均在 Docker 中跑过真实场景，五个通过了各自的交付验收。Evolution 跑完了候选选版和留出评测，三份独立文件中候选策略完整交付了两份，基线完成了三份。[能力包实测](benchmarks/14-live-capability-packs/README.md)

后续专项实测进一步验证了主动式例程与事件分诊跨重启闭环（25 次调用全项通过）、现役 Jev（`typesafe/jev-1.14-20261014`）接入根预算账本与 DeepSeek Flash 的 20 题盲判配对对照（双方均 20/20，Jev 费用低 67.75%、P95 延迟低 39.7%，`api-reported` 结算与紧预算拦截全部吻合），以及 Meta-RSI 配对对照（`fixed-improver` 经第 1 代拒收反馈后在第 2 代将外部盲测从 11/20 提至 14/20；`self-modifying` 门禁成功拦截被局部误判污染的 `P1` 并守住基线 11/20 未回退）。[主动式例程与分诊](benchmarks/17-proactive-routines-triage/README.md) · [Jev vs DeepSeek 盲判](benchmarks/18-jev-vs-deepseek-judge/README.md) · [Meta-RSI 配对实测](benchmarks/19-meta-rsi-paired/README.md) · [实验索引](benchmarks/README.md)

## 深入文档

- [12 课渐进式 Agent Harness 工程课程](docs/learn/README.md)
- [与 Pi 本体的深度对照](docs/vs-pi.md)
- [架构全景与一下午读穿源码导览](docs/architecture-panorama.md)
- [v2 全能力熔炉架构设计 RFC](docs/v2-rfc.md)
- [初代原型深度审计、18 项缺陷闭环与验证台账](docs/v1-audit-and-closure.md)
- [2026-12-07 优化升级方案与路线图](docs/2026-12-07-optimization-roadmap.md)

## 开源协议

本项目采用 [MIT](LICENSE) 协议。Pi 组件、YAML 解析库和内置浏览器子集的许可见 [第三方声明](THIRD_PARTY_NOTICES.md)。
