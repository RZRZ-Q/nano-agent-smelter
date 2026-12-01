import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, realpath, stat } from "node:fs/promises";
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

export async function listSessionFiles(cwd: string, baseDir?: string) {
  const location = await managedSessionDirectory(cwd, baseDir);
  const sessions: ReadySession[] = [];
  const entries: SessionFileEntry[] = [];
  const diagnostics: SessionFileDiagnostic[] = [];
  const excluded: SessionFileDiagnostic[] = [];
  const result = { ...location, sessions, entries, diagnostics, excluded };
  let names: string[];
  try {
    names = await readdir(location.directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return result;
  }

  for (const name of names.filter((name) => name.endsWith(".jsonl")).sort()) {
    const path = join(location.directory, name);
    try {
      const lock = await inspectLock(path);
      const initializingOrWriting = lock && lock.status !== "stale";
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      let text: string;
      let modifiedAt: number;
      try {
        const info = await file.stat();
        if (!info.isFile()) throw new Error("会话必须是普通文件");
        modifiedAt = info.mtimeMs;
        const bytes = await file.readFile();
        // 活跃写入期间，最后一条记录可能尚未完成，甚至停在 UTF-8 字符中间。
        text = decodeSessionLog(initializingOrWriting ? bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1) : bytes, path);
      } finally {
        await file.close();
      }

      if (lock && text.length === 0) {
        entries.push(initializingOrWriting
          ? { path, status: "initializing", message: "会话正在初始化", lock }
          : { path, status: "busy", message: "会话留有写锁", lock });
        continue;
      }
      const sessionLog = parseSessionLog(text, path);
      if (sessionLog.isLegacy) {
        excluded.push({ path, message: `旧版 v${sessionLog.version} 会话只读` });
        continue;
      }
      if (sessionLog.header.cwd !== location.cwd) {
        excluded.push({ path, message: `会话 cwd 不匹配：记录 ${sessionLog.header.cwd}，当前 ${location.cwd}` });
        continue;
      }
      const configuration = sessionLog.records.findLast((record) => record.type === "configuration");
      if (lock) {
        entries.push(configuration || !initializingOrWriting
          ? { path, status: "busy", message: "会话已加锁", lock }
          : { path, status: "initializing", message: "会话正在初始化", lock });
        continue;
      }
      if (!configuration) throw new Error("会话缺少 configuration，初始化不完整");
      const entry: ReadySession = { path, status: "ready", header: sessionLog.header, model: configuration.model, modifiedAt };
      sessions.push(entry);
      entries.push(entry);
    } catch (error) {
      const diagnostic = { path, message: error instanceof Error ? error.message : String(error) };
      diagnostics.push(diagnostic);
      entries.push({ ...diagnostic, status: "invalid" });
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
