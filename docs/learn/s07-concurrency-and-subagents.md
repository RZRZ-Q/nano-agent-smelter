# s07 · 并发与子 Agent

[s01](s01-kernel-and-loop.md) › [s02](s02-tools-and-domains.md) › [s03](s03-hooks-and-checkpoints.md) › [s04](s04-kv-cache-and-compaction.md) | [s05](s05-skills-and-memory.md) › [s06](s06-models-and-budget.md) › **[ s07 ]** › [s08](s08-narrow-judge-and-router.md) | [s09](s09-mcp-and-camel.md) › [s10](s10-personal-gateway-and-cron.md) › [s11](s11-bounded-evolution-and-rsi.md) › [s12](s12-microscope-and-verl.md)

[课程总纲](README.md)

> *并发可以改变完成时间，提交仍遵守原来的顺序。*
>
> **Harness 层** · L3 能力包，并发调度、子运行生命周期与会话分支。

## 问题

模型在同一条消息中要求读 `a.ts`、读 `b.ts`、改 `a.ts`，再读一次 `a.ts` 确认结果。全部串行会浪费前两次读取能够重叠的时间。把四次调用都扔给 `Promise.all`，最后一次读又可能跑在写入之前，模型因此把旧内容当成修改后的结果。

读代码的委派也需要保留边界。一个子 Agent 查测试，另一个验证结果，日志都直接混进父会话会挤掉主任务的有效上下文。若各自重置请求计数，它们还会突破同一根任务的预算。用户点停止后，子任务和独占执行域也要一起收束。

## 解决方案

```text
assistant commit --> read A --+                 +--> read A again
                  +-> read B --+--> write A ----+
                     overlap      serial barrier

Journal           result A -> result B -> result write -> result A'

                  parent RunScope [rootTaskId, ledger, signal]
                              |
                   +----------+----------+
                   |                     |
            child App A             child App B
            context + Journal       context + Journal
            task + role             task + role
                   +------ summary ------+
```

`concurrentExecutorPlugin` 替换默认串行执行器时，只允许显式标记 `readOnly` 和 `concurrencySafe` 的工具组成并发批次。写工具和未声明安全的工具形成屏障，已启动的读取结清后才开始。较快的结果也要等到自己的提交位置，审批挂起和取消沿用同一套执行语义。

`subagentPlugin` 装配后注册 `spawn_subagent`。每个子 App 有独立上下文和 Journal，默认用内存记录，也可指定持久化路径。`explorer` 与 `verifier` 使用只读域，`worker` 可配置独占执行域，关闭子 App 时会释放它。父任务拿到子任务的摘要与状态。每个子运行绑定相同的 `rootTaskId` 和 `ledger`，用自己的 `runId` 记账。父级取消、子任务超时或插件关闭都会中止子任务，父层等待清理。`spawn_subagent` 自身声明为串行工具，宿主也可以通过服务显式并行发出子任务。

### 分支、交接和投机

- `/fork [分支名] [目标路径]` 由 `sessionBranchPlugin` 注册，复制当前已提交记录，生成带 `parentSessionId` 和 `forkAtCursor` 的新 Journal。直接调用 `forkSession` 可指定记录游标，只读源文件的完整记录，目标文件已存在时失败。
- `/handoff [目标]` 由 `handoffPlugin` 注册，从 Journal 整理目标、活跃上下文、待审批、工件引用和按角色计量。缺少目标时会显示「未记录」，交接命令本身无需请求模型。
- 投机执行由调用方用 `preExecute` 主动触发。候选必须是显式允许投机的只读工具，匹配参数哈希、运行、工作目录和执行域，且带可复核的依赖版本。预执行前后检查版本，正式接管前仍走当前 Hook 并再次查版本。调用方应提供能分辨 A → B → A 的版本标识，才能发现内容变回原样期间发生的漂移。版本漂移使候选作废，获准的正式调用照常执行。

## 源码拆解

这个片段决定什么时候排空在途工作。并发上限已满时只结清最早的一项，碰到写工具时则等待整个待提交队列。每一项交给串行执行器的提交包装，每次都先等前一项。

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

子循环用专属提示开始，仍把父任务的根身份和账本传入这一轮调用。父 Journal 会先记录启动和子运行 ID。

[packs/super-agent/src/subagent.ts](../../packs/super-agent/src/subagent.ts#L209-L223)

```ts
    ended = await app.get(LoopToken).run(prompt, {
      text() {}, notice() {},
      async message(message) {
        if (!started) {
          const run = session.records().find(record => record.type === "run-start");
          childRunId = run?.runId;
          // 父 Journal 先记录子任务启动，再允许子 Loop 请求模型。
          await start();
        }
        if (message.role === "assistant") {
          summary = message.content.filter(block => block.type === "text").map(block => block.text).join("\n").trim();
        }
      },
      end(result) { ended = result; },
    }, { kind: "subagent", signal, parentRunId: scope.runId, rootTaskId: scope.rootTaskId, ledger: scope.ledger });
```

## 与 Pi 本体 / Claude Code 的惯例与取舍

| 机制 | Pi 本体 | Claude Code | Smelter |
| --- | --- | --- | --- |
| 批次 | 同一 assistant 消息内的工具可并行，扩展可传递这些调用关联的取消信号。 [扩展文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/extensions.md) | 可并行派发相互独立的子 Agent 任务。 [子 Agent 文档](https://code.claude.com/docs/en/sub-agents) | 并发执行器按工具效果放行，以写调用为屏障，结果按声明顺序提交。 |
| 委派 | 实验运行时有独立会话的子 Agent 工具。 [实验运行时](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/experimental/durable/README.md) | 子 Agent 可选独立模型、可用工具和 worktree 隔离。 [子 Agent 文档](https://code.claude.com/docs/en/sub-agents) | 子 App 走同一套插件协议，预算和取消从父运行继承。 |
| 分支 | `/tree` 在同一会话内切换分支，`/fork` 从较早的用户消息创建新会话。 [会话文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/sessions.md) | `--fork-session` 在续接时创建新会话 ID。 [CLI 文档](https://code.claude.com/docs/en/cli-reference) | `/fork` 保存当前已提交记录，游标 API 可截取前缀。`/handoff` 直接从记录生成交接。 |

## 动手试一试

构建后跑现有测试。结果会覆盖读取重叠、写屏障、提交顺序、子任务共享预算和父级取消，还会检查投机依赖漂移。

```sh
node --test packs/super-agent/test/concurrent-executor.test.mjs \
  packs/super-agent/test/subagent.test.mjs packs/super-agent/test/branching.test.mjs \
  packs/super-agent/test/handoff.test.mjs packs/super-agent/test/speculative.test.mjs
```

按[课程总纲](README.md)配置模型，再装配并发执行器和两个会话命令。下面的第一行输入发送给真实模型，后面两条斜杠命令直接操作 Journal。需要鉴权的自定义端点额外传模型密钥的环境变量名。

```sh
mkdir -p tmp
lab=$(mktemp -d "$PWD/tmp/learn-s07.XXXXXX")
cat > "$lab/session-tools.mjs" <<'PLUGIN'
import { concurrentExecutorPlugin, sessionBranchPlugin, handoffPlugin } from "@smelter/pack-super-agent";

export const executor = concurrentExecutorPlugin();
export const fork = sessionBranchPlugin();
export const handoff = handoffPlugin();
PLUGIN

printf '%s\n' '在同一批中用 read 读取 README.md 和 package.json，再用一句话说明项目用途。' \
  '/handoff' "/fork review $lab/review.jsonl" |
  node apps/cli/dist/main.js --plain --session "$lab/main.jsonl" \
    --replace "executor-serial=$lab/session-tools.mjs#executor" \
    --plugin "$lab/session-tools.mjs#fork" --plugin "$lab/session-tools.mjs#handoff"
head -n 1 "$lab/review.jsonl"
```

终端会输出会话交接与新分支路径。分支文件首行的 `parentSessionId` 应等于主会话的 `sessionId`，且 `forkAtCursor` 指向复制时的完整记录数。若模型发出同批的两条 `read`，它们的工具结果会按调用顺序写入。若要装配 `spawn_subagent`，同时配置 `subagent` 角色与根任务预算。

下一章为窄决策单独配置端点，见 [s08 · 窄判断与冻结路由](s08-narrow-judge-and-router.md)。
