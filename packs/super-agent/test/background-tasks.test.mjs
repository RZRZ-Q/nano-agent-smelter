import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { ExecutorToken, ToolsToken, hooksPlugin, serialExecutorPlugin, toolsPlugin } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { tempProject } from "@smelter/test-kit";
import { BackgroundTasksToken, backgroundTasksPlugin } from "@smelter/pack-super-agent";

test("后台任务达到上限后拒绝注册，取消收束后释放名额", async (t) => {
  const { cwd } = await tempProject(t);
  const app = await boot([toolsPlugin(), hooksPlugin(), backgroundTasksPlugin({ maxTasks: 1 }), serialExecutorPlugin()]);
  const running = Promise.withResolvers();
  const abortSeen = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  t.after(() => {
    cleanup.resolve();
    return app.close();
  });
  const tasks = app.get(BackgroundTasksToken);
  const tools = app.get(ToolsToken);
  assert.equal(tools.get("bg_status").effects.readOnly, true);
  assert.equal(tools.get("bg_cancel").effects.readOnly, false);

  const first = tasks.start("等待清理", async (signal) => {
    running.resolve();
    await once(signal, "abort");
    abortSeen.resolve();
    await cleanup.promise;
  });
  await running.promise;
  assert.throws(() => tasks.start("超过上限", () => {}), /并发上限/);

  const results = [];
  const scope = { rootTaskId: "root", sessionId: "session", runId: "run",
    signal: new AbortController().signal, environment: { kind: "test", root: cwd } };
  await app.get(ExecutorToken).executeBatch([
    { id: "cancel", type: "toolCall", name: "bg_cancel", arguments: { id: first.id } },
    { id: "status", type: "toolCall", name: "bg_status", arguments: { id: first.id } },
  ], { cwd, scope, notice() {}, async commit(result) { results.push(result); } });
  await abortSeen.promise;
  assert.equal(results[0].isError, false);
  assert.equal(JSON.parse(results[1].content[0].text).status, "cancelling");
  assert.equal(tasks.cancel(first.id), false);
  assert.throws(() => tasks.start("清理仍占用名额", () => {}), /并发上限/);

  cleanup.resolve();
  await tasks.awaitAll();
  assert.equal(tasks.get(first.id).status, "cancelled");
  const next = tasks.start("替补", () => {});
  await tasks.awaitAll();
  assert.equal(tasks.get(next.id).status, "completed");
  assert.deepEqual(tasks.list().map(({ id }) => id), [first.id, next.id]);
});

test("关闭 App 取消所有在途后台任务，并等待各自清理完成", async (t) => {
  await tempProject(t);
  const app = await boot([toolsPlugin(), backgroundTasksPlugin({ maxTasks: 2 })]);
  const tasks = app.get(BackgroundTasksToken);
  const entries = ["甲", "乙"].map((name) => {
    const started = Promise.withResolvers();
    const aborted = Promise.withResolvers();
    const cleanup = Promise.withResolvers();
    const task = tasks.start(name, async (signal) => {
      started.resolve();
      await once(signal, "abort");
      aborted.resolve();
      await cleanup.promise;
    });
    return { task, started, aborted, cleanup };
  });
  t.after(() => {
    for (const { cleanup } of entries) cleanup.resolve();
    return app.close();
  });
  await Promise.all(entries.map(({ started }) => started.promise));

  let closed = false;
  const close = app.close().then(() => { closed = true; });
  await Promise.all(entries.map(({ aborted }) => aborted.promise));
  assert.equal(closed, false);
  assert.throws(() => tasks.start("关闭期间注册", () => {}), /已关闭/);
  entries[0].cleanup.resolve();
  await new Promise(setImmediate);
  assert.equal(tasks.get(entries[0].task.id).status, "cancelled");
  assert.equal(tasks.get(entries[1].task.id).status, "cancelling");
  assert.equal(closed, false);
  entries[1].cleanup.resolve();
  await close;
  assert.deepEqual(tasks.list().map(({ status }) => status), ["cancelled", "cancelled"]);
  assert.equal(app.has(BackgroundTasksToken), false);
});
