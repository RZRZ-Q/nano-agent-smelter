import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import {
  BudgetLedgerToken, ExecutionEnvironmentToken, LoopToken, SessionToken,
  type BudgetLedger, type ExecutionEnvironment, type LoopService, type Observer, type RunResult, type Session,
} from "@smelter/core";
import { token, type Awaitable, type Plugin } from "@smelter/kernel";
import { JudgeToken, type JudgeService } from "@smelter/pack-judge-router";

export interface SchedulerFilterContext {
  job: Readonly<ScheduledJob>;
  now: number;
  signal: AbortSignal;
}

export interface ScheduledJob {
  id: string;
  name: string;
  intervalMs?: number;
  cron?: string;
  prompt: string;
  sessionId: string;
  preFilter?: ((context: SchedulerFilterContext) => Awaitable<boolean | "run" | "skip">)
    | { question: string; input?: (context: SchedulerFilterContext) => Awaitable<string> };
  maxRuns?: number;
  minCooldownMs?: number;
  enabled?: boolean;
}

export interface SchedulerEvent {
  type: "job-skipped" | "job-deferred" | "job-failed";
  jobId: string;
  sessionId: string;
  timestamp: number;
  reason: string;
}

export interface SchedulerSession {
  loop: Pick<LoopService, "run">;
  environment?: ExecutionEnvironment;
  ledger?: BudgetLedger;
  /** 语义预过滤需要读取目标会话中已提交的 Judge 记录。 */
  session?: Pick<Session, "startRun" | "endRun"> & Partial<Pick<Session, "records">>;
}

export interface SchedulerOptions {
  jobs: readonly ScheduledJob[];
  resolveSession(sessionId: string, signal: AbortSignal): Awaitable<SchedulerSession>;
  recordEvent(event: SchedulerEvent): Awaitable<unknown>;
  judge?: JudgeService;
  observer?: Observer;
  maxConcurrency?: number;
  now?: () => number;
  signal?: AbortSignal;
}

export interface SchedulerPluginOptions extends Omit<SchedulerOptions, "resolveSession" | "recordEvent" | "judge" | "signal"> {
  resolveSession?: SchedulerOptions["resolveSession"];
  recordEvent?: SchedulerOptions["recordEvent"];
  bindBudgetLedger?: boolean;
  autoStart?: boolean;
}

export interface SchedulerService {
  start(): void;
  tick(now?: number): Promise<void>;
  stop(): Promise<void>;
}

export const SchedulerToken = token<SchedulerService>("Scheduler");

const minuteMs = 60_000;
const cronBounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;

function parseCron(expression: string): (date: Date) => boolean {
  if (typeof expression !== "string") throw new Error("cron 必须为字符串");
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== cronBounds.length) throw new Error("cron 必须包含分钟、小时、日期、月份和星期五个字段");
  const [minutes, hours, dates, months, weekdays] = fields.map((field, index) => {
    const [min, max] = cronBounds[index];
    const invalid = () => new Error(`cron 第 ${index + 1} 个字段无效：${field}`);
    const values = new Set<number>();
    if (field === "*" || /^\*\/\d+$/.test(field)) {
      const step = field === "*" ? 1 : Number(field.slice(2));
      if (step < 1 || step > max) throw invalid();
      for (let value = min; value <= max; value += step) values.add(value);
    } else {
      for (const item of field.split(",")) {
        const range = /^(\d+)(?:-(\d+))?$/.exec(item);
        if (!range) throw invalid();
        const first = Number(range[1]);
        const last = Number(range[2] ?? range[1]);
        if (first < min || first > last || last > max) throw invalid();
        for (let value = first; value <= last; value++) values.add(value);
      }
    }
    if (index === 4 && values.delete(7)) values.add(0);
    return values;
  });

  const eitherDay = !fields[2].startsWith("*") && !fields[4].startsWith("*");
  return date => {
    const day = dates.has(date.getUTCDate());
    const weekday = weekdays.has(date.getUTCDay());
    return minutes.has(date.getUTCMinutes()) && hours.has(date.getUTCHours()) && months.has(date.getUTCMonth() + 1) &&
      (eitherDay ? day || weekday : day && weekday);
  };
}

/** cron 使用 UTC，日期与星期均受限时匹配任一字段，星期日可写为 0 或 7。 */
export function matchesCron(expression: string, date: Date): boolean {
  if (!Number.isFinite(date.getTime())) throw new Error("cron 需要有效日期");
  return parseCron(expression)(date);
}

const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const usesJudge = (job: ScheduledJob) => job.enabled !== false && typeof job.preFilter === "object";

type JobState = {
  job: Readonly<ScheduledJob>;
  cron?: ReturnType<typeof parseCron>;
  nextAt: number;
  deferredAt?: number;
  lastMinute: number;
  lastAttempt: number;
  pending: boolean;
  runs: number;
};

export function createScheduler({ jobs, resolveSession, recordEvent, judge, observer = { text() {}, notice() {} },
  maxConcurrency = 1, now = Date.now, signal: parentSignal }: SchedulerOptions): SchedulerService {
  if (!positive(maxConcurrency)) throw new Error("调度器 maxConcurrency 必须是正整数");
  const ids = new Set<string>();
  function clockTime(at = now()) {
    if (!Number.isSafeInteger(at) || Math.abs(at) > 8_640_000_000_000_000) throw new Error("调度时间无效");
    return at;
  }
  const registeredAt = clockTime();
  const entries = jobs.map((job): JobState => {
    const { id, name, prompt, sessionId, enabled, intervalMs, cron, minCooldownMs, maxRuns, preFilter } = job;
    if (![id, name, prompt, sessionId].every(nonblank) || ids.has(id)) {
      throw new Error("定时任务需要唯一的 id 和非空的 name、prompt、sessionId");
    }
    if ((intervalMs === undefined) === (cron === undefined) || (intervalMs !== undefined && !positive(intervalMs))) {
      throw new Error(`任务 ${id} 必须设置正整数 intervalMs 或 cron，且只能设置其中一项`);
    }
    if ((maxRuns !== undefined && !positive(maxRuns)) ||
      (minCooldownMs !== undefined && minCooldownMs !== 0 && !positive(minCooldownMs)) ||
      (enabled !== undefined && typeof enabled !== "boolean")) throw new Error(`任务 ${id} 的运行限制无效`);
    if (preFilter !== undefined && typeof preFilter !== "function" && (!nonblank(preFilter?.question) ||
      (preFilter.input !== undefined && typeof preFilter.input !== "function"))) {
      throw new Error(`任务 ${id} 的前置过滤器无效`);
    }
    if (usesJudge(job) && !judge) throw new Error(`任务 ${id} 的前置过滤器需要 JudgeService`);
    ids.add(id);
    return {
      job: Object.freeze({ ...job, ...(typeof preFilter === "object" ? { preFilter: Object.freeze({ ...preFilter }) } : {}) }),
      cron: cron === undefined ? undefined : parseCron(cron),
      nextAt: intervalMs === undefined ? Infinity : registeredAt + intervalMs,
      lastMinute: -Infinity, lastAttempt: -Infinity, pending: false, runs: 0,
    };
  });

  const controller = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
  const sessions = new Set<string>();
  const tasks = new Set<Promise<void>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cursor = 0;
  let started = false;
  let stopping: Promise<void> | undefined;
  let backgroundFailure: { error: unknown } | undefined;
  const abortListener = parentSignal && addAbortListener(parentSignal, () => { void stop().catch(() => {}); });

  const eligible = ({ job, runs }: JobState) => job.enabled !== false && runs < (job.maxRuns ?? Infinity);
  const event = ({ id, sessionId }: ScheduledJob, type: SchedulerEvent["type"], timestamp: number, reason: string) =>
    recordEvent({ type, jobId: id, sessionId, timestamp, reason });

  async function judgeAllows(job: ScheduledJob, input: string, question: string, target: SchedulerSession, rootTaskId: string) {
    const { environment, ledger, session } = target;
    if (!judge || !environment || !ledger) throw new Error(`任务 ${job.id} 的 Judge 需要执行环境和根任务 BudgetLedger`);
    if (!session?.records) throw new Error(`任务 ${job.id} 的 Judge 需要能读取目标 Session 的记录`);
    const records = session.records.bind(session);
    const requests = new Map<string, string>();
    const releaseUnissued = "releaseUnissued" in ledger && typeof ledger.releaseUnissued === "function"
      ? ledger.releaseUnissued.bind(ledger) : undefined;
    const judgeLedger: BudgetLedger = {
      policy: ledger.policy,
      async reserve(input) {
        const { callId, runId, role, sessionId } = input.key;
        // HTTP Judge 在传输前等待预留完成，借此核对目标会话的实际落盘边界。
        if (role !== "judge" || sessionId !== job.sessionId || input.key.rootTaskId !== rootTaskId ||
            !records().some(record => record.type === "request" && record.role === "judge" &&
              record.callId === callId && record.runId === runId)) {
          throw new Error(`任务 ${job.id} 的 Judge 必须先在目标会话记录 request`);
        }
        const reservation = await ledger.reserve(input);
        requests.set(callId, runId);
        return reservation;
      },
      settle: ledger.settle.bind(ledger),
      markUnsettled: ledger.markUnsettled.bind(ledger),
      state: ledger.state.bind(ledger),
      ...(releaseUnissued && { releaseUnissued }),
    };
    await session.startRun({ runId: rootTaskId, rootTaskId, kind: "plugin" });
    let status: RunResult["status"] = "failed";
    try {
      signal.throwIfAborted();
      const { choice } = await judge.judge({
        input, instruction: `${question}\n肯定选 run，否定或无法判断选 skip。`, options: ["run", "skip"],
        scope: { environment, ledger: judgeLedger, rootTaskId, sessionId: job.sessionId, runId: rootTaskId, signal },
      });
      signal.throwIfAborted();
      if (choice !== "run" && choice !== "skip") throw new Error("Judge 返回无效的调度选择");
      const responses = records().filter(record => record.type === "aux-response");
      if (!requests.size || [...requests].some(([callId, runId]) => !responses.some(record =>
        record.role === "judge" && record.callId === callId && record.runId === runId && record.response && !record.error))) {
        throw new Error(`任务 ${job.id} 的 Judge 未在目标会话记录辅助响应`);
      }
      status = "completed";
      return choice === "run";
    } finally {
      await session.endRun({ runId: rootTaskId, modelRequests: 0, status: signal.aborted ? "cancelled" : status });
    }
  }

  async function run(entry: JobState, at: number) {
    const { job } = entry;
    const { preFilter } = job;
    const context = { job, now: at, signal };
    try {
      signal.throwIfAborted();
      const rootTaskId = randomUUID();
      let target: SchedulerSession | undefined;
      let proceed = true;
      if (typeof preFilter === "function") {
        const choice = await preFilter(context);
        proceed = choice === true || choice === "run";
      } else if (preFilter) {
        const input = preFilter.input ? await preFilter.input(context) : job.prompt;
        if (!nonblank(input)) throw new Error(`任务 ${job.id} 的 Judge 需要非空输入`);
        signal.throwIfAborted();
        target = await resolveSession(job.sessionId, signal);
        signal.throwIfAborted();
        proceed = await judgeAllows(job, input, preFilter.question, target, rootTaskId);
      }
      signal.throwIfAborted();
      if (proceed) {
        target ??= await resolveSession(job.sessionId, signal);
        signal.throwIfAborted();
        entry.runs++;
        await target.loop.run(job.prompt, observer, { kind: "scheduled", rootTaskId, ledger: target.ledger, signal });
        return;
      }
    } catch (error) {
      if (error === signal.reason && signal.aborted) return;
      await event(job, "job-failed", at, error instanceof Error ? error.message : String(error));
      return;
    }
    await event(job, "job-skipped", at, "pre-filter");
  }

  function enqueue(operation: () => Awaitable<unknown>) {
    const task = Promise.resolve().then(operation).then(() => {}).finally(() => tasks.delete(task));
    tasks.add(task);
    return task;
  }

  async function tick(time?: number) {
    if (signal.aborted) return;
    const at = clockTime(time);
    const minute = Math.floor(at / minuteMs);
    const due: Promise<void>[] = [];
    const start = cursor;
    for (let offset = 0; offset < entries.length; offset++) {
      const index = (start + offset) % entries.length;
      const entry = entries[index];
      if (!eligible(entry)) continue;
      const { job, cron } = entry;
      if (cron) {
        if (minute <= entry.lastMinute || (at < (entry.deferredAt ?? Infinity) && !cron(new Date(at)))) continue;
      } else if (at < entry.nextAt) continue;
      const overlap = entry.pending ? "job-active" : sessions.has(job.sessionId) ? "session-active" : undefined;
      const cooling = at - entry.lastAttempt < (job.minCooldownMs ?? 0);
      if (!overlap && !cooling && sessions.size >= maxConcurrency) {
        entry.deferredAt ??= at;
        due.push(enqueue(() => event(job, "job-deferred", at, "capacity")));
        continue;
      }
      entry.deferredAt = undefined;
      if (cron) {
        entry.lastMinute = minute;
      } else {
        const interval = job.intervalMs!;
        // 唤醒时只处理最近一次到期，下一次仍沿用原有间隔。
        entry.nextAt += (Math.floor((at - entry.nextAt) / interval) + 1) * interval;
      }
      if (overlap) {
        due.push(enqueue(() => event(job, "job-skipped", at, overlap)));
      } else if (cooling) {
        due.push(enqueue(() => event(job, "job-skipped", at, "cooldown")));
      } else {
        cursor = (index + 1) % entries.length;
        entry.pending = true;
        entry.lastAttempt = at;
        sessions.add(job.sessionId);
        due.push(enqueue(async () => {
          try { await run(entry, at); } finally {
            sessions.delete(job.sessionId);
            entry.pending = false;
            if (started && !signal.aborted && entries.some(candidate => candidate.deferredAt !== undefined)) {
              schedule(clockTime());
            }
          }
        }));
      }
    }
    await Promise.all(due);
  }

  function schedule(at: number, initial = false) {
    if (signal.aborted) return;
    clearTimeout(timer);
    let next = Infinity;
    const nextMinute = initial ? at : (Math.floor(at / minuteMs) + 1) * minuteMs;
    for (const entry of entries) {
      if (!eligible(entry)) continue;
      if (entry.deferredAt !== undefined) {
        if (sessions.size < maxConcurrency) next = Math.min(next, entry.deferredAt);
        continue;
      }
      next = Math.min(next, entry.cron ? nextMinute : entry.nextAt);
    }
    if (next !== Infinity) {
      timer = setTimeout(wake, Math.min(2_147_483_647, Math.max(1, next - at)));
    }
  }

  function failBackground(error: unknown) {
    backgroundFailure ??= { error };
    void stop().catch(() => {});
  }

  function wake() {
    try {
      const at = clockTime();
      void tick(at).catch(failBackground);
      schedule(at);
    } catch (error) {
      failBackground(error);
    }
  }

  function stop(): Promise<void> {
    if (stopping) return stopping;
    clearTimeout(timer);
    abortListener?.[Symbol.dispose]();
    stopping = Promise.allSettled(tasks).then(results => {
      if (backgroundFailure) throw backgroundFailure.error;
      for (const result of results) if (result.status === "rejected") throw result.reason;
    });
    controller.abort(new Error("调度器已停止"));
    return stopping;
  }

  return {
    start() {
      if (started || signal.aborted) return;
      schedule(clockTime(), true);
      started = true;
    },
    tick,
    stop,
  };
}

export function schedulerPlugin(options: SchedulerPluginOptions): Plugin {
  const name = "scheduler";
  const defaultSession = !options.resolveSession;
  const judge = options.jobs.some(usesJudge);
  const bindLedger = defaultSession && (options.bindBudgetLedger || judge);
  return {
    name,
    requires: [...(defaultSession ? [LoopToken] : []), ...(defaultSession || !options.recordEvent ? [SessionToken] : []),
      ...(judge ? [JudgeToken] : []), ...(judge && defaultSession ? [ExecutionEnvironmentToken] : []), ...(bindLedger ? [BudgetLedgerToken] : [])],
    setup(ctx) {
      function bindSession() {
        const session = ctx.get(SessionToken);
        const loop = ctx.get(LoopToken);
        const environment = judge ? ctx.get(ExecutionEnvironmentToken) : undefined;
        const ledger = bindLedger ? ctx.get(BudgetLedgerToken) : undefined;
        return (sessionId: string) => {
          if (sessionId !== session.header.sessionId) throw new Error(`调度器无法解析会话：${sessionId}`);
          return { loop, environment, ledger, session };
        };
      }
      function bindEventLog() {
        const session = ctx.get(SessionToken);
        return ({ type, ...payload }: SchedulerEvent) =>
          session.appendPluginEvent({ owner: name, schemaVersion: "1", eventType: type, payload });
      }
      const scheduler = createScheduler({
        ...options, judge: judge ? ctx.get(JudgeToken) : undefined, signal: ctx.signal,
        resolveSession: options.resolveSession ?? bindSession(), recordEvent: options.recordEvent ?? bindEventLog(),
      });
      ctx.provide(SchedulerToken, scheduler);
      ctx.defer(scheduler.stop);
      if (options.autoStart !== false) scheduler.start();
    },
  };
}
