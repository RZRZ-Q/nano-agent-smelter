import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { HooksToken, type ToolDecision } from "@smelter/core";
import type { Plugin } from "@smelter/kernel";

export interface PolicyGuardConfig {
  allowTools?: readonly string[];
  denyTools?: readonly string[];
  /** 宿主路径授权须搭配受限执行环境。Worktree 约束文件接口，非可信命令需要 Docker 等进程隔离。 */
  allowWriteRoots?: readonly string[];
  denyCommandPatterns?: readonly (string | RegExp)[];
  requireApprovalTools?: readonly string[];
}

function sorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function within(root: string, target: string): boolean {
  const suffix = relative(root, target);
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

export function policyGuardPlugin(policy: PolicyGuardConfig): Plugin {
  const patterns = new Map<string, RegExp>();
  for (const pattern of policy.denyCommandPatterns ?? []) {
    try {
      const regex = new RegExp(pattern);
      patterns.set(regex.toString(), regex);
    } catch (error) {
      throw new TypeError("denyCommandPatterns 包含无效正则", { cause: error });
    }
  }
  const normalized = {
    allowTools: policy.allowTools === undefined ? null : sorted(policy.allowTools),
    denyTools: sorted(policy.denyTools ?? []),
    allowWriteRoots: policy.allowWriteRoots === undefined ? null : sorted(policy.allowWriteRoots),
    denyCommandPatterns: sorted([...patterns.keys()]),
    requireApprovalTools: sorted(policy.requireApprovalTools ?? []),
  };
  const policyHash = createHash("sha256").update(JSON.stringify(normalized)).digest("hex");

  return {
    name: "policy-guard",
    requires: [HooksToken],
    setup(ctx) {
      ctx.defer(ctx.get(HooksToken).beforeTool(ctx.name, async ({ name, args, cwd, scope }): Promise<ToolDecision> => {
        if (normalized.denyTools.includes(name)) {
          return { allow: false, reason: `工具 ${name} 在策略禁止列表中` };
        }
        if (normalized.allowTools && !normalized.allowTools.includes(name)) {
          return { allow: false, reason: `工具 ${name} 未列入策略允许列表` };
        }

        const { path, command } = (args ?? {}) as { path?: unknown; command?: unknown };
        if (normalized.allowWriteRoots && (name === "write" || name === "edit")) {
          const { environment } = scope;
          if (environment.kind !== "host" && environment.kind !== "git-worktree") {
            return { allow: false, reason: `无法核验执行环境 ${environment.kind} 的实际写入路径` };
          }
          if (typeof path !== "string" || !path || path.includes("\0")) {
            return { allow: false, reason: "写入工具需要有效的 path" };
          }
          try {
            const base = await realpath(cwd);
            const fromCwd = (input: string) => !isAbsolute(input) ? resolve(base, input)
              : within(cwd, input) ? resolve(base, relative(cwd, input)) : resolve(input);
            async function checkedPath(input: string, allowMissing = false): Promise<string> {
              const lexical = fromCwd(input);
              const parent = dirname(lexical);
              if (fromCwd(await environment.resolvePath(input, cwd)) !== lexical) {
                throw new Error(`写入路径含符号链接或已变化：${input}`);
              }
              const entry = await lstat(lexical).catch((error: unknown) => {
                if (!allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              });
              if (entry?.isSymbolicLink() || await realpath(parent) !== parent) {
                throw new Error(`写入路径含符号链接：${input}`);
              }
              return lexical;
            }
            const target = await checkedPath(path, true);
            const roots = await Promise.all(normalized.allowWriteRoots.map(root => checkedPath(root)));
            const allowed = roots.some(root => within(root, target));
            if (!allowed) return { allow: false, reason: "写入路径超出策略允许的目录" };
          } catch (error) {
            return { allow: false, reason: `无法核验写入路径：${error instanceof Error ? error.message : String(error)}` };
          }
        }

        if (name === "bash" && patterns.size > 0) {
          if (typeof command !== "string") return { allow: false, reason: "bash 需要字符串 command" };
          for (const pattern of patterns.values()) {
            pattern.lastIndex = 0;
            if (pattern.test(command)) return { allow: false, reason: "bash 命令匹配策略禁止的正则" };
          }
        }
        if (normalized.requireApprovalTools.includes(name)) {
          return { allow: "suspend", reason: `工具 ${name} 需要审批`, policyHash };
        }
        return { allow: true };
      }));
    },
  };
}
