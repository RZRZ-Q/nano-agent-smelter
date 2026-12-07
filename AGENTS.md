# AGENTS.md — `nano-agent-smelter`

本仓库是 **nano-agent-smelter**（白盒插件平权 Agent Harness 熔炉）的统一 Monorepo。所有贡献与重构遵循以下硬约束：

## 架构铁律
1. **微内核零领域污染**：`packages/kernel` 只负责插件依赖、安装和回收。`boot` 保留固定步骤顺序，`whenReady` 组按实际已提供的 Token 安装。内核禁止引入外部依赖或业务、模型、会话类型。
2. **核心一下午读穿**：`packages/{core,models,resources,tools}` 只承载通用协议与标准运行时；Super Agent、Personal Agent、Jev/Laya、CaMeL、Sandbox、Evolution/RSI、MCP/Browser 全部位于 `packs/*`，严禁反向泄漏进核心合同或中央解析器。
3. **KV Prefix Cache 不可变纪律**：上下文严格分三区（静态前缀 / 不可变已提交历史 / 尾部动态观察），运行期插件只允许贡献尾部动态区或经显式压缩边界投影，禁止静默篡改 `systemPrompt` 或历史前缀。
4. **三提交边界与诚实计量**：`request` 落盘后再调用模型，`assistant` 落盘后再执行工具，`toolResult` 逐条落盘后再推进；token 与费用独立判定是否已知，缺省 0 永不冒充免费，所有嵌套子调用（Subagent/Compact/Judge/Router/Browser/Evolution）强制经统一根任务 `BudgetLedger`。
5. **零 API CPU 门禁**：默认 `npm test` 与 `npm run test:python` 严禁发起真实外部模型 API 请求；所有测试必须显式隔离临时 cwd/home/git 配置。
6. **开源纯净红线**：仓库内禁止提交任何明文凭据、绝对个人主目录路径或私有业务信息；每次变更必须通过 `npm run check:boundaries`。

常规宿主对照沿用对应发布版的默认或官方推荐设置，统一题目、模型、根请求预算和独立验收。主动缩窗、限制输出、改变推理或工具集的轮次单列为专项实验。[实验索引](benchmarks/README.md) · [配置与验收失误复盘](docs/2026-12-03-harness-evaluation-postmortem.md) · [优化升级路线图](docs/2026-12-07-optimization-roadmap.md)

## 代码风格
- Node.js ≥ 22.19.0、TypeScript 严格模式、原生 ESM（`.js` 相对导入后缀）。
- 两空格缩进、双引号、分号；遵循 `ponytail` 原则：用最小完整代码解决问题，拒绝无消费方的过度抽象。
- 交流与文档默认简体中文；代码标识、路径、命令与错误码保持原样。
