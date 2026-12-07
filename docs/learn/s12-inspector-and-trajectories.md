# s12 · 会话检查器与训练轨迹

[s01](s01-kernel-and-loop.md) › [s02](s02-tools-and-environments.md) › [s03](s03-hooks-and-checkpoints.md) › [s04](s04-kv-cache-and-compaction.md) | [s05](s05-skills-and-memory.md) › [s06](s06-models-and-budget.md) › [s07](s07-concurrency-and-subagents.md) › [s08](s08-judge-and-router.md) | [s09](s09-mcp-and-camel.md) › [s10](s10-personal-gateway-and-cron.md) › [s11](s11-bounded-evolution-and-rsi.md) › **[ s12 ]**

[课程总纲](README.md)

> *缓存看字节，训练看轨迹。*
>
> **Harness 层** · L4 应用与 Python 桥，可观测性、离线复盘与轨迹导出。

## 问题

有两次日志都显示模型重读了大段上下文。一次是系统提示被改写，一次是临时观察正常更新。
只看缓存命中率，无法指出从哪条消息开始分歧。只看界面里渲染的对话，又可能看不到请求真正带上的系统消息和临时观察。

同一份日志还要交给训练管线。若把整个对话转成一段文本，模型发起的工具调用和工具返回之间的引用就会丢失。
把辅助评估插进主轨迹则会混淆角色和计量。会话检查器（Inspector）和训练导出都从会话日志读取已提交的记录。

## 解决方案

会话日志（Session Log）采用只追加、先写入再执行的方式，发起模型调用前提交 `request`，执行工具前提交助手消息，继续运行前逐条提交工具结果。Session 服务提供运行时的提交与读取接口。Transcript 是从已提交消息投影出的对话，训练轨迹按 run 整理这些消息、工具调用与用量。

Session 加载或提交记录时递归冻结记录。读取 `snapshot()` 或 `records()` 会得到新的外层数组，里面复用已冻结的消息或记录。`activeContext()` 压缩时创建摘要消息，用 `slice` 取保留的历史后缀，复用其中已冻结的消息。 [加载与冻结](../../packages/core/src/session.ts#L36-L52) · [提交时冻结](../../packages/core/src/session.ts#L73-L85) · [读取接口](../../packages/core/src/session.ts#L126-L133) · [上下文投影](../../packages/core/src/context-history.ts#L65-L73)

```text
                Session Log v4
            +------------------+
            | request -> blobs |
            | message / usage  |
            | plugin events    |
            +---------+--------+
                      |
           +----------+------------+
           |                       |
           v                       v
       apps/inspect            session_log.py
           |                       |
    request messages         per-run projection
           |                       |
  stable JSON -> UTF-8       ChatML-style messages
           |                       |
   first differing byte      tool_calls + tool_call_id
   + cache token curve       + usage + outcome
           |                       |
    browser / JSON             verl preprocessing
```

1. **恢复请求**。v4 会话日志的 `request` 按顺序引用消息 Blob。Inspector 解引用得到请求消息。Python bridge 读取 v4 时校验 Blob 的 SHA-256。v1、v2 `source-report-v1` 和 v3 仍可用于只读检查和导出，CLI 续接要求 v4。 [Inspector 解引用](../../apps/inspect/src/analyzer.ts#L331-L353) · [Python 版本识别](../../bridges/python/session_log.py#L139-L148) · [Python Blob 校验](../../bridges/python/session_log.py#L156-L166) · [CLI 续接](../../apps/cli/src/composition.ts#L128-L134)
2. **定位分歧**。Inspector 把请求里的消息逐条作稳定 JSON 编码，对同角色的相邻请求求 UTF-8 共同前缀（避免穿插 `judge`、`compact` 等辅助请求冲散主循环前缀对照）。它同时展示分歧字节位置、消息索引和可读片段。报告保留比较请求的角色，以便识别主循环和 Judge、Router 等辅助请求。 [前缀编码](../../apps/inspect/src/analyzer.ts#L139-L152) · [字节差异](../../apps/inspect/src/analyzer.ts#L173-L192) · [同角色相邻请求对照](../../apps/inspect/src/analyzer.ts#L343-L353)
3. **保留工具对应关系**。`export_trajectories` 基于会话日志为每个 run 导出一条 ChatML 风格轨迹。助手消息的 `tool_calls[].id` 与工具消息的 `tool_call_id` 对应。默认导出主轨迹，Python API 的 `include_aux=True` 可以额外保留辅助调用及其计量。 [ChatML 消息](../../bridges/python/session_log.py#L673-L699) · [训练轨迹组装与计量](../../bridges/python/session_log.py#L748-L802) · [辅助调用](../../bridges/python/session_log.py#L803-L818)

Python bridge 对 v4 逐条校验。`message.id` 必须非空且在日志中唯一。`toolResult` 要与当前 run 工具批次内尚未提交结果的调用匹配 ID 和工具名，有待审批断点时须先完成决议。发出下一次模型请求或追加普通对话消息前，要补齐该批次的工具结果。审批参数按 JSON 类型严格匹配，每个断点 ID 只能挂起和决议各一次。补充只能写入活动 run，记录了待审批断点的 run 可在写入挂起的 `run-end` 前接收补充。`lead` 或 `subagent` 请求通过 `supplementIds` 按接收顺序消费已物化且未消费的补充，请求也须按相同顺序包含对应用户原文和时间戳。 [消息和批次校验](../../bridges/python/session_log.py#L181-L214) · [请求与补充校验](../../bridges/python/session_log.py#L215-L262) · [审批校验](../../bridges/python/session_log.py#L263-L302)

`prefixReuseRatio` 的分母是上一请求的编码字节数。API 命中率的分母是已知的未缓存输入、缓存读取、缓存写入 token 之和。Inspect 和 Python 轨迹按同一口径，只加总缓存明细可核实的请求。旧日志中的正读取或写入数可用，无法核实来源的零读写在曲线上留空。前缀字节对照可定位本地消息的分歧。 [前缀复用率](../../apps/inspect/src/analyzer.ts#L173-L192) · [命中率公式](../../apps/inspect/src/analyzer.ts#L256-L259) · [曲线数据](../../apps/inspect/src/analyzer.ts#L306-L317)

模型运行时也能按需读取旧记录。`packs/ecosystem/src/long-context.ts` 的 `contextSearchPlugin` 注册只读的 `search_context`，以关键词、正则或分段读会话日志和文本工件。工具限制每页扫描项数、返回字节数和分段深度，会话翻页沿用 `snapshot_end`。论文中的 Recursive Language Models（RLM）让模型在外部环境中检查上下文并递归调用语言模型。本仓库的检索接口提供有界读取。 [检索定义](../../packs/ecosystem/src/long-context.ts#L275-L304) · [分页实现](../../packs/ecosystem/src/long-context.ts#L331-L360)

Inspector 网页服务默认监听 `127.0.0.1`。绑定非回环地址时须同时传入 `--allow-non-loopback` 和由可见 ASCII 字符组成的 `--auth-token`。HTTP 未加密，跨网络访问请使用 HTTPS 反向代理或加密隧道。配置令牌后，`/api` 和 `/api/*` 要求 `Authorization: Bearer <令牌>`，网页可在收到 401 后输入令牌。所有路由都会拒绝 `Sec-Fetch-Site` 为 `cross-site` 或 `same-site` 的请求。 [CLI 选项](../../apps/inspect/src/main.ts#L8-L20) · [启动提示](../../apps/inspect/src/main.ts#L105-L109) · [监听与令牌](../../apps/inspect/src/server.ts#L126-L137) · [请求校验](../../apps/inspect/src/server.ts#L172-L184) · [网页令牌输入](../../apps/inspect/src/ui.ts#L735-L746)

## 源码拆解

### 求最长相同前缀

`stableJson` 排序对象键，消息顺序保持原样。每条消息单独编码并加换行，旧消息完全一致时，后面可以直接追加。
比较循环停在第一个不同的字节，再用上一请求中每条消息的编码长度定位消息下标。显示片段时会对齐 UTF-8 字符边界，因此报告偏移和高亮位置分别使用字节和显示字符口径。

[`apps/inspect/src/analyzer.ts`](../../apps/inspect/src/analyzer.ts#L173-L192)

```ts
function comparePrefixes(before: ReturnType<typeof prefix>, after: ReturnType<typeof prefix>): PrefixDiff {
  const limit = Math.min(before.bytes.length, after.bytes.length);
  let shared = 0;
  while (shared < limit && before.bytes[shared] === after.bytes[shared]) shared++;
  const diverged = shared < before.bytes.length;
  let messageIndex: number | null = null;
  if (diverged) {
    let end = 0;
    messageIndex = before.sizes.findIndex(size => (end += size) > shared);
  }
  const left = diverged ? snippet(before.bytes, shared) : undefined;
  const right = diverged ? snippet(after.bytes, shared) : undefined;
  return {
    before: before.request, after: after.request, sharedPrefixBytes: shared,
    prefixReuseRatio: shared / before.bytes.length,
    firstDivergenceOffset: diverged ? shared : null, divergedMessageIndex: messageIndex,
    beforeSnippet: left?.text ?? "", afterSnippet: right?.text ?? "",
    beforeSnippetOffset: left?.offset ?? null, afterSnippetOffset: right?.offset ?? null,
  };
}
```

### 把 run 组织成可消费的数据

导出先找主请求里实际使用的系统消息，再追加该 run 的已提交消息。
结果同时带有 `status`、`outcome`、用量和工具调用清单。辅助调用根据选项单独挂在 `auxiliary`，里面可看到角色、请求消息、响应或错误。
下游预处理可以按 run 状态与任务验收结果筛选，也可以依据 `tool_call_id` 检查一轮工具结果是否齐全。

[`bridges/python/session_log.py`](../../bridges/python/session_log.py#L793-L819)

```python
        cache = [value["cacheUsage"] for value in usage["roles"].values()]
        cache_read = sum(value["cacheRead"] for value in cache)
        input_total = sum(value["input"] + value["cacheWrite"] for value in cache) + cache_read
        trajectory = {
            "session_id": session_log["header"]["sessionId"], "run_id": run_id,
            "status": run["status"], "messages": messages,
            "tool_calls": [call for message in messages for call in message.get("tool_calls", [])],
            "usage": usage, "kv_cache_hit_ratio": cache_read / input_total if input_total else None,
            "outcome": outcome,
        }
        if include_aux:
            trajectory["auxiliary"] = []
            for request in requests:
                if _request_id(request) in primary_ids:
                    continue
                response = aux.get(_request_id(request), {})
                trace = {
                    "role": request["role"], "call_id": request["callId"],
                    "messages": [_chat_message(message) for message in request["messages"]],
                }
                if response.get("response") is not None:
                    trace["messages"].append(_chat_message(response["response"]))
                if "error" in response:
                    trace["error"] = response["error"]
                trajectory["auxiliary"].append(trace)
        trajectories.append(trajectory)
    return trajectories
```

`--trajectories` 输出 JSON 数组，从每个 run 首个主请求的系统消息与已提交消息重建 ChatML 风格轨迹，适合离线分析或 SFT 预处理；需要逐请求保留工具声明、尾部观察与可选 rollout 字段时可用 `--request-trajectories`（Python API 为 `export_request_trajectories`），但构建 verl 精确的 token-in/token-out `AgentLoopOutput` 仍需在 rollout 侧保留原始 token ID。一个已结束的 run 仍可能含失败的工具结果或未达成的任务目标。 [请求级导出](../../bridges/python/session_log.py#L822-L905) · [导出参数](../../bridges/python/session_log.py#L908-L930)

## 与 Pi 本体 / Claude Code 的惯例与取舍

| 机制 | Pi 本体 | Claude Code | nano-agent-smelter |
| --- | --- | --- | --- |
| 会话回看 | `id`、`parentId` 组成 JSONL 会话树，可沿分支回看 | 交互式 transcript viewer 可回看消息、工具与补充 | Inspector 从提交记录和 Blob 恢复请求，显示治理与预算等事件 |
| 缓存与用量 | 会话记录保留助手消息的 token 与费用用量 | `/statusline` 提供缓存读写 token、命中与最近未命中原因 | 同一报告给出 API cache tokens、相邻请求首个字节分歧和片段 |
| 输出形态 | `/export` 导出 HTML 或 JSONL | `/export` 导出当前会话的可读文本 | `session_log.py --trajectories` 为每个 run 导出带工具关联的结构化轨迹 |

会话树适合分支回看，状态栏适合实时检查计量。要追问某次请求从哪条消息起改变，可以沿会话日志回到那一对请求，再把合适的 run 交给训练预处理。 [Pi 会话格式](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/session-format.md) · [Pi 斜杠命令](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/slash-commands.md) · [Claude Code 交互模式](https://code.claude.com/docs/en/interactive-mode) · [Claude Code 状态栏](https://code.claude.com/docs/en/statusline)

## 动手试一试

先从仓库根运行这组零 API 检查。它覆盖 v3 的追加与改写、v4 以实际消息 Blob 做前缀对比，以及 Inspector API 的访问控制。

```sh
node --test --test-name-pattern 'v3 比较追加|v4 前缀依据实际消息|Inspect 要求非回环监听提供令牌' \
  apps/inspect/test/inspect.test.mjs
```

用实际 Inspector CLI 检查仓库自带的两份离线日志。可用 `--json` 读报告，也可在启动时去掉 `--json`，将打印的回环地址粘贴到浏览器。

```sh
node apps/inspect/dist/main.js benchmarks/01-prefix-cache-delivery/broken-prefix.jsonl --json
node apps/inspect/dist/main.js benchmarks/01-prefix-cache-delivery/stable-prefix.jsonl --json
```

在 `prefixDiffs[0]` 下，`broken-prefix` 的 `firstDivergenceOffset` 为 `78`，`divergedMessageIndex` 为 `0`，对应 system。`stable-prefix` 的两个值是 `314` 和 `2`，此处已到第一轮请求的尾部观察位置。两点的曲线可用来核对样例中的 API 用量。 [样例的数据口径](../../benchmarks/01-prefix-cache-delivery/README.md)

最后导出稳定版日志的训练轨迹。

```sh
mkdir -p tmp/learn-s12
python3 bridges/python/session_log.py \
  benchmarks/01-prefix-cache-delivery/stable-prefix.jsonl --trajectories > tmp/learn-s12/trajectory.json
```

JSON 数组里有一个 `stable-prefix-run`，状态为 `completed`，包含一轮工具调用。核对 `messages` 里的工具调用 ID 与工具结果对应，再查看 `usage.totals`。其中 `cache_read` 为 `38656`，`kv_cache_hit_ratio` 约为 `0.7511`。整个练习只读公开样例。

如已按[总纲接入真实模型](README.md#接真实模型生成一份自己的会话日志)，把上述日志路径换成自己创建的会话日志。同一日志有两条请求时就能查看一组实际前缀差异。生成过工具调用的 run 也可用相同的 Python 命令导出。

[上一章 · 有界演化与 RSI](s11-bounded-evolution-and-rsi.md) · [返回课程总纲](README.md)
