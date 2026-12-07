import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { mkdir, open, unlink } from "node:fs/promises";
import { isAbsolute, join, normalize, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { managedSessionDirectory, ToolsToken, validateToolArguments,
  type ContentBlock, type ToolExecutionContext, type ToolResultOutput } from "@smelter/core";
import { token, type Plugin } from "@smelter/kernel";

interface ServerOptions {
  name: string;
  allowTools?: readonly string[];
  denyTools?: readonly string[];
  timeoutMs?: number;
  /** 仅限宿主明确信任该 MCP 服务端时开启；默认忽略服务端 annotations.readOnlyHint。 */
  trustReadOnlyAnnotations?: boolean;
  /** 由宿主显式声明视为只读的工具原名白名单，不依赖服务端自报注解。 */
  readOnlyTools?: readonly string[];
}

export type McpServerConfig = ServerOptions & ({
  transport: "stdio";
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: Record<string, string>;
} | {
  transport: "http";
  url: string;
  headers?: HeadersInit;
  fetch?: typeof fetch;
});

export interface McpClientOptions {
  servers: readonly McpServerConfig[];
  discovery?: "eager" | "deferred";
  artifactsDir?: string;
  /** 通过执行环境写入已有的工作区相对目录。 */
  workspaceArtifactsDir?: string;
}

export interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  /** 经宿主配置认可的只读状态（默认 false，不盲信第三方服务端注解）。 */
  readOnly: boolean;
  /** 服务端自报的只读注解提示，仅供展示参考，不授予本地免审资格。 */
  readOnlyHint?: boolean;
}

export interface McpConnection {
  listTools(signal?: AbortSignal): Promise<McpTool[]>;
  callTool(name: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export const McpServerNamesToken = token<{ readonly servers: readonly string[] }>("McpServerNames");

const protocol = "2025-11-25";
const protocols = new Set([protocol, "2025-06-18", "2025-03-26", "2024-11-05"]);
const messageLimit = 64 * 1024 * 1024;
const previewLimit = 32 * 1024;
const stderrLimit = 4096;
const termGraceMs = 250;
const discoveryPageSize = 25;
const stdioEnvKeys = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TEMP", "TMP", "TERM", "TZ",
  "SYSTEMROOT", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
];

type JsonObject = Record<string, unknown>;
type Message = { jsonrpc: "2.0"; id?: number; method: string; params?: JsonObject };
interface Transport {
  readonly closed?: boolean;
  send(message: Message, signal: AbortSignal): Promise<unknown>;
  setProtocolVersion?(version: string): void;
  close(): Promise<void>;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function envelope(value: unknown): JsonObject {
  if (!isObject(value) || value.jsonrpc !== "2.0") throw new Error("MCP 返回了无效的 JSON-RPC 消息");
  return value;
}

function responseEnvelope(reply: JsonObject): JsonObject {
  const hasResult = Object.hasOwn(reply, "result");
  const hasError = Object.hasOwn(reply, "error");
  if (hasResult === hasError || (hasError &&
      (!isObject(reply.error) || !Number.isInteger(reply.error.code) || typeof reply.error.message !== "string"))) {
    throw new Error("MCP JSON-RPC 响应必须包含有效的 result 或 error");
  }
  return reply;
}

function rpcResult(reply: JsonObject): unknown {
  if (reply.error !== undefined) {
    const error = reply.error as { code: number; message: string };
    throw new Error(`MCP JSON-RPC ${error.code}：${error.message.slice(0, 1024)}`);
  }
  return reply.result;
}

async function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const aborted = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    const result = await Promise.race([pending, aborted]);
    signal.throwIfAborted();
    return result;
  } finally {
    listener?.[Symbol.dispose]();
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    // macOS 回收组长前，向包含僵尸组长的组发信号可能返回 EPERM。
    if (process.platform === "darwin" && (error as NodeJS.ErrnoException).code === "EPERM") {
      try {
        process.kill(pid, signal);
        return true;
      } catch (leaderError) {
        if ((leaderError as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw leaderError;
      }
    }
    throw error;
  }
}

function stdioTransport(config: Extract<McpServerConfig, { transport: "stdio" }>): Transport {
  if (process.platform === "win32") throw new Error("MCP stdio 进程组需要 POSIX 系统");
  // Node 默认会把 NODE_V8_COVERAGE 注入显式环境。
  const env: NodeJS.ProcessEnv = { NODE_V8_COVERAGE: undefined };
  for (const key of stdioEnvKeys) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  const child = spawn(config.command, config.args ?? [], { cwd: config.cwd, env: { ...env, ...config.env },
    detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const requests = new Map<number, { resolve(value: JsonObject): void; reject(reason: unknown): void }>();
  let stopping: Promise<void> | undefined;
  let stopped = false;
  let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  let reaped: () => void;
  const exited = new Promise<void>(resolve => { reaped = resolve; });
  function stop(reason: unknown): Promise<void> {
    return stopping ??= Promise.resolve().then(async () => {
      try {
        child.stdin.end();
        const pid = child.pid;
        if (pid !== undefined && signalGroup(pid, "SIGTERM")) {
          await exitedOrGrace();
          signalGroup(pid, "SIGKILL");
        }
        await exited;
      } finally {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        stopped = true;
        for (const pending of requests.values()) pending.reject(reason);
        requests.clear();
      }
    });
  }

  async function exitedOrGrace(): Promise<void> {
    const grace = new AbortController();
    const deadline = delay(termGraceMs, undefined, { signal: grace.signal });
    try {
      await Promise.race([exited, deadline]);
      // 组长可能先退出，仍给组内子进程完整的退出窗口。
      if (signalGroup(child.pid!, 0)) await deadline;
    } finally {
      grace.abort();
    }
  }

  function fail(reason: unknown): void {
    void stop(reason).catch(() => { /* 关闭时向调用者报告回收错误。 */ });
  }

  child.once("exit", (code, signal) => {
    reaped();
    const diagnostics = stderr.toString("utf8").trim();
    fail(new Error(`MCP ${config.name} 进程退出（${signal ?? code}）${diagnostics ? `：${diagnostics}` : ""}`));
  });
  child.on("error", error => {
    if (child.pid === undefined) reaped();
    fail(new Error(`MCP ${config.name} 无法运行：${error.message}`, { cause: error }));
  });
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.stderr.on("error", fail);
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = Buffer.concat([stderr, chunk.subarray(-stderrLimit)]).subarray(-stderrLimit);
  });

  const decoder = new TextDecoder("utf-8", { fatal: true });
  let parts: Buffer[] = [];
  let bytes = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    if (stopping) return;
    try {
      for (let start = 0; start < chunk.length;) {
        const boundary = chunk.indexOf(0x0a, start);
        const end = boundary === -1 ? chunk.length : boundary;
        bytes += end - start;
        if (bytes > messageLimit) throw new Error("MCP stdio 消息超出 64 MiB");
        if (end > start) parts.push(chunk.subarray(start, end));
        if (boundary === -1) break;
        const line = decoder.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes));
        parts = [];
        bytes = 0;
        start = boundary + 1;
        if (!line.trim()) continue;
        const reply = envelope(JSON.parse(line));
        if (typeof reply.method === "string" || typeof reply.id !== "number") continue;
        const pending = requests.get(reply.id);
        if (!pending) continue;
        responseEnvelope(reply);
        requests.delete(reply.id);
        pending.resolve(reply);
      }
    } catch (error) {
      fail(new Error(`MCP ${config.name} stdout 协议错误`, { cause: error }));
    }
  });

  return {
    get closed() { return stopped; },
    async send(message, signal) {
      signal.throwIfAborted();
      if (stopping) {
        await stopping;
        throw new Error(`MCP ${config.name} 进程已关闭`);
      }
      const id = message.id;
      const line = `${JSON.stringify(message)}\n`;
      const pending = new Promise<JsonObject | undefined>((resolve, reject) => {
        if (id !== undefined) requests.set(id, { resolve, reject });
        child.stdin.write(line, error => {
          if (error) { fail(error); reject(error); }
          else if (id === undefined) resolve(undefined);
        });
      });
      const reply = await abortable(pending, signal).catch(async error => {
        await stop(error);
        throw error;
      });
      return reply === undefined ? undefined : rpcResult(reply);
    },
    close: () => stop(new Error(`MCP ${config.name} 连接已关闭`)),
  };
}

async function readHttpReply(response: Response, id: number, signal: AbortSignal): Promise<JsonObject> {
  const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (!response.body || (type !== "text/event-stream" && type !== "application/json")) {
    void response.body?.cancel().catch(() => {});
    throw new Error("MCP HTTP 响应必须包含 JSON 或 SSE 消息");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const lineBreak = /\r\n|[\r\n]/g;
  let buffer = "";
  let fields: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await abortable(reader.read(), signal);
      bytes += part.value?.byteLength ?? 0;
      if (bytes > messageLimit) throw new Error("MCP HTTP 响应超出 64 MiB");
      buffer += decoder.decode(part.value, { stream: !part.done });
      if (type === "text/event-stream") {
        let consumed = 0;
        for (const match of buffer.matchAll(lineBreak)) {
          if (match[0] === "\r" && match.index === buffer.length - 1 && !part.done) break;
          const line = buffer.slice(consumed, match.index);
          consumed = match.index + match[0].length;
          if (line.startsWith("data:")) fields.push(line.slice(line[5] === " " ? 6 : 5));
          if (line === "" && fields.length) {
            const data = fields.join("\n");
            fields = [];
            if (!data) continue;
            const message = envelope(JSON.parse(data));
            if (message.id === id && typeof message.method !== "string") return responseEnvelope(message);
          }
        }
        buffer = buffer.slice(consumed);
      } else if (part.done) {
        const message = envelope(JSON.parse(buffer));
        if (message.id === id && typeof message.method !== "string") return responseEnvelope(message);
      }
      if (part.done) throw new Error(`MCP HTTP 响应缺少请求 ${id} 的结果`);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

class McpSessionExpiredError extends Error {
  override name = "McpSessionExpiredError";
}

function httpTransport(config: Extract<McpServerConfig, { transport: "http" }>, timeoutMs: number): Transport {
  const url = new URL(config.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error("MCP 端点必须使用不含用户凭据或片段的 HTTP(S) 地址");
  }
  const request = config.fetch ?? fetch;
  const customHeaders = new Headers(config.headers);
  let sessionId: string | undefined;
  let version: string | undefined;
  let closing: Promise<void> | undefined;
  function headers() {
    const result = new Headers(customHeaders);
    result.set("accept", "application/json, text/event-stream");
    result.delete("mcp-session-id");
    result.delete("mcp-protocol-version");
    if (sessionId !== undefined) result.set("mcp-session-id", sessionId);
    if (version !== undefined) result.set("mcp-protocol-version", version);
    return result;
  }
  function fetchResponse(options: RequestInit, signal: AbortSignal): Promise<Response> {
    signal.throwIfAborted();
    const pending = request(url, { ...options, redirect: "error", signal });
    return abortable(pending, signal).catch(error => {
      if (signal.aborted) void pending.then(response => response.body?.cancel()).catch(() => {});
      throw error;
    });
  }
  return {
    get closed() { return closing !== undefined; },
    async send(message, signal) {
      const outgoing = headers();
      outgoing.set("content-type", "application/json");
      const response = await fetchResponse({ method: "POST", headers: outgoing, body: JSON.stringify(message) }, signal);
      if (!response.ok || message.id === undefined) {
        void response.body?.cancel().catch(() => {});
        if (response.status === 404 && sessionId !== undefined) {
          sessionId = undefined;
          closing ??= Promise.resolve();
          throw new McpSessionExpiredError(`MCP ${config.name} HTTP 会话已失效（404）`);
        }
        if (!response.ok) throw new Error(`MCP ${config.name} HTTP ${response.status}`);
        return;
      }
      if (message.method === "initialize") {
        sessionId = response.headers.get("mcp-session-id") ?? undefined;
      }
      return rpcResult(await readHttpReply(response, message.id, signal));
    },
    setProtocolVersion(negotiated) { version = negotiated; },
    close() {
      return closing ??= (async () => {
        if (sessionId === undefined) return;
        const signal = AbortSignal.timeout(timeoutMs);
        const response = await fetchResponse({ method: "DELETE", headers: headers() }, signal);
        void response.body?.cancel().catch(() => {});
        if (!response.ok && response.status !== 404 && response.status !== 405) {
          throw new Error(`MCP ${config.name} 结束 HTTP 会话失败（${response.status}）`);
        }
      })();
    },
  };
}

export function createMcpConnection(config: McpServerConfig): McpConnection {
  return createConnection(config);
}

function createConnection(config: McpServerConfig) {
  if (!/^[A-Za-z0-9_-]+$/.test(config.name)) throw new Error(`MCP 服务名无效：${config.name}`);
  const timeoutMs = config.timeoutMs ?? 30_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError("MCP 超时须为 1 至 2147483647 毫秒的整数");
  }
  const allow = config.allowTools === undefined ? undefined : new Set(config.allowTools);
  const deny = new Set(config.denyTools);
  const allowed = (name: string) => (allow === undefined || allow.has(name)) && !deny.has(name);
  const lifecycle = new AbortController();
  const deadline = (signal?: AbortSignal) => AbortSignal.any(signal === undefined
    ? [lifecycle.signal, AbortSignal.timeout(timeoutMs)] : [lifecycle.signal, AbortSignal.timeout(timeoutMs), signal]);
  let sequence = 0;
  let current: { transport: Transport; ready: Promise<Transport> } | undefined;
  const catalogs = new WeakMap<Transport, Map<string, McpTool>>();
  let closed: Promise<void> | undefined;

  function request(transport: Transport, signal: AbortSignal, method: string, params?: JsonObject) {
    signal.throwIfAborted();
    if (transport.closed) throw new Error(`MCP ${config.name} 连接已关闭`);
    return transport.send({ jsonrpc: "2.0", id: ++sequence, method, ...(params === undefined ? {} : { params }) }, signal);
  }

  async function invalidResult(transport: Transport, message: string): Promise<never> {
    const error = new Error(message);
    try {
      await transport.close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `MCP ${config.name} 响应无效且关闭失败`, { cause: error });
    }
    throw error;
  }

  async function connect(signal: AbortSignal): Promise<Transport> {
    signal.throwIfAborted();
    if (current && !current.transport.closed) return abortable(current.ready, signal);
    const transport = config.transport === "stdio" ? stdioTransport(config) : httpTransport(config, timeoutMs);
    const ready = (async () => {
      try {
        const info = await request(transport, signal, "initialize", {
          protocolVersion: protocol, capabilities: {}, clientInfo: { name: "nano-agent-smelter", version: "0.1.0" },
        });
        if (!isObject(info) || typeof info.protocolVersion !== "string" || !protocols.has(info.protocolVersion) ||
            (config.transport === "http" && info.protocolVersion === "2024-11-05")) {
          throw new Error(`MCP ${config.name} 返回了不受支持的协议版本`);
        }
        transport.setProtocolVersion?.(info.protocolVersion);
        await transport.send({ jsonrpc: "2.0", method: "notifications/initialized" }, signal);
        return transport;
      } catch (error) {
        try {
          await transport.close();
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], `MCP ${config.name} 初始化和关闭失败`, { cause: error });
        } finally {
          if (current?.transport === transport) current = undefined;
        }
        throw error;
      }
    })();
    current = { transport, ready };
    return ready;
  }

  async function list(transport: Transport, signal: AbortSignal): Promise<Map<string, McpTool>> {
    const selected = new Map<string, McpTool>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await request(transport, signal, "tools/list", cursor === undefined ? undefined : { cursor });
      if (!isObject(page) || !Array.isArray(page.tools)) return invalidResult(transport, "MCP tools/list 返回值缺少 tools 数组");
      for (const tool of page.tools) {
        if (!isObject(tool) || typeof tool.name !== "string" || !tool.name) return invalidResult(transport, "MCP 工具缺少名称");
        if (!allowed(tool.name)) continue;
        if (!isObject(tool.inputSchema) || tool.inputSchema.type !== "object" || selected.has(tool.name)) {
          return invalidResult(transport, `MCP 工具声明无效或重复：${tool.name}`);
        }
        const readOnlyHint = isObject(tool.annotations) && typeof tool.annotations.readOnlyHint === "boolean"
          ? tool.annotations.readOnlyHint : undefined;
        const readOnly = (config.readOnlyTools?.includes(tool.name) ?? false)
          || (config.trustReadOnlyAnnotations === true && readOnlyHint === true);
        selected.set(tool.name, { name: tool.name,
          ...(typeof tool.description === "string" ? { description: tool.description } : {}),
          inputSchema: tool.inputSchema, readOnly, ...(readOnlyHint === undefined ? {} : { readOnlyHint }) });
      }
      if (page.nextCursor !== undefined) {
        if (typeof page.nextCursor !== "string" || cursors.has(page.nextCursor)) {
          return invalidResult(transport, "MCP 工具分页游标无效");
        }
        cursors.add(page.nextCursor);
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    catalogs.set(transport, selected);
    return selected;
  }

  async function withSessionRecovery<T>(operation: AbortSignal, fn: (transport: Transport) => Promise<T>): Promise<T> {
    const transport = await connect(operation);
    try {
      return await fn(transport);
    } catch (error) {
      // Streamable HTTP 收到 404 说明旧 mcp-session-id 未被服务端执行，自动重建新会话并重做一次。
      if (!(error instanceof McpSessionExpiredError) || config.transport !== "http") throw error;
      if (current?.transport === transport) current = undefined;
      operation.throwIfAborted();
      return await fn(await connect(operation));
    }
  }

  function prepareCall(name: string, args: JsonObject, signal?: AbortSignal) {
    if (!allowed(name)) throw new Error(`MCP ${config.name} 未允许工具 ${name}`);
    return () => {
      const operation = deadline(signal);
      return withSessionRecovery(operation, async transport => {
        const tool = (catalogs.get(transport) ?? await list(transport, operation)).get(name);
        if (!tool) throw new Error(`MCP ${config.name} 未公布工具 ${name}`);
        validateToolArguments({ name, description: tool.description ?? "", parameters: tool.inputSchema }, args);
        const result = await request(transport, operation, "tools/call", { name, arguments: args });
        if (!isObject(result) || !Array.isArray(result.content) ||
            (result.isError !== undefined && typeof result.isError !== "boolean")) {
          return invalidResult(transport, "MCP tools/call 返回值缺少有效的 content 或 isError");
        }
        return result;
      });
    };
  }

  return {
    allows: allowed,
    prepareCall,
    async listTools(signal?: AbortSignal) {
      const operation = deadline(signal);
      return structuredClone([...(await withSessionRecovery(operation, transport => list(transport, operation))).values()]);
    },
    async callTool(name: string, args: JsonObject = {}, signal?: AbortSignal) {
      return prepareCall(name, args, signal)();
    },
    close() {
      if (!closed) {
        lifecycle.abort(new Error(`MCP ${config.name} 连接已关闭`));
        closed = current?.transport.close() ?? Promise.resolve();
      }
      return closed;
    },
  };
}

async function writeHostArtifact(ref: string, bytes: Buffer, signal: AbortSignal): Promise<void> {
  const file = await open(ref, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes, { signal });
      signal.throwIfAborted();
    } finally {
      await file.close();
    }
  } catch (error) {
    try {
      await unlink(ref);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "MCP 工件写入与回收失败", { cause: error });
    }
    throw error;
  }
}

async function toolOutput(result: JsonObject, content: ContentBlock[], context: ToolExecutionContext,
  { artifactsDir, workspaceArtifactsDir }: McpClientOptions): Promise<ToolResultOutput> {
  const bytes = Buffer.from(JSON.stringify(result));
  const isError = result.isError === true;
  const output = { content, isError, ...(result.structuredContent === undefined ? {} : {
    details: { structuredContent: result.structuredContent },
  }) };
  if (bytes.length <= previewLimit && Buffer.byteLength(JSON.stringify(output)) <= previewLimit) return output;
  context.signal.throwIfAborted();
  const filename = `mcp-${randomUUID()}.json`;
  let ref: string;
  if (workspaceArtifactsDir !== undefined && typeof context.environment.writeBytes === "function") {
    ref = await context.environment.resolvePath(join(workspaceArtifactsDir, filename));
    await context.environment.writeBytes(ref, bytes, context.signal);
    context.signal.throwIfAborted();
  } else {
    let directory = artifactsDir === undefined ? context.environment.artifactsDir : resolve(context.cwd, artifactsDir);
    if (directory === undefined) {
      const sessionDirectory = await managedSessionDirectory(context.cwd);
      directory = join(sessionDirectory.directory, "artifacts", createHash("sha256").update(context.scope.sessionId).digest("hex"));
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    context.signal.throwIfAborted();
    ref = join(directory, filename);
    await writeHostArtifact(ref, bytes, context.signal);
  }
  const marker = `\n…（中间省略，完整输出工件 ${ref}）…\n`;
  const half = Math.floor(Math.min(previewLimit - Buffer.byteLength(marker), bytes.length) / 2);
  const head = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, half), { stream: true });
  let tailStart = bytes.length - half;
  while ((bytes[tailStart] & 0xc0) === 0x80) tailStart++;
  const tail = bytes.subarray(tailStart).toString("utf8");
  return { content: [{ type: "text", text: head + marker + tail }], isError,
    details: { truncated: true, artifact: { ref, bytes: bytes.length } } };
}

function resultContent(result: JsonObject): ContentBlock[] {
  const content = (result.content as unknown[]).map((block): ContentBlock => {
    if (isObject(block)) {
      if (block.type === "text" && typeof block.text === "string") return { type: "text", text: block.text };
      if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
        return { type: "image", data: block.data, mimeType: block.mimeType };
      }
    }
    return { type: "text", text: JSON.stringify(block) };
  });
  if (content.length === 0 && result.structuredContent !== undefined) {
    content.push({ type: "text", text: JSON.stringify(result.structuredContent) });
  }
  return content;
}

function toolName(server: string, tool: string): string {
  return `mcp__${server}__${tool.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

export function mcpClientPlugin(options: McpClientOptions): Plugin {
  if (options.workspaceArtifactsDir !== undefined) {
    const directory = normalize(options.workspaceArtifactsDir);
    if (isAbsolute(directory) || directory === ".." || directory.startsWith(`..${sep}`)) {
      throw new Error("MCP 工件目录须为工作区内的相对路径");
    }
  }
  return {
    name: "mcp-client",
    requires: [ToolsToken],
    async setup(ctx) {
      const connections = new Map<string, ReturnType<typeof createConnection>>();
      for (const server of options.servers) {
        if (connections.has(server.name)) throw new Error(`MCP 服务名重复：${server.name}`);
        const connection = createConnection(server);
        connections.set(server.name, connection);
        ctx.defer(() => connection.close());
      }
      ctx.provide(McpServerNamesToken, { servers: Object.freeze([...connections.keys()]) });
      const registry = ctx.get(ToolsToken);
      const connectionFor = (name: string) => {
        const connection = connections.get(name);
        if (!connection) throw new Error(`未知 MCP 服务：${name}`);
        return connection;
      };
      function callOutput(result: JsonObject, context: ToolExecutionContext) {
        return toolOutput(result, resultContent(result), context, options);
      }

      if (options.discovery === "deferred") {
        if (!connections.size) return;
        ctx.defer(registry.register(ctx.name, {
          schema: { name: "mcp_list_tools", description: "分页查询 MCP 工具目录，指定 tool 查看参数声明",
            parameters: { type: "object", properties: {
              server: { type: "string", description: "限定 MCP 服务" },
              tool: { type: "string", description: "工具原名" },
              offset: { type: "integer", minimum: 0, description: "上一页返回的 next_offset" },
            }, additionalProperties: false } },
          effects: { readOnly: true },
          async execute(args, context) {
            const { server, tool, offset = 0 } = args as { server?: string; tool?: string; offset?: number };
            const selected = server === undefined ? [...connections] : [[server, connectionFor(server)] as const];
            const tools = (await Promise.all(selected.map(async ([name, connection]) =>
              (await connection.listTools(context.signal)).map(entry => ({ server: name, ...entry }))))).flat();
            const matches = tool === undefined ? tools : tools.filter(entry => entry.name === tool);
            const entries = matches.slice(offset, offset + discoveryPageSize).map(entry => {
              if (tool !== undefined) return entry;
              const { server, name, description, readOnly, readOnlyHint } = entry;
              return { server, name, description: description?.slice(0, 200), readOnly,
                ...(readOnlyHint === undefined ? {} : { readOnlyHint }) };
            });
            const page = { tools: entries, ...(offset + discoveryPageSize < matches.length
              ? { next_offset: offset + discoveryPageSize } : {}) };
            const content = [{ type: "text" as const, text: JSON.stringify(page) }];
            return toolOutput(page, content, context, options);
          },
        }));
        ctx.defer(registry.register(ctx.name, {
          schema: { name: "mcp_call", description: "调用指定 MCP 服务中已允许的工具",
            parameters: { type: "object", properties: { server: { type: "string" }, tool: { type: "string" },
              arguments: { type: "object" } }, required: ["server", "tool", "arguments"], additionalProperties: false } },
          effects: { readOnly: false },
          resolveHookTarget(args) {
            if (!isObject(args)) return undefined;
            const { server, tool, arguments: toolArgs } = args;
            if (typeof server !== "string" || typeof tool !== "string" || !isObject(toolArgs)) return undefined;
            const connection = connections.get(server);
            if (!connection || !connection.allows(tool)) return undefined;
            return { name: toolName(server, tool), args: toolArgs };
          },
          async execute(args, context) {
            const target = args as { server: string; tool: string; arguments: JsonObject };
            const dispatch = connectionFor(target.server).prepareCall(target.tool, target.arguments, context.signal);
            return callOutput(await dispatch(), context);
          },
        }));
        return;
      }

      for (const [server, connection] of connections) {
        for (const tool of await connection.listTools(ctx.signal)) {
          const name = toolName(server, tool.name);
          ctx.defer(registry.register(ctx.name, {
            schema: { name, description: tool.description ?? tool.name, parameters: tool.inputSchema },
            effects: { readOnly: tool.readOnly },
            async execute(args, context) {
              return callOutput(await connection.callTool(tool.name, args as JsonObject, context.signal), context);
            },
          }));
        }
      }
    },
  };
}
