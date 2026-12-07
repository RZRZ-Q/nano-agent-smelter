import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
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
  maxRetries?: number;
  retryBaseDelayMs?: number;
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
  cacheReported: boolean;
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

async function cancelStream(
  stream: ReadableStream<Uint8Array> | ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await awaitAbortable(Promise.race([
      stream.cancel(),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_000); }),
    ]), signal);
  } catch {
    // 清理失败或取消不覆盖原有请求结果。
  } finally {
    clearTimeout(timer);
  }
}

async function errorDetail(response: Response, signal: AbortSignal): Promise<{ detail: string; code?: string }> {
  if (!response.body) return { detail: "" };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remaining = 4_096;
  let detail = "";
  try {
    while (remaining > 0) {
      signal.throwIfAborted();
      const { value, done } = await awaitAbortable(reader.read(), signal);
      if (done) break;
      const chunk = value.subarray(0, remaining);
      detail += decoder.decode(chunk, { stream: true });
      remaining -= chunk.byteLength;
    }
    detail += decoder.decode();
  } finally {
    await cancelStream(reader, signal);
    reader.releaseLock();
  }
  let code: unknown;
  try {
    const body = JSON.parse(detail);
    code = body?.error?.code ?? body?.code;
    if (typeof body?.error?.message === "string") detail = body.error.message;
    else if (typeof body?.message === "string") detail = body.message;
  } catch {
    // 非 JSON 或截断的正文直接使用文本摘要。
  }
  return {
    detail: detail.replace(/\p{Cc}/gu, " ").trim().slice(0, 500),
    code: typeof code === "string" ? code : undefined,
  };
}

const retryableStatuses = new Set([429, 503, 529]);
const beforeInferenceStatuses = new Set([400, 401, 403, 404, 413, 422, ...retryableStatuses]);
const maxRetryDelayMs = 5_000;

function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  if (!/^[a-z]{3}/i.test(value)) return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : undefined;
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
  const { maxRetries = 2, retryBaseDelayMs = 250 } = config;
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || !Number.isFinite(retryBaseDelayMs) || retryBaseDelayMs < 0) {
    throw new Error("模型重试次数必须是非负整数，退避基准须为非负毫秒数");
  }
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
        let images = 0;
        const withoutImageData = messages.map(message => {
          if (message.role === "system" || typeof message.content === "string" ||
              !message.content.some(block => block.type === "image")) return message;
          return { ...message, content: message.content.map(block => {
            if (block.type !== "image") return block;
            images++;
            return { ...block, data: "" };
          }) };
        });
        const textBytes = Buffer.byteLength(images ? JSON.stringify(wire.payload(withoutImageData, outputTokens)) : body);
        const inputTokens = Math.min(config.limits.contextWindow, Math.ceil(textBytes / 2) + images * 5_000) + 2_048;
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
      let inferencePossible = false;
      try {
        for (let attempt = 0; ; attempt++) {
          signal.throwIfAborted();
          issued = true;
          inferencePossible = true;
          try {
            const pending = Promise.resolve((config.fetch ?? globalThis.fetch)(url.href, { method: "POST", headers, body, signal, redirect: "error" }));
            void pending.then(late => {
              if (signal.aborted && late.body && !late.bodyUsed) void cancelStream(late.body, signal);
            }, () => {});
            response = await awaitAbortable(pending, signal);
          } catch (error) {
            signal.throwIfAborted();
            throw error;
          }
          inferencePossible = !beforeInferenceStatuses.has(response.status);
          signal.throwIfAborted();
          if (response.ok) break;
          const failed = response;
          response = undefined;
          const serverDelay = retryAfterMs(failed.headers.get("retry-after"));
          if (attempt >= maxRetries || !retryableStatuses.has(failed.status) ||
              (serverDelay !== undefined && serverDelay > maxRetryDelayMs)) {
            let detail = "";
            let code: string | undefined;
            try {
              ({ detail, code } = await errorDetail(failed, signal));
            } catch {
              // 读取错误正文失败时仍报告已收到的 HTTP 状态。
            }
            signal.throwIfAborted();
            throw new Error(`${wire.adapter} 请求失败（HTTP ${failed.status}）${detail ? `：${detail}` : ""}`,
              code === undefined ? undefined : { cause: code });
          }
          if (failed.body) await cancelStream(failed.body, signal);
          try {
            await delay(serverDelay ?? Math.min(maxRetryDelayMs, retryBaseDelayMs * 2 ** attempt), undefined, { signal });
          } catch (error) {
            signal.throwIfAborted();
            throw error;
          }
        }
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
        const { apiUsd, upstream, cacheReported, ...message } = reply;
        const metering = buildResponseMetering({ usage: reply.usage, apiUsd, rates, rateSource, upstream });
        metering.cache = reply.usage && cacheReported ? "reported" : "unknown";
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
            if (inferencePossible) {
              await ledger.markUnsettled(reservation, error instanceof Error ? error.message : String(error));
            } else if (!issued && "releaseUnissued" in ledger && typeof ledger.releaseUnissued === "function") {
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
          await cancelStream(reader, signal);
          reader.releaseLock();
        } else if (response?.body) {
          await cancelStream(response.body, signal);
        }
      }
    },
  };
}
