import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  ExecutionEnvironmentToken, HooksToken, LoopToken, SessionToken, ToolsToken, contextPlugin, hooksPlugin, jsonlStorePlugin, loopPlugin,
  memoryStorePlugin, serialExecutorPlugin, sessionPlugin, toolsPlugin,
} from "@smelter/core";
import { boot } from "@smelter/kernel";
import { assistantReply, createFakeModel, createMockFetch, tempProject } from "@smelter/test-kit";
import { detectStallSignal, httpJudgePlugin, taskMonitorPlugin, taskProgressPlugin } from "../dist/index.js";

const systemPrompt = "固定前缀\n保留空格  与标点。";
const observer = { text() {}, notice() {} };
const completed = assistantReply({ text: "验证完成" });
const check = (value, index) => assistantReply({
  stopReason: "toolUse", content: [{ type: "toolCall", id: `call-${index}`, name: "check", arguments: { value } }],
});

async function setup(t, { plugins, turns, results, cwd, store = memoryStorePlugin(), approvalCall }) {
  cwd ??= (await tempProject(t)).cwd;
  const model = createFakeModel(turns);
  const environment = { kind: "test", root: cwd };
  const app = await boot([
    store, sessionPlugin({ cwd }), model.plugin, hooksPlugin(), toolsPlugin(),
    {
      name: "monitor-test-fixture", requires: [ToolsToken, HooksToken],
      setup(ctx) {
        ctx.provide(ExecutionEnvironmentToken, environment);
        if (approvalCall) {
          ctx.get(HooksToken).beforeTool(ctx.name, ({ callId }) => callId === approvalCall
            ? { allow: "suspend", policyHash: "test-approval", reason: "需要审批" }
            : { allow: true });
        }
        let index = 0;
        return ctx.get(ToolsToken).register(ctx.name, {
          schema: { name: "check", description: "检查状态", parameters: { type: "object" } },
          async execute() { return { content: [{ type: "text", text: results[index++] }] }; },
        });
      },
    },
    ...plugins, contextPlugin(), serialExecutorPlugin(),
    loopPlugin({ systemPrompt, sources: [], plugins: [] }),
  ]);
  t?.after(() => app.close());
  return { app, model, loop: app.get(LoopToken), session: app.get(SessionToken) };
}

test("连续五轮请求的静态前缀与重叠历史字节不变，监控和进展提醒只进入动态尾部", async t => {
  const { model, loop, session } = await setup(t, {
    plugins: [
      taskMonitorPlugin({ triggerRounds: 2, windowSize: 2, cooldownSteps: 2, reminder: "停滞提醒", recordEvents: true }),
      taskProgressPlugin({ triggerRounds: 2, windowSize: 2, cooldownSteps: 2, reminder: "阶段提醒", recordEvents: true }),
    ],
    turns: [...[1, 1, 1, 1].map(check), completed],
    results: ["同一证据", "同一证据", "同一证据", "同一证据"],
  });
  assert.equal((await loop.run("检查当期任务", observer)).status, "completed");
  model.assertExhausted();
  const records = session.records();
  const requests = records.filter(record => record.type === "request" && record.role === "lead");
  const raw = session.snapshot();
  const prefix = messages => Buffer.from(JSON.stringify(messages));
  assert.equal(requests.length, 5);
  assert.equal(session.latestConfiguration().systemPrompt, systemPrompt);
  const staticPrefix = prefix([model.calls[0].messages[0]]);
  for (const [index, request] of requests.entries()) {
    const messages = model.calls[index].messages;
    assert.deepEqual(prefix(session.resolveRequestMessages(request)), prefix(messages));
    assert.deepEqual(prefix([messages[0]]), staticPrefix);
    assert.equal(messages[0].content, systemPrompt);
    const alert = [2, 4].includes(index);
    assert.equal(Boolean(request.tailObservations), alert);
    const committed = alert ? messages.slice(1, -1) : messages.slice(1);
    assert.equal(committed.length, 1 + index * 2);
    assert.deepEqual(prefix(committed), prefix(raw.slice(0, committed.length)));
    assert.doesNotMatch(JSON.stringify(committed), /停滞提醒|阶段提醒/);
    if (alert) {
      assert.deepEqual(request.tailObservations.map(({ owner, source, text }) => [owner, source, text]), [
        ["task-monitor", "rules", "停滞提醒"], ["task-progress", "rules", "阶段提醒"],
      ]);
      assert.match(messages.at(-1).content, /^\[尾部观察\]/);
      assert.match(messages.at(-1).content, /停滞提醒.*阶段提醒/s);
    }
  }
  assert.deepEqual(records.filter(record => record.type === "plugin-event").map(record =>
    [record.owner, record.payload.step, record.payload.assessment]), [
    ["task-monitor", 2, "stalled"], ["task-progress", 2, "blocked"],
    ["task-monitor", 4, "stalled"], ["task-progress", 4, "blocked"],
  ]);
});

test("中途补充保留原始目标和已完成轮次，语义判断仍只写入动态尾部", async t => {
  const url = "http://judge.invalid/monitor";
  let runtime;
  const mock = createMockFetch([
    { url, async handle({ body }) {
      const { input, options } = JSON.parse(body);
      assert.deepEqual(options, ["stalled", "on_track", "unclear"]);
      const evidence = JSON.parse(input);
      assert.equal(evidence.goal, "检查当期任务");
      assert.equal(evidence.rounds.length, 2);
      assert.deepEqual(evidence.rounds.map(round => round.results[0].text), ["第二条", "第三条"]);
      await runtime.loop.supplement("评估期间收到的新补充");
      return Response.json({ choice: "stalled" });
    } },
    { url, handle({ body }) {
      assert.deepEqual(JSON.parse(body).options, ["blocked", "progressing", "unclear"]);
      return Response.json({ choice: "progressing" });
    } },
  ]);
  runtime = await setup(t, {
    plugins: [
      httpJudgePlugin({
        url, protocol: "local-http", authMode: "none", model: "fake-judge",
        explicitZero: true, fetch: mock.fetch, useSession: true,
      }),
      taskMonitorPlugin({ triggerRounds: 3, windowSize: 2, useJudge: true }),
      taskProgressPlugin({ triggerRounds: 3, windowSize: 2, useJudge: true }),
    ],
    turns: [...[1, 2, 3].map(check), completed],
    results: ["第一条", "第二条", "第三条"],
  });
  const { session, loop, model } = runtime;
  const outcome = await loop.run("检查当期任务", {
    ...observer,
    async message(message) {
      if (message.role === "toolResult" && message.toolCallId === "call-1") {
        await loop.supplement("补充要求仍属于原任务");
      }
    },
  });
  assert.equal(outcome.status, "completed");
  const request = session.lastRequest();
  assert.deepEqual(request.tailObservations.map(({ owner, source }) => [owner, source]), [["task-monitor", "judge"]]);
  const records = session.records();
  assert.deepEqual(records.filter(record => record.type === "request" && record.role === "lead").map(record => record.index),
    [1, 2, 3, 4]);
  assert.equal(records.filter(record => record.type === "aux-response" && record.role === "judge").length, 2);
  assert.deepEqual(session.resolveRequestMessages(request).filter(message => message.role === "user")
    .slice(0, -1).map(message => message.content), ["检查当期任务", "补充要求仍属于原任务", "评估期间收到的新补充"]);
  mock.assertExhausted();
  model.assertExhausted();
});

test("审批续跑重建 RunScope 后沿用冷却，包括从会话文件重启", async t => {
  for (const restart of [false, true]) {
    await t.test(restart ? "重启" : "同一进程", async t => {
      const { cwd, scratchDir, cleanup } = await tempProject();
      let resumed;
      t.after(async () => {
        try { await resumed?.app.close(); } finally { await cleanup(); }
      });
      const path = join(scratchDir, "session.jsonl");
      const url = "http://judge.invalid/cooldown";
      const mock = createMockFetch([
        { url, handle() { return Response.json({ choice: "on_track" }); } },
        { url, handle() { return Response.json({ choice: "stalled" }); } },
      ]);
      const options = () => ({
        cwd, approvalCall: "call-2",
        plugins: [
          httpJudgePlugin({
            url, protocol: "local-http", authMode: "none", model: "fake-judge",
            explicitZero: true, fetch: mock.fetch,
          }),
          taskMonitorPlugin({ triggerRounds: 2, cooldownSteps: 2, useJudge: true }),
          taskProgressPlugin({ triggerRounds: 2, cooldownSteps: 2, recordEvents: true }),
        ],
      });
      const before = [1, 1, 1].map(check);
      const after = [check(1, 3), completed];
      const first = await setup(undefined, {
        ...options(), store: jsonlStorePlugin(path),
        turns: restart ? before : [...before, ...after], results: Array(4).fill("同一证据"),
      });
      resumed = first;
      const paused = await first.loop.run("检查当期任务", observer);
      assert.equal(paused.status, "suspended");
      if (restart) {
        first.model.assertExhausted();
        await first.app.close();
        resumed = await setup(undefined, {
          ...options(), store: jsonlStorePlugin(path, true), turns: after, results: ["同一证据", "同一证据"],
        });
      }
      const outcome = await resumed.loop.resumeCheckpoint(paused.checkpoint.id, "approved", observer);
      assert.equal(outcome.status, "completed");
      assert.equal(outcome.runId, paused.runId);
      assert.notEqual(resumed.model.calls.at(-1).options.scope, first.model.calls[0].options.scope);
      const records = resumed.session.records();
      const requests = records.filter(record => record.type === "request" && record.role === "lead");
      assert.deepEqual(requests.map(request => request.tailObservations?.map(item => item.owner)), [
        undefined, undefined, ["task-progress"], undefined, ["task-monitor", "task-progress"],
      ]);
      assert.deepEqual(records.filter(record => record.type === "plugin-event").map(record =>
        [record.owner, record.runId, record.payload.step]), [
        ["task-progress", paused.runId, 2], ["task-progress", paused.runId, 4],
      ]);
      mock.assertExhausted();
      resumed.model.assertExhausted();
    });
  }
});

test("证据驱动停滞检测命中只读探索空转与同路径错误振荡，正常验证推进零误报，且支持规则门控 Judge", async t => {
  const mkRound = (name, args, resultText, isError = false) => ({
    content: [{ type: "toolCall", id: `c-${Math.random()}`, name, arguments: args }],
    results: [{ role: "toolResult", toolCallId: "x", toolName: name, content: [{ type: "text", text: resultText }], isError, timestamp: 1 }],
  });

  // 1. 复现 bench 06/08 真实停滞：每轮都换不同的 rg / sed / read 参数，旧精确匹配规则 0 触发，新规则命中 read-only-spin。
  const spinRounds = [
    mkRound("read", { path: "src/a.ts", offset: 1, limit: 80 }, "line 1"),
    mkRound("bash", { command: "rg -n 'foo' src/" }, "src/a.ts:10"),
    mkRound("bash", { command: "sed -n '1,60p' src/b.ts" }, "code"),
    mkRound("read", { path: "src/c.ts", offset: 20, limit: 50 }, "line 20"),
    mkRound("bash", { command: "git diff --stat" }, "0 files"),
    mkRound("bash", { command: "rg -n 'bar' packages/" }, "packages/x.ts:5"),
  ];
  assert.equal(detectStallSignal(spinRounds), "read-only-spin");

  // 2. 正常推进轨迹（探索后执行测试/构建命令或写入）绝不误报。
  const healthyRounds = [
    ...spinRounds.slice(0, 4),
    mkRound("bash", { command: "npm test" }, "41/41 passed"),
    mkRound("read", { path: "src/a.ts" }, "checked"),
  ];
  assert.equal(detectStallSignal(healthyRounds), "none");

  // 3. 反复改同一文件却反复撞同一报错签名 -> error-oscillation。
  const oscillatingRounds = [
    mkRound("edit", { path: "src/types.py", oldText: "a", newText: "b" }, "ok"),
    mkRound("bash", { command: "pytest tests/test_choice.py" }, "AssertionError: expected Mode.FAST on line 42", true),
    mkRound("edit", { path: "src/types.py", oldText: "b", newText: "c" }, "ok"),
    mkRound("bash", { command: "pytest tests/test_choice.py" }, "AssertionError: expected Mode.FAST on line 48", true),
  ];
  assert.equal(detectStallSignal(oscillatingRounds), "error-oscillation");

  // 4. judgeOnSuspectOnly: 正常探索未达空转阈值时 0 次 Judge 请求，命中空转后触发 1 次 Judge 复核并可否决。
  const url = "http://judge.invalid/gated";
  let judgeCalls = 0;
  const mock = createMockFetch([{
    url,
    handle({ body }) {
      judgeCalls++;
      const payload = JSON.parse(JSON.parse(body).input);
      assert.equal(payload.signal, "read-only-spin");
      return Response.json({ choice: "stalled" });
    },
  }]);
  const cwd = (await tempProject(t)).cwd;
  const model = createFakeModel([
    assistantReply({ stopReason: "toolUse", content: [{ type: "toolCall", id: "r1", name: "read", arguments: { path: "a.ts" } }] }),
    assistantReply({ stopReason: "toolUse", content: [{ type: "toolCall", id: "r2", name: "read", arguments: { path: "b.ts" } }] }),
    assistantReply({ stopReason: "toolUse", content: [{ type: "toolCall", id: "r3", name: "read", arguments: { path: "c.ts" } }] }),
    completed,
  ]);
  const app = await boot([
    memoryStorePlugin(), sessionPlugin({ cwd }), model.plugin, hooksPlugin(), toolsPlugin(),
    {
      name: "read-fixture", requires: [ToolsToken],
      setup(ctx) {
        ctx.provide(ExecutionEnvironmentToken, { kind: "test", root: cwd });
        return ctx.get(ToolsToken).register(ctx.name, {
          schema: { name: "read", description: "读文件", parameters: { type: "object" } },
          effects: { readOnly: true },
          async execute(args) { return { content: [{ type: "text", text: `内容:${args.path}` }] }; },
        });
      },
    },
    httpJudgePlugin({ url, protocol: "local-http", authMode: "none", model: "fake-judge", explicitZero: true, fetch: mock.fetch }),
    taskMonitorPlugin({
      triggerRounds: 2, windowSize: 2, cooldownSteps: 1, readOnlySpinRounds: 3,
      useJudge: true, judgeOnSuspectOnly: true, recordEvents: true,
    }),
    contextPlugin(), serialExecutorPlugin(),
    loopPlugin({ systemPrompt, sources: [], plugins: [] }),
  ]);
  t.after(() => app.close());
  assert.equal((await app.get(LoopToken).run("修复模块", observer)).status, "completed");
  assert.equal(judgeCalls, 1);
  const events = app.get(SessionToken).records().filter(r => r.type === "plugin-event" && r.owner === "task-monitor");
  assert.deepEqual(events.map(e => [e.payload.step, e.payload.assessment, e.payload.source, e.payload.signal ?? null]), [
    [2, "on_track", "rules", null],
    [3, "stalled", "judge", "read-only-spin"],
  ]);
  mock.assertExhausted();
  model.assertExhausted();
});
