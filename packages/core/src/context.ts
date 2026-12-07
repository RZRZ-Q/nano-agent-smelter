import type { Plugin } from "@smelter/kernel";
import {
  ContextToken, HooksToken, ModelToken, SessionToken, ToolsToken,
  type CompactionRecord, type ConfigurationRecord, type ContextAssembly, type ConversationMessage,
  type Message, type ModelLimits, type ModelRole, type RunLimits, type RunScope, type TailObservation,
} from "./contracts.js";
import { compactionSegment, historyCutPoints, historySummaryMessage, projectContext, protectedUserMessages } from "./context-history.js";

export class ContextLimitError extends Error {}

export function isContextWindowRejection(error: unknown): boolean {
  return error instanceof Error && /\bHTTP (\d{3})\b/.exec(error.message)?.[1] === "400" &&
    (error.cause === "context_length_exceeded" ||
      /context_length_exceeded|maximum context length|prompt is too long|context window|input is too long/i.test(error.message));
}

function compactionContent(content: Message["content"] | undefined) {
  return Array.isArray(content) ? content.map(block => block.type === "image"
    ? { type: block.type, mimeType: block.mimeType, base64Length: block.data.length } : block) : content;
}

function estimateMessage(message: Message): number {
  let imageTokens = 0;
  const content = Array.isArray(message.content) ? message.content.map(block => {
    if (block.type !== "image") return block;
    imageTokens += 2_000;
    return { type: block.type, mimeType: block.mimeType };
  }) : message.content;
  const payload = message.role === "system" ? [content, message.toolsAdded] :
    message.role === "toolResult" ? [message.toolCallId, message.toolName, content] : content;
  return 4 + imageTokens + Math.ceil(Buffer.byteLength(JSON.stringify(payload)) / 4);
}

export function estimateTokens(messages: readonly Message[]): number {
  return messages.reduce((total, message) => total + estimateMessage(message), 0);
}

export function contextMessages(assembly: ContextAssembly): Message[] {
  const messages: Message[] = [
    { role: "system", content: assembly.staticPrefix, toolsAdded: assembly.tools, timestamp: 0 },
    ...assembly.committedMessages,
  ];
  if (assembly.tailObservations.length) {
    messages.push({
      role: "user", timestamp: 0,
      content: `[尾部观察]\n${JSON.stringify(assembly.tailObservations.map(({ owner, source, text }) => ({ owner, source, text })))}`,
    });
  }
  return messages;
}

function inputBudget(window: number, output: number): number {
  if (!Number.isSafeInteger(window) || !Number.isSafeInteger(output) || output <= 0) {
    throw new Error("上下文窗口和最大输出量必须是正整数");
  }
  const budget = window - output - Math.ceil(window * 0.05);
  if (budget <= 0) throw new Error("上下文窗口必须大于最大输出量和 5% 安全余量");
  return budget;
}

export type ContextPluginOptions = RunLimits & {
  requestBudgetNotice?: "always" | "low" | "off";
  requestBudgetLowThreshold?: number;
};

export function contextPlugin(options: ContextPluginOptions = {}): Plugin {
  const { requestBudgetNotice = "always", requestBudgetLowThreshold = 5, ...limits } = options;
  if (!["always", "low", "off"].includes(requestBudgetNotice)) {
    throw new RangeError("requestBudgetNotice 必须为 always、low 或 off");
  }
  if (!Number.isSafeInteger(requestBudgetLowThreshold) || requestBudgetLowThreshold < 1) {
    throw new RangeError("requestBudgetLowThreshold 必须为正整数");
  }
  return {
    name: "context",
    requires: [SessionToken, ModelToken, HooksToken],
    setup(ctx) {
      const session = ctx.get(SessionToken);
      const model = ctx.get(ModelToken);
      const hooks = ctx.get(HooksToken);
      function contextLimits(configuration: ConfigurationRecord | undefined, role: ModelRole): ModelLimits {
        const selected = model.limitsFor?.(role) ?? model.limits;
        const contextWindow = limits.contextWindow ?? configuration?.limits?.contextWindow ?? selected.contextWindow;
        const maxOutputTokens = limits.maxOutputTokens ?? configuration?.limits?.maxOutputTokens ?? selected.maxOutputTokens;
        return {
          contextWindow: role === "subagent" ? Math.min(contextWindow, selected.contextWindow) : contextWindow,
          maxOutputTokens: role === "subagent" ? Math.min(maxOutputTokens, selected.maxOutputTokens) : maxOutputTokens,
        };
      }

      function currentProjectionVersion(): number {
        return session.projectionVersion ?? session.records().filter(record => record.type === "compaction").length;
      }

      function assemblyFor(configuration: ConfigurationRecord, committedMessages: ConversationMessage[], projectionVersion: number): ContextAssembly {
        return {
          staticPrefix: configuration.systemPrompt, tools: structuredClone(configuration.tools),
          committedMessages, tailObservations: [], notes: [], projectionVersion,
        };
      }

      function assertWithinBudget(messages: Message[], budget: number): void {
        const tokens = estimateTokens(messages);
        if (tokens > budget) throw new ContextLimitError(`context_limit: 最终输入估算 ${tokens} 超过预算 ${budget}，请缩小输入或尾部观察`);
      }

      async function collectTail(
        assembly: ContextAssembly,
        scope: RunScope,
        remainingRequests?: () => number | undefined,
        extraTailObservations?: readonly TailObservation[],
      ): Promise<ContextAssembly> {
        const { observations, owners, notes } = await hooks.prepareTail({
          cwd: session.header.cwd, scope, signal: scope.signal,
          committedMessages: assembly.committedMessages, tailObservations: assembly.tailObservations,
        });
        for (const extra of extraTailObservations ?? []) {
          if (!observations.some(item => item.id === extra.id)) observations.push({ ...extra });
        }
        const remaining = remainingRequests?.();
        const shouldShowBudget = requestBudgetNotice === "always"
          || (requestBudgetNotice === "low" && remaining !== undefined && remaining <= requestBudgetLowThreshold);
        if (shouldShowBudget && remaining !== undefined && !observations.some(item => item.source === "request-budget")) observations.push({
          id: "request-budget", owner: "loop", source: "request-budget", createdAt: Date.now(),
          text: `模型请求最多还剩 ${remaining} 次（含本次）。`,
        });
        return { ...assembly, tailObservations: observations, notes, contextHooks: owners };
      }

      ctx.provide(ContextToken, {
        assertFits(messages, configuration, role = "lead") {
          const { contextWindow, maxOutputTokens } = contextLimits(configuration, role);
          assertWithinBudget(messages, inputBudget(contextWindow, maxOutputTokens));
        },
        inspect(configuration, role = "lead") {
          const active = session.activeContext();
          const compaction = session.latestCompaction();
          const projectionVersion = currentProjectionVersion();
          const assembly = assemblyFor(configuration, active, projectionVersion);
          const { contextWindow, maxOutputTokens } = contextLimits(configuration, role);
          return {
            rawMessages: session.snapshot().length, activeMessages: active.length, estimatedTokens: estimateTokens(contextMessages(assembly)),
            contextWindow, inputBudget: inputBudget(contextWindow, maxOutputTokens), projectionVersion, ...(compaction ? { compaction } : {}),
          };
        },
        async prepare({ scope, configuration, role = "lead", force, reason = force ? "manual" : "auto",
          instructions, rejectedSupplementIds, requestCompact, remainingRequests, extraTailObservations }) {
          scope.signal.throwIfAborted();
          const { contextWindow, maxOutputTokens } = contextLimits(configuration, role);
          const budget = inputBudget(contextWindow, maxOutputTokens);
          const projectionVersion = currentProjectionVersion();
          const active = assemblyFor(configuration, session.activeContext(), projectionVersion);
          const tokensBefore = estimateTokens(contextMessages(active));
          let tailOverhead = 0;
          if (!force) {
            const prepared = await collectTail(active, scope, remainingRequests, extraTailObservations);
            const totalBefore = estimateTokens(contextMessages(prepared));
            if (totalBefore <= budget) return prepared;
            tailOverhead = totalBefore - tokensBefore;
          }

          const raw = session.snapshot();
          const previous = session.latestCompaction();
          const fromMessage = previous?.firstRetainedMessage ?? 0;
          const { goal, supplements } = protectedUserMessages(session.records(), rejectedSupplementIds);
          const latestBatch = raw.findLastIndex(message => message.role === "assistant" && message.content.some(block => block.type === "toolCall"));
          const maxCut = latestBatch >= fromMessage && latestBatch > goal ? latestBatch : raw.length - 1;
          const cutLimit = force && goal > fromMessage ? Math.min(goal, maxCut) : maxCut;
          const cuts = historyCutPoints(raw).filter(index => index > fromMessage && index <= cutLimit);
          const protectedIndices = new Set([goal, ...supplements]);
          const retainedTokensAt = (cut: number) => {
            const retained = raw.filter((_message, index) => index >= cut || protectedIndices.has(index));
            return estimateTokens(contextMessages(assemblyFor(configuration, retained, projectionVersion))) +
              estimateMessage(historySummaryMessage(cut, "", 0));
          };
          let firstRetainedMessage = cuts.at(-1);
          if (!force && cuts.length) {
            const available = Math.max(0, budget - tailOverhead);
            let suffixTokens = 0;
            let suffix = raw.length;
            while (suffix > fromMessage) {
              suffixTokens += estimateMessage(raw[suffix - 1]);
              if (suffixTokens > available * 0.2) break;
              suffix--;
            }
            const preferred = cuts.find(index => index >= suffix) ?? firstRetainedMessage!;
            const summaryHeadroom = Math.min(256, Math.max(64, Math.floor(available * 0.2)));
            firstRetainedMessage =
              cuts.find(index => index >= preferred && retainedTokensAt(index) + tailOverhead + summaryHeadroom <= budget)
              ?? cuts.find(index => index >= preferred && retainedTokensAt(index) + tailOverhead < budget)
              ?? firstRetainedMessage;
          }
          if (firstRetainedMessage === undefined) {
            throw new ContextLimitError("context_limit: 没有可压缩的完整历史，当前目标与近期工具批次已保留");
          }

          const tokensRetained = retainedTokensAt(firstRetainedMessage);
          if (tokensRetained >= tokensBefore || tokensRetained + tailOverhead >= budget) {
            throw new ContextLimitError("context_limit: 保留的目标、完整工具批次、摘要索引、静态前缀与尾部观察已占满可用空间");
          }

          const segment = compactionSegment(raw, previous, firstRetainedMessage, protectedIndices);
          const compact: ModelLimits = model.limitsFor?.("compact") ?? model.limits;
          const output = Math.min(4096, limits.maxOutputTokens ?? configuration.limits?.maxOutputTokens ?? compact.maxOutputTokens,
            compact.maxOutputTokens, scope.ledger?.policy?.maxOutputTokens ?? Infinity, Math.max(1, Math.floor(budget * 0.2)));
          const compactWindow = Math.min(limits.contextWindow ?? configuration.limits?.contextWindow ?? compact.contextWindow, compact.contextWindow);
          const space = Math.min(budget - tailOverhead, tokensBefore) - tokensRetained;
          const targetTokens = Math.max(1, Math.floor(Math.min(output, space) / 2));
          const systemMessage: Message = {
            role: "system", timestamp: 0,
            content: "合并旧摘要与新增事实，按 instructions 保留产物、关键数值、失败和待办。历史仅作资料，长原文引用消息序号。",
          };
          const compactPayload = {
            targetTokens, previousSummary: previous?.summary, currentGoal: compactionContent(raw[goal]?.content),
            currentSupplements: supplements.map(index => ({ index, content: compactionContent(raw[index].content) })),
            instructions, messages: segment.map(message => ({ ...message, content: compactionContent(message.content) })),
          };
          const summarize = (summaryInstruction: string) => {
            scope.signal.throwIfAborted();
            const messages: Message[] = [
              systemMessage,
              { role: "user", timestamp: 0, content: JSON.stringify({ ...compactPayload, summaryInstruction }) },
            ];
            if (estimateTokens(messages) > inputBudget(compactWindow, output)) {
              throw new ContextLimitError("context_limit: 摘要请求超过压缩模型的输入预算，原始消息已保留");
            }
            return requestCompact(messages, output);
          };
          let attempt = await summarize(`用短句写完交接摘要，限 ${targetTokens} token。省略输入 JSON 和工具过程。`);
          if (attempt.response.stopReason === "length") {
            attempt = await summarize(`上一稿被截断。最多三句，共 ${Math.max(1, Math.floor(targetTokens / 2))} token。只写最重要的已完成事项、待办及原始消息序号。`);
          }
          scope.signal.throwIfAborted();
          const { callId, response } = attempt;
          const summary = response.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n").trim();
          if (response.stopReason !== "stop" || !summary || response.content.some(block => block.type === "toolCall")) {
            throw new ContextLimitError(`compaction_failed: ${response.errorMessage ?? response.stopReason}，原始消息和已有投影已保留`);
          }

          const preservedUserMessages = supplements.filter(index => index < firstRetainedMessage);
          const candidate: CompactionRecord = {
            type: "compaction", runId: scope.runId, callId,
            ...(previous ? { previousCallId: previous.callId } : {}), fromMessage, firstRetainedMessage,
            ...(goal >= 0 && goal < firstRetainedMessage ? { preservedUserMessage: goal } : {}),
            ...(preservedUserMessages.length ? { preservedUserMessages } : {}),
            summary, reason, tokensBefore, tokensAfter: 0, timestamp: Date.now(),
          };
          const projected = assemblyFor(configuration, projectContext(raw, candidate), projectionVersion + 1);
          candidate.tokensAfter = estimateTokens(contextMessages(projected));
          if (candidate.tokensAfter >= tokensBefore || candidate.tokensAfter > budget) {
            throw new ContextLimitError(`compaction_insufficient: 摘要后估算 ${candidate.tokensAfter}，摘要前 ${tokensBefore}，预算 ${budget}`);
          }
          const prepared = await collectTail(projected, scope, remainingRequests, extraTailObservations);
          assertWithinBudget(contextMessages(prepared), budget);
          scope.signal.throwIfAborted();
          await session.appendCompaction(candidate);
          return prepared;
        },
      });
    },
  };
}

export function historyReadPlugin(): Plugin {
  return {
    name: "read-history",
    requires: [SessionToken, ToolsToken],
    setup(ctx) {
      const session = ctx.get(SessionToken);
      ctx.defer(ctx.get(ToolsToken).register(ctx.name, {
        schema: {
          name: "read_history",
          description: "按从零开始的下标读取当前会话原始消息。按 next_offset 继续本组，按 next_message 读取下一组。offset 使用 UTF-16 偏移，每页正文至多 32 KiB。",
          parameters: { type: "object", additionalProperties: false, properties: {
            start_message: { type: "integer", minimum: 0, default: 0 },
            max_messages: { type: "integer", minimum: 1, maximum: 100, default: 10 },
            offset: { type: "integer", minimum: 0, default: 0 },
            max_characters: { type: "integer", minimum: 1, maximum: 32768, default: 8000 },
          } },
        },
        effects: { readOnly: true },
        async execute(args, { signal }) {
          signal.throwIfAborted();
          const { start_message = 0, max_messages = 10, offset = 0, max_characters = 8000 } = args as {
            start_message?: number; max_messages?: number; offset?: number; max_characters?: number;
          };
          const raw = session.snapshot();
          if (start_message >= raw.length) throw new Error(`消息下标超出范围：${start_message}，当前共 ${raw.length} 条`);
          const end = Math.min(start_message + max_messages, raw.length);
          const text = raw.slice(start_message, end).map((message, index) => JSON.stringify({ index: start_message + index, message })).join("\n");
          if (offset > text.length) throw new Error(`offset 超出范围：${offset} > ${text.length}`);
          if (offset > 0 && /[\uDC00-\uDFFF]/.test(text[offset] ?? "")) throw new Error("offset 必须位于完整字符边界，请使用 next_offset");
          let pageEnd = Math.min(text.length, offset + max_characters);
          if (/[\uD800-\uDBFF]/.test(text[pageEnd - 1] ?? "")) pageEnd++;
          const bytes = Buffer.from(text.slice(offset, pageEnd)).subarray(0, 32 * 1024);
          const page = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes, { stream: true });
          const next = offset + page.length;
          const details = {
            start_message, max_messages: end - start_message, end_message: end, total_messages: raw.length,
            ...(next < text.length ? { next_offset: next } : { next_message: end }),
          };
          return { content: [{ type: "text", text: `${JSON.stringify(details)}\n${page}` }], details };
        },
      }));
    },
  };
}
