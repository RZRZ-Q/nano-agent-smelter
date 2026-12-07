import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test, { after, before } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { BudgetLedgerToken, isContextWindowRejection, ModelToken } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { createMockFetch, tempProject } from "../../test-kit/src/index.ts";
import {
  createAnthropicCompatModel,
  createBudgetLedger,
  createOpenAICompatModel,
  modelRegistryPlugin,
  OPENAI_COMPAT_PRESETS,
  parseModelCatalog,
  resolveModelDefaults,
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
  assert.equal(reported.metering.cache, "reported");
  assert.equal(reported.metering.cost, "unknown");
  assert.equal(local.metering.tokens, "unknown");
  assert.equal(local.metering.cost, "explicit-zero");
  assert.equal(local.metering.totalCost, 0);
  const request = endpoint.requests.find(({ body }) => body.model === "local-vllm");
  assert.equal(request.headers.authorization, undefined);
  assert.equal(request.headers["x-api-key"], undefined);
  assert.equal(request.body.max_tokens, limits.maxOutputTokens);
});

test("兼容端点区分缺失缓存明细与显式零命中，保留总用量", async () => {
  const openai = (details) => openAIEvent({ content: "收到" }, "stop", {
    prompt_tokens: 20, completion_tokens: 2, ...details,
  }) + openAIEnd;
  const anthropic = (counts) => anthropicEvent("message_start", {
    message: { usage: { input_tokens: 20, ...counts } },
  }) + anthropicEnd;
  for (const [factory, stream, expected] of [
    [createOpenAICompatModel, openai({}), "unknown"],
    [createOpenAICompatModel, openai({ prompt_tokens_details: { cached_tokens: 0 } }), "reported"],
    [createAnthropicCompatModel, anthropic({}), "unknown"],
    [createAnthropicCompatModel, anthropic({ cache_read_input_tokens: 4 }), "unknown"],
    [createAnthropicCompatModel, anthropic({ cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }), "reported"],
  ]) {
    const model = factory({ baseUrl: "https://fixture.invalid", apiModel: "local", authMode: "none",
      limits, fetch: async () => new Response(stream) });
    const reply = await model.generate(messages, observerOptions);
    assert.equal(reply.metering.tokens, "reported");
    assert.equal(reply.usage.input, 20);
    assert.equal(reply.metering.cache, expected);
  }
});

test("OpenAI 仅为启用思考的推理模型发送 reasoning_effort", { timeout }, async () => {
  for (const [apiModel, thinking, effort, provider = "openai-compat",
    baseUrl = "https://api.openai.com/v1", tokenField = "max_completion_tokens"] of [
    ["o3", "medium", "medium"], ["gpt-5-mini", "max", "high"], ["GPT-6_preview", "low", "low"],
    ["gpt-5.1", "off", undefined], ["o4-mini", undefined, undefined], ["gpt-4o", "high", undefined],
    ["gpt-5-mini", "max", undefined, "vllm"],
    ["gpt-6-preview", "low", "low", "openai-compat", "https://fixture.invalid/v1", "max_tokens"],
  ]) {
    const model = createOpenAICompatModel({
      baseUrl, provider, apiModel, thinking, authMode: "none", limits,
      async fetch(_url, { body }) {
        const request = JSON.parse(body);
        assert.equal(request[tokenField], 64);
        assert.equal("max_tokens" in request && "max_completion_tokens" in request, false);
        assert.equal(request.reasoning_effort, effort);
        return new Response(openAIEvent({}, "stop", openAIUsage) + openAIEnd);
      },
    });
    await model.generate(messages, { ...observerOptions, maxOutputTokens: 64 });
  }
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

test("HTTP 400 优先透传 JSON 错误信息，普通错误无重试", { timeout }, async () => {
  let attempts = 0;
  const model = createOpenAICompatModel({
    baseUrl: "https://fixture.invalid/v1", apiModel: "http-error", authMode: "none", limits, retryBaseDelayMs: 0,
    async fetch() {
      attempts++;
      return Response.json({ error: { message: "  schema 有误\u0000  " }, message: "次级错误" }, { status: 400 });
    },
  });
  await assert.rejects(model.generate(messages, observerOptions), {
    message: "openai-compat 请求失败（HTTP 400）：schema 有误",
  });
  assert.equal(attempts, 1);
});

test("超过 4096 字节的 HTTP 错误体立即取消，返回最多 500 字符", { timeout }, async () => {
  let cancelled = false;
  const model = createOpenAICompatModel({
    baseUrl: "https://fixture.invalid/v1", apiModel: "http-error", authMode: "none", limits,
    async fetch() {
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from("错".repeat(2_000))); },
        cancel() { cancelled = true; },
      }), { status: 500 });
    },
  });
  await assert.rejects(model.generate(messages, observerOptions), {
    message: "openai-compat 请求失败（HTTP 500）：" + "错".repeat(500),
  });
  assert.equal(cancelled, true);
});

test("429、503 与 529 建连重试，共用一次预算预留和结算", { timeout }, async t => {
  const events = [];
  const ledger = testLedger({ retry: rates }, record => events.push(record.type));
  const app = await boot([modelRegistryPlugin({
    registry: {
      endpoints: { fixture: {
        adapter: "openai-compat", baseUrl: "https://fixture.invalid/v1", authMode: "none",
        maxRetries: 3, retryBaseDelayMs: 1,
        async fetch() {
          events.push("fetch");
          const attempt = events.filter(type => type === "fetch").length;
          if (attempt < 4) {
            return new Response(new ReadableStream({ cancel() { events.push("cancel"); } }),
              { status: [429, 503, 529][attempt - 1], headers: { "Retry-After": "0" } });
          }
          return new Response(openAIEvent({ content: "恢复" }, "stop", openAIUsage) + openAIEnd);
        },
      } },
      models: { retry: { endpointRef: "fixture", apiModel: "wire-name", limits } },
    },
    group: { lead: { modelRef: "retry" } },
  })]);
  t.after(() => app.close());
  const reply = await app.get(ModelToken).generate(messages, {
    ...observerOptions, scope: runScope(observerOptions.signal, ledger),
  });
  assert.deepEqual(reply.content, [{ type: "text", text: "恢复" }]);
  assert.deepEqual(events, ["budget-reservation", "fetch", "cancel", "fetch", "cancel", "fetch", "cancel", "fetch", "budget-settlement"]);
  assert.equal(ledger.state().requests, 1);
  assert.equal(ledger.state().frozen, false);
});

test("Retry-After 超过 5 秒时直接报告 HTTP 错误并零结算", { timeout }, async () => {
  for (const retryAfter of ["6", new Date(Date.now() + 60_000).toUTCString()]) {
    const ledger = testLedger({ retry: rates });
    let attempts = 0;
    const model = createOpenAICompatModel({
      baseUrl: "https://fixture.invalid/v1", apiModel: "retry", authMode: "none", limits, retryBaseDelayMs: 0,
      async fetch() {
        attempts++;
        return new Response("请稍后再试", { status: 429, headers: { "Retry-After": retryAfter } });
      },
    });
    await assert.rejects(model.generate(messages, { ...observerOptions, scope: runScope(observerOptions.signal, ledger) }),
      /HTTP 429.*请稍后再试/);
    assert.equal(attempts, 1);
    assert.equal(ledger.state().requests, 1);
    assert.equal(ledger.state().occupiedUsd, 0);
    assert.equal(ledger.state().frozen, false);
  }
});

test("等待 Retry-After 时取消，收到的拒绝零结算", { timeout }, async () => {
  const controller = new AbortController();
  const reason = new Error("不再等待");
  const ledger = testLedger({ retry: rates });
  let attempts = 0;
  const model = createOpenAICompatModel({
    baseUrl: "https://fixture.invalid/v1", apiModel: "retry", authMode: "none", limits,
    retryBaseDelayMs: 0,
    async fetch() {
      assert.equal(++attempts, 1);
      return new Response(new ReadableStream({
        cancel() { setTimeout(() => controller.abort(reason), 25); },
      }), { status: 429, headers: { "Retry-After": "1" } });
    },
  });
  await assert.rejects(model.generate(messages, {
    ...observerOptions, scope: runScope(controller.signal, ledger),
  }), error => error === reason);
  assert.equal(attempts, 1);
  assert.equal(ledger.state().requests, 1);
  assert.equal(ledger.state().occupiedUsd, 0);
  assert.equal(ledger.state().frozen, false);
});

test("529 重试耗尽时报告最后一次拒绝并零结算", { timeout }, async () => {
  const ledger = testLedger({ retry: rates });
  let attempts = 0;
  const model = createOpenAICompatModel({
    baseUrl: "https://fixture.invalid/v1", apiModel: "retry", authMode: "none", limits, maxRetries: 1, retryBaseDelayMs: 0,
    async fetch() {
      return new Response(`过载 ${++attempts}`, { status: 529 });
    },
  });
  await assert.rejects(model.generate(messages, { ...observerOptions, scope: runScope(observerOptions.signal, ledger) }),
    /HTTP 529.*过载 2/);
  assert.equal(attempts, 2);
  assert.equal(ledger.state().requests, 1);
  assert.equal(ledger.state().occupiedUsd, 0);
  assert.equal(ledger.state().frozen, false);
});

test("网络中断、500、502 和 504 不重试且保留未结算预留", { timeout }, async () => {
  for (const status of [undefined, 500, 502, 504]) {
    let attempts = 0;
    const ledger = testLedger({ retry: rates });
    const model = createOpenAICompatModel({
      baseUrl: "https://fixture.invalid/v1", apiModel: "retry", authMode: "none", limits, retryBaseDelayMs: 0,
      async fetch() {
        if (++attempts === 1) return new Response(null, { status: 429 });
        if (status === undefined) throw new TypeError("网络中断");
        return new Response(new ReadableStream({
          start(controller) { controller.error(new TypeError("读取错误正文时断开")); },
        }), { status });
      },
    });
    await assert.rejects(model.generate(messages, { ...observerOptions, scope: runScope(observerOptions.signal, ledger) }), {
      message: status === undefined ? "网络中断" : `openai-compat 请求失败（HTTP ${status}）`,
    });
    assert.equal(attempts, 2);
    assert.equal(ledger.state().requests, 1);
    assert.equal(ledger.state().unsettledTerminal, 1);
  }
});

test("429 重试后收到 HTTP 400 超窗拒绝，保留请求计数并允许同根发起压缩", { timeout }, async () => {
  const ledger = testLedger({ overflow: rates });
  let attempts = 0;
  const model = createOpenAICompatModel({
    baseUrl: "https://fixture.invalid/v1", apiModel: "overflow", authMode: "none", limits, retryBaseDelayMs: 0,
    async fetch() {
      if (++attempts === 1) return new Response(null, { status: 429 });
      return attempts === 2
        ? Response.json({ error: { code: "context_length_exceeded", message: "Too many tokens" } }, { status: 400 })
        : new Response(openAIEvent({}, "stop", openAIUsage) + openAIEnd);
    },
  });
  const options = { ...observerOptions, scope: runScope(observerOptions.signal, ledger) };
  await assert.rejects(model.generate(messages, options), isContextWindowRejection);
  assert.equal(attempts, 2);
  assert.equal(ledger.state().requests, 1);
  assert.equal(ledger.state().occupiedUsd, 0);
  assert.equal(ledger.state().frozen, false);
  await model.generate(messages, { ...options, role: "compact" });
  assert.equal(ledger.state().requests, 2);
});

test("图片仍完整发送，预算按固定图片 token 和去除 Base64 的协议载荷预留", { timeout }, async () => {
  const data = "YWJj".repeat(256_000);
  const records = [];
  const ledger = testLedger({ vision: rates }, record => records.push(record));
  let textBytes;
  const model = createOpenAICompatModel({
    baseUrl: "https://fixture.invalid/v1", apiModel: "vision", authMode: "none",
    limits: { ...limits, contextWindow: 32_768 },
    async fetch(_url, { body }) {
      const imageUrl = JSON.parse(body).messages.at(-1).content[0].image_url.url;
      assert.equal(imageUrl.length, "data:image/png;base64,".length + data.length);
      assert.equal(imageUrl.endsWith(data), true);
      textBytes = Buffer.byteLength(body) - data.length;
      return new Response(openAIEvent({}, "stop", openAIUsage) + openAIEnd);
    },
  });
  await model.generate([...messages, { role: "user", timestamp: 3,
    content: [{ type: "image", mimeType: "image/png", data }] }], {
    ...observerOptions, scope: runScope(observerOptions.signal, ledger),
  });
  assert.equal(records[0].inputTokens, Math.ceil(textBytes / 2) + 5_000 + 2_048);
});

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

test("派发后等待读流时取消，冻结同根并立即结束挂起的流清理", { timeout }, async () => {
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
  assert.equal(await Promise.race([cancelled.then(() => true), nextTurn(false)]), true);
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

test("Anthropic Opus 和 Sonnet 新模型启用 adaptive thinking 与指定 effort", { timeout }, async () => {
  for (const [apiModel, thinking] of [
    ["claude-opus-4-6", "max"], ["claude-sonnet-5", "medium"],
    ["claude-sonnet-4-6", "off"], ["claude-opus-4-7", undefined],
  ]) {
    const model = createAnthropicCompatModel({
      baseUrl: "https://fixture.invalid/v1", apiModel, authMode: "none", thinking, limits,
      async fetch(_url, { body }) {
        const request = JSON.parse(body);
        assert.equal(request.max_tokens, limits.maxOutputTokens);
        if (thinking && thinking !== "off") {
          assert.deepEqual(request.thinking, { type: "adaptive" });
          assert.deepEqual(request.output_config, { effort: thinking });
        } else {
          assert.equal(request.thinking, undefined);
          assert.equal(request.output_config, undefined);
        }
        return new Response(anthropicStart + anthropicEnd);
      },
    });
    await model.generate(messages, observerOptions);
  }
});

test("Anthropic 三处断点排除动态尾部，签名及脱敏推理随工具结果回传", { timeout }, async () => {
  const requests = [];
  const frames = anthropicStart +
    anthropicEvent("content_block_start", { index: 0, content_block: {
      type: "thinking", thinking: "先", signature: "sig-",
    } }) +
    anthropicEvent("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "核对" } }) +
    anthropicEvent("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "fixture" } }) +
    anthropicEvent("content_block_stop", { index: 0 }) +
    anthropicEvent("content_block_start", { index: 1, content_block: { type: "redacted_thinking", data: "opaque" } }) +
    anthropicEvent("content_block_stop", { index: 1 }) +
    anthropicEvent("content_block_start", { index: 2, content_block: {
      type: "tool_use", id: "lookup-local", name: "lookup", input: { id: 1 },
    } }) +
    anthropicEvent("content_block_stop", { index: 2 }) + anthropicEnd;
  const model = createAnthropicCompatModel({
    baseUrl: "https://fixture.invalid/v1", apiModel: "anthropic-fixture", authMode: "none", thinking: "high",
    limits: { contextWindow: 32_768, maxOutputTokens: 12_000 },
    async fetch(_url, { body }) { requests.push(JSON.parse(body)); return new Response(frames); },
  });
  const toolsAdded = Object.freeze([...messages[0].toolsAdded, Object.freeze({
    name: "other", description: "补充工具", parameters: { type: "object" },
  })]);
  const system = { ...messages[0], toolsAdded };
  const user = { ...messages[1], content: Object.freeze([
    Object.freeze({ type: "text", text: "用户原文" }), Object.freeze({ type: "text", text: "提交边界" }),
  ]) };
  const tail = { role: "user", timestamp: 0, content: "[尾部观察]\n最初" };
  const first = await model.generate([system, user, tail], { ...observerOptions, maxOutputTokens: 4096 });
  const thinking = { type: "thinking", thinking: "先核对", signature: "sig-fixture" };
  assert.deepEqual(first.content, [
    thinking, { type: "thinking", thinking: "", redactedData: "opaque" },
    { type: "toolCall", id: "lookup-local", name: "lookup", arguments: { id: 1 } },
  ]);
  const result = { role: "toolResult", toolCallId: "lookup-local", toolName: "lookup", isError: false, timestamp: 3,
    content: [{ type: "text", text: "工具结果" }] };
  await model.generate([system, user, first, result, { ...tail, content: "[尾部观察]\n更新" }], observerOptions);
  await model.generate([system, user, first], { ...observerOptions, maxOutputTokens: 2047 });

  const cache_control = { type: "ephemeral" };
  assert.deepEqual(requests[0].system, [{ type: "text", text: system.content, cache_control }]);
  assert.equal(requests[0].tools[0].cache_control, undefined);
  assert.deepEqual(requests[0].tools[1].cache_control, cache_control);
  assert.deepEqual(requests[0].messages[0].content, [
    { type: "text", text: "用户原文" }, { type: "text", text: "提交边界", cache_control },
    { type: "text", text: tail.content },
  ]);
  assert.equal(requests[0].max_tokens, 4096);
  assert.deepEqual(requests[0].thinking, { type: "enabled", budget_tokens: 3072 });
  assert.equal(requests[0].output_config, undefined);
  assert.deepEqual(requests[1].thinking, { type: "enabled", budget_tokens: 8192 });
  assert.deepEqual(requests[1].messages[1].content, [
    thinking, { type: "redacted_thinking", data: "opaque" },
    { type: "tool_use", id: "lookup-local", name: "lookup", input: { id: 1 } },
  ]);
  assert.deepEqual(requests[1].messages[2].content, [
    { type: "tool_result", tool_use_id: "lookup-local", is_error: false,
      content: [{ type: "text", text: "工具结果" }], cache_control },
    { type: "text", text: "[尾部观察]\n更新" },
  ]);
  assert.equal(requests[2].thinking, undefined);
  assert.deepEqual(requests[2].messages[1].content[2].cache_control, cache_control);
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
  assert.deepEqual(judgeRequest.body.system, [{ type: "text", text: messages[0].content, cache_control: { type: "ephemeral" } }]);
  assert.equal(judgeRequest.body.thinking, undefined);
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

test("模型能力目录按 provider、模型前缀和思考档位给出窗口与输出上限，并支持自定义覆盖", () => {
  assert.deepEqual(resolveModelDefaults("deepseek", "deepseek-flash"), { contextWindow: 1_000_000, maxOutputTokens: 65_536 });
  assert.deepEqual(resolveModelDefaults("deepseek", "deepseek-flash", "off"), { contextWindow: 1_000_000, maxOutputTokens: 8_192 });
  assert.deepEqual(resolveModelDefaults("deepseek", "deepseek-v4-pro", "max"), { contextWindow: 1_000_000, maxOutputTokens: 131_072 });
  assert.deepEqual(resolveModelDefaults("deepseek", "deepseek-chat"), { contextWindow: 128_000, maxOutputTokens: 8_192 });
  assert.deepEqual(resolveModelDefaults("anthropic-compat", "claude-opus-4-6", "high"), { contextWindow: 200_000, maxOutputTokens: 32_000 });
  assert.deepEqual(resolveModelDefaults("anthropic-compat", "claude-sonnet-4-5", "high"), { contextWindow: 200_000, maxOutputTokens: 32_768 });
  assert.deepEqual(resolveModelDefaults("anthropic-compat", "claude-sonnet-4-5", "off"), { contextWindow: 200_000, maxOutputTokens: 8_192 });
  assert.deepEqual(resolveModelDefaults("openai-compat", "gpt-5", "max"), { contextWindow: 256_000, maxOutputTokens: 65_536 });
  assert.deepEqual(resolveModelDefaults("openai-compat", "gpt-4.1-mini"), { contextWindow: 1_000_000, maxOutputTokens: 16_384 });
  assert.deepEqual(resolveModelDefaults("qwen", "qwen3-coder-plus", "high"), { contextWindow: 131_072, maxOutputTokens: 32_768 });
  assert.deepEqual(resolveModelDefaults("volcengine", "doubao-seed-1-6"), { contextWindow: 128_000, maxOutputTokens: 16_384 });
  assert.deepEqual(resolveModelDefaults("openrouter", "anthropic/claude-sonnet-4-5", "high"), { contextWindow: 200_000, maxOutputTokens: 32_768 });
  assert.deepEqual(resolveModelDefaults("openrouter", "google/gemini-2.5-pro", "max"), { contextWindow: 1_000_000, maxOutputTokens: 65_536 });
  assert.deepEqual(resolveModelDefaults("vllm", "deepseek-flash"), { contextWindow: 32_768, maxOutputTokens: 4_096 });

  const catalog = parseModelCatalog(JSON.stringify({
    "vllm:custom-coder": { contextWindow: 65_536, defaultOutputTokens: 16_384, thinkingOutputTokens: { off: 4_096 } },
  }));
  assert.deepEqual(resolveModelDefaults("vllm", "custom-coder", undefined, catalog), { contextWindow: 65_536, maxOutputTokens: 16_384 });
  assert.deepEqual(resolveModelDefaults("vllm", "custom-coder", "off", catalog), { contextWindow: 65_536, maxOutputTokens: 4_096 });
  assert.throws(() => parseModelCatalog("not-json"), /SMELTER_MODEL_CATALOG/);
  assert.throws(() => parseModelCatalog(JSON.stringify({ bad: { contextWindow: 100, defaultOutputTokens: 100 } })), /defaultOutputTokens/);
});

test("DeepSeek 仅在当前用户轮次的工具循环中回传 reasoning_content，跨新用户轮次清理旧推理", { timeout }, async () => {
  const captured = [];
  const model = createOpenAICompatModel({
    baseUrl: "https://api.deepseek.com", provider: "deepseek", apiModel: "deepseek-flash",
    authMode: "none", limits,
    async fetch(_url, { body }) {
      captured.push(JSON.parse(body));
      return new Response(openAIEvent({ content: "完成" }, "stop", openAIUsage) + openAIEnd);
    },
  });
  const history = [
    { role: "system", content: "系统提示", timestamp: 0 },
    { role: "user", content: "第一轮任务", timestamp: 1 },
    {
      role: "assistant", stopReason: "toolUse", timestamp: 2,
      content: [
        { type: "thinking", thinking: "旧轮次推理" },
        { type: "toolCall", id: "old-call", name: "lookup", arguments: {} },
      ],
    },
    { role: "toolResult", toolCallId: "old-call", toolName: "lookup", content: [{ type: "text", text: "旧结果" }], isError: false, timestamp: 3 },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "第一轮完成" }], timestamp: 4 },
    { role: "user", content: "第二轮任务", timestamp: 5 },
    {
      role: "assistant", stopReason: "toolUse", timestamp: 6,
      content: [
        { type: "thinking", thinking: "当前轮推理" },
        { type: "toolCall", id: "cur-call", name: "lookup", arguments: {} },
      ],
    },
    { role: "toolResult", toolCallId: "cur-call", toolName: "lookup", content: [{ type: "text", text: "当前结果" }], isError: false, timestamp: 7 },
    { role: "user", content: "[尾部观察]\n[{\"owner\":\"loop\",\"source\":\"request-budget\",\"text\":\"剩余 3 次\"}]", timestamp: 0 },
  ];
  await model.generate(history, { ...observerOptions, maxOutputTokens: 64 });
  const wire = captured[0].messages;
  assert.equal(wire[2].reasoning_content, undefined);
  assert.equal(wire[6].reasoning_content, "当前轮推理");
});
