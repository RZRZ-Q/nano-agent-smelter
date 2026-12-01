import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { ExecutionEnvironmentToken, LoopToken, SessionToken, ToolsToken, hooksPlugin, jsonlStorePlugin, loopPlugin,
  serialExecutorPlugin, sessionPlugin, toolsPlugin } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { assistantReply, createFakeModel, tempProject } from "@smelter/test-kit";
import { JudgeToken, projectedContextPlugin, recallToolResultPlugin, testLogContextPlugin,
  toolContextPlugin } from "@smelter/pack-judge-router";

const observe = { text() {}, notice() {} };
const toolCall = (name, id, args = {}) => assistantReply({ stopReason: "toolUse",
  content: [{ type: "toolCall", name, id, arguments: args }] });

async function isolatedProject(t) {
  const project = await tempProject();
  const apps = [];
  t.after(async () => {
    try { await Promise.all(apps.map(app => app.close())); }
    finally { await project.cleanup(); }
  });
  return { ...project, apps };
}

async function setup({ project, turns, plugin, name, output, resume = false, judge, limits }) {
  const fake = createFakeModel(turns, { limits });
  const environment = { kind: "test", root: project.cwd };
  const app = await boot([
    jsonlStorePlugin(join(project.sessionsDir, "context.jsonl"), resume), sessionPlugin({ cwd: project.cwd }),
    { name: "test-environment", requires: [], setup(ctx) { ctx.provide(ExecutionEnvironmentToken, environment); } },
    fake.plugin, hooksPlugin(), toolsPlugin(), serialExecutorPlugin(), projectedContextPlugin(),
    ...(judge ? [{ name: "test-judge", requires: [], setup(ctx) { ctx.provide(JudgeToken, { judge }); } }] : []),
    recallToolResultPlugin(), plugin,
    { name: "test-output", requires: [ToolsToken], setup(ctx) {
      return ctx.get(ToolsToken).register(ctx.name, {
        schema: { name, description: "测试输出", parameters: { type: "object", additionalProperties: false } },
        async execute() { return output; },
      });
    } },
    loopPlugin({ systemPrompt: "固定前缀", sources: [], plugins: [] }),
  ]);
  project.apps.push(app);
  return { ...app, fake, environment, session: app.get(SessionToken), loop: app.get(LoopToken) };
}

function result(messages, id) {
  return messages.find(message => message.role === "toolResult" && message.toolCallId === id);
}

test("首次精简在模型调用前记录，并在重新打开会话后保留相同前缀与安全元数据", async t => {
  const project = await isolatedProject(t);
  const id = "source-unique";
  const lines = Array.from({ length: 180 }, (_, i) => `输出 ${i + 1} ${"x".repeat(68)}\r\n`);
  const output = {
    content: [{ type: "text", text: "起始块\n", provenance: { taint: "external" } },
      { type: "text", text: lines.join(""), artifactRef: "artifact://stdout" }],
    details: { taint: { source: "untrusted" }, artifacts: { stdout: { ref: "artifact://stdout" } } },
  };
  const first = await setup({ project, name: "source", output,
    plugin: toolContextPlugin({ headLines: 2, tailLines: 2 }),
    limits: { contextWindow: 1600, maxOutputTokens: 350 },
    turns: [toolCall("source", id), assistantReply({ text: "已检查" })] });
  assert.equal((await first.loop.run("查看输出", observe)).status, "completed");
  first.fake.assertExhausted();
  assert.equal(first.session.latestCompaction(), undefined);
  const raw = result(first.session.snapshot(), id);
  const projected = result(first.fake.calls[1].messages, id);
  const request = first.session.lastRequest();
  assert.deepEqual(first.session.resolveRequestMessages(request), first.fake.calls[1].messages);
  assert.deepEqual(raw.content, output.content);
  assert.deepEqual(projected.details, output.details);
  assert.equal(projected.content[0].provenance.taint, "external");
  assert.equal(projected.content[1].artifactRef, "artifact://stdout");
  assert.match(projected.content[1].text, /"toolCallId":"source-unique","messageIndex":2,"startLine":4,"endLine":179/);
  assert.ok(projected.content[1].text.length < raw.content[1].text.length / 10);
  await first.close();

  const resumed = await setup({ project, resume: true, name: "source", output,
    plugin: toolContextPlugin({ minBytes: 100_000 }), turns: [assistantReply()] });
  assert.equal((await resumed.loop.run("请返回完整输出", observe)).status, "completed");
  assert.deepEqual(resumed.fake.calls[0].messages.slice(0, first.fake.calls[1].messages.length), first.fake.calls[1].messages);
  const recall = resumed.get(ToolsToken).get("recall_tool_result");
  assert.deepEqual(recall.effects, { readOnly: true, concurrencySafe: true });
  const ctx = { cwd: project.cwd, signal: new AbortController().signal, environment: resumed.environment };
  const recalled = await recall.execute({ toolCallId: id, startLine: 1, endLine: 4 }, ctx);
  assert.deepEqual(recalled.content, [output.content[0], { ...output.content[1], text: lines.slice(0, 3).join("") }]);
  assert.deepEqual(recalled.details, output.details);
  assert.deepEqual((await recall.execute({ toolCallId: id }, ctx)).content, raw.content);
  await assert.rejects(recall.execute({ toolCallId: "source", startLine: 1, endLine: 2 }, ctx), /无法唯一定位/);
  await assert.rejects(recall.execute({ toolCallId: id, startLine: 1, endLine: 182 }, ctx), /超出范围/);
});

test("冻结链接在重开会话与复用工具调用 ID 后仍能召回原文，超长单行按 UTF-8 字节分页", async t => {
  const project = await isolatedProject(t);
  const id = "reused";
  const firstText = "😀汉".repeat(5000);
  const secondText = "另一个结果".repeat(600);
  const output = text => ({ content: [{ type: "text", text, provenance: { taint: "external" } }], details: { source: "test" } });
  const plugin = toolContextPlugin({ minBytes: 1 });
  const first = await setup({ project, name: "source", output: output(firstText), plugin,
    turns: [toolCall("source", id), assistantReply()] });
  assert.equal((await first.loop.run("查看输出", observe)).status, "completed");
  const references = messages => messages.filter(message => message.role === "toolResult" && message.toolCallId === id)
    .map(message => JSON.parse(/recall_tool_result\((\{[^}]+\})\)/.exec(message.content[0].text)[1]));
  const [originalLink] = references(first.fake.calls[1].messages);
  await first.close();

  let secondLink;
  const resumed = await setup({ project, resume: true, name: "source", output: output(secondText), plugin,
    turns: [toolCall("source", id), messages => {
      const links = references(messages);
      assert.deepEqual(links[0], originalLink);
      secondLink = links[1];
      assert.notEqual(secondLink.messageIndex, originalLink.messageIndex);
      return toolCall("recall_tool_result", "page-one", originalLink);
    }, assistantReply()] });
  assert.equal((await resumed.loop.run("再取一次输出，然后查看前一次", observe)).status, "completed");
  resumed.fake.assertExhausted();
  const snapshot = resumed.session.snapshot();
  assert.deepEqual(snapshot[originalLink.messageIndex].content, output(firstText).content);
  assert.deepEqual(snapshot[secondLink.messageIndex].content, output(secondText).content);

  const page = result(resumed.fake.calls[2].messages, "page-one");
  const offset = page.details.next_char_offset;
  assert.ok(offset > 0 && offset < firstText.length);
  assert.ok(page.content.reduce((sum, block) => sum + Buffer.byteLength(block.text), 0) <= 32 * 1024);
  assert.equal(page.content[0].text, firstText.slice(0, offset));
  assert.equal(page.content[1].text, `\n[next_char_offset=${offset}]\n`);
  assert.equal(page.content[0].provenance.taint, "external");

  const recall = resumed.get(ToolsToken).get("recall_tool_result");
  const ctx = { cwd: project.cwd, signal: new AbortController().signal, environment: resumed.environment };
  const tail = await recall.execute({ ...originalLink, char_offset: offset }, ctx);
  assert.deepEqual({ content: tail.content, details: tail.details }, output(firstText.slice(offset)));
  assert.deepEqual((await recall.execute(secondLink, ctx)).content, output(secondText).content);
  const tiny = await recall.execute({ ...originalLink, max_bytes: 5 }, ctx);
  assert.deepEqual(tiny.content, output("😀").content);
  assert.equal(tiny.details.next_char_offset, 2);
  await assert.rejects(recall.execute({ ...originalLink, char_offset: 1 }, ctx), /完整字符边界/);
  await assert.rejects(recall.execute({ toolCallId: id }, ctx), /无法唯一定位/);
});

test("测试日志中省略通过明细，保留套件结构、失败、摘要、标准错误和退出元数据", async t => {
  const project = await isolatedProject(t);
  const id = "tests";
  const prefix = "stdout:\r\n▶ parser\r\n";
  const passing = Array.from({ length: 25 }, (_, i) => `  ✔ 支持输入 ${i + 1} (1ms)\r\n`);
  const failure = "  ✖ 未知编码 (2ms)\r\n    TypeError: 已保留\r\n";
  const cases = passing.slice(0, 12).join("") + failure + passing.slice(12).join("");
  const evidence = "✔ parser (4ms)\r\nℹ tests 26\r\nℹ pass 25\r\nℹ fail 1\r\nstderr:\r\n✔ 原始标准错误数据 (1ms)\r\n";
  const output = { content: [{ type: "text", text: prefix + cases + evidence }], isError: true,
    details: { code: 1, signal: null, taint: ["tool-output"] } };
  const { fake, loop, session, get, environment } = await setup({ project, name: "bash", output,
    plugin: testLogContextPlugin({ minBytes: 1 }), turns: [toolCall("bash", id), assistantReply()] });
  assert.equal((await loop.run("运行测试并说明结果", observe)).status, "completed");
  const raw = result(session.snapshot(), id);
  const projected = result(fake.calls[1].messages, id);
  assert.ok(projected.content[0].text.startsWith(prefix));
  assert.ok(projected.content[0].text.endsWith(evidence));
  assert.ok(projected.content[0].text.includes(failure));
  assert.doesNotMatch(projected.content[0].text, /支持输入/);
  assert.deepEqual(projected.details, raw.details);
  assert.equal(projected.isError, true);
  const recall = get(ToolsToken).get("recall_tool_result");
  const recalled = await recall.execute({ toolCallId: id, startLine: 3, endLine: 29 },
    { cwd: project.cwd, signal: new AbortController().signal, environment });
  assert.equal(recalled.content[0].text, cases);
  assert.equal(recalled.isError, true);
});

test("Judge 仅从给定段落选择并逐字保留，后续模型请求复用首次投影", async t => {
  const project = await isolatedProject(t);
  const id = "semantic-source";
  const lines = Array.from({ length: 64 }, (_, i) => `第 ${i + 1} 行 ${"x".repeat(60)}\n`);
  let calls = 0;
  let selected;
  const { fake, loop, session } = await setup({ project, name: "source",
    output: { content: [{ type: "text", text: lines.join("") }] },
    plugin: toolContextPlugin({ minBytes: 1, headLines: 2, tailLines: 2, useJudge: true }),
    async judge({ input, options, scope, signal }) {
      calls++;
      assert.equal(signal, scope.signal);
      selected = JSON.parse(input).passages[1];
      assert.ok(options.includes(selected.id));
      return { choice: selected.id };
    },
    turns: [toolCall("source", id), assistantReply(), assistantReply()] });
  assert.equal((await loop.run("查看内容", observe)).status, "completed");
  assert.equal((await loop.run("接着说明", observe)).status, "completed");
  assert.equal(calls, 1);
  const original = result(session.snapshot(), id);
  const projected = result(fake.calls[1].messages, id);
  assert.ok(projected.content[0].text.includes(selected.text));
  assert.ok(projected.content[0].text.length < original.content[0].text.length);
  assert.deepEqual(result(fake.calls[2].messages, id), projected);
});
