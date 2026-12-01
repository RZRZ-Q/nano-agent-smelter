import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, appendFile, link, mkdir, open, readFile, realpath, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { boot } from "@smelter/kernel";
import { tempProject } from "@smelter/test-kit";
import {
  SessionLogValidator, SessionToken, StoreToken, continueSessionFile, inspectLock, jsonlStorePlugin,
  listSessionFiles, memoryStorePlugin, newSessionFile, parseSessionLogV4, readSessionLog,
  parseLegacySessionLog, sessionPlugin,
} from "@smelter/core";

const config = { model: { provider: "test", id: "cpu" }, systemPrompt: "静态前缀", sources: [], tools: [], plugins: [] };
const user = { role: "user", content: "原文\r\n🙂", timestamp: 1 };
const system = { role: "system", content: config.systemPrompt, timestamp: 1 };
const encode = (records) => records.map((record) => JSON.stringify(record) + "\n").join("");
const header = (cwd, version = 4) => ({
  type: "session", version, sessionId: "fixture", cwd, createdAt: "2026-11-01T00:00:00.000Z",
  ...(version === 2 ? { profile: "source-report-v1" } : {}),
});

test("B1/B15 写入增量校验和完整回放接受同一记录，拒绝同一错误", async (t) => {
  const workspace = await tempProject(t);
  const app = await boot([memoryStorePlugin(), sessionPlugin({ cwd: workspace.cwd })]);
  try {
    const session = app.get(SessionToken);
    await session.configure(config);
    await session.startRun({ runId: "run", kind: "task", rootTaskId: "root" });
    await session.appendMessage("run", user);
    const request = { runId: "run", configuration: 1, role: "lead", contextHooks: [], messages: [system, user] };
    for (let index = 1; index <= 256; index++) {
      await session.appendRequest({ ...request, callId: `call-${index}`, index });
    }
    const records = session.records();
    const invalid = { ...request, callId: "wrong", index: 258, messages: [system, { ...user, content: "未提交" }] };
    await assert.rejects(session.appendRequest(invalid), /request.index/);
    assert.deepEqual(session.records(), records);
    assert.equal(session.writable, true);

    const validator = new SessionLogValidator();
    for (const record of records) validator.append(record);
    assert.deepEqual(validator.lastRequest, session.lastRequest());
    assert.deepEqual(parseSessionLogV4(encode(records), "replay.jsonl"), records);
    const bad = { ...records.at(-1), callId: invalid.callId, index: invalid.index };
    assert.throws(() => validator.append(bad), /request.index/);
    assert.throws(() => parseSessionLogV4(encode([...records, bad]), "replay.jsonl"),
      new RegExp(`replay\\.jsonl:${records.length + 1}:.*request\\.index`));
    await session.appendRequest({ ...request, callId: "call-257", index: 257 });
    assert.equal(session.lastRequest().index, 257);
  } finally {
    await app.close();
  }
});

test("v4 持久化去重 blob，保留原始字节和分支头，恢复只追加", async (t) => {
  const workspace = await tempProject(t);
  const cwd = await realpath(workspace.cwd);
  const { path } = await newSessionFile(cwd, workspace.sessionsDir);
  const branch = { parentSessionId: "parent", forkAtCursor: 7, branch: "实验分支" };
  const app = await boot([jsonlStorePlugin(path), sessionPlugin({ cwd, ...branch })]);
  let prefix;
  let request;
  try {
    const session = app.get(SessionToken);
    assert.deepEqual(
      Object.fromEntries(Object.keys(branch).map((key) => [key, session.header[key]])),
      branch,
    );
    await session.configure(config);
    await session.startRun({ runId: "run", kind: "task", rootTaskId: "root" });
    await session.appendMessage("run", user);
    const base = { runId: "run", configuration: 1, role: "lead", contextHooks: [], messages: [system, user] };
    await session.appendRequest({ ...base, callId: "first", index: 1 });
    request = await session.appendRequest({ ...base, callId: "second", index: 2 });
    await session.endRun({ runId: "run", modelRequests: 2, status: "completed" });
    const sessionLog = await readSessionLog(path);
    assert.equal(sessionLog.version, 4);
    assert.equal(sessionLog.isLegacy, false);
    assert.equal(sessionLog.runs[0].status, "completed");
    const blobs = sessionLog.records.filter((record) => record.type === "blob");
    assert.deepEqual(blobs.map((record) => record.hash), request.messageHashes);
    for (const blob of blobs) {
      assert.equal(blob.hash, createHash("sha256").update(JSON.stringify(blob.payload)).digest("hex"));
    }
    assert.equal(request.messages, undefined);
    prefix = await readFile(path);
  } finally {
    await app.close();
  }

  const resumed = await boot([jsonlStorePlugin(path, true), sessionPlugin({ cwd })]);
  try {
    const session = resumed.get(SessionToken);
    assert.deepEqual(session.resolveRequestMessages(request), [system, user]);
    assert.deepEqual(await readFile(path), prefix);
    await session.configure({ ...config, systemPrompt: "第二次配置" });
    assert.deepEqual((await readFile(path)).subarray(0, prefix.length), prefix);
    const sessionLog = await readSessionLog(path);
    assert.equal(sessionLog.records.filter((record) => record.type === "session").length, 1);
    assert.equal(sessionLog.records.at(-1).revision, 2);
  } finally {
    await resumed.close();
  }
});

test("写入和恢复的会话历史深度冻结，仅复制查询数组", async t => {
  const { cwd } = await tempProject(t);
  const store = memoryStorePlugin();
  const app = await boot([store, sessionPlugin({ cwd })]);
  const session = app.get(SessionToken);
  await session.configure(config);
  await session.startRun({ runId: "run", kind: "task", rootTaskId: "root" });
  await session.appendMessage("run", user);
  const assistant = { role: "assistant", stopReason: "stop", timestamp: 2, content: [
    { type: "thinking", thinking: "推理", signature: "encoded-signature" },
    { type: "thinking", thinking: "", redactedData: "encoded-redaction" },
  ] };
  await assert.rejects(session.appendMessage("run", { ...assistant, content: [{ ...assistant.content[0], signature: 42 }] }),
    /message 必须为对话消息/);
  await session.appendMessage("run", assistant);
  await session.appendRequest({ runId: "run", callId: "raw", index: 1, configuration: 1, role: "lead",
    contextHooks: [], messages: [system, user, assistant] });
  const initial = session.records();
  await app.close();

  const restored = await boot([memoryStorePlugin(initial), sessionPlugin({ cwd })]);
  t.after(() => restored.close());
  for (const current of [session, restored.get(SessionToken)]) {
    const records = current.records();
    const snapshot = current.snapshot();
    assert.notEqual(records, current.records());
    assert.notEqual(snapshot, current.snapshot());
    assert.equal(records.at(-1), current.records().at(-1));
    assert.equal(snapshot.at(-1), current.snapshot().at(-1));
    assert.equal(snapshot.at(-1), current.activeContext().at(-1));
    assert.equal(snapshot.at(-1), records.findLast(record => record.type === "message").message);
    assert.throws(() => { records.at(-1).messageHashes.push("改写"); }, TypeError);
    assert.throws(() => { snapshot.at(-1).content[0].signature = "改写"; }, TypeError);
    const blob = records.findLast(record => record.type === "blob");
    assert.throws(() => { blob.payload.content[1].redactedData = "改写"; }, TypeError);
    records.length = 0;
    snapshot.pop();
    assert.equal(current.records().length, initial.length);
    assert.deepEqual(current.snapshot().at(-1), assistant);
  }
});

test("追加与回放拒绝孤立、错配、跨 run 和重复工具结果，接受未闭合批次前缀", async t => {
  const { cwd } = await tempProject(t);
  const app = await boot([memoryStorePlugin(), sessionPlugin({ cwd })]);
  t.after(() => app.close());
  const session = app.get(SessionToken);
  await session.configure(config);
  await session.startRun({ runId: "run", kind: "task", rootTaskId: "root" });
  await session.appendMessage("run", user);
  const result = { role: "toolResult", toolCallId: "first", toolName: "read", content: [], isError: false, timestamp: 1 };
  async function rejectBoth(message, runId = "run") {
    const prefix = session.records();
    await assert.rejects(session.appendMessage(runId, message), /toolResult.*当前批次/);
    assert.throws(() => parseSessionLogV4(encode([...prefix, { type: "message", id: "bad", runId, message }])),
      /toolResult.*当前批次/);
    assert.deepEqual(session.records(), prefix);
  }

  await rejectBoth(result);
  await session.appendMessage("run", { role: "assistant", stopReason: "toolUse", timestamp: 1,
    content: ["first", "second"].map(id => ({ type: "toolCall", id, name: "read", arguments: {} })) });
  await rejectBoth({ ...result, toolCallId: "unknown" });
  await rejectBoth({ ...result, toolName: "other" });
  await rejectBoth(result, "other-run");
  await session.appendMessage("run", result);
  await rejectBoth(result);
  assert.deepEqual(parseSessionLogV4(encode(session.records())), session.records());
  await session.appendMessage("run", { ...result, toolCallId: "second" });
  await rejectBoth({ ...result, toolCallId: "second" });
  assert.deepEqual(parseSessionLogV4(encode(session.records())), session.records());
});

test("JSONL 部分写入后回滚并同步，当前句柄停止追加，重新打开可继续写入", async (t) => {
  const workspace = await tempProject(t);
  const path = join(workspace.sessionsDir, "failure.jsonl");
  const initial = [header(workspace.cwd), { ...config, type: "configuration", revision: 1 }];
  const app = await boot([jsonlStorePlugin(path)]);
  const probe = await open(path, "r");
  try {
    const prototype = Object.getPrototypeOf(probe);
    const realWrite = prototype.writeFile;
    const realSync = prototype.sync;
    const sync = t.mock.method(prototype, "sync", function () { return realSync.call(this); });
    t.mock.method(prototype, "writeFile", async function (data, ...options) {
      if (typeof data === "string" && data.includes("FAULT_PARTIAL_LINE")) {
        await realWrite.call(this, data.slice(0, 19), ...options);
        throw new Error("注入部分写入失败");
      }
      return realWrite.call(this, data, ...options);
    });
    const store = app.get(StoreToken);
    assert.deepEqual(await store.load(), []);
    await Promise.all([store.append(initial[0]), store.append(initial[1], { sync: true })]);
    assert.equal(sync.mock.callCount(), 1);
    const firstLoad = await store.load();
    assert.deepEqual(firstLoad, initial);
    firstLoad[0].sessionId = "只修改读取结果";
    assert.deepEqual(await store.load(), initial);
    const failed = { ...initial[1], revision: 2, systemPrompt: "FAULT_PARTIAL_LINE" };
    const [first, queued] = await Promise.allSettled([store.append(failed), store.append(initial[1])]);
    assert.match(first.reason.message, /注入部分写入失败/);
    assert.match(queued.reason.message, /写入失败，不能继续追加/);
    assert.equal(sync.mock.callCount(), 2);
    assert.equal(await readFile(path, "utf8"), encode(initial));
    assert.deepEqual(await store.load(), initial);
    await assert.rejects(store.append(initial[1]), /不能继续追加/);
    const close = store.close();
    assert.strictEqual(close, store.close());
    await close;
    await assert.rejects(access(`${path}.lock`), { code: "ENOENT" });
    await assert.rejects(store.append(initial[1]), /不能继续追加/);
  } finally {
    await probe.close();
    await app.close();
  }
  const resumed = await boot([jsonlStorePlugin(path, true)]);
  try {
    const store = resumed.get(StoreToken);
    assert.deepEqual(await store.load(), initial);
    const next = { ...initial[1], revision: 2, systemPrompt: "恢复后的配置" };
    await store.append(next);
    assert.deepEqual((await readSessionLog(path)).records, [...initial, next]);
  } finally {
    await resumed.close();
  }
});

test("JSONL 截断未提交尾部失败时保留写入和回滚诊断，停止后续追加", async (t) => {
  const workspace = await tempProject(t);
  const path = join(workspace.sessionsDir, "rollback-failure.jsonl");
  const app = await boot([jsonlStorePlugin(path)]);
  const probe = await open(path, "r");
  try {
    const store = app.get(StoreToken);
    const initial = header(workspace.cwd);
    await store.append(initial);
    const prototype = Object.getPrototypeOf(probe);
    const realWrite = prototype.writeFile;
    const partial = '{"type":';
    t.mock.method(prototype, "writeFile", async function () {
      await realWrite.call(this, partial);
      throw new Error("注入部分写入失败");
    });
    t.mock.method(prototype, "truncate", async () => { throw new Error("注入截断失败"); });
    await assert.rejects(store.append(initial), /注入部分写入失败.*回滚未提交尾部失败.*注入截断失败/);
    await assert.rejects(store.append(initial), /不能继续追加/);
    assert.deepEqual(await store.load(), [initial]);
    assert.equal(await readFile(path, "utf8"), encode([initial]) + partial);
  } finally {
    await probe.close();
    await app.close();
  }
});

test("写锁沿用 canonical 路径，诊断活跃、遗留和空锁", async (t) => {
  const workspace = await tempProject(t);
  const path = join(workspace.sessionsDir, "lock.jsonl");
  const lockPath = `${path}.lock`;
  const alias = join(workspace.scratchDir, "alias.jsonl");
  const app = await boot([jsonlStorePlugin(path)]);
  try {
    await symlink(path, alias);
    const lock = await inspectLock(alias);
    assert.equal(lock.path, `${await realpath(path)}.lock`);
    assert.equal(lock.pid, process.pid);
    assert.equal(lock.status, "active");
    await assert.rejects(boot([jsonlStorePlugin(alias, true)]), /EEXIST/);
  } finally {
    await app.close();
  }
  assert.equal(await inspectLock(alias), undefined);
  const stale = '{"pid":2147483647}\n';
  await writeFile(lockPath, stale, { flag: "wx" });
  assert.equal((await inspectLock(path)).status, "stale");
  await assert.rejects(boot([jsonlStorePlugin(path, true)]), /EEXIST/);
  assert.equal(await readFile(lockPath, "utf8"), stale);
  await writeFile(lockPath, "");
  assert.equal((await inspectLock(path)).status, "unknown");
});

test("写入拒绝有多个硬链接的会话，并清理启动时创建的锁", async (t) => {
  const workspace = await tempProject(t);
  const path = join(workspace.sessionsDir, "session.jsonl");
  const alias = join(workspace.scratchDir, "alias.jsonl");
  const records = [header(workspace.cwd), { ...config, type: "configuration", revision: 1 }];
  await writeFile(path, encode(records));
  await link(path, alias);
  for (const candidate of [path, alias]) {
    await assert.rejects(boot([jsonlStorePlugin(candidate, true)]), /硬链接/);
    await assert.rejects(access(`${candidate}.lock`), { code: "ENOENT" });
    assert.deepEqual((await readSessionLog(candidate)).records, records);
  }
  await unlink(alias);
  const app = await boot([jsonlStorePlugin(path, true)]);
  await app.close();
});

test("v1/v2/v3 只读兼容，保留开放 run 并严格校验各版本", async (t) => {
  const workspace = await tempProject(t);
  for (const version of [1, 2, 3]) {
    const path = join(workspace.sessionsDir, `legacy-v${version}.jsonl`);
    const prefix = [
      header(workspace.cwd, version),
      { ...config, type: "configuration", revision: 1,
        ...(version === 2 ? { sourceReport: { manifestHash: "manifest", processor: "cpu" } } : {}) },
      ...(version === 3 ? [{ type: "run-start", runId: "run", kind: "task" }] : []),
      { type: "message", runId: "run", message: user },
      { type: "request", runId: "run", index: 1, configuration: 1, contextHooks: [], messages: [system, user] },
    ];
    const text = encode(prefix);
    await writeFile(path, text);
    const read = await readSessionLog(path);
    assert.deepEqual(read, parseLegacySessionLog(text, path));
    assert.equal(read.version, version);
    assert.equal(read.isLegacy, true);
    assert.equal(read.runs[0].status, "open");
    assert.equal(read.runs[0].requests, 1);
    assert.deepEqual(read.records, prefix);
    await assert.rejects(boot([jsonlStorePlugin(path, true)]), /session|version/);
    assert.equal(await readFile(path, "utf8"), text);
    await assert.rejects(access(`${path}.lock`), { code: "ENOENT" });
    assert.throws(() => parseLegacySessionLog(encode([...prefix, prefix.at(-1)]), path), /request.index/);
  }
  const invalid = join(workspace.sessionsDir, "invalid-utf8.jsonl");
  await writeFile(invalid, Buffer.from([0xff, 0x0a]));
  await assert.rejects(readSessionLog(invalid), /非法 UTF-8/);
});

test("会话发现按项目隔离，初始化和 busy 跳过，损坏文件保留诊断", async (t) => {
  const workspace = await tempProject(t);
  const previous = process.env.SMELTER_HOME;
  let session;
  try {
    process.env.SMELTER_HOME = workspace.env.SMELTER_HOME;
    session = await newSessionFile(workspace.cwd);
  } finally {
    if (previous === undefined) delete process.env.SMELTER_HOME;
    else process.env.SMELTER_HOME = previous;
  }
  assert.equal(dirname(session.directory), workspace.sessionsDir);
  assert.match(basename(session.path), /^\d{4}-.*-[0-9a-f-]{36}\.jsonl$/);
  await assert.rejects(access(session.path), { code: "ENOENT" });

  const other = join(workspace.root, "other-project");
  await mkdir(other);
  assert.deepEqual((await listSessionFiles(other, workspace.sessionsDir)).sessions, []);
  const alias = join(workspace.scratchDir, "project-alias");
  await symlink(workspace.cwd, alias);
  const bytes = encode([header(session.cwd), { ...config, type: "configuration", revision: 1 }]);
  await writeFile(session.path, bytes);
  await utimes(session.path, 10, 10);
  const paths = ["empty", "header-only", "busy"].map((name) => join(session.directory, `${name}.jsonl`));
  const apps = [];
  try {
    for (const path of paths) apps.push(await boot([jsonlStorePlugin(path)]));
    await apps[1].get(StoreToken).append(header(session.cwd));
    await apps[2].get(StoreToken).append(header(session.cwd));
    await apps[2].get(StoreToken).append({ ...config, type: "configuration", revision: 1 });
    await appendFile(paths[1], Buffer.from([0x7b, 0x22]));
    await appendFile(paths[2], Buffer.from([0x7b, 0x22, 0xe4]));
    const list = await listSessionFiles(alias, workspace.sessionsDir);
    assert.deepEqual(list.diagnostics, []);
    assert.deepEqual(list.sessions.map(({ path }) => path), [session.path]);
    assert.deepEqual(paths.map((path) => list.entries.find((item) => item.path === path).status),
      ["initializing", "initializing", "busy"]);
    assert.equal((await continueSessionFile(alias, workspace.sessionsDir)).path, session.path);
    const invalid = join(session.directory, "invalid.jsonl");
    await writeFile(invalid, bytes.trimEnd());
    const report = await listSessionFiles(alias, workspace.sessionsDir);
    assert.equal(report.entries.find((item) => item.path === invalid).status, "invalid");
    await assert.rejects(continueSessionFile(alias, workspace.sessionsDir), /无效日志[\s\S]*invalid\.jsonl/);
  } finally {
    for (const app of apps) await app.close();
  }
});
