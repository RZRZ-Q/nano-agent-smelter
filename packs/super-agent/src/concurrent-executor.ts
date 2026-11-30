import { boot, type Plugin } from "@smelter/kernel";
import {
  ExecutorToken, HooksToken, ToolsToken, serialExecutorPlugin,
  type ApprovalCheckpoint, type HookRegistry, type ToolBatchOutcome, type ToolDefinition, type ToolRegistry,
} from "@smelter/core";

// 由内核装配原版执行器，保留其参数校验、审批和提交语义。
export function openSerialExecutor(tools: ToolRegistry, hooks: HookRegistry, signal: AbortSignal) {
  return boot([{
    name: "executor-dependencies",
    requires: [],
    setup(ctx) {
      ctx.provide(ToolsToken, tools);
      ctx.provide(HooksToken, hooks);
    },
  }, serialExecutorPlugin()], { signal });
}

type Outcome = ToolBatchOutcome | { status: "failed"; error: unknown };

export function concurrentExecutorPlugin({ maxConcurrency = 4 }: { maxConcurrency?: number } = {}): Plugin {
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new RangeError("工具并发上限必须为正整数");
  }
  return {
    name: "executor-concurrent",
    requires: [ToolsToken, HooksToken],
    async setup(ctx) {
      const tools = ctx.get(ToolsToken);
      const hooks = ctx.get(HooksToken);
      const base = await openSerialExecutor(tools, hooks, ctx.signal);
      ctx.defer(base.close);
      const serial = base.get(ExecutorToken);

      ctx.provide(ExecutorToken, {
        rejectTool: serial.rejectTool,
        async executeBatch(calls, options) {
          const { startIndex = 0 } = options;
          if (!Number.isSafeInteger(startIndex) || startIndex < 0 || startIndex >= calls.length || maxConcurrency === 1) {
            return serial.executeBatch(calls, options);
          }
          const pending: Promise<Outcome>[] = [];
          let failed = false;

          async function collect(count = pending.length): Promise<ToolBatchOutcome | undefined> {
            for (let i = 0; i < count; i++) {
              const outcome = await pending.shift()!;
              if (outcome.status === "failed") throw outcome.error;
              if (outcome.status === "suspended") return outcome;
            }
          }

          async function execute(index: number, parallelTool: ToolDefinition | undefined, started: () => void) {
            const call = calls[index];
            const previous = pending.at(-1);
            async function waitForCommitTurn() {
              const outcome = await previous;
              if (outcome?.status === "failed") throw outcome.error;
            }
            const local = parallelTool && await openSerialExecutor({
              ...tools,
              get: name => name === call.name ? {
                ...parallelTool,
                execute(args, context) {
                  started();
                  return parallelTool.execute(args, context);
                },
              } : undefined,
            }, hooks, ctx.signal);
            const executor = local ? local.get(ExecutorToken) : serial;
            const first = index === startIndex;
            let savedCheckpoint: ApprovalCheckpoint | undefined;
            try {
              const result = await executor.executeBatch(first ? calls.slice(0, index + 1) : [call], {
                ...options,
                ...(first ? {} : { startIndex: 0, approvedCheckpoint: undefined, approvedCheckpoints: undefined }),
                async commit(result) {
                  await waitForCommitTurn();
                  options.scope.signal.throwIfAborted();
                  await options.commit(result);
                },
                async onSuspend(checkpoint) {
                  await waitForCommitTurn();
                  options.scope.signal.throwIfAborted();
                  savedCheckpoint = first ? checkpoint : { ...checkpoint, batchIndex: index };
                  await options.onSuspend?.(savedCheckpoint);
                },
              });
              return result.status === "suspended" ? { ...result, checkpoint: savedCheckpoint } : result;
            } finally {
              if (local) await local.close();
            }
          }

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
          } finally {
            await Promise.all(pending);
          }
        },
      });
    },
  };
}
