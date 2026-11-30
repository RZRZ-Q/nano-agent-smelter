import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { tempProject } from "@smelter/test-kit";
import { createEvolutionStore, encodeEvolutionResponse, EvolutionConflictError } from "../dist/index.js";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function proposal(kind, name, files, responseBytes = encodeEvolutionResponse(files)) {
  return {
    kind, name, files, responseBytes,
    provenance: { sourceSessionId: "session-1", sourceRunId: "run-1", responseHash: hash(responseBytes) },
  };
}

test("不可变多文件提案支持 check、accept、rollback，当前选择跨 store 实例持久化", async (t) => {
  const { cwd } = await tempProject(t, "evolution-store-");
  const store = createEvolutionStore({ root: cwd });
  const target = { kind: "skill", name: "sample" };
  const firstFiles = {
    "SKILL.md": "---\nname: sample\ndescription: 示例技能\n---\n先核实，再汇报。",
    "references/notes.md": "核对日期和来源。\n",
  };
  const first = await store.propose(proposal(target.kind, target.name, firstFiles));
  assert.match(first.versionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(first.manifest, Object.fromEntries(Object.entries(firstFiles).map(([path, body]) =>
    [path, { sha256: hash(body), bytes: Buffer.byteLength(body) }])));
  assert.deepEqual((await store.readVersion(first)).files,
    Object.fromEntries(Object.entries(firstFiles).map(([path, body]) => [path, Buffer.from(body)])));
  assert.equal(await store.selection(target), undefined);
  await assert.rejects(store.accept(first), /check/);
  await store.check(first);
  const initial = await store.accept(first);
  assert.equal(initial.versionHash, first.versionHash);
  await assert.rejects(store.rollback({ ...target, baseSelection: initial.selectionHash }), /没有可回滚/);

  const second = await store.propose(proposal(target.kind, target.name, {
    ...firstFiles, "references/notes.md": "核对日期和来源，记录版本号。\n",
  }));
  assert.equal(second.baseSelection, initial.selectionHash);
  await store.check(second);
  const selected = await store.accept(second);
  const reopened = createEvolutionStore({ root: cwd });
  assert.deepEqual(await reopened.selections(), [selected]);
  assert.deepEqual(new Set((await reopened.list()).map(({ versionId }) => versionId)),
    new Set([first.versionId, second.versionId]));
  const rolled = await reopened.rollback({ ...target, baseSelection: selected.selectionHash });
  assert.equal(rolled.versionId, first.versionId);
  assert.equal(rolled.versionHash, first.versionHash);
  assert.deepEqual(await store.selection(target), rolled);
  assert.equal(await store.wasAccepted(second), true);

  const selections = join(cwd, ".smelter", "evolution", target.kind, target.name, "selections");
  for (const [base, action, selection] of [[null, "accept", initial], [selected.selectionHash, "rollback", rolled]]) {
    const { versionId, versionHash, selectionHash } = selection;
    const saved = JSON.parse(await readFile(join(selections, `${base ?? "initial"}.json`), "utf8"));
    assert.deepEqual(saved, { action, versionId, versionHash, selectionHash });
    assert.equal(selectionHash, hash(JSON.stringify([target.kind, target.name, base, action, versionId, versionHash])));
  }
  const rollbackPath = join(selections, `${selected.selectionHash}.json`);
  await chmod(rollbackPath, 0o600);
  await writeFile(rollbackPath, JSON.stringify({
    action: "rollback", versionId: rolled.versionId, versionHash: second.versionHash, selectionHash: rolled.selectionHash,
  }));
  await assert.rejects(reopened.selection(target), /演化选择记录与哈希不符/);
});

test("两个独立 store 的竞争写入只提交一个版本，accept 与 rollback 均拒绝旧 CAS", async (t) => {
  const { cwd } = await tempProject(t, "evolution-cas-");
  const left = createEvolutionStore({ root: cwd });
  const right = createEvolutionStore({ root: cwd });
  const target = { kind: "prompt", name: "guidance" };
  const baseline = await left.propose(proposal(target.kind, target.name, { "PROMPT.md": "起始提示" }));
  await left.check(baseline);
  const initial = await left.accept(baseline);

  const [a, b] = await Promise.all([
    left.propose(proposal(target.kind, target.name, { "PROMPT.md": "左提案" })),
    right.propose(proposal(target.kind, target.name, { "PROMPT.md": "右提案" })),
  ]);
  assert.equal(a.baseSelection, initial.selectionHash);
  assert.equal(b.baseSelection, initial.selectionHash);
  await Promise.all([left.check(a), right.check(b)]);
  const results = await Promise.allSettled([left.accept(a), right.accept(b)]);
  const selected = await left.selection(target);
  const loser = selected.versionId === a.versionId ? b : a;
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
  assert.ok(results.find(({ status }) => status === "rejected").reason instanceof EvolutionConflictError);
  await assert.rejects(right.accept({ ...loser, baseSelection: selected.selectionHash }), EvolutionConflictError);
  await assert.rejects(right.rollback({ ...target, baseSelection: initial.selectionHash }), EvolutionConflictError);
  const rolled = await right.rollback({ ...target, baseSelection: selected.selectionHash });
  assert.equal(rolled.versionId, baseline.versionId);
  await assert.rejects(left.accept(loser), EvolutionConflictError);
});

test("B17：发现越界父目录 symlink 后，外部路径仍为空", async (t) => {
  const { cwd, scratchDir } = await tempProject(t, "evolution-symlink-");
  const store = createEvolutionStore({ root: cwd });
  const input = proposal("prompt", "guidance", { "PROMPT.md": "内容" });
  await symlink(scratchDir, join(cwd, ".smelter"), "dir");
  await assert.rejects(store.propose(input), /符号链接/);
  assert.deepEqual(await readdir(scratchDir), []);

  const path = join(cwd, "other", "evolution", "prompt");
  await mkdir(path, { recursive: true });
  await symlink(scratchDir, join(path, "guidance"), "dir");
  const nested = createEvolutionStore({ root: cwd, directory: "other/evolution" });
  await assert.rejects(nested.propose(input), /符号链接/);
  assert.deepEqual(await readdir(scratchDir), []);
});

for (const [kind, files] of [
  ["skill", { "SKILL.md": "正文", "references/readme.md": "说明" }],
  ["prompt", { "PROMPT.md": "提示词" }],
  ["plugin", { "index.ts": "插件正文" }],
  ["program", { "program.json": "程序正文" }],
]) {
  test(`B17：${kind} 的响应 SHA-256 和实际候选字节均须匹配`, async (t) => {
    const { cwd } = await tempProject(t, "evolution-provenance-");
    let checks = 0;
    const store = createEvolutionStore({ root: cwd, adapters: [{ kind, check: () => { checks++; } }] });
    const input = proposal(kind, "sample", files);
    await assert.rejects(store.propose({
      ...input, provenance: { ...input.provenance, responseHash: "0".repeat(64) },
    }), /responseHash/);
    await assert.rejects(store.propose(proposal(kind, "sample", files, Buffer.from("另一份有效哈希的响应"))),
      /响应字节与候选文件不符/);
    assert.deepEqual(await store.list(), []);

    const version = await store.propose(input);
    assert.deepEqual((await store.readVersion(version)).version.provenance, input.provenance);
    if (kind === "plugin" || kind === "program") {
      await assert.rejects(store.check(version), /trust/);
      await assert.rejects(store.accept(version), /trust/);
      assert.equal(checks, 0);
      await assert.rejects(store.trust({ ...version, versionHash: "0".repeat(64), reason: "已人工审阅" }), /versionHash/);
      await store.trust({ ...version, reason: "已人工审阅" });
      await assert.rejects(store.accept(version), /check/);
    }
    await store.check(version);
    assert.equal(checks, 1);
    await store.accept(version);

    const artifact = join((await store.readVersion(version)).directory, Object.keys(files)[0]);
    await chmod(artifact, 0o600);
    await writeFile(artifact, Buffer.alloc(Buffer.byteLength(Object.values(files)[0]), 65));
    await assert.rejects(store.readVersion(version), /哈希与清单不符/);
  });
}

test("提案拒绝路径逃逸，写到一半失败时不发布版本目录", async (t) => {
  const { cwd } = await tempProject(t, "evolution-atomic-");
  const store = createEvolutionStore({ root: cwd });
  assert.throws(() => encodeEvolutionResponse({ "../outside": "内容" }), /安全的相对路径/);
  await assert.rejects(store.propose(proposal("prompt", "file-conflict", { file: "内容", "file/child": "冲突" })),
    /必须是普通目录/);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await readdir(join(cwd, ".smelter", "evolution", "prompt", "file-conflict", "versions")), []);
});

