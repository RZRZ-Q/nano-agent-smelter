import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  ExecutionEnvironmentToken, ExecutorToken, HooksToken, LoopToken, ModelToken, SessionToken, ToolsToken,
  contextPlugin, historyReadPlugin, hooksPlugin, jsonlStorePlugin, loopPlugin, memoryStorePlugin,
  serialExecutorPlugin, sessionPlugin, toolsPlugin,
  type ExecutionEnvironment, type HookRegistry, type ModelService, type RunResult, type RunScope,
  type Session, type ToolDefinition, type ToolHookInput, type ToolResultMessage,
} from "@smelter/core";
import { boot, token, type App, type Awaitable, type Dispose, type Plugin } from "@smelter/kernel";
import { bashPlugin, editPlugin, readPlugin, writePlugin } from "@smelter/tools";
import { installVerification } from "./verification.js";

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
  verification?: ToolResultMessage;
  reason?: string;
}

export interface SubagentOptions {
  timeoutMs?: number;
  maxRequests?: number;
  workerTools?: readonly ((keyof typeof builtInTools) | ToolDefinition)[];
  verificationTools?: readonly ToolDefinition[];
  /** 每次委派 verifier 时，在首次模型请求前执行的无参只读工具。 */
  verificationCheck?: string;
  /** 对这些 Git 输入的最终版本运行同一项检查。路径相对任务工作目录，可包含目录。 */
  verificationInputs?: readonly string[];
  /** 工厂为每个 worker 创建独占执行环境，由子应用关闭。 */
  workerEnvironment?: (scope: RunScope) => Awaitable<
    (ExecutionEnvironment & { dispose?: Dispose }) | { environment: ExecutionEnvironment; dispose: Dispose }
  >;
  sessionPath?: (request: SubagentRequest, scope: RunScope) => string;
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

function readOnlyEnvironment(environment: ExecutionEnvironment): ExecutionEnvironment {
  const { readChunks } = environment as ExecutionEnvironment & {
    readChunks?(path: string, signal: AbortSignal): AsyncIterable<Buffer>;
  };
  return {
    kind: environment.kind,
    root: environment.root,
    resolvePath: environment.resolvePath.bind(environment),
    readBytes: environment.readBytes.bind(environment),
    ...(readChunks ? { readChunks: readChunks.bind(environment) } : {}),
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
    if (options.verificationCheck !== undefined &&
        !options.verificationTools?.some(tool => tool.schema.name === options.verificationCheck)) {
      throw new Error(`必跑核验未注册为验证工具：${options.verificationCheck}`);
    }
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

function verificationText(result: ToolResultMessage): string {
  const output = result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
  return `运行核验 ${result.toolName}（${result.isError ? "失败" : "通过"}）\n${output}`;
}

export async function runSubagent(request: SubagentRequest, options: SubagentRuntime): Promise<SubagentResult> {
  const { role, prompt } = request;
  if (!Object.hasOwn(roleInstructions, role) || typeof prompt !== "string" || !prompt.trim()) {
    throw new TypeError("子任务需要有效的 role 和非空 prompt");
  }
  const { model, parentSession, scope, parentHooks, timeoutMs = 120_000, maxRequests = 8 } = options;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647 ||
      !Number.isSafeInteger(maxRequests) || maxRequests < 1) {
    throw new RangeError("子任务超时与模型请求数上限必须为有效的正整数");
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
  let verification: ToolResultMessage | undefined;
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
    const environmentFactory = role === "worker" ? options.workerEnvironment : undefined;
    const sessionPath = options.sessionPath?.(request, scope);
    let environment: ExecutionEnvironment;
    const plugins: Plugin[] = [
      {
        name: "subagent-environment",
        requires: [],
        async setup(ctx) {
          if (environmentFactory) {
            const owned = await environmentFactory({ ...scope, signal: ctx.signal });
            environment = "terminateAll" in owned ? owned : owned.environment;
            // 内核逆序清理，即使终止命令失败也会释放执行环境。
            const { dispose } = owned;
            if (typeof dispose === "function") ctx.defer(dispose.bind(owned));
            ctx.defer(() => environment.terminateAll());
          } else {
            environment = role === "worker" ? scope.environment : readOnlyEnvironment(scope.environment);
          }
          ctx.provide(ExecutionEnvironmentToken, environment);
        },
      },
      sessionPath === undefined ? memoryStorePlugin()
        : jsonlStorePlugin(resolve(parentSession.header.cwd, sessionPath), false, { sync: true }),
      {
        ...sessionPlugin(),
        async setup(ctx) {
          await sessionPlugin({ cwd: environment.root, parentSessionId: parentSession.header.sessionId }).setup(ctx);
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
          // 父工具策略可写入父会话日志，执行条件仍来自子工具调用。
          const inParentRun = ({ scope: child, ...input }: ToolHookInput): ToolHookInput => ({
            ...input,
            callId: `${child.runId}:${input.callId}`,
            scope: { ...scope, environment: child.environment, signal: child.signal },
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
    }), { maxRequests }));
    app = await boot(plugins, { signal });
    const session = app.get(SessionToken);
    const loop = app.get(LoopToken);
    const executor = app.get(ExecutorToken);
    const childEnvironment = app.get(ExecutionEnvironmentToken);
    childSessionId = session.header.sessionId;
    ended = await loop.run(prompt, {
      text() {}, notice() {},
      async message(message) {
        if (!started) {
          const run = session.records().find(record => record.type === "run-start");
          childRunId = run?.runId;
          // 父会话日志先记录子任务启动，再允许子 Loop 请求模型。
          await start();
          if (role === "verifier" && options.verificationCheck !== undefined && run) {
            const call = { type: "toolCall" as const, id: randomUUID(), name: options.verificationCheck, arguments: {} };
            const event = { owner: "subagent", schemaVersion: "1", runId: run.runId };
            // 此调用由宿主发起，单独记为插件事件；执行、拒绝和审计沿用子任务的执行器与父策略。
            await session.appendPluginEvent({ ...event, eventType: "verification-start", payload: { call } });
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
          }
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
  const checkFailure = role === "verifier" && options.verificationCheck !== undefined && childStatus === "completed"
    ? !verification ? "verification_not_run" : verification.isError ? "verification_failed" : undefined
    : undefined;
  const status = failure || checkFailure ? "failed" : hitTimeout ? "limited" : childStatus;
  const reason = failure?.reason ?? checkFailure ?? (hitTimeout ? "time_limit" : ended?.reason)
    ?? (status === "cancelled" ? "cancelled" : undefined);
  const result: SubagentResult = {
    ...(childRunId === undefined ? {} : { childRunId }),
    ...(childSessionId === undefined ? {} : { childSessionId }),
    role, status, turns: ended?.modelRequests ?? 0, summary,
    ...(verification ? { verification } : {}),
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
    async setup(ctx) {
      const model = ctx.get(ModelToken);
      const parentSession = ctx.get(SessionToken);
      const parentHooks = ctx.get(HooksToken);
      const measured = options.verificationInputs && await installVerification(ctx, parentSession, parentHooks,
        options.verificationTools?.find(tool => tool.schema.name === options.verificationCheck),
        options.verificationInputs);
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
          const verificationTools = measured && request.role === "verifier"
            ? options.verificationTools?.map(tool => measured(tool, scope)) : options.verificationTools;
          const task = runSubagent(request, { ...options, verificationTools, model, parentSession, parentHooks, scope: { ...scope, signal } });
          active.add(task);
          try {
            return await task;
          } finally {
            active.delete(task);
          }
        },
      };
      ctx.provide(SubagentToken, service);
      const formatSubagentResult = (result: SubagentResult) => ({
        content: [{ type: "text" as const, text: [result.verification && verificationText(result.verification),
          result.summary, result.reason].filter(Boolean).join("\n") || `子任务 ${result.status}` }],
        isError: result.status !== "completed",
        details: { ...result },
      });
      const tools = ctx.get(ToolsToken);
      ctx.defer(tools.register(ctx.name, {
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
          return formatSubagentResult(await service.run({ role, prompt }, scope));
        },
      }));
      ctx.defer(tools.register(ctx.name, {
        schema: {
          name: "explore_subagent",
          description: "委派只读并发探索子任务（explorer），可与其他只读工具并行执行；无法写文件或执行命令。",
          parameters: {
            type: "object", required: ["prompt"], additionalProperties: false,
            properties: { prompt: { type: "string", minLength: 1 } },
          },
        },
        effects: { readOnly: true, concurrencySafe: true },
        async execute(args, { scope }) {
          const { prompt } = args as { prompt: string };
          return formatSubagentResult(await service.run({ role: "explorer", prompt }, scope));
        },
      }));
    },
  };
}
