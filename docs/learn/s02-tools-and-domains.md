# s02 · 标准工具与执行域

[s01](s01-kernel-and-loop.md) › **[ s02 ]** › [s03](s03-hooks-and-checkpoints.md) › [s04](s04-kv-cache-and-compaction.md) | [s05](s05-skills-and-memory.md) › [s06](s06-models-and-budget.md) › [s07](s07-concurrency-and-subagents.md) › [s08](s08-narrow-judge-and-router.md) | [s09](s09-mcp-and-camel.md) › [s10](s10-personal-gateway-and-cron.md) › [s11](s11-bounded-evolution-and-rsi.md) › [s12](s12-microscope-and-verl.md)

[课程总纲](README.md)

> *工具决定做什么，执行域决定在哪做。*
>
> **Harness 层** · L2 标准运行时与 L3 能力包，工具注册与执行域。

## 问题

两个任务同时修改 `config.ts`。第一个任务还在校验自己的编辑，第二个任务已在同一个文件上写入新版本。此时再跑测试，结果可能来自两份未提交改动的混合。

给两个任务指定不同的工作目录可以解决文件冲突。可是一条 Shell 命令仍能打开当前工作目录之外的文件。只看 `cwd` 很难判断文件接口、进程权限和清理是否由同一个边界负责。

## 解决方案

`read`、`edit`、`write` 和 `bash` 提供模型可调用的窄接口。插件注册工具名、参数 schema、效果元数据和实现。执行器校验参数后，把当前任务的 `cwd`、`AbortSignal` 和 `ExecutionDomain` 一起交给工具。

```text
model tool call
      |
      v
ToolsToken --> validate --> ToolDefinition.execute(args, context)
                                        |
                                        v
                               context.domain
                  +---------------------+--------------------+
                  |                     |                    |
                Host                 Worktree              Docker
             host files          detached checkout      container files
             host process         host process         container process
```

| 工具 | 模型需要提供什么 | 工具承担的检查或输出 |
| --- | --- | --- |
| `read` | `path`，可选 `offset` / `limit` 或细粒度行列参数 | 流式读取，截断时给出续读位置，列按 Unicode 码点计算 |
| `edit` | `path` 和 `edits`，单处替换也支持 `oldText` / `newText` | 在同一份原文中精确匹配，每处须唯一且互不重叠，替换前后各限 1 MiB |
| `write` | `path`、`content` | 创建或覆盖 UTF-8 文件，父目录须存在，内容至多 1 MiB |
| `bash` | `command`，可选 `timeout`（秒）或 `timeout_ms`（毫秒） | 返回退出状态、输出预览和执行域提供的工件引用 |

工具元数据用于表达 `readOnly` 和 `concurrencySafe` 等效果。CLI 审查预设会使用这些声明选择可用工具或是否暂停，执行域仍负责实际 I/O。

- **Host** 使用宿主文件和子进程。它带有输出捕获、超时和中止清理，进程权限沿用启动 CLI 的用户。适合信任的本地任务。
- **Worktree** 从指定 Git 提交创建 detached checkout。文件接口约束在该工作树内，命令在其中启动，产物路径也受检查。Shell 继承宿主权限，目录隔离用于减少任务间的编辑冲突。
- **Docker** 把源目录只读挂载后复制到容器的可写临时工作区。默认关闭网络，使用非零 UID/GID，限制进程数、内存和 CPU，并核验创建及启动后的配置。练习前应已有可用镜像。见 [Docker 执行域](../../packs/sandbox-security/src/docker-domain.ts#L132-L152)和[容器启动过程](../../packs/sandbox-security/src/docker-domain.ts#L237-L260)。

## 源码拆解

### 一份执行域合同

同一份类型把路径解析、文件 I/O、进程与终止挂在一起。工具不必为每种执行域各写一个实现。

[`packages/core/src/contracts.ts`](../../packages/core/src/contracts.ts#L159-L168)

```ts
export interface ExecutionDomain {
  readonly kind: string;
  readonly root: string;
  readonly artifactsDir?: string;
  resolvePath(inputPath: string, baseDir?: string): Promise<string>;
  readBytes(path: string, maxBytes: number, signal: AbortSignal): Promise<Buffer>;
  writeBytes(path: string, content: Buffer, signal: AbortSignal): Promise<void>;
  spawn(spec: SpawnSpec, signal: AbortSignal): Promise<SpawnOutcome>;
  terminateAll(): Promise<void>;
}
```

文件工具通过 `resolvePath` 确定目标，再用执行域提供的接口读取或写入。若 `edit` 找到多处匹配，工具会把错误交回模型，可以缩小编辑片段再试。传入 `edits` 时，所有匹配与重叠检查都通过后才会写入。参见 [edit 的实现](../../packages/tools/src/tool-files.ts#L224-L260)。

### Bash 把命令和取消信号一起交给执行域

`bash` 选取工具剩余的时限，并将工作目录、命令、输出上限和取消信号一起交给 `domain.spawn`。输出文本有预览，`details` 保留后续核验用的结构化字段。

[`packages/tools/src/tool-bash.ts`](../../packages/tools/src/tool-bash.ts#L45-L58)

```ts
          signal.throwIfAborted();
          const requestedTimeoutMs = timeout === undefined ? timeout_ms : Math.max(1, Math.round(timeout * 1000));
          const timeoutMs = toolTimeoutMs === undefined ? requestedTimeoutMs : Math.min(requestedTimeoutMs ?? toolTimeoutMs, toolTimeoutMs);
          const { stdout, stderr, ...details } = await domain.spawn({
            command: "/bin/bash", args: ["--noprofile", "--norc", "-c", command], cwd,
            timeoutMs, captureLimitBytes,
          }, signal);
          const preview = (truncated: boolean) => truncated ? details.artifacts ? "（已截断，捕获内容见工件）" : "（已截断）" : "";
          return {
            isError: details.code !== 0 || details.signal !== null || details.timedOut || details.cancelled || details.outputLimited || details.error !== undefined,
            details,
            content: [{ type: "text", text: `退出信息：${JSON.stringify(details)}\n` +
              `stdout${preview(details.stdoutTruncated)}:\n${stdout}\nstderr${preview(details.stderrTruncated)}:\n${stderr}` }],
          };
```

对 Worktree 来说，`spawn` 先核验工作目录与工件路径，再交给 Host，关闭时先终止运行中的进程，再移除工作树。这个顺序能避免活着的进程继续写入马上要被回收的目录。见 [Worktree 关闭流程](../../packs/sandbox-security/src/worktree-domain.ts#L247-L255)。

[`packs/sandbox-security/src/worktree-domain.ts`](../../packs/sandbox-security/src/worktree-domain.ts#L238-L246)

```ts
      async spawn(spec, signal) {
        const cwd = await resolvePath(spec.cwd ?? ".");
        const outputPath = spec.artifactsDir === undefined ? artifactsPath : lexicalPath(spec.artifactsDir, cwd);
        const output = outputPath === undefined ? undefined : await resolvePath(outputPath);
        closing.signal.throwIfAborted();
        // 只约束宿主命令的工作目录与工件；进程权限继承自宿主。
        return host.spawn({ ...spec, cwd, artifactsDir: output, env: { ...env, ...spec.env } }, signal);
      },
      terminateAll: host.terminateAll,
```

## 与 Pi 本体 / Claude Code 的惯例与取舍

| 观察点 | Pi 本体 | Claude Code | nano-agent-smelter |
| --- | --- | --- | --- |
| 工具接口 | coding agent 封装 `read`、`bash`、`edit`、`write` 等工具工厂。 [内置工具](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/core/tools/index.ts) | 内置文件操作、搜索与命令工具。 [工具概览](https://code.claude.com/docs/en/how-claude-code-works#tools) | 插件各自注册 schema、效果和实现，核心统一校验与分发 |
| 选择执行位置 | 可给具体工具注入 operations。 [Bash 工具](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/core/tools/bash.ts) | 支持在 Git Worktree 中运行独立会话。 [Worktree 文档](https://code.claude.com/docs/en/worktrees) | 文件和进程共用 `ExecutionDomain`，装配方为应用或任务选择实现 |
| 进程权限 | Bash 默认执行器由 coding agent 的工具实现提供。 [Bash 工具](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/core/tools/bash.ts) | 沙箱 Bash 在 macOS 使用 Seatbelt，在 Linux 使用 bubblewrap。 [沙箱文档](https://code.claude.com/docs/en/sandboxing#os-level-enforcement) | Worktree 解决目录冲突，Docker 承担容器进程和网络边界 |

## 动手试一试

以下命令从仓库根目录运行。安装、构建和模型端点设置见[课程总纲](README.md)。

### 运行零 API 测试

```sh
node --test --test-name-pattern='Worktree 基于提交隔离文件和 bash' \
  packs/sandbox-security/test/worktree-domain.test.mjs
```

这个测试在临时 Git 仓库中实际创建 Worktree。原目录保留未提交文本，Worktree 从旧提交读文件并创建一份新文件。测试通过意味着原目录内容保持原样、工件能读回，且关闭执行域后工作树登记与目录均已移除。

### 用 CLI 看标准工具如何配合

这一步会请求已配置的模型。默认的 Host 域会在指定目录中执行工具。

```sh
mkdir -p tmp/learn-s02
printf 'color=blue\n' > tmp/learn-s02/settings.txt
node apps/cli/dist/main.js \
  --cwd tmp/learn-s02 --session session.jsonl --max-turns 8 --tools read,edit,bash \
  --prompt '先 read settings.txt，再用 edit 把 color=blue 替换为 color=green。最后调用 bash 执行 pwd，并报告工作目录。只操作当前练习目录。'
```

用 `cat tmp/learn-s02/settings.txt` 检查应得到 `color=green`。这次的 Journal 应包含 `read`、`edit`、`bash` 各自的结果。从 `bash` 的结果内容可以确认 `pwd` 指向练习目录。重做时换一个新会话文件名。参见 [s01 的读日志办法](s01-kernel-and-loop.md#用-cli-留下一轮-journal)。

下一章在工具收到执行域之前插入审批，让一次明确的写入先停在可以恢复的位置。

[下一章 · Hooks、策略与审批断点](s03-hooks-and-checkpoints.md)
