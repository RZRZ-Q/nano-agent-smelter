import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { link, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { CommandsToken, SessionToken, commandsPlugin, memoryStorePlugin, sessionPlugin } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { readAdmissions } from "@smelter/resources";
import { tempProject } from "@smelter/test-kit";
import { appendEpisode, memoryHygienePlugin, proposeMemoryUpdate, summarizeMemoryHealth } from "../dist/memory-hygiene.js";

const memory = ".smelter/memory";
const targetPath = `${memory}/topic.md`;
const admissions = `${memory}/admissions.jsonl`;
const events = `${memory}/episodes/events.jsonl`;
const digest = (text) => createHash("sha256").update(text).digest("hex");
const proposal = (text, expectedHash, path = targetPath) => ({
  targetPath: path, text, expectedHash, source: "会话 1", reason: "主题有新证据",
});

async function isolatedProject(t) {
  const project = await tempProject();
  const oldCwd = process.cwd();
  const oldEnv = Object.entries(project.env).map(([key]) => [key, process.env[key]]);
  t.after(async () => {
    process.chdir(oldCwd);
    for (const [key, value] of oldEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await project.cleanup();
  });
  process.chdir(project.cwd);
  Object.assign(process.env, project.env);
  return project;
}

test("更新已有主题时接受新版本，拒绝旧哈希，后续替代以及事件均保留历史", async (t) => {
  const { cwd } = await isolatedProject(t);
  await mkdir(join(cwd, memory), { recursive: true });
  await writeFile(join(cwd, targetPath), "已有主题");

  const accepted = await proposeMemoryUpdate(cwd, proposal("第一次更新", digest("已有主题")));
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.nextHash, digest("第一次更新"));
  const firstAudit = await readFile(join(cwd, admissions), "utf8");
  await appendEpisode(cwd, { summary: "第一次事件" });
  const firstEvent = await readFile(join(cwd, events), "utf8");

  const rejected = await proposeMemoryUpdate(cwd, proposal("冲突的候选", digest("已有主题")));
  assert.equal(rejected.status, "rejected");
  assert.deepEqual(rejected.conflict, { expectedHash: digest("已有主题"), actualHash: accepted.nextHash });
  assert.equal(await readFile(join(cwd, targetPath), "utf8"), "第一次更新");

  const superseded = await proposeMemoryUpdate(cwd, proposal("第二次更新", accepted.nextHash));
  assert.equal(superseded.status, "superseded");
  assert.equal(superseded.previousHash, accepted.nextHash);
  assert.equal(await readFile(join(cwd, targetPath), "utf8"), "第二次更新");
  assert.ok((await readFile(join(cwd, admissions), "utf8")).startsWith(firstAudit));
  assert.deepEqual(await readAdmissions(cwd), [accepted, rejected, superseded]);
  assert.equal(await readFile(join(cwd, events), "utf8"), firstEvent);
  await appendEpisode(cwd, { summary: "第二次事件" });
  assert.equal(await readFile(join(cwd, events), "utf8"), `${firstEvent}{"summary":"第二次事件"}\n`);
});

for (const afterCrash of [false, true]) {
  test(`${afterCrash ? "回收崩溃进程的锁和申领后，" : ""}两个进程使用同一基线更新时，只有一个接受`, async (t) => {
    const { cwd, env } = await isolatedProject(t);
    await mkdir(join(cwd, memory), { recursive: true });
    await writeFile(join(cwd, targetPath), "共享基线");
    const lock = join(cwd, memory, ".admissions.lock");
    if (afterCrash) {
      const pid = 0x7fff_ffff;
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      const owner = JSON.stringify({ pid, hostname: hostname(), createdAt: new Date().toISOString() });
      await writeFile(lock, owner + "\n");
      const { dev, ino, birthtimeNs, ctimeNs } = await fs.stat(lock, { bigint: true });
      await symlink(owner, `${lock}.reclaim-${dev}-${ino}-${birthtimeNs}-${ctimeNs}-0`);
    }
    const module = new URL("../dist/memory-hygiene.js", import.meta.url).href;
    const worker = `
      import { proposeMemoryUpdate } from ${JSON.stringify(module)};
      const result = await proposeMemoryUpdate(process.cwd(), JSON.parse(process.argv[1]));
      console.log(JSON.stringify(result));
    `;
    const run = async (text) => {
      const { stdout } = await promisify(execFile)(process.execPath, [
        "--input-type=module", "--eval", worker, JSON.stringify(proposal(text, digest("共享基线"))),
      ], { cwd, env });
      return JSON.parse(stdout);
    };

    const results = await Promise.all([run("候选一"), run("候选二")]);
    assert.deepEqual(results.map(({ status }) => status).sort(), ["accepted", "rejected"]);
    const [accepted, rejected] = await readAdmissions(cwd);
    assert.equal(accepted.status, "accepted");
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.conflict.actualHash, accepted.nextHash);
    assert.equal(digest(await readFile(join(cwd, targetPath))), accepted.nextHash);
    assert.deepEqual((await fs.readdir(join(cwd, memory))).sort(), ["admissions.jsonl", "topic.md"]);
  });
}

test("原子替换前复核哈希，保留准备期间发生的外部编辑", async (t) => {
  const { cwd } = await isolatedProject(t);
  const target = join(cwd, targetPath);
  await mkdir(join(cwd, memory), { recursive: true });
  await writeFile(target, "提议前");
  const originalOpen = fs.open;
  const interceptor = t.mock.method(fs, "open", async (path, ...args) => {
    const handle = await originalOpen(path, ...args);
    if (basename(path).startsWith(".memory-")) await writeFile(target, "提议期间的外部编辑");
    return handle;
  });
  syncBuiltinESMExports();
  try {
    const result = await proposeMemoryUpdate(cwd, proposal("候选", digest("提议前")));
    assert.equal(result.status, "rejected");
    assert.equal(result.conflict.actualHash, digest("提议期间的外部编辑"));
    assert.equal(await readFile(target, "utf8"), "提议期间的外部编辑");
    assert.deepEqual(await readAdmissions(cwd), [result]);
  } finally {
    interceptor.mock.restore();
    syncBuiltinESMExports();
  }
});

test("拒绝项目记忆目录越界、两份追加日志及其别名", async (t) => {
  const { cwd } = await isolatedProject(t);
  await mkdir(join(cwd, memory), { recursive: true });
  const outside = join(cwd, "outside.md");
  await writeFile(outside, "记忆目录外");
  await symlink(outside, join(cwd, memory, "escape.md"));
  await assert.rejects(proposeMemoryUpdate(cwd, proposal("候选", null, "outside.md")), /超出项目记忆目录/);
  await assert.rejects(proposeMemoryUpdate(cwd, proposal("候选", null, `${memory}/escape.md`)), /超出项目记忆目录/);
  assert.equal(await readFile(outside, "utf8"), "记忆目录外");

  await proposeMemoryUpdate(cwd, proposal("创建主题", null));
  await appendEpisode(cwd, { summary: "保留事件" });
  const before = await Promise.all([admissions, events].map((path) => readFile(join(cwd, path), "utf8")));
  await symlink(join(cwd, admissions), join(cwd, memory, "audit-alias.md"));
  await link(join(cwd, events), join(cwd, memory, "events-alias.md"));
  for (const path of [admissions, events, `${memory}/audit-alias.md`, `${memory}/events-alias.md`]) {
    await assert.rejects(proposeMemoryUpdate(cwd, proposal("候选", null, path)), /仅允许通过专用接口追加/);
  }
  assert.deepEqual(await Promise.all([admissions, events].map((path) => readFile(join(cwd, path), "utf8"))), before);
});

test("记忆根和准入日志符号链接不能将更新重定向到其他目录", async (t) => {
  const { cwd, scratchDir } = await isolatedProject(t);
  const outside = join(scratchDir, "outside.jsonl");
  await writeFile(outside, "外部内容\n");
  await mkdir(join(cwd, ".smelter"));
  await symlink(scratchDir, join(cwd, memory), "dir");
  await assert.rejects(proposeMemoryUpdate(cwd, proposal("候选", null)), /记忆目录必须/);
  await assert.rejects(summarizeMemoryHealth(cwd), /记忆目录必须/);

  const safeRoot = join(cwd, "nested");
  await mkdir(join(safeRoot, memory), { recursive: true });
  await symlink(outside, join(safeRoot, admissions));
  await assert.rejects(proposeMemoryUpdate(safeRoot, proposal("候选", null)), /超出项目记忆目录/);
  await assert.rejects(readFile(join(safeRoot, targetPath)), { code: "ENOENT" });
  assert.equal(await readFile(outside, "utf8"), "外部内容\n");
});

test("健康摘要统计索引字节、主题、事件索引和审计，/memory 从会话目录查找项目", async (t) => {
  const { cwd } = await isolatedProject(t);
  assert.deepEqual(await summarizeMemoryHealth(cwd), {
    memoryBytes: 0, topicFiles: [], episodesIndex: "missing",
    admissions: { accepted: 0, rejected: 0, rejectedConflicts: 0, superseded: 0 },
  });
  const canonical = await realpath(cwd);
  await proposeMemoryUpdate(cwd, proposal("导航", null, join(canonical, memory, "MEMORY.md")));
  await proposeMemoryUpdate(cwd, proposal("主题", null, `${memory}/topics/subject.md`));
  await proposeMemoryUpdate(cwd, proposal("事件索引", null, `${memory}/episodes/index.md`));
  await proposeMemoryUpdate(cwd, proposal("过期候选", null, `${memory}/topics/subject.md`));

  assert.deepEqual(await summarizeMemoryHealth(cwd), {
    memoryBytes: Buffer.byteLength("导航"), topicFiles: ["topics/subject.md"], episodesIndex: "present",
    admissions: { accepted: 3, rejected: 1, rejectedConflicts: 1, superseded: 0 },
  });

  const child = join(cwd, "src");
  await mkdir(child);
  const app = await boot([memoryStorePlugin(), sessionPlugin({ cwd: child }), commandsPlugin(), memoryHygienePlugin()]);
  t.after(() => app.close());
  const output = [];
  await app.get(CommandsToken).get("memory").run({ args: "", session: app.get(SessionToken), write: text => output.push(text) });
  assert.match(output.join(""), /记忆健康状态[\s\S]*MEMORY\.md：6 字节[\s\S]*topics\/subject\.md/);
  assert.match(output.join(""), /episodes\/index\.md：已存在[\s\S]*接受 3，拒绝 1（冲突 1），替代 0/);
  assert.match(output.join(""), /最近准入审计[\s\S]*"status":"rejected"[\s\S]*"status":"accepted"/);
});
