import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { parse } from "yaml";
import type { ResourceStatus, SkillIndexEntry } from "@smelter/core";
import { decodeText, inside, missing, openResource, scopedTarget } from "./files.js";

const FRONTMATTER_LIMIT = 64 * 1024;
const INLINE_BODY_LIMIT = 1024 * 1024;

interface SkillFile {
  path: string;
  scope: string;
  target: string;
}

async function readMetadata(file: SkillFile, source: SkillIndexEntry["source"], signal: AbortSignal): Promise<SkillIndexEntry> {
  const handle = await openResource(file.scope, file.path, signal);
  const buffer = Buffer.alloc(FRONTMATTER_LIMIT + 1);
  let length = 0;
  try {
    // latin1 保持字节偏移；只解析分隔符之间的 UTF-8 YAML。
    while (length < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, length, Math.min(4096, buffer.length - length), null);
      length += bytesRead;
      const prefix = buffer.subarray(0, length).toString("latin1");
      const opening = /^(?:\xEF\xBB\xBF)?---[ \t]*(\r\n|\r|\n)/.exec(prefix);
      const offset = opening ? opening[0].length - opening[1].length : 0;
      const afterOpening = prefix.slice(offset);
      const closing = opening && (/(?:\r\n|\r|\n)---[ \t]*(?:\r\n|\r|\n)/.exec(afterOpening)
        ?? (!bytesRead ? /(?:\r\n|\r|\n)---[ \t]*$/.exec(afterOpening) : null));
      if (opening && closing) {
        const end = offset + closing.index + closing[0].length;
        if (end > FRONTMATTER_LIMIT) break;
        if (end === length && bytesRead && closing[0].endsWith("\r")) continue;
        const yaml = decodeText(buffer.subarray(opening[0].length, offset + closing.index), file.path).replace(/\r\n?/g, "\n");
        const metadata: unknown = parse(yaml);
        if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
          throw new Error("YAML frontmatter 必须是对象");
        }
        const { name, description } = metadata as Record<string, unknown>;
        if (typeof name !== "string" || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
          throw new Error("Skill name 必须为 1–64 个小写字母、数字或中间的单连字符");
        }
        if (typeof description !== "string" || !description.trim() || description.length > 1024 || description.includes("\0")) {
          throw new Error("Skill description 必须为非空字符串，且不超过 1024 个字符");
        }
        return { name, description, path: file.path, source };
      }
      if (!bytesRead) break;
    }
    throw new Error("SKILL.md 必须包含 64 KiB 以内、以 --- 分隔的 YAML frontmatter");
  } finally {
    await handle.close();
  }
}

export async function loadSkills(options: {
  projectRoot: string;
  userDir: string;
  home?: string;
  paths?: readonly string[];
}, signal: AbortSignal) {
  signal.throwIfAborted();
  const skills = new Map<string, SkillIndexEntry>();
  const files = new Map<string, SkillFile>();
  const diagnostics: ResourceStatus["diagnostics"] = [];

  async function add(scope: string, path: string, source: SkillIndexEntry["source"]) {
    const file = { scope, path, target: await scopedTarget(scope, path) };
    const metadata = await readMetadata(file, source, signal);
    const previous = skills.get(metadata.name);
    const shadowed = previous ? [...new Set([...(previous.shadowed ?? []), previous.path])].filter((p) => p !== path) : [];
    if (shadowed.length) metadata.shadowed = shadowed;
    skills.set(metadata.name, metadata);
    files.set(path, file);
  }

  const locations = [
    ...(options.home ? [[options.home, ".agents/skills", "user"], [options.home, ".pi/agent/skills", "user"]] as const : []),
    [options.userDir, "skills", "user"],
    [options.projectRoot, ".claude/skills", "project"],
    [options.projectRoot, ".pi/skills", "project"],
    [options.projectRoot, ".agents/skills", "project"],
    [options.projectRoot, ".nano/skills", "project"],
    [options.projectRoot, ".smelter/skills", "project"],
  ] as const;
  for (const [scope, suffix, source] of locations) {
    const directory = resolve(scope, suffix);
    try {
      const entries = await readdir(await scopedTarget(scope, directory), { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        signal.throwIfAborted();
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const path = resolve(directory, entry.name, "SKILL.md");
        try {
          await add(scope, path, source);
        } catch (error) {
          signal.throwIfAborted();
          diagnostics.push({ path, message: (error as Error).message });
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!missing(error)) diagnostics.push({ path: directory, message: (error as Error).message });
    }
  }
  for (const input of options.paths ?? []) {
    signal.throwIfAborted();
    const requested = resolve(options.projectRoot, input);
    try {
      const isDirectory = (await stat(requested)).isDirectory();
      const path = isDirectory ? resolve(requested, "SKILL.md") : requested;
      if (basename(path) !== "SKILL.md") throw new Error("显式路径必须是 SKILL.md 或其目录");
      const scope = inside(options.projectRoot, path) ? options.projectRoot
        : inside(options.userDir, path) ? options.userDir : await realpath(dirname(path));
      await add(scope, path, "explicit");
    } catch (cause) {
      signal.throwIfAborted();
      throw new Error(`B18 显式 Skill 加载失败：${requested}。原因：${(cause as Error).message}`, { cause });
    }
  }
  signal.throwIfAborted();
  return { skills: [...skills.values()], diagnostics, files };
}

export async function readIndexedSkill(file: SkillFile, signal: AbortSignal) {
  const handle = await openResource(file.scope, file.path, signal);
  const digest = createHash("sha256");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const buffer = Buffer.alloc(32 * 1024);
  let text: string | undefined = "";
  let length = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer);
      if (!bytesRead) break;
      const bytes = buffer.subarray(0, bytesRead);
      if (bytes.includes(0)) throw new Error(`Skill 正文含 NUL：${file.path}`);
      digest.update(bytes);
      const chunk = decoder.decode(bytes, { stream: true });
      length += bytesRead;
      text = length <= INLINE_BODY_LIMIT ? text + chunk : undefined;
    }
    const tail = decoder.decode();
    signal.throwIfAborted();
    return { text: text === undefined ? undefined : text + tail, hash: digest.digest("hex") };
  } finally {
    await handle.close();
  }
}
