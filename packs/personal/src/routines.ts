import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { SessionToken, ToolsToken } from "@smelter/core";
import { token, type Awaitable, type Plugin } from "@smelter/kernel";
import { matchesCron, type ScheduledJob } from "./scheduler.js";

export interface RoutineDefinition {
  id: string;
  name: string;
  prompt: string;
  sessionId: string;
  intervalMs?: number;
  cron?: string;
  minCooldownMs?: number;
  maxRuns?: number;
  preFilterQuestion?: string;
  enabled: boolean;
  updatedAt: number;
}

export type RoutineUpsertInput = Omit<RoutineDefinition, "enabled" | "updatedAt"> & {
  enabled?: boolean;
};

export interface RoutineStoreOptions {
  /** 允许的最小轮询间隔（毫秒），防止误配高频空转，默认 60_000。 */
  minIntervalMs?: number;
  now?: () => number;
}

export interface RoutineStore {
  readonly filePath: string;
  list(): Promise<RoutineDefinition[]>;
  upsert(input: RoutineUpsertInput): Promise<RoutineDefinition>;
  setEnabled(id: string, enabled: boolean): Promise<RoutineDefinition>;
  remove(id: string): Promise<boolean>;
  toScheduledJobs(): Promise<ScheduledJob[]>;
}

export const RoutineStoreToken = token<RoutineStore>("RoutineStore");

const routineIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const positiveInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

async function assertNoSymlink(target: string): Promise<void> {
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) throw new Error(`例程存储路径不能是符号链接：${target}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await assertNoSymlink(dir);
  await assertNoSymlink(filePath);
  const temp = join(dir, `.routines-${randomUUID()}.tmp`);
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(payload, null, 2) + "\n", "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(temp).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await rename(temp, filePath);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

function validateRoutine(input: RoutineUpsertInput, minIntervalMs: number, updatedAt: number): RoutineDefinition {
  if (!nonblank(input.id) || !routineIdPattern.test(input.id.trim())) {
    throw new Error("例程 id 必须为 1-64 位字母、数字或 ._- 组合");
  }
  if (!nonblank(input.name) || !nonblank(input.prompt) || !nonblank(input.sessionId)) {
    throw new Error("例程需要非空的 name、prompt 与 sessionId");
  }
  const hasInterval = input.intervalMs !== undefined;
  const hasCron = input.cron !== undefined;
  if (hasInterval === hasCron) {
    throw new Error("例程必须且只能设置 intervalMs 或 cron 其中一项");
  }
  if (hasInterval) {
    if (!positiveInt(input.intervalMs) || input.intervalMs < minIntervalMs) {
      throw new Error(`例程 intervalMs 必须为不小于 ${minIntervalMs} 的正整数`);
    }
  }
  if (hasCron) {
    if (!nonblank(input.cron)) throw new Error("例程 cron 不能为空");
    matchesCron(input.cron.trim(), new Date(0));
  }
  if (input.minCooldownMs !== undefined && input.minCooldownMs !== 0 && !positiveInt(input.minCooldownMs)) {
    throw new Error("例程 minCooldownMs 必须为非负整数");
  }
  if (input.maxRuns !== undefined && !positiveInt(input.maxRuns)) {
    throw new Error("例程 maxRuns 必须为正整数");
  }
  if (input.preFilterQuestion !== undefined && !nonblank(input.preFilterQuestion)) {
    throw new Error("例程 preFilterQuestion 不能为空字符串");
  }
  return {
    id: input.id.trim(),
    name: input.name.trim(),
    prompt: input.prompt.trim(),
    sessionId: input.sessionId.trim(),
    ...(hasInterval ? { intervalMs: input.intervalMs } : {}),
    ...(hasCron ? { cron: input.cron!.trim() } : {}),
    ...(input.minCooldownMs !== undefined ? { minCooldownMs: input.minCooldownMs } : {}),
    ...(input.maxRuns !== undefined ? { maxRuns: input.maxRuns } : {}),
    ...(input.preFilterQuestion !== undefined ? { preFilterQuestion: input.preFilterQuestion.trim() } : {}),
    enabled: input.enabled ?? true,
    updatedAt,
  };
}

export function createRoutineStore(filePath: string, options: RoutineStoreOptions = {}): RoutineStore {
  const { minIntervalMs = 60_000, now = Date.now } = options;
  if (!positiveInt(minIntervalMs)) throw new Error("minIntervalMs 必须为正整数");
  const resolved = resolve(filePath);
  let queue: Promise<unknown> = Promise.resolve();

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async function loadAll(): Promise<RoutineDefinition[]> {
    await assertNoSymlink(resolved);
    let raw: string;
    try {
      raw = await readFile(resolved, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const parsed = JSON.parse(raw) as { version?: unknown; routines?: unknown };
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.routines)) {
      throw new Error(`例程存储格式无效：${resolved}`);
    }
    return parsed.routines.map(item => validateRoutine(item as RoutineDefinition, minIntervalMs,
      positiveInt((item as RoutineDefinition).updatedAt) ? (item as RoutineDefinition).updatedAt : 0));
  }

  async function saveAll(routines: readonly RoutineDefinition[]): Promise<void> {
    await atomicWriteJson(resolved, { version: 1, routines });
  }

  return {
    filePath: resolved,
    list: () => enqueue(async () => structuredClone(await loadAll())),
    upsert: (input) => enqueue(async () => {
      const routines = await loadAll();
      const entry = validateRoutine(input, minIntervalMs, now());
      const index = routines.findIndex(item => item.id === entry.id);
      if (index >= 0) routines[index] = entry;
      else routines.push(entry);
      await saveAll(routines);
      return structuredClone(entry);
    }),
    setEnabled: (id, enabled) => enqueue(async () => {
      const routines = await loadAll();
      const index = routines.findIndex(item => item.id === id);
      if (index < 0) throw new Error(`未找到例程：${id}`);
      const updated: RoutineDefinition = { ...routines[index], enabled, updatedAt: now() };
      routines[index] = updated;
      await saveAll(routines);
      return structuredClone(updated);
    }),
    remove: (id) => enqueue(async () => {
      const routines = await loadAll();
      const next = routines.filter(item => item.id !== id);
      if (next.length === routines.length) return false;
      await saveAll(next);
      return true;
    }),
    toScheduledJobs: () => enqueue(async () => {
      const routines = await loadAll();
      return routines.map((routine): ScheduledJob => ({
        id: routine.id,
        name: routine.name,
        prompt: routine.prompt,
        sessionId: routine.sessionId,
        enabled: routine.enabled,
        ...(routine.intervalMs !== undefined ? { intervalMs: routine.intervalMs } : {}),
        ...(routine.cron !== undefined ? { cron: routine.cron } : {}),
        ...(routine.minCooldownMs !== undefined ? { minCooldownMs: routine.minCooldownMs } : {}),
        ...(routine.maxRuns !== undefined ? { maxRuns: routine.maxRuns } : {}),
        ...(routine.preFilterQuestion !== undefined ? { preFilter: { question: routine.preFilterQuestion } } : {}),
      }));
    }),
  };
}

export interface RoutineToolsPluginOptions {
  store: RoutineStore;
  /** 新建或更新例程默认绑定的会话 ID；省略时使用当前会话 header.sessionId。 */
  defaultSessionId?: string;
  /** 是否允许模型修改或绑定其他会话的例程，默认 false。 */
  allowCrossSession?: boolean;
  onChange?: (routines: readonly RoutineDefinition[]) => Awaitable<void>;
}

export function routineToolsPlugin(options: RoutineToolsPluginOptions): Plugin {
  const owner = "routines";
  const { store, defaultSessionId, allowCrossSession = false, onChange } = options;
  return {
    name: owner,
    requires: [SessionToken, ToolsToken],
    setup(ctx) {
      const session = ctx.get(SessionToken);
      const tools = ctx.get(ToolsToken);
      const boundSessionId = defaultSessionId ?? session.header.sessionId;
      ctx.provide(RoutineStoreToken, store);

      ctx.defer(tools.register(owner, {
        schema: {
          name: "list_routines",
          description: "列出当前持久化的定时例程配置。",
          parameters: { type: "object", additionalProperties: false, properties: {} },
        },
        effects: { readOnly: true, concurrencySafe: true },
        async execute() {
          const all = await store.list();
          const visible = allowCrossSession ? all : all.filter(item => item.sessionId === boundSessionId);
          return { content: [{ type: "text", text: JSON.stringify({ routines: visible }, null, 2) }] };
        },
      }));

      ctx.defer(tools.register(owner, {
        schema: {
          name: "upsert_routine",
          description: "创建或更新一条持久化定时例程（支持 UTC cron 或 intervalMs，重启后自动恢复）。",
          parameters: {
            type: "object",
            required: ["id", "name", "prompt"],
            additionalProperties: false,
            properties: {
              id: { type: "string", minLength: 1 },
              name: { type: "string", minLength: 1 },
              prompt: { type: "string", minLength: 1 },
              sessionId: { type: "string", minLength: 1 },
              cron: { type: "string", minLength: 1 },
              intervalMs: { type: "integer", minimum: 1 },
              minCooldownMs: { type: "integer", minimum: 0 },
              maxRuns: { type: "integer", minimum: 1 },
              preFilterQuestion: { type: "string", minLength: 1 },
              enabled: { type: "boolean" },
            },
          },
        },
        effects: { readOnly: false, concurrencySafe: false },
        async execute(args, { scope }) {
          const input = args as Partial<RoutineUpsertInput>;
          const targetSessionId = input.sessionId ?? boundSessionId;
          if (!allowCrossSession && targetSessionId !== boundSessionId) {
            return { isError: true, content: [{ type: "text", text: `不允许跨会话修改例程（仅限 ${boundSessionId}）` }] };
          }
          const saved = await store.upsert({ ...input as RoutineUpsertInput, sessionId: targetSessionId });
          await session.appendPluginEvent({
            owner, schemaVersion: "1", runId: scope.runId,
            eventType: "routine-upserted", payload: { routine: saved },
          });
          await onChange?.(await store.list());
          return { content: [{ type: "text", text: JSON.stringify(saved, null, 2) }] };
        },
      }));

      ctx.defer(tools.register(owner, {
        schema: {
          name: "toggle_routine",
          description: "启用、暂停或删除指定的持久化定时例程。",
          parameters: {
            type: "object",
            required: ["id"],
            additionalProperties: false,
            properties: {
              id: { type: "string", minLength: 1 },
              enabled: { type: "boolean" },
              remove: { type: "boolean" },
            },
          },
        },
        effects: { readOnly: false, concurrencySafe: false },
        async execute(args, { scope }) {
          const { id, enabled, remove } = args as { id: string; enabled?: boolean; remove?: boolean };
          if ((enabled === undefined) === (remove !== true)) {
            return { isError: true, content: [{ type: "text", text: "请指定 enabled 布尔值或设置 remove: true" }] };
          }
          const existing = (await store.list()).find(item => item.id === id);
          if (!existing) return { isError: true, content: [{ type: "text", text: `未找到例程：${id}` }] };
          if (!allowCrossSession && existing.sessionId !== boundSessionId) {
            return { isError: true, content: [{ type: "text", text: `不允许跨会话操作例程：${id}` }] };
          }
          if (remove === true) {
            await store.remove(id);
            await session.appendPluginEvent({
              owner, schemaVersion: "1", runId: scope.runId,
              eventType: "routine-removed", payload: { id },
            });
            await onChange?.(await store.list());
            return { content: [{ type: "text", text: JSON.stringify({ id, removed: true }) }] };
          }
          const updated = await store.setEnabled(id, enabled!);
          await session.appendPluginEvent({
            owner, schemaVersion: "1", runId: scope.runId,
            eventType: "routine-toggled", payload: { id, enabled: updated.enabled },
          });
          await onChange?.(await store.list());
          return { content: [{ type: "text", text: JSON.stringify(updated, null, 2) }] };
        },
      }));
    },
  };
}
