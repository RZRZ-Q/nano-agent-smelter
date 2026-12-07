# s10 · 个人网关与定时任务

[s01](s01-kernel-and-loop.md) › [s02](s02-tools-and-environments.md) › [s03](s03-hooks-and-checkpoints.md) › [s04](s04-kv-cache-and-compaction.md) | [s05](s05-skills-and-memory.md) › [s06](s06-models-and-budget.md) › [s07](s07-concurrency-and-subagents.md) › [s08](s08-judge-and-router.md) | [s09](s09-mcp-and-camel.md) › **[ s10 ]** › [s11](s11-bounded-evolution-and-rsi.md) › [s12](s12-inspector-and-trajectories.md)

[课程总纲](README.md)

> *入口可以有多个，会话只有一个写入者。*
>
> **Harness 层** · L3 能力包与 L4 应用，长期会话、事件入口与主动唤醒。

## 问题

在网页里让 Agent 整理一份日报。运行期间，聊天通道上又来了同一会话的补充。
如果两个入口各开一个 App，共用一份会话日志，它们会争用写锁，补充也进不了正在运行的那轮。

现在加上定时检查。每分钟看一次输入目录有没有新文件，很多时候只需要一次目录比较。
如果每个 tick 都进入主循环，空目录也会不断变成模型请求。
Webhook 重试还可能把同一条消息送进来两次，因此接收层要先确定入口、会话和触发资格。

## 解决方案

```text
  HTTP POST /api/sessions/:id/messages -------------------+
                                                           |
  Webhook -> HMAC + replay check -> conversationId --------+
                                                           |
  Heartbeat / Cron -> preFilter -> run --------------------+
                  |                                        v
                  +-> skip -> event            +-----------------------+
                                                | SessionPool keyed by |
                                                | sessionId            |
                                                +-----------+-----------+
                                                            |
                                       +--------------------+----------------+
                                       |                                     |
                               App + Session Log A                   App + Session Log B
                               run / supplement                      run / supplement
```

1. **会话归属**。`SessionPool` 按 Gateway 的路由会话 ID 复用 App。路由 ID 对应日志文件名 `<id>.jsonl`，日志头的 `header.sessionId` 由 `Session` 服务独立生成 UUID。不同会话可以并行。同一会话在 run 或审批续跑期间收到的普通消息走 `loop.supplement`。会话空闲后，池可关闭 App 并释放写锁，下一次再从 JSONL 续接。 [路由 ID 与文件名](../../apps/gateway/src/session-pool.ts#L609-L617) · [日志头](../../packages/core/src/session.ts#L100-L109) · [驱逐与续接测试](../../apps/gateway/test/gateway.test.mjs#L246-L263)
2. **通道入口**。Gateway 将 `ChannelMessage.conversationId` 映射为会话 ID。Webhook 按原始字节验签，通道默认只能投递普通消息，显式授权的发送者可处理审批。管理 HTTP API 可独立设置 Bearer Token，两种凭据分别保护各自入口。 [通道投递](../../apps/gateway/src/gateway.ts#L269-L342) · [Webhook 验签](../../packs/personal/src/channels.ts#L175-L187) · [管理 API 鉴权](../../apps/gateway/src/gateway.ts#L396-L400)
3. **主动唤醒**。Heartbeat 用 `intervalMs`，Cron 用五字段的 UTC 表达式，两者都先做资格检查和任务预筛（`preFilter`）。调度器按会话抑制重叠，用轮转顺序分配并发容量。冷却与运行次数上限把高频信号挡在主循环入口外。 [Cron 解析](../../packs/personal/src/scheduler.ts#L75-L107) · [运行资格](../../packs/personal/src/scheduler.ts#L176-L178) · [调度时间与并发](../../packs/personal/src/scheduler.ts#L271-L308)

独立进程通过 `createGateway({ channels, jobs })` 配装通道和任务。Personal pack 的 `schedulerPlugin` 还支持通过 HTTP Judge 执行定时任务预筛，Judge 需要目标会话的 Session 服务和根账本。Gateway 的 `GatewayJob.preFilter` 接受函数，语义过滤的声明式配置属于 pack 的调度接口。 [Gateway 配置接口](../../apps/gateway/src/gateway.ts#L14-L28) · [调度插件](../../packs/personal/src/scheduler.ts#L379-L410)

## 源码拆解

### 同一会话的补充走同一个 Loop

`sendMessage` 在池里取出已有 App。当前 run 可接收补充时，消息经 `supplement` 提交，并以 `kind: "supplement"` 返回。若运行已停止接收补充，Gateway 返回 409。新通道输入的稳定标识与任务开始、补充或审批决定写入同一条日志。任务已有成功/挂起/受限终态而回执尚未保存时，重投会从已提交的回答恢复回执；若日志只记录了开始，或任务以 `failed` / `cancelled` 结束且未写回执，同一输入重投返回 409，不静默吞错也不盲目重跑。远端已收回执而本地尚未记下送达时，接收方可按通道、会话和回复的 `replyToId` 去重。

[`apps/gateway/src/session-pool.ts`](../../apps/gateway/src/session-pool.ts#L282-L302)

```ts
      if (!command) {
        if (entry.running === "run" || entry.running === "approval") {
          let supplement: SupplementRecord;
          try {
            supplement = await loop.supplement(input, inputId);
          } catch (error) {
            if (error instanceof Error && error.message === "当前任务无法接收补充") {
              throw new SessionPoolError("busy", 409, "当前任务已停止接收补充，请稍后重试", { cause: error });
            }
            throw error;
          }
          await this.options.onEvent?.(sessionId, { type: "supplement", supplement });
          const response: SessionMessageResult = { kind: "supplement", supplement, text: "" };
          await options.onCommitted?.(session, response);
          return response;
        }
        const run = await this.startRun(entry, app, input, capture.observe, { signal, inputId });
        const response: SessionMessageResult = { kind: "run", run, text: capture.text };
        await options.onCommitted?.(session, response);
        return response;
      }
```

### 签名覆盖时间与正文

签名输入是 Unix 毫秒时间戳、一个句点和未经解析的请求体。重新序列化 JSON 可能改变空格或键顺序，也会改变参与签名的字节。
验签通过后，通道以签名作重放键。处理中与已成功处理的重复投递都会被挡住，接收回调失败时释放占位，允许重试。 [重放处理](../../packs/personal/src/channels.ts#L188-L206)

[`packs/personal/src/channels.ts`](../../packs/personal/src/channels.ts#L175-L187)

```ts
      const time = header(headers, "x-smelter-timestamp") ?? "";
      const signature = header(headers, "x-smelter-signature") ?? "";
      const timestamp = Number(time);
      const now = Date.now();
      if (!/^\d{1,16}$/.test(time) || !Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > toleranceMs ||
          !/^[0-9a-f]{64}$/i.test(signature)) {
        throw new WebhookChannelError(401, "Webhook 签名或时间戳无效");
      }
      // 发送方签名的字节为 Unix 毫秒时间戳、一个点和未经解析的正文。
      const mac = createHmac("sha256", secret).update(`${time}.`).update(rawBody).digest();
      if (!timingSafeEqual(mac, Buffer.from(signature, "hex"))) {
        throw new WebhookChannelError(401, "Webhook 签名或时间戳无效");
      }
```

### 跳过时主模型唤醒零次

确定性规则只需返回 `true` 或 `"run"` 即可放行。用 Judge 时先取目标会话，从目标会话日志核验辅助回复，并把通过后的 `scheduled` run 接到同一个根任务。预筛通过后，`proceed` 为真，调度器进入主循环。 [Judge 调用与辅助回复](../../packs/personal/src/scheduler.ts#L207-L225)

[`packs/personal/src/scheduler.ts`](../../packs/personal/src/scheduler.ts#L235-L256)

```ts
      const rootTaskId = randomUUID();
      let target: SchedulerSession | undefined;
      let proceed = true;
      if (typeof preFilter === "function") {
        const choice = await preFilter(context);
        proceed = choice === true || choice === "run";
      } else if (preFilter) {
        const input = preFilter.input ? await preFilter.input(context) : job.prompt;
        if (!nonblank(input)) throw new Error(`任务 ${job.id} 的 Judge 需要非空输入`);
        signal.throwIfAborted();
        target = await resolveSession(job.sessionId, signal);
        signal.throwIfAborted();
        proceed = await judgeAllows(job, input, preFilter.question, target, rootTaskId);
      }
      signal.throwIfAborted();
      if (proceed) {
        target ??= await resolveSession(job.sessionId, signal);
        signal.throwIfAborted();
        entry.runs++;
        await target.loop.run(job.prompt, observer, { kind: "scheduled", rootTaskId, ledger: target.ledger, signal });
        return;
      }
```

可以用文件清单做预筛。清单无变化时产生 `job-skipped`，原因是 `pre-filter`。容量不足时产生 `job-deferred`，保留到期时间供后续 tick 处理。预筛或运行调用抛出错误时产生 `job-failed`。 [调度事件](../../packs/personal/src/scheduler.ts#L257-L262) · [容量延后](../../packs/personal/src/scheduler.ts#L285-L290)

## 与 Pi 本体 / Claude Code 的惯例与取舍

| 机制 | Pi 本体 | Claude Code | nano-agent-smelter |
| --- | --- | --- | --- |
| 常驻接口 | RPC 用 stdio JSON 控制常驻 Pi 子进程 | Remote Control 可接到本机运行的会话 | HTTP 和 SSE 接在 Gateway 会话池上 |
| 外部事件 | RPC 可提交 `prompt`、`steer` 和 `follow_up`，集成方负责接入事件 | Channels 用 MCP 向运行中的会话推送外部事件 | Webhook 原始字节验签，适配器把会话标识交给池 |
| 定时触发 | 进程调用方可在自选时间发 RPC 命令 | `/loop` 在会话内调度，另有 Desktop 和云端定时任务 | 同一进程内按间隔或 UTC Cron 触发，预筛通过后进入 Loop |

如果你已有一个常驻进程，RPC 或 Channels 足以把事件送到对应入口。Gateway 把会话选择、写锁与触发状态集中在宿主，适合让多个入口共享一套落盘约定。 [Pi RPC](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/rpc.md) · [Claude Code Remote Control](https://code.claude.com/docs/en/remote-control) · [Claude Code Channels](https://code.claude.com/docs/en/channels) · [Claude Code 定时任务](https://code.claude.com/docs/en/scheduled-tasks)

## 动手试一试

在仓库根目录构建后，跑 Webhook、确定性 Heartbeat 与 Cron 的零 API 验证。

```sh
node --test --test-name-pattern '签名 Webhook 进入同一会话|确定性心跳跳过主模型|cron 只运行唤醒时' \
  apps/gateway/test/gateway.test.mjs packs/personal/test/scheduler.test.mjs
```

测试通过时，篡改与重放均不会增加模型请求，Heartbeat 在规则未通过时产生跳过事件。Cron 在同一个匹配分钟内反复 tick，只运行一次。

再启动回环网关。独立 Gateway 默认监听 `127.0.0.1`，使用 vLLM 回环预设 `http://127.0.0.1:8000/v1`，工具审批默认采用 `checkpoint`。本地管理命令可以在模型端点离线时使用。计划运行真实推理时，先把 `VLLM_MODEL` 设为本地 vLLM 提供的模型 ID。 [Gateway 启动选项](../../apps/gateway/src/main.ts#L6-L18) · [会话装配](../../apps/gateway/src/session-pool.ts#L629-L650)

```sh
mkdir -p tmp/learn-s10
SMELTER_HOME="$PWD/tmp/learn-s10/home" node apps/gateway/dist/main.js \
  --cwd "$PWD/tmp/learn-s10" --provider vllm --base-url http://127.0.0.1:8000/v1 \
  --model "${VLLM_MODEL:-local}" --port 3930
```

在第二个终端向同一会话提交管理命令，然后读取会话详情。

```sh
curl -fsS -H 'Content-Type: application/json' -d '{"text":"/help"}' \
  http://127.0.0.1:3930/api/sessions/course-s10/messages
curl -fsS http://127.0.0.1:3930/api/sessions/course-s10
```

第一条返回 `kind: "command"` 和命令清单，第二条的外层 `sessionId` 为 `course-s10`，`header.sessionId` 是这份会话日志的 UUID。浏览器打开 `http://127.0.0.1:3930/` 可以看到同一个会话。

已按[总纲配置本地 vLLM](README.md#接真实模型生成一份自己的会话日志)时，可以向同一会话发送普通消息。使用刚才用实际模型 ID 启动的 Gateway。

```sh
curl -fsS -H 'Content-Type: application/json' -d '{"text":"请只回复：网关已连通。"}' \
  http://127.0.0.1:3930/api/sessions/course-s10/messages
```

这次发起真实模型请求。响应的 `kind` 是 `run`，会话详情里会出现本轮用户与助手消息。用 `Ctrl+C` 关闭启动网关的终端进程。

[上一章 · MCP 与 CaMeL](s09-mcp-and-camel.md) · [下一章 · 有界演化与 RSI](s11-bounded-evolution-and-rsi.md)
