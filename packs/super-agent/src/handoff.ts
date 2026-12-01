import {
  CommandsToken, SessionLogValidator, projectContext, type ApprovalCheckpoint, type ConversationMessage,
  type SessionRecord, type ModelRole, type SpawnOutcome, type TokenUsage,
} from "@smelter/core";
import type { Plugin } from "@smelter/kernel";
import { summarizeUsage, type RoleUsage } from "@smelter/models";

export interface HandoffData {
  goal: string | null;
  configurationRevision: number | null;
  activeContext: {
    messageCount: number;
    summary: string | null;
    recentMessages: { role: ConversationMessage["role"]; text: string }[];
  };
  unresolvedApprovals: ApprovalCheckpoint[];
  artifactRefs: string[];
  roleUsage: Partial<Record<ModelRole, RoleUsage>>;
  roleBudget: Partial<Record<ModelRole, {
    settled: number;
    unsettled: number;
    tokens: TokenUsage | null;
    settledUsd: number | null;
    apiUsd: number | null;
  }>>;
}

function unmatchedRoleBudget(records: readonly SessionRecord[]): HandoffData["roleBudget"] {
  const call = (runId: string, callId: string, role: ModelRole) => JSON.stringify([runId, callId, role]);
  const requests = new Set(records.flatMap(record => record.type === "request"
    ? [call(record.runId, record.callId, record.role)] : []));
  const roles: HandoffData["roleBudget"] = {};
  for (const record of records) {
    if (record.type !== "budget-reservation" && record.type !== "budget-settlement") continue;
    const { runId, callId, role } = record.key;
    if (requests.has(call(runId, callId, role))) continue;
    const total = roles[role] ??= { settled: 0, unsettled: 0, tokens: null, settledUsd: null, apiUsd: null };
    if (record.type === "budget-reservation") {
      total.unsettled++;
    } else {
      total.unsettled--;
      if ("unissued" in record && record.unissued === true) continue;
      total.settled++;
      total.settledUsd = (total.settledUsd ?? 0) + record.usd;
      if (record.apiUsd !== undefined) total.apiUsd = (total.apiUsd ?? 0) + record.apiUsd;
      const tokens = total.tokens ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) tokens[key] += record.usage[key];
    }
  }
  return Object.fromEntries(Object.entries(roles).filter(([, usage]) => usage.settled || usage.unsettled));
}

function messageText({ content }: ConversationMessage): string {
  return typeof content === "string" ? content
    : content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
}

function excerpt(text: string): string {
  const line = text.trim().replace(/\s+/g, " ");
  return line.length <= 240 ? line : `${line.slice(0, 239)}…`;
}

export function createHandoff(records: readonly SessionRecord[], { goal }: { goal?: string } = {}) {
  const sessionLog = new SessionLogValidator();
  const artifacts = new Set<string>();
  for (const record of records) {
    sessionLog.append(record);
    if (record.type === "message" && record.message.role === "toolResult") {
      const saved = record.message.details?.artifacts as SpawnOutcome["artifacts"];
      for (const ref of [saved?.stdout?.ref, saved?.stderr?.ref]) {
        if (typeof ref === "string" && ref.length > 0) artifacts.add(ref);
      }
    }
  }
  const lastGoal = records.findLast(record => record.type === "message" &&
    record.message.role === "user" && record.supplementId === undefined);
  const compaction = sessionLog.latestCompaction;
  const active = projectContext(sessionLog.messages, compaction);
  const recentMessages = active.slice(compaction ? 1 : 0).flatMap(message => {
    const text = excerpt(messageText(message));
    return text ? [{ role: message.role, text }] : [];
  }).slice(-3);
  const roleUsage = Object.fromEntries(Object.entries(summarizeUsage(records).roles)
    .filter(([, usage]) => usage.requests > 0 || usage.responses > 0));
  const data: HandoffData = {
    goal: goal?.trim() || (lastGoal?.type === "message" ? messageText(lastGoal.message).trim() : "") || null,
    configurationRevision: sessionLog.revision || null,
    activeContext: { messageCount: active.length, summary: compaction?.summary ?? null, recentMessages },
    unresolvedApprovals: structuredClone([...sessionLog.pendingCheckpoints.values()]),
    artifactRefs: [...artifacts],
    roleUsage,
    roleBudget: unmatchedRoleBudget(records),
  };

  const lines = [
    "# 会话交接",
    "",
    `- 目标：${data.goal === null ? "未记录" : excerpt(data.goal)}`,
    `- 配置 revision：${data.configurationRevision ?? "未记录"}`,
    `- 活跃上下文：${data.activeContext.messageCount} 条消息`,
  ];
  if (data.activeContext.summary) lines.push(`  - 历史摘要：${excerpt(data.activeContext.summary)}`);
  for (const { role, text } of data.activeContext.recentMessages) lines.push(`  - ${role} · ${text}`);
  lines.push(`- 待审批：${data.unresolvedApprovals.length} 项`);
  for (const { id, toolName, reason } of data.unresolvedApprovals) {
    lines.push(`  - ${toolName} ${id} · ${excerpt(reason)}`);
  }
  lines.push(`- 工件引用：${data.artifactRefs.length} 项`);
  for (const ref of data.artifactRefs) lines.push(`  - ${ref}`);
  lines.push(`- 角色用量${Object.keys(roleUsage).length || Object.keys(data.roleBudget).length ? "" : "：未记录"}`);
  for (const [role, usage] of Object.entries(roleUsage)) {
    const parts = [`请求 ${usage.requests} 次，响应 ${usage.responses} 次`];
    if (usage.responses + usage.unansweredRequests > usage.unknownUsage) {
      const { input, output, cacheRead, cacheWrite } = usage.tokens;
      parts.push(`已知 token 小计 ${input + output + cacheRead + cacheWrite}`);
    }
    if (usage.unknownUsage) parts.push(`未知用量 ${usage.unknownUsage} 次`);
    if (usage.apiUsd !== null) parts.push(`API 实报 $${usage.apiUsd.toFixed(8)}`);
    if (usage.catalogUsd !== null) parts.push(`目录估算 $${usage.catalogUsd.toFixed(8)}`);
    if (usage.explicitZeroCalls) parts.push(`显式零费率 ${usage.explicitZeroCalls} 次`);
    if (usage.unknownCost) parts.push(`未知费用 ${usage.unknownCost} 次`);
    lines.push(`  - ${role} · ${parts.join("，")}`);
  }
  for (const [role, usage] of Object.entries(data.roleBudget)) {
    const parts = [`预算已结算 ${usage.settled} 次，未结算 ${usage.unsettled} 次`];
    if (usage.tokens) {
      const { input, output, cacheRead, cacheWrite } = usage.tokens;
      parts.push(`已结算 token 小计 ${input + output + cacheRead + cacheWrite}`);
    }
    if (usage.settledUsd !== null) parts.push(`预算结算 $${usage.settledUsd.toFixed(8)}`);
    if (usage.apiUsd !== null) parts.push(`API 实报 $${usage.apiUsd.toFixed(8)}`);
    lines.push(`  - ${role} · ${parts.join("，")}`);
  }
  return { data, markdown: `${lines.join("\n")}\n` };
}

export function handoffPlugin(): Plugin {
  return {
    name: "handoff",
    requires: [CommandsToken],
    setup(ctx) {
      ctx.defer(ctx.get(CommandsToken).register(ctx.name, {
        name: "handoff",
        description: "汇总当前会话的交接信息（/handoff [目标]）",
        run: ({ args, session, write }) => write(createHandoff(session.records(), { goal: args }).markdown),
      }));
    },
  };
}
