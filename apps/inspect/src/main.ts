#!/usr/bin/env node
import { once } from "node:events";
import type { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { analyzeSessionLogFile } from "./analyzer.js";
import { createInspectServer, isLoopback, type InspectServer } from "./server.js";

const httpWarning = "Inspect 的 HTTP 连接未加密，跨网络访问应使用 HTTPS 反向代理或加密隧道。";

const help = `用法：smelter-inspect <会话日志目录或 .jsonl 文件> [选项]

  --json                     将单个会话日志的报告以 JSON 写入标准输出
  --host <地址>               监听地址，默认 127.0.0.1
  --port <端口>               监听端口，默认 0（由系统分配）
  --auth-token <令牌>         Inspect API 的 Bearer Token
  --allow-non-loopback       允许非回环监听，须提供 --auth-token
  -h, --help                 显示此帮助

${httpWarning}
`;

export interface InspectCliIO {
  stdout?: Writable;
  stderr?: Writable;
  signal?: AbortSignal;
}

export async function runInspectCli(argv: readonly string[], io: InspectCliIO = {}): Promise<number> {
  const { stdout = process.stdout, stderr = process.stderr } = io;
  const controller = new AbortController();
  const signal = io.signal ? AbortSignal.any([controller.signal, io.signal]) : controller.signal;
  const stop = () => controller.abort();
  let pipeClosed = false;
  let outputError: Error | undefined;
  let server: InspectServer | undefined;
  const brokenStreams = new Set<Writable>();

  function failOutput(stream: Writable, error: Error) {
    brokenStreams.add(stream);
    if ((error as NodeJS.ErrnoException).code === "EPIPE") pipeClosed = true;
    else outputError ??= error;
    controller.abort(error);
  }

  const listeners = [...new Set([stdout, stderr])].map(stream => {
    const listener = (error: Error) => failOutput(stream, error);
    stream.on("error", listener);
    return { stream, listener };
  });
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  function write(stream: Writable, text: string): Promise<void> {
    if (pipeClosed || brokenStreams.has(stream)) return Promise.resolve();
    return new Promise(done => {
      try {
        stream.write(text, error => { if (error) failOutput(stream, error); done(); });
      } catch (error) {
        failOutput(stream, error instanceof Error ? error : new Error(String(error)));
        done();
      }
    });
  }

  async function execute() {
    if (signal.aborted) return;
    let parsed;
    try {
      parsed = parseArgs({
        args: [...argv],
        allowPositionals: true,
        options: {
          json: { type: "boolean" },
          host: { type: "string" },
          port: { type: "string" },
          "auth-token": { type: "string" },
          "allow-non-loopback": { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
      });
    } catch (error) {
      throw new Error("参数无效，请查看 --help", { cause: error });
    }
    const { values, positionals } = parsed;
    if (values.help) return write(stdout, help);
    if (positionals.length !== 1) throw new Error("请指定一个会话日志目录或 .jsonl 文件，查看 --help 了解用法");
    if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) > 65_535)) {
      throw new Error("--port 必须是 0 到 65535 之间的整数");
    }

    const [rootOrFile] = positionals;
    if (values.json) {
      const report = await analyzeSessionLogFile(rootOrFile);
      if (!signal.aborted) await write(stdout, `${JSON.stringify(report, null, 2)}\n`);
      return;
    }

    server = createInspectServer({
      rootOrFile,
      host: values.host,
      port: values.port === undefined ? undefined : Number(values.port),
      authToken: values["auth-token"],
      allowNonLoopback: values["allow-non-loopback"],
    });
    const address = await server.start();
    if (signal.aborted) return;
    const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
    await write(stdout, `会话检查器已监听 http://${host}:${address.port}\n`);
    if (!isLoopback(address.address)) await write(stderr, `${httpWarning}\n`);
    if (!signal.aborted) await once(signal, "abort");
  }

  let code = 0;
  try {
    try {
      await execute();
    } catch (error) {
      if (!signal.aborted) {
        code = 1;
        await write(stderr, `Inspect 执行失败：${error instanceof Error ? error.message : String(error)}\n`);
      }
    } finally {
      try {
        await server?.close();
      } catch (error) {
        code = 1;
        await write(stderr, `Inspect 关闭失败：${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    if (outputError) await write(stderr, `输出失败：${outputError.message}\n`);
    // write 回调与流的 error 事件可能在不同调度轮次到达。
    await new Promise<void>(done => setImmediate(done));
    return pipeClosed ? 0 : outputError ? 1 : code;
  } finally {
    for (const { stream, listener } of listeners) stream.off("error", listener);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) process.exitCode = await runInspectCli(process.argv.slice(2));
