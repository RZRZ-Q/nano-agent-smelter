import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { boot, type Plugin, type PluginContext } from "@smelter/kernel";
import {
  ExecutorToken, HooksToken, SessionToken, ToolsToken, serialExecutorPlugin, toolsPlugin,
  type ExecutionEnvironment, type HookRegistry, type PluginEventRecord, type RunScope, type Session,
  type ToolDefinition, type ToolResultOutput,
} from "@smelter/core";

// Git 对象只读。基线、工作树差异和未跟踪输入（含嵌套仓库）共同标识实际版本；忽略构建缓存。
const fingerprintScript = `set -euo pipefail
export GIT_OPTIONAL_LOCKS=0 GIT_LITERAL_PATHSPECS=1
hash_repo() {
  local dir="$1" depth="$2"; shift 2
  local base
  base=$(git -C "$dir" rev-parse --verify -q HEAD || git hash-object -t tree --stdin </dev/null)
  git -C "$dir" ls-tree -rz "$base" -- "$@"
  git -C "$dir" -c core.fileMode=true diff --no-color --no-ext-diff --no-textconv --no-renames --binary "$base" -- "$@"
  git -C "$dir" ls-files --others --exclude-standard -z -- "$@" | while IFS= read -r -d '' path; do
    local full="$dir/$path"
    printf '%s\\0' "$path"
    if [[ -L "$full" ]]; then
      printf 'link\\0'
      readlink "$full" | git hash-object --stdin
    elif [[ -f "$full" ]]; then
      if [[ -x "$full" ]]; then printf 'exec\\0'; else printf 'file\\0'; fi
      git hash-object --no-filters -- "$full"
    elif [[ -d "$full" ]]; then
      printf 'dir\\0'
      if (( depth < 4 )) && [[ "$(git -C "$full" rev-parse --is-inside-work-tree 2>/dev/null || true)" == "true" ]]; then
        hash_repo "$full" $((depth + 1)) "."
      fi
    else
      printf 'other\\0'
    fi
  done
}
hash_repo "." 0 "$@" | git hash-object --stdin`;

export function verificationEnvironment(environment: ExecutionEnvironment): ExecutionEnvironment {
  const { readChunks } = environment as ExecutionEnvironment & {
    readChunks?(path: string, signal: AbortSignal): AsyncIterable<Buffer>;
  };
  return {
    kind: environment.kind,
    root: environment.root,
    resolvePath: environment.resolvePath.bind(environment),
    readBytes: environment.readBytes.bind(environment),
    ...(readChunks ? { readChunks: readChunks.bind(environment) } : {}),
    async writeBytes() { throw new Error("验收检查不能直接写入文件"); },
    spawn: environment.spawn.bind(environment),
    async terminateAll() {},
  };
}

export async function verificationVersion(scope: RunScope, cwd: string, inputs: readonly string[]): Promise<string> {
  const result = await scope.environment.spawn({
    command: "/bin/bash", args: ["--noprofile", "--norc", "-c", fingerprintScript, "fingerprint", ...inputs], cwd,
  }, scope.signal);
  scope.signal.throwIfAborted();
  if (result.code !== 0 || result.timedOut || result.outputLimited || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(result.stdout.trim())) {
    throw new Error(`无法确定验收输入版本：${result.error ?? result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

const owner = "coding-verification";

export interface VerificationOptions {
  check: ToolDefinition;
  inputs: readonly string[];
}

export async function installVerification(ctx: PluginContext, session: Session, hooks: HookRegistry,
  check: ToolDefinition | undefined, inputs: readonly string[]) {
  if (check?.effects?.readOnly !== true) throw new Error("最终验收需要已注册的无参只读 verificationCheck");
  if (!inputs.length || inputs.some(path => !path || isAbsolute(path) || path.split("/").includes(".."))) {
    throw new Error("verificationInputs 需要工作区内的相对 Git 路径");
  }
  const name = check.schema.name;
  const events = (runId: string) => session.records().filter((r): r is PluginEventRecord =>
    r.type === "plugin-event" && r.owner === owner && r.runId === runId && r.payload.check === name);
  const append = (runId: string, eventType: string, payload: Record<string, unknown>) =>
    session.appendPluginEvent({ owner, schemaVersion: "1", runId, eventType, payload: { ...payload, check: name } });
  const receipt = (runId: string, version: string) => events(runId).findLast(e =>
    e.eventType === "receipt" && e.payload.version === version && e.payload.stable === true);

  function measured(tool: ToolDefinition, parent?: RunScope): ToolDefinition {
    return { ...tool, async execute(args, context) {
      const scope = parent ? { ...parent, signal: context.signal } : context.scope;
      const version = await verificationVersion(scope, context.cwd, inputs);
      const saved = receipt(scope.runId, version);
      if (saved) return saved.payload.output as ToolResultOutput;
      const environment = verificationEnvironment(scope.environment);
      const output = await tool.execute(args, { ...context, environment, scope: { ...context.scope, environment } });
      const after = await verificationVersion(scope, context.cwd, inputs);
      const stable = version === after;
      const verified: ToolResultOutput = stable ? output : {
        isError: true, content: [{ type: "text", text: "验收期间输入已改变，须按新版本复验。" }, ...output.content],
      };
      await append(scope.runId, "receipt", { id: randomUUID(), version, after, stable, output: verified });
      return verified;
    } };
  }

  // 检查工具独立于主模型的工具清单，执行仍经过同一套父策略和目标级审计。
  const privateApp = await boot([toolsPlugin(), {
    name: "verification-tool", requires: [ToolsToken],
    setup(reg) {
      reg.provide(HooksToken, hooks);
      reg.defer(reg.get(ToolsToken).register(owner, measured(check)));
    },
  }, serialExecutorPlugin()], { signal: ctx.signal });
  ctx.defer(() => privateApp.close());

  ctx.defer(hooks.beforeSettle(owner, async ({ scope, cwd, canContinue }) => {
    const version = await verificationVersion(scope, cwd, inputs);
    let saved = receipt(scope.runId, version);
    let diagnostic = "";
    if (!saved) {
      const result = await privateApp.get(ExecutorToken).executeBatch([
        { type: "toolCall", id: randomUUID(), name, arguments: {} },
      ], { scope, cwd, notice() {}, async commit(result) {
        diagnostic = result.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
      } });
      if (result.checkpoint) diagnostic = `等待审批：${result.checkpoint.reason}`;
      saved = receipt(scope.runId, version);
    }
    const output = saved?.payload.output as ToolResultOutput | undefined;
    const passed = output !== undefined && !output.isError;
    const evidence = output?.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n") ?? diagnostic;
    const notice = `最终验收 ${name}（${version}）：${passed ? "通过" : saved ? "失败" : "未核验"}\n${evidence}`;
    const retry = !passed && canContinue && !events(scope.runId).some(e =>
      e.eventType === "verdict" && e.payload.version === version && e.payload.retry === true);
    await append(scope.runId, "verdict", { id: randomUUID(), version, receipt: saved?.payload.id ?? null, passed, retry, notice });
    return { notice, retry, ...(passed ? {} : { failure: saved ? "verification_failed" : "verification_unverified" }) };
  }));

  ctx.defer(hooks.tailContext(owner, async ({ scope, cwd, note }) => {
    const records = session.records().filter(r => "runId" in r && r.runId === scope.runId);
    const notes = records.flatMap(r => r.type === "request" ? r.contextNotes?.filter(n => n.owner === owner) ?? [] : []);
    const history = events(scope.runId);
    const latest = history.findLast(e => e.eventType === "verdict");
    if (latest?.payload.retry && !notes.some(n => n.data.feedback === latest.payload.id)) {
      note({ feedback: latest.payload.id });
      return { id: String(latest.payload.id), owner, source: "verification", createdAt: latest.timestamp,
        text: `${latest.payload.notice}\n根据这次实际结果继续修复，再核验新版本。` };
    }
    const step = records.filter(r => r.type === "message" && r.message.role === "assistant" &&
      r.message.content.some(b => b.type === "toolCall")).length;
    const previous = notes.findLast(n => typeof n.data.step === "number")?.data;
    const lastCheck = history.findLast(e => e.eventType === "receipt");
    const checkId = lastCheck?.payload.id ?? null;
    if (previous && previous.checkId === checkId && step - Number(previous.step) < 4) return;
    const version = await verificationVersion(scope, cwd, inputs);
    const same = previous?.version === version && previous.checkId === checkId;
    note({ step, version, checkId, reminded: same });
    if (!same || previous.reminded) return;
    const output = lastCheck?.payload.output as ToolResultOutput | undefined;
    const error = output?.isError ? output.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n").slice(-800) : "";
    return { id: `${owner}:${scope.runId}:${step}`, owner, source: "progress", createdAt: Date.now(),
      text: `最近 4 个主任务工具轮没有改变验收输入，也没有新的验收回执。${error ? `上次失败：${error}\n` : ""}请作出有依据的修改、运行能区分假设的检查，或说明下一次查阅具体要排除什么。` };
  }));
  return (tool: ToolDefinition, parent: RunScope) => tool.schema.name === name ? measured(tool, parent) : tool;
}

export function verificationPlugin({ check, inputs }: VerificationOptions): Plugin {
  return {
    name: owner,
    requires: [SessionToken, HooksToken],
    async setup(ctx) {
      await installVerification(ctx, ctx.get(SessionToken), ctx.get(HooksToken), check, inputs);
    },
  };
}
