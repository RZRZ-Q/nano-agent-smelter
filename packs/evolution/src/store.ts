import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Awaitable } from "@smelter/kernel";
import { evolutionAdapters } from "./adapters.js";

const kinds = ["skill", "prompt", "plugin", "program"] as const;
const namePattern = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hashPattern = /^[0-9a-f]{64}$/;
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const exists = (error: unknown) => (error as NodeJS.ErrnoException).code === "EEXIST";

export type EvolutionKind = (typeof kinds)[number];

export interface EvolutionTarget {
  kind: EvolutionKind;
  name: string;
}

export interface EvolutionVersionRef extends EvolutionTarget {
  versionId: string;
}

export interface EvolutionProvenance {
  sourceSessionId: string;
  sourceRunId: string;
  responseHash: string;
}

export interface EvolutionVersion extends EvolutionVersionRef {
  baseSelection: string | null;
  manifest: Readonly<Record<string, { sha256: string; bytes: number }>>;
  versionHash: string;
  provenance: EvolutionProvenance;
  createdAt: number;
}

export interface EvolutionSelection extends EvolutionVersionRef {
  versionHash: string;
  selectionHash: string;
}

export interface EvolutionAdapter {
  readonly kind: EvolutionKind;
  check(input: { version: EvolutionVersion; files: Readonly<Record<string, Buffer>> }): Awaitable<void>;
}

type EvolutionFiles = Readonly<Record<string, string | Uint8Array>>;

export interface ProposeEvolutionInput extends EvolutionTarget {
  files: EvolutionFiles;
  provenance: EvolutionProvenance;
  /** 调用方从生成步骤取得的原始响应字节。格式见 encodeEvolutionResponse。 */
  responseBytes: string | Uint8Array;
}

export interface TrustEvolutionInput extends EvolutionVersionRef {
  versionHash: string;
  reason: string;
}

export interface RollbackEvolutionInput extends EvolutionTarget {
  baseSelection: string | null;
}

export interface AcceptEvolutionInput extends RollbackEvolutionInput, EvolutionVersionRef {}

export interface EvolutionStoreOptions {
  /** 已存在且由调用方信任的项目根目录。 */
  root: string;
  /** 项目内的相对目录，默认为 .smelter/evolution。 */
  directory?: string;
  adapters?: readonly EvolutionAdapter[];
}

export interface EvolutionStore {
  propose(input: ProposeEvolutionInput): Promise<EvolutionVersion>;
  trust(input: TrustEvolutionInput): Promise<void>;
  check(ref: EvolutionVersionRef): Promise<EvolutionVersion>;
  accept(input: AcceptEvolutionInput): Promise<EvolutionSelection>;
  rollback(input: RollbackEvolutionInput): Promise<EvolutionSelection>;
  selection(target: EvolutionTarget): Promise<EvolutionSelection | undefined>;
  selections(): Promise<EvolutionSelection[]>;
  wasAccepted(ref: EvolutionVersionRef, versionHash?: string): Promise<boolean>;
  list(): Promise<EvolutionVersion[]>;
  readVersion(ref: EvolutionVersionRef): Promise<{
    version: EvolutionVersion;
    files: Record<string, Buffer>;
    directory: string;
  }>;
}

export class EvolutionConflictError extends Error {
  override name = "EvolutionConflictError";

  constructor(target: EvolutionTarget) {
    super(`演化选择冲突（${target.kind}/${target.name}）：baseSelection 已失效，请读取当前选择后重试`);
  }
}

function pathParts(path: string) {
  const parts = path.split("/");
  if (/[\\:\0]/.test(path) || parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error(`演化路径必须为安全的相对路径：${path}`);
  }
  return parts;
}

function snapshotFiles(files: EvolutionFiles): Record<string, Buffer> {
  const paths = Object.keys(files).sort();
  if (paths.length === 0) throw new Error("演化提案必须包含至少一个文件");
  return Object.fromEntries(paths.map((path) => {
    pathParts(path);
    const value = files[path];
    if (typeof value !== "string" && !(value instanceof Uint8Array)) {
      throw new Error(`演化文件必须为文本或字节：${path}`);
    }
    return [path, Buffer.from(value)];
  }));
}

function responseFor(files: Readonly<Record<string, Buffer>>): Buffer {
  const paths = Object.keys(files).sort();
  if (paths.length === 1) return files[paths[0]];
  return Buffer.from(JSON.stringify(paths.map((path) => [path, files[path].toString("base64")])));
}

/** 单文件响应为原始文件字节，多文件响应为按路径排序的 JSON [路径, base64] 数组。 */
export function encodeEvolutionResponse(files: EvolutionFiles): Buffer {
  return responseFor(snapshotFiles(files));
}

function targetOf({ kind, name }: EvolutionTarget): EvolutionTarget {
  if (!kinds.includes(kind) || typeof name !== "string" || !namePattern.test(name)) {
    throw new Error("演化目标需要有效的 kind 和小写文件名式 name");
  }
  return { kind, name };
}

function versionRef(input: EvolutionVersionRef): EvolutionVersionRef {
  const { versionId } = input;
  if (typeof versionId !== "string" || !uuidPattern.test(versionId)) throw new Error("演化版本需要有效的 UUID");
  return { ...targetOf(input), versionId };
}

function provenanceOf({ sourceSessionId, sourceRunId, responseHash }: EvolutionProvenance): EvolutionProvenance {
  if (typeof sourceSessionId !== "string" || !sourceSessionId.trim()
    || typeof sourceRunId !== "string" || !sourceRunId.trim()
    || typeof responseHash !== "string" || !hashPattern.test(responseHash)) {
    throw new Error("演化来源需要 sourceSessionId、sourceRunId 和 SHA-256 responseHash");
  }
  return { sourceSessionId, sourceRunId, responseHash };
}

function needsTrust(kind: EvolutionKind) {
  return kind === "plugin" || kind === "program";
}

async function checkedDirectory(root: string, path: string, create = false): Promise<boolean> {
  let current = root;
  const suffix = relative(root, path);
  for (const part of suffix ? suffix.split(sep) : []) {
    const parent = current;
    current = join(parent, part);
    let info = await lstat(current).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
    if (!info && create) {
      // 必须先确认现有父目录，再逐级创建。递归 mkdir 会先沿越界链接写盘。
      if (await realpath(parent) !== parent) throw new Error(`演化父目录经过符号链接：${parent}`);
      await mkdir(current, { mode: 0o700 }).catch((error: unknown) => {
        if (!exists(error)) throw error;
      });
      info = await lstat(current);
    }
    if (!info) return false;
    if (!info.isDirectory()) throw new Error(`演化目录必须是普通目录，禁止符号链接：${current}`);
  }
  if (await realpath(path) !== path) throw new Error(`演化目录经过符号链接：${path}`);
  return true;
}

async function regularFile(path: string, bytes?: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error(`演化记录必须是普通文件：${path}`);
    if (bytes !== undefined && info.size !== bytes) throw new Error(`演化文件大小与清单不符：${path}`);
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function readJson<T>(path: string): Promise<T | undefined> {
  const bytes = await regularFile(path).catch((error: unknown) => {
    if (!missing(error)) throw error;
  });
  return bytes === undefined ? undefined : JSON.parse(bytes.toString("utf8")) as T;
}

async function publish(root: string, path: string, data: unknown): Promise<boolean> {
  const parent = dirname(path);
  await checkedDirectory(root, parent, true);
  const stage = join(parent, `.${randomUUID()}.tmp`);
  const file = await open(stage, "wx", 0o400);
  try {
    try {
      await file.writeFile(JSON.stringify(data));
      await file.sync();
    } finally {
      await file.close();
    }
    await checkedDirectory(root, parent);
    // 旧选择的槽位只能发布一次，跨进程竞争由文件系统原子裁决。
    await link(stage, path);
    return true;
  } catch (error) {
    if (!exists(error)) throw error;
    return false;
  } finally {
    if (await checkedDirectory(root, parent)) await unlink(stage);
  }
}

interface SelectionChange {
  action: "accept" | "rollback";
  versionId: string;
  versionHash: string;
  selectionHash: string;
}

interface TrustRecord {
  versionHash: string;
  reason: string;
}

const selectionFile = (baseSelection: string | null) => `${baseSelection ?? "initial"}.json`;
const changeHash = (target: EvolutionTarget, base: string | null, action: SelectionChange["action"],
  versionId: string, versionHash: string) =>
  digest(JSON.stringify([target.kind, target.name, base, action, versionId, versionHash]));

export function createEvolutionStore(options: EvolutionStoreOptions): EvolutionStore {
  const project = resolve(options.root);
  const storage = pathParts(options.directory ?? ".smelter/evolution");
  const adapters = new Map((options.adapters ?? evolutionAdapters).map((adapter) => [adapter.kind, adapter]));
  let projectRoot: Promise<string> | undefined;

  async function paths(target?: EvolutionTarget) {
    const root = await (projectRoot ??= realpath(project));
    return { root, directory: join(root, ...storage, ...(target ? [target.kind, target.name] : [])) };
  }

  async function history(target: EvolutionTarget) {
    const { root, directory } = await paths(target);
    const selections = join(directory, "selections");
    const stack: string[] = [];
    const accepted = new Map<string, string>();
    let current: EvolutionSelection | undefined;
    if (await checkedDirectory(root, selections)) {
      for (;;) {
        const base: string | null = current?.selectionHash ?? null;
        const next: SelectionChange | undefined = await readJson(join(selections, selectionFile(base)));
        if (next === undefined) break;
        const { versionId, versionHash, selectionHash, action } = next;
        if (!uuidPattern.test(versionId) || !hashPattern.test(versionHash)
          || selectionHash !== changeHash(target, base, action, versionId, versionHash)) {
          throw new Error("演化选择记录与哈希不符");
        }
        if (action === "accept" && !accepted.has(versionId)) {
          stack.push(versionId);
          accepted.set(versionId, versionHash);
        } else if (action === "rollback" && versionId === stack.at(-2) && versionHash === accepted.get(versionId)) {
          stack.pop();
        } else {
          throw new Error("演化选择记录含无效状态迁移");
        }
        current = { ...target, versionId, versionHash, selectionHash };
      }
    }
    return { current, stack, accepted };
  }

  async function readMetadata(ref: EvolutionVersionRef) {
    const { root, directory } = await paths(ref);
    const versionDirectory = join(directory, "versions", ref.versionId);
    const stored = await checkedDirectory(root, versionDirectory)
      ? await readJson<EvolutionVersion>(join(versionDirectory, "manifest.json")) : undefined;
    if (!stored) throw new Error(`演化版本不存在：${ref.versionId}`);
    const { versionHash, ...metadata } = stored;
    if (stored.kind !== ref.kind || stored.name !== ref.name || stored.versionId !== ref.versionId
      || versionHash !== digest(JSON.stringify(metadata))) throw new Error("演化版本与清单哈希不符");
    provenanceOf(stored.provenance);
    return { root, version: stored, directory: join(versionDirectory, "files") };
  }

  async function readVersion(input: EvolutionVersionRef) {
    const { root, version, directory } = await readMetadata(versionRef(input));
    const entries: [string, Buffer][] = [];
    async function walk(path: string): Promise<void> {
      if (!await checkedDirectory(root, path)) throw new Error("演化文件目录缺失");
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) {
          await walk(child);
          continue;
        }
        const rel = relative(directory, child).split(sep).join("/");
        if (!entry.isFile() || !Object.hasOwn(version.manifest, rel)) {
          throw new Error(`演化版本包含清单外文件或符号链接：${rel}`);
        }
        const expected = version.manifest[rel];
        const body = await regularFile(child, expected.bytes);
        if (digest(body) !== expected.sha256) throw new Error(`演化文件哈希与清单不符：${rel}`);
        entries.push([rel, body]);
      }
    }
    await walk(directory);
    if (entries.length !== Object.keys(version.manifest).length) throw new Error("演化版本缺少清单中的文件");
    const files = Object.fromEntries(entries);
    if (digest(responseFor(files)) !== version.provenance.responseHash) throw new Error("演化来源 responseHash 与文件不符");
    return { version, files, directory };
  }

  async function review(ref: EvolutionVersionRef) {
    const { root, directory } = await paths(ref);
    const records = join(directory, "reviews", ref.versionId);
    const present = await checkedDirectory(root, records);
    return {
      root, records,
      trusted: present ? await readJson<TrustRecord>(join(records, "trust.json")) : undefined,
      checked: present ? await readJson<string>(join(records, "check.json")) : undefined,
    };
  }

  function requireTrust(version: EvolutionVersion, trusted?: TrustRecord) {
    if (needsTrust(version.kind) && (trusted?.versionHash !== version.versionHash || !trusted.reason.trim())) {
      throw new Error("代码类演化版本须先显式 trust 当前 versionHash");
    }
  }

  async function targets(): Promise<EvolutionTarget[]> {
    const { root, directory } = await paths();
    const result: EvolutionTarget[] = [];
    for (const kind of kinds) {
      const path = join(directory, kind);
      if (!await checkedDirectory(root, path)) continue;
      for (const name of (await readdir(path)).sort()) {
        if (namePattern.test(name)) result.push({ kind, name });
      }
    }
    return result;
  }

  async function select(target: EvolutionTarget, base: string | null, action: SelectionChange["action"],
    { versionId, versionHash }: EvolutionVersion) {
    const { root, directory } = await paths(target);
    const selectionHash = changeHash(target, base, action, versionId, versionHash);
    if (!await publish(root, join(directory, "selections", selectionFile(base)), { action, versionId, versionHash, selectionHash })) {
      throw new EvolutionConflictError(target);
    }
    return { ...target, versionId, versionHash, selectionHash };
  }

  return {
    async propose(input) {
      const target = targetOf(input);
      const files = snapshotFiles(input.files);
      const provenance = provenanceOf(input.provenance);
      const response = Buffer.from(input.responseBytes);
      if (digest(response) !== provenance.responseHash || !response.equals(responseFor(files))) {
        throw new Error("演化来源 responseHash 或响应字节与候选文件不符");
      }
      const { current } = await history(target);
      const record = {
        ...target,
        versionId: randomUUID(),
        baseSelection: current?.selectionHash ?? null,
        manifest: Object.fromEntries(Object.entries(files).map(([path, bytes]) =>
          [path, { sha256: digest(bytes), bytes: bytes.length }])),
        provenance,
        createdAt: Date.now(),
      };
      const version = { ...record, versionHash: digest(JSON.stringify(record)) };
      const { root, directory } = await paths(target);
      const versions = join(directory, "versions");
      await checkedDirectory(root, versions, true);
      const stage = join(versions, `.${version.versionId}.tmp`);
      await mkdir(stage, { mode: 0o700 });
      try {
        for (const [path, bytes] of Object.entries(files)) {
          const file = join(stage, "files", path);
          await checkedDirectory(root, dirname(file), true);
          await writeFile(file, bytes, { flag: "wx", mode: 0o400, flush: true });
        }
        await checkedDirectory(root, stage);
        await writeFile(join(stage, "manifest.json"), JSON.stringify(version), { flag: "wx", mode: 0o400, flush: true });
        await checkedDirectory(root, versions);
        await rename(stage, join(versions, version.versionId));
      } catch (error) {
        if (await checkedDirectory(root, stage)) await rm(stage, { recursive: true });
        throw error;
      }
      return version;
    },
    async trust(input) {
      const ref = versionRef(input);
      if (!needsTrust(ref.kind)) throw new Error("trust 适用于 plugin 和 program");
      const { versionHash, reason } = input;
      if (typeof reason !== "string" || !reason.trim()) throw new Error("trust 需要明确的审阅理由");
      const { version } = await readVersion(ref);
      if (versionHash !== version.versionHash) throw new Error("trust 的 versionHash 与候选不符");
      const { root, records, trusted } = await review(ref);
      if (trusted?.versionHash === versionHash && trusted.reason === reason) return;
      if (!await publish(root, join(records, "trust.json"), { versionHash, reason })) {
        throw new Error("该演化版本已有独立的 trust 记录");
      }
    },
    async check(input) {
      const ref = versionRef(input);
      const loaded = await readVersion(ref);
      const versionHash = loaded.version.versionHash;
      const { root, records, trusted, checked } = await review(ref);
      requireTrust(loaded.version, trusted);
      if (checked === versionHash) return loaded.version;
      const adapter = adapters.get(ref.kind);
      if (!adapter) throw new Error(`未注册演化适配器：${ref.kind}`);
      await adapter.check(loaded);
      if (!await publish(root, join(records, "check.json"), versionHash)
        && (await review(ref)).checked !== versionHash) throw new Error("演化 check 的记录与候选不符");
      return (await readMetadata(ref)).version;
    },
    async accept(input) {
      const ref = versionRef(input);
      const target = targetOf(ref);
      const { baseSelection } = input;
      const { current } = await history(target);
      if (baseSelection !== (current?.selectionHash ?? null)) throw new EvolutionConflictError(target);
      const { version } = await readVersion(ref);
      if (version.baseSelection !== baseSelection) throw new EvolutionConflictError(target);
      const { trusted, checked } = await review(ref);
      requireTrust(version, trusted);
      if (checked !== version.versionHash) throw new Error("演化版本须通过 check 后才能 accept");
      return await select(target, baseSelection, "accept", version);
    },
    async rollback(input) {
      const target = targetOf(input);
      const { baseSelection } = input;
      const { current, stack, accepted } = await history(target);
      if (baseSelection !== (current?.selectionHash ?? null)) throw new EvolutionConflictError(target);
      const versionId = stack.at(-2);
      if (versionId === undefined) throw new Error("没有可回滚的上一已接受版本");
      const ref = { ...target, versionId };
      const { version } = await readVersion(ref);
      if (version.versionHash !== accepted.get(versionId)) throw new Error("上一已接受版本的 versionHash 与选择记录不符");
      const { trusted, checked } = await review(ref);
      requireTrust(version, trusted);
      if (checked !== version.versionHash) throw new Error("上一已接受版本的 check 记录无效");
      return await select(target, baseSelection, "rollback", version);
    },
    async selection(input) {
      return (await history(targetOf(input))).current;
    },
    async selections() {
      const selections = await Promise.all((await targets()).map(async (target) => (await history(target)).current));
      return selections.filter((selection): selection is EvolutionSelection => selection !== undefined);
    },
    async wasAccepted(input, versionHash) {
      const ref = versionRef(input);
      const approvedHash = (await history(ref)).accepted.get(ref.versionId);
      return approvedHash !== undefined && (versionHash === undefined || approvedHash === versionHash);
    },
    async list() {
      const result: EvolutionVersion[] = [];
      for (const target of await targets()) {
        const { root, directory } = await paths(target);
        const versions = join(directory, "versions");
        if (!await checkedDirectory(root, versions)) continue;
        for (const versionId of (await readdir(versions)).sort()) {
          if (uuidPattern.test(versionId)) result.push((await readMetadata({ ...target, versionId })).version);
        }
      }
      return result;
    },
    readVersion,
  };
}

