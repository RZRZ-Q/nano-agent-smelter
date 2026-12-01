import { ToolsToken } from "@smelter/core";
import type { Plugin } from "@smelter/kernel";

const maxTimeoutMs = 2_147_483_647;
const maxTimeoutSeconds = maxTimeoutMs / 1000;

export function bashPlugin(options: { toolTimeoutMs?: number; captureLimitBytes?: number } = {}): Plugin {
  const { toolTimeoutMs, captureLimitBytes } = options;
  if (toolTimeoutMs !== undefined && (!Number.isSafeInteger(toolTimeoutMs) || toolTimeoutMs < 1 || toolTimeoutMs > maxTimeoutMs)) {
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
          description: "在执行环境的工作目录运行 bash 命令，返回退出状态、输出预览与可用的工件引用。",
          parameters: {
            type: "object", required: ["command"], additionalProperties: false,
            properties: {
              command: { type: "string", minLength: 1 },
              timeout: { type: "number", exclusiveMinimum: 0, maximum: maxTimeoutSeconds, description: "命令超时，单位为秒。" },
              timeout_ms: { type: "integer", minimum: 1, maximum: maxTimeoutMs },
            },
          },
        },
        effects: { readOnly: false, concurrencySafe: false },
        async execute(args, { cwd, environment, signal }) {
          const { command, timeout, timeout_ms } = args as { command: string; timeout?: number; timeout_ms?: number };
          if (typeof command !== "string" || !command) throw new Error("bash 需要非空 command");
          if (timeout_ms !== undefined && (!Number.isSafeInteger(timeout_ms) || timeout_ms < 1 || timeout_ms > maxTimeoutMs)) {
            throw new Error("bash 的 timeout_ms 须为 1 至 2147483647 毫秒的整数");
          }
          if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout > maxTimeoutSeconds)) {
            throw new Error(`bash 的 timeout 须为大于 0 且不超过 ${maxTimeoutSeconds} 的有限秒数`);
          }
          if (timeout !== undefined && timeout_ms !== undefined && timeout !== timeout_ms / 1000) {
            throw new Error("bash 的 timeout 和 timeout_ms 冲突，须表示相同的时长");
          }
          signal.throwIfAborted();
          const requestedTimeoutMs = timeout === undefined ? timeout_ms : Math.max(1, Math.round(timeout * 1000));
          const timeoutMs = toolTimeoutMs === undefined ? requestedTimeoutMs : Math.min(requestedTimeoutMs ?? toolTimeoutMs, toolTimeoutMs);
          const { stdout, stderr, ...details } = await environment.spawn({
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
