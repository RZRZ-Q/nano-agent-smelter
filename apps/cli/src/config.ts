import { addAbortListener } from "node:events";
import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs as parseNodeArgs } from "node:util";
import type { BudgetPolicy, ThinkingLevel } from "@smelter/core";
import type { Plugin } from "@smelter/kernel";
import {
  OPENAI_COMPAT_PRESETS, parseBudgetPolicy, parseModelCatalog, resolveModelDefaults,
  type ModelEndpoint, type ModelGroup, type ModelRegistry,
} from "@smelter/models";

const presets = {
  ...OPENAI_COMPAT_PRESETS,
  "openai-compat": { adapter: "openai-compat", baseUrl: "https://api.openai.com/v1", authMode: "bearer", apiKeyEnv: "OPENAI_API_KEY" },
  "anthropic-compat": { adapter: "anthropic-compat", baseUrl: "https://api.anthropic.com", authMode: "x-api-key", apiKeyEnv: "ANTHROPIC_API_KEY" },
} as const satisfies Record<string, ModelEndpoint>;

export type CliProvider = keyof typeof presets;
const providers = Object.keys(presets) as CliProvider[];
export type CliPreset = "coding" | "review";
const cliPresets = ["coding", "review"] as const;
const presetPrompts: Record<CliPreset, string> = {
  coding: "代码修改规范：定位根因并核查同类边界泛化（连续结构、嵌套或跨文件引用、隐藏或边缘状态），不只修单条复现示例；为修复补充先失败后通过的行为级回归测试（避免脆弱的源码字符串匹配断言）；交付前基于最终源码重跑验证。",
  review: "代码审查规范：优先核对变更与调用路径、边界条件及测试证据，每条结论指向具体文件与行号，避免无证据推测或超出范围的重构。",
};
export function presetPrompt(preset: CliPreset): string {
  return presetPrompts[preset];
}
export function isCliPreset(value: unknown): value is CliPreset {
  return value === "coding" || value === "review";
}
const thinkingLevels = { off: "off", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "max" } as const;
const thinkingOptions = Object.keys(thinkingLevels) as (keyof typeof thinkingLevels)[];
type BudgetLimits = Pick<BudgetPolicy, "maxUsd" | "maxRequests">;

export function isProvider(value: string): value is CliProvider {
  return Object.hasOwn(presets, value);
}

export interface CliConfig {
  session?: string;
  resume?: string;
  continue: boolean;
  listSessions: boolean;
  noSession?: boolean;
  cwd?: string;
  provider?: CliProvider;
  baseUrl?: string;
  model?: string;
  apiKeyEnv?: string;
  thinking?: ThinkingLevel;
  plugins: string[];
  replacements: { target: string; spec: string }[];
  system?: string;
  appendSystemPrompt?: string[];
  tools?: string[];
  memory?: "off" | "read" | "project";
  skills: string[];
  loadIdentity: boolean;
  budget?: BudgetPolicy | BudgetLimits;
  approval?: "deny" | "checkpoint";
  preset?: CliPreset;
  verifyCmd?: string;
  verifyInputs?: string[];
  plain: boolean;
  print?: boolean;
  prompt?: string;
  maxRequests?: number;
  maxContextTokens?: number;
  maxOutputTokens?: number;
  help: boolean;
  version?: boolean;
}

const options = {
  session: { type: "string" },
  resume: { type: "string", short: "r" },
  continue: { type: "boolean", short: "c" },
  "list-sessions": { type: "boolean" },
  "no-session": { type: "boolean" },
  cwd: { type: "string" },
  provider: { type: "string" },
  "base-url": { type: "string" },
  model: { type: "string", short: "m" },
  "api-key-env": { type: "string" },
  thinking: { type: "string" },
  plugin: { type: "string", multiple: true },
  extension: { type: "string", short: "e", multiple: true },
  replace: { type: "string", multiple: true },
  system: { type: "string" },
  "system-prompt": { type: "string" },
  "append-system-prompt": { type: "string", multiple: true },
  tools: { type: "string", short: "t" },
  "no-tools": { type: "boolean" },
  memory: { type: "string" },
  skill: { type: "string", multiple: true },
  "load-identity": { type: "boolean" },
  budget: { type: "string" },
  approval: { type: "string" },
  preset: { type: "string" },
  "verify-cmd": { type: "string" },
  "verify-inputs": { type: "string", multiple: true },
  plain: { type: "boolean" },
  print: { type: "boolean", short: "p" },
  prompt: { type: "string" },
  "max-requests": { type: "string" },
  "max-context-tokens": { type: "string" },
  "max-output-tokens": { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

function readChoice<T extends string>(value: string, choices: readonly T[], option: string): T {
  const choice = choices.find((item) => item === value);
  if (choice === undefined) throw new Error(`${option} 必须是 ${choices.join("、")} 之一`);
  return choice;
}

function readPositiveInt(value: string | undefined, option: string): number | undefined {
  if (value === undefined) return;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
    throw new Error(`${option} 必须是正整数`);
  }
  return number;
}

function readBudgetLimits(value: Record<string, unknown>): BudgetLimits {
  const { maxUsd, maxRequests } = value;
  if (typeof maxUsd !== "number" || !Number.isFinite(maxUsd) || maxUsd < 0
    || typeof maxRequests !== "number" || !Number.isSafeInteger(maxRequests) || maxRequests < 1) {
    throw new Error("--budget 需要非负的 maxUsd 和正整数 maxRequests");
  }
  return { maxUsd, maxRequests };
}

function readBudget(value: string | undefined): CliConfig["budget"] {
  if (value === undefined) return;
  if (value.trimStart().startsWith("{")) {
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(value) as Record<string, unknown>;
    } catch {
      throw new Error("--budget 的 JSON 无效");
    }
    return Object.keys(json).every((key) => key === "maxUsd" || key === "maxRequests")
      ? readBudgetLimits(json)
      : parseBudgetPolicy(json);
  }

  const limits: Record<string, number> = {};
  for (const part of value.split(",")) {
    const match = /^(maxUsd|maxRequests)\s*=\s*(\d+(?:\.\d+)?|\.\d+)$/.exec(part.trim());
    if (!match || Object.hasOwn(limits, match[1])) {
      throw new Error("--budget 使用 maxUsd=0.5,maxRequests=20 或 JSON 对象");
    }
    limits[match[1]] = Number(match[2]);
  }
  return readBudgetLimits(limits);
}

export function parseArgs(argv: readonly string[]): CliConfig {
  let values, positionals, tokens;
  try {
    ({ values, positionals, tokens } = parseNodeArgs({ args: [...argv], options, strict: true, allowPositionals: true, tokens: true }));
  } catch (cause) {
    const message = (cause as Error).message;
    const option = message.match(/-{1,2}[\w-]+/)?.[0];
    switch ((cause as NodeJS.ErrnoException).code) {
      case "ERR_PARSE_ARGS_UNKNOWN_OPTION": throw new Error(`未知选项 ${option ?? "（请查看 --help）"}`);
      case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE": throw new Error(`${option ?? "选项"} 的参数值无效或缺失`);
      default: throw cause;
    }
  }

  if ([values.session !== undefined, values.resume !== undefined, values.continue,
    values["list-sessions"], values["no-session"]].filter(Boolean).length > 1) {
    throw new Error("--session、--resume、--continue、--list-sessions、--no-session 只能使用一个");
  }
  for (const option of ["session", "resume", "cwd", "base-url", "api-key-env", "verify-cmd"] as const) {
    if (values[option] !== undefined && !values[option].trim()) throw new Error(`--${option} 需要非空参数值`);
  }
  const verifyInputs = values["verify-inputs"] === undefined ? undefined
    : values["verify-inputs"].flatMap((raw) => raw.split(",")).map((item) => item.trim()).filter(Boolean);
  if (values["verify-inputs"] !== undefined && !verifyInputs?.length) {
    throw new Error("--verify-inputs 需要至少一个相对路径");
  }
  if (values.prompt !== undefined && positionals.length) {
    throw new Error("--prompt 与位置参数提示词只能使用一种");
  }

  let provider = values.provider === undefined ? undefined : readChoice(values.provider, providers, "--provider");
  let model = values.model;
  if (provider === undefined && model?.includes("/")) {
    const boundary = model.indexOf("/");
    const prefix = model.slice(0, boundary);
    if (isProvider(prefix)) {
      provider = prefix;
      model = model.slice(boundary + 1);
    }
  }
  if (model !== undefined && !model.trim()) throw new Error("--model 需要非空参数值");

  const plugins: string[] = [];
  let system: string | undefined;
  for (const token of tokens) {
    if (token.kind !== "option" || token.value === undefined) continue;
    if (token.name === "plugin" || token.name === "extension") plugins.push(token.value);
    if (token.name === "system" || token.name === "system-prompt") system = token.value;
  }
  const tools = values["no-tools"] ? [] : values.tools?.split(",").map((name) => name.trim()).filter(Boolean);

  return {
    session: values.session,
    resume: values.resume,
    continue: values.continue ?? false,
    listSessions: values["list-sessions"] ?? false,
    ...(values["no-session"] ? { noSession: true } : {}),
    cwd: values.cwd,
    provider,
    baseUrl: values["base-url"],
    model,
    apiKeyEnv: values["api-key-env"],
    thinking: values.thinking === undefined ? undefined : thinkingLevels[readChoice(values.thinking, thinkingOptions, "--thinking")],
    plugins,
    replacements: (values.replace ?? []).map((value) => {
      const boundary = value.indexOf("=");
      const target = value.slice(0, boundary);
      const spec = value.slice(boundary + 1);
      if (boundary < 1 || !target.trim() || !spec.trim()) throw new Error("--replace 使用 内置插件名=路径[#导出名]");
      return { target, spec };
    }),
    system,
    ...(values["append-system-prompt"] ? { appendSystemPrompt: values["append-system-prompt"] } : {}),
    ...(tools !== undefined ? { tools } : {}),
    memory: values.memory === undefined ? undefined : readChoice(values.memory, ["off", "read", "project"] as const, "--memory"),
    skills: values.skill ?? [],
    loadIdentity: values["load-identity"] ?? false,
    budget: readBudget(values.budget),
    approval: values.approval === undefined ? undefined : readChoice(values.approval, ["deny", "checkpoint"] as const, "--approval"),
    ...(values.preset === undefined ? {} : { preset: readChoice(values.preset, cliPresets, "--preset") }),
    ...(values["verify-cmd"] === undefined ? {} : { verifyCmd: values["verify-cmd"].trim() }),
    ...(verifyInputs === undefined ? {} : { verifyInputs }),
    plain: values.plain ?? false,
    ...(values.print ? { print: true } : {}),
    prompt: values.prompt ?? (positionals.length ? positionals.join(" ") : undefined),
    maxRequests: readPositiveInt(values["max-requests"], "--max-requests"),
    maxContextTokens: readPositiveInt(values["max-context-tokens"], "--max-context-tokens"),
    maxOutputTokens: readPositiveInt(values["max-output-tokens"], "--max-output-tokens"),
    help: values.help ?? false,
    ...(values.version ? { version: true } : {}),
  };
}

export function resolveModelConfig(config: CliConfig, env: NodeJS.ProcessEnv = process.env): {
  registry: ModelRegistry;
  group: ModelGroup;
  budget?: BudgetPolicy;
} {
  const provider = config.provider ?? readChoice(env.SMELTER_PROVIDER ?? "openai-compat", providers, "SMELTER_PROVIDER");
  const preset: ModelEndpoint = presets[provider];
  const baseUrl = config.baseUrl ?? env.SMELTER_BASE_URL ?? preset.baseUrl;
  const base = URL.parse(baseUrl);
  if (!base || !["http:", "https:"].includes(base.protocol) || base.username || base.password) {
    throw new Error("模型端点必须使用不含凭据的 HTTP(S) 地址");
  }
  const presetBase = new URL(preset.baseUrl);
  const rates = base.href.replace(/\/$/, "") === presetBase.href.replace(/\/$/, "") ? preset.rates : undefined;
  const model = config.model ?? env.SMELTER_MODEL ?? (preset.authMode === "none" ? "local" : undefined);
  if (!model?.trim()) throw new Error("请通过 --model 或 SMELTER_MODEL 指定模型");
  const apiKeyEnv = config.apiKeyEnv ?? (base.origin === presetBase.origin ? preset.apiKeyEnv : undefined);
  const authMode = apiKeyEnv ? (preset.adapter === "anthropic-compat" ? "x-api-key" : "bearer") : "none";
  const catalog = env.SMELTER_MODEL_CATALOG ? parseModelCatalog(env.SMELTER_MODEL_CATALOG) : undefined;
  const defaults = resolveModelDefaults(provider, model, config.thinking, catalog);
  const contextWindow = config.maxContextTokens ?? defaults.contextWindow;
  const maxOutputTokens = config.maxOutputTokens ?? Math.max(1, Math.min(defaults.maxOutputTokens, Math.floor(contextWindow / 4)));
  const endpoint: ModelEndpoint = {
    provider,
    adapter: preset.adapter,
    baseUrl,
    authMode,
    ...(apiKeyEnv ? { apiKeyEnv, apiKey: env[apiKeyEnv] ?? "" } : {}),
    ...(rates ? { rates } : {}),
  };
  const registry: ModelRegistry = {
    endpoints: { [provider]: endpoint },
    models: { [model]: { endpointRef: provider, apiModel: model, limits: { contextWindow, maxOutputTokens } } },
  };
  const leadRoute = { modelRef: model, thinking: config.thinking, maxOutputTokens };
  // 压缩角色默认关闭思考，避免推理 token 挤占摘要输出上限或引入推理发散。
  const compactRoute = { modelRef: model, thinking: "off" as const, maxOutputTokens };
  const group: ModelGroup = { lead: leadRoute, compact: compactRoute };

  let budget: BudgetPolicy | undefined;
  if (config.budget) {
    if ("ratesByModel" in config.budget) budget = config.budget;
    else {
      if (!rates) throw new Error("该模型端点没有已知费率，请使用含模型费率的 --budget JSON");
      budget = parseBudgetPolicy({
        ...config.budget,
        maxOutputTokens,
        ratesByModel: { [`${provider}:${model}`]: rates },
        rateSource: `${provider} 本地端点预设`,
        verifiedAt: new Date().toISOString().slice(0, 10),
      });
    }
  }
  return { registry, group, budget };
}

function isPlugin(value: unknown): value is Plugin {
  if (!value || typeof value !== "object") return false;
  const plugin = value as Partial<Plugin>;
  return typeof plugin.name === "string" && !!plugin.name.trim() && typeof plugin.setup === "function"
    && Array.isArray(plugin.requires)
    && plugin.requires.every((token) => token && typeof token.key === "symbol" && typeof token.name === "string");
}

export async function loadExternalPlugins(specs: readonly string[], baseDir: string, signal?: AbortSignal): Promise<Plugin[]> {
  signal?.throwIfAborted();
  const plugins: Plugin[] = [];
  for (const spec of specs) {
    const boundary = spec.lastIndexOf("#");
    const path = boundary < 0 ? spec : spec.slice(0, boundary);
    const exportName = boundary < 0 ? undefined : spec.slice(boundary + 1);
    if (![".js", ".mjs"].includes(extname(path)) || exportName === "") {
      throw new Error(`插件路径必须指向 .js 或 .mjs，可用 #导出名指定导出（${spec}）`);
    }
    let abort: ReturnType<typeof addAbortListener> | undefined;
    try {
      const pending = (async () => {
        const module: Record<string, unknown> = await import(pathToFileURL(resolve(baseDir, path)).href);
        signal?.throwIfAborted();
        let value: unknown;
        if (exportName !== undefined) value = module[exportName];
        else if (module.default !== undefined) value = module.default;
        else {
          const candidates = Object.values(module).filter((entry) => isPlugin(entry) || typeof entry === "function");
          if (candidates.length === 1) [value] = candidates;
        }
        if (typeof value !== "function") return value;
        const factory = value as (ctx?: { signal?: AbortSignal }) => Plugin | Promise<Plugin>;
        return factory({ signal });
      })();
      const plugin = signal ? await Promise.race([pending, new Promise<never>((_, reject) => {
        abort = addAbortListener(signal, () => reject(signal.reason));
      })]) : await pending;
      signal?.throwIfAborted();
      if (!isPlugin(plugin)) throw new Error("需要一个 Plugin 对象或返回 Plugin 的工厂，可用 #导出名消除歧义");
      plugins.push(plugin);
    } catch (cause) {
      signal?.throwIfAborted();
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`插件加载失败（${spec}）${message}`, { cause });
    } finally {
      abort?.[Symbol.dispose]();
    }
  }
  return plugins;
}

export const cliHelp = `用法：smelter [选项] [提示词…]

会话
  --session <路径>             独占新建指定路径的会话
  -r, --resume <路径>          续接指定 v4 会话
  -c, --continue               续接当前目录最近的 v4 会话
  --list-sessions              列出当前工作目录的会话
  --no-session                 仅在内存中保存本次会话
  --cwd <目录>                 指定工作目录

模型
  --provider <名称>            ${providers.join(" | ")}，默认 openai-compat
  --base-url <URL>              覆盖模型端点
  -m, --model <名称>           指定模型，支持 预设名称/模型名称
  --api-key-env <环境变量名>    从指定环境变量读取 API Key
  --thinking <等级>            off | minimal | low | medium | high | xhigh
  --max-context-tokens <N>     上下文窗口
  --max-output-tokens <N>      单次最大输出 token 数

运行
  --plain                      使用纯文本前端
  -p, --print                  执行一条提示词后退出，省略提示词时读取管道输入
  --prompt <文本|->            提交一条提示词，使用 - 读取标准输入
  --max-requests <N>           单次运行最多请求模型的次数，含压缩
  --budget <配置>              maxUsd=0.5,maxRequests=20 或完整预算 JSON
  --approval <deny|checkpoint> 工具审批，默认不启用
                               deny 仅允许只读工具，checkpoint 对其他工具调用挂起待批
  --preset <coding|review>     启用内置任务工作流提示预设
  --verify-cmd <命令>          装配最终版本自动验收命令（基于 Git 输入指纹）
  --verify-inputs <路径,...>   验收指纹跟踪的相对 Git 路径，默认 "."，可重复
  -e, --extension <路径[#导出名]>  加载插件，可重复，兼容 --plugin
  --replace <内置插件名=路径[#导出名]>  替换内置插件，可重复
                               例如 model-registry=./model.mjs#factory
  --system-prompt <文本>       指定静态系统提示词，等同于 --system
  --append-system-prompt <文本>  追加静态系统提示词，可重复
  -t, --tools <名称,名称>      仅启用指定工具
  --no-tools                   禁用所有工具
  --memory <模式>              off | read | project
  --skill <路径>               加载 Skill，可重复
  --load-identity              加载用户身份文件
  -h, --help                   显示帮助
  -v, --version                显示版本
`;
