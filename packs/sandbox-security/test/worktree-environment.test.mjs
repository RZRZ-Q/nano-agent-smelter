import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fs, { lstat, mkdir, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import test from "node:test";
import { ExecutionEnvironmentToken, ToolsToken, toolsPlugin } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { tempProject } from "@smelter/test-kit";
import { editPlugin } from "@smelter/tools";
import { createGitWorktreeEnvironment, worktreeEnvironmentPlugin } from "../dist/worktree-environment.js";

const run = promisify(execFile);

async function repository(t) {
  const project = await tempProject(t);
  const git = (...args) => run("git", args, { cwd: project.cwd, env: project.env }).then(({ stdout }) => stdout);
  await git("init", "--quiet");
  await git("config", "user.name", "Test");
  await git("config", "user.email", "test@example.invalid");
  await writeFile(join(project.cwd, "tracked.txt"), "初始内容\n");
  await symlink(project.scratchDir, join(project.cwd, "out"));
  await git("add", "tracked.txt", "out");
  await git("commit", "--quiet", "-m", "initial");
  return { ...project, git };
}

test("Worktree 基于提交隔离文件和 bash，并限制文件、工作目录与工件路径", async (t) => {
  const { cwd, scratchDir, env, git } = await repository(t);
  const baseRef = (await git("rev-parse", "HEAD")).trim();
  await writeFile(join(cwd, "tracked.txt"), "新提交的内容\n");
  await git("commit", "-qam", "second");
  await writeFile(join(cwd, "tracked.txt"), "主工作区未提交的内容\n");
  const worktreeDir = join(scratchDir, "worktree");
  const environment = await createGitWorktreeEnvironment({ repoRoot: cwd, baseRef, worktreeDir, artifactsDir: "logs", env });
  try {
    const { worktreePath } = environment;
    const signal = new AbortController().signal;
    assert.equal(worktreePath, await realpath(worktreeDir));
    assert.match(await git("worktree", "list", "--porcelain"), /\ndetached\n/);
    assert.equal((await environment.readBytes("tracked.txt", 64, signal)).toString(), "初始内容\n");
    await environment.writeBytes("tracked.txt", Buffer.from("隔离修改\n"), signal);
    const result = await environment.spawn({
      command: "/bin/bash", args: ["--noprofile", "--norc", "-c", "cat tracked.txt; printf '新文件' > created.txt"],
    }, signal);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "隔离修改\n");
    assert.equal(await readFile(result.artifacts.stdout.ref, "utf8"), result.stdout);
    assert.equal((await environment.readBytes("created.txt", 64, signal)).toString(), "新文件");
    assert.equal(await readFile(join(cwd, "tracked.txt"), "utf8"), "主工作区未提交的内容\n");
    await assert.rejects(lstat(join(cwd, "created.txt")), { code: "ENOENT" });

    await symlink(join(scratchDir, "absent"), join(worktreePath, "dangling"));
    await assert.rejects(environment.resolvePath("../outside"), /越出 Worktree/);
    await assert.rejects(environment.readBytes(join(cwd, "tracked.txt"), 64, signal), /越出 Worktree/);
    await assert.rejects(environment.writeBytes("out/new.txt", Buffer.from("越界"), signal), /越出 Worktree/);
    await assert.rejects(environment.writeBytes("dangling", Buffer.from("越界"), signal), /悬空符号链接/);
    await assert.rejects(environment.spawn({ command: "true", cwd: "out" }, signal), /越出 Worktree/);
    await assert.rejects(environment.spawn({ command: "true", artifactsDir: "out/logs" }, signal), /越出 Worktree/);
    await assert.rejects(lstat(join(scratchDir, "new.txt")), { code: "ENOENT" });
  } finally {
    await Promise.all([environment.dispose(), environment.dispose()]);
  }
  await assert.rejects(lstat(worktreeDir), { code: "ENOENT" });
  assert.equal((await git("worktree", "list", "--porcelain")).split("worktree ").length - 1, 1);
});

test("插件关闭先终止运行中的进程，再移除 Worktree 登记和目录", async (t) => {
  const { cwd, env, git } = await repository(t);
  const app = await boot([worktreeEnvironmentPlugin({ repoRoot: cwd, env })]);
  const environment = app.get(ExecutionEnvironmentToken);
  const worktreeDir = environment.worktreePath;
  const started = join(worktreeDir, "started");
  const signal = new AbortController().signal;
  const running = environment.spawn({
    command: "/bin/bash", args: ["-c", "printf '%s' \"$$\" > started; exec /bin/sleep 30"],
  }, signal);
  let pid;
  try {
    await git("worktree", "lock", worktreeDir);
    for (let attempts = 0; attempts < 200 && !pid; attempts++) {
      pid = await readFile(started, "utf8").then(Number, (error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!pid) await delay(10);
    }
    assert.ok(pid, "应先确认 bash 已经启动");
  } finally {
    await app.close();
  }
  assert.equal((await running).cancelled, true);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  await assert.rejects(environment.spawn({ command: "true" }, signal), /已关闭/);
  await assert.rejects(lstat(worktreeDir), { code: "ENOENT" });
  assert.equal((await git("worktree", "list", "--porcelain")).split("worktree ").length - 1, 1);
});

test("Worktree 在读写前复核打开句柄的文件身份，拒绝后立即关闭", async (t) => {
  const { cwd, scratchDir, env } = await repository(t);
  const environment = await createGitWorktreeEnvironment({ repoRoot: cwd, worktreeDir: join(scratchDir, "worktree"), env });
  const target = join(environment.worktreePath, "tracked.txt");
  const other = join(scratchDir, "other.txt");
  const signal = new AbortController().signal;
  const handles = [];
  const open = fs.open;
  const mocked = t.mock.method(fs, "open", async (path, flags, mode) => {
    if (path !== target) return open(path, flags, mode);
    assert.ok(flags & constants.O_NOFOLLOW);
    assert.equal(flags & constants.O_TRUNC, 0);
    const file = await open(other, flags, mode);
    handles.push(file);
    return file;
  });
  syncBuiltinESMExports();
  try {
    await writeFile(other, "外部内容");
    await assert.rejects(environment.readBytes(target, 64, signal), /打开期间发生变化/);
    await assert.rejects(environment.writeBytes(target, Buffer.from("覆盖"), signal), /打开期间发生变化/);
    const chunks = environment.readChunks(target, signal)[Symbol.asyncIterator]();
    await assert.rejects(chunks.next(), /打开期间发生变化/);
    assert.deepEqual(handles.map(file => file.fd), [-1, -1, -1]);
    assert.equal(await readFile(other, "utf8"), "外部内容");
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
    await environment.dispose();
  }
});

test("Worktree 复核父目录变化，拒绝在越界目录覆盖或创建文件", async (t) => {
  for (const exists of [true, false]) {
    await t.test(exists ? "已有文件" : "新文件", async (subtest) => {
      const { cwd, scratchDir, env } = await repository(subtest);
      const environment = await createGitWorktreeEnvironment({ repoRoot: cwd, worktreeDir: join(scratchDir, "worktree"), env });
      const parent = join(environment.worktreePath, "files");
      const moved = join(await realpath(scratchDir), "moved");
      const target = join(parent, "file.txt");
      const movedTarget = join(moved, "file.txt");
      await mkdir(parent);
      if (exists) await writeFile(target, "原内容");
      let file;
      const open = fs.open;
      const mocked = subtest.mock.method(fs, "open", async (path, flags, mode) => {
        if (path !== target || (flags & constants.O_CREAT)) return open(path, flags, mode);
        try {
          file = await open(path, flags, mode);
          return file;
        } finally {
          await rename(parent, moved);
          await symlink(moved, parent);
        }
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(environment.writeBytes(target, Buffer.from("覆盖"), new AbortController().signal), /父目录已变化或越界/);
        if (exists) {
          assert.equal(file.fd, -1);
          assert.equal(await readFile(movedTarget, "utf8"), "原内容");
        } else {
          await assert.rejects(lstat(movedTarget), { code: "ENOENT" });
        }
      } finally {
        mocked.mock.restore();
        syncBuiltinESMExports();
        await environment.dispose();
      }
    });
  }
});

test("Worktree dispose 主动关闭所有停在 yield 的读取句柄", async (t) => {
  const { cwd, scratchDir, env } = await repository(t);
  const environment = await createGitWorktreeEnvironment({ repoRoot: cwd, worktreeDir: join(scratchDir, "worktree"), env });
  const target = join(environment.worktreePath, "large.txt");
  const data = Buffer.alloc(128 * 1024, 1);
  const signal = new AbortController().signal;
  await writeFile(target, data);
  assert.deepEqual(await environment.readBytes(target, 3, signal), data.subarray(0, 3));
  const handles = [];
  const open = fs.open;
  const mocked = t.mock.method(fs, "open", async (path, flags, mode) => {
    const file = await open(path, flags, mode);
    if (path === target) handles.push(file);
    return file;
  });
  syncBuiltinESMExports();
  try {
    const readers = Array.from({ length: 2 }, () => environment.readChunks(target, signal)[Symbol.asyncIterator]());
    for (const chunk of await Promise.all(readers.map(reader => reader.next()))) {
      assert.equal(chunk.done, false);
      assert.ok(chunk.value.byteLength < data.byteLength);
    }
    assert.equal(handles.length, 2);
    assert.ok(handles.every(file => file.fd >= 0));
    await environment.dispose();
    assert.deepEqual(handles.map(file => file.fd), [-1, -1]);
    for (const reader of readers) assert.equal((await reader.next()).done, true);
    await assert.rejects(lstat(environment.worktreePath), { code: "ENOENT" });
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
    await environment.dispose();
  }
});

test("初始化拒绝仓库内指向外部的工件链接并回滚登记和目录", async (t) => {
  const { cwd, scratchDir, env, git } = await repository(t);
  const worktreeDir = join(scratchDir, "failed-worktree");
  await assert.rejects(createGitWorktreeEnvironment({ repoRoot: cwd, worktreeDir, artifactsDir: "out/logs", env }), /越出 Worktree/);
  await assert.rejects(lstat(worktreeDir), { code: "ENOENT" });
  assert.equal((await git("worktree", "list", "--porcelain")).split("worktree ").length - 1, 1);
});

test("Worktree 环境并发执行单项 edit 时恰有一方成功，不丢失修改", async (t) => {
  const { cwd, scratchDir, env } = await repository(t);
  const worktree = await createGitWorktreeEnvironment({ repoRoot: cwd, worktreeDir: join(scratchDir, "concurrent-wt"), env });
  const app = await boot([toolsPlugin(), editPlugin()]);
  try {
    const edit = app.get(ToolsToken).get("edit");
    const execEdit = (oldText, newText) => edit.execute(
      { path: "tracked.txt", oldText, newText },
      {
        cwd: worktree.worktreePath,
        signal: new AbortController().signal,
        environment: worktree,
        scope: { rootTaskId: "r", sessionId: "s", runId: "run", signal: new AbortController().signal, environment: worktree },
      },
    );
    const target = join(worktree.worktreePath, "tracked.txt");
    for (let round = 0; round < 8; round++) {
      await writeFile(target, "one\ntwo\n");
      const [a, b] = await Promise.allSettled([execEdit("one", "ONE"), execEdit("two", "TWO")]);
      const ok = [a, b].filter(item => item.status === "fulfilled");
      const err = [a, b].filter(item => item.status === "rejected");
      assert.equal(ok.length, 1, `Worktree 第 ${round + 1} 轮应恰有一方成功`);
      assert.equal(err.length, 1, `Worktree 第 ${round + 1} 轮另一方应被冲突拒绝`);
      assert.match(err[0].reason.message, /发生变化/);
      assert.equal(await readFile(target, "utf8"), a.status === "fulfilled" ? "ONE\ntwo\n" : "one\nTWO\n");
    }
  } finally {
    await app.close();
    await worktree.dispose();
  }
});
