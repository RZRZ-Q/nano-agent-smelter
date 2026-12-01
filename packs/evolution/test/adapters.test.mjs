import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  ExecutorToken, HooksToken, SessionToken, ToolsToken, hooksPlugin, memoryStorePlugin,
  serialExecutorPlugin, sessionPlugin, toolsPlugin,
} from "@smelter/core";
import { boot } from "@smelter/kernel";
import { tempProject } from "@smelter/test-kit";
import { createHostEnvironment } from "@smelter/tools";
import { ProgramSkillRuntime, readEvolutionPrompt } from "../dist/adapters.js";
import { createEvolutionStore, encodeEvolutionResponse } from "../dist/store.js";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function propose(store, kind, name, files) {
  const responseBytes = encodeEvolutionResponse(files);
  const responseHash = digest(responseBytes);
  return store.propose({ kind, name, files, responseBytes,
    provenance: { sourceSessionId: "source", sourceRunId: "run", responseHash } });
}

async function review(store, version) {
  await store.trust({ ...version, reason: "已审阅测试候选" });
  await store.check(version);
  return store.accept(version);
}

test("适配器检查 Skill 文件集、提示词和插件模板，校验阶段不执行插件", async t => {
  const { cwd } = await tempProject(t);
  const store = createEvolutionStore({ root: cwd });
  const skill = "---\nname: useful\ndescription: '读取文档并追踪结果'\n---\n使用 notes/help.md。";
  const candidate = await propose(store, "skill", "useful", { "SKILL.md": skill, "notes/help.md": "资料" });
  assert.deepEqual(Object.keys((await store.check(candidate)).manifest), ["SKILL.md", "notes/help.md"]);
  await assert.rejects(store.check(await propose(store, "skill", "different", { "SKILL.md": skill })), /版本名称/);
  await assert.rejects(store.check(await propose(store, "skill", "useful", {
    "SKILL.md": skill, "notes/help.md": Buffer.from([0xff]),
  })), /UTF-8/);
  await assert.rejects(store.check(await propose(store, "skill", "useful", {
    "SKILL.md": skill.replace("'读取文档并追踪结果'", "false"),
  })), /字符串/);
  await store.check(await propose(store, "prompt", "guide", { "PROMPT.md": "请保留原始证据。" }));
  const tail = "---\nplacement: tail\n---\n请追加此提示词。";
  await store.check(await propose(store, "prompt", "guide", { "PROMPT.md": tail }));
  assert.deepEqual(readEvolutionPrompt(Buffer.from(tail)), { placement: "tail", text: "请追加此提示词。" });
  await assert.rejects(store.check(await propose(store, "prompt", "guide", {
    "PROMPT.md": tail.replace("tail", "replace"),
  })), /placement/);
  for (const [content, reason] of [["正文\0", /NUL/], ["文".repeat(6000), /字节/], [Buffer.from([0xc0]), /UTF-8/]]) {
    await assert.rejects(store.check(await propose(store, "prompt", "guide", { "PROMPT.md": content })), reason);
  }
  const plugin = await propose(store, "plugin", "plugin", { "index.ts": `import { HooksToken } from "@smelter/core";
export default {
  name: "plugin",
  requires: [HooksToken],
  async setup(ctx) { throw new Error("校验未执行 setup"); },
};` });
  await assert.rejects(store.check(plugin), /显式 trust/);
  await review(store, plugin);
  for (const [files, reason] of [
    [{ "helper.js": "export default {}" }, /入口/],
    [{ "index.js": '/* export default { name: "plugin", requires: [], setup(ctx) {} }; */' }, /默认导出/],
    [{ "index.js": 'export default { name: "plugin", requires: [], setup(ctx) { invalid =; }, };' }, /语法无效/],
  ]) {
    const invalid = await propose(store, "plugin", "plugin", files);
    await store.trust({ ...invalid, reason: "已审阅测试候选" });
    await assert.rejects(store.check(invalid), reason);
  }
});

async function runtimeHarness(t, program, options, additional = {}) {
  const { cwd } = await tempProject(t);
  const store = createEvolutionStore({ root: cwd });
  const version = await propose(store, "program", "useful", { "program.json": JSON.stringify(program), ...additional });
  await review(store, version);
  const calls = [];
  let decision = { allow: true };
  let text = "匹配预期";
  let runtime;
  const environment = createHostEnvironment({ root: cwd });
  const app = await boot([
    memoryStorePlugin(), sessionPlugin({ cwd }), hooksPlugin(), toolsPlugin(), serialExecutorPlugin(), {
      name: "program-test", requires: [SessionToken, HooksToken, ToolsToken],
      setup(ctx) {
        runtime = new ProgramSkillRuntime(ctx, store, options);
        for (const [name, readOnly] of [
          ["inspect", true], ["change", false], ["ordinary", true], ["mcp__test__inspect", true], ["mcp__test__change", false],
        ]) {
          ctx.get(ToolsToken).register("test", {
            schema: { name, description: name, parameters: { type: "object", required: ["value"],
              properties: { value: { type: "string" } }, additionalProperties: false } },
            effects: { readOnly },
            async execute(args, { scope }) {
              calls.push(["execute", name, args.value, scope.rootTaskId]);
              return { content: [{ type: "text", text }], details: { value: args.value } };
            },
          });
        }
        const hooks = ctx.get(HooksToken);
        hooks.beforeTool("policy", ({ name, args }) => {
          calls.push(["before", name, args.value]);
          return name === "ordinary" ? { allow: true } : decision;
        });
        hooks.afterTool("audit", ({ name }) => { calls.push(["after", name]); });
        hooks.onDenied("audit", ({ name }) => { calls.push(["denied", name]); });
      },
    },
  ]);
  t.after(() => app.close());
  const session = app.get(SessionToken);
  await session.configure({ model: { provider: "test", id: "test" }, systemPrompt: "测试", sources: [], tools: [], plugins: [] });
  const runId = "program-run";
  const rootTaskId = "program-task";
  const scope = { runId, rootTaskId, sessionId: session.header.sessionId, environment, signal: AbortSignal.timeout(5000) };
  await session.startRun({ kind: "plugin", runId, rootTaskId });
  async function run() {
    return runtime.run({ name: version.name, cwd, scope, args: { path: "资料" }, async fallback() {
      let fallback;
      await app.get(ExecutorToken).executeBatch([
        { type: "toolCall", id: randomUUID(), name: "ordinary", arguments: { value: "普通" } },
      ], { cwd, scope, notice() {}, async commit(output) { fallback = output; } });
      return fallback;
    } });
  }
  return { run, calls, session, store, version, setText(value) { text = value; }, setPolicy(value) { decision = value; } };
}

const step = (tool = "inspect") => ({ tool, args: { value: { $input: "path" } },
  expect: { textIncludes: "预期", details: { value: "资料" } } });
const macro = (dependencyFingerprint = {}, steps = [step()]) => ({ mode: "macro", dependencyFingerprint, steps });

test("宏使用模板和真实 Hook，拒绝写工具、拒绝与审批检查均不会被回退绕过", async t => {
  const current = await runtimeHarness(t, macro());
  assert.equal((await current.run()).status, "completed");
  assert.deepEqual(current.calls, [
    ["before", "inspect", "资料"], ["execute", "inspect", "资料", "program-task"], ["after", "inspect"],
  ]);
  current.setPolicy({ allow: false, reason: "拒绝读取" });
  assert.deepEqual(await current.run(), { status: "blocked", reason: "拒绝读取" });
  assert.deepEqual(current.calls.slice(-2), [["before", "inspect", "资料"], ["denied", "inspect"]]);
  current.setPolicy({ allow: "suspend", reason: "需要审批", policyHash: "policy" });
  assert.deepEqual(await current.run(), { status: "blocked", reason: "需要审批" });
  assert.equal(current.calls.filter(([kind]) => kind === "execute").length, 1);
  assert.equal(current.session.records().some(record => record.eventType === "program-skill-fallback"), false);
  const writable = await runtimeHarness(t, macro({}, [step("change")]));
  assert.match((await writable.run()).reason, /只读工具/);
  assert.deepEqual(writable.calls, []);
});

test("MCP 宏步骤同时要求只读效果和本地全名白名单", async t => {
  const tool = "mcp__test__inspect";
  for (const options of [undefined, { trustedReadOnlyMcpTools: ["inspect", "mcp__other__inspect"] }]) {
    const runtime = await runtimeHarness(t, macro({}, [step(tool)]), options);
    const result = await runtime.run();
    assert.equal(result.status, "failed");
    assert.match(result.reason, /本地只读白名单/);
    assert.deepEqual(runtime.calls, []);
  }
  const trusted = await runtimeHarness(t, macro({}, [step(tool)]), { trustedReadOnlyMcpTools: [tool] });
  assert.equal((await trusted.run()).status, "completed");
  assert.deepEqual(trusted.calls, [
    ["before", tool, "资料"], ["execute", tool, "资料", "program-task"], ["after", tool],
  ]);

  const writableTool = "mcp__test__change";
  const writable = await runtimeHarness(t, macro({}, [step(writableTool)]), { trustedReadOnlyMcpTools: [writableTool] });
  const result = await writable.run();
  assert.equal(result.status, "failed");
  assert.match(result.reason, /只读工具/);
  assert.deepEqual(writable.calls, []);
});

test("程序执行拒绝同一 UUID 下自洽更新的内容与清单", async t => {
  const { run, calls, store, version } = await runtimeHarness(t, macro());
  const { directory } = await store.readVersion(version);
  const body = JSON.stringify(macro({}, [step("ordinary")]));
  const { versionHash, ...metadata } = version;
  const hash = digest(body);
  metadata.manifest["program.json"] = { sha256: hash, bytes: Buffer.byteLength(body) };
  metadata.provenance.responseHash = hash;
  const manifest = { ...metadata, versionHash: digest(JSON.stringify(metadata)) };
  for (const [path, content] of [["program.json", body], ["../manifest.json", JSON.stringify(manifest)]]) {
    const file = resolve(directory, path);
    await chmod(file, 0o600);
    await writeFile(file, content);
  }
  assert.notEqual(manifest.versionHash, versionHash);
  assert.deepEqual((await store.readVersion(version)).version, manifest);
  await assert.rejects(run(), /versionHash 与选择记录不符/);
  assert.deepEqual(calls, []);
});

test("程序依赖漂移后记录已降级原因，回退沿普通工具的 Hook 路径", async t => {
  let revision = "r1";
  const current = await runtimeHarness(t, macro({ resources: revision }), { fingerprint: () => revision });
  assert.equal((await current.run()).status, "completed");
  revision = "r2";
  const result = await current.run();
  assert.equal(result.status, "fallback");
  assert.match(result.reason, /指纹变更/);
  assert.equal(result.result.toolName, "ordinary");
  assert.deepEqual(current.calls.slice(-3), [
    ["before", "ordinary", "普通"], ["execute", "ordinary", "普通", "program-task"], ["after", "ordinary"],
  ]);
  const [event] = current.session.records().filter(record => record.eventType === "program-skill-fallback");
  assert.equal(event.type, "plugin-event");
  assert.equal(event.runId, "program-run");
  assert.deepEqual(event.payload, { name: "useful", versionId: current.version.versionId, reason: result.reason,
    status: "degraded", kind: "program-skill-fallback" });
  revision = "r1";
  assert.equal((await current.run()).status, "fallback");
});

test("宏在最近窗口失败率超阈或连续失败时停止走程序路径", async t => {
  const byRate = await runtimeHarness(t, macro(), { windowSize: 4, consecutiveFailures: 3, failureRate: 0.49 });
  for (const [text, status] of [["缺失", "failed"], ["符合预期", "completed"], ["缺失", "failed"], ["符合预期", "completed"]]) {
    byRate.setText(text);
    assert.equal((await byRate.run()).status, status);
  }
  assert.match((await byRate.run()).reason, /窗口失败率/);
  assert.equal(byRate.calls.filter(([event, name]) => event === "execute" && name === "inspect").length, 4);
  const consecutive = await runtimeHarness(t, macro(), { consecutiveFailures: 2 });
  consecutive.setText("缺失");
  assert.equal((await consecutive.run()).status, "failed");
  const result = await consecutive.run();
  assert.equal(result.status, "fallback");
  assert.match(result.reason, /连续失败/);
});

test("仅有 HostEnvironment 时，受审沙箱脚本不执行", async t => {
  const current = await runtimeHarness(t, { mode: "sandbox-script", dependencyFingerprint: {}, script: "check.sh",
    expect: { textIncludes: "ok" } }, {}, { "check.sh": "printf ok" });
  assert.deepEqual(await current.run(), { status: "blocked", reason: "沙箱脚本需要显式配置独立 Docker 执行环境" });
  assert.deepEqual(current.calls, []);
});
