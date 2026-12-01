import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP, type AddressInfo } from "node:net";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { decodeSessionLog } from "@smelter/core";
import { analyzeSessionLogText } from "./analyzer.js";
import { renderInspectHtml } from "./ui.js";

export interface InspectServerOptions {
  rootOrFile: string;
  host?: string;
  port?: number;
  allowNonLoopback?: boolean;
  authToken?: string;
}

export interface InspectServer {
  handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void>;
  start(options?: { listen?: true }): Promise<AddressInfo>;
  start(options: { listen: false }): Promise<void>;
  start(options: { listen?: boolean }): Promise<AddressInfo | void>;
  close(): Promise<void>;
}

interface Source {
  path: string;
  fixedFile?: string;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const digest = (value: string) => createHash("sha256").update(value).digest();

export function isLoopback(host: string) {
  return host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}

function isLocalHostHeader(header: string) {
  const name = /^(\[[^\]]+\]|[^:]+)(?::[0-9]+)?$/.exec(header)?.[1].toLowerCase();
  return name === "localhost" || name === "[::1]" || (name !== undefined && isLoopback(name));
}

function requestTarget(raw: string) {
  const queryStart = raw.indexOf("?");
  let path: string;
  try {
    path = decodeURIComponent(queryStart === -1 ? raw : raw.slice(0, queryStart));
  } catch {
    throw new HttpError(400, "请求路径编码无效");
  }
  if (!path.startsWith("/") || path.startsWith("//") || /[\\\0]/.test(path)) {
    throw new HttpError(400, "请求路径无效");
  }
  if (path.split("/").includes("..")) throw new HttpError(403, "请求路径越界");
  return { path, query: new URLSearchParams(queryStart === -1 ? "" : raw.slice(queryStart)) };
}

function fileError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return new HttpError(404, "日志文件不存在");
  if (code === "EACCES" || code === "EPERM" || code === "ELOOP") return new HttpError(403, "日志文件不可访问");
  return undefined;
}

function isSessionLogId(id: string) {
  return id.endsWith(".jsonl") && !/[/\\\0]/.test(id);
}

async function filePath(source: Source, id: string) {
  if (id.split(/[/\\]/).includes("..") || isAbsolute(id)) throw new HttpError(403, "日志路径越界");
  if (!isSessionLogId(id)) throw new HttpError(400, "日志 ID 必须是 .jsonl 文件名");
  if (source.fixedFile !== undefined && id !== source.fixedFile) throw new HttpError(404, "日志文件不存在");

  const target = await realpath(source.fixedFile === undefined ? join(source.path, id) : source.path);
  if (source.fixedFile === undefined) {
    const rel = relative(source.path, target);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new HttpError(403, "日志路径越界");
  } else if (target !== source.path) {
    throw new HttpError(403, "日志路径越界");
  }
  if (!target.endsWith(".jsonl")) throw new HttpError(404, "日志文件不存在");
  return target;
}

async function listFiles(source: Source) {
  const names = source.fixedFile === undefined ? await readdir(source.path) : [source.fixedFile];
  const files: { id: string; name: string }[] = [];
  for (const name of names.filter(isSessionLogId).sort()) {
    try {
      if ((await stat(await filePath(source, name))).isFile()) files.push({ id: name, name });
    } catch (error) {
      if (!(error instanceof HttpError) && !fileError(error)) throw error;
    }
  }
  return files;
}

async function readReport(source: Source, id: string) {
  const path = await filePath(source, id);
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  let bytes: Buffer;
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile()) throw new HttpError(404, "日志文件不存在");
    const current = await lstat(path, { bigint: true });
    // 从已打开、仍对应受限真实路径的同一文件描述符读取。
    if (opened.dev !== current.dev || opened.ino !== current.ino || await realpath(path) !== path) {
      throw new HttpError(403, "日志路径已变化");
    }
    bytes = await file.readFile();
  } finally {
    await file.close();
  }
  try {
    return analyzeSessionLogText(decodeSessionLog(bytes, path), path);
  } catch (error) {
    throw new HttpError(422, error instanceof Error ? error.message : "日志内容无效");
  }
}

export function createInspectServer(options: InspectServerOptions): InspectServer {
  const { rootOrFile, host: configuredHost = "127.0.0.1", port = 0, authToken } = options;
  const host = configuredHost.toLowerCase() === "localhost" ? "127.0.0.1" : configuredHost;
  const local = isLoopback(host);
  if (!rootOrFile || !host || !Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("Inspect 的路径、主机或端口无效");
  }
  if (!local && options.allowNonLoopback !== true) throw new Error("非回环监听必须显式启用 allowNonLoopback");
  if ((!local || authToken !== undefined) && (typeof authToken !== "string" || !/^[\x21-\x7e]+$/.test(authToken))) {
    throw new Error("Inspect 的 authToken（--auth-token）必须由非空的可打印 ASCII 字符组成，且不能包含空格");
  }
  const authorization = authToken === undefined ? undefined : digest(`Bearer ${authToken}`);

  const configuredPath = resolve(rootOrFile);
  let source: Promise<Source> | undefined;
  function getSource() {
    return source ??= (async () => {
      const path = await realpath(configuredPath);
      const info = await stat(path);
      if (info.isDirectory()) return { path };
      const fixedFile = basename(configuredPath);
      if (isSessionLogId(fixedFile) && path.endsWith(".jsonl") && info.isFile()) return { path, fixedFile };
      throw new Error("Inspect 输入必须是目录或普通 .jsonl 文件");
    })();
  }

  let listening: Promise<AddressInfo> | undefined;
  let closing: Promise<void> | undefined;
  const server = createServer((req, res) => { void handleHttp(req, res); });

  async function handleHttp(req: IncomingMessage, res: ServerResponse) {
    function send(status: number, contentType: string, body: string, headers?: Record<string, string>) {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, {
        "content-type": contentType,
        "content-length": String(Buffer.byteLength(body)),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...headers,
      });
      res.end(req.method === "HEAD" ? undefined : body);
    }
    function json(status: number, data: unknown, headers?: Record<string, string>) {
      send(status, "application/json; charset=utf-8", JSON.stringify(data), headers);
    }

    try {
      const site = req.headers["sec-fetch-site"];
      if (site === "cross-site" || site === "same-site") throw new HttpError(403, "拒绝跨源请求");
      const requestHost = req.headers.host;
      // 回环监听也可能收到经 DNS 重绑定发起的浏览器请求。
      if (local && requestHost && !isLocalHostHeader(requestHost)) throw new HttpError(403, "请求主机必须是回环地址");
      if (closing) throw new HttpError(503, "Inspect 正在关闭");
      const { path, query } = requestTarget(req.url ?? "");
      const receivedAuthorization = req.headers.authorization;
      if (authorization && (path === "/api" || path.startsWith("/api/")) &&
          (typeof receivedAuthorization !== "string" || !timingSafeEqual(authorization, digest(receivedAuthorization)))) {
        return json(401, { error: "需要有效的 Bearer Token" }, { "www-authenticate": "Bearer" });
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        return json(405, { error: "仅支持 GET 和 HEAD" }, { allow: "GET, HEAD" });
      }
      if (path === "/") {
        const nonce = randomBytes(18).toString("base64");
        const policy = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;
        return send(200, "text/html; charset=utf-8", renderInspectHtml({ nonce }), { "content-security-policy": policy });
      }
      if (path === "/api/files") return json(200, { files: await listFiles(await getSource()) });
      if (path === "/api/report") {
        const ids = query.getAll("file");
        if (ids.length !== 1) throw new HttpError(400, "请求必须指定一个 file 参数");
        return json(200, await readReport(await getSource(), ids[0]));
      }
      throw new HttpError(404, "接口不存在");
    } catch (error) {
      const failure = error instanceof HttpError ? error : fileError(error);
      json(failure?.status ?? 500, { error: failure?.message ?? "Inspect 无法完成请求" });
    }
  }

  async function start(options?: { listen?: true }): Promise<AddressInfo>;
  async function start(options: { listen: false }): Promise<void>;
  async function start(options: { listen?: boolean }): Promise<AddressInfo | void>;
  async function start({ listen = true }: { listen?: boolean } = {}): Promise<AddressInfo | void> {
    if (closing) throw new Error("Inspect 已关闭");
    await getSource();
    if (closing) throw new Error("Inspect 已关闭");
    if (listen) {
      return listening ??= once(server.listen({ host, port }), "listening").then(() => server.address() as AddressInfo);
    }
  }

  function close() {
    return closing ??= (async () => {
      if (!listening) return;
      try { await listening; } catch { return; }
      await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
    })();
  }

  return { handleHttp, start, close };
}
