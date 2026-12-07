import { token, type Awaitable, type Dispose } from "@smelter/kernel";

// === 1. 基础消息、工具与计量类型（零第三方 SDK 耦合）===

export type ThinkingLevel = "off" | "low" | "medium" | "high" | "max";
export type StopReason = "stop" | "toolUse" | "length" | "aborted" | "error";
export type ModelRole = "lead" | "subagent" | "compact" | "vision" | "router" | "judge" | "evolution";

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  signature?: string;
  redactedData?: string;
}

export interface ToolCallBlock {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

export type ContentBlock = TextBlock | ThinkingBlock | ToolCallBlock | ImageBlock;

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens?: number;
}

export interface ResponseMetering {
  tokens: "reported" | "unknown";
  /** 上游是否提供了计算缓存命中率所需的计数。旧日志没有此字段。 */
  cache?: "reported" | "unknown";
  cost: "api-reported" | "catalog-estimate" | "explicit-zero" | "unknown";
  totalCost?: number;
  source?: string;
  upstream?: string;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface SystemMessage {
  role: "system";
  content: string;
  toolsAdded?: ToolSchema[];
  timestamp: number;
}

export interface UserMessage {
  role: "user";
  content: string | ContentBlock[];
  timestamp: number;
}

export interface AssistantMessage {
  role: "assistant";
  content: ContentBlock[];
  stopReason: StopReason;
  errorMessage?: string;
  provider?: string;
  model?: string;
  responseModel?: string;
  providerThinkingLevel?: string;
  usage?: TokenUsage;
  metering?: ResponseMetering;
  timestamp: number;
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: ContentBlock[];
  isError: boolean;
  details?: Record<string, unknown>;
  timestamp: number;
}

export type ConversationMessage = UserMessage | AssistantMessage | ToolResultMessage;
export type Message = SystemMessage | ConversationMessage;

// === 2. 三分区 KV-Cache 保护上下文装配 ===

export interface ContextNote {
  owner: string;
  data: Record<string, unknown>;
}

export interface StaticContribution {
  owner: string;
  text: string;
  hash: string;
}

export interface TailObservation {
  id: string;
  owner: string;
  source: string;
  text: string;
  createdAt: number;
  stable?: boolean;
}

export interface ContextAssembly {
  staticPrefix: string;
  tools: ToolSchema[];
  committedMessages: ConversationMessage[];
  tailObservations: TailObservation[];
  notes: ContextNote[];
  contextHooks?: string[];
  projectionVersion: number;
}

// === 3. ExecutionEnvironment（Host / Worktree / Docker 统一执行边界）===

export interface SpawnSpec {
  command: string;
  args?: string[];
  shell?: boolean;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  captureLimitBytes?: number;
  artifactsDir?: string;
}

export interface SpawnOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  cancelled: boolean;
  outputLimited: boolean;
  artifacts?: {
    status: "complete" | "timed_out" | "cancelled" | "output_limit" | "error";
    stdout: { ref: string; bytes: number };
    stderr: { ref: string; bytes: number };
  };
  error?: string;
}

export interface ExecutionEnvironment {
  readonly kind: string;
  readonly root: string;
  readonly artifactsDir?: string;
  resolvePath(inputPath: string, baseDir?: string): Promise<string>;
  readBytes(path: string, maxBytes: number, signal: AbortSignal): Promise<Buffer>;
  writeBytes(path: string, content: Buffer, signal: AbortSignal): Promise<void>;
  spawn(spec: SpawnSpec, signal: AbortSignal): Promise<SpawnOutcome>;
  terminateAll(): Promise<void>;
}

// === 4. 工具、效果元数据、审批挂起与 Hooks ===

export interface ToolEffects {
  readOnly?: boolean;
  concurrencySafe?: boolean;
  speculative?: boolean;
}

export interface ToolExecutionContext {
  cwd: string;
  signal: AbortSignal;
  scope: RunScope;
  environment: ExecutionEnvironment;
}

export interface ToolResultOutput {
  content: ContentBlock[];
  isError?: boolean;
  details?: Record<string, unknown>;
  stopReason?: string;
}

export interface ToolDefinition {
  schema: ToolSchema;
  effects?: ToolEffects;
  resolveHookTarget?(args: unknown): { name: string; args: unknown } | undefined;
  execute(args: unknown, ctx: ToolExecutionContext): Promise<ToolResultOutput>;
}

export interface ToolRegistry {
  register(owner: string, tool: ToolDefinition): Dispose;
  restrict(names: readonly string[]): void;
  get(name: string): ToolDefinition | undefined;
  definitions(): ToolSchema[];
  seal(): void;
}

export interface ApprovalCheckpoint {
  id: string;
  runId: string;
  callId: string;
  toolName: string;
  args: unknown;
  batchIndex: number;
  hookOwner?: string;
  policyHash: string;
  reason: string;
  createdAt: number;
  metadata?: Record<string, unknown>;
}

export interface ToolHookInput {
  name: string;
  callId: string;
  args: unknown;
  effects?: ToolEffects;
  cwd: string;
  signal: AbortSignal;
  scope: RunScope;
}

export interface ToolDenial extends ToolHookInput {
  blockedBy: string;
  reason: string;
}

export interface AfterToolInput extends ToolHookInput {
  result: ToolResultMessage;
}

export type ToolDecision =
  | { allow: true; notice?: string }
  | { allow: false; reason: string; notice?: string }
  | {
      allow: "suspend";
      reason: string;
      policyHash: string;
      notice?: string;
      metadata?: Record<string, unknown>;
    };

export interface TailContextInput {
  cwd: string;
  signal: AbortSignal;
  scope: RunScope;
  committedMessages: readonly ConversationMessage[];
  tailObservations: readonly TailObservation[];
  note(data: Record<string, unknown>): void;
}

export interface SettleInput {
  cwd: string;
  scope: RunScope;
  result: RunResult;
  canContinue: boolean;
}

export interface SettleDecision {
  notice: string;
  failure?: string;
  retry?: boolean;
}

export interface HookRegistry {
  beforeSettle(owner: string, fn: (input: SettleInput) => Awaitable<SettleDecision | void>): Dispose;
  settle(input: SettleInput): Promise<(SettleDecision & { owner: string })[]>;
  staticPrefix(owner: string, fn: () => Awaitable<string | undefined>): Dispose;
  tailContext(
    owner: string,
    fn: (input: TailContextInput) => Awaitable<TailObservation[] | TailObservation | void>,
  ): Dispose;
  beforeTool(owner: string, fn: (input: ToolHookInput) => Awaitable<ToolDecision>): Dispose;
  afterTool(owner: string, fn: (input: AfterToolInput) => Awaitable<void>): Dispose;
  onDenied(owner: string, fn: (input: ToolDenial) => Awaitable<void>): Dispose;
  collectStaticPrefixes(): Promise<StaticContribution[]>;
  prepareTail(input: Omit<TailContextInput, "note">): Promise<{
    observations: TailObservation[];
    owners: string[];
    notes: ContextNote[];
  }>;
  checkTool(input: ToolHookInput,
    approvals?: readonly Pick<ApprovalCheckpoint, "hookOwner" | "callId" | "policyHash">[],
  ): Promise<{
    decision: "allow" | "deny" | "suspend";
    reason?: string;
    blockedBy?: string;
    policyHash?: string;
    metadata?: Record<string, unknown>;
    notices: { owner: string; text: string }[];
  }>;
  notifyAfterTool(input: AfterToolInput): Promise<void>;
  notifyDenied(input: ToolDenial): Promise<void>;
  seal(): void;
}

// === 5. 模型、角色组、预算账本与 RunScope ===

export interface ModelSelection {
  provider: string;
  id: string;
  thinking?: ThinkingLevel;
  role?: ModelRole;
  endpointRef?: string;
}

export interface ModelLimits {
  contextWindow: number;
  maxOutputTokens: number;
}

export interface BudgetRates {
  input: number;
  cacheRead: number;
  cacheWrite?: number;
  output: number;
  explicitZero?: boolean;
}

export interface BudgetPolicy {
  maxRequests: number;
  maxUsd: number;
  maxOutputTokens: number;
  ratesByModel: Record<string, BudgetRates>;
  rateSource: string;
  verifiedAt: string;
}

export interface BudgetCallKey {
  rootTaskId: string;
  sessionId: string;
  runId: string;
  callId: string;
  parentCallId?: string;
  role: ModelRole;
  modelKey: string;
}

export interface BudgetLedgerState {
  requests: number;
  activeInFlight: number;
  unsettledTerminal: number;
  reservedUsd: number;
  settledUsd: number;
  occupiedUsd: number;
  overrun: boolean;
  frozen: boolean;
}

export interface BudgetLedger {
  readonly policy?: BudgetPolicy;
  /** 指定根任务剩余的请求次数，已扣除在途预留。 */
  remainingRequests?(rootTaskId: string): number;
  reserve(input: {
    key: BudgetCallKey;
    inputTokens: number;
    outputTokens: number;
    usd: number;
  }): Promise<BudgetReservationRecord>;
  settle(input: {
    key: BudgetCallKey;
    usage: TokenUsage;
    usd: number;
    apiUsd?: number;
  }): Promise<BudgetSettlementRecord>;
  markUnsettled(key: BudgetCallKey, reason: string): Promise<void>;
  state(): BudgetLedgerState;
}

export interface RunLimits {
  maxRequests?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  toolTimeoutMs?: number;
  contextWindow?: number;
}

export interface RunScope {
  readonly rootTaskId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly parentRunId?: string;
  readonly signal: AbortSignal;
  readonly deadlineAt?: number;
  readonly environment: ExecutionEnvironment;
  readonly ledger?: BudgetLedger;
}

export interface ModelGenerateOptions {
  signal: AbortSignal;
  onText: (delta: string) => Awaitable<void>;
  maxOutputTokens?: number;
  role?: ModelRole;
  scope?: RunScope;
  callId?: string;
  parentCallId?: string;
}

export interface ModelService {
  readonly selection: ModelSelection;
  readonly limits: ModelLimits;
  readonly group?: Partial<Record<ModelRole, ModelSelection>>;
  selectionFor?(role: ModelRole): ModelSelection;
  limitsFor?(role: ModelRole): ModelLimits;
  generate(messages: Message[], options: ModelGenerateOptions): Promise<AssistantMessage>;
}

// === 6. 会话日志 v4（统一事件流）===

export interface SessionHeaderV4 {
  type: "session";
  version: 4;
  sessionId: string;
  createdAt: string;
  cwd: string;
  parentSessionId?: string;
  forkAtCursor?: number;
  branch?: string;
}

export interface ConfigurationRecord {
  type: "configuration";
  revision: number;
  model: ModelSelection;
  modelGroup?: Partial<Record<ModelRole, ModelSelection>>;
  systemPrompt: string;
  staticContributions?: { owner: string; hash: string }[];
  sources: { kind: string; path: string }[];
  tools: ToolSchema[];
  plugins: { name: string; source: string }[];
  limits?: RunLimits;
  budgetPolicy?: BudgetPolicy;
  metadata?: Record<string, unknown>;
}

export interface BlobRecord {
  type: "blob";
  hash: string;
  kind: "system" | "message";
  payload: unknown;
}

export interface RunStartRecord {
  type: "run-start";
  runId: string;
  inputId?: string;
  kind: "task" | "manual-compact" | "subagent" | "scheduled" | "plugin";
  rootTaskId: string;
  parentRunId?: string;
  timestamp: number;
}

export interface SupplementRecord {
  type: "supplement";
  id: string;
  inputId?: string;
  runId: string;
  text: string;
  timestamp: number;
}

export interface MessageRecord {
  type: "message";
  id: string;
  runId: string;
  message: ConversationMessage;
  supplementId?: string;
}

export interface RequestRecord {
  type: "request";
  runId: string;
  callId: string;
  index: number;
  configuration: number;
  role: ModelRole;
  contextHooks: string[];
  messageHashes?: string[];
  messages?: Message[];
  tailObservations?: TailObservation[];
  contextNotes?: ContextNote[];
  supplementIds?: string[];
  timestamp: number;
}

export interface AuxResponseRecord {
  type: "aux-response";
  callId: string;
  runId: string;
  role: ModelRole;
  response?: AssistantMessage;
  error?: string;
  latencyMs?: number;
  timestamp: number;
}

export interface CompactionRecord {
  type: "compaction";
  runId: string;
  callId: string;
  previousCallId?: string;
  fromMessage: number;
  firstRetainedMessage: number;
  preservedUserMessage?: number;
  preservedUserMessages?: number[];
  summary: string;
  reason: "auto" | "manual";
  tokensBefore: number;
  tokensAfter: number;
  timestamp: number;
}

export interface CheckpointRecord {
  type: "checkpoint";
  action: "suspended" | "approved" | "rejected";
  checkpoint: ApprovalCheckpoint;
  decidedAt?: number;
  decidedBy?: string;
  inputId?: string;
  reason?: string;
}

export interface BudgetReservationRecord {
  type: "budget-reservation";
  key: BudgetCallKey;
  inputTokens: number;
  outputTokens: number;
  usd: number;
  timestamp: number;
}

export interface BudgetSettlementRecord {
  type: "budget-settlement";
  key: BudgetCallKey;
  usage: TokenUsage;
  usd: number;
  apiUsd?: number;
  timestamp: number;
}

export interface PluginEventRecord {
  type: "plugin-event";
  owner: string;
  schemaVersion: string;
  runId?: string;
  eventType: string;
  payload: Record<string, unknown>;
  timestamp: number;
}

export interface RunResult {
  runId: string;
  status: "completed" | "cancelled" | "limited" | "failed" | "suspended";
  reason?: string;
  modelRequests: number;
  checkpoint?: ApprovalCheckpoint;
}

export interface RunEndRecord {
  type: "run-end";
  result: RunResult;
}

export type BudgetRecord = BudgetReservationRecord | BudgetSettlementRecord;

export type SessionRecord =
  | SessionHeaderV4
  | ConfigurationRecord
  | BlobRecord
  | RunStartRecord
  | SupplementRecord
  | MessageRecord
  | RequestRecord
  | AuxResponseRecord
  | CompactionRecord
  | CheckpointRecord
  | BudgetRecord
  | PluginEventRecord
  | RunEndRecord;

// === 7. 核心运行时服务合同与 Tokens ===

export interface Store {
  load(): Promise<SessionRecord[]>;
  append(record: SessionRecord, options?: { sync?: boolean }): Promise<void>;
  close(): Promise<void>;
}

export interface Session {
  readonly header: SessionHeaderV4;
  readonly writable: boolean;
  readonly cursor: number;
  readonly projectionVersion?: number;
  latestConfiguration(): ConfigurationRecord | undefined;
  configuration(revision: number): ConfigurationRecord | undefined;
  configure(input: Omit<ConfigurationRecord, "type" | "revision">): Promise<ConfigurationRecord>;
  snapshot(): ConversationMessage[];
  activeContext(): ConversationMessage[];
  latestCompaction(): CompactionRecord | undefined;
  records(): SessionRecord[];
  resolveRequestMessages(request: RequestRecord): Message[];
  startRun(input: Omit<RunStartRecord, "type" | "timestamp">): Promise<RunStartRecord>;
  appendSupplement(runId: string, text: string, inputId?: string): Promise<SupplementRecord>;
  pendingSupplements(): SupplementRecord[];
  appendMessage(runId: string, message: ConversationMessage, supplementId?: string): Promise<MessageRecord>;
  appendRequest(input: Omit<RequestRecord, "type" | "timestamp" | "messageHashes"> & { messages: Message[] }): Promise<RequestRecord>;
  appendAuxResponse(input: Omit<AuxResponseRecord, "type" | "timestamp">): Promise<AuxResponseRecord>;
  appendCompaction(input: Omit<CompactionRecord, "type">): Promise<CompactionRecord>;
  appendCheckpoint(input: Omit<CheckpointRecord, "type">): Promise<CheckpointRecord>;
  pendingCheckpoints(): ApprovalCheckpoint[];
  interruptedToolBatch(): { runId: string; calls: ToolCallBlock[]; resolution?: CheckpointRecord } | undefined;
  appendBudget(record: BudgetRecord): Promise<BudgetRecord>;
  appendPluginEvent(input: Omit<PluginEventRecord, "type" | "timestamp">): Promise<PluginEventRecord>;
  endRun(result: RunResult): Promise<RunEndRecord>;
  lastRequest(): RequestRecord | undefined;
}

export interface ResourceSource {
  kind: "identity" | "instructions" | "memory" | "episode" | "skill" | "fixed";
  path: string;
  hash: string;
}

export interface SkillIndexEntry {
  name: string;
  description: string;
  path: string;
  source: "user" | "project" | "explicit" | "fixed";
  shadowed?: string[];
  bodyHash?: string;
}

export interface ResourceStatus {
  projectRoot: string;
  memory: "off" | "read" | "project";
  sources: ResourceSource[];
  skills: SkillIndexEntry[];
  diagnostics: { path: string; message: string }[];
}

export interface ResourceSnapshot extends ResourceStatus {
  staticInstructions: string;
  tailObservations: TailObservation[];
}

export interface FixedResourceProvider {
  readonly owner: string;
  provide(signal: AbortSignal): Promise<{
    sources?: ResourceSource[];
    skills?: SkillIndexEntry[];
    staticInstructions?: string;
    tailObservations?: TailObservation[];
    readOverride?: (path: string, signal: AbortSignal) => Promise<{ text: string; hash: string } | undefined>;
  }>;
}

export interface ResourceService {
  snapshot(signal: AbortSignal): Promise<ResourceSnapshot>;
  inspect(): ResourceSnapshot;
  registerProvider(provider: FixedResourceProvider): Dispose;
  readInstructions(path: string, signal: AbortSignal): Promise<{ sources: ResourceSource[] }>;
  readOverride(path: string, signal: AbortSignal): Promise<{ text: string; hash: string } | undefined>;
}

export interface ContextStatus {
  rawMessages: number;
  activeMessages: number;
  estimatedTokens: number;
  contextWindow: number;
  inputBudget: number;
  projectionVersion: number;
  compaction?: CompactionRecord;
  resources?: ResourceStatus;
}

export interface ContextService {
  prepare(input: {
    scope: RunScope;
    configuration: ConfigurationRecord;
    role?: ModelRole;
    force?: boolean;
    reason?: CompactionRecord["reason"];
    instructions?: string;
    rejectedSupplementIds?: readonly string[];
    /** 组装请求尾部时读取，压缩与其他嵌套调用可能已经消耗额度。 */
    remainingRequests?(): number | undefined;
    /** 运行循环临时追加的尾部观察（不改动静态前缀与已提交历史）。 */
    extraTailObservations?: readonly TailObservation[];
    requestCompact(
      messages: Message[],
      maxOutputTokens: number,
    ): Promise<{ callId: string; response: AssistantMessage }>;
  }): Promise<ContextAssembly>;
  assertFits(messages: Message[], configuration?: ConfigurationRecord, role?: ModelRole): void;
  inspect(configuration: ConfigurationRecord, role?: ModelRole): ContextStatus;
}

export interface ToolBatchOutcome {
  status: "completed" | "suspended";
  checkpoint?: ApprovalCheckpoint;
}

export interface ToolExecutor {
  executeBatch(
    calls: readonly ToolCallBlock[],
    options: {
      cwd: string;
      scope: RunScope;
      startIndex?: number;
      approvedCheckpoint?: ApprovalCheckpoint;
      approvedCheckpoints?: readonly ApprovalCheckpoint[];
      toolTimeoutMs?: number;
      notice: (owner: string, text: string) => Awaitable<void>;
      commit: (result: ToolResultMessage) => Promise<void>;
      onSuspend?: (checkpoint: ApprovalCheckpoint) => Promise<void>;
    },
  ): Promise<ToolBatchOutcome>;
  rejectTool(
    call: ToolCallBlock,
    options: {
      cwd: string;
      scope: RunScope;
      blockedBy: string;
      reason: string;
      commit: (result: ToolResultMessage) => Promise<void>;
    },
  ): Promise<void>;
}

export interface Observer {
  text(delta: string): Awaitable<void>;
  notice(owner: string, text: string): Awaitable<void>;
  message?(message: ConversationMessage): Awaitable<void>;
  end?(result: RunResult): Awaitable<void>;
}

export interface LoopRunOptions {
  signal?: AbortSignal;
  /** 外部输入的稳定标识，与首次接收该输入的记录一起持久化。 */
  inputId?: string;
  parentRunId?: string;
  rootTaskId?: string;
  ledger?: BudgetLedger;
  kind?: RunStartRecord["kind"];
  resumeCheckpoint?: {
    checkpointId: string;
    decision: "approved" | "rejected";
    reason?: string;
    decidedBy?: string;
  };
}

export interface LoopService {
  run(input: string, observe: Observer, options?: LoopRunOptions): Promise<RunResult>;
  supplement(input: string, inputId?: string): Promise<SupplementRecord>;
  compact(instructions: string, observe: Observer, options?: Pick<LoopRunOptions, "signal" | "ledger">): Promise<RunResult>;
  resumeCheckpoint(
    checkpointId: string,
    decision: "approved" | "rejected",
    observe: Observer,
    meta?: { reason?: string; decidedBy?: string; inputId?: string; signal?: AbortSignal; ledger?: BudgetLedger },
  ): Promise<RunResult>;
  inspect(): {
    configuration: ConfigurationRecord;
    lastRequest?: RequestRecord;
    requestConfiguration?: ConfigurationRecord;
    context: ContextStatus;
    pendingSupplements: SupplementRecord[];
    pendingCheckpoints: ApprovalCheckpoint[];
  };
  cancel(reason?: Error): void;
  close(): Promise<void>;
}

export interface SlashCommandContext {
  args: string;
  session: Session;
  loop: LoopService;
  write(text: string): Awaitable<void>;
}

export interface SlashCommand {
  name: string;
  description: string;
  run(ctx: SlashCommandContext): Awaitable<void>;
}

export interface CommandRegistry {
  register(owner: string, command: SlashCommand): Dispose;
  get(name: string): SlashCommand | undefined;
  list(): SlashCommand[];
}

export interface CliService {
  run(prompt: string): Promise<RunResult>;
  interact(): Promise<number>;
  interrupt(signal: "SIGINT" | "SIGTERM"): void;
}

export const StoreToken = token<Store>("Store");
export const SessionToken = token<Session>("Session");
export const ExecutionEnvironmentToken = token<ExecutionEnvironment>("ExecutionEnvironment");
export const BudgetLedgerToken = token<BudgetLedger>("BudgetLedger");
export const ModelToken = token<ModelService>("Model");
export const ContextToken = token<ContextService>("Context");
export const ResourcesToken = token<ResourceService>("Resources");
export const HooksToken = token<HookRegistry>("Hooks");
export const ToolsToken = token<ToolRegistry>("Tools");
export const ExecutorToken = token<ToolExecutor>("Executor");
export const LoopToken = token<LoopService>("Loop");
export const CommandsToken = token<CommandRegistry>("Commands");
export const CliToken = token<CliService>("CLI");
