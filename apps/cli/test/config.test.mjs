import assert from "node:assert/strict";
import { test } from "node:test";
import { parseArgs, resolveModelConfig } from "@smelter/cli";
import { tempProject } from "@smelter/test-kit";

test("解析位置提示词、打印选项与 stdin 标记", async t => {
  await tempProject(t);
  assert.equal(parseArgs(["写出", "项目结构"]).prompt, "写出 项目结构");
  const printed = parseArgs(["-p", "检查", "这个项目"]);
  assert.equal(printed.print, true);
  assert.equal(printed.prompt, "检查 这个项目");
  assert.equal(parseArgs(["--print", "--prompt", "明确的提示词"]).prompt, "明确的提示词");
  for (const args of [["--prompt", "-"], ["--prompt=-"], ["-p", "-"]]) {
    assert.equal(parseArgs(args).prompt, "-");
  }
  assert.equal(parseArgs(["-p", "--", "--review"]).prompt, "--review");
  assert.throws(() => parseArgs(["位置提示词", "--prompt", "明确的提示词"]), /--prompt.*位置参数/);
});

test("会话短选项和无持久会话互斥", async t => {
  await tempProject(t);
  assert.equal(parseArgs(["-c"]).continue, true);
  assert.equal(parseArgs(["-r", "session.jsonl"]).resume, "session.jsonl");
  assert.equal(parseArgs(["-h"]).help, true);
  assert.equal(parseArgs(["-v"]).version, true);
  assert.equal(parseArgs(["--version"]).version, true);
  assert.equal(parseArgs(["--no-session"]).noSession, true);
  for (const args of [["--session", "session.jsonl"], ["-r", "session.jsonl"], ["-c"], ["--list-sessions"]]) {
    assert.throws(() => parseArgs([...args, "--no-session"]), /--no-session.*只能使用一个/);
  }
});

test("审批和模型请求上限的新旧选项解析到同一配置字段", async t => {
  await tempProject(t);
  const config = parseArgs(["--approval", "checkpoint", "--max-requests", "3"]);
  assert.equal(config.approval, "checkpoint");
  assert.equal(config.maxRequests, 3);
  assert.equal(parseArgs([]).approval, undefined);
  assert.equal(parseArgs(["--review", "checkpoint"]).approval, "checkpoint");
  assert.equal(parseArgs(["--review"]).approval, "deny");
  assert.equal(parseArgs(["--review", "--plain"]).approval, "deny");
  assert.equal(parseArgs(["--max-turns", "4"]).maxRequests, 4);
  assert.throws(() => parseArgs(["--approval"]), /--approval/);
  assert.throws(() => parseArgs(["--approval", "other"]), /--approval/);
  assert.throws(() => parseArgs(["--max-requests", "0"]), /--max-requests/);
  assert.throws(() => parseArgs(["--approval", "checkpoint", "--review"]), /--approval.*--review/);
  assert.throws(() => parseArgs(["--max-turns", "4", "--max-requests", "3"]), /--max-requests.*--max-turns/);
});

test("模型参数只在没有显式 provider 时解析已知预设前缀", async t => {
  const { env } = await tempProject(t);
  const qualified = parseArgs(["-m", "openrouter/anthropic/claude-fixture"]);
  assert.equal(qualified.model, "anthropic/claude-fixture");
  assert.equal(qualified.provider, "openrouter");
  const { registry } = resolveModelConfig(qualified, { ...env, SMELTER_PROVIDER: "vllm" });
  assert.equal(registry.models["anthropic/claude-fixture"].endpointRef, "openrouter");

  const explicit = parseArgs(["--model", "vllm/local", "--provider", "openrouter"]);
  assert.equal(explicit.provider, "openrouter");
  assert.equal(explicit.model, "vllm/local");
  const unknown = parseArgs(["-m", "anthropic/claude-fixture"]);
  assert.equal(unknown.provider, undefined);
  assert.equal(unknown.model, "anthropic/claude-fixture");
  assert.throws(() => parseArgs(["-m", "vllm/"]), /--model/);
});

test("系统提示词和扩展别名保留参数顺序，禁用工具优先", async t => {
  await tempProject(t);
  const config = parseArgs([
    "-e", "one.mjs", "--plugin", "two.mjs", "--extension=three.mjs",
    "--system", "旧设置", "--system-prompt", "系统提示词",
    "--append-system-prompt", "第一次追加", "--append-system-prompt", "第二次追加",
    "-t", "read, write",
  ]);
  assert.deepEqual(config.plugins, ["one.mjs", "two.mjs", "three.mjs"]);
  assert.equal(config.system, "系统提示词");
  assert.deepEqual(config.appendSystemPrompt, ["第一次追加", "第二次追加"]);
  assert.equal(parseArgs(["--system-prompt", "旧设置", "--system", "最终设置"]).system, "最终设置");
  assert.deepEqual(config.tools, ["read", "write"]);
  assert.deepEqual(parseArgs(["--no-tools", "--tools", "read"]).tools, []);
  assert.deepEqual(parseArgs(["-t", "read", "--no-tools"]).tools, []);
});
