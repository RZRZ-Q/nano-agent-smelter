import { realpath, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  CommandsToken, StoreToken, ToolsToken, commandsPlugin, contextPlugin, continueSessionFile,
  historyReadPlugin, hashPayload, hooksPlugin, jsonlStorePlugin, loopPlugin, memoryStorePlugin, newSessionFile,
  readSessionLog, sessionPlugin, toolsPlugin, type ConfigurationRecord, type Observer, type RunLimits,
  type RunResult, type SlashCommand, type SlashCommandContext, type Store, type ToolDefinition,
} from "@smelter/core";
import { boot, type App, type BootEntry, type Plugin } from "@smelter/kernel";
import { budgetLedgerPlugin, formatUsage, modelRegistryPlugin, parseBudgetPolicy, summarizeUsage } from "@smelter/models";
import { concurrentExecutorPlugin, handoffPlugin, sessionBranchPlugin, verificationPlugin } from "@smelter/pack-super-agent";
import { resourcesPlugin } from "@smelter/resources";
import { bashPlugin, editPlugin, hostEnvironmentPlugin, readPlugin, writePlugin } from "@smelter/tools";
import { isCliPreset, isProvider, loadExternalPlugins, presetPrompt, resolveModelConfig, type CliConfig } from "./config.js";
import { approvalPresetPlugin } from "./preset-approval.js";

export * from "./config.js";

export interface CommandContext extends SlashCommandContext {
  observer?: Observer;
  exit?(): void;
}

function commandObserver(ctx: CommandContext): Observer {
  return ctx.observer ?? {
    text: ctx.write,
    notice: (owner, text) => ctx.write(`[${owner}] ${text}\n`),
    end: (result) => result.status === "completed" ? undefined : ctx.write(`${runStatusText(result)}\n`),
  };
}

export function runStatusText(result: RunResult): string {
  const { status, reason, checkpoint } = result;
  switch (status) {
    case "completed": return "任务完成。";
    case "cancelled": return "任务已取消。";
    case "limited": return `任务达到运行上限${reason ? `：${reason}` : "。"}`;
    case "failed": return `任务失败${reason ? `：${reason}` : "。"}`;
    case "suspended": return `待审批 ${checkpoint?.toolName ?? "工具"} ${checkpoint?.id ?? ""}，可用 /pending、/approve 或 /reject。`;
  }
}

async function decide(ctx: CommandContext, decision: "approved" | "rejected"): Promise<void> {
  const [id, ...reason] = ctx.args.trim().split(/\s+/);
  const pending = ctx.session.pendingCheckpoints();
  const checkpoint = id ? pending.find((item) => item.id === id) : pending.length === 1 ? pending[0] : undefined;
  if (!checkpoint) {
    throw new Error(pending.length ? "请通过 /pending 获取并指定待审批断点 ID" : "没有待审批断点");
  }
  await ctx.loop.resumeCheckpoint(checkpoint.id, decision, commandObserver(ctx), {
    reason: reason.length ? reason.join(" ") : undefined,
  });
}

export function coreCommandsPlugin(): Plugin {
  return {
    name: "core-commands",
    requires: [CommandsToken],
    setup(ctx) {
      const registry = ctx.get(CommandsToken);
      const exit = (command: CommandContext) => {
        command.loop.cancel();
        command.exit?.();
      };
      const commands: SlashCommand[] = [
        { name: "help", description: "列出可用命令", run: ({ write }) =>
          write(registry.list().map(({ name, description }) => `/${name}  ${description}`).join("\n") + "\n") },
        { name: "plugins", description: "列出已装配插件", run: ({ session, write }) =>
          write((session.latestConfiguration()?.plugins ?? []).map(({ name, source }) => `${name}  ${source}`).join("\n") + "\n") },
        { name: "context", description: "查看上下文状态", run: ({ loop, write }) => {
          const { rawMessages, activeMessages, estimatedTokens, inputBudget, projectionVersion } = loop.inspect().context;
          return write(`上下文：${activeMessages}/${rawMessages} 条消息，估算 ${estimatedTokens}/${inputBudget} token，投影版本 ${projectionVersion}\n`);
        } },
        { name: "session", description: "查看会话信息与统计", run: ({ session, write }) => {
          const { sessionId, cwd } = session.header;
          const revision = session.latestConfiguration()?.revision ?? "无";
          const records = session.records();
          const messages = records.filter(({ type }) => type === "message").length;
          const runs = records.filter(({ type }) => type === "run-start").length;
          return write(`会话 ID：${sessionId}\n工作目录：${cwd}\n配置 revision：${revision}\n消息条数：${messages}\n运行轮数：${runs}\n`);
        } },
        { name: "usage", description: "查看会话用量与费用", run: ({ session, write }) =>
          write(`${formatUsage(summarizeUsage(session.records()))}\n`) },
        { name: "pending", description: "查看待审批工具与待纳入补充", async run({ session, write }) {
          const checkpoints = session.pendingCheckpoints();
          const supplements = session.pendingSupplements();
          if (!checkpoints.length && !supplements.length) return write("没有待审批断点或待纳入补充。\n");
          for (const item of checkpoints) {
            await write(`${item.id}  ${item.toolName}  ${item.reason}\n${JSON.stringify(item.args)}\n`);
          }
          for (const item of supplements) await write(`${item.id}  补充：${item.text}\n`);
        } },
        { name: "compact", description: "压缩会话历史，可附加压缩指令", async run(command: CommandContext) {
          await command.loop.compact(command.args, commandObserver(command));
        } },
        { name: "approve", description: "批准待审批工具，可指定断点 ID", run: (command) => decide(command, "approved") },
        { name: "reject", description: "拒绝待审批工具，可附断点 ID 与理由", run: (command) => decide(command, "rejected") },
        { name: "exit", description: "退出交互", run: exit },
        { name: "quit", description: "退出交互", run: exit },
      ];
      for (const command of commands) ctx.defer(registry.register(ctx.name, command));
    },
  };
}

export interface ComposeOptions {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  plugins?: readonly Plugin[];
}

export function cliUserDirectory(env: NodeJS.ProcessEnv): string {
  return resolve(env.SMELTER_HOME ?? resolve(env.HOME ?? env.USERPROFILE ?? homedir(), ".smelter"));
}

export async function composeApp(config: CliConfig, options: ComposeOptions = {}): Promise<App> {
  const { signal, env = process.env } = options;
  signal?.throwIfAborted();
  const userDir = cliUserDirectory(env);
  const sessionsDir = resolve(userDir, "sessions");
  const baseDir = resolve(config.cwd ?? process.cwd());
  const continued = config.continue ? await continueSessionFile(baseDir, sessionsDir) : undefined;
  const resume = continued?.path ?? (config.resume === undefined ? undefined : resolve(baseDir, config.resume));
  let previous: ConfigurationRecord | undefined;
  let suspended = false;
  let cwd = baseDir;
  if (resume) {
    const sessionLog = await readSessionLog(resume);
    if (sessionLog.isLegacy) throw new Error(`旧版 v${sessionLog.version} 会话只读，无法续接`);
    previous = sessionLog.records.findLast((record) => record.type === "configuration");
    if (!previous) throw new Error(`会话缺少 configuration：${resume}`);
    suspended = sessionLog.runs.some(({ status }) => status === "suspended");
    if (config.cwd === undefined && !continued) cwd = sessionLog.header.cwd;
  }
  cwd = await realpath(cwd);
  if (!(await stat(cwd)).isDirectory()) throw new Error(`工作目录不是目录：${cwd}`);

  const saved = previous?.metadata;
  const approval = config.approval
    ?? (saved?.approval === "deny" || saved?.approval === "checkpoint" ? saved.approval : undefined);
  const approvalPreset = approval && approvalPresetPlugin({ mode: approval });
  const preset = config.preset ?? (isCliPreset(saved?.preset) ? saved.preset : undefined);
  const verifyCmd = config.verifyCmd ?? (typeof saved?.verifyCmd === "string" && saved.verifyCmd.trim() ? saved.verifyCmd : undefined);
  const verifyInputs = config.verifyInputs ?? (Array.isArray(saved?.verifyInputs)
    ? saved.verifyInputs.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : undefined);
  if (verifyInputs !== undefined && verifyCmd === undefined) {
    throw new Error("--verify-inputs 需要同时指定 --verify-cmd");
  }
  const verifyCheck: ToolDefinition | undefined = verifyCmd === undefined ? undefined : {
    schema: { name: "cli_verify", description: "执行 CLI 配置的最终版本验收命令", parameters: { type: "object", additionalProperties: false } },
    effects: { readOnly: true },
    async execute(_args, context) {
      const outcome = await context.environment.spawn({
        command: "/bin/bash",
        args: ["--noprofile", "--norc", "-c", verifyCmd],
        cwd: context.cwd,
        timeoutMs: 120_000,
      }, context.signal);
      const combined = [outcome.stdout.trim(), outcome.stderr.trim()].filter(Boolean).join("\n");
      const bounded = combined.length > 16_384 ? `…（已截断前段输出）\n${combined.slice(-16_384)}` : combined;
      const failed = outcome.code !== 0 || outcome.timedOut || outcome.cancelled || outcome.error !== undefined;
      const summary = outcome.error
        ? `执行失败：${outcome.error}`
        : outcome.timedOut
          ? "验收命令超时"
          : `退出码 ${outcome.code ?? "null"}${bounded ? `\n${bounded}` : ""}`;
      return { isError: failed, content: [{ type: "text", text: summary }] };
    },
  };
  const cliVerificationPlugin = verifyCheck && verificationPlugin({ check: verifyCheck, inputs: verifyInputs ?? ["."] });
  const baseSystem = config.system ?? (typeof saved?.system === "string" ? saved.system : "");
  const appendSystemPrompt = config.appendSystemPrompt ?? (config.system === undefined && Array.isArray(saved?.appendSystemPrompt)
    ? saved.appendSystemPrompt.filter((part): part is string => typeof part === "string") : undefined);
  const system = [...(baseSystem ? [baseSystem] : []), ...(preset ? [presetPrompt(preset)] : []), ...(appendSystemPrompt ?? [])].join("\n\n");
  const memory = config.memory ?? (saved?.memory === "read" || saved?.memory === "project" ? saved.memory : "off");
  const toolNames = config.tools ?? (Array.isArray(saved?.tools)
    ? saved.tools.filter((name): name is string => typeof name === "string") : undefined);
  const skills = config.skills.length ? config.skills.map((skill) => resolve(cwd, skill))
    : Array.isArray(saved?.skills) ? saved.skills.filter((item): item is string => typeof item === "string") : [];
  const loadIdentity = config.loadIdentity || saved?.loadIdentity === true;
  const limits: RunLimits = {
    maxRequests: config.maxRequests ?? previous?.limits?.maxRequests,
    contextWindow: config.maxContextTokens ?? previous?.limits?.contextWindow,
    maxOutputTokens: config.maxOutputTokens ?? previous?.limits?.maxOutputTokens,
  };
  const activeLimits = Object.fromEntries(Object.entries(limits).filter(([, value]) => value !== undefined)) as RunLimits;
  const inheritedBudget = config.budget === undefined ? previous?.budgetPolicy : undefined;
  const budget = config.budget ?? inheritedBudget;
  const configuredModel = previous?.model;
  const sameProvider = !config.provider || config.provider === configuredModel?.provider;
  const effectiveConfig: CliConfig = {
    ...config, budget, maxContextTokens: limits.contextWindow, maxOutputTokens: limits.maxOutputTokens,
    provider: config.provider ?? (configuredModel && isProvider(configuredModel.provider) ? configuredModel.provider : undefined),
    model: config.model ?? (sameProvider ? configuredModel?.id : undefined),
    thinking: config.thinking ?? (sameProvider ? configuredModel?.thinking : undefined),
  };

  const path = config.noSession ? undefined : resume ?? (config.session === undefined
    ? (await newSessionFile(cwd, sessionsDir)).path : resolve(cwd, config.session));
  const store = path === undefined ? memoryStorePlugin() : jsonlStorePlugin(path, resume !== undefined, { sync: true });
  let booted = false;
  if (path !== undefined && resume === undefined && config.session === undefined) {
    const { setup } = store;
    store.setup = (ctx) => setup({
      ...ctx,
      provide(token, value) {
        ctx.provide(token, value);
        if (token.key !== StoreToken.key) return;
        const sessionStore = value as Store;
        // 此时独占创建已成功，回滚先检查已提交记录，再由 Store 释放写锁。
        ctx.defer(async () => {
          if (!booted && !(await sessionStore.load()).some(({ type }) => type === "configuration")) await unlink(path);
        });
      },
    });
  }
  const executor = concurrentExecutorPlugin();
  const workflowPlugins = [sessionBranchPlugin({ sessionsDir }), handoffPlugin()];
  const basePlugins = [
    store,
    sessionPlugin({ cwd, expectedRevision: previous?.revision }), hostEnvironmentPlugin({ root: cwd }),
    hooksPlugin(), toolsPlugin(),
    resourcesPlugin({ env, memory, skills, loadIdentity }),
    readPlugin({ withResources: true }), historyReadPlugin(), editPlugin(), writePlugin(), bashPlugin(),
    executor, commandsPlugin(), coreCommandsPlugin(),
  ];
  const targets = new Set([...basePlugins, ...workflowPlugins].map(({ name }) => name).concat(
    "model-registry", "context", "loop", ...(budget ? ["budget-ledger"] : []),
    ...(cliVerificationPlugin ? [cliVerificationPlugin.name] : []),
    ...(approvalPreset ? [approvalPreset.name] : []),
  ));
  const replacements = new Map<string, string>();
  for (const { target, spec } of config.replacements) {
    const slot = target === "executor" ? executor.name : target;
    if (!targets.has(slot)) throw new Error(`替换目标不存在：${target}`);
    if (replacements.has(slot)) throw new Error(`重复替换目标：${slot}`);
    replacements.set(slot, spec);
  }

  const replacesModel = replacements.has("model-registry");
  if (!replacesModel && !config.provider && saved?.externalModel === true) {
    throw new Error("续接使用外部模型的会话时，请指定原 --replace model-registry 或显式选择 --provider");
  }
  const customBaseUrl = config.baseUrl !== undefined || env.SMELTER_BASE_URL !== undefined;
  if (!replacesModel && sameProvider && saved?.customBaseUrl === true && !customBaseUrl) {
    throw new Error("续接使用自定义端点的会话时，请明确指定 --base-url");
  }
  if (!replacesModel && sameProvider && saved?.customApiKeyEnv === true && !config.apiKeyEnv) {
    throw new Error("续接使用自定义鉴权变量的会话时，请明确指定 --api-key-env");
  }
  const explicitPolicy = budget && "ratesByModel" in budget ? parseBudgetPolicy(budget) : undefined;
  const model = replacesModel && (!budget || explicitPolicy) ? undefined : resolveModelConfig(effectiveConfig, env);
  let policy = explicitPolicy ?? model?.budget;
  const modelRef = replacesModel ? undefined : model?.group.lead?.modelRef;
  const endpointRef = modelRef === undefined ? undefined : model?.registry.models[modelRef].endpointRef;
  const endpoint = endpointRef === undefined ? undefined : model?.registry.endpoints[endpointRef];
  const endpointHash = endpoint ? hashPayload({ baseUrl: endpoint.baseUrl, apiKeyEnv: endpoint.apiKeyEnv }) : undefined;
  if (policy) {
    const ratesByModel = { ...policy.ratesByModel };
    if (inheritedBudget && configuredModel) {
      // 旧版裸模型名费率只能归到原先使用该模型的端点。
      for (const { id, endpointRef } of [configuredModel, ...Object.values(previous?.modelGroup ?? {})]) {
        if (endpointRef && Object.hasOwn(ratesByModel, id)) {
          const key = `${endpointRef}:${id}`;
          if (!Object.hasOwn(ratesByModel, key)) ratesByModel[key] = ratesByModel[id];
          delete ratesByModel[id];
        }
      }
    }
    if (endpoint && endpointRef !== undefined && modelRef !== undefined) {
      const key = `${endpointRef}:${modelRef}`;
      if (inheritedBudget && configuredModel?.endpointRef === endpointRef && saved?.endpointHash
          && saved.endpointHash !== endpointHash) {
        // --base-url 可以在保留相同端点引用的情况下切换实际端点。
        for (const rateKey of Object.keys(ratesByModel)) {
          if (rateKey.startsWith(`${endpointRef}:`)) delete ratesByModel[rateKey];
        }
      }
      const policyRates = Object.hasOwn(ratesByModel, key) ? ratesByModel[key]
        : !inheritedBudget && Object.hasOwn(ratesByModel, modelRef) ? ratesByModel[modelRef] : undefined;
      const rates = policyRates ?? endpoint.rates;
      if (!rates) throw new Error(`模型端点 ${key} 缺少匹配费率，请使用含该端点费率的 --budget JSON`);
      delete ratesByModel[modelRef];
      ratesByModel[key] = rates;
      if (!policyRates) policy = { ...policy, rateSource: `${policy.rateSource}；${endpointRef} 本地端点预设` };
    }
    policy = { ...policy, ratesByModel };
  }
  const bindBudgetLedger = policy !== undefined;

  const specs = [...replacements.values(), ...config.plugins];
  const imported = await loadExternalPlugins(specs, cwd, signal);
  signal?.throwIfAborted();
  const overriding = new Map([...replacements].map(([target, spec], index) => [target, {
    plugin: imported[index], source: resolve(cwd, spec),
  }]));
  const plugins: BootEntry[] = [];
  const provenance: ConfigurationRecord["plugins"] = [];
  function add(plugin: Plugin, source = "builtin") {
    plugins.push(plugin);
    provenance.push({ name: plugin.name, source });
  }
  function install(name: string, create: () => Plugin) {
    const override = overriding.get(name);
    if (override) add(override.plugin, override.source);
    else add(create());
  }
  for (const plugin of basePlugins) install(plugin.name, () => plugin);
  const external = imported.slice(replacements.size).map((plugin, index) => ({ plugin, source: resolve(cwd, config.plugins[index]) }));
  external.push(...(options.plugins ?? []).map((plugin) => ({ plugin, source: "injected" })));
  for (const plugin of workflowPlugins) {
    if (!overriding.has(plugin.name) && external.some(entry => entry.plugin.name === plugin.name)) continue;
    install(plugin.name, () => plugin);
  }
  if (policy) install("budget-ledger", () => budgetLedgerPlugin(policy, { useSession: true }));
  const legacyCheckpoint = suspended && previous?.metadata?.extensionScheduling === undefined;
  if (external.length) {
    plugins.push({ whenReady: external.map(entry => entry.plugin) });
    provenance.push(...external.map(({ plugin, source }) => ({ name: plugin.name, source })));
  }
  install("model-registry", () => modelRegistryPlugin({ ...model!, bindBudgetLedger }));
  install("context", () => contextPlugin(activeLimits));
  if (cliVerificationPlugin) install(cliVerificationPlugin.name, () => cliVerificationPlugin);
  if (approvalPreset) install(approvalPreset.name, () => approvalPreset);
  if (toolNames !== undefined) add({
    name: "cli-tool-filter", requires: [ToolsToken],
    setup(ctx) { ctx.get(ToolsToken).restrict(toolNames); },
  });
  install("loop", () => loopPlugin({
    systemPrompt: system, sources: [], plugins: provenance,
    // 待审批时保留已提交的配置形状，迁移后的费率仍由运行时账本使用。
    budgetPolicy: suspended && inheritedBudget ? inheritedBudget : policy,
    metadata: {
      system: baseSystem, appendSystemPrompt, memory, skills, loadIdentity, approval, tools: toolNames,
      ...(preset ? { preset } : {}),
      ...(verifyCmd !== undefined ? { verifyCmd } : {}),
      ...(verifyInputs !== undefined ? { verifyInputs } : {}),
      ...(external.length && !legacyCheckpoint ? { extensionScheduling: "ready" } : {}),
      externalModel: replacesModel,
      customBaseUrl: endpoint ? customBaseUrl : undefined,
      customApiKeyEnv: endpoint ? config.apiKeyEnv !== undefined : undefined,
      endpointHash,
    },
  }, { ...activeLimits, bindBudgetLedger }));
  // 旧断点只记录了已采用的安装顺序，恢复时按该顺序重建原审批策略。
  if (legacyCheckpoint && external.length && previous) {
    const entries = plugins.flatMap(entry => "whenReady" in entry ? [...entry.whenReady] : [entry]);
    const byName = new Map(entries.map((plugin, i) => [plugin.name, { plugin, source: provenance[i].source }]));
    if (byName.size !== entries.length || entries.length !== previous.plugins.length ||
        !previous.plugins.every(p => byName.get(p.name)?.source === p.source)) {
      throw new Error("待审批任务的插件配置已改变，必须使用原配置续跑");
    }
    plugins.splice(0, plugins.length, ...previous.plugins.map(p => byName.get(p.name)!.plugin));
    provenance.splice(0, provenance.length, ...previous.plugins);
  }
  const app = await boot(plugins, { signal });
  booted = true;
  return app;
}
