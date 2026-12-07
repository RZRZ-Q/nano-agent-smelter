import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Script } from "node:vm";
import { hashPayload, projectContext, readSessionLog } from "@smelter/core";
import { assistantReply, tempProject } from "@smelter/test-kit";
import { analyzeSessionLogFile, analyzeSessionLogText, createInspectServer } from "../dist/index.js";

const exec = promisify(execFile);
const main = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const encode = records => records.map(record => JSON.stringify(record) + "\n").join("");
const configuration = {
  type: "configuration", revision: 1, model: { provider: "fake", id: "offline" },
  systemPrompt: "规则🙂X", sources: [], tools: [], plugins: [],
};
const system = { role: "system", content: configuration.systemPrompt, timestamp: 1 };
const goal = { role: "user", content: "目标🙂X，保留原文", timestamp: 2 };
const header = (project, version) => ({
  type: "session", version, cwd: project.cwd, sessionId: `fixture-v${version}`,
  createdAt: "2026-11-01T00:00:00.000Z",
  ...(version === 2 ? { profile: "source-report-v1" } : {}),
});
const message = (runId, item) => ({ type: "message", runId, message: item });
const request = (runId, index, messages, fields = {}) => ({
  type: "request", runId, index, configuration: 1, contextHooks: [], messages, ...fields,
});
const end = (runId, modelRequests, fields = {}) => ({
  type: "run-end", result: { runId, modelRequests, status: "completed", ...fields },
});

function legacyReply(input, cacheRead, options = {}) {
  const { metering: _metering, ...response } = assistantReply({
    ...options, timestamp: options.timestamp ?? 3, usage: { input, cacheRead, output: 0 },
  });
  return {
    ...response, api: "openai-completions", usage: {
      ...response.usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

async function writeSessionLog(project, version, records, directory = project.sessionsDir) {
  const path = join(directory, `fixture-v${version}.jsonl`);
  await writeFile(path, encode([header(project, version), ...records]));
  return path;
}

async function writeCrashSessionLog(project, directory) {
  const failed = "skill-failure";
  const crashed = "crash";
  const errorMessage = "B18 显式 Skill 加载失败：missing/SKILL.md";
  const pending = legacyReply(0, 0, {
    stopReason: "toolUse", content: [{ type: "toolCall", id: "crash-read", name: "read", arguments: { path: "notes.txt" } }],
  });
  return writeSessionLog(project, 1, [
    configuration, message(failed, goal), request(failed, 1, [system, goal]),
    message(failed, legacyReply(0, 0, { stopReason: "error", errorMessage, content: [] })),
    end(failed, 1, { status: "failed", reason: errorMessage }),
    message(crashed, goal), request(crashed, 1, [system, goal]), message(crashed, pending),
    request(crashed, 2, [system, goal, pending]),
  ], directory);
}

test("v1 保留 B18 失败、异常中止的开放 run 和未闭合工具调用", async t => {
  const project = await tempProject(t);
  const path = await writeCrashSessionLog(project);
  const original = await readFile(path);
  const report = await analyzeSessionLogFile(path);

  assert.equal(report.meta.version, 1);
  assert.equal(report.meta.isLegacy, true);
  assert.deepEqual(report.meta.runs.map(({ runId, status, open }) => [runId, status, open]), [
    ["skill-failure", "failed", false], ["crash", "open", true],
  ]);
  assert.match(report.meta.runs[0].reason, /B18 显式 Skill 加载失败/);
  assert.match(report.contextView.snapshot.messages[1].errorMessage, /B18 显式 Skill 加载失败/);
  assert.deepEqual(report.lifecycle.orphanToolCalls.map(({ runId, callId, toolName }) => [runId, callId, toolName]), [
    ["crash", "crash-read", "read"],
  ]);
  assert.equal(report.usage.roles.lead.unansweredRequests, 1);
  assert.equal(report.usage.roles.lead.apiUsd, null);
  assert.equal(report.usage.roles.lead.explicitZeroCalls, 0);
  assert.deepEqual(await readFile(path), original);
});

test("v2 source-report-v1 可检查带引用的限制日志", async t => {
  const project = await tempProject(t);
  const runId = "restricted";
  const source = {
    kind: "source", id: "source", label: "示例", path: "source.txt", hash: "source-digest",
    startLine: 5, text: "限定来源第一行\n第二行", allowedSinks: ["report"], allowedProcessors: ["cpu"],
  };
  const data = {
    kind: "analysis", id: "analysis", stepId: "evidence", parents: [source.id], sources: [source.id],
    allowedSinks: ["report"], allowedProcessors: ["cpu"], request: { runId, index: 1 },
    report: { title: "来源报告", findings: [{ text: "引用第一行", citations: [{ sourceId: source.id, startLine: 5, endLine: 5 }] }] },
  };
  const path = await writeSessionLog(project, 2, [
    { ...configuration, sourceReport: { manifestHash: "manifest", processor: "cpu" } },
    message(runId, goal), { type: "source-report", runId, data: source },
    request(runId, 1, [system, goal], { purpose: "analyze", stepId: "evidence" }),
    message(runId, legacyReply(5, 2)), { type: "source-report", runId, data }, end(runId, 1),
  ]);
  const report = await analyzeSessionLogFile(path);

  assert.equal(report.meta.version, 2);
  assert.equal(report.meta.profile, "source-report-v1");
  assert.equal(report.meta.isLegacy, true);
  assert.equal(report.meta.runs[0].status, "completed");
  assert.equal(report.meta.recordCount, 8);
});

test("v3 比较追加、历史改写和实际系统消息改写，并汇总已知缓存命中", async t => {
  const project = await tempProject(t);
  const runId = "legacy";
  const first = legacyReply(7037, 2963);
  const second = legacyReply(472, 19528, { timestamp: 4 });
  const zero = legacyReply(0, 0, { timestamp: 5 });
  const renamedGoal = { timestamp: goal.timestamp, role: goal.role, content: "目标🙃Y，保留原文" };
  const changedPrompt = { ...configuration, revision: 2, systemPrompt: "规则🙂Y" };
  const evolution = [{ id: "revision-a", path: "skill/SKILL.md", hash: "a".repeat(64), name: "fixture-skill", description: "演化版本" }];
  const path = await writeSessionLog(project, 3, [
    { ...configuration, evolution }, { type: "run-start", runId, kind: "task" }, message(runId, goal),
    request(runId, 1, [system, goal]), message(runId, first),
    request(runId, 2, [system, { timestamp: goal.timestamp, role: goal.role, content: goal.content }, first]), message(runId, second),
    request(runId, 3, [system, renamedGoal, first]), message(runId, zero), end(runId, 3),
    { ...changedPrompt, evolution }, { type: "run-start", runId: "next", kind: "task" }, message("next", goal),
    request("next", 1, [{ ...system, content: changedPrompt.systemPrompt }, renamedGoal, first], { configuration: 2 }),
    end("next", 1),
  ]);
  const report = await analyzeSessionLogFile(path);

  assert.equal(report.meta.version, 3);
  assert.deepEqual(report.evolution.configurations.map(item => [item.revision, item.evolution]), [[1, evolution], [2, evolution]]);
  const { points, overallCacheHitRatio, totalInput, totalCacheRead, totalCacheWrite, skippedUnknownUsage } = report.cacheCurve;
  assert.deepEqual(points.map(point => (100 * point.cacheHitRatio).toFixed(2)), ["29.63", "97.64"]);
  assert.equal(totalInput, 7_509);
  assert.equal(totalCacheRead, 22_491);
  assert.equal(totalCacheWrite, 0);
  assert.equal(overallCacheHitRatio, 22_491 / 30_000);
  assert.equal(skippedUnknownUsage, 1);
  assert.equal(report.usage.roles.lead.unansweredRequests, 1);

  const [append, history, prompt] = report.prefixDiffs;
  const fixed = JSON.stringify({ content: system.content, role: system.role, timestamp: system.timestamp }) + "\n";
  const oldPrefix = fixed + JSON.stringify({ content: goal.content, role: goal.role, timestamp: goal.timestamp }) + "\n";
  assert.equal(append.before.index, 1);
  assert.equal(append.after.index, 2);
  assert.equal(append.prefixReuseRatio, 1);
  assert.equal(append.sharedPrefixBytes, Buffer.byteLength(oldPrefix));
  assert.equal(append.firstDivergenceOffset, null);
  assert.equal(append.divergedMessageIndex, null);
  assert.equal(append.beforeSnippet, "");
  assert.equal(append.afterSnippet, "");

  assert.equal(history.firstDivergenceOffset, Buffer.byteLength(fixed + '{"content":"目标') + 3);
  assert.equal(history.divergedMessageIndex, 1);
  assert.match(history.beforeSnippet, /目标🙂X/);
  assert.match(history.afterSnippet, /目标🙃Y/);
  assert.equal(history.beforeSnippet.slice(history.beforeSnippetOffset, history.beforeSnippetOffset + 2), "🙂");
  assert.equal(history.afterSnippet.slice(history.afterSnippetOffset, history.afterSnippetOffset + 2), "🙃");
  assert.equal(history.sharedPrefixBytes, history.firstDivergenceOffset);

  assert.equal(prompt.firstDivergenceOffset, Buffer.byteLength('{"content":"规则🙂'));
  assert.equal(prompt.divergedMessageIndex, 0);
  assert.match(prompt.beforeSnippet, /规则🙂X/);
  assert.match(prompt.afterSnippet, /规则🙂Y/);
  assert.equal(prompt.beforeSnippet[prompt.beforeSnippetOffset], "X");
  assert.equal(prompt.afterSnippet[prompt.afterSnippetOffset], "Y");
  assert.equal(prompt.after.configuration, 2);
});

test("v3 未标注的全零用量不产生缓存命中率或虚构免费账单", async t => {
  const project = await tempProject(t);
  const runId = "zero";
  const path = await writeSessionLog(project, 3, [
    configuration, { type: "run-start", runId, kind: "task" }, message(runId, goal),
    request(runId, 1, [system, goal]), message(runId, legacyReply(0, 0)), end(runId, 1),
  ]);
  const { cacheCurve, usage } = await analyzeSessionLogFile(path);

  assert.equal(cacheCurve.totalInput, 0);
  assert.equal(cacheCurve.totalCacheRead, 0);
  assert.equal(cacheCurve.totalCacheWrite, 0);
  assert.equal(cacheCurve.overallCacheHitRatio, null);
  assert.deepEqual(cacheCurve.points, []);
  assert.equal(cacheCurve.skippedUnknownUsage, 1);
  assert.equal(usage.roles.lead.apiUsd, null);
  assert.equal(usage.roles.lead.explicitZeroCalls, 0);
});

test("v3 缺少系统消息时用配置提示词补齐前缀", async t => {
  const project = await tempProject(t);
  const runId = "legacy-without-system";
  const response = legacyReply(5, 2);
  const configuredSystem = { ...system, timestamp: 0 };
  const path = await writeSessionLog(project, 3, [
    configuration, { type: "run-start", runId, kind: "task" }, message(runId, goal),
    request(runId, 1, [goal]), message(runId, response),
    request(runId, 2, [configuredSystem, goal, response]), end(runId, 2),
  ]);
  const original = await readFile(path);
  const { prefixDiffs: [append] } = await analyzeSessionLogFile(path);

  const bytes = Buffer.byteLength(encode([configuredSystem, goal].map(({ content, role, timestamp }) => ({ content, role, timestamp }))));
  assert.equal(append.sharedPrefixBytes, bytes);
  assert.equal(append.prefixReuseRatio, 1);
  assert.equal(append.firstDivergenceOffset, null);
  assert.deepEqual(await readFile(path), original);
});

test("v4 前缀依据实际消息 blob，配置变动不制造分歧", async t => {
  const project = await tempProject(t);
  const changedSystem = { ...system, content: "规则🙂Y" };
  const blob = payload => ({
    type: "blob", kind: payload.role === "system" ? "system" : "message", hash: hashPayload(payload), payload,
  });
  const start = runId => ({ type: "run-start", runId, kind: "task", rootTaskId: runId, timestamp: 1 });
  const asked = (runId, index, revision, prompt) => request(runId, index, undefined, {
    callId: `${runId}-${index}`, role: "lead", configuration: revision, timestamp: index + 2,
    messageHashes: [prompt, goal].map(hashPayload),
  });
  const path = await writeSessionLog(project, 4, [
    configuration, blob(system), blob(goal), start("first"),
    { ...message("first", goal), id: "first-goal" },
    asked("first", 1, 1, system), end("first", 1),
    { ...configuration, revision: 2, systemPrompt: "只更新配置，原消息未变" }, start("second"),
    { ...message("second", goal), id: "second-goal" },
    asked("second", 1, 2, system), blob(changedSystem), asked("second", 2, 2, changedSystem), end("second", 2),
  ]);
  const { prefixDiffs: [configOnly, actual] } = await analyzeSessionLogFile(path);

  const bytes = Buffer.byteLength(encode([system, goal].map(({ content, role, timestamp }) => ({ content, role, timestamp }))));
  assert.equal(configOnly.before.configuration, 1);
  assert.equal(configOnly.after.configuration, 2);
  assert.equal(configOnly.sharedPrefixBytes, bytes);
  assert.equal(configOnly.prefixReuseRatio, 1);
  assert.equal(configOnly.firstDivergenceOffset, null);

  assert.equal(actual.before.configuration, actual.after.configuration);
  assert.equal(actual.firstDivergenceOffset, Buffer.byteLength('{"content":"规则🙂'));
  assert.equal(actual.divergedMessageIndex, 0);
  assert.equal(actual.beforeSnippet[actual.beforeSnippetOffset], "X");
  assert.equal(actual.afterSnippet[actual.afterSnippetOffset], "Y");
});

function v4Records(project) {
  const runId = "lead";
  const rootTaskId = "task";
  const childRunId = "worker";
  const childSessionId = "separate-session";
  const commit = (id, item) => ({ ...message(runId, item), id });
  const requested = (index, callId, role, messages) => ({
    type: "request", runId, index, configuration: 1, contextHooks: [], callId, role, timestamp: index + 2,
    messageHashes: messages.map(hashPayload),
  });
  const event = (owner, eventType, timestamp, payload, scoped = true) => ({
    type: "plugin-event", owner, schemaVersion: "1", ...(scoped ? { runId } : {}), eventType, payload, timestamp,
  });
  const oldReply = assistantReply({ text: "早期记录。".repeat(100), timestamp: 3, usage: { input: 0 } });
  const tail = assistantReply({ text: "仍在上下文的回答", timestamp: 4,
    usage: { input: 200, cacheRead: 400, cacheWrite: 600 }, metering: { tokens: "unknown", cost: "unknown" },
  });
  const summary = assistantReply({ text: "离线摘要", timestamp: 5, usage: { input: 20, cacheRead: 30, cacheWrite: 30 } });
  const args = { path: "report.txt", content: "待审核" };
  const checkpoint = {
    id: "approval", runId, callId: "write-call", toolName: "write", args, batchIndex: 1,
    hookOwner: "camel-guard", policyHash: "fixture-policy", reason: "需要审批", createdAt: 8,
  };
  const decision = { callId: checkpoint.callId, toolName: checkpoint.toolName };
  const toolUse = assistantReply({ timestamp: 7, stopReason: "toolUse",
    content: [
      { type: "toolCall", id: "read-call", name: "read", arguments: { path: "notes.txt" } },
      { type: "toolCall", id: checkpoint.callId, name: checkpoint.toolName, arguments: args },
    ],
    metering: { tokens: "reported", cache: "reported", cost: "api-reported", totalCost: 0.0015 },
  });
  const read = {
    role: "toolResult", toolCallId: "read-call", toolName: "read", timestamp: 8, isError: false,
    content: [{ type: "text", text: "读取成功" }],
  };
  const receipt = {
    callId: read.toolCallId, toolName: read.toolName, phase: "receipt", isError: false,
    value: { ref: `camel:${hashPayload([runId, read.toolCallId, read.timestamp, read.toolName])}`,
      label: { sources: ["notes.txt"], trust: "trusted", taintTags: [] } },
  };
  const denied = {
    role: "toolResult", toolCallId: checkpoint.callId, toolName: checkpoint.toolName, timestamp: 11, isError: true,
    content: [{ type: "text", text: "审批拒绝：审核未通过" }],
  };
  const modelKey = "fake/offline";
  const budgetPolicy = {
    maxRequests: 8, maxUsd: 0.02, maxOutputTokens: 120, ratesByModel: { [modelKey]: { input: 1, output: 1, cacheRead: 0.1 } },
    rateSource: "fixture", verifiedAt: "2026-11-01",
  };
  const leadKey = { rootTaskId, sessionId: "fixture-v4", runId, callId: "tool-turn", role: "lead", modelKey };
  const workerKey = { ...leadKey, sessionId: childSessionId, runId: childRunId, callId: "child-call", role: "subagent", parentCallId: "tool-turn" };
  const reserve = (key, timestamp) => ({ type: "budget-reservation", key, inputTokens: 150, outputTokens: 30, usd: 0.005, timestamp });
  const settle = (key, usd, timestamp) => ({
    type: "budget-settlement", key, usd, apiUsd: usd, timestamp, usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
  });
  const child = { attemptId: "attempt", childRunId, childSessionId, role: "worker" };
  const target = { kind: "program", name: "fixture-program" };
  const previousVersion = "00000000-0000-4000-8000-000000000001";
  const versionId = "00000000-0000-4000-8000-000000000002";
  const baseSelection = "a".repeat(64);
  const selectionHash = "b".repeat(64);
  const branch = { parentSessionId: "parent", forkAtCursor: 7, branch: "实验分支" };
  const compaction = { type: "compaction", runId, callId: "compact", reason: "auto", fromMessage: 0, firstRetainedMessage: 2,
    preservedUserMessage: 0, tokensBefore: 400, tokensAfter: 92, summary: "离线摘要", timestamp: 5 };
  const active = projectContext([goal, oldReply, tail], compaction);
  const blobs = [system, goal, oldReply, tail, active[0]].map(payload => ({
    type: "blob", hash: hashPayload(payload), payload, kind: payload.role === "system" ? "system" : "message",
  }));
  return [
    { ...header(project, 4), ...branch }, { ...configuration, budgetPolicy },
    { type: "run-start", runId, kind: "task", rootTaskId, timestamp: 1 }, commit("goal", goal),
    ...blobs.slice(0, 2), requested(1, "first", "lead", [system, goal]), commit("old", oldReply),
    blobs[2], requested(2, "second", "lead", [system, goal, oldReply]), commit("tail", tail),
    blobs[3], requested(3, "compact", "compact", [system, goal, oldReply, tail]),
    { type: "aux-response", runId, callId: "compact", role: "compact", response: summary, timestamp: 5 },
    compaction, blobs[4], requested(4, "tool-turn", "lead", [system, ...active]),
    reserve(leadKey, 6), commit("use", toolUse), settle(leadKey, 0.0015, 7),
    commit("read", read), event("camel-guard", "camel-receipt", 8, receipt),
    event("camel-guard", "camel-intent", 8, { ...decision, phase: "intent", decision: "checkpoint", refs: [] }),
    { type: "checkpoint", action: "suspended", checkpoint }, end(runId, 4, { status: "suspended", checkpoint }),
    { type: "checkpoint", action: "rejected", checkpoint, decidedAt: 9, decidedBy: "reviewer", reason: "审核未通过" },
    event("camel-guard", "camel-denied", 10, { ...decision, phase: "denied", reason: "审核未通过" }), commit("denied", denied),
    event("subagent", "subagent-start", 12, { ...child, status: "started", turns: 0, summary: "" }),
    reserve(workerKey, 13), settle(workerKey, 0.0025, 14),
    event("subagent", "subagent-end", 15, { ...child, status: "completed", turns: 1, summary: "子任务完成" }),
    event("forge", "evolution-proposed", 16, { ...target, versionId, baseSelection, versionHash: "d".repeat(64),
      provenance: { sourceSessionId: "fixture-v4", sourceRunId: runId, responseHash: "e".repeat(64) } }),
    event("forge", "evolution-accepted", 17, { ...target, versionId, baseSelection, selectionHash }, false),
    event("evolution", "program-skill-fallback", 18, { kind: "program-skill-fallback", name: target.name, versionId,
      status: "degraded", reason: "连续失败达到阈值" }),
    event("forge", "evolution-rolled-back", 19, { ...target, versionId: previousVersion,
      baseSelection: selectionHash, selectionHash: "c".repeat(64) }, false),
    end(runId, 4),
  ];
}

test("缓存明细缺失的已计量回复在趋势图留空，也不稀释已知命中率", async t => {
  const project = await tempProject(t);
  for (const cache of [undefined, "unknown", "reported"]) {
    const records = v4Records(project);
    const response = records.find(record => record.type === "message" && record.id === "use").message;
    if (cache === undefined) delete response.metering.cache;
    else response.metering.cache = cache;
    const report = analyzeSessionLogText(encode(records));
    const known = cache === "reported";
    assert.equal(report.cacheCurve.points.at(-1).cacheHitRatio, known ? 0 : null);
    assert.equal(report.cacheCurve.unreportedCache, known ? 0 : 1);
    assert.equal(report.cacheCurve.overallCacheHitRatio, 30 / (known ? 180 : 80));
    assert.equal(report.usage.roles.lead.tokens.input, 100);
  }
});

test("v4 解引用去重 blob，保留压缩上下文、治理、子代理、演化和预算", async t => {
  const project = await tempProject(t);
  const records = v4Records(project);
  const path = join(project.sessionsDir, "fixture-v4.jsonl");
  await writeFile(path, encode(records));
  const report = await analyzeSessionLogFile(path);

  assert.equal(report.meta.version, 4);
  assert.equal(report.meta.isLegacy, false);
  assert.equal(report.meta.parentSessionId, "parent");
  assert.equal(report.meta.forkAtCursor, 7);
  assert.equal(report.meta.branch, "实验分支");
  const saved = await readSessionLog(path);
  const blobs = saved.records.filter(record => record.type === "blob").map(record => record.hash);
  const requests = saved.records.filter(record => record.type === "request");
  assert.equal(blobs.length, 5);
  assert.equal(new Set(blobs).size, 5);
  assert.deepEqual(requests[0].messageHashes, requests[1].messageHashes.slice(0, 2));
  assert.equal(report.prefixDiffs.length, 2);
  assert.equal(report.prefixDiffs[0].before.role, "lead");
  assert.equal(report.prefixDiffs[0].after.role, "lead");
  assert.equal(report.prefixDiffs[0].prefixReuseRatio, 1);
  assert.equal(report.prefixDiffs[0].firstDivergenceOffset, null);
  assert.equal(report.prefixDiffs[1].before.index, 2);
  assert.equal(report.prefixDiffs[1].after.index, 4);
  assert.equal(report.prefixDiffs[1].before.role, "lead");
  assert.equal(report.prefixDiffs[1].after.role, "lead");

  assert.deepEqual(report.cacheCurve, {
    points: [
      { runId: "lead", callId: "first", requestIndex: 1, role: "lead", timestamp: 3, input: 0, cacheRead: 0, cacheWrite: 0, cacheHitRatio: null },
      { runId: "lead", callId: "compact", requestIndex: 3, role: "compact", timestamp: 5, input: 20, cacheRead: 30, cacheWrite: 30, cacheHitRatio: 30 / 80 },
      { runId: "lead", callId: "tool-turn", requestIndex: 4, role: "lead", timestamp: 7, input: 100, cacheRead: 0, cacheWrite: 0, cacheHitRatio: 0 },
    ],
    totalInput: 120, totalCacheRead: 30, totalCacheWrite: 30,
    overallCacheHitRatio: 30 / 180, skippedUnknownUsage: 1, unreportedCache: 0,
  });

  const { snapshot, activeContext, compactions } = report.contextView;
  assert.equal(snapshot.messageCount, 6);
  assert.match(snapshot.messages[1].content[0].text, /早期记录/);
  assert.equal(activeContext.messageCount, 6);
  assert.match(activeContext.messages[0].content, /离线摘要/);
  assert.deepEqual(activeContext.messages[1], goal);
  assert.deepEqual(activeContext.messages.slice(2), snapshot.messages.slice(2));
  assert.deepEqual(compactions[0].preservedMessageIndices, [0]);
  assert.equal(compactions[0].netReducedBytes, snapshot.bytes - activeContext.bytes);
  assert.ok(compactions[0].netReducedBytes > 0);
  assert.ok(activeContext.estimatedTokens < snapshot.estimatedTokens);

  assert.deepEqual(report.governance.checkpoints.map(record => record.action), ["suspended", "rejected"]);
  assert.deepEqual(report.governance.camelEvents, records.filter(record => record.owner === "camel-guard"));
  assert.deepEqual(report.governance.deniedTools.map(({ callId, blockedBy, reason }) => [callId, blockedBy, reason]), [
    ["write-call", "camel-guard", "审核未通过"],
  ]);
  assert.deepEqual(report.governance.timeline.map(item => item.kind), ["camel", "camel", "checkpoint", "checkpoint", "camel", "tool-denied"]);
  assert.deepEqual(report.lifecycle.openRuns, []);
  assert.deepEqual(report.lifecycle.orphanToolCalls, []);
  assert.deepEqual(report.lifecycle.orphanToolResults, []);
  assert.deepEqual(report.subagents, [{
    id: "attempt", parentRunId: "lead", childRunId: "worker", childSessionId: "separate-session",
    role: "worker", status: "completed", turns: 1, summary: "子任务完成", reason: undefined, startedAt: 12, endedAt: 15,
  }]);
  const evolution = records.flatMap(({ owner, eventType, runId, timestamp, payload }, recordIndex) =>
    owner === "forge" || owner === "evolution" ? [{ owner, eventType, runId, timestamp, payload, recordIndex }] : []);
  assert.deepEqual(report.evolution.events, evolution);
  assert.equal(report.usage.roles.compact.responses, 1);
  assert.equal(report.usage.roles.lead.apiUsd, 0.0015);
  assert.equal(report.usage.budget.requests, 2);
  assert.equal(report.usage.budget.settledUsd, 0.004);
  assert.equal(report.usage.budget.reservedUsd, 0);
  assert.equal(report.usage.budget.maxUsd, 0.02);
  assert.equal(report.usage.budget.frozen, false);
});

test("新旧浏览器事件均可读取，已投影的辅助响应只计量一次", async t => {
  const project = await tempProject(t);
  const runId = "browser-child";
  const rootTaskId = "root-task";
  const started = { type: "run-start", runId, kind: "plugin", rootTaskId, parentRunId: "parent", timestamp: 2 };
  const requested = request(runId, 1, undefined, {
    callId: "judge-browser", role: "judge", timestamp: 3, messageHashes: [system, goal].map(hashPayload),
  });
  const responded = { type: "aux-response", runId, callId: "judge-browser", role: "judge", timestamp: 4,
    response: assistantReply({ text: "浏览结果", timestamp: 4 }) };
  const analyze = eventType => analyzeSessionLogText(encode([
    header(project, 4), configuration,
    { type: "run-start", runId: "parent", kind: "task", rootTaskId, timestamp: 1 },
    ...[started, requested, responded, end(runId, 1)].map(record => ({
      type: "plugin-event", owner: "browser", schemaVersion: "1", eventType, runId: "parent", timestamp: 4,
      payload: { childRunId: runId, record },
    })),
    ...[system, goal].map(payload => ({ type: "blob", kind: payload.role === "system" ? "system" : "message",
      hash: hashPayload(payload), payload })),
    started, requested, responded, end(runId, 1), end("parent", 0),
  ]));
  const report = analyze("browser-session-record");
  assert.equal(report.usage.roles.judge.responses, 1);
});

async function dispatch(server, url, method = "GET", headers = {}) {
  const chunks = [];
  const response = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  });
  response.writeHead = (status, headers) => Object.assign(response, { status, headers });
  await server.handleHttp({ url, method, headers: { host: "127.0.0.1", ...headers } }, response);
  assert.equal(response.writableEnded, true);
  return { status: response.status, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") };
}

test("Inspect HTTP 无端口处理报告并限制路径、方法及页面资源", async t => {
  const project = await tempProject(t);
  const path = await writeCrashSessionLog(project);
  const external = await writeCrashSessionLog(project, join(project.sessionsDir, ".."));
  const encodedName = "100%+.jsonl";
  const second = join(project.sessionsDir, encodedName);
  await writeFile(second, await readFile(path));
  await symlink(external, join(project.sessionsDir, "external.jsonl"));
  await writeFile(join(project.sessionsDir, "other.txt"), "普通文本");
  const server = createInspectServer({ rootOrFile: project.sessionsDir });
  t.after(() => server.close());
  await server.start({ listen: false });

  const list = await dispatch(server, "/api/files");
  assert.equal(list.status, 200);
  assert.deepEqual(JSON.parse(list.body), { files: [
    { id: encodedName, name: encodedName }, { id: "fixture-v1.jsonl", name: "fixture-v1.jsonl" },
  ] });
  const report = await dispatch(server, "/api/report?file=fixture-v1.jsonl");
  assert.equal(report.status, 200);
  assert.equal(report.headers["x-content-type-options"], "nosniff");
  assert.match(report.headers["content-type"], /^application\/json/);
  assert.deepEqual(JSON.parse(report.body), JSON.parse(JSON.stringify(await analyzeSessionLogFile(await realpath(path)))));
  const encoded = await dispatch(server, `/api/report?${new URLSearchParams({ file: encodedName })}`);
  assert.equal(encoded.status, 200);
  assert.equal(JSON.parse(encoded.body).meta.source, await realpath(second));

  for (const url of [
    "/api/../api/files",
    "/api/%2e%2e/api/files",
    "/api/report?file=../fixture-v1.jsonl",
    "/api/report?file=%2E%2E%2Ffixture-v1.jsonl",
    "/api/report?file=external.jsonl",
  ]) {
    const rejected = await dispatch(server, url);
    assert.equal(rejected.status, 403, url);
    assert.doesNotMatch(rejected.body, /B18|限定来源/);
  }
  const post = await dispatch(server, "/api/report?file=fixture-v1.jsonl", "POST");
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, "GET, HEAD");

  const page = await dispatch(server, "/");
  assert.equal(page.status, 200);
  assert.match(page.body, /<h1>会话检查器<\/h1>/);
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  const policy = page.headers["content-security-policy"];
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.doesNotMatch(policy, /'unsafe-inline'|'unsafe-eval'/);
  const [, nonce] = /script-src 'nonce-([^']+)'/.exec(policy) ?? [];
  assert.ok(nonce);
  assert.ok(page.body.includes(`<script type="module" nonce="${nonce}">`));
  assert.match(page.body, /<input id="token" type="password"/);
  const [, inline] = /<script type="module" nonce="[^"]+">([\s\S]+?)<\/script>/.exec(page.body) ?? [];
  assert.ok(inline);
  assert.doesNotThrow(() => new Script(inline));
  assert.doesNotMatch(page.body, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
  assert.match(page.body, /\btextContent\b/);
});

test("Inspect 要求非回环监听提供令牌，保护 API 并阻止跨源请求", async t => {
  const project = await tempProject(t);
  const rootOrFile = await writeCrashSessionLog(project);
  const remote = { rootOrFile, host: "0.0.0.0", allowNonLoopback: true };
  assert.throws(() => createInspectServer(remote), /authToken/);
  for (const authToken of ["", " ", " token", "token ", "two words", "token\tvalue", "token\n", "令牌", "token\x7f"]) {
    assert.throws(() => createInspectServer({ ...remote, authToken }), /authToken.*ASCII/);
    assert.throws(() => createInspectServer({ rootOrFile, authToken }), /authToken.*ASCII/);
  }

  const authToken = "!inspect-fixture~";
  const server = createInspectServer({ ...remote, authToken });
  t.after(() => server.close());
  await server.start({ listen: false });

  const page = await dispatch(server, "/");
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.body, /inspect-fixture/);
  for (const authorization of [undefined, "Bearer inspect-fixturx", `Basic ${authToken}`]) {
    const response = await dispatch(server, "/api/files", "GET", { authorization });
    assert.equal(response.status, 401);
    assert.equal(response.headers["www-authenticate"], "Bearer");
    assert.doesNotMatch(response.body, /fixture-v1/);
  }
  const headers = { authorization: `Bearer ${authToken}` };
  const files = await dispatch(server, "/api/files", "GET", { ...headers, "sec-fetch-site": "same-origin" });
  assert.equal(files.status, 200);
  assert.deepEqual(JSON.parse(files.body), { files: [{ id: "fixture-v1.jsonl", name: "fixture-v1.jsonl" }] });
  const url = "/api/report?file=fixture-v1.jsonl";
  assert.equal((await dispatch(server, url, "HEAD")).status, 401);
  assert.equal((await dispatch(server, url, "GET", headers)).status, 200);
  for (const site of ["cross-site", "same-site"]) {
    assert.equal((await dispatch(server, "/", "GET", { "sec-fetch-site": site })).status, 403);
    assert.equal((await dispatch(server, url, "GET", { ...headers, "sec-fetch-site": site })).status, 403);
  }
});

test("Inspect 默认只在 IPv4 回环地址监听", async t => {
  const project = await tempProject(t);
  const path = await writeCrashSessionLog(project);
  assert.throws(() => createInspectServer({ rootOrFile: path, host: "0.0.0.0" }), /allowNonLoopback/);
  const server = createInspectServer({ rootOrFile: path });
  t.after(() => server.close());
  let address;
  try {
    address = await server.start();
  } catch (error) {
    if (error.code === "EPERM" || error.code === "EACCES") return t.skip(`环境禁止回环监听（${error.code}）`);
    throw error;
  }
  assert.equal(address.address, "127.0.0.1");
  assert.ok(address.port > 0);
  const response = await fetch(`http://127.0.0.1:${address.port}/api/files`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { files: [{ id: "fixture-v1.jsonl", name: "fixture-v1.jsonl" }] });
});

test("Inspect CLI 说明令牌与加密要求，并拒绝含空白的令牌", async t => {
  const project = await tempProject(t);
  const options = { cwd: project.cwd, env: project.env, timeout: 5000 };
  const { stdout } = await exec(process.execPath, [main, "--help"], options);
  assert.match(stdout, /--auth-token <令牌>/);
  assert.match(stdout, /HTTP 连接未加密.*HTTPS 反向代理或加密隧道/);
  await assert.rejects(exec(process.execPath, [main, project.sessionsDir, "--auth-token", "token with space"], options), {
    code: 1, stderr: /authToken.*ASCII/,
  });
});

test("Inspect CLI 非回环监听提示使用加密传输", async t => {
  const project = await tempProject(t);
  const child = spawn(process.execPath, [
    main, project.sessionsDir, "--host", "0.0.0.0", "--allow-non-loopback", "--auth-token", "inspect-fixture",
  ], { cwd: project.cwd, env: project.env, timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
  const warning = /HTTP 连接未加密.*HTTPS 反向代理或加密隧道/;
  let output = "";
  let diagnostic = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => {
    diagnostic += chunk;
    if (warning.test(diagnostic)) child.kill("SIGTERM");
  });
  const result = await once(child, "close");
  if (/listen (?:EPERM|EACCES)/.test(diagnostic)) return t.skip("环境禁止非回环监听");
  assert.deepEqual(result, [0, null], diagnostic);
  assert.match(output, /http:\/\/0\.0\.0\.0:\d+/);
  assert.match(diagnostic, warning);
});

test("Inspect CLI --json 输出可解析报告，关闭 stdout 管道时成功退出", async t => {
  const project = await tempProject(t);
  const path = join(project.scratchDir, "session-log");
  await writeFile(path, await readFile(await writeCrashSessionLog(project)));
  const args = [main, path, "--json"];
  const options = { cwd: project.cwd, env: project.env, timeout: 5000 };
  const { stdout, stderr } = await exec(process.execPath, args, options);
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), JSON.parse(JSON.stringify(await analyzeSessionLogFile(path))));

  const child = spawn(process.execPath, args, { ...options, stdio: ["ignore", "pipe", "pipe"], signal: AbortSignal.timeout(5000) });
  const closed = once(child, "close");
  child.stdout.destroy();
  let diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostic += chunk; });
  assert.deepEqual(await closed, [0, null], diagnostic);
  assert.equal(diagnostic, "");
});

test("cacheDiagnostics 区分仅尾部观察变动、真实前缀断裂与线缆缓存失配", async t => {
  const project = await tempProject(t);
  const runId = "diag";
  const tail1 = { role: "user", content: "[尾部观察]\n[{\"owner\":\"loop\",\"source\":\"request-budget\",\"text\":\"剩余 4 次\"}]", timestamp: 0 };
  const tail2 = { role: "user", content: "[尾部观察]\n[{\"owner\":\"loop\",\"source\":\"request-budget\",\"text\":\"剩余 3 次\"}]", timestamp: 0 };
  const a1 = legacyReply(200, 1800, { timestamp: 2 });
  const a2 = legacyReply(200, 1800, { timestamp: 4 });
  const a3Miss = legacyReply(1900, 100, { timestamp: 6 });
  const a4Broken = legacyReply(1900, 0, { timestamp: 8 });
  const brokenSys = { ...system, content: "改写后的系统提示" };
  const path = await writeSessionLog(project, 3, [
    configuration,
    { type: "run-start", runId, kind: "task" },
    message(runId, goal),
    request(runId, 1, [system, goal, tail1]),
    message(runId, a1),
    // 第二次请求仅尾部观察变动，已提交前缀 100% 复用，命中率 90% -> anomaly: none, tailOnlyDivergence: true
    request(runId, 2, [system, goal, a1, tail2]),
    message(runId, a2),
    // 第三次请求已提交前缀 100% 复用，但总输入 >= 1024 且 API 命中率仅 5% -> wire-cache-miss
    request(runId, 3, [system, goal, a1, a2, tail2]),
    message(runId, a3Miss),
    // 第四次请求改写 system -> committed-prefix-break (divergedMessageIndex: 0)
    request(runId, 4, [brokenSys, goal, a1, a2, a3Miss]),
    message(runId, a4Broken),
    end(runId, 4),
  ]);
  const report = await analyzeSessionLogFile(path);
  assert.equal(report.cacheDiagnostics.transitions.length, 3);
  const [tailOnly, wireMiss, broken] = report.cacheDiagnostics.transitions;
  assert.equal(tailOnly.committedPrefixReuseRatio, 1);
  assert.equal(tailOnly.committedDiverged, false);
  assert.equal(tailOnly.tailOnlyDivergence, true);
  assert.equal(tailOnly.anomaly, "none");
  assert.equal(wireMiss.committedPrefixReuseRatio, 1);
  assert.equal(wireMiss.anomaly, "wire-cache-miss");
  assert.equal(broken.committedDiverged, true);
  assert.equal(broken.committedDivergedMessageIndex, 0);
  assert.equal(broken.anomaly, "committed-prefix-break");
  assert.equal(report.cacheDiagnostics.tailOnlyCount, 2);
  assert.equal(report.cacheDiagnostics.wireCacheMissCount, 1);
  assert.equal(report.cacheDiagnostics.committedBreakCount, 1);
});
