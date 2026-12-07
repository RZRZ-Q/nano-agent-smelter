import { link, lstat, mkdir, mkdtemp, open, readdir, realpath, rm, unlink } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { composeApp, parseArgs, resolveModelConfig, type CliConfig, type CommandContext } from "@smelter/cli";
import {
  CommandsToken, LoopToken, SessionToken, inspectLock, listSessionFiles, managedSessionDirectory, readSessionLog,
  type ApprovalCheckpoint, type ConversationMessage, type LockDiagnostic, type LoopRunOptions,
  type Observer, type RunResult, type Session, type SessionFileScanCache, type SessionHeaderV4, type SessionRecord,
  type SupplementRecord,
} from "@smelter/core";
import type { App, Awaitable } from "@smelter/kernel";
import { summarizeUsage } from "@smelter/models";
import {
  approvalWorkflowPlugin, listPendingApprovals, memoryHygienePlugin, resolveApprovalCommand,
  type ApprovalResolution,
} from "@smelter/pack-personal";

export type SessionEvent =
  | { type: "text"; delta: string }
  | { type: "notice"; owner: string; text: string }
  | { type: "message"; message: ConversationMessage }
  | { type: "end"; result: RunResult }
  | { type: "supplement"; supplement: SupplementRecord };

export type SessionConfig = Partial<Pick<CliConfig,
  "cwd" | "provider" | "baseUrl" | "model" | "apiKeyEnv" | "thinking" | "budget" | "approval" |
  "system" | "memory" | "skills" | "loadIdentity" | "maxRequests" | "maxContextTokens" | "maxOutputTokens"
>>;

export interface SessionPoolOptions {
  cwd?: string;
  sessionsDir?: string;
  config?: SessionConfig;
  env?: NodeJS.ProcessEnv;
  idleTimeoutMs?: number;
  /** 用传入的会话日志路径装配 Store。新会话提交配置后，Store 通过已打开的文件继续写入。 */
  createSessionApp?(sessionId: string, sessionFile: string, signal: AbortSignal): Awaitable<App>;
  onEvent?(sessionId: string, event: SessionEvent): Awaitable<void>;
}

export interface SessionIngressOptions {
  signal?: AbortSignal;
  decidedBy?: string;
  commandAccess?: "none" | "approval";
  inputId?: string;
  onCommitted?(session: Session, result: SessionMessageResult, replayed?: boolean): Awaitable<void>;
}

export type SessionMessageResult =
  | { kind: "run"; run: RunResult; text: string }
  | { kind: "supplement"; supplement: SupplementRecord; text: "" }
  | { kind: "command"; command: string; text: string; run?: RunResult; approval?: ApprovalResolution };

export type SessionApprovalResult = ApprovalResolution & { text: string };

export interface GatewaySessionSnapshot {
  /** Gateway 路由使用的会话 ID，对应 .jsonl 文件名。header.sessionId 由会话日志单独生成。 */
  sessionId: string;
  active: boolean;
  running: boolean;
  header: SessionHeaderV4;
  messages: ConversationMessage[];
  pendingCheckpoints: ApprovalCheckpoint[];
  usage: ReturnType<typeof summarizeUsage>;
}

export interface GatewaySessionDiagnostic {
  sessionId: string;
  path: string;
  active: boolean;
  running: boolean;
  status: "active" | "history" | "locked" | "stale" | "corrupt" | "initializing";
  lock?: LockDiagnostic;
  message?: string;
}

export interface SessionPoolDiagnostics {
  sessions: GatewaySessionDiagnostic[];
  errors: { path: string; message: string }[];
}

export type SessionPoolErrorCode =
  | "invalid-session-id" | "invalid-message" | "invalid-command" | "invalid-decision" | "not-found"
  | "forbidden-command" | "busy" | "locked" | "corrupt" | "closed";

export class SessionPoolError extends Error {
  constructor(readonly code: SessionPoolErrorCode, readonly statusCode: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SessionPoolError";
  }
}

interface ManagedSession {
  opened: Promise<App>;
  allowCreate: boolean;
  app?: App;
  users: number;
  retire?: boolean;
  running?: "run" | "command" | "approval";
  idleTimer?: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
}

const sessionIdPattern = /^[A-Za-z0-9_.-]{1,128}$/;
const sessionSuffix = ".jsonl";
const lockSuffix = `${sessionSuffix}.lock`;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

export function validateSessionId(sessionId: string): string {
  if (typeof sessionId !== "string" || !sessionIdPattern.test(sessionId) || sessionId === "." || sessionId === "..") {
    throw new SessionPoolError("invalid-session-id", 400, "会话 ID 需要 1 至 128 个英文字母、数字、点、下划线或连字符，且不能为 . 或 ..");
  }
  return sessionId;
}

function validateMessage(input: string): void {
  if (typeof input !== "string" || !input.trim()) {
    throw new SessionPoolError("invalid-message", 400, "消息不能为空");
  }
}

function approvalText(result: ApprovalResolution): string {
  const { checkpointId } = result;
  switch (result.status) {
    case "not-found": return `未找到审批断点 ${checkpointId}。`;
    case "in-progress": return `审批 ${checkpointId} 正在处理。`;
    case "already-decided": return `审批 ${checkpointId} 已有决议。`;
    case "pending": return `审批 ${checkpointId} 仍待处理，任务状态为 ${result.run.status}。`;
    case "resolved": return `已${result.decision === "approved" ? "批准" : "拒绝"}审批 ${checkpointId}，任务状态为 ${result.run.status}。`;
  }
}

// 输入与 run-start、审批决定或 supplement 同条落盘，进程可在回执写入前退出。
function replayInput(records: readonly SessionRecord[], inputId: string): SessionMessageResult | undefined {
  const journal = records.values();
  for (const input of journal) {
    if (!("inputId" in input) || input.inputId !== inputId) continue;
    if (input.type === "supplement") return { kind: "supplement", supplement: input, text: "" };
    if (input.type === "checkpoint" && input.action === "suspended") continue;
    const runId = input.type === "run-start" ? input.runId : input.checkpoint.runId;
    let text = "";
    for (const record of journal) {
      if (record.type === "message" && record.runId === runId && record.message.role === "assistant") {
        for (const block of record.message.content) if (block.type === "text") text += block.text;
      }
      if (record.type !== "run-end" || record.result.runId !== runId) continue;
      const run = record.result;
      if (run.status === "failed" || run.status === "cancelled") {
        throw new SessionPoolError("busy", 409,
          `输入对应的任务以 ${run.status} 结束${run.reason ? `（${run.reason}）` : ""}，未写入通道回执，需核查后重试`);
      }
      if (input.type === "run-start") return { kind: "run", run, text };
      const decision = input.action === "approved" ? "approved" : "rejected";
      const approval: ApprovalResolution = { status: "resolved", checkpointId: input.checkpoint.id, decision, run };
      return { kind: "command", command: decision === "approved" ? "approve" : "reject", run, approval,
        text: [text, approvalText(approval)].filter(Boolean).join("\n") };
    }
    throw new SessionPoolError("busy", 409, "输入已写入会话，尚无已提交的任务终态");
  }
}

async function sessionLogExists(path: string): Promise<boolean> {
  const info = await lstat(path).catch((error: unknown) => {
    if (errorCode(error) !== "ENOENT") throw error;
  });
  if (!info) return false;
  if (!info.isFile() || info.nlink > 1 || basename(await realpath(path)) !== basename(path)) {
    throw new SessionPoolError("corrupt", 409, "会话日志需要使用与会话 ID 对应的普通文件，且不能有路径别名");
  }
  return true;
}

function rejectLocked(lock: LockDiagnostic): never {
  throw new SessionPoolError("locked", 409, lock.stale ? "会话留有过期写锁" : "会话已加锁");
}

async function createSessionLogApp(path: string, launch: (stagingPath: string) => Promise<App>): Promise<App> {
  const lockPath = `${path}.lock`;
  const lock = await open(lockPath, "wx", 0o600);
  let directory: string | undefined;
  let app: App | undefined;
  let preserveStaging = false;
  let closeTask: Promise<void> | undefined;
  const close = () => closeTask ??= Promise.resolve().then(async () => {
    try {
      await app?.close();
    } finally {
      try {
        if (directory && !preserveStaging) await rm(directory, { recursive: true, force: true });
      } finally {
        try { await lock.close(); } finally { await unlink(lockPath); }
      }
    }
  });

  try {
    await lock.writeFile(`${JSON.stringify({ pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString() })}\n`);
    if (await sessionLogExists(path)) throw new SessionPoolError("busy", 409, "会话已创建，请重试");
    directory = await mkdtemp(join(dirname(path), ".gateway-"));
    const stagingPath = join(directory, basename(path));
    const publish = async () => {
      // 持有正式日志的写锁，独占发布已提交文件。原 Store 继续向同一个已打开的文件追加。
      if (!await sessionLogExists(stagingPath)) throw new Error("会话启动后缺少暂存日志");
      await link(stagingPath, path);
      preserveStaging = false;
      await unlink(stagingPath);
    };
    try {
      app = await launch(stagingPath);
      if (!app.get(SessionToken).latestConfiguration()) throw new Error("会话启动后缺少已提交的配置");
    } catch (error) {
      preserveStaging = true;
      try {
        const partial = app;
        app = undefined;
        await partial?.close();
        const info = await lstat(stagingPath).catch((cause: unknown) => {
          if (errorCode(cause) !== "ENOENT") throw cause;
        });
        if (info && !info.isFile()) throw new Error("暂存会话日志必须是普通文件");
        const sessionLog = info?.size ? await readSessionLog(stagingPath) : undefined;
        if (sessionLog?.records.some(({ type }) => type === "configuration")) await publish();
        else if (!sessionLog || sessionLog.records.length === 1) preserveStaging = false;
      } catch (cause) {
        throw new AggregateError([error, cause], "会话启动失败，检查或发布暂存日志也失败", { cause: error });
      }
      throw error;
    }
    preserveStaging = true;
    await publish();
    return { get: app.get.bind(app), has: app.has.bind(app), close };
  } catch (error) {
    try { await close(); } catch (cause) {
      throw new AggregateError([error, cause], "会话启动失败，清理也失败", { cause: error });
    }
    throw error;
  }
}

export class SessionPool {
  private readonly cwd: string;
  private readonly sessionsDir: string;
  private readonly idleTimeoutMs: number;
  private readonly entries = new Map<string, ManagedSession>();
  private readonly sessionFileCache: SessionFileScanCache = new Map();
  private readonly operations = new Set<Promise<unknown>>();
  private readonly closeErrors: unknown[] = [];
  private readonly shutdown = new AbortController();
  private closeTask?: Promise<void>;

  constructor(private readonly options: SessionPoolOptions = {}) {
    const env = options.env ?? process.env;
    this.cwd = resolve(options.cwd ?? options.config?.cwd ?? process.cwd());
    this.sessionsDir = resolve(options.sessionsDir ??
      resolve(env.SMELTER_HOME ?? resolve(env.HOME ?? env.USERPROFILE ?? homedir(), ".smelter"), "sessions"));
    this.idleTimeoutMs = options.idleTimeoutMs ?? 300_000;
    if (!Number.isInteger(this.idleTimeoutMs) || this.idleTimeoutMs < 0 || this.idleTimeoutMs > 2_147_483_647) {
      throw new RangeError("idleTimeoutMs 必须是 0 至 2147483647 之间的整数");
    }
  }

  async sendMessage(sessionId: string, input: string, observer?: Observer, options: SessionIngressOptions = {}):
  Promise<SessionMessageResult> {
    validateMessage(input);
    const slash = /^\s*\/(\S+)(?:\s+([\s\S]*))?$/.exec(input);
    const [, command, args = ""] = slash ?? [];
    const approvalCommand = command === "approve" || command === "reject";
    if (command && (options.commandAccess === "none" || (options.commandAccess === "approval" && !approvalCommand))) {
      throw new SessionPoolError("forbidden-command", 403, approvalCommand ? "通道消息没有审批权限" : "通道消息没有管理命令权限");
    }
    const signal = this.signal(options.signal);
    return this.useSession(sessionId, true, signal, async (entry, app) => {
      const session = app.get(SessionToken);
      const inputId = options.inputId;
      const saved = inputId && replayInput(session.records(), inputId);
      if (saved) {
        await options.onCommitted?.(session, saved, true);
        return saved;
      }
      const loop = app.get(LoopToken);
      const capture = this.observer(sessionId, observer);
      if (!command) {
        if (entry.running === "run" || entry.running === "approval") {
          let supplement: SupplementRecord;
          try {
            supplement = await loop.supplement(input, inputId);
          } catch (error) {
            if (error instanceof Error && error.message === "当前任务无法接收补充") {
              throw new SessionPoolError("busy", 409, "当前任务已停止接收补充，请稍后重试", { cause: error });
            }
            throw error;
          }
          await this.options.onEvent?.(sessionId, { type: "supplement", supplement });
          const response: SessionMessageResult = { kind: "supplement", supplement, text: "" };
          await options.onCommitted?.(session, response);
          return response;
        }
        const run = await this.startRun(entry, app, input, capture.observe, { signal, inputId });
        const response: SessionMessageResult = { kind: "run", run, text: capture.text };
        await options.onCommitted?.(session, response);
        return response;
      }

      if (approvalCommand) {
        const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(args.trim());
        const pending = session.pendingCheckpoints();
        const checkpointId = match?.[1] ?? (pending.length === 1 ? pending[0].id : undefined);
        if (!checkpointId || (command === "approve" && match?.[2])) {
          throw new SessionPoolError("invalid-command", 400, "用法：/approve <id> 或 /reject <id> [理由]，可用 /pending 查询断点");
        }
        const approval = await this.runExclusive(entry, "approval", () => resolveApprovalCommand(loop, session, {
          checkpointId, decision: command === "approve" ? "approved" : "rejected", reason: match?.[2],
          observe: capture.observe, decidedBy: options.decidedBy, signal, inputId,
        }));
        await capture.write(command, `${capture.text ? "\n" : ""}${approvalText(approval)}`);
        const response: SessionMessageResult = { kind: "command", command, text: capture.text, run: capture.run, approval };
        await options.onCommitted?.(session, response);
        return response;
      }

      const registered = app.has(CommandsToken) ? app.get(CommandsToken).get(command) : undefined;
      if (!registered) throw new SessionPoolError("invalid-command", 400, `未知命令 /${command}，可用 /help 查看命令`);
      const context: CommandContext = {
        args, session: app.get(SessionToken), loop, observer: capture.observe, write: (text) => capture.write(command, text),
      };
      await this.runExclusive(entry, "command", async () => { await registered.run(context); });
      const response: SessionMessageResult = { kind: "command", command, text: capture.text, run: capture.run };
      await options.onCommitted?.(app.get(SessionToken), response);
      return response;
    });
  }

  async decideCheckpoint(sessionId: string, checkpointId: string, action: "approved" | "rejected",
    reason?: string, observer?: Observer, options: SessionIngressOptions = {}): Promise<SessionApprovalResult> {
    if (typeof checkpointId !== "string" || !checkpointId.trim() || (action !== "approved" && action !== "rejected") ||
        (reason !== undefined && typeof reason !== "string")) {
      throw new SessionPoolError("invalid-decision", 400, "审批需要断点 ID、approved 或 rejected 决议和可选理由");
    }
    const signal = this.signal(options.signal);
    return this.useSession(sessionId, false, signal, async (entry, app) => {
      const capture = this.observer(sessionId, observer);
      const result = await this.runExclusive(entry, "approval", () => resolveApprovalCommand(
        app.get(LoopToken), app.get(SessionToken), {
          checkpointId, decision: action, reason, observe: capture.observe, decidedBy: options.decidedBy, signal,
        }));
      await capture.write("approval", `${capture.text ? "\n" : ""}${approvalText(result)}`);
      return { ...result, text: capture.text };
    });
  }

  async runScheduled(sessionId: string, input: string, observer: Observer, options: LoopRunOptions = {},
    onStart?: () => void): Promise<RunResult> {
    validateMessage(input);
    const signal = this.signal(options.signal);
    return this.useSession(sessionId, true, signal, (entry, app) => this.startRun(
      entry, app, input, this.observer(sessionId, observer).observe, { ...options, kind: "scheduled", signal }, onStart));
  }

  async getSession(sessionId: string): Promise<GatewaySessionSnapshot> {
    validateSessionId(sessionId);
    const live = this.entries.get(sessionId);
    if (live?.app && !live.closing) {
      const session = live.app.get(SessionToken);
      return {
        sessionId, active: true, running: live.running !== undefined, header: session.header, messages: session.snapshot(),
        pendingCheckpoints: session.pendingCheckpoints(), usage: summarizeUsage(session.records()),
      };
    }

    const location = await this.sessionDirectory();
    if (!location) throw new SessionPoolError("not-found", 404, "未找到会话");
    const { cwd, directory } = location;
    const path = resolve(directory, `${sessionId}${sessionSuffix}`);
    const lock = await inspectLock(path);
    if (lock && !lock.stale) rejectLocked(lock);
    if (!await sessionLogExists(path)) {
      if (lock) rejectLocked(lock);
      throw new SessionPoolError("not-found", 404, "未找到会话");
    }
    try {
      const sessionLog = await readSessionLog(path);
      if (sessionLog.isLegacy || sessionLog.header.cwd !== cwd || !sessionLog.records.some(({ type }) => type === "configuration")) {
        throw new Error("会话版本、工作目录或配置不匹配");
      }
      const { header, records } = sessionLog;
      return {
        sessionId, active: false, running: false, header,
        messages: records.flatMap((record) => record.type === "message" ? [record.message] : []),
        pendingCheckpoints: listPendingApprovals(records), usage: summarizeUsage(records),
      };
    } catch (cause) {
      throw new SessionPoolError("corrupt", 409, "会话日志损坏或不兼容", { cause });
    }
  }

  async findChannelDelivery<T>(
    sessionId: string,
    channel: string,
    messageId: string,
  ): Promise<{ reply: T | null; delivered: boolean } | undefined> {
    validateSessionId(sessionId);
    let records: readonly SessionRecord[] | undefined;
    let live = this.entries.get(sessionId);
    while (live?.closing) {
      await live.closing;
      live = this.entries.get(sessionId);
    }
    if (live?.app && !live.closing) {
      records = live.app.get(SessionToken).records();
    } else {
      const location = await this.sessionDirectory();
      if (!location) return undefined;
      const path = resolve(location.directory, `${sessionId}${sessionSuffix}`);
      const lock = await inspectLock(path);
      if (lock && !lock.stale) rejectLocked(lock);
      if (!await sessionLogExists(path)) return undefined;
      const sessionLog = await readSessionLog(path);
      if (sessionLog.isLegacy || sessionLog.header.cwd !== location.cwd) return undefined;
      records = sessionLog.records;
    }
    let state: { reply: T | null; delivered: boolean } | undefined;
    for (const record of records) {
      if (record.type !== "plugin-event" || record.owner !== "gateway-channel" || record.schemaVersion !== "1") continue;
      const { payload } = record;
      if (payload.channel !== channel || payload.conversationId !== sessionId || payload.messageId !== messageId) continue;
      if (record.eventType === "channel-committed") {
        state = { reply: (payload.reply as T | null) ?? null, delivered: payload.delivered === true };
      } else if (record.eventType === "channel-delivered" && state) {
        state.delivered = true;
      }
    }
    return state;
  }

  async recordChannelDelivered(sessionId: string, channel: string, messageId: string, signal?: AbortSignal): Promise<void> {
    await this.useSession(sessionId, false, this.signal(signal), async (_entry, app) => {
      const session = app.get(SessionToken);
      if (session.writable) {
        await session.appendPluginEvent({
          owner: "gateway-channel",
          schemaVersion: "1",
          eventType: "channel-delivered",
          payload: { channel, conversationId: sessionId, messageId },
        });
      }
    });
  }

  async listDiagnostics(): Promise<SessionPoolDiagnostics> {
    const location = await this.sessionDirectory();
    if (!location) return { sessions: [], errors: [] };
    const { cwd, directory, root } = location;
    const { entries, excluded, diagnostics } = await listSessionFiles(cwd, root, { cache: this.sessionFileCache });
    const names = await readdir(directory).catch((error: unknown) => {
      if (errorCode(error) !== "ENOENT") throw error;
      return [];
    });
    const items = new Map<string, GatewaySessionDiagnostic>();
    const errors = [...diagnostics, ...excluded];
    const liveState = (sessionId: string) => {
      const live = this.entries.get(sessionId);
      return { active: live !== undefined, running: live?.running !== undefined };
    };
    const corrupt = async (path: string, message: string) => {
      const sessionId = basename(path, sessionSuffix);
      try {
        const lock = await inspectLock(path);
        items.set(sessionId, { sessionId, path, message, status: "corrupt", ...liveState(sessionId), lock });
      } catch (error) {
        errors.push({ path, message: error instanceof Error ? error.message : String(error) });
        items.set(sessionId, { sessionId, path, message, status: "corrupt", ...liveState(sessionId) });
      }
    };
    for (const entry of entries) {
      const sessionId = basename(entry.path, sessionSuffix);
      const common = { sessionId, path: entry.path, ...liveState(sessionId) };
      if (entry.status === "ready") {
        items.set(sessionId, { ...common, status: common.active ? "active" : "history" });
      } else if (entry.status === "invalid") {
        await corrupt(entry.path, entry.message);
      } else {
        items.set(sessionId, {
          ...common, lock: entry.lock, message: entry.message,
          status: entry.lock.stale ? "stale" : entry.status === "initializing" ? "initializing" : common.active ? "active" : "locked",
        });
      }
    }
    for (const { path, message } of excluded) await corrupt(path, message);
    for (const name of names.filter((name) => name.endsWith(lockSuffix))) {
      const sessionId = basename(name, lockSuffix);
      if (items.has(sessionId)) continue;
      const path = resolve(directory, `${sessionId}${sessionSuffix}`);
      try {
        const lock = await inspectLock(path);
        if (lock) items.set(sessionId, { sessionId, path, status: lock.stale ? "stale" : "initializing", ...liveState(sessionId), lock });
      } catch (error) {
        errors.push({ path, message: error instanceof Error ? error.message : String(error) });
      }
    }
    for (const [sessionId, live] of this.entries) {
      if (items.has(sessionId)) continue;
      items.set(sessionId, {
        sessionId, path: resolve(directory, `${sessionId}${sessionSuffix}`), ...liveState(sessionId),
        status: live.app ? "active" : "initializing",
      });
    }
    return { sessions: [...items.values()].sort((a, b) => a.sessionId.localeCompare(b.sessionId)), errors };
  }

  close(): Promise<void> {
    if (this.closeTask) return this.closeTask;
    this.closeTask = Promise.resolve().then(async () => {
      await Promise.allSettled(this.operations);
      await Promise.allSettled([...this.entries].map(([sessionId, entry]) => this.closeEntry(sessionId, entry)));
      if (this.closeErrors.length) throw new AggregateError(this.closeErrors, "关闭网关会话失败");
    });
    const reason = new Error("网关会话池已关闭");
    this.shutdown.abort(reason);
    for (const [sessionId, { app, idleTimer, closing }] of this.entries) {
      clearTimeout(idleTimer);
      try {
        if (!closing && app?.has(LoopToken)) app.get(LoopToken).cancel(reason);
      } catch (cause) {
        this.closeErrors.push(new Error(`取消会话 ${sessionId} 的任务失败`, { cause }));
      }
    }
    return this.closeTask;
  }

  private signal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([this.shutdown.signal, signal]) : this.shutdown.signal;
  }

  private useSession<T>(sessionId: string, create: boolean, signal: AbortSignal,
    use: (entry: ManagedSession, app: App) => Promise<T>): Promise<T> {
    validateSessionId(sessionId);
    if (this.closeTask) throw new SessionPoolError("closed", 503, "网关会话池已关闭");
    const task = this.withEntry(sessionId, create, signal, use).finally(() => this.operations.delete(task));
    this.operations.add(task);
    return task;
  }

  private async withEntry<T>(sessionId: string, create: boolean, signal: AbortSignal,
    use: (entry: ManagedSession, app: App) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    let entry = this.entries.get(sessionId);
    while (entry?.closing) {
      await entry.closing;
      signal.throwIfAborted();
      entry = this.entries.get(sessionId);
    }
    if (!entry) {
      const opened = Promise.resolve().then(() => this.openSession(sessionId, opening));
      const opening: ManagedSession = { opened, allowCreate: create, users: 0 };
      entry = opening;
      this.entries.set(sessionId, opening);
      void opened.then((app) => { opening.app = app; }, () => { this.entries.delete(sessionId); });
    }
    if (create) entry.allowCreate = true;
    clearTimeout(entry.idleTimer);
    entry.users++;
    try {
      const app = await entry.opened;
      signal.throwIfAborted();
      return await use(entry, app);
    } finally {
      entry.users--;
      if (entry.users === 0 && !this.closeTask && entry.app) {
        const idle = entry;
        const evict = () => { void this.closeEntry(sessionId, idle).catch(() => {}); };
        if (idle.retire) {
          evict();
        } else {
          idle.idleTimer = setTimeout(evict, this.idleTimeoutMs);
          idle.idleTimer.unref();
        }
      }
    }
  }

  private async sessionDirectory(create = false) {
    if (create) await mkdir(this.sessionsDir, { recursive: true, mode: 0o700 });
    const root = await realpath(this.sessionsDir).catch((error: unknown) => {
      if (errorCode(error) !== "ENOENT") throw error;
    });
    if (!root) return undefined;
    const { cwd, directory } = await managedSessionDirectory(this.cwd, root);
    const outside = () => new SessionPoolError("corrupt", 409, "会话目录必须位于配置的会话根目录内");
    const check = (path: string) => {
      const child = relative(root, path);
      if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) throw outside();
    };
    check(directory);
    if (create) await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
      if (errorCode(error) !== "EEXIST") throw error;
    });
    const canonical = await realpath(directory).catch(async (error: unknown) => {
      if (errorCode(error) !== "ENOENT") throw error;
      const info = await lstat(directory).catch((cause: unknown) => {
        if (errorCode(cause) !== "ENOENT") throw cause;
      });
      if (info?.isSymbolicLink()) throw outside();
    });
    if (!canonical) return undefined;
    check(canonical);
    return { cwd, directory: canonical, root };
  }

  private async openSession(sessionId: string, entry: ManagedSession): Promise<App> {
    const location = await this.sessionDirectory() ?? (entry.allowCreate ? await this.sessionDirectory(true) : undefined);
    if (!location) throw new SessionPoolError("not-found", 404, "未找到会话");
    const { cwd, directory } = location;
    const path = resolve(directory, `${sessionId}${sessionSuffix}`);
    const lock = await inspectLock(path);
    if (lock) rejectLocked(lock);
    const resume = await sessionLogExists(path);
    if (!resume && !entry.allowCreate) throw new SessionPoolError("not-found", 404, "未找到会话");
    const { signal } = this.shutdown;
    signal.throwIfAborted();
    try {
      const factory = this.options.createSessionApp;
      if (factory) {
        const launch = async (file: string) => {
          signal.throwIfAborted();
          return factory.call(this.options, sessionId, file, signal);
        };
        return resume ? await launch(path) : await createSessionLogApp(path, launch);
      }
      const env = this.options.env ?? process.env;
      const config: CliConfig = {
        ...parseArgs([]), ...this.options.config, cwd,
        approval: this.options.config?.approval ?? "checkpoint",
        continue: false, plugins: [], replacements: [],
        resume: resume ? path : undefined,
        provider: this.options.config?.provider ?? (env.SMELTER_PROVIDER === undefined ? "vllm" : undefined),
      };
      const endpoint = Object.values(resolveModelConfig(config, env).registry.endpoints)[0];
      const url = new URL(endpoint.baseUrl);
      if (url.hostname === "localhost") {
        url.hostname = "127.0.0.1";
        config.baseUrl = url.href;
      }
      if (!/^127(?:\.\d{1,3}){3}$/.test(url.hostname) && url.hostname !== "[::1]") {
        throw new Error("网关模型端点必须使用本机回环地址");
      }
      config.provider = endpoint.provider as CliConfig["provider"];
      const launch = (session?: string) => composeApp({ ...config, session }, {
        env, signal, plugins: [approvalWorkflowPlugin(), memoryHygienePlugin()],
      });
      return resume ? await launch() : await createSessionLogApp(path, launch);
    } catch (error) {
      const competingLock = await inspectLock(path);
      if (competingLock) rejectLocked(competingLock);
      throw error;
    }
  }

  private closeEntry(sessionId: string, entry: ManagedSession): Promise<void> {
    return entry.closing ??= Promise.resolve().then(async () => {
      clearTimeout(entry.idleTimer);
      try {
        await entry.app?.close();
      } catch (cause) {
        const error = new Error(`关闭会话 ${sessionId} 失败`, { cause });
        this.closeErrors.push(error);
        throw error;
      } finally {
        this.entries.delete(sessionId);
      }
    });
  }

  private startRun(entry: ManagedSession, app: App, input: string, observe: Observer, options: LoopRunOptions,
    onStart?: () => void) {
    return this.runExclusive(entry, "run", () => {
      if (app.get(SessionToken).pendingCheckpoints().length > 0) {
        throw new SessionPoolError("busy", 409, "会话正在等待审批，可用 /pending 查询断点");
      }
      const loop = app.get(LoopToken);
      onStart?.();
      return loop.run(input, observe, options);
    });
  }

  private async runExclusive<T>(entry: ManagedSession, kind: NonNullable<ManagedSession["running"]>,
    work: () => Promise<T>): Promise<T> {
    if (entry.running) throw new SessionPoolError("busy", 409, "会话正在处理任务");
    entry.running = kind;
    try {
      return await work();
    } catch (error) {
      // Loop 执行异常后可能处于 faulted，释放实例后才可重新读取已提交日志。
      if (!(error instanceof SessionPoolError)) entry.retire = true;
      throw error;
    } finally {
      entry.running = undefined;
    }
  }

  private observer(sessionId: string, target?: Observer) {
    let text = "";
    let run: RunResult | undefined;
    const emit = (event: SessionEvent) => this.options.onEvent?.(sessionId, event);
    const observe: Observer = {
      async text(delta) {
        text += delta;
        await emit({ type: "text", delta });
        await target?.text(delta);
      },
      async notice(owner, text) {
        await emit({ type: "notice", owner, text });
        await target?.notice(owner, text);
      },
      async message(message) {
        await emit({ type: "message", message });
        await target?.message?.(message);
      },
      async end(result) {
        run = result;
        await emit({ type: "end", result });
        await target?.end?.(result);
      },
    };
    return {
      observe,
      write(owner: string, message: string) {
        text += message;
        return observe.notice(owner, message);
      },
      get text() { return text; },
      get run() { return run; },
    };
  }
}
