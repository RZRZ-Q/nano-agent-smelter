import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Plugin } from "@smelter/kernel";
import {
  ModelToken,
  type AssistantMessage,
  type ContentBlock,
  type Message,
  type ModelGenerateOptions,
  type ModelLimits,
  type ModelSelection,
  type ModelService,
  type ResponseMetering,
  type StopReason,
  type TokenUsage,
} from "@smelter/core";

export interface TempProjectEnv {
  root: string;
  cwd: string;
  home: string;
  sessionsDir: string;
  scratchDir: string;
  env: Record<string, string>;
  cleanup(): Promise<void>;
}

/** 创建完全隔离的临时工作区，堵死读取宿主 ~/.nano / ~/.smelter / 全局 Git 配置的漏口。 */
export async function tempProject(t?: TestContext, prefix = "smelter-test-"): Promise<TempProjectEnv> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const cwd = join(root, "workspace");
  const home = join(root, "home");
  const sessionsDir = join(home, ".smelter", "sessions");
  const scratchDir = join(root, "scratch");
  await Promise.all([
    mkdir(join(cwd, ".git"), { recursive: true }),
    mkdir(sessionsDir, { recursive: true }),
    mkdir(scratchDir, { recursive: true }),
  ]);
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    SMELTER_HOME: join(home, ".smelter"),
  };
  const cleanup = async () => {
    await rm(root, { recursive: true, force: true });
  };
  t?.after(cleanup);
  return { root, cwd, home, sessionsDir, scratchDir, env, cleanup };
}

export function assistantReply(options: {
  text?: string;
  content?: ContentBlock[];
  stopReason?: StopReason;
  errorMessage?: string;
  provider?: string;
  model?: string;
  usage?: Partial<TokenUsage>;
  metering?: ResponseMetering;
  timestamp?: number;
} = {}): AssistantMessage {
  const content: ContentBlock[] =
    options.content ?? (options.text !== undefined ? [{ type: "text", text: options.text }] : [{ type: "text", text: "ok" }]);
  const usage: TokenUsage = {
    input: options.usage?.input ?? 100,
    output: options.usage?.output ?? 20,
    cacheRead: options.usage?.cacheRead ?? 0,
    cacheWrite: options.usage?.cacheWrite ?? 0,
    totalTokens:
      options.usage?.totalTokens ??
      (options.usage?.input ?? 100) +
        (options.usage?.output ?? 20) +
        (options.usage?.cacheRead ?? 0) +
        (options.usage?.cacheWrite ?? 0),
  };
  const metering: ResponseMetering = options.metering ?? {
    tokens: "reported",
    cache: "reported",
    cost: "explicit-zero",
    totalCost: 0,
    source: "fake-model",
  };
  return {
    role: "assistant",
    content,
    stopReason: options.stopReason ?? "stop",
    ...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
    provider: options.provider ?? "fake",
    model: options.model ?? "fake-model",
    usage,
    metering,
    timestamp: options.timestamp ?? Date.now(),
  };
}

export type FakeTurn =
  | AssistantMessage
  | ((messages: Message[], options: ModelGenerateOptions) => Promise<AssistantMessage> | AssistantMessage);

export interface FakeModelHandle {
  plugin: Plugin;
  service: ModelService;
  calls: { messages: Message[]; options: ModelGenerateOptions }[];
  remaining(): number;
  assertExhausted(): void;
}

export function createFakeModel(
  turns: FakeTurn[],
  config: {
    name?: string;
    selection?: ModelSelection;
    limits?: ModelLimits;
    streamChunks?: number;
  } = {},
): FakeModelHandle {
  const queue = [...turns];
  const calls: { messages: Message[]; options: ModelGenerateOptions }[] = [];
  const selection: ModelSelection = config.selection ?? {
    provider: "fake",
    id: "fake-model",
    thinking: "off",
    role: "lead",
  };
  const limits: ModelLimits = config.limits ?? { contextWindow: 128_000, maxOutputTokens: 4096 };
  const service: ModelService = {
    selection,
    limits,
    async generate(messages, options) {
      options.signal.throwIfAborted();
      const snapshot = structuredClone(messages);
      calls.push({ messages: snapshot, options });
      const next = queue.shift();
      if (!next) {
        throw new Error(`FakeModel 收到预期之外的第 ${calls.length} 次调用`);
      }
      const reply = typeof next === "function" ? await next(snapshot, options) : structuredClone(next);
      options.signal.throwIfAborted();
      for (const block of reply.content) {
        if (block.type === "text" && block.text) {
          const parts = config.streamChunks && config.streamChunks > 1 ? Math.min(config.streamChunks, block.text.length) : 1;
          const step = Math.ceil(block.text.length / parts);
          for (let i = 0; i < block.text.length; i += step) {
            options.signal.throwIfAborted();
            await options.onText(block.text.slice(i, i + step));
          }
        }
      }
      return reply;
    },
  };
  const plugin: Plugin = {
    name: config.name ?? "model-fake",
    requires: [],
    setup(ctx) {
      ctx.provide(ModelToken, service);
    },
  };
  return {
    plugin,
    service,
    calls,
    remaining: () => queue.length,
    assertExhausted() {
      if (queue.length > 0) {
        throw new Error(`FakeModel 还有 ${queue.length} 个未消费的预期响应`);
      }
    },
  };
}

export interface MockHttpRoute {
  method?: string;
  url: string | RegExp;
  handle(input: { url: string; method: string; headers: Headers; body: string | null; signal?: AbortSignal }): Promise<Response> | Response;
}

export function createMockFetch(routes: MockHttpRoute[]) {
  const queue = [...routes];
  const requests: { url: string; method: string; body: string | null }[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : null;
    requests.push({ url, method, body });
    const index = queue.findIndex((route) => {
      if (route.method && route.method.toUpperCase() !== method) return false;
      return typeof route.url === "string" ? route.url === url : route.url.test(url);
    });
    if (index < 0) {
      throw new Error(`MockFetch 拒绝未登记请求：${method} ${url}`);
    }
    const [matched] = queue.splice(index, 1);
    return await matched.handle({ url, method, headers, body, signal: init?.signal ?? undefined });
  };
  return {
    fetch: mockFetch,
    requests,
    remaining: () => queue.length,
    assertExhausted() {
      if (queue.length > 0) {
        throw new Error(`MockFetch 还有 ${queue.length} 个未消费的路由`);
      }
    },
  };
}
