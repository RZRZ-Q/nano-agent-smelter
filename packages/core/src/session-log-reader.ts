import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import type { SessionRecord, RunResult, RunStartRecord, SessionHeaderV4 } from "./contracts.js";
import { parseSessionLogV4 } from "./session-log.js";

export type LegacySessionHeader = {
  type: "session";
  sessionId: string;
  createdAt: string;
  cwd: string;
} & ({ version: 1 | 3 } | { version: 2; profile: "source-report-v1" });

export type LegacySessionRecord = Record<string, unknown> & { type: string };

export interface RunSummary {
  runId: string;
  kind: RunStartRecord["kind"] | "evolution";
  configuration: number;
  requests: number;
  ended: boolean;
  status: RunResult["status"] | "open";
}

export interface LegacySessionLog {
  version: 1 | 2 | 3;
  header: LegacySessionHeader;
  records: LegacySessionRecord[];
  runs: RunSummary[];
  isLegacy: true;
}

export interface SessionLogV4 {
  version: 4;
  header: SessionHeaderV4;
  records: SessionRecord[];
  runs: RunSummary[];
  isLegacy: false;
}

export type SessionLog = LegacySessionLog | SessionLogV4;

// 冻结的旧版格式只用于校验和检查，不参与 v4 写入或运行。
type AssistantMessage = {
  role: "assistant";
  stopReason: string;
  content: { type: string; text?: string }[];
};
type ConversationMessage = AssistantMessage | { role: "user" | "toolResult" };
type CompactResponseRecord = { response?: AssistantMessage };
type EvolutionResponseRecord = CompactResponseRecord;

interface EvolutionReference { id: string; path: string; hash: string; name: string; description: string }
interface PluginEvolutionPolicy {
  profile: "write-notice-v1"; name: "show-write-path"; nodeVersion: string;
  commands: { argv: string[]; timeoutMs: number }[];
  inputs: { path: string; hash: string }[];
  hostInputs: { path: string; hash: string }[];
}
interface PluginEvolutionReference {
  kind: "plugin"; id: string; path: string; hash: string; name: "show-write-path";
  profile: "write-notice-v1"; policyHash: string; trustId: string;
}

interface RouteReference {
  id: string; path: string; policyHash: string;
  profile: { id: string; hash: string };
}
interface TaskBudget {
  provider: "deepseek" | "xiaomi-token-plan-cn"; model: "deepseek-flash" | "mimo-v2.6-flash"; thinking: "off";
  maxRequests: number; maxUsd: number; maxOutputTokens: number;
  rates: { input: number; cacheRead: number; output: number };
  rateSource: string; verifiedAt: string;
}
type ForgeConfiguration = {
  path: string; hash: string; target: string; objective: string;
  commands: { argv: string[]; timeoutMs: number }[];
  inputs: { path: string; hash: string }[];
} & ({ kind?: "skill"; active: EvolutionReference } |
  { kind: "plugin"; policy: PluginEvolutionPolicy; active: PluginEvolutionReference });

interface SupplementRecord { type: "supplement"; id: string; runId: string; text: string; timestamp: number }
interface MessageRecord { type: "message"; runId: string; message: ConversationMessage; supplementId?: string }
interface RequestRecord {
  type: "request"; runId: string; index: number; configuration: number;
  purpose?: "plan" | "analyze" | "compact" | "evolution"; stepId?: string; reservationUsd?: number;
  supplementIds?: string[];
}
interface RequestReference { runId: string; index: number }
interface BudgetReservationRecord {
  type: "budget-reservation"; request: RequestReference;
  inputTokens: number; outputTokens: number; usd: number;
}
interface BudgetSettlementRecord {
  type: "budget-settlement"; request: RequestReference;
  usage: { input: number; cacheRead: number; output: number }; usd: number; apiUsd?: number;
}

interface CompactionRecord {
  type: "compaction"; runId: string; request: RequestReference; previous?: RequestReference;
  fromMessage: number; firstRetainedMessage: number; preservedUserMessage?: number;
  preservedUserMessages?: number[];
  summary: string; reason: "auto" | "manual"; tokensBefore: number; tokensAfter: number; timestamp: number;
}

interface ReportContent {
  title: string;
  findings: { text: string; requirementIds?: string[]; citations: { sourceId: string; startLine: number; endLine: number }[] }[];
}
interface SourceData {
  kind: "source"; id: string; label: string; path: string; hash: string; startLine: number; text: string;
  allowedSinks: string[]; allowedProcessors: string[];
}
interface AnalysisData {
  kind: "analysis"; id: string; stepId: string; parents: string[]; sources: string[];
  allowedSinks: string[]; allowedProcessors: string[]; report: ReportContent;
  request: { runId: string; index: number };
}
interface ReportIntentData {
  kind: "report-intent"; stepId: string; sink: string; path: string; hash: string; text: string; value: string;
}

/** 补充要求不另起用户回合；尚未进入业务请求的旧补充也继续保留原文。 */
function protectedUserMessages(records: readonly LegacySessionRecord[]): { goal: number; supplements: number[] } {
  const messages: MessageRecord[] = [];
  const pending = new Set<string>();
  for (const record of records) {
    if (record.type === "message") messages.push(record as unknown as MessageRecord);
    if (record.type === "supplement") pending.add(record.id as string);
    if (record.type === "request" && record.purpose === undefined) {
      for (const id of (record.supplementIds as string[] | undefined) ?? []) pending.delete(id);
    }
  }
  let goal = -1;
  messages.forEach((record, index) => {
    if (record.message.role === "user" && record.supplementId === undefined) goal = index;
  });
  const runId = messages[goal]?.runId;
  return { goal, supplements: messages.flatMap((record, index) => record.supplementId !== undefined &&
    (record.runId === runId || pending.has(record.supplementId)) ? [index] : []) };
}

/** 原始消息下标；assistant 工具调用及其连续结果属于同一个批次。 */
function historyCutPoints(messages: readonly ConversationMessage[]): number[] {
  const points = [0];
  for (let index = 0; index < messages.length;) {
    const item = messages[index++];
    if (item.role === "assistant" && item.content.some(block => block.type === "toolCall")) {
      while (index < messages.length && messages[index].role === "toolResult") index++;
    }
    points.push(index);
  }
  return points;
}

function parseTaskBudget(value: unknown): TaskBudget {
  const positive = (item: unknown): item is number => typeof item === "number" && Number.isFinite(item) && item > 0;
  if (!object(value) || Object.keys(value).some(key => ![
    "provider", "model", "thinking", "maxRequests", "maxUsd", "maxOutputTokens", "rates", "rateSource", "verifiedAt",
  ].includes(key)) || !((value.provider === "deepseek" && value.model === "deepseek-flash")
      || (value.provider === "xiaomi-token-plan-cn" && value.model === "mimo-v2.6-flash")) || value.thinking !== "off"
    || !positiveInteger(value.maxRequests) || !positive(value.maxUsd) || !positiveInteger(value.maxOutputTokens)
    || !object(value.rates) || Object.keys(value.rates).some(key => !["input", "cacheRead", "output"].includes(key))
    || !positive(value.rates.input) || !positive(value.rates.cacheRead) || !positive(value.rates.output)
    || value.rates.cacheRead > value.rates.input
    || typeof value.rateSource !== "string" || !value.rateSource.trim()
    || typeof value.verifiedAt !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.verifiedAt)
    || !Number.isFinite(Date.parse(value.verifiedAt))) {
    throw new Error("任务预算须为固定 deepseek/deepseek-flash/off 或 xiaomi-token-plan-cn/mimo-v2.6-flash/off、正数总额度/费率、正整数请求/输出上限及费率来源/核定日期；不接受未知字段");
  }
  return { provider: value.provider, model: value.model, thinking: value.thinking,
    maxRequests: value.maxRequests, maxUsd: value.maxUsd, maxOutputTokens: value.maxOutputTokens,
    rates: { input: value.rates.input, cacheRead: value.rates.cacheRead, output: value.rates.output },
    rateSource: value.rateSource, verifiedAt: value.verifiedAt };
}

function budgetCost(budget: TaskBudget, usage: BudgetSettlementRecord["usage"]): number {
  return (usage.input * budget.rates.input + usage.cacheRead * budget.rates.cacheRead + usage.output * budget.rates.output) / 1_000_000;
}

function taskBudgetState(records: readonly LegacySessionRecord[], budget: TaskBudget) {
  const reservations = new Map<string, BudgetReservationRecord>();
  const settlements = new Map<string, BudgetSettlementRecord>();
  const key = (record: BudgetReservationRecord | BudgetSettlementRecord) => JSON.stringify([record.request.runId, record.request.index]);
  for (const record of records) {
    if (record.type === "budget-reservation") reservations.set(key(record as unknown as BudgetReservationRecord), record as unknown as BudgetReservationRecord);
    if (record.type === "budget-settlement") settlements.set(key(record as unknown as BudgetSettlementRecord), record as unknown as BudgetSettlementRecord);
  }
  let reservedUsd = 0, settledUsd = 0, pending = 0, overrun = false;
  for (const [id, reservation] of reservations) {
    const settlement = settlements.get(id);
    if (settlement) {
      settledUsd += settlement.usd;
      overrun ||= settlement.usd > reservation.usd || settlement.usage.output > reservation.outputTokens
        || settlement.usage.input + settlement.usage.cacheRead > reservation.inputTokens;
    } else { pending++; reservedUsd += reservation.usd; }
  }
  const occupiedUsd = reservedUsd + settledUsd;
  return { requests: reservations.size, pending, reservedUsd, settledUsd, occupiedUsd,
    overrun: overrun || occupiedUsd > budget.maxUsd };
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function name(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isRouteReference(value: unknown): value is RouteReference {
  return object(value) && name(value.id) && name(value.path) &&
    typeof value.policyHash === "string" && /^[0-9a-f]{64}$/.test(value.policyHash) &&
    object(value.profile) && name(value.profile.id) &&
    typeof value.profile.hash === "string" && /^[0-9a-f]{64}$/.test(value.profile.hash);
}

function isEvolutionReferences(value: unknown): value is EvolutionReference[] {
  return Array.isArray(value) && value.length > 0 && value.every(item => object(item) && item.kind === undefined && name(item.id) && name(item.path)
    && typeof item.hash === "string" && /^[0-9a-f]{64}$/.test(item.hash) && name(item.name) && name(item.description))
    && new Set(value.map(item => item.name)).size === value.length;
}

function commands(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.every(command => object(command) &&
      Array.isArray(command.argv) && command.argv.length > 0 && command.argv.every(arg => typeof arg === "string") &&
      command.argv[0].trim().length > 0 && number(command.timeoutMs) && command.timeoutMs > 0 && command.timeoutMs <= 2147483647);
}

function inputs(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.every(input => object(input) && name(input.path) &&
    typeof input.hash === "string" && /^[0-9a-f]{64}$/.test(input.hash));
}

function isPluginEvolutionPolicy(value: unknown): value is PluginEvolutionPolicy {
  return object(value) && value.profile === "write-notice-v1" && value.name === "show-write-path" && name(value.nodeVersion) &&
    commands(value.commands) && inputs(value.inputs) && inputs(value.hostInputs);
}

function isPluginEvolutionReference(value: unknown): value is PluginEvolutionReference {
  return object(value) && value.kind === "plugin" && name(value.id) && name(value.path) &&
    value.name === "show-write-path" && value.profile === "write-notice-v1" && name(value.trustId) &&
    typeof value.hash === "string" && /^[0-9a-f]{64}$/.test(value.hash) &&
    typeof value.policyHash === "string" && /^[0-9a-f]{64}$/.test(value.policyHash);
}

function isForgeConfiguration(value: unknown): value is ForgeConfiguration {
  return object(value) && name(value.path) && name(value.target) && name(value.objective) && value.objective.trim().length > 0 &&
    typeof value.hash === "string" && /^[0-9a-f]{64}$/.test(value.hash) && commands(value.commands) && inputs(value.inputs) &&
    (value.kind === "plugin" ? isPluginEvolutionPolicy(value.policy) && isPluginEvolutionReference(value.active) &&
      JSON.stringify(value.commands) === JSON.stringify(value.policy.commands) && JSON.stringify(value.inputs) === JSON.stringify(value.policy.inputs) :
      (value.kind === undefined || value.kind === "skill") && isEvolutionReferences([value.active]));
}

function number(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function names(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(name) && new Set(value).size === value.length;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function reference(value: unknown): value is { runId: string; index: number } {
  return object(value) && name(value.runId) && positiveInteger(value.index);
}

function report(value: unknown, allowEmpty: boolean): value is ReportContent {
  return object(value) && typeof value.title === "string" && Array.isArray(value.findings) &&
    (allowEmpty || value.findings.length > 0) && value.findings.every((finding) =>
    object(finding) && typeof finding.text === "string" &&
    (finding.requirementIds === undefined || (names(finding.requirementIds) && finding.requirementIds.length > 0 && finding.requirementIds.length <= 16 &&
      finding.requirementIds.every(id => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id)))) &&
    Array.isArray(finding.citations) && finding.citations.every((citation) =>
      object(citation) && name(citation.sourceId) && positiveInteger(citation.startLine) &&
      positiveInteger(citation.endLine) && citation.endLine >= citation.startLine));
}

function tool(value: unknown): boolean {
  return object(value) && name(value.name) && typeof value.description === "string" && object(value.parameters);
}

function usage(value: unknown): boolean {
  return object(value) && ["input", "output", "cacheRead", "cacheWrite", "totalTokens"].every((key) => number(value[key])) &&
    object(value.cost) && ["input", "output", "cacheRead", "cacheWrite", "total"].every((key) => number((value.cost as Record<string, unknown>)[key]));
}

function metering(value: unknown): boolean {
  if (value === undefined) return true; // 旧日志和替换 Model 可以没有计量来源，汇总时明确未知。
  return object(value) && ["reported", "unknown"].includes(value.tokens as string) &&
    ["api-reported", "catalog-estimate", "unknown"].includes(value.cost as string) &&
    (value.cost === "unknown" ? value.totalCost === undefined : number(value.totalCost) && value.totalCost >= 0) &&
    (value.source === undefined || typeof value.source === "string") &&
    (value.upstream === undefined || typeof value.upstream === "string");
}

function block(value: unknown, role: unknown): boolean {
  if (!object(value)) return false;
  if (value.type === "text") return typeof value.text === "string";
  if (value.type === "image" && (role === "user" || role === "toolResult")) {
    return typeof value.data === "string" && typeof value.mimeType === "string";
  }
  if (role === "assistant") {
    if (value.type === "thinking") return typeof value.thinking === "string";
    if (value.type === "toolCall") return name(value.id) && name(value.name) && object(value.arguments);
  }
  return false;
}

function message(value: unknown, allowSystem = false): boolean {
  if (!object(value) || !number(value.timestamp)) return false;
  const { role, content } = value;
  if (role === "system" || role === "user") {
    if (!(typeof content === "string" || (Array.isArray(content) && content.every((item) => block(item, role))))) return false;
    if (role === "user") return true;
    return allowSystem &&
      (value.toolsAdded === undefined || (Array.isArray(value.toolsAdded) && value.toolsAdded.every(tool))) &&
      (value.toolsRemoved === undefined || (Array.isArray(value.toolsRemoved) && value.toolsRemoved.every((item) => object(item) && name(item.name)))) &&
      (value.sections === undefined || (object(value.sections) && Object.values(value.sections).every((item) => item === null || typeof item === "string")));
  }
  if (!Array.isArray(content) || !content.every((item) => block(item, role))) return false;
  if (role === "assistant") {
    return name(value.api) && name(value.provider) && name(value.model) && usage(value.usage) && metering(value.metering) &&
      ["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"].includes(value.stopReason as string);
  }
  return role === "toolResult" && name(value.toolCallId) && name(value.toolName) && typeof value.isError === "boolean";
}

export function parseLegacySessionLog(text: string, path = "旧版会话日志"): LegacySessionLog {
  let line = 1;
  function require(condition: unknown, reason: string): asserts condition {
    if (!condition) throw new Error(`${path}:${line}: ${reason}`);
  }
  require(text.length > 0, "会话文件为空，初始化不完整");
  const lines = text.split("\n");
  line = lines.length;
  require(text.endsWith("\n"), "缺少行末换行，不能追加不完整记录");
  lines.pop();
  const records: LegacySessionRecord[] = [];
  let header: LegacySessionHeader | undefined;
  let revision = 0;
  let restricted = false;
  let managed = false;
  let sourceReport: { manifestHash: string; processor: string; planFormat?: string } | undefined;
  let evolution: EvolutionReference[] | undefined;
  let forge: ForgeConfiguration | undefined;
  let taskBudget: TaskBudget | undefined;
  const reservations = new Map<string, BudgetReservationRecord>();
  const settlements = new Set<string>();
  const runs = new Map<string, RunSummary & { messages: number }>();
  const requests = new Map<string, RequestRecord>();
  const compactResponses = new Map<string, CompactResponseRecord>();
  const evolutionFeedback = new Set<string>();
  const feedbackSources = new Set<string>();
  const evolutionResponses = new Map<string, EvolutionResponseRecord>();
  const evolutionResults = new Set<string>();
  const supplements = new Map<string, SupplementRecord>();
  const materializedSupplements = new Set<string>();
  const consumedSupplements = new Set<string>();
  const rawMessages: ConversationMessage[] = [];
  let compaction: CompactionRecord | undefined;
  const values = new Map<string, SourceData | AnalysisData>();
  const intents = new Map<string, ReportIntentData>();
  const results = new Set<string>();
  const requestKey = (ref: { runId: string; index: number }) => JSON.stringify([ref.runId, ref.index]);
  function activeRun(runId: unknown) {
    require(name(runId), "runId 必须是非空字符串");
    const run = runs.get(runId);
    require(run, `run ${runId} 尚未由 ${managed ? "run-start" : "user message"} 建立`);
    require(!run.ended, `run ${runId} 已结束，不能再追加记录`);
    require(run.configuration === revision, `配置已改变，不能继续旧 run ${runId}`);
    return run;
  }

  for (let index = 0; index < lines.length; index++) {
    line = index + 1;
    require(lines[index].trim().length > 0, "JSONL 不允许空行");
    let record: unknown;
    try {
      record = JSON.parse(lines[index], (_key, value) => {
        if (typeof value === "number" && !Number.isFinite(value)) throw new Error("数字超出有限数值范围");
        return value;
      });
    } catch (error) {
      throw new Error(`${path}:${line}: JSON 无效：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    require(object(record), "每行必须是记录对象");
    require(name(record.type), "记录 type 必须是非空字符串");
    if (index === 0) {
      require(record.type === "session", "首条记录必须是 session header");
      require(record.version === 1 || record.version === 3 || (record.version === 2 && record.profile === "source-report-v1"), "不支持的 session version/profile");
      require(record.version === 2 || record.profile === undefined, "普通 version 1/3 不能包含受限 profile");
      require(name(record.sessionId) && name(record.createdAt) && name(record.cwd), "session header 缺少 sessionId、createdAt 或 cwd 字符串");
      header = record as unknown as LegacySessionHeader;
      restricted = record.version === 2;
      managed = record.version === 3;
    } else if (record.type === "configuration") {
      require(record.revision === revision + 1, "configuration revision 必须从 1 连续递增");
      require(object(record.model) && name(record.model.provider) && name(record.model.id), "configuration.model 必须包含 provider 与 id 字符串");
      require(record.model.thinking === undefined || ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(record.model.thinking as string), "configuration.model.thinking 无效");
      require(typeof record.systemPrompt === "string", "configuration.systemPrompt 必须是字符串");
      require(Array.isArray(record.sources) && record.sources.every((item) => object(item) && typeof item.kind === "string" && typeof item.path === "string"), "configuration.sources 必须包含 kind/path 字符串");
      require(Array.isArray(record.tools) && record.tools.every(tool), "configuration.tools 的工具声明无效");
      require(Array.isArray(record.plugins) && record.plugins.every((item) => object(item) && name(item.name) && typeof item.source === "string"), "configuration.plugins 必须包含 name/source 字符串");
      require(record.route === undefined || managed, "configuration.route 仅允许用于普通 v3 会话");
      require(record.route === undefined || isRouteReference(record.route), "configuration.route 必须包含非空 id/path、policyHash 与 profile.id/hash；hash 必须为 64 位小写十六进制");
      require(record.evolution === undefined || (managed && isEvolutionReferences(record.evolution)), "configuration.evolution 仅允许普通v3的非空版本引用数组，须有id/path/name/description和64位hash，名称不能重复");
      require(revision === 0 || JSON.stringify(record.evolution) === JSON.stringify(evolution), "会话的演化版本已固定，改选或移除请新建会话");
      evolution = record.evolution;
      let configuredBudget: TaskBudget | undefined;
      if (record.taskBudget !== undefined) {
        require(managed, "configuration.taskBudget 仅允许普通 v3 会话");
        try { configuredBudget = parseTaskBudget(record.taskBudget); }
        catch (error) { require(false, `configuration.taskBudget 无效：${error instanceof Error ? error.message : String(error)}`); }
        require(record.model.provider === configuredBudget.provider && record.model.id === configuredBudget.model && record.model.thinking === configuredBudget.thinking,
          "configuration.taskBudget 的模型与 thinking 已固定");
        require(record.plugins.some(item => object(item) && item.name === "model-pi" && item.source === "builtin:model-pi"),
          "configuration.taskBudget 需要内置 model-pi");
      }
      require(revision === 0 || JSON.stringify(configuredBudget) === JSON.stringify(taskBudget), "会话任务预算已固定，新增、移除或修改请新建会话");
      taskBudget = configuredBudget;
      require(record.forge === undefined || (managed && taskBudget && isForgeConfiguration(record.forge)),
        "configuration.forge 需要普通 v3 的任务预算及有效固定配置");
      require(revision === 0 || JSON.stringify(record.forge) === JSON.stringify(forge), "会话的 forge 配置已固定，新增、移除或修改请新建会话");
      const configuredForge = record.forge as ForgeConfiguration | undefined;
      if (configuredForge !== undefined) {
        if (configuredForge.kind === "plugin") {
          const plugins = record.plugins.filter(item => object(item) && item.name === configuredForge.active.name);
          require(plugins.length === 1 && object(plugins[0]) && plugins[0].source === configuredForge.active.path,
            "configuration.forge.active 必须对应唯一同名、同来源的受管理插件");
        } else {
          require(evolution?.some(item => JSON.stringify(item) === JSON.stringify(configuredForge.active)),
            "configuration.forge.active 必须包含在固定 evolution 引用中");
        }
      }
      forge = configuredForge;
      require(record.limits === undefined || (object(record.limits) && Object.entries(record.limits).every(([key, value]) =>
        ["maxRequests", "maxOutputTokens", "timeoutMs", "toolTimeoutMs", ...(managed ? ["contextWindow"] : [])].includes(key) &&
        typeof value === "number" && Number.isSafeInteger(value) && value > 0)), "configuration.limits 必须包含正整数限制");
      if (restricted) {
        require(object(record.sourceReport) && name(record.sourceReport.manifestHash) && name(record.sourceReport.processor), "受限 configuration.sourceReport 必须包含 manifestHash 与 processor");
        require(record.sourceReport.planFormat === undefined || record.sourceReport.planFormat === "submit-plan-v1"
          || record.sourceReport.planFormat === "submit-plan-v2" || record.sourceReport.planFormat === "fixed-plan-v1", "sourceReport.planFormat 无效");
        require(!sourceReport || (record.sourceReport.manifestHash === sourceReport.manifestHash && record.sourceReport.processor === sourceReport.processor
          && record.sourceReport.planFormat === sourceReport.planFormat), "sourceReport 授权配置改变，必须新建会话");
        sourceReport = { manifestHash: record.sourceReport.manifestHash, processor: record.sourceReport.processor, planFormat: record.sourceReport.planFormat };
      } else {
        require(record.sourceReport === undefined, "sourceReport 配置仅允许用于受限 v2 会话");
      }
      revision++;
    } else {
      require(revision > 0, "缺少 configuration，初始化不完整");
      if (record.type === "run-start") {
        require(managed, "run-start 仅允许用于普通 v3 会话");
        require(name(record.runId) && !runs.has(record.runId), "run-start.runId 必须唯一且非空");
        require(record.kind === "task" || record.kind === "manual-compact" || record.kind === "evolution", "run-start.kind 无效");
        require(record.kind !== "evolution" || forge, "evolution run 需要固定 forge 配置");
        runs.set(record.runId, { runId: record.runId, configuration: revision, requests: 0, ended: false, status: "open", kind: record.kind, messages: 0 });
      } else if (record.type === "supplement") {
        require(managed, "supplement 仅允许用于普通 v3 会话");
        const run = activeRun(record.runId);
        require(run.kind === "task", "supplement 仅允许接收到 active task run");
        require(name(record.id) && !supplements.has(record.id), "supplement.id 必须唯一且非空");
        require(typeof record.text === "string" && record.text.trim().length > 0, "supplement.text 必须是非空白原文");
        require(number(record.timestamp) && record.timestamp >= 0, "supplement.timestamp 必须是非负有限数值");
        supplements.set(record.id, record as unknown as SupplementRecord);
      } else if (record.type === "message") {
        require(name(record.runId), "message.runId 必须是非空字符串");
        require(message(record.message), "message 必须是合法 conversation 消息，不能包含 system");
        if (!managed && !runs.has(record.runId)) {
          require((record.message as Record<string, unknown>).role === "user", "run 首条 message 必须是 user");
          runs.set(record.runId, { runId: record.runId, configuration: revision, requests: 0, ended: false, status: "open", kind: "task", messages: 0 });
        }
        const run = activeRun(record.runId);
        require(!managed || run.kind === "task", "manual-compact / evolution run 不能追加 conversation 消息");
        require(run.messages > 0 || (record.message as Record<string, unknown>).role === "user", "run 首条 message 必须是 user");
        if (record.supplementId !== undefined) {
          require(managed && name(record.supplementId), "message.supplementId 仅允许普通 v3 的非空 id");
          const supplement = supplements.get(record.supplementId);
          require(supplement && !materializedSupplements.has(record.supplementId), "message.supplementId 必须引用已有且未物化的补充");
          require(run.messages > 0, "物化补充前必须先保存本 run 原始 user 目标");
          require(object(record.message) && record.message.role === "user" && record.message.content === supplement.text,
            "补充消息必须为对应接收原文的 user 消息");
          materializedSupplements.add(record.supplementId);
        }
        run.messages++;
        rawMessages.push(record.message as unknown as ConversationMessage);
      } else if (record.type === "request") {
        const run = activeRun(record.runId);
        require(record.index === run.requests + 1, "request.index 必须在同一 run 中从 1 连续递增");
        require(record.configuration === revision, "request.configuration 必须引用当前已有配置");
        require(record.purpose === undefined || record.purpose === "plan" || record.purpose === "analyze" ||
          (managed && (record.purpose === "compact" || record.purpose === "evolution")), "request.purpose 无效");
        require(run.kind !== "manual-compact" || record.purpose === "compact", "manual-compact run 只能发出 compact 请求");
        require((run.kind === "evolution") === (record.purpose === "evolution"), "evolution request 必须对应 evolution run");
        require(run.kind !== "evolution" || (evolutionFeedback.has(record.runId as string) && run.requests === 0),
          "evolution 请求必须先保存 feedback，且每个 run 最多一个候选请求");
        require(!managed || run.kind !== "task" || run.messages > 0, "task 请求之前必须保存 user message");
        require(record.stepId === undefined || name(record.stepId), "request.stepId 必须是非空字符串");
        require(sourceReport?.planFormat !== "fixed-plan-v1" || (record.purpose === "analyze" && name(record.stepId)),
          "fixed-plan-v1 request 只能是带 stepId 的 analyze");
        require(record.reservationUsd === undefined || (number(record.reservationUsd) && record.reservationUsd >= 0), "request.reservationUsd 必须是非负有限数值");
        require(Array.isArray(record.contextHooks) && record.contextHooks.every((item) => typeof item === "string"), "request.contextHooks 必须是字符串数组");
        require(record.contextNotes === undefined || (Array.isArray(record.contextNotes) && record.contextNotes.every((item) =>
          object(item) && name(item.owner) && object(item.data))), "request.contextNotes 必须包含 owner 与 data 对象");
        require(Array.isArray(record.messages) && record.messages.length > 0 &&
          object(record.messages[0]) && record.messages[0].role === "system" && message(record.messages[0], true) &&
          record.messages.slice(1).every((item) => message(item)), "request.messages 必须以合法 system 消息开头，之后只能是 conversation 消息");
        require(run.kind !== "evolution" || (record.messages[0].toolsAdded === undefined ||
          (Array.isArray(record.messages[0].toolsAdded) && record.messages[0].toolsAdded.length === 0)), "evolution 请求不允许提供工具");
        if (record.supplementIds !== undefined) {
          require(managed && run.kind === "task" && record.purpose === undefined,
            "request.supplementIds 仅允许普通 v3 task 请求，摘要不能消费补充");
          require(names(record.supplementIds), "request.supplementIds 必须是无重复的非空字符串数组");
          const pending = [...supplements.values()].filter(item => !consumedSupplements.has(item.id));
          require(record.supplementIds.every((id, index) => pending[index]?.id === id),
            "request.supplementIds 必须按接收顺序引用尚未消费的补充");
          let position = 1;
          for (const id of record.supplementIds) {
            require(materializedSupplements.has(id), "request.supplementIds 只能引用已物化的补充");
            const text = supplements.get(id)!.text;
            const found = record.messages.findIndex((item, index) => index >= position && object(item) && item.role === "user" && item.content === text);
            require(found >= position, "request.messages 必须按顺序包含每条所引用补充的 user 原文");
            position = found + 1;
            consumedSupplements.add(id);
          }
        }
        run.requests++;
        requests.set(requestKey({ runId: record.runId as string, index: record.index as number }), record as unknown as RequestRecord);
      } else if (record.type === "evolution-feedback") {
        require(managed && forge, "evolution-feedback 需要普通 v3 的固定 forge 配置");
        const run = activeRun(record.runId);
        require(run.kind === "evolution" && !evolutionFeedback.has(record.runId as string) && run.requests === 0,
          "evolution-feedback 必须唯一且先于 evolution 请求");
        const source = typeof record.sourceRunId === "string" ? runs.get(record.sourceRunId) : undefined;
        require(source?.kind === "task" && source.ended && !feedbackSources.has(record.sourceRunId as string),
          "evolution-feedback 必须绑定已结束且尚未反馈的 task run");
        require(typeof record.text === "string" && record.text.trim().length > 0, "evolution-feedback.text 必须是非空白原文");
        evolutionFeedback.add(record.runId as string);
        feedbackSources.add(record.sourceRunId as string);
      } else if (record.type === "evolution-response") {
        require(managed && forge && reference(record.request), "evolution-response 需要有效请求引用及固定 forge 配置");
        activeRun(record.request.runId);
        const key = requestKey(record.request);
        require(requests.get(key)?.purpose === "evolution" && !evolutionResponses.has(key), "evolution-response 必须唯一且引用已有 evolution 请求");
        require((record.response === undefined) !== (record.error === undefined), "evolution-response 必须保存 response 或 error 之一");
        require(record.error === undefined || name(record.error), "evolution-response.error 必须是非空字符串");
        require(record.response === undefined || (object(record.response) && record.response.role === "assistant" && message(record.response)),
          "evolution-response.response 必须是合法 assistant 消息");
        evolutionResponses.set(key, record as unknown as EvolutionResponseRecord);
      } else if (record.type === "evolution-result") {
        require(managed && forge, "evolution-result 需要普通 v3 的固定 forge 配置");
        require(activeRun(record.runId).kind === "evolution" && !evolutionResults.has(record.runId as string),
          "evolution-result 必须唯一且属于当前 evolution run");
        require(["accepted", "proposed", "rejected", "unchanged", "rolled-back", "failed"].includes(record.status as string), "evolution-result.status 无效");
        require(record.status !== "proposed" || forge.kind === "plugin", "proposed 结果仅允许代码 Forge 提案");
        require(record.candidateId === undefined || name(record.candidateId), "evolution-result.candidateId 必须是非空字符串");
        require(!["accepted", "proposed", "rejected", "rolled-back"].includes(record.status as string) || name(record.candidateId),
          "采用、提案、拒绝和回退的 evolution-result 必须指定 candidateId");
        if (record.status === "accepted" || record.status === "proposed" || record.status === "unchanged") {
          const key = requestKey({ runId: record.runId as string, index: 1 });
          const response = evolutionResponses.get(key)?.response;
          require(evolutionFeedback.has(record.runId as string) && response?.stopReason === "stop" &&
            !response.content.some(block => block.type === "toolCall"), "采用、提案或无变化的 evolution-result 需要 feedback 及成功、无工具调用的生成响应");
          if (forge.kind === "plugin") {
            const budget = taskBudgetState(records, taskBudget!);
            require(reservations.has(key) && settlements.has(key) && !budget.pending && !budget.overrun,
              "代码 evolution-result 需要同一生成请求的预算预留及结算，且不能有未结算或超预留费用");
          }
        }
        require(name(record.reason), "evolution-result.reason 必须是非空字符串");
        evolutionResults.add(record.runId as string);
      } else if (record.type === "budget-reservation") {
        require(managed && taskBudget, "budget-reservation 需要普通 v3 的任务预算");
        require(reference(record.request), "budget-reservation.request 引用无效");
        const run = activeRun(record.request.runId);
        const key = requestKey(record.request);
        const last = records.filter(item => item.type === "request").at(-1);
        require(requests.has(key) && record.request.index === run.requests && last && requestKey(last as unknown as RequestReference) === key && !reservations.has(key),
          "budget-reservation 必须唯一且引用当前 run 最近已有请求");
        require(positiveInteger(record.inputTokens) && positiveInteger(record.outputTokens) && record.outputTokens <= taskBudget.maxOutputTokens,
          "budget-reservation token 必须是正整数且输出不超过预算上限");
        const expected = budgetCost(taskBudget, { input: record.inputTokens, cacheRead: 0, output: record.outputTokens });
        require(number(record.usd) && record.usd >= 0 && record.usd === expected, "budget-reservation.usd 必须匹配固定费率预留");
        const state = taskBudgetState(records, taskBudget);
        require(state.pending === 0 && !state.overrun, "任务预算有未结算请求或超预留记录，不能继续请求");
        require(state.requests < taskBudget.maxRequests && state.occupiedUsd + record.usd <= taskBudget.maxUsd, "任务总请求或美元预算不足");
        reservations.set(key, record as unknown as BudgetReservationRecord);
      } else if (record.type === "budget-settlement") {
        require(managed && taskBudget, "budget-settlement 需要普通 v3 的任务预算");
        require(reference(record.request), "budget-settlement.request 引用无效");
        const key = requestKey(record.request);
        require(reservations.has(key) && !settlements.has(key), "budget-settlement 必须唯一且引用已有预留");
        const measured = record.usage;
        require(object(measured) && ["input", "cacheRead", "output"].every(key =>
          typeof measured[key] === "number" && Number.isSafeInteger(measured[key]) && measured[key] >= 0),
          "budget-settlement.usage 必须包含非负安全整数 input/cacheRead/output");
        require(record.apiUsd === undefined || (number(record.apiUsd) && record.apiUsd >= 0), "budget-settlement.apiUsd 必须是非负有限数值");
        const expected = Math.max(budgetCost(taskBudget, measured as { input: number; cacheRead: number; output: number }), record.apiUsd ?? 0);
        require(number(record.usd) && record.usd >= 0 && record.usd === expected, "budget-settlement.usd 必须匹配固定费率与 API 实报的较大值");
        // 超过预留仍是已经发生的费用事实；下次预留由 taskBudgetState 阻断。
        settlements.add(key);
      } else if (record.type === "compact-response") {
        require(managed, "compact-response 仅允许用于普通 v3 会话");
        require(reference(record.request), "compact-response.request 引用无效");
        activeRun(record.request.runId);
        const key = requestKey(record.request);
        require(requests.get(key)?.purpose === "compact" && !compactResponses.has(key), "compact-response 必须唯一且引用已有 compact 请求");
        require((record.response === undefined) !== (record.error === undefined), "compact-response 必须保存 response 或 error 之一");
        require(record.error === undefined || name(record.error), "compact-response.error 必须是非空字符串");
        require(record.response === undefined || (object(record.response) && record.response.role === "assistant" && message(record.response)), "compact-response.response 必须是合法 assistant 消息");
        compactResponses.set(key, record as unknown as CompactResponseRecord);
      } else if (record.type === "compaction") {
        require(managed, "compaction 仅允许用于普通 v3 会话");
        const run = activeRun(record.runId);
        require(run.kind !== "evolution", "evolution run 不能提交 compaction");
        require(reference(record.request) && record.request.runId === record.runId, "compaction.request 必须引用当前 run");
        const response = compactResponses.get(requestKey(record.request))?.response;
        require(response && response.stopReason === "stop" && !response.content.some(item => item.type === "toolCall"), "compaction 必须引用已成功完成且无工具调用的 compact-response");
        require(!records.some(item => item.type === "compaction" && requestKey(item.request as RequestReference) === requestKey(record.request as { runId: string; index: number })), "compaction 请求不能重复提交");
        require(name(record.summary) && record.summary.trim().length > 0 && record.summary === response.content.filter(item => item.type === "text").map(item => item.text).join("\n").trim(), "compaction.summary 必须对应已保存的非空摘要响应");
        require(compaction ? reference(record.previous) && requestKey(record.previous) === requestKey(compaction.request) : record.previous === undefined, "compaction.previous 必须引用最近一次压缩");
        require(record.fromMessage === (compaction?.firstRetainedMessage ?? 0), "compaction.fromMessage 必须衔接已有压缩范围");
        require(typeof record.firstRetainedMessage === "number" && Number.isSafeInteger(record.firstRetainedMessage) &&
          record.firstRetainedMessage > (record.fromMessage as number) && record.firstRetainedMessage <= rawMessages.length,
          "compaction.firstRetainedMessage 必须向前推进且在原始消息范围内");
        const firstRetainedMessage = record.firstRetainedMessage;
        require(historyCutPoints(rawMessages).includes(firstRetainedMessage), "compaction 不能拆开工具调用与结果批次");
        require(record.preservedUserMessage === undefined || (typeof record.preservedUserMessage === "number" &&
          Number.isSafeInteger(record.preservedUserMessage) && record.preservedUserMessage >= 0 && record.preservedUserMessage < record.firstRetainedMessage &&
          rawMessages[record.preservedUserMessage]?.role === "user"), "compaction.preservedUserMessage 必须引用压缩范围内的 user 原文");
        const { goal: latestUser, supplements: protectedSupplements } = protectedUserMessages(records);
        require(latestUser < record.firstRetainedMessage ? record.preservedUserMessage === latestUser : record.preservedUserMessage === undefined,
          "compaction 必须保留被压缩范围内最近的 user 原文");
        require(record.preservedUserMessages === undefined || (Array.isArray(record.preservedUserMessages) &&
          record.preservedUserMessages.every((value, index, indices) => typeof value === "number" && Number.isSafeInteger(value) &&
            value >= 0 && value < firstRetainedMessage && rawMessages[value]?.role === "user" &&
            value !== record.preservedUserMessage && (index === 0 || value > indices[index - 1]))),
          "compaction.preservedUserMessages 必须是递增、无重复且不重复单字段的压缩范围内 user 下标");
        const preserved = record.preservedUserMessages as number[] | undefined;
        require(protectedSupplements.every(index => index >= firstRetainedMessage || preserved?.includes(index)),
          "compaction 必须保留当前目标及待处理补充的 user 原文");
        require(record.reason === "auto" || record.reason === "manual", "compaction.reason 无效");
        require((run.kind === "manual-compact") === (record.reason === "manual"), "compaction.reason 必须匹配 run 种类");
        require(number(record.tokensBefore) && record.tokensBefore >= 0 && number(record.tokensAfter) && record.tokensAfter >= 0 &&
          number(record.timestamp) && record.timestamp >= 0, "compaction token 估算与 timestamp 必须是非负有限数值");
        compaction = record as unknown as CompactionRecord;
      } else if (record.type === "source-report") {
        require(restricted, "source-report 数据仅允许用于受限 v2 会话");
        activeRun(record.runId);
        const data = record.data;
        require(object(data), "source-report.data 必须是对象");
        if (data.kind === "source" || data.kind === "analysis") {
          require(name(data.id) && !values.has(data.id), "source-report 值 id 必须唯一且非空");
          require(names(data.allowedSinks) && names(data.allowedProcessors), "source-report 允许集合必须是无重复字符串数组");
          if (data.kind === "source") {
            require(name(data.label) && name(data.path) && name(data.hash) && positiveInteger(data.startLine) && typeof data.text === "string", "source 快照字段无效");
            values.set(data.id, data as unknown as SourceData);
          } else {
            require(name(data.stepId) && names(data.parents) && data.parents.length > 0 && names(data.sources), "analysis 父值与来源字段无效");
            require(data.parents.every((id) => values.has(id)), "analysis 引用了不存在或尚未保存的父值");
            const parents = data.parents.map((id) => values.get(id)!);
            require(parents.every((parent) => parent.allowedProcessors.includes(sourceReport!.processor)), "analysis 父值不允许当前模型接收方");
            const sources = new Set(parents.flatMap((parent) => parent.kind === "source" ? [parent.id] : parent.sources));
            require(data.sources.length === sources.size && data.sources.every((id) => sources.has(id)), "analysis 必须保留全部父值来源");
            require(data.allowedSinks.every((sink) => parents.every((parent) => parent.allowedSinks.includes(sink))) &&
              data.allowedProcessors.every((processor) => parents.every((parent) => parent.allowedProcessors.includes(processor))), "analysis 允许集合不能扩大父值交集");
            require(reference(data.request), "analysis.request 引用无效");
            const request = requests.get(requestKey(data.request));
            require(request?.purpose === "analyze" && request.stepId === data.stepId, "analysis 必须绑定已有的同一步分析请求");
            require(report(data.report, sourceReport?.planFormat === "submit-plan-v2" || sourceReport?.planFormat === "fixed-plan-v1"), "analysis.report 结构无效");
            for (const finding of data.report.findings) for (const citation of finding.citations) {
              const source = values.get(citation.sourceId);
              require(sources.has(citation.sourceId) && source?.kind === "source", "analysis 引用必须属于该值的来源快照");
              const count = source.text.split("\n").length;
              require(citation.startLine >= source.startLine && citation.endLine < source.startLine + count, "analysis 引用超出来源快照行范围");
            }
            values.set(data.id, data as unknown as AnalysisData);
          }
        } else if (data.kind === "report-intent" || data.kind === "report-result") {
          require(name(data.stepId) && name(data.sink) && name(data.path) && name(data.hash), "report 提交字段无效");
          if (data.kind === "report-intent") {
            require(!intents.has(data.stepId) && name(data.value) && typeof data.text === "string", "report-intent 必须唯一并指定值与内容");
            const value = values.get(data.value);
            require(value?.kind === "analysis" && value.allowedSinks.includes(data.sink), "report-intent 的值不存在或不允许该出口");
            intents.set(data.stepId, data as unknown as ReportIntentData);
          } else {
            const intent = intents.get(data.stepId);
            require(intent && !results.has(data.stepId) && data.sink === intent.sink && data.path === intent.path && data.hash === intent.hash, "report-result 必须唯一且匹配先前 intent");
            require(data.recovered === undefined || typeof data.recovered === "boolean", "report-result.recovered 必须是布尔值");
            results.add(data.stepId);
          }
        } else if (data.kind === "continuation") {
          require(sourceReport?.planFormat !== "fixed-plan-v1", "fixed-plan-v1 不使用 continuation");
          require(reference(data.plan) && name((data.plan as Record<string, unknown>).hash), "continuation.plan 引用无效");
          require(requests.get(requestKey(data.plan))?.purpose === "plan", "continuation 必须引用先前的规划请求");
        } else {
          require(false, `未知 source-report 数据种类：${String(data.kind)}`);
        }
      } else if (record.type === "run-end") {
        require(record.diagnostic === undefined || (restricted && typeof record.diagnostic === "string"), "run-end.diagnostic 仅允许受限 v2 会话中的字符串");
        require(object(record.result), "run-end.result 必须是对象");
        const run = activeRun(record.result.runId);
        require(["completed", "cancelled", "limited", "failed"].includes(record.result.status as string), "run-end.result.status 无效");
        require(typeof record.result.modelRequests === "number" && Number.isSafeInteger(record.result.modelRequests) &&
          record.result.modelRequests >= 0 && record.result.modelRequests <= run.requests, "modelRequests 必须是非负整数，且不能超过该 run 已保存的 request 数量");
        require(record.result.reason === undefined || typeof record.result.reason === "string", "run-end.result.reason 必须是字符串");
        run.ended = true;
        run.status = record.result.status as RunSummary["status"];
      } else {
        require(false, `未知或重复的记录类型：${String(record.type)}`);
      }
    }
    records.push(record as LegacySessionRecord);
  }
  require(header && revision > 0, "缺少 configuration，初始化不完整");
  // 未结束 run、未取得 assistant 的 request、未配对工具调用都是需要保留的原始事实。
  return {
    version: header.version, header, records,
    runs: [...runs.values()].map(({ messages: _messages, ...run }) => run),
    isLegacy: true,
  };
}

export function decodeSessionLog(bytes: Buffer, source: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    throw new Error(`${source}: 会话文件包含非法 UTF-8`, { cause: error });
  }
}

export function parseSessionLog(text: string, source: string): SessionLog {
  const firstLine = text.split("\n", 1)[0];
  let first: unknown;
  try {
    first = JSON.parse(firstLine);
  } catch {
    // 交给旧版解析器报告带行号的 JSON 或尾行错误。
  }
  if (!object(first) || first.version !== 4) return parseLegacySessionLog(text, source);

  const records = parseSessionLogV4(text, source);
  const runs = new Map<string, RunSummary>();
  let configuration = 0;
  for (const record of records) {
    if (record.type === "configuration") configuration = record.revision;
    if (record.type === "run-start") {
      runs.set(record.runId, {
        runId: record.runId, kind: record.kind, configuration, requests: 0, ended: false, status: "open",
      });
    }
    if (record.type === "request") runs.get(record.runId)!.requests++;
    if (record.type === "checkpoint") {
      const run = runs.get(record.checkpoint.runId)!;
      run.status = record.action === "suspended" ? "suspended" : "open";
    }
    if (record.type === "run-end") {
      const run = runs.get(record.result.runId)!;
      run.ended = record.result.status !== "suspended";
      run.status = record.result.status;
    }
  }
  return { version: 4, header: records[0] as SessionHeaderV4, records, runs: [...runs.values()], isLegacy: false };
}

export async function readSessionLog(filePath: string): Promise<SessionLog> {
  const path = await realpath(filePath);
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!(await file.stat()).isFile()) throw new Error(`${filePath}: 会话必须是普通文件`);
    return parseSessionLog(decodeSessionLog(await file.readFile(), filePath), filePath);
  } finally {
    await file.close();
  }
}
