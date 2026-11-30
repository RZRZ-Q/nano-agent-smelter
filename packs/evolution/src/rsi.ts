import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import type {
  AssistantMessage,
  BudgetCallKey,
  BudgetLedger,
  BudgetLedgerState,
  Message,
  ModelService,
  RunScope,
} from "@smelter/core";
import type { Awaitable } from "@smelter/kernel";
import { TaskBudgetLimitError, type TaskBudgetLedger } from "@smelter/models";
import { appendEpisode } from "@smelter/resources";

type Stage = "propose" | "run" | "main" | "holdout";

export interface RsiHookContext {
  readonly generation: number;
  /** 回调自身启动的 I/O 和子进程也须响应取消。 */
  readonly signal: AbortSignal;
  generate(messages: Message[], options?: {
    maxOutputTokens?: number;
    role?: "evolution" | "judge";
  }): Promise<AssistantMessage>;
}

export interface RsiAssessment {
  passed: boolean;
  evidence?: unknown;
}

export interface RsiGeneration<Candidate, Output> {
  generation: number;
  baseline: Candidate;
  candidate?: Candidate;
  output?: Output;
  main?: RsiAssessment;
  holdout?: RsiAssessment;
  stage: Stage;
  status: "accepted" | "rejected" | "cancelled" | "limited" | "failed";
  reason?: string;
  budget: BudgetLedgerState;
}

export interface RunRsiResult<Candidate, Output> {
  rsiId: string;
  baseline: Candidate;
  generations: RsiGeneration<Candidate, Output>[];
  status: "completed" | "limited" | "cancelled";
  reason?: string;
  budget: BudgetLedgerState;
}

interface EvaluationInput<Candidate, Output> {
  baseline: Candidate;
  candidate: Candidate;
  output: Output;
}

export interface RunRsiOptions<Candidate, Output> {
  projectRoot: string;
  scope: RunScope;
  ledger?: BudgetLedger;
  signal?: AbortSignal;
  /** 复用已配置的模型。自定义适配器也须通过 scope.ledger 预留并结算。 */
  model: ModelService;
  maxGenerations: number;
  /** 基准、候选、运行结果和评估证据须能以 JSON 持久化。 */
  baseline: Candidate;
  proposeCandidate(input: { baseline: Candidate }, ctx: RsiHookContext): Awaitable<Candidate>;
  runCandidate(input: { baseline: Candidate; candidate: Candidate }, ctx: RsiHookContext): Awaitable<Output>;
  evaluateCandidate(input: EvaluationInput<Candidate, Output>, ctx: RsiHookContext): Awaitable<RsiAssessment>;
  evaluateHoldout(input: EvaluationInput<Candidate, Output>, ctx: RsiHookContext): Awaitable<RsiAssessment>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runRsi<Candidate, Output>(options: RunRsiOptions<Candidate, Output>):
  Promise<RunRsiResult<Candidate, Output>> {
  const { scope, model, projectRoot, maxGenerations } = options;
  const sharedLedger: (BudgetLedger & Partial<Pick<TaskBudgetLedger, "releaseUnissued" | "state">>) | undefined =
    scope.ledger ?? options.ledger;
  if (!sharedLedger?.policy) throw new Error("RSI 需要配置任务预算的共享 BudgetLedger");
  if (scope.ledger && options.ledger && scope.ledger !== options.ledger) {
    throw new Error("RSI 的显式账本必须与 RunScope.ledger 一致");
  }
  if (!Number.isSafeInteger(maxGenerations) || maxGenerations <= 0) {
    throw new Error("RSI 的 maxGenerations 必须为正整数");
  }
  const ledger = sharedLedger;
  const { policy } = sharedLedger;
  const budgetState = () => ledger.state(scope.rootTaskId);
  const signal = options.signal ? AbortSignal.any([scope.signal, options.signal]) : scope.signal;
  const rsiId = randomUUID();
  let baseline = structuredClone(options.baseline);
  const generations: RsiGeneration<Candidate, Output>[] = [];

  function persist(eventType: string, data: Record<string, unknown>) {
    return appendEpisode(projectRoot, {
      owner: "evolution", schemaVersion: "1", eventType, rsiId,
      rootTaskId: scope.rootTaskId, sessionId: scope.sessionId, runId: scope.runId,
      timestamp: Date.now(), ...data,
    });
  }

  function checkBudget(newWork: boolean) {
    const state = budgetState();
    if (state.frozen) throw new TaskBudgetLimitError("task_budget_frozen：根任务账本已冻结");
    if (newWork && state.requests >= policy.maxRequests) {
      throw new TaskBudgetLimitError("task_budget_requests：根任务请求额度已耗尽");
    }
    if (newWork && policy.maxUsd > 0 && state.occupiedUsd >= policy.maxUsd) {
      throw new TaskBudgetLimitError("task_budget_usd：根任务美元额度已耗尽");
    }
  }

  async function invoke<T>(
    generation: number, stage: Stage, hook: (ctx: RsiHookContext) => Awaitable<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    const controller = new AbortController();
    const stageSignal = AbortSignal.any([signal, controller.signal]);
    const pending: Promise<AssistantMessage>[] = [];
    let open = true;
    async function generate(messages: Message[], config: Parameters<RsiHookContext["generate"]>[1]) {
      stageSignal.throwIfAborted();
      checkBudget(true);
      const role = config?.role ?? (stage === "main" || stage === "holdout" ? "judge" : "evolution");
      const maxOutputTokens = config?.maxOutputTokens;
      const callId = randomUUID();
      const request = { generation, stage, role, callId };
      const snapshot = structuredClone(messages);
      await persist("rsi-request", { ...request, messages: snapshot, maxOutputTokens });
      let key: BudgetCallKey | undefined;
      let reserving = false;
      let terminal: "settled" | "unsettled" | "released" | undefined;
      function ownKey(call: BudgetCallKey) {
        if (!key || terminal || call.callId !== key.callId || call.rootTaskId !== key.rootTaskId ||
            call.sessionId !== key.sessionId || call.runId !== key.runId || call.role !== key.role ||
            call.modelKey !== key.modelKey || call.parentCallId !== key.parentCallId) {
          throw new Error("RSI 模型请求没有匹配的待结算预留");
        }
        return key;
      }
      // 适配器负责预留和结算。此处核对本次调用确实走了同一根账本。
      const meteredLedger: BudgetLedger & Pick<Partial<TaskBudgetLedger>, "releaseUnissued"> = {
        policy,
        state: budgetState,
        async reserve(input) {
          stageSignal.throwIfAborted();
          if (reserving || input.key.callId !== callId || input.key.rootTaskId !== scope.rootTaskId ||
              input.key.sessionId !== scope.sessionId || input.key.runId !== scope.runId || input.key.role !== role) {
            throw new Error("RSI 模型请求的预算标识不匹配");
          }
          reserving = true;
          const saved = await ledger.reserve(input);
          key = saved.key;
          return saved;
        },
        async settle(input) {
          const settled = await ledger.settle({ ...input, key: ownKey(input.key) });
          terminal = "settled";
          return settled;
        },
        async markUnsettled(call, reason) {
          await ledger.markUnsettled(ownKey(call), reason);
          terminal = "unsettled";
        },
        releaseUnissued: ledger.releaseUnissued && (async (call) => {
          await ledger.releaseUnissued!(ownKey(call));
          terminal = "released";
        }),
      };
      let response: AssistantMessage;
      try {
        stageSignal.throwIfAborted();
        response = await model.generate(snapshot, {
          scope: { ...scope, signal: stageSignal, ledger: meteredLedger },
          callId, role, signal: stageSignal, maxOutputTokens, onText() {},
        });
        if (!terminal || terminal === "released") throw new Error("RSI 模型适配器未通过共享账本完成本次计量");
      } catch (error) {
        if (key && !terminal) await meteredLedger.markUnsettled(key, errorText(error));
        await persist("rsi-response", { ...request, error: errorText(error) });
        throw error;
      }
      await persist("rsi-response", { ...request, response });
      checkBudget(false);
      return response;
    }

    let result: T;
    let listener: ReturnType<typeof addAbortListener> | undefined;
    try {
      const cancelled = new Promise<never>((_, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason));
      });
      const work = Promise.resolve().then(() => {
        stageSignal.throwIfAborted();
        return hook({
          generation, signal: stageSignal,
          generate(messages, config) {
            if (!open) throw new Error("RSI 阶段已结束");
            const running = generate(messages, config);
            pending.push(running);
            // 即使回调漏掉 await，阶段也会等待已启动的请求完成收束。
            void running.catch(() => {});
            return running;
          },
        });
      });
      result = await Promise.race([work, cancelled]);
    } catch (error) {
      open = false;
      controller.abort(error);
      await Promise.allSettled(pending);
      throw error;
    } finally {
      open = false;
      listener?.[Symbol.dispose]();
    }
    const requests = await Promise.allSettled(pending);
    for (const request of requests) {
      if (request.status === "rejected") throw request.reason;
    }
    signal.throwIfAborted();
    checkBudget(false);
    return structuredClone(result);
  }

  async function finish(status: RunRsiResult<Candidate, Output>["status"], reason?: string) {
    const budget = budgetState();
    await persist("rsi-end", { status, reason, baseline, budget });
    return { rsiId, status, ...(reason === undefined ? {} : { reason }), baseline, generations, budget };
  }

  await persist("rsi-start", { baseline, maxGenerations, budget: budgetState() });
  for (let generation = 1; generation <= maxGenerations; generation++) {
    const row: RsiGeneration<Candidate, Output> = {
      generation, baseline, stage: "propose", status: "failed", budget: budgetState(),
    };
    let started = false;
    try {
      signal.throwIfAborted();
      checkBudget(true);
      started = true;
      const candidate = row.candidate = await invoke(generation, "propose", ctx =>
        options.proposeCandidate(structuredClone({ baseline }), ctx));
      row.stage = "run";
      const output = row.output = await invoke(generation, "run", ctx =>
        options.runCandidate(structuredClone({ baseline, candidate }), ctx));
      const input = { baseline, candidate, output };
      row.stage = "main";
      row.main = await invoke(generation, "main", ctx => options.evaluateCandidate(structuredClone(input), ctx));
      row.stage = "holdout";
      row.holdout = await invoke(generation, "holdout", ctx => options.evaluateHoldout(structuredClone(input), ctx));
      signal.throwIfAborted();
      row.status = row.main.passed === true && row.holdout.passed === true ? "accepted" : "rejected";
    } catch (error) {
      row.status = signal.aborted ? "cancelled" : error instanceof TaskBudgetLimitError ? "limited" : "failed";
      row.reason = errorText(signal.aborted ? signal.reason : error);
      row.budget = budgetState();
      if (started) {
        await persist("rsi-generation", { ...row });
        generations.push(row);
      }
      if (row.status === "failed") {
        await persist("rsi-end", { status: row.status, reason: row.reason, baseline, budget: row.budget });
        throw error;
      }
      return finish(row.status, row.reason);
    }
    row.budget = budgetState();
    await persist("rsi-generation", { ...row });
    generations.push(row);
    if (row.status === "accepted") baseline = row.candidate!;
  }
  return signal.aborted ? finish("cancelled", errorText(signal.reason)) : finish("completed");
}
