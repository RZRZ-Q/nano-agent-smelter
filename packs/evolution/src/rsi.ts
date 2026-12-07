import { createHash, randomUUID } from "node:crypto";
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
  /** 可选定量得分（越大越好），配合基线分拦截 3/3 -> 2/3 这类留出回退。 */
  score?: number;
  evidence?: unknown;
}

export interface RsiFeedbackSummary<Candidate> {
  generation: number;
  status: "accepted" | "rejected" | "cancelled" | "limited" | "failed";
  candidate?: Candidate;
  main?: RsiAssessment;
  holdout?: RsiAssessment;
  reason?: string;
}

export interface RsiProposeInput<Candidate> {
  baseline: Candidate;
  /** 已结束代的有界摘要历史（evidence 经安全截断），供下一代避免盲改。 */
  history: readonly RsiFeedbackSummary<Candidate>[];
  /** 最近一次被拒代的诊断摘要（如有）。 */
  lastRejected?: RsiFeedbackSummary<Candidate>;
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
  /** 可选基线定量得分；提供后若候选主评估或留出评估分数低于基线则强制拒绝。 */
  baselineScores?: { main?: number; holdout?: number };
  /** 为 true 且存在定量基线分时，要求至少一路严格高于基线（且另一路不回退）。 */
  requireStrictImprovement?: boolean;
  /** 传给 proposeCandidate 的单条 evidence 最大字符预览，默认 4096。 */
  maxFeedbackEvidenceChars?: number;
  proposeCandidate(input: RsiProposeInput<Candidate>, ctx: RsiHookContext): Awaitable<Candidate>;
  runCandidate(input: { baseline: Candidate; candidate: Candidate }, ctx: RsiHookContext): Awaitable<Output>;
  evaluateCandidate(input: EvaluationInput<Candidate, Output>, ctx: RsiHookContext): Awaitable<RsiAssessment>;
  evaluateHoldout(input: EvaluationInput<Candidate, Output>, ctx: RsiHookContext): Awaitable<RsiAssessment>;
}

export interface MetaRsiState<Target> {
  target: Target;
  improverPolicy: string;
  improverPolicyHash: string;
  policyGeneration: number;
}

export interface RunMetaRsiOptions<Target, Output> {
  projectRoot: string;
  scope: RunScope;
  ledger?: BudgetLedger;
  signal?: AbortSignal;
  model: ModelService;
  maxGenerations: number;
  /** self-modifying 允许每代修订并继承改进器策略；fixed-improver 固定初代策略作配对对照。 */
  mode: "self-modifying" | "fixed-improver";
  baselineTarget: Target;
  initialImproverPolicy: string;
  baselineScores?: { main?: number; holdout?: number };
  requireStrictImprovement?: boolean;
  maxFeedbackEvidenceChars?: number;
  proposeTarget(
    input: RsiProposeInput<MetaRsiState<Target>> & { improverPolicy: string; improverPolicyHash: string },
    ctx: RsiHookContext,
  ): Awaitable<Target>;
  proposeImproverPolicy?(
    input: RsiProposeInput<MetaRsiState<Target>> & { proposedTarget: Target },
    ctx: RsiHookContext,
  ): Awaitable<string>;
  runCandidate(input: { baseline: MetaRsiState<Target>; candidate: MetaRsiState<Target> }, ctx: RsiHookContext): Awaitable<Output>;
  evaluateCandidate(
    input: { baseline: MetaRsiState<Target>; candidate: MetaRsiState<Target>; output: Output },
    ctx: RsiHookContext,
  ): Awaitable<RsiAssessment>;
  evaluateHoldout(
    input: { baseline: MetaRsiState<Target>; candidate: MetaRsiState<Target>; output: Output },
    ctx: RsiHookContext,
  ): Awaitable<RsiAssessment>;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isFiniteScore(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function boundAssessment(assessment: RsiAssessment | undefined, maxChars: number): RsiAssessment | undefined {
  if (!assessment) return undefined;
  let evidence = assessment.evidence;
  if (evidence !== undefined) {
    const serialized = typeof evidence === "string" ? evidence : JSON.stringify(evidence);
    if (serialized.length > maxChars) {
      evidence = `${serialized.slice(0, maxChars)}…（已截断，原长 ${serialized.length} 字符）`;
    }
  }
  return {
    passed: assessment.passed,
    ...(isFiniteScore(assessment.score) ? { score: assessment.score } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
  };
}

function summarizeFeedback<Candidate, Output>(
  row: RsiGeneration<Candidate, Output>,
  maxChars: number,
): RsiFeedbackSummary<Candidate> {
  return structuredClone({
    generation: row.generation,
    status: row.status,
    ...(row.candidate !== undefined ? { candidate: row.candidate } : {}),
    ...(row.main ? { main: boundAssessment(row.main, maxChars) } : {}),
    ...(row.holdout ? { holdout: boundAssessment(row.holdout, maxChars) } : {}),
    ...(row.reason !== undefined ? { reason: row.reason } : {}),
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runRsi<Candidate, Output>(options: RunRsiOptions<Candidate, Output>):
  Promise<RunRsiResult<Candidate, Output>> {
  const { scope, model, projectRoot, maxGenerations, requireStrictImprovement = false, maxFeedbackEvidenceChars = 4096 } = options;
  const sharedLedger: (BudgetLedger & Partial<Pick<TaskBudgetLedger, "releaseUnissued" | "state">>) | undefined =
    scope.ledger ?? options.ledger;
  if (!sharedLedger?.policy) throw new Error("RSI 需要配置任务预算的共享 BudgetLedger");
  if (scope.ledger && options.ledger && scope.ledger !== options.ledger) {
    throw new Error("RSI 的显式账本必须与 RunScope.ledger 一致");
  }
  if (!Number.isSafeInteger(maxGenerations) || maxGenerations <= 0) {
    throw new Error("RSI 的 maxGenerations 必须为正整数");
  }
  if (!Number.isSafeInteger(maxFeedbackEvidenceChars) || maxFeedbackEvidenceChars < 64) {
    throw new Error("RSI 的 maxFeedbackEvidenceChars 必须为不小于 64 的整数");
  }
  const ledger = sharedLedger;
  const { policy } = sharedLedger;
  const budgetState = () => ledger.state(scope.rootTaskId);
  const signal = options.signal ? AbortSignal.any([scope.signal, options.signal]) : scope.signal;
  const rsiId = randomUUID();
  let baseline = structuredClone(options.baseline);
  let baselineMainScore = isFiniteScore(options.baselineScores?.main) ? options.baselineScores.main : undefined;
  let baselineHoldoutScore = isFiniteScore(options.baselineScores?.holdout) ? options.baselineScores.holdout : undefined;
  const generations: RsiGeneration<Candidate, Output>[] = [];
  const feedbackHistory: RsiFeedbackSummary<Candidate>[] = [];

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
      const lastRejected = feedbackHistory.findLast(item => item.status === "rejected");
      const proposeInput: RsiProposeInput<Candidate> = {
        baseline,
        history: feedbackHistory,
        ...(lastRejected ? { lastRejected } : {}),
      };
      const candidate = row.candidate = await invoke(generation, "propose", ctx =>
        options.proposeCandidate(structuredClone(proposeInput), ctx));
      row.stage = "run";
      const output = row.output = await invoke(generation, "run", ctx =>
        options.runCandidate(structuredClone({ baseline, candidate }), ctx));
      const input = { baseline, candidate, output };
      row.stage = "main";
      row.main = await invoke(generation, "main", ctx => options.evaluateCandidate(structuredClone(input), ctx));
      row.stage = "holdout";
      row.holdout = await invoke(generation, "holdout", ctx => options.evaluateHoldout(structuredClone(input), ctx));
      signal.throwIfAborted();
      let accepted = row.main.passed === true && row.holdout.passed === true;
      if (accepted) {
        const mainScore = isFiniteScore(row.main.score) ? row.main.score : undefined;
        const holdoutScore = isFiniteScore(row.holdout.score) ? row.holdout.score : undefined;
        if (baselineMainScore !== undefined && mainScore !== undefined && mainScore < baselineMainScore) {
          accepted = false;
          row.reason = "main_regression";
        } else if (baselineHoldoutScore !== undefined && holdoutScore !== undefined && holdoutScore < baselineHoldoutScore) {
          accepted = false;
          row.reason = "holdout_regression";
        } else if (requireStrictImprovement && (baselineMainScore !== undefined || baselineHoldoutScore !== undefined)) {
          const improvedMain = baselineMainScore !== undefined && mainScore !== undefined && mainScore > baselineMainScore;
          const improvedHoldout = baselineHoldoutScore !== undefined && holdoutScore !== undefined && holdoutScore > baselineHoldoutScore;
          if (!improvedMain && !improvedHoldout) {
            accepted = false;
            row.reason = "no_improvement";
          }
        }
      }
      row.status = accepted ? "accepted" : "rejected";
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
    feedbackHistory.push(summarizeFeedback(row, maxFeedbackEvidenceChars));
    if (row.status === "accepted") {
      baseline = row.candidate!;
      if (isFiniteScore(row.main?.score)) baselineMainScore = row.main.score;
      if (isFiniteScore(row.holdout?.score)) baselineHoldoutScore = row.holdout.score;
    }
  }
  return signal.aborted ? finish("cancelled", errorText(signal.reason)) : finish("completed");
}

export async function runMetaRsi<Target, Output>(
  options: RunMetaRsiOptions<Target, Output>,
): Promise<RunRsiResult<MetaRsiState<Target>, Output>> {
  const {
    mode, baselineTarget, initialImproverPolicy, proposeTarget, proposeImproverPolicy,
    projectRoot, scope, ...rest
  } = options;
  if (mode !== "self-modifying" && mode !== "fixed-improver") {
    throw new Error("Meta-RSI 的 mode 必须为 self-modifying 或 fixed-improver");
  }
  if (typeof initialImproverPolicy !== "string" || !initialImproverPolicy.trim()) {
    throw new Error("Meta-RSI 需要非空的 initialImproverPolicy");
  }
  if (mode === "self-modifying" && !proposeImproverPolicy) {
    throw new Error("self-modifying 模式需要提供 proposeImproverPolicy");
  }
  const initialHash = sha256Text(initialImproverPolicy);
  const initialBaseline: MetaRsiState<Target> = {
    target: baselineTarget,
    improverPolicy: initialImproverPolicy,
    improverPolicyHash: initialHash,
    policyGeneration: 0,
  };
  return runRsi<MetaRsiState<Target>, Output>({
    ...rest,
    projectRoot,
    scope,
    baseline: initialBaseline,
    async proposeCandidate(input, ctx) {
      const activePolicy = mode === "fixed-improver" ? initialImproverPolicy : input.baseline.improverPolicy;
      const activeHash = sha256Text(activePolicy);
      // 显式落盘本代改进器实际读到的策略原文与 SHA-256，保证跨代自修订可白盒复核。
      await appendEpisode(projectRoot, {
        owner: "evolution",
        schemaVersion: "1",
        eventType: "meta-rsi-policy-read",
        mode,
        generation: ctx.generation,
        policyGeneration: mode === "fixed-improver" ? 0 : input.baseline.policyGeneration,
        improverPolicyHash: activeHash,
        improverPolicyBytes: Buffer.byteLength(activePolicy, "utf8"),
        improverPolicy: activePolicy,
        rootTaskId: scope.rootTaskId,
        sessionId: scope.sessionId,
        runId: scope.runId,
        timestamp: Date.now(),
      });
      const proposedTarget = await proposeTarget({
        ...input,
        improverPolicy: activePolicy,
        improverPolicyHash: activeHash,
      }, ctx);
      if (mode === "fixed-improver") {
        return {
          target: proposedTarget,
          improverPolicy: initialImproverPolicy,
          improverPolicyHash: initialHash,
          policyGeneration: 0,
        };
      }
      const nextPolicy = await proposeImproverPolicy!({ ...input, proposedTarget }, ctx);
      if (typeof nextPolicy !== "string" || !nextPolicy.trim()) {
        throw new Error("Meta-RSI 的 proposeImproverPolicy 必须返回非空策略文本");
      }
      const nextHash = sha256Text(nextPolicy);
      return {
        target: proposedTarget,
        improverPolicy: nextPolicy,
        improverPolicyHash: nextHash,
        policyGeneration: nextHash === activeHash ? input.baseline.policyGeneration : ctx.generation,
      };
    },
  });
}
