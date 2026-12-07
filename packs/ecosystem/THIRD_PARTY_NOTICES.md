# 第三方源码与许可证

## mu 固定浏览子集

来源：[qybaihe/mu](https://github.com/qybaihe/mu/tree/47c51b0c68f622e9953b7f501d165fe474eec588)，提交 `47c51b0c68f622e9953b7f501d165fe474eec588`。

`mu/` 保存 23 个上游 TypeScript 文件及两个本地导出/常量文件，`lib/mu/` 是它们的编译产物。writer 提示原样提取。本地补丁分别调整导航等待和 macOS 无头 Chrome 的钥匙串选择。[来源与哈希](mu/SOURCE.json) · [导航等待补丁](mu/navigation-wait.patch) · [macOS 钥匙串补丁](mu/macos-headless-keychain.patch)

mu 原始 MIT 许可证完整保留在 [mu/LICENSE](mu/LICENSE)。以下保留该浏览子集对应的上游第三方通知；运行依赖 undici 由插件包单独声明，其许可证随依赖保留。

## browser-use/jev-ultrafast

https://github.com/browser-use/jev-ultrafast

KYRN's built-in browser is a TypeScript port of the ideas in jev-ultrafast. The
in-page snapshot script in `src/browser/snapshot.ts` is adapted from its
`snapshot.js`. The step design in `src/decisions/browser-step.ts` (one judge
request per step with an operation choice plus one target choice per available
operation, goal-level rules, a small text model only for typed values) and the
freshness guards in `src/browser/session.ts` follow its `questions.py`,
`agent.py` and `browser.py`.

MIT License

Copyright (c) 2026 Browser Use

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
