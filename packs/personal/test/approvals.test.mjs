import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  ExecutionEnvironmentToken, HooksToken, LoopToken, SessionToken, ToolsToken, contextPlugin, hooksPlugin,
  jsonlStorePlugin, loopPlugin, serialExecutorPlugin, sessionPlugin, toolsPlugin,
} from "@smelter/core";
import { boot } from "@smelter/kernel";
import { assistantReply, createFakeModel, tempProject } from "../../../packages/test-kit/src/index.ts";
import {
  ApprovalWorkflowToken, approvalWorkflowPlugin, channelsPlugin, createMemoryChannel,
  formatApprovalPrompt, listPendingApprovals, resolveApprovalCommand,
} from "../dist/index.js";

const observer = { text() {}, notice() {} };
const channelBinding = { name: "memory-channel", conversationId: "review", approverIds: ["reviewer"] };

async function projectRuntime(t) {
  const project = await tempProject();
  const cwd = process.cwd();
  const env = Object.entries(project.env).map(([key]) => [key, process.env[key]]);
  let app;
  t.after(async () => {
    try {
      await app?.close();
    } finally {
      process.chdir(cwd);
      for (const [key, value] of env) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await project.cleanup();
    }
  });
  process.chdir(project.cwd);
  Object.assign(process.env, project.env);
  return async (turns, resume = false) => {
    const runtime = await openRuntime(project, turns, resume);
    app = runtime.app;
    return runtime;
  };
}

async function openRuntime(project, turns, resume) {
  const fake = createFakeModel(turns);
  const channel = createMemoryChannel(channelBinding.name);
  const executions = [];
  const app = await boot([
    jsonlStorePlugin(join(project.sessionsDir, "approval.jsonl"), resume), sessionPlugin({ cwd: project.cwd }),
    fake.plugin, hooksPlugin(), toolsPlugin(),
    {
      name: "approval-test-tools",
      requires: [ToolsToken, HooksToken],
      setup(ctx) {
        ctx.provide(ExecutionEnvironmentToken, { kind: "test", root: project.cwd });
        ctx.defer(ctx.get(ToolsToken).register(ctx.name, {
          schema: { name: "change-note", description: "修改笔记", parameters: { type: "object" } },
          async execute(args) {
            executions.push(args);
            return { content: [{ type: "text", text: "工具完成" }] };
          },
        }));
        ctx.defer(ctx.get(HooksToken).beforeTool(ctx.name, () => ({
          allow: "suspend", policyHash: "policy-v1", reason: "笔记更新需要确认",
        })));
      },
    },
    contextPlugin(), serialExecutorPlugin(), loopPlugin({ systemPrompt: "内部测试", sources: [], plugins: [] }),
    channelsPlugin([channel]), approvalWorkflowPlugin({ channel: channelBinding }),
  ]);
  return { app, channel, executions, loop: app.get(LoopToken), session: app.get(SessionToken),
    workflow: app.get(ApprovalWorkflowToken), fake };
}

function toolTurn() {
  return assistantReply({ stopReason: "toolUse", content: [
    { type: "toolCall", id: "pending-call", name: "change-note", arguments: { value: "新笔记" } },
  ] });
}

test("从落盘会话恢复待审批，推送提醒并经通道批准，拒绝重复决议", async t => {
  const open = await projectRuntime(t);
  const first = await open([toolTurn()]);
  const suspended = await first.loop.run("修改笔记", observer);
  assert.equal(suspended.status, "suspended");
  assert.deepEqual(first.executions, []);
  const checkpoint = suspended.checkpoint;
  assert.deepEqual(listPendingApprovals(first.session.records()), [checkpoint]);
  await first.app.close();

  const resumed = await open([assistantReply({ text: "已完成" })], true);
  const { channel, workflow } = resumed;
  assert.deepEqual(workflow.listPending(), [checkpoint]);
  await workflow.notifyPending(checkpoint.id);
  assert.deepEqual(channel.replies[0], {
    conversationId: "review", text: formatApprovalPrompt(checkpoint), checkpoint,
  });
  assert.ok(channel.replies[0].text.includes(`/approve ${checkpoint.id}`));
  assert.ok(channel.replies[0].text.includes("笔记更新需要确认"));

  const command = { id: "decision", channel: channelBinding.name, conversationId: "review", senderId: "reviewer",
    text: `/approve ${checkpoint.id}`, timestamp: 1 };
  await channel.receive({ ...command, senderId: "visitor" });
  await channel.receive({ ...command, conversationId: "other" });
  assert.equal(channel.replies.length, 1);
  assert.equal(resumed.fake.calls.length, 0);

  await channel.receive(command);
  assert.deepEqual(channel.replies[1].metadata.approval, {
    status: "resolved", checkpointId: checkpoint.id, decision: "approved",
    run: { runId: suspended.runId, status: "completed", modelRequests: 2 },
  });
  assert.equal(channel.replies[1].replyToId, command.id);
  assert.deepEqual(resumed.executions, [{ value: "新笔记" }]);
  assert.deepEqual(workflow.listPending(), []);
  assert.equal(resumed.session.records().findLast(record => record.type === "checkpoint").decidedBy, "reviewer");
  await channel.receive({ ...command, id: "duplicate", text: `/reject ${checkpoint.id}` });
  assert.deepEqual(channel.replies[2].metadata.approval, {
    status: "already-decided", checkpointId: checkpoint.id, decision: "approved",
  });
  assert.equal(resumed.fake.calls.length, 1);
  await resumed.app.close();

  const reopened = await open([], true);
  assert.deepEqual(reopened.workflow.listPending(), []);
  assert.deepEqual(await reopened.workflow.handleCommand(`/approve ${checkpoint.id}`), {
    status: "already-decided", checkpointId: checkpoint.id, decision: "approved",
  });
  assert.equal(reopened.fake.calls.length, 0);
});

test("UI 解析拒绝理由并写入决议，缺失断点和非法命令不触发 Loop", async t => {
  const open = await projectRuntime(t);
  const runtime = await open([toolTurn(), assistantReply({ text: "已拒绝" })]);
  const { loop, session, workflow } = runtime;
  const { checkpoint } = await loop.run("修改笔记", observer);
  assert.deepEqual(await workflow.handleCommand("/approve"), { status: "invalid-command" });
  assert.deepEqual(await workflow.handleCommand(`/approve ${checkpoint.id} 额外文字`), { status: "invalid-command" });
  assert.equal(await workflow.handleCommand("普通消息"), undefined);
  assert.deepEqual(await resolveApprovalCommand(loop, session, { checkpointId: "missing", decision: "approved" }), {
    status: "not-found", checkpointId: "missing",
  });
  assert.equal(runtime.fake.calls.length, 1);
  const tasks = await Promise.all([
    workflow.handleCommand(`/reject ${checkpoint.id} 需要更多背景`, { decidedBy: "ui-reviewer" }),
    workflow.handleCommand(`/approve ${checkpoint.id}`),
  ]);
  assert.deepEqual(tasks.map(result => result.status), ["resolved", "in-progress"]);
  assert.equal(tasks[0].decision, "rejected");
  assert.equal(tasks[0].run.status, "completed");
  const decision = session.records().findLast(record => record.type === "checkpoint");
  assert.equal(decision.action, "rejected");
  assert.equal(decision.reason, "需要更多背景");
  assert.equal(decision.decidedBy, "ui-reviewer");
  assert.deepEqual(runtime.executions, []);
  assert.deepEqual(workflow.listPending(), []);
});
