import {
  BudgetLedgerToken,
  ModelToken,
  type BudgetRates,
  type ModelLimits,
  type ModelRole,
  type ModelSelection,
  type ModelService,
  type ThinkingLevel,
} from "@smelter/core";
import type { Plugin } from "@smelter/kernel";
import { createAnthropicCompatModel } from "./anthropic-compat.js";
import type { CompatModelOptions } from "./compat.js";
import { createOpenAICompatModel } from "./openai-compat.js";

export type ModelEndpoint = Pick<
  CompatModelOptions,
  "baseUrl" | "authMode" | "apiKey" | "apiKeyEnv" | "extraHeaders" | "fetch" | "provider" | "rates" |
  "maxRetries" | "retryBaseDelayMs"
> & (
  | { adapter: "openai-compat" | "anthropic-compat" }
  | {
      adapter: "custom";
      /** 自定义模型负责使用 generate 收到的 scope.ledger 完成计量。 */
      createModel(options: CompatModelOptions): ModelService;
    }
);

export interface ModelRegistryEntry {
  endpointRef: string;
  apiModel: string;
  limits: ModelLimits;
  /** 当前端点的模型费率，预算策略中的匹配项优先。 */
  rates?: BudgetRates;
}

export interface ModelRegistry {
  endpoints: Readonly<Record<string, ModelEndpoint>>;
  models: Readonly<Record<string, ModelRegistryEntry>>;
}

export interface ModelGroupEntry {
  modelRef: string;
  thinking?: ThinkingLevel;
  maxOutputTokens?: number;
}

export type ModelGroup = Readonly<Partial<Record<ModelRole, ModelGroupEntry>>>;

export interface ModelRegistryPluginOptions {
  registry: ModelRegistry;
  group: ModelGroup;
  /** 启用时要求先安装 BudgetLedgerToken，并为带 RunScope 的调用补上默认账本。 */
  bindBudgetLedger?: boolean;
}

function createRoute(registry: ModelRegistry, role: ModelRole, entry: ModelGroupEntry) {
  const { modelRef, thinking, maxOutputTokens } = entry;
  if (!Object.hasOwn(registry.models, modelRef)) {
    throw new Error(`角色 ${role} 引用未登记的模型：${modelRef}`);
  }
  const model = registry.models[modelRef];
  const { endpointRef } = model;
  if (!Object.hasOwn(registry.endpoints, endpointRef)) {
    throw new Error(`模型 ${modelRef} 引用未登记的端点：${endpointRef}`);
  }
  const endpoint = registry.endpoints[endpointRef];
  const limits = {
    contextWindow: model.limits.contextWindow,
    maxOutputTokens: Math.min(model.limits.maxOutputTokens, maxOutputTokens ?? model.limits.maxOutputTokens),
  };
  const provider = endpoint.provider ?? endpoint.adapter;
  const selection: ModelSelection = { provider, id: modelRef, endpointRef, thinking, role };
  const adapterOptions: CompatModelOptions = {
    baseUrl: endpoint.baseUrl,
    authMode: endpoint.authMode,
    apiKey: endpoint.apiKey,
    apiKeyEnv: endpoint.apiKeyEnv,
    extraHeaders: endpoint.extraHeaders,
    fetch: endpoint.fetch,
    maxRetries: endpoint.maxRetries,
    retryBaseDelayMs: endpoint.retryBaseDelayMs,
    apiModel: model.apiModel,
    rates: model.rates ?? endpoint.rates,
    limits,
    modelRef,
    endpointRef,
    provider,
    role,
    thinking,
  };
  let service: ModelService;
  switch (endpoint.adapter) {
    case "openai-compat":
      service = createOpenAICompatModel(adapterOptions);
      break;
    case "anthropic-compat":
      service = createAnthropicCompatModel(adapterOptions);
      break;
    case "custom":
      service = endpoint.createModel(adapterOptions);
      break;
    default:
      throw new Error(`端点 ${endpointRef} 的类型不受支持`);
  }
  return { service, selection, limits };
}

export function modelRegistryPlugin({ registry, group, bindBudgetLedger = false }: ModelRegistryPluginOptions): Plugin {
  return {
    name: "model-registry",
    requires: bindBudgetLedger ? [BudgetLedgerToken] : [],
    setup(ctx) {
      const ledger = bindBudgetLedger ? ctx.get(BudgetLedgerToken) : undefined;
      const routes = new Map<ModelRole, ReturnType<typeof createRoute>>();
      for (const role of Object.keys(group) as ModelRole[]) {
        const entry = group[role];
        if (entry) routes.set(role, createRoute(registry, role, entry));
      }
      function routeFor(role: ModelRole) {
        const route = routes.get(role);
        if (!route) throw new Error(`模型组未配置角色：${role}`);
        return route;
      }
      const lead = routeFor("lead");
      ctx.provide(ModelToken, {
        selection: lead.selection,
        limits: lead.limits,
        group: Object.fromEntries(Array.from(routes, ([role, route]) => [role, route.selection] as const)),
        selectionFor: (role) => routeFor(role).selection,
        limitsFor: (role) => routeFor(role).limits,
        async generate(messages, options) {
          const role = options.role ?? "lead";
          const route = routeFor(role);
          const { scope } = options;
          if (ledger && !scope) throw new Error("绑定预算账本时，模型调用必须提供 RunScope");
          return route.service.generate(messages, {
            ...options,
            role,
            scope: ledger && scope && !scope.ledger ? { ...scope, ledger } : scope,
            maxOutputTokens: Math.min(route.limits.maxOutputTokens, options.maxOutputTokens ?? route.limits.maxOutputTokens),
          });
        },
      });
    },
  };
}
