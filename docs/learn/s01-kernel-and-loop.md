# s01 · 微内核与持久化循环

**[ s01 ]** › [s02](s02-tools-and-environments.md) › [s03](s03-hooks-and-checkpoints.md) › [s04](s04-kv-cache-and-compaction.md) | [s05](s05-skills-and-memory.md) › [s06](s06-models-and-budget.md) › [s07](s07-concurrency-and-subagents.md) › [s08](s08-judge-and-router.md) | [s09](s09-mcp-and-camel.md) › [s10](s10-personal-gateway-and-cron.md) › [s11](s11-bounded-evolution-and-rsi.md) › [s12](s12-inspector-and-trajectories.md)

[课程总纲](README.md)

> *先落盘，再前进一步。*
>
> **Harness 层** · L1 微内核与 L2 标准运行时，插件装配与执行循环。

## 问题

模型发来两个工具调用，先写入 `result.txt`，再读回来核对。写入完成后进程退出，内存中的工具批次也随之消失。重启时，文件的确出现了，但程序没留下哪一次调用写的、读回核对是否发生、或者该从哪条消息继续。

把工具调用都攒在内存里，等一轮结束才记账，会让这种半完成状态难以解释。外部插件加入之后，还有另一个问题。模型、文件和会话服务由谁先启动？后面的插件启动失败时，谁负责关闭前面已经打开的会话？

## 解决方案

微内核按应用给定的步骤装配插件。CLI 在基础服务与模型注册表之间放入一个 `{ whenReady: extensions }` 组。组内插件可以等到后续步骤提供依赖，再按声明顺序安装已就绪的插件。工具过滤和 Loop 封闭仍是固定步骤。每个插件通过 `requires` 声明要用的服务，通过 `provide` 提供自己的服务，通过 `defer` 登记清理动作。内置和外部插件走同一个 `boot`，应用决定装哪些插件以及装配次序。

同一套生命周期能装起不同的模型、会话和执行器。负责模型与工具推进的 `loop` 本身也是插件，依赖这些服务对外提供的 Token。

```text
apps/cli              [store, session, model, ..., loop]
                                      |
                                      v
kernel                            boot(plugins)
                         setup ---> services ---> close
                                      |
                                      v
core          input --> [request] --> model --> [assistant]
                           ^                         |
                           |                         v
                           +---- [toolResult] <---- tool
                                      |
                        persist all before next request

[ ] marks a committed SessionRecord.
```

`Token` 的名字便于诊断，服务身份由它的 `Symbol` 决定。普通插件列表要求提供方在消费者之前。就绪组每成功安装一个插件便重新检查实际已发布的 Token；装配结束仍受阻时，错误中列出等待的插件和缺少的 Token。插件内部分配资源后即可登记清理，方便在 `setup` 尚未结束时失败回滚。

会话日志是只追加的预写式日志，`SessionLog` 表示读出的日志。当前 v4 格式的每条记录都是一个 `SessionRecord`，包括消息、模型请求、审批断点和预算记录。循环通过运行时的 `Session` 服务提交记录，读取现有文件则用 `readSessionLog`。`Transcript` 是供人阅读的对话视图，`trajectory` 是供训练管线使用的导出。 [v4 记录类型](../../packages/core/src/contracts.ts#L578-L591) · [运行时会话服务](../../packages/core/src/contracts.ts#L601-L627) · [s12 · 会话检查器与训练轨迹](s12-inspector-and-trajectories.md)

`Session` 递归冻结从 Store 加载的记录，也在新记录写入成功后冻结记录及其嵌套数据。`records()` 和 `snapshot()` 分别返回日志记录和对话消息的浅数组副本，调用方可以调整返回数组，里面的记录和消息仍是冻结的。 [加载时冻结](../../packages/core/src/session.ts#L36-L52) · [写入时冻结](../../packages/core/src/session.ts#L73-L85) · [数组读接口](../../packages/core/src/session.ts#L126-L133)

Python 桥读取 v4 时要求 `message` 记录的 `id` 非空且唯一，每条 `toolResult` 要与当前批次中尚未产出结果的工具调用匹配。主请求只能按接收顺序消费已物化、尚未消费的 `supplementIds`，对应用户消息也须按顺序出现在请求中。v1–v3 会话仍可只读检查和导出，CLI 续接要求 v4。 [消息与工具批次校验](../../bridges/python/session_log.py#L181-L214) · [补充输入校验](../../bridges/python/session_log.py#L240-L262) · [旧版读取](../../bridges/python/session_log.py#L139-L148) · [CLI 续接检查](../../apps/cli/src/composition.ts#L123-L135)

每道提交边界都限制下一步能做什么。

| 等待落盘的记录 | 成功提交后可以做什么 | 写入失败时停在哪里 |
| --- | --- | --- |
| `request` | 发出对应的模型请求 | 这次模型调用尚未开始 |
| 助手消息 `assistant` | 执行这条消息中的工具 | 整个工具批次尚未开始 |
| 单条 `toolResult` | 串行工具可推进到下一调用，并行读取可按原顺序提交下一结果，整个批次结清后可准备下一次请求 | 当前工具可能已有副作用，已启动的并行读取可能仍在完成，后续写入和模型请求停下 |

第三道边界尤其重要。崩溃发生在工具动作与结果提交之间时，已提交的助手消息仍能说明原来调用了什么。恢复时可以把缺少确认的结果记为中断，具体文件或外部状态需要按实际结果核对。

## 源码拆解

### 成功返回的 setup 才会发布服务

下面这段先等待 `setup`，再把暂存服务移入已安装的服务表。安装过程中出错会进入回滚。回滚时先清理消费者，此时它仍能取到依赖的提供方。参见[内核清理逻辑](../../packages/kernel/src/index.ts#L79-L92)。

[`packages/kernel/src/index.ts`](../../packages/kernel/src/index.ts#L143-L161)

```ts
      try {
        const cleanup = await plugin.setup(ctx);
        if (cleanup !== undefined) ctx.defer(cleanup);
      } finally {
        settingUp = false;
      }
      signal.throwIfAborted();
      for (const [key, value] of pending) {
        services.set(key, value);
        scope.keys.push(key);
      }
    }
  } catch (error) {
    const errors = await disposeAll();
    if (errors.length) {
      throw new AggregateError([error, ...errors], "插件安装失败，回滚也有错误", { cause: error });
    }
    throw error;
  }
```

内核源码 175 行，只处理依赖、生命周期和清理。模型、工具与 `Session` 的接口在运行时定义。应用的 `--replace` 会换掉装配清单中的插件，替换插件仍需满足消费方声明的 Token 契约。 [CLI 装配](../../apps/cli/src/composition.ts#L261-L278)

CLI 默认装配 `concurrentExecutorPlugin()`。同一批次中，连续声明 `readOnly` 和 `concurrencySafe` 的工具最多同时执行四个，结果仍按调用顺序逐条提交。写入等其他工具构成串行屏障，等前面的读取结清才执行，后续调用也要等它结束。可用 `--replace executor=路径[#导出名]` 换入同样提供 `ExecutorToken` 的执行器，例如核心的串行执行器。 [默认装配与替换槽](../../apps/cli/src/composition.ts#L189-L208) · [并发上限](../../packs/super-agent/src/concurrent-executor.ts#L21-L26) · [提交顺序](../../packs/super-agent/src/concurrent-executor.ts#L74-L87) · [读并发与写屏障](../../packs/super-agent/src/concurrent-executor.ts#L95-L117)

CLI 默认注册 `/fork [分支名] [目标路径]` 和 `/handoff [目标]`。前者把已提交记录复制到新的会话文件，后者从当前日志汇总 Markdown 交接信息，两者都不发起模型请求。 [工作流插件装配](../../apps/cli/src/composition.ts#L278-L284) · [分支命令](../../packs/super-agent/src/branching.ts#L74-L95) · [交接命令](../../packs/super-agent/src/handoff.ts#L137-L149)

### 助手消息先于工具批次

循环收到模型回复后先提交助手消息，接下来才处理停止原因或进入工具批次。

[`packages/core/src/loop.ts`](../../packages/core/src/loop.ts#L332-L368)

```ts
            await commit(response);
            signal.throwIfAborted();

            if (response.stopReason === "error") return outcome("failed", response.errorMessage ?? "model");
            if (response.stopReason === "aborted") return outcome("cancelled", "model_aborted");
            if (response.stopReason === "length") {
              const truncatedCalls = toolCalls(response);
              const remaining = contextInput.remainingRequests();
              const canContinue = !singleStep && outputLimitContinuations < maxOutputLimitContinuations
                && (remaining === undefined || remaining > 0);
              if (!canContinue) return outcome("limited", "output_limit");
              outputLimitContinuations++;
              for (const call of truncatedCalls) {
                signal.throwIfAborted();
                await commit({
                  role: "toolResult", toolCallId: call.id, toolName: call.name,
                  content: [{ type: "text", text: "上一轮响应达到输出长度上限（output_limit），未执行可能截断的工具调用。请缩小单次改动或分步执行。" }],
                  isError: true, timestamp: Date.now(),
                  details: { status: "truncated", reason: "output_limit" },
                });
              }
              await observe.notice("loop", `响应达到输出长度上限，自动发起第 ${outputLimitContinuations}/${maxOutputLimitContinuations} 次续跑。`);
              pendingTailObservations = [{
                id: `output-limit:${runId}:${outputLimitContinuations}`,
                owner: "loop", source: "output-limit-continuation", createdAt: Date.now(),
                text: truncatedCalls.length
                  ? "上一轮响应触发输出长度上限（output_limit），其中的工具调用未执行。请拆小单次改动或分步输出后继续。"
                  : "上一轮响应触发输出长度上限（output_limit）并被截断。请从截断处继续未完成部分，并拆小单次输出。",
              }];
              continue;
            }
            const calls = toolCalls(response);
            if (calls.length) {
              const terminal = await batch(calls);
              if (terminal) return terminal;
              continue;
            }
```

`request` 在调用 `model.generate` 前等待 `session.appendRequest`。请求内容按哈希复用消息 blob，会话日志先追加需要的 blob，再追加引用它们的 `request`。工具成功执行后，串行执行器等待结果提交再通知 `afterTool`。拒绝分支单独通知 `onDenied`。 [提交请求](../../packages/core/src/loop.ts#L137-L162) · [追加请求与 blob](../../packages/core/src/session.ts#L142-L154) · [提交工具结果](../../packages/core/src/executor.ts#L191-L216) · [提交拒绝结果](../../packages/core/src/executor.ts#L24-L34)

CLI 持久会话选用带同步写入的 JSONL Store。追加失败后，Store 尝试截断未提交的尾部，当前句柄停止写入。模型的流式文字仍可在助手消息提交前显示，判断已提交状态要看会话日志。 [持久会话选用的 Store](../../apps/cli/src/composition.ts#L170-L172) · [追加与回滚](../../packages/core/src/store.ts#L160-L184)

用 `--resume` 打开 TUI 时，界面从 `session.activeContext()` 回放历史，已压缩的会话会显示摘要与保留的消息。使用交互式 `--plain` 时，生成中按一次 Ctrl-C 会取消当前生成并返回输入提示，空闲时按 Ctrl-C 会退出。 [TUI 历史入口](../../apps/cli/src/cli.ts#L148-L152) · [历史投影](../../packages/core/src/context-history.ts#L65-L73) · [历史渲染](../../apps/cli/src/tui.ts#L229-L233) · [Ctrl-C 分发](../../apps/cli/src/cli.ts#L23-L35) · [纯文本交互](../../apps/cli/src/cli.ts#L154-L173)

## 与 Pi 本体 / Claude Code 的惯例与取舍

| 观察点 | Pi 本体 | Claude Code | nano-agent-smelter |
| --- | --- | --- | --- |
| 循环 | `runLoop` 处理模型输出和工具调用，可走串行或并行工具分发。 [Agent 循环](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/agent/src/agent-loop.ts) | 在收集上下文、行动、验证之间迭代。 [运行原理](https://code.claude.com/docs/en/how-claude-code-works#the-agentic-loop) | CLI 默认并行读取、串行写入，工具结果按调用顺序落盘 |
| 扩展 | coding agent 用扩展 API 注册工具、命令和事件处理程序。 [扩展 API](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/extensions.md) | 用 Hooks、Skills 和 MCP 给现成应用增加能力。 [扩展概览](https://code.claude.com/docs/en/features-overview) | 应用先选装配清单，内外插件共享依赖、setup 与清理合同 |
| 会话 | SessionManager 保存可分支的会话条目。 [SessionManager](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/core/session-manager.ts) | 将消息、工具调用与结果保存为 JSONL，可续接或分叉。 [会话](https://code.claude.com/docs/en/how-claude-code-works#work-with-sessions) | 源码显式等待三处提交。同步写入有 I/O 开销，记录可供恢复与审计 |

## 动手试一试

以下命令从仓库根目录运行。安装、构建和模型端点设置见[课程总纲](README.md)。

### 运行零 API 测试

```sh
node --test --test-name-pattern='三个提交边界' packages/core/test/loop-executor.test.mjs
```

测试用串行执行器分别让 `request`、助手消息、第一条工具结果的写入失败，数一数每种情况下模型和工具实际调用了几次。三个子测试应通过。尤其留意第三个子测试，第一件工具已经执行，第二件工具和下一次模型调用都还没开始。

### 用 CLI 读回会话日志

这一步会请求已配置的模型。按[课程总纲的端点设置](README.md#接真实模型生成一份自己的会话日志)准备环境，再在独立的练习目录读取一个小文件。

```sh
mkdir -p tmp/learn-s01
printf 'commit before advance\n' > tmp/learn-s01/input.txt
node apps/cli/dist/main.js \
  --cwd tmp/learn-s01 --session session.jsonl --max-requests 4 \
  --prompt '请调用 read 读取 input.txt，然后原样复述该行。'
```

`--session` 用于创建新会话。重做时换一个会话文件名。终端应打印出 `commit before advance`，再用下面的命令观察追加顺序。

```sh
node --input-type=module <<'JS'
import { readFileSync } from "node:fs";
const lines = readFileSync("tmp/learn-s01/session.jsonl", "utf8").trimEnd().split("\n");
for (const line of lines) {
  const r = JSON.parse(line);
  if (r.type === "request") console.log("request", r.index);
  if (r.type === "message") console.log("message", r.message.role, r.message.toolName ?? "");
}
JS
```

成功时能看到用户消息，随后是 `request 1`、`assistant`、`toolResult read`，之后才有 `request 2`。工具是否实际读取文件，可以用会话日志中的 `toolResult` 核对。

下一章用同一个循环，观察这些工具究竟在哪个目录和进程里执行。

[下一章 · 标准工具与执行环境](s02-tools-and-environments.md)
