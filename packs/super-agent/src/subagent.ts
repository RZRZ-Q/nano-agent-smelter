import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  DomainToken, HooksToken, LoopToken, ModelToken, SessionToken, ToolsToken,
  contextPlugin, historyReadPlugin, hooksPlugin, jsonlStorePlugin, loopPlugin, memoryStorePlugin,
  serialExecutorPlugin, sessionPlugin, toolsPlugin,
  type ExecutionDomain, type HookRegistry, type ModelService, type RunResult, type RunScope,
  type Session, type ToolDefinition, type ToolHookInput,
} from "@smelter/core";
import { boot, token, type App, type Awaitable, type Dispose, type Plugin } from "@smelter/kernel";
import { bashPlugin, editPlugin, readPlugin, writePlugin } from "@smelter/tools";

const roleInstructions = {
  explorer: "你负责只读探索。报告找到的证据及其位置。",
  worker: "你负责完成委派的工作。总结实际变更和验证结果。",
  verifier: "你负责独立、只读验证。根据现有证据报告验证结果。",
};
const builtInTools = { read: readPlugin, read_history: historyReadPlugin, edit: editPlugin, write: writePlugin, bash: bashPlugin };

export type SubagentRole = keyof typeof roleInstructions;

export interface SubagentRequest {
  role: SubagentRole;
  prompt: string;
}

export interface SubagentResult {
  childRunId?: string;
  childSessionId?: string;
  role: SubagentRole;
  status: RunResult["status"];
  turns: number;
  summary: string;
  reason?: string;
}

export interface SubagentOptions {
  timeoutMs?: number;
  maxTurns?: number;
  workerTools?: readonly ((keyof typeof builtInTools) | ToolDefinition)[];
  verificationTools?: readonly ToolDefinition[];
  /** 工厂为每个 worker 创建独占执行域，由子应用关闭。 */
  workerDomain?: (scope: RunScope) => Awaitable<
    (ExecutionDomain & { dispose?: Dispose }) | { domain: ExecutionDomain; dispose: Dispose }
  >;
  journalPath?: (request: SubagentRequest, scope: RunScope) => string;
}

export interface SubagentRuntime extends SubagentOptions {
  model: ModelService;
  parentSession: Session;
  scope: RunScope;
  parentHooks?: HookRegistry;
}

export interface SubagentService {
  run(request: SubagentRequest, scope: RunScope): Promise<SubagentResult>;
}

export const SubagentToken = token<SubagentService>("Subagent");

function readOnlyDomain(domain: ExecutionDomain): ExecutionDomain {
  const { readChunks } = domain as ExecutionDomain & {
    readChunks?(path: string, signal: AbortSignal): AsyncIterable<Buffer>;
  };
  return {
    kind: domain.kind,
    root: domain.root,
    resolvePath: domain.resolvePath.bind(domain),
    readBytes: domain.readBytes.bind(domain),
    ...(readChunks ? { readChunks: readChunks.bind(domain) } : {}),
    async writeBytes() { throw new Error("只读子任务不能写入文件"); },
    async spawn() { throw new Error("只读子任务不能执行命令"); },
    async terminateAll() {},
  };
}

function childTools(role: SubagentRole, options: SubagentOptions): Plugin[] {
  const plugins: Plugin[] = [];
  const definitions: ToolDefinition[] = [];
  for (const tool of role === "worker" ? options.workerTools ?? ["read"] : ["read"] as const) {
    if (typeof tool === "string") {
      if (!Object.hasOwn(builtInTools, tool)) throw new Error(`未知子任务工具：${tool}`);
      plugins.push(builtInTools[tool]());
    } else {
      definitions.push(tool);
    }
  }
  if (role === "verifier") {
    for (const tool of options.verificationTools ?? []) {
      if (tool.effects?.readOnly !== true) throw new Error(`验证工具必须声明只读：${tool.schema.name}`);
      definitions.push(tool);
    }
  }
  if (definitions.length) {
    plugins.push({
      name: "subagent-tools",
      requires: [ToolsToken],
      setup(ctx) {
        for (const tool of definitions) ctx.defer(ctx.get(ToolsToken).register(ctx.name, tool));
      },
    });
  }
  return plugins;
}

export async function runSubagent(request: SubagentRequest, options: SubagentRuntime): Promise<SubagentResult> {
  const { role, prompt } = request;
  if (!Object.hasOwn(roleInstructions, role) || typeof prompt !== "string" || !prompt.trim()) {
    throw new TypeError("子任务需要有效的 role 和非空 prompt");
  }
  const { model, parentSession, scope, parentHooks, timeoutMs = 120_000, maxTurns = 8 } = options;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647 ||
      !Number.isSafeInteger(maxTurns) || maxTurns < 1) {
    throw new RangeError("子任务超时与轮数上限必须为有效的正整数");
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([scope.signal, timeout]);
  const attemptId = randomUUID();
  let app: App | undefined;
  let childRunId: string | undefined;
  let childSessionId: string | undefined;
  let started: Promise<unknown> | undefined;
  let ended: RunResult | undefined;
  let summary = "";
  let failure: { reason: string } | undefined;
  let timedOut = false;

  const append = (eventType: string, payload: Record<string, unknown>) => parentSession.appendPluginEvent({
    owner: "subagent", schemaVersion: "1", runId: scope.runId, eventType,
    payload: { attemptId, childRunId, childSessionId, role, ...payload },
  });
  const start = () => started ??= append("subagent-start", { status: "started", turns: 0, summary: "" });

  try {
    signal.throwIfAborted();
    if (!scope.ledger) throw new Error("子任务需要父任务的 BudgetLedger");
    const domainFactory = role === "worker" ? options.workerDomain : undefined;
    const journalPath = options.journalPath?.(request, scope);
    let domain: ExecutionDomain;
    const plugins: Plugin[] = [
      {
        name: "subagent-domain",
        requires: [],
        async setup(ctx) {
          if (domainFactory) {
            const owned = await domainFactory({ ...scope, signal: ctx.signal });
            domain = "terminateAll" in owned ? owned : owned.domain;
            // 内核逆序清理，即使终止命令失败也会释放执行域。
            const { dispose } = owned;
            if (typeof dispose === "function") ctx.defer(dispose.bind(owned));
            ctx.defer(() => domain.terminateAll());
          } else {
            domain = role === "worker" ? scope.domain : readOnlyDomain(scope.domain);
          }
          ctx.provide(DomainToken, domain);
        },
      },
      journalPath === undefined ? memoryStorePlugin()
        : jsonlStorePlugin(resolve(parentSession.header.cwd, journalPath), false, { sync: true }),
      {
        ...sessionPlugin(),
        async setup(ctx) {
          await sessionPlugin({ cwd: domain.root, parentSessionId: parentSession.header.sessionId }).setup(ctx);
        },
      },
      {
        name: "subagent-model",
        requires: [],
        setup(ctx) { ctx.provide(ModelToken, model); },
      },
      hooksPlugin(), toolsPlugin(), ...childTools(role, options),
      serialExecutorPlugin(), contextPlugin(),
    ];
    if (parentHooks) {
      plugins.push({
        name: "subagent-parent-policy",
        requires: [HooksToken],
        setup(ctx) {
          const hooks = ctx.get(HooksToken);
          // 父工具策略可写入父 Journal，执行条件仍来自子工具调用。
          const inParentRun = ({ scope: child, ...input }: ToolHookInput): ToolHookInput => ({
            ...input,
            callId: `${child.runId}:${input.callId}`,
            scope: { ...scope, domain: child.domain, signal: child.signal },
          });
          ctx.defer(hooks.beforeTool(ctx.name, async input => {
            const { decision, blockedBy, reason } = await parentHooks.checkTool(inParentRun(input));
            if (decision === "allow") return { allow: true };
            const policy = `父策略 ${blockedBy}：${reason}`;
            return { allow: false, reason: decision === "suspend" ? `${policy}。请在父任务中处理审批。` : policy };
          }));
          ctx.defer(hooks.afterTool(ctx.name, (input) => {
            const parent = inParentRun(input);
            return parentHooks.notifyAfterTool({ ...parent, result: { ...input.result, toolCallId: parent.callId } });
          }));
        },
      });
    }
    plugins.push(loopPlugin(() => ({
      systemPrompt: roleInstructions[role],
      sources: [],
      plugins: plugins.map(({ name }) => ({ name, source: "builtin" })),
      budgetPolicy: scope.ledger?.policy,
    }), { maxRequests: maxTurns }));
    app = await boot(plugins, { signal });
    const session = app.get(SessionToken);
    childSessionId = session.header.sessionId;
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
    childRunId ??= ended.runId;
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) {
      failure = { reason: error instanceof Error ? error.message : String(error) };
    }
  } finally {
    timedOut = signal.aborted && signal.reason === timeout.reason;
    try {
      await app?.close();
    } catch (error) {
      const closeReason = `关闭子应用失败：${error instanceof Error ? error.message : String(error)}`;
      failure = { reason: failure ? `${failure.reason}。${closeReason}` : closeReason };
    }
  }

  const childStatus = ended?.status ?? "cancelled";
  const hitTimeout = timedOut && childStatus === "cancelled" && ended?.reason !== "model_aborted";
  const status = failure ? "failed" : hitTimeout ? "limited" : childStatus;
  const reason = failure?.reason ?? (hitTimeout ? "time_limit" : ended?.reason)
    ?? (status === "cancelled" ? "cancelled" : undefined);
  const result: SubagentResult = {
    ...(childRunId === undefined ? {} : { childRunId }),
    ...(childSessionId === undefined ? {} : { childSessionId }),
    role, status, turns: ended?.modelRequests ?? 0, summary,
    ...(reason === undefined ? {} : { reason }),
  };
  await start();
  await append("subagent-end", { ...result });
  return result;
}

export function subagentPlugin(options: SubagentOptions = {}): Plugin {
  return {
    name: "subagent",
    requires: [SessionToken, ModelToken, HooksToken, ToolsToken],
    setup(ctx) {
      const model = ctx.get(ModelToken);
      const parentSession = ctx.get(SessionToken);
      const parentHooks = ctx.get(HooksToken);
      const lifecycle = new AbortController();
      const active = new Set<Promise<SubagentResult>>();
      ctx.defer(async () => {
        lifecycle.abort(new Error("子任务插件已关闭"));
        await Promise.allSettled(active);
      });
      const service: SubagentService = {
        async run(request, scope) {
          lifecycle.signal.throwIfAborted();
          const signal = AbortSignal.any([scope.signal, ctx.signal, lifecycle.signal]);
          const task = runSubagent(request, { ...options, model, parentSession, parentHooks, scope: { ...scope, signal } });
          active.add(task);
          try {
            return await task;
          } finally {
            active.delete(task);
          }
        },
      };
      ctx.provide(SubagentToken, service);
      ctx.defer(ctx.get(ToolsToken).register(ctx.name, {
        schema: {
          name: "spawn_subagent",
          description: "委派子任务；explorer 只读探索，worker 完成工作，verifier 只读独立验证。",
          parameters: {
            type: "object", required: ["role", "prompt"], additionalProperties: false,
            properties: { role: { type: "string", enum: Object.keys(roleInstructions) }, prompt: { type: "string", minLength: 1 } },
          },
        },
        effects: { readOnly: false, concurrencySafe: false },
        async execute(args, { scope }) {
          const { role, prompt } = args as SubagentRequest;
          const result = await service.run({ role, prompt }, scope);
          return {
            content: [{ type: "text", text: [result.summary, result.reason].filter(Boolean).join("\n") || `子任务 ${result.status}` }],
            isError: result.status !== "completed",
            details: { ...result },
          };
        },
      }));
    },
  };
}
