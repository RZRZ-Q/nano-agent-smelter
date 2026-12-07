# 最终版本验收与双仓库 Docker 实测

2026 年 12 月 3 日，Smelter 用官方 DeepSeek V4.1 Flash 在两个独立工作区各运行一次。两题都用满 40 次上游请求。将模型原样交付的补丁应用到另一份干净源码后，两份工作区的输入版本都与各自最后一份宿主验收回执一致。[回执、环境与独立评分](results.json) · [80 次请求明细](requests.jsonl)

| 任务 | 主模型 / 子任务 / 压缩 | 宿主最终验收 | 干净 checkout 独立结果 |
| --- | --- | --- | --- |
| Smelter 历史双模块修复 | 34 / 2 / 4 | 构建成功，真实 CLI 启动退出 1；根任务因预算耗尽而结束 | CLI 31/32，预算 9/9 |
| Pallets Click 非字符串 Choice | 22 / 16 / 2 | 公开 CLI 用例 3/3；主任务正常结束 | 预先冻结用例 12/12，原仓测试 628 通过、21 跳过、1 个预期失败。读补丁后追加的字符串枚举用例 0/2 |

## 双模块修复

从 `9b3bca2` 开始。题面、公开启动检查、初始工具清单和上轮相同，首份上游请求 JSON 逐字段相等。进展提醒进入第 5、14 次请求，随后模型仍选择 shell 查询。模型在第 17 次开始编辑 CLI，第 36 次才委派 explorer，第 39 次经 shell 再改 CLI，第 40 次用于压缩。模型始终在原有分组内调整次序，提供方和消费方仍落在不同的组。根额度耗尽后，宿主直接在最终源码上执行了公开检查，得到“插件 subagent-consumer 缺少依赖：Subagent”。这次验收无需新增模型请求。[原题面](../09-executable-verifier/prompt.txt) · [公开检查](../09-executable-verifier/verify-cli.mjs) · [模型补丁](maintenance.patch)

独立测试使用 `eaab8e2` 的 CLI 和预算回归。候选可编译，未通过的唯一用例是真实扩展依赖链启动。上一轮候选编译失败；更早一轮也曾到达 CLI 31/32、预算 9/9。[上轮 Docker 结果](../09-executable-verifier/README.md) · [早期对照](../08-visible-request-budget/README.md)

## Pallets Click

从 Click 8.1.8 的 `934813e` 开始。任务涉及枚举成员名和整数的解析、原对象返回、大小写与上下文规范化、选项提示和整数补全。运行前冻结题面、公开的 3 个 CLI 用例和单独保存的 12 个验收用例。旧版分别通过 0/3 和 5/12，Click 8.2.0 参考版 `219206a` 分别通过 3/3 和 12/12。参考源码和独立验收均未挂载进解题容器。[题面](click-prompt.txt) · [公开检查](click-public.py) · [独立验收](click-acceptance.py) · [Click 上游实现](https://github.com/pallets/click/blob/219206a18666624072fdbb803901e5eb7ce575a1/src/click/types.py#L233-L353)

第 13、26 次请求收到进展提醒。explorer 和 verifier 分别用完自己的 8 次请求；后者在已经产生成功回执后继续读文件。第 40 次主模型引用公开检查的结果。最终宿主复用了同一输入版本的回执。按 Click 8.1.8 锁定的 pytest 8.3.4 在独立断网容器运行原仓套件，候选与基线的结果一致。[模型补丁](click.patch) · [原仓测试依赖](https://github.com/pallets/click/blob/934813e4d421071a1b3db3973c02fe2721359a6e/requirements/tests.txt)

**追加检查暴露了冻结验收的遗漏。** 候选优先把继承 `str` 的枚举当作字符串处理。对于 `class Mode(str, Enum)` 且 `FAST = "wire-fast"`，CLI 拒绝成员名 `FAST`，又接受了底层值 `wire-fast`。候选和旧版均为 0/2，参考版为 2/2。这两项在读过补丁后加入，单列于评分。最终版本对应正确，检查范围仍决定了成功回执能证明哪些行为。[追加用例](click-string-enum.py)

## 运行与计量

两题均在带 init 的 Linux/arm64 Docker 内使用 Node 22.23.3，独立验收断网运行。使用 `deepseek-flash`，关闭 thinking，单次输出上限为 1,536，主模型、子任务、压缩窗口依次为 12,288、16,384、24,576。每题所有角色共用 40 次请求，单次委派至多 8 次。两份会话的根账本均结算了 40 次，转发层也各记录了 40 个 HTTP 200。两题账本分别估算为 0.036718848 和 0.037384848 美元，端点返回了 token 用量，未报告美元账单。[用量及缓存字段](results.json)

编码组合通过 `subagentPlugin({ verificationTools: [check], verificationCheck: check.schema.name, verificationInputs: ["."] })` 开启。双模块沿用 `verify_cli_startup`，Click 使用 `verify_choice_cli` 运行公开 Python 检查。两题均由宿主记录验收输入、真实输出与最终判定，隐藏测试只在交付之后运行。[配置与事件说明](../../docs/learn/s07-concurrency-and-subagents.md)

改动后的 Smelter 在断网 Docker 中通过 Node 423/423、Python 21/21。另用旧版 CLI 生成真实待审批日志，在新版 CLI 经 /approve 恢复并执行成功。当前工作区也通过了包边界检查。
