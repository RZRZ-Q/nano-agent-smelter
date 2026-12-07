import type { ModelLimits, ThinkingLevel } from "@smelter/core";

export interface ModelLimitPreset {
  contextWindow: number;
  defaultOutputTokens: number;
  thinkingOutputTokens?: Partial<Record<ThinkingLevel, number>>;
}

export type ModelCatalog = Record<string, ModelLimitPreset>;

export const DEFAULT_MODEL_LIMITS: ModelLimits = {
  contextWindow: 32_768,
  maxOutputTokens: 4_096,
};

const thinkingKeys = new Set<ThinkingLevel>(["off", "low", "medium", "high", "max"]);

const openrouterVendorMap: Record<string, string> = {
  anthropic: "anthropic-compat",
  openai: "openai-compat",
  deepseek: "deepseek",
  qwen: "qwen",
  google: "google",
  bytedance: "volcengine",
  volcengine: "volcengine",
};

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validatePreset(key: string, value: unknown): ModelLimitPreset {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`模型目录项 ${key} 必须为对象`);
  }
  const entry = value as Record<string, unknown>;
  if (!isPositiveInt(entry.contextWindow) || !isPositiveInt(entry.defaultOutputTokens)
    || entry.defaultOutputTokens >= entry.contextWindow) {
    throw new Error(`模型目录项 ${key} 需要有效的 contextWindow 与小于窗口的 defaultOutputTokens`);
  }
  let thinkingOutputTokens: Partial<Record<ThinkingLevel, number>> | undefined;
  if (entry.thinkingOutputTokens !== undefined) {
    if (!entry.thinkingOutputTokens || typeof entry.thinkingOutputTokens !== "object" || Array.isArray(entry.thinkingOutputTokens)) {
      throw new Error(`模型目录项 ${key}.thinkingOutputTokens 必须为对象`);
    }
    thinkingOutputTokens = {};
    for (const [level, tokens] of Object.entries(entry.thinkingOutputTokens as Record<string, unknown>)) {
      if (!thinkingKeys.has(level as ThinkingLevel) || !isPositiveInt(tokens) || tokens >= entry.contextWindow) {
        throw new Error(`模型目录项 ${key}.thinkingOutputTokens.${level} 无效`);
      }
      thinkingOutputTokens[level as ThinkingLevel] = tokens;
    }
  }
  return {
    contextWindow: entry.contextWindow,
    defaultOutputTokens: entry.defaultOutputTokens,
    ...(thinkingOutputTokens ? { thinkingOutputTokens } : {}),
  };
}

export function parseModelCatalog(raw: string): ModelCatalog {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("SMELTER_MODEL_CATALOG 必须是合法的 JSON 对象");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("SMELTER_MODEL_CATALOG 必须是 JSON 对象");
  }
  const catalog: ModelCatalog = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!key.trim()) throw new Error("模型目录键名不能为空");
    catalog[key.trim().toLowerCase()] = validatePreset(key, value);
  }
  return catalog;
}

function matchBuiltInPreset(provider: string, model: string): ModelLimitPreset | undefined {
  if (provider === "openrouter") {
    const slash = model.indexOf("/");
    if (slash > 0 && slash < model.length - 1) {
      const mapped = openrouterVendorMap[model.slice(0, slash)];
      if (mapped) return matchBuiltInPreset(mapped, model.slice(slash + 1));
    }
    return undefined;
  }
  switch (provider) {
    case "deepseek":
      if (model === "deepseek-flash" || model === "deepseek-v4-pro") {
        // 官方 Chat Completions 缺省开启 high 思考；max(xhigh) 为 131,072，关闭思考为 8,192。
        return {
          contextWindow: 1_000_000,
          defaultOutputTokens: 65_536,
          thinkingOutputTokens: { off: 8_192, max: 131_072 },
        };
      }
      if (model === "deepseek-reasoner") {
        return { contextWindow: 128_000, defaultOutputTokens: 65_536, thinkingOutputTokens: { off: 8_192 } };
      }
      if (model === "deepseek-chat") {
        return { contextWindow: 128_000, defaultOutputTokens: 8_192 };
      }
      return undefined;
    case "anthropic-compat":
      if (/^claude-opus-4(?:$|[.-])/.test(model)) {
        return {
          contextWindow: 200_000,
          defaultOutputTokens: 16_384,
          thinkingOutputTokens: { off: 8_192, low: 32_000, medium: 32_000, high: 32_000, max: 32_000 },
        };
      }
      if (/^claude-(?:sonnet-4|haiku-4|3-7-sonnet)(?:$|[.-])/.test(model)) {
        return {
          contextWindow: 200_000,
          defaultOutputTokens: 16_384,
          thinkingOutputTokens: { off: 8_192, low: 32_768, medium: 32_768, high: 32_768, max: 32_768 },
        };
      }
      if (/^claude-3-5-/.test(model)) {
        return { contextWindow: 200_000, defaultOutputTokens: 8_192 };
      }
      return undefined;
    case "openai-compat":
      if (/^gpt-[56](?:$|[.-])/.test(model)) {
        return {
          contextWindow: 256_000,
          defaultOutputTokens: 32_768,
          thinkingOutputTokens: { off: 16_384, max: 65_536 },
        };
      }
      if (/^o[134](?:$|[.-])/.test(model)) {
        return {
          contextWindow: 200_000,
          defaultOutputTokens: 32_768,
          thinkingOutputTokens: { off: 16_384, max: 65_536 },
        };
      }
      if (/^gpt-4\.1(?:$|[.-])/.test(model)) {
        return { contextWindow: 1_000_000, defaultOutputTokens: 16_384 };
      }
      if (/^gpt-4o(?:$|[.-])/.test(model)) {
        return { contextWindow: 128_000, defaultOutputTokens: 16_384 };
      }
      return undefined;
    case "qwen":
      if (/^(?:qwen3|qwq)(?:$|[.-])/.test(model)) {
        return {
          contextWindow: 131_072,
          defaultOutputTokens: 16_384,
          thinkingOutputTokens: { off: 8_192, low: 32_768, medium: 32_768, high: 32_768, max: 32_768 },
        };
      }
      if (/^(?:qwen-(?:max|plus|turbo)|qwen2\.5)(?:$|[.-])/.test(model)) {
        return { contextWindow: 131_072, defaultOutputTokens: 8_192 };
      }
      return undefined;
    case "volcengine":
      if (/^(?:doubao-seed|doubao-1-5-thinking)(?:$|[.-])/.test(model)) {
        return { contextWindow: 128_000, defaultOutputTokens: 16_384, thinkingOutputTokens: { off: 8_192 } };
      }
      return undefined;
    case "google":
      if (/^gemini-(?:2\.5|3)(?:$|[.-])/.test(model)) {
        return {
          contextWindow: 1_000_000,
          defaultOutputTokens: 32_768,
          thinkingOutputTokens: { off: 8_192, max: 65_536 },
        };
      }
      return undefined;
    default:
      return undefined;
  }
}

export function resolveModelDefaults(
  provider: string,
  model: string,
  thinking?: ThinkingLevel,
  overrides?: ModelCatalog,
): ModelLimits {
  const normalizedProvider = provider.trim().toLowerCase();
  const normalizedModel = model.trim().toLowerCase();
  const lookup = (table?: ModelCatalog) => {
    if (!table) return undefined;
    return table[`${normalizedProvider}:${normalizedModel}`]
      ?? table[`${normalizedProvider}/${normalizedModel}`]
      ?? table[normalizedModel];
  };
  const preset = lookup(overrides) ?? matchBuiltInPreset(normalizedProvider, normalizedModel);
  if (!preset) return { ...DEFAULT_MODEL_LIMITS };
  const maxOutputTokens = (thinking !== undefined ? preset.thinkingOutputTokens?.[thinking] : undefined)
    ?? preset.defaultOutputTokens;
  return { contextWindow: preset.contextWindow, maxOutputTokens };
}
