# s07 · 并发与子 Agent

[s01](s01-kernel-and-loop.md) › [s02](s02-tools-and-environments.md) › [s03](s03-hooks-and-checkpoints.md) › [s04](s04-kv-cache-and-compaction.md) | [s05](s05-skills-and-memory.md) › [s06](s06-models-and-budget.md) › **[ s07 ]** › [s08](s08-judge-and-router.md) | [s09](s09-mcp-and-camel.md) › [s10](s10-personal-gateway-and-cron.md) › [s11](s11-bounded-evolution-and-rsi.md) › [s12](s12-inspector-and-trajectories.md)

[课程总纲](README.md)

> *并发可以改变完成时间，提交仍遵守原来的顺序。*
>
> **Harness 层** · L3 能力包，并发调度、子运行生命周期与会话分支。

## 问题

模型在同一条消息中要求读 `a.ts`、读 `b.ts`、改 `a.ts`，再读一次 `a.ts` 确认结果。全部串行会浪费前两次读取能够重叠的时间。把四次调用都扔给 `Promise.all`，最后一次读又可能跑在写入之前，模型因此把旧内容当成修改后的结果。

读代码的委派也需要保留边界。一个子 Agent 查测试，另一个验证结果，日志都直接混进父会话会挤掉主任务的有效上下文。若各自重置请求计数，它们还会突破同一根任务的预算。用户点停止后，子任务和独立执行环境也要一起收束。

## 解决方案

```text
assistant commit --> read A --+                 +--> read A again
                  +-> read B --+--> write A ----+
                     overlap      serial barrier

Session Log       result A -> result B -> result write -> result A'

                  parent RunScope [rootTaskId, ledger, signal]
                              |
                   +----------+----------+
                   |                     |
            child App A             child App B
            context + log           context + log
            task + role             task + role
                   +------ summary ------+
```

CLI 默认装配 `concurrentExecutorPlugin`，最多同时执行四个显式标记 `readOnly` 和 `concurrencySafe` 的工具调用。写工具和未声明并发安全的工具形成屏障，已启动的读取结清后才开始。较快的结果也要等到自己的提交位置，审批挂起和取消沿用同一套执行语义。宿主可用 `--replace "executor=路径[#导出名]"` 替换执行器，`executor` 是默认插件名 `executor-concurrent` 的别名。 [CLI 装配与替换入口](../../apps/cli/src/composition.ts#L218-L238) · [默认并发上限](../../packs/super-agent/src/concurrent-executor.ts#L21-L33)

每个子 App 有独立上下文和会话日志，默认用内存记录，也可用 `sessionPath` 指定持久化路径。`explorer` 与 `verifier` 通过只读的 `ExecutionEnvironment` 访问父环境。`worker` 默认继承父环境，也可用 `workerEnvironment` 提供独立环境，由子 App 在关闭时清理。 [子任务装配](../../packs/super-agent/src/subagent.ts#L151-L189)

父任务拿到子任务的摘要与状态。每个子运行绑定相同的 `rootTaskId` 和 `ledger`，用自己的 `runId` 记账。父级取消、子任务超时或插件关闭都会中止子任务，父层等待清理。`subagentPlugin` 注册串行委派工具 `spawn_subagent`（可派发 `worker`），并同时注册声明为 `readOnly` 且 `concurrencySafe` 的 `explore_subagent` 供单轮并行只读探索，宿主也可直接通过服务并行发出子任务。 [子任务超时](../../packs/super-agent/src/subagent.ts#L127-L133) · [关闭与等待](../../packs/super-agent/src/subagent.ts#L265-L272) · [插件生命周期与工具注册](../../packs/super-agent/src/subagent.ts#L295-L366)

宿主可给 `subagentPlugin` 配置 `verificationCheck`，从 `verificationTools` 中指定一个无参只读工具。每次委派 verifier，宿主先通过子执行器运行该工具，将回执交给子模型，并把同一份回执放进父任务的 `spawn_subagent` 结果。运行失败或父策略拒绝会使核验失败，即使子模型的文字声称成功。需要构建或启动 CLI 的检查可以在一次性源码副本中执行。[CLI 启动场景](../../benchmarks/09-executable-verifier/verify-cli.mjs)

修复任务可另外设置 `verificationInputs: ["src", "package.json"]`，或用 `["."]` 覆盖整个 Git 工作区，也可以直接单独装配 `verificationPlugin({ check, inputs })` 而无需向主模型暴露 `spawn_subagent`。选择实际影响检查的输入，包括测试、配置与依赖清单。宿主在运行环境中用 Bash 和 Git 标识这些输入，计入已跟踪文件差异和未忽略的新文件（含未跟踪嵌套仓库），并通过禁用直接 `writeBytes` 但保留 `spawn` 的执行环境运行检查。确定性检查在输入版本相同时可复用。主模型准备结束或达到请求上限时，宿主检查当前版本；同一版本失败至多要求主模型续跑一次。请求已耗尽仍可执行本地检查，原始运行停止原因和验收结果分别保留。连续四个主任务工具轮未改变输入且没有新的检查回执时，下一次请求的尾部会提示当前进展，同一段连续停滞只提示一次。回执和最终判定分别追加为 `coding-verification` 的 `receipt` 与 `verdict` 事件。[实现](../../packs/super-agent/src/verification.ts) · [双仓库 Docker 实测](../../benchmarks/10-final-version-verification/README.md)

### 分支、交接和投机

CLI 默认装配 `/fork` 和 `/handoff`。TUI 续接时显示活动上下文历史。用 `--plain` 交互时，生成期间按一次 `Ctrl-C` 取消当前轮，随后可继续输入。 [会话命令装配](../../apps/cli/src/composition.ts#L218-L219) · [插件安装](../../apps/cli/src/composition.ts#L309-L315) · [CLI 交互](../../apps/cli/src/cli.ts)

- `/fork [分支名] [目标路径]` 由 `sessionBranchPlugin` 注册，复制当前已提交记录，生成带 `parentSessionId` 和 `forkAtCursor` 的新会话日志。直接调用 `forkSession` 可指定记录游标，只读源文件的完整记录，目标文件已存在时失败。
- `/handoff [目标]` 由 `handoffPlugin` 注册，从会话日志整理目标、活跃上下文、待审批、工件引用和按角色计量。缺少目标时会显示「未记录」，交接命令本身无需请求模型。
- 投机执行由调用方用 `preExecute` 主动触发。候选必须是显式允许投机的只读工具，匹配参数哈希、运行、工作目录和执行环境，且带可复核的依赖版本。预执行前后检查版本，正式接管前仍走当前 Hook 并再次查版本。调用方应提供能分辨 A → B → A 的版本标识，才能发现内容变回原样期间发生的漂移。版本漂移使候选作废，获准的正式调用照常执行。

## 源码拆解

这个片段决定什么时候结清在途工作。并发上限已满时只结清最早的一项，碰到写工具时则等待整个待提交队列。串行执行器的提交包装会先等待前一项。 [按顺序提交](../../packs/super-agent/src/concurrent-executor.ts#L53-L87)

[packs/super-agent/src/concurrent-executor.ts](../../packs/super-agent/src/concurrent-executor.ts#L95-L117)

```ts
          try {
            for (let index = startIndex; index < calls.length && !failed; index++) {
              const tool = tools.get(calls[index].name);
              const parallel = tool?.effects?.readOnly === true && tool.effects.concurrencySafe === true;
              if (!parallel || pending.length === maxConcurrency) {
                const terminal = await collect(parallel ? 1 : pending.length);
                if (terminal) return terminal;
                if (failed) break;
              }
              let started!: () => void;
              const launched = new Promise<true>(resolve => { started = () => resolve(true); });
              const done = execute(index, parallel ? tool : undefined, started).catch((error): Outcome => {
                failed = true;
                return { status: "failed", error };
              });
              pending.push(done);
              // 策略检查按调用顺序推进，遇到拒绝、挂起或错误时先结清已启动的读取。
              if (!parallel || !await Promise.race([launched, done.then(() => false)])) {
                const terminal = await collect();
                if (terminal) return terminal;
              }
            }
            return await collect() ?? { status: "completed" };
```

宿主把核验回执记入子会话，再作为补充输入交给 verifier。父工具结果沿用同一份回执。 [回传父模型](../../packs/super-agent/src/subagent.ts#L328-L350)

[packs/super-agent/src/subagent.ts](../../packs/super-agent/src/subagent.ts#L241-L251)

```ts
            await executor.executeBatch([call], {
              cwd: childEnvironment.root,
              scope: { ...scope, parentRunId: scope.runId, sessionId: session.header.sessionId,
                runId: run.runId, signal, environment: childEnvironment },
              notice() {},
              async commit(result) {
                await session.appendPluginEvent({ ...event, eventType: "verification-result", payload: { result } });
                verification = result;
                await loop.supplement(verificationText(result), call.id);
              },
            });
```

## 与 Pi 本体 / Claude Code 的惯例与取舍

| 机制 | Pi 本体 | Claude Code | Smelter |
| --- | --- | --- | --- |
| 批次 | 同一 assistant 消息内的工具可并行，扩展可传递这些调用关联的取消信号。 [扩展文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/extensions.md) | 可并行派发相互独立的子 Agent 任务。 [子 Agent 文档](https://code.claude.com/docs/en/sub-agents) | 并发执行器按工具效果放行，以写调用为屏障，结果按声明顺序提交。 |
| 委派 | 实验运行时有独立会话的子 Agent 工具。 [实验运行时](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/experimental/durable/README.md) | 子 Agent 可选独立模型、可用工具和 worktree 隔离。 [子 Agent 文档](https://code.claude.com/docs/en/sub-agents) | 子 App 走同一套插件协议，预算和取消从父运行继承。 |
| 分支 | `/tree` 在同一会话内切换分支，`/fork` 从较早的用户消息创建新会话。 [会话文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/sessions.md) | `--fork-session` 在续接时创建新会话 ID。 [CLI 文档](https://code.claude.com/docs/en/cli-reference) | `/fork` 保存当前已提交记录，游标 API 可截取前缀。`/handoff` 直接从记录生成交接。 |

## 动手试一试

构建后跑现有测试。结果会覆盖读取重叠、写屏障、提交顺序、子任务共享预算和父级取消，还会检查投机依赖漂移。CLI 测试也演示了如何通过 `--replace` 切换到 `serialExecutorPlugin`。 [执行器替换测试](../../apps/cli/test/cli.test.mjs#L244-L264)

```sh
node --test packs/super-agent/test/concurrent-executor.test.mjs \
  packs/super-agent/test/subagent.test.mjs packs/super-agent/test/branching.test.mjs \
  packs/super-agent/test/handoff.test.mjs packs/super-agent/test/speculative.test.mjs
```

按[课程总纲](README.md)配置模型。下面的第一行输入发送给真实模型，后面两条斜杠命令由 CLI 内置插件处理，分别汇总交接信息和创建分支。需要鉴权的自定义端点可用 `--api-key-env` 指定密钥所在的环境变量名。

```sh
mkdir -p tmp
lab=$(mktemp -d "$PWD/tmp/learn-s07.XXXXXX")
printf '%s\n' '在同一批中用 read 读取 README.md 和 package.json，再用一句话说明项目用途。' \
  '/handoff' "/fork review $lab/review.jsonl" |
  node apps/cli/dist/main.js --plain --session "$lab/main.jsonl"
head -n 1 "$lab/review.jsonl"
```

终端会输出会话交接与新分支路径。分支文件首行的 `parentSessionId` 应等于主会话的 `sessionId`，且 `forkAtCursor` 指向复制时的完整记录数。若模型发出同批的两条 `read`，它们的工具结果会按调用顺序写入。若要装配 `spawn_subagent`，同时配置 `subagent` 角色与根任务预算。

下一章为有限选项的判断配置独立端点，见 [s08 · 结构化判断与模型路由](s08-judge-and-router.md)。
