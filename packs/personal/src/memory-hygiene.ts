import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { access, lstat, mkdir, open, readdir, readlink, realpath, rename, symlink, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CommandsToken } from "@smelter/core";
import type { Plugin } from "@smelter/kernel";
import { findProjectRoot, readAdmissions, recordAdmission, type AdmissionEntry } from "@smelter/resources";

export { appendEpisode } from "@smelter/resources";

export interface MemoryUpdateProposal {
  /** 相对于项目根的路径，或记忆目录内的绝对路径。 */
  targetPath: string;
  text: string;
  /** 尚无目标文件时使用 null。 */
  expectedHash: string | null;
  source: string;
  reason: string;
}

export interface MemoryHashConflict {
  expectedHash: string | null;
  actualHash: string | null;
}

export type MemoryUpdateResult = AdmissionEntry & (
  { status: "accepted" | "superseded" } | { status: "rejected"; conflict: MemoryHashConflict }
);

export interface MemoryHealth {
  memoryBytes: number;
  topicFiles: string[];
  episodesIndex: "present" | "missing";
  admissions: { accepted: number; rejected: number; rejectedConflicts: number; superseded: number };
}

const memoryPath = ".smelter/memory";
const admissionsPath = "admissions.jsonl";
const eventsPath = "episodes/events.jsonl";
const episodesIndex = "episodes/index.md";
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

async function infoAt(path: string) {
  return await lstat(path, { bigint: true }).catch((error: unknown) => {
    if (errorCode(error) !== "ENOENT") throw error;
    return undefined;
  });
}

async function canonicalTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT" || dirname(path) === path) throw error;
    if ((await infoAt(path))?.isSymbolicLink()) throw new Error(`记忆路径含失效符号链接：${path}`);
    return resolve(await canonicalTarget(dirname(path)), basename(path));
  }
}

async function memoryDirectory(root: string) {
  const project = await realpath(root);
  const memory = resolve(project, memoryPath);
  if (await canonicalTarget(memory) !== memory) throw new Error(`记忆目录必须位于项目内的 ${memoryPath}`);
  return { project, memory };
}

async function scopedFile(memory: string, requested: string) {
  if (!inside(memory, requested)) throw new Error(`目标超出项目记忆目录：${requested}`);
  const path = await canonicalTarget(requested);
  if (!inside(memory, path)) throw new Error(`符号链接超出项目记忆目录：${requested}`);
  const info = await infoAt(path);
  if (info && !info.isFile()) throw new Error(`记忆目标必须是普通文件：${requested}`);
  return { path, info };
}

function sameFile(left: BigIntStats, right: BigIntStats | undefined) {
  return right !== undefined && left.dev === right.dev && left.ino === right.ino;
}

function lockOwner() {
  return JSON.stringify({ pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString() });
}

function ownerHasExited(text: string): boolean {
  let metadata: unknown;
  try { metadata = JSON.parse(text); } catch { return false; }
  if (!metadata || typeof metadata !== "object") return false;
  const { pid, hostname: host, createdAt } = metadata as Record<string, unknown>;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff ||
    host !== hostname() || typeof createdAt !== "string") return false;
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== createdAt) return false;
  try { process.kill(pid, 0); } catch (error) { return errorCode(error) === "ESRCH"; }
  return false;
}

async function reclaimMemoryLock(memory: string, path: string): Promise<boolean> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch((error: unknown) => {
    if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ELOOP") throw error;
  });
  if (!file) return false;
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || !ownerHasExited(await file.readFile("utf8"))) return false;
    const prefix = `${path}.reclaim-${info.dev}-${info.ino}-${info.birthtimeNs}-${info.ctimeNs}`;
    const abandoned: string[] = [];
    // 独占申领随所有者一起原子发布。原锁仍在时，后继者只能越过已退出的申领者。
    while (true) {
      const claim = `${prefix}-${abandoned.length}`;
      try {
        await symlink(lockOwner(), claim);
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
        const owner = await readlink(claim).catch((cause: unknown) => {
          if (errorCode(cause) !== "ENOENT" && errorCode(cause) !== "EINVAL") throw cause;
        });
        if (owner === undefined || !ownerHasExited(owner)) return false;
        abandoned.push(claim);
        continue;
      }
      try {
        if (await realpath(memory) !== memory) return false;
        const current = await infoAt(path);
        if (!sameFile(info, current) || current?.ctimeNs !== info.ctimeNs) return false;
        await unlink(path);
        for (const previous of abandoned) await unlink(previous);
        return true;
      } finally {
        await unlink(claim);
      }
    }
  } finally {
    await file.close();
  }
}

async function acquireMemoryLock(memory: string) {
  const path = resolve(memory, ".admissions.lock");
  const deadline = performance.now() + 5_000;
  while (true) {
    if (await realpath(memory) !== memory) throw new Error(`记忆目录已变化：${memory}`);
    try {
      return { path, file: await open(path, "wx", 0o600) };
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      if (performance.now() >= deadline) throw new Error(`等待记忆更新锁超时：${path}`);
      if (!await reclaimMemoryLock(memory, path)) await delay(25);
    }
  }
}

async function currentHash(path: string, info: BigIntStats | undefined) {
  if (!info) return null;
  if (!info.isFile()) throw new Error(`记忆目标必须是普通文件：${path}`);
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!sameFile(info, await file.stat({ bigint: true }))) throw new Error(`读取时记忆目标已变化：${path}`);
    const bytes = await file.readFile();
    if (!sameFile(info, await infoAt(path))) throw new Error(`读取时记忆目标已变化：${path}`);
    return digest(bytes);
  } finally {
    await file.close();
  }
}

async function replaceMarkdown(path: string, text: string, existing: BigIntStats | undefined,
  expectedHash: string | null): Promise<MemoryHashConflict | undefined> {
  const parent = dirname(path);
  await mkdir(parent, { recursive: true });
  const info = await infoAt(parent);
  if (!info?.isDirectory() || await realpath(parent) !== parent) throw new Error(`记忆目标父目录已变化：${parent}`);
  const stage = resolve(parent, `.memory-${randomUUID()}.tmp`);
  const handle = await open(stage, "wx", 0o600);
  let replaced = false;
  try {
    try {
      await handle.writeFile(text, "utf8");
      if (existing) await handle.chmod(Number(existing.mode & 0o777n));
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (await realpath(parent) !== parent || !sameFile(info, await infoAt(parent))) {
      throw new Error(`记忆目标父目录已变化：${parent}`);
    }
    const actualHash = await currentHash(path, await infoAt(path));
    if (actualHash !== expectedHash) return { expectedHash, actualHash };
    if (await realpath(parent) !== parent || !sameFile(info, await infoAt(parent))) {
      throw new Error(`记忆目标父目录已变化：${parent}`);
    }
    await rename(stage, path);
    replaced = true;
  } finally {
    if (!replaced && sameFile(info, await infoAt(parent)) && await realpath(parent) === parent) {
      await unlink(stage).catch((error: unknown) => {
        if (errorCode(error) !== "ENOENT") throw error;
      });
    }
  }
}

export async function proposeMemoryUpdate(root: string, proposal: MemoryUpdateProposal): Promise<MemoryUpdateResult> {
  const { targetPath, text, expectedHash, source, reason } = proposal;
  if (typeof targetPath !== "string" || !targetPath || typeof text !== "string" || text.includes("\0") ||
    typeof source !== "string" || typeof reason !== "string" ||
    (expectedHash !== null && (typeof expectedHash !== "string" || !/^[0-9a-f]{64}$/i.test(expectedHash)))) {
    throw new Error("记忆提议需要目标路径、Markdown 正文、基线 SHA-256、来源和理由");
  }

  const { project, memory } = await memoryDirectory(root);
  const lexicalRoot = resolve(root);
  const requested = isAbsolute(targetPath) && inside(lexicalRoot, targetPath)
    ? resolve(project, relative(lexicalRoot, targetPath)) : resolve(project, targetPath);
  if (!inside(memory, requested)) throw new Error(`目标超出项目记忆目录：${targetPath}`);
  const logs = [admissionsPath, eventsPath].map((name) => resolve(memory, name));
  const isLogPath = (path: string) => logs.some((log) => log.toLowerCase() === path.toLowerCase());
  const appendOnly = () => new Error(`项目日志仅允许通过专用接口追加：${targetPath}`);
  if (isLogPath(requested)) throw appendOnly();
  if (extname(requested).toLowerCase() !== ".md") throw new Error(`记忆目标必须是 Markdown：${targetPath}`);

  await mkdir(memory, { recursive: true });
  const locked = await acquireMemoryLock(memory);
  try {
    // 所有提议共用写锁，校验基线、替换和审计期间其他进程不能更新记忆。
    await locked.file.writeFile(`${lockOwner()}\n`);
    const target = await scopedFile(memory, requested);
    if (isLogPath(target.path)) throw appendOnly();
    for (const log of logs) {
      const actual = await scopedFile(memory, log);
      if (actual.path === target.path || (target.info && sameFile(target.info, actual.info))) throw appendOnly();
      if (log === logs[0] && (actual.path !== log || (actual.info && actual.info.nlink > 1n))) {
        throw new Error(`准入日志必须使用项目内无别名的路径：${log}`);
      }
      if (log === logs[0] && actual.info) await access(log, constants.W_OK);
    }
    if (extname(target.path).toLowerCase() !== ".md") throw new Error(`记忆目标必须是 Markdown：${targetPath}`);

    const previousHash = await currentHash(target.path, target.info);
    const nextHash = digest(text);
    const entry = { targetPath: relative(project, target.path), previousHash, nextHash, source, reason, timestamp: Date.now() };
    const expected = expectedHash?.toLowerCase() ?? null;
    const reject = async (conflict: MemoryHashConflict): Promise<MemoryUpdateResult> => {
      const decision: MemoryUpdateResult = { ...entry, previousHash: conflict.actualHash, status: "rejected", conflict };
      await recordAdmission(project, decision);
      return decision;
    };
    if (previousHash !== expected) return await reject({ expectedHash: expected, actualHash: previousHash });

    const prior = (await readAdmissions(project)).findLast((row) =>
      row.targetPath === entry.targetPath && (row.status === "accepted" || row.status === "superseded"));
    const decision: MemoryUpdateResult = {
      ...entry, status: previousHash !== nextHash && prior?.nextHash === previousHash ? "superseded" : "accepted",
    };
    if (previousHash !== nextHash) {
      const conflict = await replaceMarkdown(target.path, text, target.info, previousHash);
      if (conflict) return await reject(conflict);
    }
    try {
      await recordAdmission(project, decision);
    } catch (cause) {
      if (previousHash === nextHash) throw cause;
      throw new Error(`记忆已替换，准入日志追加失败：${entry.targetPath}`, { cause });
    }
    return decision;
  } finally {
    const info = await locked.file.stat({ bigint: true }).finally(() => locked.file.close());
    if (await realpath(memory) === memory && sameFile(info, await infoAt(locked.path))) await unlink(locked.path);
  }
}

async function memoryReport(root: string) {
  const { project, memory } = await memoryDirectory(root);
  const [index, episodes, files, audit] = await Promise.all([
    scopedFile(memory, resolve(memory, "MEMORY.md")),
    scopedFile(memory, resolve(memory, episodesIndex)),
    readdir(memory, { withFileTypes: true, recursive: true }).catch((error: unknown) => {
      if (errorCode(error) !== "ENOENT") throw error;
      return [];
    }),
    readAdmissions(project) as Promise<Array<AdmissionEntry & { conflict?: MemoryHashConflict }>>,
  ]);
  const topicFiles = files.filter((file) => file.isFile() && extname(file.name).toLowerCase() === ".md" &&
    !inside(resolve(memory, "episodes"), file.parentPath)).map((file) =>
    relative(memory, resolve(file.parentPath, file.name))).filter((path) => path !== "MEMORY.md").sort();
  const health: MemoryHealth = {
    memoryBytes: Number(index.info?.size ?? 0n), topicFiles,
    episodesIndex: episodes.info ? "present" : "missing",
    admissions: { accepted: 0, rejected: 0, rejectedConflicts: 0, superseded: 0 },
  };
  for (const { status, conflict } of audit) {
    if (status === "proposed") continue;
    health.admissions[status]++;
    if (status === "rejected" && conflict) health.admissions.rejectedConflicts++;
  }
  return { health, audit };
}

export async function summarizeMemoryHealth(root: string): Promise<MemoryHealth> {
  return (await memoryReport(root)).health;
}

export function memoryHygienePlugin(): Plugin {
  return {
    name: "memory-hygiene",
    requires: [CommandsToken],
    setup(ctx) {
      ctx.defer(ctx.get(CommandsToken).register(ctx.name, {
        name: "memory",
        description: "查看项目记忆健康状态和最近准入审计",
        async run({ session, write }) {
          const { health, audit } = await memoryReport(await findProjectRoot(session.header.cwd));
          const { accepted, rejected, rejectedConflicts, superseded } = health.admissions;
          const recent = audit.slice(-5).reverse().map((entry) => `- ${JSON.stringify(entry)}`);
          await write([
            "# 记忆健康状态",
            `- MEMORY.md：${health.memoryBytes} 字节`,
            `- 主题文件：${health.topicFiles.join("、") || "无"}`,
            `- ${episodesIndex}：${health.episodesIndex === "present" ? "已存在" : "缺失"}`,
            `- 准入审计：接受 ${accepted}，拒绝 ${rejected}（冲突 ${rejectedConflicts}），替代 ${superseded}`,
            "", "## 最近准入审计", ...(recent.length ? recent : ["- 无"]), "",
          ].join("\n"));
        },
      }));
    },
  };
}
