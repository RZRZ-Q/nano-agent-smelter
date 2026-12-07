import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { subagentPlugin } from "@smelter/pack-super-agent";
const exec = promisify(execFile);
const script = fileURLToPath(new URL("./verify-cli.mjs", import.meta.url));
const name = "verify_cli_startup";
export default subagentPlugin({
  timeoutMs: 180000, maxRequests: 8,
  sessionPath: ({role}) => "/state/" + role + "-" + randomUUID() + ".jsonl",
  verificationCheck: name,
  verificationTools: [{
    schema: {name, description: "在一次性候选副本构建并实际启动 CLI 的扩展链，返回命令、退出码和输出。", parameters: {type: "object", additionalProperties: false}},
    effects: {readOnly: true, concurrencySafe: false},
    async execute(_, {cwd, signal}) {
      let stdout, stderr, code;
      try {
        ({stdout, stderr} = await exec(process.execPath, [script, cwd], {signal, timeout: 90000, maxBuffer: 128 * 1024}));
        code = 0;
      } catch (error) {
        if (!Number.isInteger(error.code)) throw error;
        ({stdout, stderr, code} = error);
      }
      const text = "exit=" + code + "\nstdout:\n" + stdout.trimEnd() + "\nstderr:\n" + stderr.trimEnd();
      return {isError: code !== 0, content:[{type:"text",text}], details:{code, stdout, stderr}};
    }
  }]
});
