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
  assert.equal(parseArgs(["-p", "--", "--approval"]).prompt, "--approval");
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

test("审批和模型请求上限选项解析与校验", async t => {
  await tempProject(t);
  const config = parseArgs(["--approval", "checkpoint", "--max-requests", "3"]);
  assert.equal(config.approval, "checkpoint");
  assert.equal(config.maxRequests, 3);
  assert.equal(parseArgs([]).approval, undefined);
  assert.throws(() => parseArgs(["--approval"]), /--approval/);
  assert.throws(() => parseArgs(["--approval", "other"]), /--approval/);
  assert.throws(() => parseArgs(["--max-requests", "0"]), /--max-requests/);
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

test("DeepSeek 的窗口与角色输出跟随官方模式，显式限制仍生效", async t => {
  const { env } = await tempProject(t);
  const resolve = (model, ...args) => resolveModelConfig(parseArgs(["--model", model, ...args]), env);
  for (const [args, output] of [[[], 65_536], [["--thinking", "off"], 8_192], [["--thinking", "low"], 65_536], [["--thinking", "xhigh"], 131_072]]) {
    for (const model of ["deepseek-flash", "deepseek-v4-pro"]) {
      const { registry, group } = resolve(`deepseek/${model}`, ...args);
      assert.deepEqual(registry.models[model].limits, { contextWindow: 1_000_000, maxOutputTokens: output });
      assert.equal(group.lead.maxOutputTokens, output);
      assert.equal(group.compact.maxOutputTokens, output);
      assert.equal(group.compact.thinking, "off");
    }
  }
  assert.equal(resolve("deepseek/deepseek-flash", "--max-context-tokens", "8192").group.lead.maxOutputTokens, 2048);
  assert.equal(resolve("deepseek/deepseek-flash", "--max-output-tokens", "1234").group.lead.maxOutputTokens, 1234);
  assert.deepEqual(resolve("vllm/deepseek-flash").registry.models["deepseek-flash"].limits, {
    contextWindow: 32_768, maxOutputTokens: 4_096,
  });

  const claude = resolve("anthropic-compat/claude-sonnet-4-5", "--thinking", "high");
  assert.deepEqual(claude.registry.models["claude-sonnet-4-5"].limits, { contextWindow: 200_000, maxOutputTokens: 32_768 });
  assert.equal(claude.group.lead.thinking, "high");
  assert.equal(claude.group.compact.thinking, "off");

  const gpt5 = resolve("openai-compat/gpt-5", "--thinking", "xhigh");
  assert.deepEqual(gpt5.registry.models["gpt-5"].limits, { contextWindow: 256_000, maxOutputTokens: 64_000 });
  assert.equal(gpt5.group.compact.thinking, "off");

  const customEnv = {
    ...env,
    SMELTER_MODEL_CATALOG: JSON.stringify({ "vllm:local-coder": { contextWindow: 131_072, defaultOutputTokens: 16_384 } }),
  };
  const custom = resolveModelConfig(parseArgs(["--model", "vllm/local-coder", "--budget", "maxUsd=0,maxRequests=4"]), customEnv);
  assert.deepEqual(custom.registry.models["local-coder"].limits, { contextWindow: 131_072, maxOutputTokens: 16_384 });
  assert.equal(custom.budget.maxOutputTokens, 16_384);
  assert.equal(custom.group.compact.thinking, "off");
});

test("解析 --preset、--verify-cmd 与 --verify-inputs 选项", async t => {
  await tempProject(t);
  const parsed = parseArgs(["--preset", "coding", "--verify-cmd", "npm test", "--verify-inputs", "src,package.json", "--verify-inputs", "tests"]);
  assert.equal(parsed.preset, "coding");
  assert.equal(parsed.verifyCmd, "npm test");
  assert.deepEqual(parsed.verifyInputs, ["src", "package.json", "tests"]);
  assert.equal(parseArgs(["--preset", "review"]).preset, "review");
  assert.throws(() => parseArgs(["--preset", "unknown"]), /--preset/);
  assert.throws(() => parseArgs(["--verify-cmd", "   "]), /--verify-cmd/);
  assert.throws(() => parseArgs(["--verify-inputs", " , "]), /--verify-inputs/);
});
