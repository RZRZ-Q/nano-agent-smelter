import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

export const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
export const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

export function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

// 写入目标可以尚不存在，但其现有父目录仍可能是一个符号链接。
export async function canonicalTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!missing(error) || dirname(path) === path) throw error;
    const info = await lstat(path).catch((err: unknown) => {
      if (!missing(err)) throw err;
    });
    if (info?.isSymbolicLink()) throw new Error(`资源路径含失效符号链接：${path}`);
    return resolve(await canonicalTarget(dirname(path)), basename(path));
  }
}

export async function scopedTarget(root: string, path: string): Promise<string> {
  const target = await canonicalTarget(path);
  if (!inside(root, target)) throw new Error(`资源路径超出允许范围：${path}`);
  return target;
}

export function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function resourceParent(root: string, target: string) {
  const parent = dirname(target);
  const actual = await realpath(parent);
  if (actual !== parent || !inside(root, actual)) throw new Error(`资源父目录已变化或超出允许范围：${parent}`);
  const info = await lstat(parent, { bigint: true });
  if (!info.isDirectory()) throw new Error(`资源父路径必须是目录：${parent}`);
  return info;
}

export async function openScopedFile(root: string, target: string, flags: number,
  { signal, mode }: { signal?: AbortSignal; mode?: number } = {},
) {
  const parent = await resourceParent(root, target);
  signal?.throwIfAborted();
  const file = await open(target, flags | constants.O_NONBLOCK | constants.O_NOFOLLOW, mode);
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile()) throw new Error(`资源必须是普通文件：${target}`);
    const named = await lstat(target, { bigint: true });
    const currentParent = await resourceParent(root, target);
    if (!sameFileIdentity(parent, currentParent) || !sameFileIdentity(opened, named)) {
      throw new Error(`资源路径在打开期间发生变化：${target}`);
    }
    signal?.throwIfAborted();
    return file;
  } catch (error) {
    await file.close();
    signal?.throwIfAborted();
    if (missing(error)) throw new Error(`资源路径在打开期间发生变化：${target}`, { cause: error });
    throw error;
  }
}

export async function openResource(root: string, path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return await openScopedFile(root, await scopedTarget(root, path), constants.O_RDONLY, { signal });
}

export function decodeText(bytes: Buffer, path: string): string {
  if (bytes.includes(0)) throw new Error(`资源含 NUL：${path}`);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new Error(`资源必须是有效 UTF-8：${path}`, { cause });
  }
}

export async function readResource(root: string, path: string, signal: AbortSignal, maxBytes?: number) {
  const file = await openResource(root, path, signal).catch((error: unknown) => {
    if (!missing(error)) throw error;
  });
  if (!file) {
    signal.throwIfAborted();
    return;
  }
  try {
    let bytes: Buffer;
    if (maxBytes === undefined) {
      bytes = await file.readFile({ signal });
    } else {
      const size = (await file.stat()).size;
      const oversized = () => new Error(`资源超过 ${maxBytes} 字节：${path}`);
      if (size > maxBytes) throw oversized();
      const chunks: Buffer[] = [];
      let length = 0;
      while (length <= maxBytes) {
        signal.throwIfAborted();
        const buffer = Buffer.alloc(Math.min(maxBytes + 1 - length, 16 * 1024));
        const { bytesRead } = await file.read(buffer);
        if (!bytesRead) break;
        chunks.push(buffer.subarray(0, bytesRead));
        length += bytesRead;
      }
      if (length > maxBytes) throw oversized();
      bytes = Buffer.concat(chunks, length);
    }
    signal.throwIfAborted();
    return { path, text: decodeText(bytes, path), hash: sha256(bytes) };
  } finally {
    await file.close();
  }
}

export type TextResource = NonNullable<Awaited<ReturnType<typeof readResource>>>;
