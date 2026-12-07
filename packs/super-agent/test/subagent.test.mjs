import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import {
  BudgetLedgerToken, ExecutionEnvironmentToken, HooksToken, LoopToken, SessionToken, ToolsToken,
  contextPlugin, hooksPlugin, loopPlugin, memoryStorePlugin, readSessionLog,
  serialExecutorPlugin, sessionPlugin, toolsPlugin,
} from "@smelter/core";
import { boot } from "@smelter/kernel";
import { budgetLedgerPlugin, modelRegistryPlugin } from "@smelter/models";
import { assistantReply, createFakeModel, createMockFetch, tempProject } from "@smelter/test-kit";
import { bashPlugin, createHostEnvironment, hostEnvironmentPlugin } from "@smelter/tools";
import { SubagentToken, subagentPlugin } from "../dist/subagent.js";
import { concurrentExecutorPlugin, verificationPlugin, verificationVersion } from "../dist/index.js";

const observer = { text() {}, notice() {} };
const limits = { contextWindow: 8192, maxOutputTokens: 256 };
const rates = { input: 0, output: 0, cacheRead: 0, explicitZero: true };
const toolCall = (id, name, args) => ({ type: "toolCall", id, name, arguments: args });
const spawn = (role, prompt, extra) => toolCall(role, "spawn_subagent", { role, prompt, ...extra });
const toolTurn = (...content) => assistantReply({ content, stopReason: "toolUse" });
const toolNames = messages => messages[0].toolsAdded.map(tool => tool.name);
const events = session => session.records().filter(record => record.type === "plugin-event" && record.owner === "subagent");

async function harness(t, project, model, { options, install, maxRequests = 20, maxMainRequests } = {}) {
  const app = await boot([
    memoryStorePlugin(), sessionPlugin({ cwd: project.cwd }), hostEnvironmentPlugin({ root: project.cwd }),
    budgetLedgerPlugin({
      maxRequests, maxOutputTokens: limits.maxOutputTokens, maxUsd: 0,
      rateSource: "离线测试", verifiedAt: "2025-01-01", ratesByModel: { "offline:lead": rates, "offline:child": rates },
    }, { useSession: true }),
    model, hooksPlugin(), toolsPlugin(), subagentPlugin(options), ...(install ? [install] : []),
    contextPlugin(), serialExecutorPlugin(),
    loopPlugin({ systemPrompt: "父任务私有前缀", sources: [], plugins: [] }, { bindBudgetLedger: true, maxRequests: maxMainRequests }),
  ]);
  t.after(() => app.close());
  return {
    close: app.close, session: app.get(SessionToken), ledger: app.get(BudgetLedgerToken), environment: app.get(ExecutionEnvironmentToken),
    loop: app.get(LoopToken), subagent: app.get(SubagentToken), tool: app.get(ToolsToken).get("spawn_subagent"),
  };
}

async function parentScope(runtime, signal = new AbortController().signal) {
  const { session, ledger, environment } = runtime;
  const { runId, rootTaskId } = await session.startRun({ runId: "parent-run", rootTaskId: "shared-root", kind: "task" });
  return { sessionId: session.header.sessionId, runId, rootTaskId, signal, environment, ledger };
}

function checkChild(messages, options, prompt, expectedTools) {
  assert.equal(options.role, "subagent");
  assert.equal(toolNames(messages).join(","), expectedTools);
  assert.deepEqual(messages.slice(1, -1).map(({ role, content }) => [role, content]), [["user", prompt]]);
  assert.match(messages.at(-1).content, /还剩 8 次（含本次）/);
  assert.doesNotMatch(messages[0].content, /父任务私有前缀/);
}

test("子任务角色限制工具并使用独立上下文、模型路由和会话日志", async t => {
  const project = await tempProject(t);
  const worker = createHostEnvironment({ root: project.scratchDir });
  const cleanup = [];
  const terminate = worker.terminateAll;
  worker.terminateAll = async function () {
    assert.equal(this, worker);
    await terminate.call(this);
    cleanup.push("terminateAll");
  };
  worker.dispose = function () {
    assert.equal(this, worker);
    cleanup.push("dispose");
  };
  const sessionPath = role => join(project.sessionsDir, `${role}.jsonl`);
  const tool = (name, readOnly, execute) => ({
    schema: { name, description: "离线验证工具", parameters: { type: "object", additionalProperties: false } },
    effects: { readOnly }, execute,
  });
  const fake = createFakeModel([
    (_, options) => {
      assert.equal(options.role, "lead");
      return toolTurn(
        toolCall("invalid", "spawn_subagent", { role: "worker", prompt: "无效参数", cwd: project.home }),
        spawn("explorer", "探索任务"), spawn("worker", "实现任务"), spawn("verifier", "独立验证任务"),
      );
    },
    (messages, options) => {
      checkChild(messages, options, "探索任务", "read");
      assert.equal(events(runtime.session).at(-1).payload.childRunId, options.scope.runId);
      return toolTurn(toolCall("forbidden-write", "write", { path: "forbidden.txt", content: "禁止" }));
    },
    messages => {
      assert.equal(messages.findLast(message => message.role === "toolResult").isError, true);
      return assistantReply({ text: "探索结果" });
    },
    (messages, options) => {
      checkChild(messages, options, "实现任务", "write,worker_evidence");
      assert.equal(options.scope.environment.root, project.scratchDir);
      return toolTurn(
        toolCall("worker-write", "write", { path: "result.txt", content: "结果" }),
        toolCall("denied-write", "write", { path: "denied.txt", content: "待审批" }),
        toolCall("worker-report", "worker_evidence", {}),
      );
    },
    messages => {
      const results = messages.filter(message => message.role === "toolResult");
      assert.deepEqual(results.map(message => message.isError), [false, true, false]);
      assert.match(results[1].content[0].text, /父任务中处理审批/);
      return assistantReply({ text: "实现结果" });
    },
    (messages, options) => {
      checkChild(messages, options, "独立验证任务", "read,verify_evidence");
      return toolTurn(toolCall("verify", "verify_evidence", {}));
    },
    messages => {
      assert.equal(messages.findLast(message => message.role === "toolResult").isError, false);
      return assistantReply({ text: "验证结果" });
    },
    messages => {
      const reports = messages.filter(message => message.role === "toolResult");
      assert.equal(reports[0].isError, true);
      assert.match(reports[0].content[0].text, /additionalProperties cwd/);
      assert.deepEqual(reports.slice(1).map(message => message.details.summary), ["探索结果", "实现结果", "验证结果"]);
      return assistantReply({ text: "父任务完成" });
    },
  ]);
  fake.service.group = { subagent: { provider: "fake", id: "child", role: "subagent" } };
  const runtime = await harness(t, project, fake.plugin, {
    options: {
      sessionPath: ({ role }) => sessionPath(role),
      workerTools: ["write", tool("worker_evidence", false, async () => ({ content: [] }))],
      workerEnvironment: () => worker,
      verificationTools: [tool("verify_evidence", true, async (_, { environment, signal }) => {
        await assert.rejects(environment.writeBytes("forbidden.txt", Buffer.from("禁止"), signal), /只读/);
        await assert.rejects(environment.spawn({ command: "不存在的命令" }, signal), /只读/);
        return { content: [] };
      })],
    },
    install: {
      name: "parent-policy", requires: [HooksToken, SessionToken],
      setup(ctx) {
        const parent = ctx.get(SessionToken);
        const hooks = ctx.get(HooksToken);
        ctx.defer(hooks.beforeTool(ctx.name, async ({ name, args, scope, callId, cwd }) => {
          if (name !== "write") return { allow: true };
          assert.equal(scope.sessionId, parent.header.sessionId);
          assert.equal(scope.environment.root, project.scratchDir);
          assert.equal(cwd, project.scratchDir);
          await parent.appendPluginEvent({
            owner: ctx.name, schemaVersion: "1", eventType: "write-intent", runId: scope.runId, payload: { callId },
          });
          return args.path === "denied.txt" ? { allow: "suspend", reason: "写入需审批", policyHash: "test-policy" }
            : { allow: true };
        }));
        ctx.defer(hooks.afterTool(ctx.name, async ({ name, scope, callId, result }) => {
          if (name !== "write") return;
          assert.equal(result.toolCallId, callId);
          await parent.appendPluginEvent({
            owner: ctx.name, schemaVersion: "1", eventType: "write-result", runId: scope.runId, payload: { callId },
          });
        }));
      },
    },
  });
  assert.deepEqual(runtime.tool.effects, { readOnly: false, concurrencySafe: false });
  const parent = await runtime.loop.run("父任务私有目标", observer);
  assert.equal(parent.status, "completed");
  assert.deepEqual(cleanup, ["terminateAll", "dispose"]);
  fake.assertExhausted();
  assert.equal(await readFile(join(project.scratchDir, "result.txt"), "utf8"), "结果");
  await assert.rejects(readFile(join(project.scratchDir, "denied.txt")), { code: "ENOENT" });
  await assert.rejects(readFile(join(project.cwd, "forbidden.txt")), { code: "ENOENT" });
  const audit = events(runtime.session);
  assert.equal(audit.length, 6);
  const decisions = runtime.session.records().filter(record => record.type === "plugin-event" && record.owner === "parent-policy");
  assert.deepEqual(decisions.map(({ eventType, runId }) => [eventType, runId]), [
    ["write-result", parent.runId], ["write-intent", parent.runId], ["write-result", parent.runId], ["write-intent", parent.runId],
  ]);
  assert.equal(decisions[1].payload.callId, `${audit[2].payload.childRunId}:worker-write`);
  for (const [index, role] of ["explorer", "worker", "verifier"].entries()) {
    const [start, end] = audit.slice(index * 2, index * 2 + 2);
    const child = await readSessionLog(sessionPath(role));
    const childRun = child.records.find(record => record.type === "run-start");
    assert.equal(child.header.parentSessionId, runtime.session.header.sessionId);
    assert.notEqual(child.header.sessionId, runtime.session.header.sessionId);
    assert.equal(childRun.kind, "subagent");
    assert.equal(childRun.rootTaskId, parent.runId);
    assert.equal(childRun.parentRunId, parent.runId);
    assert.ok(child.records.filter(record => record.type === "request").every(record => record.role === "subagent"));
    assert.deepEqual([start.eventType, end.eventType], ["subagent-start", "subagent-end"]);
    assert.deepEqual([start.runId, end.runId], [parent.runId, parent.runId]);
    assert.equal(start.payload.attemptId, end.payload.attemptId);
    assert.equal(start.payload.childRunId, childRun.runId);
    assert.equal(end.payload.childRunId, childRun.runId);
    assert.equal(end.payload.childSessionId, child.header.sessionId);
    assert.equal(end.payload.role, role);
    assert.equal(end.payload.status, "completed");
    assert.equal(end.payload.turns, 2);
    assert.equal(end.payload.summary, ["探索结果", "实现结果", "验证结果"][index]);
    assert.doesNotMatch(JSON.stringify(child.records), /父任务私有目标|父任务私有前缀/);
    await assert.rejects(readFile(`${sessionPath(role)}.lock`), { code: "ENOENT" });
  }
});

test("verifier 首次请求前执行核验，父模型收到原始结果，子模型的结论不能掩盖失败或策略拒绝", async t => {
  for (const mode of ["通过", "失败", "策略拒绝"]) {
    await t.test(mode, async t => {
      const project = await tempProject(t);
      const path = join(project.sessionsDir, "verifier.jsonl");
      const toolName = "check_startup";
      const output = mode === "通过" ? "exit=0 consumer ready" : "exit=1 缺少依赖";
      const observed = mode === "策略拒绝" ? "维护窗口" : output;
      let executions = 0;
      const fake = createFakeModel([
        () => toolTurn(spawn("verifier", "确认 CLI 能启动")),
        messages => {
          assert.ok(messages.some(message => message.role === "user" && message.content.includes(observed)));
          return toolTurn(toolCall("read", "read", { path: "missing.txt" }));
        },
        () => assistantReply({ text: "仅看源码，我认为已修好" }),
        messages => {
          const report = messages.findLast(message => message.role === "toolResult");
          assert.equal(report.isError, mode !== "通过");
          assert.equal(report.details.status, mode === "通过" ? "completed" : "failed");
          assert.equal(report.details.verification.toolName, toolName);
          assert.ok(report.content[0].text.includes(observed));
          assert.ok(report.content[0].text.includes("仅看源码"));
          return assistantReply({ text: "已收到核验回执" });
        },
      ]);
      const runtime = await harness(t, project, fake.plugin, {
        options: {
          sessionPath: () => path,
          verificationCheck: toolName,
          verificationTools: [{
            schema: { name: toolName, description: "启动核验", parameters: { type: "object" } },
            effects: { readOnly: true },
            async execute() {
              executions++;
              return { isError: mode === "失败", content: [{ type: "text", text: output }] };
            },
          }],
        },
        install: {
          name: "check-policy", requires: [HooksToken], setup(ctx) {
            ctx.defer(ctx.get(HooksToken).beforeTool(ctx.name, ({ name }) => name === toolName && mode === "策略拒绝"
              ? { allow: false, reason: "维护窗口" } : { allow: true }));
          },
        },
      });
      assert.equal((await runtime.loop.run("验证修复", observer)).status, "completed");
      fake.assertExhausted();
      assert.equal(executions, mode === "策略拒绝" ? 0 : 1);
      const { records } = await readSessionLog(path);
      const receipt = records.findIndex(record => record.eventType === "verification-result");
      assert.ok(receipt > records.findIndex(record => record.eventType === "verification-start"));
      assert.ok(receipt < records.findIndex(record => record.type === "request"));
      assert.deepEqual(events(runtime.session).at(-1).payload.verification, records[receipt].payload.result);
    });
  }
});

test("父任务与并行子任务共用模型预算预留与超额冻结", { timeout: 5_000 }, async t => {
  const project = await tempProject(t);
  const routes = new Map(["offline-lead", "offline-child"].map(model => [model, {
    entered: Promise.withResolvers(), reply: Promise.withResolvers(),
  }]));
  const url = "https://offline.invalid/v1/chat/completions";
  const mock = createMockFetch([...routes].map(() => ({
    method: "POST", url,
    handle({ body }) {
      const { entered, reply } = routes.get(JSON.parse(body).model);
      entered.resolve();
      return reply.promise;
    },
  })));
  const model = modelRegistryPlugin({
    registry: {
      endpoints: { offline: { adapter: "openai-compat", baseUrl: "https://offline.invalid/v1", authMode: "none", fetch: mock.fetch } },
      models: {
        lead: { endpointRef: "offline", apiModel: "offline-lead", limits },
        child: { endpointRef: "offline", apiModel: "offline-child", limits },
      },
    },
    group: { lead: { modelRef: "lead" }, subagent: { modelRef: "child" } },
    bindBudgetLedger: true,
  });
  const runtime = await harness(t, project, model, { maxRequests: 2 });
  const { signal } = new AbortController();
  const rootTaskId = "shared-root";
  const parent = runtime.loop.run("父模型请求", observer, { rootTaskId, signal });
  const reply = output => new Response(`data: ${JSON.stringify({
    choices: [{ index: 0, delta: { content: "完成" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 4, completion_tokens: output, total_tokens: output + 4 },
  })}\n\ndata: [DONE]\n\n`);
  let child;
  let run;
  try {
    await routes.get("offline-lead").entered.promise;
    const { runId } = runtime.session.records().findLast(record => record.type === "run-start");
    const scope = {
      sessionId: runtime.session.header.sessionId, runId, rootTaskId, signal, environment: runtime.environment, ledger: runtime.ledger,
    };
    run = prompt => runtime.subagent.run({ role: "explorer", prompt }, scope);
    child = run("并行子模型请求");
    await routes.get("offline-child").entered.promise;
    assert.equal(runtime.ledger.state().activeInFlight, 2);
    const full = await run("额度已经被占用");
    assert.equal(full.status, "limited");
    assert.match(full.reason, /task_budget_requests/);
  } finally {
    routes.get("offline-lead").reply.resolve(reply(1));
    routes.get("offline-child").reply.resolve(reply(limits.maxOutputTokens + 1));
  }
  const [lead, nested] = await Promise.all([parent, child]);
  assert.equal(lead.status, "completed");
  assert.equal(nested.status, "completed");
  assert.equal(runtime.ledger.state().activeInFlight, 0);
  assert.equal(runtime.ledger.state().overrun, true);
  assert.equal(runtime.ledger.state().frozen, true);
  const reserved = runtime.session.records().filter(record => record.type === "budget-reservation").map(record => record.key);
  assert.deepEqual(reserved.map(({ role, rootTaskId, runId, sessionId }) => [role, rootTaskId, runId, sessionId]), [
    ["lead", rootTaskId, lead.runId, runtime.session.header.sessionId],
    ["subagent", rootTaskId, nested.childRunId, nested.childSessionId],
  ]);
  const blocked = await Promise.all([
    runtime.loop.run("冻结后拒绝父请求", observer, { rootTaskId }), run("冻结后拒绝子请求"),
  ]);
  for (const result of blocked) {
    assert.equal(result.status, "limited");
    assert.match(result.reason, /task_budget_overrun/);
  }
  assert.equal(mock.requests.length, 2);
  const [parentTail, childTail] = mock.requests.map(({ body }) => JSON.parse(body).messages.at(-1).content);
  assert.match(parentTail, /还剩 2 次（含本次）/);
  assert.match(childTail, /还剩 1 次（含本次）/);
  mock.assertExhausted();
});

test("父任务取消会等待子任务结束和独占执行环境释放", { timeout: 5_000 }, async t => {
  const project = await tempProject(t);
  const controller = new AbortController();
  const active = Promise.withResolvers();
  const disposeStarted = Promise.withResolvers();
  const dispose = Promise.withResolvers();
  const cleanup = [];
  const fake = createFakeModel([async (_, { signal }) => {
    active.resolve();
    await once(signal, "abort");
    signal.throwIfAborted();
  }]);
  const runtime = await harness(t, project, fake.plugin, {
    options: {
      workerEnvironment() {
        const environment = createHostEnvironment({ root: project.scratchDir });
        const terminate = environment.terminateAll;
        environment.terminateAll = async function () {
          assert.equal(this, environment);
          await terminate.call(this);
          cleanup.push("terminateAll");
        };
        environment.dispose = async function () {
          assert.equal(this, environment);
          disposeStarted.resolve();
          await dispose.promise;
          cleanup.push("dispose");
        };
        return environment;
      },
    },
  });
  const scope = await parentScope(runtime, controller.signal);
  const work = runtime.subagent.run({ role: "worker", prompt: "等待父任务取消" }, scope);
  try {
    await active.promise;
    controller.abort(new Error("父任务取消"));
    await disposeStarted.promise;
    assert.deepEqual(cleanup, ["terminateAll"]);
    assert.deepEqual(events(runtime.session).map(record => record.eventType), ["subagent-start"]);
  } finally {
    dispose.resolve();
  }
  const result = await work;
  assert.equal(result.status, "cancelled");
  assert.deepEqual(cleanup, ["terminateAll", "dispose"]);
  assert.equal(events(runtime.session).at(-1).payload.status, "cancelled");
  const preAborted = await runtime.subagent.run({ role: "worker", prompt: "启动前已经取消" }, scope);
  assert.equal(preAborted.status, "cancelled");
  assert.equal(preAborted.childRunId, undefined);
  assert.deepEqual(cleanup, ["terminateAll", "dispose"]);
  const [start, end] = events(runtime.session).slice(-2);
  assert.equal(start.payload.attemptId, end.payload.attemptId);
  assert.equal(end.payload.status, "cancelled");
});

test("子任务超时独立停止并记录 time_limit", { timeout: 2_000 }, async t => {
  const project = await tempProject(t);
  const cleanup = [];
  const fake = createFakeModel([async (_, { signal }) => {
    try {
      await delay(1_000, undefined, { signal });
    } catch {
      signal.throwIfAborted();
    }
    return assistantReply();
  }]);
  const runtime = await harness(t, project, fake.plugin, {
    options: {
      timeoutMs: 100,
      workerEnvironment: () => ({
        ...createHostEnvironment({ root: project.scratchDir }),
        async terminateAll() { cleanup.push("terminateAll"); },
        async dispose() { cleanup.push("dispose"); },
      }),
    },
  });
  const scope = await parentScope(runtime);
  const result = await runtime.subagent.run({ role: "worker", prompt: "运行到超时" }, scope);
  assert.equal(result.status, "limited");
  assert.equal(result.reason, "time_limit");
  assert.equal(result.turns, 1);
  assert.equal(scope.signal.aborted, false);
  assert.equal(events(runtime.session).at(-1).payload.childRunId, result.childRunId);
  assert.deepEqual(cleanup, ["terminateAll", "dispose"]);
});

test("子应用启动失败时回滚独占执行环境", async t => {
  const project = await tempProject(t);
  const cleanup = [];
  const environment = {
    ...createHostEnvironment({ root: project.scratchDir }),
    async terminateAll() { cleanup.push("terminateAll"); },
  };
  const owned = {
    environment,
    async dispose() {
      assert.equal(this, owned);
      cleanup.push("dispose");
    },
  };
  const fake = createFakeModel([]);
  const runtime = await harness(t, project, fake.plugin, {
    options: { workerEnvironment: async () => owned, workerTools: ["read", "read"] },
  });
  const scope = await parentScope(runtime);
  const result = await runtime.subagent.run({ role: "worker", prompt: "重复安装工具" }, scope);
  assert.equal(result.status, "failed");
  assert.match(result.reason, /插件名称重复/);
  assert.equal(fake.calls.length, 0);
  assert.deepEqual(cleanup, ["terminateAll", "dispose"]);
  assert.deepEqual(events(runtime.session).map(record => record.eventType), ["subagent-start", "subagent-end"]);
});

test("关闭父应用会取消所有直接子任务并等待父会话日志写完", { timeout: 5_000 }, async t => {
  const project = await tempProject(t);
  const ready = Promise.withResolvers();
  const signals = [];
  const waiting = async (_, { signal }) => {
    signals.push(signal);
    if (signals.length === 2) ready.resolve();
    await once(signal, "abort");
    signal.throwIfAborted();
  };
  const runtime = await harness(t, project, createFakeModel([waiting, waiting]).plugin);
  const terminateParent = t.mock.method(runtime.environment, "terminateAll");
  const pending = { worker: Promise.withResolvers(), verifier: Promise.withResolvers() };
  const ending = Promise.withResolvers();
  const append = runtime.session.appendPluginEvent;
  let endCount = 0;
  t.mock.method(runtime.session, "appendPluginEvent", async input => {
    if (input.eventType === "subagent-end") {
      if (++endCount === 2) ending.resolve();
      await pending[input.payload.role].promise;
    }
    return append(input);
  });
  const caller = new AbortController();
  const scope = await parentScope(runtime, caller.signal);
  const worker = runtime.subagent.run({ role: "worker", prompt: "使用共享执行环境" }, scope);
  const verifier = runtime.subagent.run({ role: "verifier", prompt: "独立验证" }, scope);
  let closed;
  try {
    await ready.promise;
    closed = runtime.close();
    await nextTurn();
    assert.ok(signals.every(signal => signal.aborted));
    await ending.promise;
    assert.equal(runtime.session.writable, true);
    assert.equal(terminateParent.mock.callCount(), 0);
    assert.equal(caller.signal.aborted, false);
    await assert.rejects(runtime.subagent.run({ role: "worker", prompt: "关闭期间启动" }, scope), /子任务插件已关闭/);
    pending.worker.resolve();
    assert.equal((await worker).status, "cancelled");
    await nextTurn();
    assert.equal(runtime.session.writable, true);
  } finally {
    caller.abort();
    pending.worker.resolve();
    pending.verifier.resolve();
    await Promise.allSettled([worker, verifier, closed]);
  }
  assert.equal((await verifier).status, "cancelled");
  await closed;
  assert.equal(runtime.session.writable, false);
  assert.equal(terminateParent.mock.callCount(), 1);
  const saved = events(runtime.session).filter(record => record.eventType === "subagent-end");
  assert.deepEqual(saved.map(record => [record.payload.role, record.payload.status]), [
    ["worker", "cancelled"], ["verifier", "cancelled"],
  ]);
});

test("最终验收绑定输入内容，覆盖子任务回执后的 shell 修改、未跟踪文件、删除及额度用尽", async t => {
  for (const atLimit of [false, true]) await t.test(atLimit ? "最后一次请求仍核验" : "失败进入父模型且在新版本复验", async t => {
    const project = await tempProject(t);
    execFileSync("git", ["init", "-q"], { cwd: project.cwd, env: project.env });
    await writeFile(join(project.cwd, "tracked"), "tracked");
    execFileSync("git", ["add", "tracked"], { cwd: project.cwd, env: project.env });
    const executions = [];
    const check = {
      schema: { name: "check_version", description: "读取候选输入", parameters: { type: "object" } },
      effects: { readOnly: true }, async execute() {
        const value = await readFile(join(project.cwd, "candidate"), "utf8").catch(error => {
          if (error.code === "ENOENT") return "original";
          throw error;
        });
        executions.push(value);
        return { isError: value === "bad", content: [{ type: "text", text: "candidate=" + value }] };
      },
    };
    const turns = [toolTurn(spawn("verifier", "验证当前版本")), assistantReply({ text: "已收到回执" }),
      toolTurn(toolCall("modify", "bash", { command: "printf bad > candidate" }))];
    if (!atLimit) turns.push(assistantReply({ text: "完成" }), messages => {
      assert.ok(messages.some(m => m.role === "user" && m.content.includes("candidate=bad")));
      return toolTurn(toolCall("fix", "bash", { command: "rm tracked && printf good > candidate" }));
    }, assistantReply({ text: "重新交付" }));
    const fake = createFakeModel(turns);
    const runtime = await harness(t, project, fake.plugin, { install: bashPlugin(), maxMainRequests: atLimit ? 2 : 12,
      options: { verificationTools: [check], verificationCheck: "check_version", verificationInputs: ["."] } });
    const result = await runtime.loop.run("改动并验收", observer);
    assert.equal(result.status, atLimit ? "limited" : "completed", result.reason);
    assert.deepEqual(executions, atLimit ? ["original", "bad"] : ["original", "bad", "good"]);
    const log = runtime.session.records().filter(r => r.type === "plugin-event" && r.owner === "coding-verification");
    const receipts = log.filter(r => r.eventType === "receipt");
    assert.equal(new Set(receipts.map(r => r.payload.version)).size, executions.length);
    assert.equal(log.at(-1).payload.receipt, receipts.at(-1).payload.id);
    assert.equal(log.at(-1).payload.passed, !atLimit);
  });
});

test("编码任务跨不同查询提醒一次，同版失败只回传续跑一次", async t => {
  const project = await tempProject(t);
  execFileSync("git", ["init", "-q"], { cwd: project.cwd, env: project.env });
  const calls = Array.from({ length: 9 }, (_, i) => toolTurn(toolCall(String(i), "bash", { command: "echo " + i })));
  const fake = createFakeModel([...calls, assistantReply({ text: "完成" }), assistantReply({ text: "仍未处理" })]);
  let runs = 0;
  const runtime = await harness(t, project, fake.plugin, { install: bashPlugin(), options: {
    verificationInputs: ["."], verificationCheck: "check", verificationTools: [{
      schema: { name: "check", description: "失败的验收", parameters: { type: "object" } }, effects: { readOnly: true },
      async execute() { runs++; return { isError: true, content: [{ type: "text", text: "FAIL" }] }; },
    }],
  } });
  const result = await runtime.loop.run("修复并验收", observer);
  assert.equal(result.status, "failed", result.reason);
  assert.equal(result.reason, "verification_failed");
  assert.equal(runs, 1);
  const requests = runtime.session.records().filter(r => r.type === "request");
  assert.equal(requests.filter(r => r.tailObservations.some(o => o.source === "progress")).length, 1);
  assert.equal(requests.filter(r => r.tailObservations.some(o => o.source === "verification")).length, 1);
});

test("验收工具经 ExecutionEnvironment.spawn 执行、禁止直接 writeBytes，且指纹兼容嵌套 Git 仓库与独立插件", async t => {
  const project = await tempProject(t);
  execFileSync("git", ["init", "-q"], { cwd: project.cwd, env: project.env });
  await writeFile(join(project.cwd, "a.txt"), "v1");
  execFileSync("git", ["add", "a.txt"], { cwd: project.cwd, env: project.env });
  const nested = join(project.cwd, "nested-sub");
  await mkdir(nested);
  execFileSync("git", ["init", "-q"], { cwd: nested, env: project.env });
  await writeFile(join(nested, "inner.txt"), "one");

  const env = createHostEnvironment({ root: project.cwd });
  const fakeScope = { sessionId: "s", runId: "r", rootTaskId: "r", signal: new AbortController().signal, environment: env };
  const v1 = await verificationVersion(fakeScope, project.cwd, ["."]);
  await writeFile(join(nested, "inner.txt"), "two");
  const v2 = await verificationVersion(fakeScope, project.cwd, ["."]);
  assert.notEqual(v1, v2);

  let writeRejected = false;
  let spawnOutput = "";
  const envCheck = {
    schema: { name: "env_check", description: "经环境执行检查", parameters: { type: "object" } },
    effects: { readOnly: true },
    async execute(_args, context) {
      try {
        await context.environment.writeBytes(join(context.cwd, "should-fail.txt"), Buffer.from("x"), context.signal);
      } catch (error) {
        writeRejected = /不能直接写入/.test(error.message);
      }
      const spawned = await context.environment.spawn({
        command: process.execPath, args: ["-e", "process.stdout.write('spawn-ok')"], cwd: context.cwd,
      }, context.signal);
      spawnOutput = spawned.stdout;
      return { isError: spawned.code !== 0, content: [{ type: "text", text: spawned.stdout }] };
    },
  };

  // 独立 verificationPlugin 不暴露 spawn_subagent，且在 beforeSettle 中允许经 environment.spawn 执行。
  const fake = createFakeModel([messages => {
    assert.equal(toolNames(messages).includes("spawn_subagent"), false);
    return assistantReply({ text: "已完成" });
  }]);
  const app = await boot([
    memoryStorePlugin(), sessionPlugin({ cwd: project.cwd }), hostEnvironmentPlugin({ root: project.cwd }),
    fake.plugin, hooksPlugin(), toolsPlugin(),
    verificationPlugin({ check: envCheck, inputs: ["."] }),
    contextPlugin(), serialExecutorPlugin(),
    loopPlugin({ systemPrompt: "独立验收测试", sources: [], plugins: [] }),
  ]);
  t.after(() => app.close());
  const result = await app.get(LoopToken).run("验证", observer);
  assert.equal(result.status, "completed", result.reason);
  assert.equal(writeRejected, true);
  assert.equal(spawnOutput, "spawn-ok");
  fake.assertExhausted();
});

test("explore_subagent 声明只读并发安全，可在单次多调用批次中真实并行重叠并按原序提交", async t => {
  const project = await tempProject(t);
  let inFlight = 0;
  let maxInFlight = 0;
  let releaseBoth;
  const bothEntered = new Promise(resolve => { releaseBoth = resolve; });
  const fake = createFakeModel([
    () => toolTurn(
      toolCall("exp-a", "explore_subagent", { prompt: "探索模块 A" }),
      toolCall("exp-b", "explore_subagent", { prompt: "探索模块 B" }),
    ),
    async messages => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (inFlight === 2) releaseBoth();
      await bothEntered;
      const text = messages.find(m => m.role === "user")?.content ?? "";
      if (text.includes("A")) await delay(25);
      inFlight--;
      return assistantReply({ text: `结论：${text}` });
    },
    async messages => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (inFlight === 2) releaseBoth();
      await bothEntered;
      const text = messages.find(m => m.role === "user")?.content ?? "";
      inFlight--;
      return assistantReply({ text: `结论：${text}` });
    },
    messages => {
      const results = messages.filter(m => m.role === "toolResult");
      assert.deepEqual(results.map(r => r.toolCallId), ["exp-a", "exp-b"]);
      assert.match(results[0].content[0].text, /结论：探索模块 A/);
      assert.match(results[1].content[0].text, /结论：探索模块 B/);
      return assistantReply({ text: "汇总完成" });
    },
  ]);
  const app = await boot([
    memoryStorePlugin(), sessionPlugin({ cwd: project.cwd }), hostEnvironmentPlugin({ root: project.cwd }),
    budgetLedgerPlugin({
      maxRequests: 10, maxOutputTokens: limits.maxOutputTokens, maxUsd: 0,
      rateSource: "离线测试", verifiedAt: "2025-01-01", ratesByModel: { "offline:lead": rates, "offline:child": rates },
    }, { useSession: true }),
    fake.plugin, hooksPlugin(), toolsPlugin(), subagentPlugin(),
    contextPlugin(), concurrentExecutorPlugin(),
    loopPlugin({ systemPrompt: "父前缀", sources: [], plugins: [] }, { bindBudgetLedger: true }),
  ]);
  t.after(() => app.close());
  const exploreTool = app.get(ToolsToken).get("explore_subagent");
  assert.deepEqual(exploreTool.effects, { readOnly: true, concurrencySafe: true });
  const result = await app.get(LoopToken).run("并行探索", observer);
  assert.equal(result.status, "completed");
  assert.equal(maxInFlight, 2);
  fake.assertExhausted();
});
