import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { HooksToken, SessionToken, type PluginEventRecord, type RunScope, type ToolResultMessage } from "@smelter/core";
import { token, type Plugin } from "@smelter/kernel";

export type ValueRef = string;

export interface SourceLabel {
  readonly sources: readonly string[];
  readonly trust: "trusted" | "untrusted" | "derived";
  readonly allowedSinks?: readonly string[];
  readonly taintTags: readonly string[];
}

export function mergeLabels(labels: readonly SourceLabel[]): SourceLabel {
  const sources = new Set<string>();
  const taintTags = new Set<string>();
  let trust: SourceLabel["trust"] = "trusted";
  let sinks: Set<string> | undefined;
  for (const label of labels) {
    for (const source of label.sources) sources.add(source);
    for (const tag of label.taintTags) taintTags.add(tag);
    if (label.trust === "untrusted" || (label.trust === "derived" && trust === "trusted")) trust = label.trust;
    if (label.allowedSinks !== undefined) {
      const allowed = new Set(label.allowedSinks);
      sinks = sinks === undefined ? allowed : new Set([...sinks].filter(sink => allowed.has(sink)));
    }
  }
  return { sources: [...sources], trust, taintTags: [...taintTags], ...(sinks === undefined ? {} : { allowedSinks: [...sinks] }) };
}

export class CapabilityLedger {
  #labels = new Map<ValueRef, SourceLabel>();

  set(ref: ValueRef, label: SourceLabel): void {
    const previous = this.#labels.get(ref);
    this.#labels.set(ref, mergeCapabilities(previous === undefined ? [label] : [previous, label]));
  }

  get(ref: ValueRef): SourceLabel | undefined {
    const label = this.#labels.get(ref);
    return label && structuredClone(label);
  }
}

export function verifyCitations(text: string, sources: Iterable<string>, format = /\[source:([^\]\r\n]*)\]/): {
  valid: boolean;
  missing: string[];
  forged: string[];
} {
  const pattern = new RegExp(format.source, `${format.flags.replace(/[gy]/g, "")}g`);
  const expected = new Set(sources);
  const citations = new Set([...text.matchAll(pattern)].map(match => (match[1] ?? "").trim()));
  const missing = [...expected].filter(source => !citations.has(source));
  const forged = [...citations].filter(citation => !expected.has(citation));
  return { valid: missing.length === 0 && forged.length === 0, missing, forged };
}

interface LabeledValue {
  ref: ValueRef;
  label: SourceLabel;
}

interface PendingMcpCall {
  callId: string;
  name: string;
  args: unknown;
  innerCallId?: string;
  clear(): void;
}

export type CaMeLReceipt = { callId: string; toolName: string } & (
  | { phase: "intent"; decision: "allow" | "deny" | "checkpoint"; refs: readonly ValueRef[]; controlFlow?: SourceLabel }
  | { phase: "denied"; reason: string }
  | { phase: "receipt"; isError: boolean; value?: LabeledValue }
);

export interface CamelGuardOptions {
  readonly protectedSinks?: readonly string[];
  readonly classifySource?: (result: ToolResultMessage, ref: ValueRef) => SourceLabel | undefined;
  readonly propagateControlFlow?: boolean | "run";
  readonly onViolation?: "deny" | "checkpoint";
}

export const CaMeLToken = token<CapabilityLedger>("CaMeL");

const refPrefix = "camel:";
const schemaVersion = "1";
const isExternal = (name: string) => name.startsWith("mcp__");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const isTainted = (label: SourceLabel) => label.trust === "untrusted" || label.taintTags.length > 0;

function policyToolName(name: string, args: unknown): string {
  if (name !== "mcp_call" || args === null || typeof args !== "object") return name;
  const { server, tool } = args as Record<string, unknown>;
  if (typeof server !== "string" || !/^[A-Za-z0-9_-]+$/.test(server) || typeof tool !== "string" || !tool) return name;
  // 与 MCP 客户端预先注册的工具名保持一致。
  return `mcp__${server}__${tool.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

function resultRef(runId: string, result: ToolResultMessage): ValueRef {
  return `${refPrefix}${digest([runId, result.toolCallId, result.timestamp, result.toolName])}`;
}

function isDeniedResult({ details, isError }: ToolResultMessage): boolean {
  // 串行执行器用 blockedBy 和 reason 记录即时拒绝。
  return details?.denied === true || (isError === true && (Boolean(details?.hookDenied) ||
    (typeof details?.blockedBy === "string" && typeof details.reason === "string")));
}

function valueRefs(args: unknown): ValueRef[] {
  const refs = new Set<ValueRef>();
  const pending = [args];
  const seen = new WeakSet<object>();
  for (const value of pending) {
    if (typeof value === "string") {
      const embedded = value.match(/camel:[0-9a-f]{64}/g);
      for (const ref of embedded ?? (value.startsWith(refPrefix) ? [value] : [])) refs.add(ref);
    }
    if (value === null || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    for (const [key, item] of Object.entries(value)) {
      if (key === "valueRef" && typeof item === "string") refs.add(item);
      pending.push(item);
    }
  }
  return [...refs];
}

function permits(label: SourceLabel, sink: string): boolean {
  return label.allowedSinks?.includes(sink) ?? !isTainted(label);
}

function mergeCapabilities(labels: readonly SourceLabel[]): SourceLabel {
  // 污点无显式许可时禁止外发，合并时保留这项限制。
  return mergeLabels(labels.map(label => isTainted(label) && label.allowedSinks === undefined
    ? { ...label, allowedSinks: [] }
    : label));
}

export function camelGuardPlugin({
  protectedSinks = [], classifySource, propagateControlFlow = false, onViolation = "deny",
}: CamelGuardOptions = {}): Plugin {
  const sinks = new Set(["bash", "write", "edit", ...protectedSinks]);
  const protectedSink = (name: string) => sinks.has(name) || isExternal(name);

  return {
    name: "camel-guard",
    requires: [HooksToken, SessionToken],
    setup(ctx) {
      const hooks = ctx.get(HooksToken);
      const session = ctx.get(SessionToken);
      const ledger = new CapabilityLedger();
      const pendingMcp = new Map<string, PendingMcpCall>();
      const deniedCalls = new Set<string>();
      const controlFlow = new Map<string | undefined, SourceLabel>();

      function trackMcpCall({ runId, signal }: RunScope, callId: string, name: string, args: unknown) {
        pendingMcp.get(runId)?.clear();
        const pending: PendingMcpCall = { callId, name, args, clear() {
          if (pendingMcp.get(runId) === pending) pendingMcp.delete(runId);
          listener[Symbol.dispose]();
        } };
        const listener = addAbortListener(signal, pending.clear);
        pendingMcp.set(runId, pending);
      }
      ctx.defer(() => { for (const pending of pendingMcp.values()) pending.clear(); });

      function labelOutput(ref: ValueRef, args: unknown, result: ToolResultMessage,
        name = policyToolName(result.toolName, args)): LabeledValue | undefined {
        const parents = valueRefs(args).map(parent => ledger.get(parent) ?? {
          sources: [parent], trust: "untrusted" as const, allowedSinks: [], taintTags: ["unknown-reference"],
        });
        const external = name === "browse" || isExternal(name);
        const label = classifySource?.(name === result.toolName ? result : { ...result, toolName: name }, ref) ?? (external
          ? { sources: [ref], trust: "untrusted" as const, allowedSinks: [], taintTags: ["external"] }
          : undefined);
        const labels = label === undefined ? parents : [label, ...parents];
        return labels.length ? { ref, label: mergeCapabilities(labels) } : undefined;
      }

      function remember(runId: string | undefined, { ref, label }: LabeledValue) {
        ledger.set(ref, label);
        if ((propagateControlFlow === true || (propagateControlFlow === "run" && runId !== undefined)) && isTainted(label)) {
          const scopeKey = propagateControlFlow === true ? undefined : runId;
          const previous = controlFlow.get(scopeKey);
          controlFlow.set(scopeKey, mergeCapabilities(previous === undefined ? [label] : [previous, label]));
        }
      }

      function receiptValue(record: PluginEventRecord): LabeledValue | undefined {
        if (record.eventType !== "camel-receipt") return;
        return (record.payload as Extract<CaMeLReceipt, { phase: "receipt" }>).value;
      }

      const records = session.records();
      const savedValues = new Set<ValueRef>();
      const deniedValues = new Set<ValueRef>();
      const callArgs = new Map<string, unknown>();
      let assistantRunId: string | undefined;
      for (const record of records) {
        if (record.type === "message" && record.message.role === "toolResult" && isDeniedResult(record.message)) {
          deniedValues.add(resultRef(record.runId, record.message));
        } else if (record.type === "plugin-event" && record.owner === ctx.name && record.schemaVersion === schemaVersion) {
          const value = receiptValue(record);
          if (value) savedValues.add(value.ref);
        }
      }
      for (const record of records) {
        if (record.type === "plugin-event" && record.owner === ctx.name && record.schemaVersion === schemaVersion) {
          if (record.eventType === "camel-denied" && record.runId === assistantRunId) {
            callArgs.delete(record.payload.callId as string);
          }
          const value = receiptValue(record);
          if (value && !deniedValues.has(value.ref)) remember(record.runId, value);
        } else if (record.type === "message" && record.message.role === "assistant") {
          assistantRunId = record.runId;
          callArgs.clear();
          for (const block of record.message.content) {
            if (block.type === "toolCall") callArgs.set(block.id, block.arguments);
          }
        } else if (record.type === "checkpoint" && record.action === "rejected" && record.checkpoint.runId === assistantRunId) {
          callArgs.delete(record.checkpoint.callId);
        } else if (record.type === "message" && record.message.role === "toolResult" &&
            record.runId === assistantRunId && callArgs.has(record.message.toolCallId)) {
          // 工具结果先于回执提交，恢复时从已提交的调用和结果补回标签。
          const ref = resultRef(record.runId, record.message);
          if (!deniedValues.has(ref) && !savedValues.has(ref)) {
            const value = labelOutput(ref, callArgs.get(record.message.toolCallId), record.message);
            if (value) remember(record.runId, value);
          }
          callArgs.delete(record.message.toolCallId);
        }
      }

      function append(runId: string, receipt: CaMeLReceipt) {
        return session.appendPluginEvent({
          owner: ctx.name, schemaVersion, runId, eventType: `camel-${receipt.phase}`, payload: receipt,
        });
      }

      ctx.provide(CaMeLToken, ledger);
      ctx.defer(hooks.beforeTool(ctx.name, async ({ name: rawName, callId, args, scope }) => {
        const name = policyToolName(rawName, args);
        if (!protectedSink(name)) return { allow: true };
        const pending = pendingMcp.get(scope.runId);
        // mcp_call 已检查原始输入；真正派发时其内层 hook 使用独立调用 ID。
        if (pending && pending.innerCallId === undefined && callId !== pending.callId &&
            rawName === pending.name && isDeepStrictEqual(args, pending.args)) {
          pending.innerCallId = callId;
          return { allow: true };
        }
        const dispatch = rawName !== name ? args as { arguments: unknown } : undefined;
        const refs = valueRefs(args);
        const deniedRefs = refs.flatMap(ref => {
          const label = ledger.get(ref);
          return label && permits(label, name) ? [] : [{ ref, label }];
        });
        const control = controlFlow.get(propagateControlFlow === true ? undefined : scope.runId);
        const taintedControl = control && !permits(control, name);
        const violated = deniedRefs.length > 0 || taintedControl;
        await append(scope.runId, {
          phase: "intent", callId, toolName: name, refs, controlFlow: control, decision: violated ? onViolation : "allow",
        });
        if (!violated) {
          if (dispatch) trackMcpCall(scope, callId, name, dispatch.arguments);
          return { allow: true };
        }
        const reason = `CaMeL ${onViolation === "checkpoint" ? "需要批准" : "拒绝"}汇点 ${name}：${[
          ...(deniedRefs.length ? ["输入含未知或未经授权的值引用"] : []),
          ...(taintedControl ? [`${propagateControlFlow === true ? "会话" : "本次运行"}控制流含未经授权的外部来源`] : []),
        ].join("，")}`;
        if (onViolation === "checkpoint") {
          const policyHash = digest([schemaVersion, name, deniedRefs, control]);
          if (dispatch) {
            const decision = session.records().findLast(record => record.type === "checkpoint" &&
              record.checkpoint.runId === scope.runId && record.checkpoint.callId === callId &&
              record.checkpoint.toolName === rawName && record.checkpoint.hookOwner === ctx.name &&
              record.checkpoint.policyHash === policyHash && isDeepStrictEqual(record.checkpoint.args, args));
            if (decision?.type === "checkpoint" && decision.action === "approved") {
              trackMcpCall(scope, callId, name, dispatch.arguments);
            }
          }
          return { allow: "suspend", reason, policyHash, metadata: { refs } };
        }
        await append(scope.runId, { phase: "denied", callId, toolName: name, reason });
        return { allow: false, reason };
      }));

      ctx.defer(hooks.afterTool(ctx.name, async ({ name: rawName, callId, args, scope, result }) => {
        const pending = pendingMcp.get(scope.runId);
        if (pending?.innerCallId === callId) return;
        if (pending?.callId === callId) pending.clear();
        if (isDeniedResult(result)) return;
        const name = policyToolName(rawName, args);
        const value = labelOutput(resultRef(scope.runId, result), args, result, name);
        if (value === undefined && !protectedSink(name)) return;
        await append(scope.runId, { phase: "receipt", callId, toolName: name, isError: result.isError, value });
        if (value) remember(scope.runId, value);
      }));

      ctx.defer(hooks.onDenied(ctx.name, async ({ blockedBy, callId, name, args, reason, scope }) => {
        const pending = pendingMcp.get(scope.runId);
        if (pending?.callId === callId || pending?.innerCallId === callId) pending.clear();
        const key = `${scope.runId}:${callId}`;
        if (onViolation === "checkpoint" && blockedBy === ctx.name && !deniedCalls.has(key)) {
          deniedCalls.add(key);
          await append(scope.runId, { phase: "denied", callId, toolName: policyToolName(name, args), reason });
        }
      }));
    },
  };
}
