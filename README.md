# nano-agent-smelter

[简体中文](README.zh-CN.md)

A white-box, plugin-equal agent harness built to be read at nanoGPT scale. It combines Pi-style context composition with a DSH-style kernel that gives built-in and external plugins the same dependency, setup, and teardown contract. Compose Super Agent workflows, a Personal Agent, narrow Jev/Laya decisions, CaMeL policy checks, bounded evolution, MCP tools, and browser capabilities as packs. Follow what the agent committed in the web inspector or read the same journal from Python.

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

An app can compose any lower layer. The Python bridge consumes the persisted journal alongside this stack.

| Layer | Owns | Dependency boundary |
| --- | --- | --- |
| [Kernel](packages/kernel) | About 150 lines for `Token`, `Plugin`, `requires`, `provide`, `defer`, `boot`, and `close` | Zero runtime dependencies. No model, session, or tool types. |
| [Runtime](packages) | `core` defines shared contracts, journaling and the loop. `models`, `resources`, and `tools` implement provider adapters, resource loading, and tool execution. | `core` uses the kernel and owns the contracts that runtime implementations and packs consume. |
| [Packs](packs) | [Super Agent](packs/super-agent), [Personal Agent](packs/personal), [Jev/Laya](packs/judge-router), [CaMeL and sandboxing](packs/sandbox-security), [bounded evolution](packs/evolution), [MCP and browser](packs/ecosystem) | Compose public runtime services and hooks. Each pack owns its policy and plugin events. |
| [Apps](apps) | Terminal UI and CLI, HTTP Gateway, read-only web inspector | Choose which services and packs to load. |

Context has three regions: a static prefix, immutable committed history, and dynamic observations at the tail. Compaction changes the active projection while preserving the raw history. The loop persists each request before calling a model, each assistant response before running its tools, and each tool result before continuing. A configured root-task budget covers participating nested calls. Reported tokens, billed costs, estimates, explicit zero rates, and unknown values keep their own accounting.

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

The vLLM preset uses `http://127.0.0.1:8000/v1`. Ollama uses its OpenAI-compatible endpoint. For another compatible server, supply `--base-url` and, if needed, `--api-key-env` with the environment variable name. Run the CLI with `--help` for resume, plugin, and limit options.

### Gateway and web inspector

Run these in separate terminals from the repository root. Open the Gateway console at `http://127.0.0.1:3000/` and Inspect at `http://127.0.0.1:3100/`.

```sh
node apps/gateway/dist/main.js --host 127.0.0.1 --port 3000 --provider vllm --model "$VLLM_MODEL"
node apps/inspect/dist/main.js benchmarks/01-prefix-cache-delivery/stable-prefix.jsonl --port 3100
```

`smelter-inspect` accepts a journal or directory. Pass `--json` with one journal to print its analysis without starting a server.

### Python reader and bridges

```sh
python3 bridges/python/nano_journal.py session.jsonl
python3 bridges/python/nano_journal.py session.jsonl --usage
python3 bridges/python/nano_journal.py session.jsonl --verl
```

The [reader](bridges/python/nano_journal.py) handles v1, v2 (`source-report-v1`), v3, and v4 journals without a write lock. It resolves v4 requests from blobs, projects active context, and exports one ChatML-style trajectory per run for preprocessing with verl, SFT, or RL pipelines. In Python, `include_aux=True` includes auxiliary calls and their metering. `--usage` matches the TypeScript field names, and each trajectory also provides aggregate token counts under `usage.totals`. The exported cache hit ratio uses reported cache-read tokens divided by the sum of uncached, cache-read, and cache-write input tokens.

Add the [MCP stdio template](bridges/python/examples/mcp_server_template.py) to an app composition that supplies `ToolsToken`. To try it in the CLI, save this as `python-mcp.mjs` at the repository root and append `--plugin ./python-mcp.mjs` to a CLI command above. The read-only tools accept a numeric list (`stats_summary`) and an arithmetic expression (`eval_expression`).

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

Start the loopback [HTTP Judge template](bridges/python/examples/http_judge_25ms_template.py) and add the plugin below to your composition.

```sh
python3 bridges/python/examples/http_judge_25ms_template.py --port 8765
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

The default endpoint uses a deterministic rule without a model call. `create_server(judge=...)` accepts a model-backed callback with the same wire contract. Configure its metering and output limit for that backend. The 25 ms in the template name is a latency target.

## What the experiments showed

| Experiment | Observation | Delivery boundary |
| --- | --- | --- |
| [Prefix cache and delivery](benchmarks/01-prefix-cache-delivery/) | Hit rate rose from 29.63% to 97.64% in one comparison with 80 requests per arm. | Both arms scored `Q=0`. Better cache reuse improves attempt economics. The delivery gate still required working tools and independent verification. |
| [Jev cost and delivery](benchmarks/02-jev-cost-vs-delivery/) | Narrow decisions reduced end-to-end cost by about 16% to 53% across specific paired comparisons with different baselines and sample sizes. | One wider comparison delivered 5/6 with Jev and 6/6 with Luna. The missed task lacked in-run source evidence. |
| [Bounded evolution](benchmarks/03-bounded-evolution-anti-hype/) | In N3, the next generation consumed all 2,483 bytes of the prior strategy. | A regex rejected valid wording and affected subsequent feedback. Use independent dual evaluation and programmatic delivery checks to verify inheritance and quality separately. |

Each directory documents what the sample can reproduce and which numbers came from the historical comparison.

## Architecture & Audit Docs

- [Agent Harness engineering in 12 lessons (ZH)](docs/learn/README.md)
- [Pi and Smelter: shared conventions, trade-offs, and added capabilities (ZH)](docs/vs-pi.md)
- [Architecture Panorama & Codebase Tour (ZH)](docs/architecture-panorama.md)
- [v2 Smelter Architecture RFC (ZH)](docs/v2-rfc.md)
- [v1 Deep Audit, Bug Closure & Verification Ledger (ZH)](docs/v1-audit-and-closure.md)

## License

[MIT](LICENSE). See [Third-Party Notices](THIRD_PARTY_NOTICES.md) for Pi packages, YAML parsing, and the bundled browser subset.
