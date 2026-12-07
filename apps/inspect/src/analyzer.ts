import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import {
  decodeSessionLog, estimateTokens, parseSessionLog, projectContext, resolveRequestMessages,
  type SessionLog, type AssistantMessage, type BlobRecord, type BudgetCallKey, type BudgetPolicy,
  type CheckpointRecord, type CompactionRecord, type ConversationMessage, type SessionRecord,
  type LegacySessionLog, type Message, type ModelRole, type PluginEventRecord, type RequestRecord,
  type RunResult, type RunSummary, type TokenUsage, type ToolResultMessage,
} from "@smelter/core";
import { summarizeUsage, type UsageSummary } from "@smelter/models";

type InspectRun = RunSummary & { turns: number; open: boolean; parentRunId?: string; reason?: string; diagnostic?: string };
type InspectRequest = Pick<RequestRecord, "runId" | "callId" | "index" | "role" | "configuration">;

export interface PrefixDiff {
  before: InspectRequest;
  after: InspectRequest;
  sharedPrefixBytes: number;
  prefixReuseRatio: number;
  firstDivergenceOffset: number | null;
  divergedMessageIndex: number | null;
  beforeSnippet: string;
  afterSnippet: string;
  beforeSnippetOffset: number | null;
  afterSnippetOffset: number | null;
}

export interface CacheTransitionDiagnostic {
  before: InspectRequest;
  after: InspectRequest;
  committedSharedBytes: number;
  committedPrefixReuseRatio: number;
  committedDiverged: boolean;
  committedDivergedMessageIndex: number | null;
  tailOnlyDivergence: boolean;
  afterCacheHitRatio: number | null;
  afterInputTokens: number | null;
  afterCacheReadTokens: number | null;
  anomaly: "none" | "committed-prefix-break" | "wire-cache-miss" | "unreported";
}

interface CachePoint {
  runId: string;
  callId?: string;
  requestIndex?: number;
  role: ModelRole;
  timestamp: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  cacheHitRatio: number | null;
}

interface ContextSnapshot {
  messages: ConversationMessage[];
  messageCount: number;
  estimatedTokens: number;
  bytes: number;
}

type CompactionView = CompactionRecord & { netReducedBytes: number; preservedMessageIndices: number[] };
type ToolReference = { runId: string; callId: string; toolName: string };
type DeniedTool = ToolReference & { blockedBy: string; reason?: string; message: ToolResultMessage };
type GovernanceEntry = { recordIndex: number; timestamp: number } & (
  | { kind: "tool-denied"; data: DeniedTool }
  | { kind: "checkpoint"; data: CheckpointRecord }
  | { kind: "camel"; data: PluginEventRecord }
);

interface SubagentNode {
  id: string;
  parentRunId?: string;
  childRunId?: string;
  childSessionId?: string;
  role?: string;
  status: string;
  turns: number;
  summary?: string;
  reason?: string;
  startedAt?: number;
  endedAt?: number;
}

type EvolutionEvent = Pick<PluginEventRecord, "eventType" | "payload" | "runId"> & {
  owner?: string; timestamp?: number; recordIndex: number;
};

export interface InspectReport {
  meta: {
    source: string;
    version: SessionLog["version"];
    profile?: "source-report-v1";
    isLegacy: boolean;
    sessionId: string;
    cwd: string;
    createdAt: string;
    parentSessionId?: string;
    forkAtCursor?: number;
    branch?: string;
    recordCount: number;
    totalTurns: number;
    runs: InspectRun[];
  };
  prefixDiffs: PrefixDiff[];
  cacheDiagnostics: {
    transitions: CacheTransitionDiagnostic[];
    committedBreakCount: number;
    tailOnlyCount: number;
    wireCacheMissCount: number;
  };
  cacheCurve: {
    points: CachePoint[];
    totalInput: number;
    totalCacheRead: number;
    totalCacheWrite: number;
    skippedUnknownUsage: number;
    unreportedCache: number;
    overallCacheHitRatio: number | null;
  };
  contextView: { snapshot: ContextSnapshot; activeContext: ContextSnapshot; compactions: CompactionView[] };
  governance: {
    deniedTools: DeniedTool[];
    checkpoints: CheckpointRecord[];
    camelEvents: PluginEventRecord[];
    timeline: GovernanceEntry[];
  };
  subagents: SubagentNode[];
  evolution: { configurations: { revision: number; evolution?: unknown; forge?: unknown }[]; events: EvolutionEvent[] };
  usage: UsageSummary;
  lifecycle: {
    openRuns: InspectRun[];
    orphanToolCalls: (ToolReference & { checkpointId?: string })[];
    orphanToolResults: ToolReference[];
    warnings: { code: string; message: string }[];
    configurationRevisions: { revision: number; recordIndex: number; model: { provider: string; id: string }; changedFields: string[] }[];
  };
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    const pairs = Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return Object.fromEntries(pairs);
  });
}

function prefix(request: RequestRecord, messages: Message[]) {
  const { runId, callId, index, role, configuration } = request;
  // 每行独立编码，末尾追加消息时，旧请求的所有字节仍然是前缀。
  const chunks = messages.map(value => Buffer.from(`${stableJson(value)}\n`));
  return { request: { runId, callId, index, role, configuration }, bytes: Buffer.concat(chunks), sizes: chunks.map(chunk => chunk.length) };
}

function snippet(bytes: Buffer, offset: number) {
  // 字节分歧可以落在 UTF-8 字符中间，显示时从该字符的起点高亮。
  const boundary = (index: number) => {
    while (index > 0 && (bytes[index] & 0xc0) === 0x80) index--;
    return index;
  };
  const start = boundary(Math.max(0, offset - 24));
  const end = boundary(Math.min(bytes.length, offset + 32));
  return { text: bytes.toString("utf8", start, end), offset: bytes.toString("utf8", start, boundary(offset)).length };
}

function stripTrailingTailObservation(messages: Message[]): Message[] {
  const last = messages.at(-1);
  if (last?.role === "user" && typeof last.content === "string" && last.content.startsWith("[尾部观察]\n")) {
    return messages.slice(0, -1);
  }
  return messages;
}

function comparePrefixes(before: ReturnType<typeof prefix>, after: ReturnType<typeof prefix>): PrefixDiff {
  const limit = Math.min(before.bytes.length, after.bytes.length);
  let shared = 0;
  while (shared < limit && before.bytes[shared] === after.bytes[shared]) shared++;
  const diverged = shared < before.bytes.length;
  let messageIndex: number | null = null;
  if (diverged) {
    let end = 0;
    messageIndex = before.sizes.findIndex(size => (end += size) > shared);
  }
  const left = diverged ? snippet(before.bytes, shared) : undefined;
  const right = diverged ? snippet(after.bytes, shared) : undefined;
  return {
    before: before.request, after: after.request, sharedPrefixBytes: shared,
    prefixReuseRatio: shared / before.bytes.length,
    firstDivergenceOffset: diverged ? shared : null, divergedMessageIndex: messageIndex,
    beforeSnippet: left?.text ?? "", afterSnippet: right?.text ?? "",
    beforeSnippetOffset: left?.offset ?? null, afterSnippetOffset: right?.offset ?? null,
  };
}

interface LegacyRequestRef { runId: string; index: number }
const legacyCallId = ({ runId, index }: LegacyRequestRef) => JSON.stringify([runId, index]);

// 旧版记录由核心校验后，转换计量和投影所需字段，保留原始记录顺序。
function adaptLegacy(sessionLog: LegacySessionLog): (SessionRecord | undefined)[] {
  const { sessionId } = sessionLog.header;
  const requests = new Map<string, RequestRecord>();
  let modelKey = "";
  return sessionLog.records.map((record, recordIndex) => {
    switch (record.type) {
      case "configuration": {
        const configuration = record as unknown as Extract<SessionRecord, { type: "configuration" }>;
        const policy = record.taskBudget as (Omit<BudgetPolicy, "ratesByModel"> & { rates: BudgetPolicy["ratesByModel"][string] }) | undefined;
        modelKey = `${configuration.model.provider}/${configuration.model.id}`;
        return {
          ...configuration, budgetPolicy: policy && {
            maxRequests: policy.maxRequests, maxUsd: policy.maxUsd, maxOutputTokens: policy.maxOutputTokens,
            rateSource: policy.rateSource, verifiedAt: policy.verifiedAt, ratesByModel: { [modelKey]: policy.rates },
          },
        };
      }
      case "message":
        return { type: "message", id: String(recordIndex), runId: record.runId as string, message: record.message as ConversationMessage };
      case "request": {
        const role = record.purpose === "compact" || record.purpose === "evolution" ? record.purpose : "lead";
        const callId = legacyCallId(record as unknown as LegacyRequestRef);
        const request = { ...record, callId, role } as unknown as RequestRecord;
        requests.set(callId, request);
        return request;
      }
      case "compact-response":
      case "evolution-response": {
        const { runId, role, callId } = requests.get(legacyCallId(record.request as LegacyRequestRef))!;
        return { type: "aux-response", runId, role, callId, response: record.response as AssistantMessage | undefined,
          error: record.error as string | undefined, timestamp: (record.response as AssistantMessage | undefined)?.timestamp ?? 0 };
      }
      case "compaction":
        return { ...(record as unknown as CompactionRecord), callId: legacyCallId(record.request as LegacyRequestRef),
          previousCallId: record.previous === undefined ? undefined : legacyCallId(record.previous as LegacyRequestRef) };
      case "budget-reservation":
      case "budget-settlement": {
        const request = requests.get(legacyCallId(record.request as LegacyRequestRef))!;
        const key: BudgetCallKey = { rootTaskId: sessionId, sessionId, runId: request.runId, callId: request.callId, role: request.role, modelKey };
        const usd = record.usd as number;
        const timestamp = typeof record.timestamp === "number" ? record.timestamp : 0;
        if (record.type === "budget-reservation") {
          return { type: record.type, key, timestamp, usd, inputTokens: record.inputTokens as number, outputTokens: record.outputTokens as number };
        }
        const usage = record.usage as Omit<TokenUsage, "cacheWrite">;
        return { type: record.type, key, timestamp, usd, usage: { ...usage, cacheWrite: 0 }, apiUsd: record.apiUsd as number | undefined };
      }
    }
  });
}

function snapshot(messages: ConversationMessage[]): ContextSnapshot {
  return { messages, messageCount: messages.length, estimatedTokens: estimateTokens(messages), bytes: Buffer.byteLength(JSON.stringify(messages)) };
}

const stringValue = (value: unknown) => typeof value === "string" ? value : undefined;
const numericValue = (value: unknown) => typeof value === "number" ? value : undefined;
const identity = (runId: string, callId: string) => JSON.stringify([runId, callId]);
function hitRatio(input: number, cacheRead: number, cacheWrite: number): number | null {
  const total = input + cacheRead + cacheWrite;
  return total === 0 ? null : cacheRead / total;
}
const camelTypes = new Set(["camel-intent", "camel-receipt", "camel-denied"]);

function analyze(sessionLog: SessionLog, source: string): InspectReport {
  const records = sessionLog.isLegacy ? adaptLegacy(sessionLog) : sessionLog.records;
  const header = sessionLog.header;
  const recordObject = sessionLog.records[0] as unknown as Record<string, unknown>;
  const runStarts = new Map(sessionLog.isLegacy ? [] : sessionLog.records.flatMap(record =>
    record.type === "run-start" ? [[record.runId, record] as const] : []));
  const runEnds = new Map<string, { status: RunResult["status"]; reason?: string; diagnostic?: string }>();
  for (const record of sessionLog.records) {
    if (record.type !== "run-end") continue;
    const { runId, status, reason } = record.result as RunResult;
    const diagnostic = "diagnostic" in record ? stringValue(record.diagnostic) : undefined;
    runEnds.set(runId, { status, reason, diagnostic });
  }
  const runs: InspectRun[] = sessionLog.runs.map(run => {
    const end = runEnds.get(run.runId);
    return {
      ...run, turns: run.requests, open: !run.ended, parentRunId: runStarts.get(run.runId)?.parentRunId,
      ...(end?.status === run.status ? { reason: end.reason, diagnostic: end.diagnostic } : {}),
    };
  });
  const runById = new Map(runs.map(run => [run.runId, run]));
  const prefixDiffs: PrefixDiff[] = [];
  const committedDiffs: { full: PrefixDiff; committed: PrefixDiff }[] = [];
  const points: CachePoint[] = [];
  const cachePointByCall = new Map<string, CachePoint>();
  const messages: ConversationMessage[] = [];
  const compactions: CompactionView[] = [];
  const governance: InspectReport["governance"] = { deniedTools: [], checkpoints: [], camelEvents: [], timeline: [] };
  const evolution: InspectReport["evolution"] = { configurations: [], events: [] };
  const configurationRevisions: InspectReport["lifecycle"]["configurationRevisions"] = [];
  const subagents = new Map<string, SubagentNode>();
  const tools = new Map<string, ToolReference[]>();
  const orphanToolResults: ToolReference[] = [];
  const pendingCheckpoints = new Map<string, string>();
  const rejectedCheckpoints = new Map<string, CheckpointRecord>();
  const blobs = new Map<string, BlobRecord>();
  const mainRequests = new Map<string, RequestRecord[]>();
  const auxRequests = new Map<string, RequestRecord | undefined>(records.flatMap(record =>
    record?.type === "aux-response" ? [[identity(record.runId, record.callId), undefined] as const] : []));
  const previousPrefixByRole = new Map<ModelRole, ReturnType<typeof prefix>>();
  const previousCommittedPrefixByRole = new Map<ModelRole, ReturnType<typeof prefix>>();
  let previousCompaction: CompactionRecord | undefined;
  let previousConfiguration: Record<string, unknown> | undefined;

  function addCachePoint(record: Extract<SessionRecord, { type: "message" | "aux-response" }>,
    role: ModelRole, timestamp: number, request?: RequestRecord): void {
    // 主响应单独汇总时归到 lead，辅助响应自带角色。
    const { unknownUsage, cacheUsage, tokens: { input, cacheRead, cacheWrite } } =
      summarizeUsage([record]).roles[record.type === "message" ? "lead" : record.role];
    if (unknownUsage > 0) return;
    const point: CachePoint = {
      runId: record.runId, callId: request?.callId, requestIndex: request?.index, role, timestamp,
      input, cacheRead, cacheWrite, cacheHitRatio: cacheUsage.unreported ? null : hitRatio(input, cacheRead, cacheWrite),
    };
    points.push(point);
    if (request?.callId !== undefined) cachePointByCall.set(identity(record.runId, request.callId), point);
  }

  for (const [recordIndex, record] of records.entries()) {
    const raw = sessionLog.records[recordIndex] as unknown as Record<string, unknown>;
    if (record?.type === "configuration") {
      const { revision, model } = record;
      const changedFields = [...new Set([...Object.keys(previousConfiguration ?? {}), ...Object.keys(raw)])]
        .filter(key => key !== "revision" && key !== "type" && stableJson(raw[key]) !== stableJson(previousConfiguration?.[key])).sort();
      configurationRevisions.push({ revision, recordIndex, model, changedFields });
      previousConfiguration = raw;
      if (raw.evolution !== undefined || raw.forge !== undefined) {
        evolution.configurations.push({ revision, evolution: raw.evolution, forge: raw.forge });
      }
    } else if (record?.type === "blob") {
      blobs.set(record.hash, record);
    } else if (record?.type === "request") {
      const { runId, callId } = record;
      const id = identity(runId, callId);
      if (auxRequests.has(id)) {
        auxRequests.set(id, record);
      } else {
        const stack = mainRequests.get(runId) ?? [];
        stack.push(record);
        mainRequests.set(runId, stack);
      }
      const resolvedMessages = record.messages ?? resolveRequestMessages(record, blobs);
      const next = prefix(record, resolvedMessages);
      const nextCommitted = prefix(record, stripTrailingTailObservation(resolvedMessages));
      const previousPrefix = previousPrefixByRole.get(record.role);
      const previousCommitted = previousCommittedPrefixByRole.get(record.role);
      if (previousPrefix && previousCommitted) {
        const full = comparePrefixes(previousPrefix, next);
        prefixDiffs.push(full);
        committedDiffs.push({ full, committed: comparePrefixes(previousCommitted, nextCommitted) });
      }
      previousPrefixByRole.set(record.role, next);
      previousCommittedPrefixByRole.set(record.role, nextCommitted);
    } else if (record?.type === "aux-response" && record.response) {
      const { runId, callId, role, response } = record;
      addCachePoint(record, role, response.timestamp, auxRequests.get(identity(runId, callId)));
    } else if (record?.type === "message") {
      const { runId, message } = record;
      messages.push(message);
      if (message.role === "assistant") {
        const request = mainRequests.get(runId)?.pop();
        const role = request?.role ?? (runById.get(runId)?.kind === "subagent" ? "subagent" : "lead");
        addCachePoint(record, role, message.timestamp, request);
        for (const block of message.content) {
          if (block.type !== "toolCall") continue;
          const id = identity(runId, block.id);
          const calls = tools.get(id) ?? [];
          calls.push({ runId, callId: block.id, toolName: block.name });
          tools.set(id, calls);
        }
      } else if (message.role === "toolResult") {
        const tool = { runId, callId: message.toolCallId, toolName: message.toolName };
        const id = identity(runId, tool.callId);
        const calls = tools.get(id);
        const index = calls?.findIndex(call => call.toolName === tool.toolName) ?? -1;
        if (index >= 0) {
          calls!.splice(index, 1);
          if (!calls!.length) tools.delete(id);
        } else orphanToolResults.push(tool);
        const rejection = rejectedCheckpoints.get(id);
        rejectedCheckpoints.delete(id);
        const blockedBy = stringValue(message.details?.blockedBy) ?? (rejection && (rejection.checkpoint.hookOwner ?? "approval"));
        if (blockedBy) {
          const reason = stringValue(message.details?.reason) ?? rejection?.reason ?? rejection?.checkpoint.reason;
          const data = { ...tool, blockedBy, reason, message };
          governance.deniedTools.push(data);
          governance.timeline.push({ kind: "tool-denied", recordIndex, timestamp: message.timestamp, data });
        }
      }
    } else if (record?.type === "compaction") {
      const before = projectContext(messages, previousCompaction);
      const after = projectContext(messages, record);
      const netReducedBytes = Buffer.byteLength(JSON.stringify(before)) - Buffer.byteLength(JSON.stringify(after));
      const preservedMessageIndices = [...(record.preservedUserMessages ?? [])];
      if (record.preservedUserMessage !== undefined) preservedMessageIndices.push(record.preservedUserMessage);
      preservedMessageIndices.sort((a, b) => a - b);
      compactions.push({ ...record, netReducedBytes, preservedMessageIndices });
      previousCompaction = record;
    } else if (record?.type === "checkpoint") {
      const { checkpoint, action, decidedAt } = record;
      const id = identity(checkpoint.runId, checkpoint.callId);
      if (action === "suspended") pendingCheckpoints.set(id, checkpoint.id);
      else pendingCheckpoints.delete(id);
      if (action === "rejected") rejectedCheckpoints.set(id, record);
      governance.checkpoints.push(record);
      governance.timeline.push({ kind: "checkpoint", recordIndex, timestamp: decidedAt ?? checkpoint.createdAt, data: record });
    } else if (record?.type === "plugin-event") {
      const { eventType, owner, runId, payload, timestamp } = record;
      if (camelTypes.has(eventType)) {
        governance.camelEvents.push(record);
        governance.timeline.push({ kind: "camel", recordIndex, timestamp, data: record });
      }
      if (/(^|[-:/.])(?:forge|evolution|rsi)(?=$|[-:/.])/i.test(`${owner}:${eventType}`)) {
        evolution.events.push({ owner, eventType, runId, payload, timestamp, recordIndex });
      }
      if (eventType === "subagent-start" || eventType === "subagent-end") {
        const childRunId = stringValue(payload.childRunId);
        const id = stringValue(payload.attemptId) ?? childRunId ?? `event-${recordIndex}`;
        const node = subagents.get(id) ?? { id, status: "open", turns: 0 };
        node.parentRunId = runId ?? stringValue(payload.parentRunId) ?? node.parentRunId;
        node.childRunId = childRunId ?? node.childRunId;
        node.childSessionId = stringValue(payload.childSessionId) ?? node.childSessionId;
        node.role = stringValue(payload.role) ?? node.role;
        node.status = stringValue(payload.status) ?? node.status;
        node.turns = numericValue(payload.turns) ?? node.turns;
        node.summary = stringValue(payload.summary) ?? node.summary;
        node.reason = stringValue(payload.reason) ?? node.reason;
        if (eventType === "subagent-start") node.startedAt = timestamp;
        else node.endedAt = timestamp;
        subagents.set(id, node);
      }
    } else if (sessionLog.isLegacy && typeof raw.type === "string" && raw.type.startsWith("evolution-")) {
      const { type: eventType, runId, timestamp, ...payload } = raw;
      evolution.events.push({ eventType: eventType as string, runId: stringValue(runId) ?? (payload.request as LegacyRequestRef | undefined)?.runId,
        timestamp: numericValue(timestamp), recordIndex, payload });
    }
  }

  const localChildren = new Set<string>();
  for (const node of subagents.values()) {
    if (node.childRunId === undefined || (node.childSessionId && node.childSessionId !== header.sessionId)) continue;
    const run = runById.get(node.childRunId);
    if (run) {
      localChildren.add(run.runId);
      node.parentRunId ??= run.parentRunId;
      if (node.endedAt === undefined) {
        node.status = run.status;
        node.turns = run.turns;
      }
    }
  }
  const runNodes: SubagentNode[] = runs.filter(run => run.kind === "subagent" && !localChildren.has(run.runId)).map(run => ({
    id: run.runId, parentRunId: run.parentRunId, childRunId: run.runId, childSessionId: header.sessionId,
    status: run.status, turns: run.turns, startedAt: runStarts.get(run.runId)?.timestamp,
  }));
  const usage = summarizeUsage(records.filter((record): record is SessionRecord => record !== undefined));
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let skippedUnknownUsage = 0;
  let unreportedCache = 0;
  for (const { cacheUsage, unknownUsage, unansweredRequests } of Object.values(usage.roles)) {
    totalInput += cacheUsage.input;
    totalCacheRead += cacheUsage.cacheRead;
    totalCacheWrite += cacheUsage.cacheWrite;
    unreportedCache += cacheUsage.unreported;
    skippedUnknownUsage += unknownUsage - unansweredRequests;
  }
  const lifecycle: InspectReport["lifecycle"] = {
    openRuns: runs.filter(run => run.open),
    orphanToolCalls: [...tools.values()].flat().map(call => ({ ...call, checkpointId: pendingCheckpoints.get(identity(call.runId, call.callId)) })),
    orphanToolResults, configurationRevisions, warnings: [],
  };
  const unknownCost = Object.values(usage.roles).reduce((count, role) => count + role.unknownCost, 0);
  if (unknownCost) lifecycle.warnings.push({ code: "unknown-cost", message: `${unknownCost} 次模型调用的费用未知。` });
  if (usage.budget?.frozen) lifecycle.warnings.push({ code: "budget-frozen", message: usage.budget.overrun
    ? "预算已冻结，结算超出预留或总额度。" : `预算已冻结，${usage.budget.unsettledTerminal} 次终态调用仍待结算。` });

  const transitions: CacheTransitionDiagnostic[] = committedDiffs.map(({ full, committed }) => {
    const point = cachePointByCall.get(identity(full.after.runId, full.after.callId));
    const committedDiverged = committed.firstDivergenceOffset !== null;
    const tailOnlyDivergence = !committedDiverged && full.firstDivergenceOffset !== null;
    const totalPointInput = point ? point.input + point.cacheRead + point.cacheWrite : 0;
    const anomaly: CacheTransitionDiagnostic["anomaly"] = committedDiverged
      ? "committed-prefix-break"
      : point === undefined || point.cacheHitRatio === null
        ? "unreported"
        : committed.prefixReuseRatio >= 0.95 && point.cacheHitRatio < 0.5 && totalPointInput >= 1024
          ? "wire-cache-miss"
          : "none";
    return {
      before: full.before,
      after: full.after,
      committedSharedBytes: committed.sharedPrefixBytes,
      committedPrefixReuseRatio: committed.prefixReuseRatio,
      committedDiverged,
      committedDivergedMessageIndex: committed.divergedMessageIndex,
      tailOnlyDivergence,
      afterCacheHitRatio: point?.cacheHitRatio ?? null,
      afterInputTokens: point ? totalPointInput : null,
      afterCacheReadTokens: point ? point.cacheRead : null,
      anomaly,
    };
  });
  const cacheDiagnostics = {
    transitions,
    committedBreakCount: transitions.filter(item => item.anomaly === "committed-prefix-break").length,
    tailOnlyCount: transitions.filter(item => item.tailOnlyDivergence).length,
    wireCacheMissCount: transitions.filter(item => item.anomaly === "wire-cache-miss").length,
  };

  return {
    meta: {
      source, version: sessionLog.version, isLegacy: sessionLog.isLegacy, sessionId: header.sessionId, cwd: header.cwd, createdAt: header.createdAt,
      ...(header.version === 2 ? { profile: header.profile } : {}),
      parentSessionId: stringValue(recordObject.parentSessionId), forkAtCursor: numericValue(recordObject.forkAtCursor),
      branch: stringValue(recordObject.branch), recordCount: records.length,
      totalTurns: runs.reduce((count, run) => count + run.turns, 0), runs,
    },
    prefixDiffs, cacheDiagnostics, cacheCurve: { points, totalInput, totalCacheRead, totalCacheWrite, skippedUnknownUsage, unreportedCache,
      overallCacheHitRatio: hitRatio(totalInput, totalCacheRead, totalCacheWrite) },
    contextView: { snapshot: snapshot(messages), activeContext: snapshot(projectContext(messages, previousCompaction)), compactions },
    governance, subagents: [...subagents.values(), ...runNodes], evolution, usage, lifecycle,
  };
}

function parseInspectSessionLog(text: string, source: string): SessionLog {
  try {
    return parseSessionLog(text, source);
  } catch (error) {
    // 核心旧版校验器要求首条消息为 system，只有这一类错误需要尝试补齐后重读。
    if (!(error instanceof Error) || !error.message.endsWith(": request.messages 必须以合法 system 消息开头，之后只能是 conversation 消息")) throw error;
  }
  let systemPrompt = "";
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    let record: Record<string, unknown> | null;
    try {
      record = JSON.parse(line, (_key, value: unknown) => {
        if (typeof value === "number" && !Number.isFinite(value)) throw new SyntaxError("数字超出有限数值范围");
        return value;
      });
    } catch {
      continue; // 保留原行，由核心校验器报告具体错误。
    }
    if (record?.type === "configuration" && typeof record.systemPrompt === "string") {
      systemPrompt = record.systemPrompt;
    } else if (record?.type === "request" && systemPrompt && Array.isArray(record.messages) && record.messages[0]?.role !== "system") {
      const system: Message = { role: "system", content: systemPrompt, timestamp: 0 };
      lines[index] = JSON.stringify({ ...record, messages: [system, ...record.messages] });
    }
  }
  return parseSessionLog(lines.join("\n"), source);
}

export async function analyzeSessionLogFile(filePath: string): Promise<InspectReport> {
  const file = await open(await realpath(filePath), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!(await file.stat()).isFile()) throw new Error(`${filePath}: 会话必须是普通文件`);
    return analyzeSessionLogText(decodeSessionLog(await file.readFile(), filePath), filePath);
  } finally {
    await file.close();
  }
}

export function analyzeSessionLogText(text: string, source = "内存会话日志"): InspectReport {
  return analyze(parseInspectSessionLog(text, source), source);
}
