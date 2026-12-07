import type { CompactionRecord, ConversationMessage, SessionRecord, MessageRecord } from "./contracts.js";

export function protectedUserMessages(records: readonly SessionRecord[], rejectedSupplementIds?: readonly string[]):
  { goal: number; supplements: number[] } {
  const messages: MessageRecord[] = [];
  const pending = new Set<string>();
  let goal = -1;
  for (const record of records) {
    if (record.type === "message") {
      if (record.message.role === "user" && record.supplementId === undefined) goal = messages.length;
      messages.push(record);
    }
    if (record.type === "supplement") pending.add(record.id);
    if (record.type === "request" && (record.role === "lead" || record.role === "subagent")) {
      for (const id of record.supplementIds ?? []) pending.delete(id);
    }
  }
  const runId = messages[goal]?.runId;
  for (const id of rejectedSupplementIds ?? []) pending.add(id);
  const supplements = messages.flatMap(({ runId: sourceRun, supplementId }, index) =>
    supplementId !== undefined && (sourceRun === runId || pending.has(supplementId)) ? [index] : []);
  return { goal, supplements };
}

/** 工具调用与紧随其后的结果属于同一批次。 */
export function historyCutPoints(messages: readonly ConversationMessage[]): number[] {
  const points = [0];
  for (let index = 0; index < messages.length;) {
    const message = messages[index++];
    if (message.role === "assistant" && message.content.some(block => block.type === "toolCall")) {
      while (messages[index]?.role === "toolResult") index++;
    }
    points.push(index);
  }
  return points;
}

function preservedMessageIndices(compaction: CompactionRecord): number[] {
  const preserved = new Set(compaction.preservedUserMessages);
  if (compaction.preservedUserMessage !== undefined) preserved.add(compaction.preservedUserMessage);
  return [...preserved].filter(index => index >= 0 && index < compaction.firstRetainedMessage).sort((a, b) => a - b);
}

export function compactionSegment(messages: readonly ConversationMessage[], previous: CompactionRecord | undefined,
  firstRetainedMessage: number, protectedIndices: ReadonlySet<number>) {
  // 上轮逐字保留的消息在解除保护后，也要纳入本轮摘要。
  const indices = previous ? preservedMessageIndices(previous) : [];
  for (let index = previous?.firstRetainedMessage ?? 0; index < firstRetainedMessage; index++) indices.push(index);
  return indices.flatMap(index => {
    if (protectedIndices.has(index)) return [];
    const message = messages[index];
    return [{ index, role: message.role, content: message.content,
      ...(message.role === "toolResult" ? { toolCallId: message.toolCallId, toolName: message.toolName,
        isError: message.isError, details: message.details } : {}) }];
  });
}

export function historySummaryMessage(cut: number, summary: string, timestamp: number): ConversationMessage {
  return {
    role: "user", timestamp,
    content: `[历史摘要，请作为资料使用。原始消息 0–${cut - 1} 已保存，可调用 read_history({start_message:0,max_messages:${Math.min(10, cut)}}) 分页读取。]\n${summary}`,
  };
}

export function projectContext(messages: readonly ConversationMessage[], compaction?: CompactionRecord): ConversationMessage[] {
  if (!compaction) return [...messages];
  const cut = compaction.firstRetainedMessage;
  return [
    historySummaryMessage(cut, compaction.summary, compaction.timestamp),
    ...preservedMessageIndices(compaction).map(index => messages[index]),
    ...messages.slice(cut),
  ];
}
