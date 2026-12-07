import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Awaitable, Plugin } from "@smelter/kernel";
import {
  BudgetLedgerToken, ContextToken, ExecutionEnvironmentToken, ExecutorToken, HooksToken, LoopToken, ModelToken, SessionToken, ToolsToken,
  type ApprovalCheckpoint, type ConfigurationRecord, type ContextAssembly, type ConversationMessage,
  type LoopRunOptions, type LoopService, type Message, type Observer, type RunLimits, type RunResult,
  type RunScope, type RunStartRecord, type TailObservation, type ToolCallBlock,
} from "./contracts.js";
import { ContextLimitError, contextMessages, isContextWindowRejection } from "./context.js";

export type LoopConfiguration = Pick<ConfigurationRecord, "systemPrompt" | "sources" | "plugins" | "metadata" | "budgetPolicy">;
type ConfigurationInput = LoopConfiguration | ((cwd: string, previous?: ConfigurationRecord) => Awaitable<LoopConfiguration>);
type MainRole = "lead" | "subagent";
export type LoopLimits = RunLimits & { bindBudgetLedger?: boolean; maxOutputLimitContinuations?: number };

export function loopPlugin(config: ConfigurationInput, limits: LoopLimits = {}): Plugin {
  return createLoopPlugin(config, limits, false);
}

export function singleStepLoopPlugin(config: ConfigurationInput, limits: LoopLimits = {}): Plugin {
  return createLoopPlugin(config, limits, true);
}

function toolCalls(message: ConversationMessage) {
  return message.role === "assistant" ? message.content.filter(block => block.type === "toolCall") : [];
}

function createLoopPlugin(
  config: ConfigurationInput,
  { bindBudgetLedger, maxOutputLimitContinuations: configuredContinuations, ...limits }: LoopLimits,
  singleStep: boolean,
): Plugin {
  const maxOutputLimitContinuations = configuredContinuations ?? (singleStep ? 0 : 2);
  if (!Number.isSafeInteger(maxOutputLimitContinuations) || maxOutputLimitContinuations < 0) {
    throw new RangeError("maxOutputLimitContinuations 必须为非负整数");
  }
  return {
    name: singleStep ? "single-step-loop" : "loop",
    requires: [SessionToken, ModelToken, ContextToken, HooksToken, ToolsToken, ExecutorToken, ExecutionEnvironmentToken,
      ...(bindBudgetLedger ? [BudgetLedgerToken] : [])],
    async setup(ctx) {
      const session = ctx.get(SessionToken);
      const model = ctx.get(ModelToken);
      const context = ctx.get(ContextToken);
      const hooks = ctx.get(HooksToken);
      const tools = ctx.get(ToolsToken);
      const executor = ctx.get(ExecutorToken);
      const environment = ctx.get(ExecutionEnvironmentToken);
      const defaultLedger = bindBudgetLedger ? ctx.get(BudgetLedgerToken) : undefined;
      const { cwd, sessionId } = session.header;
      const toolCwd = toolWorkingDirectory(cwd, environment.root);
      const previousConfiguration = session.latestConfiguration();
      const values = typeof config === "function" ? await config(cwd, previousConfiguration) : config;
      hooks.seal();
      tools.seal();
      const contributions = await hooks.collectStaticPrefixes();
      const configurationInput = {
        ...values,
        ...(values.budgetPolicy === undefined && defaultLedger?.policy ? { budgetPolicy: defaultLedger.policy } : {}),
        model: model.selection,
        ...(model.group ? { modelGroup: model.group } : {}),
        systemPrompt: [values.systemPrompt, ...contributions.map(item => item.text)].filter(Boolean).join("\n\n"),
        ...(contributions.length ? { staticContributions: contributions.map(({ owner, hash }) => ({ owner, hash })) } : {}),
        tools: tools.definitions(),
        ...(Object.keys(limits).length ? { limits } : {}),
      };
      const hasPendingApproval = session.pendingCheckpoints().length > 0;
      const configuration = hasPendingApproval ? previousConfiguration! : await session.configure(configurationInput);
      if (hasPendingApproval && !isDeepStrictEqual(configuration, {
        ...JSON.parse(JSON.stringify(configurationInput)), type: "configuration", revision: configuration.revision,
      })) {
        throw new Error("待审批任务的配置已改变，必须使用原配置续跑");
      }
      let state: "idle" | "running" | "suspended" | "cancelling" | "finalizing" | "faulted" | "closing" | "closed" =
        hasPendingApproval ? "suspended" : "idle";
      let controller: AbortController | undefined;
      let runningSignal: AbortSignal | undefined;
      let active: Promise<RunResult> | undefined;
      let closeTask: Promise<void> | undefined;
      let suspendedLedger: RunScope["ledger"];
      let receiver: {
        runId: string;
        open: boolean;
        ready: Promise<boolean>;
        initialized(ok: boolean): void;
        writes: Promise<void>;
      } | undefined;

      function requestRole(kind: RunStartRecord["kind"]): MainRole {
        if (kind !== "subagent") return "lead";
        const subagent = model.group ? model.group.subagent
          : model.selection.role === "subagent" || model.selectionFor?.("subagent") || model.limitsFor?.("subagent");
        return subagent ? "subagent" : "lead";
      }

      async function execute(input: string, observe: Observer, manual: boolean, scope: RunScope,
        options: LoopRunOptions & { kind: RunStartRecord["kind"] }, checkpoint?: ApprovalCheckpoint) {
        const { runId, signal, deadlineAt } = scope;
        const receive = receiver;
        const timeout = new Error("time_limit");
        const timer = deadlineAt === undefined ? undefined
          : setTimeout(() => controller?.abort(timeout), Math.max(0, deadlineAt - Date.now()));
        const requestLimit = new Error("request_limit");
        let started = false;
        let nextIndex = 1;
        let modelRequests = 0;
        const materialized = new Set<string>();
        const outcome = (status: RunResult["status"], reason?: string): RunResult =>
          ({ runId, status, modelRequests, ...(reason === undefined ? {} : { reason }) });

        async function received() {
          if (!receive) return;
          let writes: Promise<void>;
          do {
            writes = receive.writes;
            await writes;
          } while (writes !== receive.writes);
        }
        async function commit(message: ConversationMessage, messageRunId = runId) {
          const saved = await session.appendMessage(messageRunId, message);
          await observe.message?.(saved.message);
        }
        async function incorporate() {
          await received();
          for (const item of session.pendingSupplements()) {
            if (materialized.has(item.id)) continue;
            signal.throwIfAborted();
            const saved = await session.appendMessage(runId, {
              role: "user", content: item.text, timestamp: item.timestamp,
            }, item.id);
            materialized.add(item.id);
            await observe.message?.(saved.message);
          }
        }
        async function request(messages: Message[], maxOutputTokens: number | undefined,
          role: MainRole | "compact", assembly?: ContextAssembly, supplementIds?: string[]) {
          signal.throwIfAborted();
          if (limits.maxRequests !== undefined && modelRequests >= limits.maxRequests) throw requestLimit;
          const callId = randomUUID();
          await session.appendRequest({
            runId, callId, index: nextIndex, configuration: configuration.revision, role,
            contextHooks: assembly?.contextHooks ?? [], messages,
            ...(assembly?.notes.length ? { contextNotes: assembly.notes } : {}),
            ...(assembly?.tailObservations.length ? { tailObservations: assembly.tailObservations } : {}),
            ...(role === "compact" ? { contextNotes: [{ owner: "context", data: { maxOutputTokens } }] } : {}),
            ...(supplementIds?.length ? { supplementIds } : {}),
          });
          nextIndex++;
          signal.throwIfAborted();
          modelRequests++;
          const begin = Date.now();
          let response;
          try {
            response = await model.generate(messages, {
              signal, role, scope, callId, maxOutputTokens,
              onText: role === "compact" ? () => {} : delta => {
                signal.throwIfAborted();
                return observe.text(delta);
              },
            });
          } catch (error) {
            if (role === "compact" && session.writable) {
              await session.appendAuxResponse({
                runId, callId, role, latencyMs: Date.now() - begin,
                error: error instanceof Error ? error.message : String(error),
              });
            }
            throw error;
          }
          if (role === "compact") {
            await session.appendAuxResponse({ runId, callId, role, response, latencyMs: Date.now() - begin });
          }
          return { callId, response };
        }

        const contextInput = {
          scope, configuration,
          requestCompact: (messages: Message[], maxOutputTokens: number) => request(messages, maxOutputTokens, "compact"),
          remainingRequests() {
            const root = scope.ledger?.remainingRequests?.(scope.rootTaskId);
            const remaining = Math.min(root ?? Infinity, (limits.maxRequests ?? Infinity) - modelRequests);
            return Number.isFinite(remaining) ? Math.max(0, remaining) : undefined;
          },
        };

        async function settle(result: RunResult): Promise<RunResult | undefined> {
          const canContinue = result.status === "completed" && (contextInput.remainingRequests() ?? Infinity) > 0;
          const decisions = await hooks.settle?.({ cwd: toolCwd, scope, result, canContinue }) ?? [];
          for (const decision of decisions) await observe.notice(decision.owner, decision.notice);
          if (canContinue && decisions.some(decision => decision.retry)) return;
          const failed = decisions.find(decision => decision.failure);
          return result.status === "completed" && failed ? outcome("failed", failed.failure) : result;
        }

        async function batch(calls: ToolCallBlock[], startIndex = 0, approvedCheckpoints?: readonly ApprovalCheckpoint[]) {
          const result = await executor.executeBatch(calls, {
            cwd: toolCwd, scope, startIndex, approvedCheckpoints, toolTimeoutMs: limits.toolTimeoutMs,
            notice: (owner, text) => observe.notice(owner, text), commit,
            onSuspend: async suspended => { await session.appendCheckpoint({ action: "suspended", checkpoint: suspended }); },
          });
          if (result.status === "suspended") return { ...outcome("suspended"), checkpoint: result.checkpoint };
          signal.throwIfAborted();
          if (singleStep) return outcome("limited", "single_step");
        }

        async function advance(): Promise<RunResult> {
          const { kind, resumeCheckpoint: decision } = options;
          const mainRole = requestRole(kind);
          const maxOutputTokens = mainRole === "subagent"
            ? Math.min(limits.maxOutputTokens ?? Infinity, (model.limitsFor?.(mainRole) ?? model.limits).maxOutputTokens)
            : limits.maxOutputTokens;
          if (checkpoint && decision) {
            const records = session.records();
            const assistantIndex = records.findLastIndex(record => record.type === "message" && record.runId === runId &&
              toolCalls(record.message)[checkpoint.batchIndex]?.id === checkpoint.callId);
            const assistant = records[assistantIndex];
            if (assistant?.type !== "message") throw new Error("审批断点缺少已提交的原工具批次");
            const lastEnd = records.findLast(record => record.type === "run-end" && record.result.runId === runId);
            nextIndex = records.filter(record => record.type === "request" && record.runId === runId).length + 1;
            modelRequests = lastEnd?.type === "run-end" ? lastEnd.result.modelRequests : nextIndex - 1;
            signal.throwIfAborted();
            await session.appendCheckpoint({
              action: decision.decision, checkpoint, decidedAt: Date.now(),
              inputId: options.inputId,
              ...(decision.decidedBy === undefined ? {} : { decidedBy: decision.decidedBy }),
              ...(decision.reason === undefined ? {} : { reason: decision.reason }),
            });
            started = true;
            receive?.initialized(true);
            const calls = toolCalls(assistant.message);
            if (decision.decision === "rejected") {
              await executor.rejectTool(calls[checkpoint.batchIndex], {
                cwd: toolCwd, scope, blockedBy: checkpoint.hookOwner ?? "approval", reason: decision.reason ?? checkpoint.reason, commit,
              });
              const terminal = await batch(calls, checkpoint.batchIndex + 1);
              if (terminal) return terminal;
            } else {
              const approvals = records.slice(assistantIndex + 1).flatMap(record =>
                record.type === "checkpoint" && record.action === "approved" &&
                  record.checkpoint.runId === runId && record.checkpoint.callId === checkpoint.callId ? [record.checkpoint] : []);
              const terminal = await batch(calls, checkpoint.batchIndex, [...approvals, checkpoint]);
              if (terminal) return terminal;
            }
          } else {
            await session.startRun({
              runId, rootTaskId: scope.rootTaskId, parentRunId: scope.parentRunId, kind, inputId: options.inputId,
            });
            started = true;
            signal.throwIfAborted();
            const interrupted = session.interruptedToolBatch();
            if (interrupted) {
              receive?.initialized(true);
              for (const call of interrupted.calls) {
                signal.throwIfAborted();
                const resolution = interrupted.resolution?.checkpoint.callId === call.id ? interrupted.resolution : undefined;
                const text = resolution?.action === "rejected"
                  ? `审批拒绝：${resolution.reason ?? resolution.checkpoint.reason}。工具批次已中断。`
                  : "工具批次已中断，未确认此调用的执行结果。";
                await commit({
                  role: "toolResult", toolCallId: call.id, toolName: call.name,
                  content: [{ type: "text", text }], isError: true, timestamp: Date.now(),
                  details: { status: "interrupted", ...(resolution ? {
                    checkpointId: resolution.checkpoint.id, approval: resolution.action,
                  } : {}) },
                }, interrupted.runId);
              }
            }
            signal.throwIfAborted();
            if (manual) {
              await context.prepare({ ...contextInput, force: true, instructions: input });
              signal.throwIfAborted();
              await observe.notice("context", "压缩已保存，可通过 read_history 取回原文。");
              signal.throwIfAborted();
              return outcome("completed");
            }
            const saved = await session.appendMessage(runId, { role: "user", content: input, timestamp: Date.now() });
            receive?.initialized(true);
            await observe.message?.(saved.message);
          }

          const pending = new Set(session.pendingSupplements().map(item => item.id));
          if (pending.size) {
            for (const record of session.records()) {
              if (record.type === "message" && record.supplementId && pending.has(record.supplementId)) {
                materialized.add(record.supplementId);
              }
            }
          }
          let recoveredOverflow = false;
          let recoveredAssembly: ContextAssembly | undefined;
          let rejectedSupplementIds: string[] | undefined;
          let outputLimitContinuations = 0;
          let pendingTailObservations: TailObservation[] | undefined;
          while (true) {
            signal.throwIfAborted();
            if (limits.maxRequests !== undefined && modelRequests >= limits.maxRequests) return outcome("limited", "request_limit");
            await incorporate();
            const assembly = recoveredAssembly && !session.pendingSupplements().length
              ? recoveredAssembly : await context.prepare({
                ...contextInput, role: mainRole, rejectedSupplementIds,
                ...(pendingTailObservations?.length ? { extraTailObservations: pendingTailObservations } : {}),
              });
            recoveredAssembly = undefined;
            await received();
            signal.throwIfAborted();

            // Hook 或压缩期间新到的补充需要先提交为消息，再重新准备请求。
            const supplements = session.pendingSupplements();
            if (supplements.some(item => !materialized.has(item.id))) continue;
            const supplementIds = supplements.map(item => item.id);
            const messages = contextMessages(assembly);
            context.assertFits(messages, configuration, mainRole);
            let response;
            try {
              ({ response } = await request(messages, maxOutputTokens, mainRole, assembly, supplementIds));
            } catch (error) {
              if (recoveredOverflow || !isContextWindowRejection(error) || session.snapshot().length <= 1) throw error;
              recoveredOverflow = true;
              rejectedSupplementIds = supplementIds;
              recoveredAssembly = await context.prepare({
                ...contextInput, role: mainRole, force: true, reason: "auto", rejectedSupplementIds,
                ...(pendingTailObservations?.length ? { extraTailObservations: pendingTailObservations } : {}),
              });
              continue;
            } finally {
              for (const item of supplements) materialized.delete(item.id);
            }
            rejectedSupplementIds = undefined;
            pendingTailObservations = undefined;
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
            if (response.stopReason === "toolUse") throw new Error("模型返回 toolUse，但没有工具调用");
            if (receive) receive.open = false;
            await received();
            signal.throwIfAborted();
            if (!session.pendingSupplements().length) {
              const settled = await settle(outcome("completed"));
              if (settled) return settled;
            }
            if (receive) receive.open = true;
          }
        }

        let result: RunResult;
        let failure: { error: unknown } | undefined;
        try {
          try {
            result = await advance();
          } catch (error) {
            if (signal.aborted || !(error instanceof Error) || (error !== requestLimit &&
                !(error instanceof ContextLimitError) && error.name !== "TaskBudgetLimitError")) throw error;
            result = outcome("limited", error.message);
          }
          if (result.status === "limited" && started && !manual && !singleStep) await settle(result);
        } catch (error) {
          if (signal.aborted && error === signal.reason) {
            result = signal.reason === timeout ? outcome("limited", "time_limit") : outcome("cancelled", "cancelled");
          } else {
            failure = { error };
            result = outcome("failed", error instanceof Error ? error.message : String(error));
          }
        } finally {
          clearTimeout(timer);
          if (receive) {
            receive.open = false;
            receive.initialized(false);
          }
        }
        state = "finalizing";
        let endRunCommitted = !started;
        let finalizingError = false;
        try {
          await received();
        } catch (error) {
          finalizingError = true;
          if (!failure || failure.error !== error) {
            failure = { error: failure ? new AggregateError([failure.error, error], "任务失败，补充接收也有错误") : error };
          }
          result = outcome("failed", error instanceof Error ? error.message : String(error));
        }
        try {
          if (started && session.writable) {
            await session.endRun(result);
            endRunCommitted = true;
            await observe.end?.(structuredClone(result));
          }
        } catch (error) {
          finalizingError = true;
          failure = { error: failure ? new AggregateError([failure.error, error], "任务失败，收束也有错误") : error };
        }
        if (result.status === "suspended") suspendedLedger = scope.ledger;
        const faulted = !session.writable || !endRunCommitted || finalizingError;
        state = closeTask ? "closing" : faulted ? "faulted" : "finalizing";
        if (failure) throw failure.error;
        return result;
      }

      function start(input: string, observe: Observer, manual: boolean, options: LoopRunOptions = {}): Promise<RunResult> {
        const checkpointId = options.resumeCheckpoint?.checkpointId;
        if (state !== (checkpointId === undefined ? "idle" : "suspended")) {
          return Promise.reject(new Error(`Loop 当前不能开始任务：${state}`));
        }
        const checkpoint = checkpointId === undefined ? undefined
          : session.pendingCheckpoints().find(item => item.id === checkpointId);
        if (checkpointId !== undefined && !checkpoint) return Promise.reject(new Error(`未找到待审批的断点：${checkpointId}`));
        if (checkpoint && suspendedLedger && options.ledger && suspendedLedger !== options.ledger) {
          return Promise.reject(new Error("续跑审批必须沿用原根任务 BudgetLedger"));
        }
        const ledger = options.ledger ?? (checkpoint ? suspendedLedger : undefined) ?? defaultLedger;
        if (configuration.budgetPolicy && !ledger) return Promise.reject(new Error("预算策略需要根任务 BudgetLedger"));
        const previous = checkpoint && session.records().find(record => record.type === "run-start" && record.runId === checkpoint.runId);
        if (checkpoint && previous?.type !== "run-start") return Promise.reject(new Error("审批断点缺少原任务记录"));
        const kind = previous?.type === "run-start" ? previous.kind : manual ? "manual-compact" : options.kind ?? "task";
        state = "running";
        controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, ctx.signal, ...(options.signal ? [options.signal] : [])]);
        runningSignal = signal;
        const runId = checkpoint?.runId ?? randomUUID();
        const scope: RunScope = {
          sessionId, runId, environment, signal, ledger,
          rootTaskId: previous?.type === "run-start" ? previous.rootTaskId : options.rootTaskId ?? runId,
          parentRunId: previous?.type === "run-start" ? previous.parentRunId : options.parentRunId,
          deadlineAt: limits.timeoutMs === undefined ? undefined : Date.now() + limits.timeoutMs,
        };
        if (!manual && !singleStep) {
          let initialized!: (ok: boolean) => void;
          const ready = new Promise<boolean>(resolve => { initialized = resolve; });
          receiver = { runId, open: true, ready, initialized, writes: Promise.resolve() };
        }
        // 同步占有任务。close 等待这条提交链完成后再释放依赖。
        active = Promise.resolve().then(() => execute(input, observe, manual, scope, { ...options, kind }, checkpoint)).finally(() => {
          active = undefined;
          receiver = undefined;
          runningSignal = undefined;
          if (state === "finalizing") state = session.pendingCheckpoints().length ? "suspended" : "idle";
          if (state !== "suspended") suspendedLedger = undefined;
        });
        return active;
      }

      const loop: LoopService = {
        run: (input, observe, options) => start(input, observe, false, options),
        compact: (instructions, observe, options) => start(instructions, observe, true, options),
        resumeCheckpoint(checkpointId, decision, observe, meta = {}) {
          const { reason, decidedBy, inputId, signal, ledger } = meta;
          return start("", observe, false, { signal, ledger, inputId, resumeCheckpoint: { checkpointId, decision, reason, decidedBy } });
        },
        supplement(input, inputId) {
          const receive = receiver;
          if (state !== "running" || runningSignal?.aborted || !receive?.open) {
            return Promise.reject(new Error("当前任务无法接收补充"));
          }
          if (!input.trim()) return Promise.reject(new Error("补充要求不能为空"));
          const saved = receive.writes.then(async () => await receive.ready ? session.appendSupplement(receive.runId, input, inputId) : undefined);
          receive.writes = saved.then(() => {});
          void receive.writes.catch(() => {});
          return saved.then(record => {
            if (!record) throw new Error("任务尚未初始化，无法保存补充");
            return record;
          });
        },
        inspect() {
          const lastRequest = session.lastRequest();
          return {
            configuration: structuredClone(configuration), lastRequest,
            requestConfiguration: lastRequest && session.configuration(lastRequest.configuration),
            context: context.inspect(configuration, lastRequest?.role === "subagent" ? requestRole("subagent") : "lead"),
            pendingSupplements: session.pendingSupplements(),
            pendingCheckpoints: session.pendingCheckpoints(),
          };
        },
        cancel(reason) {
          if (state === "running" || state === "cancelling") {
            state = "cancelling";
            controller?.abort(reason);
          }
        },
        close() {
          if (closeTask) return closeTask;
          const task = active;
          closeTask = Promise.resolve().then(async () => {
            try { await task; } finally { state = "closed"; }
          });
          loop.cancel();
          state = "closing";
          return closeTask;
        },
      };
      ctx.provide(LoopToken, loop);
      return () => loop.close();
    },
  };
}

function toolWorkingDirectory(sessionCwd: string, environmentRoot: string): string {
  if (!environmentRoot) return sessionCwd;
  const root = resolve(environmentRoot);
  const current = resolve(sessionCwd);
  const rel = relative(root, current);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? sessionCwd : environmentRoot;
}
