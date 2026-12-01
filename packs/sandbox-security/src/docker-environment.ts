import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { ExecutionEnvironmentToken, type ExecutionEnvironment, type SpawnOutcome, type SpawnSpec } from "@smelter/core";
import type { Plugin } from "@smelter/kernel";
import { createHostEnvironment } from "@smelter/tools";

export interface DockerExecOptions {
  signal: AbortSignal;
  timeoutMs: number;
  captureLimitBytes?: number;
  artifactsDir?: string;
  input?: Buffer;
  readLimitBytes?: number;
}

/** 执行 Docker CLI，并在 signal 中止时结束本地调用。 */
export type DockerExec = (
  args: string[], options: DockerExecOptions,
) => Promise<SpawnOutcome & { bytes?: Buffer }>;

export interface DockerEnvironmentOptions {
  root: string;
  /** 已在本地准备的可信 Linux 镜像，需含 /bin/sleep、/bin/sh、cp、realpath、head 和 cat。 */
  image: string;
  network?: "none" | "bridge";
  user?: string;
  pidsLimit?: number;
  memoryBytes?: number;
  cpus?: number;
  defaultTimeoutMs?: number;
  captureLimitBytes?: number;
  /** 显式授权 Docker 命令将捕获的输出写到此宿主目录。 */
  artifactsDir?: string;
  dockerExec?: DockerExec;
}

export class DockerCleanupError extends AggregateError {
  constructor(
    errors: unknown[],
    message: string,
    /** Docker 未返回容器 ID 时，使用创建前登记的唯一容器名。 */
    readonly containerId: string,
    readonly retryCleanup: () => Promise<void>,
    options?: ErrorOptions,
  ) {
    super(errors, message, options);
    this.name = "DockerCleanupError";
  }
}

const controlTimeoutMs = 30_000;
const source = "/source";
const workspace = "/workspace";
const tmp = "/tmp";

function emptyOutcome(): SpawnOutcome {
  return {
    code: null, signal: null, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false,
    timedOut: false, cancelled: false, outputLimited: false,
  };
}

function binaryExec(root: string, args: string[], options: DockerExecOptions): ReturnType<DockerExec> {
  return new Promise((complete) => {
    let inputError: Error | undefined;
    const child = execFile("docker", args, {
      cwd: root, signal: options.signal, timeout: options.timeoutMs, killSignal: "SIGKILL",
      maxBuffer: Math.max(64 * 1024, options.readLimitBytes ?? 0), encoding: "buffer",
    }, (error, bytes, stderr) => {
      const outcome = emptyOutcome();
      outcome.code = error ? typeof error.code === "number" ? error.code : null : 0;
      outcome.signal = error?.signal as NodeJS.Signals ?? null;
      outcome.stderr = stderr.toString("utf8");
      if (error && outcome.code === null) outcome.error = error.message;
      else if (inputError && outcome.code === 0) outcome.error = inputError.message;
      complete({ ...outcome, bytes });
    });
    if (child.stdin) {
      child.stdin.on("error", (error) => { inputError = error; });
      child.stdin.end(options.input);
    }
  });
}

function completed(outcome: SpawnOutcome): boolean {
  return outcome.code === 0 && !outcome.error && !outcome.signal &&
    !outcome.cancelled && !outcome.timedOut && !outcome.outputLimited;
}

function dockerError(action: string, outcome: SpawnOutcome): Error {
  return new Error(`Docker ${action}失败：${outcome.error ?? (outcome.stderr.trim() || `退出码 ${outcome.code}`)}`);
}

function missingContainer(outcome: SpawnOutcome, containerId: string): boolean {
  return outcome.code === 1 && !outcome.error && !outcome.signal && !outcome.stderrTruncated &&
    !outcome.cancelled && !outcome.timedOut && !outcome.outputLimited &&
    new RegExp(`^(?:(?:error:|error response from daemon:)\\s*)?no such (?:container|object): ${containerId}$`, "i")
      .test(outcome.stderr.trim());
}

interface DockerInspect {
  Name?: string;
  State?: { Running?: boolean };
  Config?: { User?: string };
  HostConfig?: {
    NetworkMode?: string;
    ReadonlyRootfs?: boolean;
    CapDrop?: string[];
    CapAdd?: string[] | null;
    SecurityOpt?: string[];
    Privileged?: boolean;
    Init?: boolean;
    PidsLimit?: number;
    Memory?: number;
    MemorySwap?: number;
    NanoCpus?: number;
    Tmpfs?: Record<string, string>;
    Mounts?: { Type: string; Source: string; Target: string; ReadOnly: boolean; BindOptions?: { NonRecursive?: boolean } }[];
  };
  Mounts?: { Type: string; Source: string; Destination: string; RW: boolean }[];
}

function validateLimit(value: number, max: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new RangeError(`${label}须为 1 至 ${max} 的整数`);
}

function within(anchor: string, target: string): string | undefined {
  const rel = relative(anchor, target);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : undefined;
}

async function openDockerEnvironment(
  options: DockerEnvironmentOptions,
  signal?: AbortSignal,
  defer?: (cleanup: () => Promise<void>) => void,
): Promise<ExecutionEnvironment> {
  signal?.throwIfAborted();
  const requestedRoot = resolve(options.root);
  const image = options.image;
  const network = options.network ?? "none";
  const user = options.user ?? "1000:1000";
  const pidsLimit = options.pidsLimit ?? 64;
  const memory = options.memoryBytes ?? 1024 ** 3;
  const cpus = options.cpus ?? 1;
  const nanoCpus = cpus * 1e9;
  const timeoutMs = options.defaultTimeoutMs ?? 120_000;
  const captureLimitBytes = options.captureLimitBytes ?? 64 * 1024 * 1024;
  if (typeof image !== "string" || !image.trim()) throw new Error("Docker 执行环境需要已准备好的镜像");
  if (network !== "none" && network !== "bridge") throw new Error("Docker 网络仅支持 none 或显式配置 bridge");
  if (!/^[1-9]\d*:[1-9]\d*$/.test(user)) throw new Error("Docker 用户须为非零 UID:GID");
  validateLimit(pidsLimit, 2 ** 31 - 1, "Docker 进程数上限");
  validateLimit(memory, Number.MAX_SAFE_INTEGER, "Docker 内存上限（字节）");
  validateLimit(nanoCpus, Number.MAX_SAFE_INTEGER, "Docker CPU 上限（纳核）");
  validateLimit(timeoutMs, 2 ** 31 - 1, "Docker 命令超时（毫秒）");
  validateLimit(captureLimitBytes, 64 * 1024 * 1024, "Docker 输出上限（字节）");

  const root = await realpath(requestedRoot);
  const requestedArtifactsDir = options.artifactsDir === undefined ? undefined : resolve(requestedRoot, options.artifactsDir);
  const artifactsDir = requestedArtifactsDir === undefined ? undefined
    : await realpath(requestedArtifactsDir).catch(() => resolve(root, options.artifactsDir!));

  const host = createHostEnvironment({ root });
  const docker: DockerExec = options.dockerExec ?? ((args, call) =>
    call.input !== undefined || call.readLimitBytes !== undefined ? binaryExec(root, args, call)
      : host.spawn({
        command: "docker", args, timeoutMs: call.timeoutMs,
        captureLimitBytes: call.captureLimitBytes, artifactsDir: call.artifactsDir,
      }, call.signal));
  const name = `smelter-${randomUUID()}`;
  let containerId = name;
  const stopped = new AbortController();
  const active = new Set<Promise<unknown>>();
  const inspectArgs = ["inspect", "--type=container", name];
  const [uid, gid] = user.split(":");
  const workspaceMount = `rw,exec,nosuid,nodev,size=${Math.floor(memory / 2)},mode=0700,uid=${uid},gid=${gid}`;
  const tmpMount = `rw,exec,nosuid,nodev,size=${Math.min(256 * 1024 * 1024, Math.floor(memory / 4))},mode=1777`;
  // Docker Desktop 的 Linux VM 可以使用 /host_mnt 前缀报告同一个宿主目录。
  const sourcePaths = process.platform === "darwin" ? [root, `/host_mnt${root}`] : [root];
  let removal: Promise<void> | undefined;

  function control(args: string[]) {
    return docker(args, { signal: new AbortController().signal, timeoutMs: controlTimeoutMs });
  }

  function stop(): Promise<void> {
    const task = removal ??= Promise.resolve().then(async () => {
      const errors: unknown[] = [];
      try {
        const result = await control(["rm", "-f", "-v", containerId]);
        if (!completed(result) && !missingContainer(result, containerId)) errors.push(dockerError("强制移除", result));
      } catch (error) {
        errors.push(error);
      }
      try {
        const result = await control(["inspect", "--type=container", containerId]);
        if (missingContainer(result, containerId)) return;
        errors.push(completed(result) ? new Error("复核后容器仍存在") : dockerError("清理复核", result));
      } catch (error) {
        errors.push(error);
      }
      throw new DockerCleanupError(errors, `Docker 容器 ${name} 清理失败：${errors.map(String).join("；")}`, containerId, stop);
    }).catch((error) => {
      removal = undefined;
      throw error;
    });
    stopped.abort(new Error("Docker 执行环境已关闭"));
    return task;
  }

  async function terminateAll(): Promise<void> {
    try {
      await stop();
    } finally {
      await Promise.allSettled(active);
    }
  }

  async function verify(running: boolean): Promise<void> {
    const result = await control(inspectArgs);
    if (!completed(result)) throw dockerError("检查隔离配置", result);
    if (result.stdoutTruncated) throw new Error("Docker 隔离配置检查输出不完整");
    const [container] = JSON.parse(result.stdout) as DockerInspect[];
    const config = container?.HostConfig;
    const mounts = container?.Mounts;
    const bind = Array.isArray(config?.Mounts) && config.Mounts.find((mount) => mount.Type === "bind" && mount.Target === source);
    if (container?.Name !== `/${name}` || container.State?.Running !== running || container.Config?.User !== user ||
        config?.NetworkMode !== network || config.ReadonlyRootfs !== true || config.Privileged !== false ||
        !Array.isArray(config.CapDrop) || !config.CapDrop.includes("ALL") || config.CapAdd?.length ||
        !Array.isArray(config.SecurityOpt) || !config.SecurityOpt.some((value) =>
          value === "no-new-privileges" || value === "no-new-privileges=true" || value === "no-new-privileges:true") ||
        config.Init !== true || config.PidsLimit !== pidsLimit || config.Memory !== memory ||
        config.MemorySwap !== memory || config.NanoCpus !== nanoCpus ||
        config.Tmpfs?.[workspace] !== workspaceMount || config.Tmpfs?.[tmp] !== tmpMount ||
        !bind || !sourcePaths.includes(bind.Source) || bind.ReadOnly !== true || bind.BindOptions?.NonRecursive !== true ||
        !Array.isArray(mounts) || mounts.filter((mount) => mount.Type === "bind").length !== 1 ||
        mounts.some((mount) => mount.Type === "bind" ? mount.Destination !== source || !sourcePaths.includes(mount.Source) || mount.RW !== false
          : mount.Type !== "tmpfs" || (mount.Destination !== workspace && mount.Destination !== tmp))) {
      throw new Error(`Docker 容器 ${name} 的隔离配置与预期不一致`);
    }
  }

  const bindMount = `type=bind,"source=${root.replaceAll("\"", "\"\"")}",target=${source},readonly,bind-recursive=disabled`;
  signal?.throwIfAborted();
  defer?.(terminateAll);
  try {
    const creation = await control([
      "create", `--name=${name}`, "--pull=never", `--network=${network}`, "--read-only", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--init", `--pids-limit=${pidsLimit}`, `--memory=${memory}`,
      `--memory-swap=${memory}`, `--cpus=${cpus}`, `--user=${user}`, "--no-healthcheck",
      "--mount", bindMount, "--tmpfs", `${workspace}:${workspaceMount}`, "--tmpfs", `${tmp}:${tmpMount}`,
      `--workdir=${workspace}`, `--env=HOME=${tmp}`, `--env=TMPDIR=${tmp}`,
      "--entrypoint=/bin/sleep", "--", image, "2147483647",
    ]);
    const id = creation.stdout.trim();
    if (!creation.stdoutTruncated && /^[a-f0-9]{64}$/.test(id)) containerId = id;
    if (!completed(creation)) throw dockerError("创建", creation);
    signal?.throwIfAborted();
    await verify(false);
    signal?.throwIfAborted();
    const started = await control(["start", name]);
    if (!completed(started)) throw dockerError("启动", started);
    await verify(true);
    signal?.throwIfAborted();
    const copied = await control(["exec", name, "cp", "-R", "-P", "--", `${source}/.`, workspace]);
    if (!completed(copied)) throw dockerError("初始化工作区", copied);
    signal?.throwIfAborted();
  } catch (cause) {
    try {
      await stop();
    } catch (error) {
      throw new DockerCleanupError([cause, error], `Docker 执行环境启动失败且清理未通过：${String(cause)}；${String(error)}`,
        containerId, stop, { cause });
    }
    throw cause;
  }

  function localPath(path: string, base = root): string {
    if (path.includes("\0") || base.includes("\0")) {
      throw new Error("路径超出 Docker 工作区");
    }
    const absolute = resolve(root, base, path);
    if (within(root, absolute) !== undefined) return absolute;
    const rel = within(requestedRoot, absolute);
    if (rel !== undefined) return resolve(root, rel);
    throw new Error("路径超出 Docker 工作区");
  }

  function containerPath(path: string): string {
    const rel = relative(root, localPath(path));
    return rel ? `${workspace}/${rel.split(sep).join("/")}` : workspace;
  }

  function run(args: string[], originalSignal: AbortSignal, call: Omit<DockerExecOptions, "signal">): ReturnType<DockerExec> {
    originalSignal.throwIfAborted();
    stopped.signal.throwIfAborted();
    const task = (async () => {
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), call.timeoutMs);
      const signal = AbortSignal.any([originalSignal, stopped.signal, timeout.signal]);
      let outcome: Awaited<ReturnType<DockerExec>> = emptyOutcome();
      try {
        outcome = await docker(args, { ...call, signal });
      } catch (cause) {
        if (!signal.aborted) outcome.error = String(cause);
      } finally {
        clearTimeout(timer);
      }
      outcome.cancelled = originalSignal.aborted || stopped.signal.aborted || (outcome.cancelled && !timeout.signal.aborted);
      outcome.timedOut ||= timeout.signal.aborted;
      if (outcome.cancelled || outcome.timedOut || outcome.outputLimited || outcome.signal || outcome.error) {
        // 终止 Docker 客户端后，容器进程仍可能运行，必须清除整个容器。
        await stop();
      }
      if (outcome.artifacts && outcome.timedOut && outcome.artifacts.status === "cancelled") {
        outcome.artifacts.status = "timed_out";
      }
      return outcome;
    })();
    active.add(task);
    return task.finally(() => active.delete(task));
  }

  return {
    kind: "docker",
    root,
    artifactsDir,
    async resolvePath(path, base) {
      return localPath(path, base);
    },
    async readBytes(path, maxBytes, signal) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("读取上限须为非负整数字节数");
      const result = await run([
        "exec", name, "/bin/sh", "-c",
        'file=$(realpath -- "$1") && case "$file" in /workspace/*) [ -f "$file" ] && exec head -c "$2" -- "$file";; *) exit 1;; esac',
        "read", containerPath(path), String(maxBytes),
      ], signal, { timeoutMs, readLimitBytes: maxBytes });
      if (!completed(result) || result.bytes === undefined) throw dockerError("读取工作区文件", result);
      return result.bytes.subarray(0, maxBytes);
    },
    async writeBytes(path, content, signal) {
      const result = await run([
        "exec", "-i", name, "/bin/sh", "-c",
        'parent=$(realpath -- "${1%/*}") && case "$parent/" in /workspace/*) file="$parent/${1##*/}";; *) exit 1;; esac; ' +
          '[ -n "$file" ] && [ ! -L "$file" ] && { [ ! -e "$file" ] || [ -f "$file" ]; } && exec cat > "$file"',
        "write", containerPath(path),
      ], signal, { timeoutMs, input: content });
      if (!completed(result)) throw dockerError("写入工作区文件", result);
    },
    async spawn(spec: SpawnSpec, signal) {
      const cwd = localPath(spec.cwd ?? ".");
      const command = spec.shell ? ["/bin/sh", "-c", [spec.command, ...(spec.args ?? [])].join(" ")]
        : [spec.command, ...(spec.args ?? [])];
      const env = Object.entries(spec.env ?? {}).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
      const limit = spec.captureLimitBytes ?? captureLimitBytes;
      const timeout = spec.timeoutMs ?? timeoutMs;
      validateLimit(limit, 64 * 1024 * 1024, "Docker 输出上限（字节）");
      validateLimit(timeout, 2 ** 31 - 1, "Docker 命令超时（毫秒）");
      if (spec.artifactsDir !== undefined) {
        const target = resolve(cwd, spec.artifactsDir);
        if (artifactsDir === undefined || (target !== artifactsDir && target !== requestedArtifactsDir)) {
          throw new Error("命令工件目录须与执行环境配置的宿主目录一致");
        }
      }
      return run(["exec", "--workdir", containerPath(cwd), ...env, name, ...command], signal, {
        timeoutMs: timeout, captureLimitBytes: limit, artifactsDir,
      });
    },
    terminateAll,
  };
}

export function createDockerEnvironment(options: DockerEnvironmentOptions, signal?: AbortSignal): Promise<ExecutionEnvironment> {
  return openDockerEnvironment(options, signal);
}

export function dockerEnvironmentPlugin(options: DockerEnvironmentOptions): Plugin {
  return {
    name: "docker-environment",
    requires: [],
    async setup(ctx) {
      const environment = await openDockerEnvironment(options, ctx.signal, (cleanup) => ctx.defer(cleanup));
      ctx.provide(ExecutionEnvironmentToken, environment);
    },
  };
}
