import { ToolsToken } from "@smelter/core";
import type { Plugin } from "@smelter/kernel";

export function bashPlugin(options: { toolTimeoutMs?: number; captureLimitBytes?: number } = {}): Plugin {
  const { toolTimeoutMs, captureLimitBytes } = options;
  if (toolTimeoutMs !== undefined && (!Number.isSafeInteger(toolTimeoutMs) || toolTimeoutMs < 1 || toolTimeoutMs > 2 ** 31 - 1)) {
    throw new Error("bash 超时须为 1 至 2147483647 毫秒的整数");
  }
  if (captureLimitBytes !== undefined && (!Number.isSafeInteger(captureLimitBytes) || captureLimitBytes < 1 || captureLimitBytes > 64 * 1024 * 1024)) {
    throw new Error("bash 捕获上限须为 1 至 64 MiB 的整数字节数");
  }
  return {
    name: "bash",
    requires: [ToolsToken],
    setup(ctx) {
      ctx.defer(ctx.get(ToolsToken).register(ctx.name, {
        schema: {
          name: "bash",
          description: "在执行域的工作目录运行 bash 命令，返回退出状态、输出预览与可用的工件引用。",
          parameters: {
            type: "object", required: ["command"], additionalProperties: false,
            properties: {
              command: { type: "string", minLength: 1 },
              timeout_ms: { type: "integer", minimum: 1, maximum: 2 ** 31 - 1 },
            },
          },
        },
        effects: { readOnly: false, concurrencySafe: false },
        async execute(args, { cwd, domain, signal }) {
          const { command, timeout_ms } = args as { command: string; timeout_ms?: number };
          if (typeof command !== "string" || !command) throw new Error("bash 需要非空 command");
          if (timeout_ms !== undefined && (!Number.isSafeInteger(timeout_ms) || timeout_ms < 1 || timeout_ms > 2 ** 31 - 1)) {
            throw new Error("bash 的 timeout_ms 须为 1 至 2147483647 毫秒的整数");
          }
          signal.throwIfAborted();
          const timeoutMs = toolTimeoutMs === undefined ? timeout_ms : Math.min(timeout_ms ?? toolTimeoutMs, toolTimeoutMs);
          const { stdout, stderr, ...details } = await domain.spawn({
            command: "/bin/bash", args: ["--noprofile", "--norc", "-c", command], cwd,
            timeoutMs, captureLimitBytes,
          }, signal);
          const preview = (truncated: boolean) => truncated ? details.artifacts ? "（已截断，捕获内容见工件）" : "（已截断）" : "";
          return {
            isError: details.code !== 0 || details.signal !== null || details.timedOut || details.cancelled || details.outputLimited || details.error !== undefined,
            details,
            content: [{ type: "text", text: `退出信息：${JSON.stringify(details)}\n` +
              `stdout${preview(details.stdoutTruncated)}:\n${stdout}\nstderr${preview(details.stderrTruncated)}:\n${stderr}` }],
          };
        },
      }));
    },
  };
}
