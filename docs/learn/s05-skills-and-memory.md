# s05 · 技能与文件记忆

[s01](s01-kernel-and-loop.md) › [s02](s02-tools-and-environments.md) › [s03](s03-hooks-and-checkpoints.md) › [s04](s04-kv-cache-and-compaction.md) | **[ s05 ]** › [s06](s06-models-and-budget.md) › [s07](s07-concurrency-and-subagents.md) › [s08](s08-judge-and-router.md) | [s09](s09-mcp-and-camel.md) › [s10](s10-personal-gateway-and-cron.md) › [s11](s11-bounded-evolution-and-rsi.md) › [s12](s12-inspector-and-trajectories.md)

[课程总纲](README.md)

> *让模型先看到目录，用到哪份再打开哪份。*
>
> **Harness 层** · L2 标准运行时与 L3 能力包，资源加载和持久记忆。

## 问题

接手一个 Monorepo，只需要查明 CLI 的默认模型。启动时却把发布、迁移、排障三十份 Skill 的正文塞进系统提示词。几轮之后，一个后台任务又更新了项目记忆。如果 Harness 重拼系统提示词，下一次请求就会带着不同的前缀，先前那一大段的缓存也难以复用。

另一个问题出现在修改环节。模型读了根目录的规则，随后直接改 `apps/cli/` 下的文件，漏掉了该目录更具体的规则。两个 Agent 若再同时根据不同版本的内容重写同一个记忆主题，后来者还能把较新的结论覆盖掉。加载规则、发现技能和采纳记忆各自需要一道边界。

## 解决方案

```text
user instructions ----+
root instructions ----+--> [静态前缀] + [已提交消息] + [尾部观察]
<available_skills> ---+                                                   ^
                                                                          |
nested instructions / SOUL.md / USER.md / MEMORY.md / episodes/index.md --+

model -> read SKILL.md or a topic file -> tool result -> next request
proposal + expected SHA-256 -> compare and update -> admissions.jsonl
```

用户目录和项目根目录的规则在启动时读取，静态前缀首次组装时冻结。每个目录按 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md` 的顺序取第一份。普通 `read` 发现所在路径的新目录规则，由下一次请求的尾部观察交给模型。`write`、`edit` 的前置 Hook 核对目标路径上的规则哈希。遇到模型尚未收到的新规则时，这次修改会被拒绝，读过并进入下一次请求后才可继续。项目根从实际工作路径往上找最近的 `.git`，兼容 worktree 的 `.git` 文件。

Skill 使用渐进式披露。静态前缀中的 `<available_skills>` 逐条记录名称、描述、位置等 JSON 元数据。模型按任务匹配描述，再用 `read` 打开 `SKILL.md`。项目技能可放在 `.agents/skills/` 或 `.smelter/skills/`，加载器也识别 `.claude/skills/`、`.pi/skills/` 和旧版 `.nano/skills/`。按 Agent Skills 规范编写时，让 `name` 与父目录同名。当前加载器按子目录查找文件，单独校验 frontmatter 中的 `name` 并以它为索引键。同名资源记录被覆盖的来源，使用 `--skill` 显式加载的文件若校验失败，CLI 会中止启动。见[元数据校验](../../packages/resources/src/skills.ts#L37-L49)和[技能发现](../../packages/resources/src/skills.ts#L70-L122)。

### 四层文件记忆

| 层 | 文件 | 进入请求的方式 |
| --- | --- | --- |
| 身份 | `SOUL.md`、`USER.md` | CLI 使用 `--load-identity` 后，从用户主目录读取并作为尾部观察加载。 |
| 项目 | `.smelter/memory/MEMORY.md` 与同目录主题 Markdown | 索引作为尾部观察加载，主题正文由 `read` 按需打开。当前索引缺失时读取旧目录 `.nano/memory/` 的索引。 |
| 情景 | `.smelter/memory/episodes/index.md`、`.smelter/memory/episodes/events.jsonl` | 历次工作摘要作为尾部观察加载，事件由 `appendEpisode` 逐行追加。 |
| 准入 | `.smelter/memory/admissions.jsonl` | 运行时查询或人工审计，记录目标、哈希、来源、理由与状态。 |

CLI 默认 `--memory off`。用 `read` 模式读取索引和摘要，目录仍受 `write`、`edit` 的只读保护。用 `project` 模式可以编辑当前记忆目录中的普通 Markdown，两份 JSONL 由前置 Hook 保护，包括指向日志的链接。想让更新带着基线和来源进审计时，调用 Personal pack 的 `proposeMemoryUpdate`。传入旧文件的 SHA-256，新建文件时传 `null`。两个提议若以同一个旧哈希为基线，后提交者会得到冲突记录。

## 源码拆解

Skill 正文延后读取，编进前缀的仅有元数据。部署了固定资源提供者时，固定版本也能贡献索引项。

[packages/resources/src/index.ts](../../packages/resources/src/index.ts#L214-L225)

```ts
        const skillClosing = "\n</available_skills>";
        let hasSkills = false;
        for (const item of skills.values()) {
          const { bodyHash: _bodyHash, ...metadata } = item;
          const json = JSON.stringify(metadata);
          const opening = hasSkills ? "" : "<available_skills>\n";
          if (add(item.path, `${opening}可用 Skill（匹配任务时先读取 SKILL.md）\n${json}`, true, Buffer.byteLength(skillClosing)).complete) {
            hasSkills = true;
            sources.push({ kind: "skill", path: item.path, hash: sha256(json) });
          }
        }
        if (hasSkills) instructions += bytes.take("available_skills", skillClosing).text;
```

两个 Hook 注册点决定写入哪一段上下文。文件记忆会随每次请求重新采集，来源记到当前 `request` 的 `contextNotes`。

[packages/resources/src/index.ts](../../packages/resources/src/index.ts#L354-L366)

```ts
      ctx.defer(hooks.staticPrefix(ctx.name, async () => {
        const stable = frozenStatic ??= assembleStatic(await fixed(signal), staticDiagnostics);
        for (const rule of stable.rules) {
          if (!delivered.has(dirname(rule.path))) markDelivered(rule);
        }
        return stable.instructions || undefined;
      }));
      ctx.defer(hooks.tailContext(ctx.name, async ({ signal, note }) => {
        const snapshot = await collect(signal, true);
        const { staticInstructions: _static, tailObservations, ...status } = snapshot;
        note(status);
        return tailObservations;
      }));
```

准入更新在项目记忆锁内检查基线，替换前再复核。如果另一个提议已改动该文件，返回状态会标出哈希冲突。若文件已替换但准入日志追加失败，函数会抛出说明这个状态的错误。 [获取提议锁](../../packs/personal/src/memory-hygiene.ts#L229-L233) · [更新、审计与释放锁](../../packs/personal/src/memory-hygiene.ts#L262-L275)

[packs/personal/src/memory-hygiene.ts](../../packs/personal/src/memory-hygiene.ts#L246-L265)

```ts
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
```

## 与 Pi 本体 / Claude Code 的惯例与取舍

| 机制 | Pi 本体 | Claude Code | Smelter |
| --- | --- | --- | --- |
| 项目约定 | 发现 `AGENTS.md` 和 `CLAUDE.md` 等文件。 [配置文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/configuration.md) | 以 `CLAUDE.md` 保存手写说明，使用 `@path` 引用其他文件。 [记忆文档](https://code.claude.com/docs/en/memory) | 同目录择一加载，嵌套新规则从尾部交给模型，再放行对应的文件修改。 |
| 技能发现 | 用 `<available_skills>` 格式化目录，匹配后读正文。 [Skill 源码](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/core/skills.ts#L355-L383) | 用 Skill 描述发现能力，调用时加载完整指令。 [Skill 文档](https://code.claude.com/docs/en/skills) | `<available_skills>` 中的 JSON 元数据进入前缀，正文由普通读取工具打开。 |
| 跨会话记忆 | 项目约定按发现规则加载。 [配置文档](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/configuration.md) | auto memory 存储于项目关联目录，主题文件按需读取。 [记忆文档](https://code.claude.com/docs/en/memory) | 身份、项目、情景、准入分文件保存，变化中的索引作为尾部观察加载，写入提议带基线哈希。 |

## 动手试一试

在仓库根目录完成[课程总纲](README.md)的安装和构建，然后运行现有资源和记忆准入测试。测试使用隔离目录，验证索引、尾部观察、规则拦截和并发提议冲突，全程零模型 API。

```sh
node --test packages/resources/test/resources.test.mjs packs/personal/test/memory-hygiene.test.mjs
```

按课程总纲接好模型后，在临时项目里写入三个可区分的标记。带鉴权的自定义端点额外传 `--api-key-env SMELTER_API_KEY`。

```sh
mkdir -p tmp
lab=$(mktemp -d "$PWD/tmp/learn-s05.XXXXXX")
git init -q "$lab"
mkdir -p "$lab/.smelter/skills/review-lab" "$lab/.smelter/memory"
printf '%s\n' '项目规则标记 RULE_S05' > "$lab/AGENTS.md"
printf '%s\n' '当前项目标记 MEM_S05' > "$lab/.smelter/memory/MEMORY.md"
cat > "$lab/.smelter/skills/review-lab/SKILL.md" <<'SKILL'
---
name: review-lab
description: Follow when the user asks to run the review-lab skill.
---
读取本文件后，回复正文标记 BODY_S05。
SKILL
HOME="$lab" SMELTER_HOME="$lab/user" node apps/cli/dist/main.js \
  --cwd "$lab" --session session.jsonl --memory read \
  --prompt '用 read 打开 review-lab 技能，再报告正文标记和项目记忆标记。'
```

打开 `"$lab/session.jsonl"`。预期第一个请求的系统消息含 `RULE_S05` 与 `<available_skills>` 中的 `review-lab` 元数据，尾部观察含 `MEM_S05`。模型成功调用 `read` 时，`BODY_S05` 出现在工具结果，下一次请求可引用该结果。会话记录能直接区分文件已加载和模型正确复述这两件事。

下一章用同一份会话日志看模型调用，见 [s06 · 模型与预算](s06-models-and-budget.md)。
