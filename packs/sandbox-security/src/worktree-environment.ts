import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { ExecutionEnvironmentToken, type ExecutionEnvironment } from "@smelter/core";
import type { Plugin } from "@smelter/kernel";
import { createHostEnvironment, overwriteVerifiedFile, withFileWriteLock } from "@smelter/tools";

export interface GitWorktreeEnvironmentOptions {
  repoRoot: string;
  baseRef?: string;
  /** 相对于 repoRoot，目标目录须尚未创建。 */
  worktreeDir?: string;
  /** 相对于 worktree，随 worktree 一同清理。 */
  artifactsDir?: string;
  defaultTimeoutMs?: number;
  captureLimitBytes?: number;
  env?: Record<string, string>;
}

export interface GitWorktreeEnvironment extends ExecutionEnvironment {
  readonly worktreePath: string;
  readChunks(path: string, signal: AbortSignal): AsyncIterable<Buffer>;
  writeBytesAtomic(path: string, expected: Buffer, content: Buffer, signal: AbortSignal): Promise<void>;
  dispose(): Promise<void>;
}

const exec = promisify(execFile);

function within(root: string, target: string): boolean {
  const delta = relative(root, target);
  return delta !== ".." && !delta.startsWith(`..${sep}`) && !isAbsolute(delta);
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export async function createGitWorktreeEnvironment(options: GitWorktreeEnvironmentOptions): Promise<GitWorktreeEnvironment> {
  const repoRoot = await realpath(options.repoRoot);
  const env = Object.fromEntries(Object.entries(options.env ?? process.env)
    .filter((entry): entry is [string, string] => entry[1] !== undefined));
  const gitEnv = { ...env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete gitEnv[key];
  async function git(...args: string[]): Promise<string> {
    try {
      const { stdout } = await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: repoRoot, env: gitEnv });
      return stdout;
    } catch (cause) {
      throw new Error(`Git ${args.slice(0, 2).join(" ")} 执行失败：${(cause as Error).message}`, { cause });
    }
  }

  const commit = (await git("rev-parse", "--verify", "--end-of-options", `${options.baseRef ?? "HEAD"}^{commit}`)).trim();
  async function registered(path: string): Promise<boolean> {
    return (await git("worktree", "list", "--porcelain", "-z")).split("\0").includes(`worktree ${path}`);
  }

  const requested = options.worktreeDir === undefined ? undefined : resolve(options.repoRoot, options.worktreeDir);
  let worktreePath: string;
  if (requested === undefined) {
    worktreePath = await mkdtemp(join(await realpath(tmpdir()), "smelter-worktree-"));
  } else {
    worktreePath = join(await realpath(dirname(requested)), basename(requested));
    if (await registered(worktreePath)) throw new Error(`Worktree 路径已登记：${worktreePath}`);
    await mkdir(worktreePath);
  }

  async function removeWorktree(): Promise<void> {
    try {
      await git("worktree", "remove", "--force", "--", worktreePath);
    } catch {
      // 已脱离登记的目录只允许清除空目录。已锁定的登记需要两次 --force。
      if (await registered(worktreePath)) await git("worktree", "remove", "--force", "--force", "--", worktreePath);
    }
    try {
      await rmdir(worktreePath);
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }

  function lexicalPath(path: string, base = worktreePath): string {
    const target = resolve(base, path);
    if (within(worktreePath, target)) return target;
    if (requested !== undefined && within(requested, target)) return join(worktreePath, relative(requested, target));
    throw new Error(`路径越出 Worktree：${target}`);
  }

  async function resolveInside(path: string): Promise<string> {
    try {
      const target = await realpath(path);
      if (!within(worktreePath, target)) throw new Error(`路径越出 Worktree：${target}`);
      return target;
    } catch (error) {
      if (!missing(error) || path === worktreePath) throw error;
      const entry = await lstat(path).catch((cause: unknown) => {
        if (!missing(cause)) throw cause;
      });
      if (entry?.isSymbolicLink()) throw new Error(`Worktree 路径含悬空符号链接：${path}`);
      return join(await resolveInside(dirname(path)), basename(path));
    }
  }

  const closing = new AbortController();
  const activeReads = new Set<AsyncGenerator<Buffer, void>>();
  const pendingFiles = new Set<Promise<unknown>>();
  let disposeTask: Promise<void> | undefined;
  try {
    const artifactsPath = options.artifactsDir === undefined ? undefined : lexicalPath(options.artifactsDir);
    const host = createHostEnvironment({
      root: worktreePath, defaultTimeoutMs: options.defaultTimeoutMs, captureLimitBytes: options.captureLimitBytes,
    });
    await git("worktree", "add", "--detach", "--", worktreePath, commit);
    const artifactsDir = artifactsPath === undefined ? undefined : await resolveInside(artifactsPath);

    async function resolvePath(input: string, base = worktreePath): Promise<string> {
      closing.signal.throwIfAborted();
      const cwd = await resolveInside(lexicalPath(base));
      const target = await resolveInside(lexicalPath(input, cwd));
      closing.signal.throwIfAborted();
      return target;
    }

    async function openFile(path: string, signal: AbortSignal, mode: "read" | "write" | "readwrite" = "read") {
      signal.throwIfAborted();
      const target = await resolvePath(path);
      const parent = dirname(target);
      async function checkedParent() {
        const actual = await realpath(parent);
        if (actual !== parent || !within(worktreePath, actual)) {
          throw new Error(`Worktree 文件父目录已变化或越界：${parent}`);
        }
        const info = await lstat(parent, { bigint: true });
        if (!info.isDirectory()) throw new Error(`Worktree 文件父路径必须是目录：${parent}`);
        return info;
      }
      const before = await checkedParent();
      signal.throwIfAborted();
      const accessMode = mode === "write" ? constants.O_WRONLY : mode === "readwrite" ? constants.O_RDWR : constants.O_RDONLY;
      const flags = accessMode | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      let file;
      let created = false;
      try {
        file = await open(target, flags);
      } catch (error) {
        if (mode !== "write" || !missing(error)) throw error;
        const current = await checkedParent();
        if (before.dev !== current.dev || before.ino !== current.ino) {
          throw new Error(`Worktree 文件父目录在创建前发生变化：${parent}`);
        }
        signal.throwIfAborted();
        file = await open(target, flags | constants.O_CREAT | constants.O_EXCL);
        created = true;
      }
      try {
        const opened = await file.stat({ bigint: true });
        if (!opened.isFile()) throw new Error(`Worktree 仅支持读写普通文件：${target}`);
        const named = await lstat(target, { bigint: true });
        const after = await checkedParent();
        if (before.dev !== after.dev || before.ino !== after.ino ||
            !named.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) {
          throw new Error(`Worktree 文件路径在打开期间发生变化：${target}`);
        }
        // 独占创建已产生副作用，验证通过后须完成本次写入。
        if (!created) signal.throwIfAborted();
        return file;
      } catch (error) {
        await file.close();
        throw error;
      }
    }

    function readChunks(path: string, signal: AbortSignal, maxBytes = Infinity): AsyncGenerator<Buffer, void> {
      const interrupted = AbortSignal.any([signal, closing.signal]);
      async function* read() {
        interrupted.throwIfAborted();
        activeReads.add(chunks);
        try {
          const file = await openFile(path, interrupted);
          try {
            while (maxBytes > 0) {
              interrupted.throwIfAborted();
              const buffer = Buffer.alloc(Math.min(64 * 1024, maxBytes));
              const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
              interrupted.throwIfAborted();
              if (!bytesRead) break;
              maxBytes -= bytesRead;
              yield buffer.subarray(0, bytesRead);
            }
          } finally {
            await file.close();
          }
        } finally {
          activeReads.delete(chunks);
        }
      }
      const chunks = read();
      return chunks;
    }

    async function fileOperation<T>(action: Promise<T>): Promise<T> {
      pendingFiles.add(action);
      try {
        return await action;
      } finally {
        pendingFiles.delete(action);
      }
    }

    return {
      kind: "git-worktree",
      root: worktreePath,
      worktreePath,
      artifactsDir,
      resolvePath,
      readChunks,
      readBytes(path, maxBytes, signal) {
        return fileOperation((async () => {
          if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("读取上限须为非负整数字节数");
          const buffers: Buffer[] = [];
          for await (const chunk of readChunks(path, signal, maxBytes)) buffers.push(chunk);
          closing.signal.throwIfAborted();
          return Buffer.concat(buffers);
        })());
      },
      writeBytes(path, content, signal) {
        return fileOperation((async () => {
          const file = await openFile(path, AbortSignal.any([signal, closing.signal]), "write");
          try {
            await file.writeFile(content);
            await file.truncate(content.length);
          } finally {
            await file.close();
          }
        })());
      },
      writeBytesAtomic(path, expected, content, signal) {
        return fileOperation((async () => {
          const interrupted = AbortSignal.any([signal, closing.signal]);
          interrupted.throwIfAborted();
          const target = await resolvePath(path);
          const pre = await lstat(target, { bigint: true });
          if (!pre.isFile()) throw new Error(`Worktree 仅支持读写普通文件：${target}`);
          await withFileWriteLock(pre.dev, pre.ino, interrupted, async () => {
            const file = await openFile(path, interrupted, "readwrite");
            try {
              await overwriteVerifiedFile(file, expected, content, interrupted, async (before) => {
                const changed = "edit 源文件在读取后发生变化，未修改";
                if (before.dev !== pre.dev || before.ino !== pre.ino) throw new Error(changed);
                if (await resolvePath(path) !== target) throw new Error(changed);
                const current = await lstat(target, { bigint: true });
                if (current.dev !== before.dev || current.ino !== before.ino ||
                    current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs) {
                  throw new Error(changed);
                }
              });
            } finally {
              await file.close();
            }
          });
        })());
      },
      async spawn(spec, signal) {
        const cwd = await resolvePath(spec.cwd ?? ".");
        const outputPath = spec.artifactsDir === undefined ? artifactsPath : lexicalPath(spec.artifactsDir, cwd);
        const output = outputPath === undefined ? undefined : await resolvePath(outputPath);
        closing.signal.throwIfAborted();
        // 只约束宿主命令的工作目录与工件；进程权限继承自宿主。
        return host.spawn({ ...spec, cwd, artifactsDir: output, env: { ...env, ...spec.env } }, signal);
      },
      terminateAll: host.terminateAll,
      dispose() {
        closing.abort(new Error("Worktree 执行环境正在关闭或已关闭"));
        return (disposeTask ??= (async () => {
          // 停在 yield 的迭代器不会自行观察中止，调用 return 以立即回收其句柄。
          const closed = await Promise.allSettled([host.terminateAll(), ...[...activeReads].map(chunks => chunks.return())]);
          await Promise.allSettled(pendingFiles);
          const failures = closed.flatMap(result => result.status === "rejected" ? [result.reason] : []);
          if (failures.length) throw new AggregateError(failures, "Worktree 执行环境关闭失败");
          await removeWorktree();
        })().catch((error: unknown) => {
          disposeTask = undefined;
          throw error;
        }));
      },
    };
  } catch (error) {
    try {
      await removeWorktree();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "创建 Worktree 失败，且未能完成清理");
    }
    throw error;
  }
}

export function worktreeEnvironmentPlugin(options: GitWorktreeEnvironmentOptions): Plugin {
  return {
    name: "worktree-environment",
    requires: [],
    async setup(ctx) {
      const environment = await createGitWorktreeEnvironment(options);
      ctx.defer(environment.dispose);
      ctx.provide(ExecutionEnvironmentToken, environment);
    },
  };
}
