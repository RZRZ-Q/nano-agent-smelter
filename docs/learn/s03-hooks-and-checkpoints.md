# s03 · Hooks、策略与审批断点

[s01](s01-kernel-and-loop.md) › [s02](s02-tools-and-environments.md) › **[ s03 ]** › [s04](s04-kv-cache-and-compaction.md) | [s05](s05-skills-and-memory.md) › [s06](s06-models-and-budget.md) › [s07](s07-concurrency-and-subagents.md) › [s08](s08-judge-and-router.md) | [s09](s09-mcp-and-camel.md) › [s10](s10-personal-gateway-and-cron.md) › [s11](s11-bounded-evolution-and-rsi.md) › [s12](s12-inspector-and-trajectories.md)

[课程总纲](README.md)

> *停在动作之前，凭原调用继续。*
>
> **Harness 层** · L2 标准运行时与 L3 能力包，工具 Hook、策略与审批恢复。

## 问题

模型准备在一次批次里先读取样例，再覆盖 `result.txt`，最后读回确认。操作者希望先看覆盖范围，然后决定是否允许。若程序只把等待批准的调用留在内存里，一关终端就会丢掉原批次。重新发提示词还可能得到不同的文件名或内容。

仅在提示词里提醒模型先询问，覆盖请求仍可能到达工具。审批需要发生在执行器真正调用工具之前，并留下模型当时给出的参数。

## 解决方案

执行器先验证工具参数，再运行开始前的 `beforeTool`（输入同时携带工具的 `effects` 声明，便于审批策略准确识别宿主注册的只读工具）。插件可以允许、拒绝或挂起。拒绝会给模型提交一条工具错误，挂起会提交审批断点并暂时结束当前运行。已执行工具的结果提交后通过 `afterTool` 通知观察者，拒绝通过 `onDenied` 通知观察者；循环在交付收束前另提供 `beforeSettle` 钩子，用于最终版本验收（见 [s07](s07-concurrency-and-subagents.md)）。

```text
[assistant with tool calls]
            |
            v
   validate -> beforeTool
                |   |   |
            allow  deny suspend
              |     |      |
              v     v      v
          execute  error  [checkpoint] -> return to operator
              |     |                          |
              v     v                          v
           [result] [result]             /pending -> decision
              |          |                     |
          afterTool   onDenied           [decision] -> resume batch
```

`policyGuardPlugin` 用 TypeScript 配置允许和禁止的工具、可写根目录、禁止的 `bash` 命令正则，以及需要审批的工具。拒绝规则先于审批分支生效。配置 `allowWriteRoots` 时，Host 和 Worktree 上的 `write`、`edit` 按宿主路径校验，Docker 中的这两个工具调用会被该规则拒绝。容器内命令的进程隔离由 Docker 执行环境提供。见[策略字段](../../packs/sandbox-security/src/policy-guard.ts#L7-L14)和[规则实现](../../packs/sandbox-security/src/policy-guard.ts#L48-L103)。

CLI 的 `--approval checkpoint` 启用 `approvalPresetPlugin`，插件名为 `preset-approval`，对未声明为 `readOnly` 的工具调用挂起待批。 [CLI 审批预设](../../apps/cli/src/preset-approval.ts#L4-L22)

`ApprovalCheckpoint` 保存 run、工具调用 ID、原参数、批次位置、策略哈希和请求审批的 Hook 所有者。审批结果同样进入会话日志。重开会话后，执行器能找到最初提交的助手消息和同一条工具调用。

## 源码拆解

### 先保存断点，再把控制权交还操作者

到达这一分支时，执行器已完成参数验证，前置 Hook 返回了挂起决定。返回前，执行器等待循环提供的 `onSuspend` 回调，该回调追加 `checkpoint` 记录。

[`packages/core/src/executor.ts`](../../packages/core/src/executor.ts#L116-L126)

```ts
                await showNotices(decision.notices);
                signal.throwIfAborted();
                const checkpoint: ApprovalCheckpoint = {
                  id: randomUUID(), runId: scope.runId, callId: call.id, toolName: call.name,
                  args, batchIndex: index, hookOwner: decision.blockedBy!,
                  policyHash: decision.policyHash!, reason: decision.reason!,
                  createdAt: Date.now(),
                  ...(decision.metadata === undefined ? {} : { metadata: decision.metadata }),
                };
                await onSuspend?.(checkpoint);
                return { status: "suspended", checkpoint };
```

循环接下来写入状态为 `suspended` 的运行结束记录。 [断点回调](../../packages/core/src/loop.ts#L197-L205) · [运行收束](../../packages/core/src/loop.ts#L409-L427)

### 恢复时重新过现行 Hook

执行器先核对批次位置、调用身份和原参数。下面这段只消费与当前 Hook 所有者、调用 ID 和策略哈希匹配的单次批准，后续的 Hook 仍会继续检查。 [核对原调用](../../packages/core/src/executor.ts#L52-L67)

[`packages/core/src/hooks.ts`](../../packages/core/src/hooks.ts#L111-L124)

```ts
            if (result.notice !== undefined) notices.push({ owner, text: result.notice });
            if (result.allow === false) return { decision: "deny", reason: result.reason, blockedBy: owner, notices };
            if (result.allow === "suspend") {
              const approved = remainingApprovals.findIndex(approval => approval.hookOwner === owner &&
                approval.callId === input.callId && approval.policyHash === result.policyHash);
              if (approved >= 0) {
                remainingApprovals.splice(approved, 1);
                continue;
              }
              return { decision: "suspend", reason: result.reason, blockedBy: owner, policyHash: result.policyHash,
                ...(result.metadata !== undefined ? { metadata: structuredClone(result.metadata) } : {}), notices };
            }
          }
          return { decision: "allow", notices };
```

`policyGuardPlugin` 对去重、排序后的策略字段计算 `SHA-256`。规则变化后，之前记录的批准无法匹配新哈希，当前策略仍可拒绝或再次挂起。见[策略规范化](../../packs/sandbox-security/src/policy-guard.ts#L25-L42)。

恢复时，循环先提交用户的批准或拒绝。批准会从待审批工具开始尝试继续。拒绝会记录该工具的拒绝结果，再从批次中的下一条工具开始。若进程在决议写入后、结果确认前中断，后续运行会为尚未确认的调用补中断结果。 [恢复逻辑](../../packages/core/src/loop.ts#L214-L245) · [中断收束](../../packages/core/src/loop.ts#L252-L269)

## 与 Pi 本体 / Claude Code 的惯例与取舍

| 观察点 | Pi 本体 | Claude Code | nano-agent-smelter |
| --- | --- | --- | --- |
| 调用前 | `tool_call` 可阻止调用或修改输入。 [扩展事件](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/extensions.md) | `PreToolUse` 支持允许、拒绝、询问或延后。 [Hook 参考](https://code.claude.com/docs/en/hooks#pretooluse) | `beforeTool` 接收参数副本，执行器按原参数推进 |
| 调用后 | 多个 `tool_result` 处理器可依次变换结果。 [扩展事件](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/extensions.md) | `PostToolUse` 可在工具成功后运行，并提供附加上下文。 [Hook 参考](https://code.claude.com/docs/en/hooks#posttooluse) | `afterTool` 观察已经提交的结果副本，审计基于已落盘内容 |
| 审批与续跑 | 扩展可在 `tool_call` 使用界面请求确认。 [交互 API](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/extensions.md) | `-p` 模式在一轮只有一个工具调用时可延后它，调用方用同一权限宿主续接，让 `PreToolUse` 再次处理。 [延后工具调用](https://code.claude.com/docs/en/hooks#defer-a-tool-call-for-later) | 将工具位置、参数和策略哈希一同落盘，CLI 可按断点 ID 查询、批准或拒绝 |

## 动手试一试

以下命令从仓库根目录运行。安装、构建和模型端点设置见[课程总纲](README.md)。

### 运行零 API 测试

```sh
node --test --test-name-pattern='checkpoint 审批在重启后' apps/cli/test/cli.test.mjs
```

测试用离线模型依次启动三次 CLI。第一次写入前挂起，第二次查询断点，第三次批准并继续。预期 `result.txt` 直到批准后才出现，且 `suspended` 与 `approved` 两条记录绑定同一个断点。

### 关闭 CLI 后查询，再批准或拒绝

以下流程会请求已配置的模型，并且只在练习目录写入样例。第一次 CLI 会在写入前退出。如果模型配置使用了 `--base-url` 或 `--api-key-env`，每次续接都沿用这些选项。

```sh
mkdir -p tmp/learn-s03
node apps/cli/dist/main.js --cwd tmp/learn-s03 \
  --session session.jsonl --approval checkpoint --max-requests 6 \
  --prompt '请直接调用 write，将 approved 写入当前目录的 result.txt，只做这一次文件写入。'
node apps/cli/dist/main.js --cwd tmp/learn-s03 \
  --resume session.jsonl --prompt '/pending'
test ! -e tmp/learn-s03/result.txt
```

`/pending` 应显示断点 ID、`write` 和原始参数。若模型直接作答，查看结果会发现没有挂起，可以在新会话中重新尝试。

只有一个断点时，可以让 `/approve` 自动引用它。然后读文件检查内容。

```sh
node apps/cli/dist/main.js --cwd tmp/learn-s03 \
  --resume session.jsonl --prompt '/approve'
cat tmp/learn-s03/result.txt
```

应看到 `approved`。要练习拒绝，先用干净的目录创建新断点，再用 `/reject` 替换最后一次命令中的 `/approve`，预期文件仍不存在，会话日志中出现 `action` 为 `rejected` 的记录。

下一章追踪模型会看到哪些已提交消息，以及如何按需找回早期工具输出。

[下一章 · KV Prefix Cache 与历史压缩](s04-kv-cache-and-compaction.md)
