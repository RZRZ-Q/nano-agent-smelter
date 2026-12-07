import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { RunScope } from "@smelter/core";
import type { Awaitable } from "@smelter/kernel";
import type { JudgeService } from "@smelter/pack-judge-router";

export interface IncomingThreadEvent {
  eventId: string;
  threadKey: string;
  senderId: string;
  text: string;
  timestamp: number;
  metadata?: Record<string, unknown>;
}

export type TriageAction = "ignore" | "continue" | "new";

export interface ThreadBinding {
  threadKey: string;
  sessionId: string;
  updatedAt: number;
  eventCount: number;
}

export interface TriageDecision {
  action: TriageAction;
  reason: string;
  source: "dedup" | "rules" | "judge" | "fallback";
  sessionId?: string;
  replyText?: string;
}

export interface TriageDispatchInput {
  sessionId: string;
  inputId: string;
  isNewSession: boolean;
  event: Readonly<IncomingThreadEvent>;
}

export interface EventTriageRouterOptions {
  /** 持久化线程映射与已处理 eventId 的状态文件；省略时仅保存在内存。 */
  statePath?: string;
  /** 确定性前置分诊规则；返回 undefined 时交由 Judge 或默认策略决定。 */
  rule?(event: Readonly<IncomingThreadEvent>, existing?: Readonly<ThreadBinding>): Awaitable<TriageAction | undefined>;
  /** 可选语义分诊 Judge，仅在规则未裁决时调用。 */
  judge?: JudgeService;
  judgeInstruction?: string;
  /** 为 Judge 提供绑定根预算的 RunScope（可选）。 */
  judgeScope?(event: Readonly<IncomingThreadEvent>, signal: AbortSignal): Awaitable<RunScope | undefined>;
  /** 为新建工单/话题生成安全且唯一的会话 ID。 */
  createSessionId?(event: Readonly<IncomingThreadEvent>): string;
  /** 将获准事件派发到目标会话执行（如 Gateway SessionPool 或独立 App），返回可选回帖正文。 */
  dispatch(input: TriageDispatchInput, signal: AbortSignal): Awaitable<{ replyText?: string } | void>;
  /** 可选原线程回帖回调。 */
  reply?(input: { event: Readonly<IncomingThreadEvent>; sessionId: string; text: string }, signal: AbortSignal): Awaitable<void>;
  /** 最多保留多少条已处理事件去重 ID，默认 2000。 */
  maxProcessedIds?: number;
  now?: () => number;
}

export interface EventTriageRouter {
  handle(event: IncomingThreadEvent, signal?: AbortSignal): Promise<TriageDecision>;
  binding(threadKey: string): Promise<ThreadBinding | undefined>;
  listBindings(): Promise<ThreadBinding[]>;
}

interface PersistedTriageState {
  version: 1;
  threads: Record<string, ThreadBinding>;
  processedEventIds: string[];
}

const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const defaultJudgeInstruction =
  "判断这条外部线程事件是否需要 Agent 采取行动。若无需处理选 ignore；若应接续已有会话选 continue；若应开启新会话处理选 new。";

function defaultSessionId(event: Readonly<IncomingThreadEvent>): string {
  const digest = createHash("sha256").update(event.threadKey).digest("hex").slice(0, 12);
  return `thread-${digest}-${randomUUID().slice(0, 8)}`;
}

async function assertNoSymlink(target: string): Promise<void> {
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) throw new Error(`分诊状态路径不能是符号链接：${target}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function writeStateAtomically(filePath: string, state: PersistedTriageState): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await assertNoSymlink(dir);
  await assertNoSymlink(filePath);
  const temp = join(dir, `.triage-${randomUUID()}.tmp`);
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(state, null, 2) + "\n", "utf8");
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

export function createEventTriageRouter(options: EventTriageRouterOptions): EventTriageRouter {
  const {
    statePath,
    rule,
    judge,
    judgeInstruction = defaultJudgeInstruction,
    judgeScope,
    createSessionId = defaultSessionId,
    dispatch,
    reply,
    maxProcessedIds = 2_000,
    now = Date.now,
  } = options;
  if (!Number.isSafeInteger(maxProcessedIds) || maxProcessedIds < 1) {
    throw new Error("maxProcessedIds 必须为正整数");
  }
  const resolvedStatePath = statePath === undefined ? undefined : resolve(statePath);
  let statePromise: Promise<PersistedTriageState> | undefined;
  let saveQueue: Promise<unknown> = Promise.resolve();
  const threadQueues = new Map<string, Promise<unknown>>();

  function loadState(): Promise<PersistedTriageState> {
    return statePromise ??= (async () => {
      if (!resolvedStatePath) return { version: 1, threads: {}, processedEventIds: [] };
      await assertNoSymlink(resolvedStatePath);
      try {
        const raw = await readFile(resolvedStatePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<PersistedTriageState>;
        if (!parsed || parsed.version !== 1 || !parsed.threads || typeof parsed.threads !== "object"
            || !Array.isArray(parsed.processedEventIds)) {
          throw new Error(`分诊状态文件格式无效：${resolvedStatePath}`);
        }
        return {
          version: 1,
          threads: { ...parsed.threads },
          processedEventIds: parsed.processedEventIds.filter((id): id is string => typeof id === "string"),
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return { version: 1, threads: {}, processedEventIds: [] };
        }
        throw error;
      }
    })();
  }

  function persistState(state: PersistedTriageState): Promise<void> {
    if (!resolvedStatePath) return Promise.resolve();
    const snapshot = structuredClone(state);
    const task = saveQueue.then(() => writeStateAtomically(resolvedStatePath, snapshot),
      () => writeStateAtomically(resolvedStatePath, snapshot));
    saveQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  function recordProcessed(state: PersistedTriageState, eventId: string): void {
    if (state.processedEventIds.includes(eventId)) return;
    state.processedEventIds.push(eventId);
    if (state.processedEventIds.length > maxProcessedIds) {
      state.processedEventIds.splice(0, state.processedEventIds.length - maxProcessedIds);
    }
  }

  function serializeThread<T>(threadKey: string, task: () => Promise<T>): Promise<T> {
    const previous = threadQueues.get(threadKey) ?? Promise.resolve();
    const next = previous.then(task, task);
    const cleanup = next.then(() => undefined, () => undefined).finally(() => {
      if (threadQueues.get(threadKey) === cleanup) threadQueues.delete(threadKey);
    });
    threadQueues.set(threadKey, cleanup);
    return next;
  }

  async function decide(
    event: Readonly<IncomingThreadEvent>,
    existing: Readonly<ThreadBinding> | undefined,
    signal: AbortSignal,
  ): Promise<{ action: TriageAction; source: "rules" | "judge" | "fallback"; reason: string }> {
    if (rule) {
      const choice = await rule(event, existing);
      signal.throwIfAborted();
      if (choice !== undefined) {
        if (choice !== "ignore" && choice !== "continue" && choice !== "new") {
          throw new Error(`分诊规则返回了无效动作：${String(choice)}`);
        }
        return { action: choice, source: "rules", reason: `规则裁决为 ${choice}` };
      }
    }
    if (judge) {
      const options: TriageAction[] = existing ? ["continue", "new", "ignore"] : ["new", "ignore"];
      const scope = await judgeScope?.(event, signal);
      signal.throwIfAborted();
      const { choice } = await judge.judge({
        input: JSON.stringify({
          threadKey: event.threadKey,
          senderId: event.senderId,
          text: event.text,
          hasExistingSession: Boolean(existing),
          existingSessionId: existing?.sessionId,
        }),
        instruction: judgeInstruction,
        options,
        scope,
        signal,
      });
      signal.throwIfAborted();
      if (choice === "ignore" || choice === "continue" || choice === "new") {
        return { action: choice, source: "judge", reason: `语义分诊为 ${choice}` };
      }
    }
    const fallback: TriageAction = existing ? "continue" : "new";
    return { action: fallback, source: "fallback", reason: `默认策略为 ${fallback}` };
  }

  return {
    async handle(event, signal = new AbortController().signal) {
      if (!nonblank(event.eventId) || !nonblank(event.threadKey) || !nonblank(event.senderId) || typeof event.text !== "string") {
        throw new Error("外部线程事件需要非空的 eventId、threadKey、senderId 和字符串 text");
      }
      signal.throwIfAborted();
      const frozen = Object.freeze({ ...event });
      return serializeThread(frozen.threadKey, async () => {
        signal.throwIfAborted();
        const state = await loadState();
        const existing = state.threads[frozen.threadKey];
        if (state.processedEventIds.includes(frozen.eventId)) {
          return {
            action: "ignore",
            source: "dedup",
            reason: "事件已处理（幂等跳过）",
            ...(existing ? { sessionId: existing.sessionId } : {}),
          };
        }
        const verdict = await decide(frozen, existing, signal);
        if (verdict.action === "ignore") {
          recordProcessed(state, frozen.eventId);
          await persistState(state);
          return {
            action: "ignore",
            source: verdict.source,
            reason: verdict.reason,
            ...(existing ? { sessionId: existing.sessionId } : {}),
          };
        }
        const isNewSession = verdict.action === "new" || !existing;
        const sessionId = isNewSession ? createSessionId(frozen) : existing.sessionId;
        if (!nonblank(sessionId)) throw new Error("分诊路由生成的 sessionId 不能为空");
        const dispatched = await dispatch({
          sessionId,
          inputId: frozen.eventId,
          isNewSession,
          event: frozen,
        }, signal);
        signal.throwIfAborted();
        const replyText = dispatched && typeof dispatched.replyText === "string" && dispatched.replyText.trim()
          ? dispatched.replyText : undefined;
        if (replyText !== undefined && reply) {
          await reply({ event: frozen, sessionId, text: replyText }, signal);
          signal.throwIfAborted();
        }
        state.threads[frozen.threadKey] = {
          threadKey: frozen.threadKey,
          sessionId,
          updatedAt: now(),
          eventCount: (isNewSession ? 0 : existing.eventCount) + 1,
        };
        recordProcessed(state, frozen.eventId);
        await persistState(state);
        return {
          action: verdict.action,
          source: verdict.source,
          reason: verdict.reason,
          sessionId,
          ...(replyText !== undefined ? { replyText } : {}),
        };
      });
    },
    async binding(threadKey) {
      const state = await loadState();
      const found = state.threads[threadKey];
      return found ? structuredClone(found) : undefined;
    },
    async listBindings() {
      const state = await loadState();
      return Object.values(state.threads).map(item => structuredClone(item));
    },
  };
}
