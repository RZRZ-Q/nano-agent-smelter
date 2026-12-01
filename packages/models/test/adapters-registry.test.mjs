import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test, { after, before } from "node:test";
import { BudgetLedgerToken, ModelToken } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { createMockFetch, tempProject } from "../../test-kit/src/index.ts";
import {
  createAnthropicCompatModel,
  createBudgetLedger,
  createOpenAICompatModel,
  modelRegistryPlugin,
  OPENAI_COMPAT_PRESETS,
} from "../dist/index.js";

const limits = { contextWindow: 4_096, maxOutputTokens: 256 };
const messages = [
  {
    role: "system",
    content: "使用提供的工具。",
    toolsAdded: [{ name: "lookup", description: "查编号", parameters: { type: "object" } }],
    timestamp: 1,
  },
  { role: "user", content: "查询编号", timestamp: 2 },
];
const localKey = "local-sse-test-key";
const observerOptions = { signal: new AbortController().signal, onText() {} };
const timeout = 5_000;

let project;
let previousEnv;
const previousCwd = process.cwd();
before(async () => {
  project = await tempProject();
  const isolatedEnv = { ...project.env, OPENAI_API_KEY: localKey, ANTHROPIC_API_KEY: localKey };
  previousEnv = Object.fromEntries(Object.keys(isolatedEnv).map((key) => [key, process.env[key]]));
  Object.assign(process.env, isolatedEnv);
  process.chdir(project.cwd);
});
after(async () => {
  process.chdir(previousCwd);
  if (!project) return;
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await project.cleanup();
});

async function serveSse(t, respond) {
  const requests = [];
  const errors = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const received = {
        path: request.url,
        method: request.method,
        headers: request.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      };
      requests.push(received);
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      respond(received, response, () => once(response.socket, "close"));
    } catch (error) {
      errors.push(error);
      response.destroy();
    }
  });
  t.after(async () => {
    if (server.listening) {
      const closed = new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
      server.closeAllConnections();
      await closed;
    }
    assert.deepEqual(errors, []);
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
  } catch (error) {
    if (error.code !== "EPERM" || error.syscall !== "listen") throw error;
    t.diagnostic("沙箱拒绝回环监听，使用 createMockFetch 验证 SSE 和响应体取消。TCP 断连待验证。");
    const origin = "http://127.0.0.1:1";
    return {
      requests,
      connection: {
        baseUrl: `${origin}/v1`,
        fetch(input, init) {
          const url = new URL(String(input));
          assert.equal(url.origin, origin);
          assert.equal(init.redirect, "error");
          return createMockFetch([{
            method: "POST",
            url: url.href,
            handle({ method, headers, body }) {
              const received = { path: url.pathname, method, headers: Object.fromEntries(headers), body: JSON.parse(body) };
              requests.push(received);
              const closed = Promise.withResolvers();
              const stream = new ReadableStream({
                start(controller) {
                  const response = {
                    writableFinished: false,
                    write(chunk) { controller.enqueue(Buffer.from(chunk)); },
                    end(chunk) {
                      if (chunk !== undefined) this.write(chunk);
                      this.writableFinished = true;
                      controller.close();
                    },
                  };
                  respond(received, response, () => closed.promise);
                },
                cancel() { closed.resolve(); },
              });
              return new Response(stream, { headers: { "content-type": "text/event-stream" } });
            },
          }]).fetch(input, init);
        },
      },
    };
  }
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    requests,
    connection: {
      baseUrl: `${origin}/v1`,
      fetch(input, init) {
        const url = input instanceof Request ? input.url : String(input);
        assert.equal(new URL(url).origin, origin);
        assert.equal(init.redirect, "error");
        return globalThis.fetch(input, init);
      },
    },
  };
}

function openAIEvent(delta, finishReason = null, usage) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-local",
    object: "chat.completion.chunk",
    created: 1,
    model: "resolved-openai-model",
    choices: delta === null ? [] : [{ index: 0, delta, finish_reason: finishReason }],
    usage,
  })}\r\n\r\n`;
}

const openAIEnd = "data: [DONE]\r\n\r\n";
const openAIUsage = {
  prompt_tokens: 30,
  completion_tokens: 3,
  total_tokens: 33,
  prompt_tokens_details: { cached_tokens: 8, cache_write_tokens: 5 },
  cost: 0.0025,
};

function anthropicEvent(type, eventFields = {}) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...eventFields })}\n\n`;
}

const anthropicStart = anthropicEvent("message_start", {
  message: {
    id: "msg-local",
    type: "message",
    role: "assistant",
    model: "resolved-anthropic-model",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 12, cache_read_input_tokens: 5, cache_creation_input_tokens: 7, output_tokens: 1 },
  },
});
const anthropicText = anthropicEvent("content_block_start", {
  index: 0,
  content_block: { type: "text", text: "" },
}) + anthropicEvent("content_block_delta", { index: 0, delta: { type: "text_delta", text: "已查询。" } });
const anthropicEnd = anthropicEvent("message_delta", {
  delta: { stop_reason: "tool_use", stop_sequence: null },
  usage: { output_tokens: 6 },
}) + anthropicEvent("message_stop");

test("OpenAI SSE 合并文本、推理和工具参数，并保留较早的缓存与费用", { timeout }, async (t) => {
  const endpoint = await serveSse(t, (_request, response) => {
    response.write(": fixture\r\n\r\n" + openAIEvent({ role: "assistant", reasoning_content: "先" }));
    const reasoning = Buffer.from(openAIEvent({ reasoning_content: "查" }));
    const split = reasoning.indexOf("查") + 1;
    response.write(reasoning.subarray(0, split));
    response.write(reasoning.subarray(split));
    response.write(openAIEvent({ content: "查" }));
    response.write(openAIEvent({ content: "到。" }) + openAIEvent({
      tool_calls: [{ index: 0, id: "call_local", type: "function", function: { name: "lookup", arguments: '{"id":' } }],
    }));
    response.end(
      openAIEvent({ tool_calls: [{ index: 0, function: { arguments: "42}" } }] }) +
      openAIEvent({}, "tool_calls", openAIUsage) +
      openAIEvent(null, null, { completion_tokens: 5, total_tokens: 35 }) +
      openAIEnd,
    );
  });
  const model = createOpenAICompatModel({
    ...endpoint.connection, apiModel: "requested-openai-model", authMode: "bearer", apiKey: localKey, limits,
  });
  const deltas = [];
  const reply = await model.generate(messages, {
    ...observerOptions, maxOutputTokens: 64, onText: (text) => { deltas.push(text); },
  });

  assert.deepEqual(deltas, ["查", "到。"]);
  assert.deepEqual(reply.content, [
    { type: "thinking", thinking: "先查" },
    { type: "text", text: "查到。" },
    { type: "toolCall", id: "call_local", name: "lookup", arguments: { id: 42 } },
  ]);
  assert.equal(reply.stopReason, "toolUse");
  assert.equal(reply.responseModel, "resolved-openai-model");
  assert.deepEqual(reply.usage, { input: 17, output: 5, cacheRead: 8, cacheWrite: 5, totalTokens: 35 });
  assert.equal(reply.metering.tokens, "reported");
  assert.equal(reply.metering.cost, "api-reported");
  assert.equal(reply.metering.totalCost, 0.0025);

  assert.equal(endpoint.requests.length, 1);
  const [request] = endpoint.requests;
  assert.equal(request.path, "/v1/chat/completions");
  assert.equal(request.method, "POST");
  assert.equal(request.headers.authorization, `Bearer ${localKey}`);
  assert.equal(request.body.model, "requested-openai-model");
  assert.equal(request.body.max_tokens, 64);
  assert.equal(request.body.stream_options.include_usage, true);
  assert.equal(request.body.tools[0].function.name, "lookup");
});

test("OpenAI SSE 分开标记未知 token、未知费用和 vLLM 显式零费用", { timeout }, async (t) => {
  const endpoint = await serveSse(t, ({ body }, response) => {
    const usage = body.model === "tokens-only"
      ? { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, prompt_cache_hit_tokens: 1 }
      : undefined;
    response.end(openAIEvent({ content: "收到" }) + openAIEvent({}, "stop", usage) + openAIEnd);
  });
  const options = { ...endpoint.connection, authMode: "bearer", apiKey: localKey, limits };
  const noUsage = createOpenAICompatModel({ ...options, apiModel: "no-usage" });
  const tokensOnly = createOpenAICompatModel({ ...options, apiModel: "tokens-only" });
  const vllm = createOpenAICompatModel({
    ...OPENAI_COMPAT_PRESETS.vllm, ...endpoint.connection, limits, apiModel: "local-vllm",
  });
  const ledger = testLedger({ "no-usage": rates });
  const [unknown, reported, local] = await Promise.all([
    noUsage.generate(messages, { ...observerOptions, scope: runScope(observerOptions.signal, ledger) }),
    tokensOnly.generate(messages, observerOptions),
    vllm.generate(messages, observerOptions),
  ]);

  assert.equal(unknown.usage, undefined);
  assert.equal(unknown.metering.tokens, "unknown");
  assert.equal(unknown.metering.cost, "unknown");
  assert.equal(unknown.metering.totalCost, undefined);
  assert.equal(ledger.state().unsettledTerminal, 1);
  assert.equal(ledger.state().frozen, true);
  assert.deepEqual(reported.usage, { input: 2, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 5 });
  assert.equal(reported.metering.tokens, "reported");
  assert.equal(reported.metering.cost, "unknown");
  assert.equal(local.metering.tokens, "unknown");
  assert.equal(local.metering.cost, "explicit-zero");
  assert.equal(local.metering.totalCost, 0);
  const request = endpoint.requests.find(({ body }) => body.model === "local-vllm");
  assert.equal(request.headers.authorization, undefined);
  assert.equal(request.headers["x-api-key"], undefined);
});

const rates = { input: 2, cacheRead: 1, cacheWrite: 3, output: 5 };
function testLedger(ratesByModel, persist) {
  return createBudgetLedger({
    policy: { maxRequests: 10, maxUsd: 2, maxOutputTokens: 256, ratesByModel, rateSource: "fixture", verifiedAt: "2026-01-01" },
    persist,
  });
}

function runScope(signal, ledger) {
  return {
    rootTaskId: "root",
    sessionId: "session",
    runId: "run",
    signal,
    ledger,
    environment: { kind: "host", root: project.cwd },
  };
}

test("注册模型按当前端点匹配费率，同名别名换端点时保留通用费率回退", { timeout }, async (t) => {
  const zeroRates = { input: 0, cacheRead: 0, output: 0, explicitZero: true };
  const catalogCost = 19 / 1_000_000;
  for (const [endpointRef, ratesByModel, expected] of [
    ["old", { "old:shared": zeroRates, shared: rates }, 0],
    ["current", { "old:shared": zeroRates, "current:shared": rates, shared: zeroRates }, catalogCost],
    ["current", { "old:shared": zeroRates }, undefined],
    ["current", { "old:shared": zeroRates, shared: rates }, catalogCost],
  ]) {
    const records = [];
    const ledger = testLedger(ratesByModel, (record) => records.push(record));
    let fetched = 0;
    const app = await boot([
      { name: "test-budget-ledger", requires: [], setup: (ctx) => { ctx.provide(BudgetLedgerToken, ledger); } },
      modelRegistryPlugin({
        registry: {
          endpoints: {
            [endpointRef]: {
              adapter: "openai-compat", authMode: "none", baseUrl: `https://${endpointRef}.invalid/v1`,
              async fetch(url) {
                assert.equal(new URL(url).hostname, `${endpointRef}.invalid`);
                fetched++;
                return new Response(openAIEvent({}, "stop", { prompt_tokens: 2, completion_tokens: 3 }) + openAIEnd);
              },
            },
          },
          models: { shared: { endpointRef, apiModel: "wire-name", limits } },
        },
        group: { lead: { modelRef: "shared" } },
        bindBudgetLedger: true,
      }),
    ]);
    t.after(() => app.close());
    const pending = app.get(ModelToken).generate(messages, { ...observerOptions, scope: runScope(observerOptions.signal) });
    if (expected === undefined) {
      await assert.rejects(pending, /缺少可用于预留的费率/);
      assert.equal(fetched, 0);
      assert.deepEqual(records, []);
    } else {
      const reply = await pending;
      assert.equal(fetched, 1);
      assert.equal(reply.metering.totalCost, expected);
      assert.equal(reply.metering.cost, expected === 0 ? "explicit-zero" : "catalog-estimate");
      assert.equal(records[0].usd === 0, expected === 0);
      assert.equal(records[1].usd, expected);
    }
  }
});

test("等待预算预留时取消，未派发调用释放费用和请求额度，重放后同根仍可请求", { timeout }, async () => {
  const controller = new AbortController();
  const reason = new Error("派发前取消");
  const reserving = Promise.withResolvers();
  const continueWrite = Promise.withResolvers();
  const records = [];
  const policy = { ...testLedger({ cancelled: rates }).policy, maxRequests: 1 };
  const ledger = createBudgetLedger({
    policy,
    async persist(record) {
      records.push(record);
      if (record.type === "budget-reservation") {
        reserving.resolve();
        await continueWrite.promise;
      }
    },
  });
  let fetched = 0;
  const model = createOpenAICompatModel({
    baseUrl: "https://fixture.invalid/v1", apiModel: "cancelled", authMode: "none", limits,
    async fetch() {
      fetched++;
      return new Response(openAIEvent({}, "stop", openAIUsage) + openAIEnd);
    },
  });
  const cancelled = assert.rejects(model.generate(messages, {
    ...observerOptions, scope: runScope(controller.signal, ledger), callId: "unissued",
  }), (error) => error === reason);
  await reserving.promise;
  controller.abort(reason);
  continueWrite.resolve();
  await cancelled;

  assert.equal(fetched, 0);
  assert.equal(ledger.state("root").occupiedUsd, 0);
  assert.equal(ledger.state("root").requests, 0);
  assert.equal(ledger.state("root").frozen, false);
  assert.deepEqual(records.map(({ type }) => type), ["budget-reservation", "budget-settlement"]);
  assert.equal(records[1].usd, 0);
  assert.equal(records[1].unissued, true);
  const restored = createBudgetLedger({ policy, initialRecords: JSON.parse(JSON.stringify(records)) });
  assert.deepEqual(restored.state("root"), ledger.state("root"));
  await model.generate(messages, { ...observerOptions, scope: runScope(observerOptions.signal, restored), callId: "retry" });
  assert.equal(fetched, 1);
  assert.equal(restored.state("root").requests, 1);
});

test("派发后等待读流时取消，先冻结同根并为挂起的流清理设时限", { timeout }, async () => {
  const controller = new AbortController();
  const reason = new Error("读流时取消");
  const reading = Promise.withResolvers();
  const cleaning = Promise.withResolvers();
  const stream = new ReadableStream({
    pull() { reading.resolve(); },
    cancel() {
      cleaning.resolve();
      return new Promise(() => {});
    },
  }, { highWaterMark: 0 });
  let fetched = 0;
  const model = createOpenAICompatModel({
    baseUrl: "https://fixture.invalid/v1", apiModel: "cancelled", authMode: "none", limits,
    async fetch() { fetched++; return new Response(stream); },
  });
  const ledger = testLedger({ cancelled: rates });
  const cancelled = assert.rejects(model.generate(messages, {
    ...observerOptions, scope: runScope(controller.signal, ledger), callId: "issued",
  }), (error) => error === reason);
  await reading.promise;
  controller.abort(reason);
  await cleaning.promise;

  assert.equal(ledger.state("root").unsettledTerminal, 1);
  await assert.rejects(model.generate(messages, {
    ...observerOptions, scope: runScope(observerOptions.signal, ledger), callId: "concurrent",
  }), /task_budget_unsettled/);
  await cancelled;
  assert.equal(fetched, 1);
  assert.equal(stream.locked, false);
});

for (const [protocol, createModel, delta, authMode] of [
  ["OpenAI", createOpenAICompatModel, openAIEvent({ content: "到此" }), "bearer"],
  ["Anthropic", createAnthropicCompatModel, anthropicStart + anthropicText, "x-api-key"],
]) {
  for (const abort of [false, true]) {
    const cancellation = abort ? "外部取消" : "onText 抛错";
    test(`${protocol} SSE ${cancellation}后关闭未结束的流`, { timeout }, async (t) => {
      let streamClosed;
      let stream;
      const endpoint = await serveSse(t, (_request, response, waitForClose) => {
        stream = response;
        streamClosed = waitForClose();
        response.write(delta);
      });
      const model = createModel({ ...endpoint.connection, apiModel: "cancel-test", authMode, apiKey: localKey, limits });
      const controller = new AbortController();
      const reason = new Error(cancellation);
      const ledger = testLedger({ "cancel-test": rates });
      await assert.rejects(() => model.generate(messages, {
        signal: controller.signal,
        scope: runScope(controller.signal, ledger),
        async onText() {
          if (!abort) throw reason;
          queueMicrotask(() => controller.abort(reason));
          await new Promise(() => {});
        },
      }), (error) => error === reason);

      await streamClosed;
      assert.equal(stream.writableFinished, false);
      assert.equal(ledger.state().unsettledTerminal, 1);
      assert.equal(ledger.state().activeInFlight, 0);
    });
  }
}

test("Anthropic SSE 只采用 message_delta 的输出用量，缺失时保留未结算冻结", { timeout }, async () => {
  for (const [delta, output] of [
    ["", undefined],
    [anthropicEvent("message_delta", { delta: { stop_reason: "end_turn" } }), undefined],
    [anthropicEvent("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } }), 0],
  ]) {
    const records = [];
    const ledger = testLedger({ "anthropic-fixture": rates }, (record) => records.push(record));
    const model = createAnthropicCompatModel({
      baseUrl: "https://fixture.invalid/v1", apiModel: "anthropic-fixture", authMode: "none", limits,
      async fetch() { return new Response(anthropicStart + delta + anthropicEvent("message_stop")); },
    });
    const reply = await model.generate(messages, { ...observerOptions, scope: runScope(observerOptions.signal, ledger) });
    if (output === undefined) {
      assert.equal(reply.usage, undefined);
      assert.equal(reply.metering.tokens, "unknown");
      assert.equal(ledger.state("root").unsettledTerminal, 1);
      assert.equal(ledger.state("root").frozen, true);
      assert.deepEqual(records.map(({ type }) => type), ["budget-reservation"]);
    } else {
      assert.equal(reply.usage.output, output);
      assert.equal(reply.metering.tokens, "reported");
      assert.equal(ledger.state("root").frozen, false);
      assert.equal(records[1].type, "budget-settlement");
    }
  }
});

test("ModelGroup 分发 OpenAI 和 Anthropic 角色并在根预算账本登记和结算", { timeout }, async (t) => {
  const events = [];
  const ratesByModel = { leadFixture: rates, judgeFixture: rates };
  const ledger = testLedger(ratesByModel, (record) => { events.push(record); });
  const endpoint = await serveSse(t, ({ body }, response) => {
    events.push({ type: "http", model: body.model });
    if (body.model === "lead-wire") {
      response.end(openAIEvent({ content: "Lead" }) + openAIEvent({}, "stop", openAIUsage) + openAIEnd);
      return;
    }
    response.end(
      anthropicStart + anthropicText +
      anthropicEvent("content_block_stop", { index: 0 }) +
      anthropicEvent("content_block_start", {
        index: 1, content_block: { type: "tool_use", id: "toolu_local", name: "lookup", input: {} },
      }) +
      anthropicEvent("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: '{"id":' } }) +
      anthropicEvent("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: "7}" } }) +
      anthropicEvent("content_block_stop", { index: 1 }) +
      anthropicEnd,
    );
  });
  const app = await boot([
    { name: "test-budget-ledger", requires: [], setup: (ctx) => { ctx.provide(BudgetLedgerToken, ledger); } },
    modelRegistryPlugin({
      registry: {
        endpoints: {
          openai: { ...endpoint.connection, adapter: "openai-compat", authMode: "bearer", apiKey: localKey },
          anthropic: { ...endpoint.connection, adapter: "anthropic-compat", authMode: "x-api-key", apiKey: localKey },
        },
        models: {
          leadFixture: { endpointRef: "openai", apiModel: "lead-wire", limits },
          judgeFixture: { endpointRef: "anthropic", apiModel: "judge-wire", limits },
        },
      },
      group: { lead: { modelRef: "leadFixture" }, judge: { modelRef: "judgeFixture", thinking: "high", maxOutputTokens: 48 } },
      bindBudgetLedger: true,
    }),
  ]);
  t.after(() => app.close());

  const model = app.get(ModelToken);
  assert.equal(model.selection.id, "leadFixture");
  assert.equal(model.selectionFor("judge").id, "judgeFixture");
  assert.equal(model.selectionFor("judge").endpointRef, "anthropic");
  assert.equal(model.selectionFor("judge").thinking, "high");
  assert.equal(model.limitsFor("judge").maxOutputTokens, 48);
  const scope = runScope(observerOptions.signal);
  const lead = await model.generate(messages, { ...observerOptions, scope, callId: "lead-call" });
  const deltas = [];
  const judge = await model.generate(messages, {
    ...observerOptions,
    onText: (text) => { deltas.push(text); },
    role: "judge",
    scope: { ...scope, runId: "child", ledger },
    callId: "judge-call",
    parentCallId: "lead-call",
  });

  const [leadRequest, judgeRequest] = endpoint.requests;
  assert.equal(leadRequest.path, "/v1/chat/completions");
  assert.equal(leadRequest.body.model, "lead-wire");
  assert.equal(judgeRequest.path, "/v1/messages");
  assert.equal(judgeRequest.headers["x-api-key"], localKey);
  assert.equal(judgeRequest.headers["anthropic-version"], "2023-06-01");
  assert.equal(judgeRequest.body.model, "judge-wire");
  assert.equal(judgeRequest.body.max_tokens, 48);
  assert.equal(judgeRequest.body.system, messages[0].content);
  assert.equal(lead.metering.cost, "api-reported");
  assert.equal(judge.responseModel, "resolved-anthropic-model");
  assert.equal(judge.stopReason, "toolUse");
  assert.deepEqual(deltas, ["已查询。"]);
  assert.deepEqual(judge.content, [
    { type: "text", text: "已查询。" },
    { type: "toolCall", id: "toolu_local", name: "lookup", arguments: { id: 7 } },
  ]);
  assert.deepEqual(judge.usage, { input: 12, output: 6, cacheRead: 5, cacheWrite: 7, totalTokens: 30 });
  assert.equal(judge.metering.tokens, "reported");
  assert.equal(judge.metering.cost, "catalog-estimate");

  assert.deepEqual(events.map(({ type }) => type), [
    "budget-reservation", "http", "budget-settlement",
    "budget-reservation", "http", "budget-settlement",
  ]);
  const [leadReservation, , leadSettlement, judgeReservation, , judgeSettlement] = events;
  assert.deepEqual(leadReservation.key, {
    rootTaskId: "root", sessionId: "session", runId: "run", callId: "lead-call", parentCallId: undefined,
    role: "lead", modelKey: "leadFixture",
  });
  assert.deepEqual(leadSettlement.key, leadReservation.key);
  assert.equal(leadSettlement.apiUsd, 0.0025);
  assert.deepEqual(judgeReservation.key, {
    rootTaskId: "root", sessionId: "session", runId: "child", callId: "judge-call", parentCallId: "lead-call",
    role: "judge", modelKey: "judgeFixture",
  });
  assert.equal(judgeReservation.outputTokens, 48);
  assert.deepEqual(judgeSettlement.key, judgeReservation.key);
  assert.deepEqual(judgeSettlement.usage, judge.usage);
  assert.equal(judgeSettlement.usd, 80 / 1_000_000);
  assert.equal(ledger.state().requests, 2);
  assert.equal(ledger.state().activeInFlight, 0);
});
