import { homedir } from "node:os";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, relative, resolve } from "node:path";
import type { Plugin } from "@smelter/kernel";
import {
  HooksToken, ResourcesToken, SessionToken,
  type FixedResourceProvider, type ResourceService, type ResourceSnapshot,
  type ResourceSource, type ResourceStatus, type SkillIndexEntry, type TailObservation,
} from "@smelter/core";
import { canonicalTarget, inside, missing, readResource, sameFileIdentity, scopedTarget, sha256, type TextResource } from "./files.js";
import { ADMISSIONS, EPISODES, findProjectRoot, IDENTITY_LIMIT, LEGACY_MEMORY_DIR, MEMORY_DIR, readProjectMemory, type MemoryMode } from "./memory.js";
import { loadSkills, readIndexedSkill } from "./skills.js";

export { appendEpisode, findProjectRoot, readAdmissions, recordAdmission, type AdmissionEntry, type EpisodeEntry, type MemoryMode } from "./memory.js";
export { ResourcesToken, type FixedResourceProvider } from "@smelter/core";

export interface ResourcesOptions {
  memory?: MemoryMode;
  skills?: string[];
  userDir?: string;
  loadIdentity?: boolean;
  maxResourceBytes?: number;
}

type Diagnostic = ResourceStatus["diagnostics"][number];
type FixedSnapshot = Awaited<ReturnType<FixedResourceProvider["provide"]>>;
const MARKDOWN_LIMIT = 1024 * 1024;

function budget(maxBytes: number, diagnostics: Diagnostic[]) {
  let used = 0;
  return {
    get used() { return used; },
    take(path: string, value: string, separator = "", whole = false) {
      const bytes = Buffer.from(value);
      const remaining = maxBytes - used - Buffer.byteLength(separator);
      if (remaining < bytes.length) {
        diagnostics.push({ path, message: "已达到资源上下文预算，内容被截断" });
        if (whole || remaining <= 0) return { text: "", complete: false };
        const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, remaining), { stream: true });
        if (!text) return { text, complete: false };
        used += Buffer.byteLength(separator + text);
        return { text: separator + text, complete: false };
      }
      used += Buffer.byteLength(separator) + bytes.length;
      return { text: separator + value, complete: true };
    },
  };
}

const source = (kind: ResourceSource["kind"], item: TextResource): ResourceSource =>
  ({ kind, path: item.path, hash: item.hash });

export function resourcesPlugin(options: ResourcesOptions = {}): Plugin {
  return {
    name: "resources",
    requires: [SessionToken, HooksToken],
    async setup(ctx) {
      const { signal } = ctx;
      const session = ctx.get(SessionToken);
      const sessionCwd = resolve(session.header.cwd);
      const cwd = await canonicalTarget(sessionCwd);
      const root = await findProjectRoot(cwd);
      const userDir = await canonicalTarget(resolve(options.userDir ?? process.env.SMELTER_HOME ?? resolve(homedir(), ".smelter")));
      const identityDir = options.loadIdentity ? await canonicalTarget(options.userDir === undefined ? homedir() : userDir) : userDir;
      const memory = options.memory ?? "project";
      const maxBytes = options.maxResourceBytes ?? 128 * 1024;
      if (!["off", "read", "project"].includes(memory)) throw new Error(`未知记忆模式：${memory}`);
      if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error("maxResourceBytes 必须是正整数");

      const projectRule = resolve(root, "AGENTS.md");
      const userRule = resolve(userDir, "AGENTS.md");
      const memoryDirs = [resolve(root, MEMORY_DIR), resolve(root, LEGACY_MEMORY_DIR)];
      const appendOnlyLogs = [ADMISSIONS, EPISODES].map((path) => resolve(root, path));
      const reserveLogCase = process.platform === "darwin" || process.platform === "win32";
      const logAt = (path: string) => appendOnlyLogs.find((log) =>
        log === path || (reserveLogCase && log.toLowerCase() === path.toLowerCase()));
      const denyLog = (path: string) => ({ allow: false, reason: `项目日志仅允许通过专用接口追加：${path}` });
      const visited = new Set([cwd]);
      const delivered = new Map<string, string>();
      const bodyHashes = new Map<string, string>();
      const providers = new Map<FixedResourceProvider, { snapshot?: Promise<FixedSnapshot> }>();
      const startupDiagnostics: Diagnostic[] = [];
      let current: ResourceSnapshot;

      async function optional<T>(
        path: string, diagnostics: Diagnostic[], requestSignal: AbortSignal, load: () => Promise<T>,
      ): Promise<T | undefined> {
        try {
          return await load();
        } catch (error) {
          requestSignal.throwIfAborted();
          diagnostics.push({ path, message: (error as Error).message });
        }
      }

      const staticRules = (await Promise.all([[userDir, userRule], [root, projectRule]].map(([scope, path]) =>
        optional(path, startupDiagnostics, signal, () => readResource(scope, path, signal, MARKDOWN_LIMIT)),
      ))).filter((rule): rule is TextResource => rule !== undefined);
      const index = await loadSkills({ projectRoot: root, userDir, paths: options.skills }, signal);
      startupDiagnostics.push(...index.diagnostics);

      for (const note of session.lastRequest()?.contextNotes ?? []) {
        if (note.owner !== ctx.name || note.data.projectRoot !== root || !Array.isArray(note.data.sources)) continue;
        for (const item of note.data.sources) {
          if (item?.kind === "instructions" && typeof item.path === "string" && inside(root, item.path)) {
            visited.add(dirname(item.path));
          }
        }
      }
      function rulePaths(directory: string) {
        const paths: string[] = [];
        if (!inside(root, directory)) return paths;
        for (let dir = directory;; dir = dirname(dir)) {
          paths.unshift(resolve(dir, "AGENTS.md"));
          if (dir === root) return paths;
        }
      }
      const formatRule = (rule: TextResource) =>
        `目录指令（${rule.path}，适用于所在目录及子目录，更具体目录优先）\n${rule.text}`;

      function inSessionPath(path: string) {
        return inside(sessionCwd, path) ? resolve(cwd, relative(sessionCwd, path)) : path;
      }

      async function checkMemoryPath(path: string) {
        const directory = memoryDirs.find((dir) => inside(dir, path));
        if (directory) await scopedTarget(await scopedTarget(root, directory), path);
      }

      async function fixed(requestSignal: AbortSignal) {
        requestSignal.throwIfAborted();
        return await Promise.all([...providers].map(async ([provider, entry]) => {
          entry.snapshot ??= provider.provide(requestSignal).catch((error: unknown) => {
            entry.snapshot = undefined;
            throw error;
          });
          return { provider, snapshot: await entry.snapshot };
        }));
      }

      function assembleStatic(fixedResources: Awaited<ReturnType<typeof fixed>>, diagnostics: Diagnostic[]) {
        const bytes = budget(maxBytes, diagnostics);
        const sources: ResourceSource[] = [];
        const rules: TextResource[] = [];
        const skills = new Map(index.skills.map((item) => [item.name, item]));
        let instructions = "";

        function add(path: string, text: string, whole = false) {
          const item = bytes.take(path, text, instructions ? "\n\n" : "", whole);
          instructions += item.text;
          return item;
        }

        for (const rule of staticRules) {
          const result = add(rule.path, rule.path === userRule ? `用户指令（${userRule}）\n${rule.text}` : formatRule(rule));
          if (result.text) sources.push(source("instructions", rule));
          if (result.complete) rules.push(rule);
        }
        if (memory !== "off") {
          add(resolve(root, MEMORY_DIR), `项目记忆模式为 ${memory}。MEMORY.md 是项目知识索引，同目录主题文件可按需读取。`, true);
        }
        for (const { provider, snapshot } of fixedResources) {
          if (snapshot.staticInstructions) add(provider.owner, snapshot.staticInstructions);
          sources.push(...(snapshot.sources ?? []));
          for (const item of snapshot.skills ?? []) {
            const previous = skills.get(item.name);
            const shadowed = [...new Set([
              ...(previous?.shadowed ?? []), ...(previous ? [previous.path] : []), ...(item.shadowed ?? []),
            ])].filter((path) => path !== item.path);
            skills.set(item.name, { ...item, source: "fixed", ...(shadowed.length ? { shadowed } : {}) });
          }
        }
        for (const item of skills.values()) {
          const { bodyHash: _bodyHash, ...metadata } = item;
          const json = JSON.stringify(metadata);
          if (add(item.path, `可用 Skill（匹配任务时先读取 SKILL.md）\n${json}`, true).complete) {
            sources.push({ kind: "skill", path: item.path, hash: sha256(json) });
          }
        }
        return { instructions, sources, skills: [...skills.values()], used: bytes.used, rules };
      }

      let frozenStatic: ReturnType<typeof assembleStatic> | undefined;
      const staticDiagnostics: Diagnostic[] = [];

      async function collect(requestSignal: AbortSignal, inTail: boolean): Promise<ResourceSnapshot> {
        const fixedResources = await fixed(requestSignal);
        const diagnostics = [...startupDiagnostics, ...staticDiagnostics];
        const stable = frozenStatic ?? assembleStatic(fixedResources, diagnostics);
        const sources = [...stable.sources];
        const pendingRules: TextResource[] = [];
        const observations: TailObservation[] = [];
        const bytes = budget(maxBytes - stable.used, diagnostics);
        function add(kind: ResourceSource["kind"], file: TextResource, text: string) {
          if (!text) return false;
          const item = bytes.take(file.path, text, "", kind === "instructions");
          if (item.text) {
            sources.push(source(kind, file));
            observations.push({
              id: `${kind}:${file.path}:${file.hash}`,
              owner: ctx.name, source: file.path, text: item.text, createdAt: Date.now(),
            });
          }
          return item.complete;
        }

        const paths = new Set([...visited].flatMap(rulePaths));
        for (const path of paths) {
          const rule = await optional(path, diagnostics, requestSignal, () => readResource(root, path, requestSignal, MARKDOWN_LIMIT));
          if (!rule) continue;
          const stableHash = (inTail ? delivered.get(path) : stable.rules.find((item) => item.path === path)?.hash);
          if (path === projectRule && rule.hash === stableHash &&
            stable.rules.some((item) => item.path === path && item.hash === rule.hash)) continue;
          if (add("instructions", rule, formatRule(rule))) pendingRules.push(rule);
        }

        if (options.loadIdentity) {
          for (const name of ["SOUL.md", "USER.md"]) {
            const path = resolve(identityDir, name);
            const file = await optional(path, diagnostics, requestSignal, () => readResource(identityDir, path, requestSignal, IDENTITY_LIMIT));
            if (file) add("identity", file, `用户身份资料（${path}）\n${file.text}`);
          }
        }
        if (memory !== "off") {
          const memoryPath = resolve(root, MEMORY_DIR, "MEMORY.md");
          const knowledge = await optional(memoryPath, diagnostics, requestSignal, () => readProjectMemory(root, requestSignal));
          if (knowledge) add("memory", knowledge, `项目记忆资料（${knowledge.path}）\n${knowledge.text}`);
          const path = resolve(root, MEMORY_DIR, "episodes/index.md");
          const episode = await optional(path, diagnostics, requestSignal, async () => {
            const scope = await scopedTarget(root, resolve(root, MEMORY_DIR));
            return await readResource(scope, path, requestSignal, MARKDOWN_LIMIT);
          });
          if (episode) add("episode", episode, `历次工作摘要（${path}）\n${episode.text}`);
        }
        for (const { snapshot } of fixedResources) {
          for (const observation of snapshot.tailObservations ?? []) {
            const { text } = bytes.take(observation.source, observation.text);
            if (text) observations.push({ ...observation, text });
          }
        }

        requestSignal.throwIfAborted();
        if (inTail) {
          for (const rule of pendingRules) delivered.set(rule.path, rule.hash);
        }
        current = {
          projectRoot: root, memory, sources, skills: stable.skills, diagnostics,
          staticInstructions: stable.instructions, tailObservations: observations,
        };
        return inspect();
      }

      function inspect(): ResourceSnapshot {
        const snapshot = structuredClone(current);
        for (const item of snapshot.skills) {
          const bodyHash = item.source === "fixed" ? undefined : bodyHashes.get(item.path);
          if (bodyHash) item.bodyHash = bodyHash;
        }
        return snapshot;
      }

      const resources: ResourceService = {
        inspect,
        snapshot: (requestSignal) => collect(requestSignal, false),
        registerProvider(provider) {
          if (providers.has(provider)) throw new Error(`固定资源提供者已注册：${provider.owner}`);
          const entry = {};
          providers.set(provider, entry);
          return () => {
            if (providers.get(provider) === entry) providers.delete(provider);
          };
        },
        async readInstructions(path, requestSignal) {
          requestSignal.throwIfAborted();
          const directory = dirname(await canonicalTarget(resolve(cwd, path)));
          const sources: ResourceSource[] = [];
          for (const path of rulePaths(directory)) {
            const rule = await optional(path, current.diagnostics, requestSignal, () => readResource(root, path, requestSignal, MARKDOWN_LIMIT));
            if (rule && delivered.get(path) !== rule.hash) sources.push(source("instructions", rule));
          }
          requestSignal.throwIfAborted();
          if (inside(root, directory)) visited.add(directory);
          return { sources };
        },
        async readOverride(path, requestSignal) {
          const requested = resolve(cwd, path);
          requestSignal.throwIfAborted();
          await checkMemoryPath(inSessionPath(requested));
          for (const { snapshot } of (await fixed(requestSignal)).reverse()) {
            const result = await snapshot.readOverride?.(requested, requestSignal);
            requestSignal.throwIfAborted();
            if (result) return result;
          }

          let file = index.files.get(requested);
          if (!file && index.files.size && basename(requested) === "SKILL.md") {
            const target = await canonicalTarget(requested);
            file = [...index.files.values()].find((item) => item.target === target);
          }
          if (!file) return;
          const body = await readIndexedSkill(file, requestSignal);
          bodyHashes.set(file.path, body.hash);
          if (body.text !== undefined) return { text: body.text, hash: body.hash };
        },
      };
      await resources.snapshot(signal);
      ctx.provide(ResourcesToken, resources);
      const hooks = ctx.get(HooksToken);
      ctx.defer(hooks.staticPrefix(ctx.name, async () => {
        const stable = frozenStatic ??= assembleStatic(await fixed(signal), staticDiagnostics);
        for (const rule of stable.rules) delivered.set(rule.path, rule.hash);
        return stable.instructions || undefined;
      }));
      ctx.defer(hooks.tailContext(ctx.name, async ({ signal, note }) => {
        const snapshot = await collect(signal, true);
        const { staticInstructions: _static, tailObservations, ...status } = snapshot;
        note(status);
        return tailObservations;
      }));
      ctx.defer(hooks.beforeTool(ctx.name, async ({ name, args, cwd, signal }) => {
        if ((name !== "write" && name !== "edit") || !args || typeof args !== "object" ||
          !("path" in args) || typeof args.path !== "string") return { allow: true };
        signal.throwIfAborted();
        const lexical = inSessionPath(resolve(cwd, args.path));
        const lexicalLog = logAt(lexical);
        if (lexicalLog) return denyLog(lexicalLog);
        const protectedPaths = memory === "project" ? memoryDirs.slice(1) : memoryDirs;
        for (const path of protectedPaths) {
          if (inside(path, lexical)) {
            return { allow: false, reason: `项目记忆目录只读：${path}（memory=${memory}）` };
          }
        }
        let target: string;
        try {
          await checkMemoryPath(lexical);
          target = await canonicalTarget(lexical);
          const canonicalLog = logAt(target);
          if (canonicalLog) return denyLog(canonicalLog);
          const targetInfo = await lstat(target, { bigint: true }).catch((error: unknown) => {
            if (!missing(error)) throw error;
          });
          for (const path of appendOnlyLogs) {
            const actual = await realpath(path).catch((error: unknown) => {
              if (!["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
            });
            if (actual && (actual === target || (targetInfo?.isFile() && targetInfo.nlink > 1n &&
              sameFileIdentity(targetInfo, await lstat(actual, { bigint: true }))))) return denyLog(path);
          }
          for (const path of protectedPaths) {
            const actual = await realpath(path).catch((error: unknown) => {
              if (!missing(error)) throw error;
            });
            if (actual && inside(actual, target)) {
              return { allow: false, reason: `项目记忆目录只读：${path}（memory=${memory}）` };
            }
          }
        } catch (error) {
          signal.throwIfAborted();
          return { allow: false, reason: (error as Error).message };
        }
        for (const path of rulePaths(dirname(target))) {
          try {
            const rule = await readResource(root, path, signal, MARKDOWN_LIMIT);
            if (rule && delivered.get(path) !== rule.hash) {
              return { allow: false, reason: `修改前请用 read 读取目录指令，待下一请求加载后再修改：${path}` };
            }
          } catch (error) {
            signal.throwIfAborted();
            return { allow: false, reason: `目录指令不可读，禁止修改：${path}（${(error as Error).message}）` };
          }
        }
        signal.throwIfAborted();
        return { allow: true };
      }));
    },
  };
}
