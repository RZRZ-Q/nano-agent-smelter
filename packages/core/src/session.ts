import { randomUUID } from "node:crypto";
import type { Plugin } from "@smelter/kernel";
import {
  SessionToken,
  StoreToken,
  type SessionRecord,
  type RequestRecord,
  type Session,
} from "./contracts.js";
import { projectContext } from "./context-history.js";
import { extractRequestBlobs, SessionLogValidator, resolveRequestMessages } from "./session-log.js";

export interface SessionOptions {
  cwd?: string;
  parentSessionId?: string;
  forkAtCursor?: number;
  branch?: string;
  expectedRevision?: number;
}

function normalize<T>(value: T): T {
  const json = JSON.stringify(value, function (this: unknown, _key, item: unknown) {
    const type = typeof item;
    if (type === "function" || type === "symbol" || type === "bigint" ||
        (type === "number" && !Number.isFinite(item)) ||
        (item === undefined && Array.isArray(this)) ||
        (item !== null && typeof item === "object" && Object.getOwnPropertySymbols(item).length)) {
      throw new TypeError("Session 记录包含不能用 JSON 表示的值");
    }
    return item;
  });
  if (json === undefined) throw new TypeError("Session 记录必须可序列化为 JSON");
  return JSON.parse(json) as T;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

export function sessionPlugin(options: SessionOptions = {}): Plugin {
  return {
    name: "session",
    requires: [StoreToken],
    async setup(ctx) {
      const store = ctx.get(StoreToken);
      const records = normalize(await store.load());
      const validator = new SessionLogValidator();
      for (const record of records) validator.append(deepFreeze(record));
      if (validator.header && options.cwd !== undefined && validator.header.cwd !== options.cwd) {
        throw new Error(`session cwd 不匹配：记录 ${validator.header.cwd}，请求 ${options.cwd}`);
      }
      if (options.expectedRevision !== undefined && options.expectedRevision !== validator.revision) {
        throw new Error(`会话配置已改变：预期 revision ${options.expectedRevision}，实际 ${validator.revision}`);
      }

      let writable = true;
      let closed = false;
      let queue: Promise<void> = Promise.resolve();
      function enqueue<T>(operation: () => Promise<T>): Promise<T> {
        if (closed) return Promise.reject(new Error("Session 已关闭"));
        const pending = queue.then(() => {
          if (!writable) throw new Error("Session 写入已失败，必须关闭后重新打开");
          return operation();
        });
        queue = pending.then(() => {}, () => {});
        return pending;
      }

      async function persist(record: SessionRecord, apply = validator.prepare(record)): Promise<void> {
        const saved = structuredClone(record);
        try {
          if (record.type === "budget-reservation") await store.append(saved, { sync: true });
          else await store.append(saved);
        } catch (error) {
          writable = false;
          throw error;
        }
        deepFreeze(record);
        apply();
        records.push(record);
      }

      async function commit<T extends SessionRecord>(record: T, prepare?: (saved: T) => void): Promise<T> {
        const saved = normalize(record);
        return enqueue(async () => {
          prepare?.(saved);
          await persist(saved);
          return structuredClone(saved);
        });
      }

      ctx.defer(async () => {
        closed = true;
        await queue;
      });
      const header = validator.header ?? await commit({
        type: "session",
        version: 4,
        sessionId: randomUUID(),
        createdAt: new Date().toISOString(),
        cwd: options.cwd ?? process.cwd(),
        parentSessionId: options.parentSessionId,
        forkAtCursor: options.forkAtCursor,
        branch: options.branch,
      });

      const session: Session = {
        get header() { return structuredClone(header); },
        get writable() { return writable && !closed; },
        get cursor() { return records.length; },
        get projectionVersion() { return validator.projectionVersion; },
        latestConfiguration() { return session.configuration(validator.revision); },
        configuration(revision) {
          const record = validator.configurations.get(revision);
          return record && structuredClone(record);
        },
        configure(input) {
          return commit({ ...input, type: "configuration", revision: 0 }, (saved) => {
            saved.revision = validator.revision + 1;
          });
        },
        snapshot() { return [...validator.messages]; },
        activeContext() { return projectContext(validator.messages, validator.latestCompaction); },
        latestCompaction() {
          const record = validator.latestCompaction;
          return record && structuredClone(record);
        },
        records() { return [...records]; },
        resolveRequestMessages(request) { return resolveRequestMessages(request, validator.blobs); },
        startRun(input) { return commit({ ...input, type: "run-start", timestamp: Date.now() }); },
        appendSupplement(runId, text, inputId) {
          return commit({ type: "supplement", id: randomUUID(), runId, text, inputId, timestamp: Date.now() });
        },
        pendingSupplements() { return structuredClone([...validator.pendingSupplements.values()]); },
        appendMessage(runId, message, supplementId) {
          return commit({ type: "message", id: randomUUID(), runId, message, supplementId });
        },
        async appendRequest(input) {
          const { messages, ...rest } = normalize(input);
          const timestamp = Date.now();
          return enqueue(async () => {
            const { blobs, messageHashes } = extractRequestBlobs(messages, validator.blobs);
            const request: RequestRecord = { ...rest, type: "request", timestamp, messageHashes };
            const writes = [...blobs.values()].map((blob) => ({ blob, apply: validator.prepare(blob) }));
            const apply = validator.prepare(request, blobs);
            // 先验证整批，再写 blob 和引用。中途失败时，已提交的未引用 blob 仍可安全恢复。
            for (const write of writes) await persist(write.blob, write.apply);
            await persist(request, apply);
            return structuredClone(request);
          });
        },
        appendAuxResponse(input) { return commit({ ...input, type: "aux-response", timestamp: Date.now() }); },
        appendCompaction(input) { return commit({ ...input, type: "compaction" }); },
        appendCheckpoint(input) { return commit({ ...input, type: "checkpoint" }); },
        pendingCheckpoints() { return structuredClone([...validator.pendingCheckpoints.values()]); },
        interruptedToolBatch() { return structuredClone(validator.interruptedToolBatch()); },
        appendBudget(record) { return commit(record); },
        appendPluginEvent(input) { return commit({ ...input, type: "plugin-event", timestamp: Date.now() }); },
        endRun(result) { return commit({ type: "run-end", result }); },
        lastRequest() {
          const record = validator.lastRequest;
          return record && structuredClone(record);
        },
      };
      ctx.provide(SessionToken, session);
    },
  };
}
