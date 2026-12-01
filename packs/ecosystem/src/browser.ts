import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { addAbortListener } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  HooksToken, ModelToken, SessionToken, StoreToken, ToolsToken, resolveRequestMessages, sessionPlugin,
  type AssistantMessage, type AuxResponseRecord, type BudgetCallKey, type Message, type ModelRole,
  type ResponseMetering, type RunScope, type SessionRecord, type TokenUsage, type ToolExecutionContext,
} from "@smelter/core";
import { boot, token, type Plugin } from "@smelter/kernel";
import { buildResponseMetering, computeBudgetCost, isTokenCount, lookupBudgetRates, TaskBudgetLimitError } from "@smelter/models";
import {
  Bounds, BrowserSession, CdpConnection, DecisionEngine, Judge, LlmJudgeProvider, TEXT_RULES, TypeSafeJudgeProvider,
  launchChrome, runBrowserTask,
} from "../lib/mu/index.js";

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };
export type BrowserQuestion =
  | { readonly type: "boolean"; readonly instructions: string; readonly criteria?: string }
  | { readonly type: "choice"; readonly instructions: string; readonly criteria: Readonly<Record<string, string>> }
  | { readonly type: "score"; readonly instructions: string; readonly criteria: readonly string[] };
export type BrowserAnswer = { readonly confidence?: number } & (
  | { readonly type: "boolean"; readonly probability: number }
  | { readonly type: "choice"; readonly choice: string; readonly probabilities?: Readonly<Record<string, number>> }
  | { readonly type: "score"; readonly score: number }
);
export interface BrowserJudgeRequest {
  readonly state: Exclude<Json, number | boolean | null>;
  readonly questions: Readonly<Record<string, BrowserQuestion>>;
  readonly signal?: AbortSignal;
}
export interface BrowserJudgeReply {
  readonly answers: Readonly<Record<string, BrowserAnswer>>;
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
  readonly modelId?: string;
  readonly warnings?: readonly { readonly type: string; readonly message?: string; readonly questionId?: string }[];
  readonly message?: AssistantMessage;
  readonly metering?: ResponseMetering;
}
export interface BrowserJudgeProvider {
  readonly id: string;
  evaluate(request: BrowserJudgeRequest): Promise<BrowserJudgeReply>;
}
export interface BrowserCompletionRequest {
  readonly system: string;
  readonly user: string;
  readonly signal: AbortSignal;
}
export interface BrowserCompletionReply {
  readonly text: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly message?: AssistantMessage;
  readonly metering?: ResponseMetering;
}
export type BrowserCompletion = (
  kind: "selector" | "writer", request: BrowserCompletionRequest, scope: RunScope,
) => Promise<BrowserCompletionReply>;
export type BrowserJudgeComplete = (request: Omit<BrowserCompletionRequest, "signal"> & { signal?: AbortSignal }) =>
  Promise<BrowserCompletionReply>;

export interface BrowserCdp {
  send(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): void;
}
export interface BrowserPage {
  readonly url: string;
  readonly title: string;
  readonly text: string;
}
export interface BrowserTab {
  readonly start: string;
  observe(): Promise<BrowserPage>;
  close(): Promise<void>;
}
export interface BrowserStep {
  readonly step: number;
  readonly action: string;
  readonly kind: string;
  readonly text?: string;
  readonly probability?: number;
  readonly page_changed?: boolean;
  readonly url?: string;
}
export interface BrowserFieldContext {
  readonly goal: string;
  readonly field: { readonly label: string; readonly role?: string; readonly value?: string };
  readonly page: { readonly title: string; readonly text: string };
  readonly recent_actions: readonly { readonly action: string; readonly text?: string }[];
}
export interface BrowserTaskResult {
  readonly status: "done" | "blocked" | "budget" | "needs_confirmation" | "aborted";
  readonly code: string;
  readonly reason?: string;
  readonly params?: Readonly<Record<string, string | number>>;
  readonly page: BrowserPage;
  readonly history: readonly BrowserStep[];
  readonly decisions: number;
  readonly elapsedMs: number;
}
type ResolveHost = (host: string) => Promise<readonly string[]>;
export interface BrowserRuntime {
  launchChrome(options: { executable?: string; headless: boolean; profileDir: string; portWaitMs?: number }): Promise<{
    endpoint: string; profileDir: string; process?: ChildProcess;
  }>;
  CdpConnection: { connect(endpoint: string, timeoutMs?: number): Promise<BrowserCdp> };
  BrowserSession: { open(cdp: BrowserCdp, url: string): Promise<BrowserTab> };
  runBrowserTask(options: {
    session: BrowserTab;
    engine: object;
    goal: string;
    maxSteps: number;
    signal: AbortSignal;
    resolve?: ResolveHost;
    onStep?: (step: BrowserStep) => void;
    writeText(context: BrowserFieldContext): Promise<string | undefined>;
  }): Promise<BrowserTaskResult>;
}
export interface BrowserPluginOptions {
  selector?: "llm" | "jev";
  role?: ModelRole;
  provider?: BrowserJudgeProvider;
  complete?: BrowserCompletion;
  completionModelKey?: string;
  fetch?: typeof fetch;
  runtime?: Partial<BrowserRuntime>;
  resolve?: ResolveHost;
  executable?: string;
  limits?: Partial<{ maxSteps: number; maxChoices: number; maxWriter: number; timeoutMs: number; settleGraceMs: number }>;
  onStep?: (step: BrowserStep) => void;
}
export interface BrowserJudgeService {
  readonly id: string;
  create(complete: BrowserJudgeComplete, fetch?: typeof globalThis.fetch): BrowserJudgeProvider;
}
export const BrowserJudgeToken = token<BrowserJudgeService>("BrowserJudge");

const UNKNOWN_METERING: ResponseMetering = { tokens: "unknown", cost: "unknown" };
const JEV_MODEL = "typesafe/jev-1.13";
const limitDefaults = { maxSteps: 8, maxChoices: 16, maxWriter: 4, timeoutMs: 180_000, settleGraceMs: 1000 };
const browserSessionRecordEvent = "browser-session-record";

function isBrowserSessionRecordEvent(eventType: string): boolean {
  return eventType === browserSessionRecordEvent || eventType === "browser-journal";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function measured(response: AssistantMessage, rates: Parameters<typeof buildResponseMetering>[0]["rates"],
  rateSource?: string): AssistantMessage {
  const { usage, metering } = response;
  const counts = usage && [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
  const known = counts?.every(isTokenCount)
    && (usage?.totalTokens === undefined || isTokenCount(usage.totalTokens))
    && (metering?.tokens === "reported" || (!metering && counts.some(count => count > 0)));
  const actualUsage = known ? usage : undefined;
  const total = metering?.totalCost;
  const validCost = (metering?.cost === "explicit-zero" && (total === 0 || total === undefined))
    || ((metering?.cost === "api-reported" || metering?.cost === "catalog-estimate")
      && total !== undefined && Number.isFinite(total) && total >= 0);
  return {
    ...response, usage: actualUsage,
    metering: validCost && metering
      ? { ...metering, tokens: known ? "reported" : "unknown", ...(metering.cost === "explicit-zero" ? { totalCost: 0 } : {}) }
      : buildResponseMetering({ usage: actualUsage, rates, rateSource, upstream: metering?.upstream }),
  };
}

function externalResponse(
  text: string, model: string, counts: { inputTokens?: number; outputTokens?: number }, metering?: ResponseMetering,
): AssistantMessage {
  const usage = isTokenCount(counts.inputTokens) && isTokenCount(counts.outputTokens)
    ? { input: counts.inputTokens, output: counts.outputTokens, cacheRead: 0, cacheWrite: 0 } : undefined;
  return {
    role: "assistant", content: [{ type: "text", text }], model, stopReason: "stop", usage,
    metering: { ...UNKNOWN_METERING, ...metering, tokens: metering?.tokens ?? (usage ? "reported" : "unknown") },
    timestamp: Date.now(),
  };
}

function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    const onExit = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { child.removeListener("exit", onExit); resolve(false); }, ms);
    child.once("exit", onExit);
  });
}

async function abortable<T>(signal: AbortSignal, start: () => Promise<T>, disposeLate?: (value: T) => void | Promise<void>): Promise<T> {
  signal.throwIfAborted();
  const pending = start();
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const aborted = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    const value = await Promise.race([pending, aborted]);
    signal.throwIfAborted();
    return value;
  } catch (error) {
    if (signal.aborted && disposeLate) void pending.then(disposeLate, () => {});
    throw error;
  } finally {
    listener?.[Symbol.dispose]();
  }
}

export function browserPlugin(options: BrowserPluginOptions = {}): Plugin {
  const limits = { ...limitDefaults, ...options.limits };
  for (const key of Object.keys(limitDefaults) as (keyof typeof limits)[]) {
    const min = key === "settleGraceMs" ? 0 : 1;
    const max = key === "settleGraceMs" ? limitDefaults.timeoutMs : limitDefaults[key];
    if (!Number.isSafeInteger(limits[key]) || limits[key] < min || limits[key] > max) {
      throw new RangeError(`浏览器 ${key} 必须在 ${min} 至 ${max} 之间`);
    }
  }
  const selector = options.selector ?? (options.fetch ? "jev" : "llm");
  const runtime: BrowserRuntime = { launchChrome, CdpConnection, BrowserSession, runBrowserTask, ...options.runtime };
  return {
    name: "browser",
    requires: [ToolsToken, HooksToken, SessionToken, ...(!options.complete ? [ModelToken] : [])],
    setup(ctx) {
      const session = ctx.get(SessionToken);
      const model = !options.complete ? ctx.get(ModelToken) : undefined;
      const selected = options.role ?? "vision";
      const role = selected === "vision" && model && !(model.group ? model.group.vision : model.selection.role === "vision")
        ? "lead" : selected;
      const modelSelection = model?.group?.[role] ?? model?.selection;
      const judge: BrowserJudgeService = {
        id: options.provider?.id ?? (selector === "jev" ? JEV_MODEL : "llm:browser-model"),
        create(complete, fetch) {
          return options.provider ?? (selector === "llm"
            ? new LlmJudgeProvider({ id: this.id, complete })
            : new TypeSafeJudgeProvider({
              apiKey: () => process.env.OPENROUTER_API_KEY ?? "", keyName: "OPENROUTER_API_KEY",
              keyOptional: options.fetch !== undefined, model: JEV_MODEL,
              baseUrl: "https://openrouter.ai/api/alpha/decisions", fetch: fetch ?? options.fetch,
            }));
        },
      };
      ctx.provide(BrowserJudgeToken, judge);
      const owner = ctx.name;
      const active = new Map<string, { controller: AbortController; task: Promise<unknown> }>();
      let closed = false;
      ctx.defer(async () => {
        closed = true;
        const closing = [...active.values()];
        for (const { controller } of closing) controller.abort(new Error("浏览插件已关闭"));
        await Promise.allSettled(closing.map(({ task }) => task));
      });

      // 子会话记录先保存在父会话事件中，等工具批次闭合后再投影，供 summarizeUsage 读取。
      let mirror = Promise.resolve();
      let publishNeeded = session.records().some(record =>
        record.type === "plugin-event" && record.owner === owner && isBrowserSessionRecordEvent(record.eventType));
      function publish() {
        const task = mirror.then(async () => {
          if (!publishNeeded || session.interruptedToolBatch() || session.pendingCheckpoints().length) return;
          const records = session.records();
          const started = new Map<string, number>();
          const ended = new Set<string>();
          const requests = new Set<string>();
          const responses = new Set<string>();
          const children = new Map<string, SessionRecord[]>();
          let revision = 0;
          for (const record of records) {
            if (record.type === "configuration") revision = record.revision;
            else if (record.type === "run-start") started.set(record.runId, revision);
            else if (record.type === "run-end") ended.add(record.result.runId);
            else if (record.type === "request") requests.add(record.callId);
            else if (record.type === "aux-response") responses.add(record.callId);
            else if (record.type === "plugin-event" && record.owner === owner) {
              if (record.eventType === "browser-projection-interrupted" && record.runId) ended.add(record.runId);
              if (isBrowserSessionRecordEvent(record.eventType)) {
                const { childRunId, record: entry } = record.payload as { childRunId: string; record: SessionRecord };
                const entries = children.get(childRunId) ?? [];
                entries.push(entry);
                children.set(childRunId, entries);
              }
            }
          }
          publishNeeded = false;
          for (const [childRunId, entries] of children) {
            if (ended.has(childRunId)) continue;
            const end = entries.find(record => record.type === "run-end");
            const start = entries.find(record => record.type === "run-start");
            if (!start || (!end && active.has(childRunId))) continue;
            const boundRevision = started.get(childRunId);
            if (boundRevision !== undefined && boundRevision !== revision) {
              // Core 拒绝对旧 revision 写入 run-end，持久记录投影中断以免每次恢复都重试。
              await session.appendPluginEvent({ owner, schemaVersion: "1", runId: childRunId,
                eventType: "browser-projection-interrupted", payload: { status: "interrupted",
                  configurationRevision: boundRevision,
                  modelRequests: entries.filter(record => record.type === "request" && requests.has(record.callId)).length } });
              continue;
            }
            if (boundRevision === undefined) await session.startRun({ kind: start.kind, runId: start.runId,
              rootTaskId: start.rootTaskId, parentRunId: start.parentRunId });
            const blobs = new Map(entries.flatMap(record => record.type === "blob" ? [[record.hash, record] as const] : []));
            for (const record of entries) {
              if (record.type === "request" && !requests.has(record.callId)) {
                const { runId, callId, role, index, contextHooks, contextNotes } = record;
                await session.appendRequest({ runId, callId, role, index, contextHooks, contextNotes,
                  configuration: boundRevision ?? revision, messages: resolveRequestMessages(record, blobs) });
              } else if (record.type === "aux-response" && !responses.has(record.callId)) {
                const { runId, callId, role, response, error, latencyMs } = record;
                await session.appendAuxResponse({ runId, callId, role, response, error, latencyMs });
              }
            }
            await session.endRun(end?.result ?? { runId: childRunId, status: "cancelled", reason: "浏览子任务中断",
              modelRequests: entries.filter(record => record.type === "request").length });
          }
        });
        mirror = task.catch(() => { publishNeeded = true; });
        return task;
      }
      const hooks = ctx.get(HooksToken);
      ctx.defer(hooks.afterTool(owner, () => publish()));
      ctx.defer(hooks.onDenied(owner, () => publish()));
      ctx.defer(hooks.tailContext(owner, async () => { await publish(); }));
      ctx.defer(ctx.get(ToolsToken).register(owner, {
        schema: {
          name: "browse",
          description: "在独立临时浏览器中访问公开网页，返回页面证据与动作轨迹。",
          parameters: { type: "object", required: ["goal", "startUrl"], additionalProperties: false,
            properties: { goal: { type: "string", minLength: 1, maxLength: 4000 },
              startUrl: { type: "string", minLength: 1, maxLength: 2048 } } },
        },
        effects: { readOnly: false },
        async execute(args, input) {
          if (closed) throw new Error("浏览插件已关闭");
          const { goal, startUrl } = args as { goal: string; startUrl: string };
          const controller = new AbortController();
          const childRunId = randomUUID();
          const task = browse(goal, startUrl, input, controller, childRunId);
          active.set(childRunId, { controller, task });
          try { return await task; } finally { active.delete(childRunId); }
        },
      }));

      async function browse(goal: string, startUrl: string, input: ToolExecutionContext, controller: AbortController,
        childRunId: string) {
        const timer = setTimeout(() => controller.abort(new Error("浏览任务超时")), limits.timeoutMs);
        const signal = AbortSignal.any([input.signal, input.scope.signal, controller.signal]);
        const started = Date.now();
        const timeLeft = () => Math.max(1, limits.timeoutMs - (Date.now() - started));
        const counts = { selector: 0, writer: 0 };
        const records: { kind: keyof typeof counts; record: AuxResponseRecord }[] = [];
        const pending = new Set<Promise<unknown>>();
        const persistenceErrors: string[] = [];
        const cleanupErrors: string[] = [];
        const settle = new AbortController();
        let aux: ReturnType<typeof openAux> | undefined;
        let index = 0;
        let profile: string | undefined;
        let chrome: Awaited<ReturnType<BrowserRuntime["launchChrome"]>> | undefined;
        let cdp: BrowserCdp | undefined;
        let tab: BrowserTab | undefined;
        let result: BrowserTaskResult | undefined;
        let failure: string | undefined;
        let finishing = false;
        function closeCdp(connection: BrowserCdp) {
          try { connection.close(); } catch (error) { cleanupErrors.push(errorText(error)); }
        }

        async function removeProfile(path: string) {
          try { await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
          catch (error) { cleanupErrors.push(errorText(error)); }
        }

        async function stopChrome(browser: NonNullable<typeof chrome>) {
          const child = browser.process;
          try {
            if (child) {
              if (!signal.aborted) {
                await abortable(signal, () => waitForExit(child, 1000)).catch(error => {
                  if (!signal.aborted) throw error;
                });
              }
              if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
              if (!(await waitForExit(child, 1000))) {
                child.kill("SIGKILL");
                if (!(await waitForExit(child, 1000))) cleanupErrors.push("未能确认 Chrome 进程退出");
              }
            }
          } catch (error) { cleanupErrors.push(errorText(error)); }
          finally { await removeProfile(browser.profileDir); }
        }
        function sessionLogError(error: unknown): never {
          persistenceErrors.push(errorText(error));
          controller.abort(error);
          throw error;
        }

        async function openAux() {
          const configuration = session.latestConfiguration();
          if (!configuration) throw new Error("浏览辅助调用需要已配置的会话");
          const app = await boot([{
            name: "browser-session-store", requires: [], setup(childCtx) {
              childCtx.provide(StoreToken, {
                async load() { return []; },
                async append(record) {
                  await session.appendPluginEvent({ owner, schemaVersion: "1", runId: input.scope.runId,
                    eventType: browserSessionRecordEvent, payload: { childRunId, record } });
                },
                async close() {},
              });
            },
          }, sessionPlugin({ cwd: input.cwd, parentSessionId: input.scope.sessionId, forkAtCursor: session.cursor })]);
          const child = app.get(SessionToken);
          try {
            const config = await child.configure(configuration);
            await child.startRun({ kind: "plugin", runId: childRunId, rootTaskId: input.scope.rootTaskId,
              parentRunId: input.scope.runId });
            const scope: RunScope = { ...input.scope, runId: childRunId, parentRunId: input.scope.runId,
              sessionId: child.header.sessionId, signal };
            return { app, child, scope, revision: config.revision };
          } catch (error) {
            await app.close();
            throw error;
          }
        }

        async function tracked<T>(kind: keyof typeof counts, messages: Message[], requestSignal: AbortSignal,
          externalModel: string | undefined,
          operation: (scope: RunScope, callId: string, observe: (response: AssistantMessage) => void) =>
            Promise<{ value: T; response: AssistantMessage }>,
        ): Promise<T> {
          requestSignal.throwIfAborted();
          if (finishing) throw new Error("浏览任务正在收尾");
          if (counts[kind] >= (kind === "selector" ? limits.maxChoices : limits.maxWriter)) {
            const error = new Error(`浏览 ${kind} 调用次数已达上限`);
            controller.abort(error);
            throw error;
          }
          counts[kind]++;
          const nth = ++index;
          const work = (async () => {
            const { child, scope, revision } = await (aux ??= openAux()).catch(sessionLogError);
            const callId = randomUUID();
            const begin = Date.now();
            await child.appendRequest({ runId: childRunId, callId, role, index: nth, configuration: revision,
              contextHooks: [], contextNotes: [{ owner, data: { kind } }], messages }).catch(sessionLogError);
            let response: AssistantMessage | undefined;
            let key: BudgetCallKey | undefined;
            let error: string | undefined;
            const ledger = scope.ledger;
            const rates = lookupBudgetRates(ledger?.policy, externalModel ? undefined : modelSelection?.endpointRef,
              externalModel ?? modelSelection?.id ?? "");
            try {
              settle.signal.throwIfAborted();
              requestSignal.throwIfAborted();
              if (externalModel && ledger) {
                const inputTokens = Buffer.byteLength(JSON.stringify(messages)) + 4096;
                const outputTokens = ledger.policy?.maxOutputTokens ?? model?.limits.maxOutputTokens ?? 4096;
                const reserved = rates && computeBudgetCost({ ...rates,
                  input: Math.max(rates.input, rates.cacheRead, rates.cacheWrite ?? 0) },
                { input: inputTokens, output: outputTokens, cacheRead: 0, cacheWrite: 0 });
                if (reserved === undefined) throw new TaskBudgetLimitError(`浏览模型 ${externalModel} 缺少预算费率`);
                const candidate = { rootTaskId: scope.rootTaskId, sessionId: scope.sessionId,
                  runId: childRunId, callId, role, modelKey: externalModel };
                await ledger.reserve({ key: candidate, inputTokens, outputTokens, usd: reserved });
                key = candidate;
                if (requestSignal.aborted) {
                  if ("releaseUnissued" in ledger && typeof ledger.releaseUnissued === "function") await ledger.releaseUnissued(key);
                  else await ledger.settle({ key, usd: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
                  key = undefined;
                }
              }
              requestSignal.throwIfAborted();
              const reply = await abortable(settle.signal, () => operation(scope, callId, observation => {
                if (!settle.signal.aborted) response = observation;
              }));
              response = reply.response;
              if (response.stopReason !== "stop") throw new Error(response.errorMessage ?? `浏览模型退出：${response.stopReason}`);
              requestSignal.throwIfAborted();
              return reply.value;
            } catch (cause) {
              error = errorText(cause);
              if (cause instanceof TaskBudgetLimitError) controller.abort(cause);
              throw cause;
            } finally {
              if (response) response = measured(response, rates, ledger?.policy?.rateSource);
              try {
                if (key && ledger) {
                  const usage = response?.usage;
                  const metering = response?.metering;
                  if (usage && metering?.totalCost !== undefined) {
                    await ledger.settle({ key, usage, usd: Math.max(metering.totalCost, computeBudgetCost(rates, usage) ?? 0),
                      apiUsd: metering.cost === "api-reported" ? metering.totalCost : undefined });
                  } else await ledger.markUnsettled(key, error ?? "浏览响应缺少有效 token 用量或费用");
                } else if (ledger && !externalModel && settle.signal.aborted) {
                  const reservation = session.records().find(record => record.type === "budget-reservation" &&
                    record.key.sessionId === scope.sessionId && record.key.callId === callId);
                  if (reservation?.type === "budget-reservation") await ledger.markUnsettled(reservation.key, error!);
                }
              } catch (cause) {
                error ??= errorText(cause);
                sessionLogError(cause);
              } finally {
                const record = await child.appendAuxResponse({ runId: childRunId, callId, role, error,
                  response: response ?? { role: "assistant", content: [], metering: UNKNOWN_METERING,
                    stopReason: requestSignal.aborted || settle.signal.aborted ? "aborted" : "error",
                    errorMessage: error, timestamp: Date.now() },
                  latencyMs: Date.now() - begin }).catch(sessionLogError);
                records.push({ kind, record });
              }
            }
          })();
          pending.add(work);
          try { return await work; } finally { pending.delete(work); }
        }

        const complete = (kind: keyof typeof counts, request: Omit<BrowserCompletionRequest, "signal"> & { signal?: AbortSignal }) => {
          const callSignal = request.signal ? AbortSignal.any([request.signal, signal]) : signal;
          const messages: Message[] = [
            { role: "system", content: request.system, timestamp: Date.now() },
            { role: "user", content: request.user, timestamp: Date.now() },
          ];
          return tracked(kind, messages, callSignal, options.complete ? (options.completionModelKey ?? "browser-complete") : undefined,
            async (scope, callId) => {
              if (options.complete) {
                const reply = await options.complete(kind, { ...request, signal: callSignal }, scope);
                return { value: reply, response: reply.message ?? externalResponse(
                  reply.text, options.completionModelKey ?? "browser-complete", reply, reply.metering) };
              }
              const response = await model!.generate(messages, { scope, role, callId, signal: callSignal, onText() {} });
              const text = response.content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
              const usage: TokenUsage | undefined = measured(response, undefined).usage;
              return { response, value: { text,
                inputTokens: usage && usage.input + usage.cacheRead + usage.cacheWrite, outputTokens: usage?.output } };
            });
        };

        try {
          signal.throwIfAborted();
          if (typeof goal !== "string" || !goal.trim() || goal.length > 4000
            || typeof startUrl !== "string" || startUrl.length > 2048 || !URL.canParse(startUrl)) {
            throw new Error("浏览目标或起始网址无效");
          }
          const url = new URL(startUrl);
          if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
            throw new Error("浏览工具需要无凭据的公开 HTTP(S) 网址");
          }
          const refusal = await abortable(signal, () => new Bounds("", options.resolve).refuse(url.href));
          if (refusal) throw new Error(`浏览边界拒绝访问 ${refusal.where}（${refusal.what}）`);
          const base = join(input.cwd, "tmp");
          await abortable(signal, () => mkdir(base, { recursive: true }));
          const profileDir = await abortable(signal, () => mkdtemp(join(base, "smelter-browser-")), removeProfile);
          profile = profileDir;
          chrome = await abortable(signal, async () => {
            try {
              return await runtime.launchChrome({ executable: options.executable, headless: true, profileDir,
                portWaitMs: Math.min(timeLeft(), 15_000) });
            } catch (cause) {
              const message = errorText(cause);
              if (options.executable === undefined && /\b(?:MU_CHROME|KYRN_CHROME)\b/.test(message)) {
                throw new Error(`${message}\n也可通过 browserPlugin({ executable }) 指定 Chrome 可执行文件。`, { cause });
              }
              throw cause;
            }
          }, async browser => {
            await stopChrome(browser);
            if (browser.profileDir !== profileDir) await removeProfile(profileDir);
          });
          if (!chrome.process) throw new Error("浏览工具需要独立的 Chrome 进程");
          const endpoint = chrome.endpoint;
          const connection = await abortable(signal, () => runtime.CdpConnection.connect(endpoint, Math.min(timeLeft(), 5000)), closeCdp);
          cdp = connection;
          const opened = await abortable(signal, () => runtime.BrowserSession.open(connection, url.href), async lateTab => {
            try { await lateTab.close(); } catch (error) { cleanupErrors.push(errorText(error)); }
          });
          tab = opened;
          const selectorComplete: BrowserJudgeComplete = request => complete("selector", request);
          const provider: BrowserJudgeProvider = !options.provider && selector === "llm"
            ? judge.create(selectorComplete)
            : {
              id: judge.id,
              evaluate(request) {
                const callSignal = request.signal ? AbortSignal.any([request.signal, signal]) : signal;
                const messages: Message[] = [
                  { role: "system", content: "浏览选择器", timestamp: Date.now() },
                  { role: "user", content: JSON.stringify({ state: request.state, questions: request.questions }), timestamp: Date.now() },
                ];
                return tracked("selector", messages, callSignal, judge.id, async (_scope, _callId, observe) => {
                  let meter: ResponseMetering | undefined;
                  const fetchJudge: typeof fetch = async (url, init) => {
                    const reply = await (options.fetch ?? globalThis.fetch)(url, { ...init, redirect: "error" });
                    const evidence = await reply.clone().json().catch(() => undefined) as {
                      usage?: { cost?: number; input_tokens?: number; output_tokens?: number }; model?: unknown;
                    } | undefined;
                    const counts = { inputTokens: evidence?.usage?.input_tokens, outputTokens: evidence?.usage?.output_tokens };
                    meter = buildResponseMetering({ apiUsd: evidence?.usage?.cost });
                    const response = externalResponse("", typeof evidence?.model === "string" ? evidence.model : judge.id,
                      counts, { ...meter, tokens: isTokenCount(counts.inputTokens) && isTokenCount(counts.outputTokens) ? "reported" : "unknown" });
                    if (response.usage || meter.totalCost !== undefined) observe({ ...response, stopReason: "error" });
                    return reply;
                  };
                  const reply = await judge.create(selectorComplete, fetchJudge).evaluate({ ...request, signal: callSignal });
                  const response = reply.message ?? externalResponse(JSON.stringify(reply.answers), reply.modelId ?? judge.id,
                    reply.usage ?? {}, reply.metering ?? (meter && { ...meter,
                      tokens: isTokenCount(reply.usage?.inputTokens) && isTokenCount(reply.usage?.outputTokens) ? "reported" : "unknown" }));
                  return { value: reply, response };
                });
              },
            };
          const engine = new DecisionEngine({ judge: new Judge({ provider, timeoutMs: selector === "jev" ? 10_000 : 45_000 }),
            defaultMode: "active" });
          result = await abortable(signal, () => runtime.runBrowserTask({
            session: opened, engine, goal, maxSteps: limits.maxSteps, signal, resolve: options.resolve, onStep: options.onStep,
            async writeText(context) {
              const { text } = await complete("writer", { system: TEXT_RULES, user: JSON.stringify(context) });
              const start = text.indexOf("{");
              const end = text.lastIndexOf("}");
              if (start < 0 || end <= start) return;
              let value: { text?: unknown };
              try { value = JSON.parse(text.slice(start, end + 1)); } catch { return; }
              return typeof value?.text === "string" && value.text.trim() && value.text.length <= 2000 ? value.text : undefined;
            },
          }));
        } catch (error) {
          failure = errorText(signal.aborted ? signal.reason : error);
        } finally {
          // 禁止后续回调发起模型调用，已发出的请求仍要结算并保存。
          finishing = true;
          if (!signal.aborted && failure) controller.abort(new Error(failure));
          const activeTab = tab;
          const connection = cdp;
          try {
            if (activeTab && !signal.aborted) await abortable(signal, () => activeTab.close());
          } catch (error) { if (!signal.aborted) cleanupErrors.push(errorText(error)); }
          try {
            if (connection && !signal.aborted) await abortable(signal, () => connection.send("Browser.close", {}, undefined, 1000));
          } catch (error) { if (!signal.aborted) cleanupErrors.push(errorText(error)); }
          if (connection) closeCdp(connection);
          if (chrome) await stopChrome(chrome);
          if (profile && profile !== chrome?.profileDir) await removeProfile(profile);

          if (pending.size) {
            const grace = setTimeout(() => settle.abort(signal.aborted ? signal.reason : new Error("浏览模型收尾超时")),
              limits.settleGraceMs);
            try { await Promise.allSettled(pending); } finally { clearTimeout(grace); }
          }
          if (signal.aborted) failure ??= errorText(signal.reason);
          if (aux) {
            try {
              const { app, child } = await aux;
              try {
                await child.endRun({ runId: childRunId, status: failure === undefined ? "completed"
                  : input.signal.aborted || input.scope.signal.aborted ? "cancelled" : "failed", reason: failure,
                  modelRequests: child.records().filter(record => record.type === "request").length });
              } finally { await app.close(); }
              publishNeeded = true;
              await publish();
            } catch (error) { persistenceErrors.push(errorText(error)); }
          }
          clearTimeout(timer);
        }
        if (signal.aborted && !failure) failure = errorText(signal.reason);
        const details = { ...result, usage: { counts, records }, elapsedMs: Date.now() - started,
          cleanupErrors, persistenceErrors, ...(failure === undefined ? {} : { error: failure }) };
        if (failure !== undefined || persistenceErrors.length || cleanupErrors.length) {
          await session.appendPluginEvent({ owner, schemaVersion: "1", runId: input.scope.runId,
            eventType: "browser-diagnostic", payload: details });
        }
        const isError = failure !== undefined || persistenceErrors.length > 0 || cleanupErrors.length > 0;
        const text = isError ? failure ?? persistenceErrors[0] ?? cleanupErrors[0] : JSON.stringify(result);
        return { content: [{ type: "text" as const, text }], isError, details };
      }
    },
  };
}
