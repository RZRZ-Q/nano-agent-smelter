import { addAbortListener } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { token, type Awaitable, type Plugin } from "@smelter/kernel";
import {
  ExecutorToken, HooksToken, SessionToken, ToolsToken, hashPayload, validateToolArguments,
  type RunScope, type ToolCallBlock, type ToolDefinition, type ToolHookInput, type ToolResultOutput,
} from "@smelter/core";
import { openSerialExecutor } from "./concurrent-executor.js";

export interface SpeculativeCacheOptions {
  maxEntries?: number;
}

export interface SpeculativeExecutorOptions extends SpeculativeCacheOptions {
  dependencyVersion?(input: ToolHookInput): Awaitable<string | undefined>;
}

type RunIdentity = Pick<RunScope, "sessionId" | "runId">;

export interface SpeculativeService {
  preExecute(call: ToolCallBlock, options: {
    cwd: string;
    scope: RunScope;
    dependencyVersion: string;
    toolTimeoutMs?: number;
  }): Promise<boolean>;
  // 模型轮次结束且没有工具批次时，调用方清理该运行的预执行。
  clear(scope?: RunIdentity): Promise<void>;
}

interface Candidate {
  args: unknown;
  dependencyVersion: string;
  execute: ToolDefinition["execute"];
  environment: RunScope["environment"];
  output: ToolResultOutput;
}

export const SpeculativeToken = token<SpeculativeService>("speculative");

function sameRun(scope: RunIdentity | undefined, target: RunIdentity): boolean {
  return scope?.sessionId === target.sessionId && scope.runId === target.runId;
}

export function createSpeculativeCache({ maxEntries = 128 }: SpeculativeCacheOptions = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new RangeError("预执行缓存容量必须为正整数");
  const entries = new Map<string, { candidate: Candidate; scope?: RunScope; listener?: Disposable }>();
  function take(key: string) {
    const entry = entries.get(key);
    entries.delete(key);
    entry?.listener?.[Symbol.dispose]();
    return entry?.candidate;
  }
  function evictOldest() {
    const oldest = entries.keys().next();
    if (!oldest.done) take(oldest.value);
  }
  return {
    get size() { return entries.size; },
    get(key: string) { return entries.get(key)?.candidate; },
    put(key: string, candidate: Candidate, scope?: RunScope) {
      take(key);
      const listener = scope && addAbortListener(scope.signal, () => take(key));
      entries.set(key, { candidate, scope, listener });
      if (entries.size > maxEntries) evictOldest();
    },
    take,
    evictOldest,
    clear(scope?: RunIdentity) {
      for (const [key, entry] of entries) {
        if (!scope || sameRun(entry.scope, scope)) take(key);
      }
    },
  };
}

function cacheKey(name: string, argsHash: string, cwd: string, scope: RunScope): string {
  return JSON.stringify([scope.sessionId, scope.runId, cwd, name, argsHash]);
}

function eligible(tool: ToolDefinition | undefined): tool is ToolDefinition {
  return tool?.effects?.readOnly === true && tool.effects.speculative === true;
}

export function speculativeExecutorPlugin({ maxEntries = 128, dependencyVersion: readVersion }: SpeculativeExecutorOptions = {}): Plugin {
  return {
    name: "executor-speculative",
    requires: [ToolsToken, HooksToken, SessionToken],
    async setup(ctx) {
      const tools = ctx.get(ToolsToken);
      const hooks = ctx.get(HooksToken);
      const session = ctx.get(SessionToken);
      const cache = createSpeculativeCache({ maxEntries });
      const active = new Map<string, { scope: RunScope; controller: AbortController; done: Promise<boolean> }>();
      let closed = false;
      const base = await openSerialExecutor(tools, hooks, ctx.signal);
      ctx.defer(base.close);
      ctx.defer(() => {
        closed = true;
        return clear();
      });

      async function clear(scope?: RunIdentity) {
        cache.clear(scope);
        const pending = [...active.values()].filter(item => !scope || sameRun(item.scope, scope));
        const reason = new Error(closed ? "预执行插件已关闭" : "预执行已取消");
        for (const item of pending) item.controller.abort(reason);
        await Promise.allSettled(pending.map(item => item.done));
      }

      ctx.provide(SpeculativeToken, {
        clear,
        async preExecute({ name, id: callId, arguments: callArgs }, { cwd, scope, dependencyVersion, toolTimeoutMs }) {
          const tool = tools.get(name);
          if (closed || !eligible(tool) || !readVersion) return false;
          if (typeof dependencyVersion !== "string" || !dependencyVersion) throw new TypeError("预执行需要依赖版本键");
          const args = structuredClone(callArgs);
          validateToolArguments(tool.schema, args);
          const key = cacheKey(name, hashPayload(args), cwd, scope);
          if (active.has(key) || active.size === maxEntries) return false;

          const controller = new AbortController();
          const signal = AbortSignal.any([scope.signal, ctx.signal, controller.signal,
            ...(toolTimeoutMs === undefined ? [] : [AbortSignal.timeout(toolTimeoutMs)])]);
          signal.throwIfAborted();
          cache.take(key);
          if (cache.size + active.size === maxEntries) cache.evictOldest();

          const previewScope = { ...scope, signal };
          const input: ToolHookInput = {
            name, callId, args, cwd, signal, scope: previewScope,
            ...(tool.effects !== undefined ? { effects: { ...tool.effects } } : {}),
          };
          const done = Promise.resolve().then(async () => {
            let candidate: Candidate | undefined;
            try {
              signal.throwIfAborted();
              const decision = await hooks.checkTool(input);
              if (decision.decision !== "allow") return false;
              const startVersion = await readVersion({ ...input, args: structuredClone(args) });
              signal.throwIfAborted();
              if (startVersion !== dependencyVersion) return false;
              const { content, isError, details, stopReason } = await tool.execute(structuredClone(args), {
                cwd, signal, scope: previewScope, environment: scope.environment,
              });
              signal.throwIfAborted();
              if (!Array.isArray(content) || (isError !== undefined && isError !== false) || stopReason !== undefined) return false;
              const endVersion = await readVersion({ ...input, args: structuredClone(args) });
              signal.throwIfAborted();
              if (endVersion !== dependencyVersion) return false;
              const output: ToolResultOutput = JSON.parse(JSON.stringify({ content, isError, details }, (_key, value) => {
                if (["function", "symbol", "bigint"].includes(typeof value) ||
                    (typeof value === "number" && !Number.isFinite(value))) {
                  throw new TypeError(`工具 ${name} 返回值不可 JSON 序列化`);
                }
                return value;
              }));
              signal.throwIfAborted();
              candidate = { args, dependencyVersion, execute: tool.execute, environment: scope.environment, output };
              return true;
            } catch (error) {
              if ((controller.signal.aborted || scope.signal.aborted) &&
                  (error === signal.reason || (error instanceof Error && error.name === "AbortError"))) return false;
              throw error;
            } finally {
              active.delete(key);
              if (candidate) cache.put(key, candidate, scope);
            }
          });
          active.set(key, { scope, controller, done });
          return done;
        },
      });

      async function discard(input: ToolHookInput, argsHash: string, reason: string) {
        await session.appendPluginEvent({
          owner: ctx.name, schemaVersion: "1", runId: input.scope.runId, eventType: "speculative-discard",
          payload: { callId: input.callId, toolName: input.name, argsHash, reason },
        });
      }

      const serial = base.get(ExecutorToken);
      ctx.provide(ExecutorToken, {
        rejectTool: serial.rejectTool,
        async executeBatch(calls, batch) {
          let local: Awaited<ReturnType<typeof openSerialExecutor>> | undefined;
          try {
            if (!cache.size && !active.size) return await serial.executeBatch(calls, batch);
            let candidateForCall: { key: string; candidate: Candidate; input: ToolHookInput; argsHash: string } | undefined;
            local = await openSerialExecutor({
              ...tools,
              get(name) {
                const tool = tools.get(name);
                if (!tool) return tool;
                return { ...tool, async execute(args, context) {
                  const match = candidateForCall;
                  if (match && cache.get(match.key) === match.candidate) {
                    const { key, candidate, input, argsHash } = match;
                    let reason: string | undefined = "input-changed";
                    if (eligible(tool) && candidate.execute === tool.execute && candidate.environment === context.environment
                        && isDeepStrictEqual(candidate.args, args)) {
                      // 通知回调也可能改变依赖，在实际接管结果前再读版本。
                      const version = await readVersion?.({ ...input, args: structuredClone(args),
                        signal: context.signal, scope: context.scope });
                      context.signal.throwIfAborted();
                      reason = version === candidate.dependencyVersion ? undefined : "dependency-version-changed";
                    }
                    if (cache.get(key) === candidate) {
                      cache.take(key);
                      if (reason === undefined) return candidate.output;
                      await discard(input, argsHash, reason);
                    }
                    context.signal.throwIfAborted();
                  }
                  return tool.execute(args, context);
                } };
              },
            }, {
              ...hooks,
              async checkTool(input, approvals) {
                candidateForCall = undefined;
                const decision = await hooks.checkTool(input, approvals);
                if (!cache.size && !active.size) return decision;
                const argsHash = hashPayload(input.args);
                const key = cacheKey(input.name, argsHash, input.cwd, input.scope);
                const candidate = decision.decision === "allow" ? cache.get(key) : cache.take(key);
                const preview = active.get(key);
                if (preview) {
                  preview.controller.abort(new Error("正式调用已接管预执行"));
                  await Promise.allSettled([preview.done]);
                }
                if (decision.decision !== "allow" && (candidate || preview)) await discard(input, argsHash, `hook-${decision.decision}`);
                if (decision.decision === "allow" && candidate) candidateForCall = { key, candidate, input, argsHash };
                return decision;
              },
            }, ctx.signal);
            return await local.get(ExecutorToken).executeBatch(calls, batch);
          } finally {
            await clear(batch.scope);
            await local?.close();
          }
        },
      });
    },
  };
}
