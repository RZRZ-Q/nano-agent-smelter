import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  ExecutionEnvironmentToken, HooksToken, LoopToken, SessionToken, ToolsToken,
  contextPlugin, hooksPlugin, loopPlugin, memoryStorePlugin, serialExecutorPlugin, sessionPlugin, toolsPlugin,
} from "@smelter/core";
import { boot } from "@smelter/kernel";
import { JudgeToken, httpJudgePlugin } from "@smelter/pack-judge-router";
import { assistantReply, createFakeModel, createMockFetch, tempProject } from "@smelter/test-kit";
import {
  RoutineStoreToken, createEventTriageRouter, createRoutineStore, createScheduler, routineToolsPlugin,
} from "../dist/index.js";

const observer = { text() {}, notice() {} };

test("持久化例程工具受审批与会话隔离约束，重启后可恢复并由调度器触发", async t => {
  const project = await tempProject(t);
  const storePath = join(project.scratchDir, "routines.json");
  const store = createRoutineStore(storePath, { minIntervalMs: 1_000 });
  const scheduledChanges = [];
  const fake = createFakeModel([
    assistantReply({
      stopReason: "toolUse",
      content: [
        { type: "toolCall", id: "list-1", name: "list_routines", arguments: {} },
        {
          type: "toolCall", id: "upsert-1", name: "upsert_routine",
          arguments: {
            id: "daily-digest",
            name: "晨间巡检",
            prompt: "检查仓库未处理告警并汇报",
            cron: "0 9 * * *",
            preFilterQuestion: "今天是否有新增告警？",
          },
        },
      ],
    }),
    assistantReply({
      stopReason: "toolUse",
      content: [
        {
          type: "toolCall", id: "hijack", name: "upsert_routine",
          arguments: { id: "bad", name: "越权", prompt: "不应写入", intervalMs: 5_000, sessionId: "other-session" },
        },
        { type: "toolCall", id: "pause-1", name: "toggle_routine", arguments: { id: "daily-digest", enabled: false } },
        { type: "toolCall", id: "resume-1", name: "toggle_routine", arguments: { id: "daily-digest", enabled: true } },
      ],
    }),
    assistantReply({ text: "例程已配置完成" }),
  ]);

  const app = await boot([
    memoryStorePlugin(),
    sessionPlugin({ cwd: project.cwd }),
    { name: "env", requires: [], setup(ctx) { ctx.provide(ExecutionEnvironmentToken, { kind: "test", root: project.cwd }); } },
    fake.plugin, hooksPlugin(), toolsPlugin(),
    routineToolsPlugin({
      store,
      defaultSessionId: "personal-main",
      onChange(routines) { scheduledChanges.push(routines.length); },
    }),
    {
      name: "approval-gate", requires: [HooksToken],
      setup(ctx) {
        // 只读 list_routines 直接放行，写入类 upsert_routine 触发挂起审批。
        ctx.get(HooksToken).beforeTool("approval-gate", input => input.effects?.readOnly
          ? { allow: true }
          : input.name === "upsert_routine" && input.callId === "upsert-1"
            ? { allow: "suspend", policyHash: "routine-write-v1", reason: "新增定时例程需审批" }
            : { allow: true });
      },
    },
    contextPlugin(), serialExecutorPlugin(),
    loopPlugin({ systemPrompt: "个人助理", sources: [], plugins: [] }),
  ]);
  t.after(() => app.close());
  assert.equal(app.get(RoutineStoreToken), store);
  assert.deepEqual(app.get(ToolsToken).get("list_routines").effects, { readOnly: true, concurrencySafe: true });
  assert.deepEqual(app.get(ToolsToken).get("upsert_routine").effects, { readOnly: false, concurrencySafe: false });

  const paused = await app.get(LoopToken).run("每天 9 点帮我巡检告警", observer);
  assert.equal(paused.status, "suspended");
  assert.equal(paused.checkpoint.toolName, "upsert_routine");
  assert.deepEqual(await store.list(), []);

  const resumed = await app.get(LoopToken).resumeCheckpoint(paused.checkpoint.id, "approved", observer);
  assert.equal(resumed.status, "completed");
  const hijackResult = app.get(SessionToken).snapshot().find(m => m.role === "toolResult" && m.toolCallId === "hijack");
  assert.equal(hijackResult.isError, true);
  assert.match(hijackResult.content[0].text, /不允许跨会话/);
  assert.equal((await stat(storePath)).mode & 0o777, 0o600);
  assert.deepEqual(scheduledChanges, [1, 1, 1]);
  fake.assertExhausted();

  // 模拟进程重启：用新 RoutineStore 从磁盘恢复并交给 createScheduler 执行。
  const restarted = createRoutineStore(storePath, { minIntervalMs: 1_000 });
  const jobs = await restarted.toScheduledJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, "daily-digest");
  assert.equal(jobs[0].sessionId, "personal-main");
  assert.deepEqual(jobs[0].preFilter, { question: "今天是否有新增告警？" });

  // 验证无 preFilter 例程经重启恢复后可按时间真实触发。
  await restarted.upsert({
    id: "heartbeat-check", name: "心跳巡检", prompt: "汇总未读通知",
    sessionId: "personal-main", intervalMs: 5_000,
  });
  const plainJobs = (await restarted.toScheduledJobs()).filter(job => job.id === "heartbeat-check");
  const ranPrompts = [];
  let now = 1_000_000;
  const scheduler = createScheduler({
    jobs: plainJobs,
    now: () => now,
    resolveSession: (sessionId) => ({
      loop: {
        async run(prompt) {
          ranPrompts.push([sessionId, prompt]);
          return { runId: "sched-1", status: "completed", modelRequests: 1 };
        },
      },
    }),
    recordEvent() {},
  });
  t.after(() => scheduler.stop());
  await scheduler.tick(now + 5_000);
  assert.deepEqual(ranPrompts, [["personal-main", "汇总未读通知"]]);
  await assert.rejects(restarted.upsert({
    id: "too-fast", name: "过频", prompt: "x", sessionId: "personal-main", intervalMs: 500,
  }), /不小于 1000/);
  assert.equal(await restarted.remove("heartbeat-check"), true);
  assert.equal(await restarted.remove("heartbeat-check"), false);
  assert.deepEqual((await restarted.list()).map(item => item.id), ["daily-digest"]);
});

test("事件分诊路由器支持规则忽略、语义新建、重启后幂等去重与同线程续接回帖", async t => {
  const project = await tempProject(t);
  const statePath = join(project.scratchDir, "triage-state.json");
  const judgeUrl = "http://judge.invalid/triage";
  let judgeCalls = 0;
  const mock = createMockFetch([
    {
      url: judgeUrl,
      handle({ body }) {
        judgeCalls++;
        const parsed = JSON.parse(body);
        assert.deepEqual(parsed.options, ["new", "ignore"]);
        return Response.json({ choice: "new" });
      },
    },
    {
      url: judgeUrl,
      handle({ body }) {
        judgeCalls++;
        const parsed = JSON.parse(body);
        assert.deepEqual(parsed.options, ["continue", "new", "ignore"]);
        assert.equal(JSON.parse(parsed.input).hasExistingSession, true);
        return Response.json({ choice: "continue" });
      },
    },
  ]);
  const judgeApp = await boot([httpJudgePlugin({
    url: judgeUrl, protocol: "local-http", authMode: "none", model: "triage-judge",
    explicitZero: true, fetch: mock.fetch,
  })]);
  t.after(() => judgeApp.close());
  const judge = judgeApp.get(JudgeToken);

  const dispatches = [];
  const replies = [];
  const createRouter = () => createEventTriageRouter({
    statePath,
    judge,
    rule(event) {
      if (event.senderId === "bot-self") return "ignore";
      return undefined;
    },
    async dispatch(input) {
      dispatches.push(input);
      return { replyText: `已处理 ${input.event.eventId} -> ${input.sessionId}` };
    },
    async reply(payload) {
      replies.push(payload);
    },
  });

  const router1 = createRouter();
  // 1. 机器人自身消息由规则直接忽略，0 次 Judge、0 次主循环派发。
  const ignored = await router1.handle({
    eventId: "ev-bot", threadKey: "repo#101", senderId: "bot-self", text: "自动回帖", timestamp: 1,
  });
  assert.equal(ignored.action, "ignore");
  assert.equal(ignored.source, "rules");
  assert.equal(judgeCalls, 0);
  assert.equal(dispatches.length, 0);

  // 2. 新工单消息经语义分诊创建独立会话并回帖。
  const opened = await router1.handle({
    eventId: "ev-1", threadKey: "repo#101", senderId: "alice", text: "请排查构建失败", timestamp: 2,
  });
  assert.equal(opened.action, "new");
  assert.equal(opened.source, "judge");
  assert.ok(opened.sessionId);
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].inputId, "ev-1");
  assert.equal(dispatches[0].isNewSession, true);
  assert.equal(replies.length, 1);
  assert.match(replies[0].text, /已处理 ev-1/);

  // 3. 模拟进程重启：重投 ev-1 命中持久化幂等去重（0 次 Judge / 0 次派发）。
  const router2 = createRouter();
  const deduped = await router2.handle({
    eventId: "ev-1", threadKey: "repo#101", senderId: "alice", text: "请排查构建失败", timestamp: 2,
  });
  assert.equal(deduped.action, "ignore");
  assert.equal(deduped.source, "dedup");
  assert.equal(deduped.sessionId, opened.sessionId);
  assert.equal(judgeCalls, 1);
  assert.equal(dispatches.length, 1);

  // 4. 同一工单后续追问在重启后命中已有绑定并续接原会话。
  const continued = await router2.handle({
    eventId: "ev-2", threadKey: "repo#101", senderId: "alice", text: "补充报错日志", timestamp: 3,
  });
  assert.equal(continued.action, "continue");
  assert.equal(continued.source, "judge");
  assert.equal(continued.sessionId, opened.sessionId);
  assert.equal(dispatches.length, 2);
  assert.equal(dispatches[1].isNewSession, false);
  assert.equal(dispatches[1].sessionId, opened.sessionId);
  assert.equal(replies.length, 2);
  const binding = await router2.binding("repo#101");
  assert.equal(binding.eventCount, 2);
  mock.assertExhausted();

  // 5. 同线程并发突发事件必须按线程串行化，避免竞态创建两个独立会话。
  const serialDispatches = [];
  let releaseFirst;
  const firstInFlight = new Promise(resolve => { releaseFirst = resolve; });
  const burstRouter = createEventTriageRouter({
    async dispatch(input) {
      serialDispatches.push([input.event.eventId, input.sessionId, input.isNewSession]);
      if (input.event.eventId === "burst-1") await firstInFlight;
    },
  });
  const firstPending = burstRouter.handle({
    eventId: "burst-1", threadKey: "repo#202", senderId: "bob", text: "第一条", timestamp: 10,
  });
  const secondPending = burstRouter.handle({
    eventId: "burst-2", threadKey: "repo#202", senderId: "bob", text: "紧接追问", timestamp: 11,
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(serialDispatches.length, 1);
  releaseFirst();
  const [r1, r2] = await Promise.all([firstPending, secondPending]);
  assert.equal(r1.action, "new");
  assert.equal(r2.action, "continue");
  assert.equal(r1.sessionId, r2.sessionId);
  assert.deepEqual(serialDispatches, [
    ["burst-1", r1.sessionId, true],
    ["burst-2", r1.sessionId, false],
  ]);
});
