import assert from "node:assert/strict";
import { test } from "node:test";
import { ExecutorToken, HooksToken, ToolsToken, hooksPlugin, toolsPlugin } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { tempProject } from "@smelter/test-kit";
import { concurrentExecutorPlugin } from "@smelter/pack-super-agent";

const call = (id, name = "read") => ({ type: "toolCall", id, name, arguments: { id } });

async function harness(t, { maxConcurrency, execute, install = () => {} }) {
  const { cwd } = await tempProject(t);
  const events = [];
  const scope = { runId: "run", sessionId: "session", rootTaskId: "root", signal: new AbortController().signal,
    environment: { kind: "test", root: cwd } };
  const app = await boot([toolsPlugin(), hooksPlugin(), {
    name: "register-test-tools",
    requires: [ToolsToken, HooksToken],
    setup(ctx) {
      const registry = ctx.get(ToolsToken);
      for (const [name, effects] of [
        ["read", { readOnly: true, concurrencySafe: true }],
        ["unsafe", { readOnly: true }],
        ["write", { concurrencySafe: true }],
      ]) {
        registry.register("test", {
          schema: { name, description: "测试工具", parameters: { type: "object" } },
          effects,
          async execute({ id }, context) {
            events.push(`start:${id}`);
            const details = await execute(id, context);
            events.push(`finish:${id}`);
            return { content: [{ type: "text", text: id }], details };
          },
        });
      }
      const hooks = ctx.get(HooksToken);
      hooks.beforeTool("test-order", ({ callId }) => { events.push(`check:${callId}`); return { allow: true }; });
      hooks.afterTool("test-order", ({ callId }) => { events.push(`after:${callId}`); });
      hooks.onDenied("test-order", ({ callId }) => { events.push(`deny:${callId}`); });
      install(hooks, events);
    },
  }, concurrentExecutorPlugin({ maxConcurrency })]);
  t.after(() => app.close());
  const options = {
    cwd, scope,
    notice(owner, text) { events.push(`notice:${owner}:${text}`); },
    async commit(result) { events.push(`commit:${result.toolCallId}`); },
    async onSuspend(checkpoint) { events.push(`suspend:${checkpoint.callId}`); },
  };
  return { executor: app.get(ExecutorToken), options, events };
}

test("三个读取实际重叠并按原序提交，并发上限、写入和不安全读取形成边界", { timeout: 2000 }, async t => {
  const entered = new Map(["a", "b", "c", "write", "unsafe"].map(id => [id, Promise.withResolvers()]));
  const release = new Map([...entered.keys()].map(id => [id, Promise.withResolvers()]));
  t.after(() => { for (const gate of release.values()) gate.resolve(); });
  const { executor, options, events } = await harness(t, { maxConcurrency: 3, async execute(id) {
    entered.get(id)?.resolve();
    await release.get(id)?.promise;
  } });
  const run = executor.executeBatch([
    call("a"), call("b"), call("c"), call("d"), call("write", "write"), call("e"), call("unsafe", "unsafe"), call("f"),
  ], options);
  await Promise.all(["a", "b", "c"].map(id => entered.get(id).promise));
  assert.deepEqual(events.filter(item => item.startsWith("start:")), ["start:a", "start:b", "start:c"]);
  release.get("c").resolve();
  release.get("b").resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events.filter(item => item.startsWith("finish:")), ["finish:c", "finish:b"]);
  assert.deepEqual(events.filter(item => item.startsWith("commit:")), []);
  release.get("a").resolve();
  await entered.get("write").promise;
  assert.deepEqual(events.slice(-3), ["after:d", "check:write", "start:write"]);
  assert.ok(!events.includes("check:e"));
  release.get("write").resolve();
  await entered.get("unsafe").promise;
  assert.deepEqual(events.slice(-3), ["after:e", "check:unsafe", "start:unsafe"]);
  assert.ok(!events.includes("check:f"));
  release.get("unsafe").resolve();
  assert.equal((await run).status, "completed");
  for (const prefix of ["commit", "after"]) {
    assert.deepEqual(events.filter(item => item.startsWith(`${prefix}:`)),
      ["a", "b", "c", "d", "write", "e", "unsafe", "f"].map(id => `${prefix}:${id}`));
  }
});

test("挂起等待已启动的读取，拒绝、续批审批和 afterTool 保持原顺序", { timeout: 2000 }, async t => {
  const release = Promise.withResolvers();
  const checked = Promise.withResolvers();
  t.after(() => release.resolve());
  const { executor, options, events } = await harness(t, {
    async execute(id) { if (id === "slow") await release.promise; },
    install(hooks) {
      hooks.beforeTool("policy", ({ callId }) => {
        if (callId === "denied") return { allow: false, reason: "禁止", notice: "已拒绝" };
        if (callId === "review") {
          checked.resolve();
          return { allow: "suspend", policyHash: "v1", reason: "需审批", metadata: { review: true } };
        }
        return { allow: true };
      });
    },
  });
  const calls = [call("denied"), call("slow"), call("review"), call("later")];
  const running = executor.executeBatch(calls, options);
  await checked.promise;
  assert.deepEqual(events, ["check:denied", "commit:denied", "deny:denied", "notice:policy:已拒绝",
    "check:slow", "start:slow", "check:review"]);
  release.resolve();
  const paused = await running;
  assert.equal(paused.status, "suspended");
  assert.deepEqual(events.slice(-4), ["finish:slow", "commit:slow", "after:slow", "suspend:review"]);
  assert.equal(paused.checkpoint.batchIndex, 2);
  assert.equal(paused.checkpoint.hookOwner, "policy");
  assert.deepEqual(paused.checkpoint.metadata, { review: true });

  await assert.rejects(executor.executeBatch(calls, { ...options, startIndex: 2,
    approvedCheckpoint: { ...paused.checkpoint, args: { id: "altered" } } }), /不匹配/);
  assert.equal((await executor.executeBatch(calls, { ...options, startIndex: 2,
    approvedCheckpoints: [paused.checkpoint] })).status, "completed");
  assert.deepEqual(events.filter(item => item.startsWith("commit:")),
    ["commit:denied", "commit:slow", "commit:review", "commit:later"]);
  await executor.rejectTool(call("manual"), { ...options, blockedBy: "policy", reason: "人工拒绝" });
  assert.deepEqual(events.slice(-2), ["deny:manual", "commit:manual"]);
});

test("提交失败在已启动的读取结束后抛出，后续结果不越过失败位置", { timeout: 2000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const failed = Promise.withResolvers();
  const commitError = new Error("提交失败");
  t.after(() => release.resolve());
  const { executor, options, events } = await harness(t, { maxConcurrency: 2, async execute(id) {
    if (id === "first") await entered.promise;
    else if (id === "running") {
      entered.resolve();
      await release.promise;
    }
  } });
  let returned = false;
  const running = executor.executeBatch([call("first"), call("running"), call("later", "write")], {
    ...options,
    async commit(result) {
      events.push(`commit:${result.toolCallId}`);
      failed.resolve();
      throw commitError;
    },
  }).catch(error => { returned = true; return error; });
  await failed.promise;
  assert.equal(returned, false);
  release.resolve();
  assert.equal(await running, commitError);
  assert.deepEqual(events, ["check:first", "start:first", "check:running", "start:running", "finish:first",
    "commit:first", "finish:running"]);
});

test("读取结果等待提交轮次时收到取消信号，不再提交", { timeout: 2000 }, async t => {
  const controller = new AbortController();
  const reason = new Error("取消工具批次");
  const firstCommitted = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const { executor, options, events } = await harness(t, { async execute(id) {
    if (id !== "queued") return;
    await release.promise;
    return {
      toJSON() {
        // 序列化已越过串行执行器的取消检查，微任务在等待提交轮次时触发。
        queueMicrotask(() => controller.abort(reason));
        return { id };
      },
    };
  } });
  const running = executor.executeBatch([call("first"), call("queued")], {
    ...options, scope: { ...options.scope, signal: controller.signal },
    async commit(result) {
      await options.commit(result);
      if (result.toolCallId === "first") firstCommitted.resolve();
    },
  });
  const rejected = assert.rejects(running, error => error === reason);
  await firstCommitted.promise;
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await rejected;
  assert.ok(events.includes("finish:queued"));
  assert.deepEqual(events.filter(event => event.startsWith("commit:")), ["commit:first"]);
});
