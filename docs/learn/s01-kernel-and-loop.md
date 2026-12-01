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

微内核按应用给定的顺序装配插件。每个插件通过 `requires` 声明要用的服务，通过 `provide` 提供自己的服务，通过 `defer` 登记清理动作。内置和外部插件走同一个 `boot`，应用决定装哪些插件以及装配次序。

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
                          persist each before next tool

[ ] marks a committed SessionRecord.
```

`Token` 的名字便于诊断，服务身份由它的 `Symbol` 决定。应用传入提供方在前、消费者在后的顺序，内核按该顺序检查依赖。插件内部分配资源后即可登记清理，方便在 `setup` 尚未结束时失败回滚。

会话日志是只追加的预写式日志，`SessionLog` 表示读出的日志。当前 v4 格式的每条记录都是一个 `SessionRecord`，包括消息、模型请求、审批断点和预算记录。循环通过运行时的 `Session` 服务提交记录，读取现有文件则用 `readSessionLog`。`Transcript` 是供人阅读的对话视图，`trajectory` 是供训练管线使用的导出。 [v4 记录类型](../../packages/core/src/contracts.ts#L552-L565) · [运行时会话服务](../../packages/core/src/contracts.ts#L575-L601) · [s12 · 会话检查器与训练轨迹](s12-inspector-and-trajectories.md)

每道提交边界都限制下一步能做什么。

| 等待落盘的记录 | 成功提交后可以做什么 | 写入失败时停在哪里 |
| --- | --- | --- |
| `request` | 发出对应的模型请求 | 这次模型调用尚未开始 |
| 助手消息 `assistant` | 执行这条消息中的工具 | 整个工具批次尚未开始 |
| 单条 `toolResult` | 推进到下一工具，或在批次结束后准备下一次请求 | 当前工具可能已有副作用，后续动作停下 |

第三道边界尤其重要。崩溃发生在工具动作与结果提交之间时，已提交的助手消息仍能说明原来调用了什么。恢复时可以把缺少确认的结果记为中断，具体文件或外部状态需要按实际结果核对。

## 源码拆解

### 成功返回的 setup 才会发布服务

下面这段先等待 `setup`，再把暂存服务移入已安装的服务表。安装过程中出错会进入回滚。回滚时先清理消费者，此时它仍能取到依赖的提供方。参见[内核清理逻辑](../../packages/kernel/src/index.ts#L55-L68)。

[`packages/kernel/src/index.ts`](../../packages/kernel/src/index.ts#L119-L137)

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

内核源码约 150 行，只处理依赖、生命周期和清理。模型、工具与 `Session` 的接口在运行时定义。应用的 `--replace` 也只是换掉装配清单中的插件，替换插件仍需满足消费方声明的 Token 契约。见 [CLI 装配](../../apps/cli/src/composition.ts#L257-L279)。

### 助手消息先于工具批次

循环等待 `request` 返回后提交助手消息，接下来才处理停止原因或进入工具批次。

[`packages/core/src/loop.ts`](../../packages/core/src/loop.ts#L274-L289)

```ts
            const messages = contextMessages(assembly);
            context.assertFits(messages, configuration, mainRole);
            const { response } = await request(messages, maxOutputTokens, mainRole, assembly, supplements.map(item => item.id));
            for (const item of supplements) materialized.delete(item.id);
            await commit(response);
            signal.throwIfAborted();

            if (response.stopReason === "error") return outcome("failed", response.errorMessage ?? "model");
            if (response.stopReason === "aborted") return outcome("cancelled", "model_aborted");
            if (response.stopReason === "length") return outcome("limited", "output_limit");
            const calls = toolCalls(response);
            if (calls.length) {
              const terminal = await batch(calls);
              if (terminal) return terminal;
              continue;
            }
```

`request` 在调用 `model.generate` 前等待 `session.appendRequest`。请求内容按哈希复用消息 blob，会话日志先追加需要的 blob，再追加引用它们的 `request`。执行器的串行循环等待每条结果提交，再通知对应的 `afterTool` 或 `onDenied` Hook。见[提交请求](../../packages/core/src/loop.ts#L127-L152)、[追加请求与 blob](../../packages/core/src/session.ts#L133-L146)和[提交工具结果](../../packages/core/src/executor.ts#L138-L157)。

CLI 持久会话选用带同步写入的 JSONL Store。追加失败后，Store 尝试截断未提交的尾部，当前句柄停止写入。模型的流式文字仍可在助手消息提交前显示，判断已提交状态要看会话日志。参见[持久会话选用的 Store](../../apps/cli/src/composition.ts#L170-L172)和[追加与回滚](../../packages/core/src/store.ts#L160-L184)。

## 与 Pi 本体 / Claude Code 的惯例与取舍

| 观察点 | Pi 本体 | Claude Code | nano-agent-smelter |
| --- | --- | --- | --- |
| 循环 | `runLoop` 处理模型输出和工具调用，可走串行或并行工具分发。 [Agent 循环](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/agent/src/agent-loop.ts) | 在收集上下文、行动、验证之间迭代。 [运行原理](https://code.claude.com/docs/en/how-claude-code-works#the-agentic-loop) | 基础串行执行器逐条等待结果落盘，适合从日志定位停点 |
| 扩展 | coding agent 用扩展 API 注册工具、命令和事件处理程序。 [扩展 API](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/extensions.md) | 用 Hooks、Skills 和 MCP 给现成应用增加能力。 [扩展概览](https://code.claude.com/docs/en/features-overview) | 应用先选装配清单，内外插件共享依赖、setup 与清理合同 |
| 会话 | SessionManager 保存可分支的会话条目。 [SessionManager](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/core/session-manager.ts) | 将消息、工具调用与结果保存为 JSONL，可续接或分叉。 [会话](https://code.claude.com/docs/en/how-claude-code-works#work-with-sessions) | 源码显式等待三处提交。同步写入有 I/O 开销，记录可供恢复与审计 |

## 动手试一试

以下命令从仓库根目录运行。安装、构建和模型端点设置见[课程总纲](README.md)。

### 运行零 API 测试

```sh
node --test --test-name-pattern='三个提交边界' packages/core/test/loop-executor.test.mjs
```

测试分别让 `request`、助手消息、第一条工具结果的写入失败，数一数每种情况下模型和工具实际调用了几次。三个子测试应通过。尤其留意第三个子测试，第一件工具已经执行，第二件工具和下一次模型调用都还没开始。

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
