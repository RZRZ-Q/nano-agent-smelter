#!/usr/bin/env node
import { parseArgs } from "node:util";
import { parseArgs as parseCliArgs } from "@smelter/cli";
import { createGateway } from "./gateway.js";

const help = `用法：smelter-gateway [选项]

  --host <地址>             监听地址，默认 127.0.0.1
  --port <端口>             监听端口，默认 3000
  --cwd <目录>              会话工作目录，默认当前目录
  --provider <提供方>       模型适配器，默认使用 vllm 回环预设
  --model <模型>            模型 ID
  --base-url <地址>         回环模型端点
  --auth-token <令牌>       管理 API 的 Bearer Token
  --allow-non-loopback     允许非回环监听，须提供 --auth-token
  --help                   显示此帮助

  工具审批默认使用 checkpoint。Gateway 路由的会话 ID 对应会话日志文件名，日志头另有 header.sessionId。`;

function report(error: unknown) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        host: { type: "string" },
        port: { type: "string" },
        cwd: { type: "string" },
        provider: { type: "string" },
        model: { type: "string" },
        "base-url": { type: "string" },
        "auth-token": { type: "string" },
        "allow-non-loopback": { type: "boolean" },
        help: { type: "boolean" },
      },
    }));
  } catch (error) {
    const option = error instanceof Error ? error.message.match(/--[\w-]+/)?.[0] : undefined;
    throw new Error(option ? `参数无效或缺少值：${option}，请查看 --help` : "参数无效，请查看 --help", { cause: error });
  }
  if (values.help) {
    console.log(help);
    return;
  }
  if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) > 65_535)) {
    throw new Error("--port 必须是 0 到 65535 之间的整数");
  }
  const modelArgs = (["cwd", "provider", "model", "base-url"] as const)
    .flatMap(name => values[name] === undefined ? [] : [`--${name}=${values[name]}`]);
  const { cwd, provider, model, baseUrl } = parseCliArgs(modelArgs);
  const gateway = createGateway({
    cwd,
    config: { provider, model, baseUrl },
    host: values.host,
    port: values.port === undefined ? undefined : Number(values.port),
    authToken: values["auth-token"],
    allowNonLoopback: values["allow-non-loopback"],
  });

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void gateway.close().catch(report).finally(removeSignalHandlers);
  };
  function removeSignalHandlers() {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const address = await gateway.start();
    if (!stopping) {
      const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
      console.log(`Gateway 已监听 http://${host}:${address.port}`);
    }
  } catch (error) {
    if (!stopping) {
      removeSignalHandlers();
      throw error;
    }
  }
}

await main().catch(report);
