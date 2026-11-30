import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import test, { after, before } from "node:test";
import { boot } from "@smelter/kernel";
import { createMockFetch, tempProject } from "../../../packages/test-kit/src/index.ts";
import { ChannelsToken, channelsPlugin, createMemoryChannel, createWebhookChannel } from "../dist/channels.js";

const secret = randomBytes(32).toString("hex");
const path = "/channel/incoming";
const message = {
  id: "m-1", channel: "其他通道", conversationId: "room", senderId: "sender",
  text: "你好", timestamp: 1234, attachments: [{ name: "file.txt" }], metadata: { locale: "zh" },
};
const body = JSON.stringify(message);
let project;
let oldEnv;
const oldCwd = process.cwd();

before(async () => {
  project = await tempProject();
  oldEnv = Object.fromEntries(Object.keys(project.env).map(key => [key, process.env[key]]));
  Object.assign(process.env, project.env);
  process.chdir(project.cwd);
});

after(async () => {
  if (!project) return;
  process.chdir(oldCwd);
  for (const [key, value] of Object.entries(oldEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await project.cleanup();
});

function signed(raw = body, timestamp = Date.now()) {
  const signature = createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest("hex");
  return { "X-Smelter-Timestamp": String(timestamp), "X-Smelter-Signature": signature };
}

function webhook(options = {}) {
  return createWebhookChannel({ name: "webhook", path, secret, ...options });
}

async function startWebhook(t, options) {
  const channel = webhook(options);
  const messages = [];
  await channel.start(message => { messages.push(message); }, new AbortController().signal);
  t.after(() => channel.stop());
  return { channel, messages };
}

test("Webhook 校验原始字节并从适配器标记通道", async t => {
  const { channel, messages } = await startWebhook(t);
  await channel.handleIncoming(new Headers(signed()), Buffer.from(body));
  assert.deepEqual(messages, [{ ...message, channel: "webhook" }]);
});

test("Webhook 拒绝正文篡改、过期或未来签名及重复签名头", async t => {
  const { channel, messages } = await startWebhook(t, { toleranceMs: 10_000 });
  await assert.rejects(channel.handleIncoming(signed(), body.replace("你好", "篡改")), { status: 401 });
  await assert.rejects(channel.handleIncoming(signed(body, Date.now() - 11_000), body), { status: 401 });
  await assert.rejects(channel.handleIncoming(signed(body, Date.now() + 11_000), body), { status: 401 });
  await assert.rejects(channel.handleIncoming({ ...signed(), "x-smelter-signature": ["00", "11"] }, body), { status: 401 });
  assert.deepEqual(messages, []);
});

test("Webhook 拒绝处理中和已成功的重复请求，处理失败后允许重试", async t => {
  const channel = webhook();
  const handled = Promise.withResolvers();
  const error = new Error("处理失败");
  let deliveries = 0;
  await channel.start(async () => {
    if (++deliveries === 1) await handled.promise;
  }, new AbortController().signal);
  t.after(() => channel.stop());
  const headers = signed();
  const first = assert.rejects(channel.handleIncoming(headers, body), error);
  await assert.rejects(channel.handleIncoming({
    ...headers, "X-Smelter-Signature": headers["X-Smelter-Signature"].toUpperCase(),
  }, body), { status: 409 });
  handled.reject(error);
  await first;
  await channel.handleIncoming(headers, body);
  await assert.rejects(channel.handleIncoming(headers, body), { status: 409 });
  assert.equal(deliveries, 2);
});

test("Webhook 限制正文的字节数并拒绝签名有效的无效负载", async t => {
  const { channel, messages } = await startWebhook(t, { maxBodyBytes: body.length });
  await assert.rejects(channel.handleIncoming(signed(), body), { status: 413 });
  const invalid = JSON.stringify({ ...message, attachments: false });
  await assert.rejects(channel.handleIncoming(signed(invalid), invalid), { status: 400 });
  const invalidUtf8 = Buffer.from([255, 255]);
  await assert.rejects(channel.handleIncoming(signed(invalidUtf8), invalidUtf8), { status: 400 });
  assert.deepEqual(messages, []);
});

test("Webhook HTTP 入口只接收配置路径的 POST 并与直接入口共享重放保护", async t => {
  const { channel, messages } = await startWebhook(t, { maxBodyBytes: Buffer.byteLength(body) });
  const headers = signed();
  async function dispatch(url, method, chunks = [Buffer.from(body)]) {
    const request = Object.assign(Readable.from(chunks), { url, method, headers });
    let status;
    const response = { writeHead(code) { status = code; return this; }, end() {} };
    await channel.handleRequest(request, response);
    return status;
  }
  assert.equal(await dispatch("/other", "POST"), 404);
  assert.equal(await dispatch(`${path}?route=other`, "POST"), 404);
  assert.equal(await dispatch(path, "GET"), 405);
  assert.equal(await dispatch(path, "POST", [Buffer.from(body), Buffer.of(0)]), 413);
  assert.deepEqual(messages, []);
  assert.equal(await dispatch(path, "POST"), 204);
  await assert.rejects(channel.handleIncoming(headers, body), { status: 409 });
  assert.equal(messages.length, 1);
});

test("Webhook 只向配置的地址发送回复，并拒绝 HTTP 重定向", async t => {
  const url = "https://channel.example.test/replies";
  const signal = new AbortController().signal;
  const reply = { conversationId: "room", text: "收到", replyToId: message.id };
  const mock = createMockFetch([
    { url, method: "POST", handle(request) {
      assert.equal(request.headers.get("content-type"), "application/json");
      assert.deepEqual(JSON.parse(request.body), reply);
      assert.equal(request.signal.aborted, false);
      return new Response(null, { status: 204 });
    } },
    { url, method: "POST", handle() { return Response.redirect("https://other.example.test"); } },
  ]);
  const { channel } = await startWebhook(t, { outboundUrl: url, fetch(input, init) {
    assert.equal(init.redirect, "error");
    return mock.fetch(input, init);
  } });
  await channel.send(reply, signal);
  await assert.rejects(channel.send(reply, signal), /HTTP 302/);
  mock.assertExhausted();
});

test("关闭 Webhook 时取消进行中的出站请求", async t => {
  const { channel } = await startWebhook(t, { outboundUrl: "https://channel.example.test/replies", fetch(_, init) {
    return new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
  } });
  const signal = new AbortController().signal;
  const reply = { conversationId: "room", text: "收到" };
  const sending = assert.rejects(channel.send(reply, signal), { name: "AbortError" });
  await channel.stop();
  await sending;
  await assert.rejects(channel.send(reply, signal), { status: 503 });
});

test("通道插件按逆序停止适配器，等待正在处理的消息，并支持取消订阅", async () => {
  const events = [];
  const memory = createMemoryChannel("memory");
  const adapter = name => ({
    name,
    start(_, signal) { events.push(`start:${name}`); assert.equal(signal.aborted, false); },
    send() {},
    stop() { events.push(`stop:${name}`); },
  });
  const app = await boot([channelsPlugin([adapter("a"), memory, adapter("b")])]);
  const registry = app.get(ChannelsToken);
  assert.equal(registry.get("memory"), memory);
  assert.equal(registry.get("missing"), undefined);
  const dispose = registry.subscribe(() => assert.fail("已经取消订阅"));
  dispose();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  registry.subscribe(async (incoming, signal) => {
    assert.equal(incoming.channel, "memory");
    await memory.send({ conversationId: incoming.conversationId, text: "收到" }, signal);
    entered.resolve();
    await release.promise;
    assert.equal(signal.aborted, true);
    events.push("handled");
  });
  const inbound = memory.receive(message);
  await entered.promise;
  let closed = false;
  const closing = app.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ["start:a", "start:b", "stop:b", "stop:a"]);
  assert.equal(closed, false);
  release.resolve();
  await Promise.all([inbound, closing]);
  assert.deepEqual(events, ["start:a", "start:b", "stop:b", "stop:a", "handled"]);
  assert.deepEqual(memory.replies, [{ conversationId: message.conversationId, text: "收到" }]);
  await assert.rejects(memory.receive(message), /已关闭/);
  assert.throws(() => memory.send({ conversationId: "room", text: "收到" }, new AbortController().signal), /已关闭/);
});

test("适配器启动失败时回滚已启动或部分启动的通道", async () => {
  const stopped = [];
  const adapter = (name, error) => ({
    name,
    start() { if (error) throw error; },
    send() {},
    stop() { stopped.push(name); },
  });
  const error = new Error("启动失败");
  await assert.rejects(boot([channelsPlugin([adapter("first"), adapter("second", error)])]), error);
  assert.deepEqual(stopped, ["second", "first"]);
});
