import assert from "node:assert/strict";
import test from "node:test";
import { BudgetLedgerToken, SessionToken } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { assistantReply } from "../../test-kit/src/index.ts";
import {
  TaskBudgetLimitError,
  budgetLedgerPlugin,
  computeBudgetCost,
  createBudgetLedger,
  formatUsage,
  parseBudgetPolicy,
  summarizeUsage,
} from "../dist/index.js";

const rates = { input: 2, output: 4, cacheRead: 0.5, cacheWrite: 1 };
const zeroRates = { input: 0, output: 0, cacheRead: 0, explicitZero: true };
const policy = {
  maxRequests: 3,
  maxUsd: 1,
  maxOutputTokens: 80,
  ratesByModel: { "provider-a/model-a": rates, "provider-b/model-b": zeroRates },
  rateSource: "测试目录",
  verifiedAt: "2026-11-30",
};
const usage = { input: 100, output: 20, cacheRead: 40, cacheWrite: 10 };
const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function key(callId) {
  return {
    rootTaskId: "root",
    sessionId: "session",
    runId: `subagent-${callId}`,
    callId,
    parentCallId: "parent",
    role: "subagent",
    modelKey: "provider-a/model-a",
  };
}

function reserve(ledger, callId, usd = 0.5) {
  return ledger.reserve({ key: key(callId), inputTokens: 200, outputTokens: 50, usd });
}

test("任务预算支持跨 provider 模型费率，并区分缓存写入与显式零费率", () => {
  const parsed = parseBudgetPolicy(policy);
  assert.deepEqual(parsed, policy);
  assert.equal(computeBudgetCost(parsed.ratesByModel["provider-a/model-a"], usage), 0.00031);
  assert.equal(computeBudgetCost(parsed.ratesByModel["provider-b/model-b"], usage), 0);
  assert.equal(computeBudgetCost({ ...zeroRates, explicitZero: false }, usage), undefined);
  assert.equal(computeBudgetCost(undefined, usage), undefined);
  assert.equal(computeBudgetCost({ ...rates, cacheWrite: undefined }, usage), undefined);
  assert.equal(computeBudgetCost({ ...rates, cacheWrite: undefined }, { ...usage, cacheWrite: 0 }), 0.0003);
  assert.throws(() => parseBudgetPolicy({ ...policy, ratesByModel: { missing: { ...zeroRates, explicitZero: false } } }), /explicitZero/);
  assert.throws(() => parseBudgetPolicy({ ...policy, ratesByModel: { inconsistent: { ...rates, explicitZero: true } } }), /explicitZero/);
});

test("B6 并行子 Agent 共享一个额度，预留写入与限额检查按单队列完成", async () => {
  const records = [];
  const firstWrite = Promise.withResolvers();
  const continueWrite = Promise.withResolvers();
  const ledger = createBudgetLedger({
    policy,
    async persist(record) {
      if (record.key.callId === "one" && record.type === "budget-reservation") {
        firstWrite.resolve();
        await continueWrite.promise;
      }
      records.push(record);
    },
  });
  const parallel = Promise.allSettled([reserve(ledger, "one"), reserve(ledger, "two"), reserve(ledger, "three", 0.25)]);
  await firstWrite.promise;
  assert.equal(records.length, 0);
  assert.equal(ledger.state().requests, 0);
  continueWrite.resolve();
  const [first, second, third] = await parallel;
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "fulfilled");
  assert.equal(third.status, "rejected");
  assert.ok(third.reason instanceof TaskBudgetLimitError);
  assert.match(third.reason.message, /task_budget_usd/);
  assert.deepEqual(records.map((record) => record.key.callId), ["one", "two"]);
  assert.deepEqual(ledger.state(), {
    requests: 2, activeInFlight: 2, unsettledTerminal: 0, reservedUsd: 1,
    settledUsd: 0, occupiedUsd: 1, overrun: false, frozen: false,
  });
  await ledger.settle({ key: key("one"), usage, usd: 0.25 });
  await reserve(ledger, "three", 0.25);
  await assert.rejects(reserve(ledger, "four", 0), /task_budget_requests/);
  assert.equal(ledger.state().activeInFlight, 2);
});

test("终态未结算保留占用并冻结后续请求，重放可恢复冻结与既有结算", async () => {
  const records = [];
  const ledger = createBudgetLedger({ policy, persist: (record) => records.push(record) });
  await Promise.all([reserve(ledger, "gone"), reserve(ledger, "ongoing")]);
  await ledger.markUnsettled(key("gone"), "连接中断，响应未确认");
  await assert.rejects(reserve(ledger, "new", 0), /task_budget_unsettled/);
  await ledger.settle({ key: key("ongoing"), usage, usd: 0.25, apiUsd: 0.375 });
  assert.deepEqual(ledger.state(), {
    requests: 2, activeInFlight: 0, unsettledTerminal: 1, reservedUsd: 0.5,
    settledUsd: 0.375, occupiedUsd: 0.875, overrun: false, frozen: true,
  });
  assert.equal(records.at(-1).apiUsd, 0.375);
  const restored = createBudgetLedger({ policy, initialRecords: records });
  assert.deepEqual(restored.state(), ledger.state());
  await assert.rejects(reserve(restored, "new", 0), /task_budget_unsettled/);
});

test("同一会话的不同根任务各有独立的费额、请求额度和冻结状态，重放后仍隔离", async () => {
  const records = [];
  const limits = { ...policy, maxRequests: 2 };
  const ledger = createBudgetLedger({ policy: limits, persist: (record) => records.push(record) });
  const reserveFor = (ledger, rootTaskId, callId, usd) => ledger.reserve({
    key: { ...key(callId), rootTaskId }, inputTokens: 200, outputTokens: 50, usd,
  });
  const a = await reserveFor(ledger, "a", "lead", 0.75);
  await ledger.settle({ key: a.key, usage, usd: 0.75 });
  await assert.rejects(reserveFor(ledger, "a", "child", 0.5), /task_budget_usd/);
  const child = await reserveFor(ledger, "a", "child", 0.25);
  await assert.rejects(reserveFor(ledger, "a", "resume", 0), /task_budget_requests/);
  await ledger.markUnsettled(child.key, "响应未确认");

  const b = await reserveFor(ledger, "b", "lead", 1);
  await ledger.settle({ key: b.key, usage, usd: 1 });
  assert.deepEqual(ledger.state("a"), {
    requests: 2, activeInFlight: 0, unsettledTerminal: 1, reservedUsd: 0.25,
    settledUsd: 0.75, occupiedUsd: 1, overrun: false, frozen: true,
  });
  assert.deepEqual(ledger.state("b"), {
    requests: 1, activeInFlight: 0, unsettledTerminal: 0, reservedUsd: 0,
    settledUsd: 1, occupiedUsd: 1, overrun: false, frozen: false,
  });
  assert.equal(ledger.state().occupiedUsd, 2);
  assert.equal(ledger.state().overrun, false);

  const restored = createBudgetLedger({ policy: limits, initialRecords: records });
  assert.deepEqual(["a", "b", "new"].map(root => restored.remainingRequests(root)), [0, 1, 2]);
  for (const rootTaskId of [undefined, "a", "b"]) {
    assert.deepEqual(restored.state(rootTaskId), ledger.state(rootTaskId));
  }
  await assert.rejects(reserveFor(restored, "a", "resume", 0), /task_budget_unsettled/);
  await reserveFor(restored, "b", "child", 0);
  await assert.rejects(reserveFor(restored, "b", "next", 0), /task_budget_requests/);
  await reserveFor(restored, "c", "lead", 1);
});

test("结算超过单次费额或预留 token 时冻结后续请求", async () => {
  for (const settlement of [
    { usage, usd: 0.5, apiUsd: 0.75 },
    { usage: { ...usage, cacheWrite: 61 }, usd: 0.5 },
    { usage: { ...usage, output: 51 }, usd: 0.5 },
  ]) {
    const ledger = createBudgetLedger({ policy });
    await reserve(ledger, "overrun");
    await ledger.settle({ key: key("overrun"), ...settlement });
    assert.equal(ledger.state().overrun, true);
    assert.equal(ledger.state().frozen, true);
    await assert.rejects(reserve(ledger, "after", 0), /task_budget_overrun/);
  }
});

test("预算插件可独立启动或显式接入 Session 持久化", async (t) => {
  const standalone = await boot([budgetLedgerPlugin(policy)]);
  t.after(() => standalone.close());
  await reserve(standalone.get(BudgetLedgerToken), "memory");

  const records = [];
  const plugins = [
    {
      name: "session",
      requires: [],
      setup(ctx) {
        ctx.provide(SessionToken, {
          records: () => [...records],
          async appendBudget(record) { records.push(record); return record; },
        });
      },
    },
    budgetLedgerPlugin(policy, { useSession: true }),
  ];
  const first = await boot(plugins);
  await reserve(first.get(BudgetLedgerToken), "persisted");
  await first.close();
  const reopened = await boot(plugins);
  t.after(() => reopened.close());
  assert.equal(records.length, 1);
  assert.equal(reopened.get(BudgetLedgerToken).state().unsettledTerminal, 1);
  await assert.rejects(reserve(reopened.get(BudgetLedgerToken), "new"), /task_budget_unsettled/);
});

test("主响应与辅助响应按七种模型角色汇总，费用和 token 独立计量", async () => {
  const records = [{ type: "configuration", budgetPolicy: policy }];
  const ledger = createBudgetLedger({ policy, persist: (record) => records.push(record) });
  await reserve(ledger, "budgeted");
  await ledger.settle({ key: key("budgeted"), usage, usd: 0.25 });
  const request = (role, callId, runId = "main") => ({ type: "request", role, runId, callId });
  const aux = (role, callId, response, runId = "main") => ({ type: "aux-response", role, runId, callId, response });
  const message = (runId, response) => ({ type: "message", runId, message: response });
  records.push(
    request("lead", "lead1"),
    request("router", "router1"),
    message("main", assistantReply({ usage: zeroUsage, metering: { tokens: "unknown", cost: "api-reported", totalCost: 0 } })),
    aux("router", "router1", assistantReply({ usage, metering: { tokens: "reported", cost: "catalog-estimate", totalCost: 0.125 } })),
    request("subagent", "lead1", "child"),
    message("child", assistantReply({ usage, metering: { tokens: "reported", cost: "unknown", totalCost: 0 } })),
    request("judge", "judge1"),
    aux("judge", "judge1", assistantReply({ usage, metering: { tokens: "reported", cost: "explicit-zero", totalCost: 0 } })),
    request("vision", "vision1"),
    aux("vision", "vision1", assistantReply({ usage: zeroUsage, metering: { tokens: "unknown", cost: "unknown" } })),
    request("compact", "compact1"),
    aux("compact", "compact1", assistantReply({ usage, metering: { tokens: "reported", cost: "api-reported", totalCost: 0.25 } })),
    request("evolution", "evolution1"),
    { ...aux("evolution", "evolution1", undefined), error: "failed" },
  );

  const summary = summarizeUsage(records);
  assert.deepEqual(Object.keys(summary.roles), ["lead", "subagent", "compact", "vision", "router", "judge", "evolution"]);
  for (const role of Object.values(summary.roles)) assert.equal(role.requests, 1);
  assert.equal(summary.roles.lead.responses, 1);
  assert.equal(summary.roles.lead.apiUsd, 0);
  assert.equal(summary.roles.lead.unknownUsage, 1);
  assert.equal(summary.roles.lead.explicitZeroCalls, 0);
  assert.deepEqual(summary.roles.subagent.tokens, usage);
  assert.equal(summary.roles.subagent.unknownUsage, 0);
  assert.equal(summary.roles.subagent.apiUsd, null);
  assert.equal(summary.roles.subagent.unknownCost, 1);
  assert.equal(summary.roles.router.catalogUsd, 0.125);
  assert.equal(summary.roles.judge.explicitZeroCalls, 1);
  assert.equal(summary.roles.judge.unknownCost, 0);
  assert.equal(summary.roles.vision.unknownUsage, 1);
  assert.equal(summary.roles.vision.unknownCost, 1);
  assert.equal(summary.roles.compact.apiUsd, 0.25);
  assert.equal(summary.roles.evolution.responses, 0);
  assert.equal(summary.roles.evolution.unansweredRequests, 1);
  assert.equal(summary.roles.evolution.unknownCost, 1);
  assert.equal(summary.budget.occupiedUsd, 0.25);
  assert.equal(summary.budget.maxUsd, 1);
  assert.match(formatUsage(summary), /任务预算/);
  assert.match(formatUsage(summary), /目录估算 \$0\.12500000/);
  assert.match(formatUsage(summary), /显式零费率 1 次/);
});

test("美元预算按十进制精确累计比较，允许刚好等于上限的合法预留且不误判 overrun", async () => {
  const exactPolicy = { ...policy, maxRequests: 4, maxUsd: 0.3 };
  const records = [{ type: "configuration", budgetPolicy: exactPolicy }];
  const ledger = createBudgetLedger({ policy: exactPolicy, persist: (record) => records.push(record) });
  const exactKey = (callId) => ({ ...key(callId), rootTaskId: "exact" });
  await ledger.reserve({ key: exactKey("first"), inputTokens: 200, outputTokens: 50, usd: 0.1 });
  await ledger.settle({ key: exactKey("first"), usage, usd: 0.1 });
  await ledger.reserve({ key: exactKey("second"), inputTokens: 200, outputTokens: 50, usd: 0.2 });
  await ledger.settle({ key: exactKey("second"), usage, usd: 0.2 });
  assert.equal(ledger.state("exact").occupiedUsd, 0.3);
  assert.equal(ledger.state("exact").overrun, false);
  assert.equal(ledger.state("exact").frozen, false);
  await assert.rejects(
    ledger.reserve({ key: exactKey("third"), inputTokens: 200, outputTokens: 50, usd: 0.000001 }),
    /task_budget_usd/,
  );
  const summary = summarizeUsage(records);
  assert.equal(summary.budget.occupiedUsd, 0.3);
  assert.equal(summary.budget.overrun, false);
});

test("/usage 面对多根任务时单列会话累计并分别展示各根任务用量与上限", async () => {
  const singleCapPolicy = { ...policy, maxRequests: 1, maxUsd: 0.3 };
  const records = [{ type: "configuration", budgetPolicy: singleCapPolicy }];
  const ledger = createBudgetLedger({ policy: singleCapPolicy, persist: (record) => records.push(record) });
  for (const rootTaskId of ["root-1", "root-2"]) {
    const callKey = { ...key(`call-${rootTaskId}`), rootTaskId };
    await ledger.reserve({ key: callKey, inputTokens: 200, outputTokens: 50, usd: 0.1 });
    await ledger.settle({ key: callKey, usage, usd: 0.1 });
  }
  const summary = summarizeUsage(records);
  assert.equal(summary.budget.requests, 2);
  assert.equal(summary.budget.roots["root-1"].requests, 1);
  assert.equal(summary.budget.roots["root-2"].requests, 1);
  assert.equal(summary.budget.roots["root-1"].occupiedUsd, 0.1);
  const formatted = formatUsage(summary);
  assert.doesNotMatch(formatted, /2\/1/);
  assert.match(formatted, /会话累计，2 个根任务；单根任务上限 1 次 \/ \$0\.30000000/);
  assert.match(formatted, /根任务 root-1 · 已预留 1\/1 次，占用 \$0\.10000000\/\$0\.30000000/);
  assert.match(formatted, /根任务 root-2 · 已预留 1\/1 次，占用 \$0\.10000000\/\$0\.30000000/);

  // 仅一个根任务有未结算终态调用时，冻结提示须明确限定到该根任务并提示其余根任务可继续。
  const partialPolicy = { ...policy, maxRequests: 2, maxUsd: 1 };
  const partialRecords = [{ type: "configuration", budgetPolicy: partialPolicy }];
  const partialLedger = createBudgetLedger({ policy: partialPolicy, persist: (record) => partialRecords.push(record) });
  await partialLedger.reserve({ key: { ...key("pending-a"), rootTaskId: "A" }, inputTokens: 200, outputTokens: 50, usd: 0.1 });
  partialLedger.markUnsettled({ ...key("pending-a"), rootTaskId: "A" }, "transport");
  await partialLedger.reserve({ key: { ...key("done-b"), rootTaskId: "B" }, inputTokens: 200, outputTokens: 50, usd: 0.1 });
  await partialLedger.settle({ key: { ...key("done-b"), rootTaskId: "B" }, usage, usd: 0.1 });
  assert.equal(partialLedger.remainingRequests("A"), 0);
  assert.equal(partialLedger.remainingRequests("B"), 1);
  const partialFormatted = formatUsage(summarizeUsage(partialRecords));
  assert.match(partialFormatted, /根任务 A 预算已冻结（仍有终态调用待确认），其余根任务仍可按各自额度继续/);
  assert.doesNotMatch(partialFormatted, /\n预算已冻结，仍有终态调用待确认/);

  // 旧日志缺失 metering.cache 时，正数 cacheWrite 同样作为缓存计量证据，避免首轮写入被误排。
  const legacyWriteSummary = summarizeUsage([
    { type: "run-start", runId: "legacy", rootTaskId: "legacy", kind: "task", timestamp: 1 },
    { type: "message", id: "m1", runId: "legacy", timestamp: 2, message: {
      role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: 2,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 50 },
      metering: { tokens: "reported", cost: "unknown" },
    } },
  ]);
  assert.deepEqual(legacyWriteSummary.roles.lead.cacheUsage, { input: 10, cacheRead: 0, cacheWrite: 50, unreported: 0 });
});
