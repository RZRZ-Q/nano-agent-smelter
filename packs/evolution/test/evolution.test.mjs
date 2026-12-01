import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  CommandsToken, HooksToken, ResourcesToken, SessionToken, commandsPlugin, hooksPlugin,
  jsonlStorePlugin, memoryStorePlugin, parseSessionLogV4, sessionPlugin,
} from "@smelter/core";
import { boot } from "@smelter/kernel";
import { resourcesPlugin } from "@smelter/resources";
import { tempProject } from "@smelter/test-kit";
import { EvolutionToken, collectFeedbackContext, evolutionPlugin } from "../dist/evolution.js";
import { createEvolutionStore, encodeEvolutionResponse } from "../dist/store.js";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const config = {
  model: { provider: "test", id: "cpu" }, systemPrompt: "固定系统前缀", sources: [], tools: [], plugins: [],
};
const user = (content, timestamp = 0) => ({ role: "user", content, timestamp });
const ref = ({ kind, name, versionId }) => ({ kind, name, versionId });

async function install(t, project, options, storePlugin = memoryStorePlugin()) {
  const app = await boot([
    storePlugin, sessionPlugin({ cwd: project.cwd }), hooksPlugin(),
    resourcesPlugin({ memory: "off", userDir: project.env.SMELTER_HOME }), commandsPlugin(), evolutionPlugin(options),
  ]);
  t.after(() => app.close());
  const session = app.get(SessionToken);
  const commands = app.get(CommandsToken);
  return {
    session, resources: app.get(ResourcesToken), hooks: app.get(HooksToken), evolution: app.get(EvolutionToken), close: () => app.close(),
    async command(name, args = "") {
      const output = [];
      await commands.get(name).run({ args, session, write: (text) => output.push(text) });
      return output.join("\n");
    },
  };
}

function proposal(kind, name, files, sourceSessionId = "fixture", sourceRunId = "fixture") {
  const values = Object.values(files);
  const responseBytes = values.length === 1 ? values[0] : encodeEvolutionResponse(files);
  return { kind, name, files, responseBytes, provenance: { sourceSessionId, sourceRunId, responseHash: digest(responseBytes) } };
}

async function accept(store, evolution, version) {
  await store.check(ref(version));
  return await evolution.accept({ ...ref(version), baseSelection: version.baseSelection });
}

test("/feedback 保留初始目标和运行中补充，先记录反馈再生成提案", async (t) => {
  const project = await tempProject(t);
  const store = await createEvolutionStore({ root: project.cwd });
  const draft = proposal("prompt", "review", { "PROMPT.md": "先核对证据" }, "生成会话", "生成任务");
  let received;
  const { evolution, session, command } = await install(t, project, {
    store,
    proposeFromFeedback(context, signal) {
      signal.throwIfAborted();
      assert.equal(session.records().at(-1).eventType, "evolution-feedback");
      received = context;
      return draft;
    },
  });
  await assert.rejects(command("feedback", "   "), /用法/);
  assert.equal(await command("feedback", "单独记录"), "已记录反馈");
  assert.equal(received, undefined);
  await session.configure(config);

  await session.startRun({ runId: "earlier", rootTaskId: "earlier", kind: "task" });
  await session.appendMessage("earlier", user("先前任务"));
  const carried = await session.appendSupplement("earlier", "相同的补充");
  await session.appendMessage("earlier", user(carried.text, carried.timestamp), carried.id);
  await session.endRun({ runId: "earlier", modelRequests: 0, status: "cancelled" });
  await session.startRun({ runId: "task", rootTaskId: "task", kind: "task" });
  const initial = await session.appendMessage("task", user("初始目标"));
  const own = await session.appendSupplement("task", "相同的补充");
  await session.appendMessage("task", user(own.text, own.timestamp), own.id);
  await session.appendRequest({
    runId: "task", callId: "call", index: 1, configuration: 1, role: "lead", contextHooks: [],
    supplementIds: [carried.id, own.id],
    messages: [{ role: "system", content: config.systemPrompt, timestamp: 0 }, ...session.snapshot()],
  });
  const pending = await session.appendSupplement("task", "尚未物化的补充");
  await session.endRun({ runId: "task", modelRequests: 1, status: "limited" });

  const inputs = [
    { kind: "initial", id: initial.id, content: "初始目标" },
    ...[carried, own, pending].map(({ id, text }) => ({ kind: "supplement", id, content: text })),
  ];
  assert.deepEqual(collectFeedbackContext(session.records()), { sourceRunId: "task", userInputs: inputs });
  assert.match(await command("feedback", "保留原始目标\n并参考补充"), /已记录反馈并保存提案/);
  assert.deepEqual(received, {
    sourceRunId: "task", sourceSessionId: session.header.sessionId, userInputs: inputs, note: "保留原始目标\n并参考补充",
  });
  const [version] = await store.list();
  assert.deepEqual(version.provenance, draft.provenance);
  assert.equal(await store.selection(ref(version)), undefined);
  assert.match(await command("evolution"), new RegExp(`待接受提案\\n- prompt/review ${version.versionId}`));
  await accept(store, evolution, version);
  assert.match(await command("evolution"), /待接受提案\n- 无$/);

  const records = session.records();
  assert.deepEqual(parseSessionLogV4(records.map((entry) => JSON.stringify(entry) + "\n").join("")), records);
  const events = records.filter(({ type, eventType }) => type === "plugin-event" && eventType !== "evolution-pins");
  assert.deepEqual(events.map(({ owner, eventType }) => [owner, eventType]), [
    ["evolution", "evolution-feedback"], ["evolution", "evolution-feedback"], ["evolution", "evolution-proposed"], ["evolution", "evolution-accepted"],
  ]);
  assert.equal(events[1].runId, "task");
  assert.deepEqual(events[1].payload.inputIds, inputs.map(({ id }) => id));
  assert.equal(events[2].runId, "task");
  assert.equal(events[2].payload.versionId, version.versionId);
});

test("Evolution 固定已接受的 Skill 与 Prompt，回滚使用 CAS 且不改当前会话前缀", async (t) => {
  const project = await tempProject(t);
  const store = await createEvolutionStore({ root: project.cwd });
  const signal = new AbortController().signal;
  const skillText = "---\nname: review\ndescription: 核对引用\n---\n按需读取的 Skill 正文";
  const skillVersion = await store.propose(proposal("skill", "review", { "SKILL.md": skillText, "references/source.md": "参考内容" }));
  await accept(store, store, skillVersion);
  const first = await store.propose(proposal("prompt", "review", { "PROMPT.md": "第一版工作指引" }));
  const firstSelection = await accept(store, store, first);
  const tailText = "---\nplacement: tail\n---\n附加的工作指引";
  const tailPrompt = await store.propose(proposal("prompt", "notes", { "PROMPT.md": tailText }));
  await accept(store, store, tailPrompt);
  const starting = await install(t, project, { store });
  const second = await starting.evolution.propose(proposal("prompt", "review", { "PROMPT.md": "第二版工作指引" }));
  const secondSelection = await accept(store, starting.evolution, second);
  const current = await install(t, project, { store });
  const historical = await install(t, project, { store, pins: [ref(first), ref(skillVersion)] });
  const unaccepted = await store.propose(proposal("prompt", "review", { "PROMPT.md": "未接受提案" }));
  await assert.rejects(install(t, project, { store, pins: [ref(unaccepted)] }), /尚未接受/);

  const [prefix] = await current.hooks.collectStaticPrefixes();
  assert.match(prefix.text, /第二版工作指引/);
  assert.match(prefix.text, /核对引用/);
  assert.doesNotMatch(prefix.text, /按需读取的 Skill 正文|未接受提案|附加的工作指引/);
  for (const { hooks } of [starting, historical]) {
    assert.match((await hooks.collectStaticPrefixes())[0].text, /第一版工作指引/);
  }
  const snapshot = await current.resources.snapshot(signal);
  const { directory: skillDirectory } = await store.readVersion(ref(skillVersion));
  const { directory: promptDirectory } = await store.readVersion(ref(second));
  const { directory: tailDirectory } = await store.readVersion(ref(tailPrompt));
  const skillPath = resolve(skillDirectory, "SKILL.md");
  const referencePath = resolve(skillDirectory, "references/source.md");
  const promptPath = resolve(promptDirectory, "PROMPT.md");
  const tailPath = resolve(tailDirectory, "PROMPT.md");
  assert.deepEqual(snapshot.skills, [{
    path: skillPath, name: "review", description: "核对引用", source: "fixed", bodyHash: digest(skillText),
  }]);
  for (const [path, text] of [[skillPath, skillText], [referencePath, "参考内容"], [promptPath, "第二版工作指引"], [tailPath, tailText]]) {
    assert.deepEqual(await current.resources.readOverride(path, signal), { text, hash: digest(text) });
    assert.ok(snapshot.sources.some((source) => source.kind === "fixed" && source.path === path && source.hash === digest(text)));
  }
  const tail = {
    id: `prompt:notes:${tailPrompt.versionId}`, owner: "evolution", source: tailPath,
    text: "附加的工作指引", createdAt: tailPrompt.createdAt, stable: true,
  };
  const scope = { sessionId: current.session.header.sessionId, rootTaskId: "run", runId: "run", signal, environment: { root: project.cwd } };
  const prepareTail = (hooks) => hooks.prepareTail({
    cwd: project.cwd, scope, signal, committedMessages: [], tailObservations: [],
  });
  assert.deepEqual((await prepareTail(current.hooks)).observations, [tail]);
  assert.deepEqual((await prepareTail(historical.hooks)).observations, []);
  assert.equal(await historical.resources.readOverride(promptPath, signal), undefined);

  await assert.rejects(current.evolution.rollback({ kind: "prompt", name: "review", baseSelection: firstSelection.selectionHash }));
  assert.equal((await store.selection(ref(first))).versionId, second.versionId);
  await assert.rejects(current.command("rollback", "prompt review extra"), /用法/);
  assert.match(await current.command("rollback", "prompt review"), new RegExp(`已回滚 prompt/review 至 ${first.versionId}`));
  const rolledBack = await store.selection(ref(first));
  assert.equal(rolledBack.versionId, first.versionId);
  assert.deepEqual(await current.hooks.collectStaticPrefixes(), [prefix]);
  assert.deepEqual((await prepareTail(current.hooks)).observations, [tail]);
  assert.equal((await current.resources.readOverride(promptPath, signal)).text, "第二版工作指引");
  const events = current.session.records().filter(({ type, eventType }) => type === "plugin-event" && eventType !== "evolution-pins");
  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, "evolution-rolled-back");
  assert.equal(events[0].payload.baseSelection, secondSelection.selectionHash);
  assert.equal(events[0].payload.selectionHash, rolledBack.selectionHash);
});

test("Evolution 重开 JSONL 会话恢复首次固定的版本，拒绝同 UUID 下重写的资源", async t => {
  const project = await tempProject(t);
  const store = createEvolutionStore({ root: project.cwd });
  const path = resolve(project.sessionsDir, "evolution.jsonl");
  const addPrompt = async (text) => {
    const version = await store.propose(proposal("prompt", "review", { "PROMPT.md": text }));
    await accept(store, store, version);
    return version;
  };
  const first = await addPrompt("第一版固定提示");
  const initial = await install(t, project, { store }, jsonlStorePlugin(path));
  const prefix = await initial.hooks.collectStaticPrefixes();
  assert.match(prefix[0].text, /第一版固定提示/);
  const pinEvents = (session) => session.records().filter(({ eventType }) => eventType === "evolution-pins");
  const [saved] = pinEvents(initial.session);
  assert.equal(saved.type, "plugin-event");
  assert.equal(saved.owner, "evolution");
  assert.deepEqual(saved.payload.pins, [{ ...ref(first), versionHash: first.versionHash }]);
  await initial.close();

  const second = await addPrompt("第二版固定提示");
  const explicit = await install(t, project, { store, pins: [ref(second)] }, jsonlStorePlugin(path, true));
  assert.match((await explicit.hooks.collectStaticPrefixes())[0].text, /第二版固定提示/);
  assert.deepEqual(pinEvents(explicit.session), [saved]);
  await explicit.close();

  const resumed = await install(t, project, { store }, jsonlStorePlugin(path, true));
  assert.equal(resumed.session.header.sessionId, initial.session.header.sessionId);
  assert.deepEqual(pinEvents(resumed.session), [saved]);
  assert.deepEqual(await resumed.hooks.collectStaticPrefixes(), prefix);
  await resumed.close();

  await t.test("从旧 forge-pins 记录恢复首次固定的资源", async t => {
    const legacyPin = { ...saved, owner: "forge", eventType: "forge-pins" };
    const legacyRecords = resumed.session.records().map(record => record.type === "plugin-event" &&
      record.owner === saved.owner && record.eventType === saved.eventType ? legacyPin : record);
    await writeFile(path, legacyRecords.map(record => JSON.stringify(record) + "\n").join(""));
    const legacyResumed = await install(t, project, { store }, jsonlStorePlugin(path, true));
    assert.deepEqual(await legacyResumed.hooks.collectStaticPrefixes(), prefix);
    assert.deepEqual(legacyResumed.session.records(), legacyRecords);
  });

  const { versionHash, ...metadata } = first;
  const { directory } = await store.readVersion(first);
  const body = "同一 UUID 下重写的提示";
  const hash = digest(body);
  metadata.manifest["PROMPT.md"] = { sha256: hash, bytes: Buffer.byteLength(body) };
  metadata.provenance.responseHash = hash;
  const manifest = { ...metadata, versionHash: digest(JSON.stringify(metadata)) };
  for (const [name, content] of [["PROMPT.md", body], ["../manifest.json", JSON.stringify(manifest)]]) {
    const file = resolve(directory, name);
    await chmod(file, 0o600);
    await writeFile(file, content);
  }
  assert.notEqual(manifest.versionHash, versionHash);
  assert.deepEqual((await store.readVersion(first)).version, manifest);
  await assert.rejects(install(t, project, { store }, jsonlStorePlugin(path, true)), /versionHash/);
  await assert.rejects(install(t, project, { store, pins: [ref(first)] }), /versionHash/);
});
