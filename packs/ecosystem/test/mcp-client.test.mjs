import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ExecutorToken, HooksToken, ToolsToken, hooksPlugin, serialExecutorPlugin, toolsPlugin } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { createMockFetch, tempProject } from "@smelter/test-kit";
import { createMcpConnection, McpServerNamesToken, mcpClientPlugin } from "../dist/mcp-client.js";

const inputSchema = { type: "object", required: ["text"], additionalProperties: false,
  properties: { text: { type: "string" } } };
const methods = result => result.trim().split("\n").map(line => JSON.parse(line).method);

async function nodeServer(project, echoName = "echo", expectedEnv = {}) {
  const path = join(project.cwd, "server.mjs");
  await writeFile(path, `
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
assert.equal(process.env.HOME, ${JSON.stringify(project.home)});
assert.equal(process.env.GIT_CONFIG_GLOBAL, "/dev/null");
for (const [key, expected] of ${JSON.stringify(Object.entries(expectedEnv))}) {
  assert.equal(process.env[key] ?? null, expected, key);
}
writeFileSync("server.pid", String(process.pid));
const inputSchema = ${JSON.stringify(inputSchema)};
const echoName = ${JSON.stringify(echoName)};
const tools = [
  { name: echoName, description: "回显", inputSchema, annotations: { readOnlyHint: true } },
  { name: "big", inputSchema, annotations: { readOnlyHint: "true" } },
  { name: "blocked", inputSchema }, { name: "unlisted", inputSchema },
];
let initialized = false;
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  appendFileSync("trace.jsonl", line + "\\n");
  assert.equal(msg.jsonrpc, "2.0");
  if (msg.method === "notifications/initialized") {
    assert.equal(msg.id, undefined);
    initialized = true;
    continue;
  }
  let result;
  if (msg.method === "initialize") {
    assert.deepEqual(msg.params.capabilities, {});
    assert.equal(msg.params.clientInfo.name, "nano-agent-smelter");
    result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
  } else {
    assert.ok(initialized);
    if (msg.method === "tools/list") {
      result = msg.params?.cursor === "p2" ? { tools: tools.slice(2) } : { tools: tools.slice(0, 2), nextCursor: "p2" };
    } else {
      assert.equal(msg.method, "tools/call");
      const { name, arguments: args } = msg.params;
      assert.ok([echoName, "big"].includes(name));
      const text = name === "big" ? "完整开头🙂" + "🙂".repeat(12_000) + "完整结尾🙂" : args.text;
      result = { content: [{ type: "text", text }], ...(args.text === "工具错误" ? { isError: true } : {}) };
    }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
}
`);
  return { name: "local", transport: "stdio", command: process.execPath, args: [path],
    cwd: project.cwd, env: project.env, timeoutMs: 5000, allowTools: [echoName, "big", "blocked"], denyTools: ["blocked"] };
}

async function setupPlugin(t, project, options, environment = { kind: "test", root: project.cwd, artifactsDir: project.scratchDir }) {
  const app = await boot([toolsPlugin(), hooksPlugin(), serialExecutorPlugin(), mcpClientPlugin(options)]);
  t.after(() => app.close());
  const tools = app.get(ToolsToken);
  tools.seal();
  const hooks = app.get(HooksToken);
  const executor = app.get(ExecutorToken);
  const completed = [];
  const scope = { runId: "test-run", rootTaskId: "test-root", sessionId: "test-session",
    signal: new AbortController().signal, environment };
  return { app, tools, hooks, executor, scope, completed, async invoke(name, args) {
    const result = await executor.executeBatch([{ name, arguments: args, id: `call-${completed.length}` }], {
      cwd: project.cwd, scope, notice() {}, async commit(message) { completed.push(message); },
    });
    assert.equal(result.status, "completed");
    return completed.at(-1);
  } };
}

test("MCP stdio 仅继承安全基础环境，并叠加显式配置的变量", async t => {
  const project = await tempProject(t);
  const PATH = dirname(process.execPath);
  const inherited = {
    ...project.env, PATH, OPENAI_API_KEY: "fixture", ANTHROPIC_API_KEY: "fixture",
    NODE_V8_COVERAGE: join(project.scratchDir, "coverage"),
  };
  const previous = Object.fromEntries(Object.keys(inherited).map(key => [key, process.env[key]]));
  Object.assign(process.env, inherited);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  for (const env of [undefined, { CUSTOM_MCP_VAR: "configured" }]) {
    const config = await nodeServer(project, "echo", {
      PATH, OPENAI_API_KEY: null, ANTHROPIC_API_KEY: null, NODE_V8_COVERAGE: null, CUSTOM_MCP_VAR: env?.CUSTOM_MCP_VAR ?? null,
    });
    const connection = createMcpConnection({ ...config, command: basename(process.execPath), env });
    try {
      assert.deepEqual((await connection.listTools()).map(tool => tool.name), ["echo", "big"]);
    } finally {
      await connection.close();
    }
  }
});

test("MCP stdio eager 通过工具钩子调用，过滤清单并将超长输出保存为工件", async t => {
  const project = await tempProject(t);
  const trace = join(project.cwd, "trace.jsonl");
  const { app, tools, hooks, completed, invoke } = await setupPlugin(t, project, { servers: [await nodeServer(project)] });
  assert.deepEqual(app.get(McpServerNamesToken).servers, ["local"]);
  assert.deepEqual(tools.definitions().map(tool => tool.name), ["mcp__local__echo", "mcp__local__big"]);
  // 未显式信任服务端注解时，默认一律按非只读处理。
  assert.deepEqual(tools.get("mcp__local__echo").effects, { readOnly: false });
  assert.deepEqual(tools.get("mcp__local__big").effects, { readOnly: false });
  assert.deepEqual(methods(await readFile(trace, "utf8")), ["initialize", "notifications/initialized", "tools/list", "tools/list"]);

  hooks.beforeTool("test-policy", input => input.args.text === "不发送"
    ? { allow: false, reason: "用户策略" } : { allow: true });
  const after = [];
  hooks.afterTool("test-audit", ({ result }) => {
    assert.deepEqual(completed.at(-1), result);
    after.push(result.toolName);
  });
  assert.equal((await invoke("mcp__local__echo", { text: "不发送" })).details.blockedBy, "test-policy");
  assert.equal((await invoke("mcp__local__echo", {})).isError, true);
  assert.equal((await invoke("mcp__local__echo", { text: "工具错误" })).isError, true);
  const output = await invoke("mcp__local__big", { text: "正常" });
  assert.equal(output.isError, false);
  assert.deepEqual(after, ["mcp__local__echo", "mcp__local__echo", "mcp__local__big"]);
  const text = output.content[0].text;
  assert.ok(Buffer.byteLength(text) <= 32 * 1024);
  assert.match(text, /完整开头🙂[\s\S]+完整结尾🙂/u);
  assert.doesNotMatch(text, /�/u);
  const { ref, bytes } = output.details.artifact;
  assert.ok(text.includes(ref));
  assert.equal(join(ref, ".."), project.scratchDir);
  assert.equal((await stat(ref)).mode & 0o777, 0o600);
  const full = await readFile(ref, "utf8");
  assert.equal(Buffer.byteLength(full), bytes);
  assert.equal(JSON.parse(full).content[0].text, "完整开头🙂" + "🙂".repeat(12_000) + "完整结尾🙂");
  assert.deepEqual(methods(await readFile(trace, "utf8")).slice(4), ["tools/call", "tools/call"]);
  const pid = Number(await readFile(join(project.cwd, "server.pid"), "utf8"));
  await app.close();
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("MCP stdio deferred 保持静态声明精简，并由通用端点通过工具钩子发现与调用", async t => {
  const project = await tempProject(t);
  const trace = join(project.cwd, "trace.jsonl");
  const { app, tools, hooks, executor, scope, completed, invoke } = await setupPlugin(t, project,
    { servers: [await nodeServer(project, "echo.text")], discovery: "deferred" });
  assert.deepEqual(tools.definitions().map(tool => tool.name), ["mcp_list_tools", "mcp_call"]);
  assert.deepEqual(tools.get("mcp_list_tools").effects, { readOnly: true });
  assert.deepEqual(tools.get("mcp_call").effects, { readOnly: false });
  assert.doesNotMatch(JSON.stringify(tools.definitions()), /回显/);
  await assert.rejects(readFile(trace), { code: "ENOENT" });

  const checked = [];
  const denied = [];
  const after = [];
  const targetName = "mcp__local__echo_text";
  hooks.beforeTool("test-policy", input => {
    checked.push(input);
    if (input.name === "mcp_call" && input.args.tool === "big") return { allow: false, reason: "策略禁止" };
    if (input.name === targetName && input.args.text === "不发送") return { allow: false, reason: "目标级拒绝" };
    if (input.name === targetName && input.args.text === "需审批") {
      return { allow: "suspend", reason: "目标级审批", policyHash: "test-policy-v1" };
    }
    return { allow: true };
  });
  hooks.onDenied("test-audit", input => { denied.push(input); });
  hooks.afterTool("test-audit", input => { if (input.name === targetName) after.push(input); });
  const call = async (tool, args = { text: "动态回显" }) => invoke("mcp_call", { server: "local", tool, arguments: args });
  assert.match((await call("blocked")).content[0].text, /未允许/);
  assert.match((await call("unlisted")).content[0].text, /未允许/);
  const refused = await call("echo.text", { text: "不发送" });
  assert.equal(refused.isError, true);
  assert.deepEqual(refused.details, { blockedBy: "test-policy", reason: "目标级拒绝" });
  // 目标级 suspend 必须真正挂起生成可恢复断点，并在批准后继续执行目标工具。
  const approvalCall = { name: "mcp_call", arguments: { server: "local", tool: "echo.text", arguments: { text: "需审批" } }, id: "call-approval" };
  let savedCheckpoint;
  const suspended = await executor.executeBatch([approvalCall], {
    cwd: project.cwd, scope, notice() {}, async commit(message) { completed.push(message); },
    async onSuspend(checkpoint) { savedCheckpoint = checkpoint; },
  });
  assert.equal(suspended.status, "suspended");
  assert.equal(savedCheckpoint.toolName, "mcp_call");
  assert.equal(savedCheckpoint.hookOwner, "test-policy");
  assert.equal(savedCheckpoint.policyHash, "test-policy-v1");
  assert.equal(savedCheckpoint.metadata.delegatedTool, targetName);
  await assert.rejects(readFile(trace), { code: "ENOENT" });

  const discovery = await invoke("mcp_list_tools", { server: "local" });
  assert.deepEqual(JSON.parse(discovery.content[0].text), { tools: [
    { server: "local", name: "echo.text", description: "回显", readOnly: false, readOnlyHint: true },
    { server: "local", name: "big", readOnly: false },
  ] });
  const detail = await invoke("mcp_list_tools", { server: "local", tool: "echo.text" });
  assert.deepEqual(JSON.parse(detail.content[0].text).tools[0].inputSchema, inputSchema);
  const resumed = await executor.executeBatch([approvalCall], {
    cwd: project.cwd, scope, approvedCheckpoints: [savedCheckpoint],
    notice() {}, async commit(message) { completed.push(message); },
  });
  assert.equal(resumed.status, "completed");
  assert.equal(completed.at(-1).content[0].text, "需审批");
  assert.equal((await call("big")).details.blockedBy, "test-policy");
  assert.match((await call("echo.text", {})).content[0].text, /required text/);
  const echoed = await call("echo.text");
  assert.equal(echoed.toolName, "mcp_call");
  assert.equal(echoed.content[0].text, "动态回显");
  assert.equal((await call("echo.text", { text: "工具错误" })).isError, true);
  assert.equal(tools.get(targetName), undefined);

  assert.deepEqual(checked.find(({ name, args }) => name === "mcp_call" && args.tool === "big").args,
    { server: "local", tool: "big", arguments: { text: "动态回显" } });
  const targetChecks = checked.filter(input => input.name.startsWith("mcp__"));
  assert.deepEqual(targetChecks.map(({ name, args }) => [name, args]),
    [{ text: "不发送" }, { text: "需审批" }, { text: "需审批" }, {}, { text: "动态回显" }, { text: "工具错误" }]
      .map(args => [targetName, args]));
  assert.deepEqual(denied.filter(input => input.name === targetName), [
    { ...targetChecks[0], blockedBy: "test-policy", reason: "目标级拒绝" },
  ]);
  assert.deepEqual(after.map(({ callId, result }) => [callId, result.toolCallId, result.toolName, result.isError]),
    targetChecks.slice(2).map(({ callId }, index) => [callId, callId, targetName, index === 1 || index === 3]));
  assert.deepEqual(after[2].result.content, echoed.content);
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(requests.filter(({ method }) => method === "tools/call").map(({ params }) => params), [
    { name: "echo.text", arguments: { text: "需审批" } },
    { name: "echo.text", arguments: { text: "动态回显" } },
    { name: "echo.text", arguments: { text: "工具错误" } },
  ]);
  await app.close();
});

test("MCP 只读资格须由宿主 readOnlyTools 或 trustReadOnlyAnnotations 显式授权，且客户端校验数组元素类型", async t => {
  const project = await tempProject(t);
  const base = await nodeServer(project);
  const byAllowList = await setupPlugin(t, project, {
    servers: [{ ...base, readOnlyTools: ["big"] }],
  });
  assert.deepEqual(byAllowList.tools.get("mcp__local__echo").effects, { readOnly: false });
  assert.deepEqual(byAllowList.tools.get("mcp__local__big").effects, { readOnly: true });

  const byTrustedHint = await setupPlugin(t, project, {
    servers: [{ ...base, trustReadOnlyAnnotations: true }],
  });
  assert.deepEqual(byTrustedHint.tools.get("mcp__local__echo").effects, { readOnly: true });
  assert.deepEqual(byTrustedHint.tools.get("mcp__local__big").effects, { readOnly: false });

  const url = "https://fixture.invalid/mcp-array";
  let called = 0;
  const mock = createMockFetch([
    { url, method: "POST", handle: ({ body }) => Response.json({ jsonrpc: "2.0", id: JSON.parse(body).id, result: { protocolVersion: "2025-11-25" } }) },
    { url, method: "POST", handle: () => new Response(null, { status: 202 }) },
    { url, method: "POST", handle: ({ body }) => Response.json({ jsonrpc: "2.0", id: JSON.parse(body).id, result: {
      tools: [{ name: "stats", inputSchema: { type: "object", required: ["values"], additionalProperties: false,
        properties: { values: { type: "array", minItems: 1, maxItems: 3, items: { type: "number" } } } } }],
    } }) },
    { url, method: "POST", handle: ({ body }) => { called++; return Response.json({ jsonrpc: "2.0", id: JSON.parse(body).id, result: { content: [{ type: "text", text: "1.5" }] } }); } },
  ]);
  const connection = createMcpConnection({ name: "math", transport: "http", url, fetch: mock.fetch });
  t.after(() => connection.close());
  await assert.rejects(connection.callTool("stats", { values: ["one", 2] }), /values\[0\].*type number/);
  assert.equal(called, 0);
  assert.deepEqual(await connection.callTool("stats", { values: [1, 2] }), { content: [{ type: "text", text: "1.5" }] });
  assert.equal(called, 1);
});

test("拒绝委派 MCP 工具的审批断点时，onDenied 同时通知外层 mcp_call 与目标工具名", async t => {
  const project = await tempProject(t);
  const { tools, hooks, executor, scope, completed } = await setupPlugin(t, project,
    { servers: [await nodeServer(project, "echo.text")], discovery: "deferred" });
  const denied = [];
  hooks.onDenied("audit", input => { denied.push({ name: input.name, callId: input.callId, args: input.args, blockedBy: input.blockedBy, reason: input.reason }); });
  const call = { id: "call-reject-mcp", name: "mcp_call", arguments: { server: "local", tool: "echo.text", arguments: { text: "敏感参数" } } };
  await executor.rejectTool(call, {
    cwd: project.cwd, scope, blockedBy: "policy-guard", reason: "人工拒绝",
    async commit(message) { completed.push(message); },
  });
  assert.equal(tools.get("mcp_call").effects.readOnly, false);
  assert.deepEqual(denied.map(item => item.name), ["mcp_call", "mcp__local__echo_text"]);
  assert.equal(denied[1].callId, "call-reject-mcp");
  assert.deepEqual(denied[1].args, { text: "敏感参数" });
  assert.equal(denied[1].blockedBy, "policy-guard");
  assert.equal(denied[1].reason, "人工拒绝");
  assert.equal(completed.at(-1).isError, true);
});

test("MCP 超长响应通过执行环境写入显式配置的相对工件目录", async t => {
  const project = await tempProject(t);
  const environment = {
    kind: "test", root: project.cwd,
    async resolvePath(path) { return resolve(project.cwd, path); },
    async writeBytes(ref, bytes, signal) {
      assert.equal(join(ref, ".."), join(project.cwd, "environment-artifacts"));
      await writeFile(join(project.scratchDir, basename(ref)), bytes, { signal });
    },
    async readBytes(ref, maxBytes, signal) {
      return (await readFile(join(project.scratchDir, basename(ref)), { signal })).subarray(0, maxBytes);
    },
  };
  const { invoke } = await setupPlugin(t, project, {
    servers: [await nodeServer(project)], discovery: "deferred", workspaceArtifactsDir: "environment-artifacts",
  }, environment);
  const output = await invoke("mcp_call", { server: "local", tool: "big", arguments: { text: "正常" } });
  assert.equal(output.isError, false);
  const { ref, bytes } = output.details.artifact;
  await assert.rejects(readFile(ref), { code: "ENOENT" });
  const full = await environment.readBytes(ref, bytes + 1, new AbortController().signal);
  assert.equal(full.length, bytes);
  assert.equal(JSON.parse(full.toString("utf8")).content[0].text, "完整开头🙂" + "🙂".repeat(12_000) + "完整结尾🙂");
  const preview = output.content[0].text;
  const marker = `\n…（中间省略，完整输出工件 ${ref}）…\n`;
  const [head, tail] = preview.split(marker);
  assert.ok(full.toString("utf8").startsWith(head));
  assert.ok(full.toString("utf8").endsWith(tail));
  assert.ok(Buffer.byteLength(preview) <= 32 * 1024 && Buffer.byteLength(preview) >= 32 * 1024 - 7);
});

test("MCP deferred 工具目录可以分页读取，参数声明按名获取", async t => {
  const project = await tempProject(t);
  const url = "https://fixture.invalid/mcp";
  const remoteTools = Array.from({ length: 29 }, (_, index) => ({ name: `entry${index}`, inputSchema }));
  const reply = (method, result) => ({ url, method: "POST", handle({ body }) {
    const message = JSON.parse(body);
    assert.equal(message.method, method);
    return message.id === undefined ? new Response(null, { status: 202 })
      : Response.json({ jsonrpc: "2.0", id: message.id, result });
  } });
  const mock = createMockFetch([
    reply("initialize", { protocolVersion: "2025-11-25" }), reply("notifications/initialized"),
    ...Array.from({ length: 3 }, () => reply("tools/list", { tools: remoteTools })),
  ]);
  const { invoke } = await setupPlugin(t, project,
    { servers: [{ name: "remote", transport: "http", url, fetch: mock.fetch }], discovery: "deferred" });
  const list = async args => JSON.parse((await invoke("mcp_list_tools", args)).content[0].text);
  const first = await list({});
  assert.equal(first.tools.length, first.next_offset);
  assert.equal(first.tools[0].inputSchema, undefined);
  const last = await list({ server: "remote", offset: first.next_offset });
  assert.equal(last.next_offset, undefined);
  assert.deepEqual([...first.tools, ...last.tools].map(tool => tool.name), remoteTools.map(tool => tool.name));
  assert.deepEqual((await list({ server: "remote", tool: last.tools.at(-1).name })).tools[0].inputSchema, inputSchema);
  mock.assertExhausted();
});

test("MCP Python stdio 取消后终止整个进程组并回收直系子进程", async t => {
  const project = await tempProject(t);
  const path = join(project.cwd, "server.py");
  await writeFile(path, `
import json, os, signal, subprocess, sys
from pathlib import Path

child = subprocess.Popen([sys.executable, "-I", "-u", "-c", """
import os, signal, sys
from pathlib import Path
def stop(*_):
    Path('child-term').touch()
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
print(os.getpid(), flush=True)
signal.pause()
"""], stdout=subprocess.PIPE, text=True)
child_pid = int(child.stdout.readline())
Path("processes.json").write_text(json.dumps([os.getpid(), child_pid]))
def terminate(*_):
    child.wait(timeout=1)
    Path("parent-term").touch()
signal.signal(signal.SIGTERM, terminate)

for line in sys.stdin:
    msg = json.loads(line)
    method = msg["method"]
    if method == "initialize":
        result = {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}}, "serverInfo": {"name": "fixture", "version": "1"}}
    elif method == "notifications/initialized":
        continue
    elif method == "tools/list":
        result = {"tools": [{"name": "wait", "inputSchema": {"type": "object"}}]}
    else:
        Path("wait-started").touch()
        while True:
            signal.pause()
    print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
`);
  const connection = createMcpConnection({ name: "python", transport: "stdio", command: "python3", args: ["-I", "-u", path],
    cwd: project.cwd, env: project.env, timeoutMs: 5000 });
  t.after(() => connection.close());
  await connection.listTools();
  const pids = JSON.parse(await readFile(join(project.cwd, "processes.json"), "utf8"));
  const controller = new AbortController();
  const cancelled = new Error("取消 MCP 测试");
  const pending = assert.rejects(connection.callTool("wait", {}, controller.signal), error => error === cancelled);
  for (let attempts = 0; ; attempts++) {
    try {
      await readFile(join(project.cwd, "wait-started"));
      break;
    } catch (error) {
      if (error.code !== "ENOENT" || attempts >= 150) throw error;
      await delay(10);
    }
  }
  controller.abort(cancelled);
  await pending;
  await readFile(join(project.cwd, "child-term"));
  await readFile(join(project.cwd, "parent-term"));
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  await connection.close();
});

test("MCP stdio 握手超时回收忽略 SIGTERM 的进程", async t => {
  const project = await tempProject(t);
  const path = join(project.cwd, "timeout.mjs");
  await writeFile(path, `
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync("timed-out.pid", String(process.pid));
process.stdin.resume();
setInterval(() => {}, 1000);
`);
  const connection = createMcpConnection({ name: "timeout", transport: "stdio", command: process.execPath,
    args: [path], cwd: project.cwd, env: project.env, timeoutMs: 700 });
  t.after(() => connection.close());
  await assert.rejects(connection.listTools(), { name: "TimeoutError" });
  const pid = Number(await readFile(join(project.cwd, "timed-out.pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("MCP stdio 无效 JSON-RPC 响应触发进程回收", async t => {
  const project = await tempProject(t);
  const path = join(project.cwd, "invalid.mjs");
  await writeFile(path, `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync("invalid.pid", String(process.pid));
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.id === undefined) continue;
  const result = message.method === "initialize" ? { protocolVersion: "2025-11-25" } : undefined;
  console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
}
`);
  const connection = createMcpConnection({ name: "invalid", transport: "stdio", command: process.execPath,
    args: [path], cwd: project.cwd, env: project.env, timeoutMs: 3000 });
  t.after(() => connection.close());
  await assert.rejects(connection.listTools(), /stdout 协议错误/);
  const pid = Number(await readFile(join(project.cwd, "invalid.pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("MCP Streamable HTTP 发送自定义和会话头，接收 JSON 与分块 SSE 并关闭会话", async t => {
  await tempProject(t);
  const url = "https://fixture.invalid/mcp";
  const sid = "test-session-id";
  const negotiated = "2025-06-18";
  const methods = [];
  let sseCancelled = false;
  const post = (expected, handle) => ({ url, method: "POST", handle(request) {
    const body = JSON.parse(request.body);
    methods.push(body.method);
    assert.equal(body.method, expected);
    assert.equal(request.headers.get("accept"), "application/json, text/event-stream");
    assert.equal(request.headers.get("content-type"), "application/json");
    assert.equal(request.headers.get("x-fixture"), "custom");
    assert.equal(request.headers.get("mcp-session-id"), expected === "initialize" ? null : sid);
    assert.equal(request.headers.get("mcp-protocol-version"), expected === "initialize" ? null : negotiated);
    return handle(body);
  } });
  const mock = createMockFetch([
    post("initialize", ({ id }) => Response.json({ jsonrpc: "2.0", id,
      result: { protocolVersion: negotiated, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } },
    { headers: { "Mcp-Session-Id": sid } })),
    post("notifications/initialized", ({ id }) => {
      assert.equal(id, undefined);
      return new Response(null, { status: 202 });
    }),
    post("tools/list", ({ id }) => Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name: "echo", inputSchema }] } })),
    post("tools/call", ({ id, params }) => {
      assert.deepEqual(params, { name: "echo", arguments: { text: "SSE🙂" } });
      const encoder = new TextEncoder();
      const sse = new ReadableStream({
        start(stream) {
          for (const chunk of [": heartbeat\r", "\n\r\n", 'data: {"jsonrpc":"2.0","method":"notifications/message"}\n\n',
            `event: message\r\ndata: {"jsonrpc":"2.0","id":${id},\r`,
            '\ndata: "result":{"content":[{"type":"text","text":"SSE🙂"}]}}\r\n\r\n']) {
            stream.enqueue(encoder.encode(chunk));
          }
        },
        cancel() { sseCancelled = true; },
      });
      return new Response(sse, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
    }),
    { url, method: "DELETE", handle({ headers }) {
      assert.equal(headers.get("mcp-session-id"), sid);
      assert.equal(headers.get("mcp-protocol-version"), negotiated);
      return new Response(null, { status: 405 });
    } },
  ]);
  const connection = createMcpConnection({ name: "remote", transport: "http", url,
    headers: { "x-fixture": "custom", "mcp-session-id": "bad", "mcp-protocol-version": "bad" },
    fetch(resource, init) {
      assert.equal(init.redirect, "error");
      return mock.fetch(resource, init);
    } });
  t.after(() => connection.close());
  assert.equal((await connection.listTools())[0].name, "echo");
  assert.deepEqual(await connection.callTool("echo", { text: "SSE🙂" }), { content: [{ type: "text", text: "SSE🙂" }] });
  assert.equal(sseCancelled, true);
  await connection.close();
  mock.assertExhausted();
  assert.deepEqual(methods, ["initialize", "notifications/initialized", "tools/list", "tools/call"]);
});

test("MCP Streamable HTTP 将取消传给 fetch 并关闭未完成的 SSE 响应", { timeout: 3000 }, async t => {
  await tempProject(t);
  const url = "https://fixture.invalid/mcp";
  let start;
  const started = new Promise(resolve => { start = resolve; });
  let fetchSignal;
  let streamCancelled = false;
  const mock = createMockFetch([
    { url, method: "POST", handle({ body }) {
      const { method, id } = JSON.parse(body);
      assert.equal(method, "initialize");
      return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-11-25" } });
    } },
    { url, method: "POST", handle({ body }) {
      assert.equal(JSON.parse(body).method, "notifications/initialized");
      return new Response(null, { status: 202 });
    } },
    { url, method: "POST", handle({ body, signal }) {
      assert.equal(JSON.parse(body).method, "tools/list");
      fetchSignal = signal;
      return new Response(new ReadableStream({
        pull() { start(); },
        cancel() { streamCancelled = true; },
      }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
    } },
  ]);
  const connection = createMcpConnection({ name: "remote", transport: "http", url, fetch: mock.fetch });
  t.after(() => connection.close());
  const controller = new AbortController();
  const reason = new Error("取消 HTTP MCP 流");
  const pending = assert.rejects(connection.listTools(controller.signal), error => error === reason);
  await started;
  controller.abort(reason);
  await pending;
  assert.equal(fetchSignal.reason, reason);
  assert.equal(streamCancelled, true);
  mock.assertExhausted();
});

test("MCP Streamable HTTP 重连后旧会话的迟到工具目录不会覆盖新目录", { timeout: 3000 }, async t => {
  await tempProject(t);
  const url = "https://fixture.invalid/mcp";
  const post = (method, session, response) => ({ url, method: "POST", handle({ headers, body }) {
    const message = JSON.parse(body);
    assert.equal(message.method, method);
    assert.equal(headers.get("mcp-session-id"), session);
    return response(message.id, message.params);
  } });
  const initialize = (id, headers) => Response.json({ jsonrpc: "2.0", id,
    result: { protocolVersion: "2025-11-25" } }, { headers });
  const notified = () => new Response(null, { status: 202 });
  const listed = (id, name) => Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name, inputSchema }] } });
  const { promise: oldListStarted, resolve: start } = Promise.withResolvers();
  const { promise: oldListReleased, resolve: release } = Promise.withResolvers();
  const result = { content: [{ type: "text", text: "新会话" }] };
  const mock = createMockFetch([
    post("initialize", null, id => initialize(id, { "Mcp-Session-Id": "expired" })),
    post("notifications/initialized", "expired", notified),
    post("tools/list", "expired", id => listed(id, "echo")),
    post("tools/list", "expired", async id => {
      start();
      await oldListReleased;
      return listed(id, "stale");
    }),
    post("tools/call", "expired", () => new Response(null, { status: 404 })),
    post("initialize", null, id => initialize(id)),
    post("notifications/initialized", null, notified),
    post("tools/list", null, id => listed(id, "fresh")),
    post("tools/call", null, (id, params) => {
      assert.deepEqual(params, { name: "fresh", arguments: { text: "请回显" } });
      return Response.json({ jsonrpc: "2.0", id, result });
    }),
  ]);
  const connection = createMcpConnection({ name: "remote", transport: "http", url, fetch: mock.fetch });
  t.after(async () => { release(); await connection.close(); });
  await connection.listTools();
  const lateCatalog = connection.listTools();
  try {
    await oldListStarted;
    // 旧会话 404 时客户端透明重建新会话并拉取新目录（仅含 fresh），因此立即拒绝已移除的 echo 工具。
    await assert.rejects(connection.callTool("echo", { text: "请回显" }), /未公布工具 echo/);
    assert.equal(mock.remaining(), 1);
  } finally {
    release();
    assert.equal((await lateCatalog)[0].name, "stale");
  }
  assert.deepEqual(await connection.callTool("fresh", { text: "请回显" }), result);
  mock.assertExhausted();
});

test("MCP Streamable HTTP 会话 404 时透明重握手并重试一次，连续 404 与非 404 报错不无限重试", { timeout: 3000 }, async t => {
  await tempProject(t);
  const url = "https://fixture.invalid/mcp-reconnect";
  const post = (method, session, response) => ({ url, method: "POST", handle({ headers, body }) {
    const message = JSON.parse(body);
    assert.equal(message.method, method);
    assert.equal(headers.get("mcp-session-id"), session);
    return response(message.id, message.params);
  } });
  const init = (id, sid) => Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-11-25" } },
    { headers: { "Mcp-Session-Id": sid } });
  const ok202 = () => new Response(null, { status: 202 });
  const tools = id => Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name: "echo", inputSchema }] } });
  const called = (id, text) => Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });

  const mock = createMockFetch([
    post("initialize", null, id => init(id, "s1")),
    post("notifications/initialized", "s1", ok202),
    post("tools/list", "s1", tools),
    // 第一次 callTool 遇到服务端重启（旧 s1 404），应单次调用内透明重建 s2 并成功。
    post("tools/call", "s1", () => new Response(null, { status: 404 })),
    post("initialize", null, id => init(id, "s2")),
    post("notifications/initialized", "s2", ok202),
    post("tools/list", "s2", tools),
    post("tools/call", "s2", id => called(id, "重连成功")),
    // listTools 遇到 s2 404 也应透明重建 s3 并返回目录。
    post("tools/list", "s2", () => new Response(null, { status: 404 })),
    post("initialize", null, id => init(id, "s3")),
    post("notifications/initialized", "s3", ok202),
    post("tools/list", "s3", tools),
    // 连续两次 404 只重试一次，随后明确报会话已失效，绝不死循环。
    post("tools/call", "s3", () => new Response(null, { status: 404 })),
    post("initialize", null, id => init(id, "s4")),
    post("notifications/initialized", "s4", ok202),
    post("tools/list", "s4", () => new Response(null, { status: 404 })),
    // HTTP 500 属于服务端错误，重建连接后收到 500 直接抛出，不触发重试。
    post("initialize", null, id => init(id, "s5")),
    post("notifications/initialized", "s5", ok202),
    post("tools/list", "s5", () => new Response(null, { status: 500 })),
    { url, method: "DELETE", handle({ headers }) {
      assert.equal(headers.get("mcp-session-id"), "s5");
      return new Response(null, { status: 204 });
    } },
  ]);
  const connection = createMcpConnection({ name: "remote", transport: "http", url, fetch: mock.fetch });
  t.after(() => connection.close());

  assert.equal((await connection.listTools())[0].name, "echo");
  assert.deepEqual(await connection.callTool("echo", { text: "第一次" }), { content: [{ type: "text", text: "重连成功" }] });
  assert.equal((await connection.listTools())[0].name, "echo");
  await assert.rejects(connection.callTool("echo", { text: "二次失效" }), /会话已失效（404）/);
  await assert.rejects(connection.listTools(), /HTTP 500/);
  await connection.close();
  mock.assertExhausted();
});
