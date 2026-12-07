// 本轮沿用上一轮的估算费率和总额，输出预留直接取 CLI 解析后的主模型上限。
import { resolveModelConfig } from "@smelter/cli";

const model = "deepseek-flash";
const { group } = resolveModelConfig({ provider: "deepseek", model });
console.log(JSON.stringify({
  maxUsd: 1,
  maxRequests: 40,
  maxOutputTokens: group.lead.maxOutputTokens,
  ratesByModel: { [`deepseek:${model}`]: { input: 0.30, cacheRead: 0.006, output: 1.20 } },
  rateSource: "第 10 组固定费率，每百万 token 美元估算",
  verifiedAt: "2026-12-03",
}));
