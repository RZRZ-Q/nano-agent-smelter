import type { ContentBlock, Message, StopReason, ToolSchema } from "@smelter/core";
import { createCompatModel, parseJsonObject, type CompatModelOptions } from "./compat.js";
import { createUsageCollector, isTokenCount } from "./metering.js";

const zeroRates = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, explicitZero: true } as const;

export const OPENAI_COMPAT_PRESETS = {
  deepseek: { adapter: "openai-compat", provider: "deepseek", baseUrl: "https://api.deepseek.com", authMode: "bearer", apiKeyEnv: "DEEPSEEK_API_KEY" },
  qwen: { adapter: "openai-compat", provider: "qwen", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", authMode: "bearer", apiKeyEnv: "DASHSCOPE_API_KEY" },
  volcengine: { adapter: "openai-compat", provider: "volcengine", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", authMode: "bearer", apiKeyEnv: "ARK_API_KEY" },
  openrouter: { adapter: "openai-compat", provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1", authMode: "bearer", apiKeyEnv: "OPENROUTER_API_KEY" },
  vllm: { adapter: "openai-compat", provider: "vllm", baseUrl: "http://127.0.0.1:8000/v1", authMode: "none", rates: zeroRates },
  llamacpp: { adapter: "openai-compat", provider: "llamacpp", baseUrl: "http://127.0.0.1:9931/v1", authMode: "none", rates: zeroRates },
  mlx: { adapter: "openai-compat", provider: "mlx", baseUrl: "http://127.0.0.1:8080/v1", authMode: "none", rates: zeroRates },
} as const satisfies Record<string, Partial<CompatModelOptions> & { adapter: "openai-compat" }>;

interface ToolDelta {
  index: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  cost?: number;
}

interface OpenAIChunk {
  model?: string;
  provider?: string;
  error?: { message?: string };
  usage?: OpenAIUsage;
  choices?: {
    index?: number;
    finish_reason?: string;
    usage?: OpenAIUsage;
    delta?: {
      content?: string;
      reasoning_content?: string;
      thinking?: string;
      reasoning?: string;
      tool_calls?: ToolDelta[];
    };
  }[];
}

function isTailObservationMessage(message: Message): boolean {
  return message.role === "user" && typeof message.content === "string" && message.content.startsWith("[尾部观察]\n");
}

function wireMessages(messages: Message[], provider?: string) {
  const tools = new Map<string, ToolSchema>();
  let lastRealUserIndex = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "user" && !isTailObservationMessage(messages[i])) lastRealUserIndex = i;
  }
  const formatted = messages.map((message, index) => {
    switch (message.role) {
      case "system":
        for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
        return { role: "system", content: message.content };
      case "user":
        return {
          role: "user",
          content: typeof message.content === "string" ? message.content : message.content.flatMap((block): Record<string, unknown>[] => {
            if (block.type === "text") return [{ type: "text", text: block.text }];
            if (block.type === "image") return [{ type: "image_url", image_url: { url: `data:${block.mimeType};base64,${block.data}` } }];
            return [];
          }),
        };
      case "assistant": {
        const text = message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("");
        const thinking = message.content.flatMap(block => block.type === "thinking" ? [block.thinking] : []).join("");
        const calls = message.content.flatMap(block => block.type === "toolCall" ? [{
          id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.arguments) },
        }] : []);
        const includeReasoning = calls.length > 0 && provider === "deepseek" && Boolean(thinking) && index > lastRealUserIndex;
        return {
          role: "assistant",
          content: text || (calls.length ? null : ""),
          ...(calls.length ? { tool_calls: calls } : {}),
          ...(includeReasoning ? { reasoning_content: thinking } : {}),
        };
      }
      case "toolResult":
        if (message.content.some(block => block.type === "image")) throw new Error("Chat Completions 工具结果仅支持文本");
        return {
          role: "tool",
          tool_call_id: message.toolCallId,
          content: message.content.flatMap(block => block.type === "text" ? [block.text] : []).join(""),
        };
    }
  });
  return {
    messages: formatted,
    ...(tools.size ? { tools: [...tools.values()].map(tool => ({ type: "function", function: tool })) } : {}),
  };
}

function thinkingOptions({ provider = "openai-compat", thinking }: CompatModelOptions, reasoningModel: boolean): object {
  if (thinking === undefined) return {};
  const enabled = thinking !== "off";
  switch (provider) {
    case "openai-compat":
      if (!enabled || !reasoningModel) return {};
      return { reasoning_effort: thinking === "max" ? "high" : thinking };
    case "deepseek":
      return { reasoning_effort: enabled ? thinking : "none" };
    case "qwen":
      return { enable_thinking: enabled };
    case "volcengine":
      return { thinking: { type: enabled ? "enabled" : "disabled" } };
    case "openrouter":
      return { reasoning: enabled ? { effort: thinking === "max" ? "xhigh" : thinking } : { enabled: false } };
    default:
      return {};
  }
}

export function createOpenAICompatModel(config: CompatModelOptions) {
  const reasoningModel = /^(?:o[134]|gpt-5|gpt-6)(?:$|[-_.])/i.test(config.apiModel);
  const officialHost = new URL(config.baseUrl).hostname === "api.openai.com";
  const useCompletionTokens = /^(?:o[134]|gpt-5)(?:$|[-_.])/i.test(config.apiModel) ||
    (officialHost && (/^(?:o[134]|gpt-5)/i.test(config.apiModel) ||
      ((config.provider ?? "openai-compat") === "openai-compat" && config.thinking !== undefined)));
  return createCompatModel(config, {
    adapter: "openai-compat",
    path: "/chat/completions",
    payload(messages, outputTokens) {
      return {
        ...wireMessages(messages, config.provider),
        ...thinkingOptions(config, reasoningModel),
        model: config.apiModel,
        [useCompletionTokens ? "max_completion_tokens" : "max_tokens"]: outputTokens,
        stream: true,
        stream_options: { include_usage: true },
      };
    },
    async consume(read, onText) {
      const content: ContentBlock[] = [];
      const calls = new Map<number, { id: string; name: string; args: string }>();
      const collector = createUsageCollector();
      let responseModel: string | undefined;
      let stopReason: Extract<StopReason, "stop" | "length" | "toolUse"> | undefined;
      let done = false;
      await read(async data => {
        if (data.trim() === "[DONE]") {
          done = true;
          return true;
        }
        const chunk: OpenAIChunk = parseJsonObject(data, "Chat Completions SSE 事件");
        if (chunk.error) throw new Error(`Chat Completions 流返回错误：${chunk.error.message ?? "未知错误"}`);
        if (typeof chunk.model === "string" && chunk.model) responseModel = chunk.model;
        const choice = chunk.choices?.find(choice => choice.index === 0 || choice.index === undefined);
        collector.add({ upstream: chunk.provider });
        for (const usage of [chunk.usage, choice?.usage]) {
          if (!usage) continue;
          const cached = usage.prompt_tokens_details?.cached_tokens;
          collector.add({
            input: usage.prompt_tokens,
            output: usage.completion_tokens,
            cacheRead: isTokenCount(cached) ? cached : usage.prompt_cache_hit_tokens,
            cacheWrite: usage.prompt_tokens_details?.cache_write_tokens,
            totalTokens: usage.total_tokens,
            apiUsd: usage.cost,
          });
        }
        const delta = choice?.delta;
        const thinking = delta?.reasoning_content || delta?.thinking || delta?.reasoning;
        if (typeof thinking === "string" && thinking) {
          const last = content.at(-1);
          if (last?.type === "thinking") last.thinking += thinking;
          else content.push({ type: "thinking", thinking });
        }
        const text = delta?.content;
        if (typeof text === "string" && text) {
          const last = content.at(-1);
          if (last?.type === "text") last.text += text;
          else content.push({ type: "text", text });
          await onText(text);
        }
        for (const tool of delta?.tool_calls ?? []) {
          if (!isTokenCount(tool.index)) throw new Error("Chat Completions 工具调用缺少有效索引");
          const call = calls.get(tool.index) ?? { id: "", name: "", args: "" };
          if (typeof tool.id === "string") call.id += tool.id;
          if (typeof tool.function?.name === "string") call.name += tool.function.name;
          if (typeof tool.function?.arguments === "string") call.args += tool.function.arguments;
          calls.set(tool.index, call);
        }
        const finishReason = choice?.finish_reason;
        switch (finishReason) {
          case "stop": stopReason = "stop"; break;
          case "length": stopReason = "length"; break;
          case "tool_calls": stopReason = "toolUse"; break;
          case null:
          case undefined: break;
          default: throw new Error(`Chat Completions 异常结束：${finishReason}`);
        }
      });
      if (!done && !stopReason) throw new Error("Chat Completions SSE 流缺少结束标记");
      if (stopReason !== "length") {
        for (const [, call] of [...calls].sort(([left], [right]) => left - right)) {
          if (!call.id || !call.name) throw new Error("Chat Completions 工具调用缺少 ID 或名称");
          content.push({
            type: "toolCall",
            id: call.id,
            name: call.name,
            arguments: parseJsonObject(call.args || "{}", "工具参数"),
          });
        }
      }
      const evidence = collector.snapshot();
      const { input, output, cacheRead = 0, cacheWrite = 0, totalTokens, apiUsd, upstream } = evidence;
      const usage = input !== undefined && output !== undefined && cacheRead + cacheWrite <= input ? {
        input: input - cacheRead - cacheWrite, output, cacheRead, cacheWrite, totalTokens: totalTokens ?? input + output,
      } : undefined;
      return { content, stopReason: stopReason ?? (calls.size ? "toolUse" : "stop"), responseModel, usage,
        cacheReported: evidence.cacheRead !== undefined, apiUsd, upstream };
    },
  });
}
