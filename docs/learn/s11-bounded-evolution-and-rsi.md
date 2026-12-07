# s11 · 有界演化与 RSI

[s01](s01-kernel-and-loop.md) › [s02](s02-tools-and-environments.md) › [s03](s03-hooks-and-checkpoints.md) › [s04](s04-kv-cache-and-compaction.md) | [s05](s05-skills-and-memory.md) › [s06](s06-models-and-budget.md) › [s07](s07-concurrency-and-subagents.md) › [s08](s08-judge-and-router.md) | [s09](s09-mcp-and-camel.md) › [s10](s10-personal-gateway-and-cron.md) › **[ s11 ]** › [s12](s12-inspector-and-trajectories.md)

[课程总纲](README.md)

> *候选先验收，下一代才继承。*
>
> **Harness 层** · L3 能力包，演化资产、版本治理与有界递归。

## 问题

Agent 写了一份新版评审 Skill，两个任务恰好同时生成候选，都以当前 V1 为基础。
两边各自检查通过后，如果直接覆盖同一个 `SKILL.md`，后提交的一方会使先提交的内容消失，仍在运行的会话也可能读到新版本。

评估本身也会出错。例如一个差异报告工具本来允许回答「无依赖变化」，一条过宽的拒绝规则却将这句视为失败。
如果每代都将主评估分数最高的候选当成新基准，下一代就会围绕错误规则改措辞。
再给生成器和评估器分别分配一份完整的预算，上层任务的支出上限也就失去了实际约束。

## 解决方案

```text
  feedback -> propose -> immutable candidate + manifest + versionHash
                                   |
                       trust if code -> check
                                   |
                     accept / rollback with baseSelection
                                   |
                         selected version(s) -> session pins
                                   |
                     program dependencies and run health
                                   |
                      healthy -> program / degraded -> fallback

  baseline -> propose -> run ----+--> main ------+
       ^                         |               |
       |                         +--> holdout ---+--> both pass
       +-----------------------------------------------+
        one root ledger, bounded generations, cancellation
```

- **EvolutionStore** 保存 `skill`、`prompt`、`plugin` 和 `program` 的候选。候选版本记录包含生成响应的字节哈希、文件清单和来源，`versionHash` 对这份记录整体取哈希。`selectionHash` 标识选择记录。`accept` 和 `rollback` 使用调用方给定的 `baseSelection` 做 compare-and-swap（CAS）。同一旧选择只允许一条后续选择成功发布。 [构建候选](../../packs/evolution/src/store.ts#L369-L387) · [发布选择](../../packs/evolution/src/store.ts#L358-L366) · [采用与回滚](../../packs/evolution/src/store.ts#L436-L462)
- **Evolution** 通过 `/feedback` 收集原始用户目标和已记录的补充，先追加反馈事件。配置了 `proposeFromFeedback` 且有可关联的 run 时，才调用它生成候选。`/evolution` 展示当前选择、会话固定资源和待接受提案。`/rollback <类型> <名称>` 回滚至上一已采用版本。会话按固定的版本及哈希加载 Skill 与 Prompt，新会话可读取更新后的选择。 [固定版本](../../packs/evolution/src/evolution.ts#L133-L146) · [反馈与命令](../../packs/evolution/src/evolution.ts#L198-L246)
- **Program Skills** 支持只读工具宏，也支持在 Docker 执行环境中运行的脚本。宏逐步骤核对工具效果、参数和 Hook。即使 MCP 工具声明只读，宏也要求本地按全名授信。依赖指纹漂移或近期失败超阈时，运行时记下原因，再走调用者提供的普通路径。被 Hook 拒绝或要求审批的宏返回 `blocked`。 [宏步骤与 Hook](../../packs/evolution/src/adapters.ts#L300-L337) · [降级与回退](../../packs/evolution/src/adapters.ts#L390-L419)
- **RSI** 用 `runRsi` 对候选逐代执行提议、运行、主评估和留出评估，支持有界失败诊断证据回传与定量不回退/严格提升门禁；`runMetaRsi` 进一步把改进器策略本身纳入版本化资产，支持 `self-modifying` 与 `fixed-improver` 配对对照并记录每代读到的策略全文与哈希。代数有上限，各阶段的模型调用共用当前根任务账本。两路评估均通过且未回退才替换循环内基准。将资产写入 EvolutionStore 的采用流程由调用方另外执行。 [代数与根预算](../../packs/evolution/src/rsi.ts#L184-L202)

例如主评估可以从输入独立计算预期差异，检查结构化输出和退出码。留出评估用另一组用例检查报告语义与完整交付，包含允许的无差异表述。Harness 提供两路评估入口，评估数据和准则由使用者设计。 [有界演化样例](../../benchmarks/03-bounded-evolution-anti-hype/README.md)

## 源码拆解

### 选择记录把身份与内容绑在一起

`select` 将旧选择、动作、版本 ID 和 `versionHash` 纳入新选择的哈希。发布位置由旧选择决定，竞争者发布到同一位置时，失败的一方得到 `EvolutionConflictError`。代码类候选 `plugin`、`program` 的 trust 与 check 记录也绑定版本哈希。 [Trust 与 check](../../packs/evolution/src/store.ts#L410-L434) · [`accept` 与 `rollback`](../../packs/evolution/src/store.ts#L436-L462)

[`packs/evolution/src/store.ts`](../../packs/evolution/src/store.ts#L358-L366)

```ts
  async function select(target: EvolutionTarget, base: string | null, action: SelectionChange["action"],
    { versionId, versionHash }: EvolutionVersion) {
    const { root, directory } = await paths(target);
    const selectionHash = changeHash(target, base, action, versionId, versionHash);
    if (!await publish(root, join(directory, "selections", selectionFile(base)), { action, versionId, versionHash, selectionHash })) {
      throw new EvolutionConflictError(target);
    }
    return { ...target, versionId, versionHash, selectionHash };
  }
```

### 会话恢复要认得当时的资源

Evolution 用 `evolution-pins` 记录会话固定资源。没有显式传入 `pins` 时，续接优先恢复已记录版本，首次装配才使用当前选择。读取资产时根据版本记录校验固定哈希，并确认该版本已经过采用。 [读取固定资源](../../packs/evolution/src/evolution.ts#L69-L88)

[`packs/evolution/src/evolution.ts`](../../packs/evolution/src/evolution.ts#L133-L146)

```ts
      const saved = session.records().find((entry): entry is PluginEventRecord =>
        entry.type === "plugin-event" && entry.owner === ctx.name && entry.eventType === "evolution-pins");
      let selected = pins;
      if (selected === undefined && saved) {
        const restored = saved.payload.pins;
        if (saved.schemaVersion !== "1" || !Array.isArray(restored) || !restored.every(isFixedEvolutionPin)) {
          throw new Error("会话 evolution-pins 记录无效");
        }
        selected = restored;
      }
      const { fixed, snapshot } = await fixedResources(store,
        (selected ?? await store.selections()).filter(({ kind }) => kind === "skill" || kind === "prompt"),
        ctx.name, ctx.signal);
      if (!saved) await record("evolution-pins", { pins: fixed });
```

### 两路评估通过后更新基准

主评估和留出评估各自接收输入副本，留出评估的入参没有主评估的成绩。代状态写入项目情景日志 `.smelter/memory/episodes/events.jsonl` 后，循环才会在 `accepted` 分支更新基准。预算耗尽或取消时，返回值保留已经完成的各代及最后一个通过的基准。 [情景事件记录](../../packs/evolution/src/rsi.ts#L210-L216) · [中断与基准更新](../../packs/evolution/src/rsi.ts#L396-L421)

[`packs/evolution/src/rsi.ts`](../../packs/evolution/src/rsi.ts#L359-L395)

```ts
      const lastRejected = feedbackHistory.findLast(item => item.status === "rejected");
      const proposeInput: RsiProposeInput<Candidate> = {
        baseline,
        history: feedbackHistory,
        ...(lastRejected ? { lastRejected } : {}),
      };
      const candidate = row.candidate = await invoke(generation, "propose", ctx =>
        options.proposeCandidate(structuredClone(proposeInput), ctx));
      row.stage = "run";
      const output = row.output = await invoke(generation, "run", ctx =>
        options.runCandidate(structuredClone({ baseline, candidate }), ctx));
      const input = { baseline, candidate, output };
      row.stage = "main";
      row.main = await invoke(generation, "main", ctx => options.evaluateCandidate(structuredClone(input), ctx));
      row.stage = "holdout";
      row.holdout = await invoke(generation, "holdout", ctx => options.evaluateHoldout(structuredClone(input), ctx));
      signal.throwIfAborted();
      let accepted = row.main.passed === true && row.holdout.passed === true;
      if (accepted) {
        const mainScore = isFiniteScore(row.main.score) ? row.main.score : undefined;
        const holdoutScore = isFiniteScore(row.holdout.score) ? row.holdout.score : undefined;
        if (baselineMainScore !== undefined && mainScore !== undefined && mainScore < baselineMainScore) {
          accepted = false;
          row.reason = "main_regression";
        } else if (baselineHoldoutScore !== undefined && holdoutScore !== undefined && holdoutScore < baselineHoldoutScore) {
          accepted = false;
          row.reason = "holdout_regression";
        } else if (requireStrictImprovement && (baselineMainScore !== undefined || baselineHoldoutScore !== undefined)) {
          const improvedMain = baselineMainScore !== undefined && mainScore !== undefined && mainScore > baselineMainScore;
          const improvedHoldout = baselineHoldoutScore !== undefined && holdoutScore !== undefined && holdoutScore > baselineHoldoutScore;
          if (!improvedMain && !improvedHoldout) {
            accepted = false;
            row.reason = "no_improvement";
          }
        }
      }
      row.status = accepted ? "accepted" : "rejected";
```

## 与 Pi 本体 / Claude Code 的惯例与取舍

| 机制 | Pi 本体 | Claude Code | nano-agent-smelter |
| --- | --- | --- | --- |
| 可复用资产 | Skills、Prompt Templates 和 Extensions 可打包为 Pi package | `SKILL.md` 可附带脚本和参考资料 | 四种资产走同一候选与版本选择合同 |
| 当前会话的更新 | `/reload` 刷新扩展、技能和提示等资源 | 本地 Skill 的编辑可在会话内直接生效 | Evolution 会话固定已采用的 Skill 与 Prompt 内容 |
| 脚本与工具 | 通过 Skill 指令及扩展的工具注册组合 | Skill 可限制可用工具，或用命令预处理注入上下文 | Program Skills 随版本运行，记录依赖漂移和失败后的回退 |

文件式资源让人容易调整工作方式。需要复盘自动提案怎样进入生产会话时，版本哈希、采用记录和会话固定资源提供一条可核查的链。 [Pi README](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/README.md) · [Pi 斜杠命令](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/docs/slash-commands.md) · [Claude Code Skills](https://code.claude.com/docs/en/skills)

## 动手试一试

构建完成后，用现有测试追踪一条采用链和一次回退。

```sh
node --test --test-name-pattern '竞争写入只提交一个版本|Evolution 固定已接受|程序依赖漂移|两个评估独立运行' \
  packs/evolution/test/{store,evolution,adapters,rsi}.test.mjs
```

测试通过时，两个独立 Store 竞争时仅采用一个版本，旧 CAS 会失败。回滚后当前会话仍保留原前缀，依赖漂移会记录降级原因。两路评估任一路未通过，下一代都继续使用原基准。

再给 CLI 装上 Evolution。用 `mkdir -p tmp/learn-s11` 创建目录，把下面内容保存为 `tmp/learn-s11/evolution.mjs`。

```js
import { fileURLToPath } from "node:url";
import { createEvolutionStore, evolutionPlugin } from "@smelter/pack-evolution";

export default async () => evolutionPlugin({
  store: await createEvolutionStore({ root: fileURLToPath(new URL(".", import.meta.url)) }),
});
```

从仓库根目录运行以下命令。这里配置了本地模型预设，但 `/evolution` 和 `/feedback` 都作为本地管理命令执行。

```sh
SMELTER_HOME="$PWD/tmp/learn-s11/home" node apps/cli/dist/main.js \
  --cwd tmp/learn-s11 --provider vllm --base-url http://127.0.0.1:8000/v1 --model local \
  --session session.jsonl --extension evolution.mjs --plain <<'EOF'
/evolution
/feedback 用一组没有依赖变化的输入覆盖差异报告。
EOF
```

你会看到 `已选择的版本`、`会话固定资源`、`待接受提案` 以及 `已记录反馈`。读取 `tmp/learn-s11/session.jsonl` 可找到 `evolution-pins` 和 `evolution-feedback` 事件。该装配记录反馈。要从反馈生成候选，需配置 `proposeFromFeedback` 并先完成一个可关联的 run。再次创建会话时换一个 `--session` 文件名。

如果要让装配了 Evolution 的会话也包含一次真实请求，首次启动时改用[总纲中的模型配置](README.md#接真实模型生成一份自己的会话日志)。带同一插件和端点选项用 `--resume session.jsonl` 续接，提交一条普通提示。此时 `/feedback` 会从相应 run 收集用户的初始目标和补充。

[上一章 · 个人网关与定时任务](s10-personal-gateway-and-cron.md) · [下一章 · 会话检查器与训练轨迹](s12-inspector-and-trajectories.md)
