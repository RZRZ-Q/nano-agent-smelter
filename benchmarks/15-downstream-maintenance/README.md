# 成熟开源项目的真实工单

2026-12-04 首批选了 Sphinx 的文档锚点故障和 Robot Framework 的报告列宽需求。按模型实际写入的代码回放，Sphinx 用户场景通过 0/4，Robot Framework 通过 2/4。Robot 的两组分别是 Pi 和加 verifier 的 Smelter。Pi 另外交付了通过的回归测试。原评分器导出时漏掉了受 Git 跟踪的源码，给出了 0/8。原记录保留，本次复盘新增模型请求为零。[原始导出评分](results.json) · [断网复验和补丁指纹](replay.json) · [Sphinx 工单](https://github.com/sphinx-doc/sphinx/issues/13484) · [Robot Framework 工单](https://github.com/robotframework/robotframework/issues/5768)

| Docker 内的宿主 | Sphinx #13484 | Robot Framework #5768 |
| --- | --- | --- |
| 默认 Smelter | 18/40。第 13 次生成的文档树已有错位证据，随后读解析代码，第 18 次响应被截断 | 7/40。已找到表头模板和样式，第 7 次响应截断，尚未写实现 |
| Smelter 加 verifier | 16/40。试了多种标题层级，仍在读 Docutils 时截断。最终公开检查实测失败 | 28/40，含一次压缩。第 15 次修改模板，第 16、21 次修改样式。浏览器验收通过，第 28 次准备写入的测试未执行 |
| Pi 1.0.2 | 40/40。第 33 次复现锚点错位，第 35 次看到目标 ID 落在 `only` 节点，余下请求用于查解析器和测试写法，未改产品代码 | 40/40。第 21 次实现拖动，第 33 次添加回归。浏览器验收和 19 项 HTML 单测通过。随后尝试最右列的额外边界，第 40 次单测通过后，组合测试命令参数报错 |
| DSH 0.2.1-alpha.1 | 40/40。反复构建样例、查工单和版本，在第 40 次变体中观察到锚点落错。留下 31 个复现文件，未改产品代码 | 40/40。第 33–37 次在临时页面实验，第 39 次用 shell 读模板。第 40 次 `edit` 因未先使用 DSH 的 `read` 读取文件被拒，已经没有下一次请求 |

Pi 和 DSH 的四次运行均由外部计量代理拦下第 41 次请求。DSH 每题的 40 次中含一次会话标题请求。Pi 的进程退出码为 0，两份会话都记录了 `root_request_cap` 错误。[逐请求记录](requests.jsonl) · [原始退出与预算记录](results.json)

## 验收到的用户行为

**Sphinx。** 题面只给症状摘要和工单编号，运行容器访问不到工单网页。插件组另挂了含 RST 原例的公开复现脚本，普通题面没有给出脚本路径。原例在 `only` 前有普通的同级章节。仅去掉这个标题，两种构建的跨页链接都正确。保留标题时，公开版没有锚点，内部版跳到上一节。四组都在自行构造样例上花了请求。四份源码均未修复该行为，与 `only` 和标准域有关的 21 个既有测试均通过。[冻结题面](sphinx-13484/prompt.txt) · [跨页面验收](sphinx-13484/check_html.py) · [单一变量回放](replay.json)

**Robot Framework。** 评测脚本解包上游源码后执行 `git init` 和 `git add -A`。上游已跟踪的 `src/robot/htmldata/rebot/report.html` 命中 `.gitignore` 的 `report.html` 规则，漏进基线的还有日志模板和一个 XML 测试文件。模型可以编辑磁盘上的报告模板，导出补丁时同一规则又跳过了它。Pi 在第 23–25 次请求已经查到了这项异常。复盘按归档内的全部原始文件重建，得到与上游提交完全相同的 Git tree，然后只恢复日志中实际成功的模板写入。Smelter 对应第 15 次，Pi 对应第 21、31、36 次。[上游忽略规则](https://github.com/robotframework/robotframework/blob/36f85f7ea3c5ba57fb201c181dc6a1e9635a38f7/.gitignore#L25-L27) · [恢复的 Smelter 补丁](robot-5768/verify-recovered.patch) · [恢复的 Pi 补丁](robot-5768/pi-recovered.patch)

用原有脚本在同一断网镜像里重复拖动 Name 列。两份原导出包的单元格都停在 226.55 CSS 像素。恢复模板后，同一次拖动都从 226.55 增至 311.64，排序、列显隐也通过。Smelter 的 18 个既有 HTML 单测通过，计划新增的测试赶上响应截断，未写入工作树。Pi 的 19 个 HTML 单测含新增回归，全部通过。两份恢复补丁各通过 81 个 reporting 单测。上游 Jasmine 页在干净基线及两份恢复补丁上均报告 `94 specs, 30 failures`。Pi 自行追加的最右列增宽试验在原轨迹仍有失败记录。[原验收脚本](robot-5768/check_report.cjs) · [两种导出的逐项对照](replay.json)

## 输出上限与 verifier

Smelter CLI 初始提交 `c090ad7` 采用通用窗口 32,768，单次输出上限为 `max(1, min(4096, floor(窗口 / 4)))`，本轮预算脚本又把单次预留上限显式写为 4,096。四组请求实际都发出 `max_tokens=4096`。DeepSeek Chat Completions 省略推理设置时使用思考模式、默认强度 high。此模式省略输出上限时默认 65,536，max 强度默认 131,072，关闭思考默认 8,192。当前 Flash 支持 1M 上下文，单次输出最高 393,216。本轮 Pi 发出 384,000，DSH 主任务发出 256,000。四次 Smelter 末次响应均恰好输出 4,096。[CLI 默认值](../../apps/cli/src/config.ts) · [DeepSeek 参数](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/) · [模型规格](https://api-docs.deepseek.com/quick_start/pricing/)

插件组的 43 次主模型请求均提供了 `spawn_subagent(role="verifier")`，主动委派为 0 次。宿主自己的 `beforeSettle` 钩子在两个终止点各执行了一次 `run_reported_example` 并落盘。Sphinx 实测失败，Robot 实测通过，与恢复后各自的独立验收一致。四次 Smelter 运行都以 `length` 转为 `limited`，两个插件组收尾时分别还剩 24、12 次请求。当前循环只有在状态为 `completed` 且还有预算时才允许验收反馈启动下一轮，所以这两条回执的 `retry` 都是 `false`。[模型循环](../../packages/core/src/loop.ts) · [收尾和反馈](../../packs/super-agent/src/verification.ts) · [两条原始回执的核对结果](replay.json)

修复顺序建议先恢复真实 Git 基线，并将公开工单原文随题提供给每个宿主。接着由一处 DeepSeek 模型配置同时给出窗口、单次输出和账本预留，仍按每题 40 次衡量。复跑后若有预算的任务仍因单次截断结束，再评估对同一版本只恢复一次、向主模型反馈可执行检查结果的策略。现有数据支持继续使用收尾检查，尚不足以决定每题强制委派一个子模型。

## 配置与证据

- 每组使用相同的工单题面、官方 DeepSeek `deepseek-flash` 和独立的根预算。计量代理每组最多向上游转发 40 次请求，运行期保留宿主的窗口、输出及推理默认值。八组共转发 229 次，均收到了用量字段。按此前实验固定单价估算合计 0.3353 美元。[逐组结果](results.json) · [Sphinx 题面](sphinx-13484/prompt.txt) · [Robot Framework 题面](robot-5768/prompt.txt)
- 冻结的 Smelter 镜像中有 101 份运行时 JavaScript，和从本次源码快照重建的产物逐字节相同。模型使用独立 Docker 工作卷，验收在另一份干净副本中断网进行。四条 Smelter 会话均通过仓库现有的 Python 桥导出，原始会话保存在本轮实验的本地证据目录。[源码清单和镜像摘要](smelter-snapshot.json) · [轨迹导出程序](../../bridges/python/session_log.py)
- verifier 组只多加载一个现有 Super Agent 扩展和该题公开复现命令。最终验收脚本独立运行。Sphinx 公开复现只构建单页内部版，最终验收额外覆盖公开版和跨页引用。Robot Framework 公开复现拖动一次表头，最终验收独立测量数据单元格和原交互。[扩展](verifier.mjs) · [Sphinx 公开复现](sphinx-13484/reproduce.py) · [Robot Framework 公开复现](robot-5768/reproduce.py)

两个仓库都完成了第一轮筛查和实测。维护者采纳率尚无观测值。Sphinx 要求由人审阅代码、披露 AI 的参与并亲自撰写和提交 PR。[Sphinx 贡献政策](https://www.sphinx-doc.org/en/master/internals/ai-policy.html) · [Robot Framework 贡献说明](https://github.com/robotframework/robotframework/blob/36f85f7ea3c5ba57fb201c181dc6a1e9635a38f7/CONTRIBUTING.rst)
