import type { BudgetRates, ResponseMetering, TokenUsage } from "@smelter/core";
import { computeBudgetCost } from "./budget.js";

export interface UsageEvidence {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  apiUsd?: number;
  upstream?: string;
}

export function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isCost(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function createUsageCollector() {
  const evidence: UsageEvidence = {};
  return {
    add(chunk: UsageEvidence): void {
      // 流式计数是累计值，后续空字段或更小的计数不能清除已取得的证据。
      for (const field of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
        const value = chunk[field];
        if (isTokenCount(value)) evidence[field] = Math.max(value, evidence[field] ?? 0);
      }
      if (isCost(chunk.apiUsd)) evidence.apiUsd = Math.max(chunk.apiUsd, evidence.apiUsd ?? 0);
      if (typeof chunk.upstream === "string" && chunk.upstream.trim()) evidence.upstream = chunk.upstream;
    },
    snapshot(): UsageEvidence {
      return { ...evidence };
    },
  };
}

export function buildResponseMetering(options: {
  usage?: TokenUsage;
  apiUsd?: number;
  rates?: BudgetRates;
  rateSource?: string;
  upstream?: string;
}): ResponseMetering {
  const { usage, apiUsd, rates, rateSource, upstream } = options;
  const reported = usage !== undefined && [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].every(isTokenCount);
  const base = {
    tokens: reported ? "reported" as const : "unknown" as const,
    ...(upstream ? { upstream } : {}),
  };
  if (isCost(apiUsd)) return { ...base, cost: "api-reported", totalCost: apiUsd, source: "usage.cost" };
  const source = rateSource ? { source: rateSource } : {};
  if (rates?.explicitZero === true) return { ...base, ...source, cost: "explicit-zero", totalCost: 0 };
  const estimate = reported ? computeBudgetCost(rates, usage) : undefined;
  return estimate === undefined
    ? { ...base, cost: "unknown" }
    : { ...base, ...source, cost: "catalog-estimate", totalCost: estimate };
}
