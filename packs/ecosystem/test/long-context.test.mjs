import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { SessionToken, ToolsToken, jsonlStorePlugin, memoryStorePlugin, sessionPlugin, toolsPlugin } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { LcmToken, lcmMemoryPlugin, contextSearchPlugin } from "@smelter/pack-ecosystem";
import { tempProject } from "@smelter/test-kit";
import { createHostEnvironment } from "@smelter/tools";

const configuration = { model: { provider: "test", id: "cpu" }, systemPrompt: "固定前缀", sources: [], tools: [], plugins: [] };
const user = content => ({ role: "user", content, timestamp: 1 });

function body({ content }) {
  return content[0].text.slice(content[0].text.indexOf("\n") + 1);
}

function jsonLines(text) {
  return text.trimEnd().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

async function start(session) {
  await session.configure(configuration);
  await session.startRun({ runId: "run", rootTaskId: "root", kind: "task" });
}

function execution(cwd) {
  return { cwd, environment: createHostEnvironment({ root: cwd }), signal: new AbortController().signal };
}

test("LCM 内容寻址、共享子节点、日志回放和原始引用逐层展开", async t => {
  const { cwd, sessionsDir, cleanup } = await tempProject();
  const path = join(sessionsDir, "lcm.jsonl");
  const open = resume => boot([jsonlStorePlugin(path, resume), sessionPlugin({ cwd }), toolsPlugin(), lcmMemoryPlugin()]);
  let app;
  let reopened;
  t.after(async () => {
    try {
      await Promise.all([app?.close(), reopened?.close()]);
    } finally {
      await cleanup();
    }
  });
  app = await open(false);
  const session = app.get(SessionToken);
  await start(session);
  const message = await session.appendMessage("run", user("前🙂片段后"));
  const original = await session.appendMessage("run", user("原文🙂".repeat(6000)));
  const memory = app.get(LcmToken);
  const sources = [{ kind: "fragment", id: message.id, start: 1, end: 5 }, { kind: "message", id: original.id }];
  const [leaf, duplicate] = await Promise.all([memory.summarize({ sources }), memory.summarize({ sources })]);
  assert.equal(leaf, duplicate);
  assert.equal(leaf.depth, 0);
  assert.match(leaf.summary, /^🙂片段\n原文/);
  const { id, ...nodeBody } = leaf;
  assert.equal(id, createHash("sha256").update(JSON.stringify(nodeBody)).digest("hex"));
  assert.throws(() => { leaf.sources[0].start = 2; }, TypeError);
  await assert.rejects(memory.summarize({ sources: [{ ...sources[0], start: 2 }] }), /完整字符边界/);
  await assert.rejects(memory.summarize({ sources: [{ kind: "node", id: "unknown" }] }), /子节点不存在/);
  const parent = await memory.summarize({ sources: [{ kind: "node", id }], runId: "run" });
  const secondParent = await memory.summarize({ sources: [{ kind: "node", id }], summary: "另一处复用同一节点" });
  const root = await memory.summarize({ sources: [{ kind: "node", id: parent.id }, { kind: "node", id: secondParent.id }] });
  assert.equal(root.depth, 2);
  assert.deepEqual(memory.parents(id), [parent.id, secondParent.id]);
  assert.deepEqual(session.snapshot(), [message.message, original.message]);
  assert.deepEqual(session.records().filter(record => record.type === "plugin-event").map(record => [
    record.eventType, record.payload.kind, record.payload.id,
  ]), [leaf, parent, secondParent, root].map(node => ["lcm-node", "lcm-node", node.id]));
  await app.close();

  const logBytes = await readFile(path);
  reopened = await open(true);
  const replay = reopened.get(LcmToken);
  assert.deepEqual(replay.get(root.id), root);
  assert.deepEqual(replay.parents(id), [parent.id, secondParent.id]);
  const tool = reopened.get(ToolsToken).get("lcm_expand");
  assert.deepEqual(tool.effects, { readOnly: true, concurrencySafe: true });
  const ctx = execution(cwd);
  const rootResult = await tool.execute({ id: root.id }, ctx);
  assert.deepEqual(jsonLines(body(rootResult)).slice(1).map(item => item.source.id), [parent.id, secondParent.id]);
  const parentResult = await tool.execute({ id: parent.id }, ctx);
  assert.equal(jsonLines(body(parentResult))[1].source.id, id);
  const leafResult = await tool.execute({ id }, ctx);
  assert.equal(leafResult.details.next_cursor, 2);
  let content = body(leafResult);
  let current = leafResult;
  while (current.details.next_cursor !== undefined) {
    current = await tool.execute({ id, cursor: current.details.next_cursor, offset: current.details.next_offset }, ctx);
    content += body(current);
  }
  assert.deepEqual(jsonLines(content).slice(1), [{ source: sources[0], fragment: "🙂片段" }, { source: sources[1], record: original }]);
  assert.deepEqual(await readFile(path), logBytes);
});

test("search_context 在会话记录中限制扫描窗口，续读沿用首次检视的记录边界", async t => {
  const { cwd } = await tempProject(t);
  const app = await boot([memoryStorePlugin(), sessionPlugin({ cwd }), toolsPlugin(), contextSearchPlugin()]);
  t.after(() => app.close());
  const session = app.get(SessionToken);
  await start(session);
  for (let index = 0; index < 150; index++) await session.appendMessage("run", user(`填充 ${index}`));
  const match = await session.appendMessage("run", user("needle (literal)"));
  const tool = app.get(ToolsToken).get("search_context");
  assert.deepEqual(tool.effects, { readOnly: true, concurrencySafe: true });
  const ctx = execution(cwd);
  const args = { mode: "keyword", query: "(literal)" };
  const snapshotEnd = session.cursor;
  const first = await tool.execute(args, ctx);
  assert.equal(body(first), "");
  assert.equal(first.details.next_cursor, 128);
  assert.equal(first.details.snapshot_end, snapshotEnd);
  assert.equal(session.cursor, snapshotEnd);
  const appended = await session.appendMessage("run", user("later (literal)"));
  const next = await tool.execute({ ...args, cursor: first.details.next_cursor, offset: first.details.next_offset,
    snapshot_end: first.details.snapshot_end }, ctx);
  assert.deepEqual(jsonLines(body(next)), [{ index: snapshotEnd - 1, record: match }]);
  assert.equal(next.details.next_cursor, undefined);
  const fresh = await tool.execute({ ...args, cursor: snapshotEnd }, ctx);
  assert.deepEqual(jsonLines(body(fresh)), [{ index: snapshotEnd, record: appended }]);
  assert.equal(session.cursor, snapshotEnd + 1);
});

test("search_context 在工件中递归分段、执行正则并按 UTF-8 字节上限返回续页", async t => {
  const { cwd } = await tempProject(t);
  const path = join(cwd, "capture.txt");
  const long = `hit-22 ${"🙂\"中文".repeat(350)}`;
  const original = ["hit-00 outside", "a", "hit-11 short", long, "b", "hit-33 outside"].join("\n");
  await writeFile(path, original);
  const app = await boot([memoryStorePlugin(), sessionPlugin({ cwd }), toolsPlugin(), contextSearchPlugin({ maxDepth: 2, maxReturnBytes: 512 })]);
  t.after(() => app.close());
  const tool = app.get(ToolsToken).get("search_context");
  const ctx = execution(cwd);
  const args = { source: "artifact", path: "capture.txt", mode: "regex", query: "^hit-\\d+ ",
    segments: [{ start: 1, end: 5 }, { start: 1, end: 3 }] };
  const regex = await tool.execute(args, ctx);
  assert.equal(regex.details.depth, 2);
  assert.equal(regex.details.start, 2);
  assert.equal(regex.details.end, 4);
  assert.match(body(regex), /hit-11 short/);
  assert.doesNotMatch(body(regex), /outside/);
  assert.equal(regex.details.next_cursor, 3);
  const segment = { source: args.source, path: args.path, segments: [{ start: 3, end: 4 }] };
  let current = await tool.execute(segment, ctx);
  let text = "";
  for (;;) {
    assert(Buffer.byteLength(current.content[0].text) <= 512);
    assert.equal(current.content[0].text.includes("�"), false);
    text += body(current);
    const { next_cursor: cursor, next_offset: offset } = current.details;
    if (cursor === undefined) break;
    current = await tool.execute({ ...segment, cursor, offset }, ctx);
  }
  assert.deepEqual(jsonLines(text), [{ index: 3, text: long }]);
  await assert.rejects(tool.execute({ ...args, segments: [...args.segments, { start: 0, end: 1 }] }, ctx), /segments 深度/);
  await assert.rejects(tool.execute({ ...args, query: "[" }, ctx), SyntaxError);
  await assert.rejects(tool.execute({ ...segment, max_bytes: 513 }, ctx), /maximum 512/);
  assert.equal(await readFile(path, "utf8"), original);
});
