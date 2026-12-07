import type { ContentBlock, Message, ToolSchema } from "@smelter/core";
import { createCompatModel, parseJsonObject, type CompatModelOptions } from "./compat.js";
import { createUsageCollector, isTokenCount } from "./metering.js";

const ephemeral = { type: "ephemeral" };
const thinkingBudgets = { low: 1024, medium: 4096, high: 8192, max: 16384 };

function inputBlocks(content: ContentBlock[]): Record<string, unknown>[] {
  return content.flatMap((block): Record<string, unknown>[] => {
    if (block.type === "text") return [{ type: "text", text: block.text }];
    if (block.type === "image") return [{
      type: "image",
      source: { type: "base64", media_type: block.mimeType, data: block.data },
    }];
    return [];
  });
}

function wireMessages(messages: Message[]) {
  const system: string[] = [];
  const tools = new Map<string, ToolSchema>();
  const formatted: { role: "user" | "assistant"; content: Record<string, unknown>[] }[] = [];
  const lastCommitted = messages.findLastIndex(message => message.role !== "system" &&
    !(message.role === "user" && typeof message.content === "string" && message.content.startsWith("[尾部观察]\n")));
  for (const [index, message] of messages.entries()) {
    if (message.role === "system") {
      system.push(message.content);
      for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
      continue;
    }
    const role = message.role === "assistant" ? "assistant" : "user";
    let content: Record<string, unknown>[];
    switch (message.role) {
      case "user":
        content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : inputBlocks(message.content);
        break;
      case "assistant":
        content = message.content.flatMap((block): Record<string, unknown>[] => {
          if (block.type === "text") return [{ type: "text", text: block.text }];
          if (block.type === "toolCall") return [{ type: "tool_use", id: block.id, name: block.name, input: block.arguments }];
          if (block.type === "thinking") {
            if (block.redactedData !== undefined) return [{ type: "redacted_thinking", data: block.redactedData }];
            if (block.signature) return [{ type: "thinking", thinking: block.thinking, signature: block.signature }];
          }
          return [];
        });
        break;
      case "toolResult":
        content = [{
          type: "tool_result", tool_use_id: message.toolCallId, content: inputBlocks(message.content), is_error: message.isError,
        }];
        break;
    }
    if (index === lastCommitted) {
      // Anthropic 只允许在非 thinking 块上标记缓存断点。
      const end = content.findLastIndex(block => block.type !== "thinking" && block.type !== "redacted_thinking");
      if (end >= 0) content[end] = { ...content[end], cache_control: ephemeral };
    }
    const last = formatted.at(-1);
    if (last?.role === role) last.content.push(...content);
    else formatted.push({ role, content });
  }
  const systemText = system.join("\n\n");
  return {
    messages: formatted,
    ...(systemText ? { system: [{ type: "text", text: systemText, cache_control: ephemeral }] } : {}),
    ...(tools.size ? {
      tools: [...tools.values()].map(({ name, description, parameters }, index) => ({
        name, description, input_schema: parameters, ...(index === tools.size - 1 ? { cache_control: ephemeral } : {}),
      })),
    } : {}),
  };
}

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface AnthropicEvent {
  type?: string;
  index?: number;
  message?: { model?: string; usage?: AnthropicUsage };
  content_block?: {
    type: string; text?: string; input?: Record<string, unknown>; id?: string; name?: string;
    thinking?: string; signature?: string; data?: string;
  };
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string; thinking?: string; signature?: string };
  usage?: AnthropicUsage;
  error?: { message?: string };
}

export function createAnthropicCompatModel(config: CompatModelOptions) {
  const adaptiveThinking = /^claude-(?:opus|sonnet)-(?:4-[6-9]|[5-9])/i.test(config.apiModel);
  return createCompatModel(config, {
    adapter: "anthropic-compat",
    path: "/messages",
    rootPrefix: "/v1",
    headers: { "anthropic-version": "2023-06-01" },
    payload(messages, outputTokens) {
      const { thinking } = config;
      const payload = { ...wireMessages(messages), model: config.apiModel, max_tokens: outputTokens, stream: true };
      if (!thinking || thinking === "off") return payload;
      if (adaptiveThinking) return { ...payload, thinking: { type: "adaptive" }, output_config: { effort: thinking } };
      if (outputTokens < 2048) return payload;
      return { ...payload, thinking: { type: "enabled", budget_tokens: Math.min(thinkingBudgets[thinking], outputTokens - 1024) } };
    },
    async consume(read, onText) {
      const blocks = new Map<number, ContentBlock>();
      const args = new Map<number, { json: string; complete: boolean }>();
      const collector = createUsageCollector();
      let responseModel: string | undefined;
      let stopped = false;
      let stopReason: "stop" | "length" | "toolUse" | undefined;
      await read(async data => {
        const event: AnthropicEvent = parseJsonObject(data, "Messages SSE 事件");
        const { type, index, content_block: block, delta } = event;
        const usage = type === "message_start" ? event.message?.usage : type === "message_delta" ? event.usage : undefined;
        if (usage) {
          collector.add({
            input: usage.input_tokens,
            // 初始输出计数是占位值，只有 message_delta 提供累计输出用量。
            output: type === "message_delta" ? usage.output_tokens : undefined,
            cacheRead: usage.cache_read_input_tokens,
            cacheWrite: usage.cache_creation_input_tokens,
          });
        }
        switch (type) {
          case "error":
            throw new Error(`Messages 流返回错误：${event.error?.message ?? "未知错误"}`);
          case "message_start":
            if (typeof event.message?.model === "string" && event.message.model) responseModel = event.message.model;
            break;
          case "content_block_start":
            if (!isTokenCount(index)) throw new Error("Messages 内容块缺少有效索引");
            if (block?.type === "text") {
              const text = typeof block.text === "string" ? block.text : "";
              blocks.set(index, { type: "text", text });
              if (text) await onText(text);
            } else if (block?.type === "thinking") {
              blocks.set(index, {
                type: "thinking", thinking: typeof block.thinking === "string" ? block.thinking : "",
                ...(typeof block.signature === "string" ? { signature: block.signature } : {}),
              });
            } else if (block?.type === "redacted_thinking" && typeof block.data === "string") {
              blocks.set(index, { type: "thinking", thinking: "", redactedData: block.data });
            } else if (block?.type === "tool_use") {
              if (!block.id || !block.name) throw new Error("Messages 工具调用缺少 ID 或名称");
              blocks.set(index, { type: "toolCall", id: block.id, name: block.name, arguments: block.input ?? {} });
              args.set(index, { json: "", complete: false });
            }
            break;
          case "content_block_delta": {
            if (!isTokenCount(index)) throw new Error("Messages 内容增量缺少有效索引");
            const previous = blocks.get(index);
            if (previous?.type === "text" && delta?.type === "text_delta" && typeof delta.text === "string" && delta.text) {
              previous.text += delta.text;
              await onText(delta.text);
            } else if (previous?.type === "thinking" && delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
              previous.thinking += delta.thinking;
            } else if (previous?.type === "thinking" && delta?.type === "signature_delta" && typeof delta.signature === "string") {
              previous.signature = (previous.signature ?? "") + delta.signature;
            } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
              const tool = args.get(index);
              if (tool && !tool.complete) tool.json += delta.partial_json;
            }
            break;
          }
          case "content_block_stop": {
            if (!isTokenCount(index)) throw new Error("Messages 内容结束事件缺少有效索引");
            const tool = args.get(index);
            if (tool) tool.complete = true;
            break;
          }
          case "message_delta": {
            const finishReason = delta?.stop_reason;
            switch (finishReason) {
              case "tool_use": stopReason = "toolUse"; break;
              case "max_tokens":
              case "model_context_window_exceeded": stopReason = "length"; break;
              case "end_turn":
              case "stop_sequence":
              case "refusal":
              case null:
              case undefined: break;
              default: throw new Error(`Messages 异常结束：${finishReason}`);
            }
            break;
          }
          case "message_stop":
            stopped = true;
            return true;
        }
      });
      if (!stopped) throw new Error("Messages SSE 流缺少 message_stop");
      const content = [...blocks].sort(([left], [right]) => left - right).flatMap<ContentBlock>(([index, block]) => {
        if (block.type !== "toolCall") return [block];
        if (stopReason === "length") return [];
        const tool = args.get(index);
        if (!tool?.complete) throw new Error("Messages SSE 流包含未完成的工具调用");
        if (tool.json) block.arguments = parseJsonObject(tool.json, "工具参数");
        return [block];
      });
      const evidence = collector.snapshot();
      const { input, output, cacheRead = 0, cacheWrite = 0 } = evidence;
      const usage = input !== undefined && output !== undefined ? {
        input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite,
      } : undefined;
      // Messages 的 input_tokens 不含缓存写入，计算分母也需要写入计数。
      return { content, stopReason: stopReason ?? "stop", responseModel, usage,
        cacheReported: evidence.cacheRead !== undefined && evidence.cacheWrite !== undefined };
    },
  });
}
