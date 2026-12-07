# 用真实 Git 基线和完整工单重跑 Sphinx 与 Robot Framework

2026-12-04，同一官方 DeepSeek V4.1 Flash，每组最多 40 次上游请求。八份最终补丁在新建的断网 Docker 容器中重新应用，七份通过用户场景，五份同时交付了能在原代码上报错、在修复后通过的上游回归测试。上一轮按实际交付复核的结果是 2/8。两轮之间同时改了评测输入和 Smelter 配置，各项改动的单独贡献仍待区分。[上一轮复核](../15-downstream-maintenance/README.md) · [逐组验收](results.json)

| 宿主 | Sphinx #13484 | Robot Framework #5768 |
| --- | --- | --- |
| Smelter 默认 CLI | 31 次。两种构建和跨页链接通过，22 项相关测试通过 | 33 次。拖动后数据列宽从 226.55 增至 306.56 像素，24 项 HTML 单测通过 |
| Smelter 加自动 verifier | 39 次。两种构建和跨页链接通过，23 项相关测试通过 | 38 次。列宽增至 308.44 像素，25 项 HTML 单测通过 |
| Pi 1.0.2 | 38 次。两种构建和跨页链接通过，23 项相关测试通过 | 40 次。列宽增至 311.64 像素，排序和显隐通过。额外浏览器脚本写在容器临时目录，交付补丁里只有源码 |
| DSH 0.2.1-alpha.1 | 40 次。两种构建和跨页链接通过，21 项既有测试通过。交付的独立脚本与题面公开复现逐字节相同，补丁另外包含临时构建文件 | 40 次。拖柄可见且能被鼠标命中，列宽仍为 226.55 像素。第 40 次写完 CSS 后额度用尽 |

Sphinx 的独立验收分别构建公开版和 `devmode` 版，检查本页显式锚点、另一页指向该锚点的链接，以及条件章节的显示状态。原提交的公开版缺少锚点，内部版把锚点放到了上一节。三个宿主提交的新测试单独放回原代码时，分别有 1、2、2 项失败，合入各自的产品修改后均通过。[独立验收程序](../15-downstream-maintenance/sphinx-13484/check_html.py) · [三组回归及测试结果](results.json)

Robot 在真实生成的报告中测量数据单元格，还检查拖动保持原行序、点击表头排序及列的隐藏与恢复。两份 Smelter 补丁分别新增 6、7 个通过的单测，检查生成的 HTML、JS 和 CSS。将这些测试单独放回原代码，分别有 4、6 项报错或断言失败。四组的 81 项 reporting 单测均通过。上游 Jasmine 页在原提交和四份交付上都有 94 项中的相同 30 项失败，已逐项比对失败名称和错误信息。[浏览器验收程序](../15-downstream-maintenance/robot-5768/check_report.cjs) · [两组单测和浏览器结果](results.json)

DSH 的 Robot 补丁在排序器初始化前绑定拖柄事件。对最终报告实测时，鼠标命中了拖柄，元素上的 jQuery 事件列表为空，按下后拖动状态也未启动。在同一报告完成初始化后，单独在页面内重新调用候选代码自己的绑定函数，列宽由 226.55 增至 306.55 像素，排序和显隐均通过。计分使用模型原样交付的文件。[DSH 补丁](robot-5768/dsh.patch) · [两次浏览器观测](results.json)

## 评测输入与 Git 交付

四个宿主各获一套独立工作区。同一题收到字节一致的提示词，含上游工单原文，公开复现都在 `/opt/bench/reproduce.py`。Sphinx 题保留原例中位于 `only` 前的普通同级章节。Robot 题附带工单引用的原评论、截图与视频，离线副本的 SHA-256 记入协议。独立评分脚本只挂进验收容器。[Sphinx 题面与指纹](sphinx-13484/protocol.json) · [Robot 题面与指纹](robot-5768/protocol.json) · [演示原评论](https://github.com/robotframework/robotframework/issues/4409#issuecomment-5427869248)

| 题目 | 上游 commit | Git tree |
| --- | --- | --- |
| Sphinx | `83b12d758bb27b8eb1f56fcf7f3d5258259f0d3e` | `8e604a749c7746d7f019fdfac600cba3dd024153` |
| Robot Framework | `36f85f7ea3c5ba57fb201c181dc6a1e9635a38f7` | `073c9e47fadea44cc533897ade755f0e823bca83` |

启动前检查 `HEAD`、tree 和干净工作树。Sphinx 两份刻意使用非 UTF-8 字节的编码测试样本通过本地 Git 属性直接签出原始 blob。Robot 的报告模板、日志模板和黄金 XML 均保留上游跟踪状态。结束时用独立索引从原提交导出完整补丁，评分端在新工作区执行 `git apply --index`，要求 `git write-tree` 等于模型交付时记录的 tree。八组全部相等。另用上轮的 Robot 恢复补丁验证过，导出保留了受跟踪的模板，忽略新生成的同名报告。[签出](checkout.sh) · [导出](export.sh) · [八组交付指纹](results.json)

若从公开上游重新准备输入，可将相应协议的 `upstream`、`revision` 和 `tree` 作为以下变量。在空目录生成只含指定提交历史的输入，然后用本目录的 `checkout.sh` 在新的空工作区签出。

```sh
git init --bare upstream.git
git -C upstream.git fetch --depth=1 "$upstream" "$revision"
git -C upstream.git update-ref refs/heads/upstream "$revision"
git -C upstream.git symbolic-ref HEAD refs/heads/upstream
test "$(git -C upstream.git rev-parse 'HEAD^{tree}')" = "$tree"
tar -czf source.git.tgz -C upstream.git .
```

## 模型参数、预算与自动验收

Smelter 对 `deepseek-flash` 和 `deepseek-v4-pro` 采用 1,000,000 上下文。默认思考模式单次输出 65,536，关闭思考时 8,192，显式请求 API 的 `max` 强度时 131,072。CLI 的显式上限继续生效。本轮保持 DeepSeek 默认思考设置，预算从 CLI 实际选定的模型读取输出预留。四组 Smelter 共 141 次请求，逐次对照的预留、出站上限均为 65,536，全部结算，5 次实际生成超过旧上限 4,096，峰值 9,328。[CLI 配置](../../apps/cli/src/config.ts) · [本轮预算](budget.mjs) · [DeepSeek API 缺省值](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/) · [官方窗口规格](https://api-docs.deepseek.com/quick_start/pricing/)

两种上游宿主使用同一镜像内的原生发行版。Pi 仅选择自带的 `deepseek/deepseek-flash` 模型并把端点指向计量代理。DSH 使用内置 headless profile 和默认模型。两者的默认窗口均为 1,000,000，Pi 实际发送 384,000 的输出上限，DSH 工作请求发送 256,000，每题另有一次输出上限 64 的会话标题请求，计入 40 次。Pi 的 Robot 轮和 DSH 的两轮均用满 40 次，代理拦下了各自的第 41 次尝试。[逐请求记录](requests.jsonl) · [镜像与进程退出状态](results.json)

verifier 继续使用上一轮的收尾钩子。两组各自对最终版本执行一次公开复现并记录通过，两份回执指纹也分别与断网回放的最终文件相符。两组均未发起 verifier 子模型请求。四组 Smelter 均正常完成，本轮实际触发压缩 0 次。[原验收扩展](../15-downstream-maintenance/verifier.mjs) · [回执与文件指纹](results.json)

计量代理共向官方端点转发 299 次调用，全部返回使用量。按与上轮相同的每百万 token 费率估算为 0.466011816 美元。输入未命中、命中、输出的单价分别为 0.30、0.006、1.20 美元。Smelter 账本继续沿用每组 1 美元的原上限，四组均有余量。源码快照包含当时工作树中的变更。宿主和 Chromium 均在带 init 的 Docker 容器中运行，交付行为使用单独的断网容器复验。[逐请求计量](requests.jsonl) · [源码指纹](smelter-snapshot.json)

评测结束后，从两个任务各选了一份 Smelter 的交付，在上游当时的 `master` 上整理并复验。工单状态、关联 PR、补丁和上游测试结果见[上游候选的审阅记录](upstream/README.md)。
