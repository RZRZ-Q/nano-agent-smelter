# s04 · KV Prefix Cache 与历史压缩

[s01](s01-kernel-and-loop.md) › [s02](s02-tools-and-environments.md) › [s03](s03-hooks-and-checkpoints.md) › **[ s04 ]** | [s05](s05-skills-and-memory.md) › [s06](s06-models-and-budget.md) › [s07](s07-concurrency-and-subagents.md) › [s08](s08-judge-and-router.md) | [s09](s09-mcp-and-camel.md) › [s10](s10-personal-gateway-and-cron.md) › [s11](s11-bounded-evolution-and-rsi.md) › [s12](s12-inspector-and-trajectories.md)

[课程总纲](README.md)

> *前缀保持稳定，压缩保留原文。*
>
> **Harness 层** · L2 标准运行时，请求组装、活动投影与历史回读。

## 问题

一个任务读了大段测试日志，下一轮只需要结果摘要和精确的失败行。若每轮都把当前时间、测试状态和目录提醒拼到 `systemPrompt` 开头，后面的消息即使字节相同，也可能失去原本可复用的缓存前缀。若再把旧工具结果直接替换成占位符，调试时连原来的失败行都找不到。

一直携带原始日志也有代价。输入窗口固定，压缩必须腾出实际可用空间，并保住当前目标和最近一组相互对应的工具调用与结果。

## 解决方案

把模型看到的输入分成三段。一个配置版本内，系统提示和工具定义在组装时确定。连续请求沿用已提交消息的当前投影，新观察排在末尾。

```text
request A  [ 静态前缀 ][ 已提交消息 A           ][ 尾部观察 A ]
request B  [ 静态前缀 ][ 已提交消息 A ][ 新消息 ][ 尾部观察 B ]
            <--------- common prefix, if encoded identically -------->

explicit compaction
optional old summary + original range --> compact model
                                              |
                                    validate net reduction
                                              |
                          [compaction record] + retained originals
                                              |
                                        next projection

read_history ------------------------------------> original messages
```

| 区域 | 数据从哪里来 | 何时变化 |
| --- | --- | --- |
| 静态前缀 | 配置中的系统提示和工具定义，可含启动时注册的静态贡献 | 应用提交新的配置版本时 |
| 已提交消息 | 会话日志中的消息按当前投影排列，可含已提交的摘要 | 新消息追加，或显式提交压缩记录时生成新的投影 |
| 尾部观察 | `tailContext` 实时返回的观察和记录来源 | 每次请求组装时 |

连续请求共享的稳定部分越长，端点越有机会复用 KV Prefix Cache。实际命中还取决于提供方、编码和缓存策略，需从用量里的缓存读取 token 核对。尾部 Hook 拿到历史和观察副本，返回内容只会被追加到尾部。见 [Hook 调用](../../packages/core/src/hooks.ts#L74-L91)。

Anthropic 适配器在非空系统提示、最后一项工具声明，以及最后一条已提交消息的最后一个可标记块上设置 `cache_control: { type: "ephemeral" }`。最后一个断点跳过 `[尾部观察]` 消息和所选消息中的 `thinking`、`redacted_thinking` 块。相邻同角色消息合并前就已加标记，所以工具结果或普通用户消息与尾部观察合并时，标记仍留在已提交块上。如果所选消息没有可标记块，就省略消息断点。后续请求会回传带签名的 `thinking` 和 `redacted_thinking`，推理参数见 [s06](s06-models-and-budget.md)。 [Messages 编码](../../packages/models/src/anthropic-compat.ts#L19-L73)

当静态前缀、已提交消息与尾部观察组合后的估算输入超过输入预算时，运行时自动触发压缩。也可通过 `/compact` 主动触发。输入预算为模型窗口减最大输出，再减向上取整的 5% 窗口余量。压缩后尾部观察再次加入并复核整段输入，仍超限时会提示缩小输入或尾部观察。 [输入预算](../../packages/core/src/context.ts#L52-L59) · [尾部观察检查](../../packages/core/src/context.ts#L102-L128) · [自动与手动压缩触发](../../packages/core/src/context.ts#L146-L162)

窗口估算对结构化图片按张加 2,000 token，只把图片类型和 MIME 类型计入序列化字节数。主模型请求保留完整图片，启用账本的协议适配器另按每张 5,000 token 做保守预留。估算通过后，上游仍可能以 HTTP 400 拒绝超窗请求。存在旧历史时，单次主循环执行最多尝试一次强制压缩。成功后将压缩记为 `auto`，用新的投影重试。再次超窗时会报告错误。 [图片估算](../../packages/core/src/context.ts#L22-L36) · [费用预留](s06-models-and-budget.md) · [超窗识别](../../packages/core/src/context.ts#L11-L15) · [压缩与重试](../../packages/core/src/loop.ts#L296-L331)

运行中补充先写入 `supplement` 记录，在下一次主模型请求前提交为用户消息，随后与其他已提交消息一起投影。[接收补充](../../packages/core/src/loop.ts#L485-L498) · [追加用户消息](../../packages/core/src/loop.ts#L125-L136) · [纳入主模型请求](../../packages/core/src/loop.ts#L299-L318)

## 源码拆解

### 组装顺序就在数组里

静态区域在第一个元素，已提交消息的当前投影紧跟其后。存在尾部观察时，将其打包为最后一条消息。请求记录也会保留相关 Hook 所有者和尾部观察，便于事后检查实际投给模型的内容。

[`packages/core/src/context.ts`](../../packages/core/src/context.ts#L38-L50)

```ts
export function contextMessages(assembly: ContextAssembly): Message[] {
  const messages: Message[] = [
    { role: "system", content: assembly.staticPrefix, toolsAdded: assembly.tools, timestamp: 0 },
    ...assembly.committedMessages,
  ];
  if (assembly.tailObservations.length) {
    messages.push({
      role: "user", timestamp: 0,
      content: `[尾部观察]\n${JSON.stringify(assembly.tailObservations.map(({ owner, source, text }) => ({ owner, source, text })))}`,
    });
  }
  return messages;
}
```

### 检查净缩减，再提交新的历史投影

压缩只选旧历史中可截断的区间，切点会保留完整工具批次。候选投影保留当前目标及受保护的补充消息，包括本次被拒请求刚消费的旧 run 补充原文。当前目标之后最新的工具批次会完整保留。更早的批次可以整体进入摘要。旧摘要与新选中的历史一起送给压缩角色，其中历史、目标和补充里的图片只携带类型、MIME 类型和 Base64 长度。 [切点计算](../../packages/core/src/context-history.ts#L25-L36) · [补充保护](../../packages/core/src/context-history.ts#L3-L23) · [图片占位](../../packages/core/src/context.ts#L17-L20) · [构造压缩请求](../../packages/core/src/context.ts#L202-L232)

[`packages/core/src/context.ts`](../../packages/core/src/context.ts#L240-L257)

```ts
          const preservedUserMessages = supplements.filter(index => index < firstRetainedMessage);
          const candidate: CompactionRecord = {
            type: "compaction", runId: scope.runId, callId,
            ...(previous ? { previousCallId: previous.callId } : {}), fromMessage, firstRetainedMessage,
            ...(goal >= 0 && goal < firstRetainedMessage ? { preservedUserMessage: goal } : {}),
            ...(preservedUserMessages.length ? { preservedUserMessages } : {}),
            summary, reason, tokensBefore, tokensAfter: 0, timestamp: Date.now(),
          };
          const projected = assemblyFor(configuration, projectContext(raw, candidate), projectionVersion + 1);
          candidate.tokensAfter = estimateTokens(contextMessages(projected));
          if (candidate.tokensAfter >= tokensBefore || candidate.tokensAfter > budget) {
            throw new ContextLimitError(`compaction_insufficient: 摘要后估算 ${candidate.tokensAfter}，摘要前 ${tokensBefore}，预算 ${budget}`);
          }
          const prepared = await collectTail(projected, scope, remainingRequests, extraTailObservations);
          assertWithinBudget(contextMessages(prepared), budget);
          scope.signal.throwIfAborted();
          await session.appendCompaction(candidate);
          return prepared;
```

估算保留内容时，运行时会计入摘要前的历史回读提示。压缩模型会收到目标篇幅，取实际可腾空间与输出上限两者较小值的一半。首稿被端点标记为 `length` 时，将目标篇幅减半并要求最多三句，重试一次，两次请求分别留痕并计入同一根任务预算。

`tokensAfter` 必须小于 `tokensBefore`，且不能超过当前输入预算。候选加上尾部观察仍要通过预算检查，才会追加 `compaction` 记录。若摘要太长或请求失败，原始消息仍可供审阅，已有投影仍然有效。压缩调用也会留下自己的 `request` 和 `aux-response`。见[压缩调用](../../packages/core/src/loop.ts#L137-L175)。

### 用 read_history 对照原话和原始工具输出

投影中的摘要会给出切点之前的原始消息下标范围。模型可以用只读工具 `read_history` 访问当前会话的原始消息。它按零起始下标取一组消息，再对该组的 JSONL 文本分页。组内续读用 `next_offset` 和同一组参数，读完本组再用 `next_message`，将偏移归零。每页正文受 32 KiB 上限约束，偏移使用 UTF-16。[摘要提示](../../packages/core/src/context-history.ts#L58-L73) · [回读工具](../../packages/core/src/context.ts#L264-L307)

例如摘要写了“旧测试有一条失败”，可以按原始消息下标回读那条 `toolResult` 并核对失败文本。原消息及其下标来自会话日志，项目当前文件可能已经变化。

## 与 Pi 本体 / Claude Code 的惯例与取舍

| 观察点 | Pi 本体 | Claude Code | nano-agent-smelter |
| --- | --- | --- | --- |
| 运行期组装 | 支持 `transformContext` 和启动前调整提示内容。 [Agent 循环](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/agent/src/agent-loop.ts) [扩展事件](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/extensions.md) | 按会话加载项目指令、记忆和按需技能，也可能补充系统提醒。 [上下文窗口](https://code.claude.com/docs/en/how-claude-code-works#the-context-window) | 运行期观察固定在尾部，便于对照连续请求的公共前缀 |
| 压缩触发 | 提供 `/compact`，自动阈值按窗口减去预留 token 计算。 [压缩文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/compaction.md) | 自动生成摘要，也支持带聚焦指令的 `/compact`。 [上下文满时](https://code.claude.com/docs/en/how-claude-code-works#when-context-fills-up) | 提交前校验历史投影的净缩减和最终输入预算 |
| 压缩后的原文 | 追加带 `firstKeptEntryId` 的压缩条目，用摘要和保留条目重建上下文。 [压缩文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/compaction.md) | 会话以 JSONL 保存，压缩后的模型上下文会遗漏部分早期细节。 [会话与上下文](https://code.claude.com/docs/en/how-claude-code-works) | 压缩记录指向原始消息范围，模型可用 `read_history` 分页核验 |

## 动手试一试

以下命令从仓库根目录运行。安装、构建和模型端点设置见[课程总纲](README.md)。

### 运行零 API 测试

```sh
node --test --test-name-pattern='自动与手动压缩净缩减' packages/core/test/context-hooks-tools.test.mjs
```

测试分别跑自动和手动路径。观察断言中的 `tokensAfter < tokensBefore`、原始消息快照相等，以及跨页回读保留 BOM 与多字节字符。两个子测试应通过。

### 用同一个 CLI 会话观察投影版本

这一步会请求已配置的模型。先生成可读的日志，为压缩留出足够的旧历史。第一次请求应调用 `read`，后面的短请求会成为新的当前目标。如果模型配置使用了 `--base-url` 或 `--api-key-env`，每次续接都沿用这些选项。

```sh
mkdir -p tmp/learn-s04
node --input-type=module <<'JS' > tmp/learn-s04/log.txt
for (let i = 1; i <= 60; i++) console.log(`record ${i} sample local test output`);
console.log("HISTORY_MARKER=warm-cache");
JS
node apps/cli/dist/main.js --cwd tmp/learn-s04 \
  --session session.jsonl --max-requests 6 \
  --prompt '调用 read 完整读取 log.txt，只复述最后一行。'
node apps/cli/dist/main.js --cwd tmp/learn-s04 \
  --resume session.jsonl --prompt '接下来请只回复“进入下一阶段”，无需读文件。'
printf '%s\n' '/context' '/compact 保留日志的最后一行' '/context' | \
  node apps/cli/dist/main.js --cwd tmp/learn-s04 \
    --resume session.jsonl --plain
```

两次 `/context` 之间成功提交压缩时，投影版本会上升，估算输入 token 会减少，原始消息数保持不变。若摘要生成失败或未腾出空间，CLI 会给出对应诊断，投影版本保持原值。可以先查第一次调用的会话日志，确认模型确实读取了日志。

还可以续接同一会话，要求模型用 `read_history` 取回第一次读取的工具结果，并引用 `HISTORY_MARKER=warm-cache`。在会话日志中检查 `toolResult` 的原文和下标，才能确认模型确实完成了回读。

下一章使用同样的尾部区域加载目录规则、项目记忆和需要时才展开的 Skill。

[下一章 · Skills 与文件记忆](s05-skills-and-memory.md)
