import { createHash } from "node:crypto";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { SessionToken, ToolsToken, validateToolArguments, type MessageRecord, type ToolResultOutput } from "@smelter/core";
import { token, type Plugin } from "@smelter/kernel";

export type LcmSource =
  | { readonly kind: "message"; readonly id: string }
  | { readonly kind: "node"; readonly id: string }
  | { readonly kind: "fragment"; readonly id: string; readonly start: number; readonly end: number };

export interface LcmNode {
  readonly id: string;
  readonly summary: string;
  readonly depth: number;
  readonly sources: readonly LcmSource[];
}

export interface LcmMemory {
  get(id: string): LcmNode | undefined;
  parents(id: string): readonly string[];
  summarize(input: { sources: readonly LcmSource[]; summary?: string; runId?: string }): Promise<LcmNode>;
}

export interface LcmMemoryOptions {
  summaryCharacters?: number;
}

export interface ContextSearchOptions {
  maxDepth?: number;
  maxReturnBytes?: number;
  maxArtifactBytes?: number;
}

export const LcmToken = token<LcmMemory>("LCM");

type SourceEntry =
  | { source: Extract<LcmSource, { kind: "node" }>; node: LcmNode }
  | { source: Extract<LcmSource, { kind: "message" }>; record: MessageRecord }
  | { source: Extract<LcmSource, { kind: "fragment" }>; fragment: string };

const nodeEvent = "lcm-node";
const nodeVersion = "1";
const maxSources = 64;
const maxSummaryCharacters = 8192;
const minPageBytes = 256;
const maxPageBytes = 32 * 1024;
const defaultPageBytes = 16 * 1024;
const readOnly = { readOnly: true, concurrencySafe: true };
const cursorProperties = {
  cursor: { type: "integer", minimum: 0, description: "原始条目的绝对下标，从 0 开始。" },
  offset: { type: "integer", minimum: 0, description: "当前条目序列化文本的 UTF-16 偏移，使用 next_offset 续读。" },
};

function integer(value: number, min: number, max: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${field} 须为 ${min} 到 ${max} 之间的整数`);
  }
}

function messageText({ message }: MessageRecord): string {
  return typeof message.content === "string" ? message.content
    : message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
}

function fragmentBoundary(text: string, offset: number): boolean {
  return !(/[\uD800-\uDBFF]/.test(text[offset - 1] ?? "") && /[\uDC00-\uDFFF]/.test(text[offset] ?? ""));
}

function makeNode(summary: string, depth: number, sources: readonly LcmSource[]): LcmNode {
  const body = { summary, depth, sources: Object.freeze(sources.map(source => Object.freeze(source))) };
  const id = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  return Object.freeze({ id, ...body });
}

function page(entries: Iterable<{ index: number; text: string }>, cursor: number, offset: number,
  end: number, scannedEnd: number, maxBytes: number, metadata: Record<string, unknown>): ToolResultOutput {
  integer(offset, 0, Number.MAX_SAFE_INTEGER, "offset");
  const reserved = JSON.stringify({ ...metadata, next_cursor: end, next_offset: Number.MAX_SAFE_INTEGER });
  let bytesLeft = maxBytes - Buffer.byteLength(reserved) - 1;
  let nextCursor = scannedEnd;
  let nextOffset = 0;
  let body = "";
  let offsetHandled = offset === 0;
  for (const { index, text } of entries) {
    const start = index === cursor ? offset : 0;
    if (index === cursor) offsetHandled = true;
    if (start > text.length || !fragmentBoundary(text, start)) throw new RangeError("offset 超出条目或落在字符内部");
    // 多看一个码元，以便 UTF-8 解码器在页尾保留完整字符。
    const bytes = Buffer.from(text.slice(start, start + bytesLeft + 1)).subarray(0, bytesLeft);
    const excerpt = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes, { stream: true });
    body += excerpt;
    bytesLeft -= Buffer.byteLength(excerpt);
    if (start + excerpt.length < text.length) {
      nextCursor = index;
      nextOffset = start + excerpt.length;
      break;
    }
  }
  if (!offsetHandled) throw new RangeError("offset 没有关联的条目，请使用返回的续页位置");
  const details = { ...metadata, ...(nextCursor < end ? { next_cursor: nextCursor, next_offset: nextOffset } : {}) };
  return { content: [{ type: "text", text: `${JSON.stringify(details)}\n${body}` }], details };
}

export function lcmMemoryPlugin(options: LcmMemoryOptions = {}): Plugin {
  const summaryCharacters = options.summaryCharacters ?? 1024;
  integer(summaryCharacters, 32, maxSummaryCharacters, "summaryCharacters");
  return {
    name: "lcm-memory",
    requires: [SessionToken, ToolsToken],
    setup(ctx) {
      const session = ctx.get(SessionToken);
      const nodes = new Map<string, LcmNode>();
      const parentIds = new Map<string, Set<string>>();
      const messages = new Map<string, MessageRecord>();
      let indexedCursor = 0;
      let pending = Promise.resolve();

      function sourceEntry(source: LcmSource): SourceEntry {
        if (source.kind === "node") {
          const node = nodes.get(source.id);
          if (!node) throw new Error(`LCM 子节点不存在：${source.id}`);
          return { source: { kind: source.kind, id: source.id }, node };
        }
        if (source.kind !== "message" && source.kind !== "fragment") throw new TypeError("LCM 来源类型无效");
        const record = messages.get(source.id);
        if (!record) throw new Error(`LCM 原始消息不存在：${source.id}`);
        if (source.kind === "message") return { source: { kind: source.kind, id: source.id }, record };
        const text = messageText(record);
        integer(source.start, 0, text.length, "fragment.start");
        integer(source.end, source.start, text.length, "fragment.end");
        if (!fragmentBoundary(text, source.start) || !fragmentBoundary(text, source.end)) {
          throw new RangeError("LCM 片段须位于完整字符边界");
        }
        return { source: { kind: source.kind, id: source.id, start: source.start, end: source.end },
          fragment: text.slice(source.start, source.end) };
      }

      function createNode(sources: readonly LcmSource[], providedSummary?: string): LcmNode {
        if (!Array.isArray(sources)) throw new TypeError("LCM sources 须为数组");
        integer(sources.length, 1, maxSources, "sources.length");
        if (providedSummary !== undefined && (typeof providedSummary !== "string" || !providedSummary.trim() ||
            providedSummary.length > maxSummaryCharacters)) throw new TypeError("LCM summary 为空或超过长度上限");
        const entries = sources.map(sourceEntry);
        const depth = Math.max(0, ...entries.map(entry => "node" in entry ? entry.node.depth + 1 : 0));
        const quota = Math.max(1, Math.floor((summaryCharacters - sources.length + 1) / sources.length));
        const summary = providedSummary ?? entries.map(entry => {
          const text = ("node" in entry ? entry.node.summary : "record" in entry ? messageText(entry.record) : entry.fragment).trim();
          if (!text) return `[${entry.source.kind}]`;
          const cut = fragmentBoundary(text, quota) ? quota : quota - 1;
          return text.slice(0, cut);
        }).join("\n");
        const end = fragmentBoundary(summary, summaryCharacters) ? summaryCharacters : summaryCharacters - 1;
        return makeNode(providedSummary ?? (summary.slice(0, end).trim() || "[LCM 来源]"), depth,
          entries.map(entry => entry.source));
      }

      function remember(node: LcmNode) {
        nodes.set(node.id, node);
        for (const source of node.sources) {
          if (source.kind !== "node") continue;
          const parents = parentIds.get(source.id) ?? new Set<string>();
          parents.add(node.id);
          parentIds.set(source.id, parents);
        }
      }

      function refresh() {
        if (indexedCursor === session.cursor) return;
        for (const record of session.records().slice(indexedCursor)) {
          if (record.type === "message") messages.set(record.id, record);
          if (record.type === "plugin-event" && record.owner === ctx.name && record.eventType === nodeEvent) {
            const { kind, id, summary, depth, sources } = record.payload;
            if (kind !== nodeEvent || record.schemaVersion !== nodeVersion || typeof summary !== "string" || nodes.has(String(id))) {
              throw new Error("LCM 节点记录的类型、版本、摘要或 ID 无效");
            }
            const node = createNode(sources as LcmSource[], summary);
            if (node.id !== id || node.depth !== depth) throw new Error("LCM 节点记录的 SHA-256 或深度无效");
            remember(node);
          }
          indexedCursor++;
        }
      }

      refresh();
      ctx.provide(LcmToken, {
        get(id) { refresh(); return nodes.get(id); },
        parents(id) { refresh(); return Object.freeze([...(parentIds.get(id) ?? [])]); },
        summarize(input) {
          const saved = structuredClone(input);
          const operation = pending.then(async () => {
            refresh();
            const node = createNode(saved.sources, saved.summary);
            const existing = nodes.get(node.id);
            if (existing) return existing;
            await session.appendPluginEvent({ owner: ctx.name, schemaVersion: nodeVersion, runId: saved.runId,
              eventType: nodeEvent, payload: { kind: nodeEvent, ...node } });
            // 写入确认后按日志顺序索引，处理并发插入的普通会话记录。
            refresh();
            return nodes.get(node.id)!;
          });
          pending = operation.then(() => {}, () => {});
          return operation;
        },
      });
      ctx.defer(() => pending);

      const schema = {
        name: "lcm_expand",
        description: "按节点 ID 读取摘要、直接子节点和原始消息引用。子节点用其 ID 逐层展开。按 next_cursor 和 next_offset 续读。",
        parameters: { type: "object", additionalProperties: false, required: ["id"], properties: {
          id: { type: "string", minLength: 1 }, ...cursorProperties,
        } },
      };
      ctx.defer(ctx.get(ToolsToken).register(ctx.name, {
        schema, effects: readOnly,
        async execute(args, { signal }) {
          signal.throwIfAborted();
          validateToolArguments(schema, args);
          const { id, cursor = 0, offset = 0 } = args as { id: string; cursor?: number; offset?: number };
          refresh();
          const node = nodes.get(id);
          if (!node) throw new Error(`LCM 节点不存在：${id}`);
          const end = node.sources.length + 1;
          integer(cursor, 0, end, "cursor");
          const entries = (function* () {
            for (let index = cursor; index < end; index++) {
              signal.throwIfAborted();
              if (index === 0) {
                yield { index, text: `${JSON.stringify({ summary: node.summary, depth: node.depth })}\n` };
                continue;
              }
              const entry = sourceEntry(node.sources[index - 1]);
              const result = "node" in entry ? { source: entry.source, summary: entry.node.summary, depth: entry.node.depth } : entry;
              yield { index, text: `${JSON.stringify(result)}\n` };
            }
          })();
          return page(entries, cursor, offset, end, end, defaultPageBytes, { id, count: end });
        },
      }));
    },
  };
}

type SearchArgs = {
  source?: "session" | "artifact";
  path?: string;
  mode?: "keyword" | "regex" | "segment";
  query?: string;
  segments?: { start: number; end: number }[];
  snapshot_end?: number;
  cursor?: number;
  offset?: number;
  max_bytes?: number;
};

async function regexMatches(pattern: RegExp, rows: string[], signal: AbortSignal): Promise<boolean[]> {
  // 模型提供的正则可能回溯过久，放在有截止时间且可终止的线程执行。
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    parentPort.postMessage(workerData.rows.map(row => workerData.pattern.test(row)));
  `, { eval: true, execArgv: [], workerData: { pattern, rows } });
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
  try {
    const [matches] = await once(worker, "message", { signal: bounded });
    return matches as boolean[];
  } catch (error) {
    bounded.throwIfAborted();
    throw error;
  } finally {
    await worker.terminate();
  }
}

export function contextSearchPlugin(options: ContextSearchOptions = {}): Plugin {
  const maxDepth = options.maxDepth ?? 4;
  const returnBytes = options.maxReturnBytes ?? defaultPageBytes;
  const artifactBytes = options.maxArtifactBytes ?? 1024 * 1024;
  integer(maxDepth, 1, 16, "maxDepth");
  integer(returnBytes, minPageBytes, maxPageBytes, "maxReturnBytes");
  integer(artifactBytes, 1, 16 * 1024 * 1024, "maxArtifactBytes");
  const schema = {
    name: "search_context",
    description: "只读检查会话日志或 UTF-8 文本工件，支持关键词、正则和分段。保留检索条件，用 next_cursor 和 next_offset 续页。会话续页须同时传回 snapshot_end。",
    parameters: { type: "object", additionalProperties: false, properties: {
      source: { enum: ["session", "artifact"], default: "session" },
      path: { type: "string", minLength: 1, description: "source 为 artifact 时指定执行环境中的文件路径。" },
      mode: { enum: ["keyword", "regex", "segment"], default: "segment" },
      query: { type: "string", minLength: 1, maxLength: 512, description: "区分大小写；每条日志或每行文本分别匹配。" },
      segments: { type: "array", maxItems: maxDepth, items: { type: "object", required: ["start", "end"],
        properties: { start: { type: "integer", minimum: 0 }, end: { type: "integer", minimum: 0 } } },
        description: "每层为相对于上一层的 [start, end) 范围，从 0 开始。" },
      snapshot_end: { type: "integer", minimum: 0, description: "会话首次检视返回的原始记录范围终点。续页沿用，避免读入期间追加的消息。" },
      ...cursorProperties, max_bytes: { type: "integer", minimum: minPageBytes, maximum: returnBytes, default: returnBytes },
    } },
  };
  return {
    name: "context-search",
    requires: [SessionToken, ToolsToken],
    setup(ctx) {
      const session = ctx.get(SessionToken);
      ctx.defer(ctx.get(ToolsToken).register(ctx.name, {
        schema, effects: readOnly,
        async execute(args, { cwd, environment, signal }) {
          signal.throwIfAborted();
          validateToolArguments(schema, args);
          const { source = "session", path, mode = "segment", query, segments = [], snapshot_end: requestedEnd, cursor, offset = 0,
            max_bytes: maxBytes = returnBytes } = args as SearchArgs;
          if ((source === "artifact") !== (path !== undefined) || path?.includes("\0")) {
            throw new Error("仅 artifact 来源须提供不含 NUL 的 path");
          }
          if ((mode !== "segment") !== (query !== undefined) || (query?.length ?? 0) > 512) {
            throw new Error("仅 keyword 或 regex 模式须提供 1 到 512 个字符的 query");
          }
          if (source === "artifact" && requestedEnd !== undefined) throw new Error("snapshot_end 仅适用于会话记录");
          const pattern = mode === "regex" ? new RegExp(query!, "u") : undefined;
          integer(segments.length, 0, maxDepth, "segments 深度");
          integer(maxBytes, minPageBytes, returnBytes, "max_bytes");
          let rows: readonly unknown[];
          if (path !== undefined) {
            const target = await environment.resolvePath(path, cwd);
            const bytes = await environment.readBytes(target, artifactBytes + 1, signal);
            signal.throwIfAborted();
            if (bytes.length > artifactBytes) throw new RangeError(`工件超过读取上限 ${artifactBytes} 字节`);
            if (bytes.includes(0)) throw new Error("工件包含 NUL，须为 UTF-8 文本");
            const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
            rows = text ? text.split(/\r?\n/) : [];
          } else {
            rows = session.records();
          }
          const snapshotEnd = requestedEnd ?? rows.length;
          integer(snapshotEnd, 0, rows.length, "snapshot_end");
          let start = 0;
          let end = snapshotEnd;
          for (const segment of segments) {
            if (!segment || typeof segment !== "object") throw new TypeError("segment 须包含 start 和 end");
            integer(segment.start, 0, end - start, "segment.start");
            integer(segment.end, segment.start, end - start, "segment.end");
            end = start + segment.end;
            start += segment.start;
          }
          const from = cursor ?? start;
          integer(from, start, end, "cursor");
          const scanEnd = Math.min(from + 128, end);
          const rowText = (row: unknown) => typeof row === "string" ? row : JSON.stringify(row);
          const candidates = pattern && from < scanEnd ? rows.slice(from, scanEnd).map(rowText) : undefined;
          const matches = pattern && candidates ? await regexMatches(pattern, candidates, signal) : undefined;
          signal.throwIfAborted();
          const entries = (function* () {
            for (let index = from; index < scanEnd; index++) {
              signal.throwIfAborted();
              if (matches && !matches[index - from]) continue;
              const text = candidates?.[index - from] ?? rowText(rows[index]);
              if (mode === "keyword" && !text.includes(query!)) continue;
              const value = source === "artifact" ? JSON.stringify({ index, text }) : `{"index":${index},"record":${text}}`;
              yield { index, text: `${value}\n` };
            }
          })();
          return page(entries, from, offset, end, scanEnd, maxBytes, { source, start, end, depth: segments.length,
            ...(source === "session" ? { snapshot_end: snapshotEnd } : {}) });
        },
      }));
    },
  };
}
