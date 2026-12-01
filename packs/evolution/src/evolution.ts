import { resolve } from "node:path";
import {
  CommandsToken, ResourcesToken, SessionToken,
  type FixedResourceProvider, type PluginEventRecord, type ResourceSource, type RunStartRecord, type SessionRecord,
  type SkillIndexEntry, type TailObservation, type UserMessage,
} from "@smelter/core";
import { token, type Awaitable, type Plugin } from "@smelter/kernel";
import { readEvolutionPrompt, readSkillMetadata } from "./adapters.js";
import type {
  AcceptEvolutionInput, EvolutionStore, EvolutionVersionRef, ProposeEvolutionInput, RollbackEvolutionInput,
} from "./store.js";

export interface EvolutionFeedbackContext {
  sourceRunId?: string;
  userInputs: { kind: "initial" | "supplement"; id: string; content: UserMessage["content"] }[];
}

export function collectFeedbackContext(records: readonly SessionRecord[], sourceRunId?: string): EvolutionFeedbackContext {
  sourceRunId ??= records.findLast((record): record is RunStartRecord =>
    record.type === "run-start" && record.kind === "task")?.runId;
  const userInputs: EvolutionFeedbackContext["userInputs"] = [];
  if (sourceRunId === undefined) return { userInputs };
  const includedSupplements = new Set<string>();
  for (const record of records) {
    if (record.type === "request" && record.runId === sourceRunId) {
      for (const id of record.supplementIds ?? []) includedSupplements.add(id);
    } else if (record.type === "message" && record.runId === sourceRunId && record.message.role === "user") {
      if (record.supplementId !== undefined) includedSupplements.add(record.supplementId);
      else if (!userInputs.length) userInputs.push({ kind: "initial", id: record.id, content: record.message.content });
    }
  }
  // 补充原文只取运行中补充记录，请求和物化消息只提供关联 ID。
  for (const record of records) {
    if (record.type === "supplement" && (record.runId === sourceRunId || includedSupplements.has(record.id))) {
      userInputs.push({ kind: "supplement", id: record.id, content: record.text });
    }
  }
  return { sourceRunId, userInputs };
}

type FeedbackProposalContext = EvolutionFeedbackContext & { sourceRunId: string; sourceSessionId: string; note: string };
type EvolutionPin = EvolutionVersionRef & { versionHash?: string };
type FixedEvolutionPin = EvolutionVersionRef & { versionHash: string };

export interface EvolutionOptions {
  store: EvolutionStore;
  /** 显式给定时作为本次加载的完整资源固定集合。 */
  pins?: readonly EvolutionPin[];
  proposeFromFeedback?: (
    context: FeedbackProposalContext, signal: AbortSignal,
  ) => Awaitable<ProposeEvolutionInput | undefined>;
}

export interface EvolutionService {
  propose(input: ProposeEvolutionInput): ReturnType<EvolutionStore["propose"]>;
  accept(input: AcceptEvolutionInput): ReturnType<EvolutionStore["accept"]>;
  rollback(input: RollbackEvolutionInput): ReturnType<EvolutionStore["rollback"]>;
  feedback(note: string): Promise<Awaited<ReturnType<EvolutionStore["propose"]>> | undefined>;
}

export const EvolutionToken = token<EvolutionService>("Evolution");

function isFixedEvolutionPin(value: unknown): value is FixedEvolutionPin {
  const pin = value as Partial<FixedEvolutionPin> | null | undefined;
  return (pin?.kind === "skill" || pin?.kind === "prompt") &&
    typeof pin.name === "string" && typeof pin.versionId === "string" && typeof pin.versionHash === "string";
}

async function fixedResources(store: EvolutionStore, pins: readonly EvolutionPin[], owner: string, signal: AbortSignal) {
  const fixed: FixedEvolutionPin[] = [];
  const skills: SkillIndexEntry[] = [];
  const sources: ResourceSource[] = [];
  const prompts: string[] = [];
  const tailObservations: TailObservation[] = [];
  const filesByPath = new Map<string, { bytes: Buffer; hash: string }>();
  const targets = new Set<string>();
  for (const ref of pins) {
    signal.throwIfAborted();
    const target = `${ref.kind}/${ref.name}`;
    if (targets.has(target)) throw new Error(`固定演化资源重复：${target}`);
    targets.add(target);
    const { files, directory, version } = await store.readVersion(ref);
    const { kind, name, versionId, versionHash } = version;
    if ((ref.versionHash !== undefined && versionHash !== ref.versionHash) ||
        !await store.wasAccepted(ref, versionHash)) {
      throw new Error(`演化版本尚未接受或 versionHash 与固定记录不符：${target} ${versionId}`);
    }
    fixed.push({ kind, name, versionId, versionHash });
    for (const [name, bytes] of Object.entries(files)) {
      const path = resolve(directory, name);
      const hash = version.manifest[name].sha256;
      sources.push({ kind: "fixed", path, hash });
      filesByPath.set(path, { bytes, hash });
    }
    if (kind === "skill") {
      const path = resolve(directory, "SKILL.md");
      skills.push({ ...readSkillMetadata(files["SKILL.md"]), path, source: "fixed", bodyHash: version.manifest["SKILL.md"].sha256 });
    } else if (kind === "prompt") {
      const { text, placement } = readEvolutionPrompt(files["PROMPT.md"]);
      if (placement === "static") prompts.push(text);
      else tailObservations.push({
        id: `prompt:${name}:${versionId}`, owner, source: resolve(directory, "PROMPT.md"),
        text, createdAt: version.createdAt, stable: true,
      });
    }
  }
  signal.throwIfAborted();
  const snapshot = {
    sources, skills, staticInstructions: prompts.join("\n\n"), tailObservations,
    async readOverride(path, requestSignal) {
      requestSignal.throwIfAborted();
      const file = filesByPath.get(path);
      if (!file) return;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
      if (text.includes("\0")) throw new Error(`固定资源含 NUL：${path}`);
      return { text, hash: file.hash };
    },
  } satisfies Awaited<ReturnType<FixedResourceProvider["provide"]>>;
  return { fixed, snapshot };
}

type EvolutionChangeEvent = "evolution-proposed" | "evolution-accepted" | "evolution-rolled-back";
type EvolutionEvent = EvolutionChangeEvent | "evolution-feedback" | "evolution-pins";

export function evolutionPlugin({ store, pins, proposeFromFeedback }: EvolutionOptions): Plugin {
  return {
    name: "evolution",
    requires: [SessionToken, CommandsToken, ResourcesToken],
    async setup(ctx) {
      const session = ctx.get(SessionToken);
      const commands = ctx.get(CommandsToken);
      const resources = ctx.get(ResourcesToken);
      const saved = session.records().find((entry): entry is PluginEventRecord =>
        entry.type === "plugin-event" && (
          (entry.owner === ctx.name && entry.eventType === "evolution-pins") ||
          (entry.owner === "forge" && entry.eventType === "forge-pins")
        ));
      let selected = pins;
      if (selected === undefined && saved) {
        const restored = saved.payload.pins;
        if (saved.schemaVersion !== "1" || !Array.isArray(restored) || !restored.every(isFixedEvolutionPin)) {
          throw new Error(`会话 ${saved.eventType} 记录无效`);
        }
        selected = restored;
      }
      const { fixed, snapshot } = await fixedResources(store,
        (selected ?? await store.selections()).filter(({ kind }) => kind === "skill" || kind === "prompt"),
        ctx.name, ctx.signal);
      if (!saved) await record("evolution-pins", { pins: fixed });
      ctx.defer(resources.registerProvider({
        owner: ctx.name,
        async provide(signal) {
          signal.throwIfAborted();
          return snapshot;
        },
      }));

      function checkWritable() {
        ctx.signal.throwIfAborted();
        if (!session.writable) throw new Error("会话不可写，无法记录演化事件");
      }

      async function record(eventType: EvolutionEvent, payload: Record<string, unknown>, runId?: string) {
        await session.appendPluginEvent({ owner: ctx.name, schemaVersion: "1", eventType, runId, payload });
      }

      async function recordChange(
        eventType: EvolutionChangeEvent,
        payload: EvolutionVersionRef & Record<string, unknown>, runId?: string,
      ) {
        try {
          await record(eventType, payload, runId);
        } catch (cause) {
          const { kind, name, versionId } = payload;
          throw new Error(`已保存 ${kind}/${name} ${versionId}，会话演化事件写入失败`, { cause });
        }
      }

      async function propose(input: ProposeEvolutionInput, runId?: string) {
        checkWritable();
        const version = await store.propose(input);
        const { kind, name, versionId, versionHash, baseSelection, provenance } = version;
        await recordChange("evolution-proposed", { kind, name, versionId, versionHash, baseSelection, provenance }, runId);
        return version;
      }

      const evolution: EvolutionService = {
        propose: (input) => propose(input),
        async accept(input) {
          checkWritable();
          const selection = await store.accept(input);
          await recordChange("evolution-accepted", { ...selection, baseSelection: input.baseSelection });
          return selection;
        },
        async rollback(input) {
          checkWritable();
          const selection = await store.rollback(input);
          await recordChange("evolution-rolled-back", { ...selection, baseSelection: input.baseSelection });
          return selection;
        },
        async feedback(note) {
          checkWritable();
          if (!note.trim()) throw new Error("用法：/feedback <说明>");
          const { sourceRunId, userInputs } = collectFeedbackContext(session.records());
          await record("evolution-feedback", { note, sourceRunId, inputIds: userInputs.map(({ id }) => id) }, sourceRunId);
          if (!proposeFromFeedback || sourceRunId === undefined) return;
          const sourceSessionId = session.header.sessionId;
          const candidate = await proposeFromFeedback({ sourceRunId, sourceSessionId, userInputs, note }, ctx.signal);
          if (candidate) return await propose(candidate, sourceRunId);
        },
      };
      ctx.provide(EvolutionToken, evolution);

      ctx.defer(commands.register(ctx.name, {
        name: "evolution",
        description: "查看当前演化选择、会话固定资源和待接受提案",
        async run({ write }) {
          const [selected, versions] = await Promise.all([store.selections(), store.list()]);
          const proposals = [];
          for (const version of versions) {
            if (!await store.wasAccepted(version)) proposals.push(version);
          }
          const lines = (refs: readonly EvolutionVersionRef[]) => refs.length
            ? refs.map(({ kind, name, versionId }) => `- ${kind}/${name} ${versionId}`).join("\n") : "- 无";
          await write(`已选择的版本\n${lines(selected)}\n会话固定资源\n${lines(fixed)}\n待接受提案\n${lines(proposals)}`);
        },
      }));
      ctx.defer(commands.register(ctx.name, {
        name: "feedback",
        description: "记录反馈，可生成演化提案（/feedback <说明>）",
        async run({ args, write }) {
          const version = await evolution.feedback(args);
          await write(version ? `已记录反馈并保存提案 ${version.kind}/${version.name} ${version.versionId}` : "已记录反馈");
        },
      }));
      ctx.defer(commands.register(ctx.name, {
        name: "rollback",
        description: "回滚至上一已接受版本（/rollback <类型> <名称>）",
        async run({ args, write }) {
          const [kind, name, extra] = args.trim().split(/\s+/);
          if ((kind !== "skill" && kind !== "prompt" && kind !== "plugin" && kind !== "program") || !name || extra !== undefined) {
            throw new Error("用法：/rollback <skill|prompt|plugin|program> <名称>");
          }
          const current = await store.selection({ kind, name });
          if (!current) throw new Error(`没有可回滚的演化选择：${kind}/${name}`);
          const selection = await evolution.rollback({ kind, name, baseSelection: current.selectionHash });
          await write(`已回滚 ${kind}/${name} 至 ${selection.versionId}`);
        },
      }));
    },
  };
}
