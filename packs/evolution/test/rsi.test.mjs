import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createBudgetLedger, createOpenAICompatModel } from "@smelter/models";
import { assistantReply, createFakeModel, createMockFetch, tempProject } from "@smelter/test-kit";
import { runMetaRsi, runRsi } from "../dist/rsi.js";

const baseline = { revision: 0 };
const limits = { contextWindow: 4096, maxOutputTokens: 1 };
const usage = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 };
const zeroRates = { input: 0, cacheRead: 0, output: 0, explicitZero: true };
const endpoint = "https://rsi.invalid";
const url = `${endpoint}/v1/chat/completions`;

async function fixture(t, { maxRequests = 20, maxUsd = 0, rates = zeroRates } = {}) {
  const project = await tempProject();
  const cwd = process.cwd();
  const previousEnv = Object.fromEntries(Object.keys(project.env).map(key => [key, process.env[key]]));
  t.after(async () => {
    process.chdir(cwd);
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await project.cleanup();
  });
  process.chdir(project.cwd);
  Object.assign(process.env, project.env);
  const records = [];
  const ledger = createBudgetLedger({
    policy: {
      maxRequests, maxUsd, maxOutputTokens: 1,
      ratesByModel: { fixture: rates }, rateSource: "fixture", verifiedAt: "2026-01-01",
    },
    persist: record => records.push(record),
  });
  const controller = new AbortController();
  const scope = {
    rootTaskId: "root", sessionId: "session", runId: "run",
    environment: { kind: "host", root: project.cwd }, signal: controller.signal, ledger,
  };
  async function log() {
    const path = join(project.cwd, ".smelter/memory/episodes/events.jsonl");
    return (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  }
  return { projectRoot: project.cwd, scope, controller, ledger, records, log };
}

function response(text) {
  const chunk = {
    choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: usage.input, completion_tokens: usage.output },
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
}

function meteredModel(handlers) {
  const mock = createMockFetch(handlers.map(handle => ({ method: "POST", url, handle })));
  const model = createOpenAICompatModel({
    baseUrl: `${endpoint}/v1`, apiModel: "fixture", authMode: "none", limits, fetch: mock.fetch,
  });
  return { ...mock, model };
}

function meteredHooks(stages) {
  async function generate(stage, ctx) {
    const text = `${stage}:${ctx.generation}`;
    stages.push(text);
    const reply = await ctx.generate([{ role: "user", content: text, timestamp: 1 }]);
    assert.equal(reply.content[0].text, "通过");
  }
  return {
    async proposeCandidate({ baseline }, ctx) {
      await generate("propose", ctx);
      return { revision: baseline.revision + 1 };
    },
    async runCandidate({ candidate }, ctx) {
      await generate("run", ctx);
      return { artifact: `candidate-${candidate.revision}` };
    },
    async evaluateCandidate(_, ctx) {
      await generate("main", ctx);
      return { passed: true, evidence: "主评估" };
    },
    async evaluateHoldout(_, ctx) {
      await generate("holdout", ctx);
      return { passed: true, evidence: "留出评估" };
    },
  };
}

test("RSI 使用根任务已有预算，额度耗尽时保存已接受的基准和中断代", async (t) => {
  const { projectRoot, scope, ledger, records, log } = await fixture(t, { maxRequests: 7 });
  for (const rootTaskId of [scope.rootTaskId, "unrelated"]) {
    const key = {
      rootTaskId, sessionId: scope.sessionId, runId: scope.runId,
      callId: "previous", role: "lead", modelKey: "fixture",
    };
    await ledger.reserve({ key, usd: 0, inputTokens: usage.input, outputTokens: 1 });
    await ledger.settle({ key, usd: 0, usage });
  }
  const mock = meteredModel(Array.from({ length: 6 }, () => async () => {
    const events = await log();
    const request = events.at(-1);
    assert.equal(request.eventType, "rsi-request");
    assert.equal(records.at(-1).type, "budget-reservation");
    assert.equal(records.at(-1).key.callId, request.callId);
    return response("通过");
  }));
  const stages = [];
  const result = await runRsi({
    projectRoot, scope, model: mock.model, baseline, maxGenerations: 3, ...meteredHooks(stages),
  });

  assert.equal(result.status, "limited");
  assert.match(result.reason, /task_budget_requests/);
  assert.deepEqual(result.baseline, { revision: 1 });
  assert.deepEqual(stages, ["propose:1", "run:1", "main:1", "holdout:1", "propose:2", "run:2", "main:2"]);
  assert.deepEqual(result.generations.map(({ stage, status }) => [stage, status]), [
    ["holdout", "accepted"], ["main", "limited"],
  ]);
  assert.deepEqual(result.generations[1].output, { artifact: "candidate-2" });
  assert.equal(result.budget.requests, 7);
  assert.equal(ledger.state().requests, 8);
  assert.equal(result.budget.activeInFlight, 0);
  mock.assertExhausted();
  const rsiRecords = records.slice(4);
  assert.equal(rsiRecords.length, 12);
  assert.ok(rsiRecords.every(({ key }) => key.rootTaskId === scope.rootTaskId && key.runId === scope.runId));
  assert.deepEqual(rsiRecords.filter(record => record.type === "budget-settlement").map(({ key }) => key.role),
    ["evolution", "evolution", "judge", "judge", "evolution", "evolution"]);
  const events = await log();
  assert.ok(events.every(event => event.rsiId === result.rsiId));
  assert.deepEqual(events.filter(event => event.eventType === "rsi-generation").map(event => event.status),
    ["accepted", "limited"]);
  assert.deepEqual(events.at(-1).baseline, result.baseline);
});

test("两个评估独立运行，任一路未通过时下一代继续使用原基准", async (t) => {
  const { projectRoot, scope, log } = await fixture(t);
  const noRequests = createFakeModel([]);
  const holdoutGenerations = [];
  const result = await runRsi({
    projectRoot, scope, model: noRequests.service, baseline, maxGenerations: 3,
    proposeCandidate({ baseline }, { generation }) {
      assert.equal(baseline.revision, 0);
      return { revision: generation };
    },
    runCandidate({ candidate }) { return { artifact: candidate.revision }; },
    evaluateCandidate(input, { generation }) {
      input.candidate.revision = 999;
      input.output.artifact = 999;
      return { passed: generation !== 1, evidence: { split: "main" } };
    },
    evaluateHoldout({ candidate, output }, { generation }) {
      assert.equal(candidate.revision, generation);
      assert.equal(output.artifact, generation);
      holdoutGenerations.push(generation);
      return { passed: generation !== 2, evidence: { split: "holdout" } };
    },
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(result.baseline, { revision: 3 });
  assert.deepEqual(holdoutGenerations, [1, 2, 3]);
  assert.deepEqual(result.generations.map(row => row.status), ["rejected", "rejected", "accepted"]);
  const events = (await log()).filter(event => event.eventType === "rsi-generation");
  assert.deepEqual(events.map(({ baseline, candidate, main, holdout }) => [
    baseline.revision, candidate.revision, main.passed, holdout.passed,
  ]), [[0, 1, false, true], [0, 2, true, false], [0, 3, true, true]]);
  assert.deepEqual(noRequests.calls, []);
});

test("恰好用尽美元额度时提交完成的代，此后不再进入下一代", async (t) => {
  const { projectRoot, scope, ledger } = await fixture(t, {
    maxUsd: 0.000004, rates: { input: 0, cacheRead: 0, output: 1 },
  });
  const mock = meteredModel(Array.from({ length: 4 }, () => () => response("通过")));
  const stages = [];
  const result = await runRsi({
    projectRoot, scope: { ...scope, ledger: undefined }, ledger,
    model: mock.model, baseline, maxGenerations: 2, ...meteredHooks(stages),
  });
  assert.equal(result.budget.settledUsd, 0.000004);
  assert.equal(result.status, "limited");
  assert.match(result.reason, /task_budget_usd/);
  assert.deepEqual(result.baseline, { revision: 1 });
  assert.equal(result.generations.length, 1);
  assert.equal(result.generations[0].status, "accepted");
  assert.deepEqual(stages, ["propose:1", "run:1", "main:1", "holdout:1"]);
  mock.assertExhausted();
});

test("取消进行中的第二路评估会收束请求并保存之前采用的基准", { timeout: 5000 }, async (t) => {
  const { projectRoot, scope, ledger, log } = await fixture(t);
  const reading = Promise.withResolvers();
  let streamCancelled = false;
  const stream = new ReadableStream({
    pull() { reading.resolve(); },
    cancel() { streamCancelled = true; },
  }, { highWaterMark: 0 });
  const mock = meteredModel([
    ...Array.from({ length: 7 }, () => () => response("通过")),
    () => new Response(stream),
  ]);
  const controller = new AbortController();
  const stages = [];
  const running = runRsi({
    projectRoot, scope, signal: controller.signal,
    model: mock.model, baseline, maxGenerations: 3, ...meteredHooks(stages),
  });
  await reading.promise;
  controller.abort(new Error("取消留出评估"));
  const result = await running;
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "取消留出评估");
  assert.deepEqual(result.baseline, { revision: 1 });
  assert.equal(streamCancelled, true);
  assert.equal(stream.locked, false);
  assert.equal(ledger.state(scope.rootTaskId).unsettledTerminal, 1);
  assert.equal(result.budget.activeInFlight, 0);
  assert.deepEqual(result.generations.map(row => [row.stage, row.status]), [
    ["holdout", "accepted"], ["holdout", "cancelled"],
  ]);
  const events = await log();
  assert.equal(events.at(-3).error, "取消留出评估");
  assert.equal(events.at(-2).main.passed, true);
  assert.equal(events.at(-1).status, "cancelled");
  mock.assertExhausted();
});

test("普通回调正在等待时也能取消，并撤销该阶段的模型调用能力", { timeout: 5000 }, async (t) => {
  const { projectRoot, scope, controller, log } = await fixture(t);
  const model = createFakeModel([]);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const running = runRsi({
    projectRoot, scope, model: model.service, baseline, maxGenerations: 1,
    proposeCandidate() { return { revision: 1 }; },
    async runCandidate(_, ctx) {
      entered.resolve(ctx);
      await release.promise;
      return { artifact: "晚到的结果" };
    },
    evaluateCandidate() { assert.fail("已取消时不进入评估"); },
    evaluateHoldout() { assert.fail("已取消时不进入留出评估"); },
  });
  const ctx = await entered.promise;
  controller.abort(new Error("取消普通回调"));
  const result = await running;
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "取消普通回调");
  assert.deepEqual(result.baseline, baseline);
  assert.equal(result.generations[0].stage, "run");
  assert.deepEqual(result.generations[0].candidate, { revision: 1 });
  assert.equal(result.generations[0].output, undefined);
  assert.throws(() => ctx.generate([]), /阶段已结束/);
  assert.deepEqual(model.calls, []);
  assert.equal((await log()).at(-1).status, "cancelled");
});

test("RSI 拒绝未经共享账本计量的模型响应", async (t) => {
  const { projectRoot, scope, log } = await fixture(t);
  const fake = createFakeModel([assistantReply({ text: "通过" })]);
  const stages = [];
  await assert.rejects(runRsi({
    projectRoot, scope, model: fake.service, baseline, maxGenerations: 1, ...meteredHooks(stages),
  }), /未通过共享账本完成本次计量/);
  assert.deepEqual(stages, ["propose:1"]);
  const events = await log();
  assert.equal(events.at(-2).status, "failed");
  assert.equal(events.at(-1).status, "failed");
});

test("自定义模型的结算能力只允许使用本次调用的预留", async (t) => {
  const { projectRoot, scope, ledger } = await fixture(t);
  const other = {
    rootTaskId: scope.rootTaskId, sessionId: scope.sessionId, runId: scope.runId,
    callId: "other-call", role: "lead", modelKey: "fixture",
  };
  const reserve = key => ({ key, usd: 0, inputTokens: usage.input, outputTokens: usage.output });
  await ledger.reserve(reserve(other));
  const model = createFakeModel([async (_, opts) => {
    const budget = opts.scope.ledger;
    const key = { ...other, callId: opts.callId, role: opts.role };
    await budget.reserve(reserve(key));
    await assert.rejects(budget.settle({ key: other, usd: 0, usage }), /没有匹配的待结算预留/);
    await assert.rejects(budget.markUnsettled(other, "错误调用"), /没有匹配的待结算预留/);
    await assert.rejects(budget.releaseUnissued(other), /没有匹配的待结算预留/);
    await budget.settle({ key, usd: 0, usage });
    await assert.rejects(budget.markUnsettled(key, "已经结算"), /没有匹配的待结算预留/);
    return assistantReply({ text: "通过" });
  }]);
  const stages = [];
  const { proposeCandidate } = meteredHooks(stages);
  const result = await runRsi({
    projectRoot, scope, model: model.service, baseline, maxGenerations: 1, proposeCandidate,
    runCandidate() { return {}; },
    evaluateCandidate() { return { passed: true }; },
    evaluateHoldout() { return { passed: true }; },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.budget.activeInFlight, 1);
  assert.equal(result.budget.unsettledTerminal, 0);
  await ledger.settle({ key: other, usd: 0, usage });
});

test("RSI 支持定量不回退门禁、严格提升检查与失败诊断证据有界回传", async (t) => {
  const { projectRoot, scope } = await fixture(t);
  const noRequests = createFakeModel([]);
  const seenFeedback = [];
  const hugeEvidence = "失败细节：".repeat(600);
  const result = await runRsi({
    projectRoot, scope, model: noRequests.service,
    baseline: { prompt: "v0" },
    baselineScores: { main: 8, holdout: 3 },
    requireStrictImprovement: true,
    maxFeedbackEvidenceChars: 120,
    maxGenerations: 3,
    proposeCandidate({ baseline, history, lastRejected }, { generation }) {
      seenFeedback.push({ generation, baseline, historyLen: history.length, lastRejected });
      return { prompt: `v${generation}` };
    },
    runCandidate({ candidate }) { return { delivered: candidate.prompt }; },
    evaluateCandidate(_, { generation }) {
      // Gen1: 留出回退 3->2；Gen2: 平局无严格提升；Gen3: 主评提升且留出不回退 -> 采纳。
      return { passed: true, score: generation === 3 ? 9 : 8, evidence: generation === 1 ? hugeEvidence : "ok" };
    },
    evaluateHoldout(_, { generation }) {
      return { passed: true, score: generation === 1 ? 2 : 3, evidence: generation === 1 ? "留出账单缺失字段" : "3/3" };
    },
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(result.generations.map(g => [g.generation, g.status, g.reason ?? null]), [
    [1, "rejected", "holdout_regression"],
    [2, "rejected", "no_improvement"],
    [3, "accepted", null],
  ]);
  assert.deepEqual(result.baseline, { prompt: "v3" });
  assert.equal(seenFeedback[1].lastRejected.reason, "holdout_regression");
  assert.match(seenFeedback[1].lastRejected.main.evidence, /已截断/);
  assert.equal(seenFeedback[1].lastRejected.holdout.evidence, "留出账单缺失字段");
  assert.equal(seenFeedback[2].lastRejected.reason, "no_improvement");
  assert.equal(seenFeedback[2].historyLen, 2);
});

test("Meta-RSI 配对对比 self-modifying 与 fixed-improver，并白盒记录每代实际读到的改进器策略全文与哈希", async (t) => {
  const initialPolicy = "初代改进策略：只修表面文案。";
  const gen1Policy = "第一代修订策略：先定位失败聚类，再同时校验边界样本。";
  const badGen2Policy = "会引发留出回退的激进策略。";

  await t.test("self-modifying", async (st) => {
    const selfFix = await fixture(st);
    const selfReadPolicies = [];
    const selfRes = await runMetaRsi({
      projectRoot: selfFix.projectRoot, scope: selfFix.scope, model: createFakeModel([]).service,
      mode: "self-modifying",
      baselineTarget: { version: 0 },
      initialImproverPolicy: initialPolicy,
      baselineScores: { main: 3, holdout: 3 },
      maxGenerations: 3,
      proposeTarget({ improverPolicy, improverPolicyHash }, { generation }) {
        selfReadPolicies.push({ generation, improverPolicy, improverPolicyHash });
        return { version: generation };
      },
      proposeImproverPolicy(_, { generation }) {
        if (generation === 1) return gen1Policy;
        if (generation === 2) return badGen2Policy;
        return `${gen1Policy}（最终巩固）`;
      },
      runCandidate({ candidate }) { return { targetVersion: candidate.target.version }; },
      evaluateCandidate() { return { passed: true, score: 4 }; },
      evaluateHoldout(_, { generation }) {
        return { passed: generation !== 2, score: generation === 2 ? 2 : 3 };
      },
    });
    assert.equal(selfRes.status, "completed");
    assert.deepEqual(selfRes.generations.map(g => g.status), ["accepted", "rejected", "accepted"]);
    assert.equal(selfReadPolicies[0].improverPolicy, initialPolicy);
    assert.equal(selfReadPolicies[1].improverPolicy, gen1Policy);
    assert.equal(selfReadPolicies[2].improverPolicy, gen1Policy);
    assert.equal(selfRes.baseline.policyGeneration, 3);

    const policyEvents = (await selfFix.log()).filter(e => e.eventType === "meta-rsi-policy-read");
    assert.equal(policyEvents.length, 3);
    assert.equal(policyEvents[1].improverPolicy, gen1Policy);
    assert.equal(policyEvents[1].improverPolicyHash, selfRes.generations[0].candidate.improverPolicyHash);
    assert.equal(policyEvents[1].improverPolicyBytes, Buffer.byteLength(gen1Policy, "utf8"));
  });

  await t.test("fixed-improver", async (st) => {
    const fixedFix = await fixture(st);
    const fixedReadPolicies = [];
    const fixedRes = await runMetaRsi({
      projectRoot: fixedFix.projectRoot, scope: fixedFix.scope, model: createFakeModel([]).service,
      mode: "fixed-improver",
      baselineTarget: { version: 0 },
      initialImproverPolicy: initialPolicy,
      maxGenerations: 2,
      proposeTarget({ improverPolicy }, { generation }) {
        fixedReadPolicies.push({ generation, improverPolicy });
        return { version: generation };
      },
      runCandidate({ candidate }) { return { targetVersion: candidate.target.version }; },
      evaluateCandidate() { return { passed: true, score: 4 }; },
      evaluateHoldout() { return { passed: true, score: 3 }; },
    });
    assert.equal(fixedRes.status, "completed");
    assert.deepEqual(fixedReadPolicies.map(p => p.improverPolicy), [initialPolicy, initialPolicy]);
    assert.equal(fixedRes.baseline.improverPolicy, initialPolicy);
    assert.equal(fixedRes.baseline.policyGeneration, 0);
  });
});
