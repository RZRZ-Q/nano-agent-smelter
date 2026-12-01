import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  ExecutionEnvironmentToken, HooksToken, LoopToken, SessionToken, ToolsToken, contextPlugin, hooksPlugin, jsonlStorePlugin,
  loopPlugin, serialExecutorPlugin, sessionPlugin, toolsPlugin,
} from "@smelter/core";
import { boot } from "@smelter/kernel";
import { assistantReply, createFakeModel, tempProject } from "@smelter/test-kit";
import { CaMeLToken, CapabilityLedger, camelGuardPlugin, mergeLabels, verifyCitations } from "../dist/camel.js";

const observer = { text() {}, notice() {} };
const mediaLabel = { sources: ["page"], trust: "untrusted", allowedSinks: ["write"], taintTags: ["external"] };
const tool = (id, name, args = {}) => ({ type: "toolCall", id, name, arguments: args });
const turn = (...content) => assistantReply({ content, stopReason: "toolUse" });
const events = (records, callId) => records.filter(record => record.type === "plugin-event" &&
  record.owner === "camel-guard" && (callId === undefined || record.payload.callId === callId));

async function readSessionRecords(path) {
  return (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
}

async function harness(t, options, beforeTool) {
  const { cwd, sessionsDir, cleanup } = await tempProject();
  const path = join(sessionsDir, "camel.jsonl");
  const apps = [];
  const executed = [];
  t.after(async () => {
    try {
      for (const app of apps.reverse()) await app.close();
    } finally {
      await cleanup();
    }
  });

  async function open(turns, resume = false) {
    const environment = { name: "test-environment", requires: [], setup(ctx) {
      ctx.provide(ExecutionEnvironmentToken, { kind: "test", root: cwd });
    } };
    const registration = { name: "test-tools", requires: [HooksToken, SessionToken, ToolsToken], setup(ctx) {
      const session = ctx.get(SessionToken);
      const hooks = ctx.get(HooksToken);
      if (beforeTool) ctx.defer(hooks.beforeTool(ctx.name, beforeTool));
      for (const name of ["browse", "bash", "write", "mcp__send", "mcp__local__send_report", "mcp_call", "transform"]) {
        ctx.defer(ctx.get(ToolsToken).register("test-tools", {
          schema: { name, description: "测试工具", parameters: { type: "object" } },
          async execute(args, { cwd, scope, signal }) {
            if (name !== "browse" && name !== "transform") {
              const last = session.records().at(-1);
              assert.equal(last.eventType, "camel-intent");
              if (name !== "mcp_call") assert.equal(last.payload.toolName, name);
            }
            const nested = name === "mcp_call" ? {
              name: `mcp__${args.server}__${args.tool.replace(/[^A-Za-z0-9_-]/g, "_")}`,
              callId: randomUUID(), args: args.arguments, cwd, scope, signal,
            } : undefined;
            if (nested) {
              const { decision, blockedBy, reason } = await hooks.checkTool(nested);
              if (decision !== "allow") {
                await hooks.notifyDenied({ ...nested, blockedBy, reason });
                return { content: [{ type: "text", text: reason }], isError: true, details: { blockedBy, reason } };
              }
            }
            executed.push({ name, args });
            const isError = args.arguments?.fail === true;
            const output = { content: [{ type: "text", text: isError ? "外部工具错误" : "测试输出" }], isError };
            if (nested) await hooks.notifyAfterTool({ ...nested, result: {
              ...output, role: "toolResult", toolCallId: nested.callId, toolName: nested.name, timestamp: Date.now(),
            } });
            return output;
          },
        }));
      }
    } };
    const app = await boot([
      jsonlStorePlugin(path, resume), sessionPlugin({ cwd }), environment, createFakeModel(turns).plugin,
      hooksPlugin(), toolsPlugin(), registration, camelGuardPlugin(options), contextPlugin(), serialExecutorPlugin(),
      loopPlugin({ systemPrompt: "测试", sources: [], plugins: [] }, { toolTimeoutMs: 5_000 }),
    ]);
    apps.push(app);
    return { app, loop: app.get(LoopToken), session: app.get(SessionToken), ledger: app.get(CaMeLToken) };
  }

  return { open, executed, path };
}

test("标签合并保留来源、最严格信任级别和汇点交集", () => {
  const derived = { sources: ["page", "file"], trust: "derived", allowedSinks: ["write", "edit"], taintTags: ["derived"] };
  const trusted = { sources: ["input"], trust: "trusted", taintTags: [] };
  assert.deepEqual(mergeLabels([trusted, derived, mediaLabel]), {
    sources: ["input", "page", "file"], trust: "untrusted", allowedSinks: ["write"], taintTags: ["derived", "external"],
  });
  assert.equal(mergeLabels([trusted, derived]).trust, "derived");
  assert.equal(mergeLabels([trusted]).allowedSinks, undefined);
  assert.deepEqual(mergeLabels([mediaLabel, { ...derived, allowedSinks: ["edit"] }]).allowedSinks, []);

  const ledger = new CapabilityLedger();
  ledger.set("page", mediaLabel);
  ledger.set("page", trusted);
  ledger.get("page").allowedSinks.push("bash");
  assert.deepEqual(ledger.get("page"), { ...mediaLabel, sources: ["page", "input"] });
  ledger.set("blocked", { ...mediaLabel, allowedSinks: undefined });
  ledger.set("blocked", { ...trusted, allowedSinks: ["write"] });
  assert.deepEqual(ledger.get("blocked").allowedSinks, []);
});

test("校验引用可找出缺失和伪造的来源，并支持自定义格式", () => {
  assert.deepEqual(verifyCitations("[source:page] [source:fake] [source:fake]", ["page", "file"]), {
    valid: false, missing: ["file"], forged: ["fake"],
  });
  const format = /\{\{([^}]+)\}\}/g;
  format.lastIndex = 4;
  assert.deepEqual(verifyCitations("{{page}} {{file}}", ["page", "file"], format), {
    valid: true, missing: [], forged: [],
  });
  assert.equal(format.lastIndex, 4);
});

test("受保护汇点拒绝未获授权的引用，允许授权引用并将回执写入会话", async t => {
  const { open, executed, path } = await harness(t, {
    classifySource: result => result.toolName === "browse" ? mediaLabel : undefined,
  });
  let runtime;
  runtime = await open([
    turn(tool("read", "browse")),
    () => {
      const ref = events(runtime.session.records(), "read")[0].payload.value.ref;
      assert.deepEqual(runtime.ledger.get(ref), mediaLabel);
      runtime.ledger.set("tagged", { sources: ["derived"], trust: "derived", taintTags: ["external"] });
      return turn(
        tool("blocked", "bash", { input: [{ valueRef: ref }] }),
        tool("embedded", "bash", { command: `echo ${ref}` }),
        tool("tagged", "write", { valueRef: "tagged" }),
        tool("unknown", "mcp__send", { valueRef: "unknown" }),
        tool("allowed", "write", { valueRef: ref }),
      );
    },
    assistantReply(),
  ]);
  assert.equal((await runtime.loop.run("处理来源", observer)).status, "completed");
  assert.deepEqual(executed.map(item => item.name), ["browse", "write"]);

  const saved = await readSessionRecords(path);
  for (const callId of ["blocked", "embedded", "tagged", "unknown"]) {
    assert.deepEqual(events(saved, callId).map(event => event.eventType), ["camel-intent", "camel-denied"]);
    assert.equal(events(saved, callId)[0].payload.decision, "deny");
  }
  assert.deepEqual(events(saved, "allowed").map(event => event.eventType), ["camel-intent", "camel-receipt"]);
  const effect = saved.findIndex(record => record.type === "message" && record.message.toolCallId === "allowed");
  assert.equal(saved[effect - 1].eventType, "camel-intent");
  assert.equal(saved[effect + 1].eventType, "camel-receipt");
  assert.deepEqual(events(saved, "allowed").at(-1).payload.value.label, mediaLabel);
});

test("控制流污点仅影响本次运行，显式值引用跨运行仍受保护", async t => {
  const { open, executed } = await harness(t, { propagateControlFlow: "run" });
  let ref;
  const runtime = await open([
    turn(tool("external", "browse"), tool("blocked", "bash")),
    turn(tool("continuation", "bash")),
    assistantReply(),
    () => turn(tool("write", "write"), tool("command", "bash"), tool("stale", "bash", { valueRef: ref })),
    assistantReply(),
  ]);
  assert.equal((await runtime.loop.run("读取外部来源后执行命令", observer)).status, "completed");
  assert.deepEqual(executed.map(item => item.name), ["browse"]);
  ref = events(runtime.session.records(), "external").at(-1).payload.value.ref;
  assert.equal((await runtime.loop.run("独立写入与执行", observer)).status, "completed");
  assert.deepEqual(executed.map(item => item.name), ["browse", "write", "bash"]);
  assert.match(events(runtime.session.records(), "blocked").at(-1).payload.reason, /本次运行控制流/);
  assert.match(events(runtime.session.records(), "continuation").at(-1).payload.reason, /本次运行控制流/);
  assert.match(events(runtime.session.records(), "stale").at(-1).payload.reason, /未经授权的值引用/);
  await runtime.app.close();

  const restored = await open([
    turn(tool("restored", "bash"), tool("restored-stale", "bash", { valueRef: ref })), assistantReply(),
  ], true);
  assert.equal((await restored.loop.run("重开会话后执行", observer)).status, "completed");
  assert.deepEqual(executed.map(item => item.name), ["browse", "write", "bash", "bash"]);
  assert.match(events(restored.session.records(), "restored-stale").at(-1).payload.reason, /未经授权的值引用/);
});

test("会话控制流污点跨 run 保留，重开后可重建标签并批准原工具调用", async t => {
  const { open, executed, path } = await harness(t, {
    propagateControlFlow: true,
    onViolation: "checkpoint",
    classifySource: result => result.toolName === "mcp__send"
      ? { sources: ["page"], trust: "derived", taintTags: ["external"] }
      : undefined,
  });
  let runtime;
  runtime = await open([
    turn(tool("external", "mcp__send")),
    () => {
      const ref = events(runtime.session.records(), "external").at(-1).payload.value.ref;
      return turn(tool("derive", "transform", { valueRef: ref }));
    },
    assistantReply(),
    turn(tool("command", "bash", { command: "echo test" })),
  ]);
  assert.equal((await runtime.loop.run("读取外部来源", observer)).status, "completed");
  const suspended = await runtime.loop.run("执行命令", observer);
  assert.equal(suspended.status, "suspended");
  assert.equal(suspended.checkpoint.callId, "command");
  assert.match(suspended.checkpoint.reason, /会话控制流/);
  assert.deepEqual(executed.map(item => item.name), ["mcp__send", "transform"]);
  const ref = events(runtime.session.records(), "external").at(-1).payload.value.ref;
  assert.equal(runtime.ledger.get(ref).trust, "derived");
  const derived = events(runtime.session.records(), "derive")[0].payload.value;
  await runtime.app.close();

  const restored = await open([], true);
  assert.equal(restored.ledger.get(ref).trust, "derived");
  assert.deepEqual(restored.ledger.get(derived.ref), derived.label);
  await restored.app.close();

  const saved = (await readSessionRecords(path)).filter(record => record.eventType !== "camel-receipt" || record.payload.callId !== "derive");
  await writeFile(path, saved.map(record => JSON.stringify(record) + "\n").join(""));
  const recovered = await open([assistantReply()], true);
  assert.deepEqual(recovered.ledger.get(derived.ref), derived.label);
  const completed = await recovered.loop.resumeCheckpoint(suspended.checkpoint.id, "approved", observer);
  assert.equal(completed.status, "completed");
  assert.deepEqual(executed.map(item => item.name), ["mcp__send", "transform", "bash"]);
  assert.deepEqual(events(recovered.session.records(), "command").map(event => event.eventType),
    ["camel-intent", "camel-intent", "camel-receipt"]);
});

test("延迟 MCP 调用与预先注册工具共用来源分类和汇点许可", async t => {
  const name = "mcp__local__send_report";
  const label = { ...mediaLabel, allowedSinks: [name] };
  const deferred = (id, args = {}, name = "send.report") => tool(id, "mcp_call", { server: "local", tool: name, arguments: args });
  const { open, executed } = await harness(t, { classifySource: result => result.toolName === name ? label : undefined });
  const runtime = await open([
    turn(tool("eager", name), deferred("deferred"), deferred("default", {}, "read")),
    () => {
      const value = id => events(runtime.session.records(), id).at(-1).payload.value;
      assert.deepEqual(runtime.ledger.get(value("eager").ref), label);
      assert.deepEqual(runtime.ledger.get(value("deferred").ref), label);
      const untrusted = value("default");
      assert.deepEqual(untrusted.label, { sources: [untrusted.ref], trust: "untrusted", allowedSinks: [], taintTags: ["external"] });
      return turn(
        deferred("allowed-deferred", { valueRef: value("eager").ref }),
        tool("allowed-eager", name, { valueRef: value("deferred").ref }),
        deferred("blocked-deferred", { valueRef: untrusted.ref }),
        tool("blocked-eager", name, { valueRef: untrusted.ref }),
      );
    },
    assistantReply(),
  ]);
  assert.equal((await runtime.loop.run("处理 MCP 来源", observer)).status, "completed");
  assert.deepEqual(executed.map(item => item.name), [name, "mcp_call", "mcp_call", "mcp_call", name]);
  for (const callId of ["blocked-deferred", "blocked-eager"]) {
    const denied = events(runtime.session.records(), callId).at(-1);
    assert.equal(denied.eventType, "camel-denied");
    assert.equal(denied.payload.toolName, name);
  }
});

test("恢复只为实际执行的 MCP 错误补回缺失回执", async t => {
  const classified = [];
  const { open, executed, path } = await harness(t, {
    classifySource(result) { classified.push([result.toolCallId, result.toolName]); },
  }, ({ callId }) => {
    if (callId === "checkpoint") return { allow: "suspend", policyHash: "test-policy", reason: "需要审批" };
    if (["blocked-by", "denied", "hook-denied"].includes(callId)) return { allow: false, reason: "拒绝测试调用" };
    return { allow: true };
  });
  const runtime = await open([
    turn(tool("blocked-by", "mcp__send"), tool("denied", "mcp__send"), tool("hook-denied", "mcp__send"),
      tool("checkpoint", "mcp__send"), tool("external-error", "mcp_call", { server: "local", tool: "send.report", arguments: { fail: true } })),
    assistantReply(),
  ]);
  const suspended = await runtime.loop.run("测试拒绝与外部错误", observer);
  assert.equal(suspended.status, "suspended");
  assert.equal((await runtime.loop.resumeCheckpoint(suspended.checkpoint.id, "rejected", observer)).status, "completed");
  assert.deepEqual(executed.map(item => item.name), ["mcp_call"]);
  const value = events(runtime.session.records(), "external-error").at(-1).payload.value;
  await runtime.app.close();

  const saved = (await readSessionRecords(path)).filter(record => record.eventType !== "camel-receipt");
  for (const record of saved) {
    if (record.type !== "message" || record.message.role !== "toolResult") continue;
    const { toolCallId, toolName, timestamp, isError } = record.message;
    assert.equal(isError, true);
    if (toolCallId === "denied") record.message.details = { denied: true };
    if (toolCallId === "hook-denied") record.message.details = { hookDenied: "test-tools" };
    if (toolCallId === "external-error") {
      assert.equal(toolName, "mcp_call");
      const digest = createHash("sha256").update(JSON.stringify([record.runId, toolCallId, timestamp, toolName])).digest("hex");
      assert.equal(value.ref, `camel:${digest}`);
    }
  }
  await writeFile(path, saved.map(record => JSON.stringify(record) + "\n").join(""));
  classified.length = 0;
  const restored = await open([], true);
  assert.deepEqual(classified, [["external-error", "mcp__local__send_report"]]);
  assert.deepEqual(restored.ledger.get(value.ref), value.label);
});

test("延迟 MCP 内层沿用已批准策略，内层拒绝在运行与恢复时均无标签", async t => {
  const classified = [];
  const nestedChecks = [];
  const name = "mcp__local__send_report";
  const { open, executed } = await harness(t, {
    onViolation: "checkpoint", propagateControlFlow: true,
    classifySource(result) { classified.push([result.toolCallId, result.toolName]); },
  }, input => {
    if (input.name === name) {
      nestedChecks.push(input.args);
      if (input.args.reject) return { allow: false, reason: "内层策略拒绝" };
    }
    return { allow: true };
  });
  const target = { server: "local", tool: "send.report" };
  const runtime = await open([turn(
    tool("inner-denied", "mcp_call", { ...target, arguments: { reject: true } }),
    tool("approved", "mcp_call", { ...target, arguments: { valueRef: "unknown" } }),
  )]);
  const suspended = await runtime.loop.run("需要审批的 MCP 调用", observer);
  assert.equal(suspended.status, "suspended");
  assert.equal(suspended.checkpoint.callId, "approved");
  assert.deepEqual(classified, []);
  assert.deepEqual(executed, []);
  const records = runtime.session.records();
  assert.deepEqual(events(records).map(event => event.eventType), ["camel-intent", "camel-intent"]);
  const { runId, message: rejection } = records.find(record => record.message?.toolCallId === "inner-denied");
  assert.deepEqual(rejection.details, { blockedBy: "test-tools", reason: "内层策略拒绝" });
  const deniedRef = `camel:${createHash("sha256").update(
    JSON.stringify([runId, rejection.toolCallId, rejection.timestamp, rejection.toolName]),
  ).digest("hex")}`;
  await runtime.session.appendPluginEvent({
    owner: "camel-guard", schemaVersion: "1", runId, eventType: "camel-receipt",
    payload: { phase: "receipt", callId: "inner-denied", toolName: name, isError: true, value: { ref: deniedRef, label: mediaLabel } },
  });
  await runtime.app.close();

  const restored = await open([assistantReply()], true);
  assert.equal(restored.ledger.get(deniedRef), undefined);
  assert.equal((await restored.loop.resumeCheckpoint(suspended.checkpoint.id, "approved", observer)).status, "completed");
  assert.deepEqual(nestedChecks, [{ reject: true }, { valueRef: "unknown" }]);
  assert.deepEqual(executed.map(item => item.name), ["mcp_call"]);
  assert.deepEqual(classified, [["approved", name]]);
  assert.deepEqual(events(restored.session.records(), "approved").map(event => event.eventType),
    ["camel-intent", "camel-intent", "camel-receipt"]);
});
