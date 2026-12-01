import assert from "node:assert/strict";
import { mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { SessionToken, jsonlStorePlugin, managedSessionDirectory, readSessionLog, sessionPlugin } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { tempProject } from "../../../packages/test-kit/src/index.ts";
import { SessionPool } from "../dist/index.js";

test("会话目录逃出配置的根目录时，读写与诊断都拒绝访问", async t => {
  const project = await tempProject(t);
  const { cwd, directory } = await managedSessionDirectory(project.cwd, project.sessionsDir);
  const outside = `${project.sessionsDir}-external`;
  await mkdir(outside);
  await symlink(outside, directory, "dir");
  await writeFile(join(outside, "existing.jsonl.lock"), `{"pid":${process.pid}}\n`);
  const pool = new SessionPool({ cwd, env: project.env, sessionsDir: project.sessionsDir });
  try {
    await assert.rejects(pool.sendMessage("new", "/help"), { code: "corrupt", statusCode: 409 });
    await assert.rejects(pool.getSession("existing"), { code: "corrupt", statusCode: 409 });
    await assert.rejects(pool.listDiagnostics(), { code: "corrupt", statusCode: 409 });
    assert.deepEqual(await readdir(outside), ["existing.jsonl.lock"]);
  } finally {
    await pool.close();
  }
});

test("配置的会话根目录可以使用符号链接，读写与诊断使用实际路径", async t => {
  const project = await tempProject(t);
  const sessionsDir = join(project.scratchDir, "sessions");
  await symlink(project.sessionsDir, sessionsDir, "dir");
  const pool = new SessionPool({ cwd: project.cwd, env: project.env, sessionsDir });
  try {
    assert.equal((await pool.sendMessage("example", "/help")).kind, "command");
  } finally {
    await pool.close();
  }
  assert.equal((await pool.getSession("example")).active, false);
  const { cwd, directory } = await managedSessionDirectory(project.cwd, await realpath(sessionsDir));
  assert.equal((await pool.getSession("example")).header.cwd, cwd);
  assert.deepEqual((await pool.listDiagnostics()).sessions.map(({ path, status }) => [path, status]), [
    [join(directory, "example.jsonl"), "history"],
  ]);
});

test("配置提交前的默认装配失败清理新日志，并保留已有日志", async t => {
  const project = await tempProject(t);
  const { cwd, directory } = await managedSessionDirectory(project.cwd, await realpath(project.sessionsDir));
  const options = { cwd, env: project.env, sessionsDir: project.sessionsDir };
  const owner = new SessionPool(options);
  try {
    await owner.sendMessage("saved", "/help");
  } finally {
    await owner.close();
  }
  const saved = join(directory, "saved.jsonl");
  const original = await readFile(saved);
  const broken = new SessionPool({ ...options, config: { skills: ["missing/SKILL.md"] } });
  try {
    await assert.rejects(broken.sendMessage("new", "/help"), /missing\/SKILL\.md/);
    await assert.rejects(broken.sendMessage("saved", "/help"), /missing\/SKILL\.md/);
    assert.deepEqual(await readdir(directory), ["saved.jsonl"]);
    assert.deepEqual(await readFile(saved), original);
  } finally {
    await broken.close();
  }
  const retry = new SessionPool(options);
  try {
    assert.equal((await retry.sendMessage("new", "/help")).kind, "command");
  } finally {
    await retry.close();
  }
});

test("配置提交前关闭会话池，清理暂存日志并释放写锁", async t => {
  const project = await tempProject(t);
  const { cwd, directory } = await managedSessionDirectory(project.cwd, await realpath(project.sessionsDir));
  const entered = Promise.withResolvers();
  const pool = new SessionPool({
    cwd, env: project.env, sessionsDir: project.sessionsDir,
    createSessionApp(_sessionId, file, signal) {
      return boot([jsonlStorePlugin(file), sessionPlugin({ cwd }), {
        name: "wait-for-shutdown", requires: [SessionToken],
        async setup() {
          entered.resolve(file);
          await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
          signal.throwIfAborted();
        },
      }], { signal });
    },
  });
  const rejected = assert.rejects(pool.sendMessage("interrupted", "/help"), /网关会话池已关闭/);
  try {
    const stagingPath = await Promise.race([entered.promise, rejected.then(() => assert.fail("会话启动提前结束"))]);
    assert.deepEqual((await readSessionLog(stagingPath)).records.map(({ type }) => type), ["session"]);
    const { sessions: [session] } = await pool.listDiagnostics();
    assert.equal(session.path, join(directory, "interrupted.jsonl"));
    assert.equal(session.status, "initializing");
    assert.equal(session.lock.status, "active");
  } finally {
    await pool.close();
    await rejected;
  }
  assert.deepEqual(await readdir(directory), []);
});

test("配置已经提交的会话，即使后续装配失败也保留日志", async t => {
  const project = await tempProject(t);
  const { cwd, directory } = await managedSessionDirectory(project.cwd, await realpath(project.sessionsDir));
  const pool = new SessionPool({
    cwd, env: project.env, sessionsDir: project.sessionsDir,
    createSessionApp(_sessionId, file, signal) {
      return boot([jsonlStorePlugin(file), sessionPlugin({ cwd }), {
        name: "fail-after-configuration", requires: [SessionToken],
        async setup(ctx) {
          await ctx.get(SessionToken).configure({
            model: { provider: "test", id: "model" }, systemPrompt: "", tools: [], sources: [], plugins: [],
          });
          throw new Error("配置提交后启动失败");
        },
      }], { signal });
    },
  });
  try {
    await assert.rejects(pool.sendMessage("saved", "/help"), /配置提交后启动失败/);
    assert.equal((await pool.getSession("saved")).active, false);
    assert.deepEqual(await readdir(directory), ["saved.jsonl"]);
  } finally {
    await pool.close();
  }
});
