# s06 · 模型角色与根任务预算

[s01](s01-kernel-and-loop.md) › [s02](s02-tools-and-environments.md) › [s03](s03-hooks-and-checkpoints.md) › [s04](s04-kv-cache-and-compaction.md) | [s05](s05-skills-and-memory.md) › **[ s06 ]** › [s07](s07-concurrency-and-subagents.md) › [s08](s08-judge-and-router.md) | [s09](s09-mcp-and-camel.md) › [s10](s10-personal-gateway-and-cron.md) › [s11](s11-bounded-evolution-and-rsi.md) › [s12](s12-inspector-and-trajectories.md)

[课程总纲](README.md)

> *请求发出去之前，先给它在总预算里留位置。*
>
> **Harness 层** · L2 标准运行时，模型协议、七角色模型组与根任务计量。

## 问题

主模型正在修改一个报表，子 Agent 读测试，压缩器准备再总结一次历史。任务的请求预算还剩一次。如果三个调用都先查询余额，再各自向服务端发请求，即使每次检查都通过，总请求数也会超出上限。

协议差异也会放大问题。OpenAI 兼容服务可能在最后一个 chunk 才发 usage。Anthropic Messages 在 `message_start` 发输入计量，在后续 `message_delta` 发累计输出计量。一段流有文字和工具调用，仍可能缺少用量。此时能看到模型响应，预算却无法据此结算。

## 解决方案

```text
lead / subagent / compact / vision / router / judge / evolution
                           |
        [caller] --> [ModelGroup + registry] --> [SSE adapter or pack client]
                                                        |
rootTaskId ----> [BudgetLedger queue] <----- check + reserve
                         ^                              |
                         |                     send request + consume stream
                         +---------- settle or mark unsettled
```

### 两种 SSE 协议

| 适配器 | 发送 | 聚合与结束 |
| --- | --- | --- |
| [OpenAI 兼容](../../packages/models/src/openai-compat.ts) | POST `/chat/completions`，开启流与 `include_usage` | 拼接文本、推理内容和工具参数片段，保留可用的计量字段。用 `[DONE]` 或有效停止原因判定流结束。 |
| [Anthropic 兼容](../../packages/models/src/anthropic-compat.ts) | POST `/v1/messages`，系统提示和工具结果按 Messages 协议编码 | 按内容块索引拼接增量，以 `message_stop` 收束。输出用量取 `message_delta`，可识别缓存读写。 |

OpenAI 兼容适配器为 `o1`、`o3`、`o4`、`gpt-5` 系列使用 `max_completion_tokens`。向官方主机 `api.openai.com` 发送 `openai-compat` 请求时，显式配置 `thinking` 也会选用该字段。`openai-compat` 在为上述系列或 `gpt-6` 系列启用 `thinking` 时发送 `reasoning_effort`，其中 `max` 映射为 `high`。 [OpenAI 请求编码](../../packages/models/src/openai-compat.ts#L104-L139)

Anthropic 适配器将 `ephemeral` 缓存断点标在非空系统提示、最后一项工具声明，以及最后一条已提交消息的最后一个非推理块。它先定位断点，再合并相邻同角色消息，`[尾部观察]` 即使与工具结果合并也排在断点之后。[Anthropic 消息编码](../../packages/models/src/anthropic-compat.ts#L19-L73)

配置 `low`、`medium`、`high` 或 `max` 时，适配器为匹配的新款 Claude Opus、Sonnet 模型启用 adaptive thinking，档位直接传给 `output_config.effort`。旧款模型在有效输出上限至少为 2,048 token 时启用 Extended Thinking。`budget_tokens` 取对应的 1,024、4,096、8,192 或 16,384 与输出上限减 1,024 两者中的较小值。响应按块收集推理、签名和不透明数据。后续随历史和工具结果回传时，优先将含 `redactedData` 的块编码为 `redacted_thinking`，其余推理块仅在带签名时编码为 `thinking`。 [推理预算](../../packages/models/src/anthropic-compat.ts#L5-L6) · [启用条件](../../packages/models/src/anthropic-compat.ts#L95-L109) · [流式收集](../../packages/models/src/anthropic-compat.ts#L136-L169) · [回传编码](../../packages/models/src/anthropic-compat.ts#L37-L47)

底层共用原生 `fetch` 和 SSE 读流。调用方收到连续文本，结束时得到统一的 assistant 内容块和计量。父任务取消会传进请求和读流，清理等待有上限。

HTTP 429、503、529 可触发自动重试，默认最多两次，沿用同一个 `callId` 和预算预留。有效的 `Retry-After`（整数秒或 HTTP 日期）超过 5 秒时直接返回该 HTTP 错误。缺少有效指示时，从 250 毫秒起指数退避，最多等 5 秒。最终 HTTP 错误最多读取 4,096 字节正文，优先取 JSON 错误消息，清理控制字符后保留至多 500 个 UTF-16 代码单元。正文读取失败时仍报告 HTTP 状态。 [错误正文](../../packages/models/src/compat.ts#L131-L164) · [重试状态与等待](../../packages/models/src/compat.ts#L166-L177) · [请求与读流](../../packages/models/src/compat.ts#L271-L322)

### 七角色模型组

`ModelGroup` 连接角色与 `modelRef`。注册表再把 `modelRef` 关联到真实模型 ID、端点和输入输出额度。角色按需安装，使用该角色的调用会要求能解析相应配置。默认 CLI 将 `lead` 与 `compact` 配到同一模型，并把 `compact` 的 `thinking` 默认设为 `"off"`，避免推理 token 挤占摘要输出额度。

CLI 通过 `packages/models` 的声明式模型目录（支持 `SMELTER_MODEL_CATALOG` 覆盖）按提供方、模型前缀和思考档位确定窗口与单次输出上限。例如 DeepSeek 的 `deepseek-flash` 与 `deepseek-v4-pro` 默认使用 1,000,000 窗口和 65,536 输出（`--thinking off` 为 8,192，`--thinking xhigh` 为 131,072），Claude 4、GPT-5/o3、Qwen3、豆包与 OpenRouter 透传模型也各有对应默认值；未知模型与本地预设保持 32,768 / 4,096 基线。手动缩窗时，缺省输出最多占窗口的四分之一，简写的 `--budget` 也使用最终选定的输出上限。[模型能力目录](../../packages/models/src/catalog.ts) · [模型额度](../../apps/cli/src/config.ts#L247-L266) · [预算配置](../../apps/cli/src/config.ts#L268-L282)

| 角色 | 负责的调用 |
| --- | --- |
| `lead` | 主循环推理与工具选择 |
| `subagent` | 委派出去的子任务 |
| `compact` | 历史压缩 |
| `vision` | 视觉或浏览器观察 |
| `router` | 路由决策 |
| `judge` | 在受限候选中作判断 |
| `evolution` | 生成或改进候选资产 |

能力包也可直接调用专用端点。比如 [s08](s08-judge-and-router.md) 的 HTTP Judge 用自己的协议，绑定到根预算时仍以相同的账本登记。

### 原子预留与诚实计量

账本按 `rootTaskId` 隔离。每笔预留在同一队列里读余额、检查请求数和预估费用、持久化记录，再登记占用。网络请求在队列之外发出，所以同一任务的多个调用可以并行在途。结算也经过队列。发出前取消，可以释放预留。请求发出后若计量无法确认，账本保留未结算占用，并冻结对应的根任务预算。

视觉输入使用两套估算。窗口检查对结构化图片每张加 2,000 token。兼容适配器做费用预留时，将去掉图片 Base64 数据后的请求载荷字节数除以二并向上取整，再加每张 5,000 token。这部分以模型窗口为上限，再加 2,048 token 的余量。传给主模型的图片保留完整数据，结算使用有效的响应计量。 [窗口估算](../../packages/core/src/context.ts#L22-L36) · [请求与图片预留](../../packages/models/src/compat.ts#L223-L265) · [响应结算](../../packages/models/src/compat.ts#L324-L337)

如果所有已发尝试均以 HTTP 400、401、403、404、413、422、429、503 或 529 拒绝，适配器按零 token、零费用结算，并保留该次请求计数。HTTP 500、502、504、网络断连或流中断等计费不明的错误会冻结根账本。因此，`429 → 400 context_length_exceeded` 后仍可在剩余额度内尝试一次强制压缩，再用新投影重试。压缩和重新发起的模型请求各自占用请求额度。 [拒绝状态](../../packages/models/src/compat.ts#L166-L167) · [预算更新](../../packages/models/src/compat.ts#L346-L356) · [超窗识别](../../packages/core/src/context.ts#L11-L15) · [压缩与重试](../../packages/core/src/loop.ts#L296-L331)

token、缓存明细与费用各自独立判定。`metering.cache` 区分 `"reported"` 与 `"unknown"`，只有缓存明细可核实的回复才计入缓存命中率（见 [s12](s12-inspector-and-trajectories.md)）；费用来源有 `api-reported`、`catalog-estimate`、`explicit-zero`、`unknown` 四种。一个本地端点的费率明确为零时，费用可以已知，同时 token 仍可能因为响应遗漏而未知。有费率的端点优先按 `endpointRef:modelRef` 匹配，换端点后要重新确认费率。

## 源码拆解

下面是一次预留的临界区。下一笔操作必须等这笔检查、持久化和登记完成，才能读取新的占用状态。CLI 启用预算时，`persist` 通过 `session.appendBudget` 把预算记录追加到会话日志。[预算插件装配](../../apps/cli/src/composition.ts#L285) · [账本持久化接口](../../packages/models/src/budget.ts#L364-L377)

[packages/models/src/budget.ts](../../packages/models/src/budget.ts#L312-L342)

```ts
    reserve(input) {
      return enqueue(async () => {
        const root = getRoot(roots, input.key.rootTaskId);
        const { calls } = root;
        const { state: current, occupiedExact } = readStateWithExact([root], policy);
        if (current.overrun) throw new TaskBudgetLimitError("task_budget_overrun：实际费用或 token 超出预留");
        if (current.frozen) throw new TaskBudgetLimitError("task_budget_unsettled：预算账本已冻结，仍有预留或写入待确认");
        const id = callId(input.key);
        if (calls.has(id)) throw new TaskBudgetLimitError(`task_budget_duplicate：调用已预留 ${input.key.callId}`);
        if (current.requests >= policy.maxRequests) throw new TaskBudgetLimitError("task_budget_requests：请求额度已耗尽");
        if (!isTokenCount(input.inputTokens) || !isTokenCount(input.outputTokens) || input.outputTokens === 0
          || input.outputTokens > policy.maxOutputTokens) {
          throw new TaskBudgetLimitError("task_budget_tokens：输入或输出预留超出合同");
        }
        if (!isAmount(input.usd) || compareDecimal(addDecimal(occupiedExact, toDecimal(input.usd)), toDecimal(policy.maxUsd)) > 0) {
          throw new TaskBudgetLimitError("task_budget_usd：余额不足以预留本次请求");
        }
        const record: BudgetReservationRecord = {
          ...input, key: { ...input.key }, type: "budget-reservation", timestamp: Date.now(),
        };
        try {
          await options.persist?.(record);
        } catch (error) {
          // 写入失败时，无法确定预留是否已经进入会话日志。
          root.reservationWriteFailed = true;
          throw error;
        }
        calls.set(id, { reservation: record });
        return record;
      });
    },
```

比如预算还剩一次请求。A 登记后，B 读到的请求数已经包含 A，即使 A 的 SSE 流刚开始。预留写入失败时，账本冻结该根任务。用同一份会话日志续接时，已有预留和结算也会被重放。

主任务和子任务在请求尾部看到还可使用多少次模型调用，数字包含本次。循环同时受本轮次数和根任务账本约束时，显示两者中较小的余额。自动压缩后会重新读取余额。这条观察只随当前请求发送，之前提交的历史保持原样。

## 与 Pi 本体 / Claude Code 的惯例与取舍

| 机制 | Pi 本体 | Claude Code | Smelter |
| --- | --- | --- | --- |
| 选择端点 | `models.json` 声明兼容端点，协议差异也可由扩展处理。 [模型文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/models.md) | 提供模型别名、默认值和云平台接入。 [模型配置](https://code.claude.com/docs/en/model-config) | 注册表分开声明适配器、模型 ID 和角色。 |
| 模型分工 | `/model` 与 `/thinking` 选择当前主模型与推理等级。 [模型文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/models.md) | 子 Agent 可继承父模型或声明自己的模型。 [子 Agent 文档](https://code.claude.com/docs/en/sub-agents) | 模型组按调用角色查找，定义七种角色。 |
| 计量与限制 | 模型配置可声明兼容端点的输入、输出与缓存价格。 [模型文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/models.md) | Print 模式提供 `--max-budget-usd` 限制。 [CLI 文档](https://code.claude.com/docs/en/cli-reference) | 根任务按调用原子预留，保留在途额度与计量来源供复核。 |

## 动手试一试

构建后运行已有零模型 API 测试。它们用可控的响应检查两种协议、缓存断点、签名回传、HTTP 重试和缺失用量，并复现两个子任务争抢最后一个预留槽的情况。

```sh
node --test packages/models/test/adapters-registry.test.mjs packages/models/test/budget-usage.test.mjs
```

连上本地 vLLM 后，用默认回环地址和显式零费率预设跑一次实际请求。`SMELTER_MODEL` 取服务端已加载的模型 ID。其他端点可按[课程总纲](README.md)配置，启用预算时需要对应端点的费率。

```sh
mkdir -p tmp
lab=$(mktemp -d "$PWD/tmp/learn-s06.XXXXXX")
node apps/cli/dist/main.js --provider vllm --base-url http://127.0.0.1:8000/v1 \
  --model "$SMELTER_MODEL" --session "$lab/session.jsonl" \
  --budget maxUsd=0,maxRequests=1 --prompt '只回复 OK，不调用工具。'
python3 bridges/python/session_log.py "$lab/session.jsonl" --usage
```

支持实报用量的服务会留下 `budget-reservation` 和 `budget-settlement`，用量按 `lead` 汇总。端点没有提供业务费用而使用该预设时，费用来源为 `explicit-zero`。若缺失 token 用量，检查 `unknownUsage` 和会话日志中没有配成对的预留记录。

下一章用并发工具和子 Agent 扩大同一根任务的执行面，见 [s07 · 并发与子 Agent](s07-concurrency-and-subagents.md)。
