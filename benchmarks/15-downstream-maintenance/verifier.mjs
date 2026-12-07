import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { subagentPlugin } from "@smelter/pack-super-agent";

const exec = promisify(execFile);
const name = "run_reported_example";

export default subagentPlugin({
  verificationCheck: name,
  verificationInputs: ["."],
  sessionPath: ({ role }) => `/state/${role}-${randomUUID()}.jsonl`,
  verificationTools: [{
    schema: {
      name,
      description: "Run the upstream issue's public example against the current working tree. Return its actual output.",
      parameters: { type: "object", additionalProperties: false },
    },
    effects: { readOnly: true, concurrencySafe: false },
    async execute(_, { cwd, signal }) {
      try {
        const { stdout, stderr } = await exec("python3", ["/opt/bench/reproduce.py"], {
          cwd, signal, timeout: 90000, maxBuffer: 128 * 1024,
        });
        return { content: [{ type: "text", text: `exit=0\n${stdout}${stderr}` }], details: { code: 0 } };
      } catch (error) {
        if (!Number.isInteger(error.code)) throw error;
        return {
          isError: true,
          content: [{ type: "text", text: `exit=${error.code}\n${error.stdout}${error.stderr}` }],
          details: { code: error.code },
        };
      }
    },
  }],
});
