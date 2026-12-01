# s09 · MCP 渐进发现与 CaMeL 能力边界

[s01](s01-kernel-and-loop.md) › [s02](s02-tools-and-environments.md) › [s03](s03-hooks-and-checkpoints.md) › [s04](s04-kv-cache-and-compaction.md) | [s05](s05-skills-and-memory.md) › [s06](s06-models-and-budget.md) › [s07](s07-concurrency-and-subagents.md) › [s08](s08-judge-and-router.md) | **[ s09 ]** › [s10](s10-personal-gateway-and-cron.md) › [s11](s11-bounded-evolution-and-rsi.md) › [s12](s12-inspector-and-trajectories.md)

[课程总纲](README.md)

> *目录按需查，工具按真名审。*
>
> **Harness 层** · L3 能力包，生态接入与信息流治理。

## 问题

给一个做统计的 Agent 接上 MCP，服务里有两个工具，启动时把参数声明一并暴露给模型很方便。
同一个连接扩到几十个工具后，一次仅计算四个数的任务也要携带整个工具目录。
若连接重建后目录变化，旧声明与当前可调用的工具还可能对不上。

把工具藏到一个通用派发器后面，另一个问题接着出现。
策略如果只看见 `mcp_call`，就分不清读取统计数据和把数据交给另一个服务。
即使准确识别了目标工具，宿主还要回答一个问题。上个工具的结果能否作为这次调用的输入？

假设一个结果只能送到汇点 A，另一个结果可送到 A、B。
取两者计算出的新值若继承 A、B，第二个输入的权限就扩大了第一个输入的使用范围。
规则应当随数据合并，留给新值的合法汇点只有 A。

## 解决方案

```text
                            stdio subprocess
                         +--------------------+
  MCP Client  ---------->| initialize         |
             JSON-RPC    | tools/list         |
                         | tools/call         |
                         +--------------------+
                            HTTP or SSE reply

  eager boot  --------->  registered mcp__<server>__<tool>  ---+
                                                              |
  deferred boot ------->  mcp_list_tools -> mcp_call ---------+
                                                              v
                                   canonical tool name -> policy Hook
                                                              |
  ValueRefs -> sources / tags union -> allowed sinks intersection
                                                              |
                                            allow -> execute -> Session Log
```

- **传输**。客户端直接处理 JSON-RPC。`stdio` 用换行分隔消息，服务是宿主启动的子进程，只继承 `PATH`、`HOME` 等白名单中的基础环境变量。服务配置的 `env` 可显式补充或覆盖变量。宿主的 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY` 等凭据默认不传入子进程。Streamable HTTP 用原生 `fetch` 发 POST，接收 JSON 或 SSE 回复，并维护协商后的协议版本和服务端返回的 MCP 会话 ID。两条路都先握手、再列工具、再执行调用。 [stdio 环境白名单](../../packs/ecosystem/src/mcp-client.ts#L61-L65) · [stdio 子进程](../../packs/ecosystem/src/mcp-client.ts#L137-L146) · [stdio 换行分帧](../../packs/ecosystem/src/mcp-client.ts#L207-L254) · [HTTP 请求与会话](../../packs/ecosystem/src/mcp-client.ts#L317-L360) · [HTTP 响应解析](../../packs/ecosystem/src/mcp-client.ts#L265-L309) · [握手](../../packs/ecosystem/src/mcp-client.ts#L412-L427)
- **发现**。`eager` 启动时枚举并注册工具。`deferred` 启动时注册 `mcp_list_tools` 和 `mcp_call` 两个通用工具。列表可以分页，指定工具原名时结果会带上它的 `inputSchema`，静态工具集保持稳定。 [延迟发现](../../packs/ecosystem/src/mcp-client.ts#L612-L644) · [启动时枚举](../../packs/ecosystem/src/mcp-client.ts#L682-L693)
- **派发**。延迟模式把 `server` 和 `tool` 规范化成 `mcp__<server>__<tool>`。目标有自己的 Hook 调用标识，外层 `mcp_call` 负责会话结果提交。实际调用还会检查服务允许列表、当前传输的工具目录和参数 Schema。 [目标派发](../../packs/ecosystem/src/mcp-client.ts#L645-L676) · [调用校验](../../packs/ecosystem/src/mcp-client.ts#L472-L485)
- **来源**。CaMeL 在宿主的 `CapabilityLedger` 中将 `ValueRef` 对应到来源、污点、可信级别和允许汇点。外部结果默认带 `external` 标签且允许汇点为空。宿主可配置来源分类，也可显式启用控制流传播。 [来源分类](../../packs/sandbox-security/src/camel.ts#L169-L180)

`McpServerNamesToken` 提供本次装配的只读服务名列表，`CaMeLToken` 提供来源与污点账本。两个 pack 通过公开的 Tools、Hooks 和 Session 合同接入。 [服务名列表](../../packs/ecosystem/src/mcp-client.ts#L591-L602) · [来源与污点账本](../../packs/sandbox-security/src/camel.ts#L33-L45) · [账本发布与 Hook](../../packs/sandbox-security/src/camel.ts#L241-L244)

## 源码拆解

### 让策略看见实际工具名

延迟派发在网络调用之前构造规范工具名，将参数交给 Hook。这个目标调用即使经由外层通用工具发起，其他策略也能根据同一个名字审查。

[`packs/ecosystem/src/mcp-client.ts`](../../packs/ecosystem/src/mcp-client.ts#L645-L662)

```ts
          async execute(args, context) {
            const target = args as { server: string; tool: string; arguments: JsonObject };
            const dispatch = connectionFor(target.server).prepareCall(target.tool, target.arguments, context.signal);
            const name = toolName(target.server, target.tool);
            const { cwd, signal, scope } = context;
            // 目标调用单独关联 Hook，外层 mcp_call 仍负责会话结果提交。
            const input = { name, callId: randomUUID(), args: target.arguments, cwd, signal, scope };
            const decision = await hooks.checkTool(input);
            if (decision.decision !== "allow") {
              const { blockedBy, reason } = decision;
              await hooks.notifyDenied({ ...input, blockedBy: blockedBy!, reason: reason! });
              const requiresApproval = decision.decision === "suspend";
              const action = requiresApproval ? "要求审批" : "拒绝";
              return {
                content: [{ type: "text", text: `未执行：插件 ${blockedBy} ${action}工具 ${name}：${reason}` }],
                isError: true, details: { blockedBy, reason, ...(requiresApproval ? { requiresApproval } : {}) },
              };
            }
```

### 合并标签时保留限制

`sources` 和 `taintTags` 分别取并集。可信级别按 `untrusted`、`derived`、`trusted` 的顺序取更保守的一档。已有明确汇点约束时逐个取交集。CaMeL 在合并之前会给未显式许可的带污点标签补上空列表，避免另一份输入意外放行它。 [`mergeCapabilities`](../../packs/sandbox-security/src/camel.ts#L135-L140)

[`packs/sandbox-security/src/camel.ts`](../../packs/sandbox-security/src/camel.ts#L16-L31)

```ts
export function mergeLabels(labels: readonly SourceLabel[]): SourceLabel {
  const sources = new Set<string>();
  const taintTags = new Set<string>();
  let trust: SourceLabel["trust"] = "trusted";
  let sinks: Set<string> | undefined;
  for (const label of labels) {
    for (const source of label.sources) sources.add(source);
    for (const tag of label.taintTags) taintTags.add(tag);
    if (label.trust === "untrusted" || (label.trust === "derived" && trust === "trusted")) trust = label.trust;
    if (label.allowedSinks !== undefined) {
      const allowed = new Set(label.allowedSinks);
      sinks = sinks === undefined ? allowed : new Set([...sinks].filter(sink => allowed.has(sink)));
    }
  }
  return { sources: [...sources], trust, taintTags: [...taintTags], ...(sinks === undefined ? {} : { allowedSinks: [...sinks] }) };
}
```

参数扫描识别嵌套在结构里的 `valueRef` 和字符串中的 `camel:…` 引用。受保护工具始终通过 `CapabilityLedger` 审查这些引用，跨 run 使用旧引用也沿用该值的汇点限制。单模型把外部结果改写成不含引用的普通文本时，默认配置不会因这段文本的来源拦截调用。 [引用扫描与默认选项](../../packs/sandbox-security/src/camel.ts#L112-L146) · [汇点审查](../../packs/sandbox-security/src/camel.ts#L241-L271)

`propagateControlFlow: true` 在会话内累积控制流污点，参数未携带引用的受保护调用也会被审查。后续 run 仍可能看到旧结果或摘要，可配合 `onViolation: "checkpoint"` 逐次审批。`propagateControlFlow: "run"` 将传播范围限定为同一 `runId`，适合由调用方保证跨轮隔离的场景。显式值引用在两种模式下都受汇点约束。检查结果可从会话日志的 `camel-intent`、`camel-denied` 和 `camel-receipt` 核对。 [记录污点](../../packs/sandbox-security/src/camel.ts#L182-L189) · [决策与回执](../../packs/sandbox-security/src/camel.ts#L253-L300) · [按 run 测试](../../packs/sandbox-security/test/camel.test.mjs#L157-L183) · [会话级传播与恢复审批测试](../../packs/sandbox-security/test/camel.test.mjs#L185-L228)

## 与 Pi 本体 / Claude Code 的惯例与取舍

| 机制 | Pi 本体 | Claude Code | nano-agent-smelter |
| --- | --- | --- | --- |
| 安装入口 | `mcp.json` 与可替换的内置 MCP 扩展，也可用 `pi.registerMcpServer()` | `claude mcp add` 可注册本地 stdio 或远程 HTTP | `mcpClientPlugin` 通过 Tools 加入装配 |
| 迟加载声明 | `deferred` 用 `tool_search` 加载匹配工具，`codemode` 内也能查找、调用 | MCP Tool Search 按需加载工具声明 | 固定两个通用入口，声明作为工具结果返回 |
| 权限落点 | MCP 调用通过工具管线，扩展可用 `tool_call` 审查 | 按 MCP 工具名配置权限规则 | 目标 Hook 接受同一规范工具名，CaMeL 还能按输入引用核对允许汇点 |

两种常见的迟加载方式分别为后续请求加载匹配工具，或保持通用入口并在工具结果里传 Schema。本仓库用后者保持静态声明稳定，调用时需要显式填写服务名、工具名和参数对象。 [Pi MCP 文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/mcp.md) · [Claude Code MCP 文档](https://code.claude.com/docs/en/mcp) · [Claude Code 权限规则](https://code.claude.com/docs/en/permissions)

## 动手试一试

在仓库根目录完成[通用安装步骤](README.md)后，先跑这些零模型 API 测试。

```sh
node --test --test-name-pattern 'deferred 保持静态声明精简|标签合并保留来源|延迟 MCP 调用与预先注册|MCP stdio 仅继承安全基础环境|控制流污点仅影响本次运行' \
  packs/ecosystem/test/mcp-client.test.mjs packs/sandbox-security/test/camel.test.mjs
```

测试会核对延迟模式的两个静态入口、eager 与 deferred 的相同汇点许可、标签合并后的交集、stdio 环境白名单和控制流污点的运行边界。

接着在 Linux 或 macOS 上用仓库自带的 Python stdio 服务。把以下装配保存为 `tmp/learn-s09/mcp.mjs`，目录可以用 `mkdir -p tmp/learn-s09` 创建。

```js
import { mcpClientPlugin } from "@smelter/pack-ecosystem";
import { camelGuardPlugin } from "@smelter/pack-sandbox-security";

export default mcpClientPlugin({
  discovery: "deferred",
  servers: [{
    name: "stats",
    transport: "stdio",
    command: "python3",
    args: ["bridges/python/examples/mcp_server_template.py"],
    allowTools: ["stats_summary"],
  }],
});

export const camel = camelGuardPlugin();
```

按[总纲的真实模型配置](README.md#接真实模型生成一份自己的会话日志)选好一个端点，再运行下面的命令。它沿用刚才的环境变量。自定义云端鉴权时，可另传 `--api-key-env <变量名>`。

```sh
node apps/cli/dist/main.js --plain \
  --session tmp/learn-s09/session.jsonl --max-requests 6 \
  --extension tmp/learn-s09/mcp.mjs --extension 'tmp/learn-s09/mcp.mjs#camel' \
  --prompt '先用 mcp_list_tools 查询 stats 服务的 stats_summary 参数声明，再调用它计算 1、2、3、4 的平均值。'
```

成功时，模型报告平均值 `2.5`。用 [s12](s12-inspector-and-trajectories.md) 的会话检查器（Inspector）打开 `tmp/learn-s09/session.jsonl`，可检查 `mcp_list_tools`、`mcp_call` 的调用顺序和汇点 `mcp__stats__stats_summary` 的 CaMeL 回执。重复创建新会话时使用一个新的 `--session` 文件名。

[上一章 · 结构化判断与模型路由](s08-judge-and-router.md) · [下一章 · 个人网关与定时任务](s10-personal-gateway-and-cron.md)
