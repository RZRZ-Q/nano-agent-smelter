import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  HooksToken, SessionToken, ToolsToken, validateToolArguments,
  type RunScope, type ToolResultMessage, type ToolResultOutput,
} from "@smelter/core";
import type { Awaitable, PluginContext } from "@smelter/kernel";
import { createDockerEnvironment } from "@smelter/pack-sandbox-security";
import type { EvolutionAdapter, EvolutionStore } from "./store.js";

const SOURCE_LIMIT = 64 * 1024;
const BUNDLE_LIMIT = 256 * 1024;
const PROMPT_LIMIT = 16 * 1024;
const PROGRAM_ENTRY = "program.json";
const decoder = new TextDecoder("utf-8", { fatal: true });

function readText(bytes: Buffer | undefined, file: string, limit = SOURCE_LIMIT): string {
  if (!bytes) throw new Error(`缺少入口文件 ${file}`);
  if (bytes.length > limit) throw new Error(`${file} 超过 ${limit} 字节`);
  if (bytes.includes(0)) throw new Error(`${file} 含 NUL`);
  try {
    return decoder.decode(bytes);
  } catch (cause) {
    throw new Error(`${file} 必须使用 UTF-8`, { cause });
  }
}

function checkTextBundle(files: Readonly<Record<string, Buffer>>): void {
  const entries = Object.entries(files);
  if (entries.length > 32 || entries.reduce((size, [, bytes]) => size + bytes.length, 0) > BUNDLE_LIMIT) {
    throw new Error("工件文件集超过 32 个文件或 256 KiB");
  }
  for (const [file, bytes] of entries) readText(bytes, file);
}

function skillScalar(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"')) {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === "string") return parsed;
  }
  if (/^'(?:[^']|'')*'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'");
  const plain = value.replace(/\s+#.*$/, "");
  if (!plain || /^[\[\]{}&*!|>'"%@`#,?]/.test(plain) || /^-(?:\s|$)/.test(plain) || /:(?:\s|$)/.test(plain) ||
      /^(?:null|true|false|~|[+-]?\.(?:inf|nan)|0[xo][0-9a-f]+)$/i.test(plain) ||
      Number.isFinite(Number(plain))) {
    throw new Error("Skill frontmatter 字段必须是单行字符串");
  }
  return plain;
}

export function readSkillMetadata(bytes: Buffer): { name: string; description: string } {
  const [opening, ...lines] = readText(bytes, "SKILL.md").split(/\r\n|\n|\r/);
  const end = lines.findIndex(line => /^---[ \t]*$/.test(line));
  if (!/^---[ \t]*$/.test(opening) || end === -1) throw new Error("SKILL.md 缺少 --- frontmatter");
  const metadata = new Map<string, string>();
  for (const line of lines.slice(0, end)) {
    if (!line.trim() || /^[ \t]*#/.test(line)) continue;
    const field = /^([a-zA-Z][a-zA-Z0-9_-]*):[ \t]+(.*)$/.exec(line);
    if (!field || metadata.has(field[1])) throw new Error("Skill frontmatter 必须使用无重复键的单行字段");
    metadata.set(field[1], skillScalar(field[2]));
  }
  const name = metadata.get("name");
  const description = metadata.get("description");
  if (!name || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw new Error("Skill name 必须为 1–64 个小写字母、数字或中间的单连字符");
  }
  if (!description?.trim() || description.length > 1024 || description.includes("\0")) {
    throw new Error("Skill description 必须为非空字符串，且不超过 1024 个字符");
  }
  return { name, description };
}

export function readEvolutionPrompt(bytes: Buffer): { text: string; placement: "static" | "tail" } {
  const prompt = readText(bytes, "PROMPT.md", PROMPT_LIMIT);
  const frontmatter = /^---[ \t]*(?:\r\n|\r|\n|$)/.test(prompt);
  const header = /^---[ \t]*(?:\r\n|\r|\n)placement:[ \t]+(static|tail)[ \t]*(?:\r\n|\r|\n)---[ \t]*(?:\r\n|\r|\n|$)/.exec(prompt);
  if (frontmatter && !header) throw new Error("PROMPT.md 的 frontmatter 只接受 placement: static 或 placement: tail");
  const text = header ? prompt.slice(header[0].length) : prompt;
  if (!text.trim()) throw new Error("PROMPT.md 必须包含提示词");
  return { text, placement: header?.[1] === "tail" ? "tail" : "static" };
}

export const skillAdapter: EvolutionAdapter = {
  kind: "skill",
  check({ version, files }) {
    checkTextBundle(files);
    if (readSkillMetadata(files["SKILL.md"]).name !== version.name) {
      throw new Error("SKILL.md 的 name 与版本名称不一致");
    }
  },
};

export const promptAdapter: EvolutionAdapter = {
  kind: "prompt",
  check({ files }) {
    if (Object.keys(files).length !== 1) throw new Error("提示词版本只接受 PROMPT.md");
    readEvolutionPrompt(files["PROMPT.md"]);
  },
};

const pluginImport = /^import[ \t]+\{([\w$, \t]+)\}[ \t]+from[ \t]+(["'])(@smelter\/[a-z0-9-]+)\2;[ \t]*$/;
const pluginExport = /^export[ \t]+default\s*\{\s*name:\s*(["'])([a-z0-9._-]+)\1,\s*requires:\s*\[([\w$,\s]*)\],\s*(async[ \t]+)?setup\(ctx\)\s*\{([\s\S]*)\}\s*,?\s*\}\s*;?$/;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as FunctionConstructor;

export const pluginAdapter: EvolutionAdapter = {
  kind: "plugin",
  check({ version, files }) {
    checkTextBundle(files);
    const entries = ["index.ts", "index.js"].filter(file => Object.hasOwn(files, file));
    if (entries.length !== 1) throw new Error("插件须恰好包含一个入口 index.ts 或 index.js");
    const lines = readText(files[entries[0]], entries[0]).trim().split(/\r\n|\r|\n/);
    const imports = new Set<string>();
    while (lines[0]?.startsWith("import ")) {
      const declaration = pluginImport.exec(lines.shift()!);
      if (!declaration) throw new Error("插件模板只接受 @smelter 包的具名导入");
      for (const name of declaration[1].split(",").map(item => item.trim())) {
        if (!/^[a-zA-Z_$][\w$]*$/.test(name) || imports.has(name)) throw new Error("插件导入名无效或重复");
        imports.add(name);
      }
    }
    const entry = pluginExport.exec(lines.join("\n").trim());
    if (!entry || entry[2] !== version.name) {
      throw new Error("插件须默认导出同名的 { name, requires, setup(ctx) } 对象");
    }
    const requires = entry[3].trim().split(/\s*,\s*/);
    if (entry[3].trim() && (new Set(requires).size !== requires.length || requires.some(name => !imports.has(name)))) {
      throw new Error("插件 requires 须引用已具名导入且不重复的 Token");
    }
    try {
      const Compile = entry[4] ? AsyncFunction : Function;
      // 只编译函数体语法，绝不导入入口或调用生成的函数。
      new AsyncFunction(...imports, '"use strict";');
      new Compile("ctx", `"use strict";\n${entry[5]}`);
    } catch (cause) {
      throw new Error("插件 setup(ctx) 语法无效", { cause });
    }
  },
};

interface StepExpectation {
  textIncludes?: string;
  details?: Record<string, unknown>;
}

interface MacroStep {
  tool: string;
  args: Record<string, unknown>;
  expect: StepExpectation;
}

type Program = { dependencyFingerprint: Record<string, string> } & (
  | { mode: "macro"; steps: MacroStep[] }
  | { mode: "sandbox-script"; script: string; expect: StepExpectation }
);

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  if (Object.keys(value).some(key => !keys.includes(key))) throw new Error(`${label} 包含未知字段`);
}

function renderArgs(value: unknown, input?: Record<string, unknown>, depth = 0): unknown {
  if (depth > 24) throw new Error("工具参数模板嵌套超过 24 层");
  if (Array.isArray(value)) return value.map(item => renderArgs(item, input, depth + 1));
  if (!object(value)) return value;
  if (Object.hasOwn(value, "$input")) {
    if (Object.keys(value).length !== 1 || typeof value.$input !== "string" || !value.$input.trim()) {
      throw new Error("参数占位符须为单字段 { $input: 参数名 }");
    }
    if (input === undefined) return value;
    if (!Object.hasOwn(input, value.$input)) throw new Error(`缺少程序参数 ${value.$input}`);
    return structuredClone(input[value.$input]);
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renderArgs(item, input, depth + 1)]));
}

function readExpectation(value: unknown): StepExpectation {
  if (!object(value) || !Object.keys(value).length ||
      (value.textIncludes !== undefined && (typeof value.textIncludes !== "string" || !value.textIncludes)) ||
      (value.details !== undefined && (!object(value.details) || !Object.keys(value.details).length))) {
    throw new Error("程序期望须包含非空 textIncludes 或 details");
  }
  checkKeys(value, ["textIncludes", "details"], "程序期望");
  return value as StepExpectation;
}

function readProgram(files: Readonly<Record<string, Buffer>>): Program {
  const value: unknown = JSON.parse(readText(files[PROGRAM_ENTRY], PROGRAM_ENTRY), (_key, item: unknown) => {
    if (typeof item === "number" && !Number.isFinite(item)) throw new Error("program.json 包含非有限数字");
    return item;
  });
  if (!object(value) || !object(value.dependencyFingerprint)) throw new Error("程序须声明 dependencyFingerprint 对象");
  const entries = Object.entries(value.dependencyFingerprint);
  if (entries.length > 32 || entries.some(([name, fingerprint]) => !name.trim() || name.length > 128 ||
      typeof fingerprint !== "string" || !fingerprint.trim() || fingerprint.length > 256)) {
    throw new Error("程序依赖的名称或指纹无效");
  }
  const dependencyFingerprint = value.dependencyFingerprint as Record<string, string>;
  if (value.mode === "macro") {
    checkKeys(value, ["mode", "dependencyFingerprint", "steps"], "宏");
    if (Object.keys(files).length !== 1 || !Array.isArray(value.steps) || !value.steps.length || value.steps.length > 16) {
      throw new Error("宏只接受 program.json，并须包含 1–16 个工具步骤");
    }
    const steps = value.steps.map((step: unknown): MacroStep => {
      if (!object(step) || typeof step.tool !== "string" || !step.tool.trim() || !object(step.args) ||
          Object.hasOwn(step.args, "$input")) throw new Error("宏步骤须包含工具名称与参数对象模板");
      checkKeys(step, ["tool", "args", "expect"], "宏步骤");
      renderArgs(step.args);
      return { tool: step.tool, args: step.args, expect: readExpectation(step.expect) };
    });
    return { mode: "macro", dependencyFingerprint, steps };
  }
  if (value.mode === "sandbox-script") {
    checkKeys(value, ["mode", "dependencyFingerprint", "script", "expect"], "沙箱脚本");
    if (typeof value.script !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.sh$/.test(value.script) ||
        Object.keys(files).length !== 2) throw new Error("沙箱脚本须声明同目录的唯一 .sh 文件");
    const script = readText(files[value.script], value.script);
    if (!script.trim()) throw new Error("沙箱脚本必须包含脚本正文");
    return { mode: "sandbox-script", dependencyFingerprint, script, expect: readExpectation(value.expect) };
  }
  throw new Error("程序 mode 须为 macro 或 sandbox-script");
}

export const programAdapter: EvolutionAdapter = {
  kind: "program",
  check({ files }) { readProgram(files); },
};

export const evolutionAdapters: readonly EvolutionAdapter[] = [skillAdapter, promptAdapter, pluginAdapter, programAdapter];

export interface ProgramSkillRuntimeOptions {
  fingerprint?: (dependency: string, context: { cwd: string; scope: RunScope }) => Awaitable<string | undefined>;
  /** 本地审阅过且允许进入只读宏的 MCP 工具全名。 */
  trustedReadOnlyMcpTools?: readonly string[];
  /** 运行时显式配置的沙箱输入目录和本机可信镜像。 */
  sandbox?: { root: string; image: string };
  windowSize?: number;
  consecutiveFailures?: number;
  failureRate?: number;
}

export interface ProgramSkillRunInput<T> {
  name: string;
  cwd: string;
  scope: RunScope;
  args?: Record<string, unknown>;
  notice?: (owner: string, text: string) => Awaitable<void>;
  /** 调用方沿原有工具执行路径完成回退。 */
  fallback: () => Awaitable<T>;
}

export type ProgramSkillRunResult<T> =
  | { status: "completed"; results: ToolResultOutput[] }
  | { status: "failed" | "blocked"; reason: string }
  | { status: "fallback"; reason: string; result: T };

type State = { recent: boolean[]; degraded?: string };
type Attempt = Exclude<ProgramSkillRunResult<never>, { status: "fallback" }>;

function meets(result: ToolResultOutput, expect: StepExpectation): boolean {
  return !result.isError && (expect.textIncludes === undefined || result.content
    .filter(part => part.type === "text").map(part => part.text).join("\n").includes(expect.textIncludes)) &&
    (expect.details === undefined || Object.entries(expect.details)
      .every(([key, value]) => Object.hasOwn(result.details ?? {}, key) && isDeepStrictEqual(result.details?.[key], value)));
}

export class ProgramSkillRuntime {
  private readonly tools;
  private readonly hooks;
  private readonly session;
  private readonly windowSize;
  private readonly consecutiveFailures;
  private readonly failureRate;
  private readonly states = new Map<string, State>();

  constructor(ctx: Pick<PluginContext, "get">, private readonly store: EvolutionStore,
    private readonly options: ProgramSkillRuntimeOptions = {}) {
    this.tools = ctx.get(ToolsToken);
    this.hooks = ctx.get(HooksToken);
    this.session = ctx.get(SessionToken);
    const { windowSize = 8, consecutiveFailures = Math.min(3, windowSize), failureRate = 0.5 } = options;
    if (!Number.isSafeInteger(windowSize) || windowSize < 1 || windowSize > 128 ||
        !Number.isSafeInteger(consecutiveFailures) || consecutiveFailures < 1 || consecutiveFailures > windowSize ||
        !Number.isFinite(failureRate) || failureRate < 0 || failureRate > 1) {
      throw new Error("程序技能失败窗口或阈值无效");
    }
    this.windowSize = windowSize;
    this.consecutiveFailures = consecutiveFailures;
    this.failureRate = failureRate;
  }

  private async record(runId: string, eventType: string, payload: Record<string, unknown>): Promise<void> {
    await this.session.appendPluginEvent({ owner: "evolution", schemaVersion: "1", runId, eventType,
      payload: { ...payload, kind: eventType } });
  }

  private async macro(program: Extract<Program, { mode: "macro" }>, input: ProgramSkillRunInput<unknown>,
    versionId: string): Promise<Attempt> {
    const { cwd, scope } = input;
    const results: ToolResultOutput[] = [];
    for (const [index, step] of program.steps.entries()) {
      const { signal } = scope;
      signal.throwIfAborted();
      const tool = this.tools.get(step.tool);
      if (tool?.effects?.readOnly !== true) return { status: "failed", reason: `宏步骤只接受已注册的只读工具 ${step.tool}` };
      if (step.tool.startsWith("mcp__") && !this.options.trustedReadOnlyMcpTools?.includes(step.tool)) {
        return { status: "failed", reason: `宏步骤的 MCP 工具未列入本地只读白名单：${step.tool}` };
      }
      let args: unknown;
      try {
        args = renderArgs(step.args, input.args ?? {});
        validateToolArguments(tool.schema, args);
      } catch (error) {
        return { status: "failed", reason: (error as Error).message };
      }
      const callId = randomUUID();
      const hookInput = { name: step.tool, callId, args, cwd, signal, scope };
      const policy = await this.hooks.checkTool(hookInput);
      if (policy.decision === "deny") {
        await this.hooks.notifyDenied({ ...hookInput, blockedBy: policy.blockedBy!, reason: policy.reason! });
      }
      for (const notice of policy.notices) await input.notice?.(notice.owner, notice.text);
      signal.throwIfAborted();
      if (policy.decision !== "allow") return { status: "blocked", reason: policy.reason! };
      // 内部步骤单独落盘，避免在父工具批次中插入新的对话消息。
      await this.record(scope.runId, "program-skill-step", { versionId, index, callId, tool: step.tool });
      signal.throwIfAborted();
      const current = this.tools.get(step.tool);
      if (current?.execute !== tool.execute || current.effects?.readOnly !== true) {
        return { status: "failed", reason: `宏步骤的工具已变更 ${step.tool}` };
      }
      let output: ToolResultOutput;
      try {
        output = await tool.execute(structuredClone(args), { cwd, scope, signal, environment: scope.environment });
      } catch (error) {
        signal.throwIfAborted();
        output = { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
      }
      signal.throwIfAborted();
      const result: ToolResultMessage = {
        role: "toolResult", toolCallId: callId, toolName: step.tool, content: output.content,
        isError: output.isError ?? false, details: output.details, timestamp: Date.now(),
      };
      const matched = meets(output, step.expect) && output.stopReason === undefined;
      await this.record(scope.runId, "program-skill-step-result", { versionId, index, callId, result, matched });
      await this.hooks.notifyAfterTool({ ...hookInput, result });
      if (!matched) return { status: "failed", reason: `宏步骤 ${index + 1}（${step.tool}）执行失败或未满足期望` };
      results.push(output);
    }
    return { status: "completed", results };
  }

  private async script(program: Extract<Program, { mode: "sandbox-script" }>,
    input: ProgramSkillRunInput<unknown>, versionId: string): Promise<Attempt> {
    const { scope } = input;
    if (!this.options.sandbox) return { status: "blocked", reason: "沙箱脚本需要显式配置独立 Docker 执行环境" };
    const environment = await createDockerEnvironment({ ...this.options.sandbox, network: "none" }, scope.signal);
    try {
      await this.record(scope.runId, "program-skill-step", { versionId, index: 0, tool: "sandbox-script" });
      const execution = await environment.spawn({ command: "/bin/sh", shell: false,
        args: ["-c", program.script, "program-skill", JSON.stringify(input.args ?? {})],
        timeoutMs: 10_000, captureLimitBytes: 64 * 1024 }, scope.signal);
      scope.signal.throwIfAborted();
      const output: ToolResultOutput = {
        content: [{ type: "text", text: execution.stdout }],
        details: { exitCode: execution.code },
        isError: execution.code !== 0 || execution.timedOut || execution.cancelled || execution.outputLimited ||
          execution.stdoutTruncated || !!execution.error || execution.signal !== null,
      };
      const matched = meets(output, program.expect);
      await this.record(scope.runId, "program-skill-step-result", { versionId, index: 0, matched, result: output });
      return matched ? { status: "completed", results: [output] }
        : { status: "failed", reason: "沙箱脚本执行失败或未满足期望" };
    } finally {
      await environment.terminateAll();
    }
  }

  async run<T>(input: ProgramSkillRunInput<T>): Promise<ProgramSkillRunResult<T>> {
    const { scope, cwd, name } = input;
    scope.signal.throwIfAborted();
    const ref = await this.store.selection({ kind: "program", name });
    if (!ref) throw new Error(`程序技能 ${name} 未选定已接受的版本`);
    const { version, files } = await this.store.readVersion(ref);
    if (version.versionHash !== ref.versionHash) throw new Error(`程序技能 ${name} 的 versionHash 与选择记录不符`);
    const program = readProgram(files);
    const { versionId } = version;
    const state = this.states.get(versionId) ?? { recent: [] };
    this.states.set(versionId, state);
    scope.signal.throwIfAborted();
    for (const [dependency, expected] of Object.entries(program.dependencyFingerprint)) {
      if (state.degraded) break;
      const actual = await this.options.fingerprint?.(dependency, { cwd, scope });
      scope.signal.throwIfAborted();
      if (actual !== expected) state.degraded ??= `依赖指纹变更或不可取得：${dependency}`;
    }
    if (!state.degraded) {
      const attempt = program.mode === "macro" ? await this.macro(program, input, versionId)
        : await this.script(program, input, versionId);
      if (attempt.status === "blocked") return attempt;
      const failed = attempt.status === "failed";
      state.recent.push(failed);
      if (state.recent.length > this.windowSize) state.recent.shift();
      if (state.recent.length >= this.consecutiveFailures &&
          state.recent.slice(-this.consecutiveFailures).every(Boolean)) {
        state.degraded ??= "连续失败达到阈值";
      } else if (state.recent.length === this.windowSize &&
          state.recent.filter(Boolean).length / this.windowSize > this.failureRate) {
        state.degraded ??= "最近窗口失败率超过阈值";
      }
      if (!state.degraded || !failed) return attempt;
    }
    const reason = state.degraded;
    await this.record(scope.runId, "program-skill-fallback", { name, versionId, reason, status: "degraded" });
    scope.signal.throwIfAborted();
    return { status: "fallback", reason, result: await input.fallback() };
  }
}
