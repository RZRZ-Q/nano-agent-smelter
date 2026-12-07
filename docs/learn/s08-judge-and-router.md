# s08 · 结构化判断与模型路由

[s01](s01-kernel-and-loop.md) › [s02](s02-tools-and-environments.md) › [s03](s03-hooks-and-checkpoints.md) › [s04](s04-kv-cache-and-compaction.md) | [s05](s05-skills-and-memory.md) › [s06](s06-models-and-budget.md) › [s07](s07-concurrency-and-subagents.md) › **[ s08 ]** | [s09](s09-mcp-and-camel.md) › [s10](s10-personal-gateway-and-cron.md) › [s11](s11-bounded-evolution-and-rsi.md) › [s12](s12-inspector-and-trajectories.md)

[课程总纲](README.md)

> *把候选写清楚，让判断只返回一个选项。*
>
> **Harness 层** · L3 能力包，结构化判断、冻结投影、会话路由与尾部观察。

## 问题

一次测试输出两千行，只有末尾两条失败对当前任务有用。让主模型在每轮重新筛选会反复消耗上下文。把日志拿去做自由摘要又可能改写报错细节。等用户补充「帮我看耗时」时，如果再把上一轮已经发给模型的那条工具消息改一遍，历史前缀就跟着变了。

类似的问题出现在选模型和检查进度时。如果每一轮都根据最新措辞重新选择端点，恢复会话时也可能换到另一套部署。监控若把「可能卡住」拼进系统提示词，下一次请求的静态前缀也会变。三个位置都需要明确判断的输入、输出与生效时机。

## 解决方案

```text
task -> first applicable [explicit / rule / semantic Judge / default]
                                           |
                                           +-> route snapshot -> model group

raw tool result ----------------------------> Session Log
       |                                      ^
       +--> rules or Judge picks passage      | recall_tool_result
                      |
                      +--> first persisted request -> frozen projection

recent rounds -> monitor/progress -> dynamic tail of next request
```

### Jev / Laya 风格的 HTTP Judge

Judge 接收问题、候选列表和判断说明，返回原始列表中的一个 `choice`。HTTP 插件支持完整地址的 `local-http` 和 OpenRouter Decisions，校验响应长度和选项，并区分超时、传输失败、无效 JSON 等情况。默认响应上限为 24 KiB。若接入根账本，发请求前先预留：`local-http` 端点须能执行传入的 `max_tokens`，OpenRouter Decisions 端点须显式配置保守预留上限 `budgetReserveOutputTokens`（返回后仍按真实 `usage`/`cost` 结算，超额或缺失用量时按账本契约冻结）。

约 25 ms 是本地 Judge 处理短输入和有限标签时的延迟目标，范围仅涵盖单次判断。示例 `local_http_judge.py` 默认用确定性规则选标签，也可通过 `create_server(judge=…)` 接入遵循同一协议的本地模型。 [本地 Judge 示例](../../bridges/python/examples/local_http_judge.py#L42-L55)

### 首次投影冻结

`toolContextPlugin` 和 `testLogContextPlugin` 为长工具输出生成短视图。`projectedContextPlugin` 只在结果首次进入请求前考虑减重，并要求提供 `recall_tool_result`。规则保留关键行。可选的 Judge 只能在规则投影和候选原文片段之间选择。被选中的片段逐字保留，原始结果继续保存在会话日志中。

同一结果后续以第一次已落盘请求中的字节为准，重启后也从该请求恢复投影。需要复查时，模型带工具调用 ID 和消息索引读回原文，分页继续处理。`messageIndex` 还能区分会话内复用同一工具调用 ID 的结果。

### 冻结路由与尾部提醒

路由先查显式 profile，再取第一条命中规则。配置了语义判断时，Judge 只能在已声明的 profile ID 中选择。其余情况使用默认 profile。首次选择与模型部署指纹写入会话日志，续接沿用同一模型组并校验端点、费率和适配器版本。凭据头不进入部署指纹。 [路由快照](../../packs/judge-router/src/router.ts#L130-L148) · [部署指纹](../../packs/judge-router/src/router.ts#L249-L270)

`taskMonitorPlugin` 用最近几轮的行动检查停滞，`taskProgressPlugin` 用证据重复或错误检查进展，底层 `detectStallSignal` 同时识别连续只读探索空转（`read-only-spin`）与同路径错误振荡（`error-oscillation`）。两者都可选规则或 Judge（支持 `judgeOnSuspectOnly` 仅在可疑窗口复核），满足触发条件且过了冷却期才判断。发现问题时用 `tailContext` 附到下一次请求。轮次与冷却可以从已提交的请求恢复，前缀和重叠历史的字节仍保持稳定。

## 源码拆解

路由分支决定优先级。仅语义分支发送 Judge 请求，并在需要预算时核对调用作用域。选定的配置写成 `route-selected` 事件，续接会根据策略哈希复用它。

[packs/judge-router/src/router.ts](../../packs/judge-router/src/router.ts#L151-L182)

```ts
      async function selectOnce(input: RouteInput, signal: AbortSignal): Promise<RouteSelection> {
        let profileId = input.profileId;
        let source: RouteSelection["source"] = "explicit";
        if (profileId === undefined) {
          const rule = rules.find(({ matches }) => matches(input));
          if (rule) {
            profileId = rule.profileId;
            source = "rule";
          } else if (judge) {
            // 首次选择早于 loop 配置，微内核只能读取已声明的依赖。
            if ((bindBudgetLedger !== false || session.latestConfiguration()?.budgetPolicy) &&
                (!input.scope?.ledger || typeof input.scope.rootTaskId !== "string" || !input.scope.rootTaskId.trim())) {
              throw new JudgeError("config", "语义路由需要包含 ledger 和 rootTaskId 的根预算作用域");
            }
            const result = await judge.judge({
              input: input.task, options: [...profiles.keys()], instruction: semantic?.instruction,
              scope: input.scope, signal, parentCallId: input.parentCallId,
            });
            profileId = result.choice;
            source = "semantic";
          } else {
            profileId = defaultProfileId;
            source = "default";
          }
        }
        const modelGroup = profiles.get(profileId);
        if (!modelGroup) throw new Error(`未定义的路由 profile：${profileId}`);
        signal.throwIfAborted();
        const result = { policyHash, profileId, modelGroup, source };
        await session.appendPluginEvent({ owner, schemaVersion, eventType, payload: result });
        selected = result;
        return result;
```

精简器以已落盘请求的原始索引恢复首次实际发送的结果。找到唯一匹配后，它从待首次投影的集合中移走这个结果。

[packs/judge-router/src/context-reducers.ts](../../packs/judge-router/src/context-reducers.ts#L256-L268)

```ts
          } else if (unseen.size && record.type === "request" && (record.role === "lead" || record.role === "subagent")) {
            // 以已持久化的请求正文为准，跨进程恢复首次发送的精确内容。
            const sent = session.resolveRequestMessages(record);
            const active = projectContext(raw.slice(0, size), compaction);
            for (const index of unseen) {
              const original = raw[index];
              if (original.role !== "toolResult") continue;
              const aligned = sent[index - size + active.length + 1];
              const matches = aligned?.role === "toolResult" && sameResult(original, aligned) ? [aligned]
                : sent.filter(item => item.role === "toolResult" && sameResult(original, item));
              if (matches.length === 1 && matches[0].role === "toolResult") {
                frozen.set(index, matches[0]);
                unseen.delete(index);
```

## 与 Pi 本体 / Claude Code 的惯例与取舍

| 机制 | Pi 本体 | Claude Code | Smelter |
| --- | --- | --- | --- |
| 路由 | 虚拟模型可以逐请求选择物理模型，也可以用 Jev 分类器。 [虚拟模型文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/virtual-models.md) | `opusplan` 按计划阶段和执行阶段切换模型。 [模型配置](https://code.claude.com/docs/en/model-config#opusplan-model-setting) | 首次选择并锁定会话模型组，续接核对部署一致性。 |
| 结果减重 | Codemode 可以先筛选输出，再把脚本结果交给模型。 [Codemode 文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/codemode.md) | 接近上下文上限时可自动压缩对话，`/compact` 支持指定保留重点。 [工作方式](https://code.claude.com/docs/en/how-claude-code-works) | 工具输出的短视图随首次请求冻结，原文可以按页召回。 |
| 运行提醒 | 扩展可在 `turn_end` 建议继续运行，或附加消息。 [扩展文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/extensions.md) | Hook 的 `additionalContext` 可随工具结果或 Stop 反馈交给模型。 [Hook 参考](https://code.claude.com/docs/en/hooks#add-context-for-claude) | 监控判断通过尾部观察生效，冷却可随会话日志恢复。 |

## 动手试一试

先运行已有测试。成功时会看到首次投影及续接、路由一次选择、监控仅使用动态尾部等用例通过。测试中的 Judge 响应均由测试控制，全程零模型 API。

```sh
node --test packs/judge-router/test/http-judge.test.mjs \
  packs/judge-router/test/context-reducers.test.mjs packs/judge-router/test/router.test.mjs \
  packs/judge-router/test/monitors.test.mjs
```

在仓库根目录启动真正的本地 HTTP 服务。它只监听回环地址，用确定性规则回答。

```sh
python3 bridges/python/examples/local_http_judge.py --port 8765
```

另开一个终端发请求。

```sh
curl -fsS http://127.0.0.1:8765/judge \
  -H 'Content-Type: application/json' \
  -d '{"input":"status is ready","options":["blocked","ready"],"instruction":"Select the matching status."}'
```

预期 HTTP 请求成功，返回 `choice` 为 `ready`，`usage.input` 和 `usage.output` 都是零。请求走过真实 HTTP 协议，这两个零来自规则求值。

保持服务运行，按[课程总纲](README.md)接上能调用工具的主模型，再把 HTTP Judge 暴露给它。主模型决定何时调用 `judge_items`，候选的逐项判断由刚启动的规则服务处理。主模型使用带鉴权的自定义端点时，额外传 `--api-key-env SMELTER_API_KEY`。

```sh
mkdir -p tmp
lab=$(mktemp -d "$PWD/tmp/learn-s08.XXXXXX")
cat > "$lab/judge-tools.mjs" <<'PLUGIN'
import { httpJudgePlugin, judgeItemsPlugin } from "@smelter/pack-judge-router";

export const judge = httpJudgePlugin({
  protocol: "local-http", url: "http://127.0.0.1:8765/judge",
  authMode: "none", explicitZero: true, useSession: true,
});
export const items = judgeItemsPlugin();
PLUGIN
node apps/cli/dist/main.js --session "$lab/session.jsonl" \
  --extension "$lab/judge-tools.mjs#judge" --extension "$lab/judge-tools.mjs#items" \
  --prompt '调用 judge_items，将 status is ready 和 status is blocked 分成 blocked、ready 两类，按原输入顺序给出标签。'
```

模型成功调用工具后，查看会话日志中的 `judge_items` 结果，预期依次为 `ready`、`blocked`。其中还会有 `judge` 角色的辅助计量记录。实验结束后用 Ctrl+C 停止 Python 服务。

下一章把外部工具接入同一工具与策略表，见 [s09 · MCP 与 CaMeL](s09-mcp-and-camel.md)。
