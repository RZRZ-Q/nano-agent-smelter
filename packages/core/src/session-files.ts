import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ModelSelection, SessionHeaderV4 } from "./contracts.js";
import { decodeSessionLog, parseSessionLog } from "./session-log-reader.js";
import { inspectLock, type LockDiagnostic } from "./store.js";

export interface ManagedSessionFile {
  path: string;
  header: SessionHeaderV4;
  modifiedAt: number;
  model: ModelSelection;
}

export interface SessionFileDiagnostic {
  path: string;
  message: string;
}

type ReadySession = ManagedSessionFile & { status: "ready" };
export type SessionFileEntry =
  | ReadySession
  | (SessionFileDiagnostic & { status: "initializing" | "busy"; lock: LockDiagnostic })
  | (SessionFileDiagnostic & { status: "invalid" });

export async function managedSessionDirectory(
  cwd: string,
  baseDir = join(process.env.SMELTER_HOME ?? join(homedir(), ".smelter"), "sessions"),
) {
  cwd = await realpath(cwd);
  if (!(await stat(cwd)).isDirectory()) throw new Error(`工作目录不是目录：${cwd}`);
  return { cwd, directory: join(resolve(baseDir), createHash("sha256").update(cwd).digest("hex")) };
}

export async function newSessionFile(cwd: string, baseDir?: string) {
  const location = await managedSessionDirectory(cwd, baseDir);
  await mkdir(location.directory, { recursive: true, mode: 0o700 });
  const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}.jsonl`;
  return { ...location, path: join(location.directory, name) };
}

export interface SessionFileCacheEntry {
  readonly cwd: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly locked: boolean;
  readonly outcome:
    | { kind: "ready"; entry: ReadySession }
    | { kind: "excluded"; diagnostic: SessionFileDiagnostic }
    | { kind: "invalid"; diagnostic: SessionFileDiagnostic };
}

export type SessionFileScanCache = Map<string, SessionFileCacheEntry>;

export async function listSessionFiles(
  cwd: string,
  baseDir?: string,
  options?: { cache?: SessionFileScanCache },
) {
  const location = await managedSessionDirectory(cwd, baseDir);
  const sessions: ReadySession[] = [];
  const entries: SessionFileEntry[] = [];
  const diagnostics: SessionFileDiagnostic[] = [];
  const excluded: SessionFileDiagnostic[] = [];
  const result = { ...location, sessions, entries, diagnostics, excluded };
  const cache = options?.cache;
  let names: string[];
  try {
    names = await readdir(location.directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    cache?.clear();
    return result;
  }

  const jsonlNames = names.filter((name) => name.endsWith(".jsonl")).sort();
  const seenPaths = cache ? new Set<string>() : undefined;
  for (const name of jsonlNames) {
    const path = join(location.directory, name);
    seenPaths?.add(path);
    try {
      const lock = await inspectLock(path);
      const initializingOrWriting = lock && lock.status !== "stale";
      if (cache) {
        const statInfo = await lstat(path, { bigint: true });
        if (!statInfo.isSymbolicLink() && statInfo.isFile()) {
          const cached = cache.get(path);
          const sameFile = cached !== undefined && cached.cwd === location.cwd
            && cached.dev === statInfo.dev && cached.ino === statInfo.ino
            && cached.size === statInfo.size && cached.mtimeNs === statInfo.mtimeNs
            && cached.ctimeNs === statInfo.ctimeNs;
          if (sameFile && (!cached.locked || lock !== undefined)) {
            if (cached.outcome.kind === "excluded") {
              excluded.push(cached.outcome.diagnostic);
              continue;
            }
            if (cached.outcome.kind === "invalid" && !lock) {
              diagnostics.push(cached.outcome.diagnostic);
              entries.push({ ...cached.outcome.diagnostic, status: "invalid" });
              continue;
            }
            if (cached.outcome.kind === "ready") {
              if (lock) {
                entries.push({ path, status: "busy", message: "会话已加锁", lock });
              } else {
                sessions.push(cached.outcome.entry);
                entries.push(cached.outcome.entry);
              }
              continue;
            }
          }
        }
      }

      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      let text: string;
      let modifiedAt: number;
      let fileStats: Awaited<ReturnType<typeof file.stat>> & { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };
      try {
        const info = await file.stat({ bigint: true });
        if (!info.isFile()) throw new Error("会话必须是普通文件");
        fileStats = info;
        modifiedAt = Number(info.mtimeNs / 1_000_000n) + Number(info.mtimeNs % 1_000_000n) / 1_000_000;
        const bytes = await file.readFile();
        // 活跃写入期间，最后一条记录可能尚未完成，甚至停在 UTF-8 字符中间。
        text = decodeSessionLog(initializingOrWriting ? bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1) : bytes, path);
      } finally {
        await file.close();
      }

      const saveCache = (outcome: SessionFileCacheEntry["outcome"]) => {
        cache?.set(path, {
          cwd: location.cwd, dev: fileStats.dev, ino: fileStats.ino, size: fileStats.size,
          mtimeNs: fileStats.mtimeNs, ctimeNs: fileStats.ctimeNs, locked: lock !== undefined, outcome,
        });
      };

      if (lock && text.length === 0) {
        cache?.delete(path);
        entries.push(initializingOrWriting
          ? { path, status: "initializing", message: "会话正在初始化", lock }
          : { path, status: "busy", message: "会话留有写锁", lock });
        continue;
      }
      const sessionLog = parseSessionLog(text, path);
      if (sessionLog.isLegacy) {
        const diagnostic = { path, message: `旧版 v${sessionLog.version} 会话只读` };
        saveCache({ kind: "excluded", diagnostic });
        excluded.push(diagnostic);
        continue;
      }
      if (sessionLog.header.cwd !== location.cwd) {
        const diagnostic = { path, message: `会话 cwd 不匹配：记录 ${sessionLog.header.cwd}，当前 ${location.cwd}` };
        saveCache({ kind: "excluded", diagnostic });
        excluded.push(diagnostic);
        continue;
      }
      const configuration = sessionLog.records.findLast((record) => record.type === "configuration");
      if (lock) {
        if (configuration) {
          const entry: ReadySession = { path, status: "ready", header: sessionLog.header, model: configuration.model, modifiedAt };
          saveCache({ kind: "ready", entry });
        } else {
          cache?.delete(path);
        }
        entries.push(configuration || !initializingOrWriting
          ? { path, status: "busy", message: "会话已加锁", lock }
          : { path, status: "initializing", message: "会话正在初始化", lock });
        continue;
      }
      if (!configuration) throw new Error("会话缺少 configuration，初始化不完整");
      const entry: ReadySession = { path, status: "ready", header: sessionLog.header, model: configuration.model, modifiedAt };
      saveCache({ kind: "ready", entry });
      sessions.push(entry);
      entries.push(entry);
    } catch (error) {
      const diagnostic = { path, message: error instanceof Error ? error.message : String(error) };
      if (cache) {
        const statInfo = await lstat(path, { bigint: true }).catch(() => undefined);
        const lock = await inspectLock(path).catch(() => undefined);
        if (statInfo && !statInfo.isSymbolicLink() && statInfo.isFile() && !lock) {
          cache.set(path, {
            cwd: location.cwd, dev: statInfo.dev, ino: statInfo.ino, size: statInfo.size,
            mtimeNs: statInfo.mtimeNs, ctimeNs: statInfo.ctimeNs, locked: false,
            outcome: { kind: "invalid", diagnostic },
          });
        } else {
          cache.delete(path);
        }
      }
      diagnostics.push(diagnostic);
      entries.push({ ...diagnostic, status: "invalid" });
    }
  }
  if (cache && seenPaths) {
    for (const cachedPath of cache.keys()) {
      if (!seenPaths.has(cachedPath)) cache.delete(cachedPath);
    }
  }
  sessions.sort((left, right) =>
    right.modifiedAt - left.modifiedAt || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return result;
}

export async function continueSessionFile(cwd: string, baseDir?: string) {
  const { directory, sessions, entries, diagnostics, excluded, cwd: canonicalCwd } = await listSessionFiles(cwd, baseDir);
  if (diagnostics.length > 0) {
    const details = diagnostics.map((item) => `${item.path}: ${item.message}`).join("\n");
    throw new Error(`会话目录存在无效日志，不能自动续接；请检查后使用 --resume 明确指定：\n${details}`);
  }
  if (sessions.length === 0) {
    const unavailable = [...excluded, ...entries.filter((item) => item.status !== "ready")];
    const details = unavailable.map((item) => `\n${item.path}: ${item.message}`).join("");
    throw new Error(`当前工作目录没有可续接的 v4 会话：${directory}${details}`);
  }
  return { cwd: canonicalCwd, directory, ...sessions[0], excluded };
}
