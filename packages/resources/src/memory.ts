import { constants } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { missing, openScopedFile, readResource, scopedTarget } from "./files.js";

export type MemoryMode = "off" | "read" | "project";

export const MEMORY_DIR = ".smelter/memory";
export const LEGACY_MEMORY_DIR = ".nano/memory";
export const MEMORY_LIMIT = 8 * 1024;
export const IDENTITY_LIMIT = 16 * 1024;
export const ADMISSIONS = `${MEMORY_DIR}/admissions.jsonl`;
export const EPISODES = `${MEMORY_DIR}/episodes/events.jsonl`;

export async function findProjectRoot(cwd: string): Promise<string> {
  const canonical = await realpath(cwd);
  for (let directory = canonical;; directory = dirname(directory)) {
    try {
      await lstat(resolve(directory, ".git"));
      return directory;
    } catch (error) {
      if (!missing(error)) throw error;
    }
    if (dirname(directory) === directory) return canonical;
  }
}

export async function readProjectMemory(root: string, signal: AbortSignal) {
  for (const directory of [MEMORY_DIR, LEGACY_MEMORY_DIR]) {
    const scope = await scopedTarget(root, resolve(root, directory));
    const memory = await readResource(scope, resolve(scope, "MEMORY.md"), signal, MEMORY_LIMIT);
    if (memory) return { ...memory, path: resolve(root, directory, "MEMORY.md") };
  }
}

export interface EpisodeEntry {
  [field: string]: unknown;
}

export interface AdmissionEntry {
  status: "proposed" | "accepted" | "rejected" | "superseded";
  targetPath: string;
  previousHash: string | null;
  nextHash: string | null;
  source: string;
  reason: string;
  timestamp?: string | number;
}

async function appendRecord(root: string, relativePath: string, entry: object): Promise<void> {
  const line = Buffer.from(`${JSON.stringify(entry)}\n`);
  const canonical = await realpath(root);
  const path = resolve(canonical, relativePath);
  const parent = await scopedTarget(canonical, dirname(path));
  if (parent !== dirname(path)) throw new Error(`日志目录必须使用项目路径：${path}`);
  await mkdir(parent, { recursive: true });
  const file = await openScopedFile(canonical, path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, { mode: 0o600 });
  try {
    const { bytesWritten } = await file.write(line);
    if (bytesWritten !== line.length) throw new Error(`日志写入不完整：${path}`);
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function appendEpisode(root: string, entry: EpisodeEntry): Promise<void> {
  await appendRecord(root, EPISODES, entry);
}

export async function recordAdmission(root: string, entry: AdmissionEntry): Promise<void> {
  if (!["proposed", "accepted", "rejected", "superseded"].includes(entry.status) ||
    !entry.targetPath || typeof entry.source !== "string" || typeof entry.reason !== "string" ||
    (entry.previousHash !== null && typeof entry.previousHash !== "string") ||
    (entry.nextHash !== null && typeof entry.nextHash !== "string")) {
    throw new Error("准入记录缺少有效状态、目标、来源、理由或新旧哈希");
  }
  const canonical = await realpath(root);
  await scopedTarget(canonical, resolve(canonical, entry.targetPath));
  await appendRecord(canonical, ADMISSIONS, entry);
}

export async function readAdmissions(root: string): Promise<AdmissionEntry[]> {
  const canonical = await realpath(root);
  const memory = await scopedTarget(canonical, resolve(canonical, MEMORY_DIR));
  const log = await readResource(memory, resolve(canonical, ADMISSIONS), new AbortController().signal);
  return log?.text.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as AdmissionEntry) ?? [];
}
