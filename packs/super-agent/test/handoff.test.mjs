import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { CommandsToken, SessionToken, commandsPlugin, memoryStorePlugin, sessionPlugin } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { assistantReply, tempProject } from "@smelter/test-kit";
import { createHandoff, handoffPlugin } from "../dist/handoff.js";

test("/handoff 输出已保存的目标、活跃上下文、审批、工件及角色计量", async t => {
  const { cwd, scratchDir } = await tempProject(t);
  const app = await boot([memoryStorePlugin(), sessionPlugin({ cwd }), commandsPlugin(), handoffPlugin()]);
  t.after(() => app.close());
  const session = app.get(SessionToken);
  await session.configure({ model: { provider: "fake", id: "fake-model" }, systemPrompt: "固定前缀",
    sources: [], plugins: [], tools: [] });
  const start = runId => session.startRun({ kind: "task", rootTaskId: runId, runId });
  const user = (runId, content) => session.appendMessage(runId, { role: "user", content, timestamp: 1 });
  const request = (runId, callId, index, role) => session.appendRequest({
    runId, callId, index, role, configuration: 1, contextHooks: [],
    messages: [{ role: "system", content: "固定前缀", timestamp: 0 }, ...session.activeContext()],
  });
  await start("prior");
  await user("prior", "旧目标");
  await request("prior", "prior-response", 1, "lead");
  await session.appendMessage("prior", assistantReply({ text: "旧响应", timestamp: 2 }));
  await session.endRun({ runId: "prior", status: "completed", modelRequests: 1 });

  await start("active");
  await user("active", "会话目标");
  await request("active", "compact", 1, "compact");
  await session.appendAuxResponse({ runId: "active", callId: "compact", role: "compact", response: assistantReply({
    text: "已压缩的旧上下文", usage: { input: 40, output: 10 },
    metering: { tokens: "reported", cost: "api-reported", totalCost: 0.01 },
  }) });
  await session.appendCompaction({ runId: "active", callId: "compact", fromMessage: 0, firstRetainedMessage: 2,
    summary: "已压缩的旧上下文", reason: "auto", tokensBefore: 100, tokensAfter: 50, timestamp: 3 });
  await request("active", "active-response", 2, "lead");
  const key = { rootTaskId: "active", sessionId: "child-session", runId: "child-run",
    callId: "child-call", role: "subagent", modelKey: "fake-model" };
  await session.appendBudget({ type: "budget-reservation", key, inputTokens: 100, outputTokens: 10, usd: 1, timestamp: 3 });
  await session.appendBudget({ type: "budget-settlement", key, usage: { input: 6, output: 2, cacheRead: 1, cacheWrite: 0 },
    usd: 0.02, apiUsd: 0.015, timestamp: 4 });
  await session.appendBudget({ type: "budget-reservation", key: { ...key, callId: "unknown-call" },
    inputTokens: 100, outputTokens: 10, usd: 1, timestamp: 4 });
  const calls = ["previous", "next"].map(id => ({ type: "toolCall", id, name: "bash", arguments: { command: "true" } }));
  await session.appendMessage("active", assistantReply({
    content: [{ type: "text", text: "已收集工件" }, ...calls], stopReason: "toolUse",
    metering: { tokens: "unknown", cost: "unknown" },
  }));
  const checkpoint = (id, batchIndex) => ({
    id, runId: "active", callId: calls[batchIndex].id, toolName: "bash", args: { command: "true" },
    batchIndex, policyHash: "policy", reason: "需要确认", createdAt: 5,
  });
  const resolved = checkpoint("resolved", 0);
  await session.appendCheckpoint({ action: "suspended", checkpoint: resolved });
  await session.appendCheckpoint({ action: "approved", checkpoint: resolved, decidedAt: 6 });
  const stdout = join(scratchDir, "stdout");
  const stderr = join(scratchDir, "stderr");
  await session.appendMessage("active", {
    role: "toolResult", toolName: "bash", toolCallId: "previous", isError: false, timestamp: 7,
    content: [{ type: "text", text: "工件已记录" }],
    details: { artifacts: { status: "complete", stdout: { ref: stdout, bytes: 1 }, stderr: { ref: stderr, bytes: 0 } } },
  });
  const pending = checkpoint("pending", 1);
  await session.appendCheckpoint({ action: "suspended", checkpoint: pending });
  await session.endRun({ runId: "active", status: "suspended", modelRequests: 2, checkpoint: pending });

  const { data } = createHandoff(session.records());
  assert.equal(data.goal, "会话目标");
  assert.equal(data.configurationRevision, 1);
  assert.equal(data.activeContext.messageCount, 4);
  assert.equal(data.activeContext.summary, "已压缩的旧上下文");
  assert.deepEqual(data.unresolvedApprovals, [pending]);
  assert.deepEqual(data.artifactRefs, [stdout, stderr]);
  assert.equal(data.roleUsage.lead.unknownUsage, 1);
  assert.equal(data.roleUsage.lead.unknownCost, 1);
  assert.equal(data.roleUsage.lead.apiUsd, null);
  assert.equal(data.roleUsage.compact.apiUsd, 0.01);
  assert.deepEqual(data.roleBudget.subagent, {
    settled: 1, unsettled: 1, tokens: { input: 6, output: 2, cacheRead: 1, cacheWrite: 0 }, settledUsd: 0.02, apiUsd: 0.015,
  });
  const output = [];
  await app.get(CommandsToken).get("handoff").run({
    args: " 本轮交接目标 ", session, write: text => output.push(text),
  });
  assert.deepEqual(output, [[
    "# 会话交接", "", "- 目标：本轮交接目标", "- 配置 revision：1", "- 活跃上下文：4 条消息",
    "  - 历史摘要：已压缩的旧上下文", "  - user · 会话目标", "  - assistant · 已收集工件", "  - toolResult · 工件已记录",
    "- 待审批：1 项", "  - bash pending · 需要确认", "- 工件引用：2 项", `  - ${stdout}`, `  - ${stderr}`,
    "- 角色用量", "  - lead · 请求 2 次，响应 2 次，已知 token 小计 120，未知用量 1 次，显式零费率 1 次，未知费用 1 次",
    "  - compact · 请求 1 次，响应 1 次，已知 token 小计 50，API 实报 $0.01000000",
    "  - subagent · 预算已结算 1 次，未结算 1 次，已结算 token 小计 9，预算结算 $0.02000000，API 实报 $0.01500000",
    "",
  ].join("\n")]);
});
