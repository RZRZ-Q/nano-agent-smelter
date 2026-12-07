import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import {
  BudgetLedgerToken, HooksToken, SessionToken,
  type AssistantMessage,
  type BudgetCallKey,
  type BudgetRates,
  type PluginEventRecord,
  type ResponseMetering,
  type RunScope,
  type Session,
  type TokenUsage,
} from "@smelter/core";
import { token, type Plugin } from "@smelter/kernel";
import { buildResponseMetering, computeBudgetCost, isTokenCount, lookupBudgetRates, TaskBudgetLimitError } from "@smelter/models";

export interface JudgeRequest {
  input: string;
  options: readonly string[];
  instruction?: string;
  scope?: RunScope;
  signal?: AbortSignal;
  parentCallId?: string;
}

export interface JudgeResponse {
  choice: string;
  model?: string;
  requestId?: string;
  usage?: TokenUsage;
  metering?: ResponseMetering;
  latencyMs?: number;
}

export interface JudgeService {
  /** 带预算账本的调用必须在发出请求前为同一根任务预留。 */
  judge(request: JudgeRequest): Promise<JudgeResponse>;
}

export const JudgeToken = token<JudgeService>("Judge");

export type JudgeErrorCode = "config" | "invalid_request" | "cancelled" | "timeout" | "transport" | "http"
  | "response_too_large" | "invalid_json" | "invalid_choice";

export class JudgeError extends Error {
  override name = "JudgeError";

  constructor(readonly code: JudgeErrorCode, message: string, readonly status?: number) {
    super(message);
  }
}

export interface HttpJudgeOptions {
  protocol: "local-http" | "openrouter-decisions";
  /** 完整的 POST 端点。 */
  url?: string;
  model?: string;
  authMode?: "none" | "bearer";
  apiKey?: string;
  apiKeyEnv?: string;
  /** 仅本地端点可声明零费率。 */
  explicitZero?: boolean;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxOutputTokens?: number;
  /**
   * 仅供 openrouter-decisions 使用的保守输出预留上限（token）。
   * Decisions 协议不接受线缆 max_tokens，需显式声明保守预留值后才可接入根 BudgetLedger；
   * 返回后仍按真实 usage/cost 结算，超额或缺失用量按账本契约冻结。
   */
  budgetReserveOutputTokens?: number;
  /** local-http 端点按约定执行 max_tokens，可显式声明不支持。 */
  supportsOutputLimit?: boolean;
  fetch?: typeof fetch;
  useSession?: boolean;
  bindBudgetLedger?: boolean;
}

const name = "http-judge";
const decisionsUrl = "https://openrouter.ai/api/alpha/decisions";
const defaultInstruction = "从给定选项中选择最符合输入的一项。";
const zeroRates: BudgetRates = { input: 0, cacheRead: 0, output: 0, explicitZero: true };
const noUsage: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const defaultMaxOutputTokens = 1024;

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isJudgeOptions(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && Array.from(value).every(nonblank)
    && new Set(value).size === value.length;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function checkCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new JudgeError("cancelled", "Judge 调用已取消");
}

async function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const aborted = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

function prepareEndpoint(options: HttpJudgeOptions) {
  const local = options.protocol === "local-http";
  const decisions = options.protocol === "openrouter-decisions";
  if (!local && !decisions) throw new JudgeError("config", "Judge 协议无效");
  const authMode = options.authMode ?? (local ? "none" : "bearer");
  const model = options.model;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const maxResponseBytes = options.maxResponseBytes ?? 24 * 1024;
  const { maxOutputTokens, budgetReserveOutputTokens } = options;
  const supportsOutputLimit = local && options.supportsOutputLimit !== false;
  if (((decisions || model !== undefined) && !nonblank(model))
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647
    || !Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1
    || (authMode !== "bearer" && !(local && authMode === "none"))
    || (options.explicitZero !== undefined && (typeof options.explicitZero !== "boolean" || (!local && options.explicitZero)))) {
    throw new JudgeError("config", "Judge 的模型、认证、费率、超时或响应大小设置无效");
  }
  if (maxOutputTokens !== undefined && (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1)) {
    throw new JudgeError("config", "Judge 的 maxOutputTokens 必须为正整数");
  }
  if (budgetReserveOutputTokens !== undefined &&
    (!decisions || !Number.isSafeInteger(budgetReserveOutputTokens) || budgetReserveOutputTokens < 1)) {
    throw new JudgeError("config", "Judge 的 budgetReserveOutputTokens 仅适用于 openrouter-decisions 且必须为正整数");
  }
  const canReserveOutput = supportsOutputLimit || (decisions && budgetReserveOutputTokens !== undefined);
  if (!supportsOutputLimit && maxOutputTokens !== undefined) {
    throw new JudgeError("config", "Judge 端点无法执行输出 token 上限");
  }
  if (!canReserveOutput && options.bindBudgetLedger) {
    throw new JudgeError("config", "Judge 端点无法执行输出 token 上限");
  }
  const rawUrl = options.url ?? (decisions ? decisionsUrl : undefined);
  let url: URL;
  try {
    if (!nonblank(rawUrl)) throw new Error();
    url = new URL(rawUrl);
  } catch {
    throw new JudgeError("config", "Judge 需要有效的 HTTP(S) 端点");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new JudgeError("config", "Judge 端点必须使用不含内嵌凭据的 HTTP(S) 地址");
  }
  const headers = new Headers({ "content-type": "application/json", accept: "application/json" });
  if (authMode === "bearer") {
    const keyEnv = options.apiKeyEnv ?? (decisions ? "OPENROUTER_API_KEY" : undefined);
    const key = options.apiKey ?? (keyEnv ? process.env[keyEnv] : undefined);
    if (!nonblank(key)) throw new JudgeError("config", "Judge Bearer 认证缺少 API Key");
    try {
      headers.set("authorization", `Bearer ${key.trim()}`);
    } catch {
      throw new JudgeError("config", "Judge API Key 无法用于 Bearer 认证");
    }
  }
  return {
    url: url.href, model, headers, decisions, timeoutMs, maxResponseBytes,
    maxOutputTokens, budgetReserveOutputTokens, supportsOutputLimit, canReserveOutput,
  };
}

async function fetchDecision(endpoint: ReturnType<typeof prepareEndpoint>, fetchImpl: typeof fetch,
  body: string, cancellation?: AbortSignal): Promise<unknown> {
  checkCancelled(cancellation);
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), endpoint.timeoutMs);
  const signal = cancellation ? AbortSignal.any([cancellation, timeout.signal]) : timeout.signal;
  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const received = response = await abortable<Response>(fetchImpl(endpoint.url, {
      method: "POST", headers: endpoint.headers, body, signal, redirect: "error",
    }).then(result => {
      // 自定义 fetch 即便忽略取消，也不能留下迟到的响应流。
      if (signal.aborted) void result.body?.cancel().catch(() => {});
      return result;
    }), signal);
    signal.throwIfAborted();
    if (!received.ok || received.redirected) {
      throw new JudgeError("http", `Judge HTTP 响应不可用（${received.status}）`, received.status);
    }
    reader = received.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const { value, done } = await abortable(reader.read(), signal);
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > endpoint.maxResponseBytes) {
        throw new JudgeError("response_too_large", "Judge 响应超出字节上限");
      }
      chunks.push(value);
    }
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
    } catch {
      throw new JudgeError("invalid_json", "Judge 响应不是有效的 UTF-8 JSON");
    }
  } catch (error) {
    checkCancelled(cancellation);
    if (timeout.signal.aborted) throw new JudgeError("timeout", "Judge 请求超时");
    if (error instanceof JudgeError) throw error;
    throw new JudgeError("transport", "Judge 请求或响应传输失败");
  } finally {
    clearTimeout(timer);
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    } else if (response?.body) {
      void response.body.cancel().catch(() => {});
    }
  }
}

function usageOf(wire: Record<string, unknown> | undefined, decisions: boolean): TokenUsage | undefined {
  if (!wire) return undefined;
  const input = decisions ? wire.input_tokens : wire.input;
  const output = decisions ? wire.output_tokens : wire.output;
  const cacheRead = decisions ? 0 : wire.cacheRead ?? 0;
  const cacheWrite = decisions ? 0 : wire.cacheWrite ?? 0;
  const totalTokens = decisions ? undefined : wire.totalTokens;
  if (!isTokenCount(input) || !isTokenCount(output) || !isTokenCount(cacheRead) || !isTokenCount(cacheWrite)) return undefined;
  return { input, output, cacheRead, cacheWrite, ...(isTokenCount(totalTokens) ? { totalTokens } : {}) };
}

type JudgeOutcome = {
  code?: string;
  choice?: string;
  responseModel?: string;
  usage?: TokenUsage;
  metering?: ResponseMetering;
  latencyMs: number;
};

function assistantResponse(protocol: string, model: string, outcome: JudgeOutcome, timestamp: number): AssistantMessage | undefined {
  const { choice, code, responseModel, usage, metering } = outcome;
  if (!metering) return;
  return {
    role: "assistant", content: choice !== undefined ? [{ type: "text", text: choice }] : [],
    stopReason: code === "cancelled" ? "aborted" : choice !== undefined ? "stop" : "error",
    provider: protocol, model, responseModel, usage, metering, timestamp,
  };
}

async function projectJudgeEvents(session: Session, revision: number): Promise<void> {
  const runs = new Map<string, string>();
  const requests = new Set<string>();
  const responses = new Set<string>();
  const ended = new Set<string>();
  const pending = new Map<string, PluginEventRecord>();
  const outcomes: PluginEventRecord[] = [];
  for (const record of session.records()) {
    if (record.type === "run-start") runs.set(record.runId, record.rootTaskId);
    if (record.type === "request") requests.add(record.callId);
    if (record.type === "aux-response") responses.add(record.callId);
    if (record.type === "run-end") ended.add(record.result.runId);
    if (record.type !== "plugin-event" || record.owner !== name || record.schemaVersion !== "1" || record.runId !== undefined) continue;
    if (record.eventType === "judge.request" && typeof record.payload.callId === "string") pending.set(record.payload.callId, record);
    if (record.eventType === "judge.response") outcomes.push(record);
  }
  for (const event of outcomes) {
    const outcome = event.payload as JudgeOutcome & { callId: string };
    const { callId, code, metering, latencyMs } = outcome;
    const request = pending.get(callId);
    if (!request || ended.has(callId)) continue;
    const { protocol, model, parentRunId, rootTaskId, request: body } = request.payload as {
      protocol: string; model: string; parentRunId?: string; rootTaskId?: string; request: Record<string, unknown>;
    };
    // callId 同时作为补写的子 run 标识，允许从任一已提交边界继续。
    const runId = callId;
    if (!runs.has(runId)) {
      await session.startRun({ runId, rootTaskId: rootTaskId ?? (parentRunId ? runs.get(parentRunId) : undefined) ?? runId,
        parentRunId, kind: "plugin" });
    }
    if (!requests.has(callId)) {
      const instruction = body.instruction ?? object(object(body.questions)?.decision)?.instructions;
      await session.appendRequest({ runId, callId, index: 1, configuration: revision, role: "judge", contextHooks: [],
        messages: [
          { role: "system", content: nonblank(instruction) ? instruction : defaultInstruction, timestamp: request.timestamp },
          { role: "user", content: JSON.stringify(body), timestamp: request.timestamp },
        ] });
    }
    if (!responses.has(callId)) {
      const response = assistantResponse(protocol, model, outcome, event.timestamp);
      await session.appendAuxResponse({ runId, callId, role: "judge", response, error: code, latencyMs });
    }
    await session.endRun({ runId, status: code === "cancelled" ? "cancelled" : code ? "failed" : "completed",
      reason: code, modelRequests: metering ? 1 : 0 });
    ended.add(runId);
  }
}

export function httpJudgePlugin(options: HttpJudgeOptions): Plugin {
  return {
    name,
    requires: [...(options.useSession ? [SessionToken, HooksToken] : []), ...(options.bindBudgetLedger ? [BudgetLedgerToken] : [])],
    async setup(ctx) {
      const endpoint = prepareEndpoint(options);
      const { model: apiModel, decisions } = endpoint;
      const { protocol, explicitZero } = options;
      const model = apiModel ?? protocol;
      const fetchImpl = options.fetch ?? globalThis.fetch;
      const session = options.useSession ? ctx.get(SessionToken) : undefined;
      let pendingProjection = true;
      let projection = Promise.resolve();
      if (session) {
        const publish = () => {
          const next = projection.then(async () => {
            if (!pendingProjection || session.interruptedToolBatch() || session.pendingCheckpoints().length) return;
            const configuration = session.latestConfiguration();
            if (!configuration) return;
            pendingProjection = false;
            await projectJudgeEvents(session, configuration.revision);
          });
          projection = next.catch(() => { pendingProjection = true; });
          return next;
        };
        const hooks = ctx.get(HooksToken);
        ctx.defer(hooks.tailContext(name, () => publish()));
        ctx.defer(hooks.afterTool(name, () => publish()));
        ctx.defer(hooks.onDenied(name, () => publish()));
        await publish();
      }
      ctx.provide(JudgeToken, {
        async judge({ input, options: requestedChoices, instruction = defaultInstruction, scope, signal, parentCallId }) {
          const cancellation = signal && scope ? AbortSignal.any([signal, scope.signal]) : signal ?? scope?.signal;
          checkCancelled(cancellation);
          if (!nonblank(input) || !isJudgeOptions(requestedChoices) || !nonblank(instruction)) {
            throw new JudgeError("invalid_request", "Judge 需要非空输入、指令和互不重复的非空选项");
          }
          const ledger = scope?.ledger;
          const latestConfiguration = session?.latestConfiguration();
          if ((options.bindBudgetLedger || latestConfiguration?.budgetPolicy || ledger) &&
              (!ledger || !nonblank(scope?.rootTaskId))) {
            throw new JudgeError("config", "Judge 需要包含 ledger 和 rootTaskId 的根预算作用域");
          }
          if (ledger && !endpoint.canReserveOutput) {
            throw new JudgeError("config", "Judge 端点无法执行输出 token 上限");
          }
          const policy = ledger?.policy;
          const outputTokens = endpoint.supportsOutputLimit
            ? (endpoint.maxOutputTokens ?? policy?.maxOutputTokens ?? defaultMaxOutputTokens)
            : (endpoint.budgetReserveOutputTokens ?? policy?.maxOutputTokens ?? defaultMaxOutputTokens);
          const choices = Array.from(requestedChoices);
          const payload = decisions ? {
            model: apiModel, state: input,
            questions: { decision: { type: "choice", instructions: instruction, criteria: Object.fromEntries(choices.map(choice => [choice, choice])) } },
          } : { model: apiModel, input, options: choices, instruction,
            ...(endpoint.supportsOutputLimit ? { max_tokens: outputTokens } : {}) };
          const body = JSON.stringify(payload);
          const callId = randomUUID();
          const policyRates = lookupBudgetRates(policy, protocol, model);
          const rates = policyRates ?? (explicitZero ? zeroRates : undefined);
          const rateSource = policyRates ? policy?.rateSource : explicitZero ? "本地 Judge 配置" : undefined;
          // 会话日志在工具批次中禁止 request，前置路由也可能尚无 configuration。
          const configuration = session && !session.interruptedToolBatch() && !session.pendingCheckpoints().length
            ? latestConfiguration : undefined;
          const runId = configuration ? randomUUID() : undefined;
          const metadata = { callId, parentCallId, parentRunId: scope?.runId, rootTaskId: scope?.rootTaskId, role: "judge", protocol, model };
          const emit = (eventType: string, data: Record<string, unknown>) => session?.appendPluginEvent({
            owner: name, schemaVersion: "1", runId, eventType, payload: { ...metadata, ...data },
          });
          let started = false;
          let saved = false;
          let eventSaved = false;
          let issued = false;
          let key: BudgetCallKey | undefined;
          let begin = performance.now();
          let usage: TokenUsage | undefined;
          let metering = buildResponseMetering({ rates, rateSource });
          let result: JudgeResponse | undefined;
          let failure: unknown;
          try {
            if (session && configuration && runId) {
              await session.startRun({ runId, rootTaskId: scope?.rootTaskId ?? runId, parentRunId: scope?.runId, kind: "plugin" });
              started = true;
              checkCancelled(cancellation);
              const timestamp = Date.now();
              await session.appendRequest({ runId, callId, index: 1, configuration: configuration.revision, role: "judge",
                contextHooks: [], messages: [
                  { role: "system", content: instruction, timestamp },
                  { role: "user", content: body, timestamp },
                ] });
              saved = true;
            }
            checkCancelled(cancellation);
            if (scope && ledger) {
              const inputTokens = Buffer.byteLength(body) + 4096;
              const reservationRates = rates && { ...rates, input: Math.max(rates.input, rates.cacheRead, rates.cacheWrite ?? 0) };
              const usd = computeBudgetCost(reservationRates, { input: inputTokens, output: outputTokens, cacheRead: 0, cacheWrite: 0 });
              if (usd === undefined) throw new TaskBudgetLimitError(`Judge 模型 ${model} 缺少可用于预留的费率`);
              // 会话尚无配置时，用独立的子调用身份向根账本预留。
              const beforeConfiguration = session && !latestConfiguration && scope.sessionId === session.header.sessionId;
              const callKey: BudgetCallKey = {
                rootTaskId: scope.rootTaskId, runId: runId ?? (beforeConfiguration ? callId : scope.runId),
                sessionId: runId && session ? session.header.sessionId : beforeConfiguration ? callId : scope.sessionId,
                callId, parentCallId, role: "judge", modelKey: model,
              };
              await ledger.reserve({ key: callKey, inputTokens, outputTokens, usd });
              key = callKey;
            }
            if (session && !saved) {
              await emit("judge.request", { request: payload });
              eventSaved = true;
            }
            checkCancelled(cancellation);
            begin = performance.now();
            issued = true;
            const wire = object(await fetchDecision(endpoint, fetchImpl, body, cancellation));
            const wireUsage = object(wire?.usage);
            usage = usageOf(wireUsage, decisions);
            const apiUsd = typeof wireUsage?.cost === "number" ? wireUsage.cost : undefined;
            metering = buildResponseMetering({ usage, apiUsd, rates, rateSource });
            const answer = decisions ? object(object(wire?.answers)?.decision) : wire;
            const choice = answer?.choice;
            if ((decisions && answer?.type !== "choice") || typeof choice !== "string" || !choices.includes(choice)) {
              throw new JudgeError("invalid_choice", "Judge 返回的选择不在请求选项中");
            }
            result = {
              choice, usage, metering, latencyMs: performance.now() - begin,
              model: nonblank(wire?.model) ? wire.model : apiModel,
              requestId: nonblank(wire?.id) ? wire.id : undefined,
            };
          } catch (error) {
            failure = error;
          }

          try {
            if (ledger && key) {
              if (!issued && "releaseUnissued" in ledger && typeof ledger.releaseUnissued === "function") {
                await ledger.releaseUnissued(key);
              } else if (!issued) {
                await ledger.settle({ key, usage: noUsage, usd: 0 });
              } else if (usage && metering.totalCost !== undefined) {
                const usd = Math.max(metering.totalCost, computeBudgetCost(rates, usage) ?? 0);
                await ledger.settle({ key, usage, usd, ...(metering.cost === "api-reported" ? { apiUsd: metering.totalCost } : {}) });
              } else {
                // 账本结算要求 token 实数，零费率不能把缺失 token 变成 0。
                await ledger.markUnsettled(key, "Judge 响应缺少有效 token 用量或费用");
              }
            }
          } catch (error) {
            result = undefined;
            failure = error;
          }

          if (result && cancellation?.aborted) {
            result = undefined;
            failure = new JudgeError("cancelled", "Judge 调用已取消");
          }
          const code = failure instanceof JudgeError ? failure.code : result ? undefined : "failed";
          const latencyMs = result?.latencyMs ?? performance.now() - begin;
          const outcome = { code, choice: result?.choice, responseModel: result?.model, requestId: result?.requestId,
            latencyMs, usage, metering: issued ? metering : undefined };
          if (session && runId && saved) {
            const response = assistantResponse(protocol, model, outcome, Date.now());
            await session.appendAuxResponse({ runId, callId, role: "judge", response, error: code, latencyMs });
          }
          if (started || eventSaved) await emit("judge.response", outcome);
          if (eventSaved) pendingProjection = true;
          if (session && runId && started) {
            await session.endRun({ runId, status: result ? "completed" : code === "cancelled" ? "cancelled" : "failed",
              reason: code, modelRequests: issued ? 1 : 0 });
          }
          if (!result) throw failure;
          checkCancelled(cancellation);
          return result;
        },
      });
    },
  };
}
