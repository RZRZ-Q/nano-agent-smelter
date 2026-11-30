import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import type {
  AssistantMessage,
  BudgetCallKey,
  BudgetRates,
  Message,
  ModelLimits,
  ModelRole,
  ModelService,
  ThinkingLevel,
  TokenUsage,
} from "@smelter/core";
import { computeBudgetCost, lookupBudgetRates, TaskBudgetLimitError } from "./budget.js";
import { buildResponseMetering } from "./metering.js";

export interface CompatModelOptions {
  baseUrl: string;
  apiModel: string;
  authMode: "bearer" | "x-api-key" | "none";
  apiKey?: string;
  apiKeyEnv?: string;
  limits: ModelLimits;
  rates?: BudgetRates;
  extraHeaders?: HeadersInit;
  fetch?: typeof fetch;
  modelRef?: string;
  endpointRef?: string;
  provider?: string;
  role?: ModelRole;
  thinking?: ThinkingLevel;
}

type ReadEvents = (handle: (data: string) => Promise<boolean | void>) => Promise<void>;
interface CompatReply {
  content: AssistantMessage["content"];
  stopReason: "stop" | "length" | "toolUse";
  responseModel?: string;
  usage?: TokenUsage;
  apiUsd?: number;
  upstream?: string;
}

export function parseJsonObject(text: string, label: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new Error(`${label}的 JSON 无效`, { cause });
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label}必须是 JSON 对象`);
  }
  return value as Record<string, unknown>;
}

async function readSse(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  handle: Parameters<ReadEvents>[0],
): Promise<void> {
  const decoder = new TextDecoder();
  const lineBreak = /\r\n|[\r\n]/g;
  let buffer = "";
  let data: string[] = [];
  while (true) {
    signal.throwIfAborted();
    const next = await awaitAbortable(reader.read(), signal);
    signal.throwIfAborted();
    buffer += decoder.decode(next.value, { stream: !next.done });
    let start = 0;
    lineBreak.lastIndex = 0;
    for (const match of buffer.matchAll(lineBreak)) {
      // 末尾 CR 可能属于横跨两个网络分片的 CRLF。
      if (match[0] === "\r" && match.index === buffer.length - 1 && !next.done) break;
      const line = buffer.slice(start, match.index);
      start = match.index + match[0].length;
      if (!line && data.length) {
        const event = data.join("\n");
        data = [];
        if (event && await handle(event)) return;
        signal.throwIfAborted();
      } else if (line === "data" || line.startsWith("data:")) {
        data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
      }
    }
    buffer = buffer.slice(start);
    if (next.done) {
      if (buffer === "data" || buffer.startsWith("data:")) {
        data.push(buffer.slice(buffer.startsWith("data: ") ? 6 : 5));
      }
      if (data.length && data.some(Boolean)) await handle(data.join("\n"));
      return;
    }
  }
}

async function awaitAbortable<T>(pending: T | PromiseLike<T>, signal: AbortSignal): Promise<T> {
  if (pending === undefined) return pending;
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    return await Promise.race([pending, cancelled]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

async function cancelStream(stream: ReadableStream<Uint8Array> | ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      stream.cancel().catch(() => {}),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createCompatModel(config: CompatModelOptions, wire: {
  adapter: string;
  path: string;
  rootPrefix?: string;
  headers?: HeadersInit;
  payload(messages: Message[], outputTokens: number): object;
  consume(read: ReadEvents, onText: (text: string) => Promise<void>): Promise<CompatReply>;
}): ModelService {
  const url = new URL(config.baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("模型端点必须使用不含凭据的 HTTP(S) 地址");
  }
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = basePath.endsWith(wire.path) ? basePath : `${basePath || wire.rootPrefix || ""}${wire.path}`;
  const selection = {
    id: config.modelRef ?? config.apiModel,
    provider: config.provider ?? wire.adapter,
    endpointRef: config.endpointRef,
    role: config.role,
    thinking: config.thinking,
  };
  return {
    selection,
    limits: config.limits,
    async generate(messages, options) {
      const controller = new AbortController();
      const { scope } = options;
      const signal = AbortSignal.any([controller.signal, options.signal, ...(scope ? [scope.signal] : [])]);
      signal.throwIfAborted();
      const ledger = scope?.ledger;
      const policy = ledger?.policy;
      const modelKey = selection.id;
      const policyRates = lookupBudgetRates(policy, selection.endpointRef, modelKey);
      const rates = policyRates ?? config.rates;
      const rateSource = policyRates ? policy?.rateSource : `${selection.provider} 费率`;
      const outputTokens = Math.min(
        config.limits.maxOutputTokens,
        options.maxOutputTokens ?? Infinity,
        policy?.maxOutputTokens ?? Infinity,
      );
      if (!Number.isSafeInteger(outputTokens) || outputTokens < 1) throw new Error("模型输出上限必须是正整数");
      const body = JSON.stringify(wire.payload(messages, outputTokens));
      const headers = new Headers(wire.headers);
      for (const [name, value] of new Headers(config.extraHeaders)) headers.set(name, value);
      headers.set("content-type", "application/json");
      headers.set("accept", "text/event-stream");
      if (config.authMode !== "none") {
        const key = config.apiKey ?? (config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined);
        if (!key?.trim()) throw new Error(`模型端点缺少 API Key${config.apiKeyEnv ? `（${config.apiKeyEnv}）` : ""}`);
        if (config.authMode === "bearer") headers.set("authorization", `Bearer ${key}`);
        else headers.set("x-api-key", key);
      }
      let reservation: BudgetCallKey | undefined;
      if (scope && ledger) {
        // 字节数和协议开销作保守上界，图片 token 无法从压缩大小推定。
        const hasImage = messages.some(message => Array.isArray(message.content) && message.content.some(block => block.type === "image"));
        const inputTokens = Math.max(Buffer.byteLength(body) + 4096, hasImage ? config.limits.contextWindow : 0);
        const reservationRates = rates && {
          ...rates,
          input: Math.max(rates.input, rates.cacheRead, rates.cacheWrite ?? 0),
        };
        const usd = computeBudgetCost(reservationRates, { input: inputTokens, output: outputTokens, cacheRead: 0, cacheWrite: 0 });
        if (usd === undefined) throw new TaskBudgetLimitError(`模型 ${modelKey} 缺少可用于预留的费率`);
        const key: BudgetCallKey = {
          rootTaskId: scope.rootTaskId,
          sessionId: scope.sessionId,
          runId: scope.runId,
          callId: options.callId ?? randomUUID(),
          parentCallId: options.parentCallId,
          role: options.role ?? config.role ?? "lead",
          modelKey,
        };
        await ledger.reserve({ key, inputTokens, outputTokens, usd });
        reservation = key;
      }
      let response: Response | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let issued = false;
      try {
        signal.throwIfAborted();
        issued = true;
        const pendingResponse = Promise.resolve((config.fetch ?? globalThis.fetch)(url.href, { method: "POST", headers, body, signal, redirect: "error" }));
        void pendingResponse.then(late => {
          if (signal.aborted && late.body && !late.bodyUsed) void cancelStream(late.body);
        }, () => {});
        response = await awaitAbortable(pendingResponse, signal);
        if (!response.ok) throw new Error(`${wire.adapter} 请求失败（HTTP ${response.status}）`);
        const stream = response.body;
        if (!stream) throw new Error(`${wire.adapter} 响应缺少 SSE 流`);
        const streamReader = reader = stream.getReader();
        const reply = await wire.consume(
          handle => readSse(streamReader, signal, handle),
          text => {
            signal.throwIfAborted();
            return awaitAbortable(options.onText(text), signal);
          },
        );
        signal.throwIfAborted();
        const { apiUsd, upstream, ...message } = reply;
        const metering = buildResponseMetering({ usage: reply.usage, apiUsd, rates, rateSource, upstream });
        if (ledger && reservation && reply.usage && metering.totalCost !== undefined) {
          const catalogUsd = computeBudgetCost(rates, reply.usage);
          await ledger.settle({
            key: reservation,
            usage: reply.usage,
            usd: Math.max(metering.totalCost, catalogUsd ?? 0),
            ...(metering.cost === "api-reported" ? { apiUsd: metering.totalCost } : {}),
          });
        } else if (ledger && reservation) {
          await ledger.markUnsettled(reservation, "模型响应缺少有效 token 用量或费用");
        }
        return {
          ...message,
          role: "assistant",
          provider: selection.provider,
          model: config.apiModel,
          metering,
          timestamp: Date.now(),
        };
      } catch (error) {
        try {
          if (ledger && reservation) {
            if (issued) {
              await ledger.markUnsettled(reservation, error instanceof Error ? error.message : String(error));
            } else if ("releaseUnissued" in ledger && typeof ledger.releaseUnissued === "function") {
              await ledger.releaseUnissued(reservation);
            } else {
              await ledger.settle({ key: reservation, usd: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
            }
          }
        } catch (ledgerError) {
          throw new AggregateError([error, ledgerError], "模型请求失败且无法更新预算账本", { cause: error });
        } finally {
          controller.abort(error);
        }
        throw error;
      } finally {
        if (reader) {
          await cancelStream(reader);
          reader.releaseLock();
        } else if (response?.body) {
          await cancelStream(response.body);
        }
      }
    },
  };
}
