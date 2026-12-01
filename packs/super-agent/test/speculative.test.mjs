import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ExecutionEnvironmentToken, HooksToken, LoopToken, SessionToken, ToolsToken, contextPlugin, hashPayload, hooksPlugin,
  loopPlugin, memoryStorePlugin, sessionPlugin, toolsPlugin,
} from "@smelter/core";
import { boot } from "@smelter/kernel";
import { assistantReply, createFakeModel, tempProject } from "@smelter/test-kit";
import { SpeculativeToken, speculativeExecutorPlugin } from "@smelter/pack-super-agent";

const call = (id, value, name = "read") => ({ type: "toolCall", id, name, arguments: { value } });
const toolTurn = (...content) => assistantReply({ content, stopReason: "toolUse" });

async function harness(t, { generate, decide = () => ({ allow: true }), execute, maxEntries }) {
  const { cwd } = await tempProject(t);
  const state = { version: "v1", checks: [], after: [], denials: [], executions: [] };
  let speculative;
  let session;
  const fake = createFakeModel([
    (_messages, { scope }) => generate((toolCall, dependencyVersion = state.version) =>
      speculative.preExecute(toolCall, { cwd, scope, dependencyVersion }), state, scope),
    assistantReply({ text: "完成" }),
  ]);
  const app = await boot([
    memoryStorePlugin(), sessionPlugin({ cwd }), {
      name: "test-environment", requires: [], setup(ctx) { ctx.provide(ExecutionEnvironmentToken, { kind: "test", root: cwd }); },
    }, fake.plugin, hooksPlugin(), toolsPlugin(), {
      name: "register-test-previews", requires: [ToolsToken, HooksToken],
      setup(ctx) {
        for (const [name, effects] of [
          ["read", { readOnly: true, speculative: true }],
          ["read-no-opt-in", { readOnly: true }],
          ["write", { speculative: true }],
        ]) {
          ctx.get(ToolsToken).register("test", {
            schema: { name, description: "测试工具", parameters: { type: "object" } },
            effects,
            async execute({ value }, context) {
              state.executions.push({ name, value });
              const stage = session.snapshot().some(message => message.role === "assistant") ? "formal" : "preview";
              return await execute?.(stage, context, value) ?? { content: [{ type: "text", text: `${stage}:${value}` }] };
            },
          });
        }
        const hooks = ctx.get(HooksToken);
        hooks.beforeTool("policy", ({ callId }) => {
          state.checks.push(callId);
          return decide(callId);
        });
        hooks.afterTool("audit", ({ callId }) => { state.after.push(callId); });
        hooks.onDenied("audit", ({ callId }) => { state.denials.push(callId); });
      },
    }, contextPlugin(), speculativeExecutorPlugin({ maxEntries, dependencyVersion: () => state.version }),
    loopPlugin({ systemPrompt: "测试", sources: [], plugins: [] }),
  ]);
  session = app.get(SessionToken);
  speculative = app.get(SpeculativeToken);
  t.after(() => app.close());
  return { cwd, state, session, speculative, loop: app.get(LoopToken), close: app.close };
}

test("只预执行显式许可的只读工具，实际调用按参数哈希匹配并重新检查 Hook", async t => {
  const { state, session, loop } = await harness(t, {
    decide: id => id === "denied-preview" ? { allow: false, reason: "禁止预执行" } : { allow: true },
    async generate(preExecute, state) {
      assert.equal(await preExecute(call("write-preview", 1, "write")), false);
      assert.equal(await preExecute(call("no-opt-in", 1, "read-no-opt-in")), false);
      assert.equal(await preExecute(call("denied-preview", 2)), false);
      assert.deepEqual(state.executions, []);
      assert.equal(await preExecute(call("prediction", 1)), true);
      assert.deepEqual(state.after, []);
      return toolTurn(call("different-args", 3), call("actual", 1), call("same-args-again", 1));
    },
  });
  assert.equal((await loop.run("执行", { text() {}, notice() {} })).status, "completed");
  const results = session.snapshot().filter(message => message.role === "toolResult");
  assert.deepEqual(results.map(message => [message.toolCallId, message.content[0].text]),
    [["different-args", "formal:3"], ["actual", "preview:1"], ["same-args-again", "formal:1"]]);
  assert.deepEqual(state.checks, ["denied-preview", "prediction", "different-args", "actual", "same-args-again"]);
  assert.deepEqual(state.after, ["different-args", "actual", "same-args-again"]);
  assert.equal(state.executions.length, 3);
  assert.deepEqual(session.records().filter(record => record.type === "plugin-event"), []);
});

test("通知期间的版本漂移回退正常执行，当前 Hook 拒绝作废且不重跑", async t => {
  const { state, session, loop } = await harness(t, {
    decide(id) {
      if (id === "drift") return { allow: true, notice: "依赖已变更" };
      if (id === "denied") return { allow: false, reason: "当前策略拒绝" };
      return { allow: true };
    },
    async generate(preExecute) {
      assert.equal(await preExecute(call("predict-drift", 1)), true);
      assert.equal(await preExecute(call("predict-denial", 2)), true);
      return toolTurn(call("drift", 1), call("denied", 2));
    },
  });
  const result = await loop.run("执行", { text() {}, notice() { state.version = "v2"; } });
  assert.equal(result.status, "completed");
  assert.deepEqual(state.executions.map(item => item.value), [1, 2, 1]);
  assert.deepEqual(state.denials, ["denied"]);
  const results = session.snapshot().filter(message => message.role === "toolResult");
  assert.equal(results[0].content[0].text, "formal:1");
  assert.deepEqual(results[1].details, { blockedBy: "policy", reason: "当前策略拒绝" });
  const discards = session.records().filter(record => record.type === "plugin-event");
  assert.deepEqual(discards.map(({ runId, eventType, payload }) => [runId, eventType, payload]), [
    [result.runId, "speculative-discard", { callId: "drift", toolName: "read", argsHash: hashPayload({ value: 1 }),
      reason: "dependency-version-changed" }],
    [result.runId, "speculative-discard", { callId: "denied", toolName: "read", argsHash: hashPayload({ value: 2 }),
      reason: "hook-deny" }],
  ]);
});

test("正式执行等待匹配的在途预执行退出", { timeout: 2000 }, async t => {
  const entered = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  let preview;
  const { state, session, loop } = await harness(t, {
    async generate(preExecute) {
      preview = preExecute(call("predict", 1));
      await entered.promise;
      return toolTurn(call("actual", 1));
    },
    async execute(stage, { signal }) {
      if (stage !== "preview") return;
      signal.addEventListener("abort", cancelled.resolve, { once: true });
      entered.resolve();
      await release.promise;
    },
  });
  const running = loop.run("执行", { text() {}, notice() {} });
  await cancelled.promise;
  assert.equal(state.executions.length, 1);
  assert.deepEqual(state.after, []);
  release.resolve();
  assert.equal(await preview, false);
  assert.equal((await running).status, "completed");
  assert.equal(state.executions.length, 2);
  assert.equal(session.snapshot().find(message => message.role === "toolResult").content[0].text, "formal:1");
});

test("依赖版本在启动时不符或执行期间改变时丢弃预执行", { timeout: 2000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { state, session, loop } = await harness(t, {
    async generate(preExecute, state) {
      assert.equal(await preExecute(call("old-version", 0), "v0"), false);
      assert.deepEqual(state.executions, []);
      const pending = preExecute(call("prediction", 1));
      await entered.promise;
      state.version = "v2";
      release.resolve();
      assert.equal(await pending, false);
      state.version = "v1";
      return toolTurn(call("actual", 1));
    },
    async execute(stage) {
      if (stage !== "preview") return;
      entered.resolve();
      await release.promise;
    },
  });
  assert.equal((await loop.run("执行", { text() {}, notice() {} })).status, "completed");
  assert.deepEqual(state.executions.map(item => item.value), [1, 1]);
  assert.equal(session.snapshot().find(message => message.role === "toolResult").content[0].text, "formal:1");
});

test("容量包含在途和已完成预执行，批次结束取消未匹配的工作", { timeout: 2000 }, async t => {
  const release = Promise.withResolvers();
  const unusedEntered = Promise.withResolvers();
  const unusedCancelled = Promise.withResolvers();
  t.after(() => release.resolve());
  let unused;
  const { state, session, loop } = await harness(t, {
    maxEntries: 2,
    async generate(preExecute) {
      const first = preExecute(call("first", 1));
      const second = preExecute(call("second", 2));
      assert.equal(await preExecute(call("full", 0)), false);
      release.resolve();
      assert.equal(await first, true);
      assert.equal(await second, true);
      unused = preExecute(call("unused", 3));
      await unusedEntered.promise;
      return toolTurn(call("evicted", 1), call("retained", 2));
    },
    async execute(stage, { signal }, value) {
      if (stage !== "preview") return;
      if (value !== 3) return release.promise;
      signal.addEventListener("abort", unusedCancelled.resolve, { once: true });
      unusedEntered.resolve();
      await unusedCancelled.promise;
      throw new DOMException("工具收到取消", "AbortError");
    },
  });
  assert.equal((await loop.run("执行", { text() {}, notice() {} })).status, "completed");
  assert.equal(await unused, false);
  assert.deepEqual(state.executions.map(item => item.value), [1, 2, 3, 1]);
  const results = session.snapshot().filter(message => message.role === "toolResult");
  assert.deepEqual(results.map(message => message.content[0].text), ["formal:1", "preview:2"]);
});

test("显式清理使已匹配但尚未接管的结果失效，并等待在途工作退出", { timeout: 2000 }, async t => {
  const entered = Promise.withResolvers();
  let runScope;
  let unused;
  const { session, speculative, loop } = await harness(t, {
    decide: id => ({ allow: true, ...(id === "actual" ? { notice: "清理预执行" } : {}) }),
    async generate(preExecute, _state, scope) {
      runScope = scope;
      assert.equal(await preExecute(call("prediction", 1)), true);
      unused = preExecute(call("unused", 2));
      await entered.promise;
      return toolTurn(call("actual", 1));
    },
    async execute(stage, { signal }, value) {
      if (stage !== "preview" || value !== 2) return;
      const cancelled = Promise.withResolvers();
      signal.addEventListener("abort", cancelled.resolve, { once: true });
      entered.resolve();
      await cancelled.promise;
    },
  });
  assert.equal((await loop.run("执行", { text() {}, notice() { return speculative.clear(runScope); } })).status, "completed");
  assert.equal(await unused, false);
  assert.equal(session.snapshot().find(message => message.role === "toolResult").content[0].text, "formal:1");
});

test("关闭插件取消并等待独立于 Loop 的在途预执行", { timeout: 2000 }, async t => {
  const entered = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  let scope;
  const { cwd, speculative, loop, close } = await harness(t, {
    generate(_preExecute, _state, runScope) {
      scope = { ...runScope, signal: new AbortController().signal };
      return assistantReply({ text: "完成" });
    },
    async execute(_stage, { signal }) {
      signal.addEventListener("abort", cancelled.resolve, { once: true });
      entered.resolve();
      await release.promise;
    },
  });
  await loop.run("执行", { text() {}, notice() {} });
  const options = { cwd, scope, dependencyVersion: "v1" };
  const pending = speculative.preExecute(call("unused", 1), options);
  await entered.promise;
  let closed = false;
  const closing = close().then(() => { closed = true; });
  await cancelled.promise;
  assert.equal(closed, false);
  release.resolve();
  assert.equal(await pending, false);
  await closing;
  assert.equal(await speculative.preExecute(call("after-close", 1), options), false);
});

test("预执行与正式执行使用相同的 JSON 快照，包括 Buffer", async t => {
  const { state, session, loop } = await harness(t, {
    async generate(preExecute) {
      await assert.rejects(preExecute(call("invalid", 0)), /不可 JSON 序列化/);
      assert.equal(await preExecute(call("prediction", 1)), true);
      return toolTurn(call("cached", 1), call("formal", 1));
    },
    execute(_stage, _context, value) {
      return {
        content: [{ type: "text", text: "结果" }],
        details: { bytes: value === 0 ? Infinity : Buffer.from([0, 127, 255]) },
      };
    },
  });
  assert.equal((await loop.run("执行", { text() {}, notice() {} })).status, "completed");
  assert.deepEqual(state.executions.map(item => item.value), [0, 1, 1]);
  const results = session.snapshot().filter(message => message.role === "toolResult");
  assert.deepEqual(results.map(message => message.details), [
    { bytes: { type: "Buffer", data: [0, 127, 255] } },
    { bytes: { type: "Buffer", data: [0, 127, 255] } },
  ]);
});
