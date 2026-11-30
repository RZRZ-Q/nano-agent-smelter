import { createHmac, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { addAbortSignal } from "node:stream";
import type { ApprovalCheckpoint } from "@smelter/core";
import { token, type Awaitable, type Dispose, type Plugin } from "@smelter/kernel";

export interface ChannelMessage {
  id: string;
  channel: string;
  conversationId: string;
  senderId: string;
  text: string;
  timestamp: number;
  attachments?: readonly unknown[];
  metadata?: Record<string, unknown>;
}

export interface ChannelReply {
  conversationId: string;
  text: string;
  replyToId?: string;
  checkpoint?: ApprovalCheckpoint;
  metadata?: Record<string, unknown>;
}

export type ChannelIncomingHandler = (message: ChannelMessage) => Awaitable<void>;
export type ChannelMessageHandler = (message: ChannelMessage, signal: AbortSignal) => Awaitable<void>;
export type ChannelInput = Omit<ChannelMessage, "channel"> & { channel?: string };

export interface ChannelAdapter {
  readonly name: string;
  /** signal 覆盖适配器的运行期，onMessage 完成后本次消息才处理完毕。 */
  start(onMessage: ChannelIncomingHandler, signal: AbortSignal): Awaitable<void>;
  send(reply: ChannelReply, signal: AbortSignal): Awaitable<void>;
  stop(): Awaitable<void>;
}

export interface ChannelRegistry {
  get(name: string): ChannelAdapter | undefined;
  subscribe(handler: ChannelMessageHandler): Dispose;
}

export const ChannelsToken = token<ChannelRegistry>("Channels");

export interface WebhookChannelOptions {
  name: string;
  path: string;
  /** 每个路由使用独立密钥。重放记录只在通道实例的进程内保留。 */
  secret: string;
  listen?: { port: number; host?: string };
  outboundUrl?: string;
  maxBodyBytes?: number;
  toleranceMs?: number;
  fetch?: typeof fetch;
}

export interface WebhookChannel extends ChannelAdapter {
  readonly path: string;
  address(): ReturnType<Server["address"]>;
  /** 只接收由宿主或 handleRequest 按配置路径分流后的原始正文。 */
  handleIncoming(headers: Headers | IncomingHttpHeaders, rawBody: string | Uint8Array): Promise<void>;
  handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void>;
}

export class WebhookChannelError extends Error {
  override name = "WebhookChannelError";

  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function header(headers: Headers | IncomingHttpHeaders, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const matches = Object.entries(headers).filter(([key]) => key.toLowerCase() === name);
  const value = matches[0]?.[1];
  return matches.length === 1 && typeof value === "string" ? value : undefined;
}

function decodeMessage(channel: string, timestamp: number, body: string | Uint8Array): ChannelMessage {
  let message: unknown;
  try {
    const text = typeof body === "string" ? body : new TextDecoder("utf-8", { fatal: true }).decode(body);
    message = JSON.parse(text);
  } catch {
    throw new WebhookChannelError(400, "Webhook 正文必须是 UTF-8 JSON");
  }
  if (!object(message) || !nonblank(message.id) || !nonblank(message.conversationId) ||
      !nonblank(message.senderId) || typeof message.text !== "string" ||
      (message.attachments !== undefined && !Array.isArray(message.attachments)) ||
      (message.metadata !== undefined && !object(message.metadata))) {
    throw new WebhookChannelError(400, "Webhook 消息字段无效");
  }
  const messageTime = message.timestamp === undefined ? timestamp : message.timestamp;
  if (typeof messageTime !== "number" || !Number.isSafeInteger(messageTime) || messageTime < 0) {
    throw new WebhookChannelError(400, "Webhook 消息时间戳无效");
  }
  return {
    id: message.id, channel, conversationId: message.conversationId, senderId: message.senderId,
    text: message.text, timestamp: messageTime,
    ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
    ...(message.metadata === undefined ? {} : { metadata: message.metadata }),
  };
}

export function createWebhookChannel(options: WebhookChannelOptions): WebhookChannel {
  const { name, path, secret, listen, maxBodyBytes = 64 * 1024, toleranceMs = 5 * 60_000 } = options;
  if (!nonblank(name) || !nonblank(secret) || !/^\/(?!\/)[^\s?#\\]*$/.test(path) ||
      !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1 ||
      !Number.isSafeInteger(toleranceMs) || toleranceMs < 1) {
    throw new Error("Webhook 通道名称、密钥、路径或限制无效");
  }
  let outbound: URL | undefined;
  if (options.outboundUrl !== undefined) {
    try {
      outbound = new URL(options.outboundUrl);
      if (!["https:", "http:"].includes(outbound.protocol) || outbound.username || outbound.password) throw new Error();
    } catch {
      throw new Error("Webhook 回复地址必须是无内嵌凭据的 HTTP(S) 地址");
    }
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const replayLimit = 10_000;
  const replays = new Map<string, number>();
  let pruneAfter = 0;
  interface Running {
    receive: ChannelIncomingHandler;
    signal: AbortSignal;
    stop: AbortController;
    server?: Server;
    listening?: Promise<unknown>;
  }
  let active: Running | undefined;
  let closing: Promise<void> | undefined;

  function current() {
    if (!active || active.signal.aborted) throw new WebhookChannelError(503, "Webhook 通道尚未启动或已关闭");
    return active;
  }

  const adapter: WebhookChannel = {
    name,
    path,
    address: () => active?.server?.address() ?? null,
    async start(onMessage, signal) {
      signal.throwIfAborted();
      if (active || closing) throw new Error("Webhook 通道已启动或正在关闭");
      const stop = new AbortController();
      const state: Running = active = { receive: onMessage, signal: AbortSignal.any([signal, stop.signal]), stop };
      if (!listen) return;
      const server = createServer((request, response) => { void adapter.handleRequest(request, response); });
      state.server = server;
      try {
        state.listening = once(server.listen({ host: listen.host ?? "127.0.0.1", port: listen.port }), "listening");
        await state.listening;
        state.signal.throwIfAborted();
      } catch (error) {
        if (active === state) await adapter.stop();
        throw error;
      }
    },
    async handleIncoming(headers, rawBody) {
      const { receive } = current();
      const size = typeof rawBody === "string" ? Buffer.byteLength(rawBody) : rawBody.byteLength;
      if (size > maxBodyBytes) throw new WebhookChannelError(413, "Webhook 正文超出大小限制");
      const time = header(headers, "x-smelter-timestamp") ?? "";
      const signature = header(headers, "x-smelter-signature") ?? "";
      const timestamp = Number(time);
      const now = Date.now();
      if (!/^\d{1,16}$/.test(time) || !Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > toleranceMs ||
          !/^[0-9a-f]{64}$/i.test(signature)) {
        throw new WebhookChannelError(401, "Webhook 签名或时间戳无效");
      }
      // 发送方签名的字节为 Unix 毫秒时间戳、一个点和未经解析的正文。
      const mac = createHmac("sha256", secret).update(`${time}.`).update(rawBody).digest();
      if (!timingSafeEqual(mac, Buffer.from(signature, "hex"))) {
        throw new WebhookChannelError(401, "Webhook 签名或时间戳无效");
      }
      if (now >= pruneAfter || replays.size >= replayLimit) {
        for (const [key, expires] of replays) {
          if (expires < now) replays.delete(key);
        }
        pruneAfter = now + Math.min(toleranceMs, 1_000);
      }
      const key = mac.toString("hex");
      if ((replays.get(key) ?? -1) >= now) throw new WebhookChannelError(409, "Webhook 请求正在处理或已处理");
      if (replays.size >= replayLimit) throw new WebhookChannelError(429, "Webhook 重放窗口已满");
      const message = decodeMessage(name, timestamp, rawBody);
      // 处理中保留占位，等待回调成功后才按签名窗口过期。
      replays.set(key, Infinity);
      try {
        await receive(message);
      } catch (error) {
        replays.delete(key);
        throw error;
      }
      replays.set(key, timestamp + toleranceMs);
    },
    async handleRequest(request, response) {
      if (request.url !== path) {
        response.writeHead(404, { connection: "close" }).end();
        return;
      }
      if (request.method !== "POST") {
        response.writeHead(405, { allow: "POST", connection: "close" }).end();
        return;
      }
      try {
        addAbortSignal(current().signal, request);
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > maxBodyBytes) throw new WebhookChannelError(413, "Webhook 正文超出大小限制");
          chunks.push(chunk);
        }
        await adapter.handleIncoming(request.headers, Buffer.concat(chunks, size));
        response.writeHead(204).end();
      } catch (error) {
        if (!response.destroyed) {
          response.writeHead(error instanceof WebhookChannelError ? error.status : 500, { connection: "close" }).end();
        }
      }
    },
    async send(reply, signal) {
      const cancellation = AbortSignal.any([current().signal, signal]);
      cancellation.throwIfAborted();
      if (!outbound) throw new Error("Webhook 通道未配置回复地址");
      const response = await fetchImpl(outbound.href, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(reply),
        signal: cancellation,
        redirect: "error",
      });
      await response.body?.cancel();
      cancellation.throwIfAborted();
      if (!response.ok) throw new Error(`Webhook 回复失败，HTTP ${response.status}`);
    },
    async stop() {
      if (!active) return await closing;
      const state = active;
      active = undefined;
      state.stop.abort();
      const { server, listening } = state;
      if (!server || !listening) return;
      closing = listening.then(
        () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
        () => {},
      );
      try {
        await closing;
      } finally {
        closing = undefined;
      }
    },
  };
  return adapter;
}

export interface MemoryChannel extends ChannelAdapter {
  readonly replies: readonly ChannelReply[];
  receive(message: ChannelInput): Promise<void>;
}

export function createMemoryChannel(name: string): MemoryChannel {
  const replies: ChannelReply[] = [];
  let active: { receive: ChannelIncomingHandler; signal: AbortSignal } | undefined;
  return {
    name,
    replies,
    start(receive, signal) {
      signal.throwIfAborted();
      if (active) throw new Error("内存通道已启动");
      active = { receive, signal };
    },
    async receive(message) {
      if (!active) throw new Error("内存通道尚未启动或已关闭");
      active.signal.throwIfAborted();
      await active.receive({ ...message, channel: name });
    },
    send(reply, signal) {
      if (!active) throw new Error("内存通道尚未启动或已关闭");
      active.signal.throwIfAborted();
      signal.throwIfAborted();
      replies.push(structuredClone(reply));
    },
    stop() {
      active = undefined;
    },
  };
}

export function channelsPlugin(adapters: readonly ChannelAdapter[]): Plugin {
  return {
    name: "channels",
    requires: [],
    async setup(ctx) {
      const byName = new Map<string, ChannelAdapter>();
      for (const adapter of adapters) {
        if (!nonblank(adapter.name) || byName.has(adapter.name)) throw new Error(`通道名称无效或重复：${adapter.name}`);
        byName.set(adapter.name, adapter);
      }
      const handlers = new Set<ChannelMessageHandler>();
      const lifecycle = new AbortController();
      const signal = AbortSignal.any([ctx.signal, lifecycle.signal]);
      const pending = new Set<Promise<void>>();
      const onMessage = (message: ChannelMessage) => {
        signal.throwIfAborted();
        const task = Promise.resolve().then(async () => {
          for (const handler of [...handlers]) {
            signal.throwIfAborted();
            await handler(message, signal);
          }
        });
        pending.add(task);
        void task.then(() => pending.delete(task), () => pending.delete(task));
        return task;
      };
      ctx.provide(ChannelsToken, {
        get: name => byName.get(name),
        subscribe(handler) {
          handlers.add(handler);
          return () => { handlers.delete(handler); };
        },
      });
      ctx.defer(async () => { await Promise.allSettled(pending); });
      try {
        for (const adapter of byName.values()) {
          signal.throwIfAborted();
          ctx.defer(() => adapter.stop());
          await adapter.start(onMessage, signal);
        }
      } finally {
        ctx.defer(() => lifecycle.abort());
      }
    },
  };
}
