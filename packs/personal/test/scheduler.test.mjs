import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  BudgetLedgerToken, ExecutionEnvironmentToken, SessionToken, contextPlugin, hooksPlugin, jsonlStorePlugin, loopPlugin,
  memoryStorePlugin, parseSessionLogV4, serialExecutorPlugin, sessionPlugin, toolsPlugin,
} from "@smelter/core";
import { boot } from "@smelter/kernel";
import { budgetLedgerPlugin } from "@smelter/models";
import { httpJudgePlugin } from "@smelter/pack-judge-router";
import { assistantReply, createFakeModel, createMockFetch, tempProject } from "../../../packages/test-kit/src/index.ts";
import { createScheduler, matchesCron, schedulerPlugin, SchedulerToken } from "../dist/scheduler.js";

let project;
let previousEnv;
const previousCwd = process.cwd();

before(async () => {
  project = await tempProject();
  previousEnv = Object.fromEntries(Object.keys(project.env).map(key => [key, process.env[key]]));
  Object.assign(process.env, project.env);
  process.chdir(project.cwd);
});

after(async () => {
  process.chdir(previousCwd);
  for (const [key, value] of Object.entries(previousEnv ?? {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await project?.cleanup();
});

const heartbeat = (options = {}) => ({
  id: "heartbeat", name: "心跳", intervalMs: 100, prompt: "检查项目", sessionId: "primary", ...options,
});

const configuration = { systemPrompt: "固定前缀", sources: [], plugins: [] };
const environment = () => ({ kind: "test", root: project.cwd });

async function bootScheduler(t, install, model, extra = [], store = memoryStorePlugin()) {
  const plugin = install("fixture");
  const app = await boot([
    store, sessionPlugin({ cwd: project.cwd }),
    { name: "test-environment", requires: [], setup(ctx) { ctx.provide(ExecutionEnvironmentToken, environment()); } },
    model.plugin, hooksPlugin(), toolsPlugin(), contextPlugin(), serialExecutorPlugin(),
    ...extra,
    loopPlugin(configuration, { bindBudgetLedger: extra.length > 0 }),
    {
      ...plugin,
      requires: [...new Set([SessionToken, ...plugin.requires])],
      setup(ctx) { return install(ctx.get(SessionToken).header.sessionId).setup(ctx); },
    },
  ]);
  t.after(() => app.close());
  return { app, model, session: app.get(SessionToken), scheduler: app.get(SchedulerToken) };
}

test("cron 支持标准字段、UTC、星期日别名以及日期和星期的或语义", () => {
  const tuesday = new Date("2026-12-01T22:30:59+08:00");
  const sunday = new Date("2026-12-06T14:30:00Z");
  assert.equal(matchesCron("*/15 12-14 * 1,12 1-5", tuesday), true);
  assert.equal(matchesCron("31 14 * 12 *", tuesday), false);
  assert.equal(matchesCron("30 14 1 12 0", tuesday), true);
  assert.equal(matchesCron("30 14 1 12 7", sunday), true);
  assert.equal(matchesCron("30 14 2 12 7", tuesday), false);
  assert.equal(matchesCron("30 14 */2 12 2", tuesday), true);
  for (const expression of ["* * * *", "* * * * * *", "60 * * * *", "0 24 * * *", "0 0 0 * *",
    "0 0 * 13 *", "0 0 * * 8", "*/0 * * * *", "*/61 * * * *", "50-10 * * * *", "1, * * * *",
    "0 0 * * MON", "0 0 -1 * *", "0 0 * 1.5 *"]) {
    assert.throws(() => matchesCron(expression, tuesday), /cron/, expression);
  }
  assert.throws(() => matchesCron("* * * * *", new Date(NaN)), /有效日期/);
});

test("定时任务在启动时校验配置和时钟", async () => {
  const options = { recordEvent() {}, resolveSession() { throw new Error("不应解析会话"); }, now: () => 0 };
  for (const job of [heartbeat({ intervalMs: 0 }), heartbeat({ intervalMs: undefined }), heartbeat({ cron: "* * * * *" }),
    heartbeat({ name: " " }), heartbeat({ minCooldownMs: -1 }), heartbeat({ maxRuns: 0 }), heartbeat({ preFilter: { question: "" } })]) {
    assert.throws(() => createScheduler({ ...options, jobs: [job] }), /任务/);
  }
  assert.throws(() => createScheduler({ ...options, jobs: [heartbeat(), heartbeat()] }), /唯一/);
  assert.throws(() => createScheduler({ ...options, jobs: [], maxConcurrency: 0 }), /maxConcurrency/);
  assert.throws(() => createScheduler({ ...options, jobs: [], now: () => Infinity }), /调度时间无效/);
  const scheduler = createScheduler({ ...options, jobs: [] });
  await assert.rejects(scheduler.tick(NaN), /调度时间无效/);
  await scheduler.stop();
});

test("确定性心跳跳过主模型，间隔唤醒合并欠期并保护冷却和运行次数", async t => {
  const attempts = [];
  const options = {
    now: () => 0, autoStart: false,
    jobs: [heartbeat({ preFilter: ({ now }) => { attempts.push(now); return now === 100 ? "skip" : "run"; },
      maxRuns: 1, minCooldownMs: 250 })],
  };
  const model = createFakeModel([assistantReply()]);
  const makePlugin = sessionId => schedulerPlugin({ ...options, jobs: options.jobs.map(job => ({ ...job, sessionId })) });
  const { scheduler, session } = await bootScheduler(t, makePlugin, model);

  await scheduler.tick(99);
  await scheduler.tick(100);
  await scheduler.tick(100);
  await scheduler.tick(200);
  assert.equal(model.calls.length, 0);
  assert.deepEqual(attempts, [100]);
  assert.deepEqual(session.records().filter(record => record.type === "plugin-event").map(record =>
    [record.eventType, record.payload.reason, record.payload.timestamp]),
  [["job-skipped", "pre-filter", 100], ["job-skipped", "cooldown", 200]]);

  await scheduler.tick(1_050);
  await scheduler.tick(1_050);
  await scheduler.tick(2_000);
  assert.deepEqual(attempts, [100, 1_050]);
  assert.equal(model.calls.length, 1);
  assert.ok(session.records().some(record => record.type === "run-start" && record.kind === "scheduled"));
});

test("cron 只运行唤醒时匹配的分钟，同一分钟重复 tick 不重跑", async () => {
  const calls = [];
  const scheduler = createScheduler({
    jobs: [heartbeat({ intervalMs: undefined, cron: "1 * * * *" }), heartbeat({ id: "disabled", enabled: false })],
    now: () => 0, recordEvent() { assert.fail("不应产生跳过事件"); },
    resolveSession: () => ({ loop: { async run(prompt) { calls.push(prompt); } } }),
  });
  await scheduler.tick(62 * 60_000);
  assert.equal(calls.length, 0);
  await scheduler.tick(121 * 60_000);
  await scheduler.tick(121 * 60_000 + 100);
  assert.deepEqual(calls, ["检查项目"]);
  await scheduler.stop();
});

const judgeUrl = "http://judge.example.test/decision";
const judgePolicy = {
  maxRequests: 2, maxUsd: 0, maxOutputTokens: 20, rateSource: "test", verifiedAt: "2026-12-01",
  ratesByModel: { "local-http": { input: 0, output: 0, cacheRead: 0, explicitZero: true } },
};

test("HTTP Judge 请求先写入目标 Session，辅助响应与调度共用根任务预算", async t => {
  const sessionPath = join(project.sessionsDir, "scheduler-judge.jsonl");
  const callIds = [];
  let session;
  const mock = createMockFetch(["skip", "run"].map((choice, index) => ({
    url: judgeUrl, method: "POST",
    async handle({ body }) {
      const request = JSON.parse(body);
      assert.deepEqual(request.options, ["run", "skip"]);
      assert.match(request.instruction, /是否有新事项/);
      assert.equal(request.input, `当前状态 ${(index + 1) * 100}`);
      const records = parseSessionLogV4(await readFile(sessionPath, "utf8"));
      const saved = records.findLast(record => record.type === "request" && record.role === "judge");
      assert.equal(session.resolveRequestMessages(saved)[1].content, body);
      callIds.push(saved.callId);
      return Response.json({ choice, usage: { input: 5, output: 1 } });
    },
  })));
  const extra = [budgetLedgerPlugin(judgePolicy, { useSession: true }), httpJudgePlugin({
    protocol: "local-http", url: judgeUrl, fetch: mock.fetch, useSession: true, bindBudgetLedger: true,
  })];
  const model = createFakeModel([assistantReply()]);
  const makePlugin = sessionId => schedulerPlugin({
    jobs: [heartbeat({ sessionId, preFilter: { question: "是否有新事项", input: ({ now }) => `当前状态 ${now}` } })],
    now: () => 0, autoStart: false,
  });
  const setup = await bootScheduler(t, makePlugin, model, extra, jsonlStorePlugin(sessionPath));
  const { app, scheduler } = setup;
  session = setup.session;
  await scheduler.tick(100);
  assert.equal(model.calls.length, 0);
  assert.ok(session.records().some(record => record.type === "plugin-event" && record.eventType === "job-skipped"));
  await scheduler.tick(200);
  mock.assertExhausted();
  assert.equal(model.calls.length, 1);
  const ledger = app.get(BudgetLedgerToken);
  assert.equal(model.calls[0].options.scope.ledger, ledger);
  const records = parseSessionLogV4(await readFile(sessionPath, "utf8"));
  const reservations = records.filter(record => record.type === "budget-reservation");
  assert.equal(reservations.length, 2);
  assert.deepEqual(reservations.map(record => record.key.callId), callIds);
  assert.deepEqual(records.filter(record => record.type === "aux-response" && record.role === "judge")
    .map(record => [record.callId, record.response.content[0].text]), [[callIds[0], "skip"], [callIds[1], "run"]]);
  assert.notEqual(reservations[0].key.rootTaskId, reservations[1].key.rootTaskId);
  assert.equal(reservations[1].key.rootTaskId, model.calls[0].options.scope.rootTaskId);
  assert.equal(ledger.state().activeInFlight, 0);
});

test("未绑定 Session 的 HTTP Judge 在预留和发送前失败", async t => {
  const mock = createMockFetch([]);
  const extra = [budgetLedgerPlugin(judgePolicy, { useSession: true }), httpJudgePlugin({
    protocol: "local-http", url: judgeUrl, fetch: mock.fetch, bindBudgetLedger: true,
  })];
  const model = createFakeModel([]);
  const { app, scheduler, session } = await bootScheduler(t, sessionId => schedulerPlugin({
    jobs: [heartbeat({ sessionId, preFilter: { question: "是否有新事项" } })], now: () => 0, autoStart: false,
  }), model, extra);

  await scheduler.tick(100);
  assert.equal(mock.requests.length, 0);
  assert.equal(app.get(BudgetLedgerToken).state().requests, 0);
  assert.equal(model.calls.length, 0);
  assert.match(session.records().find(record => record.type === "plugin-event" &&
    record.eventType === "job-failed")?.payload.reason, /先在目标会话记录 request/);
});

test("同频任务按轮转顺序取得容量，容量延后保留原到期时间", async () => {
  const calls = [];
  const scheduler = createScheduler({
    jobs: ["a", "b", "c"].map(id => heartbeat({ id, sessionId: id })),
    now: () => 0, maxConcurrency: 1, recordEvent() {},
    resolveSession: id => ({ loop: { async run() { calls.push(id); } } }),
  });

  await scheduler.tick(100);
  await scheduler.tick(200);
  await scheduler.tick(200);
  assert.deepEqual(calls, ["a", "b", "c"]);
  await scheduler.tick(200);
  assert.deepEqual(calls, ["a", "b", "c", "a"]);
  await scheduler.stop();
});

test("cron 因容量延后时可在匹配分钟过去后自动补跑", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const done = Promise.withResolvers();
  let at = 0;
  const scheduler = createScheduler({
    jobs: [heartbeat({ intervalMs: 60_000, maxRuns: 1 }),
      heartbeat({ id: "cron", sessionId: "cron", intervalMs: undefined, cron: "1 * * * *" })],
    now: () => at, recordEvent() {},
    resolveSession: id => ({ loop: { async run() {
      if (id === "cron") done.resolve();
      else { ready.resolve(); await release.promise; }
    } } }),
  });
  t.after(() => { release.resolve(); return scheduler.stop(); });
  scheduler.start();
  at = 60_000;
  const pending = scheduler.tick(at);
  await ready.promise;
  at = 120_000;
  release.resolve();
  await pending;
  t.mock.timers.tick(1);
  await done.promise;
});

test("调度器限制并发、按会话阻止重叠并等待已开始的任务退出", async () => {
  const events = [];
  const calls = [];
  const ready = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const scheduler = createScheduler({
    jobs: [heartbeat(), heartbeat({ id: "same-session" }), heartbeat({ id: "other", sessionId: "other" }),
      heartbeat({ id: "overflow", sessionId: "overflow" })],
    now: () => 0, maxConcurrency: 2, recordEvent: event => events.push(event),
    resolveSession: sessionId => ({ loop: { async run(_prompt, _observer, { signal }) {
      calls.push([sessionId, signal]);
      if (calls.length === 2) ready.resolve();
      await finish.promise;
    } } }),
  });
  const active = scheduler.tick(100);
  await ready.promise;
  await scheduler.tick(200);
  assert.deepEqual(calls.map(([id]) => id), ["primary", "other"]);
  assert.deepEqual(events.map(({ type, jobId, reason }) => [type, jobId, reason]), [
    ["job-skipped", "same-session", "session-active"], ["job-deferred", "overflow", "capacity"],
    ["job-deferred", "overflow", "capacity"], ["job-skipped", "heartbeat", "job-active"],
    ["job-skipped", "same-session", "session-active"], ["job-skipped", "other", "job-active"],
  ]);

  let closed = false;
  const stop = scheduler.stop();
  assert.equal(scheduler.stop(), stop);
  void stop.then(() => { closed = true; });
  await scheduler.tick(300);
  assert.equal(closed, false);
  assert.ok(calls.every(([, signal]) => signal.aborted));
  finish.resolve();
  await Promise.all([active, stop]);
  assert.equal(closed, true);
});

test("插件关闭会取消定时器并等待活动会话", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let at = 0;
  let clockReads = 0;
  const app = await boot([schedulerPlugin({
    jobs: [heartbeat()], now: () => { clockReads++; return at; }, recordEvent() {},
    resolveSession() { return { loop: { async run(_prompt, _observer, { signal }) {
      started.resolve(signal);
      await finish.promise;
    } } }; },
  })]);
  at = 100;
  t.mock.timers.tick(100);
  const signal = await started.promise;
  const closing = app.close();
  let closed = false;
  void closing.then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(signal.aborted, true);
  const beforeClose = clockReads;
  at = 500;
  t.mock.timers.tick(400);
  assert.equal(clockReads, beforeClose);
  assert.equal(closed, false);
  finish.resolve();
  await closing;
  assert.equal(closed, true);
});
