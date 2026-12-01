import assert from "node:assert/strict";
import { test } from "node:test";
import { ToolsToken, toolsPlugin } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { createMockFetch, tempProject } from "@smelter/test-kit";
import { httpJudgePlugin, judgeItemsPlugin, JudgeToken } from "../dist/index.js";

const url = "http://judge.invalid/classify";
const options = ["相关", "无关"];
const criterion = "判断候选项是否相关";

function mockJudge(fetch) {
  return httpJudgePlugin({ url, protocol: "local-http", authMode: "none", model: "fake-judge", explicitZero: true, fetch });
}

async function setup(t, judge, limits) {
  const { cwd } = await tempProject(t);
  const environment = { kind: "test", root: cwd };
  const app = await boot([
    toolsPlugin(),
    judge,
    judgeItemsPlugin(limits),
  ]);
  t.after(() => app.close());
  const tool = app.get(ToolsToken).get("judge_items");
  function execute(args, signal = new AbortController().signal) {
    const scope = { rootTaskId: "task", sessionId: "session", runId: "run", environment, signal };
    return tool.execute(args, { cwd, environment, scope, signal });
  }
  return { tool, execute };
}

test("批量判定跨工具调用共享并发上限，返回顺序与输入顺序一致", { timeout: 3000 }, async t => {
  const pending = new Map(["甲", "乙", "丙", "丁"].map(value => [value, {
    start: Promise.withResolvers(), finish: Promise.withResolvers(),
  }]));
  let active = 0;
  let peak = 0;
  const mock = createMockFetch(Array.from(pending, () => ({
    url, method: "POST",
    async handle({ body }) {
      const { input, instruction } = JSON.parse(body);
      const { start, finish } = pending.get(input);
      assert.match(instruction, /判断候选项是否相关/);
      peak = Math.max(peak, ++active);
      start.resolve();
      const choice = await finish.promise;
      active--;
      return Response.json({ choice });
    },
  })));
  const { tool, execute } = await setup(t, mockJudge(mock.fetch), { maxConcurrency: 2 });
  assert.deepEqual(tool.effects, { readOnly: true, concurrencySafe: true });
  const first = execute({ criterion, items: ["甲", "乙", "丙"], options });
  const second = execute({ criterion, items: ["丁"], options });
  await Promise.all(["甲", "乙"].map(value => pending.get(value).start.promise));
  assert.equal(mock.requests.length, 2);
  pending.get("乙").finish.resolve("无关");
  await pending.get("丙").start.promise;
  pending.get("丙").finish.resolve("相关");
  await pending.get("丁").start.promise;
  pending.get("丁").finish.resolve("无关");
  pending.get("甲").finish.resolve("相关");
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a.details, {
    items: [{ index: 0, label: "相关" }, { index: 1, label: "无关" }, { index: 2, label: "相关" }],
    counts: { 相关: 2, 无关: 1 },
  });
  assert.deepEqual(b.details, { items: [{ index: 0, label: "无关" }], counts: { 相关: 0, 无关: 1 } });
  assert.equal(peak, 2);
  mock.assertExhausted();
});

test("取消立即传播给在途判定和排队项，随后仍可执行新批次", { timeout: 3000 }, async t => {
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const mock = createMockFetch([
    { url, handle({ signal }) {
      started.resolve();
      return new Promise((_, reject) => signal.addEventListener("abort", () => {
        aborted.resolve();
        reject(signal.reason);
      }, { once: true }));
    } },
    { url, handle() { return Response.json({ choice: options[0] }); } },
  ]);
  const { execute } = await setup(t, mockJudge(mock.fetch), { maxConcurrency: 1 });
  const controller = new AbortController();
  const reason = new Error("取消本批判定");
  const work = execute({ criterion, items: ["在途", "排队"], options }, controller.signal);
  const rejected = assert.rejects(work, error => error === reason);
  await started.promise;
  controller.abort(reason);
  await Promise.all([aborted.promise, rejected]);
  assert.equal(mock.requests.length, 1);
  assert.deepEqual((await execute({ criterion, items: ["新批次"], options })).details.items, [{ index: 0, label: "相关" }]);
  mock.assertExhausted();
});

test("首项失败时取消排队项，等在途项收尾后抛出原始异常", { timeout: 3000 }, async t => {
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  const failure = new Error("首项失败");
  const calls = [];
  const judge = {
    name: "test-judge",
    requires: [],
    setup(ctx) {
      ctx.provide(JudgeToken, {
        async judge({ input, signal }) {
          calls.push(input);
          if (input === "失败") {
            await started.promise;
            throw failure;
          }
          if (input === "收尾") {
            signal.addEventListener("abort", () => aborted.resolve(signal.reason), { once: true });
            started.resolve();
            await cleanup.promise;
            throw new Error("在途项收尾失败");
          }
          return { choice: options[0] };
        },
      });
    },
  };
  const { execute } = await setup(t, judge, { maxConcurrency: 2 });
  let settled = false;
  const work = execute({ criterion, items: ["失败", "收尾", "排队"], options }).finally(() => { settled = true; });
  const rejected = assert.rejects(work, error => error === failure);
  const abortReason = await aborted.promise;
  await new Promise(resolve => setImmediate(resolve));
  const settledBeforeCleanup = settled;
  cleanup.resolve();
  await rejected;
  assert.equal(abortReason, failure);
  assert.equal(settledBeforeCleanup, false);
  assert.deepEqual(calls, ["失败", "收尾"]);
});

test("入参校验拒绝超限、重复标签和无效候选，发送请求数为零", async t => {
  const mock = createMockFetch([]);
  const { execute } = await setup(t, mockJudge(mock.fetch), { maxItems: 1 });
  for (const [items, labels] of [
    [[], options], [["甲", "乙"], options], [["  "], options], [["字".repeat(801)], options],
    [[0], options], [Array(1), options], [["甲"], ["重复", "重复"]], [["甲"], ["好", " "]],
    [["甲"], ["单个"]], [["甲"], ["好", "字".repeat(81)]], [["甲"], Array.from({ length: 17 }, (_, i) => String(i))],
  ]) {
    await assert.rejects(execute({ criterion, items, options: labels }), TypeError);
  }
  await assert.rejects(execute({ criterion: "字".repeat(1001), items: ["甲"], options }), TypeError);
  await assert.rejects(execute({ criterion, items: ["甲"], options, extra: true }), TypeError);
  assert.equal(mock.requests.length, 0);
});
