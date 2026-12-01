# nano-agent-smelter

[English](README.md)

一个追求 nanoGPT 级可读性的白盒 Agent Harness 熔炉。它把 Pi 的上下文可塑性与 DSH 的插件平权、可逆生命周期结合起来。内置与外部插件遵循同一套依赖、安装与卸载契约。Super Agent、Personal Agent、Jev/Laya 窄判断、CaMeL、受限演化、MCP 与浏览器能力都按需装配。可以用 Web 显微镜检查 Agent 实际提交的事件，也可以用 Python 读取同一份 Journal。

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

应用可以直接装配任一更低层。Python 桥通过落盘的 Journal 接入。

| 层级 | 职责 | 依赖边界 |
| --- | --- | --- |
| [微内核](packages/kernel) | 约 150 行，提供 `Token`、`Plugin`、`requires`、`provide`、`defer`、`boot` 和 `close` | 零运行时依赖。模型、会话和工具类型由运行时定义。 |
| [运行时](packages) | `core` 定义通用契约、Journal 与执行循环。 `models`、`resources` 和 `tools` 实现模型适配、资源加载与工具执行。 | `core` 依赖微内核，并向运行时实现与能力包提供通用契约。 |
| [能力包](packs) | [Super Agent](packs/super-agent)、[Personal Agent](packs/personal)、[Jev/Laya](packs/judge-router)、[CaMeL 与沙箱](packs/sandbox-security)、[受限演化](packs/evolution)、[MCP 与浏览器](packs/ecosystem) | 通过运行时服务与 Hook 装配，策略与插件事件归各能力包所有。 |
| [应用](apps) | 终端 UI 和 CLI、HTTP Gateway、只读 Web 显微镜 | 选择并装配上层入口所需的服务和能力包。 |

上下文分为静态前缀、不可变的已提交历史、尾部动态观察。压缩只改变活动上下文投影，原始历史仍保存在 Journal 中。执行循环先落盘请求再调用模型，先落盘模型响应再执行工具，工具结果逐条落盘后才继续。配置任务预算后，纳入预算的嵌套调用共同使用根任务账本。Token、API 实报费用、目录估算、显式零费率和未知值都有各自的计量口径。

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

vLLM 预设使用 `http://127.0.0.1:8000/v1`。Ollama 使用其 OpenAI 兼容端点。接其他兼容端点时，用 `--base-url` 指定地址，需要鉴权时再用 `--api-key-env` 指定环境变量名。续接会话、装配插件和运行限制请见 CLI 的 `--help`。

### Gateway 与 Web 显微镜

从仓库根目录在两个终端分别启动。Gateway 控制台在 `http://127.0.0.1:3000/`，Inspect 在 `http://127.0.0.1:3100/`。

```sh
node apps/gateway/dist/main.js --host 127.0.0.1 --port 3000 --provider vllm --model "$VLLM_MODEL"
node apps/inspect/dist/main.js benchmarks/01-prefix-cache-delivery/stable-prefix.jsonl --port 3100
```

`smelter-inspect` 接受单个 Journal 或目录。读取单个 Journal 时加 `--json`，可直接输出分析结果。

### Python 读取器与桥接模板

```sh
python3 bridges/python/nano_journal.py session.jsonl
python3 bridges/python/nano_journal.py session.jsonl --usage
python3 bridges/python/nano_journal.py session.jsonl --verl
```

[读取器](bridges/python/nano_journal.py) 支持 v1、v2（`source-report-v1`）、v3 和 v4，全程以只读方式打开文件。它能用 blob 还原 v4 请求、投影活动上下文，并为每个 run 导出一条 ChatML 风格轨迹，供 verl、SFT 或 RL 管线预处理。Python 调用时可用 `include_aux=True` 保留辅助调用及其计量。`--usage` 沿用 TypeScript 的字段名，每条轨迹另在 `usage.totals` 汇总 token。缓存命中率以已知的缓存读取 token 为分子，以未缓存输入、缓存读取与缓存写入 token 之和为分母。

将 [MCP stdio 模板](bridges/python/examples/mcp_server_template.py) 装配到提供 `ToolsToken` 的应用。在 CLI 中试用时，将下面的配置保存为仓库根目录的 `python-mcp.mjs`，在任一 CLI 示例后追加 `--plugin ./python-mcp.mjs`。两个只读工具分别接收数值数组（`stats_summary`）和算术表达式（`eval_expression`）。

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

在回环地址启动 [HTTP Judge 模板](bridges/python/examples/http_judge_25ms_template.py)，再把对应插件加入应用装配。

```sh
python3 bridges/python/examples/http_judge_25ms_template.py --port 8765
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

默认端点只运行确定性规则，模型调用数为零。`create_server(judge=...)` 可以接入遵循同一协议的模型回调，计量和输出上限按该后端配置。模板名中的 25 ms 是延迟目标。

## 三组实证

| 实证 | 观察 | 交付边界 |
| --- | --- | --- |
| [前缀缓存与交付](benchmarks/01-prefix-cache-delivery/) | 一次对照中，两组各 80 次请求，命中率从 29.63% 升至 97.64%。 | 两组均为 `Q=0`。缓存复用改善了尝试成本，交付仍依赖工具正确性和独立验真。 |
| [Jev 成本与交付](benchmarks/02-jev-cost-vs-delivery/) | 在不同基线及样本范围的配对对照中，窄判断的端到端成本降幅约为 16% 至 53%。 | 较大的一组对照中，Jev 交付 5/6，Luna 交付 6/6。Jev 未完成的任务缺少运行内的来源证据。 |
| [受限演化与评测误判](benchmarks/03-bounded-evolution-anti-hype/) | 在 N3 阶段，下一轮生成实际读入上一轮 2,483 字节的完整策略。 | 评测正则把合规表述误判为失败，影响了后续反馈。用独立双评估和程序化交付门禁分别核实继承与质量。 |

每个目录都写明了样例可复核的内容，以及历史对照数字的统计口径。

## 深入文档

- [12 课渐进式 Agent Harness 工程课程](docs/learn/README.md)
- [与 Pi 本体的深度对照](docs/vs-pi.md)
- [架构全景与一下午读穿源码导览](docs/architecture-panorama.md)
- [v2 全能力熔炉架构设计 RFC](docs/v2-rfc.md)
- [初代原型深度审计、18 项缺陷闭环与验证台账](docs/v1-audit-and-closure.md)

## 开源协议

本项目采用 [MIT](LICENSE) 协议。Pi 组件、YAML 解析库和内置浏览器子集的许可见 [第三方声明](THIRD_PARTY_NOTICES.md)。
