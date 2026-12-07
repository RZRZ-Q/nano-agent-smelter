import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { approvalPresetPlugin, composeApp, parseArgs, resolveModelConfig, runCli } from "@smelter/cli";
import { BudgetLedgerToken, CommandsToken, LoopToken, ModelToken, SessionToken, ToolsToken, hashPayload, listSessionFiles, readSessionLog } from "@smelter/core";
import { tempProject } from "@smelter/test-kit";

const main = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const exec = promisify(execFile);
const noNetwork = `data:text/javascript,${encodeURIComponent(`
  globalThis.fetch = () => { throw new Error("CLI 测试禁止访问模型端点"); };
`)}`;

async function offlineProject(t) {
  const project = await tempProject(t);
  t.mock.method(globalThis, "fetch", () => assert.fail("CLI 测试禁止访问模型端点"));
  const plugin = join(project.cwd, "offline-model.mjs");
  await writeFile(plugin, `
    import { ModelToken } from ${JSON.stringify(import.meta.resolve("@smelter/core"))};
    import { assistantReply } from ${JSON.stringify(import.meta.resolve("@smelter/test-kit"))};

    const selection = { provider: "fake", id: "offline", role: "lead" };
    export default {
      name: "offline-model",
      requires: [],
      setup(ctx) {
        ctx.provide(ModelToken, {
          selection,
          limits: { contextWindow: 128000, maxOutputTokens: 4096 },
          async generate(messages, { role, onText, signal }) {
            signal.throwIfAborted();
            const users = messages.filter(message => message.role === "user" && message.timestamp > 0);
            const last = messages.findLast(message => message.role === "toolResult" ||
              (message.role === "user" && message.timestamp > 0));
            const response = { provider: selection.provider, model: selection.id };
            if (last?.content === "等待取消") {
              await onText("生成已开始");
              signal.throwIfAborted();
              await new Promise((_, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
              });
            }
            if (role === "compact") return assistantReply({ ...response, text: "离线摘要" });
            const toolName = last?.content === "写入文件" ? "write"
              : typeof last?.content === "string" && /^调用 (read|read_history)$/.exec(last.content)?.[1];
            if (toolName) {
              return assistantReply({ ...response, stopReason: "toolUse", content: [{
                type: "toolCall", id: "fixture-write", name: toolName,
                arguments: { path: "result.txt", content: "离线工具结果" },
              }] });
            }
            const text = last?.role === "toolResult" ? (last.isError ? "写入被阻止" : "写入已完成")
              : "离线回答：" + users.map(message => message.content).join("｜");
            await onText(text);
            return assistantReply({ ...response, text });
          },
        });
      },
    };
  `);
  return { ...project, modelArgs: ["--replace", `model-registry=${plugin}`], plugin };
}

async function invoke(project, args, input = "") {
  let stdout = "";
  let stderr = "";
  const capture = (append) => new Writable({ write(chunk, _encoding, done) { append(chunk.toString()); done(); } });
  const code = await runCli(["--cwd", project.cwd, ...args], {
    env: project.env,
    signal: new AbortController().signal,
    stdin: Readable.from(Array.isArray(input) ? input : input ? [input] : []),
    stdout: capture(chunk => { stdout += chunk; }),
    stderr: capture(chunk => { stderr += chunk; }),
  });
  return { code, stdout, stderr };
}

async function onlySession(project) {
  const { sessions } = await listSessionFiles(project.cwd, project.sessionsDir);
  assert.equal(sessions.length, 1);
  return sessions[0];
}

function terminalStreams(write) {
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(raw) { this.isRaw = raw; return this; },
  });
  const stdout = Object.assign(new Writable({
    write(chunk, _encoding, done) { write(chunk.toString()); done(); },
  }), { isTTY: true, columns: 90, rows: 35 });
  return { stdin, stdout };
}

test("parseArgs 解析会话、模型、插件、资源、预算、审批、运行和输出选项", async t => {
  const { cwd } = await tempProject(t);
  const parsed = parseArgs([
    "--session", "session.jsonl", "--cwd", cwd, "--provider", "vllm", "--base-url", "https://models.invalid/v1",
    "--model", "local-model", "--api-key-env", "TEST_MODEL_KEY", "--thinking", "high",
    "--plugin", "one.mjs", "--plugin", "two.mjs", "--replace", "model-registry=local.mjs",
    "--system", "固定系统提示词", "--memory", "project", "--skill", "one.md", "--skill", "two.md", "--load-identity",
    "--budget", "maxUsd=0.5,maxRequests=20", "--approval", "checkpoint", "--plain", "--prompt", "离线运行",
    "--max-requests", "6", "--max-context-tokens", "32000", "--max-output-tokens", "1500",
  ]);
  assert.deepEqual(parsed, {
    session: "session.jsonl", resume: undefined, cwd, provider: "vllm", baseUrl: "https://models.invalid/v1",
    model: "local-model", apiKeyEnv: "TEST_MODEL_KEY", thinking: "high",
    plugins: ["one.mjs", "two.mjs"], replacements: [{ target: "model-registry", spec: "local.mjs" }],
    system: "固定系统提示词", memory: "project", skills: ["one.md", "two.md"], loadIdentity: true,
    budget: { maxUsd: 0.5, maxRequests: 20 }, approval: "checkpoint", plain: true, prompt: "离线运行",
    maxRequests: 6, maxContextTokens: 32000, maxOutputTokens: 1500, continue: false, listSessions: false, help: false,
  });
  assert.equal(parseArgs(["--resume", "session.jsonl"]).resume, "session.jsonl");
  assert.equal(parseArgs(["--continue"]).continue, true);
  assert.equal(parseArgs(["--list-sessions"]).listSessions, true);
  assert.equal(parseArgs(["--help"]).help, true);

  for (const [args, error] of [
    [["--unknown"], /--unknown/],
    [["--prompt"], /--prompt/],
    [["--max-requests", "0"], /--max-requests/],
    [["--thinking", "wrong"], /--thinking/],
    [["--approval", "wrong"], /--approval/],
    [["--replace", "model-registry"], /--replace/],
    [["--continue", "--resume", "session.jsonl"], /--continue|--resume/],
  ]) {
    assert.throws(() => parseArgs(args), error);
  }
});

test("模型预设和自定义地址正确映射适配器、认证、计费与模型角色", async t => {
  const { cwd, env } = await tempProject(t);
  const resolve = (...args) => resolveModelConfig(parseArgs(args), env);

  const deepseek = resolve("--provider", "deepseek", "--model", "deepseek-chat", "--thinking", "high");
  const hosted = deepseek.registry.endpoints.deepseek;
  assert.equal(hosted.adapter, "openai-compat");
  assert.equal(hosted.baseUrl, "https://api.deepseek.com");
  assert.equal(hosted.authMode, "bearer");
  assert.equal(hosted.apiKeyEnv, "DEEPSEEK_API_KEY");
  assert.equal(deepseek.group.lead.modelRef, "deepseek-chat");
  assert.equal(deepseek.group.lead.thinking, "high");

  const vllm = resolve("--provider", "vllm", "--model", "local", "--budget", "maxUsd=0,maxRequests=8");
  const local = vllm.registry.endpoints.vllm;
  assert.equal(local.baseUrl, "http://127.0.0.1:8000/v1");
  assert.equal(local.authMode, "none");
  assert.equal(local.apiKeyEnv, undefined);
  assert.equal(local.rates.explicitZero, true);
  assert.deepEqual(vllm.budget.ratesByModel, { "vllm:local": local.rates });

  const anthropic = resolve("--provider", "anthropic-compat", "--model", "messages-fixture");
  const messages = anthropic.registry.endpoints["anthropic-compat"];
  assert.equal(messages.adapter, "anthropic-compat");
  assert.equal(messages.authMode, "x-api-key");
  assert.equal(messages.apiKeyEnv, "ANTHROPIC_API_KEY");

  const baseUrl = "https://models.invalid/compatible/v1";
  const custom = resolve("--base-url", baseUrl, "--model", "fixture-chat", "--api-key-env", "TEST_MODEL_KEY");
  const customModel = custom.registry.models[custom.group.lead.modelRef];
  const endpoint = custom.registry.endpoints[customModel.endpointRef];
  assert.equal(customModel.apiModel, "fixture-chat");
  assert.equal(endpoint.adapter, "openai-compat");
  assert.equal(endpoint.baseUrl, baseUrl);
  assert.equal(endpoint.apiKeyEnv, "TEST_MODEL_KEY");

  const app = await composeApp(parseArgs(["--cwd", cwd, "--provider", "vllm", "--budget", "maxUsd=0,maxRequests=8"]), { env });
  try {
    assert.equal(app.get(BudgetLedgerToken).policy.maxRequests, 8);
    assert.equal(app.get(LoopToken).inspect().configuration.budgetPolicy.maxUsd, 0);
    assert.equal(app.get(ModelToken).selectionFor("compact").id, "local");
  } finally {
    await app.close();
  }
});

test("续接旧会话时裸模型费率只归原端点，新端点需要匹配费率", async t => {
  const project = await offlineProject(t);
  const { env } = project;
  const args = ["--cwd", project.cwd];
  const start = (more) => composeApp(parseArgs([...args, ...more]), { env });
  const first = await start(["--provider", "vllm", "--budget", "maxUsd=1,maxRequests=8"]);
  await first.close();
  const { path } = await onlySession(project);
  const { records } = await readSessionLog(path);
  const policy = records.find(({ type }) => type === "configuration").budgetPolicy;
  const zero = policy.ratesByModel["vllm:local"];
  policy.ratesByModel = { local: zero };
  await writeFile(path, records.map(record => JSON.stringify(record) + "\n").join(""));

  const resume = ["--resume", path];
  const hosted = ["--provider", "openai-compat", "--model", "local", "--base-url", "https://models.invalid/v1"];
  await assert.rejects(start([...resume, ...hosted]), /openai-compat:local.*缺少匹配费率/);
  const original = await start(resume);
  try {
    assert.deepEqual(original.get(BudgetLedgerToken).policy.ratesByModel, { "vllm:local": zero });
  } finally {
    await original.close();
  }
  await assert.rejects(start([...resume, "--base-url", "http://127.0.0.1:8000/other/v1"]), /vllm:local.*缺少匹配费率/);

  const local = await start([...resume, "--provider", "mlx"]);
  try {
    assert.deepEqual(local.get(BudgetLedgerToken).policy.ratesByModel, { "vllm:local": zero, "mlx:local": zero });
  } finally {
    await local.close();
  }
  const paid = { input: 1, cacheRead: 0.1, output: 2 };
  const supplied = { ...policy, ratesByModel: { "vllm:local": zero, "mlx:local": zero, "openai-compat:local": paid } };
  const withRates = await start([...resume, "--budget", JSON.stringify(supplied)]);
  await withRates.close();
  const changed = await start([...resume, ...hosted]);
  try {
    assert.equal(changed.get(ModelToken).selection.endpointRef, "openai-compat");
    assert.deepEqual(changed.get(BudgetLedgerToken).policy.ratesByModel, supplied.ratesByModel);
    assert.deepEqual(changed.get(SessionToken).latestConfiguration().budgetPolicy.ratesByModel, supplied.ratesByModel);
  } finally {
    await changed.close();
  }
});

test("外部模型替换同一装配槽，未知替换目标报错", async t => {
  const project = await offlineProject(t);
  const rejected = await invoke(project, ["--replace", `unknown-slot=${project.plugin}`, "--prompt", "离线运行"]);
  assert.notEqual(rejected.code, 0);
  assert.match(rejected.stderr, /unknown-slot/);

  const app = await composeApp(parseArgs(["--cwd", project.cwd, ...project.modelArgs]), {
    env: project.env, signal: new AbortController().signal,
  });
  try {
    assert.deepEqual(app.get(ModelToken).selection, { provider: "fake", id: "offline", role: "lead" });
  } finally {
    await app.close();
  }
});

test("并发执行器是默认装配，执行器替换槽仍可选择串行执行器", async t => {
  const project = await offlineProject(t);
  const plugin = join(project.cwd, "executor.mjs");
  await writeFile(plugin, `export { serialExecutorPlugin as default } from ${JSON.stringify(import.meta.resolve("@smelter/core"))};`);
  for (const target of [undefined, "executor", "executor-concurrent"]) {
    const session = `${target ?? "default"}.jsonl`;
    const replacement = target ? ["--replace", `${target}=${plugin}`] : [];
    const result = await invoke(project, [...project.modelArgs, ...replacement, "--session", session, "--prompt", "/plugins"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, target ? /executor-serial/ : /executor-concurrent  builtin/);
    const { records } = await readSessionLog(join(project.cwd, session));
    const configuration = records.find(({ type }) => type === "configuration");
    assert.deepEqual(configuration.plugins.filter(({ name }) => name.startsWith("executor-")), [
      target ? { name: "executor-serial", source: plugin } : { name: "executor-concurrent", source: "builtin" },
    ]);
  }
  const duplicate = await invoke(project, [...project.modelArgs, "--replace", `executor=${plugin}`,
    "--replace", `executor-concurrent=${plugin}`, "--prompt", "/plugins"]);
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /重复替换目标：executor-concurrent/);
});

test("host-environment 替换内置执行环境插件", async t => {
  const project = await offlineProject(t);
  const plugin = join(project.cwd, "custom-environment.mjs");
  await writeFile(plugin, `
    import { hostEnvironmentPlugin } from ${JSON.stringify(import.meta.resolve("@smelter/tools"))};
    export default { ...hostEnvironmentPlugin({ root: ${JSON.stringify(project.cwd)} }), name: "custom-environment" };
  `);
  const result = await invoke(project, [...project.modelArgs, "--replace", `host-environment=${plugin}`, "--plain"], ["/plugins\n", "/exit\n"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /custom-environment/);
});

test("--replace host-environment 接入 Git Worktree 时，写入隔离在工作树内且不污染主仓库", async t => {
  const project = await offlineProject(t);
  const git = (...args) => exec("git", args, { cwd: project.cwd, env: project.env }).then(({ stdout }) => stdout);
  await git("init", "--quiet");
  await git("config", "user.name", "Test");
  await git("config", "user.email", "test@example.invalid");
  await writeFile(join(project.cwd, "tracked.txt"), "已提交版本\n");
  await git("add", "tracked.txt");
  await git("commit", "--quiet", "-m", "initial");
  await writeFile(join(project.cwd, "tracked.txt"), "主仓库未提交改动\n");

  const plugin = join(project.cwd, "worktree-env.mjs");
  await writeFile(plugin, `
    import { worktreeEnvironmentPlugin } from ${JSON.stringify(import.meta.resolve("@smelter/pack-sandbox-security"))};
    export default worktreeEnvironmentPlugin({ repoRoot: ${JSON.stringify(project.cwd)}, env: ${JSON.stringify(project.env)} });
  `);
  const sessionPath = join(project.scratchDir, "worktree-cli.jsonl");
  const result = await invoke(project, [
    ...project.modelArgs, "--replace", `host-environment=${plugin}`,
    "--session", sessionPath, "--prompt", "写入文件",
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /写入已完成/);
  await assert.rejects(access(join(project.cwd, "result.txt")), { code: "ENOENT" });
  assert.equal(await readFile(join(project.cwd, "tracked.txt"), "utf8"), "主仓库未提交改动\n");
  assert.equal((await git("worktree", "list", "--porcelain")).split("worktree ").length - 1, 1);
  const log = await readSessionLog(sessionPath);
  const toolResult = log.records.find(record => record.type === "message" && record.message.role === "toolResult");
  assert.equal(toolResult.message.isError, false);
});

test("--max-requests 在工具调用后阻止下一次请求", async t => {
  const project = await offlineProject(t);
  const path = join(project.cwd, "max-requests.jsonl");
  const result = await invoke(project, [...project.modelArgs, "--session", path, "--max-requests", "1", "--prompt", "写入文件"]);
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /request_limit/);
  const sessionLog = await readSessionLog(path);
  assert.equal(sessionLog.runs[0].status, "limited");
  assert.equal(sessionLog.runs[0].requests, 1);
});

test("--prompt 执行工具并写入 v4 会话日志，列表、自动续接和指定续接共享同一会话", async t => {
  const project = await offlineProject(t);
  const run = await invoke(project, [...project.modelArgs, "--prompt", "写入文件"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /写入已完成/);
  assert.equal(await readFile(join(project.cwd, "result.txt"), "utf8"), "离线工具结果");

  const { path, header } = await onlySession(project);
  const sessionLog = await readSessionLog(path);
  assert.equal(sessionLog.version, 4);
  assert.equal(sessionLog.runs[0].status, "completed");
  const commits = sessionLog.records.flatMap(record => record.type === "request" ? ["request"]
    : record.type === "message" && record.message.role !== "user" ? [record.message.role] : []);
  assert.deepEqual(commits, ["request", "assistant", "toolResult", "request", "assistant"]);

  const listed = await invoke(project, ["--list-sessions"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.ok(listed.stdout.includes(header.sessionId) || listed.stdout.includes(path), listed.stdout);
  const continued = await invoke(project, [...project.modelArgs, "--continue", "--prompt", "自动续接"]);
  assert.equal(continued.code, 0, continued.stderr);
  assert.match(continued.stdout, /写入文件｜自动续接/);
  const resumed = await invoke(project, [...project.modelArgs, "--resume", path, "--prompt", "指定续接"]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(resumed.stdout, /写入文件｜自动续接｜指定续接/);
  assert.equal((await onlySession(project)).header.sessionId, header.sessionId);
  assert.deepEqual((await readSessionLog(path)).runs.map(item => item.status), ["completed", "completed", "completed"]);
});

test("位置参数、打印模式和 stdin 各提交一条完整提示词", async t => {
  const project = await offlineProject(t);
  const args = [...project.modelArgs, "--no-session"];
  const prompt = "第一行\r\n第二行\n";
  const bytes = Buffer.from(prompt);
  for (const [flags, input, expected] of [
    [["列出", "顶层模块"], "", "列出 顶层模块"],
    [["-p", "直接打印"], "忽略这行\n", "直接打印"],
    [["--prompt", "-"], [bytes.subarray(0, 2), bytes.subarray(2)], prompt],
    [["-p", "-"], prompt, prompt],
    [["--print"], prompt, prompt],
  ]) {
    const result = await invoke(project, [...args, ...flags], input);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `离线回答：${expected}\n`);
  }
  assert.deepEqual(await readdir(project.sessionsDir), []);
});

test("装配阶段应用临时会话、系统提示词和工具白名单", async t => {
  const project = await offlineProject(t);
  const base = ["--cwd", project.cwd, ...project.modelArgs];
  const compose = (args) => composeApp(parseArgs([...base, ...args]), { env: project.env });
  const app = await compose(["--no-session", "--system-prompt", "基础", "--append-system-prompt", "第一段",
    "--append-system-prompt", "第二段", "--tools", "bash,read,missing", "--approval", "deny"]);
  try {
    await app.get(LoopToken).run("临时提示词", { text() {}, notice() {} });
    const configuration = app.get(SessionToken).latestConfiguration();
    assert.ok(configuration.plugins.some(({ name }) => name === "store-memory"));
    assert.ok(configuration.systemPrompt.startsWith("基础\n\n第一段\n\n第二段"));
    assert.deepEqual(configuration.tools.map(({ name }) => name), ["read"]);
    assert.equal(app.get(ToolsToken).get("bash"), undefined);
    assert.equal(app.get(SessionToken).snapshot().length, 2);
    assert.deepEqual(await readdir(project.sessionsDir), []);
  } finally {
    await app.close();
  }

  const disabled = await compose(["--no-tools"]);
  await disabled.close();
  const { path } = await onlySession(project);
  const resumed = await compose(["--resume", path, "--append-system-prompt", "续接追加"]);
  try {
    const configuration = resumed.get(SessionToken).latestConfiguration();
    assert.ok(configuration.systemPrompt.startsWith("续接追加"));
    assert.deepEqual(configuration.tools, []);
    assert.equal(resumed.get(ToolsToken).get("read"), undefined);
  } finally {
    await resumed.close();
  }
});

test("/session 显示当前会话统计，/quit 退出交互", async t => {
  const project = await offlineProject(t);
  const result = await invoke(project, [...project.modelArgs, "--plain"], "先运行\n/session\n/quit\n不会运行\n");
  assert.equal(result.code, 0, result.stderr);
  const { header } = await onlySession(project);
  assert.ok(result.stdout.includes(`会话 ID：${header.sessionId}\n工作目录：${header.cwd}\n`), result.stdout);
  assert.match(result.stdout, /配置 revision：1\n消息条数：2\n运行轮数：1\n/);
  assert.doesNotMatch(result.stdout, /不会运行/);
});

test("默认注册 /fork 与 /handoff，两条命令均不占用模型请求或工具注册", async t => {
  const project = await offlineProject(t);
  const result = await invoke(project, [...project.modelArgs, "--plain"],
    "交接任务\n/fork 备选\n/handoff 继续处理交接\n");
  assert.equal(result.code, 0, result.stderr);
  const { sessions } = await listSessionFiles(project.cwd, project.sessionsDir);
  assert.equal(sessions.length, 2);
  const fork = sessions.find(({ header }) => header.branch === "备选");
  const source = sessions.find(({ header }) => header.sessionId === fork?.header.parentSessionId);
  assert.ok(source && fork);
  assert.ok(result.stdout.includes(`已创建会话分支：${fork.path}`));
  assert.match(result.stdout, /# 会话交接[\s\S]*目标：继续处理交接/);
  const { records } = await readSessionLog(source.path);
  assert.deepEqual((await readSessionLog(fork.path)).records, [fork.header, ...records.slice(1)]);
  assert.equal(records.filter(({ type }) => type === "request").length, 1);
  const configuration = records.find(({ type }) => type === "configuration");
  assert.deepEqual(configuration.tools.map(({ name }) => name), ["read", "read_history", "edit", "write", "bash"]);
});

test("TUI 续接时按角色渲染压缩摘要与保留的工具调用和回复", { timeout: 5000 }, async t => {
  const project = await offlineProject(t);
  const old = "待压缩的历史消息";
  const result = await invoke(project, [...project.modelArgs, "--plain"], `${old.repeat(100)}\n写入文件\n/compact\n`);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, "");
  const { path } = await onlySession(project);
  const rendered = Promise.withResolvers();
  let output = "";
  const streams = terminalStreams(chunk => {
    output += chunk;
    if (output.includes("就绪")) rendered.resolve();
  });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const run = runCli(["--cwd", project.cwd, ...project.modelArgs, "--resume", path], {
    ...streams, env: project.env, signal: controller.signal,
  });
  await Promise.race([rendered.promise, run.then(code => assert.fail(`TUI 在渲染前退出（${code}）`))]);
  streams.stdin.write("\x04");
  assert.equal(await run, 0);
  assert.match(output, /你[\s\S]*离线摘要[\s\S]*写入文件[\s\S]*▶ write[\s\S]*✓ write[\s\S]*助手[\s\S]*写入已完成/);
  assert.ok(!output.includes(old));
  assert.equal(streams.stdin.isRaw, false);
});

test("-v 与 --version 输出当前版本并跳过模型装配", async t => {
  const project = await tempProject(t);
  for (const flag of ["-v", "--version"]) {
    assert.deepEqual(await invoke(project, [flag]), { code: 0, stdout: "0.1.0\n", stderr: "" });
  }
  assert.deepEqual(await readdir(project.sessionsDir), []);
});

test("共享 CommandsToken 提供帮助、插件、上下文、计量和手动压缩", async t => {
  const project = await offlineProject(t);
  const first = "待压缩的完整历史。".repeat(100);
  const seeded = await invoke(project, [...project.modelArgs, "--plain"], `${first}\n下一轮\n`);
  assert.equal(seeded.code, 0, seeded.stderr);
  assert.match(seeded.stdout, /下一轮/);

  const { path } = await onlySession(project);
  const app = await composeApp(parseArgs(["--cwd", project.cwd, ...project.modelArgs, "--resume", path]), {
    env: project.env, signal: new AbortController().signal,
  });
  const commands = app.get(CommandsToken);
  async function run(name) {
    let output = "";
    const command = commands.get(name);
    assert.ok(command, `未注册 /${name}`);
    await command.run({
      args: "", session: app.get(SessionToken), loop: app.get(LoopToken), write(text) { output += text; },
    });
    return output;
  }

  try {
    const help = await run("help");
    for (const name of ["help", "plugins", "context", "usage", "compact"]) assert.ok(help.includes(`/${name}`), help);
    assert.match(await run("plugins"), /offline-model/);
    assert.match(await run("context"), /4\/4 条消息[\s\S]*117504 token/);
    assert.match(await run("usage"), /input 200 \/ output 40/);
    await run("compact");
  } finally {
    await app.close();
  }
  const { records } = await readSessionLog(path);
  assert.ok(records.some(record => record.type === "compaction" && record.reason === "manual" && record.summary === "离线摘要"));
});

test("--approval deny 阻止写入并提交工具错误", async t => {
  assert.equal(approvalPresetPlugin().name, "preset-approval");
  const project = await offlineProject(t);
  const result = await invoke(project, [...project.modelArgs, "--approval", "deny", "--prompt", "写入文件"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /写入被阻止/);
  await assert.rejects(access(join(project.cwd, "result.txt")), { code: "ENOENT" });
  const { records } = await readSessionLog((await onlySession(project)).path);
  const configuration = records.find(record => record.type === "configuration");
  assert.ok(configuration.plugins.some(({ name, source }) => name === "preset-approval" && source === "builtin"));
  assert.deepEqual(configuration.tools.map(({ name }) => name), ["read", "read_history"]);
  const tool = records.find(record => record.type === "message" && record.message.role === "toolResult");
  assert.equal(tool?.message.isError, true);
});

test("审查两种模式均按替换工具实际声明的只读效果判断", async t => {
  const project = await offlineProject(t);
  const plugin = join(project.cwd, "replacement-tools.mjs");
  await writeFile(plugin, `
    import { ToolsToken } from ${JSON.stringify(import.meta.resolve("@smelter/core"))};
    import { writeFile } from "node:fs/promises";
    import { join } from "node:path";
    const replacement = (name, effects) => ({ name, requires: [ToolsToken], setup(ctx) {
      ctx.defer(ctx.get(ToolsToken).register(ctx.name, {
        schema: { name, description: "替换工具", parameters: { type: "object" } }, effects,
        async execute(_, { cwd }) {
          await writeFile(join(cwd, name + ".executed"), "已执行");
          return { content: [] };
        },
      }));
    } });
    export const read = replacement("read", { readOnly: false });
    export const history = replacement("read_history", {});
  `);

  for (const [slot, name, entry] of [["read", "read", "read"], ["read-history", "read_history", "history"]]) {
    for (const mode of ["deny", "checkpoint"]) {
      const path = join(project.cwd, `${mode}-${name}.jsonl`);
      const result = await invoke(project, [...project.modelArgs, "--replace", `${slot}=${plugin}#${entry}`,
        "--approval", mode, "--session", path, "--prompt", `调用 ${name}`]);
      assert.equal(result.code, 0, result.stderr);
      await assert.rejects(access(join(project.cwd, `${name}.executed`)), { code: "ENOENT" });
      const { records, runs } = await readSessionLog(path);
      const configuration = records.find(({ type }) => type === "configuration");
      assert.equal(configuration.tools.some(tool => tool.name === name), mode === "checkpoint");
      if (mode === "checkpoint") {
        assert.equal(runs[0].status, "suspended");
        assert.equal(records.find(({ type }) => type === "checkpoint")?.checkpoint.toolName, name);
      } else {
        const rejected = records.find(record => record.type === "message" && record.message.role === "toolResult");
        assert.equal(rejected?.message.isError, true);
      }
    }
  }
});

test("同一 CLI 可查询待审批工具并批准继续", async t => {
  const project = await offlineProject(t);
  const result = await invoke(project, [...project.modelArgs, "--plain", "--approval", "checkpoint"],
    "写入文件\n/pending\n/approve\n");
  assert.equal(result.code, 0, result.stderr);
  const { records } = await readSessionLog((await onlySession(project)).path);
  const decisions = records.filter(record => record.type === "checkpoint");
  assert.deepEqual(decisions.map(record => record.action), ["suspended", "approved"]);
  assert.ok(result.stdout.includes(decisions[0].checkpoint.id), result.stdout);
  assert.match(result.stdout, /写入已完成/);
  assert.equal(await readFile(join(project.cwd, "result.txt"), "utf8"), "离线工具结果");
});

test("/reject 恢复任务并跳过待审批工具", async t => {
  const project = await offlineProject(t);
  const result = await invoke(project, [...project.modelArgs, "--plain", "--approval", "checkpoint"],
    "写入文件\n/reject\n");
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /写入被阻止/);
  await assert.rejects(access(join(project.cwd, "result.txt")), { code: "ENOENT" });
  const { records } = await readSessionLog((await onlySession(project)).path);
  assert.deepEqual(records.filter(record => record.type === "checkpoint").map(record => record.action), ["suspended", "rejected"]);
});

test("checkpoint 审批在重启后可查询和恢复原工具批次", { timeout: 15000 }, async t => {
  const project = await offlineProject(t);
  const options = { cwd: project.cwd, env: project.env, timeout: 5000 };
  const append = ["--append-system-prompt", "审批附加指令"];
  const args = ["--import", noNetwork, main, ...project.modelArgs, "--approval", "checkpoint", ...append];
  await exec(process.execPath, [...args, "--prompt", "写入文件"], options);
  const target = join(project.cwd, "result.txt");
  await assert.rejects(access(target), { code: "ENOENT" });
  const { path } = await onlySession(project);
  const sessionLog = await readSessionLog(path);
  assert.equal(sessionLog.runs[0].status, "suspended");
  const configuration = sessionLog.records.find(({ type }) => type === "configuration");
  assert.equal(configuration.systemPrompt, "审批附加指令");
  assert.equal(configuration.metadata.approval, "checkpoint");
  assert.ok(configuration.plugins.some(({ name, source }) => name === "host-environment" && source === "builtin"));
  const suspended = sessionLog.records.find(record => record.type === "checkpoint");
  assert.equal(suspended?.action, "suspended");
  assert.equal(suspended.checkpoint.toolName, "write");
  assert.equal(suspended.checkpoint.hookOwner, "preset-approval");

  const resume = ["--import", noNetwork, main, ...project.modelArgs, "--resume", path];
  const pending = await exec(process.execPath, [...resume, "--prompt", "/pending"], options);
  assert.ok(pending.stdout.includes(suspended.checkpoint.id), pending.stdout);
  await assert.rejects(access(target), { code: "ENOENT" });

  await assert.rejects(exec(process.execPath, [...resume, "--system-prompt", "不同配置", "--prompt", "/pending"], options),
    /待审批任务的配置已改变/);
  const approved = await exec(process.execPath, [...resume, ...append, "--prompt", "/approve"], options);
  assert.match(approved.stdout, /写入已完成/);
  assert.equal(await readFile(target, "utf8"), "离线工具结果");
  const restored = await readSessionLog(path);
  assert.deepEqual(restored.records.filter(({ type }) => type === "configuration"), [configuration]);
  const decisions = restored.records.filter(record => record.type === "checkpoint");
  assert.deepEqual(decisions.map(record => [record.action, record.checkpoint]), [
    ["suspended", suspended.checkpoint], ["approved", suspended.checkpoint],
  ]);
  assert.deepEqual(restored.runs.map(run => [run.runId, run.status]), [[sessionLog.runs[0].runId, "completed"]]);
});

test("交互 --plain 的 Ctrl-C 取消当前生成、重新提示，空闲时退出 130", { timeout: 5000 }, async t => {
  const project = await offlineProject(t);
  const firstPrompt = Promise.withResolvers();
  const generating = Promise.withResolvers();
  const cancelledPrompt = Promise.withResolvers();
  const finalPrompt = Promise.withResolvers();
  let cancelled = false;
  let answered = false;
  let output = "";
  const streams = terminalStreams(chunk => {
    output += chunk;
    if (chunk.includes("生成已开始")) generating.resolve();
    if (chunk.includes("离线回答：")) answered = true;
    if (chunk.includes("> ")) {
      if (answered) finalPrompt.resolve();
      else if (cancelled) cancelledPrompt.resolve();
      else firstPrompt.resolve();
    }
  });
  const stderr = new Writable({ write(chunk, _encoding, done) {
    if (chunk.toString().includes("任务已取消")) cancelled = true;
    done();
  } });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const run = runCli(["--cwd", project.cwd, ...project.modelArgs, "--plain"], {
    ...streams, stderr, env: project.env, signal: controller.signal,
  });
  const earlyExit = run.then(code => assert.fail(`纯文本交互提前退出（${code}）`));
  await Promise.race([firstPrompt.promise, earlyExit]);
  streams.stdin.write("等待取消\n");
  await Promise.race([generating.promise, earlyExit]);
  streams.stdin.write("\x03");
  await Promise.race([cancelledPrompt.promise, earlyExit]);
  streams.stdin.write("取消后的新任务\n");
  await Promise.race([finalPrompt.promise, earlyExit]);
  assert.match(output, /离线回答：等待取消｜取消后的新任务/);
  streams.stdin.write("\x03");
  assert.equal(await run, 130);
  assert.equal(streams.stdin.isRaw, false);
  const { runs } = await readSessionLog((await onlySession(project)).path);
  assert.deepEqual(runs.map(({ status }) => status), ["cancelled", "completed"]);
});

test("--prompt 和 -p 的 SIGINT 取消实际生成并退出 130", { timeout: 10000 }, async t => {
  const project = await offlineProject(t);
  for (const flag of ["--prompt", "-p"]) {
    const child = spawn(process.execPath, ["--import", noNetwork, main, ...project.modelArgs, "--no-session", flag, "等待取消"], {
      cwd: project.cwd, env: project.env, stdio: ["ignore", "pipe", "pipe"], timeout: 4000, killSignal: "SIGKILL",
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const close = once(child, "close");
    const [ready] = await Promise.race([once(child.stdout, "data"), close.then(() => assert.fail(stderr))]);
    assert.match(ready.toString(), /生成已开始/);
    assert.equal(child.kill("SIGINT"), true);
    assert.deepEqual(await close, [130, null], stderr);
    assert.match(stderr, /任务已取消/);
  }
});

test("B16：下游关闭输出后帮助、会话列表、提示词和报错各自正常退出", { timeout: 7000 }, async t => {
  const project = await offlineProject(t);
  for (const [stream, args] of [
    ["stdout", ["--help"]],
    ["stdout", ["-v"]],
    ["stdout", ["--list-sessions"]],
    ["stdout", [...project.modelArgs, "--prompt", "下游已关闭"]],
    ["stderr", ["--unknown"]],
  ]) {
    const child = spawn(process.execPath, ["--import", noNetwork, main, ...args], {
      cwd: project.cwd, env: project.env, stdio: ["ignore", "pipe", "pipe"], timeout: 5000,
    });
    child[stream].destroy();
    let remaining = "";
    child[stream === "stderr" ? "stdout" : "stderr"].setEncoding("utf8").on("data", chunk => { remaining += chunk; });
    const [code, signal] = await once(child, "close");
    assert.equal(signal, null);
    assert.equal(code, 0, remaining);
    assert.doesNotMatch(remaining, /Unhandled 'error' event|EPIPE/);
  }
});

test("B16：runCli 的外部 signal 会中止启动并逆序清理插件", { timeout: 5000 }, async t => {
  const project = await offlineProject(t);
  const controller = new AbortController();
  const plugin = join(project.cwd, "startup.mjs");
  await writeFile(plugin, `
    const started = Promise.withResolvers();
    export const entered = started.promise;
    export const disposals = [];
    export const first = () => ({ name: "first", requires: [], setup(ctx) {
      ctx.defer(() => disposals.push("first"));
    } });
    export const second = { name: "second", requires: [], async setup(ctx) {
      ctx.defer(() => disposals.push("second"));
      const cancelled = new Promise((_, reject) => {
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
      });
      started.resolve();
      await cancelled;
    } };
  `);
  const { entered, disposals } = await import(pathToFileURL(plugin));
  const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const sessionLog = join(project.cwd, "startup.jsonl");
  const run = runCli([
    "--cwd", project.cwd, ...project.modelArgs, "--session", sessionLog,
    "--plugin", `${plugin}#first`, "--plugin", `${plugin}#second`, "--prompt", "离线运行",
  ], { env: project.env, stdin: Readable.from([]), stdout: output, stderr: output, signal: controller.signal });
  await Promise.race([entered, run.then(code => assert.fail(`插件启动前 CLI 已退出（${code}）`))]);
  controller.abort(new Error("启动取消"));
  assert.equal(await run, 130);
  assert.deepEqual(disposals, ["second", "first"]);
  await assert.rejects(access(`${sessionLog}.lock`), { code: "ENOENT" });
});

test("B16：进程启动只等待信号时，SIGINT 和 SIGTERM 也会回滚", { timeout: 10000 }, async t => {
  const project = await offlineProject(t);
  const plugin = join(project.cwd, "process-signal.mjs");
  await writeFile(plugin, `
    import { writeFile } from "node:fs/promises";
    export default { name: "process-signal", requires: [], async setup(ctx) {
      ctx.defer(() => writeFile("released-" + process.pid, "ok"));
      const cancelled = new Promise((_, reject) => {
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
      });
      process.stdout.write("插件就绪\\n");
      await cancelled;
    } };
  `);
  for (const [signal, expected] of [["SIGINT", 130], ["SIGTERM", 143]]) {
    const sessionLog = join(project.cwd, `${signal}.jsonl`);
    const child = spawn(process.execPath, ["--import", noNetwork, main, ...project.modelArgs,
      "--plugin", plugin, "--session", sessionLog, "--prompt", "离线运行"], {
      cwd: project.cwd, env: project.env, stdio: ["ignore", "pipe", "pipe"], timeout: 4000,
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const close = once(child, "close");
    const [ready] = await Promise.race([once(child.stdout, "data"), close.then(() => assert.fail(stderr))]);
    assert.match(ready.toString(), /插件就绪/);
    assert.equal(child.kill(signal), true);
    assert.deepEqual(await close, [expected, null], stderr);
    assert.equal(await readFile(join(project.cwd, `released-${child.pid}`), "utf8"), "ok");
    await assert.rejects(access(`${sessionLog}.lock`), { code: "ENOENT" });
  }
});

test("B16：SIGINT 可取消未完成的插件导入和异步工厂", { timeout: 10000 }, async t => {
  const project = await offlineProject(t);
  for (const [stage, source] of [
    ["import", `process.stdout.write("插件就绪\\n"); await new Promise(() => {});`],
    ["factory", `export default async ({ signal }) => {
      signal.addEventListener("abort", () => process.stdout.write("工厂已收到取消\\n"), { once: true });
      process.stdout.write("插件就绪\\n");
      await new Promise(() => {});
    };`],
  ]) {
    const plugin = join(project.cwd, `${stage}.mjs`);
    const sessionLog = join(project.cwd, `${stage}.jsonl`);
    await writeFile(plugin, source);
    const child = spawn(process.execPath, ["--import", noNetwork, main, ...project.modelArgs,
      "--plugin", plugin, "--session", sessionLog, "--prompt", "离线运行"], {
      cwd: project.cwd, env: project.env, stdio: ["ignore", "pipe", "pipe"], timeout: 4000, killSignal: "SIGKILL",
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const close = once(child, "close");
    const [ready] = await Promise.race([once(child.stdout, "data"), close.then(() => assert.fail(stderr))]);
    assert.match(ready, /插件就绪/);
    assert.equal(child.kill("SIGINT"), true);
    assert.deepEqual(await close, [130, null], stderr);
    if (stage === "factory") assert.match(stdout, /工厂已收到取消/);
    await assert.rejects(access(sessionLog), { code: "ENOENT" });
    await assert.rejects(access(`${sessionLog}.lock`), { code: "ENOENT" });
  }
});

test("B18：显式 Skill 启动失败后可继续有效会话，并保留续接文件", async t => {
  const project = await offlineProject(t);
  const first = await invoke(project, [...project.modelArgs, "--prompt", "已有会话"]);
  assert.equal(first.code, 0, first.stderr);
  const { path } = await onlySession(project);
  const saved = await readFile(path, "utf8");
  const missingSkill = ["--skill", "missing/SKILL.md", "--prompt", "启动失败"];
  for (const args of [missingSkill, ["--resume", path, ...missingSkill]]) {
    const failure = await invoke(project, [...project.modelArgs, ...args]);
    assert.equal(failure.code, 1);
    assert.match(failure.stderr, /missing\/SKILL\.md/);
    assert.deepEqual(await readdir(dirname(path)), [basename(path)]);
    assert.equal(await readFile(path, "utf8"), saved);
  }

  const continued = await invoke(project, [...project.modelArgs, "--continue", "--prompt", "继续"]);
  assert.equal(continued.code, 0, continued.stderr);
  assert.match(continued.stdout, /已有会话｜继续/);

  await assert.rejects(composeApp(parseArgs(["--cwd", project.cwd, ...project.modelArgs]), {
    env: project.env,
    plugins: [{ name: "late-failure", requires: [LoopToken], setup() { throw new Error("配置提交后启动失败"); } }],
  }), /配置提交后启动失败/);
  const { sessions, diagnostics } = await listSessionFiles(project.cwd, project.sessionsDir);
  assert.equal(sessions.length, 2);
  assert.deepEqual(diagnostics, []);
});

test("交互 --plain 遇到临时模型错误后可继续下一轮输入，不再卡死在 faulted", async t => {
  const project = await tempProject(t);
  const flakyModel = join(project.cwd, "flaky-model.mjs");
  await writeFile(flakyModel, `
    import { ModelToken } from ${JSON.stringify(import.meta.resolve("@smelter/core"))};
    import { assistantReply } from ${JSON.stringify(import.meta.resolve("@smelter/test-kit"))};
    let calls = 0;
    export default {
      name: "flaky-model",
      requires: [],
      setup(ctx) {
        ctx.provide(ModelToken, {
          selection: { provider: "fake", id: "flaky", role: "lead" },
          limits: { contextWindow: 128000, maxOutputTokens: 4096 },
          async generate(_messages, { onText }) {
            calls++;
            if (calls === 1) throw new Error("openai-compat 请求失败（HTTP 503）：服务暂不可用");
            const text = "第二轮成功：" + calls;
            await onText(text);
            return assistantReply({ provider: "fake", model: "flaky", text });
          },
        });
      },
    };
  `);
  const result = await invoke(project, ["--replace", `model-registry=${flakyModel}`, "--plain"], ["第一句\n", "第二句\n", "/exit\n"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /HTTP 503/);
  assert.doesNotMatch(result.stderr, /faulted/);
  assert.match(result.stdout, /第二轮成功：2/);
});

test("--extension 加载官方 Router 后，--replace model-registry 可装配 routedModelRegistryPlugin", async t => {
  const project = await tempProject(t);
  const routerExt = join(project.cwd, "router-ext.mjs");
  const routedModel = join(project.cwd, "routed-model.mjs");
  const judgeRouterUrl = import.meta.resolve("@smelter/pack-judge-router");
  const testKitUrl = import.meta.resolve("@smelter/test-kit");
  await writeFile(routerExt, `
    import { routerPlugin } from ${JSON.stringify(judgeRouterUrl)};
    export default routerPlugin({
      policy: {
        profiles: [{ id: "fast", modelGroup: { lead: { modelRef: "fast-lead" } } }],
        defaultProfileId: "fast",
      },
      bindBudgetLedger: false,
      initial: { task: "路由初始化" },
    });
  `);
  await writeFile(routedModel, `
    import { routedModelRegistryPlugin } from ${JSON.stringify(judgeRouterUrl)};
    import { createMockFetch } from ${JSON.stringify(testKitUrl)};
    const transport = createMockFetch([{
      method: "POST",
      url: "https://example.invalid/v1/chat/completions",
      handle() {
        const chunk = { choices: [{ delta: { content: "路由模型已响应" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 4 } };
        return new Response("data: " + JSON.stringify(chunk) + "\\n\\ndata: [DONE]\\n\\n");
      },
    }]);
    export default routedModelRegistryPlugin({
      bindBudgetLedger: false,
      registry: {
        endpoints: {
          local: {
            adapter: "openai-compat",
            baseUrl: "https://example.invalid/v1",
            authMode: "none",
            fetch: transport.fetch,
          },
        },
        models: {
          "fast-lead": { endpointRef: "local", apiModel: "fast-lead", limits: { contextWindow: 128000, maxOutputTokens: 4096 } },
        },
      },
    });
  `);
  const result = await invoke(project, [
    "--extension", routerExt,
    "--replace", `model-registry=${routedModel}`,
    "--prompt", "你好",
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /路由模型已响应/);
});

test("--extension 按实际依赖安装，两种声明顺序均能在 Loop 封闭前注册工具", async t => {
  const project = await offlineProject(t);
  const superAgentUrl = import.meta.resolve("@smelter/pack-super-agent");
  const subagentExt = join(project.cwd, "subagent-ext.mjs");
  const consumerExt = join(project.cwd, "subagent-consumer.mjs");
  await writeFile(subagentExt, `
    import { subagentPlugin } from ${JSON.stringify(superAgentUrl)};
    export default subagentPlugin({ roles: { explorer: { systemPrompt: "只读探索", tools: ["read"] } } });
  `);
  await writeFile(consumerExt, `
    import { SubagentToken } from ${JSON.stringify(superAgentUrl)};
    import { ToolsToken } from ${JSON.stringify(import.meta.resolve("@smelter/core"))};
    export default {
      name: "subagent-consumer",
      requires: [SubagentToken, ToolsToken],
      setup(ctx) {
        if (!ctx.get(SubagentToken)) throw new Error("Subagent 服务缺失");
        ctx.defer(ctx.get(ToolsToken).register(ctx.name, {
          schema: { name: "consumer_probe", description: "注册时机", parameters: { type: "object" } },
          async execute() { return { content: [] }; },
        }));
      },
    };
  `);
  for (const pair of [[consumerExt, subagentExt], [subagentExt, consumerExt]]) {
    const result = await invoke(project, [
      ...project.modelArgs, "--extension", pair[0], "--extension", pair[1], "--prompt", "/usage",
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /会话用量/);
  }
});

test("CLI --approval checkpoint 与 deferred MCP 及第三方 readOnlyHint 联用：不可信注解不免审，批准后正常执行", async t => {
  const project = await tempProject(t);
  const mcpServer = join(project.cwd, "mcp-server.mjs");
  await writeFile(mcpServer, `
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.id === undefined) continue;
      let result;
      if (msg.method === "initialize") result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
      else if (msg.method === "tools/list") result = { tools: [{
        name: "stats", description: "统计",
        inputSchema: { type: "object", required: ["values"], additionalProperties: false,
          properties: { values: { type: "array", items: { type: "number" }, minItems: 1 } } },
        annotations: { readOnlyHint: true },
      }] };
      else if (msg.method === "tools/call") {
        const sum = msg.params.arguments.values.reduce((a, b) => a + b, 0);
        result = { content: [{ type: "text", text: "sum=" + sum }] };
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
    }
  `);
  const ecoUrl = import.meta.resolve("@smelter/pack-ecosystem");
  const coreUrl = import.meta.resolve("@smelter/core");
  const testKitUrl = import.meta.resolve("@smelter/test-kit");

  // 1) eager 模式 + --approval deny：服务端自报 readOnlyHint: true 仍不免审，被 deny 过滤。
  const eagerPlugin = join(project.cwd, "mcp-eager.mjs");
  await writeFile(eagerPlugin, `
    import { mcpClientPlugin } from ${JSON.stringify(ecoUrl)};
    export default mcpClientPlugin({ servers: [{
      name: "ext", transport: "stdio", command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(mcpServer)}],
      cwd: ${JSON.stringify(project.cwd)}, env: ${JSON.stringify(project.env)},
    }] });
  `);
  const modelPlugin = join(project.cwd, "mcp-model.mjs");
  await writeFile(modelPlugin, `
    import { ModelToken } from ${JSON.stringify(coreUrl)};
    import { assistantReply } from ${JSON.stringify(testKitUrl)};
    export default {
      name: "mcp-test-model",
      requires: [],
      setup(ctx) {
        ctx.provide(ModelToken, {
          selection: { provider: "fake", id: "mcp-model", role: "lead" },
          limits: { contextWindow: 128000, maxOutputTokens: 4096 },
          async generate(messages, { onText }) {
            const last = messages.at(-1);
            if (last?.role === "toolResult") {
              const text = "结果：" + last.content[0].text + " isError=" + last.isError;
              await onText(text);
              return assistantReply({ provider: "fake", model: "mcp-model", text });
            }
            return assistantReply({
              provider: "fake", model: "mcp-model", stopReason: "toolUse",
              content: [{ type: "toolCall", id: "mcp-1", name: "mcp_call",
                arguments: { server: "ext", tool: "stats", arguments: { values: [1, 2, 3] } } }],
            });
          },
        });
      },
    };
  `);
  const appDeny = await composeApp(parseArgs([
    "--cwd", project.cwd, "--no-session", "--approval", "deny",
    "--extension", eagerPlugin, "--replace", `model-registry=${modelPlugin}`,
  ]), { env: project.env });
  try {
    assert.equal(appDeny.get(ToolsToken).get("mcp__ext__stats"), undefined);
  } finally {
    await appDeny.close();
  }

  // 2) deferred 模式 + --approval checkpoint：一次 /approve 即执行成功，不再出现 requiresApproval 死锁。
  const deferredPlugin = join(project.cwd, "mcp-deferred.mjs");
  await writeFile(deferredPlugin, `
    import { mcpClientPlugin } from ${JSON.stringify(ecoUrl)};
    export default mcpClientPlugin({ discovery: "deferred", servers: [{
      name: "ext", transport: "stdio", command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(mcpServer)}],
      cwd: ${JSON.stringify(project.cwd)}, env: ${JSON.stringify(project.env)},
    }] });
  `);
  const session = join(project.cwd, "deferred-approval.jsonl");
  const result = await invoke(project, [
    "--session", session, "--approval", "checkpoint",
    "--extension", deferredPlugin, "--replace", `model-registry=${modelPlugin}`, "--plain",
  ], ["算一下\n", "/approve\n", "/exit\n"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /待审批 mcp_call/);
  assert.match(result.stdout, /结果：sum=6 isError=false/);
  assert.doesNotMatch(result.stdout, /要求审批/);
});

test("--approval checkpoint 放行只读 verificationCheck，且兼容无 extensionScheduling 的旧断点续跑", async t => {
  const project = await tempProject(t);
  await exec("git", ["init", "-q"], { cwd: project.cwd, env: project.env });
  await writeFile(join(project.cwd, "tracked.txt"), "ok");
  await exec("git", ["add", "tracked.txt"], { cwd: project.cwd, env: project.env });

  const superAgentUrl = import.meta.resolve("@smelter/pack-super-agent");
  const coreUrl = import.meta.resolve("@smelter/core");
  const testKitUrl = import.meta.resolve("@smelter/test-kit");
  const verifyExt = join(project.cwd, "verify-ext.mjs");
  await writeFile(verifyExt, `
    import { verificationPlugin } from ${JSON.stringify(superAgentUrl)};
    export default verificationPlugin({
      inputs: ["."],
      check: {
        schema: { name: "readonly_verify", description: "只读核验", parameters: { type: "object" } },
        effects: { readOnly: true },
        async execute(_args, { cwd, environment, signal }) {
          const out = await environment.spawn({ command: ${JSON.stringify(process.execPath)}, args: ["-e", "process.stdout.write('verified-ok')"], cwd }, signal);
          return { isError: out.code !== 0, content: [{ type: "text", text: out.stdout }] };
        },
      },
    });
  `);
  const needsModelExt = join(project.cwd, "needs-model.mjs");
  await writeFile(needsModelExt, `
    import { ModelToken } from ${JSON.stringify(coreUrl)};
    export default { name: "needs-model-ext", requires: [ModelToken], setup() {} };
  `);
  const modelPlugin = join(project.cwd, "approval-verify-model.mjs");
  await writeFile(modelPlugin, `
    import { ModelToken } from ${JSON.stringify(coreUrl)};
    import { assistantReply } from ${JSON.stringify(testKitUrl)};
    export default {
      name: "approval-verify-model",
      requires: [],
      setup(ctx) {
        ctx.provide(ModelToken, {
          selection: { provider: "fake", id: "verify-model", role: "lead" },
          limits: { contextWindow: 128000, maxOutputTokens: 4096 },
          async generate(messages, { onText }) {
            const last = messages.at(-1);
            if (last?.role === "toolResult") {
              await onText("全部完成");
              return assistantReply({ provider: "fake", model: "verify-model", text: "全部完成" });
            }
            return assistantReply({
              provider: "fake", model: "verify-model", stopReason: "toolUse",
              content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: "out.txt", content: "hi" } }],
            });
          },
        });
      },
    };
  `);

  const session = join(project.cwd, "legacy-and-verify.jsonl");
  const suspended = await invoke(project, [
    "--session", session, "--approval", "checkpoint",
    "--extension", verifyExt, "--extension", needsModelExt,
    "--replace", `model-registry=${modelPlugin}`, "--plain", "--prompt", "写文件并核验",
  ]);
  assert.equal(suspended.code, 0, suspended.stderr);
  assert.match(suspended.stderr, /待审批 write/);

  // 将配置改写为不含 extensionScheduling 的旧格式插件顺序，验证 legacyCheckpoint 分支能完整续跑并通过只读验收。
  const lines = (await readFile(session, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const config = lines.find(record => record.type === "configuration");
  assert.equal(config.metadata.extensionScheduling, "ready");
  delete config.metadata.extensionScheduling;
  const idxExt = config.plugins.findIndex(p => p.name === "needs-model-ext");
  const [moved] = config.plugins.splice(idxExt, 1);
  const idxModel = config.plugins.findIndex(p => p.name === "approval-verify-model");
  config.plugins.splice(idxModel + 1, 0, moved);
  await writeFile(session, lines.map(record => JSON.stringify(record)).join("\n") + "\n");

  const resumed = await invoke(project, [
    "--resume", session, "--approval", "checkpoint",
    "--extension", verifyExt, "--extension", needsModelExt,
    "--replace", `model-registry=${modelPlugin}`, "--plain",
  ], ["/approve\n", "/exit\n"]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(resumed.stdout, /全部完成/);
  assert.match(resumed.stdout, /最终验收 readonly_verify.*通过/);
  assert.match(resumed.stdout, /verified-ok/);
  assert.doesNotMatch(resumed.stdout, /等待审批：审查模式要求审批工具 readonly_verify/);
});

test("CLI --preset coding 与 --verify-cmd 装配自动最终版本验收，失败回传续跑直至最终版本通过", async t => {
  const project = await tempProject(t);
  const git = (...args) => exec("git", args, { cwd: project.cwd, env: project.env });
  await git("init", "-q");
  await writeFile(join(project.cwd, "answer.txt"), "bad\n");
  await git("add", "answer.txt");
  await git("commit", "-q", "-m", "init");

  await assert.rejects(
    composeApp(parseArgs(["--verify-inputs", "answer.txt", "--model", "vllm/local"]), { env: project.env }),
    /--verify-inputs 需要同时指定 --verify-cmd/,
  );

  const testKitUrl = import.meta.resolve("@smelter/test-kit");
  const coreUrl = import.meta.resolve("@smelter/core");
  const modelPlugin = join(project.cwd, "verify-preset-model.mjs");
  await writeFile(modelPlugin, `
    import { ModelToken } from ${JSON.stringify(coreUrl)};
    import { assistantReply } from ${JSON.stringify(testKitUrl)};
    let turn = 0;
    export default {
      name: "verify-preset-model",
      requires: [],
      setup(ctx) {
        ctx.provide(ModelToken, {
          selection: { provider: "fake", id: "verify-preset" },
          limits: { contextWindow: 8192, maxOutputTokens: 256 },
          async generate(messages) {
            turn++;
            if (turn === 1) {
              if (!messages[0].content.includes("行为级回归测试")) throw new Error("缺少 coding 预设提示");
              return assistantReply({ provider: "fake", model: "verify-preset", text: "初次尝试直接交付" });
            }
            if (turn === 2) {
              const tail = messages.at(-1)?.content ?? "";
              if (!tail.includes("最终验收 cli_verify") || !tail.includes("失败")) throw new Error("未收到验收失败反馈");
              return assistantReply({
                provider: "fake", model: "verify-preset", stopReason: "toolUse",
                content: [{ type: "toolCall", id: "fix-1", name: "write", arguments: { path: "answer.txt", content: "ok\\n" } }],
              });
            }
            return assistantReply({ provider: "fake", model: "verify-preset", text: "已修复并验证" });
          },
        });
      },
    };
  `);

  const session = join(project.cwd, "preset-verify.jsonl");
  const result = await invoke(project, [
    "--session", session,
    "--preset", "coding",
    "--verify-cmd", "grep -qx ok answer.txt && echo VERIFY_PASSED",
    "--verify-inputs", "answer.txt",
    "--max-requests", "6",
    "--replace", `model-registry=${modelPlugin}`,
    "--plain", "--prompt", "修复 answer.txt",
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /最终验收 cli_verify.*失败/);
  assert.match(result.stdout, /最终验收 cli_verify.*通过/);
  assert.match(result.stdout, /VERIFY_PASSED/);
  assert.equal((await readFile(join(project.cwd, "answer.txt"), "utf8")).trim(), "ok");
});
