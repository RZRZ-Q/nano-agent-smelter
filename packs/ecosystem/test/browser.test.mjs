import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import {
  ExecutorToken, HooksToken, ModelToken, SessionToken, ToolsToken, hooksPlugin, jsonlStorePlugin,
  parseSessionLogV4, resolveRequestMessages, serialExecutorPlugin, sessionPlugin, toolsPlugin,
} from "@smelter/core";
import { boot } from "@smelter/kernel";
import { createBudgetLedger, createOpenAICompatModel, summarizeUsage } from "@smelter/models";
import { assistantReply, createMockFetch, tempProject } from "@smelter/test-kit";
import { planBrowserLaunch } from "../lib/mu/browser/chrome.js";
import { browserStep, runBrowserTask } from "../lib/mu/index.js";
import { BrowserJudgeToken, browserPlugin } from "../dist/index.js";

const startUrl = "https://93.184.215.14/";
const page = { url: startUrl, title: "测试页", text: "公开页面内容" };
const goal = "查阅页面";
const field = { goal, page, field: { label: "查询" }, recent_actions: [] };
const limits = { contextWindow: 16_000, maxOutputTokens: 40 };
const fin = { status: "done", code: "done", page, history: [], decisions: 1, elapsedMs: 2 };
const choices = { operation: { choice: "DONE", p: 1 } };

const policy = {
  maxRequests: 2, maxUsd: 1, maxOutputTokens: 40, rateSource: "测试费率", verifiedAt: "2026-01-01",
  ratesByModel: { "local-model": { input: 1, output: 2, cacheRead: 1 }, injected: { input: 1, output: 2, cacheRead: 1 } },
};

function fakeChrome(run, onLaunch = () => {}) {
  const profiles = [];
  let closedConnections = 0;
  let closedTabs = 0;
  const steps = [];
  const child = new EventEmitter();
  Object.assign(child, { exitCode: null, signalCode: null,
    kill(signal) { this.signalCode = signal; this.emit("exit", null, signal); },
  });
  const cdp = {
    async send(method) {
      if (method === "Browser.close") { child.exitCode = 0; child.emit("exit", 0); }
      return {};
    },
    close() { closedConnections++; },
  };
  return { profiles, steps, child, get closedConnections() { return closedConnections; },
    get closedTabs() { return closedTabs; }, runtime: {
    async launchChrome({ profileDir }) {
      profiles.push(profileDir);
      onLaunch();
      assert.ok((await stat(profileDir)).isDirectory());
      return { endpoint: "ws://fake/", profileDir, process: child };
    },
    CdpConnection: { async connect() { return cdp; } },
    BrowserSession: { async open(_cdp, start) {
      return { start, async observe() { return { ...page, url: start, actions: [] }; },
        async fresh() { return true; }, async close() { closedTabs++; } };
    } },
    runBrowserTask: run,
  } };
}

async function setup(t, chrome, options = {}, model, budget) {
  const project = await tempProject(undefined, "smelter-browser-");
  const sessionLogPath = join(project.sessionsDir, "browser-test.jsonl");
  let app;
  t.after(async () => { try { await app?.close(); } finally { await project.cleanup(); } });
  const open = resume => boot([
    jsonlStorePlugin(sessionLogPath, resume), sessionPlugin({ cwd: project.cwd }), toolsPlugin(), hooksPlugin(), serialExecutorPlugin(),
    ...(model ? [{ name: "browse-model-fixture", requires: [], setup(ctx) { ctx.provide(ModelToken, model); } }] : []),
    browserPlugin({ runtime: chrome.runtime, onStep: step => chrome.steps.push(step), ...options }),
  ]);
  app = await open(false);
  const session = app.get(SessionToken);
  const selection = model?.selection ?? { provider: "fake", id: "fixture" };
  await session.configure({ model: selection, modelGroup: model?.group, systemPrompt: "测试", sources: [],
    tools: app.get(ToolsToken).definitions(), plugins: [], budgetPolicy: budget });
  await session.startRun({ runId: "run", rootTaskId: "root", kind: "task" });
  const user = { role: "user", content: goal, timestamp: Date.now() };
  await session.appendMessage("run", user);
  await session.appendRequest({ runId: "run", callId: "main-request", index: 1, configuration: 1, role: "lead",
    contextHooks: [], messages: [{ role: "system", content: "测试", timestamp: 1 }, user] });
  const environment = { kind: "host", root: project.cwd };
  const ledger = budget && createBudgetLedger({ policy: budget, persist: record => session.appendBudget(record) });
  const controller = new AbortController();
  const scope = { environment, sessionId: session.header.sessionId, rootTaskId: "root", runId: "run", signal: controller.signal, ledger };
  async function execute(url = startUrl, commit = message => session.appendMessage(scope.runId, message)) {
    const call = { type: "toolCall", id: "browse-call", name: "browse", arguments: { goal, startUrl: url } };
    await session.appendMessage("run", assistantReply({ content: [call], stopReason: "toolUse" }));
    let result;
    await app.get(ExecutorToken).executeBatch([call], { cwd: project.cwd, scope, notice() {},
      async commit(message) { result = message; await commit(message); } });
    return result;
  }
  const records = () => parseSessionLogV4(session.records().map(record => JSON.stringify(record)).join("\n") + "\n");
  async function restart(beforeOpen) {
    await app.close();
    await beforeOpen?.();
    app = await open(true);
    return app;
  }
  return { app, session, sessionLogPath, ledger, scope, records, execute, controller, restart };
}

function modelFixture(fake, vision = true) {
  const selection = { provider: "fixture", id: "local-model" };
  const calls = [];
  const adapter = fake && createOpenAICompatModel({ modelRef: selection.id, apiModel: selection.id, authMode: "none",
    baseUrl: "https://model.invalid/v1", fetch: fake.fetch, limits });
  const model = { selection, limits, ...(vision ? { group: { lead: selection, vision: selection } } : {}),
    async generate(messages, options) {
      calls.push({ messages, options });
      if (adapter) return adapter.generate(messages, options);
      return { role: "assistant", content: [{ type: "text", text: '{"text":"示例"}' }],
        stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, timestamp: Date.now() };
    } };
  return { model, calls };
}

function sse(text, usage) {
  const chunk = { choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }], usage };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

test("macOS 无头 Chrome 使用测试钥匙串和指定的隔离 profile", () => {
  const profileDir = "/fixture/browser-profile";
  for (const [platform, headless, useMockKeychain] of [
    ["darwin", true, true], ["darwin", false, false], ["linux", true, false],
  ]) {
    const { args } = planBrowserLaunch({
      host: { platform, env: {}, home: "/fixture", exists: () => false },
      browser: { executable: "chrome", side: "native" }, profileDir, headless,
    });
    assert.equal(args.includes("--use-mock-keychain"), useMockKeychain);
    assert.ok(args.includes(`--user-data-dir=${profileDir}`));
  }
});

test("browse 拒绝私网，先校验 Bounds 再分配 Chrome profile", async t => {
  const chrome = fakeChrome(() => assert.fail("不应启动浏览任务"));
  const harness = await setup(t, chrome, { complete: () => assert.fail("不应调用模型") });
  const result = await harness.execute("http://127.0.0.1/private");
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /边界拒绝/);
  assert.equal(chrome.profiles.length, 0);
  assert.equal(harness.app.get(BrowserJudgeToken).id, "llm:browser-model");
});

for (const { setting, executable } of [
  { setting: "MU_CHROME" }, { setting: "KYRN_CHROME" }, { setting: "MU_CHROME", executable: "/fixture/chrome" },
]) {
  test(`Chrome 启动报错提到 ${setting}，${executable ? "保留显式路径的错误" : "提示配置插件路径"}`, async t => {
    const chrome = fakeChrome(() => assert.fail("不应执行浏览任务"));
    const original = `Chrome 启动失败，请检查 ${setting}`;
    chrome.runtime.launchChrome = async options => {
      assert.equal(options.executable, executable);
      throw new Error(original);
    };
    const harness = await setup(t, chrome, { executable, async complete() { assert.fail("不应调用模型"); } });
    const result = await harness.execute();
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, executable ? original
      : `${original}\n也可通过 browserPlugin({ executable }) 指定 Chrome 可执行文件。`);
  });
}

test("真实 Mu 步骤在注入浏览器完成，选择器通过 ModelToken 使用 vision", async t => {
  const fake = createMockFetch([{ method: "POST", url: "https://model.invalid/v1/chat/completions",
    handle: () => sse(JSON.stringify({ answers: choices }), { prompt_tokens: 11, completion_tokens: 2, cost: 0.003 }) }]);
  const { model, calls } = modelFixture(fake);
  const chrome = fakeChrome(runBrowserTask);
  const harness = await setup(t, chrome, {}, model, policy);
  const result = await harness.execute();
  assert.equal(result.isError, false, JSON.stringify(result.details));
  assert.equal(result.details.code, "done");
  assert.equal(result.details.decisions, 1);
  assert.equal(chrome.closedTabs, 1);
  assert.equal(chrome.child.exitCode, 0);
  await assert.rejects(stat(chrome.profiles[0]), { code: "ENOENT" });
  assert.equal(calls[0].options.role, "vision");
  assert.equal(calls[0].options.scope.ledger, harness.scope.ledger);
  assert.equal(calls[0].options.scope.rootTaskId, harness.scope.rootTaskId);
  assert.equal(calls[0].options.scope.parentRunId, harness.scope.runId);
  const records = harness.records();
  const aux = records.find(record => record.type === "aux-response");
  assert.equal(aux.callId, calls[0].options.callId);
  assert.equal(aux.role, "vision");
  assert.equal(aux.response.metering.cost, "api-reported");
  assert.equal(aux.response.usage.input, 11);
  assert.ok(records.findIndex(record => record.type === "budget-reservation") <
    records.findIndex(record => record.type === "budget-settlement"));
  assert.equal(summarizeUsage(records).roles.vision.apiUsd, 0.003);
  assert.equal(harness.ledger.state().requests, 1);
  fake.assertExhausted();
});

test("未配置 vision 时回退 lead，第二次调用受同一根预算约束", async t => {
  const fake = createMockFetch([{ method: "POST", url: "https://model.invalid/v1/chat/completions",
    handle: () => sse('{"text":"示例"}', { prompt_tokens: 11, completion_tokens: 2 }) }]);
  const { model, calls } = modelFixture(fake, false);
  const chrome = fakeChrome(async ({ writeText }) => {
    assert.equal(await writeText(field), "示例");
    await writeText(field);
    assert.fail("预算已用尽");
  });
  const harness = await setup(t, chrome, {}, model, policy);
  const key = { rootTaskId: harness.scope.rootTaskId, sessionId: harness.scope.sessionId,
    runId: harness.scope.runId, callId: "main-request", role: "lead", modelKey: "local-model" };
  await harness.ledger.reserve({ key, inputTokens: 10, outputTokens: 10, usd: 0.01 });
  await harness.ledger.settle({ key, usage: { input: 4, output: 1, cacheRead: 0, cacheWrite: 0 }, usd: 0.001 });
  const result = await harness.execute();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /task_budget_requests/);
  assert.deepEqual(calls.map(call => call.options.role), ["lead", "lead"]);
  assert.equal(new Set(calls.map(call => call.options.callId)).size, 2);
  assert.equal(harness.ledger.state().requests, 2);
  const records = harness.records();
  const aux = records.filter(record => record.type === "aux-response");
  assert.equal(aux.length, 2);
  assert.equal(aux[0].response.metering.cost, "catalog-estimate");
  assert.equal(aux[1].response.metering.cost, "unknown");
  assert.equal(result.details.usage.records.length, 2);
  fake.assertExhausted();
});

test("缺少用量证据时保持 unknown，默认全零 token 不成为已知用量", async t => {
  const { model } = modelFixture();
  const chrome = fakeChrome(async ({ writeText }) => {
    assert.equal(await writeText(field), "示例");
    return fin;
  });
  const harness = await setup(t, chrome, {}, model);
  const result = await harness.execute();
  assert.equal(result.isError, false);
  const { response } = harness.records().find(record => record.type === "aux-response");
  assert.deepEqual(response.metering, { tokens: "unknown", cost: "unknown" });
  assert.equal(response.usage, undefined);
  assert.equal(summarizeUsage(harness.records()).roles.vision.unknownUsage, 1);
});

test("运行中抛错时等待在途 writer 结算和保存，诊断包含 selector 与 writer", async t => {
  const writerStarted = Promise.withResolvers();
  const releaseWriter = Promise.withResolvers();
  const chrome = fakeChrome(async ({ writeText, engine }) => {
    await engine.decide(browserStep, { goal, page, elements: [], targets: {}, controls: {}, recentActions: [] });
    void writeText(field).catch(() => {});
    await writerStarted.promise;
    setTimeout(() => releaseWriter.resolve(), 10);
    throw new Error("浏览中途失败");
  });
  const harness = await setup(t, chrome, {
    provider: { id: "injected", async evaluate(request) {
      assert.ok(request.signal instanceof AbortSignal);
      return { answers: { operation: { type: "choice", choice: "DONE" } }, usage: { inputTokens: 5, outputTokens: 1 } };
    } },
    completionModelKey: "injected",
    async complete() {
      writerStarted.resolve();
      await releaseWriter.promise;
      return { text: '{"text":"示例"}', inputTokens: 3, outputTokens: 1,
        metering: { tokens: "reported", cost: "api-reported", totalCost: 0.004 } };
    },
  }, undefined, policy);
  const result = await harness.execute();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /浏览中途失败/);
  const records = harness.records();
  const aux = records.filter(record => record.type === "aux-response");
  const event = records.find(record => record.type === "plugin-event" && record.eventType === "browser-diagnostic");
  assert.equal(aux.length, 2);
  assert.deepEqual(event.payload.usage.records.map(item => item.kind), ["selector", "writer"]);
  assert.equal(result.details.usage.records[1].record.response.metering.totalCost, 0.004);
  assert.equal(summarizeUsage(records).budget.requests, 2);
  assert.equal(harness.ledger.state().activeInFlight, 0);
  assert.equal(records.filter(record => record.type === "budget-settlement").length, 2);
  await assert.rejects(stat(chrome.profiles[0]), { code: "ENOENT" });
});

test("外部取消先回收 Chrome，随后保存宽限期内的模型实报用量", { timeout: 2_000 }, async t => {
  const writerStarted = Promise.withResolvers();
  const releaseWriter = Promise.withResolvers();
  const chrome = fakeChrome(async ({ writeText }) => { await writeText(field); return fin; });
  const harness = await setup(t, chrome, {
    async complete() {
      writerStarted.resolve();
      await releaseWriter.promise;
      return { text: '{"text":"示例"}', inputTokens: 3, outputTokens: 1,
        metering: { tokens: "reported", cost: "api-reported", totalCost: 0.004 } };
    },
    completionModelKey: "injected",
  }, undefined, policy);
  const task = harness.execute();
  await writerStarted.promise;
  const exited = once(chrome.child, "exit", { signal: t.signal });
  harness.controller.abort(new Error("用户取消浏览"));
  try {
    await exited;
    assert.equal(chrome.child.signalCode, "SIGTERM");
  } finally {
    releaseWriter.resolve();
  }
  await assert.rejects(task, /用户取消浏览/);
  let records = parseSessionLogV4(await readFile(harness.sessionLogPath, "utf8"));
  const diagnostic = records.find(record => record.type === "plugin-event" && record.eventType === "browser-diagnostic");
  assert.equal(diagnostic.payload.usage.records[0].record.response.metering.totalCost, 0.004);
  assert.equal(records.filter(record => record.type === "budget-settlement").length, 1);
  assert.ok(harness.session.interruptedToolBatch());
  assert.equal(records.filter(record => record.type === "aux-response").length, 0);
  await harness.session.appendMessage("run", { role: "toolResult", toolCallId: "browse-call", toolName: "browse",
    isError: true, content: [{ type: "text", text: "恢复时补记取消结果" }], timestamp: Date.now() });
  const hooks = harness.app.get(HooksToken);
  await hooks.prepareTail({ cwd: harness.scope.environment.root, signal: new AbortController().signal, scope: harness.scope,
    committedMessages: [], tailObservations: [] });
  records = harness.records();
  assert.equal(summarizeUsage(records).roles.vision.apiUsd, 0.004);
});

for (const { name, advanceRevision } of [
  { name: "重启后按子 run 已绑定 revision 幂等续写部分投影" },
  { name: "重启升 revision 后，已部分投影的旧子 run 安全收尾", advanceRevision: true },
]) {
  test(name, async t => {
    const chrome = fakeChrome(async ({ writeText }) => {
      for (let i = 0; i < 3; i++) await writeText(field);
      return fin;
    });
    const harness = await setup(t, chrome, { async complete() { return { text: '{"text":"示例"}' }; } });
    const { session, scope } = harness;
    let toolResult;
    await assert.rejects(harness.execute(startUrl, message => {
      toolResult = message;
      throw new Error("父工具结果尚未落盘");
    }), /父工具结果尚未落盘/);
    const entries = harness.records().filter(record => record.type === "plugin-event" &&
      record.eventType === "browser-session-record").map(record => record.payload.record);
    const start = entries.find(record => record.type === "run-start");
    const requests = entries.filter(record => record.type === "request");
    const responses = entries.filter(record => record.type === "aux-response");
    const blobs = new Map(entries.filter(record => record.type === "blob").map(record => [record.hash, record]));
    assert.equal(requests.length, 3);
    assert.equal(responses.length, 3);
    await session.appendMessage(scope.runId, toolResult);
    await session.startRun(start);
    for (const request of requests.slice(0, 2)) {
      await session.appendRequest({ ...request, configuration: 1, messages: resolveRequestMessages(request, blobs) });
    }
    await session.appendAuxResponse(responses[0]);

    let app = await harness.restart();
    const resumed = app.get(SessionToken);
    if (advanceRevision) {
      await resumed.configure({ ...resumed.latestConfiguration(), systemPrompt: "下一版配置" });
    }
    const publish = () => app.get(HooksToken).prepareTail({
      cwd: scope.environment.root, signal: scope.signal, scope, committedMessages: [], tailObservations: [],
    });
    await publish();
    const after = parseSessionLogV4(await readFile(harness.sessionLogPath, "utf8"));
    assert.equal(after.filter(record => record.type === "run-start" && record.runId === start.runId).length, 1);
    const child = after.filter(record => record.runId === start.runId);
    const projectedRequests = child.filter(record => record.type === "request");
    const projectedResponses = child.filter(record => record.type === "aux-response");
    const outcomes = after.filter(record => record.type === "run-end" && record.result.runId === start.runId);
    if (advanceRevision) {
      const interruptions = child.filter(record => record.type === "plugin-event" &&
        record.eventType === "browser-projection-interrupted");
      assert.equal(interruptions.length, 1);
      assert.equal(interruptions[0].payload.status, "interrupted");
      assert.equal(interruptions[0].payload.configurationRevision, 1);
      assert.equal(interruptions[0].payload.modelRequests, 2);
      assert.equal(outcomes.length, 0);
    } else {
      assert.equal(outcomes.length, 1);
      assert.equal(outcomes[0].result.modelRequests, 3);
    }
    assert.deepEqual(projectedRequests.map(record => record.callId),
      requests.slice(0, advanceRevision ? 2 : 3).map(record => record.callId));
    assert.ok(projectedRequests.every(record => record.configuration === 1));
    assert.deepEqual(projectedResponses.map(record => record.callId),
      responses.slice(0, advanceRevision ? 1 : 3).map(record => record.callId));
    assert.equal(resumed.latestConfiguration().revision, advanceRevision ? 2 : 1);
    app = await harness.restart();
    await publish();
    assert.deepEqual(app.get(SessionToken).records(), after);
  });
}

test("Jev 可注入 fetch，解析失败也保留供应商实报用量与费用", async t => {
  const fake = createMockFetch([{ method: "POST", url: "https://openrouter.ai/api/alpha/decisions",
    handle: ({ body, signal }) => {
      assert.equal(JSON.parse(body).model, "typesafe/jev-1.13");
      assert.ok(signal instanceof AbortSignal);
      return Response.json({ answers: {}, usage: { input_tokens: 8, output_tokens: 2, cost: 0.007 } });
    } }]);
  const chrome = fakeChrome(runBrowserTask);
  const harness = await setup(t, chrome, { fetch: fake.fetch, complete: () => assert.fail("不应调用 writer") });
  const result = await harness.execute();
  assert.equal(result.details.code, "no_judge");
  const record = harness.records().find(record => record.type === "aux-response");
  assert.ok(record.error);
  assert.equal(record.response.stopReason, "error");
  assert.equal(record.response.usage.input, 8);
  assert.equal(record.response.metering.totalCost, 0.007);
  fake.assertExhausted();
});

test("browse 本地超时后保存晚到的显式零费率响应并清理 profile", async t => {
  const chrome = fakeChrome(async ({ writeText }) => { await writeText(field); return fin; });
  const harness = await setup(t, chrome, {
    limits: { timeoutMs: 100 },
    async complete(_kind, { signal }) {
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return { text: '{"text":"示例"}', inputTokens: 0, outputTokens: 0,
        metering: { tokens: "reported", cost: "explicit-zero", totalCost: 0 } };
    },
  });
  const result = await harness.execute();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /超时/);
  assert.equal(result.details.usage.records[0].record.response.metering.cost, "explicit-zero");
  assert.equal(summarizeUsage(harness.records()).roles.vision.explicitZeroCalls, 1);
  assert.equal(chrome.child.signalCode, "SIGTERM");
  await assert.rejects(stat(chrome.profiles[0]), { code: "ENOENT" });
});

for (const stage of ["Bounds DNS", "launchChrome", "CdpConnection.connect", "BrowserSession.open"]) {
  for (const cancel of [true, false]) {
    test(`browse 在 ${stage} 阶段${cancel ? "响应外部取消" : "响应本地超时"}并回收资源`,
      { timeout: 2_000 }, async t => {
        const entered = Promise.withResolvers();
        const release = Promise.withResolvers();
        t.signal.addEventListener("abort", () => release.resolve(), { once: true });
        const pause = async () => { entered.resolve(); await release.promise; };
        const run = t.mock.fn(() => fin);
        const chrome = fakeChrome(run);
        const { launchChrome, CdpConnection, BrowserSession } = chrome.runtime;
        const connect = CdpConnection.connect;
        const open = BrowserSession.open;
        let profile;
        chrome.runtime.launchChrome = async options => {
          profile = options.profileDir;
          if (stage === "launchChrome") {
            await pause();
            await mkdir(profile, { recursive: true });
          }
          return launchChrome(options);
        };
        CdpConnection.connect = async endpoint => {
          if (stage === "CdpConnection.connect") await pause();
          return connect(endpoint);
        };
        BrowserSession.open = async (cdp, url) => {
          if (stage === "BrowserSession.open") await pause();
          return open(cdp, url);
        };
        const harness = await setup(t, chrome, {
          complete: () => assert.fail("启动中断后不应调用模型"),
          limits: { timeoutMs: cancel ? 30_000 : 200 },
          async resolve() { await pause(); return [new URL(startUrl).hostname]; },
        });
        const task = harness.execute(stage === "Bounds DNS" ? "https://browser.invalid/" : startUrl);
        try {
          await entered.promise;
          if (cancel) {
            harness.controller.abort(new Error("用户取消启动"));
            await assert.rejects(task, /用户取消启动/);
          } else {
            const result = await task;
            assert.equal(result.isError, true);
            assert.match(result.content[0].text, /超时/);
          }
          if (stage === "Bounds DNS") assert.equal(profile, undefined);
          else await assert.rejects(stat(profile), { code: "ENOENT" });
          if (stage === "CdpConnection.connect" || stage === "BrowserSession.open") {
            assert.equal(chrome.child.signalCode, "SIGTERM");
          }
          if (stage === "BrowserSession.open") assert.ok(chrome.closedConnections > 0);

          const exited = stage === "launchChrome" ? once(chrome.child, "exit", { signal: t.signal }) : undefined;
          release.resolve();
          if (exited) {
            await exited;
            assert.equal(chrome.child.signalCode, "SIGTERM");
            for (;;) {
              try { await stat(profile); }
              catch (error) { assert.equal(error.code, "ENOENT"); break; }
              await delay(10, undefined, { signal: t.signal });
            }
          } else {
            await nextTurn();
          }
          if (stage === "Bounds DNS") assert.equal(profile, undefined);
          if (stage === "CdpConnection.connect") assert.equal(chrome.closedConnections, 1);
          if (stage === "BrowserSession.open") assert.equal(chrome.closedTabs, 1);
          assert.equal(run.mock.callCount(), 0);
        } finally {
          release.resolve();
        }
      });
  }
}

for (const closeApp of [false, true]) {
  const title = closeApp ? "App.close 可结束挂起的浏览模型调用并保存未结算用量"
    : "browse 超时后有界等待挂起的模型，预算保留未结算且晚到回复不追加记录";
  test(title, { timeout: 2_000 }, async t => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const finished = Promise.withResolvers();
    t.signal.addEventListener("abort", () => release.resolve(), { once: true });
    const chrome = fakeChrome(async ({ writeText }) => {
      try { await writeText(field); return fin; } finally { finished.resolve(); }
    });
    const harness = await setup(t, chrome, {
      limits: { timeoutMs: closeApp ? 30_000 : 200, settleGraceMs: 10 },
      completionModelKey: "injected",
      async complete() {
        started.resolve();
        return release.promise;
      },
    }, undefined, policy);
    const { app, session, scope } = harness;
    let task;
    if (closeApp) {
      const call = { type: "toolCall", id: "browse-call", name: "browse", arguments: { goal, startUrl } };
      await session.appendMessage(scope.runId, assistantReply({ content: [call], stopReason: "toolUse" }));
      task = app.get(ToolsToken).get(call.name).execute(call.arguments, {
        cwd: scope.environment.root, environment: scope.environment, signal: scope.signal, scope,
      });
    } else {
      task = harness.execute();
    }
    try {
      await started.promise;
      if (closeApp) await app.close();
      const result = await task;
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, closeApp ? /浏览插件已关闭/ : /超时/);
      assert.equal(chrome.child.signalCode, "SIGTERM");
      await assert.rejects(stat(chrome.profiles[0]), { code: "ENOENT" });
      const persisted = await readFile(harness.sessionLogPath, "utf8");
      const records = parseSessionLogV4(persisted);
      const responses = (closeApp ? records.filter(record => record.type === "plugin-event" &&
        record.eventType === "browser-session-record").map(record => record.payload.record) : records)
        .filter(record => record.type === "aux-response");
      assert.equal(responses.length, 1);
      assert.deepEqual(responses[0].response.metering, { tokens: "unknown", cost: "unknown" });
      assert.equal(records.filter(record => record.type === "budget-reservation").length, 1);
      assert.equal(records.filter(record => record.type === "budget-settlement").length, 0);
      assert.equal(harness.ledger.state().activeInFlight, 0);
      assert.equal(harness.ledger.state().frozen, true);

      release.resolve({ text: '{"text":"晚到回复"}', inputTokens: 3, outputTokens: 1,
        metering: { tokens: "reported", cost: "api-reported", totalCost: 0.004 } });
      await finished.promise;
      await nextTurn();
      assert.equal(await readFile(harness.sessionLogPath, "utf8"), persisted);
    } finally {
      release.resolve();
    }
  });
}
