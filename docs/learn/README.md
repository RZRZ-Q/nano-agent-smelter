# 12 课读懂 Agent Harness

> 模型根据观察决定下一步。Harness 让每一步可执行、可约束、可追溯。

**Agency 来自模型，可靠性与边界来自 Harness。** 模型看到工具结果后，选择继续读文件、运行检查，或结束任务。Harness 提供工具和观察，负责权限、落盘、取消和计量。固定流程适合执行已知步骤。面对需要根据新证据改变行动的任务，把下一步交给模型，同时保留 Harness 的硬边界。

比如查一次构建失败。固定脚本按顺序读取日志和配置，然后生成摘要。把同一任务交给 Agent，模型可以在发现配置缺失时去读配置，在发现编译错误时跳到对应源码，也可以在现有证据足够时停下。两种方式都能用模型写摘要。区别出现在日志返回以后，谁选择下一项动作。

## 一条循环

```text
用户目标
   |
   v
投影当前上下文 --> [落盘 request] --> 请求模型
   ^                                    |
   |                                    v
   |                             [落盘 assistant]
   |                                    |
   |                        +-----------+------------+
   |                        |                        |
   |                      有工具调用              结束或受限
   |                        |
   |                  校验参数和权限 ---待审批--> 持久化断点
   |                        |
   +-- [逐条落盘 toolResult] <-- 执行工具
```

工具结果进入下一次模型请求。任何一步遇到取消、限制或失败，都由循环记录明确的终态。后面的课沿着这条执行链加机制。[核心循环](../../packages/core/src/loop.ts)

## 四层熔炉

`Session` 是运行时会话服务。会话日志是只追加的预写式日志，在 TypeScript 中由 `SessionLog` 和 `SessionRecord` 表示。`Transcript` 是供人阅读的对话视图，`trajectory` 是供训练管线使用的导出。

```text
L4  应用          apps/cli · apps/gateway · apps/inspect
       |          将服务拼成终端、常驻宿主或只读会话检查器
       v
L3  能力包        packs/*
       |          组合并发、子代理、策略、模型路由与演化
       v
L2  标准运行时    packages/{core,models,resources,tools}
       |          提供执行循环、会话服务、模型、资源和工具协议
       v
L1  微内核        packages/kernel
                  按依赖装配插件，逆序回收服务

会话日志 (v4) -------------------> bridges/python
                                  读取事件并导出训练轨迹
```

应用可以直接装配下层服务，能力包通过 Token 和 Hook 使用运行时契约。 [四层架构与源码导览](../architecture-panorama.md)

## 课程目录

| 课 | 读完动手验证的机制 | 本课格言 |
| --- | --- | --- |
| [s01 · 微内核与持久化循环](s01-kernel-and-loop.md) | 插件平权、三次提交、中断恢复 | 先落盘，再前进一步。 |
| [s02 · 标准工具与执行环境](s02-tools-and-environments.md) | 四个基础工具、Host／Git Worktree／Docker | 工具决定做什么，执行环境决定在哪做。 |
| [s03 · Hooks、策略与审批断点](s03-hooks-and-checkpoints.md) | 工具门禁、策略即代码、重启续审 | 停在动作之前，凭原调用继续。 |
| [s04 · KV Prefix Cache 与历史压缩](s04-kv-cache-and-compaction.md) | 上下文三区、Anthropic 缓存断点、超窗压缩 | 前缀保持稳定，压缩保留原文。 |
| [s05 · 技能与文件记忆](s05-skills-and-memory.md) | 目录发现、正文按需、四层文件记忆 | 让模型先看到目录，用到哪份再打开哪份。 |
| [s06 · 模型角色与根任务预算](s06-models-and-budget.md) | 双协议 SSE、七种角色、预算预留与 HTTP 重试 | 请求发出去之前，先给它在总预算里留位置。 |
| [s07 · 并发与子 Agent](s07-concurrency-and-subagents.md) | CLI 默认只读并发、子 Agent 级联取消、分支和交接 | 并发可以改变完成时间，提交仍遵守原来的顺序。 |
| [s08 · 结构化判断与模型路由](s08-judge-and-router.md) | HTTP Judge、固定路由选择、尾部观察 | 把候选写清楚，让判断只返回一个选项。 |
| [s09 · MCP 渐进发现与 CaMeL 能力边界](s09-mcp-and-camel.md) | 外部工具发现、stdio 环境白名单、按 run 隔离的控制流 | 目录按需查，工具按真名审。 |
| [s10 · 个人网关与定时任务](s10-personal-gateway-and-cron.md) | 会话池、签名 Webhook、定时任务预筛 | 入口可以有多个，会话只有一个写入者。 |
| [s11 · 有界演化与 RSI](s11-bounded-evolution-and-rsi.md) | 哈希 CAS、资产固定、双评估与退化 | 候选先验收，下一代才继承。 |
| [s12 · 会话检查器与训练轨迹](s12-inspector-and-trajectories.md) | Inspect 请求校验、字节级前缀差异、逐 run 轨迹导出 | 缓存看字节，训练看轨迹。 |

## 两条动手路径

### 离线验证，0 元 0 Key

在仓库根目录，使用 Node.js 22.19+ 和 Python 3.10+。首次安装依赖需要访问 npm registry。安装并构建后，每课的定向测试可以离线运行。

```sh
npm ci
npm run build
node --test packages/kernel/test/kernel.test.mjs packages/core/test/loop-executor.test.mjs
```

上面两份测试就是 s01 的起点。测试用受控模型回复驱动真实代码，模型 API 调用数为零。后续每课都有对应测试和完成线。需要看整仓结果时再运行 `npm test` 和 `npm run test:python`。Python 测试包含与构建产物对齐的计量断言。

### 接真实模型，生成一份自己的会话日志

以下命令从仓库根目录运行。给练习专用的会话和用户资源留一块目录。

```sh
mkdir -p tmp/learn
export SMELTER_HOME="$PWD/tmp/learn/home"
```

任选一个已启动的端点。把对应的模型环境变量设为端点实际提供的模型 ID，使用支持工具调用的模型。CLI 默认使用 `openai-compat`。以下每组选项都能独立运行。在同一终端继续本课程时，保留当前所选端点的环境变量。

**vLLM 本地端点**（预设地址 `http://127.0.0.1:8000/v1`）

```sh
unset SMELTER_BASE_URL
export SMELTER_PROVIDER=vllm
export SMELTER_MODEL="$VLLM_MODEL"
node apps/cli/dist/main.js --session tmp/learn/vllm.jsonl \
  --prompt "用 read 读取 README.md，给出项目定位，并引用一行原文。"
```

**Ollama 本地端点**（OpenAI 兼容接口）

```sh
export SMELTER_PROVIDER=openai-compat
export SMELTER_BASE_URL=http://127.0.0.1:11434/v1
export SMELTER_MODEL="$OLLAMA_MODEL"
node apps/cli/dist/main.js --session tmp/learn/ollama.jsonl \
  --prompt "用 read 读取 README.md，给出项目定位，并引用一行原文。"
```

**OpenAI 云端预设**（先在终端环境中准备 `OPENAI_API_KEY`）

```sh
unset SMELTER_BASE_URL
export SMELTER_PROVIDER=openai-compat
export SMELTER_MODEL="$OPENAI_MODEL"
node apps/cli/dist/main.js --session tmp/learn/openai.jsonl \
  --prompt "用 read 读取 README.md，给出项目定位，并引用一行原文。"
```

自定义云端服务可用 `--base-url` 指定端点，再用 `--api-key-env <变量名>` 选择鉴权变量。练习里用 `--resume` 续接现有会话，重做首次运行时换一个新的 `--session` 文件名。真实推理的文本和工具选择由模型决定，行为断言以离线测试为准。检查请求或导出轨迹时，可使用公开样例或上面生成的会话日志。

课程体例致敬 [Learn Claude Code](https://github.com/shareAI-lab/learn-claude-code)。熟悉 Pi 的读者可以先查 [Pi 本体对照](../vs-pi.md)，再从 [s01](s01-kernel-and-loop.md) 跟着源码走一遍。
