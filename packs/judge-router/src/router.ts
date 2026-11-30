import { isDeepStrictEqual } from "node:util";
import {
  BudgetLedgerToken, ModelToken, SessionToken, hashPayload,
  type ModelService, type PluginEventRecord, type RunScope,
} from "@smelter/core";
import { token, type Plugin } from "@smelter/kernel";
import {
  lookupBudgetRates, modelRegistryPlugin,
  type ModelEndpoint, type ModelGroup, type ModelRegistry, type ModelRegistryPluginOptions,
} from "@smelter/models";
import { JudgeError, JudgeToken } from "./http-judge.js";

export interface RouteProfile {
  id: string;
  modelGroup: ModelGroup;
}

export type RouteRule = { profileId: string } & (
  | { kind: "regex"; pattern: string; flags?: string }
  | { kind: "keyword"; keyword: string }
  | { kind: "taskType"; taskType: string }
);

export interface RoutePolicy {
  profiles: readonly RouteProfile[];
  defaultProfileId: string;
  rules?: readonly RouteRule[];
  semantic?: { instruction?: string };
}

export interface RouteInput {
  task: string;
  taskType?: string;
  /** 新会话直接选用此 profile。 */
  profileId?: string;
  scope?: RunScope;
  signal?: AbortSignal;
  parentCallId?: string;
}

export interface RouteSelection {
  policyHash: string;
  profileId: string;
  modelGroup: ModelGroup;
  source: "explicit" | "rule" | "semantic" | "default";
}

export interface RouterOptions {
  policy: RoutePolicy;
  /** 只有独立、不计预算的路由才显式设为 false。 */
  bindBudgetLedger?: boolean;
  /** 在模型注册表和 loop 安装之前完成新会话的路由。 */
  initial?: RouteInput;
  /** 续接时要求会话已保存有效的路由快照。 */
  strictResume?: boolean;
}

export interface RouterService {
  select(input: RouteInput): Promise<RouteSelection>;
  current(): RouteSelection | undefined;
}

export const RouterToken = token<RouterService>("Router");

const owner = "router";
const schemaVersion = "1";
const eventType = "route-selected";

export function routerPlugin({ policy, initial, strictResume = false, bindBudgetLedger }: RouterOptions): Plugin {
  const { defaultProfileId } = policy;
  const semantic = policy.semantic && { instruction: policy.semantic.instruction };
  const profiles = new Map<string, ModelGroup>();
  for (const { id, modelGroup } of policy.profiles) {
    if (!id.trim() || profiles.has(id)) throw new Error(`路由 profile 标识无效或重复：${id}`);
    if (!modelGroup.lead) throw new Error(`路由 profile ${id} 缺少 lead 模型`);
    // 统一顺序和可选字段，使哈希与参数键顺序及 JSON 持久化无关。
    const roles = (Object.keys(modelGroup) as (keyof ModelGroup)[]).sort();
    const group = Object.fromEntries(roles.flatMap((role) => {
      const entry = modelGroup[role];
      if (!entry) return [];
      const { modelRef, thinking, maxOutputTokens } = entry;
      return [[role, {
        modelRef,
        ...(thinking === undefined ? {} : { thinking }),
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      }]];
    }));
    profiles.set(id, group);
  }
  if (!profiles.has(defaultProfileId)) throw new Error(`默认路由 profile 未定义：${defaultProfileId}`);

  const rules = (policy.rules ?? []).map((rule) => {
    const { profileId, kind } = rule;
    if (!profiles.has(profileId)) throw new Error(`路由规则引用未定义的 profile：${profileId}`);
    switch (kind) {
      case "regex": {
        let pattern: RegExp;
        try {
          pattern = new RegExp(rule.pattern, rule.flags);
        } catch (cause) {
          throw new Error("路由规则的正则表达式或标志无效", { cause });
        }
        return { profileId, spec: [kind, profileId, pattern.source, pattern.flags], matches({ task }: RouteInput) {
          pattern.lastIndex = 0;
          return pattern.test(task);
        } };
      }
      case "keyword": {
        const keyword = rule.keyword.toLowerCase();
        if (!keyword.trim()) throw new Error("路由规则的 keyword 不能为空");
        return { profileId, spec: [kind, profileId, keyword], matches: ({ task }: RouteInput) => task.toLowerCase().includes(keyword) };
      }
      case "taskType": {
        const { taskType } = rule;
        return { profileId, spec: [kind, profileId, taskType], matches: (input: RouteInput) => input.taskType === taskType };
      }
    }
  });
  const policyHash = hashPayload({
    profiles: [...profiles], defaultProfileId, rules: rules.map(({ spec }) => spec),
    semantic,
  });

  return {
    name: owner,
    requires: [SessionToken, ...(semantic ? [JudgeToken] : []), ...(bindBudgetLedger ? [BudgetLedgerToken] : [])],
    async setup(ctx) {
      const session = ctx.get(SessionToken);
      const judge = semantic ? ctx.get(JudgeToken) : undefined;
      const saved = session.records().filter((record): record is PluginEventRecord =>
        record.type === "plugin-event" && record.owner === owner && record.eventType === eventType);
      if (saved.length > 1) throw new Error("会话包含多个路由快照");
      let selected: RouteSelection | undefined;
      const record = saved[0];
      if (record) {
        const { profileId, source, modelGroup } = record.payload;
        if (record.schemaVersion !== schemaVersion || record.payload.policyHash !== policyHash) {
          throw new Error("会话路由快照版本或 policyHash 不匹配");
        }
        const group = typeof profileId === "string" ? profiles.get(profileId) : undefined;
        if (typeof profileId !== "string" || !group || !isDeepStrictEqual(group, modelGroup) ||
            (source !== "explicit" && source !== "rule" && source !== "semantic" && source !== "default")) {
          throw new Error("会话路由快照的 profile 或模型组无效");
        }
        selected = { policyHash, profileId, modelGroup: group, source };
      } else if (strictResume || session.latestConfiguration()) {
        throw new Error("续接要求会话已有路由快照");
      }

      let pending: Promise<RouteSelection> | undefined;
      async function selectOnce(input: RouteInput, signal: AbortSignal): Promise<RouteSelection> {
        let profileId = input.profileId;
        let source: RouteSelection["source"] = "explicit";
        if (profileId === undefined) {
          const rule = rules.find(({ matches }) => matches(input));
          if (rule) {
            profileId = rule.profileId;
            source = "rule";
          } else if (judge) {
            // 首次选择早于 loop 配置，微内核只能读取已声明的依赖。
            if ((bindBudgetLedger !== false || session.latestConfiguration()?.budgetPolicy) &&
                (!input.scope?.ledger || typeof input.scope.rootTaskId !== "string" || !input.scope.rootTaskId.trim())) {
              throw new JudgeError("config", "语义路由需要包含 ledger 和 rootTaskId 的根预算作用域");
            }
            const result = await judge.judge({
              input: input.task, options: [...profiles.keys()], instruction: semantic?.instruction,
              scope: input.scope, signal, parentCallId: input.parentCallId,
            });
            profileId = result.choice;
            source = "semantic";
          } else {
            profileId = defaultProfileId;
            source = "default";
          }
        }
        const modelGroup = profiles.get(profileId);
        if (!modelGroup) throw new Error(`未定义的路由 profile：${profileId}`);
        signal.throwIfAborted();
        const result = { policyHash, profileId, modelGroup, source };
        await session.appendPluginEvent({ owner, schemaVersion, eventType, payload: result });
        selected = result;
        return result;
      }

      const router: RouterService = {
        current: () => selected && structuredClone(selected),
        async select(input) {
          const { profileId } = input;
          if (profileId !== undefined && !profiles.has(profileId)) throw new Error(`未定义的路由 profile：${profileId}`);
          const signals = [ctx.signal];
          if (input.scope) signals.push(input.scope.signal);
          if (input.signal) signals.push(input.signal);
          const signal = signals.length === 1 ? ctx.signal : AbortSignal.any(signals);
          signal.throwIfAborted();
          const result = selected ?? await (pending ??= selectOnce(input, signal).finally(() => { pending = undefined; }));
          signal.throwIfAborted();
          if (profileId !== undefined && profileId !== result.profileId) {
            throw new Error(`会话已冻结路由 profile ${result.profileId}，无法选择 ${profileId}`);
          }
          return structuredClone(result);
        },
      };
      if (initial) await router.select(initial);
      ctx.provide(RouterToken, router);
    },
  };
}

type RoutedEndpoint = Exclude<ModelEndpoint, { adapter: "custom" }>
  | (Extract<ModelEndpoint, { adapter: "custom" }> & { version: string });
type RoutedRegistryOptions = Omit<ModelRegistryPluginOptions, "group" | "registry"> & {
  registry: Omit<ModelRegistry, "endpoints"> & { endpoints: Readonly<Record<string, RoutedEndpoint>> };
};
const credentialHeader = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-auth(?:-.*)?)$|(?:^|-)(?:api-key|subscription-key|access-key(?:-id)?|token|secret|credential|signature)$/;

export function routedModelRegistryPlugin(options: RoutedRegistryOptions): Plugin {
  return {
    name: "model-registry",
    requires: [RouterToken, SessionToken, ...(options.bindBudgetLedger ? [BudgetLedgerToken] : [])],
    async setup(ctx) {
      const selected = ctx.get(RouterToken).current();
      if (!selected) throw new Error("安装模型注册表前必须冻结会话路由");
      const session = ctx.get(SessionToken);
      const registry = modelRegistryPlugin({ ...options, group: selected.modelGroup });
      const previous = session.latestConfiguration();
      const activePolicy = options.bindBudgetLedger ? ctx.get(BudgetLedgerToken).policy : undefined;
      const cleanup = await registry.setup({
        ...ctx,
        provide(token, value) {
          if (previous && token.key === ModelToken.key) {
            const { selection, group } = value as ModelService;
            const resolved = JSON.parse(JSON.stringify({ model: selection, modelGroup: group }));
            if (!isDeepStrictEqual(resolved, { model: previous.model, modelGroup: previous.modelGroup ?? { lead: previous.model } })) {
              throw new Error("续接的模型注册表与会话已保存的模型角色映射不匹配");
            }
            if (options.bindBudgetLedger && previous.budgetPolicy && Object.values(group ?? {}).some(({ id, endpointRef }) =>
              !isDeepStrictEqual(lookupBudgetRates(previous.budgetPolicy, endpointRef, id), lookupBudgetRates(activePolicy, endpointRef, id)))) {
              throw new Error("续接的模型角色费率与会话已保存的预算策略不匹配");
            }
          }
          ctx.provide(token, value);
        },
      });
      if (cleanup) ctx.defer(cleanup);

      const bindingEvent = "route-models-bound";
      const bindings = session.records().filter((record): record is PluginEventRecord =>
        record.type === "plugin-event" && record.owner === owner && record.eventType === bindingEvent);
      const deploymentHash = hashPayload(Object.entries(selected.modelGroup).map(([role, { modelRef }]) => {
        const model = options.registry.models[modelRef];
        const endpoint = options.registry.endpoints[model.endpointRef];
        const rates = lookupBudgetRates(activePolicy, model.endpointRef, modelRef) ?? model.rates ?? endpoint.rates;
        const headers = [...new Headers(endpoint.extraHeaders)].filter(([name]) => !credentialHeader.test(name));
        if (endpoint.adapter === "custom" && (typeof endpoint.version !== "string" || !endpoint.version.trim())) {
          throw new Error(`自定义端点 ${model.endpointRef} 必须声明适配器版本`);
        }
        return [role, modelRef, model.endpointRef, model.apiModel, model.limits.contextWindow, model.limits.maxOutputTokens,
          endpoint.adapter, endpoint.provider, endpoint.baseUrl, endpoint.authMode,
          rates?.input, rates?.cacheRead, rates?.cacheWrite, rates?.output, rates?.explicitZero,
          ...(headers.length ? [headers] : []), ...(endpoint.adapter === "custom" ? [endpoint.version] : [])];
      }));
      const payload = { policyHash: selected.policyHash, profileId: selected.profileId, deploymentHash };
      if (!bindings.length && !previous) {
        await session.appendPluginEvent({ owner, schemaVersion, eventType: bindingEvent, payload });
      } else if (bindings.length !== 1 || bindings[0].schemaVersion !== schemaVersion || !isDeepStrictEqual(bindings[0].payload, payload)) {
        throw new Error("续接的模型端点、API 模型或费率与会话已冻结的部署不匹配");
      }
    },
  };
}
