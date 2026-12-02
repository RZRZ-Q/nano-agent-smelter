import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { ExecutionEnvironmentToken, ResourcesToken, ToolsToken, hooksPlugin, memoryStorePlugin, sessionPlugin, toolsPlugin, validateToolArguments } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { resourcesPlugin } from "../../resources/dist/index.js";
import { tempProject } from "../../test-kit/src/index.ts";
import { bashPlugin, editPlugin, hostEnvironmentPlugin, readPlugin, writePlugin } from "../dist/index.js";

async function setup(t, { withResources = false, bashOptions } = {}) {
  const project = await tempProject(t, "smelter-tools-");
  const app = await boot([
    toolsPlugin(),
    hostEnvironmentPlugin({ root: project.cwd, artifactsDir: project.scratchDir }),
    ...(withResources ? [memoryStorePlugin(), sessionPlugin({ cwd: project.cwd }), hooksPlugin(),
      resourcesPlugin({ userDir: join(project.home, ".smelter") })] : []),
    readPlugin({ withResources }), editPlugin(), writePlugin(), bashPlugin(bashOptions),
  ]);
  t.after(() => app.close());
  const tools = app.get(ToolsToken);
  const host = app.get(ExecutionEnvironmentToken);
  const environment = { ...host, spawn: (spec, signal) => host.spawn({ ...spec, env: project.env }, signal) };
  function run(name, args, signal = new AbortController().signal) {
    return tools.get(name).execute(args, {
      cwd: project.cwd, signal, environment, scope: { rootTaskId: "root", sessionId: "session", runId: "run", signal, environment },
    });
  }
  return { ...project, app, environment, tools, run };
}

const pageBody = (result) => result.content[0].text.slice(result.content[0].text.indexOf("\n") + 1);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function assertStopped(t, name, pid, env) {
  await t.test(name, (t) => {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    let state;
    try {
      state = execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat="], { env, encoding: "utf8", timeout: 1000 }).trim();
    } catch (error) {
      if (error.code === "EPERM" || error.code === "EACCES") {
        t.skip("当前环境禁止读取 POSIX 进程表");
        return;
      }
      if (error.status === 1 && !error.stderr) return;
      throw error;
    }
    // PID 可能仍由系统保留，但僵尸已无法继续执行或持有管道。
    assert.match(state, /^(Z|$)/, `逃逸进程 ${pid} 仍在运行`);
  });
}

async function cleanFixture(path) {
  const text = await readFile(path, "utf8").catch(() => "");
  if (!text) return;
  const { pid } = JSON.parse(text);
  if (!Number.isInteger(pid) || pid <= 1) return;
  try { process.kill(pid, "SIGKILL"); }
  catch (error) { if (error.code !== "ESRCH") throw error; }
}

test("read 流式定位大文件尾部，按 Unicode 码点续读跨 UTF-8 块的长行", async (t) => {
  const { cwd, tools, run } = await setup(t);
  assert.deepEqual(tools.get("read").effects, { readOnly: true, concurrencySafe: true });
  const prefix = `${"x".repeat(80)}\n`.repeat(24_000);
  await writeFile(join(cwd, "large.txt"), `${prefix}第一行\n第二行\n第三行`);
  const lines = await run("read", { path: "large.txt", start_line: 24_001, max_lines: 2, line_numbers: true });
  assert.equal(pageBody(lines), "24001: 第一行\n24002: 第二行");
  assert.deepEqual(lines.details, { next_start_line: 24_003, next_start_column: 1 });

  const longText = `${"🙂".repeat(33 * 1024)}終`;
  await writeFile(join(cwd, "long.txt"), `${"x".repeat(64 * 1024 - 1)}${longText}`);
  let startColumn = 64 * 1024;
  let collected = "";
  while (true) {
    const page = await run("read", { path: "long.txt", start_line: 1, start_column: startColumn });
    assert.ok(Buffer.byteLength(page.content[0].text) <= 32 * 1024);
    const body = pageBody(page);
    collected += body;
    if (!page.details) break;
    assert.equal(page.details.next_start_line, 1);
    assert.ok(body.length > 0);
    assert.equal(page.details.next_start_column, startColumn + [...body].length);
    startColumn = page.details.next_start_column;
  }
  assert.equal(collected, longText);
  await assert.rejects(run("read", { path: "." }), /普通文件/);
  await writeFile(join(cwd, "bad.txt"), Buffer.from([65, 0, 66]));
  await assert.rejects(run("read", { path: "bad.txt" }), /NUL/);
});

test("read 接受 Pi 的 offset 和 limit，并检查与原参数的冲突", async (t) => {
  const { cwd, tools, run } = await setup(t);
  const path = "lines.txt";
  await writeFile(join(cwd, path), Array.from({ length: 201 }, (_, i) => `line ${i + 1}`).join("\n"));
  const piArgs = { path, offset: 2, limit: 2 };
  validateToolArguments(tools.get("read").schema, piArgs);
  const page = await run("read", piArgs);
  assert.equal(pageBody(page), "line 2\nline 3");
  assert.deepEqual(page.details, { next_start_line: 4, next_start_column: 1 });
  const same = await run("read", { ...piArgs, start_line: 2, max_lines: 2, start_column: 2, line_numbers: true });
  assert.equal(pageBody(same), "2: ine 2\n3: line 3");
  const standard = await run("read", { path });
  assert.equal(pageBody(standard).split("\n").length, 200);
  assert.deepEqual(standard.details, { next_start_line: 201, next_start_column: 1 });
  await assert.rejects(run("read", { ...piArgs, start_line: 3 }), /offset.*start_line.*冲突/);
  await assert.rejects(run("read", { ...piArgs, max_lines: 3 }), /limit.*max_lines.*冲突/);
  await assert.rejects(run("read", { path, offset: 0 }), /正整数/);
  await assert.rejects(run("read", { path, limit: 1.5 }), /正整数/);
});

test("read 优先读取资源覆盖，并将新发现的规则来源带到结果", async (t) => {
  const { app, cwd, run } = await setup(t, { withResources: true });
  const nested = join(await realpath(cwd), "nested");
  const path = join(nested, "missing.md");
  const instructions = join(nested, "AGENTS.md");
  const sha256 = (text) => createHash("sha256").update(text).digest("hex");
  await mkdir(nested);
  await writeFile(instructions, "嵌套规则");
  const text = "固定版本\n第二行";
  const hash = sha256(text);
  const dispose = app.get(ResourcesToken).registerProvider({ owner: "test-fixed", async provide() {
    return { async readOverride(requested) { if (requested === path) return { text, hash }; } };
  } });
  t.after(dispose);
  const result = await run("read", { path, start_line: 2 });
  assert.match(result.content[0].text, /已发现新的目录指令[\s\S]*第二行$/);
  assert.deepEqual(result.details, {
    instructions: [{ kind: "instructions", path: instructions, hash: sha256("嵌套规则") }],
    resource: { path, hash },
  });

  const lower = join(nested, "lower");
  const invalidRule = join(lower, "AGENTS.md");
  await mkdir(lower);
  await writeFile(invalidRule, Buffer.from([0xff]));
  await writeFile(join(lower, "body.txt"), "普通正文");
  const plain = await run("read", { path: join(lower, "body.txt") });
  assert.match(plain.content[0].text, /普通正文$/);
  assert.deepEqual(plain.details.instructions, [{ kind: "instructions", path: instructions, hash: sha256("嵌套规则") }]);
  assert.ok(app.get(ResourcesToken).inspect().diagnostics.some(({ path, message }) => path === invalidRule && /UTF-8/.test(message)));
});

test("edit 与 write 经执行环境操作，检查唯一匹配、普通文件、父目录和 1 MiB 上限", async (t) => {
  const { cwd, tools, run } = await setup(t);
  for (const name of ["edit", "write"]) {
    assert.deepEqual(tools.get(name).effects, { readOnly: false, concurrencySafe: false });
  }
  const path = "text.txt";
  await run("write", { path, content: "你好，世界。" });
  await run("edit", { path, old_text: "，世界", new_text: "" });
  assert.equal(await readFile(join(cwd, path), "utf8"), "你好。");
  await assert.rejects(run("edit", { path, old_text: "世界", new_text: "其他" }), /未找到/);
  await run("write", { path, content: "aaa" });
  await assert.rejects(run("edit", { path, old_text: "aa", new_text: "B" }), /多处/);
  assert.equal(await readFile(join(cwd, path), "utf8"), "aaa");
  await assert.rejects(run("edit", { path, old_text: "aaa", new_text: "好".repeat(350_000) }), /替换后文件超过/);
  await assert.rejects(run("write", { path, content: "好".repeat(350_000) }), /内容超过/);
  assert.equal(await readFile(join(cwd, path), "utf8"), "aaa");
  const oversize = Buffer.alloc(1024 * 1024 + 1, 97);
  await writeFile(join(cwd, path), oversize);
  await assert.rejects(run("edit", { path, old_text: "aa", new_text: "B" }), /源文件超过/);
  assert.equal((await stat(join(cwd, path))).size, oversize.length);
  await assert.rejects(run("write", { path: "missing/child", content: "x" }), { code: "ENOENT" });
  await assert.rejects(run("write", { path: ".", content: "x" }), /普通文件|EISDIR/);
});

test("edit 接受 Pi 批量与单项参数和 Claude 单项参数", async (t) => {
  const { cwd, tools, run } = await setup(t);
  const path = "edit.txt";
  const target = join(cwd, path);
  const initial = "alpha\r\nbeta\r\ngamma\r\n";
  const schema = tools.get("edit").schema;
  await writeFile(target, initial);
  await chmod(target, 0o640);
  const original = await open(target, "r");
  try {
    const args = { path, edits: [{ oldText: "beta\n", newText: "alpha\n" }, { oldText: "alpha", newText: "omega" }] };
    validateToolArguments(schema, args);
    assert.match((await run("edit", args)).content[0].text, /已替换 2 处/);
    assert.equal(await readFile(target, "utf8"), "omega\r\nalpha\r\ngamma\r\n");
    assert.equal(await original.readFile("utf8"), initial);
    assert.equal((await stat(target)).mode & 0o777, 0o640);
  } finally {
    await original.close();
  }
  for (const args of [{ path, oldText: "omega", newText: "pi" }, { path, old_string: "pi", new_string: "claude" }]) {
    validateToolArguments(schema, args);
    await run("edit", args);
  }
  assert.equal(await readFile(target, "utf8"), "claude\r\nalpha\r\ngamma\r\n");
});

test("edit 批量拒绝无效、未匹配、重复与重叠的替换，不写入部分结果", async (t) => {
  const { cwd, run } = await setup(t);
  const path = "edit.txt";
  const target = join(cwd, path);
  const initial = "abcdef\nrepeat\nrepeat";
  await writeFile(target, initial);
  for (const [edits, error] of [
    [[], /非空数组/],
    [[{ oldText: "abc" }], /newText/],
    [[{ oldText: "abc", newText: "A", extra: true }], /只允许/],
    [[{ oldText: "abc", newText: "A" }, { oldText: "missing", newText: "B" }], /未找到/],
    [[{ oldText: "abc", newText: "A" }, { oldText: "repeat", newText: "B" }], /多处/],
    [[{ oldText: "abc", newText: "A" }, { oldText: "cde", newText: "B" }], /重叠/],
    [[{ oldText: "abc", newText: "A" }, { oldText: "bc", newText: "B" }], /重叠/],
    [[{ oldText: "abc", newText: "A\0" }], /NUL/],
    [[{ oldText: "abc", newText: "好".repeat(200_000) }, { oldText: "def", newText: "好".repeat(200_000) }], /替换后文件超过/],
  ]) {
    await assert.rejects(run("edit", { path, edits }), error);
    assert.equal(await readFile(target, "utf8"), initial);
  }
  await assert.rejects(run("edit", { path, oldText: "abc", new_text: "A" }), /一种参数形式/);
});

test("宿主批量 edit 经符号链接更新原文件，并拒绝覆盖已经变化的原文", async (t) => {
  const { cwd, environment, run } = await setup(t);
  const path = "link.txt";
  const target = join(cwd, "target.txt");
  await writeFile(target, "old text");
  await symlink("target.txt", join(cwd, path));
  await run("edit", { path, edits: [{ oldText: "old", newText: "new" }] });
  assert.ok((await lstat(join(cwd, path))).isSymbolicLink());
  assert.equal(await readFile(target, "utf8"), "new text");

  const readBytes = environment.readBytes;
  environment.readBytes = async (...args) => {
    const previous = await readBytes(...args);
    await writeFile(target, "usertext");
    return previous;
  };
  await assert.rejects(run("edit", { path, edits: [{ oldText: "new", newText: "discarded" }] }), /发生变化/);
  assert.equal(await readFile(target, "utf8"), "usertext");
  assert.deepEqual((await readdir(cwd)).sort(), [".git", "link.txt", "target.txt"]);
});

test("两个独立宿主会话并发对同一文件执行单项 edit 时，恰有一方成功且不静默丢修改", async (t) => {
  const first = await setup(t);
  const secondApp = await boot([
    toolsPlugin(),
    hostEnvironmentPlugin({ root: first.cwd, artifactsDir: first.scratchDir }),
    editPlugin(),
  ]);
  t.after(() => secondApp.close());
  const secondTools = secondApp.get(ToolsToken);
  const secondEnv = secondApp.get(ExecutionEnvironmentToken);
  const runSecond = (args) => secondTools.get("edit").execute(args, {
    cwd: first.cwd, signal: new AbortController().signal, environment: secondEnv,
    scope: { rootTaskId: "r2", sessionId: "s2", runId: "run2", signal: new AbortController().signal, environment: secondEnv },
  });

  const file = join(first.cwd, "shared.txt");
  for (let trial = 0; trial < 8; trial++) {
    await writeFile(file, "one\ntwo\n");
    const [a, b] = await Promise.allSettled([
      first.run("edit", { path: "shared.txt", oldText: "one", newText: "ONE" }),
      runSecond({ path: "shared.txt", oldText: "two", newText: "TWO" }),
    ]);
    const fulfilled = [a, b].filter((item) => item.status === "fulfilled");
    const rejected = [a, b].filter((item) => item.status === "rejected");
    assert.equal(fulfilled.length, 1, `第 ${trial + 1} 轮应恰有一方成功`);
    assert.equal(rejected.length, 1, `第 ${trial + 1} 轮另一方应被拒绝`);
    assert.match(rejected[0].reason.message, /发生变化/);
    const content = await readFile(file, "utf8");
    assert.equal(content, a.status === "fulfilled" ? "ONE\ntwo\n" : "one\nTWO\n");
  }
});

test("bash 接受以秒表示的超时，保留毫秒参数并检查冲突", async (t) => {
  const { tools, run } = await setup(t);
  const args = { command: "printf ok", timeout: 1.001, timeout_ms: 1001 };
  validateToolArguments(tools.get("bash").schema, args);
  const same = await run("bash", args);
  assert.equal(same.isError, false);
  assert.match(same.content[0].text, /stdout:\nok\nstderr:/);
  const timeout = await run("bash", { command: "exec sleep 1", timeout: 0.05 });
  assert.equal(timeout.details.timedOut, true);
  for (const value of [0, -1, Number.POSITIVE_INFINITY, 2_147_483.648]) {
    await assert.rejects(run("bash", { command: "printf unexpected", timeout: value }), /有限秒数/);
  }
  await assert.rejects(run("bash", { ...args, timeout: 1.0011 }), /timeout.*timeout_ms.*冲突/);
  await assert.rejects(run("bash", { ...args, timeout_ms: 1001.1 }), /timeout_ms.*整数/);
});

test("bash 通过宿主域执行并清理 POSIX 进程组，返回 0600 工件", async (t) => {
  const { run, tools } = await setup(t);
  assert.deepEqual(tools.get("bash").effects, { readOnly: false, concurrencySafe: false });
  const result = await run("bash", { command: [
    "(trap '' TERM; : > group-ready; exec sleep 20) &",
    "while [ ! -f group-ready ]; do sleep 0.01; done",
    "printf '%s' $!; printf '错误流' >&2",
  ].join("\n") });
  // 后代忽略 TERM 并持有输出管道。只有组清理成功，命令才能在管道时限前完整结束。
  assert.equal(result.isError, false);
  const { artifacts } = result.details;
  assert.equal(artifacts.status, "complete");
  assert.equal(await readFile(artifacts.stderr.ref, "utf8"), "错误流");
  assert.equal((await stat(artifacts.stdout.ref)).mode & 0o777, 0o600);
  assert.equal((await stat(artifacts.stderr.ref)).mode & 0o777, 0o600);
  const pid = Number(await readFile(artifacts.stdout.ref, "utf8"));
  assert.ok(Number.isInteger(pid) && pid > 1);
});

test("B2：已脱离进程组的后代保留管道时，宿主域在时限内收束", { timeout: 8000 }, async (t) => {
  const { app, cwd, env } = await setup(t);
  const environment = app.get(ExecutionEnvironmentToken);
  const pidFile = join(cwd, "escaped.pid");
  const script = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
    child.unref();
    writeFileSync(process.argv[1], JSON.stringify({ pid: child.pid, id: process.env.SMELTER_EXEC_ID }));
    process.stdout.write("leader exited");
  `;
  const startedAt = performance.now();
  try {
    const result = await environment.spawn({
      command: process.execPath, args: ["-e", script, pidFile], timeoutMs: 500, env: { ...env, SMELTER_EXEC_ID: "caller-marker" },
    }, new AbortController().signal);
    assert.ok(performance.now() - startedAt < 4000);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "leader exited");
    assert.equal(result.timedOut, true);
    assert.match(result.error, /管道/);
    const { pid, id } = JSON.parse(await readFile(pidFile, "utf8"));
    assert.ok(Number.isInteger(pid) && pid > 1);
    assert.match(id, uuid);
    await assertStopped(t, "返回前清理持有管道的后代", pid, env);
  } finally {
    await cleanFixture(pidFile);
  }
});

test("B14：含 NUL 的命令同步 spawn 失败，所有工件句柄均关闭", async (t) => {
  const { run } = await setup(t);
  const fdPath = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  const before = (await readdir(fdPath)).length;
  for (let attempt = 0; attempt < 12; attempt++) {
    const result = await run("bash", { command: "printf 'x'\0" });
    assert.equal(result.isError, true);
    assert.match(result.details.error, /null bytes|NUL/i);
    assert.equal(result.details.artifacts.status, "error");
    for (const ref of [result.details.artifacts.stdout.ref, result.details.artifacts.stderr.ref]) {
      assert.equal((await stat(ref)).size, 0);
    }
  }
  assert.equal((await readdir(fdPath)).length, before);
});

test("捕获工件保留完整字节，UTF-8 头尾预览和两路总上限生效", async (t) => {
  const { environment, run } = await setup(t, { bashOptions: { captureLimitBytes: 2048 } });
  const signal = new AbortController().signal;
  const output = `x${"🙂".repeat(11_000)}尾`;
  const preview = await environment.spawn({ command: process.execPath, args: ["-e", "process.stdout.write(process.argv[1]);", output] }, signal);
  assert.equal(preview.stdoutTruncated, true);
  assert.ok(Buffer.byteLength(preview.stdout) <= 32 * 1024);
  assert.match(preview.stdout, /^x🙂[\s\S]*🙂尾$/u);
  assert.doesNotMatch(preview.stdout, /�/u);
  assert.equal(await readFile(preview.artifacts.stdout.ref, "utf8"), output);

  const capped = await run("bash", { command: "printf '%1024s' x >&2; printf '%4096s' y" });
  assert.equal(capped.isError, true);
  assert.equal(capped.details.outputLimited, true);
  const { artifacts } = capped.details;
  assert.equal(artifacts.status, "output_limit");
  assert.equal(artifacts.stdout.bytes + artifacts.stderr.bytes, 2048);
  assert.equal((await stat(artifacts.stdout.ref)).size, artifacts.stdout.bytes);
  assert.equal((await stat(artifacts.stderr.ref)).size, artifacts.stderr.bytes);
});

test("AbortSignal 与 terminateAll 取消在途命令并等待脱组后代收束", { timeout: 10_000 }, async (t) => {
  const { cwd, environment, env } = await setup(t);
  const controller = new AbortController();
  const script = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { detached: true, stdio: "ignore" });
    child.unref();
    writeFileSync(process.argv[1], JSON.stringify({ pid: child.pid, id: process.env.SMELTER_EXEC_ID }));
    setInterval(() => {}, 1000);
  `;
  const paths = [join(cwd, "first"), join(cwd, "second")];
  const tasks = paths.map((path, i) => environment.spawn({ command: process.execPath, args: ["-e", script, path], timeoutMs: 6000 },
    i === 0 ? controller.signal : new AbortController().signal));
  try {
    const processes = [];
    for (const path of paths) {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await readFile(path, "utf8").catch(() => "")) break;
        await delay(10);
      }
      const process = JSON.parse(await readFile(path, "utf8"));
      assert.ok(Number.isInteger(process.pid) && process.pid > 1);
      assert.match(process.id, uuid);
      processes.push(process);
    }
    const [first, second] = processes;
    assert.notEqual(first.id, second.id);
    controller.abort();
    assert.equal((await tasks[0]).cancelled, true);
    await assertStopped(t, "取消只清理本次执行的无管道后代", first.pid, env);
    process.kill(second.pid, 0);
    await environment.terminateAll();
    await assertStopped(t, "terminateAll 返回前清理无管道后代", second.pid, env);
  } finally {
    await environment.terminateAll();
    await Promise.all(paths.map(cleanFixture));
  }
  for (const outcome of await Promise.all(tasks)) {
    assert.equal(outcome.cancelled, true);
    assert.equal(outcome.timedOut, false);
    assert.equal(outcome.artifacts.status, "cancelled");
  }
});
