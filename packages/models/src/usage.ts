import type { AssistantMessage, BudgetLedgerState, BudgetPolicy, SessionRecord, ModelRole, RequestRecord } from "@smelter/core";
import { replayBudgetRoots, replayBudgetState } from "./budget.js";

const tokenKeys = ["input", "output", "cacheRead", "cacheWrite"] as const;

function emptyRoleUsage() {
  return {
    requests: 0,
    responses: 0,
    unansweredRequests: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    cacheUsage: { input: 0, cacheRead: 0, cacheWrite: 0, unreported: 0 },
    unknownUsage: 0,
    apiUsd: null as number | null,
    catalogUsd: null as number | null,
    explicitZeroCalls: 0,
    unknownCost: 0,
  };
}

export type RoleUsage = ReturnType<typeof emptyRoleUsage>;

export interface UsageSummary {
  roles: Record<ModelRole, RoleUsage>;
  budget?: BudgetLedgerState & Partial<Pick<BudgetPolicy, "maxRequests" | "maxUsd">> & {
    roots?: Record<string, BudgetLedgerState>;
  };
}

function addResponse(summary: RoleUsage, response: AssistantMessage): void {
  summary.responses++;
  const { usage, metering } = response;
  const tokenUsageKnown = metering ? metering.tokens === "reported" : usage && tokenKeys.some((key) => usage[key] > 0);
  if (tokenUsageKnown && usage && tokenKeys.every((key) => Number.isSafeInteger(usage[key]) && usage[key] >= 0)) {
    for (const key of tokenKeys) summary.tokens[key] += usage[key];
    // 旧日志可能把未报告的缓存读写写成 0，正数读写才提供了缓存计量证据。
    if (metering?.cache === "reported" || (metering?.cache === undefined && (usage.cacheRead > 0 || usage.cacheWrite > 0))) {
      for (const key of ["input", "cacheRead", "cacheWrite"] as const) summary.cacheUsage[key] += usage[key];
    } else {
      summary.cacheUsage.unreported++;
    }
  } else {
    summary.unknownUsage++;
  }

  const usd = metering?.totalCost;
  if (metering?.cost === "explicit-zero" && (usd === undefined || usd === 0)) {
    summary.explicitZeroCalls++;
  } else if (usd !== undefined && Number.isFinite(usd) && usd >= 0 && metering?.cost === "api-reported") {
    summary.apiUsd = (summary.apiUsd ?? 0) + usd;
  } else if (usd !== undefined && Number.isFinite(usd) && usd >= 0 && metering?.cost === "catalog-estimate") {
    summary.catalogUsd = (summary.catalogUsd ?? 0) + usd;
  } else {
    summary.unknownCost++;
  }
}

function requestId(runId: string, callId: string): string {
  return JSON.stringify([runId, callId]);
}

export function summarizeUsage(records: readonly SessionRecord[]): UsageSummary {
  const roles = {
    lead: emptyRoleUsage(),
    subagent: emptyRoleUsage(),
    compact: emptyRoleUsage(),
    vision: emptyRoleUsage(),
    router: emptyRoleUsage(),
    judge: emptyRoleUsage(),
    evolution: emptyRoleUsage(),
  } satisfies Record<ModelRole, RoleUsage>;
  const runRoles = new Map<string, ModelRole>();
  const pending = new Map<string, ModelRole>();
  const mainRequests = new Map<string, RequestRecord[]>();
  const auxIds = new Set<string>();
  let policy: BudgetPolicy | undefined;
  let hasBudgetRecords = false;
  for (const record of records) {
    if (record.type === "aux-response") auxIds.add(requestId(record.runId, record.callId));
  }

  for (const record of records) {
    if (record.type === "configuration" && record.budgetPolicy) {
      policy = record.budgetPolicy;
    } else if (record.type === "budget-reservation" || record.type === "budget-settlement") {
      hasBudgetRecords = true;
    } else if (record.type === "run-start") {
      runRoles.set(record.runId, record.kind === "subagent" ? "subagent" : record.kind === "manual-compact" ? "compact" : "lead");
    } else if (record.type === "request") {
      const id = requestId(record.runId, record.callId);
      roles[record.role].requests++;
      pending.set(id, record.role);
      if (!auxIds.has(id)) {
        const stack = mainRequests.get(record.runId) ?? [];
        stack.push(record);
        mainRequests.set(record.runId, stack);
      }
    } else if (record.type === "aux-response" && record.response) {
      pending.delete(requestId(record.runId, record.callId));
      addResponse(roles[record.role], record.response);
    } else if (record.type === "message" && record.message.role === "assistant") {
      // 主响应没有 callId，按同一 run 中最近的主请求关联。
      const request = mainRequests.get(record.runId)?.pop();
      if (request) pending.delete(requestId(request.runId, request.callId));
      addResponse(roles[request?.role ?? runRoles.get(record.runId) ?? "lead"], record.message);
    }
  }

  for (const role of pending.values()) {
    roles[role].unansweredRequests++;
    roles[role].unknownUsage++;
    roles[role].unknownCost++;
  }

  const budget = policy || hasBudgetRecords ? {
    ...replayBudgetState(records, policy),
    ...(policy ? { maxRequests: policy.maxRequests, maxUsd: policy.maxUsd } : {}),
    roots: replayBudgetRoots(records, policy),
  } : undefined;
  return { roles, ...(budget ? { budget } : {}) };
}

export function formatUsage(summary: UsageSummary): string {
  const dollars = (amount: number | null) => amount === null ? "无已知金额" : `$${amount.toFixed(8)}`;
  const lines = ["会话用量（基于已保存记录）"];
  if (summary.budget) {
    const budget = summary.budget;
    const rootEntries = Object.entries(budget.roots ?? {});
    const limitRequests = budget.maxRequests;
    const limitUsd = budget.maxUsd;
    if (rootEntries.length > 1) {
      const capParts = [
        ...(limitRequests === undefined ? [] : [`${limitRequests} 次`]),
        ...(limitUsd === undefined ? [] : [dollars(limitUsd)]),
      ];
      const capNote = capParts.length ? `；单根任务上限 ${capParts.join(" / ")}` : "";
      lines.push(`任务预算（会话累计，${rootEntries.length} 个根任务${capNote}）· 共预留 ${budget.requests} 次，占用 ${dollars(budget.occupiedUsd)}，已结算 ${dollars(budget.settledUsd)}，未结算 ${dollars(budget.reservedUsd)}（${budget.unsettledTerminal} 次待确认）`);
      for (const [rootTaskId, root] of rootEntries) {
        const requests = limitRequests === undefined ? `${root.requests}` : `${root.requests}/${limitRequests}`;
        const usd = limitUsd === undefined ? dollars(root.occupiedUsd) : `${dollars(root.occupiedUsd)}/${dollars(limitUsd)}`;
        const status = root.overrun ? " [超限冻结]" : root.frozen ? " [待确认冻结]" : "";
        lines.push(`  根任务 ${rootTaskId} · 已预留 ${requests} 次，占用 ${usd}，已结算 ${dollars(root.settledUsd)}，未结算 ${dollars(root.reservedUsd)}（${root.unsettledTerminal} 次待确认）${status}`);
      }
    } else {
      const requests = limitRequests === undefined ? `${budget.requests}` : `${budget.requests}/${limitRequests}`;
      const usd = limitUsd === undefined ? dollars(budget.occupiedUsd) : `${dollars(budget.occupiedUsd)}/${dollars(limitUsd)}`;
      lines.push(`任务预算 · 已预留 ${requests} 次，占用 ${usd}，已结算 ${dollars(budget.settledUsd)}，未结算 ${dollars(budget.reservedUsd)}（${budget.unsettledTerminal} 次待确认）`);
    }
    if (rootEntries.length > 1) {
      const frozenRoots = rootEntries.filter(([, root]) => root.frozen);
      if (frozenRoots.length > 0) {
        const ids = frozenRoots.map(([id]) => id).join("、");
        const reason = frozenRoots.some(([, root]) => root.overrun) ? "结算超过预留或总额度" : "仍有终态调用待确认";
        const suffix = frozenRoots.length < rootEntries.length ? "，其余根任务仍可按各自额度继续" : "";
        lines.push(`根任务 ${ids} 预算已冻结（${reason}）${suffix}`);
      }
    } else if (budget.overrun) {
      lines.push("预算已冻结，结算超过预留或总额度");
    } else if (budget.frozen) {
      lines.push("预算已冻结，仍有终态调用待确认");
    }
  }
  for (const [role, usage] of Object.entries(summary.roles)) {
    const { input, output, cacheRead, cacheWrite } = usage.tokens;
    lines.push(`${role} · 请求 ${usage.requests}，响应 ${usage.responses}，未保存响应 ${usage.unansweredRequests}`);
    lines.push(`  token 已知小计 input ${input} / output ${output} / cacheRead ${cacheRead} / cacheWrite ${cacheWrite}，未知用量 ${usage.unknownUsage} 次`);
    if (usage.cacheUsage.unreported) lines.push(`  ${usage.cacheUsage.unreported} 次回复缺少可核实的缓存明细`);
    lines.push(`  API 实报 ${dollars(usage.apiUsd)}，目录估算 ${dollars(usage.catalogUsd)}，显式零费率 ${usage.explicitZeroCalls} 次，未知费用 ${usage.unknownCost} 次`);
  }
  return lines.join("\n");
}
