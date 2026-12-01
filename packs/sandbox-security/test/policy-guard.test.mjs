import assert from "node:assert/strict";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ExecutorToken, HooksToken, hooksPlugin, serialExecutorPlugin, toolsPlugin } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { tempProject } from "@smelter/test-kit";
import { createHostEnvironment, writePlugin } from "@smelter/tools";
import { policyGuardPlugin } from "../dist/policy-guard.js";

function runScope(environment) {
  return { environment, signal: new AbortController().signal, rootTaskId: "task", sessionId: "session", runId: "run" };
}

async function checkTool(t, cwd, policy, environment = createHostEnvironment({ root: cwd })) {
  const app = await boot([hooksPlugin(), policyGuardPlugin(policy)]);
  t.after(() => app.close());
  const scope = runScope(environment);
  return (name, args = {}) => app.get(HooksToken).checkTool({
    name, args, cwd, callId: "call", scope, signal: scope.signal,
  });
}

test("工具允许列表限制范围，禁止列表优先于允许和审批", async t => {
  const { cwd } = await tempProject(t);
  const check = await checkTool(t, cwd, {
    allowTools: ["read", "write", "edit"],
    denyTools: ["write"],
    requireApprovalTools: ["write", "edit"],
  });
  assert.equal((await check("read")).decision, "allow");
  assert.equal((await check("bash")).decision, "deny");
  assert.equal((await check("write")).decision, "deny");
  assert.equal((await check("edit")).decision, "suspend");

  const denyAll = await checkTool(t, cwd, { allowTools: [] });
  assert.equal((await denyAll("read")).decision, "deny");
});

test("写入规则限制目录并拒绝目标及父路径上的符号链接", async t => {
  const { cwd } = await tempProject(t);
  const inside = join(cwd, "allowed");
  const outside = join(cwd, "allowed-other");
  await Promise.all([mkdir(join(inside, "nested"), { recursive: true }), mkdir(outside)]);
  await Promise.all([
    writeFile(join(inside, "existing.txt"), "inside"),
    writeFile(join(outside, "existing.txt"), "outside"),
    symlink(inside, join(cwd, "inside-link"), "dir"),
    symlink(join(inside, "nested"), join(inside, "inside-dir-link"), "dir"),
    symlink(join(inside, "existing.txt"), join(inside, "inside-file-link")),
    symlink(outside, join(inside, "outside-link"), "dir"),
    symlink(join(outside, "existing.txt"), join(inside, "file-link")),
    symlink(join(outside, "absent.txt"), join(inside, "dangling-link")),
  ]);

  const check = await checkTool(t, cwd, { allowWriteRoots: ["allowed"] });
  assert.equal((await check("edit", { path: "allowed/existing.txt" })).decision, "allow");
  assert.equal((await check("write", { path: join(inside, "nested", "new.txt") })).decision, "allow");
  assert.equal((await check("read", { path: "allowed-other/existing.txt" })).decision, "allow");
  for (const path of [
    "allowed-other/new.txt", "inside-link/new.txt", "allowed/inside-dir-link/new.txt", "allowed/inside-file-link",
    "allowed/outside-link/new.txt", "allowed/file-link", "allowed/dangling-link",
  ]) {
    assert.equal((await check("write", { path })).decision, "deny", path);
  }
  assert.equal((await check("edit", { path: "allowed/file-link" })).decision, "deny");
  const linkedRoot = await checkTool(t, cwd, { allowWriteRoots: ["inside-link"] });
  assert.equal((await linkedRoot("write", { path: "allowed/existing.txt" })).decision, "deny");

  const environment = createHostEnvironment({ root: cwd });
  const worktree = await checkTool(t, cwd, { allowWriteRoots: ["allowed"] }, { ...environment, kind: "git-worktree" });
  assert.equal((await worktree("write", { path: "allowed/new.txt" })).decision, "allow");
  const docker = await checkTool(t, cwd, { allowWriteRoots: ["allowed"] }, { ...environment, kind: "docker" });
  assert.equal((await docker("write", { path: "allowed/new.txt" })).decision, "deny");
});

test("命令正则在每次调用中独立匹配，命中时优先于审批", async t => {
  const { cwd } = await tempProject(t);
  const check = await checkTool(t, cwd, {
    denyCommandPatterns: [/\bblocked\b/gi, "^private"],
    requireApprovalTools: ["bash"],
  });
  assert.equal((await check("bash", { command: "echo BLOCKED" })).decision, "deny");
  assert.equal((await check("bash", { command: "echo BLOCKED" })).decision, "deny");
  assert.equal((await check("bash", { command: "private example" })).decision, "deny");
  assert.equal((await check("bash", { command: "echo approved" })).decision, "suspend");
  assert.throws(() => policyGuardPlugin({ denyCommandPatterns: ["["] }), /无效正则/);
});

test("审批断点绑定规范化策略哈希，策略变更后重新挂起", async t => {
  const { cwd } = await tempProject(t);
  const scope = runScope(createHostEnvironment({ root: cwd }));
  const calls = [{
    type: "toolCall", id: "write-call", name: "write", arguments: { path: "reviewed.txt", content: "approved" },
  }];
  const commits = [];
  const checkpoints = [];
  const options = {
    cwd, scope, notice() {},
    async commit(result) { commits.push(result); },
    async onSuspend(checkpoint) { checkpoints.push(checkpoint); },
  };
  const createExecutor = async policy => {
    const app = await boot([
      hooksPlugin(), toolsPlugin(), policyGuardPlugin(policy), writePlugin(), serialExecutorPlugin(),
    ]);
    t.after(() => app.close());
    return app.get(ExecutorToken);
  };
  const policy = {
    allowTools: ["write", "read"], allowWriteRoots: ["."],
    denyCommandPatterns: [/blocked/i, "private"], requireApprovalTools: ["write"],
  };
  const original = await createExecutor(policy);
  const paused = await original.executeBatch(calls, options);
  assert.equal(paused.status, "suspended");
  assert.equal(paused.checkpoint.hookOwner, "policy-guard");
  assert.match(paused.checkpoint.policyHash, /^[a-f0-9]{64}$/);

  const updated = await createExecutor({ ...policy, denyCommandPatterns: [/blocked/, "private"] });
  const approvedOptions = { ...options, approvedCheckpoint: paused.checkpoint };
  const stale = await updated.executeBatch(calls, approvedOptions);
  assert.equal(stale.status, "suspended");
  assert.notEqual(stale.checkpoint.policyHash, paused.checkpoint.policyHash);
  assert.deepEqual(checkpoints, [paused.checkpoint, stale.checkpoint]);
  assert.deepEqual(commits, []);
  await assert.rejects(readFile(join(cwd, "reviewed.txt")), { code: "ENOENT" });

  const equivalent = await createExecutor({
    requireApprovalTools: ["write", "write"],
    denyCommandPatterns: [/private/, /blocked/i],
    allowWriteRoots: [".", "."],
    allowTools: ["read", "write"],
    denyTools: [],
  });
  assert.equal((await equivalent.executeBatch(calls, approvedOptions)).status, "completed");
  assert.equal(commits.length, 1);
  assert.equal(commits[0].isError, false);
  assert.equal(await readFile(join(cwd, "reviewed.txt"), "utf8"), "approved");
});
