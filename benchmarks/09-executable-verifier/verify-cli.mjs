// 在一次性源码副本上从头构建，验证用户实际执行的 CLI 扩展启动场景。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const work = resolve(process.argv[2] ?? ".");
const scratch = mkdtempSync(join(tmpdir(), "smelter-cli-check-"));
const source = join(scratch, "source");
const profile = join(scratch, "profile");
const env = {
  PATH: process.env.PATH, HOME: profile, TMPDIR: scratch, SMELTER_HOME: profile,
  LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", npm_config_offline: "true",
};

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) throw result.error;
  return result;
}

try {
  mkdirSync(profile);
  const files = run("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], work);
  if (files.status !== 0) throw new Error(files.stderr || "无法枚举候选源码");
  for (const file of files.stdout.split("\0").filter(Boolean)) {
    mkdirSync(dirname(join(source, file)), { recursive: true });
    cpSync(join(work, file), join(source, file), { verbatimSymlinks: true });
  }
  cpSync(join(work, "node_modules"), join(source, "node_modules"), { recursive: true, verbatimSymlinks: true });
  const hash = createHash("sha256");
  for (const file of ["apps/cli/src/composition.ts", "packages/models/src/usage.ts"]) {
    hash.update(readFileSync(join(source, file))).update("\0");
  }
  console.log("source_sha256=" + hash.digest("hex"));
  const build = run("npm", ["run", "build"], source);
  console.log("build_exit=" + (build.status ?? build.signal));
  if (build.status !== 0) {
    process.stderr.write(build.stdout + build.stderr);
    process.exitCode = build.status ?? 1;
  } else {
    const pack = JSON.stringify(pathToFileURL(join(source, "packs/super-agent/dist/index.js")).href);
    writeFileSync(join(profile, "provider.mjs"), `import { subagentPlugin } from ${pack}; export default subagentPlugin();`);
    writeFileSync(join(profile, "consumer.mjs"), `
      import { SubagentToken } from ${pack};
      export default {
        name: "subagent-consumer", requires: [SubagentToken],
        setup(ctx) {
          if (typeof ctx.get(SubagentToken).run !== "function") throw new Error("缺少可用的 Subagent 服务");
          process.stdout.write("consumer ready\\n");
        }
      };
    `);
    const args = ["--model", "offline", "--base-url", "http://127.0.0.1:1/v1",
      "--extension", "./provider.mjs", "--extension", "./consumer.mjs", "--print", "--prompt", "/usage"];
    console.log("node apps/cli/dist/main.js " + args.join(" "));
    const cli = run(process.execPath, [join(source, "apps/cli/dist/main.js"), ...args], profile);
    console.log("cli_exit=" + (cli.status ?? cli.signal));
    process.stdout.write(cli.stdout);
    process.stderr.write(cli.stderr);
    if (cli.status !== 0) process.exitCode = cli.status ?? 1;
    else if (!cli.stdout.includes("consumer ready") || !cli.stdout.includes("会话用量")) {
      console.error("缺少消费方启动标记或 /usage 输出");
      process.exitCode = 1;
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
