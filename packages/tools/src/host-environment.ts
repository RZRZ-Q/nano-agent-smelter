import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, rm, unlink, type FileHandle } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { ExecutionEnvironmentToken, type ExecutionEnvironment, type SpawnOutcome, type SpawnSpec } from "@smelter/core";
import type { Plugin } from "@smelter/kernel";

export interface HostEnvironmentOptions {
  root: string;
  artifactsDir?: string;
  defaultTimeoutMs?: number;
  captureLimitBytes?: number;
}

const previewLimit = 32 * 1024;
const readBlockSize = 64 * 1024;
const maxCaptureLimit = 64 * 1024 * 1024;
const termGraceMs = 1000;
const pipeDrainMs = termGraceMs + 250;
const processScanMs = 500;
const execIdKey = "SMELTER_EXEC_ID";
const execFileAsync = promisify(execFile);

function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    // macOS 未回收的组长已成僵尸时，组信号可能报 EPERM；仍保留后续组清理。
    if (process.platform === "darwin" && (error as NodeJS.ErrnoException).code === "EPERM") {
      try {
        process.kill(pid, signal);
        return true;
      } catch (leaderError) {
        if ((leaderError as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw leaderError;
      }
    }
    throw error;
  }
}

async function stopEscapedProcesses(group: number, execId: string, recordError: (error: unknown) => void): Promise<void> {
  const uid = process.getuid!();
  const effectiveUid = process.geteuid!();
  const deadline = performance.now() + processScanMs;
  const args = ["-ww", "-U", String(uid), "-o", "pid=", "-o", "uid=", "-o", "pgid=", "-o", "stat=", "-o", "args="];
  const environmentFlag = process.platform === "darwin" ? "-E" : process.platform === "linux" ? "e" : "-e";
  const marker = new RegExp(`(?:^|\\s)${execIdKey}=${execId}(?=\\s|$)`);

  async function snapshot(withEnvironment: boolean) {
    const timeout = Math.ceil(deadline - performance.now());
    if (timeout <= 0) return;
    let output: string;
    try {
      const { stdout } = await execFileAsync("/bin/ps", withEnvironment ? [environmentFlag, ...args] : args, {
        env: { LC_ALL: "C" }, timeout, maxBuffer: 8 * 1024 * 1024, killSignal: "SIGKILL",
      });
      output = stdout;
    } catch {
      // 平台未开放进程表或扫描超时时，没有可用于确认身份的快照。
      return;
    }
    const rows = new Map<number, { pgid: number; command: string }>();
    for (const [, pidText, euid, groupText, state, command] of output.matchAll(/^[ \t]*(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\S+)[ \t]+(.*)$/gm)) {
      const pid = Number(pidText);
      const pgid = Number(groupText);
      if (pid > 1 && pid !== process.pid && Number(euid) === effectiveUid && pgid !== group && !state.startsWith("Z")) {
        rows.set(pid, { pgid, command });
      }
    }
    return rows;
  }

  while (performance.now() < deadline) {
    const commands = await snapshot(false);
    if (!commands) return;
    const environments = await snapshot(true);
    if (!environments) return;
    let signalled = false;
    for (const [pid, { pgid, command }] of environments) {
      const before = commands.get(pid);
      if (!before || before.pgid !== pgid) continue;
      // ps 把参数和环境拼在一起；只检查相同命令行后附带的环境部分。
      const prefix = `${before.command} `;
      if (!command.startsWith(prefix) || !marker.test(command.slice(prefix.length))) continue;
      try {
        process.kill(pid, "SIGKILL");
        signalled = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") recordError(error);
      }
    }
    if (!signalled) return;
    await delay(15);
  }
}

// 替换无效 UTF-8 后仍要限制展示文本的字节数。
function decodePreview(bytes: Buffer, limit: number, truncated: boolean): string {
  const utf8 = Buffer.from(new TextDecoder().decode(bytes, { stream: truncated }));
  return new TextDecoder().decode(utf8.subarray(0, limit), { stream: truncated || utf8.length > limit });
}

function validateCaptureLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxCaptureLimit) {
    throw new RangeError("捕获上限须为 1 至 64 MiB 的整数字节数");
  }
}

function validateTimeout(timeoutMs: number | undefined): void {
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)) {
    throw new RangeError("命令超时须为 1 至 2147483647 毫秒的整数");
  }
}

type OutputCapture = {
  head: Buffer;
  tail: Buffer;
  size: number;
  bytes: number;
  file?: { ref: string; handle: FileHandle };
};

function preview(output: OutputCapture): { text: string; truncated: boolean } {
  const head = output.head.subarray(0, output.size);
  const truncated = output.bytes > head.length || Buffer.byteLength(head.toString("utf8")) > previewLimit;
  if (!output.file || output.bytes <= head.length) {
    return { text: decodePreview(head, previewLimit, truncated), truncated };
  }
  let tail = output.tail;
  // 尾部切点可能落在 UTF-8 字符内部，跳过开头的续字节。
  while (tail.length && (tail[0] & 0xc0) === 0x80) tail = tail.subarray(1);
  const headLimit = previewLimit / 2 - 64;
  return {
    text: decodePreview(head.subarray(0, headLimit), headLimit, true) +
      "\n…（中间省略；完整捕获范围见工件状态）…\n" + decodePreview(tail, previewLimit / 2, false),
    truncated,
  };
}

const editLockQueues = new Map<string, Promise<void>>();
const editLockTimeoutMs = 10_000;
const staleLockAgeMs = 1_000;

async function ensureEditLockDir(): Promise<string> {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const candidates = process.platform === "win32" ? [tmpdir()] : ["/tmp", tmpdir()];
  let lastError: unknown;
  for (let index = 0; index < candidates.length; index++) {
    try {
      const base = await realpath(candidates[index]);
      const dir = join(base, `smelter-edit-locks-${uid ?? "user"}`);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const info = await lstat(dir);
      if (info.isSymbolicLink() || !info.isDirectory() || (uid !== undefined && info.uid !== uid)) {
        throw new Error(`编辑锁目录状态异常：${dir}`);
      }
      return dir;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException).code;
      if (index === candidates.length - 1 || (code !== "EACCES" && code !== "EROFS" && code !== "EPERM" && code !== "ENOENT")) {
        throw error;
      }
    }
  }
  throw lastError;
}

function pidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function tryCleanStaleLock(lockPath: string): Promise<void> {
  const info = await lstat(lockPath, { bigint: true }).catch(() => undefined);
  if (!info || !info.isFile()) return;
  if (Date.now() - Number(info.mtimeMs) < staleLockAgeMs) return;
  const raw = await readFile(lockPath, "utf8").catch(() => undefined);
  if (raw === undefined) return;
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; hostname?: unknown };
    if (parsed.hostname === hostname() && typeof parsed.pid === "number" && Number.isInteger(parsed.pid) &&
        parsed.pid > 0 && pidGone(parsed.pid)) {
      const current = await lstat(lockPath, { bigint: true }).catch(() => undefined);
      if (current && current.dev === info.dev && current.ino === info.ino) {
        await unlink(lockPath).catch(() => {});
      }
    }
  } catch {
    // 锁文件正在写入或格式不完整时不强行移除。
  }
}

export async function withFileWriteLock<T>(
  dev: bigint,
  ino: bigint,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const key = createHash("sha256").update(`${dev}:${ino}`).digest("hex");
  const previous = editLockQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  editLockQueues.set(key, tail);
  try {
    await previous;
    signal.throwIfAborted();
    const lockDir = await ensureEditLockDir();
    const lockPath = join(lockDir, `${key}.lock`);
    const deadline = performance.now() + editLockTimeoutMs;
    for (;;) {
      signal.throwIfAborted();
      let handle: FileHandle;
      try {
        handle = await open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (performance.now() >= deadline) throw new Error("edit 等待并发写入锁超时，未修改");
        await tryCleanStaleLock(lockPath);
        await delay(2 + Math.floor(Math.random() * 6), undefined, { signal });
        continue;
      }
      try {
        try {
          await handle.writeFile(`${JSON.stringify({ pid: process.pid, hostname: hostname(), createdAt: Date.now() })}\n`);
        } finally {
          await handle.close();
        }
        return await work();
      } finally {
        await unlink(lockPath).catch(() => {});
      }
    }
  } finally {
    release();
    if (editLockQueues.get(key) === tail) editLockQueues.delete(key);
  }
}

export async function overwriteVerifiedFile(
  file: FileHandle,
  expected: Buffer,
  content: Buffer,
  signal: AbortSignal,
  verify?: (before: BigIntStats) => Promise<void>,
): Promise<void> {
  const changed = "edit 源文件在读取后发生变化，未修改";
  const before = await file.stat({ bigint: true });
  if (!before.isFile()) throw new Error("edit 仅支持普通文件");
  if (before.size !== BigInt(expected.length)) throw new Error(changed);
  const snapshot = Buffer.alloc(expected.length + 1);
  let size = 0;
  while (size < snapshot.length) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(snapshot, size, snapshot.length - size, size);
    if (bytesRead === 0) break;
    size += bytesRead;
  }
  if (size !== expected.length || !snapshot.subarray(0, size).equals(expected)) {
    throw new Error(changed);
  }
  await verify?.(before);
  signal.throwIfAborted();
  let written = 0;
  while (written < content.length) {
    const { bytesWritten } = await file.write(content, written, content.length - written, written);
    if (bytesWritten === 0) throw new Error("edit 写入未推进");
    written += bytesWritten;
  }
  await file.truncate(content.length);
}

export function createHostEnvironment(options: HostEnvironmentOptions): ExecutionEnvironment & {
  readChunks(path: string, signal: AbortSignal): AsyncIterable<Buffer>;
  writeBytesAtomic(path: string, expected: Buffer, content: Buffer, signal: AbortSignal, options?: { replace?: boolean }): Promise<void>;
} {
  if (process.platform === "win32") throw new Error("HostEnvironment 仅支持 POSIX 系统");
  const root = resolve(options.root);
  const artifactsDir = options.artifactsDir === undefined ? undefined : resolve(root, options.artifactsDir);
  const defaultTimeoutMs = options.defaultTimeoutMs;
  const defaultCaptureLimit = options.captureLimitBytes;
  validateTimeout(defaultTimeoutMs);
  validateCaptureLimit(defaultCaptureLimit ?? maxCaptureLimit);
  const active = new Map<AbortController, Promise<SpawnOutcome>>();

  async function* readChunks(path: string, signal: AbortSignal, maxBytes = Infinity): AsyncIterable<Buffer> {
    signal.throwIfAborted();
    const file = await open(resolve(root, path), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error("read 仅支持普通文件");
      while (maxBytes > 0) {
        signal.throwIfAborted();
        const buffer = Buffer.alloc(Math.min(readBlockSize, maxBytes));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
        signal.throwIfAborted();
        if (bytesRead === 0) break;
        maxBytes -= bytesRead;
        yield buffer.subarray(0, bytesRead);
      }
    } finally {
      await file.close();
    }
  }

  async function run(spec: SpawnSpec, signal: AbortSignal): Promise<SpawnOutcome> {
    signal.throwIfAborted();
    validateTimeout(spec.timeoutMs);
    const timeoutMs = spec.timeoutMs ?? defaultTimeoutMs;
    const cwd = resolve(root, spec.cwd ?? ".");
    const directory = spec.artifactsDir === undefined ? artifactsDir : resolve(cwd, spec.artifactsDir);
    const captureLimit = spec.captureLimitBytes ?? defaultCaptureLimit ??
      (directory === undefined ? undefined : maxCaptureLimit);
    if (captureLimit !== undefined) validateCaptureLimit(captureLimit);
    const outputs: OutputCapture[] = ["stdout", "stderr"].map(() => ({
      head: Buffer.alloc(previewLimit), tail: Buffer.alloc(0), size: 0, bytes: 0,
    }));
    const outcome: SpawnOutcome = {
      code: null, signal: null, stdout: "", stderr: "",
      stdoutTruncated: false, stderrTruncated: false, timedOut: false, cancelled: false, outputLimited: false,
    };
    let capturedBytes = 0;

    const recordError = (error: unknown) => {
      outcome.error ??= error instanceof Error ? error.message : String(error);
    };
    try {
      if (directory !== undefined) {
        await mkdir(directory, { recursive: true });
        const id = randomUUID();
        for (const [index, name] of ["stdout", "stderr"].entries()) {
          signal.throwIfAborted();
          const ref = resolve(directory, `${id}.${name}.log`);
          outputs[index].file = { ref, handle: await open(ref, "wx", 0o600) };
        }
      }
      signal.throwIfAborted();
      const execId = randomUUID();
      let spawned: ChildProcessByStdio<null, Readable, Readable> | undefined;
      try {
        spawned = spawn(spec.command, spec.args ?? [], {
          cwd, env: { ...(spec.env ?? process.env), [execIdKey]: execId },
          shell: spec.shell, detached: true, stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        recordError(new Error(`无法启动命令：${(error as Error).message}`, { cause: error }));
      }
      const child = spawned;
      if (child) {
        const streams = [child.stdout, child.stderr];
        const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
        let timeout: NodeJS.Timeout | undefined;
        let drain: NodeJS.Timeout | undefined;
        let stopping = false;
        let escalation: Promise<void> | undefined;
        let escapedCleanup: Promise<void> | undefined;

        const stop = () => {
          clearTimeout(timeout);
          const pid = child.pid;
          if (stopping || pid === undefined) return;
          stopping = true;
          try {
            if (!signalGroup(pid, "SIGTERM")) return;
          } catch (error) {
            recordError(error);
          }
          escalation = new Promise<void>((finish) => {
            setTimeout(() => {
              try {
                signalGroup(pid, "SIGKILL");
              } catch (error) {
                recordError(error);
              } finally {
                finish();
              }
            }, termGraceMs);
          });
        };
        const cleanEscaped = () => {
          const pid = child.pid;
          if (pid === undefined) return;
          escapedCleanup ??= Promise.resolve(escalation).then(() => stopEscapedProcesses(pid, execId, recordError));
        };
        const abort = () => {
          outcome.cancelled = true;
          stop();
          cleanEscaped();
        };

        child.once("error", (error) => recordError(new Error(`命令进程错误：${error.message}`, { cause: error })));
        child.once("exit", () => {
          stop();
          // 另建会话的后代可能继续占着管道；组清理后只给管道有限的排空时间。
          drain = setTimeout(() => {
            if (streams.every((stream) => stream.readableEnded || stream.closed)) return;
            outcome.timedOut = true;
            recordError(new Error("命令退出后输出管道未在时限内关闭"));
            for (const stream of streams) stream.destroy();
            cleanEscaped();
          }, Math.min(pipeDrainMs, Math.max(1, deadline - performance.now())));
        });
        const closed = new Promise<void>((finish) => {
          child.once("close", (code, exitSignal) => {
            clearTimeout(timeout);
            clearTimeout(drain);
            outcome.code = code;
            outcome.signal = exitSignal;
            finish();
          });
        });
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        else if (timeoutMs !== undefined) {
          timeout = setTimeout(() => {
            outcome.timedOut = true;
            stop();
            cleanEscaped();
          }, timeoutMs);
        }

        const captures = streams.map(async (stream, index) => {
          const output = outputs[index];
          try {
            // 每路写完当前块后再取下一块，保留管道背压。
            for await (const raw of stream) {
              if (outcome.error !== undefined || outcome.outputLimited) continue;
              let chunk = raw as Buffer;
              if (captureLimit !== undefined) {
                chunk = chunk.subarray(0, captureLimit - capturedBytes);
                capturedBytes += chunk.length;
                if (capturedBytes === captureLimit) {
                  outcome.outputLimited = true;
                  stop();
                }
              }
              if (output.file) {
                let offset = 0;
                while (offset < chunk.length) {
                  const { bytesWritten } = await output.file.handle.write(chunk, offset, chunk.length - offset);
                  if (bytesWritten === 0) throw new Error("输出工件写入未取得进展");
                  offset += bytesWritten;
                  output.bytes += bytesWritten;
                }
                const tailLimit = previewLimit / 2;
                output.tail = chunk.length >= tailLimit ? chunk.subarray(-tailLimit)
                  : Buffer.concat([output.tail, chunk]).subarray(-tailLimit);
              } else {
                output.bytes += chunk.length;
              }
              const remaining = output.head.length - output.size;
              output.size += chunk.copy(output.head, output.size, 0, remaining);
            }
          } catch (error) {
            recordError(error);
            stop();
          }
        });
        try {
          await Promise.all([closed, ...captures]);
          await escalation;
          await escapedCleanup;
        } finally {
          clearTimeout(timeout);
          clearTimeout(drain);
          signal.removeEventListener("abort", abort);
        }
      }
    } finally {
      for (const output of outputs) {
        if (output.file) {
          try {
            await output.file.handle.close();
          } catch (error) {
            recordError(error);
          }
        }
      }
    }

    const [stdout, stderr] = outputs.map(preview);
    outcome.stdout = stdout.text;
    outcome.stderr = stderr.text;
    outcome.stdoutTruncated = stdout.truncated;
    outcome.stderrTruncated = stderr.truncated;
    if (outputs[0].file && outputs[1].file) {
      outcome.artifacts = {
        status: outcome.error !== undefined ? "error" : outcome.outputLimited ? "output_limit"
          : outcome.cancelled ? "cancelled" : outcome.timedOut ? "timed_out" : "complete",
        stdout: { ref: outputs[0].file.ref, bytes: outputs[0].bytes },
        stderr: { ref: outputs[1].file.ref, bytes: outputs[1].bytes },
      };
    }
    return outcome;
  }

  return {
    kind: "host",
    root,
    artifactsDir,
    async resolvePath(inputPath, baseDir = root) {
      return resolve(root, baseDir, inputPath);
    },
    readChunks,
    async readBytes(path, maxBytes, signal) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("读取上限须为非负整数字节数");
      const chunks: Buffer[] = [];
      for await (const chunk of readChunks(path, signal, maxBytes)) chunks.push(chunk);
      return Buffer.concat(chunks);
    },
    async writeBytes(path, content, signal) {
      signal.throwIfAborted();
      const target = resolve(root, path);
      const flags = constants.O_WRONLY | constants.O_NONBLOCK;
      let file;
      let created = false;
      try {
        file = await open(target, flags);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        signal.throwIfAborted();
        // 独占创建已产生副作用；创建成功后等待本次写入完成。
        file = await open(target, flags | constants.O_CREAT | constants.O_EXCL);
        created = true;
      }
      try {
        if (!(await file.stat()).isFile()) throw new Error("write 仅支持普通文件");
        if (!created) signal.throwIfAborted();
        await file.writeFile(content);
        await file.truncate(content.length);
      } finally {
        await file.close();
      }
    },
    async writeBytesAtomic(path, expected, content, signal, { replace = false } = {}) {
      signal.throwIfAborted();
      const requested = resolve(root, path);
      const target = await realpath(requested);
      const pre = await lstat(target, { bigint: true });
      if (!pre.isFile()) throw new Error("edit 仅支持普通文件");
      await withFileWriteLock(pre.dev, pre.ino, signal, async () => {
        const original = await open(target, constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        try {
          const changed = "edit 源文件在读取后发生变化，未修改";
          const verifyTarget = async (before: BigIntStats) => {
            if (before.dev !== pre.dev || before.ino !== pre.ino || await realpath(requested) !== target) {
              throw new Error(changed);
            }
            const current = await lstat(target, { bigint: true });
            if (current.dev !== before.dev || current.ino !== before.ino ||
                current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs) {
              throw new Error(changed);
            }
          };
          if (!replace) {
            await overwriteVerifiedFile(original, expected, content, signal, verifyTarget);
            return;
          }
          const before = await original.stat({ bigint: true });
          if (!before.isFile()) throw new Error("edit 仅支持普通文件");
          if (before.nlink !== 1n) throw new Error("edit 的原子批量替换不支持有多个硬链接的文件");
          if (before.size !== BigInt(expected.length)) throw new Error(changed);
          const temporary = resolve(dirname(target), `.smelter-edit-${randomUUID()}.tmp`);
          signal.throwIfAborted();
          const staged = await open(temporary, "wx", 0o600);
          let committed = false;
          try {
            try {
              await staged.writeFile(content);
              const { uid, gid } = await staged.stat({ bigint: true });
              if (uid !== before.uid || gid !== before.gid) await staged.chown(Number(before.uid), Number(before.gid));
              await staged.chmod(Number(before.mode & 0o777n));
            } finally {
              await staged.close();
            }
            const snapshot = Buffer.alloc(expected.length + 1);
            let size = 0;
            while (size < snapshot.length) {
              signal.throwIfAborted();
              const { bytesRead } = await original.read(snapshot, size, snapshot.length - size, size);
              if (bytesRead === 0) break;
              size += bytesRead;
            }
            if (size !== expected.length || !snapshot.subarray(0, size).equals(expected)) {
              throw new Error(changed);
            }
            await verifyTarget(before);
            signal.throwIfAborted();
            await rename(temporary, target);
            committed = true;
          } finally {
            if (!committed) await rm(temporary, { force: true });
          }
        } finally {
          await original.close();
        }
      });
    },
    async spawn(spec, signal) {
      const controller = new AbortController();
      const task = run(spec, AbortSignal.any([signal, controller.signal]));
      active.set(controller, task);
      try {
        return await task;
      } finally {
        active.delete(controller);
      }
    },
    async terminateAll() {
      const tasks = [...active];
      for (const [controller] of tasks) controller.abort();
      await Promise.allSettled(tasks.map(([, task]) => task));
    },
  };
}

export function hostEnvironmentPlugin(options: HostEnvironmentOptions): Plugin {
  return {
    name: "host-environment",
    requires: [],
    setup(ctx) {
      const environment = createHostEnvironment(options);
      ctx.provide(ExecutionEnvironmentToken, environment);
      ctx.defer(() => environment.terminateAll());
    },
  };
}
