export type Awaitable<T> = T | Promise<T>;
export type Dispose = () => Awaitable<void>;

export interface Token<T> {
  readonly key: symbol;
  readonly name: string;
  readonly _type?: T;
}

export interface PluginContext {
  readonly name: string;
  readonly signal: AbortSignal;
  get<T>(token: Token<T>): T;
  provide<T>(token: Token<T>, value: NoInfer<T>): void;
  defer(cleanup: Dispose): void;
}

export interface Plugin {
  readonly name: string;
  readonly requires: readonly Token<unknown>[];
  setup(ctx: PluginContext): Awaitable<void | Dispose>;
}

export interface App {
  get<T>(token: Token<T>): T;
  has(token: Token<unknown>): boolean;
  close(): Promise<void>;
}

export interface BootOptions {
  signal?: AbortSignal;
}

export function token<T>(name: string): Token<T> {
  return { key: Symbol(name), name };
}

/** 普通列表严格按序安装；组内插件从此位置起，在依赖就绪时插入。 */
export type BootEntry = Plugin | { readonly whenReady: readonly Plugin[] };

export async function boot(plugins: readonly BootEntry[], options: BootOptions = {}): Promise<App> {
  const signal = options.signal ?? new AbortController().signal;
  const services = new Map<symbol, unknown>();
  const names = new Set<string>();
  const scopes: { keys: symbol[]; cleanups: Dispose[] }[] = [];

  function get<T>(service: Token<T>): T {
    if (!services.has(service.key)) {
      throw new Error(`服务未安装：${service.name}`);
    }
    return services.get(service.key) as T;
  }

  function has(service: Token<unknown>): boolean {
    return services.has(service.key);
  }

  function* installationOrder(): Generator<Plugin> {
    const waiting: Plugin[] = [];
    function* ready(): Generator<Plugin> {
      for (;;) {
        const index = waiting.findIndex(plugin => plugin.requires.every(has));
        if (index < 0) return;
        yield waiting.splice(index, 1)[0];
      }
    }
    for (const entry of plugins) {
      if ("whenReady" in entry) waiting.push(...entry.whenReady);
      else {
        yield* ready();
        yield entry;
      }
    }
    yield* ready();
    if (waiting.length) throw new Error(waiting.map(p =>
      `插件 ${p.name} 缺少依赖：${p.requires.filter(t => !has(t)).map(t => t.name).join("、")}`).join("；"));
  }

  async function disposeAll(): Promise<unknown[]> {
    const errors: unknown[] = [];
    for (const scope of scopes.splice(0).reverse()) {
      for (const cleanup of scope.cleanups.reverse()) {
        try {
          await cleanup();
        } catch (error) {
          errors.push(error);
        }
      }
      // 消费者清理时仍能读取依赖；提供方全部清理后才移除服务。
      for (const key of scope.keys) services.delete(key);
    }
    return errors;
  }

  try {
    signal.throwIfAborted();
    for (const plugin of installationOrder()) {
      signal.throwIfAborted();
      if (names.has(plugin.name)) {
        throw new Error(`插件名称重复：${plugin.name}`);
      }
      names.add(plugin.name);
      const requires = new Set(plugin.requires.map((service) => service.key));
      for (const service of plugin.requires) {
        if (!services.has(service.key)) {
          throw new Error(`插件 ${plugin.name} 缺少依赖：${service.name}`);
        }
      }

      const pending = new Map<symbol, unknown>();
      const scope: { keys: symbol[]; cleanups: Dispose[] } = { keys: [], cleanups: [] };
      scopes.push(scope);
      let settingUp = true;
      function requireSetup(): void {
        if (!settingUp) throw new Error(`插件 ${plugin.name} 的 setup 已结束`);
      }

      const ctx: PluginContext = {
        name: plugin.name,
        signal,
        get(service) {
          if (!requires.has(service.key)) {
            throw new Error(`插件 ${plugin.name} 未声明依赖：${service.name}`);
          }
          return get(service);
        },
        provide(service, value) {
          requireSetup();
          if (services.has(service.key) || pending.has(service.key)) {
            throw new Error(`插件 ${plugin.name} 重复提供服务：${service.name}`);
          }
          pending.set(service.key, value);
        },
        defer(cleanup) {
          requireSetup();
          if (typeof cleanup !== "function") {
            throw new TypeError(`插件 ${plugin.name} 的 disposer 必须是函数`);
          }
          scope.cleanups.push(cleanup);
        },
      };

      try {
        const cleanup = await plugin.setup(ctx);
        if (cleanup !== undefined) ctx.defer(cleanup);
      } finally {
        settingUp = false;
      }
      signal.throwIfAborted();
      for (const [key, value] of pending) {
        services.set(key, value);
        scope.keys.push(key);
      }
    }
  } catch (error) {
    const errors = await disposeAll();
    if (errors.length) {
      throw new AggregateError([error, ...errors], "插件安装失败，回滚也有错误", { cause: error });
    }
    throw error;
  }

  let closeTask: Promise<void> | undefined;
  return {
    get,
    has,
    close() {
      // 先保存 Promise，再调用 disposer，确保同步重入也复用同一次关闭。
      return (closeTask ??= Promise.resolve().then(async () => {
        const errors = await disposeAll();
        if (errors.length) throw new AggregateError(errors, "插件关闭失败");
      }));
    },
  };
}
