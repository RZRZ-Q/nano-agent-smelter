import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { boot } from "@smelter/kernel";
import { assistantReply, createFakeModel, tempProject } from "@smelter/test-kit";
import {
  CommandsToken, ContextLimitError, ContextToken, HooksToken, SessionToken, ToolsToken,
  commandsPlugin, contextMessages, contextPlugin, estimateTokens, historyCutPoints, historyReadPlugin, hooksPlugin,
  memoryStorePlugin, sessionPlugin, toolsPlugin, validateToolArguments,
} from "@smelter/core";

const user = content => ({ role: "user", content, timestamp: 1 });
const observation = (id, text) => ({ id, owner: id, source: "test", text, createdAt: 1 });

test("上下文图片估算按张计费，与 Base64 大小无关", () => {
  const image = { type: "image", mimeType: "image/png", data: "YQ==".repeat(256_000) };
  const estimate = estimateTokens([user([{ type: "text", text: "查看截图" }, image, image])]);
  assert.equal(estimate, estimateTokens([user([{ type: "text", text: "查看截图" },
    { ...image, data: "" }, { ...image, data: "" }])]));
  const metadata = { type: "image", mimeType: image.mimeType };
  assert.equal(estimate, 4 + 4_000 + Math.ceil(Buffer.byteLength(JSON.stringify([
    { type: "text", text: "查看截图" }, metadata, metadata,
  ])) / 4));
});

async function setup(t, turns = []) {
  const { cwd } = await tempProject(t);
  const fake = createFakeModel(turns, { limits: { contextWindow: 1550, maxOutputTokens: 450 } });
  const app = await boot([memoryStorePlugin(), sessionPlugin({ cwd }), fake.plugin,
    hooksPlugin(), toolsPlugin(), historyReadPlugin(), contextPlugin()]);
  t.after(() => app.close());
  const session = app.get(SessionToken);
  const configuration = await session.configure({ model: fake.service.selection, systemPrompt: "固定前缀",
    sources: [], tools: app.get(ToolsToken).definitions(), plugins: [] });
  const signal = new AbortController().signal;
  const environment = { kind: "test", root: cwd };
  const scope = { runId: "task", rootTaskId: "root", sessionId: session.header.sessionId, signal, environment };
  await session.startRun({ runId: scope.runId, rootTaskId: scope.rootTaskId, kind: "task" });
  const context = app.get(ContextToken);
  const requestCompact = async (messages, maxOutputTokens) => {
    const index = session.records().filter(record => record.type === "request" && record.runId === scope.runId).length + 1;
    const callId = `compact-${fake.calls.length + 1}`;
    await session.appendRequest({ runId: scope.runId, callId, index, configuration: configuration.revision,
      role: "compact", contextHooks: [], messages });
    const response = await fake.service.generate(messages, { signal, onText() {}, maxOutputTokens, role: "compact", scope, callId });
    await session.appendAuxResponse({ runId: scope.runId, callId, role: "compact", response });
    return { callId, response };
  };
  return { app, cwd, scope, session, configuration, context, fake, requestCompact };
}

test("连续请求保留静态前缀与已提交消息，尾部钩子隔离改动并触发最终预算检查", async t => {
  const { app, scope, session, configuration, context } = await setup(t);
  const hooks = app.get(HooksToken);
  hooks.staticPrefix("rules", () => "规则");
  assert.deepEqual(await hooks.collectStaticPrefixes(), [{ owner: "rules", text: "规则",
    hash: createHash("sha256").update("规则").digest("hex") }]);
  let tail = observation("first", "初次观察");
  hooks.tailContext("first", ({ committedMessages, note }) => {
    committedMessages[0].content = "尝试修改历史";
    note({ phase: tail.text });
    return tail;
  });
  hooks.tailContext("second", ({ committedMessages, tailObservations }) => {
    assert.equal(committedMessages[0].content, "当前目标");
    assert.equal(tailObservations[0].text, tail.text);
    tailObservations[0].text = "尝试修改前一钩子的观察";
    return observation("second", "另一项观察");
  });
  await session.appendMessage(scope.runId, user("当前目标"));
  const input = { scope, configuration, requestCompact: () => assert.fail("无需压缩") };
  const first = await context.prepare(input);
  const firstMessages = contextMessages(first);
  tail = observation("first", "新观察");
  await session.appendMessage(scope.runId, assistantReply({ text: "已提交的回复" }));
  const second = await context.prepare(input);
  const secondMessages = contextMessages(second);
  assert.deepEqual(firstMessages.slice(0, -1), secondMessages.slice(0, firstMessages.length - 1));
  assert.deepEqual(second.committedMessages, session.snapshot());
  assert.doesNotMatch(JSON.stringify(second.committedMessages), /尝试修改/);
  assert.match(firstMessages.at(-1).content, /初次观察/);
  assert.match(secondMessages.at(-1).content, /新观察/);
  assert.deepEqual(second.contextHooks, ["first", "second"]);
  assert.deepEqual(second.notes, [{ owner: "first", data: { phase: "新观察" } }]);
  assert.equal(second.projectionVersion, first.projectionVersion);
  hooks.tailContext("overlong", () => observation("overlong", "观".repeat(1600)));
  await assert.rejects(context.prepare(input), ContextLimitError);
  assert.equal(session.latestCompaction(), undefined);
});

test("自动与手动压缩净缩减，保留当前目标与完整工具批次，并能精确读回原文", async t => {
  for (const force of [false, true]) await t.test(force ? "manual" : "auto", async st => {
    const fixture = await setup(st, [assistantReply({ text: "旧批次已核实。" })]);
    const { app, cwd, scope, session, configuration, context, fake } = fixture;
    const oldText = `旧输出${"-raw-".repeat(850)}\uFEFF🙂\n原样保留`;
    await session.appendMessage(scope.runId, user("请保留我的目标"));
    for (const [id, text] of [["old", oldText], ["recent", "最近完整的输出"]]) {
      await session.appendMessage(scope.runId, assistantReply({ stopReason: "toolUse",
        content: [{ type: "toolCall", id, name: "read", arguments: { path: `${id}.log` } }] }));
      await session.appendMessage(scope.runId, { role: "toolResult", toolCallId: id, toolName: "read", timestamp: 1,
        content: [{ type: "text", text }], isError: false });
    }
    const raw = session.snapshot();
    assert.deepEqual(historyCutPoints(raw), [0, 1, 3, 5]);
    if (force) {
      scope.ledger = { policy: { maxOutputTokens: 80 } };
      await session.endRun({ runId: scope.runId, status: "completed", modelRequests: 0 });
      scope.runId = "compact";
      await session.startRun({ runId: scope.runId, rootTaskId: scope.rootTaskId, kind: "manual-compact" });
    }
    const assembly = await context.prepare({ scope, configuration, force, requestCompact: fixture.requestCompact });
    const compact = session.latestCompaction();
    assert.equal(compact.reason, force ? "manual" : "auto");
    assert.equal(compact.firstRetainedMessage, 3);
    assert.equal(compact.preservedUserMessage, 0);
    assert.ok(compact.tokensAfter < compact.tokensBefore);
    assert.equal(assembly.projectionVersion, 1);
    assert.deepEqual(assembly.committedMessages.slice(1), [raw[0], ...raw.slice(3)]);
    assert.deepEqual(assembly.committedMessages, session.activeContext());
    assert.deepEqual(session.snapshot(), raw);
    assert.equal(fake.calls.length, 1);
    const compactInput = JSON.parse(fake.calls[0].messages[1].content);
    assert.ok(compactInput.targetTokens > 0 && compactInput.targetTokens < fake.calls[0].options.maxOutputTokens);
    if (force) assert.equal(fake.calls[0].options.maxOutputTokens, 80);
    assert.equal(compactInput.currentGoal, raw[0].content);
    assert.deepEqual(compactInput.messages.map(message => message.index), [1, 2]);

    const reader = app.get(ToolsToken).get("read_history");
    const expected = JSON.stringify({ index: 2, message: raw[2] });
    const bom = expected.indexOf("\uFEFF");
    const toolContext = { cwd, scope, signal: scope.signal, environment: scope.environment };
    const pageBody = result => result.content[0].text.slice(result.content[0].text.indexOf("\n") + 1);
    const first = await reader.execute({ start_message: 2, max_messages: 1, max_characters: bom }, toolContext);
    assert.equal(first.details.next_offset, bom);
    const second = await reader.execute({ start_message: 2, max_messages: 1, offset: first.details.next_offset }, toolContext);
    assert.ok(pageBody(second).startsWith("\uFEFF🙂"));
    assert.deepEqual(JSON.parse(pageBody(first) + pageBody(second)), { index: 2, message: raw[2] });
    assert.equal(second.details.next_message, 3);
    await assert.rejects(reader.execute({ start_message: 2, max_messages: 1, offset: bom + 2 }, toolContext), /完整字符边界/);
    assert.equal(fake.calls.length, 1);
  });
});

test("再次压缩时将解除保护的旧目标和已消费补充并入摘要", async t => {
  const { scope, session, configuration, context, fake, requestCompact } = await setup(t, [
    assistantReply({ text: "首轮摘要" }), assistantReply({ text: "第二轮摘要" }),
  ]);
  const oldGoal = user("旧目标原文");
  const consumed = user("已消费的补充原文");
  const pending = user("仍待消费的补充原文");
  await session.appendMessage(scope.runId, oldGoal);
  const supplement = await session.appendSupplement(scope.runId, consumed.content);
  await session.appendMessage(scope.runId, consumed, supplement.id);
  await session.appendRequest({ runId: scope.runId, callId: "consume-supplement", index: 1,
    configuration: configuration.revision, role: "lead", contextHooks: [], supplementIds: [supplement.id],
    messages: [{ role: "system", content: configuration.systemPrompt, timestamp: 0 }, oldGoal, consumed] });
  const pendingSupplement = await session.appendSupplement(scope.runId, pending.content);
  await session.appendMessage(scope.runId, pending, pendingSupplement.id);
  await session.appendMessage(scope.runId, assistantReply({ text: "A".repeat(4100) }));
  await session.appendMessage(scope.runId, assistantReply({ text: "首轮尾部" }));

  const input = { scope, configuration, requestCompact };
  const first = await context.prepare(input);
  const firstCompaction = session.latestCompaction();
  assert.equal(firstCompaction.firstRetainedMessage, 4);
  assert.deepEqual(first.committedMessages.slice(1, 4), [oldGoal, consumed, pending]);
  assert.deepEqual(JSON.parse(fake.calls[0].messages[1].content).messages.map(message => message.index), [3]);

  await session.endRun({ runId: scope.runId, status: "completed", modelRequests: 2 });
  scope.runId = "next-task";
  await session.startRun({ runId: scope.runId, rootTaskId: scope.rootTaskId, kind: "task" });
  const currentGoal = user("新目标原文");
  await session.appendMessage(scope.runId, currentGoal);
  await session.appendMessage(scope.runId, assistantReply({ text: "B".repeat(4100) }));
  const recent = assistantReply({ text: "第二轮尾部" });
  await session.appendMessage(scope.runId, recent);

  const second = await context.prepare(input);
  const compactInput = JSON.parse(fake.calls[1].messages[1].content);
  assert.equal(compactInput.previousSummary, firstCompaction.summary);
  assert.deepEqual(compactInput.messages.map(message => message.index), [0, 1, 4, 6]);
  assert.deepEqual(compactInput.messages.slice(0, 2), [
    { index: 0, role: "user", content: oldGoal.content }, { index: 1, role: "user", content: consumed.content },
  ]);
  assert.deepEqual(compactInput.currentSupplements, [{ index: 2, content: pending.content }]);
  assert.equal(session.latestCompaction().fromMessage, firstCompaction.firstRetainedMessage);
  assert.deepEqual(second.committedMessages.slice(1), [pending, currentGoal, recent]);
});

test("摘要请求仅携带图片占位信息，历史与保留目标的原图不变", async t => {
  const { scope, session, configuration, context, fake, requestCompact } =
    await setup(t, [assistantReply({ text: "图片历史摘要" })]);
  fake.service.limitsFor = role => role === "compact" ? fake.service.limits : { contextWindow: 8_000, maxOutputTokens: 450 };
  const historicalImage = { type: "image", mimeType: "image/png", data: "YQ==".repeat(62_500) };
  const goalImage = { type: "image", mimeType: "image/jpeg", data: "Yg==".repeat(62_500) };
  const goal = [{ type: "text", text: "继续比较图片" }, goalImage];
  await session.appendMessage(scope.runId, user([historicalImage]));
  await session.appendMessage(scope.runId, assistantReply({ text: "已查看历史图片" }));
  await session.appendMessage(scope.runId, user(goal));
  const raw = session.snapshot();
  const assembly = await context.prepare({ scope, configuration, force: true, reason: "auto", requestCompact });
  const payload = JSON.parse(fake.calls[0].messages[1].content);
  assert.deepEqual(payload.messages[0].content, [{ type: "image", mimeType: "image/png", base64Length: 250_000 }]);
  assert.deepEqual(payload.currentGoal,
    [goal[0], { type: "image", mimeType: "image/jpeg", base64Length: 250_000 }]);
  assert.deepEqual(assembly.committedMessages.at(-1).content, goal);
  assert.deepEqual(session.snapshot(), raw);
  fake.assertExhausted();
});

test("不净缩减的摘要响应不会改变已提交历史或投影", async t => {
  const { scope, configuration, context, session, fake, requestCompact } = await setup(t, [assistantReply({ text: "X".repeat(4300) })]);
  await session.appendMessage(scope.runId, user("历史目标"));
  await session.appendMessage(scope.runId, assistantReply({ text: "Y".repeat(4200) }));
  await session.appendMessage(scope.runId, user("继续"));
  const original = session.snapshot();
  await assert.rejects(context.prepare({ scope, configuration, requestCompact }), /compaction_insufficient/);
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(session.activeContext(), original);
  assert.equal(session.latestCompaction(), undefined);
});

test("剩余空间放不下摘要回读提示时直接保留历史，不发出摘要请求", async t => {
  const { scope, configuration, context, session, fake, requestCompact } = await setup(t);
  const { inputBudget, estimatedTokens } = context.inspect(configuration);
  await session.appendMessage(scope.runId, user("早期目标"));
  await session.appendMessage(scope.runId, assistantReply({ text: "旧记录".repeat(100) }));
  // 当前目标与静态前缀放得下，但只剩约 7 token，连摘要索引都放不下。
  await session.appendMessage(scope.runId, user("X".repeat(4 * (inputBudget - estimatedTokens - 12))));
  const original = session.snapshot();
  await assert.rejects(context.prepare({ scope, configuration, requestCompact }), /context_limit:.*摘要索引/);
  assert.equal(fake.calls.length, 0);
  assert.deepEqual(session.activeContext(), original);
});

test("摘要被截断时以更短指令重试一次，只提交完整回复", async t => {
  for (const stopReason of ["stop", "length"]) await t.test(stopReason, async st => {
    const { scope, configuration, context, session, fake, requestCompact } = await setup(st, [
      assistantReply({ text: "截断的首稿", stopReason: "length" }),
      assistantReply({ text: "已核对旧记录", stopReason }),
    ]);
    await session.appendMessage(scope.runId, user("早期目标"));
    await session.appendMessage(scope.runId, assistantReply({ text: "较长的旧记录".repeat(100) }));
    await session.appendMessage(scope.runId, user("当前目标"));
    const original = session.snapshot();
    const preparing = context.prepare({ scope, configuration, force: true, reason: "auto", requestCompact });
    if (stopReason === "stop") {
      await preparing;
      assert.equal(session.latestCompaction()?.callId, "compact-2");
      assert.equal(session.latestCompaction()?.summary, "已核对旧记录");
    } else {
      await assert.rejects(preparing, /compaction_failed: length/);
      assert.equal(session.latestCompaction(), undefined);
    }
    assert.deepEqual(session.snapshot(), original);
    assert.deepEqual(session.records().filter(r => r.type === "aux-response").map(r => r.callId), ["compact-1", "compact-2"]);
    const [first, retry] = fake.calls;
    assert.deepEqual(first.messages.map(m => m.role), ["system", "user"]);
    assert.deepEqual(retry.messages.map(m => m.role), ["system", "user"]);
    assert.deepEqual(first.messages.slice(0, -1), retry.messages.slice(0, -1));
    assert.notEqual(JSON.parse(first.messages[1].content).summaryInstruction, JSON.parse(retry.messages[1].content).summaryInstruction);
    fake.assertExhausted();
  });
});

test("尾部观察撑满上下文预算时自动压缩可压缩历史，不直接 context_limit", async t => {
  const { app, scope, session, configuration, context, fake, requestCompact } =
    await setup(t, [assistantReply({ text: "旧轮次摘要。" })]);
  const hooks = app.get(HooksToken);
  await session.appendMessage(scope.runId, user("请保留主目标"));
  await session.appendMessage(scope.runId, assistantReply({ text: "A".repeat(1600) }));
  await session.appendMessage(scope.runId, user("补充背景"));
  await session.appendMessage(scope.runId, assistantReply({ text: "最近回复" }));
  // 静态前缀 + 已提交消息本身低于预算（1022），但叠加尾部观察后超过预算。
  hooks.tailContext("large-tail", () => observation("large-tail", "尾".repeat(900)));
  const prepared = await context.prepare({ scope, configuration, requestCompact });
  assert.equal(fake.calls.length, 1);
  assert.equal(session.latestCompaction()?.reason, "auto");
  assert.equal(prepared.projectionVersion, 1);
  assert.equal(prepared.tailObservations.length, 1);
  assert.ok(estimateTokens(contextMessages(prepared)) <= context.inspect(configuration).inputBudget);
});

test("历史已超窗时自动压缩仍计入尾部观察推进切点，固定尾部超限时提前拒压不浪费摘要调用", async t => {
  await t.test("raw-already-over-budget", async st => {
    const { app, scope, session, configuration, context, fake, requestCompact } =
      await setup(st, [assistantReply({ text: "压缩摘要。" })]);
    const hooks = app.get(HooksToken);
    await session.appendMessage(scope.runId, user("当前主目标"));
    await session.appendMessage(scope.runId, assistantReply({ text: "A".repeat(2600) }));
    await session.appendMessage(scope.runId, user("中间过程"));
    await session.appendMessage(scope.runId, assistantReply({ text: "B".repeat(1600) }));
    await session.appendMessage(scope.runId, user("收尾问题"));
    await session.appendMessage(scope.runId, assistantReply({ text: "简短答复" }));
    // 原始历史本身已超 budget (1022)，再叠加约 400 token 的尾部观察；必须计入尾部并推进切点才能压进预算。
    hooks.tailContext("steady-tail", () => observation("steady-tail", "T".repeat(1500)));
    const prepared = await context.prepare({ scope, configuration, requestCompact });
    assert.equal(fake.calls.length, 1);
    assert.equal(session.latestCompaction()?.reason, "auto");
    assert.ok(estimateTokens(contextMessages(prepared)) <= context.inspect(configuration).inputBudget);
  });

  await t.test("fixed-tail-alone-too-large", async st => {
    const { app, scope, session, configuration, context, fake, requestCompact } =
      await setup(st, [assistantReply({ text: "不应触发摘要" })]);
    const hooks = app.get(HooksToken);
    await session.appendMessage(scope.runId, user("当前主目标"));
    await session.appendMessage(scope.runId, assistantReply({ text: "A".repeat(2000) }));
    await session.appendMessage(scope.runId, user("继续"));
    await session.appendMessage(scope.runId, assistantReply({ text: "简短回复" }));
    hooks.tailContext("huge-tail", () => observation("huge-tail", "观".repeat(1600)));
    await assert.rejects(context.prepare({ scope, configuration, requestCompact }), ContextLimitError);
    assert.equal(fake.calls.length, 0);
    assert.equal(session.latestCompaction(), undefined);
  });
});

test("requestBudgetNotice 支持 low 与 off 降噪策略，不改动已提交前缀", async t => {
  const { cwd } = await tempProject(t);
  for (const [options, remaining, expected] of [
    [{ requestBudgetNotice: "low", requestBudgetLowThreshold: 3 }, 6, false],
    [{ requestBudgetNotice: "low", requestBudgetLowThreshold: 3 }, 3, true],
    [{ requestBudgetNotice: "off" }, 1, false],
    [{ requestBudgetNotice: "always" }, 10, true],
  ]) {
    const fake = createFakeModel([], { limits: { contextWindow: 4_096, maxOutputTokens: 256 } });
    const app = await boot([memoryStorePlugin(), sessionPlugin({ cwd }), fake.plugin,
      hooksPlugin(), toolsPlugin(), contextPlugin(options)]);
    t.after(() => app.close());
    const session = app.get(SessionToken);
    const configuration = await session.configure({ model: fake.service.selection, systemPrompt: "前缀",
      sources: [], tools: [], plugins: [] });
    await session.startRun({ runId: "run", rootTaskId: "root", kind: "task" });
    await session.appendMessage("run", user("目标"));
    const prepared = await app.get(ContextToken).prepare({
      scope: { runId: "run", rootTaskId: "root", sessionId: session.header.sessionId, signal: new AbortController().signal, environment: { kind: "test", root: cwd } },
      configuration,
      remainingRequests: () => remaining,
      requestCompact: async () => { throw new Error("不应压缩"); },
    });
    assert.equal(prepared.tailObservations.some(item => item.source === "request-budget"), expected);
  }
  assert.throws(() => contextPlugin({ requestBudgetLowThreshold: 0 }), /requestBudgetLowThreshold/);
});

test("工具限制同时约束调用查找和模型声明，保留效果元数据及严格参数验证", async t => {
  await tempProject(t);
  const app = await boot([toolsPlugin()]);
  t.after(() => app.close());
  const tools = app.get(ToolsToken);
  const schema = { name: "kept", description: "测试", parameters: { type: "object", required: ["id"],
    additionalProperties: false, properties: {
      id: { type: "integer", minimum: 1, maximum: 4 },
      label: { type: "string", minLength: 2, maxLength: 4 },
      tags: { type: "array", minItems: 1, maxItems: 2, uniqueItems: true, items: { type: "string", minLength: 1 } },
      scores: { type: "array", items: { type: "number" } },
      mode: { enum: ["read"] },
    } } };
  const effects = { readOnly: true, concurrencySafe: true, speculative: true };
  const execute = async () => ({ content: [] });
  const dispose = tools.register("plugin", { schema, effects, execute });
  tools.register("plugin", { schema: { ...schema, name: "hidden" }, execute });
  tools.restrict(["kept"]);
  tools.restrict(["kept", "hidden"]);
  tools.seal();
  assert.deepEqual(tools.definitions(), [schema]);
  assert.equal(tools.get("hidden"), undefined);
  assert.deepEqual(tools.get("kept").effects, effects);
  assert.throws(() => tools.restrict(["hidden"]), /已封闭/);
  validateToolArguments(tools.get("kept").schema, { id: 2, label: "中🙂", tags: ["tag"], scores: [1, 2.5], mode: "read" });
  for (const [args, rule] of [[[], /type/], [{}, /required/], [{ id: "2" }, /type/], [{ id: 0 }, /minimum/],
    [{ id: 5 }, /maximum/], [{ id: 1, label: "🙂" }, /minLength/], [{ id: 1, label: "中🙂123" }, /maxLength/],
    [{ id: 1, tags: [] }, /minItems/], [{ id: 1, tags: ["a", "b", "c"] }, /maxItems/],
    [{ id: 1, tags: ["a", "a"] }, /uniqueItems/], [{ id: 1, tags: [""] }, /minLength/],
    [{ id: 1, scores: ["one", 2] }, /scores\[0\].*type number/],
    [{ id: 1, mode: "write" }, /enum/], [{ id: 1, extra: 0 }, /additionalProperties/]]) {
    assert.throws(() => validateToolArguments(schema, args), rule);
  }
  dispose();
  assert.equal(tools.get("kept"), undefined);
});

test("工具拒绝钩子原样传播取消原因，命令按照所有者注册和撤销", async t => {
  const { cwd } = await tempProject(t);
  const app = await boot([hooksPlugin(), commandsPlugin()]);
  t.after(() => app.close());
  const hooks = app.get(HooksToken);
  const controller = new AbortController();
  const reason = new Error("取消拒绝通知");
  const input = { name: "tool", callId: "call", args: {}, cwd, signal: controller.signal, scope: {} };
  hooks.beforeTool("allow", () => ({ allow: true, notice: "先行通知" }));
  hooks.beforeTool("policy", () => ({ allow: false, reason: "拒绝" }));
  assert.deepEqual(await hooks.checkTool(input), {
    decision: "deny", blockedBy: "policy", reason: "拒绝", notices: [{ owner: "allow", text: "先行通知" }],
  });
  hooks.onDenied("policy", async ({ signal }) => {
    controller.abort(reason);
    signal.throwIfAborted();
  });
  hooks.onDenied("later", () => assert.fail("取消后不得再调用"));
  await assert.rejects(hooks.notifyDenied({ ...input, blockedBy: "policy", reason: "拒绝" }), error => error === reason);
  hooks.seal();
  assert.throws(() => hooks.onDenied("late", () => {}), /已封闭/);

  const commands = app.get(CommandsToken);
  const command = { name: "review", description: "审阅", run: ({ write }) => write("运行命令") };
  const dispose = commands.register("plugin", command);
  assert.deepEqual(commands.list(), [command]);
  assert.throws(() => commands.register("other", command), /已属于 plugin/);
  await commands.get("review").run({ write: text => assert.equal(text, "运行命令") });
  dispose();
  assert.equal(commands.get("review"), undefined);
});

test("beforeSettle 校验返回值形状，request-budget 尾部提示保持中立且允许 Hook 覆盖", async t => {
  const { scope, configuration, context, app } = await setup(t);
  const hooks = app.get(HooksToken);
  hooks.beforeSettle("bad", () => ({ retry: true }));
  await assert.rejects(
    hooks.settle({ cwd: app.get(SessionToken).header.cwd, scope, result: { runId: scope.runId, status: "completed", modelRequests: 1 }, canContinue: true }),
    /beforeSettle Hook 返回了无效的决策/,
  );

  const defaultPrepared = await context.prepare({ scope, configuration, requestCompact: async () => assert.fail("不应压缩"), remainingRequests: () => 5 });
  assert.deepEqual(defaultPrepared.tailObservations.map(o => [o.source, o.text]), [["request-budget", "模型请求最多还剩 5 次（含本次）。"]]);

  hooks.tailContext("custom-budget", () => ({ id: "custom-rb", owner: "custom-budget", source: "request-budget", createdAt: 1, text: "Remaining: 5" }));
  const overridden = await context.prepare({ scope, configuration, requestCompact: async () => assert.fail("不应压缩"), remainingRequests: () => 5 });
  assert.deepEqual(overridden.tailObservations.map(o => [o.source, o.text]), [["request-budget", "Remaining: 5"]]);
});
