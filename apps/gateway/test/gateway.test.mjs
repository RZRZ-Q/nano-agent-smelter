import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs, { access, readFile, realpath, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { coreCommandsPlugin } from "@smelter/cli";
import {
  ExecutionEnvironmentToken, HooksToken, ToolsToken, commandsPlugin, contextPlugin, hooksPlugin, jsonlStorePlugin,
  loopPlugin, managedSessionDirectory, readSessionLog, serialExecutorPlugin, sessionPlugin, toolsPlugin,
} from "@smelter/core";
import { boot } from "@smelter/kernel";
import { createMemoryChannel, createWebhookChannel, memoryHygienePlugin } from "@smelter/pack-personal";
import { assistantReply, createFakeModel, createMockFetch, tempProject } from "../../../packages/test-kit/src/index.ts";
import { SessionPool, createGateway } from "../dist/index.js";

async function fixture(t, { turns = {}, approval = false, dispose } = {}) {
  const project = await tempProject();
  const cwd = await realpath(project.cwd);
  const { directory } = await managedSessionDirectory(cwd, await realpath(project.sessionsDir));
  const previousCwd = process.cwd();
  const previousEnv = Object.entries(project.env).map(([key]) => [key, process.env[key]]);
  const opened = [];
  const closed = [];
  const executions = [];
  const instances = [];
  t.after(async () => {
    try {
      for (const instance of instances.reverse()) await instance.close();
    } finally {
      process.chdir(previousCwd);
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await project.cleanup();
    }
  });
  process.chdir(cwd);
  Object.assign(process.env, project.env);

  async function createSessionApp(sessionId, sessionFile, signal) {
    const resume = await access(sessionFile).then(() => true, error => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    const model = createFakeModel(turns[sessionId] ?? []);
    opened.push({ sessionId, sessionLogPath: join(directory, `${sessionId}.jsonl`), model });
    return boot([
      jsonlStorePlugin(sessionFile, resume),
      sessionPlugin({ cwd }),
      model.plugin, hooksPlugin(), toolsPlugin(),
      {
        name: "gateway-test-tools",
        requires: [ToolsToken, HooksToken],
        setup(ctx) {
          ctx.provide(ExecutionEnvironmentToken, { kind: "test", root: cwd });
          ctx.defer(async () => {
            await dispose?.(sessionId);
            closed.push(sessionId);
          });
          ctx.defer(ctx.get(ToolsToken).register(ctx.name, {
            schema: { name: "write_note", description: "记录笔记", parameters: { type: "object" } },
            async execute(args) {
              executions.push({ sessionId, args });
              return { content: [{ type: "text", text: "笔记已记录" }] };
            },
          }));
          if (approval) ctx.defer(ctx.get(HooksToken).beforeTool(ctx.name, () => ({
            allow: "suspend", policyHash: "gateway-test-policy", reason: "记录笔记需要审批",
          })));
        },
      },
      contextPlugin(), serialExecutorPlugin(), loopPlugin({ systemPrompt: "网关测试", sources: [], plugins: [] }),
      commandsPlugin(), coreCommandsPlugin(), memoryHygienePlugin(),
    ], { signal });
  }

  const options = { sessionsDir: project.sessionsDir, cwd, createSessionApp };
  return {
    opened, closed, executions, project,
    pool(extra = {}) {
      const pool = new SessionPool({ ...options, ...extra });
      instances.push(pool);
      return pool;
    },
    async gateway(extra = {}) {
      const gateway = await createGateway({ ...options, ...extra });
      instances.push(gateway);
      return gateway;
    },
  };
}

class TestResponse extends Writable {
  chunks = [];
  headers = {};
  headersSent = false;
  statusCode = 200;

  setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this; }
  getHeader(name) { return this.headers[name.toLowerCase()]; }
  flushHeaders() { this.headersSent = true; }
  writeHead(status, headers) {
    this.statusCode = status;
    for (const [key, value] of Object.entries(headers ?? {})) this.setHeader(key, value);
    this.flushHeaders();
    return this;
  }

  _write(chunk, _encoding, done) {
    this.chunks.push(chunk);
    done();
  }

  get body() { return Buffer.concat(this.chunks).toString("utf8"); }
  json() { return JSON.parse(this.body); }
}

function request(gateway, url, { method = "GET", body, raw, headers = {} } = {}) {
  const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
  const req = Object.assign(Readable.from(payload === undefined ? [] : [Buffer.from(payload)]), {
    url, method, complete: true, socket: { remoteAddress: "127.0.0.1" },
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
  });
  const res = new TestResponse();
  return { res, done: Promise.resolve(gateway.handleHttp(req, res)) };
}

async function dispatch(gateway, url, options) {
  const { res, done } = request(gateway, url, options);
  await done;
  assert.equal(res.writableEnded, true);
  return res;
}

function userMessages(records) {
  return records.flatMap(record => record.type === "message" && record.message.role === "user"
    ? [record.message.content]
    : []);
}

function toolTurn() {
  return assistantReply({ stopReason: "toolUse", content: [
    { type: "toolCall", id: "write-call", name: "write_note", arguments: { text: "测试笔记" } },
  ] });
}

test("会话并行运行，单个会话复用 App 和日志，运行中输入落盘为补充", async t => {
  const leftEntered = Promise.withResolvers();
  const rightEntered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const runtime = await fixture(t, { turns: {
    left: [
      async () => { leftEntered.resolve(); await release.promise; return assistantReply({ text: "左侧首轮" }); },
      assistantReply({ text: "包含补充" }), assistantReply({ text: "继续左侧" }),
    ],
    right: [
      async () => { rightEntered.resolve(); await release.promise; return assistantReply({ text: "右侧完成" }); },
    ],
  } });
  const pool = runtime.pool();
  const left = pool.sendMessage("left", "左侧目标");
  const duringOpen = pool.sendMessage("left", "启动期补充");
  const right = pool.sendMessage("right", "右侧目标");
  const runs = Promise.all([left, right]);
  try {
    const [, , openingSupplement] = await Promise.race([Promise.all([leftEntered.promise, rightEntered.promise, duringOpen]),
      left.then(() => assert.fail("左侧任务提前结束")), right.then(() => assert.fail("右侧任务提前结束"))]);
    assert.equal(openingSupplement.kind, "supplement");
    const supplement = await pool.sendMessage("left", "补充原文");
    assert.equal(supplement.kind, "supplement");
    assert.equal(supplement.supplement.text, "补充原文");
    const { sessions } = await pool.listDiagnostics();
    assert.equal(sessions.length, 2);
    for (const session of sessions) {
      assert.equal(session.active, true);
      assert.equal(session.lock.status, "active");
      assert.equal(session.lock.pid, process.pid);
    }
  } finally {
    release.resolve();
    await runs;
  }
  assert.deepEqual((await runs).map(result => result.run.status), ["completed", "completed"]);
  const next = await pool.sendMessage("left", "继续");
  assert.equal(next.run.status, "completed");
  assert.deepEqual(runtime.opened.map(item => item.sessionId).sort(), ["left", "right"]);
  const leftApp = runtime.opened.find(item => item.sessionId === "left");
  const rightApp = runtime.opened.find(item => item.sessionId === "right");
  assert.notEqual(leftApp.sessionLogPath, rightApp.sessionLogPath);
  const leftSessionLog = await readSessionLog(leftApp.sessionLogPath);
  const rightSessionLog = await readSessionLog(rightApp.sessionLogPath);
  assert.deepEqual(userMessages(leftSessionLog.records), ["左侧目标", "启动期补充", "补充原文", "继续"]);
  assert.deepEqual(userMessages(rightSessionLog.records), ["右侧目标"]);
  const supplement = leftSessionLog.records.find(record => record.type === "supplement" && record.text === "补充原文");
  assert.equal(supplement.runId, (await left).run.runId);
  assert.deepEqual(leftSessionLog.records.filter(record => record.type === "request")[1].supplementIds, [supplement.id]);
  assert.deepEqual(leftApp.model.calls[1].messages.filter(item => item.role === "user").map(item => item.content),
    ["左侧目标", "启动期补充", "补充原文"]);
  await pool.close();
  assert.deepEqual(runtime.closed.sort(), ["left", "right"]);
});

test("拒绝路径穿越，展示活跃和遗留写锁且保留锁文件", async t => {
  const runtime = await fixture(t, { turns: { locked: [assistantReply()] } });
  const owner = runtime.pool();
  const reader = runtime.pool();
  for (const sessionId of ["..", "../escape", "a/b", "a\\b", "%2e%2e", "/absolute"]) {
    await assert.rejects(async () => owner.sendMessage(sessionId, "无效会话"), { statusCode: 400 });
  }
  assert.deepEqual(runtime.opened, []);

  const gateway = await runtime.gateway();
  for (const encoded of ["%2e%2e", "..%2fescape", "a%2fb", "a%5cb"]) {
    const response = await dispatch(gateway, `/api/sessions/${encoded}/messages`, {
      method: "POST", body: { text: "无效会话" },
    });
    assert.equal(response.statusCode, 400, response.body);
  }
  assert.deepEqual(runtime.opened, []);

  assert.equal((await owner.sendMessage("locked", "写入日志")).run.status, "completed");
  const [{ sessionLogPath }] = runtime.opened;
  const { sessions: [active] } = await reader.listDiagnostics();
  assert.equal(active.sessionId, "locked");
  assert.equal(active.status, "locked");
  assert.equal(active.lock.status, "active");
  assert.equal(active.lock.pid, process.pid);
  await owner.close();

  const lockPath = `${sessionLogPath}.lock`;
  const stale = '{"pid":2147483647}\n';
  await writeFile(lockPath, stale, { flag: "wx" });
  const { sessions: [staleSession] } = await reader.listDiagnostics();
  assert.equal(staleSession.sessionId, "locked");
  assert.equal(staleSession.status, "stale");
  assert.equal(staleSession.lock.status, "stale");
  await assert.rejects(async () => reader.sendMessage("locked", "拒绝写入"), { statusCode: 409 });
  assert.equal(await readFile(lockPath, "utf8"), stale);
  assert.deepEqual(userMessages((await readSessionLog(sessionLogPath)).records), ["写入日志"]);
  assert.equal(runtime.opened.length, 1);
});

test("空闲驱逐释放日志锁，新消息续接已保存的会话", async t => {
  const disposed = Promise.withResolvers();
  const runtime = await fixture(t, {
    turns: { idle: [assistantReply()] },
    dispose: () => disposed.resolve(),
  });
  const pool = runtime.pool({ idleTimeoutMs: 0 });
  await pool.sendMessage("idle", "第一条");
  const timer = setTimeout(() => disposed.reject(new Error("等待空闲驱逐超时")), 2000);
  try { await disposed.promise; } finally { clearTimeout(timer); }

  const resumed = await pool.sendMessage("idle", "第二条");
  assert.equal(resumed.run.status, "completed");
  assert.equal(runtime.opened.length, 2);
  const [{ sessionLogPath }, reopened] = runtime.opened;
  assert.equal(reopened.sessionLogPath, sessionLogPath);
  assert.deepEqual(userMessages((await readSessionLog(sessionLogPath)).records), ["第一条", "第二条"]);
});

test("控制台响应限制脚本来源并使用安全的 DOM 文本写入", async t => {
  const gateway = await (await fixture(t)).gateway();
  const response = await dispatch(gateway, "/");
  assert.equal(response.statusCode, 200);
  assert.match(response.getHeader("content-type"), /^text\/html\b/);
  assert.equal(response.getHeader("x-content-type-options"), "nosniff");
  const csp = response.getHeader("content-security-policy");
  const nonce = /(?:^|;\s*)script-src\s+'nonce-([^']+)'/.exec(csp)?.[1];
  assert.ok(nonce, csp);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.match(response.body, /Smelter 控制台/);
  assert.match(response.body, /textContent/);
  assert.doesNotMatch(response.body, /innerHTML/i);
  assert.ok(response.body.includes(`nonce="${nonce}"`));
});

test("默认装配支持本地管理命令并拒绝公网模型端点", async t => {
  const runtime = await fixture(t);
  const options = { env: runtime.project.env, createSessionApp: undefined };
  const pool = runtime.pool(options);
  const help = await pool.sendMessage("built-in", "/help");
  assert.match(help.text, /\/memory\b/);
  assert.match(help.text, /\/compact\b/);
  assert.match((await pool.sendMessage("built-in", "/usage")).text, /0/);
  const external = runtime.pool({ ...options, config: { baseUrl: "https://model.example.test/v1" } });
  await assert.rejects(external.sendMessage("external", "/help"), /回环/);
});

test("HTTP 消息拒绝非 JSON、无效 JSON 与超限请求体", async t => {
  const runtime = await fixture(t);
  const gateway = await runtime.gateway({ maxBodyBytes: 32 });
  const url = "/api/sessions/input/messages";
  const post = options => dispatch(gateway, url, { method: "POST", ...options });
  assert.equal((await post({ raw: "文本" })).statusCode, 415);
  assert.equal((await post({ raw: "{", headers: { "content-type": "application/json" } })).statusCode, 400);
  assert.equal((await post({ body: { text: "超限".repeat(20) } })).statusCode, 413);
  assert.deepEqual(runtime.opened, []);
});

test("HTTP 消息与会话详情基于已保存记录，分别统计已知 token 与费用", async t => {
  const runtime = await fixture(t, { turns: { chat: [
    assistantReply({ text: "第一条回复", usage: { input: 17, output: 3, cacheRead: 7, cacheWrite: 2 },
      metering: { tokens: "reported", cost: "unknown" } }),
    assistantReply({ text: "第二条回复", metering: { tokens: "unknown", cost: "api-reported", totalCost: 0.375 } }),
  ] } });
  const gateway = await runtime.gateway();
  const events = request(gateway, "/api/events");
  for (const text of ["第一条消息", "第二条消息"]) {
    const response = await dispatch(gateway, "/api/sessions/chat/messages", { method: "POST", body: { text } });
    assert.equal(response.statusCode, 200, response.body);
    const message = response.json();
    assert.equal(message.kind, "run");
    assert.equal(message.run.status, "completed");
    assert.equal(message.run.modelRequests, 1);
  }
  const response = await dispatch(gateway, "/api/sessions/chat");
  assert.equal(response.statusCode, 200, response.body);
  const details = response.json();
  assert.equal(details.sessionId, "chat");
  assert.equal(details.active, true);
  assert.deepEqual(details.messages.map(message => [
    message.role, message.role === "user" ? message.content : message.content[0].text,
  ]), [
    ["user", "第一条消息"], ["assistant", "第一条回复"], ["user", "第二条消息"], ["assistant", "第二条回复"],
  ]);
  assert.deepEqual(details.pendingCheckpoints, []);
  assert.deepEqual(details.usage.roles.lead, {
    requests: 2, responses: 2, unansweredRequests: 0,
    tokens: { input: 17, output: 3, cacheRead: 7, cacheWrite: 2 },
    cacheUsage: { input: 17, cacheRead: 7, cacheWrite: 2, unreported: 0 },
    unknownUsage: 1, apiUsd: 0.375, catalogUsd: null, explicitZeroCalls: 0, unknownCost: 1,
  });
  await gateway.close();
  await events.done;
  const frames = events.res.body.trim().split("\n\n").map(frame => JSON.parse(frame.slice("data: ".length)));
  assert.ok(frames.some(frame => frame.type === "text" && frame.sessionId === "chat" && frame.delta === "第一条回复"));
  assert.equal(frames.filter(frame => frame.type === "end" && frame.sessionId === "chat").length, 2);
  const history = await runtime.gateway();
  assert.deepEqual((await dispatch(history, "/api/sessions/chat")).json(), { ...details, active: false });
  assert.equal(runtime.opened.length, 1);
});

test("管理命令通过 HTTP 返回本地结果且不调用模型", async t => {
  const runtime = await fixture(t);
  const gateway = await runtime.gateway();
  for (const [command, output] of [
    ["help", /\/usage[\s\S]*\/memory/],
    ["usage", /会话用量/],
    ["pending", /没有待审批断点/],
    ["memory", /记忆健康状态/],
  ]) {
    const response = await dispatch(gateway, "/api/sessions/commands/messages", {
      method: "POST", body: { text: `/${command}` },
    });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json();
    assert.equal(result.kind, "command");
    assert.equal(result.command, command);
    assert.match(result.text, output);
  }
  assert.equal(runtime.opened.length, 1);
  assert.equal(runtime.opened[0].model.calls.length, 0);
});

test("HTTP 批准和拒绝都续跑原任务，只有批准执行工具", async t => {
  const runtime = await fixture(t, { approval: true, turns: {
    approved: [toolTurn(), assistantReply({ text: "批准后继续" })],
    rejected: [toolTurn(), assistantReply({ text: "拒绝后继续" })],
  } });
  const gateway = await runtime.gateway();
  for (const action of ["approved", "rejected"]) {
    const session = `/api/sessions/${action}`;
    const started = await dispatch(gateway, `${session}/messages`, { method: "POST", body: { text: "开始记录" } });
    assert.equal(started.statusCode, 200, started.body);
    const { run } = started.json();
    assert.equal(run.status, "suspended");
    const pending = await dispatch(gateway, session);
    assert.deepEqual(pending.json().pendingCheckpoints, [run.checkpoint]);
    assert.deepEqual(runtime.executions.map(item => item.sessionId), action === "approved" ? [] : ["approved"]);

    const payload = action === "approved" ? { action } : { action, reason: "请先补充依据" };
    const checkpoint = `${session}/checkpoints/${run.checkpoint.id}`;
    const decision = await dispatch(gateway, checkpoint, { method: "POST", body: payload });
    assert.equal(decision.statusCode, 200, decision.body);
    const resolved = decision.json();
    assert.equal(resolved.status, "resolved");
    assert.equal(resolved.decision, action);
    assert.equal(resolved.run.runId, run.runId);
    assert.equal(resolved.run.status, "completed");
    const details = (await dispatch(gateway, session)).json();
    assert.deepEqual(details.pendingCheckpoints, []);
    const result = details.messages.find(message => message.role === "toolResult");
    assert.equal(result.isError, action === "rejected");
    if (action === "rejected") assert.match(result.content[0].text, /请先补充依据/);
    const duplicate = await dispatch(gateway, checkpoint, { method: "POST", body: payload });
    assert.equal(duplicate.statusCode, 409, duplicate.body);
    assert.equal(runtime.opened.find(item => item.sessionId === action).model.calls.length, 2);
  }
  assert.deepEqual(runtime.executions, [{ sessionId: "approved", args: { text: "测试笔记" } }]);
});

test("HTTP 提前断开会取消消息运行和审批续跑，各自保留取消记录", async t => {
  const generating = Promise.withResolvers();
  const resuming = Promise.withResolvers();
  const release = Promise.withResolvers();
  const waitForAbort = started => async (_messages, { signal }) => {
    started.resolve(signal);
    await release.promise;
    signal.throwIfAborted();
    return assistantReply();
  };
  const runtime = await fixture(t, { approval: true, turns: {
    message: [waitForAbort(generating)],
    approval: [toolTurn(), waitForAbort(resuming)],
  } });
  const gateway = await runtime.gateway();
  const approval = await dispatch(gateway, "/api/sessions/approval/messages", {
    method: "POST", body: { text: "等待批准" },
  });
  const checkpoint = approval.json().run.checkpoint;
  const requests = [
    ["/api/sessions/message/messages", { text: "开始生成" }, generating],
    [`/api/sessions/approval/checkpoints/${checkpoint.id}`, { action: "approved" }, resuming],
  ].map(([path, body, started]) => ({ ...request(gateway, path, { method: "POST", body }), started }));
  try {
    const signals = await Promise.race([
      Promise.all(requests.map(({ started }) => started.promise)),
      ...requests.map(({ done, res }) => done.then(() => assert.fail(res.body))),
    ]);
    for (let index = 0; index < requests.length; index++) {
      const { res } = requests[index];
      const closed = once(res, "close");
      res.destroy();
      await closed;
      assert.equal(signals[index].aborted, true);
      if (index === 0) assert.equal(signals[1].aborted, false);
    }
  } finally {
    release.resolve();
    await Promise.all(requests.map(({ done }) => done));
  }
  for (const { sessionLogPath } of runtime.opened) {
    const { runs } = await readSessionLog(sessionLogPath);
    assert.equal(runs.at(-1).status, "cancelled");
  }
  assert.equal((await dispatch(gateway, "/api/health")).statusCode, 200);
});

test("通道消息默认无审批和管理命令权限，显式授权按通道、会话和发送者校验", async t => {
  const turns = { inbox: [toolTurn()] };
  const runtime = await fixture(t, { approval: true, turns });
  const memory = createMemoryChannel("memory");
  const secret = randomBytes(32).toString("hex");
  const path = "/webhook/approval";
  const webhook = createWebhookChannel({ name: "signed", path, secret });
  const gateway = await runtime.gateway({ channels: [memory, webhook] });
  await gateway.start({ listen: false });
  const inbound = { conversationId: "inbox", senderId: "reviewer", timestamp: Date.now() };
  await memory.receive({ ...inbound, id: "start", text: "开始记录" });
  const { checkpoint } = memory.replies[0];
  assert.ok(checkpoint);
  for (const text of [` /approve ${checkpoint.id}`, `/reject ${checkpoint.id}`, "/compact"]) {
    await assert.rejects(memory.receive({ ...inbound, text, id: text }), { statusCode: 403 });
  }
  const raw = JSON.stringify({ ...inbound, text: `/approve ${checkpoint.id}`, id: "signed-approval" });
  const timestamp = String(Date.now());
  const signature = createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest("hex");
  const signed = await dispatch(gateway, path, {
    method: "POST", raw, headers: { "x-smelter-timestamp": timestamp, "x-smelter-signature": signature },
  });
  assert.equal(signed.statusCode, 403, signed.body);
  assert.match(signed.json().error, /没有审批权限/);
  assert.deepEqual((await gateway.pool.getSession("inbox")).pendingCheckpoints, [checkpoint]);
  assert.deepEqual(runtime.executions, []);
  await gateway.close();
  turns.inbox = [assistantReply({ text: "批准后继续" })];

  const other = createMemoryChannel("other");
  const authorized = await runtime.gateway({
    channels: [memory, other],
    channelApprovers: message =>
      message.channel === "memory" && message.conversationId === "inbox" && message.senderId === "reviewer",
  });
  await authorized.start({ listen: false });
  const decision = { ...inbound, id: "approval", text: `/approve ${checkpoint.id}` };
  await assert.rejects(other.receive({ ...decision, channel: "memory" }), { statusCode: 403 });
  await assert.rejects(memory.receive({ ...decision, conversationId: "other" }), { statusCode: 403 });
  await assert.rejects(memory.receive({ ...decision, senderId: "other" }), { statusCode: 403 });
  await assert.rejects(memory.receive({ ...decision, text: "/compact" }), { statusCode: 403 });
  await memory.receive(decision);
  assert.deepEqual((await authorized.pool.getSession("inbox")).pendingCheckpoints, []);
  assert.deepEqual(runtime.executions, [{ sessionId: "inbox", args: { text: "测试笔记" } }]);
  assert.equal(runtime.opened.length, 2);
});

test("MemoryChannel 和签名 Webhook 进入同一会话，篡改及重放不会创建模型请求", async t => {
  const runtime = await fixture(t, { turns: { inbox: [
    assistantReply({ text: "收到内存消息" }), assistantReply({ text: "收到 Webhook 消息" }),
  ] } });
  const memory = createMemoryChannel("memory");
  const secret = randomBytes(32).toString("hex");
  const path = "/hooks/custom/inbox";
  const outboundUrl = "https://gateway.example.test/replies";
  const outbound = createMockFetch([{ url: outboundUrl, method: "POST", handle({ body }) {
    const reply = JSON.parse(body);
    assert.equal(reply.conversationId, "inbox");
    assert.equal(reply.replyToId, "signed-1");
    assert.equal(reply.text, "收到 Webhook 消息");
    return new Response(null, { status: 204 });
  } }]);
  const webhook = createWebhookChannel({ name: "inbox", path, secret, outboundUrl, fetch: outbound.fetch });
  const gateway = await runtime.gateway({ channels: [memory, webhook] });
  await gateway.start({ listen: false });
  const channelMessage = { conversationId: "inbox", senderId: "visitor", timestamp: Date.now() };
  await memory.receive({ ...channelMessage, id: "memory-1", text: "来自内存" });
  assert.equal(memory.replies.length, 1);
  assert.equal(memory.replies[0].conversationId, "inbox");
  assert.equal(memory.replies[0].replyToId, "memory-1");
  assert.equal(memory.replies[0].text, "收到内存消息");

  const raw = JSON.stringify({ ...channelMessage, id: "signed-1", text: "来自 Webhook" });
  const timestamp = Date.now();
  const signature = createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest("hex");
  const headers = { "x-smelter-timestamp": String(timestamp), "x-smelter-signature": signature };
  const undeclared = await dispatch(gateway, "/webhook/inbox", { method: "POST", headers, raw });
  assert.equal(undeclared.statusCode, 404, undeclared.body);
  const tampered = await dispatch(gateway, path, { method: "POST", headers, raw: raw.replace("来自", "篡改") });
  assert.equal(tampered.statusCode, 401, tampered.body);
  const accepted = await dispatch(gateway, path, { method: "POST", headers, raw });
  assert.equal(accepted.statusCode, 204, accepted.body);
  const replay = await dispatch(gateway, path, { method: "POST", headers, raw });
  assert.equal(replay.statusCode, 409, replay.body);
  outbound.assertExhausted();

  const details = (await dispatch(gateway, "/api/sessions/inbox")).json();
  assert.deepEqual(details.messages.filter(message => message.role === "user").map(message => message.content),
    ["来自内存", "来自 Webhook"]);
  assert.equal(runtime.opened.length, 1);
  assert.equal(runtime.opened[0].model.calls.length, 2);
});

test("Webhook 回复投递失败后，发送方重试只重发已提交回执而不重跑任务", async t => {
  const runtime = await fixture(t, { turns: { inbox: [assistantReply({ text: "已完成一次" })] } });
  const secret = randomBytes(32).toString("hex");
  const path = "/hooks/retry/inbox";
  const outboundUrl = "https://gateway.example.test/retry-replies";
  let outboundAttempts = 0;
  const outbound = createMockFetch([
    { url: outboundUrl, method: "POST", handle() { outboundAttempts++; return new Response("unavailable", { status: 503 }); } },
    { url: outboundUrl, method: "POST", handle({ body }) {
      outboundAttempts++;
      const reply = JSON.parse(body);
      assert.equal(reply.replyToId, "msg-once");
      assert.equal(reply.text, "已完成一次");
      return new Response(null, { status: 204 });
    } },
  ]);
  const webhook = createWebhookChannel({ name: "inbox", path, secret, outboundUrl, fetch: outbound.fetch });
  const gateway = await runtime.gateway({ channels: [webhook] });
  await gateway.start({ listen: false });

  const raw = JSON.stringify({ id: "msg-once", conversationId: "inbox", senderId: "visitor", text: "只执行一次", timestamp: Date.now() });
  const sign = (ts = Date.now()) => ({
    "x-smelter-timestamp": String(ts),
    "x-smelter-signature": createHmac("sha256", secret).update(`${ts}.`).update(raw).digest("hex"),
  });

  const firstHeaders = sign();
  const failedReply = await dispatch(gateway, path, { method: "POST", headers: firstHeaders, raw });
  assert.equal(failedReply.statusCode, 500, failedReply.body);
  assert.equal(runtime.opened[0].model.calls.length, 1);
  assert.equal(outboundAttempts, 1);

  // 发送方用相同签名重试：不重跑模型，只重发回执并成功返回 204。
  const retried = await dispatch(gateway, path, { method: "POST", headers: firstHeaders, raw });
  assert.equal(retried.statusCode, 204, retried.body);
  assert.equal(runtime.opened[0].model.calls.length, 1);
  assert.equal(outboundAttempts, 2);

  // 发送方即使用新时间戳重签同一 message.id 再次投递，也不重跑模型、不重复发送回执。
  const resigned = await dispatch(gateway, path, { method: "POST", headers: sign(Date.now() + 1), raw });
  assert.equal(resigned.statusCode, 204, resigned.body);
  assert.equal(runtime.opened[0].model.calls.length, 1);
  assert.equal(outboundAttempts, 2);
  outbound.assertExhausted();
});

test("Gateway 重启后，首次回执失败的 Webhook 消息重投时只补发回执而不重跑任务", async t => {
  const runtime = await fixture(t, { turns: { inbox: [
    assistantReply({ text: "跨重启只执行一次" }),
    assistantReply({ text: "不应触发第二次模型调用" }),
  ] } });
  const secret = randomBytes(32).toString("hex");
  const path = "/hooks/restart/inbox";
  const outboundUrl = "https://gateway.example.test/restart-replies";
  let sentCount = 0;
  const firstOutbound = createMockFetch([
    { url: outboundUrl, method: "POST", handle() { return new Response("unavailable", { status: 503 }); } },
  ]);
  const firstGateway = await runtime.gateway({
    channels: [createWebhookChannel({ name: "inbox", path, secret, outboundUrl, fetch: firstOutbound.fetch })],
  });
  await firstGateway.start({ listen: false });
  const raw = JSON.stringify({ id: "msg-restart-1", conversationId: "inbox", senderId: "visitor", text: "你好", timestamp: Date.now() });
  const sign = (ts = Date.now()) => ({
    "x-smelter-timestamp": String(ts),
    "x-smelter-signature": createHmac("sha256", secret).update(`${ts}.`).update(raw).digest("hex"),
  });
  const first = await dispatch(firstGateway, path, { method: "POST", headers: sign(), raw });
  assert.equal(first.statusCode, 500, first.body);
  firstOutbound.assertExhausted();
  await firstGateway.close();

  // 使用同一会话目录重启第二个 Gateway 实例并重投原消息：模型不得再次调用，只补发回执。
  const secondOutbound = createMockFetch([
    { url: outboundUrl, method: "POST", handle({ body }) {
      sentCount++;
      const reply = JSON.parse(body);
      assert.equal(reply.replyToId, "msg-restart-1");
      assert.equal(reply.text, "跨重启只执行一次");
      return new Response(null, { status: 204 });
    } },
  ]);
  const secondGateway = await runtime.gateway({
    channels: [createWebhookChannel({ name: "inbox", path, secret, outboundUrl, fetch: secondOutbound.fetch })],
  });
  await secondGateway.start({ listen: false });
  const retried = await dispatch(secondGateway, path, { method: "POST", headers: sign(Date.now() + 1), raw });
  assert.equal(retried.statusCode, 204, retried.body);
  assert.equal(sentCount, 1);
  secondOutbound.assertExhausted();
  await secondGateway.close();

  // 第三次重启后再投递同一消息：已送达记录持久化生效，既不调模型也不重发回执。
  const thirdGateway = await runtime.gateway({
    channels: [createWebhookChannel({ name: "inbox", path, secret, outboundUrl, fetch: () => assert.fail("已送达不应重复发送") })],
  });
  await thirdGateway.start({ listen: false });
  const duplicate = await dispatch(thirdGateway, path, { method: "POST", headers: sign(Date.now() + 2), raw });
  assert.equal(duplicate.statusCode, 204, duplicate.body);
  const totalModelCalls = runtime.opened.reduce((sum, item) => sum + item.model.calls.length, 0);
  assert.equal(totalModelCalls, 1);
  const savedLog = await readSessionLog(runtime.opened[0].sessionLogPath);
  assert.equal(savedLog.runs.filter((run) => run.status === "completed").length, 1);
});

test("工具已执行且 run-end 已提交时，重启重投仅恢复原回答", async t => {
  const runtime = await fixture(t, { turns: { inbox: [toolTurn(), assistantReply({ text: "记录已完成" })] } });
  const memory = createMemoryChannel("local");
  const message = { conversationId: "inbox", senderId: "user", id: "one", text: "记录", timestamp: Date.now() };
  const first = await runtime.gateway({ channels: [memory], onEvent(_id, event) {
    if (event.type === "end") throw new Error("结束观察器故障");
  } });
  await first.start({ listen: false });
  await assert.rejects(memory.receive(message), /结束观察器故障/);
  await first.close();
  const { sessionLogPath } = runtime.opened[0];
  const before = await readSessionLog(sessionLogPath);
  assert.equal(before.runs[0].status, "completed");
  assert.equal(before.records.some(r => r.type === "plugin-event" && r.eventType === "channel-committed"), false);
  const second = await runtime.gateway({ channels: [memory] });
  await second.start({ listen: false });
  await memory.receive(message);
  await memory.receive(message);
  assert.deepEqual(memory.replies.map(reply => reply.text), ["记录已完成"]);
  assert.equal(runtime.executions.length, 1);
  assert.equal(runtime.opened.reduce((sum, item) => sum + item.model.calls.length, 0), 2);
  assert.equal((await second.pool.getSession("inbox")).messages.filter(item => item.role === "user").length, 1);
  await second.close();

  // 模拟锁外查询刚好错过了前一个实例写入的送达标记。
  const late = await runtime.gateway({ channels: [memory] });
  t.mock.method(late.pool, "findChannelDelivery", async () => undefined, { times: 1 });
  await late.start({ listen: false });
  await memory.receive(message);
  assert.equal(memory.replies.length, 1);
  await late.close();

  // 同一份日志停在工具已执行、run-end 尚未写入的位置。
  const end = before.records.findIndex(record => record.type === "run-end");
  await writeFile(sessionLogPath, before.records.slice(0, end).map(record => JSON.stringify(record) + "\n").join(""));
  const interrupted = await runtime.gateway({ channels: [memory] });
  await interrupted.start({ listen: false });
  await assert.rejects(memory.receive(message), /尚无已提交的任务终态/);
  assert.equal(runtime.executions.length, 1);
});

test("审批结束观察器故障后重投无需再次决定，可恢复原续跑结果", async t => {
  const turns = { inbox: [toolTurn(), assistantReply({ text: "已处理" })] };
  const runtime = await fixture(t, { approval: true, turns });
  const memory = createMemoryChannel("local");
  const common = { channels: [memory], channelApprovers: () => true };
  const first = await runtime.gateway({ ...common, onEvent(_id, event) {
    if (event.type === "end" && event.result.status === "completed") throw new Error("结束观察器故障");
  } });
  const inbound = { conversationId: "inbox", senderId: "reviewer", timestamp: Date.now() };
  await first.start({ listen: false });
  await memory.receive({ ...inbound, id: "ask", text: "记录" });
  const decision = { ...inbound, id: "decision", text: "/approve" };
  await assert.rejects(memory.receive(decision), /结束观察器故障/);
  await first.close();
  const second = await runtime.gateway(common);
  await second.start({ listen: false });
  await memory.receive(decision);
  assert.equal(memory.replies.at(-1).replyToId, "decision");
  assert.match(memory.replies.at(-1).text, /已处理\n已批准审批 .*completed/);
  assert.equal(runtime.executions.length, 1);
  assert.equal(runtime.opened.reduce((sum, item) => sum + item.model.calls.length, 0), 2);
});

test("补充已落盘时重投不新增补充或模型轮次", async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const runtime = await fixture(t, { turns: { inbox: [async () => {
    entered.resolve();
    await release.promise;
    return assistantReply({ text: "收到" });
  }, assistantReply({ text: "已合并" })] } });
  const memory = createMemoryChannel("local");
  const first = await runtime.gateway({ channels: [memory], onEvent(_id, event) {
    if (event.type === "supplement") throw new Error("补充观察器故障");
  } });
  const inbound = { conversationId: "inbox", senderId: "user", timestamp: Date.now() };
  const extra = { ...inbound, id: "extra", text: "补充要求" };
  await first.start({ listen: false });
  const running = memory.receive({ ...inbound, id: "main", text: "开始" });
  try {
    await entered.promise;
    await assert.rejects(memory.receive(extra), /补充观察器故障/);
  } finally {
    release.resolve();
    await running;
  }
  await first.close();
  const second = await runtime.gateway({ channels: [memory] });
  await second.start({ listen: false });
  await memory.receive(extra);
  const log = await readSessionLog(runtime.opened[0].sessionLogPath);
  assert.equal(log.records.filter(r => r.type === "supplement").length, 1);
  assert.equal(log.runs.length, 1);
  assert.equal(memory.replies.some(reply => reply.replyToId === "extra"), false);
});

test("失败或取消且未写回执的任务重投返回 409，不静默吞错或重复执行", async t => {
  for (const mode of ["failed", "cancelled"]) await t.test(mode, async st => {
    const entered = Promise.withResolvers();
    let modelCalls = 0;
    const runtime = await fixture(st, {
      turns: {
        inbox: [async (_messages, { signal }) => {
          modelCalls++;
          if (mode === "failed") throw new Error("upstream HTTP 500");
          entered.resolve();
          await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }],
      },
    });
    const memory = createMemoryChannel("local");
    const message = { conversationId: "inbox", senderId: "user", id: `msg-${mode}`, text: "处理", timestamp: Date.now() };
    const first = await runtime.gateway({ channels: [memory] });
    await first.start({ listen: false });
    if (mode === "failed") {
      await assert.rejects(memory.receive(message), /upstream HTTP 500/);
      await first.close();
    } else {
      const pending = assert.rejects(memory.receive(message), /Gateway 已关闭/);
      await entered.promise;
      await first.close();
      await pending;
    }
    const second = await runtime.gateway({ channels: [memory] });
    await second.start({ listen: false });
    await assert.rejects(
      memory.receive(message),
      error => error?.statusCode === 409 && error.code === "busy" && new RegExp(`任务以 ${mode} 结束`).test(error.message),
    );
    assert.equal(memory.replies.length, 0);
    assert.equal(modelCalls, 1);
    assert.equal(await second.pool.findChannelDelivery("inbox", "local", message.id), undefined);
    await second.close();
  });
});

test("Gateway 连续刷新未变化的会话列表时复用缓存，不重复读取历史日志字节", async t => {
  const runtime = await fixture(t, { turns: { cached: [assistantReply({ text: "完成" })] } });
  const gateway = await runtime.gateway();
  await gateway.start({ listen: false });
  const sent = await dispatch(gateway, "/api/sessions/cached/messages", { method: "POST", body: { text: "写一条历史" } });
  assert.equal(sent.statusCode, 200, sent.body);
  const logPath = runtime.opened[0].sessionLogPath;

  const originalOpen = fs.open;
  let openCount = 0;
  const mocked = t.mock.method(fs, "open", async (target, ...args) => {
    if (String(target) === logPath) openCount++;
    return originalOpen(target, ...args);
  });
  syncBuiltinESMExports();
  try {
    const first = await gateway.pool.listDiagnostics();
    assert.equal(first.sessions.length, 1);
    assert.equal(openCount, 1);
    const second = await gateway.pool.listDiagnostics();
    assert.equal(second.sessions.length, 1);
    assert.equal(openCount, 1);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test("定时任务的前置过滤未命中时不调用主模型，命中时向目标会话追加 scheduled run", async t => {
  const runtime = await fixture(t, { turns: { heartbeat: [assistantReply({ text: "巡检完成" })] } });
  let hit = false;
  const gateway = await runtime.gateway({ jobs: [{
    id: "heartbeat-job", name: "周期巡检", sessionId: "heartbeat", intervalMs: 60_000,
    prompt: "执行巡检", preFilter: () => hit,
  }] });
  await gateway.start({ listen: false });
  const tick = () => dispatch(gateway, "/api/jobs/heartbeat-job/tick", { method: "POST" });
  const missed = await tick();
  assert.equal(missed.statusCode, 200, missed.body);
  const { jobs: [skipped] } = (await dispatch(gateway, "/api/jobs")).json();
  assert.equal(skipped.id, "heartbeat-job");
  assert.equal(skipped.runs, 0);
  assert.equal(skipped.state, "skipped");
  assert.equal(skipped.reason, "pre-filter");
  assert.equal(runtime.opened.reduce((total, { model }) => total + model.calls.length, 0), 0);

  hit = true;
  const executed = await tick();
  assert.equal(executed.statusCode, 200, executed.body);
  const { jobs: [completed] } = (await dispatch(gateway, "/api/jobs")).json();
  assert.equal(completed.runs, 1);
  assert.equal(completed.state, "completed");
  assert.equal(runtime.opened.length, 1);
  const [{ sessionLogPath, model }] = runtime.opened;
  assert.equal(model.calls.length, 1);
  const sessionLog = await readSessionLog(sessionLogPath);
  assert.deepEqual(userMessages(sessionLog.records), ["执行巡检"]);
  assert.equal(sessionLog.records.find(record => record.type === "run-start").kind, "scheduled");
});

test("定时运行启动即计数，抛错后 maxRuns 拦截重试", async t => {
  let gateway;
  const runtime = await fixture(t, { turns: { counted: [async () => {
    const { jobs: [running] } = (await dispatch(gateway, "/api/jobs")).json();
    assert.equal(running.state, "running");
    assert.equal(running.runs, 1);
    return assistantReply();
  }] } });
  gateway = await runtime.gateway({
    jobs: [{ id: "counted", name: "计数", sessionId: "counted", intervalMs: 60_000, prompt: "巡检", maxRuns: 1 }],
    onEvent(_sessionId, event) {
      if (event.type === "end") throw new Error("定时运行收束失败");
    },
  });
  const tick = async () => (await dispatch(gateway, "/api/jobs/counted/tick", { method: "POST" })).json();
  const failed = await tick();
  assert.equal(failed.state, "failed");
  assert.equal(failed.reason, "定时运行收束失败");
  assert.equal(failed.runs, 1);
  const skipped = await tick();
  assert.equal(skipped.state, "skipped");
  assert.equal(skipped.reason, "max-runs");
  assert.equal(skipped.runs, 1);
  assert.equal(runtime.opened[0].model.calls.length, 1);
});

test("调度请求因会话正在运行或等待审批而拒绝时不计运行次数", async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const runtime = await fixture(t, { approval: true, turns: { exclusive: [async () => {
    entered.resolve();
    await release.promise;
    return toolTurn();
  }] } });
  const gateway = await runtime.gateway({
    jobs: [{ id: "exclusive", name: "占用", sessionId: "exclusive", intervalMs: 60_000, prompt: "巡检", maxRuns: 1 }],
  });
  const run = dispatch(gateway, "/api/sessions/exclusive/messages", { method: "POST", body: { text: "开始记录" } });
  const tick = async () => (await dispatch(gateway, "/api/jobs/exclusive/tick", { method: "POST" })).json();
  try {
    await Promise.race([entered.promise, run.then(response => assert.fail(response.body))]);
    const busy = await tick();
    assert.equal(busy.runs, 0);
    assert.match(busy.reason, /正在处理任务/);
  } finally {
    release.resolve();
    await run;
  }
  assert.equal((await run).json().run.status, "suspended");
  const pending = await tick();
  assert.equal(pending.runs, 0);
  assert.match(pending.reason, /正在等待审批/);
  assert.equal(runtime.opened[0].model.calls.length, 1);
});

test("Gateway 启动后自动触发匹配当前 UTC 分钟的 Cron 任务", { timeout: 2000 }, async t => {
  const completed = Promise.withResolvers();
  const runtime = await fixture(t, { turns: { cron: [assistantReply({ text: "例行任务完成" })] } });
  const gateway = await runtime.gateway({
    jobs: [{ id: "cron-job", name: "例行任务", sessionId: "cron", cron: "* * * * *", prompt: "检查状态" }],
    onEvent(sessionId, event) {
      if (sessionId === "cron" && event.type === "end") completed.resolve(event.result);
    },
  });
  await gateway.start({ listen: false });
  assert.equal((await completed.promise).status, "completed");
  assert.equal(runtime.opened[0].model.calls.length, 1);
});

test("非回环地址须显式启用并使用非空 Bearer Token 保护管理接口和 SSE", async t => {
  const runtime = await fixture(t);
  const authToken = randomBytes(32).toString("hex");
  for (const value of [undefined, "", " \t "]) {
    await assert.rejects(runtime.gateway({ host: "0.0.0.0", authToken: value, allowNonLoopback: true }), /authToken/);
  }
  const gateway = await runtime.gateway({ host: "0.0.0.0", authToken, allowNonLoopback: true });
  await gateway.start({ listen: false });
  for (const path of ["/api/sessions", "/api/events"]) {
    for (const headers of [{}, { authorization: "Bearer invalid" }]) {
      const response = await dispatch(gateway, path, { headers });
      assert.equal(response.statusCode, 401, response.body);
    }
  }
  const headers = { authorization: `Bearer ${authToken}` };
  const response = await dispatch(gateway, "/api/sessions", { headers });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().sessions, []);
  const events = request(gateway, "/api/events", { headers });
  await events.done;
  assert.match(events.res.getHeader("content-type"), /^text\/event-stream\b/);
  assert.match(events.res.body, /"type":"ready"/);
  await assert.rejects(runtime.gateway({ host: "0.0.0.0", authToken }), /allowNonLoopback/);
});

test("关闭 Gateway 取消模型任务，结束 SSE，并等任务和 App 清理完成", async t => {
  const generating = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const releaseRun = Promise.withResolvers();
  const disposing = Promise.withResolvers();
  const releaseDispose = Promise.withResolvers();
  const runtime = await fixture(t, {
    turns: { shutdown: [async (_messages, { signal }) => {
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      generating.resolve();
      await releaseRun.promise;
      signal.throwIfAborted();
    }] },
    async dispose() { disposing.resolve(); await releaseDispose.promise; },
  });
  const gateway = await runtime.gateway();
  const abandoned = request(gateway, "/api/events");
  await abandoned.done;
  const disconnected = once(abandoned.res, "close");
  abandoned.res.destroy();
  await disconnected;
  assert.equal(abandoned.res.listenerCount("close"), 0);
  const stream = request(gateway, "/api/events");
  const run = request(gateway, "/api/sessions/shutdown/messages", { method: "POST", body: { text: "等待关闭" } });
  try {
    await Promise.race([generating.promise, run.done.then(() => assert.fail(run.res.body))]);
    assert.match(stream.res.getHeader("content-type"), /^text\/event-stream\b/);
    assert.match(stream.res.body, /"type":"ready"/);
    assert.equal(stream.res.writableEnded, false);
    let closed = false;
    const closing = gateway.close().then(() => { closed = true; });
    await Promise.race([aborted.promise, closing.then(() => assert.fail("任务尚未退出，网关已关闭"))]);
    assert.equal(closed, false);
    releaseRun.resolve();
    await Promise.race([disposing.promise, closing.then(() => assert.fail("App 尚未清理，网关已关闭"))]);
    assert.equal(closed, false);
    releaseDispose.resolve();
    await Promise.all([closing, run.done, stream.done]);
    assert.equal(stream.res.writableEnded || stream.res.destroyed, true);
    assert.deepEqual(runtime.closed, ["shutdown"]);
    const [{ sessionLogPath }] = runtime.opened;
    const sessionLog = await readSessionLog(sessionLogPath);
    assert.equal(sessionLog.runs[0].status, "cancelled");
    await assert.rejects(access(`${sessionLogPath}.lock`), { code: "ENOENT" });
  } finally {
    releaseRun.resolve();
    releaseDispose.resolve();
  }
});

test("真实回环 HTTP 可使用系统分配的端口", async t => {
  const gateway = await (await fixture(t)).gateway({ port: 0 });
  let address;
  try {
    address = await gateway.start();
  } catch (error) {
    if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
    t.skip(`当前环境禁止监听回环端口（${error.code}）`);
    return;
  }
  assert.equal(address.address, "127.0.0.1");
  assert.ok(address.port > 0);
  const response = await fetch(`http://127.0.0.1:${address.port}/api/sessions`, { signal: AbortSignal.timeout(4_000) });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).sessions, []);
});
