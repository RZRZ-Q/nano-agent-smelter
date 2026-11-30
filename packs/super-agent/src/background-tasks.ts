import { randomUUID } from "node:crypto";
import { token, type Awaitable, type Plugin } from "@smelter/kernel";
import { ToolsToken } from "@smelter/core";

export interface BackgroundTask {
  id: string;
  name: string;
  status: "running" | "cancelling" | "completed" | "cancelled" | "failed";
  startedAt: number;
  endedAt?: number;
  error?: string;
}

export interface BackgroundTasks {
  start(name: string, fn: (signal: AbortSignal) => Awaitable<unknown>): BackgroundTask;
  list(): BackgroundTask[];
  get(id: string): BackgroundTask | undefined;
  cancel(id: string): boolean;
  awaitAll(): Promise<void>;
}

export const BackgroundTasksToken = token<BackgroundTasks>("BackgroundTasks");

export function backgroundTasksPlugin({ maxTasks = 4 }: { maxTasks?: number } = {}): Plugin {
  if (!Number.isSafeInteger(maxTasks) || maxTasks < 1) throw new RangeError("后台任务上限必须为正整数");
  return {
    name: "background-tasks",
    requires: [ToolsToken],
    setup(ctx) {
      const tasks = new Map<string, BackgroundTask>();
      const active = new Map<string, { controller: AbortController; done: Promise<void> }>();
      let closed = false;

      const service: BackgroundTasks = {
        start(name, fn) {
          if (closed) throw new Error("后台任务服务已关闭");
          if (!name.trim()) throw new Error("后台任务名称不能为空");
          if (active.size >= maxTasks) throw new Error(`后台任务已达并发上限：${maxTasks}`);
          const task: BackgroundTask = { id: randomUUID(), name, status: "running", startedAt: Date.now() };
          const controller = new AbortController();
          const { signal } = controller;
          const done = Promise.resolve().then(async () => {
            try {
              signal.throwIfAborted();
              await fn(signal);
              task.status = signal.aborted ? "cancelled" : "completed";
            } catch (error) {
              task.status = signal.aborted ? "cancelled" : "failed";
              if (!signal.aborted) task.error = error instanceof Error ? error.message : String(error);
            } finally {
              task.endedAt = Date.now();
              active.delete(task.id);
            }
          });
          tasks.set(task.id, task);
          active.set(task.id, { controller, done });
          return { ...task };
        },
        list() { return Array.from(tasks.values(), (task) => ({ ...task })); },
        get(id) {
          const task = tasks.get(id);
          return task && { ...task };
        },
        cancel(id) {
          const task = tasks.get(id);
          if (task?.status !== "running") return false;
          task.status = "cancelling";
          active.get(id)!.controller.abort(new Error("后台任务已取消"));
          return true;
        },
        async awaitAll() {
          await Promise.all(Array.from(active.values(), ({ done }) => done));
        },
      };

      const tools = ctx.get(ToolsToken);
      const id = { type: "string", minLength: 1 };
      ctx.defer(tools.register(ctx.name, {
        schema: {
          name: "bg_status", description: "查看一个后台任务或列出所有后台任务",
          parameters: { type: "object", properties: { id }, additionalProperties: false },
        },
        effects: { readOnly: true, concurrencySafe: true },
        async execute(args) {
          const { id } = args as { id?: string };
          const status = id === undefined ? service.list() : service.get(id);
          return status === undefined
            ? { content: [{ type: "text", text: `未找到后台任务：${id}` }], isError: true }
            : { content: [{ type: "text", text: JSON.stringify(status) }] };
        },
      }));
      ctx.defer(tools.register(ctx.name, {
        schema: {
          name: "bg_cancel", description: "请求取消指定的后台任务",
          parameters: { type: "object", properties: { id }, required: ["id"], additionalProperties: false },
        },
        effects: { readOnly: false, concurrencySafe: false },
        async execute(args) {
          const { id } = args as { id: string };
          const cancelled = service.cancel(id);
          return {
            content: [{ type: "text", text: cancelled ? `已请求取消后台任务：${id}` : `没有可取消的后台任务：${id}` }],
            isError: !cancelled,
          };
        },
      }));
      ctx.provide(BackgroundTasksToken, service);
      return async () => {
        closed = true;
        for (const id of active.keys()) service.cancel(id);
        await service.awaitAll();
      };
    },
  };
}
