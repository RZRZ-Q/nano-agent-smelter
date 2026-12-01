import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  BudgetLedgerToken, ExecutionEnvironmentToken, LoopToken, SessionToken, contextPlugin, hooksPlugin, jsonlStorePlugin,
  loopPlugin, memoryStorePlugin, serialExecutorPlugin, sessionPlugin, toolsPlugin,
} from "@smelter/core";
import { boot } from "@smelter/kernel";
import { budgetLedgerPlugin } from "@smelter/models";
import { createMockFetch, tempProject } from "@smelter/test-kit";
import { JudgeError, JudgeToken, httpJudgePlugin } from "../dist/http-judge.js";
import { RouterToken, routedModelRegistryPlugin, routerPlugin } from "../dist/router.js";

const policy = {
  defaultProfileId: "quick",
  profiles: [
    { id: "quick", modelGroup: { lead: { modelRef: "quick" } } },
    { id: "deep", modelGroup: { lead: { modelRef: "deep", thinking: "high" }, subagent: { modelRef: "quick" } } },
    { id: "review", modelGroup: { lead: { modelRef: "review" } } },
  ],
  rules: [
    { kind: "regex", pattern: "^audit", flags: "gi", profileId: "review" },
    { kind: "keyword", keyword: "REFACTOR", profileId: "deep" },
    { kind: "taskType", taskType: "review", profileId: "review" },
  ],
};
const semanticPolicy = { ...policy, semantic: { instruction: "选择适合任务的 profile" } };
const provide = (name, token, value) => ({ name, requires: [], setup(ctx) { ctx.provide(token, value); } });
const judgePlugin = (judge) => provide("test-judge", JudgeToken, { judge });
const routeEvents = (session) => session.records().filter((record) => record.eventType === "route-selected");

test("路由按显式覆盖、配置顺序规则、语义选择和默认值依次决定", async (t) => {
  const { cwd } = await tempProject(t);
  const judgeCalls = [];
  const judge = judgePlugin(async (input) => {
    judgeCalls.push(input);
    return { choice: "deep" };
  });
  const semanticRouter = routerPlugin({ policy: semanticPolicy, bindBudgetLedger: false });
  const tests = [
    [{ task: "audit refactor", taskType: "review", profileId: "quick" }, "quick", "explicit"],
    [{ task: "audit refactor", taskType: "review" }, "review", "rule"],
    [{ task: "AUDIT again" }, "review", "rule"],
    [{ task: "Refactor the code", taskType: "review" }, "deep", "rule"],
    [{ task: "Inspect the result", taskType: "review" }, "review", "rule"],
    [{ task: "Think through the design" }, "deep", "semantic"],
    [{ task: "Ask a question" }, "quick", "default"],
  ];
  for (const [input, profileId, source] of tests) {
    await t.test(source + " " + input.task, async (t) => {
      const plugin = source === "default" ? routerPlugin({ policy }) : semanticRouter;
      const app = await boot([memoryStorePlugin(), sessionPlugin({ cwd }), judge, plugin]);
      t.after(() => app.close());
      const router = app.get(RouterToken);
      const session = app.get(SessionToken);
      assert.equal(router.current(), undefined);
      const selected = await router.select(input);
      assert.equal(selected.profileId, profileId);
      assert.equal(selected.source, source);
      assert.match(selected.policyHash, /^[a-f0-9]{64}$/);
      assert.deepEqual(selected.modelGroup, policy.profiles.find(({ id }) => id === profileId).modelGroup);
      const [record] = routeEvents(session);
      assert.equal(record.type, "plugin-event");
      assert.equal(record.owner, "router");
      assert.deepEqual(record.payload, selected);
    });
  }
  assert.equal(judgeCalls.length, 1);
  assert.equal(judgeCalls[0].input, "Think through the design");
  assert.equal(judgeCalls[0].instruction, semanticPolicy.semantic.instruction);
  assert.deepEqual(judgeCalls[0].options, ["quick", "deep", "review"]);
});

test("语义路由并发选择一次，保留调用的 scope 并拒绝冲突覆盖", async (t) => {
  const { cwd } = await tempProject(t);
  const response = Promise.withResolvers();
  let count = 0;
  const environment = { kind: "test", root: cwd };
  const signal = new AbortController().signal;
  const ledger = {};
  let scope;
  const app = await boot([
    memoryStorePlugin(), sessionPlugin({ cwd }),
    judgePlugin((call) => {
      count++;
      assert.equal(call.scope, scope);
      assert.equal(call.parentCallId, "parent-call");
      return response.promise;
    }),
    routerPlugin({ policy: semanticPolicy }),
  ]);
  t.after(() => app.close());
  const session = app.get(SessionToken);
  const router = app.get(RouterToken);
  scope = { sessionId: session.header.sessionId, rootTaskId: "root", runId: "task", signal, environment, ledger };
  const first = router.select({ task: "think", scope, parentCallId: "parent-call" });
  const concurrent = router.select({ task: "audit" });
  const conflict = assert.rejects(router.select({ task: "audit", profileId: "quick" }), /已冻结路由/);
  assert.equal(router.current(), undefined);
  assert.equal(routeEvents(session).length, 0);
  response.resolve({ choice: "deep" });
  const [selected, alsoSelected] = await Promise.all([first, concurrent, conflict]);
  assert.deepEqual(selected, alsoSelected);
  assert.equal(count, 1);
  assert.equal(routeEvents(session).length, 1);
  selected.modelGroup.lead.modelRef = "changed";
  assert.equal(router.current().modelGroup.lead.modelRef, "deep");
});

test("首次语义路由在配置写入前也要求根预算身份，并先预留再发网", async t => {
  const { cwd } = await tempProject(t);
  const url = "http://judge.invalid/route";
  let session;
  const transport = createMockFetch([{ url, handle({ body }) {
    assert.equal(session.latestConfiguration(), undefined);
    const [reserve] = session.records().filter(record => record.type === "budget-reservation");
    assert.equal(reserve.key.rootTaskId, "root");
    assert.equal(reserve.outputTokens, JSON.parse(body).max_tokens);
    return Response.json({ choice: "deep", usage: { input: 10, output: 1 } });
  } }]);
  const zero = { input: 0, output: 0, cacheRead: 0, explicitZero: true };
  const budget = { maxRequests: 1, maxUsd: 0, maxOutputTokens: 8, rateSource: "测试", verifiedAt: "2026-01-01",
    ratesByModel: { "local-http": zero } };
  const plugins = [
    memoryStorePlugin(), sessionPlugin({ cwd }), hooksPlugin(), budgetLedgerPlugin(budget, { useSession: true }),
    httpJudgePlugin({ protocol: "local-http", url, fetch: transport.fetch, useSession: true, bindBudgetLedger: true }),
  ];
  const hasBudgetError = error => error instanceof JudgeError && error.code === "config" && /根预算作用域/.test(error.message);
  for (const bindBudgetLedger of [undefined, true]) {
    const judge = judgePlugin(() => assert.fail("缺少根预算身份时路由不得调用 Judge"));
    await assert.rejects(boot([...plugins.slice(0, -1), judge, routerPlugin({
      policy: semanticPolicy, initial: { task: "think" }, bindBudgetLedger,
    })]), hasBudgetError);
  }
  assert.equal(transport.requests.length, 0);

  const app = await boot([...plugins, routerPlugin({ policy: semanticPolicy, bindBudgetLedger: true })]);
  t.after(() => app.close());
  session = app.get(SessionToken);
  const ledger = app.get(BudgetLedgerToken);
  const scope = { sessionId: session.header.sessionId, rootTaskId: "root", runId: "task",
    signal: new AbortController().signal, environment: { kind: "test", root: cwd }, ledger };
  const router = app.get(RouterToken);
  await assert.rejects(router.select({ task: "think", scope: { ...scope, rootTaskId: "" } }), hasBudgetError);
  assert.equal(transport.requests.length, 0);
  assert.equal(routeEvents(session).length, 0);
  assert.equal((await router.select({ task: "think", scope })).profileId, "deep");
  assert.equal(ledger.state("root").requests, 1);
  assert.equal(ledger.state("root").frozen, false);
  assert.equal(session.records().find(record => record.type === "budget-settlement").key.rootTaskId, "root");
  transport.assertExhausted();
});

test("无效显式覆盖和 Judge 选择都不写入路由快照", async (t) => {
  const { cwd } = await tempProject(t);
  const choices = ["invalid", "deep"];
  const app = await boot([
    memoryStorePlugin(), sessionPlugin({ cwd }), judgePlugin(async () => ({ choice: choices.shift() })),
    routerPlugin({ policy: semanticPolicy, bindBudgetLedger: false }),
  ]);
  t.after(() => app.close());
  const router = app.get(RouterToken);
  const session = app.get(SessionToken);
  await assert.rejects(router.select({ task: "audit", profileId: "invalid" }), /未定义的路由 profile/);
  assert.equal(choices.length, 2);
  await assert.rejects(router.select({ task: "think" }), /未定义的路由 profile/);
  assert.equal(routeEvents(session).length, 0);
  assert.equal((await router.select({ task: "think" })).profileId, "deep");
  assert.equal(routeEvents(session).length, 1);
});

test("首次构建把冻结的模型角色交给 loop，续接文件复用同一选择", async (t) => {
  const { cwd, sessionsDir } = await tempProject(t);
  const path = join(sessionsDir, "route.jsonl");
  const limits = { contextWindow: 4096, maxOutputTokens: 1024 };
  const transport = createMockFetch([{
    method: "POST", url: "https://example.invalid/v1/chat/completions",
    handle({ body }) {
      assert.equal(JSON.parse(body).model, "deep");
      const chunk = { choices: [{ delta: { content: "完成" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2 } };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    },
  }]);
  const zero = { input: 0, cacheRead: 0, output: 0, explicitZero: true };
  const budget = {
    maxRequests: 3, maxUsd: 1, maxOutputTokens: 1024, rateSource: "测试", verifiedAt: "2026-01-01",
    ratesByModel: { quick: zero, deep: zero, review: zero },
  };
  const registry = {
    endpoints: { fake: {
      adapter: "openai-compat", baseUrl: "https://example.invalid/v1", authMode: "none", fetch: transport.fetch,
      extraHeaders: { "X-Deployment": "stable", "X-Region": "test", "X-API-Key": "initial-key", Authorization: "Bearer initial-key" },
    } },
    models: Object.fromEntries(policy.profiles.map(({ id }) => [id, { endpointRef: "fake", apiModel: id, limits }])),
  };
  async function open(resume, initial, activePolicy, activeRegistry = registry, activeBudget = budget) {
    return boot([
      jsonlStorePlugin(path, resume), sessionPlugin({ cwd }),
      provide("test-environment", ExecutionEnvironmentToken, { kind: "test", root: cwd }),
      budgetLedgerPlugin(activeBudget, { useSession: true }),
      judgePlugin(() => assert.fail("规则选择和严格续接均无需调用 Judge")),
      routerPlugin({ policy: activePolicy, initial, strictResume: resume }),
      routedModelRegistryPlugin({ registry: activeRegistry, bindBudgetLedger: true }),
      hooksPlugin(), toolsPlugin(), contextPlugin(), serialExecutorPlugin(),
      loopPlugin({ systemPrompt: "固定前缀", sources: [], plugins: [] }, { bindBudgetLedger: true }),
    ]);
  }
  const app = await open(false, { task: "refactor" }, semanticPolicy);
  const session = app.get(SessionToken);
  const selected = app.get(RouterToken).current();
  try {
    assert.equal(session.records()[1].eventType, "route-selected");
    assert.equal(session.latestConfiguration().model.id, "deep");
    assert.equal(session.latestConfiguration().modelGroup.subagent.id, "quick");
    assert.equal((await app.get(LoopToken).run("开始", { text() {}, notice() {} })).status, "completed");
    transport.assertExhausted();
    assert.equal(session.records().find(({ type }) => type === "budget-settlement").key.modelKey, "deep");
  } finally {
    await app.close();
  }

  const samePolicy = structuredClone(semanticPolicy);
  samePolicy.profiles[1].modelGroup = { subagent: { modelRef: "quick" }, lead: { thinking: "high", modelRef: "deep" } };
  const rotatedRegistry = { ...registry, endpoints: { fake: { ...registry.endpoints.fake,
    extraHeaders: new Headers({ authorization: "Bearer rotated", "x-api-key": "rotated", "x-region": "test", "x-deployment": "stable" }),
  } } };
  const resumed = await open(true, { task: "audit" }, samePolicy, rotatedRegistry);
  try {
    const session = resumed.get(SessionToken);
    assert.deepEqual(resumed.get(RouterToken).current(), selected);
    assert.equal(routeEvents(session).length, 1);
    assert.equal(session.latestConfiguration().model.id, "deep");
  } finally {
    await resumed.close();
  }
  await assert.rejects(open(true, undefined, samePolicy, {
    endpoints: { ...registry.endpoints, moved: registry.endpoints.fake },
    models: { ...registry.models, deep: { ...registry.models.deep, endpointRef: "moved" } },
  }), /模型角色映射不匹配/);
  await assert.rejects(open(true, undefined, samePolicy, {
    ...registry,
    endpoints: { fake: { ...registry.endpoints.fake, baseUrl: "https://other.invalid/v1" } },
  }), /已冻结的部署不匹配/);
  await assert.rejects(open(true, undefined, samePolicy, {
    ...registry,
    endpoints: { fake: { ...registry.endpoints.fake, extraHeaders: { ...registry.endpoints.fake.extraHeaders, "X-Deployment": "canary" } } },
  }), /已冻结的部署不匹配/);
  await assert.rejects(open(true, undefined, samePolicy, {
    ...registry,
    models: { ...registry.models, deep: { ...registry.models.deep, apiModel: "different-api-model" } },
  }), /已冻结的部署不匹配/);
  await assert.rejects(open(true, undefined, samePolicy, registry, {
    ...budget, ratesByModel: { ...budget.ratesByModel, deep: { input: 0.2, cacheRead: 0.1, output: 0.5 } },
  }), /模型角色费率/);
});

test("自定义端点需要显式版本，续接拒绝版本变化", async t => {
  const { cwd } = await tempProject(t);
  const endpoint = { adapter: "custom", baseUrl: "https://example.invalid", authMode: "none",
    createModel: ({ limits }) => ({
      limits, selection: { id: "quick", provider: "test" }, generate: () => assert.fail("不应发出模型请求"),
    }),
  };
  const open = (version, saved) => boot([
    memoryStorePlugin(saved), sessionPlugin({ cwd }),
    routerPlugin({ policy, initial: { task: "think" }, strictResume: saved !== undefined }),
    routedModelRegistryPlugin({ registry: { endpoints: { custom: { ...endpoint, version } },
      models: { quick: { endpointRef: "custom", apiModel: "quick", limits: { contextWindow: 4096, maxOutputTokens: 256 } } },
    } }),
  ]);
  await assert.rejects(open(undefined), /必须声明适配器版本/);
  const app = await open("test-adapter@1");
  const saved = app.get(SessionToken).records();
  await app.close();
  const resumed = await open("test-adapter@1", saved);
  await resumed.close();
  await assert.rejects(open("test-adapter@2", saved), /已冻结的部署不匹配/);
});

test("严格续接拒绝缺失、重复、策略变化和模型组被修改的快照", async (t) => {
  const { cwd } = await tempProject(t);
  const app = await boot([memoryStorePlugin(), sessionPlugin({ cwd }), routerPlugin({ policy, initial: { task: "audit" } })]);
  const [header, event] = app.get(SessionToken).records();
  await app.close();
  const invalid = [
    [[header], policy, /已有路由快照/],
    [[header, event, event], policy, /多个路由快照/],
    [[header, event], { ...policy, defaultProfileId: "deep" }, /policyHash 不匹配/],
    [[header, { ...event, payload: { ...event.payload, modelGroup: { lead: { modelRef: "changed" } } } }], policy, /模型组无效/],
  ];
  for (const [records, currentPolicy, reason] of invalid) {
    await assert.rejects(boot([
      memoryStorePlugin(records), sessionPlugin({ cwd }), routerPlugin({ policy: currentPolicy, strictResume: true }),
    ]), reason);
  }
});
