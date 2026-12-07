import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ApprovalCheckpoint,
  AuxResponseRecord,
  BlobRecord,
  BudgetCallKey,
  BudgetReservationRecord,
  CheckpointRecord,
  CompactionRecord,
  ConfigurationRecord,
  ConversationMessage,
  SessionRecord,
  Message,
  RequestRecord,
  RunStartRecord,
  SessionHeaderV4,
  SupplementRecord,
  ToolCallBlock,
} from "./contracts.js";

const modelRoles = new Set(["lead", "subagent", "compact", "vision", "router", "judge", "evolution"]);
const stopReasons = new Set(["stop", "toolUse", "length", "aborted", "error"]);
const runKinds = new Set(["task", "manual-compact", "subagent", "scheduled", "plugin"]);
const runStatuses = new Set(["completed", "cancelled", "limited", "failed", "suspended"]);

function requireRecord(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function name(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function number(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function count(value: unknown): value is number {
  return number(value) && Number.isSafeInteger(value);
}

function list(value: unknown, check: (item: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every(check);
}

function tool(value: unknown): boolean {
  return object(value) && name(value.name) && typeof value.description === "string" && object(value.parameters);
}

function selection(value: unknown): boolean {
  return object(value) && name(value.provider) && name(value.id) &&
    (value.role === undefined || modelRoles.has(value.role as string)) &&
    (value.thinking === undefined || ["off", "low", "medium", "high", "max"].includes(value.thinking as string)) &&
    (value.endpointRef === undefined || typeof value.endpointRef === "string");
}

function usage(value: unknown): boolean {
  return object(value) && [value.input, value.output, value.cacheRead, value.cacheWrite].every(count) &&
    (value.totalTokens === undefined || count(value.totalTokens));
}

function metering(value: unknown): boolean {
  return object(value) && ["reported", "unknown"].includes(value.tokens as string) &&
    (value.cache === undefined || value.cache === "reported" || value.cache === "unknown") &&
    ["api-reported", "catalog-estimate", "explicit-zero", "unknown"].includes(value.cost as string) &&
    (value.totalCost === undefined || number(value.totalCost)) &&
    (value.source === undefined || typeof value.source === "string") &&
    (value.upstream === undefined || typeof value.upstream === "string");
}

function block(value: unknown): boolean {
  if (!object(value)) return false;
  switch (value.type) {
    case "text": return typeof value.text === "string";
    case "thinking": return typeof value.thinking === "string" &&
      (value.signature === undefined || typeof value.signature === "string") &&
      (value.redactedData === undefined || typeof value.redactedData === "string");
    case "image": return typeof value.data === "string" && name(value.mimeType);
    case "toolCall": return name(value.id) && name(value.name) && object(value.arguments);
    default: return false;
  }
}

function message(value: unknown): value is Message {
  if (!object(value) || !number(value.timestamp)) return false;
  switch (value.role) {
    case "system":
      return typeof value.content === "string" && (value.toolsAdded === undefined || list(value.toolsAdded, tool));
    case "user":
      return typeof value.content === "string" || list(value.content, block);
    case "assistant":
      return list(value.content, block) && stopReasons.has(value.stopReason as string) &&
        (value.usage === undefined || usage(value.usage)) &&
        (value.metering === undefined || metering(value.metering)) &&
        [value.errorMessage, value.provider, value.model, value.responseModel, value.providerThinkingLevel]
          .every((field) => field === undefined || typeof field === "string");
    case "toolResult":
      return list(value.content, block) && name(value.toolCallId) && name(value.toolName) &&
        typeof value.isError === "boolean" && (value.details === undefined || object(value.details));
    default:
      return false;
  }
}

function budgetPolicy(value: unknown): boolean {
  return object(value) && count(value.maxRequests) && number(value.maxUsd) && count(value.maxOutputTokens) &&
    name(value.rateSource) && name(value.verifiedAt) && object(value.ratesByModel) &&
    Object.values(value.ratesByModel).every((rate) =>
      object(rate) && [rate.input, rate.cacheRead, rate.output].every(number) &&
      (rate.cacheWrite === undefined || number(rate.cacheWrite)) &&
      (rate.explicitZero === undefined || typeof rate.explicitZero === "boolean"));
}

function budgetIdentity(key: BudgetCallKey): string {
  return JSON.stringify([key.rootTaskId, key.sessionId, key.runId, key.callId]);
}

export function hashPayload(payload: unknown): string {
  const bytes = JSON.stringify(payload);
  requireRecord(bytes !== undefined, "blob 载荷必须可序列化为 JSON");
  return createHash("sha256").update(bytes, "utf8").digest("hex");
}

export function extractRequestBlobs(messages: readonly Message[], known: ReadonlyMap<string, BlobRecord>) {
  requireRecord(Array.isArray(messages), "request.messages 必须为消息数组");
  const blobs = new Map<string, BlobRecord>();
  const messageHashes = messages.map((payload) => {
    const hash = hashPayload(payload);
    if (!known.has(hash) && !blobs.has(hash)) {
      blobs.set(hash, { type: "blob", hash, kind: payload?.role === "system" ? "system" : "message", payload });
    }
    return hash;
  });
  return { blobs, messageHashes };
}

function readRequestMessages(request: RequestRecord, blobs: ReadonlyMap<string, BlobRecord>,
  staged?: ReadonlyMap<string, BlobRecord>): Message[] {
  requireRecord((request.messages === undefined) !== (request.messageHashes === undefined),
    "request 必须提供 messages 或 messageHashes 其中一种");
  if (request.messages !== undefined) {
    requireRecord(Array.isArray(request.messages) && request.messages.every(message), "request.messages 包含无效消息");
    return request.messages;
  }
  requireRecord(Array.isArray(request.messageHashes), "request.messageHashes 必须是数组");
  return request.messageHashes.map((hash) => {
    const blob = blobs.get(hash) ?? staged?.get(hash);
    requireRecord(blob, `request 引用了不存在的 blob：${hash}`);
    return blob.payload as Message;
  });
}

export function resolveRequestMessages(request: RequestRecord, blobs: ReadonlyMap<string, BlobRecord>): Message[] {
  return structuredClone(readRequestMessages(request, blobs));
}

interface RunIndex {
  start: RunStartRecord;
  revision: number;
  status: "active" | "suspended" | "ended";
  requests: number;
  messages: number;
  supplementIndices: number[];
  checkpoint?: ApprovalCheckpoint;
}

/** 每条记录只访问自身载荷和已有索引。提交操作在 Store 写入完成后才发布索引。 */
export class SessionLogValidator {
  readonly configurations = new Map<number, ConfigurationRecord>();
  readonly blobs = new Map<string, BlobRecord>();
  readonly messages: ConversationMessage[] = [];
  readonly pendingSupplements = new Map<string, SupplementRecord>();
  readonly pendingCheckpoints = new Map<string, ApprovalCheckpoint>();
  header?: SessionHeaderV4;
  revision = 0;
  projectionVersion = 0;
  lastRequest?: RequestRecord;
  latestCompaction?: CompactionRecord;

  private readonly runs = new Map<string, RunIndex>();
  private readonly requests = new Map<string, RequestRecord>();
  private readonly responses = new Map<string, AuxResponseRecord>();
  private readonly messageIds = new Set<string>();
  private readonly supplementIds = new Set<string>();
  private readonly pendingMaterialized = new Map<string, number>();
  private readonly checkpointIds = new Set<string>();
  private readonly reservations = new Map<string, BudgetReservationRecord>();
  private readonly settlements = new Set<string>();
  private readonly compactedCalls = new Set<string>();
  private readonly cutPoints = new Set<number>([0]);
  private latestGoal = -1;
  private latestGoalRunId?: string;
  private latestToolBatch = -1;
  private toolBatch?: {
    runId: string;
    calls: Map<string, { call: ToolCallBlock; index: number }>;
    resolution?: CheckpointRecord;
  };

  interruptedToolBatch() {
    const batch = this.toolBatch;
    if (!batch || this.pendingCheckpoints.size) return undefined;
    return { runId: batch.runId, calls: [...batch.calls.values()].map(({ call }) => call), resolution: batch.resolution };
  }

  private activeRun(runId: string, allowPendingCheckpoint = false): RunIndex {
    const run = this.runs.get(runId);
    requireRecord(run?.status === "active", `run ${runId} 尚未开始、已结束或正挂起`);
    requireRecord(run.revision === this.revision, `run ${runId} 的 configuration 已改变`);
    requireRecord(allowPendingCheckpoint || !run.checkpoint, `run ${runId} 的工具调用正在等待审批`);
    return run;
  }

  append(record: unknown): void {
    this.prepare(record)();
  }

  prepare(value: unknown, stagedBlobs?: ReadonlyMap<string, BlobRecord>): () => void {
    requireRecord(object(value), "每行必须是记录对象");
    const record = value as unknown as SessionRecord;
    if (!this.header) {
      requireRecord(record.type === "session", "首条记录必须是 session header");
      requireRecord(record.version === 4, "不支持的 session version");
      requireRecord(name(record.sessionId) && name(record.createdAt) && name(record.cwd),
        "session header 缺少 sessionId、createdAt 或 cwd");
      requireRecord(record.parentSessionId === undefined ||
        (name(record.parentSessionId) && record.parentSessionId !== record.sessionId), "session.parentSessionId 无效");
      requireRecord(record.forkAtCursor === undefined || (count(record.forkAtCursor) && !!record.parentSessionId),
        "session.forkAtCursor 需要 parentSessionId 和非负整数游标");
      requireRecord(record.branch === undefined || name(record.branch), "session.branch 无效");
      return () => { this.header = record; };
    }

    switch (record.type) {
      case "configuration": {
        requireRecord(this.pendingCheckpoints.size === 0, "存在待审批断点，不能更新 configuration");
        requireRecord(record.revision === this.revision + 1, "configuration.revision 必须从 1 连续递增");
        requireRecord(selection(record.model) &&
          (record.modelGroup === undefined || (object(record.modelGroup) && Object.entries(record.modelGroup)
            .every(([role, value]) => modelRoles.has(role) && selection(value)))), "configuration.model 或 modelGroup 无效");
        requireRecord(typeof record.systemPrompt === "string" && list(record.tools, tool), "configuration.systemPrompt 或 tools 无效");
        requireRecord(list(record.sources, (source) => object(source) && name(source.kind) && typeof source.path === "string") &&
          list(record.plugins, (plugin) => object(plugin) && name(plugin.name) && typeof plugin.source === "string"),
          "configuration.sources 或 plugins 无效");
        requireRecord(record.staticContributions === undefined || list(record.staticContributions,
          (item) => object(item) && name(item.owner) && name(item.hash)), "configuration.staticContributions 无效");
        requireRecord(record.limits === undefined || (object(record.limits) && Object.values(record.limits)
          .every((value) => count(value) && value > 0)), "configuration.limits 必须为正整数");
        requireRecord(record.budgetPolicy === undefined || budgetPolicy(record.budgetPolicy), "configuration.budgetPolicy 无效");
        requireRecord(record.metadata === undefined || object(record.metadata), "configuration.metadata 必须为对象");
        return () => {
          this.revision = record.revision;
          this.configurations.set(record.revision, record);
        };
      }

      case "blob":
        requireRecord(message(record.payload) && record.kind === (record.payload.role === "system" ? "system" : "message"),
          "blob.kind 与消息载荷不匹配");
        requireRecord(record.hash === hashPayload(record.payload), "blob.hash 不匹配载荷");
        requireRecord(!this.blobs.has(record.hash), "blob.hash 重复");
        return () => { this.blobs.set(record.hash, record); };

      case "run-start": {
        requireRecord(this.revision > 0, "run-start 前缺少 configuration");
        requireRecord(name(record.runId) && !this.runs.has(record.runId) && name(record.rootTaskId) &&
          (record.inputId === undefined || name(record.inputId)) && runKinds.has(record.kind) && number(record.timestamp),
          "run-start 的 id、kind 或 timestamp 无效");
        requireRecord(record.parentRunId === undefined || (name(record.parentRunId) && record.parentRunId !== record.runId),
          "run-start.parentRunId 无效");
        const parent = record.parentRunId === undefined ? undefined : this.runs.get(record.parentRunId);
        requireRecord(!parent || parent.start.rootTaskId === record.rootTaskId, "子 run 必须沿用父 run 的 rootTaskId");
        const revision = this.revision;
        return () => {
          this.runs.set(record.runId, {
            start: record, revision, status: "active", requests: 0, messages: 0,
            supplementIndices: [],
          });
        };
      }

      case "supplement":
        // 挂起边界提交前，仍须保存已经进入接收队列的补充。
        this.activeRun(record.runId, true);
        requireRecord(name(record.id) && !this.supplementIds.has(record.id) && (record.inputId === undefined || name(record.inputId)) && name(record.text) &&
          record.text.trim().length > 0 && number(record.timestamp), "supplement 的 id、text 或 timestamp 无效");
        return () => {
          this.supplementIds.add(record.id);
          this.pendingSupplements.set(record.id, record);
        };

      case "message": {
        const item = record.message;
        requireRecord(name(record.id) && !this.messageIds.has(record.id) && message(item) && (item as Message).role !== "system",
          "message.id 必须唯一，message 必须为对话消息");
        const batch = this.toolBatch;
        if (item.role === "toolResult") {
          requireRecord(batch?.runId === record.runId && this.pendingCheckpoints.size === 0 &&
            batch.calls.get(item.toolCallId)?.call.name === item.toolName,
            "toolResult 必须匹配当前批次中尚未提交结果的 toolCall（runId、toolCallId、toolName）");
        } else {
          requireRecord(!batch, "追加对话消息前必须补齐当前工具批次的 toolResult");
        }
        // 恢复时原 run 可以已经结束，甚至已切换配置。只允许补交匹配的工具结果。
        const run = item.role === "toolResult" ? this.runs.get(record.runId)! : this.activeRun(record.runId);
        requireRecord(run.start.kind !== "manual-compact", "manual-compact run 不能追加对话消息");
        requireRecord(run.start.kind !== "task" || run.messages > 0 || item.role === "user", "task run 首条消息必须为 user");
        const supplementId = record.supplementId;
        if (supplementId !== undefined) {
          const supplement = this.pendingSupplements.get(supplementId);
          requireRecord(supplement && !this.pendingMaterialized.has(supplementId) && run.messages > 0 &&
            item.role === "user" && item.content === supplement.text,
            "message.supplementId 必须在原始用户目标后物化尚未物化的补充原文");
        }
        const calls = new Map<string, { call: ToolCallBlock; index: number }>();
        if (item.role === "assistant") {
          for (const block of item.content) {
            if (block.type !== "toolCall") continue;
            requireRecord(!calls.has(block.id), "同一 assistant 的 toolCall.id 必须唯一");
            calls.set(block.id, { call: block, index: calls.size });
          }
        }

        return () => {
          const index = this.messages.length;
          if (supplementId !== undefined) {
            this.pendingMaterialized.set(supplementId, index);
            run.supplementIndices.push(index);
          } else if (item.role === "user") {
            this.latestGoal = index;
            this.latestGoalRunId = record.runId;
          }
          if (calls.size > 0) {
            this.latestToolBatch = index;
            this.toolBatch = { runId: record.runId, calls };
          }
          if (item.role === "toolResult" && batch) {
            batch.calls.delete(item.toolCallId);
            if (batch.resolution?.checkpoint.callId === item.toolCallId) batch.resolution = undefined;
            if (!batch.calls.size) this.toolBatch = undefined;
            this.cutPoints.delete(index);
          }
          this.cutPoints.add(index + 1);
          this.messages.push(item);
          this.messageIds.add(record.id);
          run.messages++;
        };
      }

      case "request": {
        const run = this.activeRun(record.runId);
        requireRecord(!this.toolBatch, "发出模型请求前必须补齐当前工具批次的 toolResult");
        requireRecord(name(record.callId) && !this.requests.has(record.callId), "request.callId 必须唯一且非空");
        requireRecord(record.index === run.requests + 1, "request.index 必须在同一 run 中从 1 连续递增");
        requireRecord(record.configuration === run.revision, "request.configuration 必须引用 run 的当前配置");
        requireRecord(modelRoles.has(record.role) && number(record.timestamp) &&
          list(record.contextHooks, (hook) => typeof hook === "string"), "request 的 role、timestamp 或 contextHooks 无效");
        requireRecord(run.start.kind !== "manual-compact" || record.role === "compact", "manual-compact run 只能发出 compact 请求");
        requireRecord(run.start.kind !== "task" || run.messages > 0, "task 请求前必须保存用户消息");
        requireRecord(record.contextNotes === undefined || list(record.contextNotes, (note) =>
          object(note) && name(note.owner) && object(note.data)), "request.contextNotes 无效");
        requireRecord(record.tailObservations === undefined || list(record.tailObservations, (observation) =>
          object(observation) && name(observation.id) && name(observation.owner) && name(observation.source) &&
          typeof observation.text === "string" && number(observation.createdAt) &&
          (observation.stable === undefined || typeof observation.stable === "boolean")), "request.tailObservations 无效");
        const messages = readRequestMessages(record, this.blobs, stagedBlobs);
        requireRecord(messages[0]?.role === "system" && messages.slice(1).every((item) => item.role !== "system"),
          "request.messages 必须以一条 system 消息开头，后续只能是对话消息");
        const ids = record.supplementIds ?? [];
        requireRecord(record.supplementIds === undefined ||
          ((record.role === "lead" || record.role === "subagent") && list(record.supplementIds, name)),
          "仅 lead 或 subagent request 可以消费 supplementIds");
        const pending = this.pendingSupplements.keys();
        let position = 1;
        for (const id of ids) {
          const index = this.pendingMaterialized.get(id);
          requireRecord(id === pending.next().value && index !== undefined,
            "request.supplementIds 必须按接收顺序引用已物化且未消费的补充");
          const expected = this.messages[index];
          let found = false;
          while (position < messages.length) {
            const actual = messages[position++];
            if (actual.role === "user" && actual.content === expected.content && actual.timestamp === expected.timestamp) {
              found = true;
              break;
            }
          }
          requireRecord(found,
            "request.messages 必须按顺序包含对应补充的用户原文");
        }

        return () => {
          for (const id of ids) {
            this.pendingSupplements.delete(id);
            this.pendingMaterialized.delete(id);
          }
          run.requests++;
          this.requests.set(record.callId, record);
          this.lastRequest = record;
        };
      }

      case "aux-response": {
        this.activeRun(record.runId);
        const request = this.requests.get(record.callId);
        requireRecord(request?.runId === record.runId && request.role === record.role && !this.responses.has(record.callId),
          "aux-response 必须唯一且关联同一 run、role 的已有请求");
        requireRecord((record.response !== undefined || typeof record.error === "string") &&
          (record.response === undefined || (message(record.response) && record.response.role === "assistant")) &&
          (record.error === undefined || typeof record.error === "string") &&
          (record.latencyMs === undefined || number(record.latencyMs)) && number(record.timestamp),
          "aux-response 的 response、error、latencyMs 或 timestamp 无效");
        return () => { this.responses.set(record.callId, record); };
      }

      case "compaction": {
        const run = this.activeRun(record.runId);
        const compact = this.responses.get(record.callId);
        const response = compact?.response;
        requireRecord(compact?.runId === record.runId && compact.role === "compact" && !this.compactedCalls.has(record.callId) &&
          response?.stopReason === "stop" && !response.content.some((item) => item.type === "toolCall"),
          "compaction 必须唯一且关联同一 run 已成功的 compact 响应");
        requireRecord(name(record.summary) && record.summary.trim().length > 0 &&
          record.summary === response.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n").trim(),
          "compaction.summary 必须匹配已保存的摘要响应");
        const maxCut = this.latestToolBatch >= (this.latestCompaction?.firstRetainedMessage ?? 0) &&
          this.latestToolBatch > this.latestGoal ? this.latestToolBatch : this.messages.length - 1;
        requireRecord(record.fromMessage === (this.latestCompaction?.firstRetainedMessage ?? 0) &&
          record.previousCallId === this.latestCompaction?.callId &&
          count(record.firstRetainedMessage) && record.firstRetainedMessage > record.fromMessage &&
          record.firstRetainedMessage <= maxCut && this.cutPoints.has(record.firstRetainedMessage),
          "compaction 范围必须衔接已有压缩并保留完整工具批次和近期消息");
        const cutoff = record.firstRetainedMessage;
        const goal = this.latestGoal >= 0 && this.latestGoal < cutoff ? this.latestGoal : undefined;
        requireRecord(record.preservedUserMessage === goal, "compaction 必须保留压缩范围内的最新用户目标");
        const preserved = record.preservedUserMessages ?? [];
        requireRecord(record.preservedUserMessages === undefined || (Array.isArray(preserved) &&
          preserved.every((index, i) => count(index) && index < cutoff && index !== goal &&
            this.messages[index]?.role === "user" && (i === 0 || index > preserved[i - 1]))),
          "compaction.preservedUserMessages 必须是压缩范围内递增的用户消息下标");
        const preservedSet = new Set(preserved);
        const goalRun = this.latestGoalRunId === undefined ? undefined : this.runs.get(this.latestGoalRunId);
        for (const indices of [goalRun?.supplementIndices ?? [], this.pendingMaterialized.values()]) {
          for (const index of indices) {
            if (index >= cutoff) break;
            requireRecord(preservedSet.has(index), "compaction 必须保留当前目标及未消费补充的原文");
          }
        }
        requireRecord(record.reason === (run.start.kind === "manual-compact" ? "manual" : "auto") &&
          number(record.tokensBefore) && number(record.tokensAfter) &&
          record.tokensAfter < record.tokensBefore && number(record.timestamp),
          "compaction 的 reason、token 估算或 timestamp 无效，压缩后 token 必须减少");
        return () => {
          this.latestCompaction = record;
          this.projectionVersion++;
          this.compactedCalls.add(record.callId);
        };
      }

      case "checkpoint": {
        const checkpoint = record.checkpoint;
        requireRecord(object(checkpoint) && name(checkpoint.id) && name(checkpoint.runId) && name(checkpoint.callId) &&
          name(checkpoint.toolName) && count(checkpoint.batchIndex) && name(checkpoint.policyHash) &&
          (checkpoint.hookOwner === undefined || name(checkpoint.hookOwner)) &&
          typeof checkpoint.reason === "string" && number(checkpoint.createdAt) &&
          (checkpoint.metadata === undefined || object(checkpoint.metadata)), "checkpoint 结构无效");
        const batch = this.toolBatch;
        requireRecord(batch?.runId === checkpoint.runId, "checkpoint 缺少对应的未闭合工具批次");
        if (record.action === "suspended") {
          const run = this.activeRun(checkpoint.runId);
          const pending = batch.calls.get(checkpoint.callId);
          requireRecord(!run.checkpoint && !this.checkpointIds.has(checkpoint.id) && pending?.index === checkpoint.batchIndex &&
            pending.call.name === checkpoint.toolName && isDeepStrictEqual(pending.call.arguments, checkpoint.args),
            "checkpoint 必须唯一且匹配已提交的工具调用");
          return () => {
            this.checkpointIds.add(checkpoint.id);
            this.pendingCheckpoints.set(checkpoint.id, checkpoint);
            run.checkpoint = checkpoint;
          };
        }
        const run = this.runs.get(checkpoint.runId);
        requireRecord((record.action === "approved" || record.action === "rejected") &&
          run && run.status !== "ended" && run.revision === this.revision &&
          isDeepStrictEqual(this.pendingCheckpoints.get(checkpoint.id), checkpoint),
          "checkpoint 决议必须匹配当前尚未处理的审批");
        requireRecord((record.decidedAt === undefined || number(record.decidedAt)) &&
          (record.decidedBy === undefined || name(record.decidedBy)) &&
          (record.inputId === undefined || name(record.inputId)) &&
          (record.reason === undefined || typeof record.reason === "string"), "checkpoint 决议信息无效");
        return () => {
          this.pendingCheckpoints.delete(checkpoint.id);
          batch.resolution = record;
          run.checkpoint = undefined;
          run.status = "active";
        };
      }

      case "budget-reservation":
      case "budget-settlement": {
        const key = record.key;
        requireRecord(object(key) && name(key.rootTaskId) && name(key.sessionId) && name(key.runId) && name(key.callId) &&
          modelRoles.has(key.role) && name(key.modelKey) &&
          (key.parentCallId === undefined || (name(key.parentCallId) && key.parentCallId !== key.callId)) &&
          number(record.usd) && number(record.timestamp), "budget 的 key、usd 或 timestamp 无效");
        const id = budgetIdentity(key);
        const prior = this.reservations.get(id);
        if (record.type === "budget-reservation") {
          requireRecord(!prior && count(record.inputTokens) && count(record.outputTokens), "budget-reservation 重复或 token 数无效");
          if (key.sessionId === this.header.sessionId) {
            const run = this.activeRun(key.runId);
            requireRecord(run.start.rootTaskId === key.rootTaskId, "budget-reservation 的 rootTaskId 与 run 不匹配");
            const request = this.requests.get(key.callId);
            requireRecord((key.role !== "lead" && !request) || (request?.runId === key.runId && request.role === key.role),
              "budget-reservation 必须匹配已有 request，嵌套调用可单独预留");
          }
          return () => { this.reservations.set(id, record); };
        }
        requireRecord(prior && !this.settlements.has(id) && isDeepStrictEqual(prior.key, key),
          "budget-settlement 必须唯一且匹配已有预留");
        requireRecord(usage(record.usage) && (record.apiUsd === undefined || number(record.apiUsd)), "budget-settlement 的计量无效");
        return () => { this.settlements.add(id); };
      }

      case "plugin-event":
        requireRecord(name(record.owner) && name(record.schemaVersion) && name(record.eventType) &&
          object(record.payload) && number(record.timestamp) &&
          (record.runId === undefined || this.runs.has(record.runId)), "plugin-event 的字段或 run 引用无效");
        return () => {};

      case "run-end": {
        const result = record.result;
        requireRecord(object(result), "run-end.result 必须为对象");
        const run = this.activeRun(result.runId, true);
        requireRecord(runStatuses.has(result.status) && count(result.modelRequests) && result.modelRequests <= run.requests &&
          (result.reason === undefined || typeof result.reason === "string"), "run-end 的 status、modelRequests 或 reason 无效");
        requireRecord(result.status === "suspended"
          ? run.checkpoint && isDeepStrictEqual(result.checkpoint, run.checkpoint)
          : result.checkpoint === undefined && !run.checkpoint, "run-end 的 checkpoint 与挂起状态不匹配");
        return () => { run.status = result.status === "suspended" ? "suspended" : "ended"; };
      }

      default:
        throw new Error(`未知或重复的记录类型：${String(value.type)}`);
    }
  }
}

export function parseSessionLogV4(text: string, source = "会话日志 v4"): SessionRecord[] {
  requireRecord(text.length > 0, `${source}:1: 会话文件为空`);
  const lines = text.split("\n");
  requireRecord(lines.pop() === "", `${source}:${lines.length + 1}: 缺少行末换行，记录不完整`);
  const validator = new SessionLogValidator();
  return lines.map((line, index) => {
    try {
      const record = JSON.parse(line, (_key, value: unknown) => {
        requireRecord(typeof value !== "number" || Number.isFinite(value), "JSON 数字必须为有限值");
        return value;
      });
      validator.append(record);
      return record as SessionRecord;
    } catch (cause) {
      throw new Error(`${source}:${index + 1}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
  });
}
