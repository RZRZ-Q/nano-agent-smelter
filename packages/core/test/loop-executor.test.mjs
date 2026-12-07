import assert from "node:assert/strict";
import { test } from "node:test";
import { boot } from "@smelter/kernel";
import { assistantReply, createFakeModel, tempProject } from "@smelter/test-kit";
import {
  BudgetLedgerToken, ContextToken, ExecutionEnvironmentToken, ExecutorToken, HooksToken, LoopToken, SessionToken, StoreToken, ToolsToken,
  contextPlugin, hooksPlugin, loopPlugin, memoryStorePlugin, parseSessionLog, serialExecutorPlugin, sessionPlugin,
  singleStepLoopPlugin, toolsPlugin,
} from "@smelter/core";

const configuration = { systemPrompt: "固定前缀", sources: [], plugins: [] };
const observer = { text() {}, notice() {} };
const toolSchema = { name: "example", description: "记录工具调用", parameters: {
  type: "object", required: ["value"], properties: { value: { type: "integer" } }, additionalProperties: false,
} };
const toolCall = (id, value = 1) => ({ type: "toolCall", id, name: "example", arguments: { value } });
const toolTurn = (...calls) => assistantReply({ content: calls, stopReason: "toolUse" });
const toolSuccess = { content: [{ type: "text", text: "工具完成" }] };
const provide = (name, token, service) => ({ name, requires: [], setup(ctx) { ctx.provide(token, service); } });

async function harness(t, {
  turns = [], store, initial, install, context = contextPlugin(), limits, singleStep = false, cwd, environmentRoot, execute, ledger, modelRoutes,
} = {}) {
  cwd ??= (await tempProject(t)).cwd;
  const model = createFakeModel(turns);
  Object.assign(model.service, modelRoutes);
  const executions = [];
  const environment = { kind: "test", root: environmentRoot ?? cwd };
  const registration = {
    name: "test-registration",
    requires: [ToolsToken, HooksToken],
    setup(ctx) {
      ctx.get(ToolsToken).register("test", {
        schema: toolSchema, effects: { readOnly: true },
        async execute(args, context) {
          executions.push({ args, context });
          return execute ? execute(args, context) : toolSuccess;
        },
      });
      install?.(ctx.get(HooksToken));
    },
  };
  const app = await boot([
    store ?? memoryStorePlugin(initial), sessionPlugin({ cwd }), provide("test-environment", ExecutionEnvironmentToken, environment),
    ...(ledger ? [provide("test-ledger", BudgetLedgerToken, ledger)] : []),
    model.plugin, hooksPlugin(), toolsPlugin(), registration, context, serialExecutorPlugin(),
    (singleStep ? singleStepLoopPlugin : loopPlugin)(configuration, limits),
  ]);
  t.after(() => app.close());
  return { app, cwd, model, environment, executions, loop: app.get(LoopToken), session: app.get(SessionToken) };
}

test("模型与工具只能在相应记录提交后推进", async t => {
  let session;
  const runtime = await harness(t, {
    turns: [
      () => {
        assert.equal(session.records().at(-1).type, "request");
        return toolTurn(toolCall("first"), toolCall("second", 2));
      },
      () => {
        assert.deepEqual(session.snapshot().filter(item => item.role === "toolResult").map(item => item.toolCallId),
          ["first", "second"]);
        return assistantReply({ text: "完成" });
      },
    ],
    execute(args) {
      const saved = session.snapshot();
      assert.equal(saved.find(message => message.role === "assistant").content.length, 2);
      if (args.value === 2) assert.equal(saved.at(-1).toolCallId, "first");
      return toolSuccess;
    },
  });
  session = runtime.session;
  assert.equal((await runtime.loop.run("开始", observer)).status, "completed");
  assert.deepEqual(runtime.executions.map(item => item.args.value), [1, 2]);
  runtime.model.assertExhausted();
});

test("本地估算通过后，上游 HTTP 400 超窗只触发一次压缩与重试", async t => {
  const overflow = new Error("openai-compat 请求失败（HTTP 400）：context_length_exceeded");
  for (const stillOverflows of [false, true]) await t.test(stillOverflows ? "再次超窗" : "恢复成功", async t => {
    const history = "上一轮原文".repeat(100);
    const { loop, model, session } = await harness(t, {
      limits: { maxRequests: 3 },
      turns: [
        assistantReply({ text: "上一轮回复" }),
        (messages, options) => {
          assert.equal(options.role, "lead");
          assert.equal(messages[1].content, history);
          assert.match(messages.at(-1).content, /还剩 3 次（含本次）/);
          throw overflow;
        },
        (messages, options) => {
          assert.equal(options.role, "compact");
          assert.match(messages[1].content, /上一轮原文/);
          return assistantReply({ text: "短摘要" });
        },
        (messages, options) => {
          assert.equal(options.role, "lead");
          assert.match(messages[1].content, /短摘要/);
          assert.equal(messages.at(-2).content, "本轮目标");
          assert.match(messages.at(-1).content, /还剩 1 次（含本次）/);
          if (stillOverflows) throw overflow;
          return assistantReply({ text: "恢复完成" });
        },
      ],
    });
    await loop.run(history, observer);
    if (stillOverflows) await assert.rejects(loop.run("本轮目标", observer), error => error === overflow);
    else assert.equal((await loop.run("本轮目标", observer)).status, "completed");
    assert.deepEqual(session.records().filter(record => record.type === "compaction").map(record => record.reason), ["auto"]);
    assert.equal(session.snapshot()[0].content, history);
    assert.ok(session.snapshot().every(message => !JSON.stringify(message.content).includes("[尾部观察]")));
    model.assertExhausted();
  });
});

test("超窗回退保留被拒请求刚消费的旧 run 补充原文", async t => {
  const previousSupplement = "旧 run 未答复的补充";
  const { loop, model, session } = await harness(t, {
    turns: [
      (messages, options) => {
        assert.equal(options.role, "lead");
        assert.equal(messages[2].content, previousSupplement);
        assert.deepEqual(session.pendingSupplements(), []);
        throw new Error("openai-compat 请求失败（HTTP 400）：context_length_exceeded");
      },
      async (messages, options) => {
        assert.equal(options.role, "compact");
        const payload = JSON.parse(messages[1].content);
        assert.deepEqual(payload.currentSupplements, [{ index: 1, content: previousSupplement }]);
        assert.deepEqual(payload.messages.map(message => message.index), [0]);
        await loop.supplement("压缩期间的新补充");
        return assistantReply({ text: "旧目标摘要" });
      },
      (messages, options) => {
        assert.equal(options.role, "lead");
        assert.deepEqual(messages.slice(-3).map(message => message.content),
          [previousSupplement, "新目标", "压缩期间的新补充"]);
        return assistantReply({ text: "已回答" });
      },
    ],
  });
  const controller = new AbortController();
  const previous = loop.run("旧目标原文".repeat(100), {
    ...observer,
    message(message) {
      if (message.content === previousSupplement) controller.abort();
    },
  }, { signal: controller.signal });
  const { id } = await loop.supplement(previousSupplement);
  assert.equal((await previous).status, "cancelled");
  assert.equal((await loop.run("新目标", observer)).status, "completed");
  const [rejected, compact, retry] = session.records().filter(record => record.type === "request");
  assert.deepEqual(rejected.supplementIds, [id]);
  assert.equal(compact.role, "compact");
  assert.equal(retry.supplementIds.length, 1);
  assert.notEqual(retry.supplementIds[0], id);
  assert.deepEqual(session.latestCompaction().preservedUserMessages, [1]);
  model.assertExhausted();
});

test("三个提交边界分别阻断模型、工具、后续工具和模型", async t => {
  for (const [boundary, expectedModel, expectedTools] of [["request", 0, 0], ["assistant", 1, 0], ["toolResult", 1, 1]]) {
    await t.test(boundary, async t => {
      const records = [];
      const failure = new Error("写入失败");
      const store = provide("failed-store", StoreToken, {
        async load() { return records; },
        async append(record) {
          const name = record.type === "message" ? record.message.role : record.type;
          if (name === boundary) throw failure;
          records.push(structuredClone(record));
        },
        async close() {},
      });
      const runtime = await harness(t, { store, turns: [toolTurn(toolCall("one"), toolCall("two"))] });
      await assert.rejects(runtime.loop.run("开始", observer), error => error === failure);
      assert.equal(runtime.model.calls.length, expectedModel);
      assert.equal(runtime.executions.length, expectedTools);
      assert.equal(runtime.session.writable, false);
      assert.equal(records.some(record => record.type === "run-end"), false);
      if (boundary === "toolResult") {
        await runtime.app.close();
        const resumed = await harness(t, { cwd: runtime.cwd, initial: records, turns: [assistantReply({ text: "已恢复" })] });
        assert.equal((await resumed.loop.run("继续", observer)).status, "completed");
        assert.equal(resumed.executions.length, 0);
        const history = resumed.model.calls[0].messages.slice(2, 5);
        assert.deepEqual(history.map(item => item.role), ["assistant", "toolResult", "toolResult"]);
        assert.deepEqual(history.slice(1).map(item => [item.toolCallId, item.isError, item.details.status]),
          [["one", true, "interrupted"], ["two", true, "interrupted"]]);
      }
    });
  }
});

test("并发补充按接收顺序落盘，Hook 等待中新到的补充进入同一条下一请求", async t => {
  const { promise: hookEntered, resolve: entered } = Promise.withResolvers();
  const { promise: releaseHook, resolve: release } = Promise.withResolvers();
  let preparations = 0;
  const runtime = await harness(t, {
    turns: [assistantReply({ text: "完成" })],
    install(hooks) {
      hooks.tailContext("gate", async () => {
        if (++preparations === 1) {
          entered();
          await releaseHook;
        }
      });
    },
  });
  const run = runtime.loop.run("主目标", observer);
  await hookEntered;
  const supplements = await Promise.all([runtime.loop.supplement("补充 A"), runtime.loop.supplement("补充 B")]);
  release();
  assert.equal((await run).status, "completed");
  assert.equal(preparations, 2);
  const request = runtime.session.lastRequest();
  assert.deepEqual(request.supplementIds, supplements.map(item => item.id));
  assert.deepEqual(runtime.model.calls[0].messages.filter(item => item.role === "user").map(item => item.content),
    ["主目标", "补充 A", "补充 B"]);
  assert.deepEqual(runtime.session.pendingSupplements(), []);
  assert.deepEqual(runtime.session.records().filter(record => record.type === "message" && record.supplementId)
    .map(record => record.supplementId), request.supplementIds);
});

test("模型正在回答时接收的补充在下一轮物化", async t => {
  const { promise: modelEntered, resolve: entered } = Promise.withResolvers();
  const { promise: releaseModel, resolve: release } = Promise.withResolvers();
  const runtime = await harness(t, { turns: [
    async () => { entered(); await releaseModel; return assistantReply({ text: "首轮" }); },
    assistantReply({ text: "完成" }),
  ] });
  const run = runtime.loop.run("主目标", observer);
  await modelEntered;
  const supplement = await runtime.loop.supplement("迟到的补充");
  release();
  assert.equal((await run).modelRequests, 2);
  const requests = runtime.session.records().filter(record => record.type === "request");
  assert.equal(requests[0].supplementIds, undefined);
  assert.deepEqual(requests[1].supplementIds, [supplement.id]);
});

test("外部 RunScope 信号贯穿模型请求和工具并取消任务", async t => {
  const controller = new AbortController();
  const reason = new Error("父任务取消");
  const ledger = { state() { return {}; } };
  const { promise: toolEntered, resolve: entered } = Promise.withResolvers();
  const runtime = await harness(t, {
    turns: [toolTurn(toolCall("done", 1), toolCall("cancel-me", 2), toolCall("never", 3)), assistantReply({ text: "已恢复" })],
    async execute({ value }, { signal }) {
      if (value === 1) return toolSuccess;
      entered();
      await new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  const run = runtime.loop.run("开始", observer, {
    signal: controller.signal, rootTaskId: "root", parentRunId: "parent", ledger,
  });
  await toolEntered;
  const scope = runtime.model.calls[0].options.scope;
  assert.equal(scope.rootTaskId, "root");
  assert.equal(scope.parentRunId, "parent");
  assert.equal(scope.ledger, ledger);
  assert.equal(scope.environment, runtime.environment);
  assert.equal(runtime.executions[0].context.scope, scope);
  controller.abort(reason);
  const result = await run;
  assert.equal(scope.signal.reason, reason);
  assert.equal(result.status, "cancelled");
  assert.equal(runtime.executions.length, 2);
  assert.deepEqual(runtime.session.snapshot().filter(item => item.role === "toolResult").map(item => item.toolCallId), ["done"]);
  assert.deepEqual(runtime.session.records().at(-1), { type: "run-end", result });

  assert.equal((await runtime.loop.run("继续", observer)).status, "completed");
  assert.equal(runtime.executions.length, 2);
  const history = runtime.model.calls[1].messages.slice(2, 7);
  assert.deepEqual(history.map(item => item.role), ["assistant", "toolResult", "toolResult", "toolResult", "user"]);
  assert.deepEqual(history.slice(1, 4).map(item => [item.toolCallId, item.isError, item.details?.status]),
    [["done", false, undefined], ["cancel-me", true, "interrupted"], ["never", true, "interrupted"]]);
});

test("手动压缩在 prepare 返回后仍识别取消 B13", async t => {
  const controller = new AbortController();
  const notices = [];
  const context = provide("cancel-at-prepare-return", ContextToken, {
    async prepare(input) {
      assert.equal(input.force, true);
      assert.equal(input.instructions, "缩短历史");
      controller.abort(new Error("压缩完成提示前取消"));
    },
  });
  const runtime = await harness(t, { context });
  const result = await runtime.loop.compact("缩短历史", { ...observer, notice: (...args) => notices.push(args) }, {
    signal: controller.signal,
  });
  assert.equal(result.status, "cancelled");
  assert.deepEqual(notices, []);
  assert.deepEqual(runtime.session.records().at(-1), { type: "run-end", result });
});

test("绑定的根任务账本贯穿模型和工具，预算耗尽后收束", async t => {
  const ledger = { state() { return {}; } };
  const runtime = await harness(t, { ledger, limits: { bindBudgetLedger: true }, turns: [
    (_messages, { scope }) => {
      assert.equal(scope.ledger, ledger);
      return toolTurn(toolCall("budgeted-tool"));
    },
    (_messages, { scope }) => {
      assert.equal(scope.ledger, ledger);
      const error = new Error("预算请求额度已耗尽");
      error.name = "TaskBudgetLimitError";
      throw error;
    },
  ] });
  const result = await runtime.loop.run("开始", observer);
  assert.equal(runtime.executions[0].context.scope.ledger, ledger);
  assert.equal(result.status, "limited");
  assert.equal(result.reason, "预算请求额度已耗尽");
});

test("审批断点经过重新加载后可批准或拒绝，且后续工具仍走 Hook", async t => {
  for (const decision of ["approved", "rejected"]) {
    await t.test(decision, async t => {
      const checks = [];
      const denials = [];
      let rejectSession;
      const install = hooks => {
        hooks.beforeTool("approval", input => {
          checks.push(input.callId);
          if (input.callId !== "approval-call") return { allow: true };
          return { allow: "suspend", policyHash: "policy-v1", reason: "需要审批" };
        });
        hooks.onDenied("audit", input => {
          assert.equal(rejectSession.snapshot().at(-1).toolCallId, "already-done");
          assert.equal(rejectSession.records().at(-1).action, "rejected");
          denials.push(input);
        });
      };
      const first = await harness(t, {
        turns: [toolTurn(toolCall("already-done"), toolCall("approval-call", 2), toolCall("later", 3))],
        install,
      });
      const paused = await first.loop.run("开始", observer, { rootTaskId: "root", parentRunId: "parent" });
      assert.equal(paused.status, "suspended");
      assert.equal(paused.checkpoint.batchIndex, 1);
      assert.deepEqual(first.executions.map(item => item.args.value), [1]);
      assert.deepEqual(first.session.pendingCheckpoints(), [paused.checkpoint]);
      await assert.rejects(first.loop.run("并行任务", observer), /suspended/);
      const initial = first.session.records();
      await first.app.close();
      const resumed = await harness(t, { cwd: first.cwd, initial, install, turns: [assistantReply({ text: "已续跑" })] });
      rejectSession = resumed.session;
      const outcome = decision === "approved"
        ? await resumed.loop.resumeCheckpoint(paused.checkpoint.id, decision, observer, { decidedBy: "reviewer" })
        : await resumed.loop.run("", observer, { resumeCheckpoint: { checkpointId: paused.checkpoint.id, decision, reason: "拒绝原因" } });
      assert.equal(outcome.status, "completed");
      assert.equal(outcome.runId, paused.runId);
      assert.equal(outcome.modelRequests, 2);
      assert.deepEqual(checks, decision === "approved"
        ? ["already-done", "approval-call", "approval-call", "later"]
        : ["already-done", "approval-call", "later"]);
      assert.deepEqual(resumed.executions.map(item => item.args.value), decision === "approved" ? [2, 3] : [3]);
      const results = resumed.session.snapshot().filter(item => item.role === "toolResult");
      assert.deepEqual(results.map(item => item.toolCallId), ["already-done", "approval-call", "later"]);
      assert.equal(results[1].isError, decision === "rejected");
      assert.equal(resumed.model.calls[0].options.scope.parentRunId, "parent");
      assert.equal(resumed.model.calls[0].options.scope.rootTaskId, "root");
      assert.deepEqual(resumed.session.pendingCheckpoints(), []);
      assert.deepEqual(denials.map(({ callId, blockedBy, reason }) => [callId, blockedBy, reason]),
        decision === "rejected" ? [["approval-call", "approval", "拒绝原因"]] : []);
      if (decision === "rejected") assert.equal(denials[0].signal, resumed.model.calls[0].options.signal);
    });
  }
});

test("审批决议落盘后中断，重载补齐未确认结果且不重放工具或拒绝 Hook", async t => {
  for (const decision of ["approved", "rejected"]) {
    await t.test(decision, async t => {
      const controller = new AbortController();
      const cancelReason = new Error("审批收束期间取消");
      let denialCount = 0;
      let runtime;
      function cancel(signal) {
        assert.equal(runtime.session.records().at(-1).action, decision);
        controller.abort(cancelReason);
        signal.throwIfAborted();
      }
      const install = hooks => {
        hooks.beforeTool("approval", () => ({ allow: "suspend", policyHash: "policy-v1", reason: "需要审批" }));
        hooks.onDenied("audit", ({ reason, scope, signal }) => {
          denialCount++;
          assert.equal(reason, "人工拒绝原因");
          assert.equal(signal, scope.signal);
          cancel(signal);
        });
      };
      runtime = await harness(t, {
        install, turns: [toolTurn(toolCall("reviewed"), toolCall("later", 2))],
        execute(_args, { signal }) { cancel(signal); },
      });
      const paused = await runtime.loop.run("开始", observer);
      const cancelled = await runtime.loop.resumeCheckpoint(paused.checkpoint.id, decision, observer,
        { signal: controller.signal, reason: "人工拒绝原因" });
      assert.equal(cancelled.status, "cancelled");
      assert.deepEqual(runtime.session.pendingCheckpoints(), []);
      assert.equal(runtime.session.snapshot().at(-1).role, "assistant");
      assert.equal(runtime.executions.length, decision === "approved" ? 1 : 0);

      const initial = runtime.session.records();
      await runtime.app.close();
      const resumed = await harness(t, { cwd: runtime.cwd, initial, install, turns: [assistantReply({ text: "已恢复" })] });
      assert.equal((await resumed.loop.run("继续", observer)).status, "completed");
      const [reviewed, later] = resumed.model.calls[0].messages.filter(item => item.role === "toolResult");
      assert.equal(reviewed.toolCallId, "reviewed");
      assert.deepEqual(reviewed.details, { status: "interrupted", checkpointId: paused.checkpoint.id, approval: decision });
      assert.match(reviewed.content[0].text, decision === "rejected" ? /人工拒绝原因/ : /未确认/);
      assert.equal(later.toolCallId, "later");
      assert.deepEqual(later.details, { status: "interrupted" });
      assert.equal(resumed.executions.length, 0);
      assert.equal(denialCount, decision === "rejected" ? 1 : 0);
    });
  }
});

test("单步循环在提交工具批次后停在单步边界", async t => {
  const runtime = await harness(t, { singleStep: true, turns: [toolTurn(toolCall("first"))] });
  const result = await runtime.loop.run("/feedback 作为普通输入", observer);
  assert.equal(result.status, "limited");
  assert.equal(result.reason, "single_step");
  assert.equal(runtime.session.snapshot()[0].content, "/feedback 作为普通输入");
  assert.equal(runtime.session.snapshot().at(-1).toolCallId, "first");
  assert.equal(runtime.model.calls.length, 1);
});

test("subagent 使用角色窗口，审批重新加载后继续路由到 subagent", async t => {
  const subagent = { provider: "fake", id: "child", role: "subagent" };
  const modelRoutes = {
    group: { subagent },
    limitsFor: role => role === "subagent" ? { contextWindow: 500, maxOutputTokens: 50 }
      : { contextWindow: 128_000, maxOutputTokens: 4096 },
  };
  const limits = { contextWindow: 128_000, maxOutputTokens: 4096 };
  const install = hooks => hooks.beforeTool("approval", () => ({
    allow: "suspend", policyHash: "policy-v1", reason: "需要审批",
  }));
  const first = await harness(t, { modelRoutes, limits, install, turns: [toolTurn(toolCall("child-tool"))] });
  const paused = await first.loop.run("子任务", observer, { kind: "subagent" });
  assert.equal(paused.status, "suspended");
  assert.equal(first.model.calls[0].options.role, "subagent");
  assert.equal(first.model.calls[0].options.maxOutputTokens, 50);
  assert.equal(first.session.lastRequest().role, "subagent");
  assert.equal(first.loop.inspect().context.inputBudget, 425);
  const initial = first.session.records();
  await first.app.close();

  const resumed = await harness(t, {
    cwd: first.cwd, initial, modelRoutes, limits, install, turns: [assistantReply({ text: "子任务完成" })],
  });
  assert.equal((await resumed.loop.resumeCheckpoint(paused.checkpoint.id, "approved", observer)).status, "completed");
  assert.equal(resumed.model.calls[0].options.role, "subagent");
  assert.equal(resumed.model.calls[0].options.maxOutputTokens, 50);
  assert.equal(resumed.session.lastRequest().role, "subagent");

  const narrow = await harness(t, { modelRoutes, limits });
  const tooLarge = await narrow.loop.run("a".repeat(2400), observer, { kind: "subagent" });
  assert.equal(tooLarge.status, "limited");
  assert.match(tooLarge.reason, /context_limit/);
  assert.equal(narrow.model.calls.length, 0);
});

test("subagent 支持角色查询接口，模型组缺少角色时回退 lead", async t => {
  const lead = { provider: "fake", id: "parent", role: "lead" };
  const subagent = { provider: "fake", id: "child", role: "subagent" };
  const modelLimits = { contextWindow: 1000, maxOutputTokens: 100 };
  for (const [modelRoutes, expected] of [
    [{ selectionFor: role => role === "subagent" ? subagent : lead }, "subagent"],
    [{ limitsFor: () => modelLimits }, "subagent"],
    [{ group: { lead }, limitsFor(role) { assert.equal(role, "lead"); return modelLimits; } }, "lead"],
  ]) {
    const runtime = await harness(t, { modelRoutes, turns: [assistantReply({ text: "完成" })] });
    const run = runtime.loop.run("子任务", observer, { kind: "subagent" });
    const supplement = await runtime.loop.supplement("子任务约束");
    assert.equal((await run).status, "completed");
    assert.equal(runtime.model.calls[0].options.role, expected);
    assert.equal(runtime.session.lastRequest().role, expected);
    assert.deepEqual(runtime.session.lastRequest().supplementIds, [supplement.id]);
  }
});

test("执行器将工具错误转为结果，Hook 和序列化错误向上抛", async t => {
  const hookError = new Error("Hook 失败");
  const runtime = await harness(t, {
    execute({ value }) {
      if (value === 1) throw new Error("工具抛错");
      return { content: [{ type: "text", text: "无效结果" }], details: { value: 1n } };
    },
    install(hooks) { hooks.beforeTool("failed-hook", input => {
      if (input.callId === "failed-hook") throw hookError;
      return { allow: true };
    }); },
  });
  const commits = [];
  const options = {
    cwd: runtime.cwd, scope: { runId: "executor", signal: new AbortController().signal, environment: runtime.environment },
    notice() {}, async commit(result) { commits.push(result); },
  };
  const executor = runtime.app.get(ExecutorToken);
  await executor.executeBatch([
    { ...toolCall("unknown"), name: "hidden" }, toolCall("args", "非法"), toolCall("error"),
  ], options);
  assert.deepEqual(commits.map(result => [result.toolCallId, result.isError]), [["unknown", true], ["args", true], ["error", true]]);
  await assert.rejects(executor.executeBatch([toolCall("failed-hook")], options), error => error.cause === hookError);
  await assert.rejects(executor.executeBatch([toolCall("bad-json", 2)], options), /JSON/);
  assert.equal(commits.length, 3);
});

test("审批续跑重新检查策略变化与独立的审批 Hook", async t => {
  let policyHash = "policy-v1";
  const runtime = await harness(t, {
    turns: [toolTurn(toolCall("approval-chain")), assistantReply({ text: "完成" })],
    install(hooks) {
      hooks.beforeTool("first-policy", () => ({ allow: "suspend", policyHash, reason: "第一项检查" }));
      hooks.beforeTool("second-policy", () => ({ allow: "suspend", policyHash, reason: "第二项检查" }));
    },
  });
  const first = await runtime.loop.run("开始", observer);
  assert.equal(first.checkpoint.hookOwner, "first-policy");
  assert.equal(first.checkpoint.policyHash, "policy-v1");

  policyHash = "policy-v2";
  const changed = await runtime.loop.resumeCheckpoint(first.checkpoint.id, "approved", observer);
  assert.equal(changed.status, "suspended");
  assert.equal(changed.checkpoint.hookOwner, "first-policy");
  assert.equal(changed.checkpoint.policyHash, "policy-v2");

  const second = await runtime.loop.resumeCheckpoint(changed.checkpoint.id, "approved", observer);
  assert.equal(second.status, "suspended");
  assert.equal(second.checkpoint.hookOwner, "second-policy");
  assert.equal(second.checkpoint.policyHash, "policy-v2");
  assert.equal(runtime.executions.length, 0);

  const completed = await runtime.loop.resumeCheckpoint(second.checkpoint.id, "approved", observer);
  assert.equal(completed.status, "completed");
  assert.equal(runtime.executions.length, 1);
  assert.deepEqual(runtime.session.pendingCheckpoints(), []);
});

test("旧版审批断点缺少 Hook 所属插件时由当前策略重新挂起", async t => {
  const install = hooks => hooks.beforeTool("approval", () => ({
    allow: "suspend", policyHash: "policy-v1", reason: "需要审批",
  }));
  const first = await harness(t, { turns: [toolTurn(toolCall("legacy"))], install });
  const paused = await first.loop.run("开始", observer);
  const initial = structuredClone(first.session.records());
  for (const record of initial) {
    if (record.type === "checkpoint") delete record.checkpoint.hookOwner;
    if (record.type === "run-end") delete record.result.checkpoint.hookOwner;
  }
  await first.app.close();

  const resumed = await harness(t, { cwd: first.cwd, initial, install });
  const result = await resumed.loop.resumeCheckpoint(paused.checkpoint.id, "approved", observer);
  assert.equal(result.status, "suspended");
  assert.equal(result.checkpoint.hookOwner, "approval");
  assert.notEqual(result.checkpoint.id, paused.checkpoint.id);
  assert.equal(resumed.executions.length, 0);
});

test("每次批准只放行一个匹配的挂起，后续安全 Hook 仍可拒绝", async t => {
  const runtime = await harness(t, {
    turns: [toolTurn(toolCall("blocked")), assistantReply({ text: "完成" })],
    install(hooks) {
      const suspend = () => ({ allow: "suspend", policyHash: "same", reason: "需要审批" });
      hooks.beforeTool("approval", suspend);
      hooks.beforeTool("approval", suspend);
      hooks.beforeTool("safety", () => ({ allow: false, reason: "禁止此调用" }));
    },
  });
  const first = await runtime.loop.run("开始", observer);
  const second = await runtime.loop.resumeCheckpoint(first.checkpoint.id, "approved", observer);
  assert.equal(second.status, "suspended");
  assert.notEqual(second.checkpoint.id, first.checkpoint.id);
  assert.equal((await runtime.loop.resumeCheckpoint(second.checkpoint.id, "approved", observer)).status, "completed");
  assert.equal(runtime.executions.length, 0);
  const result = runtime.model.calls[1].messages.at(-1);
  assert.equal(result.toolCallId, "blocked");
  assert.deepEqual(result.details, { blockedBy: "safety", reason: "禁止此调用" });
});

test("执行环境根目录独立于会话 cwd 时，工具与 Hook 使用 environment.root，子目录会话仍保留原 cwd", async t => {
  const project = await tempProject(t);
  const isolatedRoot = `${project.scratchDir}/isolated-worktree`;
  const hookCwds = [];
  const isolated = await harness(t, {
    cwd: project.cwd,
    environmentRoot: isolatedRoot,
    turns: [toolTurn(toolCall("in-worktree")), assistantReply({ text: "完成" })],
    install(hooks) {
      hooks.beforeTool("observe", input => { hookCwds.push(["before", input.cwd]); return { allow: true }; });
      hooks.afterTool("observe", input => { hookCwds.push(["after", input.cwd]); });
    },
  });
  assert.equal((await isolated.loop.run("开始", observer)).status, "completed");
  assert.equal(isolated.session.header.cwd, project.cwd);
  assert.equal(isolated.executions[0].context.cwd, isolatedRoot);
  assert.deepEqual(hookCwds, [["before", isolatedRoot], ["after", isolatedRoot]]);

  const subCwd = `${project.cwd}/packages/sub`;
  const nested = await harness(t, {
    cwd: subCwd,
    environmentRoot: project.cwd,
    turns: [toolTurn(toolCall("in-subdir")), assistantReply({ text: "完成" })],
  });
  assert.equal((await nested.loop.run("开始", observer)).status, "completed");
  assert.equal(nested.executions[0].context.cwd, subCwd);
});

test("临时模型错误在安全提交失败终态后可继续下一轮，日志写坏仍进入 faulted 停机保护", async t => {
  const transient = await harness(t, {
    turns: [
      () => { throw new Error("openai-compat 请求失败（HTTP 503）：服务暂不可用"); },
      assistantReply({ text: "恢复后正常回答" }),
    ],
  });
  await assert.rejects(transient.loop.run("第一轮", observer), /HTTP 503/);
  assert.equal(transient.session.writable, true);
  assert.equal(transient.session.records().filter(record => record.type === "run-end").at(-1)?.result.status, "failed");
  const recovered = await transient.loop.run("第二轮", observer);
  assert.equal(recovered.status, "completed");
  assert.equal(transient.model.calls.length, 2);

  const records = [];
  const broken = await harness(t, {
    store: provide("broken-store", StoreToken, {
      async load() { return records; },
      async append(record) {
        if (record.type === "request") throw new Error("磁盘已满");
        records.push(structuredClone(record));
      },
      async close() {},
    }),
    turns: [assistantReply({ text: "不会到达" })],
  });
  await assert.rejects(broken.loop.run("写坏", observer), /磁盘已满/);
  assert.equal(broken.session.writable, false);
  await assert.rejects(broken.loop.run("再次尝试", observer), /faulted/);
});

test("output_limit 在剩余预算内有界续跑，截断的工具调用不执行并补齐错误回执，超上限严格止损", async t => {
  await t.test("纯文本截断经尾部观察续跑完成", async st => {
    const notices = [];
    const runtime = await harness(st, {
      limits: { maxRequests: 4 },
      turns: [
        assistantReply({ text: "前半段回复", stopReason: "length" }),
        assistantReply({ text: "后半段收尾" }),
      ],
    });
    const result = await runtime.loop.run("长任务", { text() {}, notice(owner, text) { notices.push([owner, text]); } });
    assert.equal(result.status, "completed");
    assert.equal(result.modelRequests, 2);
    assert.ok(notices.some(([owner, text]) => owner === "loop" && /第 1\/2 次续跑/.test(text)));
    const secondTail = runtime.model.calls[1].messages.at(-1);
    assert.equal(secondTail.role, "user");
    assert.match(secondTail.content, /output-limit-continuation/);
    const reparsed = parseSessionLog(runtime.session.records().map(record => JSON.stringify(record)).join("\n") + "\n");
    assert.equal(reparsed.runs[0].status, "completed");
  });

  await t.test("含半截工具调用的截断响应不执行工具，补齐 truncated toolResult 后安全续跑", async st => {
    const runtime = await harness(st, {
      limits: { maxRequests: 4 },
      turns: [
        assistantReply({ content: [{ type: "text", text: "准备编辑" }, toolCall("cut-call", 7)], stopReason: "length" }),
        assistantReply({ text: "已拆小后完成" }),
      ],
    });
    const result = await runtime.loop.run("大修改", observer);
    assert.equal(result.status, "completed");
    assert.equal(runtime.executions.length, 0);
    const toolResults = runtime.session.snapshot().filter(message => message.role === "toolResult");
    assert.equal(toolResults.length, 1);
    assert.equal(toolResults[0].toolCallId, "cut-call");
    assert.equal(toolResults[0].isError, true);
    assert.deepEqual(toolResults[0].details, { status: "truncated", reason: "output_limit" });
    const reparsed = parseSessionLog(runtime.session.records().map(record => JSON.stringify(record)).join("\n") + "\n");
    assert.equal(reparsed.runs[0].status, "completed");
  });

  await t.test("连续截断超过续跑上限、预算耗尽或显式关闭续跑时均以 output_limit 止损", async st => {
    const capped = await harness(st, {
      limits: { maxRequests: 10, maxOutputLimitContinuations: 1 },
      turns: [
        assistantReply({ text: "第一次截断", stopReason: "length" }),
        assistantReply({ text: "第二次仍截断", stopReason: "length" }),
      ],
    });
    const cappedResult = await capped.loop.run("超上限", observer);
    assert.equal(cappedResult.status, "limited");
    assert.equal(cappedResult.reason, "output_limit");
    assert.equal(cappedResult.modelRequests, 2);

    const noBudget = await harness(st, {
      limits: { maxRequests: 1 },
      turns: [assistantReply({ text: "唯一一次截断", stopReason: "length" })],
    });
    const noBudgetResult = await noBudget.loop.run("无余量", observer);
    assert.equal(noBudgetResult.status, "limited");
    assert.equal(noBudgetResult.reason, "output_limit");
    assert.equal(noBudgetResult.modelRequests, 1);

    const disabled = await harness(st, {
      limits: { maxRequests: 5, maxOutputLimitContinuations: 0 },
      turns: [assistantReply({ text: "关闭续跑", stopReason: "length" })],
    });
    const disabledResult = await disabled.loop.run("禁用", observer);
    assert.equal(disabledResult.status, "limited");
    assert.equal(disabledResult.reason, "output_limit");
    assert.equal(disabledResult.modelRequests, 1);
  });
});
