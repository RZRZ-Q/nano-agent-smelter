import { constants } from "node:fs";
import { open, realpath, unlink, type FileHandle } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Plugin } from "@smelter/kernel";
import { StoreToken, type SessionRecord, type Store } from "./contracts.js";
import { parseSessionLogV4 } from "./session-log.js";
import { decodeSessionLog } from "./session-log-reader.js";

export function memoryStorePlugin(initial: readonly SessionRecord[] = []): Plugin {
  return {
    name: "store-memory",
    requires: [],
    setup(ctx) {
      const records = structuredClone([...initial]);
      let closed = false;
      const store: Store = {
        async load() { return structuredClone(records); },
        async append(record) {
          if (closed) throw new Error("内存会话已关闭，不能继续追加");
          records.push(structuredClone(record));
        },
        async close() { closed = true; },
      };
      ctx.provide(StoreToken, store);
      return store.close;
    },
  };
}

async function canonicalSessionPath(path: string): Promise<string> {
  const absolute = resolve(path);
  const canonical = join(await realpath(dirname(absolute)), basename(absolute));
  try {
    return await realpath(canonical);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return canonical;
  }
}

export interface LockDiagnostic {
  path: string;
  pid?: number;
  hostname?: string;
  createdAt?: string;
  stale: boolean;
  status: "active" | "stale" | "unknown";
}

export async function inspectLock(filePath: string): Promise<LockDiagnostic | undefined> {
  let lock: FileHandle;
  let path = `${resolve(filePath)}.lock`;
  try {
    path = `${await canonicalSessionPath(filePath)}.lock`;
    lock = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") return { path, status: "unknown", stale: false };
    throw error;
  }
  const diagnostic: LockDiagnostic = { path, status: "unknown", stale: false };
  try {
    if (!(await lock.stat()).isFile()) return diagnostic;
    const bytes = await lock.readFile();
    let metadata: unknown;
    try {
      metadata = JSON.parse(decodeSessionLog(bytes, path));
    } catch {
      // 创建独占锁和写入锁元数据之间，其他进程可见一个空文件。
      return diagnostic;
    }
    if (!metadata || typeof metadata !== "object") return diagnostic;
    const { pid, hostname: host, createdAt } = metadata as Record<string, unknown>;
    if (typeof host === "string") diagnostic.hostname = host;
    if (typeof createdAt === "string") diagnostic.createdAt = createdAt;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) return diagnostic;
    diagnostic.pid = pid;
    if (host !== undefined && host !== hostname()) return diagnostic;
    try {
      process.kill(pid, 0);
      diagnostic.status = "active";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") {
        diagnostic.status = "stale";
        diagnostic.stale = true;
      }
      if (code === "EPERM") diagnostic.status = "active";
    }
    return diagnostic;
  } finally {
    await lock.close();
  }
}

export interface JsonlStoreOptions {
  sync?: boolean;
}

export function jsonlStorePlugin(path: string, resume = false, options: JsonlStoreOptions = {}): Plugin {
  return {
    name: "store-jsonl",
    requires: [],
    async setup(ctx) {
      let filePath = resolve(path);
      try {
        filePath = await canonicalSessionPath(filePath);
        const lockPath = `${filePath}.lock`;
        const lock = await open(lockPath, "wx", 0o600);
        let file: FileHandle | undefined;
        let queue = Promise.resolve();
        let closeTask: Promise<void> | undefined;
        const close = () => closeTask ??= Promise.resolve().then(async () => {
          await queue;
          try {
            await file?.close();
          } finally {
            await lock.close();
          }
          await unlink(lockPath);
        });
        ctx.defer(close);
        await lock.writeFile(`${JSON.stringify({ pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString() })}\n`);

        const writer = await open(filePath, constants.O_RDWR | constants.O_APPEND | constants.O_NONBLOCK |
          constants.O_NOFOLLOW | (resume ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
        file = writer;
        const info = await writer.stat();
        if (!info.isFile()) throw new Error("会话必须是普通文件");
        if (info.nlink > 1) throw new Error("会话存在多个硬链接，无法保证写锁唯一");
        // 即使回滚失败，load 也只读取最后一次成功提交的字节前缀。
        let committedBytes = info.size;
        async function readCommitted(): Promise<SessionRecord[]> {
          if (committedBytes === 0 && !resume) return [];
          const bytes = Buffer.allocUnsafe(committedBytes);
          let offset = 0;
          while (offset < committedBytes) {
            const { bytesRead } = await writer.read(bytes, offset, committedBytes - offset, offset);
            if (bytesRead === 0) throw new Error(`会话 ${filePath} 的已提交内容被截断`);
            offset += bytesRead;
          }
          return parseSessionLogV4(decodeSessionLog(bytes, filePath), filePath);
        }
        if (resume) await readCommitted();

        function enqueue<T>(operation: () => Promise<T>): Promise<T> {
          const pending = queue.then(operation);
          queue = pending.then(() => {}, () => {});
          return pending;
        }
        let poisoned = false;
        const cannotWrite = () => new Error(`会话 ${filePath} 已关闭或写入失败，不能继续追加`);
        const store: Store = {
          async load() {
            if (closeTask) throw new Error(`会话 ${filePath} 已关闭，不能继续读取`);
            return enqueue(readCommitted);
          },
          async append(record, appendOptions) {
            if (closeTask || poisoned) throw cannotWrite();
            const line = `${JSON.stringify(record)}\n`;
            const sync = appendOptions?.sync ?? options.sync;
            await enqueue(async () => {
              if (poisoned) throw cannotWrite();
              try {
                await writer.writeFile(line);
                if (sync) await writer.sync();
                committedBytes += Buffer.byteLength(line);
              } catch (error) {
                poisoned = true;
                try {
                  if ((await writer.stat()).size > committedBytes) {
                    await writer.truncate(committedBytes);
                    await writer.sync();
                  }
                } catch (rollbackError) {
                  throw new AggregateError([error, rollbackError],
                    `写入会话 ${filePath} 失败：${String(error)}。回滚未提交尾部失败：${String(rollbackError)}`,
                    { cause: error });
                }
                throw new Error(`写入会话 ${filePath} 失败：${String(error)}`, { cause: error });
              }
            });
          },
          close,
        };
        ctx.provide(StoreToken, store);
      } catch (error) {
        throw new Error(`打开会话 ${filePath} 失败：${String(error)}`, { cause: error });
      }
    },
  };
}
