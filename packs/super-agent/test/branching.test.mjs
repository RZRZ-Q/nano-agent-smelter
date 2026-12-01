import assert from "node:assert/strict";
import { appendFile, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  CommandsToken, LoopToken, SessionToken, commandsPlugin, contextPlugin, hooksPlugin, jsonlStorePlugin,
  listSessionFiles, loopPlugin, readSessionLog, serialExecutorPlugin, sessionPlugin, toolsPlugin,
} from "@smelter/core";
import { boot } from "@smelter/kernel";
import { assistantReply, createFakeModel, tempProject } from "@smelter/test-kit";
import { hostEnvironmentPlugin } from "@smelter/tools";
import { forkSession, sessionBranchPlugin } from "../dist/branching.js";

const observer = { text() {}, notice() {} };

async function runtime(project, path, resume, replies) {
  const cwd = await realpath(project.cwd);
  const model = createFakeModel(replies);
  const app = await boot([
    jsonlStorePlugin(path, resume), sessionPlugin({ cwd }), hostEnvironmentPlugin({ root: cwd }),
    commandsPlugin(), sessionBranchPlugin({ sessionsDir: project.sessionsDir }),
    hooksPlugin(), toolsPlugin(), model.plugin, contextPlugin(), serialExecutorPlugin(),
    loopPlugin({ systemPrompt: "固定前缀", sources: [], plugins: [] }),
  ]);
  return { app, model, session: app.get(SessionToken), loop: app.get(LoopToken) };
}

test("活跃源会话在游标处分支，保留原字节并通过已有 blob 续跑", async t => {
  const project = await tempProject(t);
  const sourcePath = join(project.sessionsDir, "source.jsonl");
  const targetPath = join(project.sessionsDir, "fork.jsonl");
  const source = await runtime(project, sourcePath, false, [
    assistantReply({ text: "保留的响应" }), assistantReply({ text: "排除的响应" }),
  ]);
  try {
    assert.equal((await source.loop.run("保留的目标", observer)).status, "completed");
    const atCursor = source.session.cursor;
    const request = source.session.lastRequest();
    assert.ok(request.messageHashes.length > 0);
    assert.equal((await source.loop.run("排除的目标", observer)).status, "completed");
    const bytes = await readFile(sourcePath);
    const lock = await readFile(`${sourcePath}.lock`);
    const fork = await forkSession(sourcePath, targetPath, { atCursor, branch: "alternate" });
    assert.notEqual(fork.header.sessionId, source.session.header.sessionId);
    assert.equal(fork.header.parentSessionId, source.session.header.sessionId);
    assert.equal(fork.header.forkAtCursor, atCursor);
    assert.equal(fork.header.branch, "alternate");
    const saved = await readSessionLog(targetPath);
    assert.deepEqual(saved.records, [fork.header, ...source.session.records().slice(1, atCursor)]);
    await assert.rejects(forkSession(sourcePath, targetPath), { code: "EEXIST" });
    await assert.rejects(forkSession(sourcePath, sourcePath), { code: "EEXIST" });
    await assert.rejects(forkSession(sourcePath, targetPath, { atCursor: source.session.cursor + 1 }), /超出/);
    const output = [];
    await source.app.get(CommandsToken).get("fork").run({
      args: "managed", session: source.session, loop: source.loop, write: text => output.push(text),
    });
    const { sessions } = await listSessionFiles(project.cwd, project.sessionsDir);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].header.branch, "managed");
    assert.equal(sessions[0].header.forkAtCursor, source.session.cursor);
    assert.deepEqual(output, [`已创建会话分支：${sessions[0].path}\n`]);
    assert.deepEqual(await readFile(sourcePath), bytes);
    assert.deepEqual(await readFile(`${sourcePath}.lock`), lock);
    const reopened = await runtime(project, targetPath, true, [assistantReply({ text: "分支继续" })]);
    try {
      assert.deepEqual(reopened.session.resolveRequestMessages(request), source.session.resolveRequestMessages(request));
      assert.equal((await reopened.loop.run("新的目标", observer)).status, "completed");
      const inputs = reopened.model.calls[0].messages.filter(message => message.role === "user");
      assert.deepEqual(inputs.map(({ content }) => content), ["保留的目标", "新的目标"]);
    } finally {
      await reopened.app.close();
    }
  } finally {
    await source.app.close();
  }
});

test("零游标只保留分支头，默认游标止于最后一个完整行", async t => {
  const project = await tempProject(t);
  const sourcePath = join(project.sessionsDir, "source.jsonl");
  const source = await runtime(project, sourcePath, false, []);
  try {
    const headerOnly = await forkSession(sourcePath, join(project.sessionsDir, "empty.jsonl"), { atCursor: 0 });
    assert.equal(headerOnly.header.forkAtCursor, 0);
    assert.equal(headerOnly.header.parentSessionId, source.session.header.sessionId);
    assert.deepEqual((await readSessionLog(headerOnly.path)).records, [headerOnly.header]);

    await appendFile(sourcePath, Buffer.from([0x7b, 0xe4, 0xb8]));
    const bytes = await readFile(sourcePath);
    const fork = await forkSession(sourcePath, join(project.sessionsDir, "prefix.jsonl"));
    assert.deepEqual((await readSessionLog(fork.path)).records, [fork.header, ...source.session.records().slice(1)]);
    assert.deepEqual(await readFile(sourcePath), bytes);
  } finally {
    await source.app.close();
  }
});
