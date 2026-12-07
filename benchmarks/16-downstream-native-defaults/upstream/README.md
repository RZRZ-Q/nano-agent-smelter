# 两份上游候选的审阅记录

2026-12-04 核对了两张工单的时间线、关联讨论、公开 PR 和上游 `master`。当时两张工单都开放、无人认领，公开记录中未找到正在处理同一需求的 PR。12 月 5 日提交时，两个上游分支仍与 Docker 复验的基线一致。Robot Framework 的 PR 已由 `RZRZ-Q` 发起，Sphinx 已推送到该账号的 fork，供贡献者本人审阅和提交。[原始评测](../README.md)

| 上游工单 | 选用的 Smelter 补丁 | 复验基线 | 交付 |
| --- | --- | --- | --- |
| [Sphinx #13484](https://github.com/sphinx-doc/sphinx/issues/13484) | [自动 verifier 组](../sphinx-13484/verify.patch) | [`456bf30`](https://github.com/sphinx-doc/sphinx/commit/456bf308c6fdf530a7f3e03098462470381bca93) | [审阅远端分支](https://github.com/sphinx-doc/sphinx/compare/master...RZRZ-Q:codex/only-following-target) · [`0b20696` 补丁](sphinx-13484.patch) |
| [Robot Framework #5768](https://github.com/robotframework/robotframework/issues/5768) | [默认 CLI 组](../robot-5768/smelter.patch) | [`36f85f7`](https://github.com/robotframework/robotframework/commit/36f85f7ea3c5ba57fb201c181dc6a1e9635a38f7) | [PR #5883](https://github.com/robotframework/robotframework/pull/5883) · [已提交的正文](robot-5768-pr.md) · [`0a6f3ff` 补丁](robot-5768.patch) |

## Sphinx

工单关联的 #13861 涉及 `only` 内章节的解析。针对该问题的 #14723 已关闭，未合并。在当前 `master` 上，原工单的公开版仍缺少锚点，启用 `devmode` 后锚点落在上一节。[相关工单](https://github.com/sphinx-doc/sphinx/issues/13861) · [已关闭的 PR](https://github.com/sphinx-doc/sphinx/pull/14723)

选中的补丁在 Docutils 传播目标之前调整节点顺序，原例已经通过。扩大到两个连续标签、连续的条件块和 `include` 引入的条件块时，原补丁仍会丢失或错放标签。提交版在指令移出原位置时留下 Docutils 的临时标记，等解析完同级节点后搬回跟随该指令的目标。实际 HTML 中，两种标签配置下的跨页链接都到达 Section 2；指令前原有的标签在条件章节显示时仍指向该章节。[工单复现](../../15-downstream-maintenance/sphinx-13484/reproduce.py) · [HTML 验收](../../15-downstream-maintenance/sphinx-13484/check_html.py)

两个新增上游测试单独放回原代码均失败。完整 pytest 在基线上为 2,394 通过、35 跳过，候选为 2,396 通过、35 跳过。另在 Docutils 0.21.2 和 0.23.1 上分别验证了 HTML 和 23 项相关测试，改动的 Python 文件通过 Ruff，三个相关模块通过 mypy。

**供提交人审阅。** 初始补丁由 Smelter 调用 DeepSeek V4.1 Flash 生成。Codex 调整了 `sphinx/directives/other.py` 和 `sphinx/transforms/__init__.py`，整理了 `tests/roots/test-only-anchor/`、`tests/test_directives/test_directive_only.py` 和 `CHANGES.rst` 中的变更，并执行了复验。这些文件的新增和修改均有 AI 参与。上游要求贡献者理解并能解释提交，亲自撰写 PR 说明、披露工具和生成范围，并由人提交。[Sphinx AI 政策](https://github.com/sphinx-doc/sphinx/blob/456bf308c6fdf530a7f3e03098462470381bca93/doc/internals/ai-policy.rst)

## Robot Framework

René 曾演示列宽拖动。#5777 的早期版本有这项功能，最终合入的两个文件只调整了元数据的排版。工单目前归入 v7.6，维护者希望缩小旧版报告的改动范围。[原演示](https://github.com/robotframework/robotframework/issues/4409#issuecomment-5427869248) · [已合并的实际差异](https://github.com/robotframework/robotframework/pull/5777/files) · [维护者说明](https://github.com/robotframework/robotframework/issues/5768#issuecomment-5449882026)

选中的默认 CLI 补丁能在排序器初始化后绑定拖柄，原有测试主要匹配源码字符串。提交版保留这个初始化顺序，只调整边界两侧可见列的宽度，并用两个 Jasmine 用例测量表格里的实际数据单元格。在真实生成的报告中，Name 列从 226.55 增至 306.55 像素，拖动保持行序，点击排序、隐藏和恢复列均有效。隐藏 Documentation 后向左拖 25 像素，Name 减少 25，Metadata 增加 25，其余六列宽度不变。安装构建出的 wheel 后也复现了相同的拖动效果。[真实浏览器验收](../../15-downstream-maintenance/robot-5768/check_report.cjs)

新增的两个 Jasmine 用例均先失败、后通过。原有页面报告的 30 个失败断言在两边逐条相同，涉及相同的 27 个旧用例。2,456 项 Python 单测和 172 项 Rebot、报告相关验收全部通过。完整的 Linux 验收共 7,161 项，基线与候选在无显示器时都通过 7,152 项，失败的 9 项均依赖屏幕截图。给容器配备 Xvfb 和 scrot 后，两边的截图套件均为 10/10。用户指南已构建并检查生成的 HTML。[逐项结果和环境](verification.json)

两份补丁均可在表中父提交的干净检出上使用 `git apply --index`。在独立的断网 Docker 容器中重新应用交付补丁，得到的 Git tree 与各自通过测试的提交相同。完整提交号、tree、补丁 SHA-256 和复验命令见[验证记录](verification.json)。
