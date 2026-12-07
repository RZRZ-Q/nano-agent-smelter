import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { addAbortListener, once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP, type AddressInfo } from "node:net";
import {
  createScheduler, formatApprovalPrompt, WebhookChannelError,
  type ChannelAdapter, type ChannelMessage, type ChannelReply, type ScheduledJob, type SchedulerEvent,
  type SchedulerService, type WebhookChannel,
} from "@smelter/pack-personal";
import type { RunResult } from "@smelter/core";
import { renderGatewayConsoleHtml, type GatewayConsoleHtmlOptions } from "./console-ui.js";
import { SessionPool, SessionPoolError, validateSessionId, type SessionEvent, type SessionPoolOptions } from "./session-pool.js";

export type GatewayJob = Omit<ScheduledJob, "preFilter"> & {
  preFilter?: Exclude<ScheduledJob["preFilter"], { question: string }>;
};

export interface GatewayOptions extends SessionPoolOptions {
  host?: string;
  port?: number;
  allowNonLoopback?: boolean;
  authToken?: string;
  maxBodyBytes?: number;
  console?: Pick<GatewayConsoleHtmlOptions, "title">;
  channels?: readonly ChannelAdapter[];
  channelApprovers?: (message: ChannelMessage) => boolean;
  jobs?: readonly GatewayJob[];
}

export interface GatewayStartOptions {
  listen?: boolean;
}

export interface Gateway {
  readonly pool: SessionPool;
  handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void>;
  start(options?: { listen?: true }): Promise<AddressInfo>;
  start(options: { listen: false }): Promise<void>;
  start(options: GatewayStartOptions): Promise<AddressInfo | void>;
  close(): Promise<void>;
}

export interface GatewayJobStatus {
  id: string;
  name: string;
  sessionId: string;
  intervalMs?: number;
  cron?: string;
  enabled: boolean;
  state: "idle" | "filtering" | "running" | "skipped" | RunResult["status"];
  runs: number;
  lastAttemptAt?: number;
  reason?: string;
}

export type GatewayEvent = { type: "ready" }
  | (SessionEvent & { sessionId: string })
  | (GatewayJobStatus & { type: "scheduler"; jobId: string });

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const digest = (value: string) => createHash("sha256").update(value).digest();
const loopback = (host: string) => host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
const busy = ({ state }: GatewayJobStatus) => state === "filtering" || state === "running";

function json(res: ServerResponse, status: number, data: unknown, headers?: Record<string, string>) {
  if (res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(data));
}

async function readBody(req: IncomingMessage, limit: number, signal: AbortSignal) {
  if (Number(req.headers["content-length"]) > limit) throw new HttpError(413, "请求体超出大小限制");
  signal.throwIfAborted();
  const abort = addAbortListener(signal, () => req.destroy());
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += data.length;
      if (bytes > limit) throw new HttpError(413, "请求体超出大小限制");
      chunks.push(data);
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    abort[Symbol.dispose]();
  }
}

async function readJson(req: IncomingMessage, limit: number, signal: AbortSignal): Promise<Record<string, unknown>> {
  if (req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "请求必须使用 application/json");
  }
  const bytes = await readBody(req, limit, signal);
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new HttpError(400, "请求体必须是有效的 UTF-8 JSON");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new HttpError(400, "请求体必须是 JSON 对象");
  return data as Record<string, unknown>;
}

function requestPath(raw: string) {
  if (!raw.startsWith("/")) throw new HttpError(400, "请求路径必须以 / 开头");
  try {
    return raw.split("/").slice(1).map(decodeURIComponent);
  } catch {
    throw new HttpError(400, "请求路径编码无效");
  }
}

function isWebhook(channel: ChannelAdapter): channel is WebhookChannel {
  return "path" in channel && typeof channel.path === "string" &&
    "handleIncoming" in channel && typeof channel.handleIncoming === "function";
}

export function createGateway(options: GatewayOptions = {}): Gateway {
  const {
    host: configuredHost = "127.0.0.1", port = 3000, authToken, maxBodyBytes = 64 * 1024,
  } = options;
  const host = configuredHost === "localhost" ? "127.0.0.1" : configuredHost;
  const local = loopback(host);
  if (!host || !Number.isInteger(port) || port < 0 || port > 65_535 ||
      !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new Error("Gateway 的主机、端口或请求体上限无效");
  }
  if (!local && options.allowNonLoopback !== true) throw new Error("非回环监听必须显式启用 allowNonLoopback");
  if ((!local || authToken !== undefined) && !authToken?.trim()) {
    throw new Error("Gateway 需要非空的 authToken（--auth-token）");
  }
  const authorization = authToken === undefined ? undefined : digest(`Bearer ${authToken}`);
  const channels = new Map<string, ChannelAdapter>();
  const webhooks = new Map<string, WebhookChannel>();
  for (const channel of options.channels ?? []) {
    if (!channel.name.trim() || channel.name.includes("/") || channels.has(channel.name)) {
      throw new Error(`通道名称无效或重复：${channel.name}`);
    }
    channels.set(channel.name, channel);
    if (isWebhook(channel)) {
      if (webhooks.has(channel.path)) throw new Error(`Webhook 路径重复：${channel.path}`);
      webhooks.set(channel.path, channel);
    }
  }
  const jobs = new Map<string, { job: GatewayJob; status: GatewayJobStatus }>();
  for (const spec of options.jobs ?? []) {
    const job = Object.freeze({ ...spec });
    if (!job.id.trim() || job.id.includes("/") || jobs.has(job.id)) throw new Error(`定时任务 ID 无效或重复：${job.id}`);
    validateSessionId(job.sessionId);
    if (job.maxRuns !== undefined && (!Number.isSafeInteger(job.maxRuns) || job.maxRuns < 1) ||
        job.minCooldownMs !== undefined && (!Number.isSafeInteger(job.minCooldownMs) || job.minCooldownMs < 0)) {
      throw new Error(`任务 ${job.id} 的运行限制无效`);
    }
    const { id, name, sessionId, intervalMs, cron, enabled = true } = job;
    jobs.set(id, { job, status: { id, name, sessionId, intervalMs, cron, enabled, state: "idle", runs: 0 } });
  }

  const lifetime = new AbortController();
  const { signal } = lifetime;
  const clients = new Map<ServerResponse, () => void>();
  const startedChannels: ChannelAdapter[] = [];
  const pendingChannels = new Set<Promise<void>>();
  const manualSchedulers = new Map<string, SchedulerService>();
  let components: Promise<void> | undefined;
  let listening: Promise<AddressInfo> | undefined;
  let server: Server | undefined;
  let closing: Promise<void> | undefined;

  function disconnect(res: ServerResponse) {
    clients.get(res)?.();
    if (!res.destroyed) res.end();
  }

  function publish(event: GatewayEvent) {
    if (clients.size === 0) return;
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of clients.keys()) {
      if (client.destroyed || client.writableNeedDrain) disconnect(client);
      else client.write(frame);
    }
  }

  const pool = new SessionPool({
    ...options,
    async onEvent(sessionId, event) {
      publish({ ...event, sessionId });
      await options.onEvent?.(sessionId, event);
    },
  });

  function update(status: GatewayJobStatus, state: GatewayJobStatus["state"], reason?: string) {
    status.state = state;
    status.reason = reason;
    publish({ type: "scheduler", ...status, jobId: status.id });
  }

  function makeScheduler(scheduled: Array<{ job: GatewayJob; status: GatewayJobStatus }>, manualAt?: number) {
    const attempts = new Map<string, GatewayJobStatus>();
    return createScheduler({
      signal,
      ...(manualAt === undefined ? {} : { now: () => manualAt }),
      jobs: scheduled.map(({ job, status }) => ({
        ...job,
        ...(manualAt === undefined ? {} : { intervalMs: 1, cron: undefined }),
        // 手动和自动触发共用同一份运行上限、冷却时间和活跃状态。
        maxRuns: undefined, minCooldownMs: undefined,
        async preFilter(context) {
          if (busy(status) || status.runs >= (job.maxRuns ?? Infinity) ||
              context.now - (status.lastAttemptAt ?? -Infinity) < (job.minCooldownMs ?? 0)) return false;
          attempts.set(job.sessionId, status);
          status.lastAttemptAt = context.now;
          update(status, "filtering");
          return job.preFilter ? await job.preFilter({ ...context, job }) : true;
        },
      })),
      resolveSession(sessionId) {
        const status = attempts.get(sessionId)!;
        return {
          loop: {
            async run(input, observer, runOptions) {
              const result = await pool.runScheduled(sessionId, input, observer, runOptions, () => {
                status.runs++;
                update(status, "running");
              });
              attempts.delete(sessionId);
              update(status, result.status, result.reason);
              return result;
            },
          },
        };
      },
      recordEvent(event: SchedulerEvent) {
        const { status, job } = jobs.get(event.jobId)!;
        const attempt = attempts.get(job.sessionId);
        if (event.type === "job-deferred"
            || (event.type === "job-skipped" && (event.reason === "job-active" || event.reason === "session-active"))
            || (busy(status) && attempt !== status)) {
          publish({ type: "scheduler", ...status, jobId: job.id, reason: event.reason });
          return;
        }
        if (attempt === status) attempts.delete(job.sessionId);
        const reason = event.reason !== "pre-filter" ? event.reason
          : status.runs >= (job.maxRuns ?? Infinity) ? "max-runs" : attempt ? "pre-filter" : "cooldown";
        update(status, event.type === "job-failed" ? "failed" : "skipped", reason);
      },
    });
  }

  const scheduler = makeScheduler([...jobs.values()]);
  type DeliveryState = { reply: ChannelReply | null; delivered: boolean };
  const maxDeliveryCache = 10_000;
  const deliveries = new Map<string, DeliveryState>();
  const inflightDeliveries = new Set<string>();

  function rememberDelivery(key: string, state: DeliveryState) {
    deliveries.delete(key);
    while (deliveries.size >= maxDeliveryCache) {
      const oldest = deliveries.keys().next().value;
      if (oldest === undefined) break;
      deliveries.delete(oldest);
    }
    deliveries.set(key, state);
  }

  async function channelMessage(adapter: ChannelAdapter, message: ChannelMessage) {
    if (closing) throw new Error("Gateway 正在关闭");
    signal.throwIfAborted();
    const deliveryKey = JSON.stringify([adapter.name, message.conversationId, message.id]);
    if (inflightDeliveries.has(deliveryKey)) throw new WebhookChannelError(409, "通道消息正在处理");
    inflightDeliveries.add(deliveryKey);
    try {
      let state = deliveries.get(deliveryKey);
      if (!state) {
        const persisted = await pool.findChannelDelivery<ChannelReply>(message.conversationId, adapter.name, message.id);
        if (persisted) {
          state = persisted;
          rememberDelivery(deliveryKey, state);
        }
      }
      if (!state) {
        const canApprove = message.channel === adapter.name && options.channelApprovers?.(message) === true;
        const outcome = await pool.sendMessage(message.conversationId, message.text, undefined, {
          signal, decidedBy: message.senderId, commandAccess: canApprove ? "approval" : "none",
          inputId: digest(deliveryKey).toString("hex"),
          async onCommitted(session, result, replayed) {
            if (replayed) {
              // 取得会话写锁前，前一个实例可能已经记录了送达。
              const saved = await pool.findChannelDelivery<ChannelReply>(message.conversationId, adapter.name, message.id);
              if (saved) {
                state = saved;
                rememberDelivery(deliveryKey, saved);
                return;
              }
            }
            if (result.kind !== "supplement" && (result.run?.status === "cancelled" || result.run?.status === "failed")) {
              return;
            }
            let reply: ChannelReply | null = null;
            if (result.kind !== "supplement") {
              const checkpoint = result.run?.checkpoint;
              const text = [result.text.trim(), checkpoint ? formatApprovalPrompt(checkpoint) : ""].filter(Boolean).join("\n");
              if (text) reply = { conversationId: message.conversationId, replyToId: message.id, text, checkpoint };
            }
            const delivered = reply === null;
            if (session.writable) {
              await session.appendPluginEvent({
                owner: "gateway-channel",
                schemaVersion: "1",
                eventType: "channel-committed",
                payload: {
                  channel: adapter.name,
                  conversationId: message.conversationId,
                  messageId: message.id,
                  kind: result.kind,
                  delivered,
                  reply,
                },
              });
            }
            state = { reply, delivered };
            rememberDelivery(deliveryKey, state);
          },
        });
        if (!state && outcome.kind !== "supplement" &&
            (outcome.run?.status === "cancelled" || outcome.run?.status === "failed")) {
          signal.throwIfAborted();
          throw new SessionPoolError("busy", 409,
            `任务以 ${outcome.run.status} 结束${outcome.run.reason ? `（${outcome.run.reason}）` : ""}，未写入通道回执`);
        }
      }
      if (!state || state.delivered || !state.reply || signal.aborted) return;
      await adapter.send(state.reply, signal);
      state.delivered = true;
      await pool.recordChannelDelivered(message.conversationId, adapter.name, message.id, signal);
    } finally {
      inflightDeliveries.delete(deliveryKey);
    }
  }

  function startComponents() {
    return components ??= Promise.resolve().then(async () => {
      for (const adapter of channels.values()) {
        signal.throwIfAborted();
        startedChannels.push(adapter);
        await adapter.start(message => {
          const task = channelMessage(adapter, message).finally(() => pendingChannels.delete(task));
          pendingChannels.add(task);
          return task;
        }, signal);
      }
      signal.throwIfAborted();
      scheduler.start();
    });
  }

  async function handleHttp(req: IncomingMessage, res: ServerResponse) {
    try {
      if (closing || signal.aborted) throw new HttpError(503, "Gateway 正在关闭");
      const site = req.headers["sec-fetch-site"];
      if (site === "cross-site" || site === "same-site") throw new HttpError(403, "拒绝跨源请求");
      if (local && req.headers.host) {
        const name = URL.parse(`http://${req.headers.host}`)?.hostname;
        if (!name || (name !== "localhost" && !loopback(name.replace(/^\[|\]$/g, "")))) {
          throw new HttpError(403, "回环 Gateway 拒绝非回环 Host");
        }
      }

      const get = req.method === "GET";
      const post = req.method === "POST";
      const rawPath = (req.url ?? "/").split("?", 1)[0];
      const webhook = post ? webhooks.get(rawPath) : undefined;
      if (webhook) {
        const body = await readBody(req, maxBodyBytes, signal);
        await startComponents();
        await webhook.handleIncoming(req.headers, body);
        res.writeHead(204).end();
        return;
      }
      const path = requestPath(rawPath);
      const [root, resource, id, action, target] = path;
      if (get && path.length === 1 && root === "") {
        const nonce = randomBytes(18).toString("base64");
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
          "x-content-type-options": "nosniff",
        });
        res.end(renderGatewayConsoleHtml({ ...options.console, nonce }));
        return;
      }
      if (root === "api") {
        if (authorization && (typeof req.headers.authorization !== "string" ||
            !timingSafeEqual(authorization, digest(req.headers.authorization)))) {
          return json(res, 401, { error: "需要有效的 Bearer Token" }, { "www-authenticate": "Bearer" });
        }
        if (get && path.length === 2 && resource === "events") {
          const detach = () => {
            clients.delete(res);
            res.off("close", detach);
          };
          clients.set(res, detach);
          res.once("close", detach);
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            "x-accel-buffering": "no",
          });
          res.write('data: {"type":"ready"}\n\n');
          return;
        }
        if (get && path.length === 2 && resource === "health") return json(res, 200, { status: "ok" });
        if (resource === "sessions") {
          if (get && path.length === 2) return json(res, 200, await pool.listDiagnostics());
          if (get && path.length === 3) return json(res, 200, await pool.getSession(id));
          const message = post && path.length === 4 && action === "messages";
          const approval = post && path.length === 5 && action === "checkpoints";
          if (message || approval) {
            const connection = new AbortController();
            const onClose = () => {
              if (!res.writableFinished) connection.abort(new Error("HTTP 客户端已断开"));
            };
            res.once("close", onClose);
            if (res.destroyed) onClose();
            const requestSignal = AbortSignal.any([signal, connection.signal]);
            try {
              const body = await readJson(req, maxBodyBytes, requestSignal);
              if (message) {
                const { text } = body;
                if (typeof text !== "string" || !text.trim()) throw new HttpError(400, "消息需要非空 text");
                return json(res, 200, await pool.sendMessage(id, text, undefined, { signal: requestSignal }));
              }
              const { action: decision, reason } = body;
              if (decision !== "approved" && decision !== "rejected" || (reason !== undefined && typeof reason !== "string")) {
                throw new HttpError(400, "审批 action 必须为 approved 或 rejected，reason 必须为字符串");
              }
              const result = await pool.decideCheckpoint(id, target, decision, reason, undefined, { signal: requestSignal });
              if (result.status === "not-found") throw new HttpError(404, result.text);
              if (result.status === "already-decided" || result.status === "in-progress") throw new HttpError(409, result.text);
              return json(res, 200, result);
            } finally {
              res.off("close", onClose);
            }
          }
        }
        if (resource === "jobs") {
          if (get && path.length === 2) return json(res, 200, { jobs: [...jobs.values()].map(({ status }) => status) });
          if (post && path.length === 4 && action === "tick") {
            const entry = jobs.get(id);
            if (!entry) throw new HttpError(404, "定时任务不存在");
            if (!entry.status.enabled || busy(entry.status) || manualSchedulers.has(id)) {
              throw new HttpError(409, "定时任务已禁用或正在运行");
            }
            const at = Date.now() - 1;
            const manual = makeScheduler([entry], at);
            manualSchedulers.set(id, manual);
            try {
              await manual.tick(at + 1);
            } finally {
              try { await manual.stop(); } finally { manualSchedulers.delete(id); }
            }
            return json(res, 200, entry.status);
          }
        }
      }
      throw new HttpError(404, "接口不存在");
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        disconnect(res);
        return;
      }
      const status = error instanceof SessionPoolError ? error.statusCode
        : error instanceof HttpError || error instanceof WebhookChannelError ? error.status : signal.aborted ? 503 : 500;
      const message = error instanceof Error && status < 500 ? error.message
        : status === 503 ? "Gateway 正在关闭或通道不可用" : "Gateway 无法完成请求";
      json(res, status, { error: message, ...(error instanceof SessionPoolError ? { code: error.code } : {}) },
        status === 413 || status === 415 ? { connection: "close" } : undefined);
    }
  }

  function bind() {
    server = createServer((req, res) => { void handleHttp(req, res); });
    return once(server.listen({ host, port }), "listening").then(() => server!.address() as AddressInfo);
  }

  async function start(options?: { listen?: true }): Promise<AddressInfo>;
  async function start(options: { listen: false }): Promise<void>;
  async function start(options: GatewayStartOptions): Promise<AddressInfo | void>;
  async function start({ listen = true }: GatewayStartOptions = {}): Promise<AddressInfo | void> {
    if (closing) throw new Error("Gateway 正在关闭");
    signal.throwIfAborted();
    try {
      const address = listen ? await (listening ??= bind()) : undefined;
      await startComponents();
      signal.throwIfAborted();
      return address;
    } catch (error) {
      try { await close(); } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Gateway 启动和清理失败");
      }
      throw error;
    }
  }

  function close() {
    return closing ??= Promise.resolve().then(async () => {
      lifetime.abort(new Error("Gateway 已关闭"));
      const stopServer = listening?.then(
        () => new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve())),
        () => {},
      );
      for (const client of clients.keys()) disconnect(client);
      const results = await Promise.allSettled([
        stopServer,
        pool.close(),
        scheduler.stop(),
        ...[...manualSchedulers.values()].map(manual => manual.stop()),
        (async () => {
          // 启动可能已部分完成，取消后仍需回收已调用 start 的通道。
          await components?.catch(() => {});
          const stops = await Promise.allSettled(startedChannels.map(async adapter => adapter.stop()));
          await Promise.allSettled(pendingChannels);
          const errors = stops.flatMap(result => result.status === "rejected" ? [result.reason] : []);
          if (errors.length) throw new AggregateError(errors, "关闭通道失败");
        })(),
      ]);
      const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, "关闭 Gateway 失败");
    });
  }

  return { pool, handleHttp, start, close };
}
