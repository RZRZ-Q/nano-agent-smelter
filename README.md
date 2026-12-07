# nano-agent-smelter

[简体中文](README.zh-CN.md)

A white-box, plugin-equal agent harness built to be read at nanoGPT scale. It combines Pi-style context composition with a DSH-style kernel that gives built-in and external plugins the same dependency, setup, and teardown contract. Packs provide Super Agent workflows, a Personal Agent, structured judgment and model routing, CaMeL-inspired policy checks, bounded evolution, MCP tools, and browser capabilities.

## Architecture

```text
apps/                           CLI · Gateway · Inspect
  ↓
packs/                          Capabilities and policy
  ↓
packages/{core,models,resources,tools}
  ↓
packages/kernel                 Plugin lifecycle
```

An app can compose any lower layer. `Session` is the runtime service. The Session Log is an append-only write-ahead log (`SessionLog` and `SessionRecord` in TypeScript). A Transcript presents the conversation for readers, and a trajectory exports it for training pipelines.

| Layer | Owns | Dependency boundary |
| --- | --- | --- |
| [Kernel](packages/kernel) | 175 lines for ordered startup, `whenReady` groups that install as their required tokens become available, and reverse-order teardown | Zero runtime dependencies. No model, session, or tool types. |
| [Runtime](packages) | `core` defines shared contracts, the Session Log, and the loop. `models`, `resources`, and `tools` implement provider adapters, resource loading, and tool execution. | `core` uses the kernel and owns the contracts that runtime implementations and packs consume. |
| [Packs](packs) | [Super Agent](packs/super-agent), [Personal Agent](packs/personal), [structured judgment and model routing](packs/judge-router), [execution environments and policy](packs/sandbox-security), [bounded evolution](packs/evolution), [MCP and browser](packs/ecosystem) | Compose public runtime services and hooks. Each pack owns its policy and plugin events. |
| [Apps](apps) | Terminal UI and CLI, HTTP Gateway, read-only session inspector | Choose which services and packs to load. |

Context has three regions: the static prefix, committed messages, and tail observations. Compaction changes the active projection while preserving the raw history. The loop persists each request before calling a model, each assistant response before running its tools, and each tool result before continuing. A configured root-task budget covers participating nested calls. Reported tokens, billed costs, estimates, explicit zero rates, and unknown values keep their own accounting.

Tools can run in three execution environments. Host uses host permissions. Git Worktree provides a separate Git checkout and runs its shell with host permissions. Docker isolates operations performed through the `ExecutionEnvironment` interface in a container.

## Quick start

Use Node.js 22.19+ and Python 3.10+. The Python bridge uses only the standard library.

```sh
npm ci
npm run build
npm test
npm run test:python
```

The test suites make zero external model API calls. The Python suite uses the compiled TypeScript implementation as its accounting oracle.

### CLI with a model

Set the model-ID variables to IDs served by the endpoints you use. Export `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, or `ANTHROPIC_API_KEY` for the relevant hosted endpoint. These CLI commands send real model requests.

```sh
node apps/cli/dist/main.js --provider openai-compat --model "$OPENAI_MODEL" --session session.jsonl --prompt "List the top-level modules."
node apps/cli/dist/main.js --provider deepseek --model "$DEEPSEEK_MODEL" --prompt "Summarize this repository."
node apps/cli/dist/main.js --provider vllm --model "$VLLM_MODEL" --prompt "List the top-level modules."
node apps/cli/dist/main.js --provider openai-compat --base-url http://127.0.0.1:11434/v1 --model "$OLLAMA_MODEL" --prompt "List the top-level modules."
node apps/cli/dist/main.js --provider anthropic-compat --model "$ANTHROPIC_MODEL" --prompt "Summarize this repository."
```

The CLI defaults to `openai-compat`. The vLLM preset uses `http://127.0.0.1:8000/v1`. Ollama uses its OpenAI-compatible endpoint. For another compatible server, supply `--base-url` and, if needed, `--api-key-env` with the environment variable name.

Tool approval is off by default for new CLI sessions. With `--approval <deny|checkpoint>`, both modes allow tools the host recognizes as read-only. MCP servers’ read-only hints require explicit trust. `deny` blocks other tools and `checkpoint` pauses them for approval. `--max-requests <N>` caps model requests per run, including compaction. Load plugins with `-e/--extension` (or `--plugin`) and replace built-ins with `--replace model-registry=./model.mjs#factory`, for example.

The CLI defaults to `concurrentExecutorPlugin`, which runs concurrency-safe, read-only tools in parallel and treats writes as serial barriers. Use `--replace executor=...` to swap it. Interactive sessions include `/fork` and `/handoff`. The TUI renders active-context history on resume. During generation in `--plain` interactive mode, one `Ctrl-C` cancels the current turn and returns to the prompt. [CLI composition](apps/cli/src/composition.ts) · [CLI interaction](apps/cli/src/cli.ts)

Put project skills in `.agents/skills` or `.smelter/skills`. The loader validates the `name` field and currently accepts a different parent directory name, while the Agent Skills specification requires a match. [Agent Skills specification](https://agentskills.io/specification)

### Gateway and session inspector

Run these in separate terminals from the repository root. Open the `smelter-gateway` console at `http://127.0.0.1:3000/` and the session inspector at `http://127.0.0.1:3100/`.

```sh
node apps/gateway/dist/main.js --host 127.0.0.1 --port 3000 --provider vllm --model "$VLLM_MODEL"
node apps/inspect/dist/main.js benchmarks/01-prefix-cache-delivery/stable-prefix.jsonl --port 3100
```

Gateway defaults to the loopback `vllm` preset and `checkpoint` approval. The gateway session ID is the route parameter and the log filename stem. The Session Log generates a separate UUID in `header.sessionId`.

`smelter-inspect` accepts a Session Log file or directory. Pass `--json` with one file to print its analysis without starting a server. Binding to a non-loopback address requires `--allow-non-loopback` and an `--auth-token <token>` made up of visible ASCII characters. HTTP is unencrypted. Use an HTTPS reverse proxy or encrypted tunnel for access across a network. When configured, the token is required as `Authorization: Bearer <token>` on `/api` and `/api/*`. The server rejects `Sec-Fetch-Site: cross-site` and `same-site` requests. [Inspect server](apps/inspect/src/server.ts)

### Python reader and bridges

```sh
python3 bridges/python/session_log.py session.jsonl
python3 bridges/python/session_log.py session.jsonl --usage
python3 bridges/python/session_log.py session.jsonl --trajectories
python3 bridges/python/session_log.py session.jsonl --request-trajectories
```

The Python reader handles v1, v2 (`source-report-v1`), v3, and v4 logs without a write lock. `read_session_log` reads a file, and `parse_session_log` parses text. The reader resolves v4 requests from blobs and projects active context. `--trajectories` (`export_trajectories` in Python) exports one ChatML-style trajectory per run from the first lead request's system message and committed messages for offline analysis or SFT preprocessing; it omits per-request tail observations, tool declarations, and rollout token IDs, so constructing exact verl token-in/token-out `AgentLoopOutput` records requires original rollout token IDs rather than re-tokenizing exported JSON. In Python, `include_aux=True` includes auxiliary calls and their metering. `--usage` matches the TypeScript field names, and each trajectory provides aggregate token counts under `usage.totals`. The cache hit ratio uses cache-read tokens divided by the sum of uncached, cache-read, and cache-write input tokens. Only responses with a known cache breakdown contribute to this ratio. Responses without a breakdown still contribute their known token counts. An explicit zero hit count with a known, nonzero denominator yields 0%. [Python reader](bridges/python/session_log.py)

Add the MCP stdio template to an app composition that supplies `ToolsToken`. To try it in the CLI, save this as `python-mcp.mjs` at the repository root and append `--extension ./python-mcp.mjs` to a CLI command above. The read-only tools accept a numeric list (`stats_summary`) and an arithmetic expression (`eval_expression`). For the example below, use `mcp__python__stats_summary,mcp__python__eval_expression` with `--tools`. With `discovery: "deferred"`, use `mcp_list_tools,mcp_call` instead. [MCP stdio template](bridges/python/examples/mcp_server_template.py)

```ts
import { mcpClientPlugin } from "@smelter/pack-ecosystem";

export default mcpClientPlugin({
  servers: [{
    name: "python",
    transport: "stdio",
    command: "python3",
    args: ["bridges/python/examples/mcp_server_template.py"],
    allowTools: ["stats_summary", "eval_expression"],
  }],
});
```

Start the HTTP Judge template on loopback and add the plugin below to your composition. [HTTP Judge template](bridges/python/examples/local_http_judge.py)

```sh
python3 bridges/python/examples/local_http_judge.py --port 8765
```

```ts
import { httpJudgePlugin } from "@smelter/pack-judge-router";

const judge = httpJudgePlugin({
  protocol: "local-http",
  authMode: "none",
  url: "http://127.0.0.1:8765/judge",
  explicitZero: true,
});
```

The default endpoint uses a deterministic rule without a model call. `create_server(judge=...)` accepts a model-backed callback with the same wire contract. Configure its metering and output limit for that backend. The 25 ms target applies to a local structured judgment request, with latency dependent on the backend and workload.

## What the experiments showed

On two upstream issues in Sphinx and Robot Framework, each run used DeepSeek V4.1 Flash with a 40-request budget. Seven of eight patches passed an independent check of the reported behavior. Five also supplied a regression test that failed on the original code and passed with the patch. All four Smelter runs (default CLI and automatic verifier on each issue) met both criteria. [Downstream results and patches](benchmarks/16-downstream-native-defaults/README.md)

On the two-module repair, Smelter, DSH, and Pi used 26, 25, and 35 requests respectively with their native settings. Each final patch passed all 41 independent checks. [DSH and Pi runs](benchmarks/11-native-defaults/README.md) · [Smelter run and configuration comparisons](benchmarks/12-configuration-attribution/README.md)

All six capability packs ran in Docker. Five passed their scenario checks. Evolution completed candidate selection and held-out evaluation, where its candidate delivered two of three files correctly and the baseline delivered all three. [Capability pack results](benchmarks/14-live-capability-packs/README.md)

Follow-up live benchmarks verified proactive routines and event triage across restarts (25 calls, all checks passed), paired narrow-decision judging of live Jev (`typesafe/jev-1.14-20261014`) vs DeepSeek Flash (20/20 each; Jev −67.75% cost, −39.7% p95 latency, exact `api-reported` root ledger reconciliation), and paired Meta-RSI (`fixed-improver` improved external blind accuracy from 11/20 to 14/20 after generation-1 rejection feedback, while the non-regression gate intercepted a flawed generation-1 meta-policy in `self-modifying` and kept baseline 11/20 without regression). [Proactive routines & triage](benchmarks/17-proactive-routines-triage/README.md) · [Jev vs DeepSeek Judge](benchmarks/18-jev-vs-deepseek-judge/README.md) · [Meta-RSI paired run](benchmarks/19-meta-rsi-paired/README.md) · [Experiment index](benchmarks/README.md)

## Architecture & Audit Docs

- [Agent Harness engineering in 12 lessons (ZH)](docs/learn/README.md)
- [Pi and Smelter: shared conventions, trade-offs, and added capabilities (ZH)](docs/vs-pi.md)
- [Architecture Panorama & Codebase Tour (ZH)](docs/architecture-panorama.md)
- [v2 Smelter Architecture RFC (ZH)](docs/v2-rfc.md)
- [v1 Deep Audit, Bug Closure & Verification Ledger (ZH)](docs/v1-audit-and-closure.md)
- [2026-12-07 Optimization Roadmap (ZH)](docs/2026-12-07-optimization-roadmap.md)

## License

[MIT](LICENSE). See [Third-Party Notices](THIRD_PARTY_NOTICES.md) for Pi packages, YAML parsing, and the bundled browser subset.
