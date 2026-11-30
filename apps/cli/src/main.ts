#!/usr/bin/env node
import { runCli } from "./cli.js";

// 信号监听器不会单独保活，启动插件可能只等待 AbortSignal。
const keepAlive = setInterval(() => {}, 2_147_483_647);
try {
  process.exitCode = await runCli(process.argv.slice(2));
} finally {
  clearInterval(keepAlive);
}
