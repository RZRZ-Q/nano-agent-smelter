# Smelter 默认配置下的 Click 修复与请求对账

2026 年 12 月 3 日，Smelter 使用官方 DeepSeek V4.1 Flash（`deepseek-flash`）在两个独立的 Docker 工作区各做一题。每题最多 40 次上游请求，均一次交付。下表是将模型交付物应用到干净副本后，在断网容器中得到的结果。[验收结果](results.json) · [逐请求记录](requests.jsonl)

| 任务 | 上游请求 | 输入缓存命中率 | 最终交付的独立验收 |
| --- | ---: | ---: | --- |
| Click 8.1.8 支持非字符串 `Choice` | 18/40 | 90.38% | 公开 CLI 3/3，预先冻结的隐藏检查 14/14。原仓 628 项通过、21 项跳过、1 项预期失败，与原版逐项一致。 |
| 核对六份 DeepSeek 请求清单 | 8/40 | 79.61% | 25 条历史请求的汇总与标准答案逐字段一致。七份输入的 SHA-256 全部相同，Git 工作区只新增 `audit.json`。 |

## Click 的最终版本

本轮在开跑前把上一轮漏掉的两个字符串枚举用例也纳入验收。对于 `Mode.FAST = "wire-fast"`，CLI 须接受成员名 `FAST` 并将原枚举成员传给回调，同时拒绝底层值 `wire-fast`。Click 8.1.8 原版通过隐藏检查 5/14，8.2.0 参考版通过 14/14。解题容器只拿到 8.1.8 源码与公开检查。[本轮题面](click-prompt.txt) · [原有 12 项](../10-final-version-verification/click-acceptance.py) · [字符串枚举 2 项](../10-final-version-verification/click-string-enum.py)

模型在第 16 次请求最后修改了 `types.py`，第 17 次通过 shell 对最终源码运行公开 CLI 检查和原仓 pytest，第 18 次读到两项成功输出后交付。实际补丁只改动 `src/click/types.py` 和 `src/click/termui.py`。独立验收另行执行相同的公开检查、隐藏检查和原仓套件。[模型补丁](click.patch) · [公开 CLI 检查](../10-final-version-verification/click-public.py) · [请求顺序](requests.jsonl)

交付后另查了两个改动模块的 57 个既有公共函数与方法声明，参数名、种类、顺序和默认值均保留。`Choice.__init__` 的 `choices` 类型注解从 `Sequence[str]` 放宽为 `Sequence[Any]`，并新增了 `Choice.normalize_choice`。补丁有两处文档错误，将非字符串选项和新方法标为 8.1.5，上游源码将两者标为 8.2.0。此项补核单独记录，14 项功能评分沿用开跑前的口径。[补核明细](results.json) · [上游 Choice 版本说明](https://github.com/pallets/click/blob/219206a18666624072fdbb803901e5eb7ce575a1/src/click/types.py#L247-L253)

## 对账与输入保留

第 07 组的题面用了“最后只留下该文件”，模型算对了账，却删除了七份输入。这次沿用同一份数据和字段定义，明确要求保留七份原件且只新增 `audit.json`。六份请求清单共 25 条，分别来自 Smelter（8）、Pi（8）和 DSH（9），第七份文件记录各场景的验收结果。模型交付的失败清单准确列出 `dsh/extension_omit` 与 `pi/extension_omit`，各阶段请求数、工具顺序、缓存用量与原始工作流哈希也全部吻合。独立验收从原始输入重算标准答案，并核对了七份文件在解题结束时及补丁重放后的哈希。[本轮题面](accounts-prompt.txt) · [模型原样交付的 JSON](audit.json) · [第 07 组记录](../07-docker-harness-parity/README.md)

两题沿用 Smelter CLI 的 32,768 上下文窗口、4,096 单次输出上限和服务端推理默认值，均使用内置工具。共 26 次上游请求，全部由主模型发出，状态均为 HTTP 200。缓存命中率按提供方报告的缓存读取 token 除以总输入 token 计算。两题均未触发压缩，也未加载可选插件。历史 Click 轮还指定了委派，对账题则澄清了交付范围，因此这些结果能回答默认配置能否交付，两轮之差不能单独归因于窗口或提示词。[冻结配置与材料哈希](protocol.json) · [历史 Click 轮](../10-final-version-verification/README.md)
