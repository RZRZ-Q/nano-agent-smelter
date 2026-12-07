import { createHash } from "node:crypto";
import type { Plugin } from "@smelter/kernel";
import { HooksToken, type ContextNote, type HookRegistry, type StaticContribution } from "./contracts.js";

type Registration<K extends keyof HookRegistry> = Parameters<HookRegistry[K]>[1];
type Entry<F> = { owner: string; fn: F };

async function invoke<T>(owner: string, hook: string, signal: AbortSignal, fn: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted();
  try {
    const result = await fn();
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (signal.aborted && error === signal.reason) throw error;
    throw new Error(`${hook} Hook（插件 ${owner}）失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export function hooksPlugin(): Plugin {
  return {
    name: "hooks",
    requires: [],
    setup(ctx) {
      const prefixes = new Set<Entry<Registration<"staticPrefix">>>();
      const tails = new Set<Entry<Registration<"tailContext">>>();
      const before = new Set<Entry<Registration<"beforeTool">>>();
      const after = new Set<Entry<Registration<"afterTool">>>();
      const denials = new Set<Entry<Registration<"onDenied">>>();
      const settlers = new Set<Entry<Registration<"beforeSettle">>>();
      let sealed = false;

      function register<F>(entries: Set<Entry<F>>, owner: string, fn: F) {
        if (sealed) throw new Error(`Hooks 已封闭，插件 ${owner} 不能新增注册`);
        const entry = { owner, fn };
        entries.add(entry);
        return () => { entries.delete(entry); };
      }

      ctx.provide(HooksToken, {
        beforeSettle(owner, fn) { return register(settlers, owner, fn); },
        async settle(input) {
          const decisions = [];
          for (const { owner, fn } of settlers) {
            const decision = await invoke(owner, "beforeSettle", input.scope.signal, async () => {
              const result = await fn({ ...input, result: structuredClone(input.result) });
              if (result === undefined) return undefined;
              if (!result || typeof result !== "object" || typeof result.notice !== "string" ||
                  (result.failure !== undefined && typeof result.failure !== "string") ||
                  (result.retry !== undefined && typeof result.retry !== "boolean")) {
                throw new TypeError("beforeSettle Hook 返回了无效的决策");
              }
              return result;
            });
            if (decision) decisions.push({ ...decision, owner });
          }
          return decisions;
        },
        staticPrefix(owner, fn) { return register(prefixes, owner, fn); },
        tailContext(owner, fn) { return register(tails, owner, fn); },
        beforeTool(owner, fn) { return register(before, owner, fn); },
        afterTool(owner, fn) { return register(after, owner, fn); },
        onDenied(owner, fn) { return register(denials, owner, fn); },
        async collectStaticPrefixes() {
          const contributions: StaticContribution[] = [];
          for (const { owner, fn } of prefixes) {
            const contribution = await invoke(owner, "staticPrefix", ctx.signal, fn);
            if (contribution !== undefined) {
              contributions.push({ owner, text: contribution, hash: createHash("sha256").update(contribution).digest("hex") });
            }
          }
          return contributions;
        },
        async prepareTail(input) {
          input.signal.throwIfAborted();
          const observations = [...structuredClone(input.tailObservations)];
          const owners: string[] = [];
          const notes: ContextNote[] = [];
          for (const { owner, fn } of tails) {
            const ownNotes: ContextNote[] = [];
            const returned = await invoke(owner, "tailContext", input.signal, () => fn({
              ...input,
              committedMessages: structuredClone(input.committedMessages),
              tailObservations: structuredClone(observations),
              note(data) { ownNotes.push({ owner, data: structuredClone(data) }); },
            }));
            if (returned) observations.push(...structuredClone(Array.isArray(returned) ? returned : [returned]));
            notes.push(...ownNotes);
            owners.push(owner);
          }
          return { observations, owners, notes };
        },
        async checkTool(input, approvals = []) {
          input.signal.throwIfAborted();
          const notices: { owner: string; text: string }[] = [];
          const remainingApprovals = [...approvals];
          for (const { owner, fn } of before) {
            const result = await invoke(owner, "beforeTool", input.signal, async () => {
              const decision = await fn({
                ...input, args: structuredClone(input.args),
                ...(input.effects ? { effects: { ...input.effects } } : {}),
              });
              if (!decision || ![true, false, "suspend"].includes(decision.allow) ||
                  (decision.allow !== true && typeof decision.reason !== "string") ||
                  (decision.allow === "suspend" && (typeof decision.policyHash !== "string" || !decision.policyHash)) ||
                  (decision.notice !== undefined && typeof decision.notice !== "string")) {
                throw new TypeError("beforeTool Hook 返回了无效的决策");
              }
              return decision;
            });
            if (result.notice !== undefined) notices.push({ owner, text: result.notice });
            if (result.allow === false) return { decision: "deny", reason: result.reason, blockedBy: owner, notices };
            if (result.allow === "suspend") {
              const approved = remainingApprovals.findIndex(approval => approval.hookOwner === owner &&
                approval.callId === input.callId && approval.policyHash === result.policyHash);
              if (approved >= 0) {
                remainingApprovals.splice(approved, 1);
                continue;
              }
              return { decision: "suspend", reason: result.reason, blockedBy: owner, policyHash: result.policyHash,
                ...(result.metadata !== undefined ? { metadata: structuredClone(result.metadata) } : {}), notices };
            }
          }
          return { decision: "allow", notices };
        },
        async notifyAfterTool(input) {
          input.signal.throwIfAborted();
          for (const { owner, fn } of after) {
            await invoke(owner, "afterTool", input.signal, () => fn({
              ...input, args: structuredClone(input.args), result: structuredClone(input.result),
            }));
          }
        },
        async notifyDenied(input) {
          input.signal.throwIfAborted();
          for (const { owner, fn } of denials) {
            await invoke(owner, "onDenied", input.signal, () => fn({ ...input, args: structuredClone(input.args) }));
          }
        },
        seal() { sealed = true; },
      });
      ctx.defer(() => {
        for (const entries of [prefixes, tails, before, after, denials, settlers]) entries.clear();
        sealed = true;
      });
    },
  };
}
