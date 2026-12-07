import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { BudgetLedgerToken, HooksToken, SessionToken, hooksPlugin, memoryStorePlugin, parseSessionLogV4, sessionPlugin } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { budgetLedgerPlugin, createBudgetLedger, summarizeUsage } from "@smelter/models";
import { createMockFetch, tempProject } from "@smelter/test-kit";
import { JudgeError, JudgeToken, httpJudgePlugin } from "../dist/http-judge.js";

const localUrl = "http://localhost:7999/judge";
const alphaUrl = "https://decisions.example.test/api/alpha/decisions";
const request = { input: "收到了两张发票", options: ["账单", "物流"], instruction: "判断工单主题" };
const config = { model: { id: "lead", provider: "test" }, systemPrompt: "主模型", sources: [], tools: [], plugins: [] };
const localBudget = {
  maxRequests: 2, maxUsd: 0, maxOutputTokens: 20, rateSource: "fixture", verifiedAt: "2026-11-01",
  ratesByModel: { "local-http": { input: 0, output: 0, cacheRead: 0, explicitZero: true } },
};
let project;
let previousEnv;
const previousCwd = process.cwd();

before(async () => {
  project = await tempProject();
  const env = { ...project.env, MOCK_DECISIONS_KEY: "test-bearer-key" };
  previousEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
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

async function install(t, mock, options = {}) {
  const app = await boot([
    ...(options.useSession ? [memoryStorePlugin(), sessionPlugin({ cwd: project.cwd }), hooksPlugin()] : []),
    ...(options.bindBudgetLedger ? [budgetLedgerPlugin(localBudget, { useSession: options.useSession })] : []),
    httpJudgePlugin({ protocol: "local-http", url: localUrl, fetch: mock.fetch, ...options }),
  ]);
  t.after(() => app.close());
  return app;
}

function hasCode(code) {
  return error => error instanceof JudgeError && error.code === code;
}

test("local-http 使用完整 POST 地址、拒绝重定向，并校验原始选项", async t => {
  const options = [...request.options];
  const mock = createMockFetch([{ method: "POST", url: localUrl, handle({ headers, body }) {
    assert.equal(headers.get("authorization"), null);
    assert.deepEqual(JSON.parse(body), { model: "local-judge", ...request, max_tokens: 17 });
    options.push("被篡改的选项");
    return Response.json({ choice: "被篡改的选项" });
  } }]);
  const app = await install(t, mock, { model: "local-judge", authMode: "none", maxOutputTokens: 17, fetch(input, init) {
    assert.equal(init.redirect, "error");
    return mock.fetch(input, init);
  } });
  await assert.rejects(app.get(JudgeToken).judge({ ...request, options }), hasCode("invalid_choice"));
  assert.equal(mock.requests.length, 1);
  mock.assertExhausted();
});

test("OpenRouter Decisions Alpha 发送 choice question，并读取选择和实报计量", async t => {
  const mock = createMockFetch([{ method: "POST", url: alphaUrl, handle({ headers, body }) {
    assert.equal(headers.get("authorization"), "Bearer test-bearer-key");
    assert.deepEqual(JSON.parse(body), {
      model: "typesafe/jev-fixture", state: request.input,
      questions: { decision: { type: "choice", instructions: request.instruction, criteria: { 账单: "账单", 物流: "物流" } } },
    });
    return Response.json({ id: "decision-1", model: "typesafe/jev-fixture", answers: {
      decision: { type: "choice", choice: "账单", probabilities: { 账单: 0.9, 物流: 0.1 } },
    }, usage: { input_tokens: 0, output_tokens: 0, cost: 0.01 } });
  } }]);
  const app = await install(t, mock, { protocol: "openrouter-decisions", url: alphaUrl,
    model: "typesafe/jev-fixture", apiKeyEnv: "MOCK_DECISIONS_KEY" });
  const result = await app.get(JudgeToken).judge(request);
  assert.equal(result.choice, "账单");
  assert.equal(result.requestId, "decision-1");
  assert.deepEqual(result.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(result.metering, { tokens: "reported", cost: "api-reported", totalCost: 0.01, source: "usage.cost" });
  mock.assertExhausted();
});

test("无效配置、无效请求和提前取消均不会发起 HTTP", async t => {
  const mock = createMockFetch([]);
  for (const bad of [{ url: "file:///invalid" }, { url: "http://name:private@localhost/" },
    { authMode: "bearer", apiKey: " " }, { maxResponseBytes: 0 }, { timeoutMs: Infinity }, { maxOutputTokens: 0 }]) {
    await assert.rejects(boot([httpJudgePlugin({ protocol: "local-http", url: localUrl, fetch: mock.fetch, ...bad })]), hasCode("config"));
  }
  const app = await install(t, mock);
  const judge = app.get(JudgeToken);
  for (const options of [[], ["账单", "账单"], ["账单", "  "], Array(1)]) {
    await assert.rejects(judge.judge({ ...request, options }), hasCode("invalid_request"));
  }
  await assert.rejects(judge.judge({ ...request, signal: AbortSignal.abort(new Error("原始取消原因")) }), hasCode("cancelled"));
  assert.deepEqual(mock.requests, []);
});

test("绑定预算的 HTTP Judge 拒绝缺失作用域、账本或根任务标识", async t => {
  const mock = createMockFetch([]);
  const app = await install(t, mock, { bindBudgetLedger: true });
  const judge = app.get(JudgeToken);
  const ledger = app.get(BudgetLedgerToken);
  const signal = new AbortController().signal;
  for (const scope of [undefined, { signal, rootTaskId: "root" }, { signal, ledger }, { signal, ledger, rootTaskId: " " }]) {
    await assert.rejects(judge.judge({ ...request, scope }), hasCode("config"));
  }
  assert.equal(ledger.state().requests, 0);
  assert.deepEqual(mock.requests, []);
});

test("端点不能执行输出 token 上限时在发出或预留请求前拒绝", async t => {
  const mock = createMockFetch([]);
  await assert.rejects(install(t, mock, { bindBudgetLedger: true, supportsOutputLimit: false }), hasCode("config"));
  await assert.rejects(install(t, mock, { protocol: "openrouter-decisions", url: alphaUrl,
    model: "typesafe/jev-fixture", apiKeyEnv: "MOCK_DECISIONS_KEY", maxOutputTokens: 7 }), hasCode("config"));
  const app = await install(t, mock, { supportsOutputLimit: false });
  const ledger = createBudgetLedger({ policy: localBudget });
  const scope = { rootTaskId: "root", signal: new AbortController().signal, ledger };
  await assert.rejects(app.get(JudgeToken).judge({ ...request, scope }), hasCode("config"));
  assert.equal(ledger.state().requests, 0);
  assert.deepEqual(mock.requests, []);
});

test("openrouter-decisions 显式声明 budgetReserveOutputTokens 后可接入根 BudgetLedger，支持诚实结算、超额冻结与缺失用量冻结", async t => {
  await assert.rejects(install(t, createMockFetch([]), {
    protocol: "local-http", budgetReserveOutputTokens: 32,
  }), hasCode("config"));
  await assert.rejects(install(t, createMockFetch([]), {
    protocol: "openrouter-decisions", url: alphaUrl, model: "typesafe/jev-1.13",
    apiKeyEnv: "MOCK_DECISIONS_KEY", budgetReserveOutputTokens: 0,
  }), hasCode("config"));

  const policy = {
    maxRequests: 5, maxUsd: 0.5, maxOutputTokens: 64,
    ratesByModel: { "openrouter-decisions:typesafe/jev-1.13": { input: 0.5, cacheRead: 0.1, output: 1.5 } },
    rateSource: "decisions-fixture", verifiedAt: "2026-12-07",
  };

  // 1. 正常决策：发送前按 budgetReserveOutputTokens 预留，返回后按实报 usage/cost 结算且不传 max_tokens。
  const okMock = createMockFetch([{
    url: alphaUrl,
    handle({ body }) {
      const payload = JSON.parse(body);
      assert.equal("max_tokens" in payload, false);
      assert.equal(payload.model, "typesafe/jev-1.13");
      return Response.json({
        id: "dec-ok", model: "typesafe/jev-1.13",
        answers: { decision: { type: "choice", choice: "账单" } },
        usage: { input_tokens: 120, output_tokens: 8, cost: 0.0002 },
      });
    },
  }]);
  const okApp = await install(t, okMock, {
    protocol: "openrouter-decisions", url: alphaUrl, model: "typesafe/jev-1.13",
    apiKeyEnv: "MOCK_DECISIONS_KEY", bindBudgetLedger: true, budgetReserveOutputTokens: 32,
  });
  const okLedger = createBudgetLedger({ policy });
  const okResult = await okApp.get(JudgeToken).judge({
    ...request,
    scope: { rootTaskId: "jev-ok", sessionId: "s1", runId: "r1", signal: new AbortController().signal, ledger: okLedger },
  });
  assert.equal(okResult.choice, "账单");
  assert.equal(okResult.metering.cost, "api-reported");
  assert.equal(okLedger.state("jev-ok").requests, 1);
  assert.equal(okLedger.state("jev-ok").frozen, false);
  assert.equal(okLedger.state("jev-ok").settledUsd, 0.0002);
  okMock.assertExhausted();

  // 2. 实际 output_tokens 超出保守预留 -> 账本标记 overrun 并冻结，同根任务后续调用在发出 HTTP 前即被拦截。
  const overrunMock = createMockFetch([{
    url: alphaUrl,
    handle: () => Response.json({
      id: "dec-over", model: "typesafe/jev-1.13",
      answers: { decision: { type: "choice", choice: "物流" } },
      usage: { input_tokens: 120, output_tokens: 50, cost: 0.0004 },
    }),
  }]);
  const overrunApp = await install(t, overrunMock, {
    protocol: "openrouter-decisions", url: alphaUrl, model: "typesafe/jev-1.13",
    apiKeyEnv: "MOCK_DECISIONS_KEY", bindBudgetLedger: true, budgetReserveOutputTokens: 16,
  });
  const overrunLedger = createBudgetLedger({ policy });
  const overrunScope = { rootTaskId: "jev-over", sessionId: "s2", runId: "r2", signal: new AbortController().signal, ledger: overrunLedger };
  const overrunFirst = await overrunApp.get(JudgeToken).judge({ ...request, scope: overrunScope });
  assert.equal(overrunFirst.choice, "物流");
  assert.equal(overrunLedger.state("jev-over").frozen, true);
  assert.equal(overrunLedger.state("jev-over").overrun, true);
  await assert.rejects(overrunApp.get(JudgeToken).judge({ ...request, scope: overrunScope }), /task_budget_overrun/);
  overrunMock.assertExhausted();

  // 3. 响应缺失 usage -> 标记 unsettled 并冻结根预算，绝不冒充免费。
  const missingMock = createMockFetch([{
    url: alphaUrl,
    handle: () => Response.json({
      id: "dec-missing", model: "typesafe/jev-1.13",
      answers: { decision: { type: "choice", choice: "账单" } },
    }),
  }]);
  const missingApp = await install(t, missingMock, {
    protocol: "openrouter-decisions", url: alphaUrl, model: "typesafe/jev-1.13",
    apiKeyEnv: "MOCK_DECISIONS_KEY", bindBudgetLedger: true, budgetReserveOutputTokens: 32,
  });
  const missingLedger = createBudgetLedger({ policy });
  const missingResult = await missingApp.get(JudgeToken).judge({
    ...request,
    scope: { rootTaskId: "jev-missing", sessionId: "s3", runId: "r3", signal: new AbortController().signal, ledger: missingLedger },
  });
  assert.equal(missingResult.choice, "账单");
  assert.equal(missingLedger.state("jev-missing").frozen, true);
  assert.equal(missingLedger.state("jev-missing").unsettledTerminal, 1);
  missingMock.assertExhausted();
});

test("HTTP、传输、JSON 和选择错误保留分类，每次只发一次请求", async t => {
  let discarded = false;
  const failedBody = new ReadableStream({ cancel() { discarded = true; } });
  const replies = [
    () => new Response(failedBody, { status: 429 }),
    () => { throw new TypeError("包含不应泄漏的服务端字段"); },
    () => new Response("{bad"),
    () => Response.json({ choice: "未提供的选项" }),
  ];
  const mock = createMockFetch(replies.map(handle => ({ url: localUrl, handle })));
  const app = await install(t, mock);
  for (const [index, code] of ["http", "transport", "invalid_json", "invalid_choice"].entries()) {
    await assert.rejects(app.get(JudgeToken).judge(request), error => {
      assert.ok(hasCode(code)(error));
      assert.equal(error.status, code === "http" ? 429 : undefined);
      assert.doesNotMatch(error.message, /不应泄漏/);
      return true;
    });
    assert.equal(mock.requests.length, index + 1);
  }
  assert.equal(discarded, true);
  mock.assertExhausted();
});

test("24 KiB 以 UTF-8 字节计，超限取消流而且不等待取消回调结束", async t => {
  const bytes = Buffer.from(JSON.stringify({ choice: "账单" }));
  const padded = Buffer.concat([bytes, Buffer.alloc(24 * 1024 - bytes.length, 32)]);
  let cancelled = false;
  const mock = createMockFetch([
    { url: localUrl, handle: () => new Response(padded) },
    { url: localUrl, handle: () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(padded); controller.enqueue(Buffer.from("账")); },
      cancel() { cancelled = true; return new Promise(() => {}); },
    })) },
  ]);
  const app = await install(t, mock);
  assert.equal((await app.get(JudgeToken).judge(request)).choice, "账单");
  await assert.rejects(app.get(JudgeToken).judge(request), hasCode("response_too_large"));
  assert.equal(cancelled, true);
  mock.assertExhausted();
});

test("超时和父级取消可结束忽略 AbortSignal 的 fetch 和响应流", { timeout: 2_000 }, async t => {
  const waiting = Promise.withResolvers();
  let requestSignal;
  let bodyCancelled = false;
  const mock = createMockFetch([
    { url: localUrl, handle: ({ signal }) => {
      requestSignal = signal;
      return new Promise(() => {});
    } },
    { url: localUrl, handle: () => new Response(new ReadableStream({
      pull() { waiting.resolve(); return new Promise(() => {}); },
      cancel() { bodyCancelled = true; },
    }, { highWaterMark: 0 })) },
  ]);
  const timed = await install(t, mock, { timeoutMs: 10 });
  await assert.rejects(timed.get(JudgeToken).judge(request), hasCode("timeout"));
  assert.equal(requestSignal.aborted, true);
  const app = await install(t, mock);
  const parent = new AbortController();
  const result = app.get(JudgeToken).judge({ ...request, scope: { signal: parent.signal } });
  await waiting.promise;
  parent.abort();
  await assert.rejects(result, hasCode("cancelled"));
  assert.equal(bodyCancelled, true);
  mock.assertExhausted();
});

test("已报告的 token 和明确零费率各自记录，缺少 token 时冻结同一任务的账本", async t => {
  let session;
  const mock = createMockFetch([true, false].map(reportUsage => ({ url: localUrl, handle({ headers, body }) {
    assert.equal(headers.get("authorization"), "Bearer direct-test-key");
    const records = session.records();
    const saved = records.findLast(record => record.type === "request");
    assert.equal(saved.role, "judge");
    assert.equal(session.resolveRequestMessages(saved)[1].content, body);
    assert.equal(records.at(-1).type, "budget-reservation");
    assert.equal(records.at(-1).key.callId, saved.callId);
    assert.equal(records.at(-1).key.rootTaskId, "root");
    assert.equal(records.at(-1).key.parentCallId, "lead-call");
    assert.equal(records.at(-1).outputTokens, 7);
    assert.equal(JSON.parse(body).max_tokens, records.at(-1).outputTokens);
    return Response.json({ choice: "账单", ...(reportUsage ? { usage: { input: 12, output: 2 } } : {}) });
  } })));
  const app = await install(t, mock, { authMode: "bearer", apiKey: "direct-test-key", explicitZero: true,
    useSession: true, maxOutputTokens: 7 });
  session = app.get(SessionToken);
  await session.configure(config);
  await session.startRun({ runId: "parent", rootTaskId: "root", kind: "task" });
  const ledger = createBudgetLedger({
    policy: { maxRequests: 4, maxUsd: 0, maxOutputTokens: 10, rateSource: "fixture", verifiedAt: "2026-11-01",
      ratesByModel: { unrelated: { input: 0, output: 0, cacheRead: 0, explicitZero: true } } },
    persist: record => session.appendBudget(record),
  });
  const scope = { rootTaskId: "root", sessionId: session.header.sessionId, runId: "parent",
    signal: new AbortController().signal, ledger };
  const judgeRequest = { ...request, scope, parentCallId: "lead-call" };
  const judge = app.get(JudgeToken);
  const reported = await judge.judge(judgeRequest);
  assert.equal(reported.metering.tokens, "reported");
  assert.equal(reported.metering.cost, "explicit-zero");
  assert.equal(ledger.state("root").frozen, false);
  const unknown = await judge.judge(judgeRequest);
  assert.equal(unknown.usage, undefined);
  assert.equal(unknown.metering.tokens, "unknown");
  assert.equal(unknown.metering.cost, "explicit-zero");
  assert.equal(ledger.state("root").frozen, true);
  await assert.rejects(judge.judge(judgeRequest), /task_budget_unsettled/);
  const records = session.records();
  const aux = records.filter(record => record.type === "aux-response");
  assert.deepEqual(aux.slice(0, 2).map(record => [record.role, record.response.metering.tokens]),
    [["judge", "reported"], ["judge", "unknown"]]);
  assert.deepEqual(records.filter(record => record.type === "plugin-event").map(record => record.eventType),
    ["judge.response", "judge.response", "judge.response"]);
  const summary = summarizeUsage(records).roles.judge;
  assert.equal(summary.explicitZeroCalls, 2);
  assert.equal(summary.tokens.input, 12);
  assert.doesNotMatch(JSON.stringify(records), /direct-test-key/);
  assert.deepEqual(parseSessionLogV4(records.map(record => JSON.stringify(record) + "\n").join("")), records);
  mock.assertExhausted();
});

test("工具批次中的 Judge 用量在闭合后从会话日志幂等补写", async t => {
  let session;
  const mock = createMockFetch([{ url: localUrl, handle({ body }) {
    const last = session.records().at(-1);
    assert.equal(last.type, "plugin-event");
    assert.equal(last.eventType, "judge.request");
    assert.equal(last.payload.parentRunId, "parent");
    assert.equal(last.payload.parentCallId, "tool-call");
    assert.equal(JSON.parse(body).max_tokens, 20);
    return Response.json({ choice: "物流", model: "judge-snapshot", usage: { input: 20, output: 2 } });
  } }]);
  const app = await install(t, mock, { explicitZero: true, useSession: true });
  session = app.get(SessionToken);
  await session.configure(config);
  await session.startRun({ runId: "parent", rootTaskId: "root", kind: "task" });
  const user = { role: "user", content: "处理工单", timestamp: 1 };
  await session.appendMessage("parent", user);
  const mainRequest = { runId: "parent", configuration: 1, role: "lead", contextHooks: [],
    messages: [{ role: "system", content: "主模型", timestamp: 1 }, user] };
  await session.appendRequest({ ...mainRequest, index: 1, callId: "lead-call" });
  await session.appendMessage("parent", { role: "assistant", stopReason: "toolUse", timestamp: 2,
    content: [{ type: "toolCall", name: "judge_items", id: "tool-call", arguments: {} }] });
  const ledger = createBudgetLedger({
    policy: { maxRequests: 1, maxOutputTokens: 20, maxUsd: 0, rateSource: "fixture", verifiedAt: "2026-11-01",
      ratesByModel: { unrelated: { input: 0, output: 0, cacheRead: 0, explicitZero: true } } },
    persist: record => session.appendBudget(record),
  });
  const scope = { rootTaskId: "root", sessionId: session.header.sessionId, runId: "parent",
    signal: new AbortController().signal, ledger };
  const result = await app.get(JudgeToken).judge({ ...request, scope, parentCallId: "tool-call" });
  assert.equal(result.choice, "物流");
  assert.equal(ledger.state("root").requests, 1);
  assert.equal(ledger.state("root").frozen, false);
  assert.equal(session.records().at(-1).eventType, "judge.response");
  const callId = session.records().at(-1).payload.callId;

  const saved = session.records();
  await app.close();
  const reopened = await boot([
    memoryStorePlugin(saved), sessionPlugin({ cwd: project.cwd }), hooksPlugin(),
    httpJudgePlugin({ protocol: "local-http", url: localUrl, fetch: mock.fetch, useSession: true }),
  ]);
  t.after(() => reopened.close());
  session = reopened.get(SessionToken);
  const prepareTail = () => reopened.get(HooksToken).prepareTail({ cwd: project.cwd, scope, signal: scope.signal,
    committedMessages: session.snapshot(), tailObservations: [] });
  await prepareTail();
  assert.equal(summarizeUsage(session.records()).roles.judge.requests, 0);
  await session.appendMessage("parent", { role: "toolResult", toolCallId: "tool-call", toolName: "judge_items",
    timestamp: 3, isError: false, content: [{ type: "text", text: result.choice }] });
  await Promise.all([prepareTail(), prepareTail()]);
  await session.appendRequest({ ...mainRequest, index: 2, callId: "lead-call-2" });
  const records = session.records();
  assert.deepEqual(records.filter(record => record.type === "request" && record.role === "lead").map(record => record.index), [1, 2]);
  const [savedRequest] = records.filter(record => record.type === "request" && record.callId === callId);
  assert.deepEqual(JSON.parse(session.resolveRequestMessages(savedRequest)[1].content), { ...request, max_tokens: 20 });
  const [response] = records.filter(record => record.type === "aux-response" && record.callId === callId);
  assert.equal(response.runId, savedRequest.runId);
  assert.equal(response.response.responseModel, "judge-snapshot");
  const { requests, responses, tokens, explicitZeroCalls } = summarizeUsage(records).roles.judge;
  assert.deepEqual({ requests, responses, tokens, explicitZeroCalls },
    { requests: 1, responses: 1, tokens: { input: 20, output: 2, cacheRead: 0, cacheWrite: 0 }, explicitZeroCalls: 1 });
  assert.deepEqual(parseSessionLogV4(records.map(record => JSON.stringify(record) + "\n").join("")), records);
  mock.assertExhausted();
});
